/**
 * 选股擂台：多个选股思路在同一口径下比高下。`pnpm pick:arena [--cost=0.15] [--top=10]`；
 * 守护进程收盘后也自动跑，写进每日研究报告。
 *
 * 为什么（用户 2026-12-24）：影子盘的 13 套变体几乎都是「追强 / 接力」同一类思路，
 * 优势全在隔夜跳空、次日买进去就跑输（edge:attr ④）。要换思路，先得能一次试很多个。
 * 影子盘验证一个思路要几周，这里几十秒：每个思路写成一条打分规则，全市场逐日重放，
 * 每天取分数最高的前 N 只，按用户的下单习惯算之后的超额。过线的再进影子盘做实盘检验。
 *
 * 口径（全部思路一样，改了就不能横比）：
 *   可选范围：不是 ST（按当时）、上市满 120 根、20 日均成交额 ≥ 3000 万、股价 ≥ 2 元
 *   买：基准日收盘后选出，次日买。日线没有 10:40 / 14:30 的价，用近似：
 *       早盘 ≈ 次日 (开+高+低+收)/4；尾盘 ≈ 次日收盘。
 *       次日一字涨停两种都买不进；次日收盘封在涨停价尾盘买不进。
 *   卖：持有 k 个交易日后，同一口径卖（早盘买早盘卖，尾盘买尾盘卖）
 *   收益：扣双边成本，减同口径全市场等权（可选范围内全部票）
 *   训练段 / 验证段：2024-12-31 及以前 / 2025 起。思路和参数只许看训练段定，验证段只用来判。
 *   主口径（事先定死）：尾盘买、持有 3 天。过线 = 验证段 t ≥ Bonferroni 门槛（按思路个数）且训练段为正。
 *   其余持有期 / 早盘口径只作参考 —— 口径挑多了，总有一个碰巧好看。
 *
 * 排雷（用户 2026-12-24：加上半年内财务造假这类信息）：
 *   公司本身 180 天内被立案 / 处罚 / 年报非标审计（risk_event）；未来 30 天有占流通股 ≥5% 的解禁；
 *   正处在已披露的减持计划窗口里。30 天内预告首亏 / 增亏 / 预减（「预亏」，2026-12-25 加）2026-12-31 起只观察不剔 —— 被标记的票之后反而跑赢。每个思路另报「先排雷再取前 N」的结果，
 *   另有一节单看被标记的票之后跑输多少 —— 排雷本身值不值，用数据说话。
 *
 * 只读，不写库。
 */
import type { Db } from "@/lib/db";
import { limitBand } from "@/lib/backtest/constraints";
import { boardOf } from "@/lib/data/sources/eastmoney";
import { addDays } from "@/lib/data/clock";
import { adjustBars, type RawBar } from "@/lib/signals/reversal-replay";
import { clusteredStat, halvesStat, type ClusteredStat, type DayObs } from "@/lib/stats/clustered";
import { buildCtx, isCandidate, trendFlags, trendMetrics } from "@/lib/research/trend-pool";
import type { Bar } from "@/lib/research/edge-attribution";

export const ARENA_FROM = "2022-01-01";
export const TEST_FROM = "2025-01-01";
export const HOLD = [1, 3, 5, 10] as const;
export const MAIN_HOLD = 3;
export const UNIVERSE = { minBars: 120, minAmt20: 3e7, minPrice: 2 } as const;
export const RISK = { eventDays: 180, liftDays: 30, liftRatio: 0.05 } as const;
const OUTLIER_PCT = 100;

export type Entry = "am" | "pm";
export const ENTRY_LABEL: Record<Entry, string> = { am: "早盘", pm: "尾盘" };

/** 一只票在第 i 天、打分要用的全部输入。每只票每天复用同一个对象，不要存引用 */
export interface Feat {
  code: string;
  c: number;
  ret5: number | null;
  ret20: number | null;
  /** 中期动量：i-120 → i-20 收盘（剔除最近 20 天） */
  mom: number | null;
  /** 20 日日收益标准差（%） */
  std20: number | null;
  ma20: number | null; ma20prev: number | null; ma60: number | null;
  /** 5 日均量 / 20 日均量 */
  vr: number | null;
  /** 20 日均成交额（元，量 × 不复权收盘） */
  amt20: number | null;
  /** 流通市值（元）：估值表有当天附近的值就用，否则按最新一期流通股本 × 当天价近似 */
  floatCap: number | null;
  pe: number | null; pb: number | null;
  /** 融资余额 5 日变化（%），用到前一交易日（当天的两融次日早上才发布） */
  marginChg: number | null;
  /** 当天龙虎榜机构专用席位净买入 / 当天成交额 */
  instNet: number | null;
  /** 申万一级行业 20 日等权涨幅是否排在前 3 */
  indTop: boolean;
  indRet20: number | null;
  /** 趋势票池备胎（trend:pool ①）与离 20 日线距离 */
  trendCand: boolean;
  aboveMa20: number | null;
  /**
   * 距最近一份利空业绩预告（首亏 / 增亏 / 预减）过了几个自然日（公告当天 = 0），只看 30 天内；没有 = null。
   * 公告日当晚就知道，次日买：不偷看。
   */
  fcBadDays: number | null;
}

