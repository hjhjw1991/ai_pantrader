/**
 * 个股超跌反弹（昨弱今强）：昨天大跌、今天盘中强力反包。
 *
 * 为什么需要它：候选池三路（涨停池/主线领涨/量价创新高）全是**动量型**，
 * 昨天大跌的票三路都不沾边。2026-11-30 超声电子跌 2.3%、次日涨停 9.98%，
 * 系统从头到尾没有它 —— 这不是漏报，是能力缺口。这里补一条独立信号。
 *
 * 与大盘反转（reversal.ts）的区别：那个判指数/市场宽度，这个判**单只个股**。
 * 两者共用同一套强窗口径（09:30–10:40 / 13:00–13:30），但**级别不同**：
 * 大盘反转是真要求人重新评估仓位的信号，强窗内 warn；个股超跌反包只是观察线索，
 * 一律 info —— 2026-12-04 实测 14 只 warn 弹窗，首达标涨幅均值 +8.89%，
 * 到收盘均值只剩 +5.38%、9 只回落，追高即套。弹窗会诱导追高，铃铛留痕才对。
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
/**
 * 首次达标涨幅超过此线 = 信号出现时当日涨幅已兑现大半，不再算"反包启动"，而是追高。
 * 12-04 周五 14 只首达标均值 +8.89%（09:35 就有 +10%~+12%）、收盘均值只剩 +5.38%：
 * 开盘就冲到这个位置的票，等系统发通知时涨幅已经没了，弹窗等于让人高位接盘。
 * 取 8% 是分界：超声电子 12-01 首次达标 +7.99% 仍能报（用户初衷），
 * 而周五 14 只里有 9 只 ≥8.0% 被挡在门外。
 */
export const TODAY_REBOUND_MAX = 8.0;
/** 两日累计涨幅下限（今 + 昨）：确保是真反包，不是跌多了反弹一点 */
export const NET_REBOUND_MIN = 2.0;
/**
 * 两日累计涨幅上限：超过说明两天内已经涨透，反包空间兑现完毕。
 * 12-04 涨幅最猛的 301225 累计 +8.08%、000417 +7.53%，都在高位。
 */
export const NET_REBOUND_MAX = 8.0;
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
  /**
   * 恒为 info。个股超跌反包是观察线索，不是要求立即动作的买入信号 ——
   * 只进铃铛供回看，不弹窗、不推飞书。级别字段保留是为了和通知表格式对齐。
   */
  level: "info";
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
 * 五个条件全中才出信号：
 *   1. 昨日跌幅 ≤ -2.0%
 *   2. 今日盘中首次达标涨幅 ∈ [+5.0%, +8.0%] —— 下限是"启动"，上限挡"已兑现的追高"
 *   3. 两日累计涨幅 ∈ [+2.0%, +8.0%] —— 真反包，但没涨透
 *   4. 数据齐全
 * 数据缺失一律不报。强弱按首次达标时点分窗（与大盘反转同口径），但**只影响正文措辞，
 * 不影响级别**：个股反包一律 info，铃铛留痕，绝不弹窗诱导追高。
 */
export function detectStockReversal(input: StockReversalInput): StockReversalSignal | null {
  const { day, code, name, prevPct, firstHit, latestPct } = input;
  if (prevPct === null || firstHit === null || latestPct === null) return null;
  if (prevPct > PREV_DROP_MAX) return null;
  if (firstHit.pct < TODAY_REBOUND_MIN || firstHit.pct >= TODAY_REBOUND_MAX) return null;

  const netPct = prevPct + firstHit.pct;
  if (netPct < NET_REBOUND_MIN || netPct > NET_REBOUND_MAX) return null;

  const strength = reversalStrength(firstHit.ts);
  const label = name ? `${code} ${name}` : code;
  return {
    kind: "stock_reversal",
    level: "info",
    strength,
    code, name,
    title: `个股超跌反包（观察）：${label}`,
    body:
      `昨日 ${prevPct.toFixed(2)}%，今日盘中首次 +${firstHit.pct.toFixed(2)}%` +
      `（${firstHit.ts.slice(11, 16)}），两日累计 +${netPct.toFixed(2)}%。` +
      (strength === "strong"
        ? `强窗内（09:30–10:40 / 13:00–13:30）出现，供回看评估。`
        : `已过强窗，仅作观察。`) +
      `本信号只进铃铛、不弹窗：超跌反包高波动、追高即套的教训很多（12-04 实测 14 只弹窗后 9 只回落）。` +
      `介入仍按既定选股、触发价与止损纪律。`,
    // 强弱共用同一个键：同票同日无论何时达标都只留一条，避免强窗一条、窗外再一条
    dedupeKey: `stock_reversal:${day}:${code}`,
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
  // 今日盘中到 asOf 为止、涨幅达标的快照（每个时点一行，按 code+时点）。
  // 上限不在 SQL 卡：firstHit 必须是"首次达到 +5%"那一刻的涨幅，
  // 若那一下就冲到 +10% 就该整只排除；若先 +10% 后回落到 +7% 再报，
  // 等于把下跌途中的回踩当反包启动，正是追高要防的。上限统一由纯函数判。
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
  // 反包力度温和的优先（netPct 低 = 没涨透、还有空间），限量防爆屏。
  // 不再按 level 排：所有信号都是 info，按强窗排序只会把最该看的温和反包挤掉。
  out.sort((a, b) => a.netPct - b.netPct);
  return out.slice(0, MAX_SIGNALS);
}
