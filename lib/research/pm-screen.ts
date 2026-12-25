/**
 * 14:30 盘中选股擂台：`pnpm pm:screen [--cost=0.15] [--top=10]`；守护进程收盘后也自动跑，写进每日研究报告。
 *
 * 为什么（2026-12-25）：日线选股擂台（pick:arena）11 个思路全部跑不赢大盘；全系统唯一真实的优势
 * 是隔夜跳空（edge:attr ④：现行推荐「基准日收盘 → 次日开盘」超额 +0.77%，t 13），
 * 但推荐收盘后才出，次日才能买，钱在隔夜已经兑现了。
 * 用户每天 14:30 下单 —— 那就在 14:30 用盘中快照选、14:30 买，正好把隔夜拿在手里。
 *
 * 口径（所有思路一样）：
 *   选：当天 14:30 的全市场快照（该时点前 10 分钟内最后一笔），加上开盘以来的快照路径
 *   可选范围：非 ST、此前日线满 120 根、前 20 日均成交额 ≥ 3000 万、现价 ≥ 2 元、
 *            14:30 没有贴着涨停（买不进）也没有贴着跌停
 *   买：当天 14:30 那个价；卖：主口径次日 10:40（事先定死），参考次日 14:30、T+3 14:30
 *   收益：扣双边成本，减同一买卖窗口可选范围等权
 *   过线 = 主口径全段 t ≥ Bonferroni 门槛（按思路个数）且前后两段都为正；对照组不参与
 *
 * 快照只有开始全市场采集以来的几个月（远比日线短），没法像日线擂台那样切训练 / 验证段，
 * 只能对半切看稳定性。天数 < 60 时只看方向。
 *
 * 只读，不写库。
 */
import type { Db } from "@/lib/db";
import { boardOf } from "@/lib/data/sources/eastmoney";
import { limitBand } from "@/lib/backtest/constraints";
import { addDays, shanghaiTs } from "@/lib/data/clock";
import { halvesStat, type DayObs, type HalvesStat } from "@/lib/stats/clustered";
import { legReturn, type Slot } from "@/lib/research/intraday-entry";
import { bonferroniT, cell, padW, stChecker, UNIVERSE } from "@/lib/research/pick-arena";

export const PM_LOOKBACK_MIN = 10;
/** 坏点：单笔收益绝对值超过这个当数据错 */
const OUTLIER_PCT = 100;
/** 天数少于这个只看方向 */
const THIN_DAYS = 60;

/** 一只票在某天 14:30 打分要用的输入 */
export interface PmFeat {
  code: string;
  /** 14:30 涨幅（%） */
  pct: number;
  /** 该票涨跌停幅度（%）：主板 10、创业板 / 科创板 20 … */
  limitPct: number;
  /** 14:30 价 / 开盘以来快照最高价（≤ 1） */
  nearHigh: number | null;
  /** 14:00 → 14:30 涨幅（%） */
  lateMom: number | null;
  /** 开盘（09:40 前最后一笔）→ 14:30 涨幅（%） */
  dayMom: number | null;
  /** 14:30 累计换手 / 前 5 个快照日的全天换手均值 */
  vr: number | null;
}

export interface PmIdea {
  id: string;
  name: string;
  why: string;
  score: (f: PmFeat) => number | null;
  control?: boolean;
}

const below = (f: PmFeat, k: number) => f.pct < f.limitPct * k;

