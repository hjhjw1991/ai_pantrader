/**
 * 离场时点对比：决策当天收盘卖 vs 次日开盘卖（回测现行口径）。
 *
 * 用法：
 *   pnpm backtest:exit-timing                          # 全部交易日
 *   pnpm backtest:exit-timing --from 2025-01-01 --to 2026-12-01 --cash 100000
 *   pnpm backtest:exit-timing --rows 20                # 额外打印差距最大的 20 笔
 *
 * 跑一遍现行策略配置的回测（不存档），对每笔"收盘后决策、次日开盘市价卖出"的离场，
 * 换成"决策当天收盘价卖出"重算这笔的净收益，比胜率、平均收益、隔夜跳空。
 * 回测本身的结果、口径一概不动。判定细节见 lib/backtest/exit-timing.ts。
 *
 * 跑测在密集读库：daemon 正在采集时可能撞 disk I/O error，处置同 backtest:cost-stress
 * （做快照后用 PANTRADER_DATA_DIR 指过去跑，或先停 daemon）。
 */
import { loadCliEnv } from "@/lib/config";
loadCliEnv();

import { openDb } from "@/lib/db";
import { runMigrations } from "@/lib/db/migrate";
import { createSqliteView } from "@/lib/pit/sqlite-view";
import { runBacktest as replay } from "@/lib/backtest/replay";
import { compareExitTiming, type TimingBar, type TimingSide } from "@/lib/backtest/exit-timing";
import { DEFAULT_CONSTRAINTS } from "@/lib/contracts";
import { createV2Engine, defaultSlotRegistry } from "@/lib/strategy/v2";
import { defaultRegistry } from "@/lib/factors";
import { readStrategyConfig } from "@/lib/ui/adapters/strategy";
import { adjFactorOn } from "@/lib/ledger/reconcile";
import { shanghaiTs } from "@/lib/ui/time";

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return null;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? null : v;
}

const db = openDb();
runMigrations(db);

const cfg = readStrategyConfig();
if (!cfg.available) {
  console.error(`策略配置不可用：${cfg.reason}`);
  process.exit(2);
}
const cash = Number(arg("cash") ?? "100000");
if (!Number.isFinite(cash) || cash <= 0) {
  console.error("--cash 必须是正数");
  process.exit(2);
}
const range = (() => {
  const row = db.prepare(
    `SELECT MIN(date) a, MAX(date) b FROM trading_calendar WHERE is_open = 1`
  ).get() as { a: string | null; b: string | null };
  return { from: arg("from") ?? row.a ?? "", to: arg("to") ?? row.b ?? "" };
})();
if (range.from === "" || range.to === "") {
  console.error("取不到交易日历区间，先用 --from/--to 指定，或先跑采集");
  process.exit(2);
}

const constraints = DEFAULT_CONSTRAINTS;
console.log(`区间 ${range.from} → ${range.to}，本金 ${cash.toLocaleString("zh-CN")}，回测中……`);
const t0 = Date.now();
const out = replay({
  from: range.from, to: range.to,
  viewFactory: (asOf: string) => createSqliteView(db, asOf),
  strategy: createV2Engine({ registry: defaultRegistry, slots: defaultSlotRegistry }),
  config: cfg.config,
  initialCash: cash,
  generatedAt: shanghaiTs(),
  constraints,
});
console.log(`回测完成（${((Date.now() - t0) / 1000).toFixed(1)} 秒），${out.detail.closed.length} 笔平仓\n`);

const barStmt = db.prepare(
  `SELECT date, o, h, l, c FROM kline_daily WHERE code = ? AND date <= ? ORDER BY date DESC LIMIT 2`
);
function bar(code: string, date: string): TimingBar | null {
  const rs = barStmt.all(code, date) as Array<{ date: string; o: number | null; h: number | null; l: number | null; c: number | null }>;
  const b = rs[0];
  if (!b || b.date !== date || b.o == null || b.h == null || b.l == null || b.c == null) return null;
  const prev = rs[1]?.c ?? null;
  return { o: b.o, h: b.h, l: b.l, c: b.c, prevClose: prev, adj: adjFactorOn(db, code, date) };
}

const s = compareExitTiming(out.detail.closed, out.detail.trades, constraints.slippage, bar);

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
function line(name: string, x: TimingSide) {
  if (x.n === 0) { console.log(`${name}：无样本`); return; }
  console.log(
    `${name}（${x.n} 笔）\n` +
    `  胜率      次日开盘 ${pct(x.winRateActual)}  →  当天收盘 ${pct(x.winRateAlt)}\n` +
    `  平均收益  次日开盘 ${pct(x.meanActual)}  →  当天收盘 ${pct(x.meanAlt)}\n` +
    `  逐笔      收盘卖更好 ${x.altBetter}、更差 ${x.altWorse}、一样 ${x.same}\n` +
    `  平均隔夜跳空（次日开盘 / 决策日收盘 - 1）${pct(x.meanGap)}`
  );
}
line("全部可比离场", s.all);
line("决策日浮亏的离场（止损类）", s.lossExits);
line("决策日浮盈的离场（止盈回落、期满等）", s.gainExits);
console.log(
  `\n决策日收盘一字跌停、收盘也卖不出（按实际计）：${s.lockedAtClose} 笔\n` +
  `未参与比较：${Object.entries(s.skipped).map(([k, v]) => `${k} ${v}`).join("、")}`
);
if (s.all.n < 30) {
  console.log(`\n样本只有 ${s.all.n} 笔，胜率差几个百分点都在噪声里，别据此改规则。`);
}

const n = Number(arg("rows") ?? "0");
if (n > 0) {
  console.log(`\n差距最大的 ${n} 笔（收盘卖 - 开盘卖）：`);
  for (const r of [...s.rows].sort((a, b) => Math.abs(b.altRet - b.actualRet) - Math.abs(a.altRet - a.actualRet)).slice(0, n)) {
    console.log(
      `  ${r.code} 决策 ${r.decidedOn} 成交 ${r.exitDate}  开盘卖 ${pct(r.actualRet)}  收盘卖 ${pct(r.altRet)}  跳空 ${pct(r.gap)}` +
      `${r.lockedAtClose ? "（收盘一字跌停）" : ""}`
    );
  }
}
db.close();
