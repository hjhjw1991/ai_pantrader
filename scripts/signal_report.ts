/**
 * 提醒信号对账报表 + 生效参数：`pnpm signal:report [--settle] [--since=YYYY-MM-DD]`
 *
 * 1. 生效参数：买点（来自策略配置还是引擎默认）、台账持有期、影子盘离场器到期日。
 *    这几个值分散在 yaml（不进 git）和三个模块里，回看结论前先确认比的是不是同一套口径。
 * 2. 大盘反转 / 个股超跌反包 按 事件 × 规则版本 的 T+1 / T+3 表现：
 *    按日聚类 t、前后两段、个股另报超额（减同日全市场等权）。判语：|t|≥2 且两段同向才算可信。
 *
 * --settle 先跑一遍结算（夜间 job 每晚会自动跑；手动跑用于首次回填历史留痕）。
 * 只读之外唯一的写是 signal_outcome（纯派生表）。
 */
import { loadCliEnv } from "@/lib/config";
loadCliEnv();
import { openDb } from "@/lib/db";
import { runMigrations } from "@/lib/db/migrate";
import { OUTCOME_EVENTS, readOutcomes, outcomeReport, settleSignalOutcomes } from "@/lib/signals/outcome";
import { formatHalves, formatStat } from "@/lib/stats/clustered";
import { readStrategyConfig } from "@/lib/ui/adapters/strategy";
import { effectiveBuyPoint } from "@/lib/strategy/engine";
import { DEFAULT_MAX_HOLD_DAYS } from "@/lib/ledger/reconcile";
import { 现行 } from "@/lib/shadow/exit-policy";

const args = process.argv.slice(2);
const since = args.find(a => a.startsWith("--since="))?.split("=")[1];
const db = openDb();

console.log("── 生效参数 ──");
const cfg = readStrategyConfig();
if (cfg.available) {
  const bp = effectiveBuyPoint(cfg.config);
  console.log(`  买点：昨收 ${(bp.相对昨收 * 100).toFixed(1)}%${bp.不高于MA5 === false ? "" : "（压 MA5）"}（${bp.source}，${cfg.filePath}）`);
  if (bp.overrideNote) console.log(`  ⚠ ${bp.overrideNote}`);
} else {
  console.log(`  买点：策略配置不可用（${cfg.reason}）`);
}
console.log(`  台账持有期：${DEFAULT_MAX_HOLD_DAYS ?? "不设（拿到期满）"} 个交易日（lib/ledger/reconcile.ts DEFAULT_MAX_HOLD_DAYS）`);
console.log(`  影子盘离场器到期：${现行.到期} 个交易日（lib/shadow/exit-policy.ts 现行）`);
if (DEFAULT_MAX_HOLD_DAYS !== null && DEFAULT_MAX_HOLD_DAYS !== 现行.到期) {
  console.log(`  ⚠ 台账与影子盘持有期不同：同一条推荐在两套账里的结果不可直接对比`);
}

if (args.includes("--settle")) {
  // 迁移幂等、只加表：--settle 自己补跑，省得忘了单独 pnpm run migrate（daemon / 夜间 job 启动时也会跑）
  const applied = runMigrations(db);
  if (applied.length) console.log(`\n已补跑迁移：${applied.join("、")}`);
  const last = (db.prepare(`SELECT MAX(date) d FROM kline_daily`).get() as { d: string | null }).d;
  if (last) {
    const r = settleSignalOutcomes(db, last);
    console.log(`\n结算至 ${last}：新建 ${r.created}，完成 ${r.settled}，待数据 ${r.pending}，放弃 ${r.noData}`);
  }
}

const groups = outcomeReport(readOutcomes(db, { since }));
console.log(`\n── 提醒信号对账${since ? `（${since} 起）` : ""} ──`);
if (groups.length === 0) {
  console.log("  还没有对账数据。首次使用加 --settle 回填历史留痕；之后夜间 job 每晚自动结算。");
  diagnoseEmpty();
}
const NAME: Record<string, string> = { stock_reversal: "个股超跌反包（已停用）", reversal: "大盘反转", bounce_trap: "反抽别追（预期跑输）" };
for (const g of groups) {
  console.log(`\n[${NAME[g.event] ?? g.event}] 规则 ${g.ruleVersion}${g.pending ? `（另有 ${g.pending} 条待结算）` : ""}`);
  console.log(`  T+1 绝对（从提醒价）：${formatStat(g.t1)}`);
  console.log(`  T+3 绝对（从提醒价）：\n    ${formatHalves(g.t3).replace(/\n/g, "\n    ")}`);
  if (g.t3Excess) {
    console.log(`  T+3 超额（信号日收盘起，减同日全市场等权）：\n    ${formatHalves(g.t3Excess).replace(/\n/g, "\n    ")}`);
  }
}
console.log("\n口径：信号后验涨幅，不是交易盈亏（不走 fill-rules：无成交、止损、成本）。按日聚类 = 同一天的信号先平均成一票。");
db.close();

/**
 * 对账为空时说清是哪一种空（2026-12-21 生产首跑「新建 0」，无从判断）：
 * 没跑迁移 / 没有留痕表 / 留痕里根本没有这两类提醒。
 */
function diagnoseEmpty(): void {
  const has = (t: string) =>
    !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(t);
  if (!has("signal_outcome")) {
    console.log("  ⚠ 没有 signal_outcome 表：先跑 pnpm run migrate（migration 040），再 --settle。");
    return;
  }
  if (!has("decision_log")) {
    console.log("  ⚠ 没有 decision_log 表（migration 034）：提醒从未留痕，无从对账。");
    return;
  }
  const total = (db.prepare(`SELECT COUNT(*) n, MIN(day) a, MAX(day) b FROM decision_log`).get() as
    { n: number; a: string | null; b: string | null });
  console.log(`  诊断：decision_log 共 ${total.n} 条${total.n ? `（${total.a} ~ ${total.b}）` : ""}`);
  const marks = OUTCOME_EVENTS.map(() => "?").join(",");
  const byEvent = db.prepare(
    `SELECT event, COUNT(*) n, MIN(day) a, MAX(day) b FROM decision_log WHERE event IN (${marks}) GROUP BY event`
  ).all(...OUTCOME_EVENTS) as Array<{ event: string; n: number; a: string; b: string }>;
  for (const e of OUTCOME_EVENTS) {
    const r = byEvent.find(x => x.event === e);
    console.log(`    ${e}：${r ? `${r.n} 条（${r.a} ~ ${r.b}）` : "0 条"}`);
  }
  const top = db.prepare(
    `SELECT event, COUNT(*) n FROM decision_log GROUP BY event ORDER BY n DESC LIMIT 8`
  ).all() as Array<{ event: string; n: number }>;
  if (top.length) console.log(`    留痕里最多的事件：${top.map(x => `${x.event}×${x.n}`).join("  ")}`);
  if (!byEvent.length) {
    console.log("    → 两类提醒都没留过痕：提醒只由盘中守护进程（pnpm daemon）产生，盘中它没在跑就不会有。");
  }
}
