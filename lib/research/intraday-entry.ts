/**
 * 按「10:40 / 14:30」两个时点买卖，重算影子盘推荐：`pnpm intraday:entry [--cost=0.15]`；
 * 守护进程收盘后也自动跑，写进每日研究报告。
 *
 * 为什么：edge:attr ④（2026-12-23 夜间报告）显示推荐的超额几乎全在隔夜跳空里，
 * 次日开盘买进去之后全部为负。用户实际只在 10:40 和 14:30 下单，开盘价不是他的成交价。
 * 这里换成他真能拿到的价：全市场盘中快照（quote_snapshot，每 5 分钟左右一轮）里
 * 该时点前 10 分钟内最后一笔。
 *
 * 方案（T+1 限制：当天买的最早次日卖）：
 *   A 当天 14:30 买 → 次日 10:40 卖    ┐ 需要 14:30 就出信号：现行推荐收盘后才出，
 *   B 当天 14:30 买 → 次日 14:30 卖    │ 这几行只回答「如果能在 14:30 选出来，值不值得做」
 *   C 当天 14:30 买 → T+3 14:30 卖     ┘
 *   D 次日 10:40 买 → T+2 10:40 卖
 *   E 次日 10:40 买 → T+3 14:30 卖
 *   F 次日 14:30 买 → T+2 14:30 卖
 *   G 次日 14:30 买 → T+4 14:30 卖
 *
 * 买入时已经在涨停价附近（涨幅 ≥ 板块限制的 98%）算「买不进」，单独计数、不进收益。
 * 超额 = 减同一买卖窗口的全市场等权（不扣成本）；推荐那边扣双边成本。
 *
 * 快照从守护进程开始全市场采集那天才有，历史比日线短得多：样本少时只看方向，
 * 判语同全系统（lib/stats/clustered.ts）：按日聚类 |t|≥2 且前后两段同号 = 可信，|t|≥3 = 强。
 *
 * 只读，不写库。
 */
import type { Db } from "@/lib/db";
import { boardOf } from "@/lib/data/sources/eastmoney";
import { limitBand } from "@/lib/backtest/constraints";
import { shanghaiTs } from "@/lib/data/clock";
import { formatHalves, halvesStat, type DayObs, type HalvesStat } from "@/lib/stats/clustered";
import { verdictOf } from "@/lib/research/edge-attribution";

export type Slot = "am" | "pm";
export const SLOT_TIME: Record<Slot, string> = { am: "10:40", pm: "14:30" };
/** 取时点前多少分钟内的最后一笔快照（一轮全市场约 5 分钟一采） */
export const LOOKBACK_MIN = 10;
/** 等权基准里剔除的坏点 */
const OUTLIER_PCT = 100;
/** 分桶最少条数 */
const MIN_ROWS = 20;

export interface Plan {
  id: string;
  label: string;
  /** [相对基准日的交易日偏移, 时点] */
  buy: readonly [number, Slot];
  sell: readonly [number, Slot];
  /** 需要在基准日盘中就出信号（现行推荐做不到） */
  peek: boolean;
}

export const PLANS: readonly Plan[] = [
  { id: "A", label: "当天 14:30 买 → 次日 10:40 卖", buy: [0, "pm"], sell: [1, "am"], peek: true },
  { id: "B", label: "当天 14:30 买 → 次日 14:30 卖", buy: [0, "pm"], sell: [1, "pm"], peek: true },
  { id: "C", label: "当天 14:30 买 → T+3 14:30 卖", buy: [0, "pm"], sell: [3, "pm"], peek: true },
  { id: "D", label: "次日 10:40 买 → T+2 10:40 卖", buy: [1, "am"], sell: [2, "am"], peek: false },
  { id: "E", label: "次日 10:40 买 → T+3 14:30 卖", buy: [1, "am"], sell: [3, "pm"], peek: false },
  { id: "F", label: "次日 14:30 买 → T+2 14:30 卖", buy: [1, "pm"], sell: [2, "pm"], peek: false },
  { id: "G", label: "次日 14:30 买 → T+4 14:30 卖", buy: [1, "pm"], sell: [4, "pm"], peek: false },
];

export interface Quote {
  price: number;
  /** 当时涨幅，百分数；未知为 null */
  pct: number | null;
  /** 当天复权倍数（kline_daily.adj_factor），未知为 null */
  f: number | null;
}
export type QuoteAt = (offset: number, slot: Slot) => Quote | undefined;
export type PlanResult = { kind: "ok"; ret: number } | { kind: "limit" } | null;

