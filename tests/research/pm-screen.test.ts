import { afterEach, describe, expect, it } from "vitest";
import { makeTempDb, type TempDb } from "../pit/helpers";
import { PM_IDEAS, runPmScreen, type PmFeat, type PmIdea } from "@/lib/research/pm-screen";

const idea = (id: string) => PM_IDEAS.find(i => i.id === id)!;
const feat = (o: Partial<PmFeat>): PmFeat =>
  ({ code: "600000", pct: 0, limitPct: 10, nearHigh: null, lateMom: null, dayMom: null, vr: null, ...o });

describe("打分规则", () => {
  it("强势未封：3% 起、到涨停九成为止（创业板按 20%）", () => {
    expect(idea("strong").score(feat({ pct: 2.9 }))).toBeNull();
    expect(idea("strong").score(feat({ pct: 5 }))).toBe(5);
    expect(idea("strong").score(feat({ pct: 9 }))).toBeNull();
    expect(idea("strong").score(feat({ pct: 15, limitPct: 20 }))).toBe(15);
  });
  it("对照组只收逼近涨停的；弱势不收贴跌停的", () => {
    expect(idea("nearLimit").score(feat({ pct: 8.9 }))).toBeNull();
    expect(idea("nearLimit").score(feat({ pct: 9.2 }))).toBe(9.2);
    expect(idea("weak").score(feat({ pct: -8.9 }))).toBe(8.9);
    expect(idea("weak").score(feat({ pct: -9.1 }))).toBeNull();
  });
});

describe("runPmScreen", () => {
  let t: TempDb | null = null;
  afterEach(() => { t?.close(); t = null; });

  it("14:30 选 14:30 买、次日 10:40 卖，减同窗口可选范围；ST / 流动性不够 / 停牌 / 贴涨停不进；时点之后的快照不用", () => {
    t = makeTempDb();
    const db = t.db;
    const days = Array.from({ length: 160 }, (_, i) => new Date(Date.UTC(2026, 0, 5) + i * 86400000).toISOString().slice(0, 10));
    const k = db.prepare(`INSERT INTO kline_daily (code, date, o, h, l, c, vol, adj_factor) VALUES (?, ?, 10, 10, 10, 10, ?, 1.0)`);
    const q = db.prepare(`INSERT INTO quote_snapshot (ts, code, price, pct, turnover, quote_ts) VALUES (?, ?, ?, ?, ?, ?)`);
    const snap = (d: string, hm: string, code: string, price: number, pct: number, turnover: number | null = null, qts?: string) =>
      q.run(`${d} ${hm}:00.000`, code, price, pct, turnover, qts ?? `${d.replace(/-/g, "")}${hm.replace(":", "")}00`);
    const market = Array.from({ length: 10 }, (_, j) => `6000${String(j).padStart(2, "0")}`);
    const all = [...market, "000001", "000002", "000003", "000004", "600099"];
    for (const d of days) for (const c of all) k.run(c, d, c === "600099" ? 100 : 1e7);
    db.prepare(`INSERT INTO security (code, name) VALUES ('000003', '*ST三')`).run();

    const snapDays = days.slice(140);
    let pm = 10;
    snapDays.forEach((d, i) => {
      for (const c of market) for (const hm of ["09:38", "10:38", "13:58", "14:28", "15:00"]) snap(d, hm, c, 10, 0, 1);
      // 000001：次日 10:40 比当天 14:30 高 2%，当天 14:30 再比 10:40 高 1%
      const am = i === 0 ? 10 : pm * 1.02;
      pm = am * 1.01;
      snap(d, "09:38", "000001", pm / 1.04, 1);
      snap(d, "10:38", "000001", am, 1);
      snap(d, "11:00", "000001", pm * 1.02, 6);          // 日内最高在上午
      snap(d, "13:58", "000001", pm / 1.01, 4);
      snap(d, "14:28", "000001", pm, 5, 3);
      snap(d, "14:45", "000001", pm * 1.5, 9);           // 14:30 之后：不该被取到
      snap(d, "15:00", "000001", pm, 5, 2);
      snap(d, "14:28", "000002", 11, 9.9);               // 贴涨停：买不进
      snap(d, "14:28", "000003", 10.5, 5);               // ST
      snap(d, "14:28", "600099", 10.5, 5);               // 成交额不够
      snap(d, "14:28", "000004", 10.5, 5, null, "20250101150000"); // 停牌旧价
      for (const c of ["000002", "000003", "600099", "000004"]) snap(d, "10:38", c, 10, 0);
    });

    const seen: Array<{ code: string; f: PmFeat }> = [];
    const probe: PmIdea = { id: "probe", name: "探针", why: "", control: true, score: f => { seen.push({ code: f.code, f: { ...f } }); return null; } };
    const lines: string[] = [];
    runPmScreen(db, l => lines.push(l), { ideas: [idea("strong"), probe] });
    const text = lines.join("\n");

    // 可选范围：10 只横盘 + 000001，20 天
    expect(text).toContain("共 220 个票日；贴涨停买不进 20 个");
    expect(new Set(seen.map(s => s.code))).toEqual(new Set([...market, "000001"]));
    // 次日 10:40 卖：+2%；市场 2/11%；扣 0.15% → +1.67%（最后一天没有次日，19 天）
    // 次日 14:30 卖：1.02 × 1.01 − 1 = 3.02%；市场 /11；扣成本 → +2.60%
    const row = text.split("\n").find(l => l.includes("当天强势未封"))!;
    expect(row).toMatch(/当天强势未封\s+19\s+\+1\.67% t\S+\s+\+1\.67% t\S+\s+\+1\.67% t\S+\s+\+2\.60% t\S+/);
    expect(row).toMatch(/过线$/);
    expect(text).toContain("目前过线：当天强势未封");
    expect(text).toContain("⚠ 快照只有 20 天");

    // 特征：日内最高取 14:30 及以前（11:00 那笔），14:45 那笔不算；开盘 → 14:30 = 4%；14:00 → 14:30 = 1%
    const f1 = seen.filter(s => s.code === "000001").map(s => s.f);
    expect(f1[0].nearHigh).toBeCloseTo(1 / 1.02, 6);
    expect(f1[0].dayMom).toBeCloseTo(4, 6);
    expect(f1[0].lateMom).toBeCloseTo(1, 6);
    expect(f1[0].pct).toBe(5);
    // 量比：14:30 换手 3 / 前几天全天换手 2；前面不足 3 天时为 null
    expect(f1.slice(0, 3).map(f => f.vr)).toEqual([null, null, null]);
    expect(f1[3].vr).toBeCloseTo(1.5, 6);
  });
});
