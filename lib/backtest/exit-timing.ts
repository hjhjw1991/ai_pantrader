/**
 * 离场时点反事实：收盘后决策、次日开盘卖（回测口径） vs 决策当天收盘前卖。
 *
 * 回测的卖出决策在收盘后做出、挂到下一交易日开盘成交 —— 这是能实盘照做的口径
 * （收盘后看到破位，设条件单次日开盘卖）。这里不改回测，只对已成交的每笔离场问一句：
 * 如果当天 14:57 收盘集合竞价就卖掉，这笔是赚是亏、差多少？
 *
 * 差的就是一个隔夜跳空：开盘价 / 前一日收盘价。破位后的隔夜若系统性低开，收盘卖更好；
 * 若常常高开修复，次日开盘卖更好。只看胜率会漏掉幅度，所以均值、差值分布一起给。
 *
 * 注意收盘卖本身带一点乐观：止损按收盘价判，而 14:57 下单时还不知道最终收盘价，
 * 只能拿那一刻的价近似 —— 临界的票会有一部分判错。这里不模拟这层误差。
 *
 * 纯函数：行情由调用方喂进来（脚本读库），这里不碰数据库。
 */
import type { ClosedTrade, ReplayTrade } from "@/lib/backtest/types";
import { isOneLimitDown } from "@/lib/execution/fill-rules";

export interface TimingBar {
  o: number; h: number; l: number; c: number;
  /** 前一交易日收盘（判一字跌停用）；拿不到为 null */
  prevClose: number | null;
  /** 复权因子（复权价 = 原始价 × 因子），用来把除权日两侧的价放到同一口径上 */
  adj: number;
}

export type BarLookup = (code: string, date: string) => TimingBar | null;

export type SkipKind = "退市清算" | "找不到卖出决策" | "缺行情" | "限价离场";

export interface TimingRow {
  code: string;
  decidedOn: string;
  exitDate: string;
  /** 实际（次日开盘）净收益率，含费 */
  actualRet: number;
  /** 反事实（决策日收盘）净收益率，含费 */
  altRet: number;
  /** 决策日收盘一字跌停：收盘也卖不出，反事实与实际相同 */
  lockedAtClose: boolean;
  /** 隔夜跳空：次日开盘相对决策日收盘（复权口径） */
  gap: number;
  /** 决策日收盘时这笔是浮亏（止损一类的离场）还是浮盈 */
  lossAtDecision: boolean;
}

export interface TimingSide {
  n: number;
  winRateActual: number;
  winRateAlt: number;
  meanActual: number;
  meanAlt: number;
  /** 收盘卖更好 / 更差 / 一样 的笔数 */
  altBetter: number;
  altWorse: number;
  same: number;
  meanGap: number;
}

export interface TimingSummary {
  all: TimingSide;
  /** 决策日浮亏的离场（止损、移动止损破位这一类） */
  lossExits: TimingSide;
  /** 决策日浮盈的离场（止盈回落、期满等） */
  gainExits: TimingSide;
  lockedAtClose: number;
  skipped: Record<SkipKind, number>;
  rows: TimingRow[];
}

/** 相对误差容忍：判断一笔卖出是不是"开盘市价成交" */
const PX_REL_EPS = 1e-6;

export function compareExitTiming(
  closed: ClosedTrade[], trades: ReplayTrade[], slippage: number, bar: BarLookup
): TimingSummary {
  const skipped: Record<SkipKind, number> = { 退市清算: 0, 找不到卖出决策: 0, 缺行情: 0, 限价离场: 0 };
  // 同一天同一只票同一账户只会有一笔卖出成交（先卖后买、每票一个决策）
  const sells = new Map<string, ReplayTrade>();
  for (const t of trades) {
    if (t.side === "sell") sells.set(`${t.account}|${t.code}|${t.filledOn}`, t);
  }

  const rows: TimingRow[] = [];
  for (const ct of closed) {
    const s = sells.get(`${ct.account}|${ct.code}|${ct.exitDate}`);
    if (s === undefined) { skipped.找不到卖出决策++; continue; }
    // 退市清算是当天按最后价强平的，没有"次日开盘"这回事
    if (s.decidedOn === s.filledOn) { skipped.退市清算++; continue; }

    const d = bar(ct.code, s.decidedOn);
    const x = bar(ct.code, ct.exitDate);
    if (d === null || x === null || !(d.c > 0) || !(x.o > 0) || !(ct.entryPx > 0)) {
      skipped.缺行情++; continue;
    }
    // 只比开盘市价卖出。挂了限价的离场（止盈价之类）白天挂着单，本来就不是"等次日开盘"
    if (Math.abs(ct.exitPx - x.o * (1 - slippage)) > PX_REL_EPS * x.o) {
      skipped.限价离场++; continue;
    }

    // 收盘价换到成交日的复权口径，除权日两侧才可比
    const closeOnExitBasis = d.c * d.adj / x.adj;
    const locked = d.prevClose !== null && isOneLimitDown(d, d.prevClose);
    const altPx = locked ? ct.exitPx : closeOnExitBasis * (1 - slippage);
    const altFees = ct.fees * (altPx / ct.exitPx);
    const basis = ct.entryPx * ct.qty;
    const actualRet = ct.pnl / basis;
    const altRet = ((altPx - ct.entryPx) * ct.qty - altFees) / basis;

    rows.push({
      code: ct.code, decidedOn: s.decidedOn, exitDate: ct.exitDate,
      actualRet, altRet, lockedAtClose: locked,
      gap: x.o / closeOnExitBasis - 1,
      lossAtDecision: closeOnExitBasis * (1 - slippage) < ct.entryPx,
    });
  }

  return {
    all: side(rows),
    lossExits: side(rows.filter(r => r.lossAtDecision)),
    gainExits: side(rows.filter(r => !r.lossAtDecision)),
    lockedAtClose: rows.filter(r => r.lockedAtClose).length,
    skipped,
    rows,
  };
}

function side(rows: TimingRow[]): TimingSide {
  const n = rows.length;
  const mean = (f: (r: TimingRow) => number) => n === 0 ? 0 : rows.reduce((a, r) => a + f(r), 0) / n;
  const rate = (f: (r: TimingRow) => boolean) => n === 0 ? 0 : rows.filter(f).length / n;
  const EPS = 1e-9;
  return {
    n,
    winRateActual: rate(r => r.actualRet > 0),
    winRateAlt: rate(r => r.altRet > 0),
    meanActual: mean(r => r.actualRet),
    meanAlt: mean(r => r.altRet),
    altBetter: rows.filter(r => r.altRet > r.actualRet + EPS).length,
    altWorse: rows.filter(r => r.altRet < r.actualRet - EPS).length,
    same: rows.filter(r => Math.abs(r.altRet - r.actualRet) <= EPS).length,
    meanGap: mean(r => r.gap),
  };
}
