import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "@/lib/db";
import {
  NEUTRAL_BAND_PCT,
  baseTradingDay,
  directionOf,
  lhbLabelPct,
  reconcile,
  markDirtySettled,
  resettlePriceBasis,
  resettleStoppedOut,
  settleOne,
  tradingDayOffset,
} from "@/lib/ledger/reconcile";
import { recordPrediction } from "@/lib/ledger/record";
import { cleanup, insertOutcomeRow, insertPredRow, mkPred, seedCalendar, seedDaily, seedSnapshot, tmpDb, weekdays } from "./helpers";

let db: Db, dir: string, days: string[];
beforeEach(() => {
  ({ db, dir } = tmpDb());
  days = weekdays("2026-08-03", 40);
  seedCalendar(db, days);
});
afterEach(() => cleanup(db, dir));

/**
 * 关掉时间止损，只留期满/止损/止盈那套口径。
 *
 * 这一批用例绝大多数写于时间止损存在之前，验证的是"拿到期满会怎样"。
 * 不显式关掉，它们就会**隐式依赖当前默认策略** —— 默认持仓期一改，
 * 这些用例验的东西就悄悄变了，而红灯只会说"数字不对"，说不出"是策略变了"。
 * 口径必须写在用例里，不能靠默认值兜着。时间止损本身另有专门的一组用例。
 */
const NO_TIMEOUT = { maxHoldDays: null } as const;

describe("ledger/reconcile 交易日推进", () => {
  it("按交易日而不是自然日推进 —— 跨周末不能多算两天", () => {
    // days[0]=周一 2026-08-03，第 5 个交易日应是次周一 08-10
    expect(days[0]).toBe("2026-08-03");
    expect(tradingDayOffset(db, "2026-08-03", 5)).toBe("2026-08-10");
    expect(tradingDayOffset(db, "2026-08-03", 1)).toBe("2026-08-04");
    // 日历不够长 → null，不许用自然日兜
    expect(tradingDayOffset(db, days[days.length - 2], 5)).toBeNull();
  });

  it("基准日随 phase 变：盘后用当日收盘，盘前/盘中只能用上一交易日收盘", () => {
    expect(baseTradingDay(db, mkPred({ phase: "盘后", ts: "2026-08-04T15:30:00+08:00" })))
      .toBe("2026-08-04");
    // 盘前/盘中做的判断，当日收盘还没发生，拿它当基准就是用了未来价
    expect(baseTradingDay(db, mkPred({ phase: "盘前", ts: "2026-08-04T09:15:00+08:00" })))
      .toBe("2026-08-03");
    expect(baseTradingDay(db, mkPred({ phase: "盘中", ts: "2026-08-04T10:30:00+08:00" })))
      .toBe("2026-08-03");
  });
});

