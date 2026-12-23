/**
 * 巨潮资讯公告全文检索（标题关键词）。只用于排雷事件（risk_event，042）。
 *
 * 接口：GET http://www.cninfo.com.cn/new/fulltextSearch/full
 *   searchkey、sdate、edate（YYYY-MM-DD）、isfulltext=false（只搜标题）、sortName=pubdate、
 *   pageNum（从 1 起）、pageSize（实测最大 30）。
 * 返回 { totalAnnouncement, announcements: [{ secCode, announcementId, announcementTime(ms), announcementTitle }] }，
 * 标题里命中的字被 <em> 包着。
 */
import type { SourceClient } from "@/lib/data/client";

export const CNINFO_PAGE_SIZE = 30;

export type RiskKind = "立案" | "处罚" | "非标审计" | "警示函";

/** 检索关键词 → 事件类别。同一条公告被两个词命中时按 ann_id 去重，先到先得 */
export const RISK_KEYWORDS: ReadonlyArray<readonly [string, RiskKind]> = [
  ["立案告知书", "立案"],
  ["行政处罚事先告知书", "处罚"],
  ["行政处罚决定书", "处罚"],
  ["虚假记载", "处罚"],
  ["非标准审计意见", "非标审计"],
  ["无法表示意见", "非标审计"],
  ["否定意见", "非标审计"],
  ["警示函", "警示函"],
];

export interface RiskEventRow {
  annId: string; code: string; date: string; kind: RiskKind; personal: boolean; title: string;
}

/** 这几类标题说的是事件了结，不是新的风险 */
const CLOSED = /结案|撤销|终止调查|不予处罚|解除|已消除/;
/** 当事人是个人：董监高、股东。标题里明说公司本身也收到的不算个人 */
const PERSON = /董事|监事|高级管理人员|高管|控股股东|实际控制人|股东|总经理|董事长|财务总监|董秘/;
const COMPANY = /公司及|公司和|公司与|本公司收到|公司收到|关于收到/;

export function shanghaiDate(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

export function parseRiskPage(text: string, kind: RiskKind): { rows: RiskEventRow[]; total: number; got: number } {
  const j = JSON.parse(text) as {
    totalAnnouncement?: number;
    announcements?: Array<{ secCode?: string; announcementId?: string; announcementTime?: number; announcementTitle?: string }> | null;
  };
  const list = j.announcements ?? [];
  const rows: RiskEventRow[] = [];
  for (const a of list) {
    const code = String(a.secCode ?? "");
    if (!/^[03468]\d{5}$|^92\d{4}$/.test(code)) continue;
    if (!a.announcementId || !Number.isFinite(a.announcementTime)) continue;
    const title = String(a.announcementTitle ?? "").replace(/<\/?em>/g, "");
    if (CLOSED.test(title)) continue;
    // 审计意见只对公司本身，「董事会关于…」不是说董事被查
    const personal = kind !== "非标审计" && PERSON.test(title) && !COMPANY.test(title);
    rows.push({ annId: String(a.announcementId), code, date: shanghaiDate(a.announcementTime!), kind, personal, title });
  }
  return { rows, total: Number(j.totalAnnouncement ?? 0), got: list.length };
}

export function riskSearchUrl(key: string, from: string, to: string, page: number): string {
  const q = new URLSearchParams({
    searchkey: key, sdate: from, edate: to, isfulltext: "false",
    sortName: "pubdate", sortType: "asc", pageNum: String(page), pageSize: String(CNINFO_PAGE_SIZE),
  });
  return `http://www.cninfo.com.cn/new/fulltextSearch/full?${q.toString()}`;
}

/** 一个关键词、一个区间，翻完所有页。翻页上限防死循环（区间太大时调用方按年切） */
export async function fetchRiskEvents(
  client: SourceClient, key: string, kind: RiskKind, from: string, to: string, maxPages = 100,
): Promise<RiskEventRow[]> {
  const out: RiskEventRow[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const r = await client.get(riskSearchUrl(key, from, to, page), { referer: "http://www.cninfo.com.cn/" });
    if (!r.ok) throw new Error(`巨潮检索「${key}」${from}~${to} 第 ${page} 页失败：${r.error}`);
    const p = parseRiskPage(r.text, kind);
    out.push(...p.rows);
    if (p.got < CNINFO_PAGE_SIZE || page * CNINFO_PAGE_SIZE >= p.total) break;
  }
  return out;
}
