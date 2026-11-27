/**
 * 跨日反转信号：昨天大跌、今天盘中强力收复。
 *
 * 为什么需要它：整套择时（档位、盘面强度、情绪温度）走日线截面，当日日线 22:00 才入库，
 * 盘中问"现在怎么样"拿到的都是昨收结论（`resolveDate` 回落到完整日）。而 `intradayMood`
 * 虽然用快照补了盘中情绪，但它抓的是**日内 30 分钟突变**，"盘中情绪转强"还被定为 info
 * 级、在 `watch.ts` 里被明确跳过 —— 于是"昨天大跌的效应在收缩、今天一根大阳"这种
 * **跨日反转**，系统一整天都不会有任何提示。用户要的就是这一条。
 *
 * 口径（关键，别和日线口径混）：
 *   - "昨天大跌"：指数日线（sh000001，昨晚 22:00 已入库，可信）。用相邻两根日线算跌幅。
 *   - "今天转强"：盘中全市场快照现算的宽度/平均涨幅 —— 指数盘中 pct 库里没有
 *     （gtimg 探交易日时取了 pct 但丢弃了），全市场宽度是唯一盘中可得的"大盘代理"。
 *   - 两者必须**同时**成立：只有昨天大跌+今天确实收复才叫反转；昨天大跌今天继续跌
 *     是延续，昨天没跌今天涨是普涨，都不是这里要的反转。
 *
 * 阈值全部是常量、集中在此，实测校准方法见文件内注释；改阈值必须同步改测试。
 */
import type { Db } from "@/lib/db";
import { shanghaiTs } from "@/lib/data/clock";
import { daySeries, type MoodPoint } from "@/lib/sentiment/intraday";
import { pctChange } from "@/lib/factors/util";

/** 昨日指数跌幅达到此线才算"大跌"（百分点，负数）。-1.5% ≈ 大盘明显下台阶 */
export const PREV_DROP_PCT = -1.5;

/** 今日盘中相对昨收收复的市场宽度（上涨占比）阈值。0.50 = 半数以上个股上涨 */
export const TODAY_BREADTH_MIN = 0.50;

/** 今日盘中平均涨幅阈值（百分点）。+0.8% = 个股层面已是普涨级别 */
export const TODAY_AVG_PCT_MIN = 0.8;

/** 相对昨收的宽度改善量：至少回升这么多才算"效应在收缩/反转"（百分点） */
export const RECOVER_BREADTH_DELTA = 0.20;

/** 收复时跌停家数上限。还有跌停潮就不算反转确认 */
export const RECOVER_LIMIT_DOWN_MAX = 20;

/** 反转信号在通知表里的去重键前缀：同一天只响一次 */
export const REVERSAL_DEDUPE_PREFIX = "reversal:";

/** 判定所需的输入，纯数据、无 db —— 便于单测 */
export interface ReversalInput {
  day: string;
  /** 昨日指数涨跌幅（百分点）；null = 数据不足，判不了大跌 */
  prevIndexPct: number | null;
  /** 昨日收盘时点的市场状态；null = 昨日无快照 */
  prevClose: Pick<MoodPoint, "breadth" | "avgPct" | "limitDown"> | null;
  /** 今日盘中最新时点；null = 今天还没快照 */
  now: Pick<MoodPoint, "breadth" | "avgPct" | "limitDown"> | null;
}

export interface ReversalSignal {
  kind: "cross_day_reversal";
  level: "warn";
  title: string;
  body: string;
  dedupeKey: string;
}

const fmtPct = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;

/**
 * 跨日反转判定（纯函数）。
 *
 * 只在四个条件**全部**成立时出信号：
 *   1. 昨日指数跌幅 ≤ PREV_DROP_PCT（-1.5%）—— "昨天确实大跌"
 *   2. 今日盘中上涨占比 ≥ TODAY_BREADTH_MIN（0.50）—— "今天确实转强"
 *   3. 今日盘中平均涨幅 ≥ TODAY_AVG_PCT_MIN（+0.8%）—— 不是虚涨，是真收复
 *   4. 相对昨收宽度回升 ≥ RECOVER_BREADTH_DELTA（0.20pp）且跌停家数 ≤ 上限
 *
 * 昨日或今日任何一侧数据缺失一律返回 null —— 宁可漏报，不可拿残缺数据误报
 * （误报的反转会诱导加仓，代价远大于漏一次提示）。
 */
