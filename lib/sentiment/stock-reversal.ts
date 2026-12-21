/**
 * 个股超跌反包（昨弱今强）：先真超跌，再真反包。
 *
 * 为什么需要它：候选池三路（涨停池/主线领涨/量价创新高）全是**动量型**，
 * 昨天大跌的票三路都不沾边。2026-11-30 超声电子跌 2.3%、次日涨停 9.98%，
 * 系统从头到尾没有它 —— 这不是漏报，是能力缺口。这里补一条独立信号。
 *
 * 与大盘反转（reversal.ts）的区别：那个判指数/市场宽度，这个判**单只个股**。
 * 个股超跌反包只是观察线索，一律 info —— 2026-12-04 实测 14 只 warn 弹窗，
 * 首达标涨幅均值 +8.89%，到收盘均值只剩 +5.38%、9 只回落，追高即套。
 *
 * ── 2026-12-21 口径重做（用户反馈"一般跌的也算超跌、反包识别不准"）──
 *
 * 旧口径只有"昨跌 ≤-2% + 今盘中 ≥+5%"。拿 882 只主板 2024-05~2026-12 日线回测
 * （T 收盘买入、持有 3 日）：旧口径 3 日胜率 47%、中位数 -0.32%，等于没信号。
 * 拆开看两处都有问题：
 *
 * 1. **超跌没看位置**。单日 -2% 对高波动票是日常噪声，高位回调 -2% 也被算进来。
 *    昨跌 -2% 且不满足下面任何一条超跌特征的那组：胜率 45%、中位数 -0.54%。
 *    改为五项超跌特征里至少中三项（见 OVERSOLD_*），这组胜率升到 56%。
 *
 * 2. **反包没看"包"**。涨到 +5% 不代表吃掉了昨天的阴线。改成价格越过昨日开盘价
 *    （吞没昨日阴线实体，A 股"反包"的本义），涨幅下限相应降到 +3%。
 *    同质量下样本多一倍。
 *
 * 3. **量能方向和直觉相反**：反包日量能 ≥1.3× 恐慌日 → 胜率 47%；<1.3× → 63%。
 *    恐慌日放量杀跌、次日缩量拉回 = 抛压衰竭；次日又放巨量 = 分歧仍大，多半是
 *    下跌中继的一日游。前后两段（2025-09 为界）方向一致，不是单段偶然。
 *
 * 4. **排除 ST**：涨跌幅 5%、退市风险是真的，超跌在它身上不是错杀而是定价。
 *
 * 新口径合计（排除 ST）：逐笔 3 日胜率 62%、中位 +1.43%；旧口径 47%、中位 -0.33%。
 *
 * **但按交易日聚类后（2026-12-21 圆桌复核，lib/stats/clustered 口径）结论弱得多**：
 * 623 笔只落在 115 个交易日，日均 +0.91%、t 1.6；前段 t 2.3、后段（2026-02 起）日均 -0.05%，
 * 两段方向相反；扣掉同日全市场等权后的超额日均 +0.55%、t 1.1，中位数为负。
 * 也就是说：新口径确实把"一般的跌"和"不像反包的涨"筛掉了（旧口径同口径更差），
 * 但"超跌反包能赚超额"**没有被证实**，胜率里大头是反弹日的大盘贝塔。
 * 所以它只能是观察线索；阈值不再凭离线回测调，等实盘对账（lib/signals/outcome.ts，
 * `pnpm signal:report`）按规则版本攒够"按日聚类 |t|≥2 且两段同向"再说。
 *
 * 另：这是 T 收盘价入场的日线近似，盘中提醒价与收盘价会有出入，量能外推也比日线粗。
 * 它仍是**观察线索**，不是买入指令，介入照旧走选股、触发价与止损纪律。
 *
 * 数据源：超跌特征取 kline_daily 截至昨日的 61 根日线（过复权自愈，跨除权可比）；
 * 盘中涨幅与换手取 quote_snapshot（每 5 分钟一次），昨日换手取昨日最后一张快照。
 * **没有 kline_min 也能判** —— 实测 12-01 两只票分钟线都没采到，但快照完整。
 *
 * 阈值宁严勿松：数据缺一项就不报，宁可漏几只，不要天天炸通知。
 */
