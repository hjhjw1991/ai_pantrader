/**
 * 下跌途中做反弹的三个买点（来源：抖音「曲线超哥」视频《下降途中做反弹，有三个好的买点》，
 * 2027-01-02 按视频字幕整理）。
 *
 * 视频原话（字幕）→ 这里的落地口径：
 *
 *   ① 恐慌性买点（左侧）："把最近这段时间调整最深的 3 个交易日找出来，统计调整幅度，记为 A；
 *      再找出最近这段时间跌停板数量最多的 3 个交易日，数量记为 B。当行情 A 和 B 的数值成倍增大的时候，
 *      那就是恐慌性买点，通常伴随放量。"
 *      → 大盘：上证当天跌幅 ≥ 2 × A，且全市场跌停家数 ≥ 2 × B（A、B = 前 60 个交易日里最深 3 天的均值）。
 *        另设跌停家数下限，避免基准接近 0 时两三家跌停就"成倍"。
 *      → 个股（改编，视频只讲大盘）：个股当天跌幅 ≥ 2 × 它自己的 A，且放量（≥ 1.5 × 20 日均量）——
 *        单只票没有"跌停家数"，用放量代替"恐慌割肉"。
 *
 *   ② 共振性买点（左侧）："下降趋势中创新低是很容易的事。当上证、深成、创业、科创这 4 个指数
 *      连续缩量、同时同步连续 3 个交易日不创新低，说明这几个指数同时产生了共振的止跌信号。"
 *      → 每个指数各自判"止跌"：近 20 日最低点出现在 3～10 个交易日前、低点那天收在 MA20 下方（下降途中），
 *        低点之后的均量低于低点当天、当天量低于 20 日均量（缩量）。4 个指数在同一天都成立 = 共振；
 *        只标成立的第一天。
 *      → 个股"止跌"用同一口径单独标出，作为个股自己的左侧信号。
 *
 *   ③ 确认性买点（右侧）："在恐慌性买点和共振买点（左侧）之后、没有上涨之前，出现一根中阳线，
 *      这时就出现了右侧买点。这根中阳线要求放量，而且要持续放量（否则就是追高）。"
 *      → 左侧信号后 10 个交易日内，价格离左侧以来的最低点涨幅不到 8%（还没涨起来），
 *        出现中阳线（主板 ≥ 4%、创业 / 科创 ≥ 6%、北交所 ≥ 8%、指数 ≥ 1.5%，且收阳）
 *        并放量（≥ 1.5 × 前 5 日均量）。次日量仍 ≥ 1.2 × 前 5 日均量 = 持续放量，确认成立；
 *        次日缩回去 = 量没持续；当天就是最后一根 = 待次日确认。
 *
 * 纯函数，不读库、不联网：同一套口径既给"看图时现算"用，也给研究报告回测用。
 *
 * 注意：这是视频里的主观方法，系统没有验证过它能赚钱。只做标注，不进推荐。
 * 研究报告里有它的历史回看（lib/research/buy-points-eval.ts），以那里的数字为准。
 */

export interface DayBar { date: string; o: number; h: number; l: number; c: number; vol: number }

export type BuyKind = "恐慌" | "共振" | "止跌" | "确认";
export type BuyScope = "大盘" | "个股";
export type ConfirmState = "成立" | "量未持续" | "待次日确认";

export interface BuyPoint {
  date: string;
  kind: BuyKind;
  scope: BuyScope;
  /** 一句话说明触发时的数字 */
  note: string;
  /** 只有确认性买点有 */
  state?: ConfirmState;
}

export const BP = {
  /** A / B 的基准窗口（交易日） */
  baseDays: 60,
  /** "成倍"：当天 ≥ 基准的几倍 */
  mult: 2,
  /** 大盘恐慌：当天跌停家数至少这么多，才算"成倍" */
  minLimitDown: 30,
  /** 个股恐慌：放量倍数（对 20 日均量） */
  panicVolMult: 1.5,
  /** 止跌：近 20 日低点距今至少 / 至多多少个交易日 */
  stallMin: 3,
  stallMax: 10,
  lowWindow: 20,
  /** 确认：左侧信号之后多少个交易日内有效 */
  confirmWithin: 10,
  /** 确认：离左侧以来最低点涨幅不到这个数，才算"还没涨" */
  notRisenMax: 0.08,
  /** 确认：放量倍数（对前 5 日均量） */
  confirmVolMult: 1.5,
  /** 确认：次日量 ≥ 前 5 日均量的几倍算"持续放量" */
  followVolMult: 1.2,
} as const;