export const PM_IDEAS: readonly PmIdea[] = [
  { id: "strong", name: "当天强势未封", why: "14:30 涨 3% 以上、离涨停还有一成，按涨幅排", score: f =>
      (f.pct >= 3 && below(f, 0.9) ? f.pct : null) },
  { id: "atHigh", name: "收在日内高点", why: "涨 2% 以上、未逼近涨停，14:30 价离日内最高最近", score: f =>
      (f.pct >= 2 && below(f, 0.9) && f.nearHigh !== null ? f.nearHigh : null) },
  { id: "lateUp", name: "尾盘拉升", why: "当天红盘、未逼近涨停，14:00 → 14:30 涨得最多", score: f =>
      (f.pct > 0 && below(f, 0.9) && f.lateMom !== null ? f.lateMom : null) },
  { id: "volUp", name: "放量上涨", why: "涨 2% 以上、未逼近涨停，14:30 累计换手相对前 5 日最大", score: f =>
      (f.pct >= 2 && below(f, 0.9) && f.vr !== null ? f.vr : null) },
  { id: "trendDay", name: "日内单边上行", why: "14:30 价贴着日内最高（≥ 99%）、未逼近涨停，开盘以来涨得最多", score: f =>
      (f.nearHigh !== null && f.nearHigh >= 0.99 && below(f, 0.9) && f.dayMom !== null ? f.dayMom : null) },
  { id: "weak", name: "当天弱势（反向）", why: "14:30 跌得最多、未贴跌停 —— 赌隔夜反弹", score: f =>
      (f.pct > -f.limitPct * 0.9 ? -f.pct : null) },
  { id: "nearLimit", name: "逼近涨停（对照）", why: "涨幅已到涨停的 90%~98%（再高就买不进）—— 现行追强的盘中版", score: f =>
      (!below(f, 0.9) ? f.pct : null), control: true },
];

export interface PmPlan { id: string; label: string; sell: readonly [number, Slot] }
export const PM_PLANS: readonly PmPlan[] = [
  { id: "P1", label: "次日 10:40 卖", sell: [1, "am"] },
  { id: "P2", label: "次日 14:30 卖", sell: [1, "pm"] },
  { id: "P3", label: "T+3 14:30 卖", sell: [3, "pm"] },
];
/** 主口径（事先定死）：次日 10:40 卖 —— 拿住隔夜，次日上午就走 */
export const PM_MAIN = "P1";

export interface PmOpts { cost?: number; top?: number; ideas?: readonly PmIdea[]; minAmt20?: number }

