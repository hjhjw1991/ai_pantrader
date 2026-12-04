/**
 * 决策日志：追加写、永不清理的"系统为什么这么判"记录。
 *
 * notification 表只回答"响了什么"；这里回答"判了什么、为什么没响"。
 * 用户要求随时回看以改进系统，且暂时不设保存期限 —— 所以这张表只有 INSERT，
 * 没有任何 UPDATE / DELETE / 清理任务。写失败一律吞掉：它是观测设施，不是决策输入。
 *
 * 抽取成纯函数（buildDecisionEntry）便于单测，绕开 next/server 的 SSR 缓存 EPERM。
 */
import type { Db } from "@/lib/db";
import type { SignalCard } from "@/lib/contracts";
import { shanghaiTs } from "@/lib/data/clock";

export interface DecisionEntry {
  ts: string;
  day: string;
  event: string;
  code: string | null;
  name: string | null;
  severity: string | null;
  detail: string;
  notified: boolean;
  dedupeKey: string | null;
  extra: string | null;
}

/** 构造一条决策日志（纯函数）。extra 接受对象，序列化成 JSON；序列化失败退化为字符串。 */
export function buildDecisionEntry(input: {
  ts: string;
  event: string;
  detail: string;
  code?: string | null;
  name?: string | null;
  severity?: string | null;
  notified?: boolean;
  dedupeKey?: string | null;
  extra?: Record<string, unknown> | null;
}): DecisionEntry {
  let extra: string | null = null;
  if (input.extra != null) {
    try { extra = JSON.stringify(input.extra); }
    catch { extra = String(input.extra); }
  }
  return {
    ts: input.ts,
    day: input.ts.slice(0, 10),
    event: input.event,
    code: input.code ?? null,
    name: input.name ?? null,
    severity: input.severity ?? null,
    detail: input.detail,
    notified: input.notified ?? false,
    dedupeKey: input.dedupeKey ?? null,
    extra,
  };
}

/**
 * 追加一条决策日志。吞异常：观测设施失败不影响主流程。
 * 用 shanghaiTs() 而非外部传入的 ts，保证日志时刻 = 判定发生时刻。
 */