describe("ledger/reconcile 结算", () => {
  it("有日线时用日线收盘结算，看涨超中性带记命中", () => {
    // 08-04 是触发窗口那天：低点摸到 triggerPx 10，成交价 min(开盘, 触发价) = 10
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, l: 9.9 },
      { date: "2026-08-10", c: 11 },
    ]);
    recordPrediction(db, mkPred({ id: "d1", evalHorizon: 5, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", ...NO_TIMEOUT });
    expect(rep.skipped).toEqual([]);
    expect(rep.settled).toHaveLength(1);
    expect(rep.settled[0].actualPct).toBeCloseTo(10, 6);
    expect(rep.settled[0].verdict).toBe("命中");
    expect(rep.settled[0].attribution).toContain("kline_daily");

    const row = db.prepare("SELECT * FROM outcome WHERE pred_id='d1'").get() as any;
    expect(row.verdict).toBe("命中");
    expect(row.actual_pct).toBeCloseTo(10, 6);
  });

  it("horizon 末日没有日线时退回 quote_snapshot", () => {
    seedDaily(db, "300502", [{ date: "2026-08-03", c: 10 }]);
    // 08-04 只有快照没有日线（当日收盘日线尚未落库）
    seedSnapshot(db, "2026-08-04T06:00:00.000Z", "300502", 10.2);
    seedSnapshot(db, "2026-08-04T07:05:00.000Z", "300502", 10.5);
    // triggerPx 留空 —— 判"到没到买点"需要当日的最高/最低价，快照给不出这两个数。
    // 有触发价的预测在日线落库前一律不结算（见下面"无触发窗口价"那条），
    // 这里要测的是**收盘价源**的退化路径，两件事分开测
    recordPrediction(db, mkPred({ id: "s1", triggerPx: null, evalHorizon: 1, validUntil: "2026-08-04" }));

    const rep = reconcile(db, { asOf: "2026-08-05", ...NO_TIMEOUT });
    expect(rep.settled).toHaveLength(1);
    // 取当日最后一笔快照
    expect(rep.settled[0].actualPct).toBeCloseTo(5, 6);
    expect(rep.settled[0].attribution).toContain("quote_snapshot");
  });

  it("两个价源都没有时拒绝结算，留 pending 并报出原因 —— 猜价会毁掉整个台账", () => {
    seedDaily(db, "300502", [{ date: "2026-08-03", c: 10 }]);
    recordPrediction(db, mkPred({ id: "n1", evalHorizon: 1, validUntil: "2026-08-04" }));

    const rep = reconcile(db, { asOf: "2026-08-05", ...NO_TIMEOUT });
    expect(rep.settled).toEqual([]);
    expect(rep.skipped).toHaveLength(1);
    expect(rep.skipped[0]).toMatchObject({ predId: "n1", reason: "无收盘价" });
    expect((db.prepare("SELECT COUNT(*) n FROM outcome").get() as any).n).toBe(0);

    // 价格补上之后同一条能结算 —— pending 不是丢弃
    seedDaily(db, "300502", [{ date: "2026-08-04", c: 10.3 }]);
    expect(reconcile(db, { asOf: "2026-08-05", ...NO_TIMEOUT }).settled).toHaveLength(1);
  });

  it("基准日缺价也拒绝结算", () => {
    seedDaily(db, "300502", [{ date: "2026-08-04", c: 10.3 }]);
    recordPrediction(db, mkPred({ id: "n2", evalHorizon: 1, validUntil: "2026-08-04" }));
    const rep = reconcile(db, { asOf: "2026-08-05", ...NO_TIMEOUT });
    expect(rep.skipped[0].reason).toBe("无基准价");
  });

  it("日历还没排到 horizon 末日时不结算，报 日历不足", () => {
    seedDaily(db, "300502", [{ date: days[38], c: 10 }]);
    recordPrediction(db, mkPred({
      id: "c1", ts: `${days[38]}T15:30:00+08:00`, evalHorizon: 30, validUntil: days[39],
    }));
    const rep = reconcile(db, { asOf: "2099-01-01", ...NO_TIMEOUT });
    expect(rep.skipped[0]).toMatchObject({ predId: "c1", reason: "日历不足" });
  });

  it("重复结算是幂等的：二次运行不再写、不改已结算的行", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, l: 9.9 },
      { date: "2026-08-10", c: 11 },
    ]);
    recordPrediction(db, mkPred({ id: "i1", evalHorizon: 5, validUntil: "2026-08-10" }));

    const first = reconcile(db, { asOf: "2026-08-11", now: "2026-08-11T01:00:00.000Z", ...NO_TIMEOUT });
    expect(first.settled).toHaveLength(1);
    const snap = db.prepare("SELECT * FROM outcome").all();

    const second = reconcile(db, { asOf: "2026-08-11", now: "2026-08-12T01:00:00.000Z", ...NO_TIMEOUT });
    expect(second.settled).toEqual([]);
    expect(second.scanned).toBe(0);
    expect(db.prepare("SELECT * FROM outcome").all()).toEqual(snap);
  });

  it("复权脏数据（涨跌幅超连板理论上限）被隔离：降级中性、不进胜率分母、actual_pct 保留", () => {
    // 5 日涨 200%，远超 DIRTY_CAP[5]=160，疑似复权跳变
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, l: 9.9 },
      { date: "2026-08-10", c: 30 },
    ]);
    recordPrediction(db, mkPred({ id: "dirty1", evalHorizon: 5, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", ...NO_TIMEOUT });
    expect(rep.settled).toHaveLength(1);
    expect(rep.settled[0].actualPct).toBeCloseTo(200, 6);
    expect(rep.settled[0].verdict).toBe("中性");
    expect(rep.settled[0].dirtyReason).not.toBeNull();

    const row = db.prepare("SELECT * FROM outcome WHERE pred_id='dirty1'").get() as any;
    expect(row.verdict).toBe("中性");
    expect(row.dirty_reason).not.toBeNull();
    expect(row.actual_pct).toBeCloseTo(200, 6);   // 真实失真值保留，让人眼核查
  });

  it("markDirtySettled 把已结算的脏数据老行就地标脏，且幂等", () => {
    insertPredRow(db, mkPred({ id: "old1", evalHorizon: 5, validUntil: "2026-08-10" }));
    insertOutcomeRow(db, "old1", "命中", 200);

    const n = markDirtySettled(db);
    expect(n).toBe(1);
    const row = db.prepare("SELECT * FROM outcome WHERE pred_id='old1'").get() as any;
    expect(row.verdict).toBe("中性");
    expect(row.dirty_reason).not.toBeNull();
    expect(row.actual_pct).toBeCloseTo(200, 6);

    // 二次跑幂等：已标脏的不再动
    expect(markDirtySettled(db)).toBe(0);
    expect(db.prepare("SELECT verdict FROM outcome WHERE pred_id='old1'").get()).toMatchObject({ verdict: "中性" });
  });

  it("减仓/清仓是看跌方向：跌了算命中，涨了算偏差", () => {
    expect(directionOf("清仓")).toBe("看跌");
    expect(directionOf("买入")).toBe("看涨");
    expect(directionOf("观察")).toBe("中性");

    // 卖方向的限价：最高价摸到 triggerPx 10 才算够到
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 9.9, h: 10.1 },
      { date: "2026-08-10", c: 9 },
    ]);
    recordPrediction(db, mkPred({ id: "b1", action: "清仓", evalHorizon: 5, validUntil: "2026-08-10" }));
    const rep = reconcile(db, { asOf: "2026-08-11", ...NO_TIMEOUT });
    expect(rep.settled[0].verdict).toBe("命中");
    expect(rep.settled[0].actualPct).toBeCloseTo(-10, 6);
  });

  it("中性带内不判对错，观察类信号一律中性（没有方向承诺）", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.05, l: 9.9 },
      { date: "2026-08-10", c: 10.2 },
    ]);
    recordPrediction(db, mkPred({ id: "z1", evalHorizon: 5, validUntil: "2026-08-10" }));
    recordPrediction(db, mkPred({ id: "z2", action: "观察", evalHorizon: 5, validUntil: "2026-08-10" }));
    const rep = reconcile(db, { asOf: "2026-08-11", ...NO_TIMEOUT });
    expect(rep.settled.every(o => o.verdict === "中性")).toBe(true);
    // 中性带按 sqrt(horizon) 放大，D1 最窄
    expect(NEUTRAL_BAND_PCT[1]).toBeLessThan(NEUTRAL_BAND_PCT[30]);
  });

  it("settleOne 记录破止损与破位日期（收盘破位那天），供归因用", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 9.5, l: 9.4 },
      { date: "2026-08-05", c: 8.9, l: 8.8 },
      { date: "2026-08-10", c: 9.0, h: 9.1, l: 9.0 },
    ]);
    const p = mkPred({ id: "st1", stopPx: 9, evalHorizon: 5, validUntil: "2026-08-10" });
    const att = settleOne(db, p, NO_TIMEOUT);
    expect(att.ok).toBe(true);
    expect(att.facts!.stopBreached).toBe(true);
    expect(att.facts!.stopBreachDate).toBe("2026-08-05");
  });

  it("收盘破止损按当日收盘价离场，不按 horizon 末收盘硬扛", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },                          // 基准
      { date: "2026-08-04", c: 10.1, o: 10.1, l: 9.9 },       // 入场日：够到买点 10，成交 10
      { date: "2026-08-05", c: 9.0, o: 9.2, h: 9.5, l: 8.5 }, // 收盘 9 ≤ 止损 9
      { date: "2026-08-06", c: 8.0, h: 8.2 },
      { date: "2026-08-07", c: 7.0, h: 7.2 },
      { date: "2026-08-10", c: 6.0, h: 6.2 },                 // horizon 末：一路跌到 6
    ]);
    const p = mkPred({ id: "st2", stopPx: 9, evalHorizon: 5, validUntil: "2026-08-10" });
    const att = settleOne(db, p, NO_TIMEOUT);
    expect(att.ok).toBe(true);
    // 止损口径：-10%（收盘 9 离场）；硬扛口径：-40%（6 离场）。账本必须记前者
    expect(att.facts!.exit).toMatchObject({ kind: "止损", px: 9, date: "2026-08-05" });
    expect(att.outcome!.actualPct).toBeCloseTo(-10, 6);
    // 收盘才离场：当天盘中最低 8.5 是持仓经历过的，算进 MAE；之后的 6 不算
    expect(att.outcome!.maePct).toBeCloseTo(-15, 6);
    expect(att.outcome!.attribution).toContain("收盘破止损");
  });

  it("止损看收盘价：盘中跌破又收回止损线上方不算", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, o: 10.1, l: 9.9 },
      { date: "2026-08-05", c: 9.4, o: 9.6, h: 9.7, l: 8.5 },  // 盘中 8.5 破 9，收 9.4
      { date: "2026-08-10", c: 9.6, h: 9.7, l: 9.5 },
    ]);
    const att = settleOne(db, mkPred({ id: "st3", stopPx: 9, validUntil: "2026-08-10" }), NO_TIMEOUT);
    expect(att.facts!.stopBreached).toBe(false);
    expect(att.facts!.exit).toMatchObject({ kind: "期满", date: "2026-08-10" });
    expect(att.outcome!.actualPct).toBeCloseTo(-4, 6);
  });

  it("跳空低开、收盘仍在止损下 → 按收盘价离场，不按开盘价", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, o: 10.1, l: 9.9 },
      { date: "2026-08-05", c: 8.8, o: 8.5, h: 9.0, l: 8.4 },
      { date: "2026-08-10", c: 8.0, h: 8.1 },
    ]);
    const att = settleOne(db, mkPred({ id: "st4", stopPx: 9, validUntil: "2026-08-10" }), NO_TIMEOUT);
    expect(att.facts!.exit).toMatchObject({ kind: "止损", px: 8.8, date: "2026-08-05" });
    expect(att.outcome!.actualPct).toBeCloseTo(-12, 6);
  });

  it("收盘破止损当天一字跌停卖不出 → 顺延到跌停板打开那天开盘离场", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, o: 10.1, l: 9.9 },
      { date: "2026-08-05", c: 9.09 },                         // 一字跌停，收盘 9.09 ≤ 9.5
      { date: "2026-08-06", c: 8.6, o: 8.5, h: 9.0, l: 8.3 },  // 打开：开盘 8.5 卖出
      { date: "2026-08-07", c: 8.6, h: 8.7 },
      { date: "2026-08-10", c: 8.6, h: 8.7 },
    ]);
    const att = settleOne(db, mkPred({ id: "st5", stopPx: 9.5, validUntil: "2026-08-10" }), NO_TIMEOUT);
    expect(att.facts!.stopBreachDate).toBe("2026-08-05");
    expect(att.facts!.exit).toMatchObject({ kind: "止损", px: 8.5, date: "2026-08-06" });
    expect(att.outcome!.actualPct).toBeCloseTo(-15, 6);
    expect(att.outcome!.attribution).toContain("一字跌停");
  });

  it("连续一字跌停、跌停板还没打开 → 先不结算，不编一个价", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, o: 10.1, l: 9.9 },
      { date: "2026-08-05", c: 9.09 },
      { date: "2026-08-06", c: 8.18 },
      { date: "2026-08-07", c: 7.36 },
      { date: "2026-08-10", c: 6.62 },
    ]);
    const att = settleOne(db, mkPred({ id: "st6", stopPx: 9.5, validUntil: "2026-08-10" }), NO_TIMEOUT);
    expect(att.ok).toBe(false);
    expect(att.reason).toBe("卖出顺延中");
  });

  it("期满日一字跌停 → 顺延到跌停板打开那天开盘", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, o: 10.1, l: 9.9 },
      { date: "2026-08-05", c: 10.1, h: 10.2 },
      { date: "2026-08-06", c: 10.1, h: 10.2 },
      { date: "2026-08-07", c: 10.1, h: 10.2 },
      { date: "2026-08-10", c: 9.09 },                         // 期满日一字跌停
      { date: "2026-08-11", c: 9.0, o: 8.8, h: 9.2, l: 8.7 },
    ]);
    const att = settleOne(db, mkPred({ id: "st7", stopPx: null, validUntil: "2026-08-10" }), NO_TIMEOUT);
    expect(att.facts!.exit).toMatchObject({ kind: "期满", px: 8.8, date: "2026-08-11" });
    expect(att.outcome!.actualPct).toBeCloseTo(-12, 6);
  });

  it("止损日整根 K 线算进 MFE —— 收盘才离场，盘中的高低都是持仓经历", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, o: 10.1, l: 9.9 },
      { date: "2026-08-05", c: 8.9, o: 9.8, h: 10.5, l: 8.5 },
      { date: "2026-08-10", c: 11, h: 11.2 },
    ]);
    const att = settleOne(db, mkPred({ id: "st8", stopPx: 9, validUntil: "2026-08-10" }), NO_TIMEOUT);
    expect(att.facts!.exit.px).toBe(8.9);
    expect(att.outcome!.mfePct).toBeCloseTo(5, 6);
    // 之后涨到 11.2 是离场之后的事，不算
    expect(att.outcome!.maePct).toBeCloseTo(-15, 6);
  });

  it("持仓期内除权（10 送 10）原始价腰斩不算破止损 —— 止损价按决策日牌面，跨除权要换后复权比", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, o: 10.1, l: 9.9 },
      // 除权日：原始价减半、因子翻倍，后复权 9.9~10.1，离止损 9 还远
      { date: "2026-08-05", c: 5.0, o: 5.05, h: 5.05, l: 4.95, f: 2 },
      { date: "2026-08-06", c: 5.0, f: 2 },
      { date: "2026-08-07", c: 5.0, f: 2 },
      { date: "2026-08-10", c: 5.0, f: 2 },
    ]);
    const att = settleOne(db, mkPred({ id: "xr1", stopPx: 9, validUntil: "2026-08-10" }), NO_TIMEOUT);
    expect(att.ok).toBe(true);
    expect(att.facts!.exit.kind).not.toBe("止损");
    expect(att.outcome!.actualPct).toBeCloseTo(0, 6);
  });

  it("除权后够到止盈要认 —— 原始高价 5.6 换后复权 11.2 已过止盈 11", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, o: 10.1, l: 9.9 },
      { date: "2026-08-05", c: 5.0, f: 2 },
      { date: "2026-08-06", c: 5.5, o: 5.2, h: 5.6, l: 5.1, f: 2 },
      { date: "2026-08-07", c: 5.0, f: 2 },
      { date: "2026-08-10", c: 5.0, f: 2 },
    ]);
    const att = settleOne(db, mkPred({ id: "xr2", stopPx: null, takeProfitPx: 11, validUntil: "2026-08-10" }), NO_TIMEOUT);
    expect(att.facts!.exit).toMatchObject({ kind: "止盈", date: "2026-08-06" });
    expect(att.facts!.exit.px).toBeCloseTo(11, 6);
    expect(att.outcome!.actualPct).toBeCloseTo(10, 6);
  });

  it("evalHorizon = 1 的盘中成交：base+1 就是成交日，当天卖不了 → 次日收盘期满（T+1）", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, o: 10.1, l: 9.9 },
      { date: "2026-08-05", c: 10.5, h: 10.6, l: 10.2 },
    ]);
    const att = settleOne(db, mkPred({ id: "h1", stopPx: null, evalHorizon: 1, validUntil: "2026-08-04" }), NO_TIMEOUT);
    expect(att.ok).toBe(true);
    expect(att.facts!.exit).toMatchObject({ kind: "期满", date: "2026-08-05", px: 10.5 });
  });

  it("时间止损从买入算：盘中成交 maxHold = 2 → 成交日 + 次日，次日收盘了结", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, o: 10.1, l: 9.9 },
      { date: "2026-08-05", c: 10.3, h: 10.4 },
      { date: "2026-08-06", c: 10.6, h: 10.7 },
      { date: "2026-08-10", c: 11, h: 11.1 },
    ]);
    const att = settleOne(db, mkPred({ id: "mh2", stopPx: null, validUntil: "2026-08-10" }), { maxHoldDays: 2 });
    expect(att.facts!.exit).toMatchObject({ kind: "时限", date: "2026-08-05" });
  });

  it("一字跌停日够不到止盈 —— 全天封死，止盈单成交不了", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.5, o: 10.1, h: 10.6, l: 9.9 },   // 成交 10
      { date: "2026-08-05", c: 9.45 },                               // 一字跌停，全天 9.45
      { date: "2026-08-06", c: 9.6, o: 9.5, h: 9.7, l: 9.4 },
      { date: "2026-08-10", c: 9.6, h: 9.7 },
    ]);
    const att = settleOne(db, mkPred({ id: "tpl", stopPx: null, takeProfitPx: 9.4, validUntil: "2026-08-10" }), NO_TIMEOUT);
    // 08-05 一字跌停：最高 9.45 ≥ 9.4 但封死 → 不算；08-06 开盘 9.5 ≥ 9.4 → 按开盘价
    expect(att.facts!.exit).toMatchObject({ kind: "止盈", date: "2026-08-06", px: 9.5 });
  });

  it("看跌方向不适用止损口径：价格往下走正是清仓要的方向", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 9.5, l: 9.4 },
      { date: "2026-08-05", c: 9.2, l: 8.8 },   // 破了 9，但这是「清仓」要的
      { date: "2026-08-10", c: 6.0 },
    ]);
    const p = mkPred({
      id: "sd1", action: "清仓", triggerPx: null, stopPx: 9, validUntil: "2026-08-10",
    });
    const att = settleOne(db, p, NO_TIMEOUT);
    expect(att.facts!.stopBreached).toBe(false);
    // 无条件动作按基准收盘成交，跌到 6 对看跌判断是 +40% 的大对
    expect(att.outcome!.actualPct).toBeCloseTo(-40, 6);
    expect(att.outcome!.verdict).toBe("命中");
  });

  it("建仓当日不算持仓期：无条件入场按收盘成交，当日高低点发生在建仓之前", () => {
    seedDaily(db, "300502", [
      // 08-03 盘中砸到 8（已在止损 9 之下），尾盘拉回 10 —— 我们是按收盘 10 建的仓
      { date: "2026-08-03", c: 10, l: 8.0 },
      { date: "2026-08-04", c: 10.2, o: 10.2, h: 10.3, l: 10.1 },
      { date: "2026-08-05", c: 10.5 },
      { date: "2026-08-10", c: 11 },
    ]);
    // triggerPx 留空 → 无条件按基准日收盘 10 成交，成交日 = 基准日 08-03
    const att = settleOne(db, mkPred({
      id: "st5", triggerPx: null, stopPx: 9, validUntil: "2026-08-10",
    }), NO_TIMEOUT);
    // 建仓前的 8.0 既不是"破止损"（那时还没仓位）也不是"持仓期回撤"
    expect(att.facts!.stopBreached).toBe(false);
    expect(att.facts!.exit).toMatchObject({ kind: "期满", px: 11 });
    expect(att.outcome!.actualPct).toBeCloseTo(10, 6);
    expect(att.outcome!.maePct).toBe(0);
  });

  it("存量行按止损口径重结，且是幂等的（第二遍不写）", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", c: 10.1, o: 10.1, l: 9.9 },
      { date: "2026-08-05", c: 9.0, o: 9.2, h: 9.5, l: 8.5 },
      { date: "2026-08-10", c: 6.0, h: 6.1 },
    ]);
    recordPrediction(db, mkPred({ id: "rs1", stopPx: 9, validUntil: "2026-08-10" }));
    // 旧口径落的一行：硬扛到 6 的 -40%，还挂着一个旧错因
    db.prepare(
      `INSERT INTO outcome (pred_id, verdict, actual_pct, error_type, attribution, settled_at,
         triggered, entry_px, entry_date, mfe_pct, mae_pct)
       VALUES ('rs1','偏差',-40,'逆势扛','D5 硬扛到期末','2026-08-11T00:00:00.000Z',1,10,'2026-08-04',1,-40)`
    ).run();

    expect(resettleStoppedOut(db, "2026-08-11T01:00:00.000Z")).toBe(1);
    const row = db.prepare("SELECT * FROM outcome WHERE pred_id='rs1'").get() as any;
    expect(row.actual_pct).toBeCloseTo(-10, 6);
    expect(row.mae_pct).toBeCloseTo(-15, 6);
    // 事实变了，旧错因不能留着给新数当解释，清掉等 attributeSettled 重新归
    expect(row.error_type).toBeNull();
    expect(row.attribution).toContain("破止损");

    // 幂等：已经按止损口径结过 → 不重写，settled_at 也不跳
    expect(resettleStoppedOut(db, "2026-08-12T01:00:00.000Z")).toBe(0);
    const again = db.prepare("SELECT settled_at FROM outcome WHERE pred_id='rs1'").get() as any;
    expect(again.settled_at).toBe("2026-08-11T01:00:00.000Z");
  });

  it("龙虎榜 d5_chg 做交叉校验，上榜当日为 NULL 时必须安全返回 null", () => {
    db.prepare(
      `INSERT INTO lhb (date, code, change_type, d5_chg) VALUES ('2026-08-03','300502','t1',NULL)`
    ).run();
    expect(lhbLabelPct(db, "300502", "2026-08-03", 5)).toBeNull();

    db.prepare(
      `INSERT INTO lhb (date, code, change_type, d5_chg) VALUES ('2026-08-03','300502','t2',9.8)`
    ).run();
    expect(lhbLabelPct(db, "300502", "2026-08-03", 5)).toBeCloseTo(9.8, 6);
  });
});

