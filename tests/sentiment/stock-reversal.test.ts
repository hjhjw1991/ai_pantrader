/**
 * 个股超跌反弹（昨弱今强）：超声电子 11-30 跌 2.3%、12-01 涨停 9.98% 的补缺。
 * 纯判定逐条件测，db 读取用真库验证（从今日涨幅榜反查昨日跌幅）。
 */
import { describe, it, expect } from "vitest";
import { makeTempDb, insQuote, insDaily, insSecurity } from "../pit/helpers";
import {
  detectStockReversal, readStockReversals, type StockReversalInput,
  PREV_DROP_MAX, TODAY_REBOUND_MIN, TODAY_REBOUND_MAX, NET_REBOUND_MIN, NET_REBOUND_MAX,
} from "@/lib/sentiment/stock-reversal";

const DAY = "2026-12-01";
const PREV = "2026-11-30";

function base(over: Partial<StockReversalInput> = {}): StockReversalInput {
  return {
    day: DAY, code: "000823", name: "超声电子",
    prevPct: -2.3,
    firstHit: { ts: `${DAY} 09:50:25.285`, pct: 7.99 },
    latestPct: 9.98,
    ...over,
  };
}

describe("detectStockReversal — 纯判定", () => {
  it("昨日大跌 + 今日盘中强反包 → info 级观察信号（绝不弹窗追高）", () => {
    const s = detectStockReversal(base());
    expect(s).not.toBeNull();
    expect(s!.kind).toBe("stock_reversal");
    expect(s!.level).toBe("info");
    expect(s!.strength).toBe("strong");
    expect(s!.code).toBe("000823");
    expect(s!.title).toContain("个股超跌反包（观察）");
    expect(s!.body).toContain("-2.30%");
    expect(s!.body).toContain("不弹窗");
    expect(s!.dedupeKey).toBe(`stock_reversal:${DAY}:000823`);
    expect(s!.netPct).toBeCloseTo(5.69, 2);
  });

  it("首次达标涨幅已兑现（≥8%）→ 不报，这是追高不是反包启动", () => {
    // 12-04 周五 14 只里 9 只首达标 ≥8%，收盘回落——正是要挡的
    expect(detectStockReversal(base({
      firstHit: { ts: `${DAY} 09:35:25.285`, pct: TODAY_REBOUND_MAX },
    }))).toBeNull();
  });

  it("两日累计涨透（>8%）→ 不报，反包空间已兑现", () => {
    // 昨日 -2.3% + 今日 +11% = +8.7% > 上限
    expect(detectStockReversal(base({
      firstHit: { ts: `${DAY} 09:35:25.285`, pct: 11 },
    }))).toBeNull();
  });

  it("超声电子原始案例 7.99% 首次达标 → 仍能留痕（初衷不被误伤）", () => {
    const s = detectStockReversal(base({
      firstHit: { ts: `${DAY} 09:50:25.285`, pct: 7.99 },
    }));
    expect(s).not.toBeNull();
    expect(s!.netPct).toBeCloseTo(5.69, 2);
  });

  it("昨日没跌够 → 不报（普涨不是超跌反弹）", () => {
    expect(detectStockReversal(base({ prevPct: PREV_DROP_MAX + 0.1 }))).toBeNull();
  });

  it("今日涨幅不够 → 不报（还没启动反包）", () => {
    expect(detectStockReversal(base({
      firstHit: { ts: `${DAY} 09:50:25.285`, pct: TODAY_REBOUND_MIN - 0.1 },
    }))).toBeNull();
  });

  it("两日累计不够 → 不报（跌多了弹一点不算反包）", () => {
    // -4% + 5% = +1% < NET_REBOUND_MIN(2%)
    expect(detectStockReversal(base({
      prevPct: -4, firstHit: { ts: `${DAY} 09:50:25.285`, pct: 5 },
    }))).toBeNull();
  });

  it("阈值边界正好达标 → 报", () => {
    expect(detectStockReversal(base({
      prevPct: PREV_DROP_MAX,
      firstHit: { ts: `${DAY} 09:50:25.285`, pct: TODAY_REBOUND_MIN },
    }))).not.toBeNull();
  });

  it("午后才达标 → 仍是 info，正文说明已过强窗，但去重键与强窗共用", () => {
    const s = detectStockReversal(base({
      firstHit: { ts: `${DAY} 14:10:00.000`, pct: 6 },
    }));
    expect(s!.level).toBe("info");
    expect(s!.body).toContain("已过强窗");
    expect(s!.dedupeKey).toBe(`stock_reversal:${DAY}:000823`);
  });

  it("昨日日线数据缺失 → 不报", () => {
    expect(detectStockReversal(base({ prevPct: null }))).toBeNull();
  });

  it("今日快照缺失 → 不报", () => {
    expect(detectStockReversal(base({ firstHit: null, latestPct: null }))).toBeNull();
  });

  it("无名称时标题只有代码，不崩", () => {
    const s = detectStockReversal(base({ name: null }));
    expect(s!.title).toContain("000823");
    expect(s!.title).not.toContain("null");
  });
});

