/**
 * 选股环节归因：`pnpm edge:attr [--cost=0.15]`；守护进程收盘后也自动跑，写进每日研究报告。
 *
 * 问题：影子盘推荐整体扣成本后约等于 0（2026-12-22 生产报告）。整体为零可能是
 * 有的环节赚、有的环节亏、相互抵消。这里把一条推荐拆成三问，各自单独量：
 *
 *   ① 选得对不对 —— 基准日收盘 → T+k 收盘，减同期全市场等权（超额）。
 *      与入场、离场规则无关，只看"这些票是不是比大盘强"。
 *   ② 等回落再买值不值 —— 同一条推荐，「触发价挂单（5 天窗口，没成交记 0）」
 *      对比「次日开盘直接买」，同一天 T+6 收盘离场，扣双边成本，逐条配对相减。
 *      撮合规则取 lib/execution/fill-rules.ts（全项目唯一一份）。
 *   ③ 哪一类推荐好、哪一类差 —— 把 ① 的超额按维度分桶：变体、档位、阶段、入场类型、
 *      评分五分位、风险收益比、触发折价、基准日涨幅 / 5 日涨幅 / 距 20 日高点 / 量比。
 *
 * 判语沿用全系统口径（lib/stats/clustered.ts）：按日聚类 |t|≥2 且前后两段同号才算可信。
 * 分桶有几十个，纯碰运气也会冒出一两个"可信"，所以另标 |t|≥3 的「强」；
 * 只有「强」才值得改选股，「可信」先记着看下一份报告还在不在。
 *
 * 只读，不写库。生产库全市场一遍日线约 10 秒（与 reversal:replay 同一种读法）。
 */
import type { Db } from "@/lib/db";
import { entryFill } from "@/lib/execution/fill-rules";
import type { EntryType } from "@/lib/contracts/strategy";
import { adjustBars, type RawBar } from "@/lib/signals/reversal-replay";
import { clusteredStat, formatHalves, halvesStat, type DayObs, type HalvesStat } from "@/lib/stats/clustered";

export const FWD = [1, 3, 5] as const;
/** 分维度归因看的持有期（交易日） */
export const ATTR_K = 3;
/** 触发价挂单窗口（交易日），与台账、bounce:filter 一致 */
export const ENTRY_WINDOW = 5;
/** 入场对比的统一离场日：T+6 收盘（窗口最后一天成交也满足 T+1） */
export const ENTRY_EXIT_OFFSET = ENTRY_WINDOW + 1;
/** 等权基准里剔除的坏点（复权写坏、新股首日） */
const OUTLIER_PCT = 100;

export interface Bar { date: string; o: number; h: number; l: number; c: number; vol: number | null }

/** 基准日 i 上的形态特征（只用 i 及之前的 K 线，不偷看） */
export interface BaseFeatures {
  /** 基准日涨幅 % */
  pct: number | null;
  /** 基准日前 5 日累计涨幅 %（i-5 收盘 → i 收盘） */
  ret5: number | null;
  /** 收盘距 20 日最高价 %（≤ 0） */
  dist20: number | null;
  /** 基准日量 / 前 5 日均量 */
  volRatio: number | null;
}

export function baseFeatures(bars: readonly Bar[], i: number): BaseFeatures {
  const c = bars[i]?.c;
  const pct = i >= 1 && bars[i - 1].c > 0 && c > 0 ? (c / bars[i - 1].c - 1) * 100 : null;
  const ret5 = i >= 5 && bars[i - 5].c > 0 && c > 0 ? (c / bars[i - 5].c - 1) * 100 : null;
  let dist20: number | null = null;
  if (i >= 19 && c > 0) {
    let hi = 0;
    for (let j = i - 19; j <= i; j++) hi = Math.max(hi, bars[j].h);
    dist20 = hi > 0 ? (c / hi - 1) * 100 : null;
  }
  let volRatio: number | null = null;
  const v = bars[i]?.vol;
  if (i >= 5 && v != null && v > 0) {
    let s = 0, n = 0;
    for (let j = i - 5; j < i; j++) { const x = bars[j].vol; if (x != null && x > 0) { s += x; n++; } }
    volRatio = n === 5 ? v / (s / n) : null;
  }
  return { pct, ret5, dist20, volRatio };
}

/** 一字板：全天一个价（买不进 / 卖不出） */
const onePrice = (b: Bar): boolean => Math.abs(b.h - b.l) < 1e-9;

