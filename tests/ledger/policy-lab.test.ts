import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "@/lib/db";
import {
  loadLongSamples, loadSampleBars, loocv, replayTrade, scorePolicy, scoreRule, simulateExit,
  type ExitRule, type SampleBars,
} from "@/lib/ledger/policy-lab";
import { recordPrediction } from "@/lib/ledger/record";
import type { AdjBar } from "@/lib/ledger/reconcile";
import { cleanup, mkPred, seedCalendar, seedDaily, tmpDb, weekdays } from "./helpers";

let db: Db, dir: string, days: string[];
beforeEach(() => {
  ({ db, dir } = tmpDb());
  days = weekdays("2026-08-03", 40);
  seedCalendar(db, days);
});
afterEach(() => cleanup(db, dir));

const bar = (date: string, o: number, h: number, l: number, c: number): AdjBar =>
  ({ date, o, h, l, c });

const HOLD: ExitRule = { takeProfitPct: null, stopPct: null, trailPct: null };

describe("ledger/policy-lab 离场模拟", () => {
  it("止盈按挂单价成交，跳空高开则按开盘价 —— 不能拿挂单价卖一笔更贵的", () => {
    const bars = [bar("d1", 10, 10.6, 9.9, 10.4), bar("d2", 11, 11.2, 10.9, 11)];
    const a = simulateExit(bars, 10, { takeProfitPct: 5, stopPct: null, trailPct: null });
    expect(a!.reason).toBe("止盈");
    expect(a!.pct).toBeCloseTo(5, 6);
    // 第二根开盘 11 已越过 10.5 → 按 11 卖，+10% 而不是 +5%
    const b = simulateExit(bars.slice(1), 10, { takeProfitPct: 5, stopPct: null, trailPct: null });
    expect(b!.pct).toBeCloseTo(10, 6);
  });

  it("同一根 K 线盘中够到止盈、收盘破止损 → 止盈（盘中成交在收盘之前）", () => {
    const bars = [bar("d1", 10, 10.6, 8.9, 8.95)];
    const r = simulateExit(bars, 10, { takeProfitPct: 5, stopPct: 10, trailPct: null });
    expect(r!.reason).toBe("止盈");
    expect(r!.pct).toBeCloseTo(5, 6);
  });

  it("止损看收盘价：盘中破位收回来不算，收盘在线下按收盘价走", () => {
    const rule = { takeProfitPct: null, stopPct: 10, trailPct: null };
    const back = simulateExit([bar("d1", 10, 10.2, 8.5, 9.5), bar("d2", 9.5, 9.8, 9.4, 9.6)], 10, rule);
    expect(back!.reason).toBe("期满");
    const out = simulateExit([bar("d1", 10, 10.2, 8.5, 8.8), bar("d2", 9.5, 9.8, 9.4, 9.6)], 10, rule);
    expect(out!.reason).toBe("止损");
    expect(out!.pct).toBeCloseTo(-12, 6);
  });

  it("移动止损：收盘连续两天在线下才走，按第二天收盘；峰值用前一日的", () => {
    const rule = { takeProfitPct: null, stopPct: null, trailPct: 5 };
    const bars = [
      bar("d1", 10, 12, 11.5, 11.5),     // 峰值 12 → 线 11.4（收盘后才生效）
      bar("d2", 11.4, 11.5, 11.2, 11.3), // 第 1 天收在线下
      bar("d3", 11.3, 11.6, 11.2, 11.5), // 收回线上 → 重新计数
      bar("d4", 11.3, 11.4, 11.1, 11.2), // 第 1 天
      bar("d5", 11.2, 11.3, 11.0, 11.1), // 第 2 天 → 走
      bar("d6", 11.1, 11.2, 11.0, 11.1),
    ];
    const r = simulateExit(bars, 10, rule);
    expect(r!.reason).toBe("移动止损");
    expect(r!.date).toBe("d5");
    expect(r!.pct).toBeCloseTo(11, 6);
  });

  it("一字跌停当天本该止损也卖不出 → 顺延到打开那天开盘", () => {
    const bars = [bar("d1", 9, 9, 9, 9), bar("d2", 8.5, 8.9, 8.2, 8.6), bar("d3", 8.6, 8.7, 8.5, 8.6)];
    const r = simulateExit(bars, 10, { takeProfitPct: null, stopPct: 5, trailPct: null }, { prevClose: 10 });
    expect(r!.reason).toBe("止损");
    expect(r!.date).toBe("d2");
    expect(r!.pct).toBeCloseTo(-15, 6);
  });

  it("期满日一字跌停 → 用持仓期之后的 K 线顺延", () => {
    const bars = [bar("d1", 10, 10.2, 9.9, 10), bar("d2", 9, 9, 9, 9), bar("d3", 8.8, 9.1, 8.7, 9)];
    const r = simulateExit(bars, 10, { takeProfitPct: null, stopPct: null, trailPct: null }, { holdLen: 2 });
    expect(r!.reason).toBe("期满");
    expect(r!.date).toBe("d3");
    expect(r!.pct).toBeCloseTo(-12, 6);
  });

  it("都没有触发就按末日收盘离场", () => {
    const bars = [bar("d1", 10, 10.2, 9.8, 10), bar("d2", 10, 10.1, 9.9, 10.3)];
    const r = simulateExit(bars, 10, { takeProfitPct: 20, stopPct: 20, trailPct: null });
    expect(r!.reason).toBe("期满");
    expect(r!.pct).toBeCloseTo(3, 6);
  });

  /**
   * 时间止损（maxHoldDays）。
   *
   * 持仓期在这个系统里长期是个拍出来的常数（D5），2026-10-23 才被当成参数扫了一遍，
   * 结果落在 T+1 允许的下限。这两个用例钉住它的两条边界：
   * 截断后按当日收盘走、且**截断之后的价格不再参与任何判定**。
   */
  it("maxHoldDays 到了就按当日收盘走，记「时限」而不是「期满」", () => {
    const bars = [bar("d1", 10, 10.2, 9.8, 10), bar("d2", 10, 13, 9.9, 10.3), bar("d3", 10, 20, 10, 20)];
    const r = simulateExit(bars, 10, { takeProfitPct: null, stopPct: null, trailPct: null, maxHoldDays: 2 });
    expect(r!.reason).toBe("时限");
    expect(r!.date).toBe("d2");
    expect(r!.pct).toBeCloseTo(3, 6);
    // 占用天数要记准：资金效率靠它算，差一天就差一个比率
    expect(r!.holdDays).toBe(2);
  });

  it("持仓期被截断之后的价格既不触发离场也不进 MFE —— 那时仓位已经没了", () => {
    const bars = [
      bar("d1", 10, 10.2, 9.8, 10),
      bar("d2", 10, 10.3, 9.9, 10.1),   // 时间止损日：最高 10.3
      bar("d3", 10, 15, 9.9, 14),       // 卖掉之后的暴涨与暴跌
    ];
    const r = simulateExit(bars, 10, { takeProfitPct: 12, stopPct: null, trailPct: null, maxHoldDays: 2 });
    // d3 最高 15 已越过止盈 11.2，但那是离场之后的事 → 仍按 d2 收盘了结
    expect(r!.reason).toBe("时限");
    expect(r!.date).toBe("d2");
    expect(r!.pct).toBeCloseTo(1, 6);
  });
});