export interface Idea {
  id: string;
  name: string;
  why: string;
  /** 分越高越先选；null = 今天不选它 */
  score: (f: Feat) => number | null;
  /** 对照组：不参与过线判定的门槛校正 */
  control?: boolean;
  /** 把分数还原成人看得懂的依据（选股页展示用），如「5 日 −12.3%」 */
  fmt?: (score: number) => string;
}

const sp = (x: number, d = 1) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}%`;

export const IDEAS: readonly Idea[] = [
  { id: "rev5", name: "短期反转", why: "近 5 日跌得最多；与现行追强方向相反", score: f => (f.ret5 === null ? null : -f.ret5) , fmt: s => `5 日 ${sp(-s)}` },
  { id: "rev20", name: "超跌 20 日", why: "近 20 日跌得最多", score: f => (f.ret20 === null ? null : -f.ret20) , fmt: s => `20 日 ${sp(-s)}` },
  { id: "lowvol", name: "低波动", why: "20 日日收益波动最小", score: f => (f.std20 === null ? null : -f.std20) , fmt: s => `日波动 ${(-s).toFixed(2)}%` },
  { id: "lowturn", name: "低换手", why: "20 日均成交额 / 流通市值最低", score: f =>
      (f.amt20 === null || f.floatCap === null || !(f.floatCap > 0) ? null : -f.amt20 / f.floatCap),
    fmt: s => `日换手 ${(-s * 100).toFixed(2)}%` },
  { id: "small", name: "小市值", why: "流通市值最小（已剔流动性太差的）", score: f => (f.floatCap === null ? null : -f.floatCap) , fmt: s => `流通 ${(-s / 1e8).toFixed(1)} 亿` },
  { id: "value", name: "低估值", why: "市净率最低，且市盈率为正（盈利）", score: f =>
      (f.pb === null || f.pe === null || !(f.pb > 0) || !(f.pe > 0) ? null : -f.pb),
    fmt: s => `PB ${(-s).toFixed(2)}` },
  { id: "pullback", name: "缩量回踩 20 日线", why: "20 日线在 60 日线上且向上，收盘离 20 日线 0~3%，5 日量 < 0.8 × 20 日量",
    score: f => {
      if (f.ma20 === null || f.ma20prev === null || f.ma60 === null || f.vr === null) return null;
      const gap = (f.c / f.ma20 - 1) * 100;
      if (!(f.ma20 > f.ma60 && f.ma20 > f.ma20prev && gap >= 0 && gap <= 3 && f.vr < 0.8)) return null;
      return -gap;
    }, fmt: s => `离 20 日线 ${(-s).toFixed(1)}%` },
  { id: "mom", name: "中期动量", why: "过去 120 日到 20 日前的涨幅最大（剔除最近一个月）", score: f => f.mom , fmt: s => `中期 ${sp(s)}` },
  { id: "margin", name: "融资加仓", why: "融资余额 5 日增幅最大（只看两融标的）", score: f => f.marginChg , fmt: s => `融资 5 日 ${sp(s)}` },
  { id: "inst", name: "龙虎榜机构净买", why: "当天上榜且机构专用席位净买入，按占成交额排", score: f =>
      (f.instNet === null || !(f.instNet > 0) ? null : f.instNet),
    fmt: s => `机构净买占成交 ${(s * 100).toFixed(1)}%` },
  { id: "indlag", name: "强势行业里的低位票", why: "申万一级 20 日涨幅前 3 的行业里，自身 20 日涨幅最小的", score: f =>
      (!f.indTop || f.ret20 === null ? null : -f.ret20),
    fmt: s => `20 日 ${sp(-s)}` },
  /**
   * 业绩利空后（2026-12-31 加，替换「业绩预增」）。缘起：12-31 报告「排雷本身」一节里，30 天内预告首亏 / 增亏 / 预减的票
   * 之后反而跑赢（全段 T+10 +1.56% t5.0）—— 当排雷是把好票剔掉了。那是在看过全段数据之后才提的假设，
   * 训练段为正也不能自证，只认验证段过 Bonferroni 门槛。
   * 「业绩预增」退役：公告后漂移在这里不成立，训练段 −0.47% t−3.1、验证段 −0.30%。
   */
  { id: "fcbad", name: "业绩利空后", why: "30 天内预告首亏 / 增亏 / 预减（利空出尽），公告越近越先选",
    score: f => (f.fcBadDays === null ? null : -f.fcBadDays), fmt: s => `利空预告 ${-s} 天前` },
  { id: "chase", name: "追强（对照）", why: "近 5 日涨得最多 —— 现行推荐的风格", score: f => f.ret5, control: true , fmt: s => `5 日 ${sp(s)}` },
  { id: "trend", name: "趋势票池（对照）", why: "trend:pool ① 备胎，离 20 日线最近的优先", score: f =>
      (!f.trendCand || f.aboveMa20 === null ? null : -f.aboveMa20), control: true,
    fmt: s => `离 20 日线 ${(-s).toFixed(1)}%` },
];

/** 标准正态分位数（Acklam 近似），用来按思路个数算 Bonferroni 门槛 */
export function normInv(p: number): number {
  const a = [-39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269, -30.6647980661472, 2.50662827745924];
  const b = [-54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197, -13.2806815528857];
  const c = [-0.00778489400243029, -0.322396458041136, -2.40075827716184, -2.54973253934373, 4.37466414146497, 2.93816398269878];
  const d = [0.00778469570904146, 0.32246712907004, 2.445134137143, 3.75440866190742];
  const pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) return -normInv(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}
/** 单边 5%、按 m 个思路校正后的 t 门槛 */
export const bonferroniT = (m: number): number => normInv(1 - 0.05 / Math.max(1, m));

/** 某一天、某种口径下能不能买进：一字涨停两种都不行；收盘封板尾盘不行 */
export function buyable(code: string, prevC: number, b: Bar, entry: Entry): boolean {
  if (!(prevC > 0)) return false;
  const band = limitBand(boardOf(code), false) * 100 * 0.98;
  const up = (x: number) => (x / prevC - 1) * 100 >= band;
  if (b.h === b.l && up(b.c)) return false;
  if (entry === "pm" && up(b.c) && b.c >= b.h - 1e-9) return false;
  return true;
}

export const priceAt = (b: Bar, entry: Entry): number => (entry === "pm" ? b.c : (b.o + b.h + b.l + b.c) / 4);

/** 第 i 天收盘选出后，次日按 entry 买、再过 k 个交易日按 entry 卖的收益（%）。null = 缺行情 / 买不进 */
export function holdReturn(code: string, bars: readonly Bar[], i: number, k: number, entry: Entry,
  at: (off: number) => number | undefined): number | null {
  const j = at(1), s = at(1 + k);
  if (j === undefined || s === undefined) return null;
  if (!buyable(code, bars[i].c, bars[j], entry)) return null;
  const pb = priceAt(bars[j], entry), ps = priceAt(bars[s], entry);
  if (!(pb > 0) || !(ps > 0)) return null;
  const x = (ps / pb - 1) * 100;
  return Number.isFinite(x) && Math.abs(x) <= OUTLIER_PCT ? x : null;
}

interface PickRow {
  code: string;
  score: number;
  /** [entry][hold 下标] 原始收益 */
  ret: Record<Entry, Array<number | null>>;
}

/** 每天保留分数最高的 n 条 */
class TopN {
  readonly rows: PickRow[] = [];
  constructor(private readonly n: number) {}
  offer(r: PickRow): void {
    if (this.rows.length < this.n) { this.rows.push(r); return; }
    let mi = 0;
    for (let k = 1; k < this.rows.length; k++) if (this.rows[k].score < this.rows[mi].score) mi = k;
    if (r.score > this.rows[mi].score) this.rows[mi] = r;
  }
}

function hasTable(db: Db, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

const fmtPct = (x: number | null): string => (x === null ? "—" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}%`);
export const fmtT = (s: ClusteredStat): string => (s.t === null ? "—" : Math.abs(s.t) >= 100 ? (s.t > 0 ? ">99" : "<-99") : s.t.toFixed(1));
export const cell = (s: ClusteredStat): string => (s.mean === null ? "—" : `${fmtPct(s.mean)} t${fmtT(s)}`);
/** 中文按两格宽对齐 */
export function padW(s: string, w: number): string {
  let n = 0;
  for (const ch of s) n += /[\u0000-\u00ff]/.test(ch) ? 1 : 2;
  return s + " ".repeat(Math.max(0, w - n));
}