/**
 * ② 入场对比（百分点，已扣双边成本）。数据不够（离场日还没到）返回 null。
 *   open：T+1 开盘买；T+1 一字涨停买不进记 0
 *   trigger：T+1..T+ENTRY_WINDOW 内按 entryFill 撮合，第一次成交即买；窗口内没成交记 0
 *   两者都在 T+ENTRY_EXIT_OFFSET 收盘离场。
 */
export function entryCompare(
  bars: readonly Bar[], i: number, triggerAdj: number, type: EntryType, costPct: number,
): { open: number; trigger: number; filled: boolean } | null {
  const exit = bars[i + ENTRY_EXIT_OFFSET];
  if (!exit || !(exit.c > 0)) return null;
  const b1 = bars[i + 1];
  const openRet = onePrice(b1) && b1.o > bars[i].c ? 0 : (exit.c / b1.o - 1) * 100 - costPct;
  let trig = 0, filled = false;
  for (let j = i + 1; j <= i + ENTRY_WINDOW; j++) {
    const px = entryFill(type, bars[j], triggerAdj).px;
    if (px !== null && px > 0) { trig = (exit.c / px - 1) * 100 - costPct; filled = true; break; }
  }
  return { open: openRet, trigger: trig, filled };
}

/** 数值分桶：edges 升序，落在 [edges[k-1], edges[k]) 的标 labels[k]；null → null */
export function bucketOf(x: number | null, edges: readonly number[], labels: readonly string[]): string | null {
  if (x === null || !Number.isFinite(x)) return null;
  let k = 0;
  while (k < edges.length && x >= edges[k]) k++;
  return labels[k];
}

export type Verdict = "强" | "可信" | "";
/** |t|≥2 且两段同号 = 可信；再加 |t|≥3 = 强（几十个分桶里碰运气的门槛） */
export function verdictOf(h: HalvesStat): Verdict {
  const t = h.all.t;
  if (t === null || !h.sameSign) return "";
  if (Math.abs(t) >= 3) return "强";
  if (Math.abs(t) >= 2) return "可信";
  return "";
}

interface PredRow {
  id: string; variant_id: string; source: string; base_date: string; code: string;
  trigger_px: number | null; rr_ratio: number | null; score: number | null;
  gear: string; stage: string | null; entry_type: string | null;
}

interface Sample {
  row: PredRow;
  feat: BaseFeatures;
  /** 超额，按 FWD 下标 */
  exc: Array<number | null>;
  entry: { open: number; trigger: number; filled: boolean } | null;
  /** 触发价相对基准日收盘 %（负 = 回落才买） */
  discount: number | null;
  /** ④ 拆解：隔夜跳空超额、T+1 开盘买到 T+k 收盘的超额（按 CAPTURE_K 下标）；T+1 一字涨停 = 买不进 */
  gapExc: number | null;
  o2cExc: Array<number | null>;
  oneWordUp: boolean;
}

/** ④ 看开盘买入后持有到 T+1 / T+3 收盘 */
export const CAPTURE_K = [1, 3] as const;

/**
 * ④ 的原始收益拆解（未减市场）：基准日收盘 → T+1 开盘（隔夜跳空），T+1 开盘 → T+k 收盘。
 * 一字涨停（T+1 全天一个价、收涨）买不进，单独标出来 —— 那部分超额是看得见吃不到的。
 */
export function captureSplit(bars: readonly Bar[], i: number, at: (k: number) => number | undefined):
  { gap: number; o2c: Array<number | null>; oneWordUp: boolean } | null {
  const j1 = at(1);
  if (j1 === undefined || !(bars[i].c > 0) || !(bars[j1].o > 0)) return null;
  const b1 = bars[j1];
  const gap = (b1.o / bars[i].c - 1) * 100;
  const oneWordUp = b1.h === b1.l && b1.c > bars[i].c;
  const o2c = CAPTURE_K.map(k => {
    const j = at(k);
    return j === undefined || !(bars[j].c > 0) ? null : (bars[j].c / b1.o - 1) * 100;
  });
  return { gap, o2c, oneWordUp };
}

function hasTable(db: Db, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}
function hasCol(db: Db, table: string, col: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === col);
}

