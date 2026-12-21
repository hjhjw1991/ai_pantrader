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
 * 时间窗（用户口径）：早盘 09:30–10:40、午后 13:00–13:30 出现的才算**强反转**。
 * 窗内定 warn（桌面+飞书），窗外同样的形态降为 info（只进铃铛，不弹不推）——
 * 尾盘才拉起来的"反转"假信号多，不值得打断人；但也不该让这条观察彻底消失。
 * 判据用**快照时点**而不是扫描时刻：采集每 5 分钟一轮，10:35 出现的强反转
 * 可能在 10:41 才被看到，按扫描时刻判就会错降级。
 *
 * 阈值全部是常量、集中在此，实测校准方法见文件内注释；改阈值必须同步改测试。
 */
import type { Db } from "@/lib/db";
import { shanghaiTs, toShanghaiWall } from "@/lib/data/clock";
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

/**
 * "昨日日内宽度崩盘"口径 —— 昨天大跌的**替代判据**。
 *
 * 为什么要补：昨日大跌原先只看指数日线跌幅 ≤ -1.5%。但 A 股指数被权重股护着，
 * 经常出现"指数只跌 0.1%、个股哀鸿遍野"的日子。实测 11-20（指数日线 -0.24%、
 * 盘中 avgPct -4.47%、上涨占比 5.2%、跌停 188）、11-25（-3.39%/9.9%/194）、
 * 12-04（-3.77%/7.8%/142）—— 这三天指数日线都没跌够，大盘反转整周 0 条，
 * 可用户体感就是"昨天大跌"。次日一旦修复，系统却认不出这是反转。
 *
 * 三条同时满足才算崩盘（宁严勿松，避免把普通调整当大跌）：
 *   - 昨日收盘快照平均涨幅 ≤ -2.5%
 *   - 上涨占比 ≤ 15%（全市场 5887 只，只有不到 900 只上涨）
 *   - 跌停 ≥ 50 家
 * 实测命中 11-20 / 11-25 / 12-04 三天；11-16（-2.21%/19.3%/182）宽度不够不命中。
 */
export const CRASH_AVG_PCT_MAX = -2.5;
export const CRASH_BREADTH_MAX = 0.15;
export const CRASH_LIMIT_DOWN_MIN = 50;

/**
 * 强反转时间窗（上海挂钟，含首不含尾）。
 * 早盘 09:30–10:40、午后 13:00–13:30 —— 用户明确要求这两个时段出现的才算强信号。
 * 09:30 前是集合竞价，不算盘中反转；午休与尾盘一律不进强窗。
 */
export const STRONG_WINDOW_MORNING: readonly [string, string] = ["09:30:00", "10:40:00"];
export const STRONG_WINDOW_AFTERNOON: readonly [string, string] = ["13:00:00", "13:30:00"];

/** 反转信号在通知表里的去重键前缀：同一天同一强度只响一次 */
export const REVERSAL_DEDUPE_PREFIX = "reversal:";
/** 超时窗的一般反转单独去重，避免它先占住强信号的键 */
export const REVERSAL_LATE_DEDUPE_PREFIX = "reversal:late:";

export type ReversalStrength = "strong" | "late";

/**
 * 规则版本：写进决策日志，事后对账（lib/signals/outcome.ts）按版本分开统计。
 * **改任何阈值都要改这个串**。2026-12-04 加了日内宽度崩盘口径（1c3857b）。
 */
export const RULE_VERSION = "2026-12-04";

/**
 * 快照时点落在哪个强反转窗口（纯函数）。
 *
 * 用 toShanghaiWall 而不是直接截字符串：库里 / 测试里都可能出现带 Z 或偏移的 ISO 串，
 * 直接截 11 位会把 UTC 时间当上海时间（差 8 小时，早盘变深夜）。
 * ts 为 null（今日无快照）一律 late —— 不过 detect 在那种情况下根本不会出信号。
 */
export function reversalStrength(ts: string | null): ReversalStrength {
  if (ts === null) return "late";
  const wall = toShanghaiWall(ts).slice(11, 19);
  const [amStart, amEnd] = STRONG_WINDOW_MORNING;
  const [pmStart, pmEnd] = STRONG_WINDOW_AFTERNOON;
  return (wall >= amStart && wall < amEnd) || (wall >= pmStart && wall < pmEnd)
    ? "strong"
    : "late";
}