type RiskTag = "立案" | "处罚" | "非标审计" | "解禁" | "减持" | "预亏";
const RISK_TAGS: readonly RiskTag[] = ["立案", "处罚", "非标审计", "解禁", "减持", "预亏"];
/**
 * 真正拿来剔票的排雷标签。「预亏」只观察不剔：12-31 报告里被它标记的票之后跑赢（T+10 +1.56% t5.0），
 * 排掉等于把好票扔了；仍在「排雷本身」一节里单独报，方向变了再说。
 */
const SCREEN_TAGS: ReadonlySet<RiskTag> = new Set(["立案", "处罚", "非标审计", "解禁", "减持"]);
/** 业绩预告：利空类型（「预亏」标签与「业绩利空后」思路共用） */
const FC_BAD = new Set(["首亏", "增亏", "预减"]);
const FC_BAD_DAYS = 30;

/** 最新一个交易日每个思路选出的票 + 该思路的历史成绩（选股页「多思路选股」读这个） */
export interface ArenaSnapshot {
  asOf: string;
  /** 过线门槛（Bonferroni t） */
  tCrit: number;
  mainHold: number;
  ideas: Array<{
    id: string; name: string; why: string; control: boolean;
    verdict: "过线" | "接近" | "对照" | "";
    /** 主口径（尾盘买、持有 mainHold 天）超额：训练段 / 验证段 / 排雷后验证段 */
    train: { mean: number | null; t: number | null; nDays: number };
    test: { mean: number | null; t: number | null; nDays: number };
    testClean: { mean: number | null; t: number | null; nDays: number };
    /** 排雷后、分数从高到低 */
    picks: Array<{ code: string; score: number; basis: string }>;
    /** 原本进前 N、因排雷被剔掉的票 */
    dropped: Array<{ code: string; tags: string[] }>;
  }>;
}

