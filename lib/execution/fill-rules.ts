/**
 * 成交与离场的市场规则 —— 全项目只此一份。
 *
 * 台账（lib/ledger/reconcile.ts）、策略实验室（lib/ledger/policy-lab.ts）、
 * 影子盘（lib/shadow/settle.ts）、离场器（lib/shadow/exit-policy.ts）、
 * 回测撮合（lib/backtest/constraints.ts）都从这里取规则。规则说的是"市场允许怎么成交"，
 * 与策略无关；各处各写一份，迟早有一处悄悄走样（策略实验室就曾只会低吸、不认一字涨停）。
 *
 * 口径（用户 2026-12-09 定）：
 *   入场   低吸（限价）：最低 ≤ 触发价即成交，价 = min(开盘, 触发价)
 *          突破（触价）：最高 ≥ 触发价才成交，价 = max(开盘, 触发价)；一字涨停买不进
 *   T+1    成交当日不能卖
 *   止损   看**收盘价**：收盘 ≤ 止损价才算破，按当日收盘价离场（尾盘 14:57 看清、收盘集合竞价卖出）。
 *          盘中最低价破了又收回来的不算 —— 日线判不出盘中是先破位还是先成交，收盘价没有歧义
 *   止盈   盘中最高 ≥ 止盈价即成交，价 = 止盈价；开盘就越过 → 开盘价（比挂单更好）。
 *          止盈发生在盘中、止损判在收盘，同一天两者都满足时止盈在先
 *   移动止损 收盘价**连续两天** ≤ 移动止损线才离场，按第二天收盘价出。
 *          线 = 截至前一日的最高价 ×(1−回撤%)；当天的最高价收盘后才计入（不偷看）。
 *          峰值从成交价起算，成交日当天的最高价不计 —— 日线看不出冲高在成交之前还是之后
 *   持有期 从买入算：盘中成交日是第 1 天；收盘价成交（当天没有持仓时间）从次日算第 1 天
 *   一字跌停 当天本该离场也卖不出，顺延到跌停板打开的第一个交易日，按开盘价出
 *   手续费 台账不计（各阶段、各券商费率不同）；影子盘与回测的成本口径另见各自模块
 *
 * 本模块是纯函数，价格尺度由调用方保证一致（同一根 K 线、同一条线在同一个数轴上）。
 */
import type { EntryType } from "@/lib/contracts/strategy";

export interface Ohlc { o: number; h: number; l: number; c: number }

/** 浮点意义上的"全天一个价" */
const ONE_PRICE_EPS = 1e-9;
/** 到价比较的浮点容差：挂单价常由乘除算出，差 1e-12 不该决定成没成交 */
const PX_EPS = 1e-9;

/**
 * 成交日一根日线上的进场撮合。px = null 表示没成交，note 说明为什么。
 *
 * 突破的两条取舍（用户 2026-10-09 选定的简化模型）：
 *   - 一字涨停（最高 = 最低）记未触发：全天封死，触价单排不进去。
 *     触发价高于昨收，所以"一字且最高 ≥ 触发价"只可能是一字涨停，不会误伤一字跌停
 *   - 触发价就是涨停价（打板）时，盘中摸到涨停、哪怕随后封死，也算按涨停价成交 —— 不模拟排队
 */
export function entryFill(
  type: EntryType, bar: { o: number; h: number; l: number }, trigger: number,
): { px: number | null; note: string | null } {
  if (type === "突破") {
    if (bar.h < trigger - PX_EPS) return { px: null, note: null };
    if (Math.abs(bar.h - bar.l) < ONE_PRICE_EPS) return { px: null, note: "一字涨停，触价单买不进" };
    return { px: Math.max(bar.o, trigger), note: null };
  }
  if (bar.l > trigger + PX_EPS) return { px: null, note: null };
  return { px: Math.min(bar.o, trigger), note: null };
}

/** 卖出限价（看跌方向的触发）：最高 ≥ 挂单价才成交，价 = max(开盘, 挂单价) —— 与低吸对称 */
export function sellLimitFill(bar: { o: number; h: number }, limit: number): number | null {
  if (bar.h < limit - PX_EPS) return null;
  return Math.max(bar.o, limit);
}

