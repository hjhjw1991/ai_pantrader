/**
 * 个股超跌反包：先真超跌（五项特征中两项），再真反包（越过昨开 + 不放量）。
 * 纯判定逐条件测，db 读取用真库验证（复权自愈、换手外推、asOf 截断）。
 */
import { describe, it, expect } from "vitest";
import { makeTempDb, insQuote, insDaily, insSecurity } from "../pit/helpers";
import {
  detectStockReversal, readStockReversals, oversoldProfile, sessionFraction,
  type StockReversalInput, type OversoldProfile, type DayBar,
  PREV_DROP_MAX, TODAY_REBOUND_MIN, TODAY_REBOUND_MAX, VOL_RATIO_MAX,
  OVERSOLD_MIN_SCORE, OVERSOLD_BARS,
} from "@/lib/sentiment/stock-reversal";

const DAY = "2026-12-01";

/** 连续交易日（跳周末），以 DAY 前一个交易日结尾 */
function tradingDays(n: number, endExclusive = DAY): string[] {
  const out: string[] = [];
  const d = new Date(`${endExclusive}T00:00:00Z`);
  while (out.length < n) {
    d.setUTCDate(d.getUTCDate() - 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.unshift(d.toISOString().slice(0, 10));
  }
  return out;
}

/**
 * 61 根日线：前 50 根在 30 附近横盘小幅震荡，后 10 根一路阴跌，最后一根 -3% 阴线。
 * 偏离 MA20、RSI6、60 日低位、5 日跌幅都会命中 —— 典型"真超跌"。
 */
function oversoldBars(endExclusive = DAY): DayBar[] {
  const dates = tradingDays(OVERSOLD_BARS, endExclusive);
  const bars: DayBar[] = [];
  let c = 30;
  for (let i = 0; i < OVERSOLD_BARS; i++) {
    let next: number;
    if (i < 50) next = 30 + (i % 2 === 0 ? 0.3 : -0.3);
    else if (i < OVERSOLD_BARS - 1) next = c * 0.97;
    else next = c * 0.97;                                   // 昨日 -3%
    const o = i === OVERSOLD_BARS - 1 ? c * 0.995 : c;      // 昨日低开再走低：阴线
    bars.push({ date: dates[i], o, h: Math.max(o, next) * 1.005, l: Math.min(o, next) * 0.995, c: next });
    c = next;
  }
  return bars;
}

/** 61 根日线：一路缓涨，最后一根 -3% 阴线 —— 高位回调，不是超跌 */
function pullbackBars(): DayBar[] {
  const dates = tradingDays(OVERSOLD_BARS);
  const bars: DayBar[] = [];
  let c = 20;
  for (let i = 0; i < OVERSOLD_BARS; i++) {
    const next = i === OVERSOLD_BARS - 1 ? c * 0.97 : c * 1.008;
    bars.push({ date: dates[i], o: c, h: Math.max(c, next) * 1.005, l: Math.min(c, next) * 0.995, c: next });
    c = next;
  }
  return bars;
}

function profile(over: Partial<OversoldProfile> = {}): OversoldProfile {
  return {
    prevPct: -3, prevOpenPct: 2.5, prevBearish: true,
    bias20: -12, rsi6: 8, pos60: 5, ret5: -14, z: -1.2,
    score: 4, hits: ["偏离 MA20 -12.0%", "RSI6 8", "60 日区间低位 5%", "5 日 -14.0%"],
    ...over,
  };
}

function base(over: Partial<StockReversalInput> = {}): StockReversalInput {
  return {
    day: DAY, code: "000823", name: "超声电子",
    profile: profile(),
    firstHit: { ts: `${DAY} 09:50:25.285`, pct: 4.2 },
    latestPct: 6.1,
    volRatio: 0.8,
    ...over,
  };
}

describe("oversoldProfile — 超跌画像", () => {
  it("横盘后连续阴跌 → 多项超跌特征命中", () => {
    const p = oversoldProfile(oversoldBars())!;
    expect(p).not.toBeNull();
    expect(p.prevPct).toBeCloseTo(-3, 1);
    expect(p.prevBearish).toBe(true);
    expect(p.score).toBeGreaterThanOrEqual(OVERSOLD_MIN_SCORE);
    expect(p.bias20).toBeLessThan(-8);
    expect(p.rsi6).toBeLessThan(20);
    expect(p.pos60).toBeLessThan(15);
    expect(p.ret5).toBeLessThan(-10);
    expect(p.hits.length).toBe(p.score);
  });

  it("上涨途中回调 -3% → 不是超跌（用户反馈：一般的跌不应算超跌）", () => {
    const p = oversoldProfile(pullbackBars())!;
    expect(p.prevPct).toBeCloseTo(-3, 1);
    expect(p.score).toBeLessThan(OVERSOLD_MIN_SCORE);
  });

  it("日线不足 61 根 → null（次新股算不出 60 日位置）", () => {
    expect(oversoldProfile(oversoldBars().slice(1))).toBeNull();
  });

  it("有坏价（0 / 负数）→ null，不拿脏数据算", () => {
    const b = oversoldBars();
    b[30] = { ...b[30], l: 0 };
    expect(oversoldProfile(b)).toBeNull();
  });

  it("prevOpenPct = 昨开相对昨收", () => {
    const b = oversoldBars();
    const last = b[b.length - 1];
    expect(oversoldProfile(b)!.prevOpenPct).toBeCloseTo((last.o / last.c - 1) * 100, 6);
  });
});

describe("sessionFraction — 日内量能曲线", () => {
  it("开盘前 0、收盘后 1、午休持平、单调不减", () => {
    expect(sessionFraction("09:15:00")).toBe(0);
    expect(sessionFraction("15:00:00")).toBe(1);
    expect(sessionFraction("15:30:00")).toBe(1);
    expect(sessionFraction("11:30:00")).toBeCloseTo(sessionFraction("13:00:00"), 9);
    let prev = 0;
    for (const t of ["09:31:00", "09:45:00", "10:00:00", "10:45:00", "11:15:00", "13:15:00", "14:20:00", "14:59:00"]) {
      const f = sessionFraction(t);
      expect(f).toBeGreaterThanOrEqual(prev);
      prev = f;
    }
  });

  it("10:00 约四分之一（早盘量集中，不按均匀时间算）", () => {
    expect(sessionFraction("10:00:00")).toBeCloseTo(0.25, 6);
  });
});

describe("detectStockReversal — 纯判定", () => {
  it("真超跌 + 越过昨开 + 缩量 → info 级观察信号（绝不弹窗追高）", () => {
    const s = detectStockReversal(base());
    expect(s).not.toBeNull();
    expect(s!.kind).toBe("stock_reversal");
    expect(s!.level).toBe("info");
    expect(s!.strength).toBe("strong");
    expect(s!.title).toContain("个股超跌反包（观察）");
    expect(s!.body).toContain("超跌 4/5");
    expect(s!.body).toContain("越过昨日开盘价");
    expect(s!.body).toContain("缩量");
    expect(s!.body).toContain("不弹窗");
    expect(s!.dedupeKey).toBe(`stock_reversal:${DAY}:000823`);
    expect(s!.netPct).toBeCloseTo(1.2, 6);
    expect(s!.score).toBe(4);
  });

  it("超跌项不够 → 不报（普通回调不是超跌）", () => {
    expect(detectStockReversal(base({
      profile: profile({ score: OVERSOLD_MIN_SCORE - 1, hits: ["RSI6 15", "5 日 -11.0%"] }),
    }))).toBeNull();
  });

  it("超跌项正好够 → 报", () => {
    expect(detectStockReversal(base({
      profile: profile({ score: OVERSOLD_MIN_SCORE, hits: ["RSI6 15", "5 日 -11.0%", "偏离 MA20 -9.0%"] }),
    }))).not.toBeNull();
  });

  it("昨日没跌够 → 不报", () => {
    expect(detectStockReversal(base({ profile: profile({ prevPct: PREV_DROP_MAX + 0.1 }) }))).toBeNull();
  });

  it("昨日不是阴线（低开高走的假跌）→ 没有实体可包，不报", () => {
    expect(detectStockReversal(base({ profile: profile({ prevBearish: false, prevOpenPct: -1 }) }))).toBeNull();
  });

  it("涨了但没越过昨日开盘价 → 不是反包，不报", () => {
    // 昨日高开 5% 后杀跌收 -3%：今天 +4.2% 还在昨开之下
    expect(detectStockReversal(base({ profile: profile({ prevOpenPct: 5 }) }))).toBeNull();
  });

  it("首次达标涨幅已兑现（≥8%）→ 不报，这是追高不是反包启动", () => {
    expect(detectStockReversal(base({
      firstHit: { ts: `${DAY} 09:35:25.285`, pct: TODAY_REBOUND_MAX },
    }))).toBeNull();
  });

  it("今日涨幅不够 → 不报", () => {
    expect(detectStockReversal(base({
      profile: profile({ prevOpenPct: 0.5 }),
      firstHit: { ts: `${DAY} 09:50:25.285`, pct: TODAY_REBOUND_MIN - 0.1 },
    }))).toBeNull();
  });

  it("放量反包（≥1.3× 昨日）→ 不报：回测胜率 47%，多是分歧未了的一日游", () => {
    expect(detectStockReversal(base({ volRatio: VOL_RATIO_MAX }))).toBeNull();
    expect(detectStockReversal(base({ volRatio: VOL_RATIO_MAX - 0.01 }))).not.toBeNull();
  });

  it("量能 1~1.3× 措辞为温和，不说缩量", () => {
    const s = detectStockReversal(base({ volRatio: 1.1 }))!;
    expect(s.body).toContain("温和");
    expect(s.body).not.toContain("缩量");
  });

  it("午后才达标 → 仍是 info，正文说明已过强窗，去重键不变", () => {
    const s = detectStockReversal(base({ firstHit: { ts: `${DAY} 14:10:00.000`, pct: 4.5 } }));
    expect(s!.level).toBe("info");
    expect(s!.body).toContain("已过强窗");
    expect(s!.dedupeKey).toBe(`stock_reversal:${DAY}:000823`);
  });

  it("任一数据缺失 → 不报", () => {
    expect(detectStockReversal(base({ profile: null }))).toBeNull();
    expect(detectStockReversal(base({ firstHit: null }))).toBeNull();
    expect(detectStockReversal(base({ latestPct: null }))).toBeNull();
    expect(detectStockReversal(base({ volRatio: null }))).toBeNull();
  });

  it("无名称时标题只有代码，不崩", () => {
    const s = detectStockReversal(base({ name: null }));
    expect(s!.title).toContain("000823");
    expect(s!.title).not.toContain("null");
  });
});

describe("readStockReversals — db 读取", () => {
  function seed(db: Parameters<typeof insDaily>[0], code: string, bars: DayBar[], adj = 1) {
    for (const b of bars) insDaily(db, code, b.date, b.c / adj, { o: b.o / adj, h: b.h / adj, l: b.l / adj, adj });
  }
  const PREV = tradingDays(1)[0];

  it("真超跌票盘中越过昨开且缩量 → 报；高位回调票同样涨幅 → 不报", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "超声电子" });
    insSecurity(t.db, "600000", { name: "浦发银行" });
    seed(t.db, "000823", oversoldBars());
    seed(t.db, "600000", pullbackBars());
    // 昨日全天换手 5%；今日 10:00 累计 1%（外推全天 4% → 0.8×）
    insQuote(t.db, "000823", `${PREV} 15:00:05.000`, 1, { pct: -3, turnover: 5 });
    insQuote(t.db, "600000", `${PREV} 15:00:05.000`, 1, { pct: -3, turnover: 5 });
    insQuote(t.db, "000823", `${DAY} 10:00:00.000`, 1, { pct: 4.2, turnover: 1 });
    insQuote(t.db, "600000", `${DAY} 10:00:00.000`, 1, { pct: 4.2, turnover: 1 });

    const sigs = readStockReversals(t.db, `${DAY} 10:01:00.000`);
    expect(sigs.map(s => s.code)).toEqual(["000823"]);
    expect(sigs[0].name).toBe("超声电子");
    expect(sigs[0].volRatio).toBeCloseTo(0.8, 6);
    t.close();
  });

  it("放量反包被挡：10:00 已换手 2%（外推 8%，昨日 5% 的 1.6×）", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "超声电子" });
    seed(t.db, "000823", oversoldBars());
    insQuote(t.db, "000823", `${PREV} 15:00:05.000`, 1, { pct: -3, turnover: 5 });
    insQuote(t.db, "000823", `${DAY} 10:00:00.000`, 1, { pct: 4.2, turnover: 2 });
    expect(readStockReversals(t.db, `${DAY} 10:01:00.000`)).toHaveLength(0);
    t.close();
  });

  it("昨日无快照（换手无从比较）→ 不报", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "超声电子" });
    seed(t.db, "000823", oversoldBars());
    insQuote(t.db, "000823", `${DAY} 10:00:00.000`, 1, { pct: 4.2, turnover: 1 });
    expect(readStockReversals(t.db, `${DAY} 10:01:00.000`)).toHaveLength(0);
    t.close();
  });

  it("开盘头几分钟量能外推不可信 → 先不报，后续快照进来再判", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "超声电子" });
    seed(t.db, "000823", oversoldBars());
    insQuote(t.db, "000823", `${PREV} 15:00:05.000`, 1, { pct: -3, turnover: 5 });
    insQuote(t.db, "000823", `${DAY} 09:35:00.000`, 1, { pct: 4.2, turnover: 0.2 });
    expect(readStockReversals(t.db, `${DAY} 09:36:00.000`)).toHaveLength(0);
    insQuote(t.db, "000823", `${DAY} 10:00:00.000`, 1, { pct: 5, turnover: 1 });
    const sigs = readStockReversals(t.db, `${DAY} 10:01:00.000`);
    expect(sigs).toHaveLength(1);
    // 首达标时点仍是 09:35 那一张
    expect(sigs[0].body).toContain("09:35");
    t.close();
  });

  it("高开已兑现的票被挡在门外（首时点 +11%，后回落到 +7% 也不报）", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "高开票" });
    seed(t.db, "000823", oversoldBars());
    insQuote(t.db, "000823", `${PREV} 15:00:05.000`, 1, { pct: -3, turnover: 5 });
    insQuote(t.db, "000823", `${DAY} 09:35:00.000`, 1, { pct: 11.3, turnover: 0.5 });
    insQuote(t.db, "000823", `${DAY} 10:05:00.000`, 1, { pct: 7, turnover: 1 });
    expect(readStockReversals(t.db, `${DAY} 10:06:00.000`)).toHaveLength(0);
    t.close();
  });

  it("asOf 截断：10:00 问，看不到 10:05 才出现的反包", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "超声电子" });
    seed(t.db, "000823", oversoldBars());
    insQuote(t.db, "000823", `${PREV} 15:00:05.000`, 1, { pct: -3, turnover: 5 });
    insQuote(t.db, "000823", `${DAY} 09:50:00.000`, 1, { pct: 1, turnover: 0.8 });
    insQuote(t.db, "000823", `${DAY} 10:05:00.000`, 1, { pct: 4.5, turnover: 1 });
    expect(readStockReversals(t.db, `${DAY} 10:00:00.000`)).toHaveLength(0);
    expect(readStockReversals(t.db, `${DAY} 10:06:00.000`)).toHaveLength(1);
    t.close();
  });

  it("日线里存的是原始价、中途除过权 → 复权后画像不变（不把除权缺口当暴跌）", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "超声电子" });
    const bars = oversoldBars();
    // 前 30 根按原始价存（除权前价格是后复权价的 1/1 —— 因子 1），后 31 根除权后价格减半、因子 2
    bars.forEach((b, i) => {
      const adj = i < 30 ? 1 : 2;
      insDaily(t.db, "000823", b.date, b.c / adj, { o: b.o / adj, h: b.h / adj, l: b.l / adj, adj });
    });
    insQuote(t.db, "000823", `${PREV} 15:00:05.000`, 1, { pct: -3, turnover: 5 });
    insQuote(t.db, "000823", `${DAY} 10:00:00.000`, 1, { pct: 4.2, turnover: 1 });
    const sigs = readStockReversals(t.db, `${DAY} 10:01:00.000`);
    expect(sigs).toHaveLength(1);
    expect(sigs[0].score).toBe(oversoldProfile(bars)!.score);
    t.close();
  });

  it("上涨票近期 10 送 10 除权：原始价腰斩不能被当成超跌", () => {
    const t = makeTempDb();
    insSecurity(t.db, "600000", { name: "除权票" });
    const bars = pullbackBars();
    // 倒数第 8 根起除权：原始价减半、因子 2。不复权的话 5 日跌幅、MA20 偏离、60 日位置全会被打穿
    bars.forEach((b, i) => {
      const adj = i < bars.length - 8 ? 1 : 2;
      insDaily(t.db, "600000", b.date, b.c / adj, { o: b.o / adj, h: b.h / adj, l: b.l / adj, adj });
    });
    insQuote(t.db, "600000", `${PREV} 15:00:05.000`, 1, { pct: -3, turnover: 5 });
    insQuote(t.db, "600000", `${DAY} 10:00:00.000`, 1, { pct: 4.2, turnover: 1 });
    expect(readStockReversals(t.db, `${DAY} 10:01:00.000`)).toHaveLength(0);
    t.close();
  });

  it("昨日停牌（个股最后一根日线早于全市场昨日）→ 那根大跌不算昨日，不报", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "停牌票" });
    insSecurity(t.db, "600000", { name: "陪跑" });
    // 000823 的 61 根日线截止到 PREV 的前一天：PREV 当天它停牌、没有日线
    seed(t.db, "000823", oversoldBars(PREV));
    seed(t.db, "600000", pullbackBars());   // 让全市场 MAX(date) = PREV
    insQuote(t.db, "000823", `${PREV} 15:00:05.000`, 1, { pct: 0, turnover: 5 });
    insQuote(t.db, "000823", `${DAY} 10:00:00.000`, 1, { pct: 4.2, turnover: 1 });
    expect(readStockReversals(t.db, `${DAY} 10:01:00.000`)).toHaveLength(0);
    t.close();
  });

  it("ST / *ST 票不报：涨跌幅 5%、退市风险真实，超跌不是错杀", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "*ST超声" });
    seed(t.db, "000823", oversoldBars());
    insQuote(t.db, "000823", `${PREV} 15:00:05.000`, 1, { pct: -3, turnover: 5 });
    insQuote(t.db, "000823", `${DAY} 10:00:00.000`, 1, { pct: 4.2, turnover: 1 });
    expect(readStockReversals(t.db, `${DAY} 10:01:00.000`)).toHaveLength(0);
    t.db.prepare(`UPDATE security SET name = ? WHERE code = ?`).run("超声电子", "000823");
    expect(readStockReversals(t.db, `${DAY} 10:01:00.000`)).toHaveLength(1);
    t.close();
  });

  it("日线不足 → 不报", () => {
    const t = makeTempDb();
    insSecurity(t.db, "000823", { name: "次新" });
    seed(t.db, "000823", oversoldBars().slice(10));
    insQuote(t.db, "000823", `${PREV} 15:00:05.000`, 1, { pct: -3, turnover: 5 });
    insQuote(t.db, "000823", `${DAY} 10:00:00.000`, 1, { pct: 4.2, turnover: 1 });
    expect(readStockReversals(t.db, `${DAY} 10:01:00.000`)).toHaveLength(0);
    t.close();
  });
});
