import { describe, expect, it } from "vitest";
import {
  BP, computeBuyPoints, confirmPoints, marketPanic, resonance, stallAt, stockPanic, type DayBar,
} from "@/lib/signals/buy-points";
import { appendLive } from "@/lib/ui/adapters/buy-points";

/** 生成交易日序列（跳过周末不重要，按自然日递增即可） */
function dates(n: number, start = "2026-01-01"): string[] {
  const t0 = Date.parse(`${start}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => new Date(t0 + i * 86400000).toISOString().slice(0, 10));
}

/** 由收盘价序列造 K 线：开盘 = 前收，高低各 ±0.5%，量给定 */
function bars(closes: number[], vols?: number[], start?: string): DayBar[] {
  const ds = dates(closes.length, start);
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1];
    return { date: ds[i], o, h: Math.max(o, c) * 1.005, l: Math.min(o, c) * 0.995, c, vol: vols?.[i] ?? 1000 };
  });
}

/** 小幅震荡（±0.5%）的基底 */
function wiggle(n: number, p0 = 100): number[] {
  const out: number[] = [];
  let p = p0;
  for (let i = 0; i < n; i++) { p *= i % 2 === 0 ? 1.005 : 0.995; out.push(p); }
  return out;
}

describe("大盘恐慌", () => {
  it("跌幅与跌停家数同时 ≥ 基准 2 倍才触发", () => {
    const c = wiggle(80);
    c.push(c[c.length - 1] * 0.97);        // 当天跌 3%，基准最深 ≈ 0.5%
    const sh = bars(c);
    const dt = new Map(sh.map(b => [b.date, 10]));
    const last = sh[sh.length - 1].date;
    dt.set(last, 15);                       // 跌停 15 家：没到 2×10 且低于下限 → 不触发
    expect(marketPanic(sh, dt)).toEqual([]);
    dt.set(last, 80);                       // 80 ≥ 2×10 且 ≥ 30
    const got = marketPanic(sh, dt);
    expect(got.map(p => p.date)).toEqual([last]);
    expect(got[0].scope).toBe("大盘");
  });

  it("没有当天跌停家数就不判", () => {
    const c = wiggle(80); c.push(c[c.length - 1] * 0.95);
    const sh = bars(c);
    const dt = new Map(sh.slice(0, -1).map(b => [b.date, 10]));
    expect(marketPanic(sh, dt)).toEqual([]);
  });
});

describe("个股恐慌", () => {
  it("要放量", () => {
    const c = wiggle(80); c.push(c[c.length - 1] * 0.93);
    const quiet = bars(c);
    expect(stockPanic(quiet)).toEqual([]);
    const v = c.map(() => 1000); v[v.length - 1] = 3000;
    expect(stockPanic(bars(c, v)).length).toBe(1);
  });
});

/** 下跌 → 低点放量 → 之后 4 天不创新低且缩量 */
function stallSeries(): { c: number[]; v: number[] } {
  const c = wiggle(50, 120);
  const v = c.map(() => 1000);
  let p = c[c.length - 1];
  for (let i = 0; i < 10; i++) { p *= 0.98; c.push(p); v.push(1200); }   // 下降途中
  p *= 0.97; c.push(p); v.push(2500);                                   // 低点，放量
  for (let i = 0; i < 4; i++) { p *= 1.004; c.push(p); v.push(600); }   // 缩量不创新低
  return { c, v };
}

describe("止跌 / 共振", () => {
  it("低点后第 3 天起成立，第 2 天不成立", () => {
    const { c, v } = stallSeries();
    const b = bars(c, v);
    const low = c.length - 5;
    expect(stallAt(b, low + 2)).toBe(false);
    expect(stallAt(b, low + 3)).toBe(true);
  });

  it("四个指数同一天都止跌才算共振，只标第一天", () => {
    const { c, v } = stallSeries();
    const idx = { sh000001: bars(c, v), sz399001: bars(c, v), sz399006: bars(c, v), sh000688: bars(c, v) };
    const got = resonance(idx);
    expect(got.length).toBe(1);
    expect(got[0].date).toBe(idx.sh000001[c.length - 2].date);
    // 科创50 一路创新低 → 没有共振
    const down = wiggle(50, 120); let p = down[down.length - 1];
    for (let i = 0; i < 15; i++) { p *= 0.98; down.push(p); }
    expect(resonance({ ...idx, sh000688: bars(down) })).toEqual([]);
  });
});

describe("确认性买点", () => {
  function setup(nextVol: number | null) {
    const c = wiggle(30);
    const v = c.map(() => 1000);
    const left = 25;
    let p = c[c.length - 1];
    c.push(p * 1.05); v.push(2000);                // 中阳 5%，量 2 倍
    if (nextVol !== null) { p = c[c.length - 1]; c.push(p * 1.01); v.push(nextVol); }
    const b = bars(c, v);
    return { b, leftDate: b[left].date, yangDate: b[30].date };
  }

  it("次日续量 = 成立；次日缩回 = 量未持续；最后一根 = 待次日确认", () => {
    let s = setup(1500);
    expect(confirmPoints(s.b, [s.leftDate], 0.04, "个股")).toMatchObject([{ date: s.yangDate, state: "成立" }]);
    s = setup(800);
    expect(confirmPoints(s.b, [s.leftDate], 0.04, "个股")[0].state).toBe("量未持续");
    s = setup(null);
    expect(confirmPoints(s.b, [s.leftDate], 0.04, "个股")[0].state).toBe("待次日确认");
  });

  it("没有左侧信号、或左侧信号超过 10 天，都不算", () => {
    const s = setup(1500);
    expect(confirmPoints(s.b, [], 0.04, "个股")).toEqual([]);
    expect(confirmPoints(s.b, [s.b[30 - BP.confirmWithin - 1].date], 0.04, "个股")).toEqual([]);
  });

  it("主板涨幅不到 4% 不算中阳", () => {
    const s = setup(1500);
    expect(confirmPoints(s.b, [s.leftDate], 0.06, "个股")).toEqual([]);
  });
});

describe("computeBuyPoints", () => {
  it("汇总：最新一根的买点与待确认的左侧信号", () => {
    const { c, v } = stallSeries();
    const stock = bars(c, v);
    const idx = { sh000001: bars(c, v), sz399001: bars(c, v), sz399006: bars(c, v), sh000688: bars(c, v) };
    const r = computeBuyPoints({ stock, board: "主板", indices: idx, limitDown: new Map() });
    expect(r.asOf).toBe(stock[stock.length - 1].date);
    expect(r.points.some(p => p.kind === "共振")).toBe(true);
    expect(r.points.some(p => p.kind === "止跌" && p.scope === "个股")).toBe(true);
    expect(r.pendingLeft.length).toBeGreaterThan(0);
  });
});

describe("appendLive", () => {
  const hist: DayBar[] = [
    { date: "2026-12-30", o: 20, h: 21, l: 19, c: 20, vol: 1 },
    { date: "2026-12-31", o: 20, h: 22, l: 20, c: 22, vol: 1 },
  ];
  it("按共同最后一天缩放到后复权口径，只接更新的那几根", () => {
    const live = [
      { ts: "2026-12-31", o: 10, h: 11, l: 10, c: 11, vol: 5 },
      { ts: "2027-01-04", o: 11, h: 12.1, l: 11, c: 12.1, vol: 7 },
    ];
    const r = appendLive(hist, live);
    expect(r.appended).toBe(true);
    expect(r.bars.length).toBe(3);
    expect(r.bars[2].c).toBeCloseTo(24.2);
    expect(r.bars[2].vol).toBe(7);
  });
  it("没有共同日期就不接（宁可不实时也不接错口径）", () => {
    const r = appendLive(hist, [{ ts: "2027-01-04", o: 1, h: 1, l: 1, c: 1, vol: 1 }]);
    expect(r).toEqual({ bars: hist, appended: false });
  });
});