describe("ledger/reconcile 复权口径", () => {
  /**
   * 这一组守住的是同一件事：入场价、出场价、止损价、MFE/MAE 必须全在**后复权**
   * 这一个数轴上。混一个原始价进去，涨跌幅就凭空多出一个完整的复权倍数 ——
   * 实测 60 条已成交样本里 37 条被这样错记（5 日 -8% 记成 +1008%）。
   */
  it("盘中成交价与期满出场价同一复权基准 —— 不能一边原始价一边后复权价", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10, f: 10 },
      { date: "2026-08-04", o: 10, h: 10.5, l: 9.5, c: 10.2, f: 10 }, // l=9.5 ≤ 10 → 触发
      { date: "2026-08-05", c: 10.1, f: 10 },
      { date: "2026-08-06", c: 9.8, f: 10 },
      { date: "2026-08-07", c: 9.5, f: 10 },
      { date: "2026-08-10", c: 9, h: 9.1, f: 10 },                    // 期末
    ]);
    recordPrediction(db, mkPred({ id: "a1", stopPx: null, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", ...NO_TIMEOUT });
    expect(rep.settled).toHaveLength(1);
    // 入场 10×10=100 → 出场 9×10=90，真实 -10%
    // 旧口径（入场记原始价 10）会算出 +800%
    expect(rep.settled[0].actualPct).toBeCloseTo(-10, 6);

    const row = db.prepare("SELECT * FROM outcome WHERE pred_id='a1'").get() as any;
    expect(row.entry_px).toBeCloseTo(100, 6);
  });

  it("跨除权台阶时，止损离场价按破位当日的因子换算", () => {
    // 08-05 除权（10 送 10）：原始价腰斩、因子翻倍，后复权价连续。
    // 止损价 9 是决策日（除权前）牌面；除权后同一条风控线的原始报价是 4.5，后复权都是 90
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10, f: 10 },
      { date: "2026-08-04", o: 10, h: 10.5, l: 9.5, c: 10.2, f: 10 },
      { date: "2026-08-05", o: 5.1, h: 5.2, l: 4.4, c: 4.5, f: 20 },   // l=4.4 ≤ 4.5 → 破位
      { date: "2026-08-06", c: 4.3, f: 20 },
      { date: "2026-08-07", c: 4.0, f: 20 },
      { date: "2026-08-10", c: 3.8, f: 20 },
    ]);
    recordPrediction(db, mkPred({ id: "a2", stopPx: 9, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", ...NO_TIMEOUT });
    expect(rep.settled).toHaveLength(1);
    const o = rep.settled[0];
    // 入场 100 → 止损成交 9×10 = 4.5×20 = 90，真实 -10%。
    // 原始价直接比（l 4.4 对止损 9）也会破位，但那是除权假破位，见「10 送 10」用例
    expect(o.actualPct).toBeCloseTo(-10, 6);
    expect(o.attribution).toContain("破止损");
  });

  it("MFE/MAE 逐根按各自当日因子换算 —— 极值可能落在便宜的那半段", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10, f: 10 },
      { date: "2026-08-04", o: 10, h: 10.5, l: 9.5, c: 10.2, f: 10 },  // 入场后复权 100
      { date: "2026-08-05", o: 5.1, h: 5.4, l: 4.6, c: 5.0, f: 20 },   // 除权：后复权高/低 108/92
      { date: "2026-08-06", o: 5.0, h: 5.2, l: 4.9, c: 5.2, f: 20 },
      { date: "2026-08-07", o: 5.2, h: 5.3, l: 5.0, c: 5.1, f: 20 },
      { date: "2026-08-10", o: 5.1, h: 5.4, l: 5.1, c: 5.3, f: 20 },   // 期末后复权 106
    ]);
    recordPrediction(db, mkPred({ id: "a3", stopPx: null, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", ...NO_TIMEOUT });
    expect(rep.settled).toHaveLength(1);
    const o = rep.settled[0];
    expect(o.actualPct).toBeCloseTo(6, 6);
    // 最高点在后复权数轴上是除权当日的 108（5.4×20），不是原始价最高的 10.5
    expect(o.mfePct).toBeCloseTo(8, 6);
    expect(o.maePct).toBeCloseTo(-8, 6);
  });
});

