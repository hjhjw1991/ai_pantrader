/**
 * 「趋势票池 + 由股反推板块」选股法的历史重放：`pnpm trend:pool`；守护进程收盘后也写进每日研究报告。
 *
 * 来源：抖音「背个竹筐」2026-12《复盘与选股》（用户 2026-12-23 发来，要求看能否加入系统）。
 * 原方法是人工翻图，这里把每一步翻成可在日线上逐日重放的规则：
 *
 *   0 冷宫：不是 ST、上市满一年、过去两年里有过强度（≥3 次涨停）—— "当年风光过"
 *   1 粗选（全部满足才进"备胎"，只看图不看名字）：
 *       日线 —— 收盘在 20 日线上、20 日线向上、5 日均量 / 20 日均量 1.1~2.5（温和放量）
 *       不加速 —— 离 20 日线 ≤ 10%、离 5 日线 ≤ 5%（"数字涨开始、离均线越来越远"的不要）
 *       周线 —— 收盘在 60 日线上且 60 日线向上（周线级别上涨，上方没有均线压着）
 *       月线 —— 收盘在过去三年高低区间的下 60%（"历史顶部的直接下一个"）
 *   2 由股反推板块：同一天备胎里同一申万一级行业 ≥3 只，且该行业 20 日等权涨幅跑赢全市场 → 共振
 *   3 纵向：过去 5 个交易日里 ≥3 天都进了备胎 → 持续被选中
 *
 * 每一层单独报 T+3 / T+5 / T+10 超额（信号日收盘起，减同期全市场等权），按日聚类、前后两段，
 * 判语同全系统。另报"加速段"对照，检验"不追加速"这一条本身对不对。
 * 用收盘价近似：真实操作是第二天找买点，这里不模拟入场 —— 先回答"这样选出来的票本身强不强"。
 * 只读，不写库。
 */
import type { Db } from "@/lib/db";
import { limitBand } from "@/lib/backtest/constraints";
import { boardOf } from "@/lib/data/sources/eastmoney";
import { adjustBars, type RawBar } from "@/lib/signals/reversal-replay";
import { formatHalves, halvesStat, type DayObs } from "@/lib/stats/clustered";
import type { Bar } from "@/lib/research/edge-attribution";

export const FWD = [3, 5, 10] as const;
/** 重放起点：申万历史归属 2021-12 才有，留一段给回看窗口 */
export const REPLAY_FROM = "2022-01-01";
const OUTLIER_PCT = 100;

export const RULE = {
  minListedBars: 250,
  strongLookback: 500,
  minLimitUps: 3,
  volRatioMin: 1.1,
  volRatioMax: 2.5,
  maxAboveMa20Pct: 10,
  maxAboveMa5Pct: 5,
  posLookback: 750,
  maxPosition: 0.6,
  resonanceMin: 3,
  persistDays: 5,
  persistMin: 3,
} as const;

/** 一只票在第 i 天的判定结果；null = 数据不够判 */
export interface TrendFlags {
  /** 冷宫：过去有过强度 */
  strongPast: boolean;
  /** 日线上涨 + 温和放量 */
  dailyUp: boolean;
  /** 加速段（离均线太远） */
  accelerating: boolean;
  /** 周线级别上涨 */
  weeklyUp: boolean;
  /** 月线位置不在顶部 */
  lowPosition: boolean;
}

/** 一只票预先算好的累积量：均线用前缀和 O(1) 取，三年高低点用单调队列一遍扫出 */
export interface SeriesCtx {
  /** 前 i 根（不含 i）的涨停次数前缀和 */
  lu: Int32Array;
  /** 收盘 / 成交量前缀和；成交量缺失记 0 并另计缺失次数，窗口里有缺失则该均量无效 */
  pc: Float64Array;
  pv: Float64Array;
  pvMiss: Int32Array;
  /** 截至 i（含）过去 posLookback 根的最低价 / 最高价 */
  lo: Float64Array;
  hi: Float64Array;
}

/**
 * 涨停判定：涨幅 ≥ 板块涨跌幅 × 0.98 且收在最高价（与回测代理同口径的简化）。
 */