/** 判定所需的输入，纯数据、无 db —— 便于单测 */
export interface ReversalInput {
  day: string;
  /** 昨日指数涨跌幅（百分点）；null = 数据不足，判不了大跌 */
  prevIndexPct: number | null;
  /** 昨日收盘时点的市场状态；null = 昨日无快照 */
  prevClose: Pick<MoodPoint, "breadth" | "avgPct" | "limitDown"> | null;
  /** 今日盘中最新时点；null = 今天还没快照 */
  now: Pick<MoodPoint, "breadth" | "avgPct" | "limitDown"> | null;
  /** 该快照的时点；firstHeldTs 缺失时的兜底 */
  nowTs: string | null;
  /** 今日首次满足形态条件的快照时点；强弱按它判（信号"出现"的时刻） */
  firstHeldTs: string | null;
}

export interface ReversalSignal {
  kind: "cross_day_reversal";
  /** 强窗内 warn（桌面+飞书）；窗外 info（只进铃铛） */
  level: "warn" | "info";
  strength: ReversalStrength;
  title: string;
  body: string;
  dedupeKey: string;
}

const fmtPct = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;

type Point = Pick<MoodPoint, "breadth" | "avgPct" | "limitDown">;

/**
 * "昨天确实大跌了吗"——两条口径取其一：
 *   1. 指数日线跌幅 ≤ -1.5%（传统口径，权重股也跌的真大跌）
 *   2. 日内宽度崩盘（指数被护盘、但个股普跌的实质大跌，见 CRASH_* 常量注释）
 * 任一成立即可。prevClose 缺失时只剩口径 1 可用。
 */
export function prevWasDown(prevIndexPct: number | null, prevClose: Point | null): boolean {
  if (prevIndexPct !== null && prevIndexPct <= PREV_DROP_PCT) return true;
  if (prevClose === null) return false;
  return prevClose.avgPct <= CRASH_AVG_PCT_MAX
    && prevClose.breadth <= CRASH_BREADTH_MAX
    && prevClose.limitDown >= CRASH_LIMIT_DOWN_MIN;
}

/**
 * 形态条件判定（不含时间窗）。detect 与"找首次出现时点"共用一份，
 * 避免两处各写一遍阈值、改一处漏一处。
 */
function formHeld(prevIndexPct: number | null, prevClose: Point | null, point: Point | null): boolean {
  if (prevClose === null || point === null) return false;
  return prevWasDown(prevIndexPct, prevClose)
    && point.breadth >= TODAY_BREADTH_MIN
    && point.avgPct >= TODAY_AVG_PCT_MIN
    && point.breadth - prevClose.breadth >= RECOVER_BREADTH_DELTA
    && point.limitDown <= RECOVER_LIMIT_DOWN_MAX;
}

/**
 * 跨日反转判定（纯函数）。
 *
 * 形态条件四个**全部**成立才出信号：
 *   1. 昨日指数跌幅 ≤ PREV_DROP_PCT（-1.5%）—— "昨天确实大跌"
 *   2. 今日盘中上涨占比 ≥ TODAY_BREADTH_MIN（0.50）—— "今天确实转强"
 *   3. 今日盘中平均涨幅 ≥ TODAY_AVG_PCT_MIN（+0.8%）—— 不是虚涨，是真收复
 *   4. 相对昨收宽度回升 ≥ RECOVER_BREADTH_DELTA（0.20pp）且跌停家数 ≤ 上限
 *
 * 形态成立后再按快照时点分级：落在强窗内是 warn、标题标"强反转"；窗外降为 info、
 * 标题标"一般反转"，正文说明已过强窗。两者去重键分开 —— 否则下午的一般反转
 * 先占住键，当天早些时候真正出现的强信号就被挡掉了。
 *
 * 昨日或今日任何一侧数据缺失一律返回 null —— 宁可漏报，不可拿残缺数据误报
 * （误报的反转会诱导加仓，代价远大于漏一次提示）。
 */