export interface ArenaOpts {
  cost?: number; top?: number; ideas?: readonly Idea[];
  /** 测试用：模拟库的成交量量级小，放宽流动性门槛 */
  minAmt20?: number;
}

/** 某票某天是不是 ST：有 ST 历史按历史，否则按现在的名字 */
export function stChecker(db: Db): (code: string, d: string) => boolean {
  const stHist = new Map<string, Array<{ from: string; to: string | null }>>();
  const stNow = new Set<string>();
  if (hasTable(db, "security")) {
    for (const r of db.prepare(`SELECT code, name, is_st_history_json h FROM security`).all() as Array<{ code: string; name: string | null; h: string | null }>) {
      if (r.h) {
        try {
          const segs = (JSON.parse(r.h) as Array<{ from?: string; to?: string | null }>)
            .filter(s => typeof s.from === "string").map(s => ({ from: s.from!, to: s.to ?? null }));
          if (segs.length) stHist.set(r.code, segs);
        } catch { /* 坏 JSON 当没有 */ }
      } else if (r.name && /ST/i.test(r.name)) stNow.add(r.code);
    }
  }
  return (code, d) => {
    const h = stHist.get(code);
    if (h) return h.some(s => s.from <= d && (s.to === null || d <= s.to));
    return stNow.has(code);
  };
}

