/**
 * 反抽别追：持仓 / 自选股「昨天急跌、今天单日大反弹」时提醒——这多半是反抽，不是反转。
 *
 * 形态就是 2026-12-21 之前「个股超跌反包」买入提醒的旧口径，方向反过来用。
 * 生产库全市场日线重放（`pnpm reversal:replay`，2022-05 ~ 2026-12，5563 只，信号日收盘买入）：
 *   22157 笔 / 1077 个交易日，T+3 减同日全市场等权的超额日均 -0.78%，按日聚类 t -7.16，
 *   前段 t -5.41、后段 t -4.72，两段同向；胜率 41%，中位 -1.08%，去掉最好 5% 后 -1.26%。
 *   T+1 超额 -0.23%（t -3.50）。是整轮复盘里唯一过「|t|≥2 且两段同向」的结论。
 * 同期的新版超跌反包（买入方向）超额 -0.18%（t -0.88）：没有选股能力，所以那条买入提醒停了。
 *
 * 只盯持仓与自选股，不扫全市场：全市场每天二十来只，推给人看等于噪音；
 * 对手里有的、准备买的票，它才是一个要动作的信息。
 *   - 持仓命中 → warn（飞书 + 桌面）：可趁反弹减仓；
 *   - 只在自选股 → info（只进铃铛）：别追。
 * 每票每天一条。
 */
import type { Db } from "@/lib/db";
import { latestQuotes, positions, watchpool } from "@/lib/ui/queries";

export const RULE_VERSION = "2026-12-22";
/** 昨日跌幅上限（含）：≤ -2% 才算急跌 */
export const PREV_DROP_MAX = -2;
/** 今日涨幅区间 [5, 8)：再高接近涨停，是另一种形态，没测过 */
export const TODAY_MIN = 5;
export const TODAY_MAX = 8;
/** 两日累计区间 [2, 8]：要的是"跌了又涨回来还多"的反抽 */
export const NET_MIN = 2;
export const NET_MAX = 8;

/** 纯判定。任一值缺失不报 */
export function isBounceTrap(prevPct: number | null, pct: number | null): boolean {
  if (prevPct === null || pct === null || !Number.isFinite(prevPct) || !Number.isFinite(pct)) return false;
  if (prevPct > PREV_DROP_MAX) return false;
  if (pct < TODAY_MIN || pct >= TODAY_MAX) return false;
  const net = prevPct + pct;
  return net >= NET_MIN && net <= NET_MAX;
}

export interface BounceTrap {
  code: string;
  name: string | null;
  /** 持仓优先：既在持仓又在自选的算持仓 */
  scope: "holding" | "watch";
  prevPct: number;
  pct: number;
  level: "warn" | "info";
  title: string;
  body: string;
  dedupeKey: string;
}

/**
 * 昨日涨跌幅（后复权）：要求该票有全市场"昨日"那根日线，昨天停牌的不算
 *（它的"最近一根"是更早某天，拿来当昨日急跌是错的）。
 */
function prevPctOf(db: Db, code: string, d0: string, d1: string): number | null {
  const rows = db.prepare(
    `SELECT date, c, COALESCE(adj_factor, 1.0) f FROM kline_daily
      WHERE code = ? AND date IN (?, ?) AND c > 0`
  ).all(code, d0, d1) as Array<{ date: string; c: number; f: number }>;
  const a = rows.find(r => r.date === d0), b = rows.find(r => r.date === d1);
  if (!a || !b) return null;
  // 与 repairAdjFactorSeries 同一条自愈：非 1 台阶之后的 1.0 是写坏的，顺延前值
  const fb = b.f === 1 && a.f !== 1 ? a.f : b.f;
  return ((b.c * fb) / (a.c * a.f) - 1) * 100;
}

export function readBounceTraps(db: Db, day: string): BounceTrap[] {
  const holding = new Set(positions(db).map(p => p.code));
  const wp = watchpool(db);
  const names = new Map<string, string | null>(wp.map(r => [r.code, r.name]));
  const codes = [...new Set([...holding, ...wp.map(r => r.code)])];
  if (codes.length === 0) return [];

  const d1 = (db.prepare(`SELECT MAX(date) d FROM kline_daily WHERE date < ?`).get(day) as { d: string | null }).d;
  if (!d1) return [];
  const d0 = (db.prepare(`SELECT MAX(date) d FROM kline_daily WHERE date < ?`).get(d1) as { d: string | null }).d;
  if (!d0) return [];

  const quotes = latestQuotes(db, codes);
  const out: BounceTrap[] = [];
  for (const code of codes) {
    const q = quotes.get(code);
    // 只认今天的报价：开盘前最新价还是昨天的
    if (!q || q.ts.slice(0, 10) !== day || q.pct === null) continue;
    const prevPct = prevPctOf(db, code, d0, d1);
    if (!isBounceTrap(prevPct, q.pct)) continue;
    const scope = holding.has(code) ? "holding" : "watch";
    let name = names.get(code) ?? null;
    if (name === null) {
      const r = db.prepare(`SELECT name FROM security WHERE code = ?`).get(code) as { name: string } | undefined;
      name = r?.name ?? null;
    }
    const label = name ? `${code} ${name}` : code;
    const pp = prevPct as number;
    out.push({
      code, name, scope, prevPct: pp, pct: q.pct,
      level: scope === "holding" ? "warn" : "info",
      title: scope === "holding" ? `反抽别恋战：${label}` : `反抽别追：${label}`,
      body:
        `昨日 ${pp.toFixed(2)}%，今日 +${q.pct.toFixed(2)}%，两日累计 +${(pp + q.pct).toFixed(2)}%：急跌后的单日大反弹。` +
        `历史上（全市场 2022–2026，2.2 万次）这种形态之后 3 天平均跑输大盘 0.8%，只有 41% 跑赢。` +
        (scope === "holding"
          ? `持仓可考虑趁反弹减仓；继续拿要有别的理由。`
          : `这时候追进去大概率买在反抽高点，等回落或换票。`) +
        `统计倾向，不是必然。`,
      dedupeKey: `bounce_trap:${day}:${code}`,
    });
  }
  // 持仓排前面
  return out.sort((a, b) => (a.scope === b.scope ? a.code.localeCompare(b.code) : a.scope === "holding" ? -1 : 1));
}