describe("ledger/reconcile 快照取价的复权", () => {
  it("退回 quote_snapshot 时同样乘复权因子 —— 快照是原始价，与日线不是同一个数轴", () => {
    // 期末那天日线还没落库，只有快照。因子取该日之前最近的非 1 台阶
    seedDaily(db, "300502", [{ date: "2026-08-03", c: 10, f: 10 }]);
    seedSnapshot(db, "2026-08-04T07:05:00.000Z", "300502", 9);
    // triggerPx 留空：判触发需要当日最高/最低价，快照给不出，这里只测收盘价源
    recordPrediction(db, mkPred({ id: "sn1", triggerPx: null, stopPx: null, evalHorizon: 1, validUntil: "2026-08-04" }));

    const rep = reconcile(db, { asOf: "2026-08-05", ...NO_TIMEOUT });
    expect(rep.settled).toHaveLength(1);
    // 基准 10×10=100 → 快照 9×10=90，真实 -10%
    expect(rep.settled[0].actualPct).toBeCloseTo(-10, 6);
    expect(rep.settled[0].attribution).toContain("quote_snapshot");
  });
});

describe("ledger/reconcile 复权基准重结", () => {
  it("盘中标脏的老行按统一复权基准重结后回到正常量级，脏标记自动解除", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10, f: 10 },
      { date: "2026-08-04", o: 10, h: 10.5, l: 9.5, c: 10.2, f: 10 },
      { date: "2026-08-05", c: 10.1, f: 10 },
      { date: "2026-08-06", c: 9.8, f: 10 },
      { date: "2026-08-07", c: 9.5, f: 10 },
      { date: "2026-08-10", c: 9, h: 9.1, f: 10 },
    ]);
    recordPrediction(db, mkPred({ id: "rp1", stopPx: null, validUntil: "2026-08-10" }));
    // 旧口径落的一行：入场记原始价 10，出场记后复权 90 → +800%，被 DIRTY_CAP 标脏隔离
    db.prepare(
      `INSERT INTO outcome (pred_id, verdict, actual_pct, dirty_reason, error_type, attribution,
         settled_at, triggered, entry_px, entry_date, mfe_pct, mae_pct)
       VALUES ('rp1','中性',800,'涨跌幅 800.00% 超 5 日连板理论上限 70%，疑似复权跳变',NULL,
         'D5 旧口径','2026-08-11T00:00:00.000Z',1,10,'2026-08-04',5,-5)`
    ).run();

    // 这一条验的是复权基准（B4），不是持仓期 —— 显式关掉时间止损，
    // 否则它测的就是两个改动叠在一起的结果，坏了分不清是谁坏的
    expect(resettlePriceBasis(db, "2026-08-11T01:00:00.000Z", NO_TIMEOUT)).toBe(1);
    const row = db.prepare("SELECT * FROM outcome WHERE pred_id='rp1'").get() as any;
    // 真实是 -10%（100 → 90），脏标记解除、判定不再是"中性"
    expect(row.actual_pct).toBeCloseTo(-10, 6);
    expect(row.entry_px).toBeCloseTo(100, 6);
    expect(row.dirty_reason).toBeNull();
    expect(row.verdict).toBe("偏差");

    // 幂等：口径已经一致 → 不重写，settled_at 不跳
    expect(resettlePriceBasis(db, "2026-08-12T01:00:00.000Z", NO_TIMEOUT)).toBe(0);
    const again = db.prepare("SELECT settled_at FROM outcome WHERE pred_id='rp1'").get() as any;
    expect(again.settled_at).toBe("2026-08-11T01:00:00.000Z");

    // 覆盖前的旧值留痕（038）：只有真改写的那一次留一条，幂等那次不留
    const revs = db.prepare("SELECT * FROM outcome_revision WHERE pred_id='rp1'").all() as any[];
    expect(revs).toHaveLength(1);
    expect(revs[0]).toMatchObject({ reason: "price_basis", revised_at: "2026-08-11T01:00:00.000Z" });
    const old = JSON.parse(revs[0].old_json);
    expect(old.actual_pct).toBe(800);
    expect(old.entry_px).toBe(10);
    expect(old.attribution).toBe("D5 旧口径");
  });
});

