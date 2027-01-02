/**
 * 「曲线超哥」其他视频里能写成规则的信号（2027-01-02 读了他 46 条讲方法的视频字幕后整理）。
 * 视频三法（恐慌 / 共振 / 确认）在 lib/signals/buy-points.ts，这里是其余的：
 *
 * 大盘
 *   冰点 N   《下降中如何获利》《行情的三个买点》："市场平均跌幅大于 2%，接近或超过 4000 家下跌"。
 *            他给的次日成功率：暴跌第 1 天买 50%+，连续 2 天第 3 天 70%+，连续 3 天第 4 天 90%+。
 *            → 全市场平均跌幅 ≤ -2% 且下跌家数占比 ≥ 75%（4000 / 5400 ≈ 74%；早年股票少，用占比不用绝对数）。
 *              N = 连续满足的天数。
 *   双杀     《量化左侧右侧抄底》："上证单日跌幅超过 3%，并且深成指跌幅超过 5%"。
 *   震荡起   《单边还是震荡》："3 个主流指数同时连续 3 个交易日不创新高（或不创新低），单边行情结束进入震荡；
 *            否则默认单边延续。"→ 上证 / 深成 / 创业板，新高新低按 20 日窗口；三者最后一个新高（或新低）
 *            恰好在 3 天前的那天标一次，且之前 10 天里至少 3 天有指数创新高（或新低）——先得真有单边。当前行情状态另给一句话（单边上 / 单边下 / 震荡）。
 *
 * 个股
 *   拔葱     《高胜率形态一》旱地拔葱："均线粘合、窄幅震荡之后一根放量中阳，开盘价低于所有均线，
 *            收盘价高于所有均线"。→ 前一天 MA5/10/20 相差 ≤ 3%，前 10 天振幅 ≤ 12%，
 *            当天中阳（同 buy-points 的中阳阈值）且量 ≥ 1.5 × 前 5 日均量，开 < 所有均线 < 收。
 *   指路     同上，仙人指路："均线刚开始向上发散，一根长上影小阳线，上影创近期新高，冲高缩量，
 *            收盘仍在所有均线之上"。→ MA5 > MA10 > MA20 且 MA20 向上、5 天前还不是这个排列；
 *            收阳、上影 ≥ 2 倍实体且 ≥ 2%，最高价创 20 日新高，量 ≤ 前 5 日均量，收盘在所有均线上。
 *   阴买     《高胜率阴线买点》（只在上升趋势里用）："中阳次日惯性冲高回落的缩量小阴线；
 *            或中阳次日平开低开、放量探底回升、实体不大、没有冲高"。
 *            → 收盘在 MA20 上且 MA20 比 5 天前高；前一天放量中阳；当天收阴、实体 ≤ 2%；
 *              缩量型：量 < 前一天且最高价冲过前收；探底型：开 ≤ 前收、量 ≥ 前一天、下影 ≥ 2 倍实体、
 *              最高不超过前收 1%。
 *   出货?    《分辨出货和洗盘》："出货在累计涨幅较高的位置（一般个股 30% 左右）；放量大阴线完全吞没前面的大阳线，
 *            或者放量冲高回落留长上影线"。→ 前一天收盘比 60 日最低价高 ≥ 30%，且二选一：
 *            吞没型：前一天中阳、当天收阴、开 ≥ 前收、收 ≤ 前一天开盘、量 ≥ 前一天；
 *            长上影型：上影 ≥ 2 倍实体且 ≥ 4%、量 ≥ 1.5 × 前 5 日均量、最高价创 20 日新高。
 *
 * 他视频里的胜率都是自己报的、没给样本数。这里只做标注，不进推荐；
 * 每个信号赚不赚钱看研究报告里的回看（lib/research/buy-points-eval.ts）。纯函数，不读库不联网。
 */
import { midYangPct, type DayBar } from "@/lib/signals/buy-points";

export type ChaogeKind = "冰点" | "双杀" | "震荡起" | "拔葱" | "指路" | "阴买" | "出货?";
export type ChaogeScope = "大盘" | "个股";

export interface ChaogeSignal {
  date: string;
  kind: ChaogeKind;
  scope: ChaogeScope;
  /** 买 = 看多信号，卖 = 警示，市 = 行情状态 */
  side: "买" | "卖" | "市";
  /** 冰点的连续天数 */
  n?: number;
  note: string;
}

