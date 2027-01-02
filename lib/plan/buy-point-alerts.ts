/**
 * 买卖点飞书提醒：每个交易日尾盘（14:45 之后的第一轮盘中采集）把自选 + 持仓逐只现算一遍
 * 「算买点」（视频三法 + 超哥信号），今天这根上有信号的推一条通知。
 * 通知走 pushNotification → pushOutbound，已配 PANTRADER_PUSH_FEISHU 就会到飞书群机器人。
 *
 * 为什么是尾盘一次而不是每 5 分钟：这些信号都按日线收盘判（中阳线、长上影、放量），
 * 盘中一根没走完的 K 线会反复出现又消失，每轮都推就是刷屏。14:45 之后 K 线基本定型，
 * 回看口径也是"当天尾盘买"，提醒与回测一致，看到还来得及下单。
 *
 * 推什么：
 *   个股买点：确认（成立 / 待次日量）、恐慌、止跌、拔葱、指路、阴买；昨天待确认的阳线今天续量成立也推。
 *   个股卖点：出货?（持仓票标出来）。
 *   大盘：恐慌、共振、冰点、双杀、震荡起 —— 每天一条，不跟着每只票重复。
 * 同一只票同一天只推一条（dedupeKey），重启或手动补跑不会重复。
 *
 * 这些信号系统没验证过能赚钱（研究报告 buy:points 一节在测），通知里写明了。
 */
import type { Db } from "@/lib/db";
import { getMeta, setMeta } from "@/lib/data/meta";
import { shanghaiTs } from "@/lib/data/clock";
import { createClient } from "@/lib/data/client";
import { pushNotification } from "@/lib/ui/notify";
import { liveBuyPoints, loadMarketContext, type BuyPointsPayload } from "@/lib/ui/adapters/buy-points";

export const ALERT_FROM = "14:45";
const META_KEY = "buy_point_alert_date";
/** 一次最多扫多少只（新浪 350ms 一只，40 只约 15 秒） */
export const ALERT_MAX = 40;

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

/** 自选在前、持仓在后，去重，截到上限 */
export function alertCodes(db: Db, max = ALERT_MAX): { codes: string[]; held: Set<string>; truncated: number } {
  const watch = (db.prepare(`SELECT code FROM watchpool WHERE active = 1 ORDER BY added_at`).all() as Array<{ code: string }>).map(r => String(r.code));
  const heldList = (db.prepare(`SELECT DISTINCT code FROM position WHERE qty > 0`).all() as Array<{ code: string }>).map(r => String(r.code));
  const all = [...new Set([...heldList, ...watch])].filter(c => /^\d{6}$/.test(c));
  return { codes: all.slice(0, max), held: new Set(heldList), truncated: Math.max(0, all.length - max) };
}

/**
 * 守护进程每轮盘中采集后调用：不到 14:45、今天已推过、不是交易日快照时直接返回。
 * 出错只记日志，不影响采集。
 */
export async function maybeBuyPointAlerts(db: Db, now = new Date()): Promise<{ ran: boolean; notified: number; reason: string }> {
  const ts = shanghaiTs(now);
  const today = ts.slice(0, 10), hm = ts.slice(11, 16);
  if (hm < ALERT_FROM || hm > "15:30") return { ran: false, notified: 0, reason: "不在尾盘时段" };
  if (getMeta(db, META_KEY) === today) return { ran: false, notified: 0, reason: "今天已扫过" };
  setMeta(db, META_KEY, today);   // 先记上：出错也不在这一天反复重扫
  const { codes, held, truncated } = alertCodes(db);
  if (codes.length === 0) return { ran: true, notified: 0, reason: "自选和持仓都是空的" };

  const client = createClient("sina", { minIntervalMs: 350 });
  const ctx = await loadMarketContext(db, now, client);
  const payloads: BuyPointsPayload[] = [];
  for (const c of codes) {
    try { payloads.push(await liveBuyPoints(db, c, now, { ctx, client })); } catch { /* 单只失败跳过 */ }
  }
  const names = new Map((db.prepare(`SELECT code, name FROM security WHERE code IN (${codes.map(() => "?").join(",")})`).all(...codes) as Array<{ code: string; name: string }>)
    .map(r => [r.code, r.name]));
  const alerts = buildAlerts(payloads, today, names, held);
  let notified = 0;
  for (const a of alerts) {
    if (pushNotification(db, { kind: "buy_point", severity: "warn", title: a.title, body: a.body, dedupeKey: a.dedupeKey })) notified++;
  }
  return { ran: true, notified, reason: `扫了 ${payloads.length} 只${truncated > 0 ? `（超上限截掉 ${truncated} 只）` : ""}，推送 ${notified} 条` };
}