/** 共振看的四个指数（新浪 symbol，与 lib/data/indices.ts 同口径） */
export const RESONANCE_INDICES = ["sh000001", "sz399001", "sz399006", "sh000688"] as const;
export const INDEX_NAMES: Record<string, string> = {
  sh000001: "上证", sz399001: "深成", sz399006: "创业板", sh000688: "科创50",
};

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

function mean(xs: number[]): number {
  return xs.length === 0 ? NaN : xs.reduce((s, x) => s + x, 0) / xs.length;
}

/** 前 3 大的均值；不足 3 个用现有的。线性扫一遍（全市场回看时每票每天都调，不能排序） */
function topMean(xs: number[]): number {
  let a = -Infinity, b = -Infinity, c = -Infinity, n = 0;
  for (const x of xs) {
    if (!Number.isFinite(x)) continue;
    n++;
    if (x > a) { c = b; b = a; a = x; } else if (x > b) { c = b; b = x; } else if (x > c) c = x;
  }
  if (n === 0) return NaN;
  return n === 1 ? a : n === 2 ? (a + b) / 2 : (a + b + c) / 3;
}

/** 当日跌幅（正数 = 跌），没有前收时 NaN */
function dropAt(b: DayBar[], i: number): number {
  if (i <= 0 || !(b[i - 1].c > 0)) return NaN;
  return -(b[i].c / b[i - 1].c - 1);
}

function volAvg(b: DayBar[], from: number, to: number): number {
  const xs: number[] = [];
  for (let j = Math.max(0, from); j <= to && j < b.length; j++) xs.push(b[j].vol);
  return mean(xs);
}

function ma(b: DayBar[], i: number, n: number): number {
  if (i < n - 1) return NaN;
  let s = 0;
  for (let j = i - n + 1; j <= i; j++) s += b[j].c;
  return s / n;
}

/** 个股中阳线阈值（涨幅）；指数用 index */
export function midYangPct(board: "主板" | "创业板" | "科创板" | "北交所" | "指数"): number {
  switch (board) {
    case "指数": return 0.015;
    case "创业板": case "科创板": return 0.06;
    case "北交所": return 0.08;
    default: return 0.04;
  }
}

/**
 * 大盘恐慌：上证跌幅与全市场跌停家数同时 ≥ 基准的 2 倍。
 * dt：date → 跌停家数。没有那天的家数就不判（宁可漏，不拿 0 充数）。
 */
export function marketPanic(sh: DayBar[], dt: Map<string, number>, o = BP): BuyPoint[] {
  const out: BuyPoint[] = [];
  for (let i = o.baseDays + 1; i < sh.length; i++) {
    const d = dropAt(sh, i);
    const n = dt.get(sh[i].date);
    if (!(d > 0) || n === undefined) continue;
    const drops: number[] = [];
    const dts: number[] = [];
    for (let j = i - o.baseDays; j < i; j++) {
      drops.push(dropAt(sh, j));
      const x = dt.get(sh[j].date);
      if (x !== undefined) dts.push(x);
    }
    if (dts.length < o.baseDays / 2) continue;   // 跌停家数历史太短，B 不可信
    const A = topMean(drops.filter(x => x > 0));
    const B = topMean(dts);
    if (!(A > 0)) continue;
    if (d >= o.mult * A && n >= o.mult * B && n >= o.minLimitDown) {
      const vr = sh[i].vol / volAvg(sh, i - 20, i - 1);
      out.push({
        date: sh[i].date, kind: "恐慌", scope: "大盘",
        note: `上证跌 ${pct(d)}（A=${pct(A)}），跌停 ${n} 家（B=${B.toFixed(0)}）` + (Number.isFinite(vr) ? `，量比 ${vr.toFixed(1)}` : ""),
      });
    }
  }
  return out;
}

