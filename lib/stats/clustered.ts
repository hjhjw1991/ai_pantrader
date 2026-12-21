/**
 * 按交易日聚类的显著性统计 —— 全系统评估"一条规则有没有用"的唯一口径。
 *
 * 为什么要单独一份（2026-12-21 圆桌）：同一天出的信号踩的是同一段行情，同涨同跌，
 * 不是独立观测。按笔算标准误会把"今天行情好"数成 N 份证据：
 *   - horizon_sweep 给"持仓 1 日"的 t 5.62 是逐笔算的；
 *   - 个股超跌反包 1557 条只落在 234 天里，单日最多 142 条，设计效应约 19；
 *   - 弱转强竞价单逐笔 t 2.9，按日只有 1.8。
 * 影子盘 stats.ts 早在 2026-09 就改成了日度序列，但扫参脚本和信号对账各算各的，
 * 结论对不上。之后凡是"某规则好不好"，都过这里。
 *
 * 口径：
 *   - 先把同一天的观测平均成一个数，再对日度序列求均值、标准误（n−1）、t。
 *     每天等权 —— 一天 100 条信号和一天 1 条信号，在"规则在多少种行情下有效"上同样是一票。
 *   - 中位数、胜率、去尾均值按**逐笔**报：它们描述的是"一条信号典型长什么样"，
 *     不做显著性判断。去尾 = 去掉收益最好的 5%，看结论是不是靠几笔暴涨撑着。
 *   - 前后两段按**交易日**对半切（不是按笔），只有两段同向才算稳定。
 *   - 超额 = 减去同日基准（随机个股日 / 等权市场）。只报绝对收益会把反弹日的贝塔当成信号的本事。
 */

export interface DayObs {
  /** 交易日 YYYY-MM-DD，聚类键 */
  day: string;
  /** 收益（百分点） */
  ret: number;
}

export interface ClusteredStat {
  /** 逐笔条数 */
  nRows: number;
  /** 有观测的交易日数 —— 真正的独立样本量 */
  nDays: number;
  /** 日度等权均值（百分点） */
  mean: number | null;
  /** 日度均值的标准误；不足 2 天为 null */
  se: number | null;
  /** mean / se；se 为 0 或 null 时为 null */
  t: number | null;
  /** 逐笔中位数 */
  median: number | null;
  /** 逐笔胜率（ret > 0 的占比） */
  winRate: number | null;
  /** 逐笔去掉最好 5% 后的均值：与 mean 差得多 = 靠尾部撑着 */
  trimmedMean: number | null;
}

export interface HalvesStat {
  all: ClusteredStat;
  first: ClusteredStat;
  second: ClusteredStat;
  /** 两段切分点：second 从这一天起 */
  cut: string | null;
  /** 两段均值同号且都不为 null */
  sameSign: boolean;
}

const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;

function finite(obs: readonly DayObs[]): DayObs[] {
  return obs.filter(o => typeof o.day === "string" && o.day.length > 0 && Number.isFinite(o.ret));
}

/** 日度序列：同日平均，按日期升序 */
export function dailySeries(obs: readonly DayObs[]): DayObs[] {
  const by = new Map<string, { s: number; n: number }>();
  for (const o of finite(obs)) {
    const d = by.get(o.day) ?? { s: 0, n: 0 };
    d.s += o.ret; d.n++;
    by.set(o.day, d);
  }
  return [...by.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([day, d]) => ({ day, ret: d.s / d.n }));
}