export function logDecision(db: Db, entry: DecisionEntry): void {
  try {
    db.prepare(
      `INSERT INTO decision_log
        (ts, day, event, code, name, severity, detail, notified, dedupe_key, extra)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      entry.ts, entry.day, entry.event, entry.code, entry.name, entry.severity,
      entry.detail, entry.notified ? 1 : 0, entry.dedupeKey, entry.extra
    );
  } catch {
    // 观测设施，失败不致命
  }
}

/** 按日回看；limit 默认 200，按 id 倒序（最新在前）。 */
export function readDecisionLog(db: Db, day?: string, limit = 200): DecisionEntry[] {
  const rows = (day
    ? db.prepare(`SELECT * FROM decision_log WHERE day = ? ORDER BY id DESC LIMIT ?`).all(day, limit)
    : db.prepare(`SELECT * FROM decision_log ORDER BY id DESC LIMIT ?`).all(limit)
  ) as any[];
  return rows.map(r => ({
    ts: r.ts, day: r.day, event: r.event, code: r.code, name: r.name,
    severity: r.severity, detail: r.detail, notified: r.notified === 1,
    dedupeKey: r.dedupe_key, extra: r.extra,
  }));
}

/**
 * 从信号卡的相邻两状态规划要记的决策日志（纯函数，便于单测）。
 *
 * 只记"变化"：新进候选、掉出候选、被否决候选、档位切换。
 * 每 5 分钟一轮、一天 48 轮，全量写会把日志表灌满重复行 —— 变化才是回看时要看的。
 * 候选的否决原因在 card.warnings 里是中文文本，无法可靠结构化，整条收进 detail。
 */
export function planDecisionEntries(input: {
  ts: string;
  card: SignalCard;
  prevCodes: string[] | null;
  prevGear: string | null;
  /** 被否决原因的文本行（来自 card.warnings，系统已经写成中文） */
  rejectWarnings: string[];
  /** 这次比对是否首次（首次没有 prev，不记"变化"） */
  first: boolean;
}): DecisionEntry[] {
  const { ts, card, prevCodes, prevGear, rejectWarnings, first } = input;
  if (first) return [];
  const out: DecisionEntry[] = [];
  const f = (event: string, detail: string, code: string | null = null,
             name: string | null = null, extra: Record<string, unknown> | null = null) => {
    out.push(buildDecisionEntry({
      ts, event, code, name, detail,
      severity: "none", extra,
    }));
  };

  if (prevGear !== null && prevGear !== card.env.gear) {
    f("gear_change", `档位 ${prevGear} → ${card.env.gear}（目标仓位 ${card.env.targetPosition}）`);
  }

  const prev = new Set(prevCodes ?? []);
  const now = new Set(card.candidates.map(c => c.code));
  for (const c of card.candidates) {
    if (prev.has(c.code)) continue;
    f("candidate_enter",
      `进候选：${c.action}｜触发 ${c.triggerPx ?? "—"}｜${c.thesis}` +
      (c.rejectedBy?.length ? `｜被降级原因：${c.rejectedBy.join(" / ")}` : ""),
      c.code, c.name,
      { action: c.action, triggerPx: c.triggerPx, rejectedBy: c.rejectedBy ?? [],
        passedFilters: c.passedFilters, score: c.score, size: c.size });
  }
  for (const code of prev) {
    if (now.has(code)) continue;
    f("candidate_exit", "掉出候选池（条件不再满足）", code);
  }
  /**
   * 否决原因聚合：不再一条 warning 一行。
   *
   * 实测 12-03/12-04 两天 candidate_reject 共 2490 行，去重后只有 82 种文本 ——
   * 同一票同一原因每 5 分钟被重写一遍（一天 48 轮），把真正重要的 candidate_enter
   * （两天才 43 行）彻底淹没。回看时要看的是"今天哪类原因否决得最多"，
   * 不是第 137 轮的重复行。
   *
   * 归一到"否决原因"粒度：剥掉个股代码与引擎前缀，按原因组合计数，一轮只写一条
   * candidate_reject_summary，detail 里带 top 原因与计数、extra 里带完整分布。
   */
  const summary = summarizeRejects(rejectWarnings);
  if (summary !== null) {
    out.push(buildDecisionEntry({
      ts, event: "candidate_reject_summary", detail: summary.detail,
      severity: "none", extra: summary.extra,
    }));
  }
  return out;
}

/**
 * 把一批否决警告归一成"原因 → 次数"的聚合摘要（纯函数）。
 *
 * 输入形如 `688268 被过滤器否决：换手振幅 / 目标匹配，不进候选池`：
 * 剥掉代码与"被过滤器否决/不进候选池"这类外壳，取冒号后的原因串，按 `/` 拆开排序，
 * 以原因组合为键计数。无法解析的行保留原文当键，不丢信息。
 */
export function summarizeRejects(warnings: string[]): {
  detail: string;
  extra: Record<string, unknown>;
} | null {
  if (warnings.length === 0) return null;
  const counts = new Map<string, number>();
  for (const w of warnings) {
    const key = rejectReasonKey(w);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const top = ranked.slice(0, 5).map(([k, n]) => `${k}×${n}`).join("、");
  const more = ranked.length > 5 ? `，另有 ${ranked.length - 5} 种` : "";
  return {
    detail: `本轮否决 ${warnings.length} 项（${ranked.length} 类原因）：${top}${more}`,
    extra: { total: warnings.length, kinds: ranked.length, byReason: Object.fromEntries(ranked) },
  };
}

/** 从一条否决警告里抽出可归并的原因键；解析不了就返回原文。 */
function rejectReasonKey(warning: string): string {
  const m = warning.match(/被过滤器否决：(.+?)(?:，|$)/);
  if (m === null) return warning.trim();
  return m[1].split("/").map(s => s.trim()).filter(Boolean).sort().join(" / ");
}

/** 从 warnings 中挑出候选否决相关的行（引擎已写成中文，整条留痕即可）。 */
export function rejectWarningsOf(card: SignalCard): string[] {
  return card.warnings.filter(w =>
    w.includes("否决") || w.includes("不进候选池") || w.includes("定不出触发价") ||
    w.includes("讲不出买入逻辑")
  );
}
