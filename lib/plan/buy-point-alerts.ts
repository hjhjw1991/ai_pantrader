/**
 * 买卖点飞书提醒：每个交易日尾盘（14:45 之后的第一轮盘中采集）全市场现算一遍
 * 「算买点」（视频三法 + 超哥信号），今天这根上有信号的推通知。
 * 通知走 pushNotification → pushOutbound，已配 PANTRADER_PUSH_FEISHU 就会到飞书群机器人。
 *
 * 数据：历史用库里的复权日线，今天这根用腾讯批量行情（60 只一批，全市场约 90 次请求、一分钟内），
 * 按昨收把今天的价格缩放到复权口径。不逐只调新浪 K 线 —— 那样一只 0.35 秒，全市场要半小时。
 *
 * 为什么是尾盘一次而不是每 5 分钟：这些信号都按日线收盘判（中阳线、长上影、放量），
 * 盘中一根没走完的 K 线会反复出现又消失，每轮都推就是刷屏。14:45 之后 K 线基本定型，
 * 回看口径也是"当天尾盘买"，提醒与回测一致，看到还来得及下单。
 *
 * 推什么：
 *   自选 + 持仓（不限只数）：每只有信号的票一条 ——
 *     买点：确认（成立 / 待次日量）、恐慌、止跌、拔葱、指路、阴买；昨天待确认的阳线今天续量成立也推。
 *     卖点：出货? —— 只推持仓票，没持有的票卖点没用。
 *   其余全市场：汇总成一条，每类买点给只数和成交额最大的前几只（止跌太多只给只数；ST 不要）。
 *   大盘：恐慌、共振、冰点、双杀、震荡起 —— 每天一条。
 * dedupeKey 保证同一天不重复推，重启或手动补跑也一样。
 *
 * 这些信号系统没验证过能赚钱（研究报告 buy:points 一节在测），通知里写明了。
 */
import type { Db } from "@/lib/db";
import { getMeta, setMeta } from "@/lib/data/meta";
import { shanghaiTs } from "@/lib/data/clock";
import { createClient } from "@/lib/data/client";
import { boardOf } from "@/lib/data/sources/eastmoney";
import { chunk, fetchGtimgBatch, GTIMG_BATCH_SIZE, type Quote } from "@/lib/data/sources/tencent";
import { createSqliteView } from "@/lib/pit/sqlite-view";
import { pushNotification } from "@/lib/ui/notify";
import { loadMarketContext, type BuyPointsPayload } from "@/lib/ui/adapters/buy-points";
import { computeBuyPoints, marketBuyPoints, type DayBar } from "@/lib/signals/buy-points";
import { computeChaoge, marketChaoge } from "@/lib/signals/chaoge";

export const ALERT_FROM = "14:45";
const META_KEY = "buy_point_alert_date";
/** 全市场汇总里每类最多列几只 */
export const SCAN_TOP = 8;
const HIST = 200;

export interface Alert {
  dedupeKey: string;
  title: string;
  body: string;
  side: "买" | "卖" | "市";
}

const STOCK_BUY = new Set(["恐慌", "止跌", "拔葱", "指路", "阴买"]);

/** 纯函数：从各票的现算结果里挑出今天该推的 */
export function buildAlerts(
  payloads: BuyPointsPayload[], today: string, names: Map<string, string>, held: Set<string>,
): Alert[] {
  const out: Alert[] = [];
  const foot = "（系统未验证这些信号能赚钱，只作提醒）";

  // 大盘：取任意一只的结果（大盘信号与个股无关）
  const any = payloads[0];
  if (any) {
    const m = [
      ...any.points.filter(p => p.scope === "大盘" && p.date === today).map(p => `${p.kind}：${p.note}`),
      ...any.chaoge.signals.filter(s => s.scope === "大盘" && s.date === today).map(s => `${s.kind === "冰点" ? `冰点第${s.n}天` : s.kind}：${s.note}`),
    ];
    if (m.length > 0) {
      out.push({
        dedupeKey: `bp:${today}:market`, side: "市",
        title: `大盘信号 ${today}：${m.map(x => x.split("：")[0]).join("、")}`,
        body: [...m, any.chaoge.regime ? `当前行情：${any.chaoge.regime}（${any.chaoge.regimeNote}）` : "", foot].filter(Boolean).join("\n"),
      });
    }
  }

  for (const p of payloads) {
    if (p.asOf !== today) continue;   // 今天这根没接上（停牌 / 新浪没取到），不拿昨天的冒充
    const buys: string[] = [], sells: string[] = [];
    for (const x of p.points) {
      if (x.scope !== "个股") continue;
      if (x.date === today) {
        if (x.kind === "确认" && x.state !== "量未持续") buys.push(`确认买点（${x.state === "成立" ? "成立" : "明天看量"}）：${x.note}`);
        else if (STOCK_BUY.has(x.kind)) buys.push(`${x.kind}：${x.note}`);
      }
    }
    // 昨天待确认、今天续量成立：确认点的日期是前一根，状态今天才定
    const prevConfirm = p.points.filter(x => x.scope === "个股" && x.kind === "确认" && x.date < today).at(-1);
    if (prevConfirm && prevConfirm.state === "成立" && p.prevDate === prevConfirm.date) {
      buys.push(`昨日确认阳线今天续量，确认成立：${prevConfirm.note}`);
    }
    for (const s of p.chaoge.signals) {
      if (s.scope !== "个股" || s.date !== today) continue;
      if (s.side === "卖" && !held.has(p.code)) continue;
      (s.side === "卖" ? sells : buys).push(`${s.kind}：${s.note}`);
    }
    if (buys.length === 0 && sells.length === 0) continue;
    const name = names.get(p.code) ?? "";
    const tag = held.has(p.code) ? "（持仓）" : "";
    const head = sells.length > 0 && buys.length === 0 ? "卖点" : buys.length > 0 && sells.length === 0 ? "买点" : "买卖点";
    const kinds = [...buys, ...sells].map(x => x.split("：")[0].replace(/（.*）/, ""));
    out.push({
      dedupeKey: `bp:${today}:${p.code}`, side: sells.length > 0 ? "卖" : "买",
      title: `${head} ${name ? `${name} ` : ""}${p.code}${tag}：${kinds.join("、")}`,
      body: [...buys.map(x => `买 · ${x}`), ...sells.map(x => `卖 · ${x}`), foot].join("\n"),
    });
  }
  return out;
}