describe("ledger/policy-lab 入场重放", () => {
  function oneSample(): SampleBars {
    // 基准日 08-03 收 10；08-04 盘中最低 9.0；08-05 起回升
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 9.8, h: 10, l: 9.0, c: 9.4 },
      { date: "2026-08-05", o: 9.5, h: 10.2, l: 9.4, c: 10.1 },
      { date: "2026-08-06", c: 10.1 },
      { date: "2026-08-07", c: 10.1 },
      { date: "2026-08-10", c: 10.1 },
    ]);
    recordPrediction(db, mkPred({
      id: "s1", ts: "2026-08-03T15:30:00+08:00", triggerPx: 9.5, stopPx: null, validUntil: "2026-08-10",
    }));
    // loadLongSamples 走 prediction JOIN outcome：台账行必须先结算过（未成交也是结算结果）
    db.prepare(
      `INSERT INTO outcome (pred_id, verdict, actual_pct, attribution, settled_at)
       VALUES ('s1', '中性', NULL, 'test', '2026-08-11T00:00:00.000Z')`
    ).run();
    const samples = loadLongSamples(db);
    const all = loadSampleBars(db, samples);
    expect(all).toHaveLength(1);
    return all[0];
  }

  it("折让单挂太低就不成交，收益记 0 —— 没建仓不该有盈亏", () => {
    const sb = oneSample();
    const r = replayTrade(sb, { discountPct: 20, windowDays: 3 }, HOLD)!;
    expect(r.triggered).toBe(false);
    expect(r.pct).toBe(0);
    expect(r.entryPx).toBeNull();
  });

  it("折让单成交取 min(开盘价, 触发价) —— 低开时以更好的开盘价成交", () => {
    const sb = oneSample();
    // 折让 8% → 触发价 9.2；08-04 最低 9.0 够到，开盘 9.8 更高 → 成交 9.2
    const r = replayTrade(sb, { discountPct: 8, windowDays: 3 }, HOLD)!;
    expect(r.triggered).toBe(true);
    expect(r.entryPx).toBeCloseTo(9.2, 6);
  });

  it("T+1：成交当日不能离场，最早次日 —— 漏掉它会把止盈规则做高", () => {
    // 成交当日最高 10（触发价 9.5 之上），止盈 5% 的线是 9.5×1.05=9.975，当日就够到了
    const sb = oneSample();
    const r = replayTrade(sb, { discountPct: 5, windowDays: 3 },
      { takeProfitPct: 5, stopPct: null, trailPct: null })!;
    expect(r.triggered).toBe(true);
    // 成交日 08-04，当日最低 9.0 ≤ 9.5×0.95=9.025 也够到过止盈线
    // 但 T+1 只能等到 08-05：开盘 9.5 ≥ 9.975? 不是；最高 10.2 ≥ 9.975 → 次日按 9.975 走
    expect(r.exit!.date).toBe("2026-08-05");
  });

  it("突破单按突破口径撮合（max(开盘, 触发价)），不是一律当低吸", () => {
    const sb = oneSample();
    const brk = { ...sb, sample: { ...sb.sample, entryType: "突破" as const } };
    // 触发价 9.5：08-04 开盘 9.8、最高 10 → 突破按 9.8 成交；低吸会按 9.5
    expect(replayTrade(brk, { discountPct: null, windowDays: 3 }, HOLD)!.entryPx).toBeCloseTo(9.8, 6);
    expect(replayTrade(sb, { discountPct: null, windowDays: 3 }, HOLD)!.entryPx).toBeCloseTo(9.5, 6);
  });

  it("持有期从买入算：晚成交的样本期满也往后推，用期满后的 K 线", () => {
    const mkb = (d: string, o: number, h: number, l: number, c: number) => bar(d, o, h, l, c);
    const sb: SampleBars = {
      sample: {
        predId: "late", code: "x", action: "买入", horizon: 3, base: "b0",
        entryPx: null, entryDate: null, holdFrom: null, horizonEnd: "b3", triggerPxAdj: 9,
      },
      basePx: 10, triggerPxAdj: 9,
      // 第 2 天才够到 9；基准日 + 3 = b3，但从买入算第 3 天是 b4
      bars: [mkb("b1", 10, 10.2, 9.5, 10), mkb("b2", 9.5, 9.6, 8.9, 9.2), mkb("b3", 9.2, 9.4, 9.1, 9.3)],
      after: [mkb("b4", 9.3, 9.6, 9.2, 9.5), mkb("b5", 9.5, 9.6, 9.4, 9.5)],
      ret5: null, ret10: null,
    };
    const r = replayTrade(sb, { discountPct: null, windowDays: 3 }, HOLD)!;
    expect(r.entryDate).toBe("b2");
    expect(r.exit!.date).toBe("b4");
    expect(r.exit!.reason).toBe("期满");
  });

  it("未成交的样本留在分母里 —— 每信号期望不能被成交的那批独占", () => {
    const sb = oneSample();
    const s = scorePolicy([sb], { discountPct: 20, windowDays: 3 }, HOLD);
    expect(s.n).toBe(1);
    expect(s.filled).toBe(0);
    expect(s.meanPct).toBe(0);
    expect(s.fillRate).toBe(0);
  });
});