function hasTable(db: Db, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}
function hasCol(db: Db, table: string, col: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === col);
}
function minus(hm: string, m: number): string {
  const [h, mm] = hm.split(":").map(Number);
  const t = h * 60 + mm - m;
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

interface SnapQ { price: number; pct: number | null; turnover: number | null }

export function runPmScreen(db: Db, out: (line: string) => void, opts: PmOpts = {}): void {
  const t0 = Date.now();
  const COST = opts.cost ?? 0.15;
  const TOP = opts.top ?? 10;
  const ideas = opts.ideas ?? PM_IDEAS;
  const MIN_AMT = opts.minAmt20 ?? UNIVERSE.minAmt20;
  out(`── 14:30 盘中选股擂台：${ideas.length} 个思路，14:30 选、14:30 买 ──`);
  if (!hasTable(db, "quote_snapshot")) { out("  缺 quote_snapshot 表"); return; }

  // 交易日：日线覆盖过半的日子；今天日线未入库但有快照的也接上（只能当买入日，卖出还没发生）
  const dayCounts = db.prepare(`SELECT date, COUNT(*) n FROM kline_daily GROUP BY date ORDER BY date`)
    .all() as Array<{ date: string; n: number }>;
  const maxN = dayCounts.reduce((m, r) => Math.max(m, r.n), 0);
  const days = dayCounts.filter(r => r.n >= maxN / 2).map(r => r.date);
  const probe = db.prepare(`SELECT 1 FROM quote_snapshot WHERE ts >= ? AND ts < ? LIMIT 1`);
  const has = (d: string) => probe.get(`${d} 09:00`, `${d} 15:30`) !== undefined;
  const today = shanghaiTs().slice(0, 10);
  if ((days.length === 0 || today > days[days.length - 1]) && has(today)) days.push(today);
  const first = (db.prepare(`SELECT MIN(ts) m FROM quote_snapshot`).get() as { m: string | null }).m;
  if (first === null) { out("  还没有盘中快照"); return; }
  const snapDays = days.filter(d => d >= first.slice(0, 10) && has(d));
  if (snapDays.length === 0) { out("  盘中快照与日线交易日对不上"); return; }
  const dayIdx = new Map(days.map((d, i) => [d, i]));

  // ── 快照 ──
  const qtsCol = hasCol(db, "quote_snapshot", "quote_ts") ? "quote_ts" : "NULL AS quote_ts";
  const readSlot = db.prepare(
    `SELECT code, price, pct, turnover, ${qtsCol}, MAX(ts) AS ts FROM quote_snapshot
      WHERE ts >= ? AND ts <= ? GROUP BY code`
  );
  const slot = (d: string, hm: string, lb: number): Map<string, SnapQ> => {
    const compact = d.replace(/-/g, "");
    const m = new Map<string, SnapQ>();
    for (const r of readSlot.all(`${d} ${minus(hm, lb)}:00`, `${d} ${hm}:59.999`) as Array<{
      code: string; price: number | null; pct: number | null; turnover: number | null; quote_ts: string | null;
    }>) {
      if (!(r.price !== null && r.price > 0)) continue;
      // 停牌票的报价时间停在旧日子：不是这天的价
      if (r.quote_ts && !r.quote_ts.startsWith(compact)) continue;
      m.set(r.code, { price: r.price, pct: r.pct, turnover: r.turnover });
    }
    return m;
  };
  const readHigh = db.prepare(
    `SELECT code, MAX(price) hi FROM quote_snapshot
      WHERE ts >= ? AND ts <= ? AND price > 0 ${qtsCol === "quote_ts" ? "AND (quote_ts IS NULL OR quote_ts LIKE ?)" : "AND ? IS NOT NULL"}
      GROUP BY code`
  );

  // 卖出要用到的日子：快照日往后 3 个交易日
  const needDays = new Set<string>();
  for (const d of snapDays) {
    const di = dayIdx.get(d)!;
    for (let k = 0; k <= 3; k++) { const x = days[di + k]; if (x && has(x)) needDays.add(x); }
  }
  const pm = new Map<string, Map<string, SnapQ>>();
  const am = new Map<string, Map<string, SnapQ>>();
  const fin = new Map<string, Map<string, SnapQ>>();
  for (const d of [...needDays].sort()) {
    pm.set(d, slot(d, "14:30", PM_LOOKBACK_MIN));
    am.set(d, slot(d, "10:40", PM_LOOKBACK_MIN));
    fin.set(d, slot(d, "15:05", 15));
  }

  // ── 日线：可选范围（前 20 日成交额、上市根数）与复权倍数 ──
  const isSt = stChecker(db);
  const kFrom = addDays(snapDays[0], -Math.ceil(UNIVERSE.minBars * 1.6) - 30);
  const bars = new Map<string, Array<{ date: string; amt: number | null }>>();
  const fMap = new Map<string, number>();
  for (const r of db.prepare(`SELECT code, date, c, vol, adj_factor f FROM kline_daily WHERE date >= ? ORDER BY code, date`)
    .iterate(kFrom) as Iterable<{ code: string; date: string; c: number | null; vol: number | null; f: number | null }>) {
    let a = bars.get(r.code);
    if (!a) { a = []; bars.set(r.code, a); }
    a.push({ date: r.date, amt: r.c !== null && r.vol !== null && r.c > 0 && r.vol >= 0 ? r.c * r.vol : null });
    if (r.f !== null) fMap.set(`${r.code}|${r.date}`, r.f);
  }
  // 「上市满 120 根」要看全部历史，不只窗口内：窗口起点之前已有日线的票，窗口内根数不够也算满
  const firstBar = new Map<string, string>();
  for (const r of db.prepare(`SELECT code, MIN(date) d FROM kline_daily GROUP BY code`).all() as Array<{ code: string; d: string }>) firstBar.set(r.code, r.d);
  /** d 之前的日线根数（窗口内）；二分 */
  const before = (code: string, d: string): number => {
    const a = bars.get(code);
    if (!a) return 0;
    let lo = 0, hi = a.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid].date < d) lo = mid + 1; else hi = mid; }
    return lo;
  };

  // 前 5 个快照日的全天换手（量比的分母）
  const finTurn = (code: string, d: string): number | null => {
    const i = snapDays.indexOf(d);
    const xs: number[] = [];
    for (let k = i - 1; k >= 0 && xs.length < 5; k--) {
      const t = fin.get(snapDays[k])?.get(code)?.turnover;
      if (t !== null && t !== undefined && t > 0) xs.push(t);
    }
    return xs.length >= 3 ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
  };

  type Row = { score: number; ret: Array<number | null> };
  const picks = ideas.map(() => new Map<string, Row[]>());
  const bench = PM_PLANS.map(() => new Map<string, { s: number; n: number }>());
  let universe = 0, blocked = 0;

  for (const d of snapDays) {
    const di = dayIdx.get(d)!;
    const q = pm.get(d);
    if (!q || q.size === 0) continue;
    const q940 = slot(d, "09:40", PM_LOOKBACK_MIN);
    const q1400 = slot(d, "14:00", PM_LOOKBACK_MIN);
    const highs = new Map(
      (readHigh.all(`${d} 09:30:00`, `${d} 14:30:59.999`, `${d.replace(/-/g, "")}%`) as Array<{ code: string; hi: number }>)
        .map(r => [r.code, r.hi])
    );
    for (const [code, b] of q) {
      if (b.pct === null || !(b.price >= UNIVERSE.minPrice) || isSt(code, d)) continue;
      const lim = limitBand(boardOf(code), false) * 100;
      if (b.pct >= lim * 0.98) { blocked++; continue; }
      if (b.pct <= -lim * 0.98) continue;
      const n = before(code, d);
      if (n < 20) continue;
      // 窗口起点之前已有日线的票，窗口内根数不够也算满
      if (n < UNIVERSE.minBars && !((firstBar.get(code) ?? d) < kFrom)) continue;
      const w = bars.get(code)!.slice(n - 20, n);
      if (w.some(x => x.amt === null)) continue;
      if (!(w.reduce((s, x) => s + x.amt!, 0) / 20 >= MIN_AMT)) continue;
      universe++;

      const bq = { price: b.price, pct: b.pct, f: fMap.get(`${code}|${d}`) ?? null };
      const ret = PM_PLANS.map((p, pi) => {
        const sd = days[di + p.sell[0]];
        const s = sd === undefined ? undefined : (p.sell[1] === "am" ? am : pm).get(sd)?.get(code);
        if (!s) return null;
        const x = legReturn(bq, { price: s.price, pct: s.pct, f: fMap.get(`${code}|${sd}`) ?? null });
        if (!Number.isFinite(x) || Math.abs(x) > OUTLIER_PCT) return null;
        const acc = bench[pi].get(d) ?? { s: 0, n: 0 };
        acc.s += x; acc.n++; bench[pi].set(d, acc);
        return x;
      });

      const hi = highs.get(code);
      const o = q940.get(code)?.price, p14 = q1400.get(code)?.price;
      const base = finTurn(code, d);
      const f: PmFeat = {
        code, pct: b.pct, limitPct: lim,
        nearHigh: hi && hi > 0 ? Math.min(1, b.price / hi) : null,
        lateMom: p14 && p14 > 0 ? (b.price / p14 - 1) * 100 : null,
        dayMom: o && o > 0 ? (b.price / o - 1) * 100 : null,
        vr: base !== null && b.turnover !== null ? b.turnover / base : null,
      };
      ideas.forEach((idea, ii) => {
        const s = idea.score(f);
        if (s === null || !Number.isFinite(s)) return;
        const a = picks[ii].get(d) ?? [];
        a.push({ score: s, ret }); picks[ii].set(d, a);
      });
    }
  }

  const obsOf = (ii: number, pi: number): DayObs[] => {
    const obs: DayObs[] = [];
    for (const [d, rows] of picks[ii]) {
      const m = bench[pi].get(d);
      if (!m || m.n === 0) continue;
      const top = rows.slice().sort((a, b) => b.score - a.score).slice(0, TOP);
      for (const r of top) { const x = r.ret[pi]; if (x !== null) obs.push({ day: d, ret: x - COST - m.s / m.n }); }
    }
    return obs;
  };

  const candidates = ideas.filter(i => !i.control).length;
  const tCrit = bonferroniT(candidates);
  const mainPi = PM_PLANS.findIndex(p => p.id === PM_MAIN);
  out(`  盘中快照 ${snapDays.length} 个交易日（${snapDays[0]} ~ ${snapDays[snapDays.length - 1]}，耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s）`);
  out(`  可选范围：非 ST、日线满 ${UNIVERSE.minBars} 根、前 20 日均成交额 ≥ ${MIN_AMT / 1e4} 万、现价 ≥ ${UNIVERSE.minPrice} 元，` +
    `14:30 未贴涨跌停（共 ${universe} 个票日；贴涨停买不进 ${blocked} 个）；每个思路每天取前 ${TOP} 只`);
  out(`  买：当天 14:30 价；主口径（事先定死）：次日 10:40 卖。扣 ${COST}%，减同窗口可选范围等权。` +
    `过线 = 主口径全段 t ≥ ${tCrit.toFixed(2)}（${candidates} 个思路的 Bonferroni 门槛）且前后两段都为正；对照组不参与`);
  if (snapDays.length < THIN_DAYS) out(`  ⚠ 快照只有 ${snapDays.length} 天（< ${THIN_DAYS}），结论只看方向`);

  const rows = ideas.map((idea, ii) => ({ idea, hs: PM_PLANS.map((_, pi) => halvesStat(obsOf(ii, pi))) }));
  rows.sort((a, b) => (b.hs[mainPi].all.mean ?? -1e9) - (a.hs[mainPi].all.mean ?? -1e9));
  out(`\n  ${padW("思路", 20)}${padW("天数", 6)}${padW("次日 10:40 全段", 18)}${padW("前段", 16)}${padW("后段", 16)}` +
    `${padW("次日 14:30", 16)}${padW("T+3 14:30", 16)}判定`);
  const passed: string[] = [];
  const both = (h: HalvesStat) => h.first.mean !== null && h.first.mean > 0 && h.second.mean !== null && h.second.mean > 0;
  for (const { idea, hs } of rows) {
    const h = hs[mainPi];
    const t = h.all.t;
    const verdict = idea.control ? "对照"
      : t !== null && t >= tCrit && both(h) ? "过线"
      : t !== null && t >= 2 && both(h) ? "接近（t≥2）" : "";
    if (verdict === "过线") passed.push(idea.name);
    out(`  ${padW(idea.name, 20)}${padW(String(h.all.nDays), 6)}${padW(cell(h.all), 18)}${padW(cell(h.first), 16)}${padW(cell(h.second), 16)}` +
      `${hs.filter((_, pi) => pi !== mainPi).map(x => padW(cell(x.all), 16)).join("")}${verdict}`);
  }
  out(`\n判读：只认主口径「过线」—— 那是 14:30 选、14:30 买、次日 10:40 卖，扣成本后稳定跑赢的思路，可以做成每天 14:25 的盘中提醒上实盘检验。` +
    `「接近」先记着，看快照天数攒多后还在不在。「逼近涨停（对照）」是追强的盘中版：它若最好，说明钱确实在隔夜，但已逼近涨停的票 14:30 常常排不上队。`);
  out(`  目前过线：${passed.length ? passed.join("、") : "无"}`);
}