/** 全市场汇总（自选 / 持仓以外的票）：每类买点只数 + 成交额前几只 */
export interface ScanHit { code: string; name: string; amount: number; kinds: string[] }

export function buildScanSummary(hits: ScanHit[], today: string, scanned: number, top = SCAN_TOP): Alert | null {
  const by = new Map<string, ScanHit[]>();
  for (const h of hits) {
    if (/ST/.test(h.name)) continue;
    for (const k of new Set(h.kinds)) { const a = by.get(k) ?? []; a.push(h); by.set(k, a); }
  }
  if (by.size === 0) return null;
  const order = ["确认买点", "恐慌", "拔葱", "指路", "阴买", "止跌"];
  const kinds = [...by.keys()].sort((a, b) => (order.indexOf(a) + 99) % 99 - (order.indexOf(b) + 99) % 99);
  const lines = kinds.map(k => {
    const xs = by.get(k)!.sort((a, b) => b.amount - a.amount);
    if (k === "止跌") return `止跌 ${xs.length} 只（太多不列）`;
    const list = xs.slice(0, top).map(x => `${x.name || x.code}(${x.code})`).join("、");
    return `${k} ${xs.length} 只：${list}${xs.length > top ? " …" : ""}`;
  });
  return {
    dedupeKey: `bp:${today}:scan`, side: "买",
    title: `全市场买点 ${today}：${kinds.map(k => `${k}${by.get(k)!.length}`).join("、")}`,
    body: [`扫了 ${scanned} 只（自选 / 持仓另推），每类按成交额列前 ${top}：`, ...lines, "（系统未验证这些信号能赚钱，只作提醒）"].join("\n"),
  };
}

/** 持仓 + 自选（去重），以及持仓集合 */
export function alertCodes(db: Db): { codes: string[]; held: Set<string> } {
  const watch = (db.prepare(`SELECT code FROM watchpool WHERE active = 1 ORDER BY added_at`).all() as Array<{ code: string }>).map(r => String(r.code));
  const heldList = (db.prepare(`SELECT DISTINCT code FROM position WHERE qty > 0`).all() as Array<{ code: string }>).map(r => String(r.code));
  return { codes: [...new Set([...heldList, ...watch])].filter(c => /^\d{6}$/.test(c)), held: new Set(heldList) };
}

/** 库里复权日线 + 腾讯今天这根（按昨收缩放到复权口径）。今天没交易 / 停牌返回只有历史 */
export function withToday(hist: DayBar[], q: Quote | undefined, today: string): DayBar[] {
  if (!q || hist.length === 0) return hist;
  const last = hist[hist.length - 1];
  if (last.date >= today) return hist;
  if (q.quoteTs.slice(0, 8) !== today.replace(/-/g, "")) return hist;
  if (!(q.price > 0 && q.open > 0 && q.high > 0 && q.low > 0 && q.prevClose > 0 && q.vol > 0)) return hist;
  const k = last.c / q.prevClose;
  return [...hist, { date: today, o: q.open * k, h: q.high * k, l: q.low * k, c: q.price * k, vol: q.vol }];
}