export function detectCrossDayReversal(input: ReversalInput): ReversalSignal | null {
  const { day, prevIndexPct, prevClose, now } = input;
  if (prevIndexPct === null || prevClose === null || now === null) return null;

  const dropped = prevIndexPct <= PREV_DROP_PCT;
  if (!dropped) return null;

  const recovered =
    now.breadth >= TODAY_BREADTH_MIN &&
    now.avgPct >= TODAY_AVG_PCT_MIN &&
    now.breadth - prevClose.breadth >= RECOVER_BREADTH_DELTA;
  if (!recovered) return null;

  // 还有跌停潮就不是干净的反转：局部崩塌没停，收复可能是权重护盘
  if (now.limitDown > RECOVER_LIMIT_DOWN_MAX) return null;

  const breadthDelta = (now.breadth - prevClose.breadth) * 100;
  return {
    kind: "cross_day_reversal",
    level: "warn",
    title: `跨日反转：昨跌 ${fmtPct(prevIndexPct)} → 今盘中转强`,
    body:
      `昨日指数 ${fmtPct(prevIndexPct)}；今日盘中上涨占比 ${(now.breadth * 100).toFixed(0)}%` +
      `（较昨收 +${breadthDelta.toFixed(0)}pp）、平均涨幅 ${fmtPct(now.avgPct)}、` +
      `跌停 ${now.limitDown} 家。大跌效应在收缩，盘中已现普涨。` +
      `注：档位仍是昨收口径（日线 22:00 才更新），此为盘中快照信号，开新仓仍按既定纪律。`,
    dedupeKey: `${REVERSAL_DEDUPE_PREFIX}${day}`,
  };
}

/**
 * 从 db 取判定输入。
 *
 * 昨日指数：kline_daily 相邻两根日线（指数不除权，c 直接可比）。
 * 昨收/今日：复用 daySeries 的聚合（口径与 intradayMood 一致，宽度/涨跌停可互相校验）。
 * asOf 截断沿用 intradayMood：盘中不会拿到还没到点的未来快照。
 */
export function readReversalContext(db: Db, asOf = shanghaiTs()): ReversalInput {
  const day = asOf.slice(0, 10);
  const mood = daySeries(db, day);
  const asOfMs = Date.parse(`${asOf.slice(0, 10)}T${asOf.slice(11)}Z`);
  const visible = Number.isFinite(asOfMs)
    ? mood.filter(p => { const m = Date.parse(`${p.ts.slice(0, 10)}T${p.ts.slice(11)}Z`); return Number.isFinite(m) && m <= asOfMs; })
    : mood;
  const now = visible.length > 0 ? visible[visible.length - 1] : null;

  // 昨日指数：取 asOf 之前最近一根日线及其前一根
  const idxRows = db.prepare(
    `SELECT date, c FROM kline_daily
      WHERE code = 'sh000001' AND date < ? AND c IS NOT NULL
      ORDER BY date DESC LIMIT 2`
  ).all(day) as Array<{ date: string; c: number }>;

  let prevIndexPct: number | null = null;
  if (idxRows.length === 2 && idxRows[1].c > 0) {
    prevIndexPct = pctChange(idxRows[1].c, idxRows[0].c);
  }

  // 昨日收盘快照：取昨日序列最后一个时点（与今日同一聚合口径）
  const prevDay = idxRows.length > 0 ? idxRows[0].date : null;
  const prevSeries = prevDay !== null ? daySeries(db, prevDay) : [];
  const prevClose = prevSeries.length > 0 ? prevSeries[prevSeries.length - 1] : null;

  return {
    day,
    prevIndexPct,
    prevClose: prevClose === null ? null : {
      breadth: prevClose.breadth, avgPct: prevClose.avgPct, limitDown: prevClose.limitDown,
    },
    now: now === null ? null : {
      breadth: now.breadth, avgPct: now.avgPct, limitDown: now.limitDown,
    },
  };
}