export function detectCrossDayReversal(input: ReversalInput): ReversalSignal | null {
  const { day, prevIndexPct, prevClose, now, nowTs, firstHeldTs } = input;
  // 显式收窄：formHeld 内部虽也判空，但 TS 无法跨函数收窄调用方的类型。
  // prevIndexPct 允许为 null —— 宽度崩盘口径不依赖指数日线（权重护盘时指数没跌够）。
  if (prevClose === null || now === null) return null;
  if (!formHeld(prevIndexPct, prevClose, now)) return null;

  // 区分是哪条口径触发，正文要说清"昨天大跌"指什么，不能只报指数
  const byIndex = prevIndexPct !== null && prevIndexPct <= PREV_DROP_PCT;
  const prevDesc = byIndex
    ? `指数 ${fmtPct(prevIndexPct)}`
    : `日内宽度崩盘（收盘均涨 ${fmtPct(prevClose.avgPct)}、上涨 ${(prevClose.breadth * 100).toFixed(0)}%、跌停 ${prevClose.limitDown} 家）`;
  const prevShort = byIndex ? `昨跌 ${fmtPct(prevIndexPct)}` : "昨日日内崩盘";

  // 优先用首次出现的时点：09:40 出现的强反转持续到 10:45，仍应算强窗信号
  const strength = reversalStrength(firstHeldTs ?? nowTs);
  const strong = strength === "strong";
  const breadthDelta = (now.breadth - prevClose.breadth) * 100;
  return {
    kind: "cross_day_reversal",
    level: strong ? "warn" : "info",
    strength,
    title: strong
      ? `强反转：${prevShort} → 今盘中转强`
      : `一般反转：${prevShort} → 今盘中转强（已过强窗）`,
    body:
      `昨日${prevDesc}；今日盘中上涨占比 ${(now.breadth * 100).toFixed(0)}%` +
      `（较昨收 +${breadthDelta.toFixed(0)}pp）、平均涨幅 ${fmtPct(now.avgPct)}、` +
      `跌停 ${now.limitDown} 家。大跌效应在收缩，盘中已现普涨。` +
      (strong
        ? `强窗内（09:30–10:40 / 13:00–13:30）出现，值得马上重新评估。`
        : `已过强窗（09:30–10:40 / 13:00–13:30），尾盘拉抬假信号多，仅作观察、不打断操作。`) +
      `注：档位仍是昨收口径（日线 22:00 才更新），此为盘中快照信号，开新仓仍按既定纪律。`,
    dedupeKey: strong
      ? `${REVERSAL_DEDUPE_PREFIX}${day}`
      : `${REVERSAL_LATE_DEDUPE_PREFIX}${day}`,
  };
}

/**
 * 从 db 取判定输入。
 *
 * 昨日指数：kline_daily 相邻两根日线（指数不除权，c 直接可比）。
 * 昨收/今日：复用 daySeries 的聚合（口径与 intradayMood 一致，宽度/涨跌停可互相校验）。
 * asOf 截断沿用 intradayMood：盘中不会拿到还没到点的未来快照。
 * 强弱取"首次满足形态条件的快照时点"：采集每 5 分钟一轮、进程还可能重启，
 * 若拿最新快照判，09:40 出现的强反转拖到 10:45 就被误降级成一般反转。
 */
export function readReversalContext(db: Db, asOf = shanghaiTs()): ReversalInput {
  const day = asOf.slice(0, 10);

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
  const prevClosePoint: Point | null = prevSeries.length > 0 ? prevSeries[prevSeries.length - 1] : null;

  const mood = daySeries(db, day);
  const asOfMs = Date.parse(`${asOf.slice(0, 10)}T${asOf.slice(11)}Z`);
  const visible = Number.isFinite(asOfMs)
    ? mood.filter(p => { const m = Date.parse(`${p.ts.slice(0, 10)}T${p.ts.slice(11)}Z`); return Number.isFinite(m) && m <= asOfMs; })
    : mood;
  const now = visible.length > 0 ? visible[visible.length - 1] : null;

  // 首个满足形态条件的快照时点 —— 强/一般的判定依据
  let firstHeldTs: string | null = null;
  for (const p of visible) {
    if (formHeld(prevIndexPct, prevClosePoint, p)) { firstHeldTs = p.ts; break; }
  }

  return {
    day,
    prevIndexPct,
    prevClose: prevClosePoint === null ? null : {
      breadth: prevClosePoint.breadth, avgPct: prevClosePoint.avgPct, limitDown: prevClosePoint.limitDown,
    },
    now: now === null ? null : {
      breadth: now.breadth, avgPct: now.avgPct, limitDown: now.limitDown,
    },
    nowTs: now?.ts ?? null,
    firstHeldTs,
  };
}