import type { Db } from "@/lib/db";
import { shanghaiTs, toShanghaiWall } from "@/lib/data/clock";
import { repairAdjFactorSeries } from "@/lib/factors/util";
import { reversalStrength, type ReversalStrength } from "@/lib/sentiment/reversal";

/**
 * 规则版本：写进决策日志，事后对账（lib/signals/outcome.ts）按版本分开统计。
 * **改任何阈值都要改这个串**，否则新旧口径的表现会混在一起。
 */
export const RULE_VERSION = "2026-12-21";

/** 昨日跌幅达到此线才进入候选（百分点）。只是入场门槛，单凭它不算超跌 */
export const PREV_DROP_MAX = -2.0;

/**
 * 超跌五项特征（均按截至昨日收盘计算），至少命中 OVERSOLD_MIN_SCORE 项才算超跌。
 * 单项回测（昨跌≤-2% 且今涨 5~9.8%）：偏离 MA20≤-8% 胜率 55%、RSI6≤20 55%、
 * 60 日区间位置≤15% 57%、5 日跌幅≤-10% 56%、跌幅≥2 倍日波动 60%；
 * 都不命中的那组只有 45%。组合后（加上吞没、量能条件）：≥2 项胜率 60%、中位 +1.07%；
 * ≥3 项胜率 62%、中位 +1.43%，前后两段都更好，样本少约四成。用户要的是"一般跌的不算"，取 3。
 */
export const OVERSOLD_BIAS20_MAX = -8;
export const OVERSOLD_RSI6_MAX = 20;
export const OVERSOLD_POS60_MAX = 15;
export const OVERSOLD_RET5_MAX = -10;
/** 昨日跌幅 / 近 20 日日涨跌幅标准差：-2 = 跌了两倍日常波动，对这只票才算"大跌" */
export const OVERSOLD_Z_MAX = -2;
export const OVERSOLD_MIN_SCORE = 3;
/** 算超跌特征需要的日线根数：60 日区间 + 1 根算首日涨跌幅 */
export const OVERSOLD_BARS = 61;

/** 今日盘中涨幅下限（百分点）。价格还要越过昨日开盘价，两者都满足才算反包 */
export const TODAY_REBOUND_MIN = 3.0;
/**
 * 首次达标涨幅超过此线 = 信号出现时当日涨幅已兑现大半，不再算"反包启动"，而是追高。
 * 12-04 周五 14 只首达标均值 +8.89%（09:35 就有 +10%~+12%）、收盘均值只剩 +5.38%。
 * 超声电子 12-01 首次达标 +7.99% 仍能报（用户初衷）。
 */
export const TODAY_REBOUND_MAX = 8.0;
/**
 * 今日（按日内量能曲线外推到全天的）换手 / 昨日全天换手 的上限。
 * 回测：<1.3 胜率 63%，≥1.3 胜率 47%。放量反包多是分歧未了的一日游。
 */
export const VOL_RATIO_MAX = 1.3;
/**
 * 日内累计成交占全天比例低于此值时不外推（开盘头十来分钟一笔大单就能把外推放大几倍）：
 * 量能先判不了，这一轮不报，下一轮快照进来再判。
 */
export const MIN_SESSION_FRACTION = 0.12;
/** 一次最多报几只：避免全市场普跌后普反弹时刷屏 */
export const MAX_SIGNALS = 8;

/**
 * A 股日内累计成交量占全天的典型比例（分段线性，北京时间）。
 * 早盘放量、午后渐缓、尾盘再放，用均匀时间外推会在上午系统性高估全天量。
 * 粗略即可：它只用来判"明显放量 vs 没放量"，阈值 1.3 留了余量。
 */
