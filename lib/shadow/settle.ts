/**
 * 影子盘结算：按止损 / 目标价模拟离场。纯函数，只吃 K 线。
 *
 * 口径是用户 2026-09-23 定的，与正式台账（持有 5 天看收盘）刻意不同：
 * 影子盘要比出"定价类"策略的价值，而目标价与止损只有在结算里真的触发，才谈得上盈亏比。
 *
 *   成交：只看基准日之后的**第一个交易日**（与正式台账、回测撮合一致，TRIGGER_WINDOW = 1），
 *         按进场方式（EntryType）撮合：
 *           低吸（买入限价）：最低价 ≤ 触发价即成交，价 = min(开盘, 触发价)
 *           突破（买入触价）：最高价 ≥ 触发价才成交，价 = max(开盘, 触发价)；一字涨停买不进 → 未触发
 *         决策晚于成交日 09:25 的不走到这里 —— 调用方（book.ts voidLateShadow）先判作废
 *   T+1：买入当天不能卖。止损 / 目标最早从第 2 天起判
 *   离场（第 2 天起逐日；口径 2026-12-09 统一，见 lib/execution/fill-rules.ts）：
 *     - 目标：盘中最高够到 → 按目标价；开盘就在目标上方 → 按开盘价
 *     - 止损：看收盘价，收盘 ≤ 止损价 → 按收盘价离场（盘中破位又收回来的不算）
 *     - 同一天目标与止损都满足 → 目标（盘中成交在收盘之前）
 *     - 第 H 天收盘仍在场 → 按收盘价（期满）
 *   一字跌停：挂了卖单也成交不了，顺延到下一个不是一字跌停的交易日，按开盘价出
 *   除权：持有期内的 K 线按复权因子换算到成交日的价格尺度 —— 10 送 10 之后价格腰斩，
 *         那不是亏了一半
 *
 * K 线不够（停牌、还没走完持有期）一律"待定"：拿半截结果结算，
 * 胜率会被"恰好先走完的那批"决定，而先走完的往往是更早碰到止损的。
 *
 * 离场器（用户 2026-10-09 选定"影子盘要跑离场器"）：可选的第四个参数 `exit` 是一个
 * **收盘后**问一次的钩子（由 lib/shadow/exit-slot.ts 用变体自己的离场器槽实现）。
 *   - 第 i 天收盘、仍在场、且 i < H−1 时问它（成交日收盘也问：收盘后决定、次日开盘卖，满足 T+1）
 *   - 它说清仓 → **下一个能卖的交易日开盘**出（一字跌停照样顺延）；说减仓 → 那天开盘卖掉一部分，
 *     余下的照常走止损 / 目标 / 期满；减仓一笔只执行一次。离场价按卖出比例加权平均
 *   - 第 H−1 天不问：那天收盘本来就期满离场，问了也没有能执行的时点
 *   - 止损 / 目标 / 跳空 / 期满的判定**一行不改**，钩子只能让仓位更早离场、不能推迟。
 *     不给钩子（或钩子永远不出手）时与 2026-10-09 之前的结算逐笔一致 —— baseline 的结算数字不动，
 *     tests/shadow/exit-slot.test.ts 留着一份冻结的旧实现做对拍
 */
import type { DailyBar, EntryType } from "@/lib/contracts";
import { closeBreaksStop, entryFill, holdEndOffset, isOneLimitDown, takeProfitFill } from "@/lib/execution/fill-rules";

export interface ShadowPlan {
  triggerPx: number;
  stopPx: number | null;
  targetPx: number | null;
  /** 缺省 = 低吸（加这个字段之前全部样本的口径） */
  entryType?: EntryType;
}

export interface SettleOpts {
  /** 持有期交易日数，从成交日算起（成交日是第 1 天） */
  horizon: number;
  /** 单边滑点与费率（与回测 DEFAULT_CONSTRAINTS 同口径） */
  slippage: number;
  feeRate: number;
  /** 一字跌停最多顺延几天，超了就待定 */
  maxDefer?: number;
  /**
   * 基准日（下决定那天）的复权因子。触发价 / 止损 / 目标是按基准日的原始价定的，
   * 成交日若恰好是除权日，原始价会整体跳低 —— 不换算的话，10 送 10 那天
   * "最低价 ≤ 触发价"必然成立，凭空多出一笔成交。缺省视为与成交日相同。
   */
  baseAdjFactor?: number;
}

