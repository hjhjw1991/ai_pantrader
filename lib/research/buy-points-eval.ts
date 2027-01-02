/**
 * 视频三法买点（lib/signals/buy-points.ts）的历史回看：它到底赚不赚钱。
 *
 * 两部分：
 *   1. 大盘信号（恐慌 / 共振）：出现后上证 5 / 10 / 20 日涨幅，对比同期任意一天的平均。
 *      次数少（一年几次），只列出来看，不做显著性判断。
 *   2. 个股确认买点：全市场每只票按同一套口径现算，两种买法 ——
 *        a. 阳线当天尾盘就买（不等次日量，实盘能做到）；
 *        b. 次日确认"持续放量"后尾盘买（视频的完整口径）。
 *      持有 3 / 10 个交易日，减同日全市场等权基准，扣 0.15% 成本；按交易日聚类算 t。
 *      2025 年以前为训练段、之后为验证段；过线标准与擂台相同（Bonferroni，2 种买法）。
 *
 *   3. 超哥其他视频的信号（lib/signals/chaoge.ts）：
 *        冰点 N（连续第 N 天暴跌）当天收盘买，次日上证 / 全市场平均涨跌的胜率 —— 对照他自报的 50 / 70 / 90%；
 *        双杀逐次列出；个股拔葱 / 指路 / 阴买当天尾盘买、出货? 当天尾盘卖（看之后是否跑输），
 *        同样减基准、扣成本、训练 / 验证分段，过线按 4 个信号做 Bonferroni。
 *
 * 口径与擂台一致：复权日线、一字涨停 / 尾盘封板买不进、单笔 |收益| > 100% 当坏数据丢掉。
 */
import type { Db } from "@/lib/db";
import { adjustBars, type RawBar } from "@/lib/signals/reversal-replay";
import { boardOf } from "@/lib/data/sources/eastmoney";
import { clusteredStat, type DayObs } from "@/lib/stats/clustered";
import { ARENA_FROM, TEST_FROM, UNIVERSE, bonferroniT, cell, holdReturn } from "@/lib/research/pick-arena";
import type { Bar } from "@/lib/research/edge-attribution";
import {
  RESONANCE_INDICES, confirmPoints, marketPanic, midYangPct, resonance, stockPanic, stockStall, type DayBar,
} from "@/lib/signals/buy-points";
import { doubleKill, iceDays, stockChaoge, type Breadth, type ChaogeKind } from "@/lib/signals/chaoge";

const COST = 0.15;
const HOLDS = [3, 10] as const;

function toDay(b: Bar[]): DayBar[] {
  return b.map(x => ({ date: x.date, o: x.o, h: x.h, l: x.l, c: x.c, vol: x.vol ?? 0 }));
}