/** 一只票今天信号的种类（给全市场汇总用），口径同 buildAlerts 的买点部分 */
function todayBuyKinds(p: BuyPointsPayload, today: string): string[] {
  const out: string[] = [];
  for (const x of p.points) {
    if (x.scope !== "个股" || x.date !== today) continue;
    if (x.kind === "确认" && x.state !== "量未持续") out.push("确认买点");
    else if (STOCK_BUY.has(x.kind)) out.push(x.kind);
  }
  for (const s of p.chaoge.signals) if (s.scope === "个股" && s.date === today && s.side === "买") out.push(s.kind);
  return out;
}

/**
 * 守护进程每轮盘中采集后调用：不到 14:45、今天已推过时直接返回。
 * 出错只记日志，不影响采集。
 */
export async function maybeBuyPointAlerts(db: Db, now = new Date()): Promise<{ ran: boolean; notified: number; reason: string }> {
  const ts = shanghaiTs(now);
  const today = ts.slice(0, 10), hm = ts.slice(11, 16);
  if (hm < ALERT_FROM || hm > "15:30") return { ran: false, notified: 0, reason: "不在尾盘时段" };
  if (getMeta(db, META_KEY) === today) return { ran: false, notified: 0, reason: "今天已扫过" };
  setMeta(db, META_KEY, today);   // 先记上：出错也不在这一天反复重扫

  const view = createSqliteView(db, ts);
  const secs = view.universe().filter(s => /^[03468]\d{5}$|^92\d{4}$/.test(s.code));
  const names = new Map(secs.map(s => [s.code, s.name ?? ""]));
  const { codes: focus, held } = alertCodes(db);
  const all = [...new Set([...focus, ...secs.map(s => s.code)])];
  if (all.length === 0) return { ran: true, notified: 0, reason: "证券列表是空的" };

  // 今天这根：腾讯批量行情
  const tencent = createClient("tencent", { minIntervalMs: 200 });
  const quotes = new Map<string, Quote>();
  for (const part of chunk(all, GTIMG_BATCH_SIZE)) {
    try { for (const q of await fetchGtimgBatch(tencent, part)) quotes.set(q.code, q); } catch { /* 这一批失败跳过 */ }
  }
  if (quotes.size === 0) return { ran: true, notified: 0, reason: "腾讯行情一只都没取到" };

  const ctx = await loadMarketContext(db, now);
  const mBp = marketBuyPoints(ctx.indices, ctx.limitDown);
  const mCg = marketChaoge(ctx.indices, ctx.breadth);
  view.warmDailyBars?.(all, HIST);

  const focusSet = new Set(focus);
  const focusPayloads: BuyPointsPayload[] = [];
  const hits: ScanHit[] = [];
  let scanned = 0;
  for (const code of all) {
    const hist = view.adjBars(code, HIST).map(b => ({ date: b.date, o: b.o, h: b.h, l: b.l, c: b.c, vol: b.vol }));
    const stock = withToday(hist, quotes.get(code), today);
    if (stock.length < 80 || stock[stock.length - 1].date !== today) continue;
    scanned++;
    const board = boardOf(code);
    const r = computeBuyPoints({ stock, board, indices: ctx.indices, limitDown: ctx.limitDown }, undefined, mBp);
    const chaoge = computeChaoge({ stock, board, indices: ctx.indices, breadth: ctx.breadth }, undefined, mCg);
    const p: BuyPointsPayload = {
      ...r, code, live: {}, limitDownToday: ctx.limitDownToday, chaoge,
      prevDate: stock[stock.length - 2].date, note: "",
    };
    if (focusSet.has(code)) { focusPayloads.push(p); continue; }
    const kinds = todayBuyKinds(p, today);
    if (kinds.length > 0) hits.push({ code, name: names.get(code) ?? quotes.get(code)?.name ?? "", amount: quotes.get(code)?.amount ?? 0, kinds });
  }

  // 大盘那条由 buildAlerts 从第一只里取；自选为空时也要有一只带着大盘信号
  const carrier = focusPayloads[0] ?? (scanned > 0 ? { code: "", points: mBp.panic.concat(mBp.res), asOf: null, latest: [], pendingLeft: [], live: {}, limitDownToday: ctx.limitDownToday, prevDate: null, note: "", chaoge: { ...mCg, latest: [] } } as BuyPointsPayload : undefined);
  for (const p of focusPayloads) if (!names.has(p.code) && quotes.get(p.code)?.name) names.set(p.code, quotes.get(p.code)!.name);
  const alerts = buildAlerts(focusPayloads.length > 0 ? focusPayloads : carrier ? [carrier] : [], today, names, held);
  const summary = buildScanSummary(hits, today, scanned);
  if (summary) alerts.push(summary);

  let notified = 0;
  for (const a of alerts) {
    if (pushNotification(db, { kind: "buy_point", severity: "warn", title: a.title, body: a.body, dedupeKey: a.dedupeKey })) notified++;
  }
  return { ran: true, notified, reason: `全市场扫了 ${scanned} 只（自选 / 持仓 ${focusPayloads.length} 只），全市场买点 ${hits.length} 只，推送 ${notified} 条` };
}
