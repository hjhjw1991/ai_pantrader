import type { BacktestReport } from "@/lib/contracts/backtest";
import { MIN_SAMPLE_DAYS, MIN_SAMPLE_TRADES, maxDrawdown } from "@/lib/backtest/metrics";

/**
 * 回测报告并排对比用的纯函数。
 *
 * 对比是调参的主要动作："改了这个数，到底好了没有"。光看两份报告各自的页面，
 * 人得自己来回翻、自己记哪个参数变了 —— 这里把三件事摆到一起：
 * 指标并排、净值叠在同一张图、配置差在哪几个参数。
 */

/**
 * Calmar 被记 0 的原因（与 lib/backtest/metrics.ts 的退化规则同一套常数）。
 *
 * 报告里只有 calmar=0 这个结果，没有原因 —— 原因在回放细节里，没进报告契约。
 * 但规则是确定的，可以从报告本身推回来：不这么做，存档里一排 0.00 看起来像"策略很差"，
 * 其实是"样本不够，不给分"。
 */
export function calmarCaveats(r: Pick<BacktestReport, "equity" | "metrics">): string[] {
  const out: string[] = [];
  if (r.equity.length > 0 && maxDrawdown(r.equity) === 0) out.push("零回撤");
  if (r.metrics.trades < MIN_SAMPLE_TRADES) out.push(`成交 ${r.metrics.trades} 笔 < ${MIN_SAMPLE_TRADES}`);
  if (r.equity.length < MIN_SAMPLE_DAYS) out.push(`${r.equity.length} 个交易日 < ${MIN_SAMPLE_DAYS}`);
  return out;
}

/** 净值归一到起点 = 1，初始资金不同的报告才能画在同一张图上 */
export function normalizedEquity(r: Pick<BacktestReport, "equity">): Array<{ date: string; value: number }> {
  const base = r.equity[0]?.equity;
  if (!base || !Number.isFinite(base) || base <= 0) return [];
  return r.equity.map(p => ({ date: p.date, value: p.equity / base }));
}

/** 把配置摊平成 "a.b.c" → 值（数组整体当一个值比较，不逐元素展开） */
function flatten(obj: unknown, prefix: string, out: Map<string, unknown>): void {
  if (obj !== null && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      flatten(v, prefix ? `${prefix}.${k}` : k, out);
    }
    return;
  }
  out.set(prefix, obj);
}

export interface ConfigDiffRow {
  path: string;
  /** 与报告顺序一一对应；某份配置里没有这个参数为 undefined */
  values: unknown[];
}

/**
 * 只列出**不全相同**的参数。全相同的几十行对调参没有信息量，只会把那两三行差异淹掉。
 * version 也照常参与比较 —— 两份报告跑的是不同版本，这本身就是要看到的差异。
 */
export function configDiff(configs: unknown[]): ConfigDiffRow[] {
  // 老存档可能没有 config：当成空配置，它的每个参数都显示为"（无）"，而不是凭空多出一行空路径
  const flat = configs.map(c => {
    const m = new Map<string, unknown>();
    if (c !== null && typeof c === "object" && !Array.isArray(c)) flatten(c, "", m);
    return m;
  });
  const paths = new Set<string>();
  for (const m of flat) for (const k of m.keys()) paths.add(k);
  const rows: ConfigDiffRow[] = [];
  for (const path of [...paths].sort()) {
    const values = flat.map(m => m.get(path));
    const first = JSON.stringify(values[0]);
    if (values.some(v => JSON.stringify(v) !== first)) rows.push({ path, values });
  }
  return rows;
}

/** 对比最多几份：再多，表格和叠图都读不出东西 */
export const COMPARE_MAX = 4;
