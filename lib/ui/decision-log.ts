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
  for (const w of rejectWarnings) {
    f("candidate_reject", w);
  }
  return out;
}

/** 从 warnings 中挑出候选否决相关的行（引擎已写成中文，整条留痕即可）。 */
export function rejectWarningsOf(card: SignalCard): string[] {
  return card.warnings.filter(w =>
    w.includes("否决") || w.includes("不进候选池") || w.includes("定不出触发价") ||
    w.includes("讲不出买入逻辑")
  );
}