/** 个股恐慌（改编）：跌幅 ≥ 2 × 自身 A，且放量 */
export function stockPanic(b: DayBar[], o = BP): BuyPoint[] {
  const out: BuyPoint[] = [];
  for (let i = o.baseDays + 1; i < b.length; i++) {
    const d = dropAt(b, i);
    if (!(d > 0)) continue;
    // 先判放量（便宜、绝大多数天过不了），再算 A
    const v20 = volAvg(b, i - 20, i - 1);
    if (!(b[i].vol >= o.panicVolMult * v20)) continue;
    const drops: number[] = [];
    for (let j = i - o.baseDays; j < i; j++) drops.push(dropAt(b, j));
    const A = topMean(drops.filter(x => x > 0));
    if (A > 0 && d >= o.mult * A) {
      out.push({ date: b[i].date, kind: "恐慌", scope: "个股", note: `跌 ${pct(d)}（自身 A=${pct(A)}），量比 ${(b[i].vol / v20).toFixed(1)}` });
    }
  }
  return out;
}

/**
 * 某一天是否处于"下降途中止跌"状态：近 20 日最低点在 3～10 个交易日前、低点收在 MA20 下方、
 * 低点之后缩量（均量 < 低点当天量，当天量 < 20 日均量）。
 */
export function stallAt(b: DayBar[], i: number, o = BP): boolean {
  return stallLow(b, i, o) >= 0;
}

/** 止跌成立时返回那个低点的下标，否则 -1 */
function stallLow(b: DayBar[], i: number, o = BP): number {
  if (i < o.lowWindow + 20) return -1;
  let j = i;
  for (let k = i - o.lowWindow; k <= i; k++) if (b[k].l < b[j].l || (b[k].l === b[j].l && k < j)) j = k;
  const age = i - j;
  if (age < o.stallMin || age > o.stallMax) return -1;
  if (!(b[j].c < ma(b, j, 20))) return -1;
  const after = volAvg(b, j + 1, i);
  return after < b[j].vol && b[i].vol < volAvg(b, i - 20, i - 1) ? j : -1;
}

/** 同一个低点只标一次（成立的第一天）：低点后缩量天天都满足，不能天天报 */
export function stockStall(b: DayBar[], o = BP): BuyPoint[] {
  const out: BuyPoint[] = [];
  const seen = new Set<number>();
  for (let i = 1; i < b.length; i++) {
    const j = stallLow(b, i, o);
    if (j < 0 || seen.has(j)) continue;
    seen.add(j);
    out.push({ date: b[i].date, kind: "止跌", scope: "个股", note: `${b[j].date} 低点后 ${i - j} 天不创新低且缩量` });
  }
  return out;
}

/**
 * 四指数共振：同一天四个指数都处于止跌状态。按日期对齐（停牌 / 缺数据的那天不判）。
 * 只标成立的第一天。
 */
export function resonance(indices: Record<string, DayBar[]>, o = BP): BuyPoint[] {
  const series = RESONANCE_INDICES.map(s => indices[s]);
  if (series.some(s => !s || s.length === 0)) return [];
  const pos = series.map(s => new Map(s.map((x, i) => [x.date, i])));
  const dates = series[0].map(x => x.date);
  const out: BuyPoint[] = [];
  let prev = false;
  for (const d of dates) {
    const idx = pos.map(m => m.get(d));
    const all = idx.every((i, k) => i !== undefined && stallAt(series[k], i, o));
    if (all && !prev) {
      out.push({ date: d, kind: "共振", scope: "大盘", note: "上证 / 深成 / 创业板 / 科创50 同时缩量、3 天以上不创新低" });
    }
    prev = all;
  }
  return out;
}

/**
 * 确认性买点：左侧信号后 10 天内、还没涨起来时出现放量中阳线。
 * left：左侧信号的日期（大盘或个股都算）。
 */
