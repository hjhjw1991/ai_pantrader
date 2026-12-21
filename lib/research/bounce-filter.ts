/**
 * 「反抽别追」能不能当选股排除条件：`pnpm bounce:filter [--cost=0.15]`；守护进程每天收盘后也自动跑一遍写进研究报告（lib/research/daily-report.ts）
 *
 * 在影子盘历史推荐上验证：基准日（推荐发出前最后一个收盘日）恰好是「昨天急跌、今天单日反弹 5~8%」
 * 的推荐（口径 lib/sentiment/bounce-trap.ts），之后是不是比同一天的其他推荐差；剔掉它们整体会不会更好。
 *
 * 口径：
 *   - 同一 (基准日, 代码) 只算一次（影子盘多个变体会重复推荐同一只）；
 *   - 收益按台账现行离场（D1 + 止盈 5%）重放，触发窗口 5 天，扣双边成本，未成交记 0；
 *     另报影子盘离场器（D5 + 止盈 5%）做稳健性对照；
 *   - 主检验是**同日配对差**：每个两类都有的交易日，命中组均值 − 未命中组均值，按日聚类，
 *     天然扣掉当天的大盘与情绪；判语同全系统：|t|≥2 且前后两段同向才算可信。
 * 只读，不写库。可信且方向是「命中组更差」，才值得接进选股。
 */
import type { Db } from "@/lib/db";
import {
  loadSampleBars, replayTrade, type ClosedSample, type ExitRule, type SampleBars,
} from "@/lib/ledger/policy-lab";
import { adjFactorOn, tradingDayOffset } from "@/lib/ledger/reconcile";
import { isBounceTrap } from "@/lib/sentiment/bounce-trap";
import { clusteredStat, formatHalves, formatStat, halvesStat, type DayObs } from "@/lib/stats/clustered";

const MAX_H = 5;
const WINDOW = 5;