describe("readStockReversals — db 读取", () => {
  it("从今日涨幅榜反查昨日跌幅，抓出超跌反包票", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "超声电子" });
    insSecurity(t.db, "600000", { name: "浦发银行" });
    // 超声：昨日 22.04 <- 22.56 = -2.3%
    insDaily(t.db, "000823", "2026-11-27", 22.56);
    insDaily(t.db, "000823", PREV, 22.04);
    // 浦发：昨日小涨，不该报
    insDaily(t.db, "600000", "2026-11-27", 10);
    insDaily(t.db, "600000", PREV, 10.1);
    // 今日盘中：超声 09:50 涨 7.99%、10:05 涨 9.98%；浦发只涨 1%
    insQuote(t.db, "000823", `${DAY} 09:50:25.285`, 23.8, { pct: 7.99 });
    insQuote(t.db, "000823", `${DAY} 10:05:13.103`, 24.24, { pct: 9.98 });
    insQuote(t.db, "600000", `${DAY} 09:50:25.285`, 10.2, { pct: 1 });

    const sigs = readStockReversals(t.db, `${DAY} 10:06:00.000`);
    expect(sigs).toHaveLength(1);
    expect(sigs[0].code).toBe("000823");
    expect(sigs[0].name).toBe("超声电子");
    expect(sigs[0].level).toBe("info");
    expect(sigs[0].netPct).toBeCloseTo(5.69, 2);
    t.close();
  });

  it("高开已兑现的票被挡在门外（首时点 +11%，后回落到 +7% 也不报）", () => {
    const t = makeTempDb();
    insSecurity(t.db, "301225", { name: "高开票" });
    insDaily(t.db, "301225", "2026-11-27", 22.56);
    insDaily(t.db, "301225", PREV, 22.04);   // -2.3%
    insQuote(t.db, "301225", `${DAY} 09:35:00.000`, 24.53, { pct: 11.3 }); // 首达标已兑现
    insQuote(t.db, "301225", `${DAY} 10:05:00.000`, 23.58, { pct: 7 });    // 回落到 +7%
    expect(readStockReversals(t.db, `${DAY} 10:06:00.000`)).toHaveLength(0);
    t.close();
  });

  it("asOf 截断：10:00 问，看不到 10:05 才出现的涨停", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "超声电子" });
    insDaily(t.db, "000823", "2026-11-27", 22.56);
    insDaily(t.db, "000823", PREV, 22.04);
    insQuote(t.db, "000823", `${DAY} 09:35:00.000`, 22.5, { pct: 2 });
    // 用 +7.5% 而非涨停：涨停已超过 TODAY_REBOUND_MAX，会被追高闸门挡掉，
    // 那就测不出 asOf 截断本身了
    insQuote(t.db, "000823", `${DAY} 10:05:00.000`, 23.69, { pct: 7.5 });

    expect(readStockReversals(t.db, `${DAY} 10:00:00.000`)).toHaveLength(0);
    expect(readStockReversals(t.db, `${DAY} 10:06:00.000`)).toHaveLength(1);
    t.close();
  });

  it("首次达标时刻决定强弱：09:50 达标、10:05 更高，仍算强窗", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "超声电子" });
    insDaily(t.db, "000823", "2026-11-27", 22.56);
    insDaily(t.db, "000823", PREV, 22.04);
    insQuote(t.db, "000823", `${DAY} 09:50:25.285`, 23.8, { pct: 7.99 });
    insQuote(t.db, "000823", `${DAY} 14:10:00.000`, 24.24, { pct: 9.98 });

    const sigs = readStockReversals(t.db, `${DAY} 14:11:00.000`);
    expect(sigs).toHaveLength(1);
    expect(sigs[0].strength).toBe("strong");  // 按首次 09:50 判，不按最新 14:10
    expect(sigs[0].body).toContain("强窗内");
    t.close();
  });

  it("昨日只有一根日线（算不出跌幅）→ 不报", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "超声电子" });
    insDaily(t.db, "000823", PREV, 22.04);
    insQuote(t.db, "000823", `${DAY} 09:50:25.285`, 23.8, { pct: 7.99 });
    expect(readStockReversals(t.db, `${DAY} 10:00:00.000`)).toHaveLength(0);
    t.close();
  });
});
