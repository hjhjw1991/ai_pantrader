import { afterEach, describe, expect, it } from "vitest";
import { makeTempDb, type TempDb } from "../pit/helpers";
import {
  conditionsOf, listPickRuns, performanceSince, readPickRun, runTrendPick, savePickRun, summarize,
  type PickResult,
} from "@/lib/pick/trend-pick";
import { RULE } from "@/lib/research/trend-pool";

/** 只有最后 5 天放量：5 日量比要 ≥ 1.1，窗口里至少要 1 天放量 1500 → 实测最后 4 天入选 */
const PERSIST = 4;
void RULE;

const day = (i: number) => new Date(Date.UTC(2019, 0, 1) + i * 86400000).toISOString().slice(0, 10);

/** 曾经强过 → 回落筑底 → 温和上涨，最近 5 天温和放量：满足备胎全部条件（同 trend-pool 测试） */
function healthy(limitUps = 4): Array<{ c: number; h: number; vol: number }> {
  const px: number[] = [];
  let p = 10;
  for (let i = 0; i < 300 - 2 * (limitUps - 4); i++) px.push(p);
  for (let k = 0; k < limitUps; k++) { p *= 1.1; px.push(p); px.push(p); }
  if (limitUps > 4) p /= 1.1 ** (limitUps - 4);    // 多出来的涨停跌回去，后面走势与 4 次的一样
  for (let i = 0; i < 300; i++) { p *= 0.997; px.push(p); }
  for (let i = 0; i < 60; i++) { p *= 1.003; px.push(p); }
  const n = px.length;
  return px.map((c, i) => ({
    c, h: i > 0 && c / px[i - 1] > 1.09 ? c : c * 1.005, vol: i >= n - 5 ? 1500 : 1000,
  }));
}

const N = healthy().length;

/** 涨停过、一路慢涨到新高：除了"位置不高"其余都满足 */
function atTop(): Array<{ c: number; h: number; vol: number }> {
  const px: number[] = [];
  let p = 10;
  for (let i = 0; i < N - 308; i++) px.push(p);
  for (let k = 0; k < 4; k++) { p *= 1.1; px.push(p); px.push(p); }
  for (let i = 0; i < 300; i++) { p *= 1.001; px.push(p); }
  return px.map((c, i) => ({ c, h: i > 0 && c / px[i - 1] > 1.09 ? c : c * 1.005, vol: i >= N - 5 ? 1500 : 1000 }));
}

function seed(db: TempDb["db"], extra = 0) {
  const ins = db.prepare(`INSERT INTO kline_daily (code, date, o, h, l, c, vol, adj_factor) VALUES (?, ?, ?, ?, ?, ?, ?, 1.0)`);
  const sec = db.prepare(`INSERT INTO security (code, name) VALUES (?, ?)`);
  const span = db.prepare(`INSERT INTO sw_industry_span (code, level, index_code, index_name, from_date, to_date) VALUES (?, 1, ?, ?, '2018-01-01', NULL)`);
  const h = healthy();
  const h6 = healthy(6);
  const top = atTop();
  const stocks: Array<[string, string, string | null, "up" | "flat" | "top"]> = [
    ["600001", "甲一", "电子", "up"], ["600002", "甲二", "电子", "up"], ["600003", "甲三", "电子", "up"],
    ["600004", "乙一", "银行", "up"], ["600005", "*ST丙", "电子", "up"],
    ["600009", "庚", "传媒", "top"],
    ["600010", "辛", "传媒", "up"],
    ["600006", "丁", "银行", "flat"], ["600007", "戊", "银行", "flat"], ["600008", "己", "银行", "flat"],
  ];
  for (const [code, name, ind, kind] of stocks) {
    sec.run(code, name);
    if (ind) span.run(code, ind === "电子" ? "801080" : "801780", ind);
    // 乙一（非共振行业）涨停次数更多：排序若不先看共振，它会排到最前
    // 辛最后 3 天急拉 15%：加速段
    const src = code === "600004" ? h6
      : code === "600010" ? h.map((b, i) => (i >= N - 3 ? { ...b, c: b.c * 1.15, h: b.c * 1.16 } : b)) : h;
    for (let i = 0; i < N + extra; i++) {
      const b = kind === "up"
        ? (i < N ? src[i] : { c: src[N - 1].c * (code === "600001" ? 1.1 : 1), h: src[N - 1].c * 1.1, vol: 1000 })
        : kind === "top" ? top[Math.min(i, N - 1)] : { c: 10, h: 10.05, vol: 1000 };
      ins.run(code, day(i), b.c, b.h, b.c * 0.995, b.c, b.vol);
    }
  }
}

