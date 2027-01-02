import type Database from "better-sqlite3";
import { createSqliteView } from "@/lib/pit/sqlite-view";
import { createClient } from "@/lib/data/client";
import { fetchSinaKlineBySymbol, marketSymbol, type Bar } from "@/lib/data/sources/sina";
import { boardOf } from "@/lib/data/sources/eastmoney";
import { intradayMood } from "@/lib/sentiment/intraday";
import { shanghaiTs } from "@/lib/data/clock";
import {
  computeBuyPoints, RESONANCE_INDICES, type BuyPointResult, type DayBar,
} from "@/lib/signals/buy-points";
import { computeChaoge, type Breadth, type ChaogeResult } from "@/lib/signals/chaoge";

/**
 * 看图时现算买点：库里的日线做历史，新浪日线补上"今天这根"（盘中就是此刻的 OHLCV）。
 *
 * 为什么不直接全用新浪：新浪日线不复权，除权那天会凭空多出一根"大跌"，恐慌买点会被它误触发。
 * 所以历史用库里的后复权，只把新浪比库新的那几根接在后面：
 * 按两边共同的最后一天把新浪价格缩放到后复权口径，涨跌幅不变。
 *
 * 联网失败不报错：退回只用库里的日线，界面上标明"未取到实时"。
 */

type Db = Database.Database;

export interface BuyPointsPayload extends BuyPointResult {
  code: string;
  /** 个股 / 各指数的新浪实时日线是否取到（取到但不比库新 = 库已是最新） */
  live: Record<string, boolean>;
  /** 今天的跌停家数来自盘中快照时给出，便于核对 */
  limitDownToday: number | null;
  /** 个股倒数第二根 K 线的日期（判断"昨天的确认阳线今天续量"用） */
  prevDate: string | null;
  note: string;
  /** 超哥其他视频的信号（冰点 / 双杀 / 单边震荡 / 拔葱 / 指路 / 阴买 / 出货?） */
  chaoge: ChaogeResult;
}

const HIST = 200;

function fromDb(db: Db, code: string, asOf: string): DayBar[] {
  const view = createSqliteView(db, asOf);
  return view.adjBars(code, HIST).map(b => ({ date: b.date, o: b.o, h: b.h, l: b.l, c: b.c, vol: b.vol }));
}

/** 把新浪比库新的 K 线接到库序列后面（按共同最后一天缩放价格） */
export function appendLive(hist: DayBar[], live: Bar[]): { bars: DayBar[]; appended: boolean } {
  const lv = live.map(b => ({ date: b.ts.slice(0, 10), o: b.o, h: b.h, l: b.l, c: b.c, vol: b.vol }))
    .filter(b => b.c > 0);
  if (hist.length === 0) return { bars: lv, appended: lv.length > 0 };
  const last = hist[hist.length - 1];
  const anchor = lv.find(b => b.date === last.date);
  const newer = lv.filter(b => b.date > last.date);
  if (!anchor || newer.length === 0) return { bars: hist, appended: false };
  const k = last.c / anchor.c;
  return {
    bars: [...hist, ...newer.map(b => ({ ...b, o: b.o * k, h: b.h * k, l: b.l * k, c: b.c * k }))],
    appended: true,
  };
}

function sentimentRows(db: Db) {
  return db.prepare(
    "SELECT date, dt, up, down, flat, avg_pct FROM sentiment_daily ORDER BY date DESC LIMIT 400"
  ).all() as Array<{ date: string; dt: number; up: number; down: number; flat: number; avg_pct: number | null }>;
}

/** 大盘那一半（四指数日线 + 跌停家数 + 涨跌家数）：扫多只票时只取一次 */
export interface MarketContext {
  ts: string;
  indices: Record<string, DayBar[]>;
  limitDown: Map<string, number>;
  breadth: Map<string, Breadth>;
  limitDownToday: number | null;
  live: Record<string, boolean>;
}

type SinaClient = ReturnType<typeof createClient>;

async function loadBars(db: Db, client: SinaClient, ts: string, dbCode: string, symbol: string, live: Record<string, boolean>): Promise<DayBar[]> {
  const hist = fromDb(db, dbCode, ts);
  try {
    const got = await fetchSinaKlineBySymbol(client, symbol, 240, 10);
    const r = appendLive(hist, got);
    live[dbCode] = true;
    return r.bars;
  } catch {
    live[dbCode] = false;
    return hist;
  }
}

export async function loadMarketContext(db: Db, now = new Date(), client: SinaClient = createClient("sina", { minIntervalMs: 350 })): Promise<MarketContext> {
  const ts = shanghaiTs(now);
  const today = ts.slice(0, 10);
  const live: Record<string, boolean> = {};
  const indices: Record<string, DayBar[]> = {};
  for (const s of RESONANCE_INDICES) indices[s] = await loadBars(db, client, ts, s, s, live);

  const rows = sentimentRows(db);
  const limitDown = new Map(rows.map(r => [r.date, r.dt]));
  const breadth = new Map<string, Breadth>(rows.map(r => [r.date, { up: r.up, down: r.down, flat: r.flat, avgPct: r.avg_pct }]));
  let limitDownToday: number | null = null;
  if (!limitDown.has(today)) {
    const m = intradayMood(db, ts);
    if (m.now !== null && m.now.ts.slice(0, 10) === today) {
      limitDownToday = m.now.limitDown;
      limitDown.set(today, m.now.limitDown);
      breadth.set(today, { up: m.now.up, down: m.now.down, flat: m.now.flat, avgPct: m.now.avgPct });
    }
  } else {
    limitDownToday = limitDown.get(today) ?? null;
  }
  return { ts, indices, limitDown, breadth, limitDownToday, live };
}

export async function liveBuyPoints(
  db: Db, code: string, now = new Date(),
  opts: { ctx?: MarketContext; client?: SinaClient } = {},
): Promise<BuyPointsPayload> {
  const client = opts.client ?? createClient("sina", { minIntervalMs: 350 });
  const ctx = opts.ctx ?? await loadMarketContext(db, now, client);
  const live: Record<string, boolean> = {};
  const stock = await loadBars(db, client, ctx.ts, code, marketSymbol(code), live);
  Object.assign(live, ctx.live);

  const b = boardOf(code);
  const r = computeBuyPoints({ stock, board: b, indices: ctx.indices, limitDown: ctx.limitDown });
  const chaoge = computeChaoge({ stock, board: b, indices: ctx.indices, breadth: ctx.breadth });
  const missing = Object.entries(live).filter(([, v]) => !v).map(([k]) => k);
  return {
    ...r, code, live, limitDownToday: ctx.limitDownToday, chaoge,
    prevDate: stock.length >= 2 ? stock[stock.length - 2].date : null,
    note: missing.length === 0 ? "已接上新浪实时日线（盘中 = 此刻）"
      : `这些序列未取到实时，只用库里日线：${missing.join("、")}`,
  };
}