export function buildCtx(code: string, bars: readonly Bar[]): SeriesCtx {
  const n = bars.length;
  const band = limitBand(boardOf(code), false) * 100 * 0.98;
  const lu = new Int32Array(n + 1), pc = new Float64Array(n + 1), pv = new Float64Array(n + 1);
  const pvMiss = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const up = i > 0 && bars[i - 1].c > 0 && (b.c / bars[i - 1].c - 1) * 100 >= band && b.c >= b.h - 1e-9;
    lu[i + 1] = lu[i] + (up ? 1 : 0);
    pc[i + 1] = pc[i] + b.c;
    const okVol = b.vol != null && Number.isFinite(b.vol);
    pv[i + 1] = pv[i] + (okVol ? b.vol! : 0);
    pvMiss[i + 1] = pvMiss[i] + (okVol ? 0 : 1);
  }
  const lo = new Float64Array(n), hi = new Float64Array(n);
  const qLo: number[] = [], qHi: number[] = [];
  let hLo = 0, hHi = 0;
  for (let i = 0; i < n; i++) {
    while (qLo.length > hLo && bars[qLo[qLo.length - 1]].l >= bars[i].l) qLo.pop();
    qLo.push(i);
    while (qHi.length > hHi && bars[qHi[qHi.length - 1]].h <= bars[i].h) qHi.pop();
    qHi.push(i);
    const w0 = i - RULE.posLookback + 1;
    while (qLo[hLo] < w0) hLo++;
    while (qHi[hHi] < w0) hHi++;
    lo[i] = bars[qLo[hLo]].l; hi[i] = bars[qHi[hHi]].h;
  }
  return { lu, pc, pv, pvMiss, lo, hi };
}

/** 截至 i（含）的 n 日均值；不够 n 根或窗口里有缺失 → null */
function avg(prefix: Float64Array, i: number, n: number, miss?: Int32Array): number | null {
  if (i - n + 1 < 0) return null;
  if (miss && miss[i + 1] - miss[i - n + 1] > 0) return null;
  const x = (prefix[i + 1] - prefix[i - n + 1]) / n;
  return Number.isFinite(x) ? x : null;
}

/** 判定用到的原始数值 —— 选股界面逐条展示"为什么入选"靠它 */
export interface TrendMetrics {
  /** 过去 strongLookback 根里的涨停次数 */
  limitUps: number;
  /** 收盘相对 20 日线 / 5 日线 / 60 日线（%） */
  aboveMa20Pct: number;
  aboveMa5Pct: number;
  aboveMa60Pct: number;
  /** 20 日线 5 天前 → 今天的变化（%）；60 日线 10 天前 → 今天（%） */
  ma20SlopePct: number;
  ma60SlopePct: number;
  /** 5 日均量 / 20 日均量 */
  volRatio: number;
  /** 收盘在过去 posLookback 根高低区间里的位置（0 = 最低，1 = 最高） */
  position: number | null;
}

export function trendMetrics(bars: readonly Bar[], i: number, ctx: SeriesCtx): TrendMetrics | null {
  if (i < RULE.minListedBars) return null;
  const c = bars[i].c;
  const ma5 = avg(ctx.pc, i, 5), ma20 = avg(ctx.pc, i, 20), ma20p = avg(ctx.pc, i - 5, 20);
  const ma60 = avg(ctx.pc, i, 60), ma60p = avg(ctx.pc, i - 10, 60);
  const v5 = avg(ctx.pv, i, 5, ctx.pvMiss), v20 = avg(ctx.pv, i, 20, ctx.pvMiss);
  if (ma5 === null || ma20 === null || ma20p === null || ma60 === null || ma60p === null
    || v5 === null || v20 === null || !(c > 0) || !(v20 > 0) || !(ma20p > 0) || !(ma60p > 0)) return null;
  const from = Math.max(0, i - RULE.strongLookback);
  const lo = ctx.lo[i], hi = ctx.hi[i];
  return {
    limitUps: ctx.lu[i] - ctx.lu[from],
    aboveMa20Pct: (c / ma20 - 1) * 100,
    aboveMa5Pct: (c / ma5 - 1) * 100,
    aboveMa60Pct: (c / ma60 - 1) * 100,
    ma20SlopePct: (ma20 / ma20p - 1) * 100,
    ma60SlopePct: (ma60 / ma60p - 1) * 100,
    volRatio: v5 / v20,
    position: hi > lo ? (c - lo) / (hi - lo) : null,
  };
}

export function flagsOf(m: TrendMetrics): TrendFlags {
  return {
    strongPast: m.limitUps >= RULE.minLimitUps,
    dailyUp: m.aboveMa20Pct > 0 && m.ma20SlopePct > 0 && m.volRatio >= RULE.volRatioMin && m.volRatio <= RULE.volRatioMax,
    accelerating: m.aboveMa20Pct > RULE.maxAboveMa20Pct || m.aboveMa5Pct > RULE.maxAboveMa5Pct,
    weeklyUp: m.aboveMa60Pct > 0 && m.ma60SlopePct > 0,
    lowPosition: m.position !== null && m.position <= RULE.maxPosition,
  };
}