/** 买入时点是否已在涨停价附近（买不进） */
export function atLimitUp(code: string, pct: number | null): boolean {
  if (pct === null) return false;
  return pct >= limitBand(boardOf(code), false) * 100 * 0.98;
}

/** 两个时点间的收益（%）。复权倍数两头都有才换算，否则按 1（除权日以外两者相等） */
export function legReturn(b: Quote, s: Quote): number {
  const ratio = b.f !== null && s.f !== null && b.f > 0 && s.f > 0 ? s.f / b.f : 1;
  return (s.price * ratio / b.price - 1) * 100;
}

/** 一条推荐按某方案的收益（未扣成本、未减市场）。缺价 = null；买入时已涨停 = limit */
export function planReturn(code: string, at: QuoteAt, plan: Plan): PlanResult {
  const b = at(plan.buy[0], plan.buy[1]);
  const s = at(plan.sell[0], plan.sell[1]);
  if (!b || !s || !(b.price > 0) || !(s.price > 0)) return null;
  if (atLimitUp(code, b.pct)) return { kind: "limit" };
  const ret = legReturn(b, s);
  return Number.isFinite(ret) && Math.abs(ret) <= OUTLIER_PCT ? { kind: "ok", ret } : null;
}

function hasTable(db: Db, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}
function hasCol(db: Db, table: string, col: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === col);
}

