/**
 * 个股超跌反包历史重放：`pnpm reversal:replay [--since=YYYY-MM-DD] [--until=YYYY-MM-DD]`
 *
 * 不必等实盘攒 20 个交易日：拿库里全市场日线，把新旧两版规则在过去每个交易日上各跑一遍，
 * 用与 signal:report 相同的判语（按日聚类 |t|≥2 且前后两段同向）比较 T+1 / T+3。
 * 日线近似的口径差别见 lib/signals/reversal-replay.ts 头注释。只读，不写库。
 */
import { loadCliEnv } from "@/lib/config";
loadCliEnv();
import { openDb } from "@/lib/db";
import { marketReturn } from "@/lib/signals/outcome";
import { adjustBars, capPerDay, replaySeries, type RawBar, type ReplayHit } from "@/lib/signals/reversal-replay";
import { clusteredStat, formatHalves, formatStat, halvesStat, type DayObs } from "@/lib/stats/clustered";

const args = process.argv.slice(2);
const since = args.find(a => a.startsWith("--since="))?.split("=")[1] ?? "0000-00-00";
const until = args.find(a => a.startsWith("--until="))?.split("=")[1] ?? "9999-99-99";
const HORIZONS = [1, 3] as const;

const db = openDb();
const t0 = Date.now();

// 全市场交易日序列：当日票数 ≥ 单日最多票数的一半（过滤只有零星几只的脏日期）
const dayCounts = db.prepare(
  `SELECT date, COUNT(*) n FROM kline_daily GROUP BY date ORDER BY date`
).all() as Array<{ date: string; n: number }>;
const maxN = dayCounts.reduce((m, r) => Math.max(m, r.n), 0);
const days = dayCounts.filter(r => r.n >= maxN / 2).map(r => r.date);
const dayIdx = new Map(days.map((d, i) => [d, i]));
const prevDay = new Map<string, string>();
for (let i = 1; i < days.length; i++) prevDay.set(days[i], days[i - 1]);

const st = new Set(
  (db.prepare(`SELECT code FROM security WHERE name LIKE '%ST%' OR name LIKE '%st%'`).all() as Array<{ code: string }>)
    .map(r => r.code)
);
const codes = (db.prepare(`SELECT DISTINCT code FROM kline_daily`).all() as Array<{ code: string }>)
  .map(r => r.code).filter(c => !st.has(c));
const readSeries = db.prepare(
  `SELECT date, o, h, l, c, vol, COALESCE(adj_factor, 1.0) f FROM kline_daily
    WHERE code = ? AND c IS NOT NULL AND o IS NOT NULL AND h IS NOT NULL AND l IS NOT NULL
    ORDER BY date`
);

interface Obs { hit: ReplayHit; ret: Record<number, number | null> }
const all: Obs[] = [];
for (const code of codes) {
  const bars = adjustBars(readSeries.all(code) as RawBar[]);
  const pos = new Map(bars.map((b, i) => [b.date, i]));
  for (const hit of replaySeries(code, bars, prevDay)) {
    if (hit.date < since || hit.date > until) continue;
    const c0 = bars[pos.get(hit.date)!].c;
    const ret: Record<number, number | null> = {};
    for (const k of HORIZONS) {
      const di = dayIdx.get(hit.date);
      const dk = di === undefined ? undefined : days[di + k];
      const j = dk === undefined ? undefined : pos.get(dk);
      ret[k] = j === undefined ? null : (bars[j].c / c0 - 1) * 100;
    }
    all.push({ hit, ret });
  }
}

const mktCache = new Map<string, number | null>();
function mkt(d: string, k: number): number | null {
  const di = dayIdx.get(d);
  const dk = di === undefined ? undefined : days[di + k];
  return dk === undefined ? null : marketReturn(db, d, dk, mktCache);
}

function report(label: string, obs: Obs[]): void {
  const nDays = new Set(obs.map(o => o.hit.date)).size;
  console.log(`\n[${label}] ${obs.length} 条 / ${nDays} 个信号日（日均 ${(obs.length / Math.max(nDays, 1)).toFixed(1)} 条）`);
  for (const k of HORIZONS) {
    const abs: DayObs[] = [], exc: DayObs[] = [];
    for (const o of obs) {
      const r = o.ret[k];
      if (r === null) continue;
      abs.push({ day: o.hit.date, ret: r });
      const m = mkt(o.hit.date, k);
      if (m !== null) exc.push({ day: o.hit.date, ret: r - m });
    }
    if (k === 1) {
      console.log(`  T+${k} 绝对：${formatStat(clusteredStat(abs))}`);
      console.log(`  T+${k} 超额：${formatStat(clusteredStat(exc))}`);
    } else {
      console.log(`  T+${k} 绝对：\n    ${formatHalves(halvesStat(abs)).replace(/\n/g, "\n    ")}`);
      console.log(`  T+${k} 超额（减同日全市场等权）：\n    ${formatHalves(halvesStat(exc)).replace(/\n/g, "\n    ")}`);
    }
  }
}

const legacy = all.filter(o => o.hit.rule === "legacy");
const fresh = all.filter(o => o.hit.rule === "new");
const capped = new Set(capPerDay(fresh.map(o => o.hit)).map(h => `${h.date}|${h.code}`));
const freshCapped = fresh.filter(o => capped.has(`${o.hit.date}|${o.hit.code}`));

const span = all.length ? `${all.reduce((a, o) => o.hit.date < a ? o.hit.date : a, "9999")} ~ ${all.reduce((a, o) => o.hit.date > a ? o.hit.date : a, "0000")}` : "无";
console.log(`── 超跌反包历史重放（日线近似）──\n  ${codes.length} 只（已剔 ST），区间 ${span}，耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
report("旧规则 legacy（昨跌≤-2%，今涨 5~8%，不看超跌、不看量）", legacy);
report("新规则 2026-12-21（全部命中）", fresh);
report("新规则 2026-12-21（每日前 8，实盘口径）", freshCapped);
console.log(
  "\n口径：信号日收盘买入的后验涨幅，不扣成本、不走止损。日线近似：盘中首次达标涨幅用收盘涨幅代替，" +
  "量比用全天量。按日聚类 = 同一天的信号先平均成一票；|t|≥2 且两段同向才算可信。"
);
db.close();