describe("ledger/reconcile 脏数据判据与离场方式", () => {
  /**
   * 龙虎榜 dX_chg 量的是「上榜日收盘 → X 个交易日后收盘」，止损离场量的是
   * 「成交价 → 破位价」。两者不是同一段，比大小会把每一笔正常止损报成复权脏数据。
   */
  it("止损离场不与龙虎榜标签比大小 —— 两个数都对，只是量的不是同一段", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 10, h: 10.5, l: 9.5, c: 10.2 },   // 成交 10
      { date: "2026-08-05", o: 9.2, h: 9.5, l: 8.5, c: 9.0 },     // 收盘破止损 9
      { date: "2026-08-06", c: 8.0, h: 8.2 },
      { date: "2026-08-07", c: 7.0, h: 7.2 },
      { date: "2026-08-10", c: 6.0, h: 6.2 },
    ]);
    // d5_chg -30% 是「08-03 收盘 10 → 08-10 收盘 6」，与止损离场的 -10% 差 20pp
    db.prepare(
      "INSERT INTO lhb (date, code, change_type, d5_chg) VALUES ('2026-08-03','300502','t1',-30)"
    ).run();
    recordPrediction(db, mkPred({ id: "k1", stopPx: 9, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", ...NO_TIMEOUT });
    expect(rep.settled).toHaveLength(1);
    expect(rep.settled[0].actualPct).toBeCloseTo(-10, 6);
    // 离场方式是止损 → 判据 1 不适用，不该被标脏
    expect(rep.settled[0].dirtyReason).toBeNull();
    expect(rep.settled[0].verdict).toBe("偏差");
  });

  it("持有到期满时判据 1 仍然生效 —— 别把这条修正做成整体失效", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 10, h: 10.5, l: 9.5, c: 10.2 },
      { date: "2026-08-05", c: 9.5 },
      { date: "2026-08-06", c: 9.0 },
      { date: "2026-08-07", c: 8.5 },
      { date: "2026-08-10", c: 6.0, h: 6.1 },                      // 期末 -40%
    ]);
    // 系统算 -40%，龙虎榜说 -10% → 背离 30pp，期满离场时这就是真可疑
    db.prepare(
      "INSERT INTO lhb (date, code, change_type, d5_chg) VALUES ('2026-08-03','300502','t1',-10)"
    ).run();
    recordPrediction(db, mkPred({ id: "k2", stopPx: null, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", ...NO_TIMEOUT });
    expect(rep.settled).toHaveLength(1);
    expect(rep.settled[0].dirtyReason).toContain("龙虎榜");
    expect(rep.settled[0].verdict).toBe("中性");
  });
});