const SESSION_CURVE: ReadonlyArray<readonly [string, number]> = [
  ["09:30", 0], ["10:00", 0.25], ["10:30", 0.37], ["11:00", 0.46], ["11:30", 0.53],
  ["13:00", 0.53], ["13:30", 0.61], ["14:00", 0.69], ["14:30", 0.8], ["15:00", 1],
];

function toMin(hhmm: string): number {
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
}

/** 某个北京时间（HH:MM[:SS]）时全天成交通常已完成的比例，盘前 0、收盘后 1 */
export function sessionFraction(hhmmss: string): number {
  const t = toMin(hhmmss) + (Number(hhmmss.slice(6, 8)) || 0) / 60;
  if (t <= toMin(SESSION_CURVE[0][0])) return 0;
  for (let i = 1; i < SESSION_CURVE.length; i++) {
    const [a, fa] = SESSION_CURVE[i - 1];
    const [b, fb] = SESSION_CURVE[i];
    const ta = toMin(a), tb = toMin(b);
    if (t <= tb) return fa + ((fb - fa) * (t - ta)) / (tb - ta);
  }
  return 1;
}

/** 复权后的日线（升序），只需要 o/h/l/c */
export interface DayBar { date: string; o: number; h: number; l: number; c: number }

/** 截至昨日收盘的超跌画像 */
export interface OversoldProfile {
  /** 昨日涨跌幅（百分点） */
  prevPct: number;
  /** 昨日开盘相对昨收（百分点）。今日涨幅越过它 = 价格越过昨日开盘价 */
  prevOpenPct: number;
  /** 昨日是不是阴线（开 > 收）。不是阴线就没有"实体"可包 */
  prevBearish: boolean;
  bias20: number;
  rsi6: number;
  pos60: number;
  ret5: number;
  z: number;
  /** 五项里命中几项 */
  score: number;
  /** 命中项的中文说明，正文用 */
  hits: string[];
}

/**
 * 由截至昨日的日线算超跌画像（纯函数）。根数不足 OVERSOLD_BARS 或有坏价返回 null。
 * 口径与回测脚本逐项一致：只用昨日及以前的数据，不偷看今天。
 */
export function oversoldProfile(bars: readonly DayBar[]): OversoldProfile | null {
  if (bars.length < OVERSOLD_BARS) return null;
  const b = bars.slice(-OVERSOLD_BARS);
  if (b.some(x => !(x.c > 0 && x.o > 0 && x.h > 0 && x.l > 0))) return null;
  const C = b.map(x => x.c);
  const n = C.length;
  const P: number[] = [];
  for (let i = 1; i < n; i++) P.push((C[i] / C[i - 1] - 1) * 100);

  const last = b[n - 1];
  const prevPct = P[P.length - 1];

  const win20 = P.slice(-20);
  const mean = win20.reduce((s, v) => s + v, 0) / win20.length;
  const sd = Math.sqrt(win20.reduce((s, v) => s + (v - mean) ** 2, 0) / win20.length);
  const z = sd > 0 ? prevPct / sd : 0;

  const ma20 = C.slice(-20).reduce((s, v) => s + v, 0) / 20;
  const bias20 = (last.c / ma20 - 1) * 100;

  const p6 = P.slice(-6);
  const gain = p6.reduce((s, v) => s + Math.max(v, 0), 0);
  const loss = p6.reduce((s, v) => s + Math.max(-v, 0), 0);
  const rsi6 = gain + loss > 0 ? (100 * gain) / (gain + loss) : 50;

  const w60 = b.slice(-60);
  const lo = Math.min(...w60.map(x => x.l));
  const hi = Math.max(...w60.map(x => x.h));
  const pos60 = hi > lo ? ((last.c - lo) / (hi - lo)) * 100 : 50;

  const ret5 = (last.c / C[n - 6] - 1) * 100;

  const hits: string[] = [];
  if (bias20 <= OVERSOLD_BIAS20_MAX) hits.push(`偏离 MA20 ${bias20.toFixed(1)}%`);
  if (rsi6 <= OVERSOLD_RSI6_MAX) hits.push(`RSI6 ${rsi6.toFixed(0)}`);
  if (pos60 <= OVERSOLD_POS60_MAX) hits.push(`60 日区间低位 ${pos60.toFixed(0)}%`);
  if (ret5 <= OVERSOLD_RET5_MAX) hits.push(`5 日 ${ret5.toFixed(1)}%`);
  if (z <= OVERSOLD_Z_MAX) hits.push(`跌幅 ${(-z).toFixed(1)} 倍日常波动`);

  return {
    prevPct,
    prevOpenPct: (last.o / last.c - 1) * 100,
    prevBearish: last.o > last.c,
    bias20, rsi6, pos60, ret5, z,
    score: hits.length,
    hits,
  };
}