/** 离场器 = 变体自己的离场器槽在某天收盘后判了清仓，次日开盘出（见文件头"离场器"一段） */
export type ExitReason = "止损" | "目标" | "期满" | "离场器";

/**
 * 离场器在某天收盘后的判定。keep = 判定执行后**留下**的比例：0 = 清仓，0.5 = 减半。
 * why 写进结算 note，给人看是哪条线触发的。
 */
export interface ExitOrder { keep: number; why: string }

/**
 * 收盘后问离场器。i = bars 的下标（成交日 = 0），entryPx 是成交日原始价尺度的成交价。
 * 调用方要保证它**只看得到 bars[0..i]**（及成交日之前的 K 线）—— 本模块不替它截断数据。
 */
export type ExitHook = (i: number, entryPx: number) => ExitOrder | null;

export interface ShadowSettlement {
  status: "已结算" | "未触发" | "待定";
  entryDate: string | null;
  entryPx: number | null;
  exitDate: string | null;
  exitPx: number | null;
  exitReason: ExitReason | null;
  /** 百分点。gross 不含成本，net 含双边滑点与费率 */
  grossPct: number | null;
  netPct: number | null;
  mfePct: number | null;
  maePct: number | null;
  note: string | null;
}

const EMPTY: Omit<ShadowSettlement, "status"> = {
  entryDate: null, entryPx: null, exitDate: null, exitPx: null, exitReason: null,
  grossPct: null, netPct: null, mfePct: null, maePct: null, note: null,
};

const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;

/**
 * 成交日（d1）一根日线上的进场撮合。规则全项目一份，见 lib/execution/fill-rules.ts；
 * 这里转出是为了老的引用路径不断。
 */
export { entryFill } from "@/lib/execution/fill-rules";

