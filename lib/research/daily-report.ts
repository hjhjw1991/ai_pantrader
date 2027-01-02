/**
 * 每日研究报告：守护进程（`pnpm dev` / `pnpm daemon` 都会拉起）自动生成，
 * 不必另开终端跑 signal:report / bounce:filter。
 *
 * 落点：<dataDir>/reports/research-YYYY-MM-DD.txt（同一天覆盖写，最后一次为准）。
 * 发给分析的人只要这一个文本文件，不用导出整个库。
 *
 * 什么时候写（见 shouldWrite）：盘中不写 —— 重放要同步读几万行日线，
 * 守护进程同时管着 15 秒一拍的快照采集，盘中卡十几秒会漏拍。
 *   - 非交易时段启动：先写一份（看到的是截至昨天的数据）；
 *   - 每天收盘后（15:10 起）写一份：今天的提醒、今天的快照都在里面；
 *   - 23:00 起、22:00 夜间任务跑完后再写一份（最晚 23:50）：T+k 结算用的是日线收盘，此时才最全。
 */
import fs from "node:fs";
import path from "node:path";
import type { Db } from "@/lib/db";
import { shanghaiTs } from "@/lib/data/clock";
import { runSignalReport } from "@/lib/research/signal-report";
import { runEdgeAttribution } from "@/lib/research/edge-attribution";
import { runIntradayEntry } from "@/lib/research/intraday-entry";
import { runPickArena } from "@/lib/research/pick-arena";
import { saveArenaSnapshot } from "@/lib/pick/arena-pick";
import { runPmScreen } from "@/lib/research/pm-screen";
import { runBuyPointsEval } from "@/lib/research/buy-points-eval";

/** 报告分几档：一天里每档最多写一次 */
export type ReportSlot = "pre" | "post" | "night";

/** 夜间任务还没跑完时，night 档最晚等到这里 */
export const NIGHT_REPORT_DEADLINE = "23:50";

/** 今天的 22:00 夜间任务是否还在跑（job_run 认领了、未落结果） */
export function nightJobRunning(db: Db, day: string): boolean {
  return db.prepare(
    `SELECT 1 FROM job_run WHERE date = ? AND job = 'night' AND status = 'running' LIMIT 1`
  ).get(day) !== undefined;
}

/**
 * 给定上海挂钟时间与今天已写过的档位，返回现在该写哪一档（null = 不写）。
 * 盘中（09:15–15:10）一律不写。
 */
export function shouldWrite(
  hm: string, written: ReadonlySet<ReportSlot>, nightJobRunning = false,
): ReportSlot | null {
  if (hm >= "09:15" && hm < "15:10") return null;
  if (hm >= "23:00") {
    if (written.has("night")) return null;
    // 22:00 夜间任务（日线 ~40 分钟 + 估值回补 ≤20 分钟 + 业绩预告…）常常跑过 23:00，
    // 抢先写会漏掉它刚落的数据（2026-12-29 业绩预告整节为空就是这样）。等它跑完；
    // 23:50 兜底照写，免得任务卡死时这一档整晚没报告。
    if (nightJobRunning && hm < NIGHT_REPORT_DEADLINE) return null;
    return "night";
  }
  if (hm >= "15:10") return written.has("post") ? null : "post";
  // 开盘前：今天任何一档写过都不必再写
  return written.size > 0 ? null : "pre";
}

function section(lines: string[], title: string, fn: (out: (s: string) => void) => void): void {
  lines.push("", `════════ ${title} ════════`);
  const t0 = Date.now();
  try {
    fn(s => lines.push(s));
  } catch (e) {
    lines.push(`⚠ 这一节出错：${(e as Error)?.stack ?? e}`);
  }
  lines.push(`（耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s）`);
}

