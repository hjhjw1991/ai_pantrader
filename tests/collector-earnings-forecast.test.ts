import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "@/lib/db";
import { runMigrations } from "@/lib/db/migrate";
import { parseEarningsForecast } from "@/lib/data/sources/eastmoney";
import { collectEarningsForecast } from "@/lib/data/collectors/earnings-forecast";

const rec = (code: string, notice: string, amp: number | null, type = "预增") => ({
  SECURITY_CODE: code, NOTICE_DATE: `${notice} 00:00:00`, REPORT_DATE: "2023-12-31 00:00:00",
  PREDICT_TYPE: type, ADD_AMP_LOWER: amp, ADD_AMP_UPPER: amp === null ? null : amp + 10,
  PREDICT_AMT_LOWER: 1e8, PREDICT_AMT_UPPER: 1.2e8, PREYEAR_SAME_PERIOD: "-",
});

describe("parseEarningsForecast", () => {
  it("日期取前 10 位；'-' 变 null；坏代码丢掉", () => {
    const rows = parseEarningsForecast([rec("000001", "2024-01-20", 50), rec("", "2024-01-20", 1)]);
    expect(rows).toEqual([{
      code: "000001", noticeDate: "2024-01-20", reportDate: "2023-12-31", type: "预增",
      ampLower: 50, ampUpper: 60, amtLower: 1e8, amtUpper: 1.2e8, prevAmt: null,
    }]);
  });
});

describe("collectEarningsForecast", () => {
  let dir: string, db: any;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-ef-"));
    db = openDb(path.join(dir, "t.db"));
    runMigrations(db);
  });
  afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  function client(o: { failYear?: string } = {}) {
    const calls: string[] = [];
    const c = {
      source: "eastmoney", breakerFor: () => ({ isOpen: () => false, record() {}, reset() {} }),
      async get(url: string) {
        const u = new URL(url);
        const f = u.searchParams.get("filter")!;
        const [, a, b] = /NOTICE_DATE>='([\d-]+)'\)\(NOTICE_DATE<='([\d-]+)'/.exec(f)!;
        const pn = Number(u.searchParams.get("pageNumber"));
        calls.push(`${a}~${b}#${pn}`);
        expect(f).toContain(`PREDICT_FINANCE_CODE="004"`);
        if (o.failYear && a.startsWith(o.failYear)) return { ok: false as const, error: "http 500", status: 500, latencyMs: 1 };
        // 每年两页，每页一条
        const data = [rec(pn === 1 ? "000001" : "000002", `${a.slice(0, 4)}-01-20`, 30 * pn)];
        return { ok: true as const, status: 200, latencyMs: 1, text: JSON.stringify({ success: true, result: { pages: 2, data } }) };
      },
    };
    return { c: c as any, calls };
  }

  it("按自然年切段、翻页；重复跑幂等", async () => {
    const { c, calls } = client();
    const r = await collectEarningsForecast(db, c, { from: "2023-06-01", to: "2024-02-01", date: "2024-02-01" });
    expect(calls).toEqual(["2023-06-01~2023-12-31#1", "2023-06-01~2023-12-31#2", "2024-01-01~2024-02-01#1", "2024-01-01~2024-02-01#2"]);
    expect(r).toEqual({ written: 4, failed: [] });
    await collectEarningsForecast(db, client().c, { from: "2023-06-01", to: "2024-02-01" });
    expect(db.prepare("SELECT COUNT(*) n FROM earnings_forecast").get().n).toBe(4);
    expect(db.prepare("SELECT amp_lower FROM earnings_forecast WHERE code = '000002' AND notice_date = '2024-01-20'").get().amp_lower).toBe(60);
  });

  it("一年失败不挡另一年，记可回补缺口", async () => {
    const { c } = client({ failYear: "2023" });
    const r = await collectEarningsForecast(db, c, { from: "2023-06-01", to: "2024-02-01", date: "2024-02-01" });
    expect(r).toEqual({ written: 2, failed: ["2023-06-01~2023-12-31"] });
    expect(db.prepare("SELECT COUNT(*) n FROM data_gap WHERE kind = 'earnings_forecast'").get().n).toBe(1);
  });
});