/**
 * 一字跌停至少跌这么多（比例）。最窄的跌停带是 ST 的 5%，留一点四舍五入余量。
 * 不按板块精确算跌停价：这里拿不到板块与 ST 标记，而"全天一个价且跌了 ≥4.5%"
 * 在真实行情里只可能是封死的跌停；门槛挡掉的是数据里补出来的平盘行（o=h=l=c）。
 */
export const LIMIT_DOWN_MIN_DROP = 0.045;

/** 一字跌停：全天一个价、且比昨收跌了至少 LIMIT_DOWN_MIN_DROP —— 挂了卖单也成交不了 */
export function isOneLimitDown(bar: Ohlc, prevClose: number): boolean {
  return Math.abs(bar.h - bar.l) < ONE_PRICE_EPS && prevClose > 0
    && bar.c <= prevClose * (1 - LIMIT_DOWN_MIN_DROP);
}

/** 收盘价破止损（止损按收盘价判） */
export function closeBreaksStop(bar: Ohlc, stop: number | null): boolean {
  return stop !== null && bar.c <= stop;
}

/** 止盈成交价：开盘就越过 → 开盘价；盘中够到 → 止盈价；没够到 → null */
export function takeProfitFill(bar: Ohlc, target: number | null): number | null {
  if (target === null) return null;
  if (bar.o >= target) return bar.o;
  if (bar.h >= target) return target;
  return null;
}

/** 移动止损要连续几天收盘在线下才离场 */
export const TRAIL_CONFIRM_DAYS = 2;

/**
 * 移动止损的逐日状态。只依赖过去：当天的判定用截至昨天的峰值，当天最高价收盘后才计入。
 */
export interface TrailState {
  /** 截至昨天的最高价（从成交价起算，不含成交日的盘中高点） */
  peak: number;
  /** 当前的移动止损线；还没激活（浮盈没到起始线）为 null */
  level: number | null;
  /** 连续几天收盘 ≤ 线 */
  breachDays: number;
}

export interface TrailRule {
  /** 回撤百分点：线 = 峰值 ×(1 − 回撤/100) */
  drawdownPct: number;
  /** 浮盈达到多少百分点后才激活；0 = 一开始就生效 */
  activatePct: number;
}

/**
 * 成交日建状态。峰值从成交价起算；成交日当天的最高价不计（看不出在成交前还是后），
 * 从成交次日起每天收盘后用 trailAfterDay 计入。
 */
export function newTrail(entryPx: number): TrailState {
  return { peak: entryPx, level: null, breachDays: 0 };
}

/** 今天收盘后是否该按移动止损离场（判定用的是昨天收盘后的线） */
export function trailExitToday(st: TrailState, bar: Ohlc): boolean {
  return st.level !== null && bar.c <= st.level && st.breachDays + 1 >= TRAIL_CONFIRM_DAYS;
}

/** 一天结束后推进状态：先记今天是否收在线下，再用今天的最高价抬峰值与线（线只升不降） */
export function trailAfterDay(st: TrailState, bar: Ohlc, rule: TrailRule, entryPx: number): void {
  st.breachDays = st.level !== null && bar.c <= st.level ? st.breachDays + 1 : 0;
  if (bar.h > st.peak) st.peak = bar.h;
  if (entryPx > 0 && (st.peak / entryPx - 1) * 100 >= rule.activatePct) {
    const lvl = st.peak * (1 - rule.drawdownPct / 100);
    st.level = st.level === null ? lvl : Math.max(st.level, lvl);
  }
}

/**
 * 持有期最后一天，以成交日为下标 0 的偏移（交易日数）。
 *
 * 盘中成交：成交日是第 1 天，horizon=5 → 偏移 4。
 * 收盘价成交：成交当天没有持仓时间，次日是第 1 天，horizon=5 → 偏移 5。
 * 至少 1：T+1，成交当日卖不了。
 */
export function holdEndOffset(horizon: number, atClose: boolean): number {
  return Math.max(1, atClose ? horizon : horizon - 1);
}
