/**
 * 提醒信号事后对账：大盘反转 / 个股超跌反包，盘后结算 T+1 / T+3（表结构与口径见 migration 040）。
 *
 * 数据来源只有 decision_log + 行情，**不改盘中热路径**：
 *   - 提醒时刻与代码早已写在 decision_log 里；
 *   - 参考价事后从 quote_snapshot 取提醒时刻之前的最后一张（快照不清理，回填历史也能取到）；
 *   - 规则版本取 extra.ruleVersion，没有的按特征推断（见 ruleVersionOf）。
 *
 * 幂等：同一信号只建一行（decision_id 取同信号最早那条），已结算的不再动；
 * 数据没到（T+k 日线还没落库）的留 pending 明晚再来，绝不猜价；
 * 信号日之后 20 个交易日还拿不到价（长期停牌、退市）的标 no_data，不再重试。
 */
import type { Db } from "@/lib/db";
import { adjFactorOn, resolvePx, tradingDayOffset } from "@/lib/ledger/reconcile";
import {
  clusteredStat, excessVs, halvesStat, type ClusteredStat, type DayObs, type HalvesStat,
} from "@/lib/stats/clustered";

export const OUTCOME_EVENTS = ["stock_reversal", "reversal", "bounce_trap"] as const;
export type OutcomeEvent = typeof OUTCOME_EVENTS[number];
export const HORIZONS = [1, 3] as const;
/** 超过这么多交易日还结不出来，标 no_data 不再重试 */
const GIVE_UP_DAYS = 20;
/** 等权市场收益里剔除的异常值（复权写坏、新股首日等）：3 日内涨跌超过 ±100% 不可能是真的 */
const MKT_OUTLIER = 1.0;

