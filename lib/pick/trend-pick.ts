/**
 * 「选股」抽屉的引擎：在最新一个交易日收盘上，按「趋势票池 + 由股反推板块」选出候选行业与个股，
 * 每只票带逐条入选理由（实际数值 vs 门槛）。用户 2026-12-23 要的：周末点一下选股、看每只票怎么选出来的、
 * 留历史。
 *
 * 规则与历史重放共用一份（lib/research/trend-pool.ts 的 trendMetrics / flagsOf / RULE），
 * 重放验证的就是这里实际在用的规则，不会出现"验证的是一套、界面用的是另一套"。
 *
 * 只读：结果由调用方存进 pick_run。全市场每只票只读最近 ~800 根日线，生产库约几秒，
 * 由网页的重活子进程跑（lib/ui/heavy-child.ts），不卡网页。
 */
import type { Db } from "@/lib/db";
import { adjustBars, type RawBar } from "@/lib/signals/reversal-replay";
import type { Bar } from "@/lib/research/edge-attribution";
import {
  RULE, buildCtx, flagsOf, isCandidate, trendMetrics, type TrendMetrics,
} from "@/lib/research/trend-pool";

export const PICK_METHOD = "trend-pool";
/** 规则版本：RULE 里任何阈值改了都要升，历史记录按自己的版本解读 */
export const PICK_RULE_VERSION = "2026-12-23";
/** 每只票读多少根：三年位置 750 根 + 持续性 5 天 + 余量 */
const BARS_NEEDED = RULE.posLookback + 20;
const OUTLIER_PCT = 100;

export interface PickCondition {
  label: string;
  /** 实际值（已格式化） */
  value: string;
  /** 门槛（已格式化） */
  need: string;
  ok: boolean;
}

export interface PickStock {
  code: string;
  name: string | null;
  industry: string | null;
  close: number;
  /** 最近 5 个交易日里有几天入选 */
  persistDays: number;
  /** 所在行业是否共振 */
  resonant: boolean;
  metrics: TrendMetrics;
  conditions: PickCondition[];
}

export interface PickSector {
  name: string;
  count: number;
  /** 行业 20 日等权涨幅 % */
  ret20: number | null;
  resonant: boolean;
  codes: string[];
}

/** 漏斗：每一步还剩几只（依次叠加条件） */
export interface PickFunnel {
  total: number;
  nonSt: number;
  enoughHistory: number;
  strongPast: number;
  dailyUp: number;
  notAccelerating: number;
  weeklyUp: number;
  lowPosition: number;
}

export interface PickResult {
  method: typeof PICK_METHOD;
  ruleVersion: string;
  asOf: string;
  /** 全市场 20 日等权涨幅 % */
  marketRet20: number | null;
  funnel: PickFunnel;
  sectors: PickSector[];
  stocks: PickStock[];
}