export function confirmPoints(
  b: DayBar[], left: string[], yangPct: number, scope: BuyScope, o = BP,
): BuyPoint[] {
  const pos = new Map(b.map((x, i) => [x.date, i]));
  const leftIdx = [...new Set(left)].map(d => pos.get(d)).filter((i): i is number => i !== undefined).sort((a, c) => a - c);
  const out: BuyPoint[] = [];
  let lastUsedLeft = -1;
  for (let i = 6; i < b.length; i++) {
    const g = b[i].c / b[i - 1].c - 1;
    if (!(g >= yangPct) || !(b[i].c > b[i].o)) continue;
    const v5 = volAvg(b, i - 5, i - 1);
    if (!(b[i].vol >= o.confirmVolMult * v5)) continue;
    // 最近一个在 [i-10, i-1] 里的左侧信号
    let s = -1;
    for (const k of leftIdx) if (k < i && k >= i - o.confirmWithin) s = k;
    if (s < 0 || s === lastUsedLeft) continue;   // 一个左侧信号只配一根确认阳线
    let low = Infinity;
    for (let k = s; k < i; k++) low = Math.min(low, b[k].l);
    if (!(b[i - 1].c <= low * (1 + o.notRisenMax))) continue;
    let state: ConfirmState;
    if (i + 1 >= b.length) state = "待次日确认";
    else state = b[i + 1].vol >= o.followVolMult * v5 ? "成立" : "量未持续";
    out.push({
      date: b[i].date, kind: "确认", scope, state,
      note: `涨 ${pct(g)}，量比 ${(b[i].vol / v5).toFixed(1)}（左侧 ${b[s].date}）`,
    });
    lastUsedLeft = s;
  }
  return out;
}

export interface BuyPointInput {
  /** 个股日线（前复权或不复权都行，只用涨跌幅与量）；看大盘时可为空 */
  stock: DayBar[];
  board: "主板" | "创业板" | "科创板" | "北交所";
  /** 四个指数 + 上证的日线，键为新浪 symbol */
  indices: Record<string, DayBar[]>;
  /** date → 全市场跌停家数 */
  limitDown: Map<string, number>;
}

export interface BuyPointResult {
  points: BuyPoint[];
  /** 最后一根个股 K 线的日期 */
  asOf: string | null;
  /** 最近一根是不是落在某个买点上，给界面一句话 */
  latest: BuyPoint[];
  /** 最近 N 天（默认 10）内的左侧信号，提示"该盯确认阳线了" */
  pendingLeft: BuyPoint[];
}

/** 大盘那部分与个股无关：扫全市场时先算一次传进来，不必每只票重算 */
export function marketBuyPoints(indices: Record<string, DayBar[]>, limitDown: Map<string, number>, o = BP): { panic: BuyPoint[]; res: BuyPoint[] } {
  return { panic: marketPanic(indices["sh000001"] ?? [], limitDown, o), res: resonance(indices, o) };
}

export function computeBuyPoints(inp: BuyPointInput, o = BP, pre?: { panic: BuyPoint[]; res: BuyPoint[] }): BuyPointResult {
  const sh = inp.indices["sh000001"] ?? [];
  const m = pre ?? marketBuyPoints(inp.indices, inp.limitDown, o);
  const mPanic = m.panic;
  const mRes = m.res;
  const sPanic = stockPanic(inp.stock, o);
  const sStall = stockStall(inp.stock, o);
  const left = [...mPanic, ...mRes, ...sPanic, ...sStall].map(p => p.date);
  const sConfirm = confirmPoints(inp.stock, left, midYangPct(inp.board), "个股", o);
  const points = [...mPanic, ...mRes, ...sPanic, ...sStall, ...sConfirm]
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const asOf = inp.stock.length > 0 ? inp.stock[inp.stock.length - 1].date : (sh.length > 0 ? sh[sh.length - 1].date : null);
  const latest = asOf === null ? [] : points.filter(p => p.date === asOf);
  let pendingLeft: BuyPoint[] = [];
  if (inp.stock.length > 0) {
    const from = inp.stock[Math.max(0, inp.stock.length - o.confirmWithin)].date;
    const confirmedAfter = (d: string) => sConfirm.some(c => c.date > d);
    pendingLeft = points.filter(p => p.kind !== "确认" && p.date >= from && !confirmedAfter(p.date));
  }
  return { points, asOf, latest, pendingLeft };
}