describe("ledger/reconcile 止盈与 T+1", () => {
  /**
   * 止盈此前根本不存在：成交后一路拿到 horizon 期满。
   * 12,665 条影子盘样本的样本外净期望：纯期满 +0.097% → 止盈 4~8% 约 +0.18~0.21%。
   */
  it("持仓期内最高价够到止盈价 → 按止盈价离场，不等期满", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 10, h: 10.1, l: 9.8, c: 10 },   // 限价 10 成交
      { date: "2026-08-05", o: 10.1, h: 10.6, l: 10, c: 10.4 }, // h≥10.5 → 止盈
      { date: "2026-08-06", c: 9.9 },
      { date: "2026-08-07", c: 9.9 },
      { date: "2026-08-10", c: 9.9 },                            // 期满会记 -1%
    ]);
    recordPrediction(db, mkPred({ id: "tp1", stopPx: null, takeProfitPx: 10.5, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", ...NO_TIMEOUT });
    expect(rep.settled).toHaveLength(1);
    expect(rep.settled[0].actualPct).toBeCloseTo(5, 6);
    expect(rep.settled[0].attribution).toContain("止盈");
  });

  it("跳空高开越过止盈价 → 按开盘价卖，不是按挂单价", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 10, h: 10.1, l: 9.8, c: 10 },
      { date: "2026-08-05", o: 10.8, h: 11, l: 10.7, c: 10.9 },  // 开盘 10.8 ≥ 10.5
      { date: "2026-08-10", c: 10.9 },
    ]);
    recordPrediction(db, mkPred({ id: "tp2", stopPx: null, takeProfitPx: 10.5, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", ...NO_TIMEOUT });
    expect(rep.settled[0].actualPct).toBeCloseTo(8, 6);
  });

  it("T+1：成交当日就算够到止盈也不卖 —— 当日买入当日卖出这条路径不存在", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      // 成交当日冲到 11（远超止盈 10.5），但 T+1 不能卖
      { date: "2026-08-04", o: 10, h: 11, l: 9.8, c: 11 },
      { date: "2026-08-05", o: 11, h: 11, l: 10.9, c: 11 },
      { date: "2026-08-06", c: 11 },
      { date: "2026-08-07", c: 11 },
      { date: "2026-08-10", c: 10.2 },                            // 期末回落到 10.2
    ]);
    recordPrediction(db, mkPred({ id: "tp3", stopPx: null, takeProfitPx: 10.5, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", ...NO_TIMEOUT });
    // 次日 08-05 开盘 11 就在止盈价之上（跳空）→ 次日以 11 卖，+10%
    // 关键是**不是**在 08-04 当天卖（那天也够了价，但 T+1 不允许）
    expect(rep.settled[0].actualPct).toBeCloseTo(10, 6);
    const row = db.prepare("SELECT attribution FROM outcome WHERE pred_id='tp3'").get() as any;
    expect(row.attribution).toContain("2026-08-05");
  });

  it("同一天盘中够到止盈、收盘又破止损 → 按止盈（盘中成交在收盘之前）", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 10, h: 10.1, l: 9.8, c: 10 },
      { date: "2026-08-05", o: 10, h: 10.6, l: 8.9, c: 8.95 },    // 盘中够到 10.5，收盘 8.95 ≤ 9
      { date: "2026-08-10", c: 9.5, h: 9.6 },
    ]);
    recordPrediction(db, mkPred({
      id: "tp4", stopPx: 9, takeProfitPx: 10.5, validUntil: "2026-08-10",
    }));

    const rep = reconcile(db, { asOf: "2026-08-11", ...NO_TIMEOUT });
    expect(rep.settled[0].actualPct).toBeCloseTo(5, 6);
    expect(rep.settled[0].attribution).not.toContain("收盘破止损");
  });
});

