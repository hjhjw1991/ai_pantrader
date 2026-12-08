/**
 * 回测过拟合概率（PBO，Bailey / Borwein / López de Prado / Zhu 2015）——组合对称交叉验证（CSCV）。
 *
 * 选择偏差（selection-bias.ts）回答的是"挑最好的那个，运气能送多少分"；
 * PBO 回答的是另一件事："按样本内挑出的冠军，到样本外还算不算好"。
 *
 * 做法：把回测区间按时间切成 S 段（偶数），取其中 S/2 段当样本内、其余当样本外，
 * 所有 C(S, S/2) 种切法都试一遍。每种切法下：
 *   1. 用样本内成绩挑出冠军参数；
 *   2. 看冠军在样本外的相对名次 ω ∈ (0,1)（1 = 样本外也最好）；
 *   3. ω ≤ 0.5，即样本外跌到中位数以下，记为一次"过拟合"。
 * PBO = 过拟合次数 / 切法总数。
 *
 * 读法：PBO 接近 0 → 样本内的冠军到了样本外也靠前，挑选是有信息量的；
 *       PBO ≥ 0.5 → 按样本内挑参数，并不比随手挑一个强 —— 热力图上的峰多半是噪音。
 *
 * 成绩口径用每段日收益拼起来的 Sharpe（均值/标准差，不年化，只比相对名次）。
 * 不用 Calmar：最大回撤是路径依赖的，把不相邻的几段拼起来算回撤没有意义。
 */

export interface PboResult {
  /** 过拟合概率 ∈ [0,1] */
  pbo: number;
  /** 试了多少种样本内/外切法 = C(S, S/2) */
  combos: number;
  /** 时间切成几段 */
  blocks: number;
  /** 参与比较的参数组数 */
  trials: number;
  /** 样本外相对名次 logit 的中位数。> 0 表示冠军在样本外通常仍在上半区 */
  medianLogit: number;
  /** PBO ≥ 0.5 */
  overfitSuspected: boolean;
  note: string;
}

/** 每段至少这么多个交易日，否则一段的 Sharpe 只是噪音 */
export const PBO_MIN_DAYS_PER_BLOCK = 5;
export const PBO_DEFAULT_BLOCKS = 8;

function sharpe(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  const v = xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1);
  const sd = Math.sqrt(v);
  return sd === 0 ? 0 : m / sd;
}

/** n 选 k 的全部组合（下标） */
function combinations(n: number, k: number): number[][] {
  const out: number[][] = [];
  const cur: number[] = [];
  const rec = (start: number) => {
    if (cur.length === k) { out.push([...cur]); return; }
    for (let i = start; i < n; i++) { cur.push(i); rec(i + 1); cur.pop(); }
  };
  rec(0);
  return out;
}

/** 值在数组里的名次（1 = 最小），并列取平均名次 */
function avgRank(values: number[], idx: number): number {
  const v = values[idx];
  let less = 0, equal = 0;
  for (const x of values) {
    if (x < v) less++;
    else if (x === v) equal++;
  }
  return less + (equal + 1) / 2;
}

/**
 * @param returns 每组参数一条日收益序列，等长、同一组交易日（同一次扫描天然满足）
 * @returns 样本不够（组数 < 2，或每段不足 PBO_MIN_DAYS_PER_BLOCK 天）时为 null —— 不编一个数
 */
export function computePbo(returns: number[][], blocks = PBO_DEFAULT_BLOCKS): PboResult | null {
  const N = returns.length;
  if (N < 2 || blocks < 2 || blocks % 2 !== 0) return null;
  const T = returns[0].length;
  if (returns.some(r => r.length !== T)) return null;
  if (Math.floor(T / blocks) < PBO_MIN_DAYS_PER_BLOCK) return null;

  // 切段：前面几段各多分一天，不丢尾巴
  const base = Math.floor(T / blocks), extra = T % blocks;
  const bounds: Array<[number, number]> = [];
  let s = 0;
  for (let b = 0; b < blocks; b++) {
    const len = base + (b < extra ? 1 : 0);
    bounds.push([s, s + len]);
    s += len;
  }

  const combos = combinations(blocks, blocks / 2);
  let overfit = 0;
  const logits: number[] = [];
  for (const isSet of combos) {
    const inIs = new Set(isSet);
    const perfIs: number[] = [], perfOos: number[] = [];
    for (const r of returns) {
      const a: number[] = [], o: number[] = [];
      bounds.forEach(([lo, hi], b) => {
        const seg = r.slice(lo, hi);
        (inIs.has(b) ? a : o).push(...seg);
      });
      perfIs.push(sharpe(a));
      perfOos.push(sharpe(o));
    }
    // 样本内冠军；并列取第一个（参数顺序与网格一致，结果可复现）
    let best = 0;
    for (let n = 1; n < N; n++) if (perfIs[n] > perfIs[best]) best = n;
    const omega = avgRank(perfOos, best) / (N + 1);
    const logit = Math.log(omega / (1 - omega));
    logits.push(logit);
    if (logit <= 0) overfit++;
  }
  logits.sort((a, b) => a - b);
  const mid = logits.length / 2;
  const medianLogit = logits.length % 2 ? logits[Math.floor(mid)] : (logits[mid - 1] + logits[mid]) / 2;
  const pbo = overfit / combos.length;
  const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
  return {
    pbo: r4(pbo),
    combos: combos.length,
    blocks,
    trials: N,
    medianLogit: r4(medianLogit),
    overfitSuspected: pbo >= 0.5,
    note: pbo >= 0.5
      ? `过拟合概率 ${(pbo * 100).toFixed(0)}%：按样本内挑出的冠军，到样本外有一半以上的切法跌到中位数以下 —— 挑参数并不比随手挑强`
      : `过拟合概率 ${(pbo * 100).toFixed(0)}%：样本内的冠军到样本外多数仍在上半区`,
  };
}