const pct = (x: number, d = 1) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}%`;

/** 逐条理由：与 flagsOf 的判据一一对应，门槛写成人能读的话 */
export function conditionsOf(m: TrendMetrics): PickCondition[] {
  const f = flagsOf(m);
  return [
    { label: "当年风光过", value: `两年内涨停 ${m.limitUps} 次`, need: `≥ ${RULE.minLimitUps} 次`, ok: f.strongPast },
    { label: "日线站上 20 日线", value: pct(m.aboveMa20Pct), need: "> 0", ok: m.aboveMa20Pct > 0 },
    { label: "20 日线向上", value: `5 天 ${pct(m.ma20SlopePct, 2)}`, need: "> 0", ok: m.ma20SlopePct > 0 },
    { label: "温和放量", value: `5 日量 / 20 日量 ${m.volRatio.toFixed(2)}`, need: `${RULE.volRatioMin} ~ ${RULE.volRatioMax}`, ok: m.volRatio >= RULE.volRatioMin && m.volRatio <= RULE.volRatioMax },
    { label: "没走加速（离 20 日线）", value: pct(m.aboveMa20Pct), need: `≤ ${RULE.maxAboveMa20Pct}%`, ok: m.aboveMa20Pct <= RULE.maxAboveMa20Pct },
    { label: "没走加速（离 5 日线）", value: pct(m.aboveMa5Pct), need: `≤ ${RULE.maxAboveMa5Pct}%`, ok: m.aboveMa5Pct <= RULE.maxAboveMa5Pct },
    { label: "周线上涨（站上 60 日线）", value: pct(m.aboveMa60Pct), need: "> 0", ok: m.aboveMa60Pct > 0 },
    { label: "60 日线向上", value: `10 天 ${pct(m.ma60SlopePct, 2)}`, need: "> 0", ok: m.ma60SlopePct > 0 },
    {
      label: "月线位置不高",
      value: m.position === null ? "—" : `三年区间的 ${(m.position * 100).toFixed(0)}%`,
      need: `≤ ${(RULE.maxPosition * 100).toFixed(0)}%`, ok: f.lowPosition,
    },
  ];
}

function hasTable(db: Db, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

/**
 * 最近的交易日序列（升序）：当日票数 ≥ 近期单日最多的一半，过滤只有零星几只的脏日期。
 * 只看最近 90 个自然日 —— 选股只用得到最后 ~25 个交易日的横截面。
 */
function recentTradingDays(db: Db): string[] {
  const rows = db.prepare(
    `SELECT date, COUNT(*) n FROM kline_daily
      WHERE date >= (SELECT date(MAX(date), '-90 day') FROM kline_daily)
      GROUP BY date ORDER BY date`
  ).all() as Array<{ date: string; n: number }>;
  const maxN = rows.reduce((m, r) => Math.max(m, r.n), 0);
  return rows.filter(r => r.n >= maxN / 2).map(r => r.date);
}

export function runTrendPick(db: Db): PickResult | { error: string } {
  const days = recentTradingDays(db);
  if (days.length < 25) return { error: "日线不足：最近 90 天里不到 25 个交易日" };
  const asOf = days[days.length - 1];
  const di = days.length - 1;

  const names = new Map<string, string | null>();
  const st = new Set<string>();
  for (const r of db.prepare(`SELECT code, name FROM security`).all() as Array<{ code: string; name: string | null }>) {
    names.set(r.code, r.name);
    if (r.name && /ST/i.test(r.name)) st.add(r.code);
  }

  const industry = new Map<string, string>();
  if (hasTable(db, "sw_industry_span")) {
    for (const r of db.prepare(
      `SELECT code, index_name FROM sw_industry_span
        WHERE level = 1 AND from_date <= ? AND (to_date IS NULL OR to_date > ?)`
    ).all(asOf, asOf) as Array<{ code: string; index_name: string }>) industry.set(r.code, r.index_name);
  }

  const codes = (db.prepare(`SELECT DISTINCT code FROM kline_daily WHERE date = ?`).all(asOf) as Array<{ code: string }>)
    .map(r => r.code);
  const read = db.prepare(
    `SELECT date, o, h, l, c, vol, COALESCE(adj_factor, 1.0) f FROM kline_daily
      WHERE code = ? AND date <= ? AND c IS NOT NULL AND o IS NOT NULL AND h IS NOT NULL AND l IS NOT NULL
      ORDER BY date DESC LIMIT ?`
  );

  const funnel: PickFunnel = {
    total: codes.length, nonSt: 0, enoughHistory: 0, strongPast: 0,
    dailyUp: 0, notAccelerating: 0, weeklyUp: 0, lowPosition: 0,
  };
  let mSum = 0, mN = 0;
  const indRet = new Map<string, { s: number; n: number }>();
  const picked: PickStock[] = [];
  const d20 = days[di - 20];

  for (const code of codes) {
    const raw = (read.all(code, asOf, BARS_NEEDED) as RawBar[]).reverse();
    const bars = adjustBars(raw) as Bar[];
    const n = bars.length;
    if (n === 0 || bars[n - 1].date !== asOf) continue;
    const pos = new Map(bars.map((b, i) => [b.date, i]));

    // 20 日涨幅：全市场与行业的等权基准（含 ST，口径同 marketReturn）
    const j20 = pos.get(d20);
    if (j20 !== undefined && bars[j20].c > 0 && bars[n - 1].c > 0) {
      const r = (bars[n - 1].c / bars[j20].c - 1) * 100;
      if (Number.isFinite(r) && Math.abs(r) <= OUTLIER_PCT) {
        mSum += r; mN++;
        const ind = industry.get(code);
        if (ind) { const a = indRet.get(ind) ?? { s: 0, n: 0 }; a.s += r; a.n++; indRet.set(ind, a); }
      }
    }

    if (st.has(code)) continue;
    funnel.nonSt++;
    const ctx = buildCtx(code, bars);
    const m = trendMetrics(bars, n - 1, ctx);
    if (m === null) continue;
    funnel.enoughHistory++;
    const f = flagsOf(m);
    if (!f.strongPast) continue; funnel.strongPast++;
    if (!f.dailyUp) continue; funnel.dailyUp++;
    if (f.accelerating) continue; funnel.notAccelerating++;
    if (!f.weeklyUp) continue; funnel.weeklyUp++;
    if (!f.lowPosition) continue; funnel.lowPosition++;

    let persistDays = 0;
    for (let k = 0; k < RULE.persistDays; k++) {
      const i = pos.get(days[di - k]);
      if (i === undefined) continue;
      const mk = trendMetrics(bars, i, ctx);
      if (mk !== null && isCandidate(flagsOf(mk))) persistDays++;
    }
    picked.push({
      code, name: names.get(code) ?? null, industry: industry.get(code) ?? null,
      close: raw[n - 1].c, persistDays, resonant: false, metrics: m, conditions: conditionsOf(m),
    });
  }

  const marketRet20 = mN > 0 ? mSum / mN : null;
  const byInd = new Map<string, PickStock[]>();
  for (const s of picked) {
    const k = s.industry ?? "（行业未知）";
    const a = byInd.get(k) ?? []; a.push(s); byInd.set(k, a);
  }
  const sectors: PickSector[] = [...byInd.entries()].map(([name, ss]) => {
    const a = indRet.get(name);
    const ret20 = a && a.n > 0 ? a.s / a.n : null;
    const resonant = name !== "（行业未知）" && ss.length >= RULE.resonanceMin
      && ret20 !== null && marketRet20 !== null && ret20 > marketRet20;
    for (const s of ss) s.resonant = resonant;
    return { name, count: ss.length, ret20, resonant, codes: ss.map(s => s.code) };
  }).sort((a, b) => Number(b.resonant) - Number(a.resonant) || b.count - a.count || a.name.localeCompare(b.name));

  // 排序：共振行业的票在前 → 连续入选天数多的在前 → 辨识度（涨停次数）高的在前 → 离均线近的在前
  const stocks = picked.sort((a, b) =>
    Number(b.resonant) - Number(a.resonant) || b.persistDays - a.persistDays
    || b.metrics.limitUps - a.metrics.limitUps || a.metrics.aboveMa20Pct - b.metrics.aboveMa20Pct);

  return { method: PICK_METHOD, ruleVersion: PICK_RULE_VERSION, asOf, marketRet20, funnel, sectors, stocks };
}

/** 历史列表的一句话摘要 */
export function summarize(r: PickResult): string {
  const res = r.sectors.filter(s => s.resonant).map(s => `${s.name}(${s.count})`);
  const top = r.sectors.slice(0, 3).map(s => `${s.name}(${s.count})`);
  return res.length > 0 ? `共振：${res.join("、")}` : r.stocks.length > 0 ? `无共振行业；扎堆：${top.join("、")}` : "没有票通过";
}

/** 存一次运行，返回 id */
export function savePickRun(db: Db, r: PickResult, createdAt: string): number {
  const info = db.prepare(
    `INSERT INTO pick_run (created_at, as_of, method, rule_version, n_sectors, n_stocks, summary, result_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(createdAt, r.asOf, r.method, r.ruleVersion, r.sectors.length, r.stocks.length, summarize(r), JSON.stringify(r));
  return Number(info.lastInsertRowid);
}

