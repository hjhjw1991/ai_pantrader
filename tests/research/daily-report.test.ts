import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeTempDb, type TempDb } from "../pit/helpers";
import { buildResearchReport, nightJobRunning, shouldWrite, writeResearchReport, type ReportSlot } from "@/lib/research/daily-report";

describe("shouldWrite", () => {
  const none = new Set<ReportSlot>();
  it("盘中（09:15–15:10）一律不写", () => {
    for (const hm of ["09:15", "10:30", "13:00", "15:09"]) expect(shouldWrite(hm, none)).toBeNull();
  });
  it("开盘前启动写 pre；已写过任何一档就不再写 pre", () => {
    expect(shouldWrite("08:00", none)).toBe("pre");
    expect(shouldWrite("08:05", new Set<ReportSlot>(["pre"]))).toBeNull();
  });
  it("收盘后写 post 一次", () => {
    expect(shouldWrite("15:10", none)).toBe("post");
    expect(shouldWrite("16:00", new Set<ReportSlot>(["pre"]))).toBe("post");
    expect(shouldWrite("16:05", new Set<ReportSlot>(["pre", "post"]))).toBeNull();
  });
  it("23:00 起写 night 一次（夜间任务落完日线之后）", () => {
    expect(shouldWrite("22:59", new Set<ReportSlot>(["post"]))).toBeNull();
    expect(shouldWrite("23:00", new Set<ReportSlot>(["post"]))).toBe("night");
    expect(shouldWrite("23:30", new Set<ReportSlot>(["post", "night"]))).toBeNull();
  });
  it("夜间任务还在跑就等它，23:50 兜底照写", () => {
    const post = new Set<ReportSlot>(["post"]);
    expect(shouldWrite("23:00", post, true)).toBeNull();
    expect(shouldWrite("23:49", post, true)).toBeNull();
    expect(shouldWrite("23:50", post, true)).toBe("night");
    expect(shouldWrite("23:05", post, false)).toBe("night");
  });
});

describe("研究报告", () => {
  let t: TempDb | null = null;
  afterEach(() => { t?.close(); t = null; });

  it("nightJobRunning 只认今天 night 的 running", () => {
    t = makeTempDb();
    const ins = t.db.prepare(`INSERT INTO job_run (date, job, slot, status) VALUES (?, ?, '22:00', ?)`);
    expect(nightJobRunning(t.db, "2026-12-29")).toBe(false);
    ins.run("2026-12-29", "night", "done");
    expect(nightJobRunning(t.db, "2026-12-29")).toBe(false);
    ins.run("2026-12-28", "night", "running");
    ins.run("2026-12-29", "close", "running");
    expect(nightJobRunning(t.db, "2026-12-29")).toBe(false);
    t.db.prepare(`UPDATE job_run SET status='running' WHERE date='2026-12-29' AND job='night'`).run();
    expect(nightJobRunning(t.db, "2026-12-29")).toBe(true);
  });

  it("空库也能出完整报告：每节都在，不抛", () => {
    t = makeTempDb();
    const text = buildResearchReport(t.db, "post");
    for (const title of ["数据底子", "今日提醒清单", "提醒对账 + 生效参数", "反抽别追 × 影子盘推荐", "选股环节归因", "趋势票池"]) {
      expect(text).toContain(title);
    }
    expect(text).not.toContain("这一节出错");
  });

  it("一节出错不拖垮其他节", () => {
    t = makeTempDb();
    t.db.exec("DROP TABLE shadow_pred");
    const text = buildResearchReport(t.db, "post");
    expect(text).toContain("这一节出错");
    expect(text).toContain("提醒对账 + 生效参数");
  });

  it("写到 <dataDir>/reports/research-日期.txt", () => {
    t = makeTempDb();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-rep-"));
    const file = writeResearchReport(t.db, dir, "pre");
    expect(path.dirname(file)).toBe(path.join(dir, "reports"));
    expect(path.basename(file)).toMatch(/^research-\d{4}-\d{2}-\d{2}\.txt$/);
    expect(fs.readFileSync(file, "utf8")).toContain("每日研究报告");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