describe("runTrendPick", () => {
  let t: TempDb | null = null;
  afterEach(() => { t?.close(); t = null; });

  it("空库：报日线不足，不抛", () => {
    t = makeTempDb();
    expect(runTrendPick(t.db)).toEqual({ error: expect.stringContaining("日线不足") });
  });

  it("漏斗逐层计数、去 ST、行业共振、排序与逐条理由", () => {
    t = makeTempDb();
    seed(t.db);
    const r = runTrendPick(t.db) as PickResult;
    expect(r.asOf).toBe(day(N - 1));
    expect(r.funnel.total).toBe(10);
    expect(r.funnel.nonSt).toBe(9);
    expect(r.funnel.strongPast).toBe(6);          // 平盘票没涨停过
    expect(r.funnel.dailyUp).toBe(6);
    expect(r.funnel.notAccelerating).toBe(5);     // 辛在加速
    expect(r.funnel.weeklyUp).toBe(5);
    expect(r.funnel.lowPosition).toBe(4);         // 庚在三年高位
    expect(r.stocks.map(s => s.code)).not.toContain("600009");
    expect(r.stocks.map(s => s.code)).not.toContain("600005");

    const elec = r.sectors.find(s => s.name === "电子")!;
    const bank = r.sectors.find(s => s.name === "银行")!;
    expect(elec).toMatchObject({ count: 3, resonant: true });
    expect(bank).toMatchObject({ count: 1, resonant: false });   // 1 只不够共振
    expect(r.sectors[0].name).toBe("电子");
    expect(r.marketRet20).not.toBeNull();
    expect(elec.ret20!).toBeGreaterThan(r.marketRet20!);

    // 共振行业的票排在前面
    expect(r.stocks.slice(0, 3).every(s => s.resonant)).toBe(true);
    expect(r.stocks[3].code).toBe("600004");

    const s = r.stocks[0];
    expect(s.persistDays).toBe(PERSIST);
    expect(s.conditions).toHaveLength(9);
    expect(s.conditions.every(c => c.ok)).toBe(true);
    expect(s.conditions[0].value).toBe("两年内涨停 4 次");
    expect(r.stocks[3].metrics.limitUps).toBe(6);

    expect(summarize(r)).toBe("共振：电子(3)");
  });

  it("行业 20 日没跑赢全市场：不算共振", () => {
    t = makeTempDb();
    seed(t.db);
    // 让银行的平盘票大涨，把全市场 20 日涨幅抬到电子之上
    t.db.prepare(`UPDATE kline_daily SET c = c * 2, h = h * 2, l = l * 2, o = o * 2 WHERE code IN ('600006','600007','600008') AND date = ?`).run(day(N - 1));
    const r = runTrendPick(t.db) as PickResult;
    expect(r.sectors.find(s => s.name === "电子")!.resonant).toBe(false);
    expect(summarize(r)).toMatch(/^无共振行业/);
  });
});

