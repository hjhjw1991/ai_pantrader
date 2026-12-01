/**
 * 个股超跌反弹（昨弱今强）：昨天大跌、今天盘中强力反包。
 *
 * 为什么需要它：候选池三路（涨停池/主线领涨/量价创新高）全是**动量型**，
 * 昨天大跌的票三路都不沾边。2026-11-30 超声电子跌 2.3%、次日涨停 9.98%，
 * 系统从头到尾没有它 —— 这不是漏报，是能力缺口。这里补一条独立信号。
 *
 * 与大盘反转（reversal.ts）的区别：那个判指数/市场宽度，这个判**单只个股**。
 * 两者共用同一套强窗与分级口径（09:30–10:40 / 13:00–13:30 内才 warn）。
 *
 * 数据源：昨日跌幅取 kline_daily 相邻两根日线（昨晚已入库，可信）；
 * 今日盘中涨幅取 quote_snapshot 的 pct（每 5 分钟一次）。**没有 kline_min 时也能判** ——
 * 实测 12-01 两只票分钟线都没采到，但快照是完整的。
 *
 * 阈值宁严勿松：超跌反弹假信号多，宁可漏几只，不要天天炸通知。
 */
import type { Db } from "@/lib/db";
import { shanghaiTs } from "@/lib/data/clock";
import { pctChange } from "@/lib/factors/util";
import { reversalStrength, type ReversalStrength } from "@/lib/sentiment/reversal";

/** 昨日跌幅达到此线才算"超跌"（百分点）。-2.0 ≈ 明显下台阶 */
export const PREV_DROP_MAX = -2.0;
/** 今日盘中涨幅达到此线才算"反包启动"（百分点）。+5 ≈ 强势反包 */
export const TODAY_REBOUND_MIN = 5.0;
/** 两日累计涨幅下限（今 + 昨）：确保是真反包，不是跌多了反弹一点 */
export const NET_REBOUND_MIN = 2.0;
/** 一次最多报几只：避免全市场普涨时刷屏；按两日累计涨幅排序取前几 */
export const MAX_SIGNALS = 8;

export interface StockReversalInput {
  day: string;
  code: string;
  name: string | null;
  /** 昨日指数跌幅（百分点，负数）；null = 日线不足 */
  prevPct: number | null;
  /** 今日盘中首次达标（pct ≥ TODAY_REBOUND_MIN）的快照时点与涨幅 */
  firstHit: { ts: string; pct: number } | null;
  /** 今日盘中最新涨幅 */
  latestPct: number | null;
}

export interface StockReversalSignal {
  kind: "stock_reversal";
  level: "warn" | "info";
  strength: ReversalStrength;
  code: string;
  name: string | null;
  title: string;
  body: string;
  dedupeKey: string;
  netPct: number;
}

/**
 * 个股超跌反弹判定（纯函数）。
 *
 * 三条件全中才出信号：
 *   1. 昨日跌幅 ≤ -2.0%
 *   2. 今日盘中涨幅 ≥ +5.0%（首次达标时点）
 *   3. 两日累计 ≥ +2.0%（真反包，不是弱反弹）
 * 数据缺失一律不报。强弱按首次达标时点分窗（与大盘反转同口径）。
 */
export function detectStockReversal(input: StockReversalInput): StockReversalSignal | null {
  const { day, code, name, prevPct, firstHit, latestPct } = input;
  if (prevPct === null || firstHit === null || latestPct === null) return null;
  if (prevPct > PREV_DROP_MAX) return null;
  if (firstHit.pct < TODAY_REBOUND_MIN) return null;

  const netPct = prevPct + firstHit.pct;
  if (netPct < NET_REBOUND_MIN) return null;

  const strength = reversalStrength(firstHit.ts);
  const strong = strength === "strong";
  const label = name ? `${code} ${name}` : code;
  return {
    kind: "stock_reversal",
    level: strong ? "warn" : "info",
    strength,
    code, name,
    title: strong
      ? `个股强反转（超跌反包）：${label}`
      : `个股一般反转：${label}（已过强窗）`,
    body:
      `昨日 ${prevPct.toFixed(2)}%，今日盘中首次 +${firstHit.pct.toFixed(2)}%` +
      `（${firstHit.ts.slice(11, 16)}），两日累计 +${netPct.toFixed(2)}%。` +
      (strong
        ? `强窗内出现，超跌反包值得重新评估。`
        : `已过强窗，仅作观察。`) +
      `注：这是超跌反弹提示，非买入建议；介入仍按既定选股与止损纪律。`,
    dedupeKey: strong
      ? `stock_reversal:${day}:${code}`
      : `stock_reversal:late:${day}:${code}`,
    netPct,
  };
}

/**
 * 从今日涨幅可观的票中筛出超跌反包候选（db 读取层）。
 *
 * 为什么先取"今日涨幅榜"再查昨日日线：全市场 5888 只 × 每只查日线在 5.4G 库上太慢。
 * 今日快照有 code 索引，先取涨幅 ≥ TODAY_REBOUND_MIN 的票（通常几十到一百多只），
 * 再对每只用 kline_daily 主键查昨日跌幅，查询量可控。
 */
export function readStockReversals(db: Db, asOf = shanghaiTs()): StockReversalSignal[] {
  const day = asOf.slice(0, 10);
  // 今日盘中到 asOf 为止、涨幅达标的快照（每个时点一行，按 code+时点）
  const hits = db.prepare(
    `SELECT code, ts, pct FROM quote_snapshot
      WHERE ts >= ? AND ts <= ? AND pct >= ?
      ORDER BY code, ts`
  ).all(`${day} 00:00:00`, asOf, TODAY_REBOUND_MIN) as Array<{ code: string; ts: string; pct: number }>;

  const byCode = new Map<string, { first: { ts: string; pct: number }; latestPct: number }>();
  for (const h of hits) {
    const cur = byCode.get(h.code);
    if (cur === undefined) byCode.set(h.code, { first: { ts: h.ts, pct: h.pct }, latestPct: h.pct });
    else cur.latestPct = h.pct;
  }

  const out: StockReversalSignal[] = [];
  for (const [code, v] of byCode) {
    // 昨日日线：取 asOf 之前最近两根（指数/个股均不除权，c 直接可比）
    const rows = db.prepare(
      `SELECT date, c FROM kline_daily
        WHERE code = ? AND date < ? AND c IS NOT NULL
        ORDER BY date DESC LIMIT 2`
    ).all(code, day) as Array<{ date: string; c: number }>;
    if (rows.length !== 2) continue;
    const prevPct = pctChange(rows[1].c, rows[0].c);
    const nm = db.prepare(`SELECT name FROM security WHERE code = ?`).get(code) as { name: string } | undefined;
    const sig = detectStockReversal({
      day, code, name: nm?.name ?? null, prevPct,
      firstHit: v.first, latestPct: v.latestPct,
    });
    if (sig !== null) out.push(sig);
  }
  // 强的优先、反包力度大的优先，限量防爆屏
  out.sort((a, b) => (a.level === b.level ? b.netPct - a.netPct : a.level === "warn" ? -1 : 1));
  return out.slice(0, MAX_SIGNALS);
}