/** 当日提醒清单：系统今天实际发了什么（决策日志） */
function todaysAlerts(db: Db, day: string, out: (s: string) => void): void {
  const has = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='decision_log'`).get();
  if (!has) { out("没有 decision_log 表"); return; }
  const rows = db.prepare(
    `SELECT ts, event, code, name, severity, notified, detail FROM decision_log
      WHERE day = ? ORDER BY id`
  ).all(day) as Array<{ ts: string; event: string; code: string | null; name: string | null;
    severity: string | null; notified: number | null; detail: string | null }>;
  const count = new Map<string, number>();
  for (const r of rows) count.set(r.event, (count.get(r.event) ?? 0) + 1);
  out(`共 ${rows.length} 条：${[...count].map(([e, n]) => `${e}×${n}`).join("  ") || "无"}`);
  for (const r of rows.slice(0, 400)) {
    const detail = (r.detail ?? "").replace(/\s+/g, " ").slice(0, 160);
    out(`  ${r.ts.slice(11, 19)} ${r.event} ${r.code ?? ""} ${r.name ?? ""} [${r.severity ?? ""}${r.notified ? "，已推" : ""}] ${detail}`);
  }
  if (rows.length > 400) out(`  ……另有 ${rows.length - 400} 条未列出`);
}

/** 数据底子：今天到底采到了多少，报告里的数字才知道该信几分 */
function dataHealth(db: Db, day: string, out: (s: string) => void): void {
  const q = <T>(sql: string, ...p: unknown[]) => db.prepare(sql).get(...p) as T;
  const k = q<{ d: string | null; n: number }>(`SELECT MAX(date) d, COUNT(DISTINCT date) n FROM kline_daily`);
  out(`日线：最新 ${k.d ?? "无"}，共 ${k.n} 个交易日`);
  const s = q<{ n: number; a: string | null; b: string | null; c: number }>(
    `SELECT COUNT(*) n, MIN(ts) a, MAX(ts) b, COUNT(DISTINCT code) c FROM quote_snapshot WHERE ts >= ? AND ts < ?`,
    `${day} 00:00:00`, `${day} 23:59:59.999`
  );
  out(`今日快照：${s.n} 行，${s.c} 只，${s.a ?? "—"} ~ ${s.b ?? "—"}`);
  const sp = q<{ n: number; a: string | null; b: string | null }>(
    `SELECT COUNT(*) n, MIN(base_date) a, MAX(base_date) b FROM shadow_pred`
  );
  out(`影子盘推荐：${sp.n} 条（${sp.a ?? "—"} ~ ${sp.b ?? "—"}）`);
}

export function buildResearchReport(db: Db, slot: ReportSlot): string {
  const ts = shanghaiTs();
  const day = ts.slice(0, 10);
  const lines: string[] = [
    `候潮 每日研究报告 ${day}（档位 ${slot}，生成于 ${ts.slice(0, 19)}）`,
    "把这个文件整份发给分析的人即可。各节互不依赖，一节出错不影响其他节。",
  ];
  // 2026-12-30 撤下两节（命令仍可手动跑）：
  //   trend:pool —— 1061 天重放每一层 T+3/5/10 都显著跑输，结论已定，不接进选股；
  //   bounce:filter —— 命中仅 96 条，两段方向相反，测不出东西。
  section(lines, "数据底子", out => dataHealth(db, day, out));
  section(lines, "今日提醒清单（决策日志）", out => todaysAlerts(db, day, out));
  section(lines, "提醒对账 + 生效参数（signal:report --settle）", out => runSignalReport(db, out, { settle: true }));
  section(lines, "选股擂台：多个选股思路同口径比（pick:arena）", out => {
    const snap = runPickArena(db, out);
    // 顺手把最新一天各思路的名单存给选股页（lib/pick/arena-pick.ts）；存不了不影响报告
    if (snap !== null) {
      try { saveArenaSnapshot(db, snap, shanghaiTs()); } catch (e) { out(`（选股页名单没存上：${(e as Error).message}）`); }
    }
  });
  section(lines, "14:30 盘中选股擂台（pm:screen）", out => runPmScreen(db, out));
  section(lines, "视频三法买点 + 超哥其他信号回看：恐慌 / 共振 / 确认 / 冰点 / 双杀 / 拔葱 / 指路 / 阴买 / 出货?（buy:points）", out => runBuyPointsEval(db, out));
  section(lines, "选股环节归因（edge:attr）", out => runEdgeAttribution(db, out));
  section(lines, "按 10:40 / 14:30 买卖重算推荐（intraday:entry）", out => runIntradayEntry(db, out));
  return lines.join("\n") + "\n";
}

/** 写报告，返回文件路径 */
export function writeResearchReport(db: Db, dataDir: string, slot: ReportSlot): string {
  const dir = path.join(dataDir, "reports");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `research-${shanghaiTs().slice(0, 10)}.txt`);
  const text = buildResearchReport(db, slot);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
  return file;
}