describe("conditionsOf", () => {
  it("每条理由的通过与否与门槛一致", () => {
    const base = {
      limitUps: 3, aboveMa20Pct: 5, aboveMa5Pct: 2, aboveMa60Pct: 3,
      ma20SlopePct: 0.5, ma60SlopePct: 0.2, volRatio: 1.3, position: 0.4,
    };
    expect(conditionsOf(base).every(c => c.ok)).toBe(true);
    const fail = (over: Partial<typeof base>, label: string) => {
      const cs = conditionsOf({ ...base, ...over } as typeof base);
      expect(cs.filter(c => !c.ok).map(c => c.label)).toEqual([label]);
    };
    fail({ limitUps: 2 }, "当年风光过");
    fail({ ma20SlopePct: -0.1 }, "20 日线向上");
    fail({ volRatio: 1.05 }, "温和放量");
    fail({ volRatio: 2.6 }, "温和放量");
    fail({ aboveMa20Pct: 10.5 }, "没走加速（离 20 日线）");
    fail({ aboveMa5Pct: 5.5 }, "没走加速（离 5 日线）");
    fail({ aboveMa60Pct: -1 }, "周线上涨（站上 60 日线）");
    fail({ ma60SlopePct: -0.1 }, "60 日线向上");
    fail({ position: 0.61 }, "月线位置不高");
    expect(conditionsOf({ ...base, position: null } as never).find(c => c.label === "月线位置不高")!.ok).toBe(false);
  });
});

describe("pick_run 存取与选后表现", () => {
  let t: TempDb | null = null;
  afterEach(() => { t?.close(); t = null; });

  it("存一次 → 列表 / 读回同一份", () => {
    t = makeTempDb();
    seed(t.db);
    const r = runTrendPick(t.db) as PickResult;
    const id = savePickRun(t.db, r, "2026-12-27 10:00:00");
    const id2 = savePickRun(t.db, r, "2026-12-27 11:00:00");
    const list = listPickRuns(t.db);
    expect(list.map(x => x.id)).toEqual([id2, id]);             // 新的在前
    expect(list[0]).toMatchObject({ asOf: r.asOf, nSectors: 2, nStocks: 4, summary: "共振：电子(3)" });
    const back = readPickRun(t.db, id)!;
    expect(back.result.stocks.map(s => s.code)).toEqual(r.stocks.map(s => s.code));
    expect(readPickRun(t.db, 9999)).toBeNull();
  });

  it("库还没迁到 041（没有 pick_run 表）：列表为空、读取为空，不抛", () => {
    t = makeTempDb();
    t.db.exec(`DROP TABLE pick_run`);
    expect(listPickRuns(t.db)).toEqual([]);
    expect(readPickRun(t.db, 1)).toBeNull();
  });

  it("选后表现：选中票与全市场从 asOf 收盘到最新收盘", () => {
    t = makeTempDb();
    seed(t.db, 3);   // asOf 之后又多了 3 天：600001 涨 10%，其余持平
    const asOf = day(N - 1);
    const p = performanceSince(t.db, asOf, ["600001", "600002"]);
    expect(p.latest).toBe(day(N + 2));
    expect(p.byCode.get("600001")).toBeCloseTo(10, 6);
    expect(p.byCode.get("600002")).toBeCloseTo(0, 6);
    expect(p.byCode.has("600004")).toBe(false);                  // 只回要的
    expect(p.market).toBeCloseTo(10 / 10, 6);
    expect(performanceSince(t.db, day(N + 2), ["600001"]).market).toBeNull();   // 还没有之后的行情
  });

  it("最新一天复权因子还没补（=1）：沿用 asOf 的因子，不算成暴跌", () => {
    t = makeTempDb();
    seed(t.db, 1);
    t.db.prepare(`UPDATE kline_daily SET adj_factor = 2.0 WHERE code = '600002' AND date <= ?`).run(day(N - 1));
    const p = performanceSince(t.db, day(N - 1), ["600002"]);
    expect(p.byCode.get("600002")).toBeCloseTo(0, 6);
  });
});
