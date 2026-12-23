import { afterEach, describe, expect, it } from "vitest";
import { makeTempDb, type TempDb } from "../pit/helpers";
import { RULE, buildCtx, isCandidate, runTrendPool, trendFlags } from "@/lib/research/trend-pool";
import type { Bar } from "@/lib/research/edge-attribution";

const day = (i: number) => new Date(Date.UTC(2019, 0, 1) + i * 86400000).toISOString().slice(0, 10);

/** 价格序列 → K 线；vol 可逐根给 */
function series(px: number[], vol: (i: number) => number | null = () => 1000): Bar[] {
  return px.map((c, i) => ({ date: day(i), o: c, h: c * 1.005, l: c * 0.995, c, vol: vol(i) }));
}

/** 一段"曾经强过 → 回落筑底 → 温和上涨"的走势：满足备胎全部条件 */
function healthyUptrend(): { bars: Bar[]; i: number } {
  const px: number[] = [];
  let p = 10;
  for (let i = 0; i < 300; i++) px.push(p);                       // 平台
  for (let k = 0; k < 4; k++) { p *= 1.1; px.push(p); px.push(p); } // 4 个涨停
  for (let i = 0; i < 300; i++) { p *= 0.997; px.push(p); }        // 长期回落到低位
  for (let i = 0; i < 60; i++) { p *= 1.003; px.push(p); }         // 慢慢走上来
  const n = px.length;
  const bars = series(px, i => (i >= n - 5 ? 1500 : 1000));       // 最近 5 天温和放量
  // 涨停日收在最高价
  const out = bars.map((b, k) => (k > 0 && b.c / bars[k - 1].c > 1.09 ? { ...b, h: b.c } : b));
  return { bars: out, i: n - 1 };
}

describe("buildCtx", () => {
  it("滚动三年高低点与逐根暴力算一致", () => {
    const px = Array.from({ length: 1200 }, (_, i) => 10 + Math.sin(i / 37) * 3 + (i % 11) * 0.1);
    const bars = series(px);
    const ctx = buildCtx("600000", bars);
    for (const i of [0, 10, 749, 750, 751, 999, 1199]) {
      let lo = Infinity, hi = -Infinity;
      for (let j = Math.max(0, i - RULE.posLookback + 1); j <= i; j++) { lo = Math.min(lo, bars[j].l); hi = Math.max(hi, bars[j].h); }
      expect(ctx.lo[i]).toBeCloseTo(lo, 9);
      expect(ctx.hi[i]).toBeCloseTo(hi, 9);
    }
  });

  it("涨停按板块幅度认：主板 +10% 收最高算，创业板 +10% 不算", () => {
    const bars = series([10, 11, 11]);
    bars[1].h = bars[1].c;
    expect(buildCtx("600000", bars).lu[2]).toBe(1);
    expect(buildCtx("300001", bars).lu[2]).toBe(0);
  });

  it("成交量缺一天只影响覆盖到它的窗口，不污染之后", () => {
    const px = Array.from({ length: 400 }, (_, i) => 10 + i * 0.01);
    const bars = series(px, i => (i === 100 ? null : 1000));
    const ctx = buildCtx("600000", bars);
    expect(trendFlags(bars, 399, ctx)).not.toBeNull();
    const gap = series(px, i => (i === 396 ? null : 1000));
    const g = buildCtx("600000", gap);
    expect(trendFlags(gap, 399, g)).toBeNull();      // 5 日均量窗口覆盖到缺失那天
    expect(trendFlags(gap, 395, g)).not.toBeNull();  // 缺失之前的日子不受影响
  });
});

