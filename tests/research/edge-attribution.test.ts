import { afterEach, describe, expect, it } from "vitest";
import { makeTempDb, type TempDb } from "../pit/helpers";
import {
  ENTRY_EXIT_OFFSET, baseFeatures, bucketOf, captureSplit, entryCompare, runEdgeAttribution, verdictOf, type Bar,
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

describe("captureSplit", () => {
  const at = (n: number) => (k: number) => (k < n ? k : undefined);
  it("隔夜跳空 = T+1 开盘 / 基准日收盘；之后 = T+k 收盘 / T+1 开盘", () => {
    const bars = [bar("d0", 10), bar("d1", 11.5, { o: 11, h: 11.6, l: 10.9 }), bar("d2", 12), bar("d3", 13.2)];
    const r = captureSplit(bars, 0, at(4))!;
    expect(r.gap).toBeCloseTo(10, 9);
    expect(r.o2c[0]).toBeCloseTo((11.5 / 11 - 1) * 100, 9);
    expect(r.o2c[1]).toBeCloseTo(20, 9);
    expect(r.oneWordUp).toBe(false);
  });
  it("T+1 全天一个价且收涨 = 一字涨停；一字跌停不算", () => {
    expect(captureSplit([bar("d0", 10), bar("d1", 11)], 0, at(2))!.oneWordUp).toBe(true);
    expect(captureSplit([bar("d0", 10), bar("d1", 9)], 0, at(2))!.oneWordUp).toBe(false);
  });
  it("没有 T+1：null；没有 T+3：那一格 null", () => {
    expect(captureSplit([bar("d0", 10)], 0, at(1))).toBeNull();
    const r = captureSplit([bar("d0", 10), bar("d1", 11, { h: 11.2 })], 0, at(2))!;
    expect(r.o2c).toEqual([0, null]);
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

    // ④：开盘 = 前收，隔夜跳空超额 0；开盘买 → T+1 收盘 1% − 市场 1/11% − 成本 0.15% ≈ +0.76%
    const cap = text.split("④ 优势吃不吃得到")[1];
    expect(cap).toContain("[全部] 25 条，T+1 一字涨停买不进 0 条");
    expect(cap).toMatch(/隔夜跳空超额：\s+全段 n=25 笔\/25 天\s+日均 \+0\.00%/);
    expect(cap.split("开盘买 → T+1 收盘")[1]).toMatch(/日均 \+0\.76%/);
    expect(cap).toContain("[基准日没涨停] 25 条");
    expect(cap).not.toContain("[基准日涨停（≥9.5%）]");
  });

  it("④：隔夜跳空减市场；一字涨停计数且不进开盘买", () => {
    t = makeTempDb();
    const db = t.db;
    const days = Array.from({ length: 40 }, (_, i) => new Date(Date.UTC(2026, 0, 5) + i * 86400000).toISOString().slice(0, 10));
    const ins = db.prepare(`INSERT INTO kline_daily (code, date, o, h, l, c, vol, adj_factor) VALUES (?, ?, ?, ?, ?, ?, ?, 1.0)`);
    for (let k = 0; k < 10; k++) days.forEach(d => ins.run(`6000${String(k).padStart(2, "0")}`, d, 10, 10.1, 9.9, 10, 1000));
    // 000002：每天高开 5%、盘中不动（不是一字）；000003：每天一字涨停
    let a = 10, b = 10;
    days.forEach(d => {
      a *= 1.05; ins.run("000002", d, a, a * 1.001, a * 0.999, a, 1000);
      b *= 1.1; ins.run("000003", d, b, b, b, b, 1000);
    });
    const pred = db.prepare(
      `INSERT INTO shadow_pred (id, variant_id, source, base_date, decided_on, code, account, trigger_px,
         size, gear, strategy_id, slot_lock, created_at)
       VALUES (?, 'baseline', 'replay', ?, ?, ?, 'x', 1, 0.1, '中性', 's', '{}', ?)`
    );
    for (let i = 10; i < 30; i++) for (const c of ["000002", "000003"]) pred.run(`${c}-${i}`, days[i], days[i], c, days[i]);
    const lines: string[] = [];
    runEdgeAttribution(db, l => lines.push(l));
    const cap = lines.join("\n").split("④ 优势吃不吃得到")[1];
    expect(cap).toContain("[全部] 40 条，T+1 一字涨停买不进 20 条（50%");
    // 市场隔夜跳空 = (5 + 10) / 12 = 1.25% → 000002 超额 3.75%
    const notLu = cap.split("[基准日没涨停]")[1];
    expect(notLu).toMatch(/隔夜跳空超额：\s+全段 n=20 笔\/20 天\s+日均 \+3\.75%/);
    // 开盘买 → T+3：000002 = 1.05²−1 = 10.25%，市场 (10.25 + 21) / 12 ≈ 2.60%，扣 0.15% → +7.50%；000003 买不进不算
    const all = cap.split("[全部]")[1].split("[基准日涨停")[0];
    expect(all.split("开盘买 → T+3 收盘")[1]).toMatch(/全段 n=20 笔\/20 天\s+日均 \+7\.50%/);

    // ⑤：分桶量开盘买之后的超额。000002 基准日涨 5% 落 3~7% 桶 = +7.50%；000003 全是一字，涨停桶空
    const five = lines.join("\n").split("⑤ 哪一类推荐开盘买进去还能赚")[1].split("判读：")[0];
    expect(five).toMatch(/3~7%\s+n=\s+20 \/\s+20天\s+超额\s+\+7\.50%/);
    expect(five).not.toContain("≥9.5%(涨停)");
    // 同一份 ③ 用的是收盘 → 收盘：两只票都在
    const three = lines.join("\n").split("③ 哪一类推荐好")[1].split("④ 优势吃不吃得到")[0];
    expect(three).toContain("≥9.5%(涨停)");
  });

  it("推荐区间取最早 / 最晚基准日，不取按代码读出来的首尾", () => {
    t = makeTempDb();
    const db = t.db;
    const days = Array.from({ length: 40 }, (_, i) => new Date(Date.UTC(2026, 0, 5) + i * 86400000).toISOString().slice(0, 10));
    const ins = db.prepare(`INSERT INTO kline_daily (code, date, o, h, l, c, vol, adj_factor) VALUES (?, ?, ?, ?, ?, ?, ?, 1.0)`);
    for (const c of ["000001", "000002", "600000"]) days.forEach(d => ins.run(c, d, 10, 10.1, 9.9, 10, 1000));
    const pred = db.prepare(
      `INSERT INTO shadow_pred (id, variant_id, source, base_date, decided_on, code, account, trigger_px,
         size, gear, strategy_id, slot_lock, created_at)
       VALUES (?, 'baseline', 'replay', ?, ?, ?, 'x', 1, 0.1, '中性', 's', '{}', ?)`
    );
    // 先读到的 000001 推荐在后面，后读到的 000002 推荐在前面
    for (let i = 20; i < 30; i++) pred.run(`a${i}`, days[i], days[i], "000001", days[i]);
    for (let i = 5; i < 10; i++) pred.run(`b${i}`, days[i], days[i], "000002", days[i]);
    const lines: string[] = [];
    runEdgeAttribution(db, l => lines.push(l));
    expect(lines.join("\n")).toContain(`15 条，${days[5]} ~ ${days[29]}`);
  });

  it("没有影子盘推荐时只给一句话", () => {
    t = makeTempDb();
    const lines: string[] = [];
    runEdgeAttribution(t.db, l => lines.push(l));
    expect(lines).toEqual(["影子盘还没有推荐"]);
  });
});
