import { afterEach, describe, expect, it } from "vitest";
import { makeTempDb, type TempDb } from "../pit/helpers";
import {
  ENTRY_EXIT_OFFSET, baseFeatures, bucketOf, entryCompare, runEdgeAttribution, verdictOf, type Bar,
} from "@/lib/research/edge-attribution";
import { halvesStat, type DayObs } from "@/lib/stats/clustered";

const bar = (date: string, c: number, extra: Partial<Bar> = {}): Bar =>
  ({ date, o: c, h: c, l: c, c, vol: 100, ...extra });

describe("baseFeatures", () => {
  it("只用基准日及之前的 K 线；不够长的特征给 null", () => {
    const bars = Array.from({ length: 21 }, (_, i) => bar(`d${i}`, 10 + i, { h: 10 + i + 0.5, vol: i === 20 ? 300 : 100 }));
    const f = baseFeatures(bars, 20);
    expect(f.pct).toBeCloseTo((30 / 29 - 1) * 100, 6);
    expect(f.ret5).toBeCloseTo((30 / 25 - 1) * 100, 6);
    expect(f.dist20).toBeCloseTo((30 / 30.5 - 1) * 100, 6);
    expect(f.volRatio).toBeCloseTo(3, 6);
    // 改基准日之后的 K 线，特征不变（不偷看）
    const later = [...bars, bar("d21", 99, { h: 200, vol: 9999 })];
    expect(baseFeatures(later, 20)).toEqual(f);
    expect(baseFeatures(bars, 3)).toMatchObject({ ret5: null, dist20: null, volRatio: null });
  });
});

describe("entryCompare", () => {
  // 基准日收盘 10；T+1 开 10、最低 9.6；触发价 9.7（低吸）
  const mk = (exitC: number, t1: Partial<Bar> = {}): Bar[] => {
    const bs = [bar("b", 10), bar("t1", 10, { o: 10, h: 10.2, l: 9.6, c: 10, ...t1 })];
    for (let k = 2; k <= ENTRY_EXIT_OFFSET; k++) bs.push(bar(`t${k}`, k === ENTRY_EXIT_OFFSET ? exitC : 10, { h: 10.1, l: 9.9 }));
    return bs;
  };

  it("低吸挂单按 min(开盘, 触发价) 成交，开盘买按开盘价，同日离场，各扣成本", () => {
    const r = entryCompare(mk(11), 0, 9.7, "低吸", 0.15)!;
    expect(r.filled).toBe(true);
    expect(r.trigger).toBeCloseTo((11 / 9.7 - 1) * 100 - 0.15, 6);
    expect(r.open).toBeCloseTo((11 / 10 - 1) * 100 - 0.15, 6);
  });

  it("窗口内多次碰到触发价：按第一次成交，不挑后面更低的价", () => {
    const bs = mk(11);
    bs[3] = bar("t3", 9, { o: 9, h: 9.1, l: 8.5 });   // T+3 开盘就低于触发价
    const r = entryCompare(bs, 0, 9.7, "低吸", 0)!;
    expect(r.trigger).toBeCloseTo((11 / 9.7 - 1) * 100, 6);
  });

  it("窗口内没回落到触发价：挂单记 0（空仓），不是亏损", () => {
    const r = entryCompare(mk(8, { l: 9.9 }), 0, 9.0, "低吸", 0.15)!;
    expect(r.filled).toBe(false);
    expect(r.trigger).toBe(0);
    expect(r.open).toBeCloseTo((8 / 10 - 1) * 100 - 0.15, 6);
  });

  it("T+1 一字涨停：开盘买不进记 0", () => {
    const r = entryCompare(mk(12, { o: 11, h: 11, l: 11, c: 11 }), 0, 9.7, "低吸", 0.15)!;
    expect(r.open).toBe(0);
  });

  it("离场日还没到：null（不猜）", () => {
    expect(entryCompare(mk(11).slice(0, ENTRY_EXIT_OFFSET), 0, 9.7, "低吸", 0)).toBeNull();
  });
});

describe("bucketOf / verdictOf", () => {
  it("左闭右开分桶，null 不入桶", () => {
    const L = ["<0", "0~5", "≥5"];
    expect(bucketOf(-0.1, [0, 5], L)).toBe("<0");
    expect(bucketOf(0, [0, 5], L)).toBe("0~5");
    expect(bucketOf(5, [0, 5], L)).toBe("≥5");
    expect(bucketOf(null, [0, 5], L)).toBeNull();
  });

  it("|t|≥3 且两段同号 = 强；|t|≥2 = 可信；两段反号一律不算", () => {
    const days = Array.from({ length: 40 }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`);
    const strong: DayObs[] = days.map((d, i) => ({ day: d, ret: 1 + (i % 2 ? 0.3 : -0.3) }));
    expect(verdictOf(halvesStat(strong))).toBe("强");
    const flip: DayObs[] = days.map((d, i) => ({ day: d, ret: (i < 20 ? 1 : -1) + (i % 2 ? 0.1 : -0.1) }));
    expect(verdictOf(halvesStat(flip))).toBe("");
  });
});

describe("runEdgeAttribution", () => {
  let t: TempDb | null = null;
  afterEach(() => { t?.close(); t = null; });

  it("推荐的票跑赢全市场时 ① 给正超额；三节都出、不抛", () => {
    t = makeTempDb();
    const db = t.db;
    const days = Array.from({ length: 60 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 0, 5) + i * 86400000);
      return d.toISOString().slice(0, 10);
    });
    const ins = db.prepare(
      `INSERT INTO kline_daily (code, date, o, h, l, c, vol, adj_factor) VALUES (?, ?, ?, ?, ?, ?, ?, 1.0)`
    );
    // 10 只横盘票当市场；000001 每天涨 1%
    for (let k = 0; k < 10; k++) {
      const code = `6000${String(k).padStart(2, "0")}`;
      days.forEach(d => ins.run(code, d, 10, 10.1, 9.9, 10, 1000));
    }
    let px = 10;
    days.forEach(d => { ins.run("000001", d, px, px * 1.01, px * 0.98, px * 1.01, 1000); px *= 1.01; });
    const pred = db.prepare(
      `INSERT INTO shadow_pred (id, variant_id, source, base_date, decided_on, code, account, trigger_px,
         size, gear, strategy_id, slot_lock, created_at)
       VALUES (?, 'baseline', 'replay', ?, ?, '000001', 'x', ?, 0.1, '中性', 's', '{}', ?)`
    );
    for (let i = 25; i < 50; i++) pred.run(`p${i}`, days[i], days[i], 1, days[i]);

    const lines: string[] = [];
    runEdgeAttribution(db, l => lines.push(l));
    const text = lines.join("\n");
    for (const h of ["① 选得对不对", "② 等回落再买值不值", "③ 哪一类推荐好"]) expect(text).toContain(h);
    const t3 = text.split("[T+3]")[1];
    // 1.01^3−1 = 3.03%；市场等权含 000001 自己（11 只里 1 只涨）≈ 0.28% → 超额 ≈ 2.75%
    expect(t3).toMatch(/全段 n=25 笔\/25 天\s+日均 \+2\.75%/);
  });

  it("没有影子盘推荐时只给一句话", () => {
    t = makeTempDb();
    const lines: string[] = [];
    runEdgeAttribution(t.db, l => lines.push(l));
    expect(lines).toEqual(["影子盘还没有推荐"]);
  });
});