/** date → 全市场涨跌家数与平均涨幅（百分点），来自 sentiment_daily 或盘中快照 */
export interface Breadth { up: number; down: number; flat: number; avgPct: number | null }

export type Regime = "单边上" | "单边下" | "震荡";

export const CG = {
  iceAvgPct: -2,
  iceDownShare: 0.75,
  shDrop: 0.03,
  szDrop: 0.05,
  regimeWindow: 20,
  regimeDays: 3,
  /** 震荡起之前要真走出过单边：前 10 天里至少这么多天有指数创新高（或新低） */
  trendMinHits: 3,
  trendLookback: 10,
  maSpread: 0.03,
  flatRange: 0.12,
  yangVolMult: 1.5,
  shadowMin: 0.02,
  yinBodyMax: 0.02,
  topGain: 0.3,
  topShadow: 0.04,
} as const;

export const REGIME_INDICES = ["sh000001", "sz399001", "sz399006"] as const;

type Board = Parameters<typeof midYangPct>[0];
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

function ma(b: DayBar[], i: number, n: number): number {
  if (i < n - 1) return NaN;
  let s = 0;
  for (let j = i - n + 1; j <= i; j++) s += b[j].c;
  return s / n;
}
function volAvg(b: DayBar[], from: number, to: number): number {
  let s = 0, n = 0;
  for (let j = Math.max(0, from); j <= to; j++) { s += b[j].vol; n++; }
  return n === 0 ? NaN : s / n;
}
function maxHigh(b: DayBar[], from: number, to: number): number {
  let m = -Infinity;
  for (let j = Math.max(0, from); j <= to; j++) m = Math.max(m, b[j].h);
  return m;
}
function minLow(b: DayBar[], from: number, to: number): number {
  let m = Infinity;
  for (let j = Math.max(0, from); j <= to; j++) m = Math.min(m, b[j].l);
  return m;
}
const gain = (b: DayBar[], i: number) => (i > 0 && b[i - 1].c > 0 ? b[i].c / b[i - 1].c - 1 : NaN);

// ───────────────────────── 大盘 ─────────────────────────

/** 冰点：平均跌幅 ≤ -2% 且下跌占比 ≥ 75%，N = 连续天数。dates 给出交易日顺序 */
export function iceDays(dates: string[], breadth: Map<string, Breadth>, o = CG): ChaogeSignal[] {
  const out: ChaogeSignal[] = [];
  let run = 0;
  for (const d of dates) {
    const x = breadth.get(d);
    const tot = x ? x.up + x.down + x.flat : 0;
    const hit = !!x && tot > 0 && x.avgPct !== null && x.avgPct <= o.iceAvgPct && x.down / tot >= o.iceDownShare;
    if (!x) { run = 0; continue; }
    run = hit ? run + 1 : 0;
    if (hit) {
      out.push({ date: d, kind: "冰点", scope: "大盘", side: "买", n: run,
        note: `连续第 ${run} 天暴跌：平均 ${x.avgPct!.toFixed(2)}%，${x.down} 家下跌（${pct(x.down / tot)}）` });
    }
  }
  return out;
}

/** 双杀：上证跌 ≥ 3% 且深成跌 ≥ 5%（按日期对齐） */
export function doubleKill(sh: DayBar[], sz: DayBar[], o = CG): ChaogeSignal[] {
  const szPos = new Map(sz.map((x, i) => [x.date, i]));
  const out: ChaogeSignal[] = [];
  for (let i = 1; i < sh.length; i++) {
    const j = szPos.get(sh[i].date);
    if (j === undefined || j < 1) continue;
    const a = gain(sh, i), b = gain(sz, j);
    if (a <= -o.shDrop && b <= -o.szDrop) {
      out.push({ date: sh[i].date, kind: "双杀", scope: "大盘", side: "买", note: `上证 ${pct(a)}，深成 ${pct(b)}` });
    }
  }
  return out;
}

/**
 * 单边 / 震荡：三指数同时连续 3 天不创 20 日新高（或新低）= 进入震荡，标在成立的第一天。
 * 返回信号与最后一天的状态。
 */