export function trendFlags(bars: readonly Bar[], i: number, ctx: SeriesCtx): TrendFlags | null {
  const m = trendMetrics(bars, i, ctx);
  return m === null ? null : flagsOf(m);
}

/** 备胎 = 冷宫 + 日线上涨 + 不加速 + 周线上涨 + 位置不高 */
export const isCandidate = (f: TrendFlags): boolean =>
  f.strongPast && f.dailyUp && !f.accelerating && f.weeklyUp && f.lowPosition;

interface Hit {
  code: string; day: string; di: number; ind: string | null;
  /** 原始前向收益，按 FWD 下标 */
  fwd: Array<number | null>;
  layer: "candidate" | "accel";
}

function hasTable(db: Db, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

export function runTrendPool(db: Db, out: (line: string) => void): void {
  const t0 = Date.now();
  const dayCounts = db.prepare(`SELECT date, COUNT(*) n FROM kline_daily GROUP BY date ORDER BY date`)
    .all() as Array<{ date: string; n: number }>;
  const maxN = dayCounts.reduce((m, r) => Math.max(m, r.n), 0);
  const days = dayCounts.filter(r => r.n >= maxN / 2).map(r => r.date);
  const dayIdx = new Map(days.map((d, i) => [d, i]));
  if (days.length === 0) { out("没有日线"); return; }

  const st = new Set((db.prepare(`SELECT code FROM security WHERE name LIKE '%ST%'`).all() as Array<{ code: string }>).map(r => r.code));

  // 申万一级历史归属（PIT）：code → [from, to, name] 区间
  const spans = new Map<string, Array<{ from: string; to: string | null; name: string }>>();
  if (hasTable(db, "sw_industry_span")) {
    for (const r of db.prepare(`SELECT code, from_date, to_date, index_name FROM sw_industry_span WHERE level = 1`)
      .all() as Array<{ code: string; from_date: string; to_date: string | null; index_name: string }>) {
      const a = spans.get(r.code) ?? [];
      a.push({ from: r.from_date, to: r.to_date, name: r.index_name }); spans.set(r.code, a);
    }
  }
  const industryOn = (code: string, day: string): string | null =>
    spans.get(code)?.find(s => s.from <= day && (s.to === null || day < s.to))?.name ?? null;

  // 全市场与行业的等权前向收益 / 20 日回看收益，读日线时顺手累加
  const mSum = FWD.map(() => new Float64Array(days.length));
  const mCnt = FWD.map(() => new Uint32Array(days.length));
  const back20Sum = new Float64Array(days.length), back20Cnt = new Uint32Array(days.length);
  const indBack = new Map<string, { s: Float64Array; n: Uint32Array }>();

  const read = db.prepare(
    `SELECT date, o, h, l, c, vol, COALESCE(adj_factor, 1.0) f FROM kline_daily
      WHERE code = ? AND date >= ? AND c IS NOT NULL AND o IS NOT NULL AND h IS NOT NULL AND l IS NOT NULL
      ORDER BY date`
  );
  const codes = (db.prepare(`SELECT DISTINCT code FROM kline_daily`).all() as Array<{ code: string }>).map(r => r.code);
  // 回看窗口最长 750 根，往前多读三年
  const readFrom = `${Number(REPLAY_FROM.slice(0, 4)) - 4}${REPLAY_FROM.slice(4)}`;

  const hits: Hit[] = [];
  for (const code of codes) {
    const bars = adjustBars(read.all(code, readFrom) as RawBar[]) as Bar[];
    if (bars.length === 0) continue;
    const pos = new Map(bars.map((b, i) => [b.date, i]));
    const fwdOf = (i: number, di: number) => FWD.map(k => {
      const dk = days[di + k]; const j = dk === undefined ? undefined : pos.get(dk);
      if (j === undefined || !(bars[j].c > 0)) return null;
      const x = (bars[j].c / bars[i].c - 1) * 100;
      return Number.isFinite(x) && Math.abs(x) <= OUTLIER_PCT ? x : null;
    });
    const ctx = buildCtx(code, bars);
    for (let i = 0; i < bars.length; i++) {
      const d = bars[i].date;
      if (d < REPLAY_FROM || !(bars[i].c > 0)) continue;
      const di = dayIdx.get(d);
      if (di === undefined) continue;
      const f = fwdOf(i, di);
      f.forEach((x, hi) => { if (x !== null) { mSum[hi][di] += x; mCnt[hi][di]++; } });
      // 20 日回看收益：行业共振判据用
      const d20 = days[di - 20]; const j20 = d20 === undefined ? undefined : pos.get(d20);
      const ind = industryOn(code, d);
      if (j20 !== undefined && bars[j20].c > 0) {
        const b = (bars[i].c / bars[j20].c - 1) * 100;
        if (Number.isFinite(b) && Math.abs(b) <= OUTLIER_PCT) {
          back20Sum[di] += b; back20Cnt[di]++;
          if (ind) {
            let a = indBack.get(ind);
            if (!a) { a = { s: new Float64Array(days.length), n: new Uint32Array(days.length) }; indBack.set(ind, a); }
            a.s[di] += b; a.n[di]++;
          }
        }
      }
      if (st.has(code)) continue;
      const fl = trendFlags(bars, i, ctx);
      if (fl === null) continue;
      const base = fl.strongPast && fl.dailyUp && fl.weeklyUp && fl.lowPosition;
      if (!base) continue;
      hits.push({ code, day: d, di, ind, fwd: f, layer: fl.accelerating ? "accel" : "candidate" });
    }
  }

  const exc = (h: Hit, hi: number): number | null => {
    const x = h.fwd[hi];
    if (x === null || mCnt[hi][h.di] === 0) return null;
    return x - mSum[hi][h.di] / mCnt[hi][h.di];
  };

  const cands = hits.filter(h => h.layer === "candidate");
  // 共振：同日同行业备胎 ≥ N 只，且行业 20 日等权涨幅跑赢全市场
  const perDayInd = new Map<string, number>();
  for (const h of cands) if (h.ind) perDayInd.set(`${h.day}|${h.ind}`, (perDayInd.get(`${h.day}|${h.ind}`) ?? 0) + 1);
  const indStrong = (h: Hit): boolean => {
    if (!h.ind) return false;
    const a = indBack.get(h.ind);
    if (!a || a.n[h.di] === 0 || back20Cnt[h.di] === 0) return false;
    return a.s[h.di] / a.n[h.di] > back20Sum[h.di] / back20Cnt[h.di];
  };
  const resonant = cands.filter(h => (perDayInd.get(`${h.day}|${h.ind}`) ?? 0) >= RULE.resonanceMin && indStrong(h));
  // 持续：过去 5 个交易日（含当天）≥3 天进备胎
  const candDays = new Map<string, Set<number>>();
  for (const h of cands) { const s = candDays.get(h.code) ?? new Set<number>(); s.add(h.di); candDays.set(h.code, s); }
  const persistent = cands.filter(h => {
    const s = candDays.get(h.code)!; let n = 0;
    for (let k = 0; k < RULE.persistDays; k++) if (s.has(h.di - k)) n++;
    return n >= RULE.persistMin;
  });
  const resSet = new Set(resonant.map(h => `${h.day}|${h.code}`));
  const both = persistent.filter(h => resSet.has(`${h.day}|${h.code}`));

  const nDaysAll = new Set(hits.map(h => h.day)).size;
  out(`── 趋势票池 + 由股反推板块（来源：背个竹筐《复盘与选股》）──`);
  out(`  重放 ${REPLAY_FROM} 起 ${nDaysAll} 个交易日，全市场 ${codes.length} 只（剔 ST），耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  out(`  口径：信号日收盘起 T+k 收盘，减同期全市场等权；不模拟入场离场、不扣成本`);

  function layer(title: string, hs: readonly Hit[]): void {
    const nd = new Set(hs.map(h => h.day)).size;
    out(`\n[${title}] ${hs.length} 条 / ${nd} 天（日均 ${(hs.length / Math.max(nd, 1)).toFixed(1)} 只）`);
    FWD.forEach((k, hi) => {
      const obs: DayObs[] = [];
      for (const h of hs) { const x = exc(h, hi); if (x !== null) obs.push({ day: h.day, ret: x }); }
      out(`  T+${k} 超额：\n    ${formatHalves(halvesStat(obs)).replace(/\n/g, "\n    ")}`);
    });
  }

  layer("对照：加速段（其余条件都满足，只是离均线太远）", hits.filter(h => h.layer === "accel"));
  layer("① 备胎（冷宫 + 日线 + 不加速 + 周线 + 位置）", cands);
  layer("② 备胎 ∩ 行业共振", resonant);
  layer("③ 备胎 ∩ 连续被选中", persistent);
  layer("④ 备胎 ∩ 共振 ∩ 连续", both);
  out(
    "\n判读：某层 T+5 或 T+10 超额 |t|≥2 且两段同向为正，才值得做成候选来源接进选股；" +
    "②③④ 比 ① 高才说明「由股反推板块」「连续被选中」本身有用。加速段如果比 ① 好，「不追加速」这条就该反过来。"
  );
}