/**
 * 时间止损（maxHoldDays）。
 *
 * 这一组是 2026-10-23 把"持仓多久"从拍脑袋常数改成可寻优参数之后的产物：
 * 12,665 条影子盘样本显示持仓越短越好，一直到 T+1 允许的下限（成交次日）。
 * 它同时改了两条旧路径，所以两组都得钉住：
 *   1. 到点了结（时限离场，按当日收盘价）；
 *   2. **止损/止盈只在真正的持仓期内判** —— 时间止损日之后破位的是别人的仓位，
 *      判进来等于给一个已经不存在的仓位记亏损。这条最容易漏，也最容易做成
 *      "看起来更保守所以没人反对"的伪正确。
 */
describe("ledger/reconcile 时间止损", () => {
  it("持仓满 N 个交易日按当日收盘价了结，不等期满", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 10, h: 10.2, l: 9.8, c: 10 },        // 成交日
      { date: "2026-08-05", o: 10, h: 10.4, l: 9.9, c: 10.3 },      // 成交次日 → 这里了结
      { date: "2026-08-06", c: 11 },
      { date: "2026-08-07", c: 11.5 },
      { date: "2026-08-10", c: 12 },                                 // 期满日，够不着了
    ]);
    recordPrediction(db, mkPred({ id: "tm1", stopPx: null, takeProfitPx: null, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", maxHoldDays: 1 });
    expect(rep.settled[0].actualPct).toBeCloseTo(3, 6);              // 10 → 10.3
    expect(rep.settled[0].attribution).toContain("时限");
    // 期满日的 12 不该出现在结果里
    expect(rep.settled[0].attribution).not.toContain("2026-08-10");
  });

  it("maxHoldDays = 1 时了结日就是成交次日 —— T+1 的下限，不能再往前", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 10, h: 10.9, l: 9.9, c: 10.9 },       // 成交当日（盘中）
      { date: "2026-08-05", o: 11, h: 11, l: 10.8, c: 10.8 },        // 次日 → 了结
      { date: "2026-08-10", c: 10 },
    ]);
    recordPrediction(db, mkPred({ id: "tm2", stopPx: null, takeProfitPx: null, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", maxHoldDays: 1 });
    // 成交在 08-04（触发价成交），最早只能 08-05 卖，按 08-05 收盘 10.8
    expect(rep.settled[0].attribution).toContain("2026-08-05");
    expect(rep.settled[0].actualPct).toBeCloseTo(8, 6);
  });

  it("时间止损日之后破的位不算在这笔上 —— 那时仓位已经没了", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 10, h: 10.1, l: 9.8, c: 10 },         // 成交日
      { date: "2026-08-05", o: 10, h: 10.2, l: 9.7, c: 10 },         // 时间止损日，还在止损 9 之上
      { date: "2026-08-06", o: 10, h: 10, l: 8.5, c: 8.6 },          // 破位 —— 但已经没仓位了
      { date: "2026-08-10", c: 8.0 },
    ]);
    recordPrediction(db, mkPred({ id: "tm3", stopPx: 9, takeProfitPx: null, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", maxHoldDays: 1 });
    expect(rep.settled[0].actualPct).toBeCloseTo(0, 6);              // 10 → 10，不是 -10%
    expect(rep.settled[0].attribution).toContain("时限");
    expect(rep.settled[0].attribution).not.toContain("破止损");
  });

  it("持仓期内先破止损的仍然按止损走 —— 时间止损不覆盖风控", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 10, h: 10.1, l: 9.8, c: 10 },         // 成交日
      { date: "2026-08-05", o: 10, h: 10.1, l: 8.9, c: 9.0 },        // 时间止损日，但先破了 9
      { date: "2026-08-10", c: 12 },
    ]);
    recordPrediction(db, mkPred({ id: "tm4", stopPx: 9, takeProfitPx: null, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", maxHoldDays: 1 });
    expect(rep.settled[0].actualPct).toBeCloseTo(-10, 6);
    expect(rep.settled[0].attribution).toContain("破止损");
  });

  it("时间止损日超出期满日时不生效 —— 期满在前，时限退让", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 10, h: 10.1, l: 9.8, c: 10 },
      { date: "2026-08-05", c: 10.5 },
      { date: "2026-08-10", c: 11 },                                 // 期满日
    ]);
    recordPrediction(db, mkPred({ id: "tm5", stopPx: null, takeProfitPx: null, validUntil: "2026-08-10" }));

    // 期满日只到 08-10，maxHoldDays=20 排到 08-28 也够不着 → 仍是期满
    const rep = reconcile(db, { asOf: "2026-08-11", maxHoldDays: 20 });
    expect(rep.settled[0].attribution).toContain("期满");
    expect(rep.settled[0].actualPct).toBeCloseTo(10, 6);
  });

  it("缺省时跟随 DEFAULT_MAX_HOLD_DAYS —— 口径不能散落在调用方", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 10, h: 10.1, l: 9.8, c: 10 },
      { date: "2026-08-05", c: 10.3 },
      { date: "2026-08-10", c: 12 },
    ]);
    recordPrediction(db, mkPred({ id: "tm6", stopPx: null, takeProfitPx: null, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11" });
    // 不传 maxHoldDays 就用默认（1 天）：10 → 10.3，不是期满的 12
    expect(rep.settled[0].actualPct).toBeCloseTo(3, 6);
    expect(rep.settled[0].attribution).toContain("时限");
  });

  it("看跌与中性方向不适用时间止损 —— 它们量的是判断期，不是持仓期", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 10, h: 10.1, l: 9.8, c: 10 },
      { date: "2026-08-05", c: 10.3 },                               // 时限会在这一天了结
      { date: "2026-08-06", c: 11 },
      { date: "2026-08-10", c: 8 },                                  // 期满日：清仓判断对了
    ]);
    recordPrediction(db, mkPred({ id: "tm8", action: "清仓", triggerPx: null, stopPx: null, validUntil: "2026-08-10" }));
    recordPrediction(db, mkPred({ id: "tm9", action: "观察", triggerPx: null, stopPx: null, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", maxHoldDays: 1 });
    for (const o of rep.settled) {
      // 两个方向都仍按期满日 08-10 的收盘 8 计（-20%），不是 08-05 的 10.3
      expect(o.actualPct).toBeCloseTo(-20, 6);
      expect(o.attribution).toContain("期满");
      expect(o.attribution).not.toContain("时限");
    }
  });

  it("MFE/MAE 只统计到实际了结日 —— 卖掉之后的涨跌不是持仓经历", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 10, h: 10.1, l: 9.8, c: 10 },         // 成交日
      { date: "2026-08-05", o: 10, h: 10.2, l: 9.9, c: 10.1 },       // 了结日：最高 10.2
      { date: "2026-08-06", o: 10, h: 15, l: 10, c: 14 },            // 卖掉之后才暴涨
      { date: "2026-08-10", c: 14 },
    ]);
    recordPrediction(db, mkPred({ id: "tm7", stopPx: null, takeProfitPx: null, validUntil: "2026-08-10" }));

    const rep = reconcile(db, { asOf: "2026-08-11", maxHoldDays: 1 });
    expect(rep.settled[0].actualPct).toBeCloseTo(1, 6);
    // MFE 只到 +2%（08-05 的最高 10.2），不是 +40%
    expect(rep.settled[0].mfePct).toBeCloseTo(2, 6);
  });
});