describe("trendFlags", () => {
  it("健康上涨：备胎全部条件满足", () => {
    const { bars, i } = healthyUptrend();
    const f = trendFlags(bars, i, buildCtx("600000", bars))!;
    expect(f).toMatchObject({ strongPast: true, dailyUp: true, accelerating: false, weeklyUp: true, lowPosition: true });
    expect(isCandidate(f)).toBe(true);
  });

  it("最后几天急拉：判成加速段", () => {
    const { bars, i } = healthyUptrend();
    for (let k = i - 2; k <= i; k++) bars[k] = { ...bars[k], c: bars[k].c * 1.15, h: bars[k].c * 1.16 };
    const f = trendFlags(bars, i, buildCtx("600000", bars))!;
    expect(f.accelerating).toBe(true);
    expect(isCandidate(f)).toBe(false);
  });

  it("没量（缩量上涨）不算日线上涨", () => {
    const { bars, i } = healthyUptrend();
    for (let k = i - 4; k <= i; k++) bars[k] = { ...bars[k], vol: 1000 };
    expect(trendFlags(bars, i, buildCtx("600000", bars))!.dailyUp).toBe(false);
  });

  it("过去没涨停过：不进冷宫", () => {
    const { bars, i } = healthyUptrend();
    const flat = bars.map(b => ({ ...b, h: b.c * 1.005 }));   // 涨停日不再收在最高价
    expect(trendFlags(flat, i, buildCtx("600000", flat))!.strongPast).toBe(false);
  });

  it("离 5 日线 >5% 但离 20 日线 ≤10%：仍算加速", () => {
    const { bars, i } = healthyUptrend();
    bars[i] = { ...bars[i], c: bars[i - 1].c * 1.065, h: bars[i - 1].c * 1.07 };
    const ma = (n: number) => bars.slice(i - n + 1, i + 1).reduce((a, b) => a + b.c, 0) / n;
    expect(bars[i].c / ma(20) - 1).toBeLessThanOrEqual(0.1);
    expect(bars[i].c / ma(5) - 1).toBeGreaterThan(0.05);
    expect(trendFlags(bars, i, buildCtx("600000", bars))!.accelerating).toBe(true);
  });

  it("长期下跌后刚反弹：日线起来了，60 日线还在往下 → 周线不算上涨", () => {
    const px: number[] = [];
    let p = 20;
    for (let i = 0; i < 400; i++) { p *= 0.995; px.push(p); }
    for (let i = 0; i < 25; i++) { p *= 1.004; px.push(p); }
    const bars = series(px, i => (i >= px.length - 5 ? 1500 : 1000));
    const f = trendFlags(bars, px.length - 1, buildCtx("600000", bars))!;
    expect(f.dailyUp).toBe(true);
    expect(f.weeklyUp).toBe(false);
  });

  it("上市不满一年判不了", () => {
    const bars = series(Array.from({ length: 200 }, () => 10));
    expect(trendFlags(bars, 199, buildCtx("600000", bars))).toBeNull();
  });
});

describe("runTrendPool", () => {
  let t: TempDb | null = null;
  afterEach(() => { t?.close(); t = null; });

  it("空库与小库都不抛，五层都出", () => {
    t = makeTempDb();
    const lines: string[] = [];
    runTrendPool(t.db, l => lines.push(l));
    expect(lines).toEqual(["没有日线"]);

    const ins = t.db.prepare(`INSERT INTO kline_daily (code, date, o, h, l, c, vol, adj_factor) VALUES (?, ?, ?, ?, ?, ?, ?, 1.0)`);
    for (const code of ["600000", "600001"]) {
      for (let i = 0; i < 1400; i++) {
        const c = 10 + Math.sin(i / 50) * 2;
        const d = new Date(Date.UTC(2018, 6, 1) + i * 86400000).toISOString().slice(0, 10);
        ins.run(code, d, c, c * 1.01, c * 0.99, c, 1000);
      }
    }
    lines.length = 0;
    runTrendPool(t.db, l => lines.push(l));
    const text = lines.join("\n");
    for (const h of ["对照：加速段", "① 备胎", "② 备胎 ∩ 行业共振", "③ 备胎 ∩ 连续被选中", "④ 备胎 ∩ 共振 ∩ 连续"]) {
      expect(text).toContain(h);
    }
  });
});