export function runBounceFilter(db: Db, out: (line: string) => void, opts: { cost?: number } = {}): void {
  const COST = opts.cost ?? 0.15;

  // 全市场交易日：当日票数 ≥ 单日最多的一半
  const dayCounts = db.prepare(`SELECT date, COUNT(*) n FROM kline_daily GROUP BY date ORDER BY date`)
    .all() as Array<{ date: string; n: number }>;
  const maxN = dayCounts.reduce((m, r) => Math.max(m, r.n), 0);
  const days = dayCounts.filter(r => r.n >= maxN / 2).map(r => r.date);
  const dayIdx = new Map(days.map((d, i) => [d, i]));

  const three = db.prepare(
    `SELECT date, c, COALESCE(adj_factor, 1.0) f FROM kline_daily WHERE code = ? AND date IN (?, ?, ?) AND c > 0`
  );
  /** 基准日是否「反抽」形态：要求基准日、前一日、前两日三根都在（停牌的不算） */
  function flagOf(code: string, base: string): boolean | null {
    const i = dayIdx.get(base);
    if (i === undefined || i < 2) return null;
    const [d0, d1, d2] = [days[i - 2], days[i - 1], base];
    const rows = three.all(code, d0, d1, d2) as Array<{ date: string; c: number; f: number }>;
    const by = new Map(rows.map(r => [r.date, r]));
    const a = by.get(d0), b = by.get(d1), c = by.get(d2);
    if (!a || !b || !c) return null;
    // 复权自愈：非 1 台阶之后的 1.0 是写坏的，顺延前值
    const fb = b.f === 1 && a.f !== 1 ? a.f : b.f;
    const fc = c.f === 1 && fb !== 1 ? fb : c.f;
    const prevPct = ((b.c * fb) / (a.c * a.f) - 1) * 100;
    const pct = ((c.c * fc) / (b.c * fb) - 1) * 100;
    return isBounceTrap(prevPct, pct);
  }

  const rows = db.prepare(
    `SELECT id, base_date, code, trigger_px FROM shadow_pred ORDER BY base_date, id`
  ).all() as Array<{ id: string; base_date: string; code: string; trigger_px: number | null }>;

  const seen = new Set<string>();
  const samples: ClosedSample[] = [];
  const flags = new Map<string, boolean>();
  let unknown = 0;
  for (const r of rows) {
    if (r.trigger_px == null) continue;
    const key = `${r.base_date}|${r.code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const end = tradingDayOffset(db, r.base_date, MAX_H);
    if (end == null) continue;
    const flag = flagOf(r.code, r.base_date);
    if (flag === null) { unknown++; continue; }
    flags.set(r.id, flag);
    samples.push({
      predId: r.id, code: r.code, action: "买入", horizon: MAX_H, base: r.base_date,
      entryPx: null, entryDate: null, holdFrom: null, horizonEnd: end,
      triggerPxAdj: r.trigger_px * adjFactorOn(db, r.code, r.base_date),
    });
  }
  const all = loadSampleBars(db, samples);
  const nFlag = all.filter(s => flags.get(s.sample.predId)).length;
  out(
    `── 反抽别追 × 影子盘推荐 ──\n  影子盘 ${rows.length} 条 → 去重 (基准日, 代码) 后可重放 ${all.length} 条` +
    `（基准日缺行情 ${unknown} 条未计）；其中基准日是反抽形态 ${nFlag} 条（${(nFlag / Math.max(all.length, 1) * 100).toFixed(1)}%）。成本 ${COST}%`
  );

  function ret(sb: SampleBars, exit: ExitRule): number | null {
    const r = replayTrade(sb, { discountPct: null, windowDays: WINDOW }, exit);
    if (!r) return null;
    return r.triggered ? r.pct - COST : 0;
  }

  function section(label: string, exit: ExitRule): void {
    const hit: DayObs[] = [], miss: DayObs[] = [];
    for (const sb of all) {
      const x = ret(sb, exit);
      if (x === null) continue;
      (flags.get(sb.sample.predId) ? hit : miss).push({ day: sb.sample.base, ret: x });
    }
    out(`\n[${label}]`);
    out(`  命中（反抽）：${formatStat(clusteredStat(hit))}`);
    out(`  未命中：      ${formatStat(clusteredStat(miss))}`);

    // 同日配对差：命中组均值 − 未命中组均值
    const mean = (xs: DayObs[]) => {
      const m = new Map<string, { s: number; n: number }>();
      for (const o of xs) { const a = m.get(o.day) ?? { s: 0, n: 0 }; a.s += o.ret; a.n++; m.set(o.day, a); }
      return m;
    };
    const mh = mean(hit), mm = mean(miss);
    const diff: DayObs[] = [];
    for (const [d, h] of mh) {
      const u = mm.get(d);
      if (u) diff.push({ day: d, ret: h.s / h.n - u.s / u.n });
    }
    out(`  同日配对差（命中 − 未命中，负 = 反抽票更差）：\n    ${formatHalves(halvesStat(diff)).replace(/\n/g, "\n    ")}`);

    // 剔除效果：每个推荐日，剔除后等权均值 − 不剔除等权均值（当天全被剔 = 空仓，记 0）
    const allByDay = mean([...hit, ...miss]);
    const gain: DayObs[] = [];
    for (const [d, a] of allByDay) {
      const u = mm.get(d);
      gain.push({ day: d, ret: (u ? u.s / u.n : 0) - a.s / a.n });
    }
    out(`  剔除后每日组合收益变化（正 = 剔除有益）：\n    ${formatHalves(halvesStat(gain)).replace(/\n/g, "\n    ")}`);
  }

  section("台账现行离场 D1 + 止盈 5%", { takeProfitPct: 5, stopPct: null, trailPct: null, maxHoldDays: 1 });
  section("影子盘离场器 D5 + 止盈 5%（稳健性对照）", { takeProfitPct: 5, stopPct: null, trailPct: null, maxHoldDays: 5 });
  out(
    "\n判读：主看「同日配对差」。台账口径下 |t|≥2 且两段同向为负，且「剔除后变化」为正，才接进选股；" +
    "否则不动。命中样本很少时（<100 条）结论只作参考。"
  );
}