export interface PickRunRow {
  id: number; createdAt: string; asOf: string; method: string; ruleVersion: string;
  nSectors: number; nStocks: number; summary: string | null;
}

export function listPickRuns(db: Db, limit = 50): PickRunRow[] {
  if (!hasTable(db, "pick_run")) return [];
  return (db.prepare(
    `SELECT id, created_at, as_of, method, rule_version, n_sectors, n_stocks, summary
       FROM pick_run WHERE method = ? ORDER BY id DESC LIMIT ?`
  ).all(PICK_METHOD, limit) as Array<Record<string, unknown>>).map(r => ({
    id: Number(r.id), createdAt: String(r.created_at), asOf: String(r.as_of), method: String(r.method),
    ruleVersion: String(r.rule_version), nSectors: Number(r.n_sectors), nStocks: Number(r.n_stocks),
    summary: (r.summary as string | null) ?? null,
  }));
}

export function readPickRun(db: Db, id: number): (PickRunRow & { result: PickResult }) | null {
  if (!hasTable(db, "pick_run")) return null;
  const r = db.prepare(`SELECT * FROM pick_run WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!r || r.method !== PICK_METHOD) return null;   // 多思路快照（method = arena）不走这里
  let result: PickResult;
  try { result = JSON.parse(String(r.result_json)) as PickResult; } catch { return null; }
  return {
    id: Number(r.id), createdAt: String(r.created_at), asOf: String(r.as_of), method: String(r.method),
    ruleVersion: String(r.rule_version), nSectors: Number(r.n_sectors), nStocks: Number(r.n_stocks),
    summary: (r.summary as string | null) ?? null, result,
  };
}

/**
 * 选出之后的表现：每只票从 asOf 收盘到库里最新收盘（后复权），以及同区间全市场等权。
 * 历史列表里"当时选的票后来怎么样了"靠它 —— 这是对这套方法最直接的实盘检验。
 */
export function performanceSince(db: Db, asOf: string, codes: readonly string[]):
  { latest: string | null; market: number | null; byCode: Map<string, number> } {
  const days = recentTradingDays(db);
  const latest = days.length > 0 ? days[days.length - 1] : null;
  const byCode = new Map<string, number>();
  if (!latest || latest <= asOf) return { latest, market: null, byCode };
  const ret = (c0: number, f0: number, c1: number, f1: number) => {
    const g = f1 === 1 && f0 !== 1 ? f0 : f1;   // 复权自愈，同 marketReturn
    return ((c1 * g) / (c0 * f0) - 1) * 100;
  };
  const rows = db.prepare(
    `SELECT a.code, a.c c0, COALESCE(a.adj_factor, 1.0) f0, b.c c1, COALESCE(b.adj_factor, 1.0) f1
       FROM kline_daily a JOIN kline_daily b ON b.code = a.code AND b.date = ?
      WHERE a.date = ? AND a.c > 0 AND b.c > 0`
  ).all(latest, asOf) as Array<{ code: string; c0: number; f0: number; c1: number; f1: number }>;
  const want = new Set(codes);
  let s = 0, n = 0;
  for (const r of rows) {
    const x = ret(r.c0, r.f0, r.c1, r.f1);
    if (!Number.isFinite(x) || Math.abs(x) > OUTLIER_PCT) continue;
    s += x; n++;
    if (want.has(r.code)) byCode.set(r.code, x);
  }
  return { latest, market: n > 0 ? s / n : null, byCode };
}