/** bars：基准日**之后**的日线，升序，原始价带复权因子 */
export function settleShadow(plan: ShadowPlan, bars: DailyBar[], o: SettleOpts, exit?: ExitHook): ShadowSettlement {
  if (bars.length === 0) return { status: "待定", ...EMPTY, note: "基准日之后还没有 K 线（停牌或未到）" };
  const d1 = bars[0];
  // 计划价换算到成交日的原始价尺度（见 baseAdjFactor 的说明）
  const k = o.baseAdjFactor !== undefined && o.baseAdjFactor > 0 && d1.adjFactor > 0 ? o.baseAdjFactor / d1.adjFactor : 1;
  const p: ShadowPlan = {
    triggerPx: plan.triggerPx * k,
    stopPx: plan.stopPx === null ? null : plan.stopPx * k,
    targetPx: plan.targetPx === null ? null : plan.targetPx * k,
  };
  const fill = entryFill(plan.entryType ?? "低吸", d1, p.triggerPx);
  if (fill.px === null) return { status: "未触发", ...EMPTY, entryDate: d1.date, note: fill.note };

  const entry = fill.px;
  const f0 = d1.adjFactor > 0 ? d1.adjFactor : 1;
  const sc = (x: number, b: DailyBar) => (b.adjFactor > 0 ? (x * b.adjFactor) / f0 : x);

  let hi = d1.h, lo = d1.l;
  let deferred: ExitReason | null = null;
  let note: string | null = null;
  // 持有期从成交日算（成交日 = 第 1 天，见 fill-rules holdEndOffset），至少 T+1
  const endIdx = holdEndOffset(o.horizon, false);
  const lastIdx = endIdx + (o.maxDefer ?? 10);

  /**
   * 离场器状态。rem = 还在场的比例；sold = 已卖部分的 Σ 比例×价（成交日尺度）。
   * 不给钩子时 rem 恒为 1、sold 恒为 0，done 走与旧实现同一个算式（见 done 里的分支）
   */
  let rem = 1, sold = 0, trimmed = false;
  // 写成 `null as …`：order 在闭包 ask 里改，直接写 `= null` 会让 TS 在循环里把它收窄成 null
  let order = null as ExitOrder | null;
  const addNote = (t: string) => { note = note === null ? t : `${note}；${t}`; };
  const ask = (i: number) => {
    if (exit === undefined || order !== null || deferred !== null || i >= endIdx) return;
    const d = exit(i, entry);
    if (d === null) return;
    const keep = Math.min(1, Math.max(0, d.keep));
    if (keep >= 1) return;
    // 减仓一笔只执行一次：槽不知道这笔已经减过，同一条止盈线明天还会再判一次"减半"
    if (keep > 0 && trimmed) return;
    order = { keep, why: `${bars[i].date} 收盘 · ${d.why}` };
  };

  const done = (i: number, px: number, reason: ExitReason): ShadowSettlement => {
    const s = o.slippage, f = o.feeRate;
    // 没减过仓时直接用 px —— 写成 0 + 1×px 数值上也相等，但这里要的是"与旧实现同一个算式"
    const avg = rem === 1 ? px : sold + rem * px;
    const gross = (avg / entry - 1) * 100;
    const net = ((avg * (1 - s) * (1 - f)) / (entry * (1 + s) * (1 + f)) - 1) * 100;
    return {
      status: "已结算", entryDate: d1.date, entryPx: r6(entry),
      exitDate: bars[i].date, exitPx: r6(avg), exitReason: reason,
      grossPct: r6(gross), netPct: r6(net),
      mfePct: r6((Math.max(hi, px) / entry - 1) * 100), maePct: r6((Math.min(lo, px) / entry - 1) * 100),
      note,
    };
  };

  ask(0);
  for (let i = 1; i < bars.length && i <= lastIdx; i++) {
    const b = bars[i];
    const bo = sc(b.o, b), bh = sc(b.h, b), bl = sc(b.l, b), bc = sc(b.c, b);
    const prevC = sc(bars[i - 1].c, bars[i - 1]);
    const bar = { o: bo, h: bh, l: bl, c: bc };
    const lockedDown = isOneLimitDown(bar, prevC);

    if (lockedDown) {
      // 一字跌停：今天什么都卖不出去。记下"本该离场"的原因，明天开盘再走
      hi = Math.max(hi, bh); lo = Math.min(lo, bl);
      if (deferred === null) {
        if (closeBreaksStop(bar, p.stopPx)) deferred = "止损";
        else if (i >= endIdx) deferred = "期满";
        if (deferred !== null) addNote(`${b.date} 一字跌停卖不出，顺延`);
      }
      // 离场器已经下了单的，单子留着，下一个能卖的日子开盘执行；没下的照样收盘后问一次
      if (order !== null && deferred === null) addNote(`${b.date} 一字跌停，离场器的单顺延`);
      ask(i);
      continue;
    }
    if (deferred !== null) return done(i, bo, deferred);

    // 离场器昨天收盘（或更早、被一字跌停顺延）下的单：今天开盘执行，先于盘中的止损 / 目标
    if (order !== null) {
      const ord: ExitOrder = order;
      order = null;
      if (ord.keep <= 0) { addNote(`离场器：${ord.why}`); return done(i, bo, "离场器"); }
      sold += (rem - ord.keep * rem) * bo;
      rem = ord.keep * rem;
      trimmed = true;
      hi = Math.max(hi, bo); lo = Math.min(lo, bo);
      addNote(`离场器减仓至 ${Math.round(rem * 100)}%（${b.date} 开盘 ${r6(bo)}）：${ord.why}`);
    }

    // 目标在盘中成交（开盘就越过 → 开盘价），先于收盘才判的止损
    const tp = takeProfitFill(bar, p.targetPx);
    if (tp !== null) {
      if (tp === bo) return done(i, bo, "目标");
      hi = Math.max(hi, tp); lo = Math.min(lo, bl);
      return done(i, tp, "目标");
    }

    hi = Math.max(hi, bh); lo = Math.min(lo, bl);
    // 止损看收盘价：收盘 ≤ 止损价，按收盘价离场；盘中破位又收回来的不算
    if (closeBreaksStop(bar, p.stopPx)) return done(i, bc, "止损");
    if (i === endIdx) return done(i, bc, "期满");
    ask(i);
  }
  return { status: "待定", ...EMPTY, entryDate: d1.date, entryPx: r6(entry), note: note ?? "持有期还没走完" };
}