export function regimeSignals(indices: Record<string, DayBar[]>, o = CG): { signals: ChaogeSignal[]; regime: Regime | null; regimeNote: string } {
  const series = REGIME_INDICES.map(s => indices[s] ?? []);
  if (series.some(s => s.length < o.regimeWindow + 5)) return { signals: [], regime: null, regimeNote: "指数日线不足" };
  const pos = series.map(s => new Map(s.map((x, i) => [x.date, i])));
  const lastHi = series.map(() => -1), lastLo = series.map(() => -1);
  const signals: ChaogeSignal[] = [];
  const hiHit: boolean[] = [false], loHit: boolean[] = [false];   // 按对齐后的第 t 天记"有没有指数创新高 / 新低"
  let t = 0;
  let hiAge = Infinity, loAge = Infinity;
  for (const d of series[0].map(x => x.date)) {
    const idx = pos.map(m => m.get(d));
    if (idx.some(i => i === undefined)) continue;
    t++;
    hiHit[t] = false; loHit[t] = false;
    idx.forEach((i, k) => {
      const s = series[k];
      if (i! < o.regimeWindow) return;
      if (s[i!].h >= maxHigh(s, i! - o.regimeWindow, i! - 1)) { lastHi[k] = t; hiHit[t] = true; }
      if (s[i!].l <= minLow(s, i! - o.regimeWindow, i! - 1)) { lastLo[k] = t; loHit[t] = true; }
    });
    const hits = (h: boolean[]) => { let n = 0; for (let k = Math.max(1, t - o.trendLookback); k < t; k++) if (h[k]) n++; return n; };
    if (t <= o.regimeWindow) continue;
    hiAge = t - Math.max(...lastHi);
    loAge = t - Math.max(...lastLo);
    const name = (ages: number[]) => ages.map((_, k) => ["上证", "深成", "创业板"][k]).join("/");
    if (Math.max(...lastHi) > 0 && hiAge === o.regimeDays && loAge > o.regimeDays && hits(hiHit) >= o.trendMinHits) {
      signals.push({ date: d, kind: "震荡起", scope: "大盘", side: "市", note: `${name(lastHi)} 同时 ${o.regimeDays} 天不创新高：上涨单边结束，转高抛低吸` });
    } else if (Math.max(...lastLo) > 0 && loAge === o.regimeDays && hiAge > o.regimeDays && hits(loHit) >= o.trendMinHits) {
      signals.push({ date: d, kind: "震荡起", scope: "大盘", side: "市", note: `${name(lastLo)} 同时 ${o.regimeDays} 天不创新低：下跌单边结束，转高抛低吸` });
    }
  }
  let regime: Regime, regimeNote: string;
  if (hiAge < o.regimeDays && hiAge <= loAge) { regime = "单边上"; regimeNote = `${hiAge === 0 ? "今天" : `${hiAge} 天前`}还有指数创 20 日新高：追涨为主`; }
  else if (loAge < o.regimeDays) { regime = "单边下"; regimeNote = `${loAge === 0 ? "今天" : `${loAge} 天前`}还有指数创 20 日新低：不抄底，等冰点或止跌`; }
  else { regime = "震荡"; regimeNote = `三指数已 ${Math.min(hiAge, loAge)} 天既不创新高也不创新低：高抛低吸`; }
  return { signals, regime, regimeNote };
}

// ───────────────────────── 个股 ─────────────────────────

function mas(b: DayBar[], i: number): number[] {
  return [ma(b, i, 5), ma(b, i, 10), ma(b, i, 20)];
}

