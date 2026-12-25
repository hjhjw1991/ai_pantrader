import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "@/lib/db";
import { runMigrations } from "@/lib/db/migrate";
import { parseValuationHistory } from "@/lib/data/sources/eastmoney";
import { backfillValuationHistory } from "@/lib/data/collectors/valuation";

const page = (rows: any[], pages = 1) =>
  JSON.stringify({ success: true, code: 0, result: { pages, count: rows.length, data: rows } });
const row = (code: string, pe: number | null, pb: number | null) =>
  ({ SECURITY_CODE: code, PE_TTM: pe, PB_MRQ: pb, TOTAL_MARKET_CAP: 2e9, NOTLIMITED_MARKETCAP_A: 1e9 });

describe("parseValuationHistory", () => {
  it("取四个字段；亏损 PE 保留为负；非 6 位代码丢掉", () => {
    const p = parseValuationHistory(page([row("000001", 6.1, 0.75), row("000004", -2.2, 3.7), row("", 1, 1)], 3));
    expect(p.pages).toBe(3);
    expect(p.rows).toEqual([
      { code: "000001", pe: 6.1, pb: 0.75, mktcap: 2e9, floatMktcap: 1e9 },
      { code: "000004", pe: -2.2, pb: 3.7, mktcap: 2e9, floatMktcap: 1e9 },
    ]);
  });
  it("9201 是合法的空；其他失败码抛", () => {
    expect(parseValuationHistory(JSON.stringify({ success: false, code: 9201 })).rows).toEqual([]);
    expect(() => parseValuationHistory(JSON.stringify({ success: false, code: 9501 }))).toThrow();
  });
});

describe("backfillValuationHistory", () => {
  let dir: string, db: any;
  const days = ["2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05"];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-vh-"));
    db = openDb(path.join(dir, "t.db"));
    runMigrations(db);
    const ins = db.prepare("INSERT INTO trading_calendar (date, is_open, source) VALUES (?, 1, 't')");
    for (const d of days) ins.run(d);
    db.prepare("INSERT INTO trading_calendar (date, is_open, source) VALUES ('2024-01-06', 0, 't')").run();
  });
  afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  function client(o: { fail?: Set<string>; twoPages?: string } = {}) {
    const calls: string[] = [];
    const c = {
      source: "eastmoney", breakerFor: () => ({ isOpen: () => false, record() {}, reset() {} }),
      async get(url: string) {
        const u = new URL(url);
        const d = /TRADE_DATE='(\d{4}-\d{2}-\d{2})'/.exec(u.searchParams.get("filter")!)![1];
        const pn = Number(u.searchParams.get("pageNumber"));
        calls.push(`${d}#${pn}`);
        if (o.fail?.has(d)) return { ok: false as const, error: "http 500", status: 500, latencyMs: 1 };
        if (d === o.twoPages) {
          return { ok: true as const, status: 200, latencyMs: 1, text: page([row(pn === 1 ? "000001" : "000002", 5, 1)], 2) };
        }
        return { ok: true as const, status: 200, latencyMs: 1, text: page([row("000001", 5, 1), row("000002", -3, 2), { SECURITY_CODE: "000003" }]) };
      },
    };
    return { c: c as any, calls };
  }

  it("从近往远补；已有足够行的天跳过；不覆盖实时快照；全空行不写", async () => {
    db.prepare("INSERT INTO valuation_daily (code, date, pe, pb) VALUES ('000001', '2024-01-04', 99, 9)").run();
    db.prepare("INSERT INTO valuation_daily (code, date, pe, pb) VALUES ('000002', '2024-01-04', 98, 8)").run();
    const { c, calls } = client();
    const r = await backfillValuationHistory(db, c, { from: "2024-01-01", to: "2024-01-31", minRows: 2 });
    expect(calls).toEqual(["2024-01-05#1", "2024-01-03#1", "2024-01-02#1"]);
    expect(r).toEqual({ dates: 3, written: 6, failed: 0, remaining: 0 });
    expect(db.prepare("SELECT pe FROM valuation_daily WHERE code = '000001' AND date = '2024-01-04'").get().pe).toBe(99);
    expect(db.prepare("SELECT COUNT(*) n FROM valuation_daily WHERE code = '000003'").get().n).toBe(0);

    // 再跑一次：都补过了，零请求
    const again = client();
    const r2 = await backfillValuationHistory(db, again.c, { from: "2024-01-01", to: "2024-01-31", minRows: 2 });
    expect(again.calls).toEqual([]);
    expect(r2).toEqual({ dates: 0, written: 0, failed: 0, remaining: 0 });
  });

  it("行数不足的天会补，但已有的实时快照行不被覆盖", async () => {
    db.prepare("INSERT INTO valuation_daily (code, date, pe, pb) VALUES ('000001', '2024-01-05', 99, 9)").run();
    const { c } = client();
    const r = await backfillValuationHistory(db, c, { from: "2024-01-05", to: "2024-01-05", minRows: 2 });
    expect(r.written).toBe(1);
    expect(db.prepare("SELECT pe FROM valuation_daily WHERE code = '000001' AND date = '2024-01-05'").get().pe).toBe(99);
    expect(db.prepare("SELECT pe FROM valuation_daily WHERE code = '000002' AND date = '2024-01-05'").get().pe).toBe(-3);
  });

  it("成功一次就把连续失败清零", async () => {
    const { c, calls } = client({ fail: new Set(["2024-01-05", "2024-01-03"]) });
    const r = await backfillValuationHistory(db, c, { from: "2024-01-01", to: "2024-01-31", maxConsecutiveFail: 2 });
    expect(calls.length).toBe(4);
    expect(r).toMatchObject({ dates: 2, failed: 2, remaining: 2 });
  });

  it("按 pages 翻页", async () => {
    const { c, calls } = client({ twoPages: "2024-01-05" });
    await backfillValuationHistory(db, c, { from: "2024-01-05", to: "2024-01-05", minRows: 2 });
    expect(calls).toEqual(["2024-01-05#1", "2024-01-05#2"]);
    expect(db.prepare("SELECT COUNT(*) n FROM valuation_daily WHERE date = '2024-01-05'").get().n).toBe(2);
  });

  it("连续失败到上限就停；时间预算到了就停，剩下的计入 remaining", async () => {
    const { c, calls } = client({ fail: new Set(days) });
    const r = await backfillValuationHistory(db, c, { from: "2024-01-01", to: "2024-01-31", maxConsecutiveFail: 2 });
    expect(calls).toEqual(["2024-01-05#1", "2024-01-04#1"]);
    expect(r).toEqual({ dates: 0, written: 0, failed: 2, remaining: 4 });

    let t = 0;
    const b = client();
    const r2 = await backfillValuationHistory(db, b.c, {
      from: "2024-01-01", to: "2024-01-31", budgetMs: 10, now: () => { const v = t; t += 6; return v; },
    });
    expect(b.calls).toEqual(["2024-01-05#1"]);
    expect(r2.remaining).toBe(3);
  });
});