export interface StockReversalInput {
  day: string;
  code: string;
  name: string | null;
  /** 截至昨日的超跌画像；null = 日线不足 */
  profile: OversoldProfile | null;
  /** 今日盘中首次"越过昨开且涨幅 ≥ TODAY_REBOUND_MIN"的快照时点与涨幅 */
  firstHit: { ts: string; pct: number } | null;
  /** 今日盘中最新涨幅 */
  latestPct: number | null;
  /** 今日外推全天换手 / 昨日全天换手；null = 判不了（缺快照或开盘太早） */
  volRatio: number | null;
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
  /** 超跌命中项数，排序用 */
  score: number;
  volRatio: number;
}

/**
 * 个股超跌反包判定（纯函数）。全中才出信号，数据缺失一律不报：
 *   超跌：1. 昨日跌幅 ≤ -2%  2. 昨日是阴线  3. 五项超跌特征至少中三项
 *   反包：4. 首次达标涨幅 ∈ [+3%, +8%) 且越过昨日开盘价（吞没阴线实体）
 *         5. 外推量能 < 1.3× 昨日（缩量反包，抛压衰竭）
 * 强弱按首次达标时点分窗（与大盘反转同口径），只影响措辞，不影响级别。
 */
export function detectStockReversal(input: StockReversalInput): StockReversalSignal | null {
  const { day, code, name, profile, firstHit, latestPct, volRatio } = input;
  if (profile === null || firstHit === null || latestPct === null || volRatio === null) return null;
  if (profile.prevPct > PREV_DROP_MAX) return null;
  if (!profile.prevBearish) return null;
  if (profile.score < OVERSOLD_MIN_SCORE) return null;
  if (firstHit.pct < TODAY_REBOUND_MIN || firstHit.pct >= TODAY_REBOUND_MAX) return null;
  if (firstHit.pct <= profile.prevOpenPct) return null;
  if (!(volRatio < VOL_RATIO_MAX)) return null;

  const netPct = profile.prevPct + firstHit.pct;
  const strength = reversalStrength(firstHit.ts);
  const label = name ? `${code} ${name}` : code;
  const hhmm = toShanghaiWall(firstHit.ts).slice(11, 16);
  return {
    kind: "stock_reversal",
    level: "info",
    strength,
    code, name,
    title: `个股超跌反包（观察）：${label}`,
    body:
      `超跌 ${profile.score}/5：${profile.hits.join("、")}；昨日 ${profile.prevPct.toFixed(2)}%。` +
      `今日盘中首次 +${firstHit.pct.toFixed(2)}%（${hhmm}）越过昨日开盘价，吞没昨日阴线实体，` +
      `量能约昨日 ${volRatio.toFixed(2)}×（${volRatio < 1 ? "缩量" : "温和"}），两日累计 ${netPct >= 0 ? "+" : ""}${netPct.toFixed(2)}%。` +
      (strength === "strong"
        ? `强窗内（09:30–10:40 / 13:00–13:30）出现，供回看评估。`
        : `已过强窗，仅作观察。`) +
      `本信号只进铃铛、不弹窗：超跌反包高波动、追高即套的教训很多（12-04 实测 14 只弹窗后 9 只回落）。` +
      `介入仍按既定选股、触发价与止损纪律。`,
    // 强弱共用同一个键：同票同日无论何时达标都只留一条
    dedupeKey: `stock_reversal:${day}:${code}`,
    netPct,
    score: profile.score,
    volRatio,
  };
}

