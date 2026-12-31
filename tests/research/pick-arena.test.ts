import { afterEach, describe, expect, it } from "vitest";
import { makeTempDb, type TempDb } from "../pit/helpers";
import { bonferroniT, buyable, holdReturn, normInv, runPickArena, type Idea } from "@/lib/research/pick-arena";
import type { Bar } from "@/lib/research/edge-attribution";
import { latestArenaSnapshot, saveArenaSnapshot } from "@/lib/pick/arena-pick";
import { listPickRuns, readPickRun } from "@/lib/pick/trend-pick";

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
  it("返回最新收盘日快照：各思路排雷后名单 + 被剔掉的票带标签 + 主口径成绩；存进 pick_run 同日覆盖、不混进趋势票池历史", () => {
    const { db, days } = seed();
    const last = days[days.length - 1];
    // 600001 最新一天处在减持窗口 → 被排雷剔掉
    db.prepare(`INSERT INTO reduction_plan (code, actor, direction, start_date, end_date, first_seen) VALUES ('600001', '大股东', '减持', ?, ?, ?)`).run(days[days.length - 3], last, days[days.length - 3]);
    const top2: Idea = { id: "top2", name: "前两只", why: "按代码挑", score: f => (["000001", "600001", "600002"].includes(f.code) ? Number(f.code.slice(-1)) + 1 : null),
      fmt: x => `分 ${x}` };
    const snap = runPickArena(db, () => {}, { ideas: [only("000001"), top2], top: 2 })!;
    expect(snap.asOf).toBe(last);
    const a = snap.ideas.find(i => i.id === "000001")!;
    expect(a.verdict).toBe("过线");
    expect(a.test.mean).toBeCloseTo(2.54, 1);
    expect(a.picks.map(p => p.code)).toEqual(["000001"]);
    const b = snap.ideas.find(i => i.id === "top2")!;
    // 原始前 2：600002(3)、600001(2)；600001 被排 → 排雷后 600002、000001
    expect(b.picks).toEqual([{ code: "600002", score: 3, basis: "分 3" }, { code: "000001", score: 2, basis: "分 2" }]);
    expect(b.dropped).toEqual([{ code: "600001", tags: ["减持"] }]);

    saveArenaSnapshot(db, snap, "2026-12-30 23:10:00");
    saveArenaSnapshot(db, snap, "2026-12-30 23:20:00");
    expect((db.prepare(`SELECT COUNT(*) n FROM pick_run WHERE method = 'arena'`).get() as { n: number }).n).toBe(1);
    const got = latestArenaSnapshot(db)!;
    expect(got.createdAt).toBe("2026-12-30 23:20:00");
    expect(got.snap.ideas[1].picks[0].code).toBe(snap.ideas[1].picks[0].code);
    const id = (db.prepare(`SELECT id FROM pick_run WHERE method = 'arena'`).get() as { id: number }).id;
    expect(listPickRuns(db)).toEqual([]);
    expect(readPickRun(db, id)).toBeNull();
  });
  it("业绩预告：利空预告后 30 个自然日内给「距公告天数」；「预亏」只观察、不进排雷剔除", () => {
    const { db, days } = seed();
    const ef = db.prepare(`INSERT INTO earnings_forecast (code, notice_date, report_date, type, amp_lower) VALUES (?, ?, '2024-06-30', ?, ?)`);
    ef.run("600001", "2024-08-01", "预增", 80);
    ef.run("600004", "2024-08-01", "续亏", 50);
    ef.run("600005", "2024-09-02", "首亏", null);
    ef.run("600005", "2024-09-10", "预减", -30);
    const seen = new Map<string, number[]>();
    const probe: Idea = { id: "p", name: "探针", why: "", score: f => {
      if (f.fcBadDays !== null) { const a = seen.get(f.code) ?? []; a.push(f.fcBadDays); seen.set(f.code, a); }
      return f.code === "600005" ? 1 : null;
    } };
    const lines: string[] = [];
    const snap = runPickArena(db, l => lines.push(l), { ideas: [probe] })!;
    expect(seen.has("600001")).toBe(false);
    expect(seen.has("600004")).toBe(false);
    // 09-02（周一）起：0,1,2,3,6（09-06 周五→… 09-09 周一 = 7）；09-10 新公告重新从 0 算
    expect(seen.get("600005")!.slice(0, 7)).toEqual([0, 1, 2, 3, 4, 7, 0]);
    // 最后一份 09-10，30 天内（到 10-10 前）都有值
    const flagged = days.filter(d => d >= "2024-09-02" && d < "2024-10-10").length;
    expect(seen.get("600005")!.length).toBe(flagged);
    expect(lines.join("\n")).toMatch(new RegExp(`预亏\\(观察\\)\\s+${flagged} 票日`));
    // 只观察：排雷后名单照样能选到 600005（验证段有样本 = 没被剔）
    expect(snap.ideas[0].testClean.nDays).toBe(snap.ideas[0].test.nDays);
  });
});