export function runPickArena(db: Db, out: (line: string) => void, opts: ArenaOpts = {}): ArenaSnapshot | null {
  const t0 = Date.now();
  const COST = opts.cost ?? 0.15;
  const TOP = opts.top ?? 10;
  const ideas = opts.ideas ?? IDEAS;
  const MIN_AMT = opts.minAmt20 ?? UNIVERSE.minAmt20;

  const dayCounts = db.prepare(`SELECT date, COUNT(*) n FROM kline_daily GROUP BY date ORDER BY date`)
    .all() as Array<{ date: string; n: number }>;
  const maxN = dayCounts.reduce((m, r) => Math.max(m, r.n), 0);
  const days = dayCounts.filter(r => r.n >= maxN / 2).map(r => r.date);
  if (days.length === 0) { out("没有日线"); return null; }
  const dayIdx = new Map(days.map((d, i) => [d, i]));
  const D = days.length;

  // ── 静态资料 ──
  const isSt = stChecker(db);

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

  const inst = new Map<string, number>();
  if (hasTable(db, "lhb_seat")) {
    for (const r of db.prepare(
      `SELECT date, code, SUM(COALESCE(net_amt, COALESCE(buy_amt, 0) - COALESCE(sell_amt, 0))) n
         FROM lhb_seat WHERE dept_name LIKE '%机构专用%' GROUP BY date, code`
    ).all() as Array<{ date: string; code: string; n: number }>) inst.set(`${r.code}|${r.date}`, r.n);
  }

  // 排雷：事件 / 解禁 / 减持，按代码
  const events = new Map<string, Array<{ date: string; kind: string }>>();
  if (hasTable(db, "risk_event")) {
    for (const r of db.prepare(`SELECT code, date, kind FROM risk_event WHERE personal = 0 AND kind IN ('立案','处罚','非标审计')`)
      .all() as Array<{ code: string; date: string; kind: string }>) {
      const a = events.get(r.code) ?? []; a.push(r); events.set(r.code, a);
    }
  }
  const lifts = new Map<string, string[]>();
  if (hasTable(db, "lift_schedule")) {
    for (const r of db.prepare(`SELECT code, free_date d FROM lift_schedule WHERE free_ratio >= ?`).all(RISK.liftRatio) as Array<{ code: string; d: string }>) {
      const a = lifts.get(r.code) ?? []; a.push(r.d); lifts.set(r.code, a);
    }
  }
  const reductions = new Map<string, Array<{ seen: string; end: string }>>();
  if (hasTable(db, "reduction_plan")) {
    for (const r of db.prepare(`SELECT code, first_seen s, end_date e FROM reduction_plan WHERE direction = '减持'`)
      .all() as Array<{ code: string; s: string; e: string }>) {
      const a = reductions.get(r.code) ?? []; a.push({ seen: r.s.slice(0, 10), end: r.e }); reductions.set(r.code, a);
    }
  }
  // 业绩预告，按代码、公告日升序
  const forecasts = new Map<string, Array<{ date: string; type: string; amp: number | null }>>();
  if (hasTable(db, "earnings_forecast")) {
    for (const r of db.prepare(`SELECT code, notice_date d, type t, amp_lower a FROM earnings_forecast WHERE type IS NOT NULL ORDER BY notice_date`)
      .all() as Array<{ code: string; d: string; t: string; a: number | null }>) {
      if (!FC_BAD.has(r.t)) continue;
      const a = forecasts.get(r.code) ?? []; a.push({ date: r.d, type: r.t, amp: r.a }); forecasts.set(r.code, a);
    }
  }
  /** 距最近一份 30 天内利空预告的自然日数（见 Feat.fcBadDays） */
  function fcBadDaysOf(code: string, d: string): number | null {
    const lo = addDays(d, -FC_BAD_DAYS);
    let last: string | null = null;
    for (const f of forecasts.get(code) ?? []) {
      if (f.date > d) break;
      if (f.date > lo) last = f.date;
    }
    return last === null ? null : Math.round((Date.parse(d) - Date.parse(last)) / 864e5);
  }
  function riskTags(code: string, d: string): RiskTag[] {
    const tags: RiskTag[] = [];
    const lo = addDays(d, -RISK.eventDays);
    for (const e of events.get(code) ?? []) {
      if (e.date > lo && e.date <= d && !tags.includes(e.kind as RiskTag)) tags.push(e.kind as RiskTag);
    }
    const hi = addDays(d, RISK.liftDays);
    if ((lifts.get(code) ?? []).some(x => x > d && x <= hi)) tags.push("解禁");
    if ((reductions.get(code) ?? []).some(x => x.seen <= d && d <= x.end)) tags.push("减持");
    const flo = addDays(d, -FC_BAD_DAYS);
    if ((forecasts.get(code) ?? []).some(x => x.date > flo && x.date <= d && FC_BAD.has(x.type))) tags.push("预亏");
    return tags;
  }

  const hasVal = hasTable(db, "valuation_daily");
  const readVal = hasVal ? db.prepare(`SELECT date, pe, pb, float_mktcap fc FROM valuation_daily WHERE code = ? ORDER BY date`) : null;
  const hasMargin = hasTable(db, "margin_stock");
  const readMargin = hasMargin ? db.prepare(`SELECT date, rzye FROM margin_stock WHERE code = ? AND rzye > 0 ORDER BY date`) : null;

  const readFrom = `${Number(ARENA_FROM.slice(0, 4)) - 1}${ARENA_FROM.slice(4)}`;
  const read = db.prepare(
    `SELECT date, o, h, l, c, vol, COALESCE(adj_factor, 1.0) f FROM kline_daily
      WHERE code = ? AND date >= ? AND c IS NOT NULL AND o IS NOT NULL AND h IS NOT NULL AND l IS NOT NULL
      ORDER BY date`
  );
  const codes = (db.prepare(`SELECT DISTINCT code FROM kline_daily`).all() as Array<{ code: string }>).map(r => r.code)
    .filter(c => /^[03468]\d{5}$|^92\d{4}$/.test(c));

  // ── 第一遍：行业 20 日等权涨幅 → 每天前 3 的行业 ──
  const indSum = new Map<string, { s: Float64Array; n: Uint32Array }>();
  for (const code of codes) {
    const bars = adjustBars(read.all(code, readFrom) as RawBar[]) as Bar[];
    const pos = new Map(bars.map((b, i) => [b.date, i]));
    for (let i = 0; i < bars.length; i++) {
      const di = dayIdx.get(bars[i].date);
      if (di === undefined || di < 20 || bars[i].date < ARENA_FROM) continue;
      const j = pos.get(days[di - 20]);
      if (j === undefined || !(bars[j].c > 0)) continue;
      const x = (bars[i].c / bars[j].c - 1) * 100;
      const ind = industryOn(code, bars[i].date);
      if (!ind || !Number.isFinite(x) || Math.abs(x) > OUTLIER_PCT) continue;
      let a = indSum.get(ind);
      if (!a) { a = { s: new Float64Array(D), n: new Uint32Array(D) }; indSum.set(ind, a); }
      a.s[di] += x; a.n[di]++;
    }
  }
  const topInd: Array<Set<string>> = Array.from({ length: D }, () => new Set());
  const indRet: Array<Map<string, number>> = Array.from({ length: D }, () => new Map());
  for (let di = 0; di < D; di++) {
    const rows: Array<[string, number]> = [];
    for (const [ind, a] of indSum) if (a.n[di] >= 10) { const r = a.s[di] / a.n[di]; rows.push([ind, r]); indRet[di].set(ind, r); }
    rows.sort((x, y) => y[1] - x[1]);
    for (const [ind] of rows.slice(0, 3)) topInd[di].add(ind);
  }

  // ── 第二遍：打分、取前 N、累加基准 ──
  const E: readonly Entry[] = ["am", "pm"];
  const benchS = { am: HOLD.map(() => new Float64Array(D)), pm: HOLD.map(() => new Float64Array(D)) };
  const benchN = { am: HOLD.map(() => new Uint32Array(D)), pm: HOLD.map(() => new Uint32Array(D)) };
  const books = ideas.map(() => ({ raw: Array.from({ length: D }, () => new TopN(TOP)), clean: Array.from({ length: D }, () => new TopN(TOP)) }));
  const riskObs = new Map<RiskTag, Array<{ di: number; ret: Array<number | null> }>>(RISK_TAGS.map(t => [t, []]));
  let universeDays = 0;
  /** 最后一天被排雷标记的票 → 标签（选股页列出被剔掉的） */
  const lastTags = new Map<string, string[]>();

  const f: Feat = {
    code: "", c: 0, ret5: null, ret20: null, mom: null, std20: null, ma20: null, ma20prev: null, ma60: null,
    vr: null, amt20: null, floatCap: null, pe: null, pb: null, marginChg: null, instNet: null,
    indTop: false, indRet20: null, trendCand: false, aboveMa20: null, fcBadDays: null,
  };

  for (const code of codes) {
    const raw = read.all(code, readFrom) as RawBar[];
    if (raw.length < UNIVERSE.minBars) continue;
    const bars = adjustBars(raw) as Bar[];
    const n = bars.length;
    const pos = new Map(bars.map((b, i) => [b.date, i]));
    const ctx = buildCtx(code, bars);
    // 前缀和：日收益与平方（波动）、成交额（不复权价 × 量）
    const pr = new Float64Array(n + 1), pr2 = new Float64Array(n + 1), pa = new Float64Array(n + 1);
    const pam = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) {
      const r = i > 0 && bars[i - 1].c > 0 ? (bars[i].c / bars[i - 1].c - 1) * 100 : 0;
      pr[i + 1] = pr[i] + r; pr2[i + 1] = pr2[i] + r * r;
      const v = raw[i].vol;
      const ok = v != null && Number.isFinite(v) && v >= 0;
      pa[i + 1] = pa[i] + (ok ? v! * raw[i].c : 0); pam[i + 1] = pam[i] + (ok ? 0 : 1);
    }
    const ma = (i: number, w: number) => (i - w + 1 < 0 ? null : (ctx.pc[i + 1] - ctx.pc[i - w + 1]) / w);
    // 估值：按日期升序；流通股本 = 最新一期流通市值 / 当天不复权收盘
    const vals = readVal ? readVal.all(code) as Array<{ date: string; pe: number | null; pb: number | null; fc: number | null }> : [];
    let shares: number | null = null;
    for (let k = vals.length - 1; k >= 0 && shares === null; k--) {
      const j = pos.get(vals[k].date);
      if (vals[k].fc && j !== undefined && raw[j].c > 0) shares = vals[k].fc! / raw[j].c;
    }
    const margins = readMargin ? readMargin.all(code) as Array<{ date: string; rzye: number }> : [];
    let vp = 0, mp = 0;

    for (let i = 0; i < n; i++) {
      const d = bars[i].date;
      if (d < ARENA_FROM) continue;
      const di = dayIdx.get(d);
      if (di === undefined) continue;
      if (i < UNIVERSE.minBars || isSt(code, d) || raw[i].c < UNIVERSE.minPrice) continue;
      if (pam[i + 1] - pam[i - 19] > 0) continue;
      const amt20 = (pa[i + 1] - pa[i - 19]) / 20;
      if (!(amt20 >= MIN_AMT)) continue;
      universeDays++;

      // 前向收益（两种口径 × 各持有期）
      const at = (off: number) => { const dd = days[di + off]; return dd === undefined ? undefined : pos.get(dd); };
      const ret = { am: HOLD.map(k => holdReturn(code, bars, i, k, "am", at)), pm: HOLD.map(k => holdReturn(code, bars, i, k, "pm", at)) };
      for (const e of E) ret[e].forEach((x, hi) => { if (x !== null) { benchS[e][hi][di] += x; benchN[e][hi][di]++; } });

      // 特征
      const c = bars[i].c;
      f.code = code; f.c = c;
      f.ret5 = bars[i - 5].c > 0 ? (c / bars[i - 5].c - 1) * 100 : null;
      f.ret20 = bars[i - 20].c > 0 ? (c / bars[i - 20].c - 1) * 100 : null;
      f.mom = i >= 120 && bars[i - 120].c > 0 ? (bars[i - 20].c / bars[i - 120].c - 1) * 100 : null;
      const m1 = (pr[i + 1] - pr[i - 19]) / 20, m2 = (pr2[i + 1] - pr2[i - 19]) / 20;
      f.std20 = Math.sqrt(Math.max(0, m2 - m1 * m1));
      f.ma20 = ma(i, 20); f.ma20prev = ma(i - 5, 20); f.ma60 = ma(i, 60);
      const v5 = (ctx.pv[i + 1] - ctx.pv[i - 4]) / 5, v20 = (ctx.pv[i + 1] - ctx.pv[i - 19]) / 20;
      f.vr = ctx.pvMiss[i + 1] - ctx.pvMiss[i - 19] === 0 && v20 > 0 ? v5 / v20 : null;
      f.amt20 = amt20;
      while (vp < vals.length && vals[vp].date <= d) vp++;
      const v = vp > 0 ? vals[vp - 1] : undefined;
      const fresh = v !== undefined && v.date >= addDays(d, -10);
      f.pe = fresh ? v!.pe : null; f.pb = fresh ? v!.pb : null;
      f.floatCap = fresh && v!.fc ? v!.fc : shares !== null ? shares * raw[i].c : null;
      // 两融：只用前一交易日及以前
      const prevDay = days[di - 1];
      while (mp < margins.length && prevDay !== undefined && margins[mp].date <= prevDay) mp++;
      f.marginChg = mp >= 6 && margins[mp - 1].date >= addDays(d, -7)
        ? (margins[mp - 1].rzye / margins[mp - 6].rzye - 1) * 100 : null;
      const net = inst.get(`${code}|${d}`);
      const amtToday = raw[i].vol != null ? raw[i].vol! * raw[i].c : 0;
      f.instNet = net !== undefined && amtToday > 0 ? net / amtToday : null;
      const ind = industryOn(code, d);
      f.indTop = ind !== null && topInd[di].has(ind);
      f.indRet20 = ind !== null ? indRet[di].get(ind) ?? null : null;
      const fl = trendFlags(bars, i, ctx);
      f.trendCand = fl !== null && isCandidate(fl);
      f.aboveMa20 = f.trendCand ? trendMetrics(bars, i, ctx)!.aboveMa20Pct : null;
      f.fcBadDays = fcBadDaysOf(code, d);

      const tags = riskTags(code, d);
      if (di === D - 1 && tags.some(t => SCREEN_TAGS.has(t))) lastTags.set(code, tags.filter(t => SCREEN_TAGS.has(t)));
      for (const t of tags) riskObs.get(t)!.push({ di, ret: ret.pm });
      ideas.forEach((idea, ii) => {
        const s = idea.score(f);
        if (s === null || !Number.isFinite(s)) return;
        const row: PickRow = { code, score: s, ret };
        books[ii].raw[di].offer(row);
        if (!tags.some(t => SCREEN_TAGS.has(t))) books[ii].clean[di].offer(row);
      });
    }
  }

  // ── 汇总 ──
  const bench = (e: Entry, hi: number, di: number): number | null =>
    benchN[e][hi][di] > 0 ? benchS[e][hi][di] / benchN[e][hi][di] : null;
  function obsOf(book: TopN[], e: Entry, hi: number): DayObs[] {
    const obs: DayObs[] = [];
    book.forEach((tn, di) => {
      const m = bench(e, hi, di);
      if (m === null) return;
      for (const r of tn.rows) { const x = r.ret[e][hi]; if (x !== null) obs.push({ day: days[di], ret: x - COST - m }); }
    });
    return obs;
  }
  const mainHi = HOLD.indexOf(MAIN_HOLD);
  const candidates = ideas.filter(i => !i.control).length;
  const tCrit = bonferroniT(candidates);

  const firstDay = days.find(d => d >= ARENA_FROM) ?? "—";
  out(`── 选股擂台：${ideas.length} 个思路同一口径比（${firstDay} ~ ${days[D - 1]}，耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s）──`);
  out(`  可选范围：非 ST、上市满 ${UNIVERSE.minBars} 根、20 日均成交额 ≥ ${MIN_AMT / 1e4} 万、股价 ≥ ${UNIVERSE.minPrice} 元（共 ${universeDays} 个票日）；每个思路每天取分数最高的 ${TOP} 只`);
  out(`  买卖：收盘后选、次日买，持有 k 天同口径卖。早盘 ≈ 次日 (开+高+低+收)/4，尾盘 ≈ 次日收盘（日线近似你的 10:40 / 14:30）；` +
    `一字涨停买不进，收盘封板尾盘买不进；扣 ${COST}%，减同口径全市场等权`);
  out(`  训练段 ~2024-12-31 / 验证段 2025 起。主口径（事先定死）：尾盘买、持有 ${MAIN_HOLD} 天。` +
    `过线 = 验证段 t ≥ ${tCrit.toFixed(2)}（${candidates} 个思路的 Bonferroni 门槛）且训练段为正；对照组不参与`);
  out(`  排雷：180 天内公司被立案 / 处罚 / 年报非标审计，未来 30 天解禁 ≥ 流通股 5%，处在减持计划窗口 —— 先剔除再取前 ${TOP}（「预亏」只观察不剔，见下方排雷本身）`);

  out(`\n  ${padW("思路", 22)}${padW("天数", 6)}${padW("训练段", 16)}${padW("验证段", 16)}${padW("排雷后验证段", 16)}判定`);
  const ranked = ideas.map((idea, ii) => {
    const h = halvesStat(obsOf(books[ii].raw, "pm", mainHi), TEST_FROM);
    const hc = halvesStat(obsOf(books[ii].clean, "pm", mainHi), TEST_FROM);
    return { idea, ii, h, hc };
  }).sort((a, b) => {
    // 验证段样本太少（< 20 天）的排到最后：均值再高也说明不了什么
    const thin = (x: typeof a) => x.h.second.mean === null || x.h.second.nDays < 20;
    if (thin(a) !== thin(b)) return thin(a) ? 1 : -1;
    return (b.h.second.mean ?? -1e9) - (a.h.second.mean ?? -1e9);
  });
  const passed: string[] = [];
  const stat = (x: ClusteredStat) => ({ mean: x.mean, t: x.t, nDays: x.nDays });
  const snapshot: ArenaSnapshot = { asOf: days[D - 1], tCrit, mainHold: MAIN_HOLD, ideas: [] };
  for (const { idea, ii, h, hc } of ranked) {
    const ok = (s: typeof h) => s.first.mean !== null && s.first.mean > 0 && s.second.t !== null && s.second.t >= tCrit;
    const near = (s: typeof h) => s.first.mean !== null && s.first.mean > 0 && s.second.t !== null && s.second.t >= 2;
    const verdict = idea.control ? "对照" : ok(h) || ok(hc) ? "过线" : near(h) || near(hc) ? "接近（t≥2）" : "";
    if (verdict === "过线") passed.push(idea.name);
    const fmt = idea.fmt ?? ((x: number) => x.toFixed(2));
    const clean = [...books[ii].clean[D - 1].rows].sort((a, b) => b.score - a.score);
    const cleanCodes = new Set(clean.map(r => r.code));
    snapshot.ideas.push({
      id: idea.id, name: idea.name, why: idea.why, control: idea.control === true,
      verdict: verdict === "接近（t≥2）" ? "接近" : verdict,
      train: stat(h.first), test: stat(h.second), testClean: stat(hc.second),
      picks: clean.map(r => ({ code: r.code, score: r.score, basis: fmt(r.score) })),
      dropped: [...books[ii].raw[D - 1].rows].sort((a, b) => b.score - a.score)
        .filter(r => !cleanCodes.has(r.code)).map(r => ({ code: r.code, tags: lastTags.get(r.code) ?? [] })),
    });
    out(`  ${padW(idea.name, 22)}${padW(String(h.all.nDays), 6)}${padW(cell(h.first), 16)}${padW(cell(h.second), 16)}${padW(cell(hc.second), 16)}${verdict}`);
  }

  // 参考：其余持有期与早盘口径（只看验证段）
  out(`\n  · 参考（验证段，非主口径，不据此判过线）：`);
  out(`  ${padW("思路", 22)}${HOLD.map(k => padW(`尾盘 T+${k}`, 16)).join("")}${HOLD.map(k => padW(`早盘 T+${k}`, 16)).join("")}`);
  for (const { idea, ii } of ranked) {
    const cells = E.slice().reverse().flatMap(e => HOLD.map((_, hi) => padW(cell(halvesStat(obsOf(books[ii].raw, e, hi), TEST_FROM).second), 16)));
    out(`  ${padW(idea.name, 22)}${cells.join("")}`);
  }

  // 排雷本身
  out(`\n  · 排雷本身：可选范围里被标记的票之后跑输多少（尾盘买，全段；负 = 该排）`);
  for (const t of RISK_TAGS) {
    const rows = riskObs.get(t)!;
    const cells = [1, 3, 10].map(k => {
      const hi = HOLD.indexOf(k as typeof HOLD[number]);
      const obs: DayObs[] = [];
      for (const r of rows) { const m = bench("pm", hi, r.di); const x = r.ret[hi]; if (m !== null && x !== null) obs.push({ day: days[r.di], ret: x - m }); }
      const s = clusteredStat(obs);
      return padW(`T+${k} ${cell(s)}`, 22);
    });
    out(`  ${padW(SCREEN_TAGS.has(t) ? t : `${t}(观察)`, 12)}${padW(`${rows.length} 票日`, 12)}${cells.join("")}`);
  }
  if (events.size === 0) out(`  （立案 / 处罚 / 非标审计还没有数据：夜间任务第一次跑会从 2022 年起回补，约 4 分钟）`);

  out(
    `\n判读：只认主口径的「过线」—— 那是训练段为正、验证段在多重比较校正后仍显著的思路，可以做成影子盘变体上实盘检验。` +
    `「接近」先记着，看之后的报告还在不在。对照组是现行风格，新思路要比它好才有意义。` +
    `排雷那节为负且 t 显著，说明剔除这些票本身有用；「排雷后验证段」比原始好，说明该叠加到选股上。` +
    `\n  目前过线：${passed.length ? passed.join("、") : "无"}`
  );
  return snapshot;
}