/** "10:40" 往前推 m 分钟 */
function minus(hm: string, m: number): string {
  const [h, mm] = hm.split(":").map(Number);
  const t = h * 60 + mm - m;
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

const fmtPct = (x: number | null): string => (x === null ? "—" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}%`);

interface Pick { day: string; code: string; variant: string }

export function runIntradayEntry(db: Db, out: (line: string) => void, opts: { cost?: number } = {}): void {
  const COST = opts.cost ?? 0.15;
  out(`── 按 10:40 / 14:30 买卖重算影子盘推荐 ──`);
  if (!hasTable(db, "shadow_pred") || !hasTable(db, "quote_snapshot")) { out("  缺 shadow_pred 或 quote_snapshot 表"); return; }

  // 交易日序列：日线覆盖过半的日子；今天日线还没入库但有快照的，也接上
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

  // 各交易日两个时点的全市场报价
  const qtsCol = hasCol(db, "quote_snapshot", "quote_ts") ? "quote_ts" : "NULL AS quote_ts";
  const readSlot = db.prepare(
    `SELECT code, price, pct, ${qtsCol}, MAX(ts) AS ts FROM quote_snapshot
      WHERE ts >= ? AND ts <= ? GROUP BY code`
  );
  const quotes = new Map<string, Map<string, { price: number; pct: number | null }>>();
  for (const d of snapDays) {
    const compact = d.replace(/-/g, "");
    for (const slot of ["am", "pm"] as const) {
      const hm = SLOT_TIME[slot];
      const rows = readSlot.all(`${d} ${minus(hm, LOOKBACK_MIN)}:00`, `${d} ${hm}:59.999`) as Array<{
        code: string; price: number | null; pct: number | null; quote_ts: string | null;
      }>;
      const m = new Map<string, { price: number; pct: number | null }>();
      for (const r of rows) {
        if (!(r.price !== null && r.price > 0)) continue;
        // 停牌票的报价时间停在旧日子：不是这天的价
        if (r.quote_ts && !r.quote_ts.startsWith(compact)) continue;
        m.set(r.code, { price: r.price, pct: r.pct });
      }
      if (m.size > 0) quotes.set(`${d}|${slot}`, m);
    }
  }

  // 复权倍数：只在买卖跨过除权日时有用
  const fMap = new Map<string, number>();
  for (const r of db.prepare(
    `SELECT code, date, adj_factor f FROM kline_daily WHERE date >= ? AND adj_factor IS NOT NULL`
  ).iterate(snapDays[0]) as Iterable<{ code: string; date: string; f: number }>) fMap.set(`${r.code}|${r.date}`, r.f);

  const atFor = (code: string, base: string): QuoteAt => {
    const di = dayIdx.get(base);
    return (off, slot) => {
      if (di === undefined) return undefined;
      const d = days[di + off];
      if (d === undefined) return undefined;
      const q = quotes.get(`${d}|${slot}`)?.get(code);
      return q ? { price: q.price, pct: q.pct, f: fMap.get(`${code}|${d}`) ?? null } : undefined;
    };
  };

  // 全市场等权基准：每个基准日 × 每个方案
  const bench = new Map<string, number>();
  for (const base of snapDays) {
    const di = dayIdx.get(base)!;
    for (const p of PLANS) {
      const bd = days[di + p.buy[0]], sd = days[di + p.sell[0]];
      const bq = bd && quotes.get(`${bd}|${p.buy[1]}`), sq = sd && quotes.get(`${sd}|${p.sell[1]}`);
      if (!bq || !sq) continue;
      let sum = 0, n = 0;
      for (const [code, b] of bq) {
        const s = sq.get(code);
        if (!s) continue;
        const x = legReturn(
          { ...b, f: fMap.get(`${code}|${bd}`) ?? null },
          { ...s, f: fMap.get(`${code}|${sd}`) ?? null },
        );
        if (Number.isFinite(x) && Math.abs(x) <= OUTLIER_PCT) { sum += x; n++; }
      }
      if (n > 0) bench.set(`${base}|${p.id}`, sum / n);
    }
  }

  // 推荐：基准日有快照的。变体矩阵不去重（每个变体是一套组合），其余按 (基准日, 代码) 去重
  const snapSet = new Set(snapDays);
  const all = (db.prepare(`SELECT base_date day, code, variant_id variant FROM shadow_pred ORDER BY base_date, id`)
    .all() as Pick[]).filter(p => snapSet.has(p.day));
  const variantNames = new Map(
    (hasTable(db, "shadow_variant") ? db.prepare(`SELECT id, name FROM shadow_variant`).all() as Array<{ id: string; name: string }> : [])
      .map(v => [v.id, v.name])
  );
  const seen = new Set<string>();
  const uniq = all.filter(p => { const k = `${p.day}|${p.code}`; if (seen.has(k)) return false; seen.add(k); return true; });

  // 基准日涨幅（日线收盘口径，同 edge:attr ④ 的分组）；今天日线未入库时未知
  const pxStmt = db.prepare(`SELECT c, COALESCE(adj_factor, 1.0) f FROM kline_daily WHERE code = ? AND date = ?`);
  const basePct = new Map<string, number | null>();
  for (const p of uniq) {
    const di = dayIdx.get(p.day)!;
    const prev = days[di - 1];
    const a = prev ? pxStmt.get(p.code, prev) as { c: number; f: number } | undefined : undefined;
    const b = pxStmt.get(p.code, p.day) as { c: number; f: number } | undefined;
    basePct.set(`${p.day}|${p.code}`, a && b && a.c > 0 && b.c > 0 ? ((b.c * b.f) / (a.c * a.f) - 1) * 100 : null);
  }

  /** 一组推荐按某方案的超额观测（扣成本、减市场），以及买不进的条数 */
  const resultCache = new Map<string, PlanResult>();
  function excessOf(rows: readonly Pick[], p: Plan): { obs: DayObs[]; limit: number } {
    const obs: DayObs[] = [];
    let limit = 0;
    for (const r of rows) {
      const key = `${r.day}|${r.code}|${p.id}`;
      let res = resultCache.get(key);
      if (res === undefined) { res = planReturn(r.code, atFor(r.code, r.day), p); resultCache.set(key, res); }
      if (res === null) continue;
      if (res.kind === "limit") { limit++; continue; }
      const m = bench.get(`${r.day}|${p.id}`);
      if (m === undefined) continue;
      obs.push({ day: r.day, ret: res.ret - COST - m });
    }
    return { obs, limit };
  }

  out(`  盘中快照 ${snapDays.length} 个交易日（${snapDays[0]} ~ ${snapDays[snapDays.length - 1]}）；` +
    `其中有推荐的基准日 ${new Set(uniq.map(p => p.day)).size} 天，去重 ${uniq.length} 条。成本 ${COST}%（双边合计）`);
  out(`  口径：价格取该时点前 ${LOOKBACK_MIN} 分钟内最后一笔快照；买入时已在涨停价附近算买不进（单独计数）；` +
    `超额 = 扣成本后减同一窗口全市场等权`);
  out(`  标 ⚠ 的方案要在当天 14:30 就知道推荐 —— 现行推荐收盘后才出，这几行只回答「如果能在 14:30 选出来，值不值得做」`);
  if (uniq.length === 0) { out("  快照覆盖的日子里还没有影子盘推荐"); return; }

  const isLu = (p: Pick) => { const x = basePct.get(`${p.day}|${p.code}`); return x !== null && x !== undefined && x >= 9.5; };
  const notLu = (p: Pick) => { const x = basePct.get(`${p.day}|${p.code}`); return x !== null && x !== undefined && x < 9.5; };
  const summary: Array<{ p: Plan; h: HalvesStat }> = [];
  for (const p of PLANS) {
    const { obs, limit } = excessOf(uniq, p);
    out(`\n  [${p.id}] ${p.label}${p.peek ? "  ⚠ 需 14:30 出信号" : ""}`);
    if (obs.length === 0) { out(`    还没有能算的样本（买卖两头都要有快照）${limit ? `；买不进 ${limit} 条` : ""}`); continue; }
    const h = halvesStat(obs);
    summary.push({ p, h });
    out(`    可算 ${obs.length} 条，买入时已涨停买不进 ${limit} 条`);
    out(`    全部：\n      ${formatHalves(h).replace(/\n/g, "\n      ")}`);
    for (const [label, f] of [["基准日涨停", isLu], ["基准日没涨停", notLu]] as const) {
      const sub = excessOf(uniq.filter(f), p);
      if (sub.obs.length > 0) out(`    ${label}：${formatHalves(halvesStat(sub.obs)).split("\n")[0]}`);
    }
  }

  // 分桶矩阵：行 = 桶，列 = 方案；格子 = 超额 t（★ 强、· 可信）
  function matrix(title: string, rows: readonly Pick[], key: (p: Pick) => string | null, order?: readonly string[]): void {
    const groups = new Map<string, Pick[]>();
    for (const r of rows) { const k = key(r); if (k === null) continue; const g = groups.get(k) ?? []; g.push(r); groups.set(k, g); }
    if (groups.size === 0) return;
    out(`\n  · ${title}（格子 = 超额 t；★ 强，· 可信；<${MIN_ROWS} 条不算）`);
    out(`    ${"".padEnd(16)}${PLANS.map(p => p.id.padStart(15)).join("")}`);
    const keys = order ? order.filter(k => groups.has(k)) : [...groups.keys()].sort();
    for (const k of keys) {
      const cells = PLANS.map(p => {
        const { obs } = excessOf(groups.get(k)!, p);
        if (obs.length < MIN_ROWS) return "—".padStart(15);
        const h = halvesStat(obs);
        const v = verdictOf(h);
        const t = h.all.t === null ? "—" : h.all.t.toFixed(1);
        return `${fmtPct(h.all.mean)} ${t}${v === "强" ? "★" : v === "可信" ? "·" : " "}`.padStart(15);
      });
      out(`    ${k.slice(0, 14).padEnd(16)}${cells.join("")}`);
    }
  }
  matrix("影子盘变体（不去重）", all, p => variantNames.get(p.variant) ?? p.variant);
  const PCT = ["<3%", "3~7%", "7~9.5%", "≥9.5%(涨停)"];
  matrix("基准日涨幅", uniq, p => {
    const x = basePct.get(`${p.day}|${p.code}`);
    if (x === null || x === undefined) return null;
    return x < 3 ? PCT[0] : x < 7 ? PCT[1] : x < 9.5 ? PCT[2] : PCT[3];
  }, PCT);

  const good = summary.filter(s => s.h.all.mean !== null && s.h.all.mean > 0 && verdictOf(s.h) !== "");
  out(
    `\n判读：找「全部」或某个桶里为正、且标了「可信 / 强」的方案 —— 那才是按你的时点真能拿到的钱。` +
    `⚠ 方案为正而 D~G 为负 = 优势在当天尾盘到次日，得把选股挪到 14:30 出才吃得到；` +
    `D~G 里有正 = 现行收盘后出的推荐，次日按你的时点买就行。全为负 = 这些推荐按你的习惯没有可交易的优势。` +
    `快照天数少（<60 天）时只看方向，等天数攒够再改规则。` +
    (good.length ? `\n  目前过线的方案：${good.map(s => `${s.p.id}（${fmtPct(s.h.all.mean)}，t ${s.h.all.t?.toFixed(1)}）`).join("、")}` : `\n  目前没有过线的方案。`)
  );
}