describe("ledger/policy-lab 规则重放 T+1", () => {
  it("盘中成交当日跌破止损也不能止损 —— 与台账 settleOne 的 exitFrom 一致，最早次日离场", () => {
    // 08-04 盘中 9.5 成交，当日最低 9.0 已破 3% 止损线 9.215；次日起最低 9.4 不破
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 9.8, h: 10, l: 9.0, c: 9.4 },
      { date: "2026-08-05", o: 9.5, h: 10.2, l: 9.4, c: 10.1 },
      { date: "2026-08-06", c: 10.1 },
      { date: "2026-08-07", c: 10.1 },
      { date: "2026-08-10", c: 10.1 },
      { date: "2026-08-11", c: 10.1 },
    ]);
    recordPrediction(db, mkPred({
      id: "t1", ts: "2026-08-03T15:30:00+08:00", triggerPx: 9.5, stopPx: null, validUntil: "2026-08-10",
    }));
    db.prepare(
      `INSERT INTO outcome (pred_id, verdict, actual_pct, attribution, settled_at, entry_px, entry_date)
       VALUES ('t1', '中性', 6.3, 'test', '2026-08-12T00:00:00.000Z', 9.5, '2026-08-04')`
    ).run();
    const samples = loadLongSamples(db);
    expect(samples).toHaveLength(1);
    const r = scoreRule(db, samples, { takeProfitPct: null, stopPct: 3, trailPct: null });
    expect(r.n).toBe(1);
    expect(r.reasons.止损).toBe(0);
    expect(r.perSample[0].exit.date).not.toBe("2026-08-04");
  });
});

