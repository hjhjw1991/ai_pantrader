/**
 * 决策日志：追加写、无保存期限，记录"为什么这么判/为什么没提示"。
 * 纯构造 + 真库读写两条路径都测。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "@/lib/db";
import { runMigrations } from "@/lib/db/migrate";
import {
  buildDecisionEntry, logDecision, readDecisionLog,
  planDecisionEntries, rejectWarningsOf, summarizeRejects,
} from "@/lib/ui/decision-log";
import type { SignalCard, Candidate } from "@/lib/contracts";

let dir: string, db: any;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-dlog-"));
  db = openDb(path.join(dir, "t.db"));
  runMigrations(db);
});
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const TS = "2026-12-01 10:05:00.000";
const cand = (code: string, action: Candidate["action"] = "买入", extra: Partial<Candidate> = {}): Candidate => ({
  code, name: `票${code}`, action, account: "a",
  triggerPx: 10, stopPx: 9.5, size: 0.1, thesis: "逻辑",
  passedFilters: [], factors: [], score: 1, ...extra,
});
const card = (gear: any, cands: Candidate[], warnings: string[] = []): SignalCard => ({
  ts: TS, phase: "盘中", strategyId: "t", strategyName: "t",
  env: { gear, targetPosition: 0.4, reasons: [], factors: [], lowConfidenceFactors: [] },
  candidates: cands, holdings: [], warnings, advisorInfluenced: false,
});

describe("buildDecisionEntry — 纯构造", () => {
  it("day 从 ts 前 10 位取；可空字段归一成 null", () => {
    const e = buildDecisionEntry({ ts: TS, event: "test", detail: "x" });
    expect(e.day).toBe("2026-12-01");
    expect(e.code).toBeNull();
    expect(e.name).toBeNull();
    expect(e.notified).toBe(false);
    expect(e.extra).toBeNull();
  });

  it("extra 对象序列化成 JSON，字段齐全", () => {
    const e = buildDecisionEntry({
      ts: TS, event: "candidate_enter", detail: "进候选", code: "000636", name: "风华",
      severity: "info", notified: true, dedupeKey: "k1",
      extra: { action: "观察", rejectedBy: ["组合风控"], score: 0.18 },
    });
    expect(JSON.parse(e.extra!)).toEqual({ action: "观察", rejectedBy: ["组合风控"], score: 0.18 });
    expect(e.notified).toBe(true);
    expect(e.dedupeKey).toBe("k1");
  });
});

describe("logDecision / readDecisionLog — 追加写与回看", () => {
  it("写入后可按日回看，notified/extra 正确还原", () => {
    logDecision(db, buildDecisionEntry({
      ts: TS, event: "candidate_enter", detail: "降级为观察", code: "000636",
      severity: "info", notified: false, extra: { action: "观察" },
    }));
    const rows = readDecisionLog(db, "2026-12-01");
    expect(rows).toHaveLength(1);
    expect(rows[0].event).toBe("candidate_enter");
    expect(rows[0].notified).toBe(false);
    expect(JSON.parse(rows[0].extra!).action).toBe("观察");
  });

  it("追加写：同事件写两次留两行，不覆盖", () => {
    const e = buildDecisionEntry({ ts: TS, event: "test", detail: "x" });
    logDecision(db, e);
    logDecision(db, e);
    expect(readDecisionLog(db)).toHaveLength(2);
  });

  it("按日筛选：不同日的日志互不混", () => {
    logDecision(db, buildDecisionEntry({ ts: TS, event: "a", detail: "a" }));
    logDecision(db, buildDecisionEntry({ ts: "2026-12-02 10:00:00.000", event: "b", detail: "b" }));
    expect(readDecisionLog(db, "2026-12-01")).toHaveLength(1);
    expect(readDecisionLog(db, "2026-12-02")).toHaveLength(1);
    expect(readDecisionLog(db)).toHaveLength(2);
  });

  it("limit 生效", () => {
    for (let i = 0; i < 5; i++) {
      logDecision(db, buildDecisionEntry({ ts: TS, event: "a", detail: String(i) }));
    }
    expect(readDecisionLog(db, undefined, 2)).toHaveLength(2);
  });
});

describe("planDecisionEntries — 只记变化", () => {
  it("首次（prev=null）不记任何变化", () => {
    expect(planDecisionEntries({
      ts: TS, card: card("进攻", [cand("000636")]),
      prevCodes: null, prevGear: null, rejectWarnings: [], first: true,
    })).toHaveLength(0);
  });

  it("新进候选记 candidate_enter，带 action/降级原因/打分", () => {
    const entries = planDecisionEntries({
      ts: TS, card: card("进攻", [cand("000636", "观察", {
        rejectedBy: ["组合风控：总仓位预算已用满"], score: 0.187,
      })]),
      prevCodes: [], prevGear: "进攻", rejectWarnings: [], first: false,
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].event).toBe("candidate_enter");
    expect(entries[0].code).toBe("000636");
    expect(entries[0].detail).toContain("组合风控");
    expect(JSON.parse(entries[0].extra!).score).toBeCloseTo(0.187, 3);
  });

  it("掉出候选记 candidate_exit；没变化的票不记", () => {
    const entries = planDecisionEntries({
      ts: TS, card: card("进攻", [cand("600000")]),
      prevCodes: ["600000", "000823"], prevGear: "进攻", rejectWarnings: [], first: false,
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].event).toBe("candidate_exit");
    expect(entries[0].code).toBe("000823");
  });

  it("档位切换记 gear_change", () => {
    const entries = planDecisionEntries({
      ts: TS, card: card("防守", []),
      prevCodes: [], prevGear: "进攻", rejectWarnings: [], first: false,
    });
    expect(entries.some(e => e.event === "gear_change" && e.detail.includes("进攻 → 防守"))).toBe(true);
  });

  it("否决警告聚合成一条 summary，不再逐条刷屏", () => {
    const entries = planDecisionEntries({
      ts: TS, card: card("进攻", []),
      prevCodes: [], prevGear: "进攻",
      rejectWarnings: [
        "000823 被过滤器否决：均线空头，不进候选池",
        "600519 被过滤器否决：均线空头，不进候选池",
      ], first: false,
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].event).toBe("candidate_reject_summary");
    expect(entries[0].detail).toContain("否决 2 项");
    expect(entries[0].detail).toContain("均线空头×2");
    expect(JSON.parse(entries[0].extra!).byReason["均线空头"]).toBe(2);
  });

  it("rejectWarningsOf 只挑否决相关，忽略普通警告", () => {
    const c = card("进攻", [], [
      "候选池：无真涨停池，用代理截面",
      "000823 被过滤器否决：均线空头",
      "000636 定不出触发价，跳过",
    ]);
    const w = rejectWarningsOf(c);
    expect(w).toHaveLength(2);
    expect(w[0]).toContain("000823");
    expect(w[1]).toContain("000636");
  });
});

describe("summarizeRejects — 否决原因归并", () => {
  it("剥掉个股代码，按原因组合计数（12-04 实测同类文本重复 48 次）", () => {
    const s = summarizeRejects([
      "688268 被过滤器否决：换手振幅 / 目标匹配，不进候选池",
      "603398 被过滤器否决：换手振幅 / 目标匹配，不进候选池",
      "600500 被过滤器否决：换手振幅，不进候选池",
    ])!;
    expect(s.extra.total).toBe(3);
    expect(s.extra.kinds).toBe(2);
    const by = s.extra.byReason as Record<string, number>;
    expect(by["换手振幅 / 目标匹配"]).toBe(2);  // 拆开排序后归并
    expect(by["换手振幅"]).toBe(1);
    expect(s.detail).toContain("否决 3 项（2 类原因）");
  });

  it("原因顺序不同但集合相同 → 归并为一类", () => {
    const s = summarizeRejects([
      "A 被过滤器否决：位置 / 换手振幅，不进候选池",
      "B 被过滤器否决：换手振幅 / 位置，不进候选池",
    ])!;
    expect(s.extra.kinds).toBe(1);
    expect((s.extra.byReason as Record<string, number>)["位置 / 换手振幅"]).toBe(2);
  });

  it("无法解析的行保留原文，不丢信息", () => {
    const s = summarizeRejects(["某票讲不出买入逻辑", "另一票定不出触发价，跳过"])!;
    expect(s.extra.kinds).toBe(2);
    expect(s.detail).toContain("讲不出买入逻辑");
  });

  it("空输入返回 null", () => {
    expect(summarizeRejects([])).toBeNull();
  });

  it("超过 5 类只显示 top5，但 extra 保留完整分布", () => {
    const reasons = ["甲", "乙", "丙", "丁", "戊", "己", "庚"];
    const s = summarizeRejects(reasons.map(r => `X 被过滤器否决：${r}，不进候选池`))!;
    expect(s.extra.kinds).toBe(7);
    expect(Object.keys(s.extra.byReason as object)).toHaveLength(7);
    expect(s.detail).toContain("另有 2 种");
  });
});