const fmtPct = (x: number | null): string => (x === null ? "—" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}%`);

/** 一行分桶结果：条数 / 天数 / 超额日均 / t / 前段 / 后段 / 判语 */
function bucketLine(label: string, h: HalvesStat): string {
  const v = verdictOf(h);
  const t = h.all.t === null ? "—" : h.all.t.toFixed(2);
  return `  ${label.padEnd(14)} n=${String(h.all.nRows).padStart(5)} /${String(h.all.nDays).padStart(4)}天  ` +
    `超额 ${fmtPct(h.all.mean).padStart(7)}  t ${t.padStart(6)}  前段 ${fmtPct(h.first.mean).padStart(7)}  ` +
    `后段 ${fmtPct(h.second.mean).padStart(7)}${v ? `  ← ${v}` : ""}`;
}

export function runEdgeAttribution(db: Db, out: (line: string) => void, opts: { cost?: number } = {}): void {
  const COST = opts.cost ?? 0.15;
  if (!hasTable(db, "shadow_pred")) { out("没有 shadow_pred 表（先 pnpm run migrate）"); return; }

  const dayCounts = db.prepare(`SELECT date, COUNT(*) n FROM kline_daily GROUP BY date ORDER BY date`)
    .all() as Array<{ date: string; n: number }>;
  const maxN = dayCounts.reduce((m, r) => Math.max(m, r.n), 0);
  const days = dayCounts.filter(r => r.n >= maxN / 2).map(r => r.date);
  const dayIdx = new Map(days.map((d, i) => [d, i]));

  const entryCol = hasCol(db, "shadow_pred", "entry_type") ? "entry_type" : "NULL AS entry_type";
  const preds = db.prepare(
    `SELECT id, variant_id, source, base_date, code, trigger_px, rr_ratio, score, gear, stage, ${entryCol}
       FROM shadow_pred ORDER BY base_date, id`
  ).all() as PredRow[];
  if (preds.length === 0) { out("影子盘还没有推荐"); return; }
  const byCode = new Map<string, PredRow[]>();
  for (const p of preds) {
    const a = byCode.get(p.code) ?? [];
    a.push(p); byCode.set(p.code, a);
  }

  // 全市场等权前向收益：逐只读日线时顺手累加（口径同 reversal:replay / marketReturn）
  const mSum = FWD.map(() => new Float64Array(days.length));
  const mCnt = FWD.map(() => new Uint32Array(days.length));
  // ④ 的市场基准：同一天的隔夜跳空、T+1 开盘 → T+k 收盘（等权）
  const gSum = new Float64Array(days.length), gCnt = new Uint32Array(days.length);
  const oSum = CAPTURE_K.map(() => new Float64Array(days.length));
  const oCnt = CAPTURE_K.map(() => new Uint32Array(days.length));
  const codes = (db.prepare(`SELECT DISTINCT code FROM kline_daily`).all() as Array<{ code: string }>).map(r => r.code);
  const read = db.prepare(
    `SELECT date, o, h, l, c, vol, COALESCE(adj_factor, 1.0) f FROM kline_daily
      WHERE code = ? AND c IS NOT NULL AND o IS NOT NULL AND h IS NOT NULL AND l IS NOT NULL
      ORDER BY date`
  );

  /** 先存原始收益，等市场基准累加完再减 */
  const pending: Array<{ s: Sample; raw: Array<number | null>; cap: ReturnType<typeof captureSplit> }> = [];
  for (const code of codes) {
    const raw = read.all(code) as RawBar[];
    const bars = adjustBars(raw) as Bar[];
    const pos = new Map(bars.map((b, i) => [b.date, i]));
    for (let i = 0; i < bars.length; i++) {
      const di = dayIdx.get(bars[i].date);
      if (di === undefined || !(bars[i].c > 0)) continue;
      FWD.forEach((k, hi) => {
        const dk = days[di + k];
        const j = dk === undefined ? undefined : pos.get(dk);
        if (j === undefined || !(bars[j].c > 0)) return;
        const x = (bars[j].c / bars[i].c - 1) * 100;
        if (!Number.isFinite(x) || Math.abs(x) > OUTLIER_PCT) return;
        mSum[hi][di] += x; mCnt[hi][di]++;
      });
      const cs = captureSplit(bars, i, k => { const dk = days[di + k]; return dk === undefined ? undefined : pos.get(dk); });
      if (cs !== null) {
        if (Number.isFinite(cs.gap) && Math.abs(cs.gap) <= OUTLIER_PCT) { gSum[di] += cs.gap; gCnt[di]++; }
        cs.o2c.forEach((x, ki) => {
          if (x !== null && Number.isFinite(x) && Math.abs(x) <= OUTLIER_PCT) { oSum[ki][di] += x; oCnt[ki][di]++; }
        });
      }
    }
    const mine = byCode.get(code);
    if (!mine) continue;
    for (const row of mine) {
      const i = pos.get(row.base_date);
      const di = dayIdx.get(row.base_date);
      if (i === undefined || di === undefined || !(bars[i].c > 0)) continue;
      const rawFwd = FWD.map(k => {
        const dk = days[di + k];
        const j = dk === undefined ? undefined : pos.get(dk);
        return j === undefined || !(bars[j].c > 0) ? null : (bars[j].c / bars[i].c - 1) * 100;
      });
      // 触发价是基准日的不复权价：乘上当天的复权倍数，与 bars 同一数轴
      const scale = raw[i].c > 0 ? bars[i].c / raw[i].c : 1;
      const trigAdj = row.trigger_px != null && row.trigger_px > 0 ? row.trigger_px * scale : null;
      const type: EntryType = row.entry_type === "突破" ? "突破" : "低吸";
      pending.push({
        s: {
          row, feat: baseFeatures(bars, i), exc: [],
          entry: trigAdj === null ? null : entryCompare(bars, i, trigAdj, type, COST),
          discount: trigAdj === null ? null : (trigAdj / bars[i].c - 1) * 100,
          gapExc: null, o2cExc: [], oneWordUp: false,
        },
        raw: rawFwd,
        cap: captureSplit(bars, i, k => { const dk = days[di + k]; return dk === undefined ? undefined : pos.get(dk); }),
      });
    }
  }

  const samples: Sample[] = pending.map(({ s, raw, cap }) => {
    const di = dayIdx.get(s.row.base_date)!;
    s.exc = raw.map((r, hi) => {
      if (r === null || Math.abs(r) > OUTLIER_PCT || mCnt[hi][di] === 0) return null;
      return r - mSum[hi][di] / mCnt[hi][di];
    });
    if (cap !== null) {
      s.oneWordUp = cap.oneWordUp;
      s.gapExc = Math.abs(cap.gap) > OUTLIER_PCT || gCnt[di] === 0 ? null : cap.gap - gSum[di] / gCnt[di];
      s.o2cExc = cap.o2c.map((x, ki) =>
        x === null || Math.abs(x) > OUTLIER_PCT || oCnt[ki][di] === 0 ? null : x - oSum[ki][di] / oCnt[ki][di]);
    }
    return s;
  });

  // 同一 (基准日, 代码) 只算一次：多个变体常推同一只，不去重等于给它多投几票
  const seen = new Set<string>();
  const uniq = samples.filter(s => {
    const k = `${s.row.base_date}|${s.row.code}`;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });

  // uniq 是按代码逐只读日线攒出来的，不按日期排：首尾要取最小/最大，不能取第一条/最后一条
  const baseDays = uniq.map(s => s.row.base_date).sort();
  const span = `${baseDays[0] ?? "—"} ~ ${baseDays[baseDays.length - 1] ?? "—"}`;
  out(`── 选股环节归因 ──`);
  out(`  影子盘 ${preds.length} 条 → 有行情的 ${samples.length} 条 → 去重 (基准日, 代码) ${uniq.length} 条，${span}。成本 ${COST}%（只扣在②）`);

  // ① 选得对不对
  out(`\n① 选得对不对：基准日收盘 → T+k 收盘，减同期全市场等权（不含入场离场规则、不扣成本）`);
  FWD.forEach((k, hi) => {
    const obs: DayObs[] = [];
    for (const s of uniq) { const x = s.exc[hi]; if (x !== null) obs.push({ day: s.row.base_date, ret: x }); }
    out(`  [T+${k}]\n    ${formatHalves(halvesStat(obs)).replace(/\n/g, "\n    ")}`);
  });

  // ② 等回落再买值不值
  const diff: DayObs[] = [], openObs: DayObs[] = [], trigObs: DayObs[] = [];
  let nFilled = 0, nEntry = 0;
  for (const s of uniq) {
    if (!s.entry) continue;
    nEntry++; if (s.entry.filled) nFilled++;
    const d = s.row.base_date;
    diff.push({ day: d, ret: s.entry.trigger - s.entry.open });
    openObs.push({ day: d, ret: s.entry.open });
    trigObs.push({ day: d, ret: s.entry.trigger });
  }
  out(`\n② 等回落再买值不值：触发价挂单 ${ENTRY_WINDOW} 天（没成交记 0）vs 次日开盘直接买，都在 T+${ENTRY_EXIT_OFFSET} 收盘卖，扣 ${COST}%`);
  out(`  挂单成交率 ${nEntry ? ((nFilled / nEntry) * 100).toFixed(0) : "—"}%（${nFilled}/${nEntry}）`);
  out(`  次日开盘买：${formatHalves(halvesStat(openObs)).split("\n")[0]}`);
  out(`  触发价挂单：${formatHalves(halvesStat(trigObs)).split("\n")[0]}`);
  out(`  逐条配对差（挂单 − 开盘买，正 = 等回落更好）：\n    ${formatHalves(halvesStat(diff)).replace(/\n/g, "\n    ")}`);

  // ③ 分维度
  const hi = FWD.indexOf(ATTR_K);
  const variantNames = new Map(
    (hasTable(db, "shadow_variant")
      ? db.prepare(`SELECT id, name FROM shadow_variant`).all() as Array<{ id: string; name: string }>
      : []).map(v => [v.id, v.name])
  );
  /** 分桶的取值：默认 ③ 的「基准日收盘 → T+k」超额；⑤ 换成开盘买之后的超额 */
  let val: (s: Sample) => number | null = s => s.exc[hi];
  function dim(title: string, rows: readonly Sample[], key: (s: Sample) => string | null, order?: readonly string[]): void {
    const groups = new Map<string, DayObs[]>();
    for (const s of rows) {
      const k = key(s), x = val(s);
      if (k === null || x === null) continue;
      const g = groups.get(k) ?? [];
      g.push({ day: s.row.base_date, ret: x }); groups.set(k, g);
    }
    if (groups.size === 0) return;
    out(`\n  · ${title}`);
    const keys = order ? order.filter(k => groups.has(k)) : [...groups.keys()].sort();
    for (const k of keys) {
      const g = groups.get(k)!;
      if (g.length < 20) { out(`  ${k.padEnd(14)} n=${String(g.length).padStart(5)}  样本太少，不算`); continue; }
      out(bucketLine(k, halvesStat(g)));
    }
  }

  out(`\n③ 哪一类推荐好、哪一类差：T+${ATTR_K} 超额按维度分桶（每桶 ≥20 条才算；「强」= |t|≥3 且两段同号，才值得改选股）`);
  function allDims(): void {
    // 变体不去重：每个变体是一套独立的组合
    dim("影子盘变体（不去重）", samples, s => variantNames.get(s.row.variant_id) ?? s.row.variant_id);
    dim("样本来源", uniq, s => (s.row.source === "live" ? "实盘" : s.row.source === "replay" ? "回放" : s.row.source));
    dim("档位", uniq, s => s.row.gear);
    dim("情绪阶段", uniq, s => s.row.stage ?? "未判");
    dim("入场类型", uniq, s => s.row.entry_type ?? "低吸");

    const scores = uniq.map(s => s.row.score).filter((x): x is number => x !== null && Number.isFinite(x)).sort((a, b) => a - b);
    if (scores.length >= 100) {
      const q = [0.2, 0.4, 0.6, 0.8].map(p => scores[Math.floor(scores.length * p)]);
      const L = ["Q1 最低", "Q2", "Q3", "Q4", "Q5 最高"];
      dim(`评分五分位（切点 ${q.map(x => x.toFixed(2)).join(" / ")}）`, uniq, s => bucketOf(s.row.score, q, L), L);
    }
    const RR = ["<1.5", "1.5~2", "2~3", "≥3"];
    dim("风险收益比", uniq, s => bucketOf(s.row.rr_ratio, [1.5, 2, 3], RR), RR);
    const DISC = ["<-5%", "-5~-3%", "-3~-1%", "-1~+1%", "≥+1%"];
    dim("触发价相对基准日收盘", uniq, s => bucketOf(s.discount, [-5, -3, -1, 1], DISC), DISC);
    const PCT = ["<-3%", "-3~0%", "0~3%", "3~7%", "7~9.5%", "≥9.5%(涨停)"];
    dim("基准日涨幅", uniq, s => bucketOf(s.feat.pct, [-3, 0, 3, 7, 9.5], PCT), PCT);
    const R5 = ["<-5%", "-5~0%", "0~5%", "5~15%", "15~30%", "≥30%"];
    dim("基准日前 5 日涨幅", uniq, s => bucketOf(s.feat.ret5, [-5, 0, 5, 15, 30], R5), R5);
    const D20 = ["<-15%", "-15~-8%", "-8~-3%", "-3~0%(近高点)"];
    dim("收盘距 20 日最高", uniq, s => bucketOf(s.feat.dist20, [-15, -8, -3], D20), D20);
    const VR = ["<0.8", "0.8~1.5", "1.5~2.5", "2.5~4", "≥4"];
    dim("量比（基准日量 / 前 5 日均量）", uniq, s => bucketOf(s.feat.volRatio, [0.8, 1.5, 2.5, 4], VR), VR);
  }
  allDims();

  // ④ 优势吃不吃得到
  out(`\n④ 优势吃不吃得到：把 ① 拆成「隔夜跳空」（基准日收盘 → T+1 开盘，收盘前没法知道信号就吃不到）`
    + `和「T+1 开盘买入之后」（T+1 开盘 → T+k 收盘，扣 ${COST}%），都减同窗口全市场等权`);
  const groups: Array<[string, (s: Sample) => boolean]> = [
    ["全部", () => true],
    ["基准日涨停（≥9.5%）", s => s.feat.pct !== null && s.feat.pct >= 9.5],
    ["基准日没涨停", s => s.feat.pct !== null && s.feat.pct < 9.5],
  ];
  for (const [label, pick] of groups) {
    const rows = uniq.filter(pick);
    const withCap = rows.filter(s => s.gapExc !== null);
    if (withCap.length === 0) continue;
    const ow = withCap.filter(s => s.oneWordUp).length;
    out(`  [${label}] ${withCap.length} 条，T+1 一字涨停买不进 ${ow} 条（${((ow / withCap.length) * 100).toFixed(0)}%，下面开盘买的两行已剔除）`);
    const gap: DayObs[] = withCap.map(s => ({ day: s.row.base_date, ret: s.gapExc! }));
    out(`    隔夜跳空超额：      ${formatHalves(halvesStat(gap)).split("\n")[0]}`);
    CAPTURE_K.forEach((k, ki) => {
      const obs: DayObs[] = [];
      for (const s of withCap) {
        const x = s.o2cExc[ki];
        if (!s.oneWordUp && x !== null && x !== undefined) obs.push({ day: s.row.base_date, ret: x - COST });
      }
      out(`    开盘买 → T+${k} 收盘：\n      ${formatHalves(halvesStat(obs)).replace(/\n/g, "\n      ")}`);
    });
  }

  // ⑤ 同 ③ 的分桶，但量的是「T+1 开盘买 → T+3 收盘」扣成本后的超额（一字买不进的剔除）。
  // ④ 显示 ① 的优势几乎全在隔夜跳空里：③ 的「强」桶可能也只是隔夜强，开盘买进去照样亏。
  // 只有这里为正、且两段同号的桶，才是按现在的次日入场真能拿到钱的推荐。
  const k3 = CAPTURE_K.indexOf(ATTR_K);
  if (k3 >= 0) {
    val = s => {
      const x = s.o2cExc[k3];
      return s.oneWordUp || x === null || x === undefined ? null : x - COST;
    };
    out(`\n⑤ 哪一类推荐开盘买进去还能赚：同 ③ 的分桶，量「T+1 开盘买 → T+${ATTR_K} 收盘」超额（扣 ${COST}%，一字涨停剔除）`);
    allDims();
  }

  out(
    "\n判读：①全为负或零 = 选股本身没有优势，调参数救不回来；②为正 = 等回落比追更好，反之考虑改入场。" +
    "③里「强」的负桶可以直接剔除、正桶可以加权；只有「可信」的先观察，下一份报告还在再动。" +
    "回放样本是用现行规则补跑历史，参数可能就是在这段历史上调出来的，实盘桶更可信。" +
    "④里「开盘买」为负而「隔夜跳空」为正 = ① 的优势主要在隔夜就兑现了，按现在的次日入场吃不到；" +
    "要么改成基准日尾盘买，要么只留开盘买之后仍为正的那一组。" +
    "注意：基准日涨停的票收盘多半封死在涨停价，尾盘挂单要排队，能成交的往往是开板走弱的那些，隔夜跳空很难真拿到。" +
    "⑤ 里「强」且为正的桶才是次日开盘买也能赚的推荐；⑤ 全无正桶 = 现行推荐按次日入场没有可交易的优势。"
  );
}