export function runBuyPointsEval(db: Db, out: (s: string) => void): void {
  const t0 = Date.now();
  const read = db.prepare(
    `SELECT date, o, h, l, c, vol, COALESCE(adj_factor, 1.0) f FROM kline_daily
      WHERE code = ? AND date >= ? AND c IS NOT NULL AND o IS NOT NULL AND h IS NOT NULL AND l IS NOT NULL
      ORDER BY date`
  );
  const readFrom = `${Number(ARENA_FROM.slice(0, 4)) - 1}${ARENA_FROM.slice(4)}`;
  const indices: Record<string, DayBar[]> = {};
  for (const s of RESONANCE_INDICES) indices[s] = toDay(adjustBars(read.all(s, readFrom) as RawBar[]) as Bar[]);
  const sent = db.prepare(`SELECT date, dt, up, down, flat, avg_pct FROM sentiment_daily ORDER BY date`).all() as
    Array<{ date: string; dt: number; up: number; down: number; flat: number; avg_pct: number | null }>;
  const dt = new Map(sent.map(r => [r.date, r.dt]));
  const breadth = new Map<string, Breadth>(sent.map(r => [r.date, { up: r.up, down: r.down, flat: r.flat, avgPct: r.avg_pct }]));

  // ── 1. 大盘信号 ──
  const sh = indices["sh000001"];
  if (sh.length < 100) {
    out(`上证日线只有 ${sh.length} 根，大盘信号算不了（指数日线由夜间任务采集）`);
  } else {
    const mP = marketPanic(sh, dt);
    const mR = resonance(indices);
    const pos = new Map(sh.map((b, i) => [b.date, i]));
    const fwd = (i: number, k: number) => (i + k < sh.length ? (sh[i + k].c / sh[i].c - 1) * 100 : null);
    const base = [5, 10, 20].map(k => {
      const xs: number[] = [];
      for (let i = 0; i + k < sh.length; i++) xs.push(fwd(i, k)!);
      return xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length);
    });
    const f2 = (x: number | null) => (x === null ? "  —  " : `${x >= 0 ? "+" : ""}${x.toFixed(2)}%`);
    out(`上证任意一天之后：5 日 ${f2(base[0])}  10 日 ${f2(base[1])}  20 日 ${f2(base[2])}（对照）`);
    for (const [name, pts] of [["大盘恐慌", mP], ["四指数共振", mR]] as const) {
      out(`${name}：${sh[0].date} 以来 ${pts.length} 次`);
      for (const p of pts.slice(-8)) {
        const i = pos.get(p.date)!;
        out(`  ${p.date}  之后上证 5 日 ${f2(fwd(i, 5))}  10 日 ${f2(fwd(i, 10))}  20 日 ${f2(fwd(i, 20))}   ${p.note}`);
      }
    }
  }

  // ── 1b. 超哥：冰点 N 的次日胜率、双杀 ──
  if (sh.length >= 100 && sent.length > 0) {
    const dates = sent.map(r => r.date);
    const dIdx = new Map(dates.map((d, i) => [d, i]));
    const shPos = new Map(sh.map((b, i) => [b.date, i]));
    const ice = iceDays(dates, breadth);
    out(`超哥冰点（全市场平均跌 ≥ 2% 且 ≥ 75% 个股下跌）：${dates[0]} 以来 ${ice.length} 天。当天收盘买，次日表现（他自报：N=1 50%+，N=2 70%+，N=3 90%+）`);
    for (const [label, pick] of [["N=1", (n: number) => n === 1], ["N=2", (n: number) => n === 2], ["N≥3", (n: number) => n >= 3]] as const) {
      const xs = ice.filter(s => pick(s.n ?? 0));
      let shWin = 0, shN = 0, shSum = 0, mWin = 0, mN = 0, mSum = 0;
      for (const s of xs) {
        const i = shPos.get(s.date);
        if (i !== undefined && i + 1 < sh.length) { const r = (sh[i + 1].c / sh[i].c - 1) * 100; shN++; shSum += r; if (r > 0) shWin++; }
        const j = dIdx.get(s.date);
        const nx = j !== undefined ? sent[j + 1] : undefined;
        if (nx && nx.avg_pct !== null) { mN++; mSum += nx.avg_pct; if (nx.avg_pct > 0) mWin++; }
      }
      const f = (w: number, n: number, sum: number) => (n === 0 ? "—" : `胜率 ${((w / n) * 100).toFixed(0)}%（${w}/${n}），均 ${(sum / n >= 0 ? "+" : "")}${(sum / n).toFixed(2)}%`);
      out(`  ${label}：${xs.length} 天   次日上证 ${f(shWin, shN, shSum)}   次日全市场平均 ${f(mWin, mN, mSum)}`);
    }
    const dk = doubleKill(sh, indices["sz399001"] ?? []);
    const fwd1 = (i: number, k: number) => (i + k < sh.length ? `${((sh[i + k].c / sh[i].c - 1) * 100).toFixed(2)}%` : "—");
    out(`超哥双杀（上证跌 ≥ 3% 且深成跌 ≥ 5%）：${dk.length} 次`);
    for (const s of dk.slice(-8)) { const i = shPos.get(s.date)!; out(`  ${s.date}  之后上证 1 日 ${fwd1(i, 1)}  5 日 ${fwd1(i, 5)}  20 日 ${fwd1(i, 20)}   ${s.note}`); }
  }

  // ── 2. 个股确认买点 ──
  const mLeft = [...marketPanic(sh, dt), ...resonance(indices)].map(p => p.date);
  const codes = (db.prepare(`SELECT DISTINCT code FROM kline_daily`).all() as Array<{ code: string }>).map(r => r.code)
    .filter(c => /^[03468]\d{5}$|^92\d{4}$/.test(c));

  // 同日全市场等权基准（尾盘买、持有 k 日）
  const benchS = HOLDS.map(() => new Map<string, { s: number; n: number }>());
  type Obs = { day: string; ret: number[] };
  const obsA: Obs[] = [], obsB: Obs[] = [];
  const CG_KINDS: ChaogeKind[] = ["拔葱", "指路", "阴买", "出货?"];
  const obsCg = new Map<ChaogeKind, Obs[]>(CG_KINDS.map(k => [k, []]));

  for (const code of codes) {
    const raw = read.all(code, readFrom) as RawBar[];
    if (raw.length < UNIVERSE.minBars) continue;
    const bars = adjustBars(raw) as Bar[];
    const at = (i: number) => (off: number) => (i + off < bars.length ? i + off : undefined);
    for (let i = 20; i < bars.length; i++) {
      if (bars[i].date < ARENA_FROM) continue;
      HOLDS.forEach((k, hi) => {
        const r = holdReturn(code, bars, i - 1, k, "pm", at(i - 1));
        if (r === null) return;
        const m = benchS[hi].get(bars[i].date) ?? { s: 0, n: 0 };
        m.s += r; m.n++; benchS[hi].set(bars[i].date, m);
      });
    }
    const db_ = toDay(bars);
    const left = [...mLeft, ...stockPanic(db_).map(p => p.date), ...stockStall(db_).map(p => p.date)];
    const conf = confirmPoints(db_, left, midYangPct(boardOf(code)), "个股");
    const pos = new Map(bars.map((b, i) => [b.date, i]));
    for (const s of stockChaoge(db_, boardOf(code))) {
      if (s.date < ARENA_FROM) continue;
      const i = pos.get(s.date)!;
      const r = HOLDS.map(k => holdReturn(code, bars, i - 1, k, "pm", at(i - 1)));
      if (r.every(x => x !== null)) obsCg.get(s.kind)!.push({ day: bars[i].date, ret: r as number[] });
    }
    for (const p of conf) {
      if (p.date < ARENA_FROM) continue;
      const i = pos.get(p.date)!;
      // a. 阳线当天尾盘买：买入日 = i
      const ra = HOLDS.map(k => holdReturn(code, bars, i - 1, k, "pm", at(i - 1)));
      if (ra.every(x => x !== null)) obsA.push({ day: bars[i].date, ret: ra as number[] });
      // b. 次日确认续量后尾盘买：买入日 = i+1
      if (p.state === "成立" && i + 1 < bars.length) {
        const rb = HOLDS.map(k => holdReturn(code, bars, i, k, "pm", at(i)));
        if (rb.every(x => x !== null)) obsB.push({ day: bars[i + 1].date, ret: rb as number[] });
      }
    }
  }

  const excess = (o: Obs[], hi: number, seg: "train" | "test", cost = COST): DayObs[] => o
    .filter(x => (seg === "train" ? x.day < TEST_FROM : x.day >= TEST_FROM))
    .map(x => {
      const b = benchS[hi].get(x.day);
      return b && b.n > 0 ? { day: x.day, ret: x.ret[hi] - b.s / b.n - cost } : null;
    })
    .filter((x): x is DayObs => x !== null);

  const tCrit = bonferroniT(2);
  out(`个股确认买点（超额 = 减同日全市场等权，已扣 ${COST}% 成本；过线 t ≥ ${tCrit.toFixed(2)}）`);
  for (const [name, o] of [["a. 阳线当天尾盘买", obsA], ["b. 次日续量后尾盘买", obsB]] as const) {
    out(`  ${name}：${o.length} 笔`);
    HOLDS.forEach((k, hi) => {
      const tr = clusteredStat(excess(o, hi, "train"));
      const te = clusteredStat(excess(o, hi, "test"));
      const pass = te.t !== null && te.t >= tCrit && (tr.mean ?? 0) > 0 ? "  ← 过线" : "";
      out(`    持有 ${String(k).padStart(2)} 日   训练 ${cell(tr)}（${tr.nDays} 天）   验证 ${cell(te)}（${te.nDays} 天）${pass}`);
    });
  }
  const tCg = bonferroniT(CG_KINDS.length);
  out(`超哥个股信号（当天尾盘买；出货? 看之后是否跑输，跑输显著才算有用；过线 |t| ≥ ${tCg.toFixed(2)}）`);
  for (const k of CG_KINDS) {
    const o = obsCg.get(k)!;
    out(`  ${k}：${o.length} 笔`);
    HOLDS.forEach((h, hi) => {
      const sell = k === "出货?";   // 警示信号不扣成本：扣了会把"跑输"凭空做大
      const tr = clusteredStat(excess(o, hi, "train", sell ? 0 : COST));
      const te = clusteredStat(excess(o, hi, "test", sell ? 0 : COST));
      const ok = te.t !== null && (sell ? te.t <= -tCg && (tr.mean ?? 0) < 0 : te.t >= tCg && (tr.mean ?? 0) > 0);
      out(`    持有 ${String(h).padStart(2)} 日   训练 ${cell(tr)}（${tr.nDays} 天）   验证 ${cell(te)}（${te.nDays} 天）${ok ? (sell ? "  ← 过线（确实跑输）" : "  ← 过线") : ""}`);
    });
  }
  out(`（${((Date.now() - t0) / 1000).toFixed(1)} 秒）`);
}