export function stockChaoge(b: DayBar[], board: Board, o = CG): ChaogeSignal[] {
  const yang = midYangPct(board);
  const out: ChaogeSignal[] = [];
  for (let i = 61; i < b.length; i++) {
    const x = b[i], p = b[i - 1];
    const g = gain(b, i);
    const v5 = volAvg(b, i - 5, i - 1);
    const m = mas(b, i);
    const body = Math.abs(x.c - x.o);
    const upper = x.h - Math.max(x.o, x.c);
    const lower = Math.min(x.o, x.c) - x.l;

    // 拔葱
    if (g >= yang && x.c > x.o && x.vol >= o.yangVolMult * v5) {
      const mp = mas(b, i - 1);
      const spread = (Math.max(...mp) - Math.min(...mp)) / p.c;
      const lo = minLow(b, i - 10, i - 1), hi = maxHigh(b, i - 10, i - 1);
      if (spread <= o.maSpread && hi / lo - 1 <= o.flatRange && x.o < Math.min(...m) && x.c > Math.max(...m)) {
        out.push({ date: x.date, kind: "拔葱", scope: "个股", side: "买",
          note: `均线粘合（差 ${pct(spread)}）、10 天振幅 ${pct(hi / lo - 1)} 后放量中阳 ${pct(g)}，一阳穿三线` });
      }
    }

    // 指路
    const bull = (k: number) => { const q = mas(b, k); return q[0] > q[1] && q[1] > q[2]; };
    if (x.c > x.o && bull(i) && !bull(i - 5) && ma(b, i, 20) > ma(b, i - 1, 20)
      && upper >= 2 * body && upper / p.c >= o.shadowMin
      && x.h >= maxHigh(b, i - 20, i - 1) && x.vol <= v5 && x.c > Math.max(...m)) {
      out.push({ date: x.date, kind: "指路", scope: "个股", side: "买",
        note: `均线刚多头发散，长上影（${pct(upper / p.c)}）创 20 日新高，缩量（量比 ${(x.vol / v5).toFixed(1)}）` });
    }

    // 阴买（上升趋势里）
    const gp = gain(b, i - 1);
    const vp5 = volAvg(b, i - 6, i - 2);
    if (x.c < x.o && x.c > ma(b, i, 20) && ma(b, i, 20) > ma(b, i - 5, 20)
      && gp >= yang && p.c > p.o && p.vol >= o.yangVolMult * vp5 && body / p.c <= o.yinBodyMax) {
      const shrink = x.vol < p.vol && x.h > p.c;
      const probe = x.o <= p.c && x.vol >= p.vol && lower >= 2 * body && x.h <= p.c * 1.01;
      if (shrink || probe) {
        out.push({ date: x.date, kind: "阴买", scope: "个股", side: "买",
          note: shrink ? `中阳（${pct(gp)}）次日冲高回落，缩量小阴（量为前日 ${(x.vol / p.vol).toFixed(1)} 倍）`
            : `中阳（${pct(gp)}）次日低开放量探底回升，下影 ${pct(lower / p.c)}` });
      }
    }

    // 出货?
    const rise = p.c / minLow(b, i - 60, i - 1) - 1;
    if (rise >= o.topGain) {
      const engulf = gp >= yang && p.c > p.o && x.c < x.o && x.o >= p.c && x.c <= p.o && x.vol >= p.vol;
      const shadow = upper >= 2 * body && upper / p.c >= o.topShadow && x.vol >= o.yangVolMult * v5 && x.h >= maxHigh(b, i - 20, i - 1);
      if (engulf || shadow) {
        out.push({ date: x.date, kind: "出货?", scope: "个股", side: "卖",
          note: `60 日内已涨 ${pct(rise)}，` + (engulf ? "放量大阴完全吞没前一天中阳" : `放量冲高回落，长上影 ${pct(upper / p.c)}`) });
      }
    }
  }
  return out;
}

export interface ChaogeInput {
  stock: DayBar[];
  board: Board;
  indices: Record<string, DayBar[]>;
  breadth: Map<string, Breadth>;
}

export interface ChaogeResult {
  signals: ChaogeSignal[];
  regime: Regime | null;
  regimeNote: string;
  /** 最新一根上的信号 */
  latest: ChaogeSignal[];
}

export interface ChaogeMarket { signals: ChaogeSignal[]; regime: Regime | null; regimeNote: string }

/** 大盘那部分（冰点 / 双杀 / 单边震荡）：扫全市场时先算一次 */
export function marketChaoge(indices: Record<string, DayBar[]>, breadth: Map<string, Breadth>, o = CG): ChaogeMarket {
  const sh = indices["sh000001"] ?? [];
  const sz = indices["sz399001"] ?? [];
  const reg = regimeSignals(indices, o);
  return {
    signals: [...iceDays(sh.map(x => x.date), breadth, o), ...doubleKill(sh, sz, o), ...reg.signals],
    regime: reg.regime, regimeNote: reg.regimeNote,
  };
}

export function computeChaoge(inp: ChaogeInput, o = CG, pre?: ChaogeMarket): ChaogeResult {
  const sh = inp.indices["sh000001"] ?? [];
  const reg = pre ?? marketChaoge(inp.indices, inp.breadth, o);
  const signals = [
    ...reg.signals,
    ...stockChaoge(inp.stock, inp.board, o),
  ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const asOf = inp.stock.length > 0 ? inp.stock[inp.stock.length - 1].date : (sh.length > 0 ? sh[sh.length - 1].date : null);
  return { signals, regime: reg.regime, regimeNote: reg.regimeNote, latest: asOf ? signals.filter(s => s.date === asOf) : [] };
}