describe("ledger/policy-lab 规则重放 期满日成交", () => {
  it("期满日当天才成交（H=1 盘中成交）：当天卖不了，顺到次日收盘 —— 与 settleOne 同口径", () => {
    seedDaily(db, "300502", [
      { date: "2026-08-03", c: 10 },
      { date: "2026-08-04", o: 9.8, h: 10, l: 9.0, c: 9.4 },
      { date: "2026-08-05", o: 9.5, h: 9.9, l: 9.4, c: 9.8 },
    ]);
    recordPrediction(db, mkPred({
      id: "e1", ts: "2026-08-03T15:30:00+08:00", triggerPx: 9.5, stopPx: null,
      evalHorizon: 1, validUntil: "2026-08-04",
    }));
    db.prepare(
      `INSERT INTO outcome (pred_id, verdict, actual_pct, attribution, settled_at, entry_px, entry_date)
       VALUES ('e1', '中性', 3.16, 'test', '2026-08-06T00:00:00.000Z', 9.5, '2026-08-04')`
    ).run();
    const samples = loadLongSamples(db);
    expect(samples[0].horizonEnd).toBe("2026-08-04");
    const r = scoreRule(db, samples, { takeProfitPct: null, stopPct: 3, trailPct: null });
    expect(r.n).toBe(1);
    // 从买入算：成交日第 1 天、次日第 2 天
    expect(r.perSample[0].exit).toMatchObject({ reason: "期满", date: "2026-08-05", holdDays: 2 });
    expect(r.perSample[0].exit.pct).toBeCloseTo((9.8 / 9.5 - 1) * 100, 6);
  });
});

describe("ledger/policy-lab 留一法", () => {
  it("每折只在其余样本上选参数，折数等于样本数", () => {
    const all: SampleBars[] = [];
    for (let i = 0; i < 3; i++) {
      const code = `30050${i}`;
      seedDaily(db, code, [
        { date: days[0], c: 10 },
        { date: days[1], o: 10, h: 10.1, l: 9.9, c: 10 },
        { date: days[2], o: 10, h: 10.3, l: 9.9, c: 10.2 },
        { date: days[3], c: 10.2 },
        { date: days[4], c: 10.2 },
        { date: days[5], c: 10.2 },
      ]);
      all.push({
        sample: {
          predId: `x${i}`, code, action: "买入", horizon: 5, base: days[0],
          entryPx: null, entryDate: null, holdFrom: null, horizonEnd: days[5],
          triggerPxAdj: 10,
        },
        basePx: 10, triggerPxAdj: 10,
        bars: [
          { date: days[1], o: 10, h: 10.1, l: 9.9, c: 10 },
          { date: days[2], o: 10, h: 10.3, l: 9.9, c: 10.2 },
          { date: days[3], o: 10.2, h: 10.2, l: 10.1, c: 10.2 },
          { date: days[4], o: 10.2, h: 10.2, l: 10.1, c: 10.2 },
          { date: days[5], o: 10.2, h: 10.2, l: 10.1, c: 10.2 },
        ],
        ret5: 0, ret10: 0,
      });
    }
    const r = loocv(all, [null, 5], [1, 3], [HOLD, { takeProfitPct: 2, stopPct: null, trailPct: null }]);
    expect(r.folds).toHaveLength(3);
    expect(r.chosenCounts.reduce((a, c) => a + c.times, 0)).toBe(3);
    expect(Number.isFinite(r.meanPct)).toBe(true);
  });
});
