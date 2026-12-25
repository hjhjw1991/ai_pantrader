import { afterEach, describe, expect, it } from "vitest";
import { makeTempDb, type TempDb } from "../pit/helpers";
import { bonferroniT, buyable, holdReturn, normInv, runPickArena, type Idea } from "@/lib/research/pick-arena";
import type { Bar } from "@/lib/research/edge-attribution";

const bar = (date: string, o: number, h: number, l: number, c: number): Bar => ({ date, o, h, l, c, vol: 1 });

describe("口径小件", () => {
  it("正态分位与 Bonferroni 门槛", () => {
    expect(normInv(0.975)).toBeCloseTo(1.96, 2);
    expect(normInv(0.5)).toBeCloseTo(0, 6);
    expect(normInv(0.001)).toBeCloseTo(-3.09, 2);
    expect(bonferroniT(1)).toBeCloseTo(1.645, 2);
    expect(bonferroniT(11)).toBeGreaterThan(2.5);
  });
  it("一字涨停两种都买不进；收盘封板只挡尾盘；创业板按 20%", () => {
    expect(buyable("600000", 10, bar("d", 11, 11, 11, 11), "am")).toBe(false);
    expect(buyable("600000", 10, bar("d", 10, 11, 10, 11), "pm")).toBe(false);
    expect(buyable("600000", 10, bar("d", 10, 11, 10, 11), "am")).toBe(true);
    expect(buyable("300001", 10, bar("d", 10, 11, 10, 11), "pm")).toBe(true);
    expect(buyable("600000", 10, bar("d", 10, 11, 10, 10.8), "pm")).toBe(true);
  });
  it("次日买、持有 k 天同口径卖：尾盘 = 收盘，早盘 = OHLC 均价", () => {
    const bars = [bar("a", 10, 10, 10, 10), bar("b", 10, 12, 8, 10), bar("c", 11, 11, 11, 11), bar("d", 12, 14, 10, 12)];
    const at = (o: number) => (o < bars.length ? o : undefined);
    expect(holdReturn("600000", bars, 0, 2, "pm", at)).toBeCloseTo(20);
    expect(holdReturn("600000", bars, 0, 2, "am", at)).toBeCloseTo(20);
    expect(holdReturn("600000", bars, 0, 3, "pm", at)).toBeNull();
  });
});

describe("runPickArena", () => {
  let t: TempDb | null = null;
  afterEach(() => { t?.close(); t = null; });

  function seed() {
    t = makeTempDb();
    const db = t.db;
    const days: string[] = [];
    for (let d = new Date(Date.UTC(2024, 0, 1)); days.length < 320; d = new Date(+d + 864e5)) {
      if (d.getUTCDay() % 6) days.push(d.toISOString().slice(0, 10));
    }
    const k = db.prepare(`INSERT INTO kline_daily (code, date, o, h, l, c, vol, adj_factor) VALUES (?, ?, ?, ?, ?, ?, ?, 1.0)`);
    // 600000~600008 横盘（其中 600008 是 ST）；000001 每天涨 1%；600009 横盘但成交额太小
    for (let j = 0; j < 9; j++) days.forEach(d => k.run(`60000${j}`, d, 10, 10.1, 9.9, 10, 1e7));
    days.forEach(d => k.run("600009", d, 10, 10.1, 9.9, 10, 100));
    let px = 10;
    days.forEach(d => { k.run("000001", d, px, px * 1.01, px * 0.99, px * 1.01, 1e7); px *= 1.01; });
    db.prepare(`INSERT INTO security (code, name) VALUES ('600008', '*ST八')`).run();
    return { db, days };
  }
  // 只选 000001 的思路，和一个永远选 600009 / 600008 的思路（都不该被选到）
  const only = (code: string): Idea => ({ id: code, name: `只选${code}`, why: "", score: f => (f.code === code ? 1 : null) });

  it("主口径：尾盘买持有 3 天的超额；ST 与流动性不够的不进可选范围；排雷后剔掉被立案的那段", () => {
    const { db, days } = seed();
    // 000001 在 2024-12-20 被立案：之后 180 天（覆盖整个验证段）排雷版不选它
    db.prepare(`INSERT INTO risk_event (ann_id, code, date, kind, personal, title) VALUES ('x', '000001', '2024-12-20', '立案', 0, 't')`).run();
    const lines: string[] = [];
    runPickArena(db, l => lines.push(l), { ideas: [only("000001"), only("600009"), only("600008")] });
    const text = lines.join("\n");
    const row = (name: string) => text.split("\n").find(l => l.includes(name) && /\d+\s+[+\-—]/.test(l))!;
    // 1.01^3 − 1 = 3.03%，市场 = 8 只横盘 + 000001（600008 ST、600009 流动性不够都不算）→ 0.337%；扣 0.15% → +2.54%
    // 训练段、验证段都是 +2.54%；排雷后验证段整段被剔掉 → —；原始口径过线
    expect(row("只选000001")).toMatch(/\+2\.54% t>99\s+\+2\.54% t>99\s+—\s+过线/);
    expect(row("只选600009")).toMatch(/只选600009\s+0\s/);
    expect(row("只选600008")).toMatch(/只选600008\s+0\s/);
    // 可选范围：9 只 × (320 − 120) 天
    expect(text).toContain("共 1800 个票日");
    // 立案标记：2024-12-20 起到数据末尾的交易日（只算可选范围里的 000001）
    const flagged = days.filter(d => d >= "2024-12-20").length;
    expect(text).toMatch(new RegExp(`立案\\s+${flagged} 票日`));
  });
  it("业绩预告：预增在公告后 7 个自然日内给分（扭亏无增幅按 100，封顶 500）；首亏 30 天内标「预亏」", () => {
    const { db, days } = seed();
    const ef = db.prepare(`INSERT INTO earnings_forecast (code, notice_date, report_date, type, amp_lower) VALUES (?, ?, '2024-06-30', ?, ?)`);
    ef.run("600001", "2024-08-01", "预增", 80);
    ef.run("600002", "2024-08-01", "扭亏", null);
    ef.run("600003", "2024-08-01", "预增", 900);
    ef.run("600004", "2024-08-01", "续亏", 50);
    ef.run("600005", "2024-09-02", "首亏", null);
    const seen = new Map<string, Array<[string, number]>>();
    const probe: Idea = { id: "p", name: "探针", why: "", score: f => {
      if (f.fcAmp !== null) { const a = seen.get(f.code) ?? []; a.push([String(f.c), f.fcAmp]); seen.set(f.code, a); }
      return null;
    } };
    const lines: string[] = [];
    runPickArena(db, l => lines.push(l), { ideas: [probe] });
    // 2024-08-01（周四）~ 08-07：08-01、02、05、06、07 五个交易日
    expect(seen.get("600001")?.map(x => x[1])).toEqual([80, 80, 80, 80, 80]);
    expect(seen.get("600002")?.map(x => x[1])).toEqual([100, 100, 100, 100, 100]);
    expect(seen.get("600003")?.[0][1]).toBe(500);
    expect(seen.has("600004")).toBe(false);
    const flagged = days.filter(d => d >= "2024-09-02" && d <= "2024-10-01").length;
    expect(lines.join("\n")).toMatch(new RegExp(`预亏\\s+${flagged} 票日`));
  });
});