function hasTable(db: Db, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

/**
 * 规则版本。新留痕的行 extra 里带 ruleVersion；之前的按特征推断：
 * 个股反包 extra 有 score 字段的是 2026-12-21 重做后的口径，没有的是旧口径；
 * 大盘反转按日期：12-04 之后的是 2026-12-04 版。
 */
export function ruleVersionOf(event: string, extraJson: string | null, day = ""): string {
  let extra: Record<string, unknown> = {};
  try { extra = extraJson ? JSON.parse(extraJson) : {}; } catch { /* 坏 JSON 当空 */ }
  if (typeof extra.ruleVersion === "string" && extra.ruleVersion) return extra.ruleVersion;
  if (event === "stock_reversal") return "score" in extra ? "2026-12-21" : "legacy";
  // 大盘反转 12-04 夜里改过口径（1c3857b），之后到写入版本号之前的留痕都是这一版
  if (event === "reversal" && day > "2026-12-04") return "2026-12-04";
  return "legacy";
}

/** 全市场等权收益（百分点）：d0 收盘 → d1 收盘，后复权。缓存在调用方传入的 Map 里 */
export function marketReturn(db: Db, d0: string, d1: string, cache?: Map<string, number | null>): number | null {
  const key = `${d0}|${d1}`;
  if (cache?.has(key)) return cache.get(key) ?? null;
  const rows = db.prepare(
    `SELECT a.c c0, COALESCE(a.adj_factor, 1.0) f0, b.c c1, COALESCE(b.adj_factor, 1.0) f1
       FROM kline_daily a JOIN kline_daily b ON b.code = a.code AND b.date = ?
      WHERE a.date = ? AND a.c > 0 AND b.c > 0`
  ).all(d1, d0) as Array<{ c0: number; f0: number; c1: number; f1: number }>;
  let s = 0, n = 0;
  for (const r of rows) {
    // 与 repairAdjFactorSeries 同一条自愈：非 1 台阶之后的 1.0 是写坏的，顺延前值
    const f1 = r.f1 === 1 && r.f0 !== 1 ? r.f0 : r.f1;
    const x = (r.c1 * f1) / (r.c0 * r.f0) - 1;
    if (!Number.isFinite(x) || Math.abs(x) > MKT_OUTLIER) continue;
    s += x; n++;
  }
  const out = n === 0 ? null : (s / n) * 100;
  cache?.set(key, out);
  return out;
}

/** 提醒时刻之前（含）当日最后一张快照价，后复权 */
function snapshotRef(db: Db, code: string, day: string, sigTs: string): number | null {
  const r = db.prepare(
    `SELECT price FROM quote_snapshot
      WHERE code = ? AND ts >= ? AND ts <= ? AND price > 0
      ORDER BY ts DESC LIMIT 1`
  ).get(code, `${day} 00:00:00`, sigTs) as { price: number } | undefined;
  return r ? r.price * adjFactorOn(db, code, day) : null;
}

/** 某日收盘（后复权），只认日线 —— 快照价是盘中价，拿来当收盘会偷偷改口径 */
function dailyClose(db: Db, code: string, day: string): number | null {
  const r = resolvePx(db, code, day);
  return r !== null && r.source === "kline_daily" ? r.px : null;
}

export interface SettleReport {
  /** 新建的对账行 */
  created: number;
  /** 本次结算完成（T+3 也有了）的行 */
  settled: number;
  /** 仍在等数据的行 */
  pending: number;
  /** 放弃的行 */
  noData: number;
}

/**
 * 盘后结算。asOf = 最后一个日线已落库的交易日（夜间 job 传当天）。
 * 未迁移的库（没有 signal_outcome / decision_log）直接返回全 0，不抛。
 */
export function settleSignalOutcomes(db: Db, asOf: string): SettleReport {
  const rep: SettleReport = { created: 0, settled: 0, pending: 0, noData: 0 };
  if (!hasTable(db, "signal_outcome") || !hasTable(db, "decision_log")) return rep;

  // ① 建行：同一信号（事件 + 日 + 去重键/代码）只取最早那条留痕
  const marks = OUTCOME_EVENTS.map(() => "?").join(",");
  const fresh = db.prepare(
    `SELECT MIN(d.id) id FROM decision_log d
      WHERE d.event IN (${marks}) AND d.day <= ?
      GROUP BY d.event, d.day, COALESCE(d.dedupe_key, d.code, '')`
  ).all(...OUTCOME_EVENTS, asOf) as Array<{ id: number }>;
  const known = db.prepare(`SELECT 1 FROM signal_outcome WHERE decision_id = ?`);
  const getLog = db.prepare(`SELECT id, ts, day, event, code, extra FROM decision_log WHERE id = ?`);
  const ins = db.prepare(
    `INSERT OR IGNORE INTO signal_outcome (decision_id, event, code, day, sig_ts, rule_version, ref_px, ref_kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const { id } of fresh) {
    if (known.get(id)) continue;
    const d = getLog.get(id) as { id: number; ts: string; day: string; event: string; code: string | null; extra: string | null };
    let ref: number | null = null, kind: string | null = null;
    if (d.code) {
      ref = snapshotRef(db, d.code, d.day, d.ts);
      kind = ref === null ? null : "snapshot";
      if (ref === null) {
        ref = dailyClose(db, d.code, d.day);
        kind = ref === null ? null : "close";
      }
    } else {
      kind = "close";
    }
    ins.run(d.id, d.event, d.code, d.day, d.ts, ruleVersionOf(d.event, d.extra, d.day), ref, kind);
    rep.created++;
  }

  // ② 结算 pending
  const pend = db.prepare(
    `SELECT decision_id, event, code, day, ref_px FROM signal_outcome WHERE status = 'pending' ORDER BY day`
  ).all() as Array<{ decision_id: number; event: string; code: string | null; day: string; ref_px: number | null }>;
  const upd = db.prepare(
    `UPDATE signal_outcome SET ret_1 = ?, cc_1 = ?, mkt_1 = ?, ret_3 = ?, cc_3 = ?, mkt_3 = ?,
            ref_px = COALESCE(ref_px, ?), ref_kind = COALESCE(ref_kind, ?), status = ?, settled_at = ?
      WHERE decision_id = ?`
  );
  const mktCache = new Map<string, number | null>();
  const now = new Date().toISOString();
  for (const p of pend) {
    const vals: Record<number, { ret: number | null; cc: number | null; mkt: number | null }> = {};
    let ref = p.ref_px;
    let refKind: string | null = null;
    const c0 = p.code ? dailyClose(db, p.code, p.day) : null;
    if (p.code && ref === null && c0 !== null) { ref = c0; refKind = "close"; }
    let complete = true;
    for (const k of HORIZONS) {
      const dk = tradingDayOffset(db, p.day, k);
      if (dk === null || dk > asOf) { complete = false; vals[k] = { ret: null, cc: null, mkt: null }; continue; }
      const mkt = marketReturn(db, p.day, dk, mktCache);
      if (p.code) {
        const ck = dailyClose(db, p.code, dk);
        if (ck === null || ref === null || c0 === null || mkt === null) {
          complete = false; vals[k] = { ret: null, cc: null, mkt }; continue;
        }
        vals[k] = { ret: (ck / ref - 1) * 100, cc: (ck / c0 - 1) * 100, mkt };
      } else {
        if (mkt === null) { complete = false; vals[k] = { ret: null, cc: null, mkt: null }; continue; }
        vals[k] = { ret: mkt, cc: mkt, mkt };
      }
    }
    let status = complete ? "settled" : "pending";
    if (!complete) {
      const giveUp = tradingDayOffset(db, p.day, GIVE_UP_DAYS);
      if (giveUp !== null && giveUp <= asOf) status = "no_data";
    }
    upd.run(
      vals[1].ret, vals[1].cc, vals[1].mkt, vals[3].ret, vals[3].cc, vals[3].mkt,
      ref, refKind, status, status === "pending" ? null : now, p.decision_id
    );
    if (status === "settled") rep.settled++;
    else if (status === "no_data") rep.noData++;
    else rep.pending++;
  }
  return rep;
}

export interface OutcomeRow {
  event: string; code: string | null; day: string; ruleVersion: string; refKind: string | null;
  ret1: number | null; cc1: number | null; mkt1: number | null;
  ret3: number | null; cc3: number | null; mkt3: number | null;
  status: string;
}

export function readOutcomes(db: Db, opts: { event?: string; since?: string } = {}): OutcomeRow[] {
  if (!hasTable(db, "signal_outcome")) return [];
  const rows = db.prepare(
    `SELECT event, code, day, rule_version, ref_kind, ret_1, cc_1, mkt_1, ret_3, cc_3, mkt_3, status
       FROM signal_outcome
      WHERE (? IS NULL OR event = ?) AND (? IS NULL OR day >= ?)
      ORDER BY day, decision_id`
  ).all(opts.event ?? null, opts.event ?? null, opts.since ?? null, opts.since ?? null) as any[];
  return rows.map(r => ({
    event: r.event, code: r.code, day: r.day, ruleVersion: r.rule_version, refKind: r.ref_kind,
    ret1: r.ret_1, cc1: r.cc_1, mkt1: r.mkt_1, ret3: r.ret_3, cc3: r.cc_3, mkt3: r.mkt_3,
    status: r.status,
  }));
}

export interface OutcomeGroupReport {
  event: string;
  ruleVersion: string;
  pending: number;
  /** T+1 绝对（从参考价） */
  t1: ClusteredStat;
  /** T+3 绝对（从参考价），含前后两段 */
  t3: HalvesStat;
  /** T+3 超额（信号日收盘起，减同日等权市场）；大盘信号无超额，为 null */
  t3Excess: HalvesStat | null;
}

/** 按 事件 × 规则版本 分组出对账统计（按日聚类口径） */
export function outcomeReport(rows: readonly OutcomeRow[]): OutcomeGroupReport[] {
  const groups = new Map<string, OutcomeRow[]>();
  for (const r of rows) {
    const k = `${r.event}\u0000${r.ruleVersion}`;
    const g = groups.get(k);
    if (g) g.push(r); else groups.set(k, [r]);
  }
  const out: OutcomeGroupReport[] = [];
  for (const [k, g] of groups) {
    const [event, ruleVersion] = k.split("\u0000");
    const t1: DayObs[] = g.filter(r => r.ret1 !== null).map(r => ({ day: r.day, ret: r.ret1 as number }));
    const t3: DayObs[] = g.filter(r => r.ret3 !== null).map(r => ({ day: r.day, ret: r.ret3 as number }));
    const isStock = g.some(r => r.code !== null);
    let t3Excess: HalvesStat | null = null;
    if (isStock) {
      const cc: DayObs[] = g.filter(r => r.cc3 !== null && r.mkt3 !== null).map(r => ({ day: r.day, ret: r.cc3 as number }));
      const bench = new Map<string, number>();
      for (const r of g) if (r.mkt3 !== null) bench.set(r.day, r.mkt3);
      t3Excess = halvesStat(excessVs(cc, bench));
    }
    out.push({
      event, ruleVersion,
      pending: g.filter(r => r.status === "pending").length,
      t1: clusteredStat(t1), t3: halvesStat(t3), t3Excess,
    });
  }
  return out.sort((a, b) => a.event.localeCompare(b.event) || a.ruleVersion.localeCompare(b.ruleVersion));
}
