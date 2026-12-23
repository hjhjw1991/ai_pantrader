import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "@/lib/db";
import { runMigrations } from "@/lib/db/migrate";
import { parseRiskPage, shanghaiDate, CNINFO_PAGE_SIZE } from "@/lib/data/sources/cninfo";
import { collectRiskEvents } from "@/lib/data/collectors/risk-event";

const ann = (id: string, code: string, ms: number, title: string) =>
  ({ secCode: code, announcementId: id, announcementTime: ms, announcementTitle: title });
// 2024-01-02 16:00 UTC = 上海 2024-01-03 00:00
const MS = Date.UTC(2024, 0, 2, 16, 0, 0);

describe("parseRiskPage", () => {
  it("去 <em>、按上海日期、只收 A 股代码、跳过了结类标题", () => {
    const text = JSON.stringify({ totalAnnouncement: 5, announcements: [
      ann("1", "600001", MS, "甲：关于收到<em>立案</em><em>告知书</em>的公告"),
      ann("2", "00700", MS, "港股：立案告知书"),
      ann("3", "000002", MS, "乙：关于立案调查结案的公告"),
      ann("4", "300003", MS, "丙：关于公司董事收到立案告知书的公告"),
      ann("5", "920001", MS, "丁：关于公司及董事长收到立案告知书的公告"),
    ] });
    const p = parseRiskPage(text, "立案");
    expect(p.total).toBe(5);
    expect(p.got).toBe(5);
    expect(p.rows.map(r => r.code)).toEqual(["600001", "300003", "920001"]);
    expect(p.rows[0]).toMatchObject({ annId: "1", date: "2024-01-03", kind: "立案", personal: false, title: "甲：关于收到立案告知书的公告" });
    expect(p.rows[1].personal).toBe(true);
    expect(p.rows[2].personal).toBe(false);
  });
  it("非标审计的「董事会关于…」不算个人；「影响已消除」是了结", () => {
    const text = JSON.stringify({ totalAnnouncement: 2, announcements: [
      ann("1", "600001", MS, "甲：董事会关于非标准审计意见涉及事项的专项说明"),
      ann("2", "600002", MS, "乙：董事会关于否定意见所述事项影响已消除的说明"),
    ] });
    const p = parseRiskPage(text, "非标审计");
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].personal).toBe(false);
  });
  it("announcements 为 null 不抛", () => {
    expect(parseRiskPage(JSON.stringify({ totalAnnouncement: 0, announcements: null }), "处罚").rows).toEqual([]);
  });
  it("shanghaiDate：UTC 16:00 已是上海次日", () => {
    expect(shanghaiDate(MS)).toBe("2024-01-03");
    expect(shanghaiDate(MS - 1)).toBe("2024-01-02");
  });
});

describe("collectRiskEvents", () => {
  let dir: string, db: any;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-re-"));
    db = openDb(path.join(dir, "t.db"));
    runMigrations(db);
  });
  afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  function client(opt: { failKey?: string } = {}) {
    const calls: Array<{ key: string; from: string; to: string; page: number }> = [];
    let id = 0;
    const c = {
      source: "cninfo", breakerFor: () => ({ isOpen: () => false, record() {}, reset() {} }),
      async get(url: string) {
        const u = new URL(url);
        const key = u.searchParams.get("searchkey")!, page = Number(u.searchParams.get("pageNum"));
        calls.push({ key, from: u.searchParams.get("sdate")!, to: u.searchParams.get("edate")!, page });
        if (key === opt.failKey) return { ok: false as const, error: "http 500", status: 500, latencyMs: 1 };
        // 「立案告知书」每个区间 35 条：第 1 页满 30、第 2 页 5 条；其余关键词 0 条
        const total = key === "立案告知书" ? 35 : 0;
        const n = Math.max(0, Math.min(CNINFO_PAGE_SIZE, total - (page - 1) * CNINFO_PAGE_SIZE));
        const list = Array.from({ length: n }, () => ann(String(++id), "600001", MS, `甲：立案告知书 ${id}`));
        return { ok: true as const, status: 200, latencyMs: 1, text: JSON.stringify({ totalAnnouncement: total, announcements: list }) };
      },
    };
    return { c: c as any, calls };
  }

  it("跨年按自然年切；翻页翻到总数为止；写入去重", async () => {
    const { c, calls } = client();
    const r = await collectRiskEvents(db, c, { from: "2023-06-01", to: "2024-03-01", date: "2024-03-01" });
    const la = calls.filter(x => x.key === "立案告知书");
    expect(la.map(x => `${x.from}~${x.to}#${x.page}`)).toEqual([
      "2023-06-01~2023-12-31#1", "2023-06-01~2023-12-31#2", "2024-01-01~2024-03-01#1", "2024-01-01~2024-03-01#2",
    ]);
    expect(r).toEqual({ written: 70, failed: [] });
    expect(db.prepare("SELECT COUNT(*) n FROM risk_event").get().n).toBe(70);
  });

  it("一个关键词失败不挡其他，记可回补缺口", async () => {
    const { c } = client({ failKey: "警示函" });
    const r = await collectRiskEvents(db, c, { from: "2024-01-01", to: "2024-03-01", date: "2024-03-01" });
    expect(r.written).toBe(35);
    expect(r.failed).toEqual(["警示函 2024-01-01~2024-03-01"]);
    const gaps = db.prepare("SELECT * FROM data_gap WHERE kind = 'risk_event'").all();
    expect(gaps.length).toBeGreaterThan(0);
  });
});