/** 名称带 ST / *ST（与 security-meta 同口径）。实时场景用当前简称即可 */
function isStName(name: string | null | undefined): boolean {
  return typeof name === "string" && /ST/i.test(name);
}

/** 截至 day 之前的最近 OVERSOLD_BARS 根日线，过复权自愈后整体换到同一基准 */
function readAdjBars(db: Db, code: string, day: string): DayBar[] {
  const rows = db.prepare(
    `SELECT date, o, h, l, c, COALESCE(adj_factor, 1.0) f FROM kline_daily
      WHERE code = ? AND date < ? AND c IS NOT NULL AND o IS NOT NULL
        AND h IS NOT NULL AND l IS NOT NULL
      ORDER BY date DESC LIMIT ?`
  ).all(code, day, OVERSOLD_BARS) as Array<{
    date: string; o: number; h: number; l: number; c: number; f: number;
  }>;
  rows.reverse();
  const fixed = repairAdjFactorSeries(rows.map(r => ({ adjFactor: Number.isFinite(r.f) ? r.f : 1 })));
  return rows.map((r, i) => {
    const f = fixed[i].adjFactor ?? 1;
    return { date: r.date, o: r.o * f, h: r.h * f, l: r.l * f, c: r.c * f };
  });
}

/**
 * 今日外推全天换手 / 昨日全天换手。
 * 换手率 = 成交量 / 流通股本，同一只票两天的流通股本相同，比换手就是比成交量；
 * 当天除权也不影响（换手不随价格调整）。
 */
function readVolRatio(
  db: Db, code: string, prevDate: string, day: string, asOf: string
): number | null {
  const now = db.prepare(
    `SELECT ts, turnover FROM quote_snapshot
      WHERE code = ? AND ts >= ? AND ts <= ? AND turnover IS NOT NULL
      ORDER BY ts DESC LIMIT 1`
  ).get(code, `${day} 00:00:00`, asOf) as { ts: string; turnover: number } | undefined;
  const prev = db.prepare(
    `SELECT turnover FROM quote_snapshot
      WHERE code = ? AND ts >= ? AND ts < ? AND turnover IS NOT NULL
      ORDER BY ts DESC LIMIT 1`
  ).get(code, `${prevDate} 00:00:00`, `${day} 00:00:00`) as { turnover: number } | undefined;
  if (!now || !prev || !(prev.turnover > 0) || !(now.turnover >= 0)) return null;
  const frac = sessionFraction(toShanghaiWall(now.ts).slice(11, 19));
  if (frac < MIN_SESSION_FRACTION) return null;
  return now.turnover / frac / prev.turnover;
}

/**
 * 全市场昨日"跌 ≤ PREV_DROP_MAX 的阴线"代码集合：两次按日期取整个截面（走 date 索引），
 * 代替对每只候选各查 61 根日线 —— 普涨日 +3% 以上的票能有上千只，同步 sqlite 会卡住作战台。
 *
 * 顺带要求个股的最后一根日线就是全市场的昨日：昨天停牌的票，它"最近一根"是更早的某天，
 * 那根拿来当"昨日大跌"是错的。
 */
