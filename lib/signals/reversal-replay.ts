/**
 * 个股超跌反包的**日线历史重放**（纯函数）：不等实盘攒样本，拿库里已有的全市场日线
 * 在过去每个交易日上把新旧两版规则各跑一遍，给 `pnpm reversal:replay` 用。
 *
 * 与盘中实盘的差别（日线近似，结论偏保守地解读）：
 *   - 「首次达标涨幅」用当日收盘涨幅代替：盘中先冲 +3% 后回落的票这里看不到，
 *     冲过 +8% 再回落到区间内的这里会误收；
 *   - 量比用全天成交量 / 昨日全天成交量，盘中是按时段外推的；
 *   - 参考价 = 信号日收盘（实盘是提醒时刻的快照价）。
 * 超跌画像、昨日阴线、吞没昨开、ST 排除、每日上限与实盘同一套函数 / 常量。
 */
import { repairAdjFactorSeries } from "@/lib/factors/util";
import * as BT from "@/lib/sentiment/bounce-trap";
import {
  MAX_SIGNALS, OVERSOLD_BARS, OVERSOLD_MIN_SCORE, PREV_DROP_MAX,
  TODAY_REBOUND_MAX, TODAY_REBOUND_MIN, VOL_RATIO_MAX, oversoldProfile, type DayBar,
} from "@/lib/sentiment/stock-reversal";

/**
 * 旧口径（f2b96f5 之前）：昨跌 ≤ -2%，今涨 [5, 8)，两日累计 [2, 8]，不看超跌、不看量。
 * 2026-12-22 起反过来用作「反抽别追」（bounce-trap.ts），两边阈值同源。
 */
export const LEGACY = {
  todayMin: BT.TODAY_MIN, todayMax: BT.TODAY_MAX, netMin: BT.NET_MIN, netMax: BT.NET_MAX,
} as const;

export interface RawBar { date: string; o: number; h: number; l: number; c: number; vol: number | null; f: number }

export interface ReplayHit {
  date: string;
  code: string;
  rule: "new" | "legacy";
  /** 新规则的排序键（每日截前 MAX_SIGNALS）；旧规则为 0 */
  score: number;
  volRatio: number;
}

/** 后复权：复权因子自愈后整体乘上去（与 readAdjBars 同口径） */
export function adjustBars(rows: readonly RawBar[]): Array<DayBar & { vol: number | null }> {
  const fixed = repairAdjFactorSeries(rows.map(r => ({ adjFactor: Number.isFinite(r.f) ? r.f : 1 })));
  return rows.map((r, i) => {
    const f = fixed[i].adjFactor ?? 1;
    return { date: r.date, o: r.o * f, h: r.h * f, l: r.l * f, c: r.c * f, vol: r.vol };
  });
}

/**
 * 一只票整段历史上的新旧规则命中。bars 须按日期升序、已复权。
 * `days` 给出全市场交易日序列：昨天停牌（该票最后一根不是全市场昨日）的不算，
 * 与实盘 prevDropCodes 同一条。
 */
export function replaySeries(
  code: string,
  bars: ReadonlyArray<DayBar & { vol: number | null }>,
  prevTradingDay: ReadonlyMap<string, string>,
): ReplayHit[] {
  const out: ReplayHit[] = [];
  for (let i = 2; i < bars.length; i++) {
    const t = bars[i], y = bars[i - 1], y0 = bars[i - 2];
    if (prevTradingDay.get(t.date) !== y.date) continue;
    if (!(t.c > 0 && y.c > 0 && y0.c > 0)) continue;
    const prevPct = (y.c / y0.c - 1) * 100;
    if (prevPct > PREV_DROP_MAX) continue;
    const pct = (t.c / y.c - 1) * 100;

    // 旧口径
    if (pct >= LEGACY.todayMin && pct < LEGACY.todayMax) {
      const net = prevPct + pct;
      if (net >= LEGACY.netMin && net <= LEGACY.netMax) {
        out.push({ date: t.date, code, rule: "legacy", score: 0, volRatio: Number.NaN });
      }
    }

    // 新口径：便宜的条件先挡，再算 61 根画像
    if (!(y.o > y.c)) continue;
    if (pct < TODAY_REBOUND_MIN || pct >= TODAY_REBOUND_MAX) continue;
    if (i < OVERSOLD_BARS) continue;
    const prof = oversoldProfile(bars.slice(i - OVERSOLD_BARS, i));
    if (prof === null || prof.score < OVERSOLD_MIN_SCORE) continue;
    if (pct <= prof.prevOpenPct) continue;
    if (!(t.vol !== null && y.vol !== null && y.vol > 0)) continue;
    const volRatio = t.vol / y.vol;
    if (!(volRatio < VOL_RATIO_MAX)) continue;
    out.push({ date: t.date, code, rule: "new", score: prof.score, volRatio });
  }
  return out;
}

/** 新规则每日只留前 MAX_SIGNALS 条（超跌分高优先，同分量比小优先），与实盘排序一致 */
export function capPerDay(hits: readonly ReplayHit[], cap = MAX_SIGNALS): ReplayHit[] {
  const byDay = new Map<string, ReplayHit[]>();
  for (const h of hits) {
    const a = byDay.get(h.date);
    if (a) a.push(h); else byDay.set(h.date, [h]);
  }
  const out: ReplayHit[] = [];
  for (const arr of byDay.values()) {
    arr.sort((a, b) => b.score - a.score || a.volRatio - b.volRatio || a.code.localeCompare(b.code));
    out.push(...arr.slice(0, cap));
  }
  return out;
}