export function clusteredStat(obs: readonly DayObs[]): ClusteredStat {
  const rows = finite(obs);
  const days = dailySeries(rows);
  const nRows = rows.length, nDays = days.length;
  if (nRows === 0) {
    return { nRows: 0, nDays: 0, mean: null, se: null, t: null, median: null, winRate: null, trimmedMean: null };
  }
  const m = days.reduce((s, d) => s + d.ret, 0) / nDays;
  let se: number | null = null;
  if (nDays >= 2) {
    const v = days.reduce((s, d) => s + (d.ret - m) ** 2, 0) / (nDays - 1);
    se = Math.sqrt(v / nDays);
  }
  const sorted = rows.map(r => r.ret).sort((a, b) => a - b);
  const median = sorted.length % 2
    ? sorted[sorted.length >> 1]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  // 去掉最好的 5%（至少保留 1 条）。条数少于 20 时 floor 为 0，等于不去尾 —— 样本太少谈不上尾部
  const drop = Math.floor(sorted.length * 0.05);
  const kept = sorted.slice(0, Math.max(1, sorted.length - drop));
  return {
    nRows, nDays,
    mean: r6(m),
    se: se === null ? null : r6(se),
    t: se === null || se === 0 ? null : r6(m / se),
    median: r6(median),
    winRate: r6(rows.filter(r => r.ret > 0).length / nRows),
    trimmedMean: r6(kept.reduce((s, x) => s + x, 0) / kept.length),
  };
}

/**
 * 全段 + 按交易日对半切的前后两段。切分点取有观测的交易日的中位日：
 * 前段 = 前一半交易日，后段 = 后一半（奇数天时后段多一天）。
 * 可传 cut 固定切分日（second 从 cut 起），便于和别的报告对齐。
 */
export function halvesStat(obs: readonly DayObs[], cut?: string): HalvesStat {
  const rows = finite(obs);
  const days = dailySeries(rows).map(d => d.day);
  const c = cut ?? (days.length >= 2 ? days[Math.floor(days.length / 2)] : null);
  const first = c === null ? [] : rows.filter(r => r.day < c);
  const second = c === null ? rows : rows.filter(r => r.day >= c);
  const a = clusteredStat(first), b = clusteredStat(second);
  return {
    all: clusteredStat(rows),
    first: a, second: b, cut: c,
    sameSign: a.mean !== null && b.mean !== null && a.mean !== 0 && b.mean !== 0
      && Math.sign(a.mean) === Math.sign(b.mean),
  };
}

/**
 * 超额：每条观测减去同日基准。基准缺失的那天整天丢掉 —— 拿 0 顶替等于说"那天大盘没动"。
 */
export function excessVs(obs: readonly DayObs[], bench: ReadonlyMap<string, number>): DayObs[] {
  const out: DayObs[] = [];
  for (const o of finite(obs)) {
    const b = bench.get(o.day);
    if (b === undefined || !Number.isFinite(b)) continue;
    out.push({ day: o.day, ret: o.ret - b });
  }
  return out;
}

/** 一行人读摘要：`n=623 笔/115 天  日均 +0.91%  t 1.6  中位 +1.43%  胜率 62%  去尾 +0.40%` */
export function formatStat(s: ClusteredStat): string {
  if (s.nRows === 0) return "无样本";
  const pct = (x: number | null, sign = true): string =>
    x === null ? "—" : `${sign && x >= 0 ? "+" : ""}${x.toFixed(2)}%`;
  return `n=${s.nRows} 笔/${s.nDays} 天  日均 ${pct(s.mean)}  t ${s.t === null ? "—" : s.t.toFixed(2)}` +
    `  中位 ${pct(s.median)}  胜率 ${s.winRate === null ? "—" : `${Math.round(s.winRate * 100)}%`}` +
    `  去尾 ${pct(s.trimmedMean)}`;
}

/** 两段摘要 + 稳定性判语。显著性线：|t| ≥ 2 且两段同向 */
export function formatHalves(h: HalvesStat): string {
  const verdict = h.all.t !== null && Math.abs(h.all.t) >= 2 && h.sameSign
    ? "两段同向且 |t|≥2：可信"
    : h.sameSign ? "两段同向但不显著：证据不足" : "两段方向相反：不稳定";
  return `全段 ${formatStat(h.all)}\n  前段 ${formatStat(h.first)}\n  后段 ${formatStat(h.second)}` +
    `（自 ${h.cut ?? "—"}）\n  → ${verdict}`;
}