function prevDropCodes(db: Db, day: string): Set<string> {
  const d1 = (db.prepare(`SELECT MAX(date) d FROM kline_daily WHERE date < ?`).get(day) as { d: string | null }).d;
  if (!d1) return new Set();
  const d0 = (db.prepare(`SELECT MAX(date) d FROM kline_daily WHERE date < ?`).get(d1) as { d: string | null }).d;
  if (!d0) return new Set();
  const rows = db.prepare(
    `SELECT code, date, o, c, COALESCE(adj_factor, 1.0) f FROM kline_daily
      WHERE date IN (?, ?) AND c IS NOT NULL AND o IS NOT NULL`
  ).all(d0, d1) as Array<{ code: string; date: string; o: number; c: number; f: number }>;
  const prev = new Map<string, { c: number; f: number }>();
  for (const r of rows) if (r.date === d0) prev.set(r.code, { c: r.c, f: r.f });
  const out = new Set<string>();
  for (const r of rows) {
    if (r.date !== d1 || !(r.o > r.c)) continue;
    const p = prev.get(r.code);
    if (!p || !(p.c > 0)) continue;
    // 与 repairAdjFactorSeries 同一条自愈：非 1 台阶之后的 1.0 是写坏的，顺延前值
    const f1 = r.f === 1 && p.f !== 1 ? p.f : r.f;
    const pct = ((r.c * f1) / (p.c * p.f) - 1) * 100;
    if (pct <= PREV_DROP_MAX) out.add(r.code);
  }
  return out;
}

/**
 * 从今日涨幅可观的票中筛出超跌反包候选（db 读取层）。
 *
 * 为什么先取"今日涨幅榜"再查日线：全市场 5888 只 × 每只查 61 根日线在 5.4G 库上太慢。
 * 今日快照有 (code, ts) 索引，先取涨幅 ≥ TODAY_REBOUND_MIN 的票，
 * 再逐只查日线算超跌画像，画像不过关的不再查换手。
 */
export function readStockReversals(db: Db, asOf = shanghaiTs()): StockReversalSignal[] {
  const day = asOf.slice(0, 10);
  // 上限不在 SQL 卡：firstHit 必须是"首次满足反包条件"那一刻的涨幅，
  // 若那一下就冲到 +10% 就该整只排除；若先 +10% 后回落到 +7% 再报，
  // 等于把下跌途中的回踩当反包启动，正是追高要防的。上限统一由纯函数判。
  const hits = db.prepare(
    `SELECT code, ts, pct FROM quote_snapshot
      WHERE ts >= ? AND ts <= ? AND pct >= ?
      ORDER BY code, ts`
  ).all(`${day} 00:00:00`, asOf, TODAY_REBOUND_MIN) as Array<{ code: string; ts: string; pct: number }>;

  const byCode = new Map<string, Array<{ ts: string; pct: number }>>();
  for (const h of hits) {
    const arr = byCode.get(h.code);
    if (arr === undefined) byCode.set(h.code, [{ ts: h.ts, pct: h.pct }]);
    else arr.push({ ts: h.ts, pct: h.pct });
  }

  if (byCode.size === 0) return [];
  const eligible = prevDropCodes(db, day);

  const out: StockReversalSignal[] = [];
  for (const [code, snaps] of byCode) {
    if (!eligible.has(code)) continue;
    const bars = readAdjBars(db, code, day);
    const profile = oversoldProfile(bars);
    // 便宜的条件先挡：画像不过关就不必查换手
    if (profile === null || profile.prevPct > PREV_DROP_MAX || !profile.prevBearish
        || profile.score < OVERSOLD_MIN_SCORE) continue;
    const first = snaps.find(s => s.pct > profile.prevOpenPct) ?? null;
    if (first === null) continue;
    const volRatio = readVolRatio(db, code, bars[bars.length - 1].date, day, asOf);
    const nm = db.prepare(`SELECT name FROM security WHERE code = ?`).get(code) as { name: string } | undefined;
    if (nm && isStName(nm.name)) continue;
    const sig = detectStockReversal({
      day, code, name: nm?.name ?? null, profile,
      firstHit: first, latestPct: snaps[snaps.length - 1].pct, volRatio,
    });
    if (sig !== null) out.push(sig);
  }
  // 超跌越深越靠前，同分时量能越缩越靠前（回测里这两项分层最明显）
  out.sort((a, b) => b.score - a.score || a.volRatio - b.volRatio);
  return out.slice(0, MAX_SIGNALS);
}
