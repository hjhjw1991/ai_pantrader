import type { Db } from "@/lib/db";
import type { SourceClient } from "@/lib/data/client";
import { fetchRiskEvents, RISK_KEYWORDS } from "@/lib/data/sources/cninfo";
import { recordGap, resolveGapsForKind, today } from "@/lib/data/gap";

/**
 * 排雷事件（立案 / 处罚 / 非标审计 / 警示函），按公告日区间 upsert。
 *
 * 区间超过一年时按自然年切开：巨潮单次检索翻页有上限，警示函一年就上千条。
 * 某个关键词失败不影响其他关键词；失败记成可回补缺口，下一晚的增量窗口会再覆盖一遍。
 */
export async function collectRiskEvents(
  db: Db, client: SourceClient, o: { from: string; to: string; date?: string },
): Promise<{ written: number; failed: string[] }> {
  const date = o.date ?? today();
  const spans: Array<[string, string]> = [];
  for (let y = Number(o.from.slice(0, 4)); y <= Number(o.to.slice(0, 4)); y++) {
    const a = y === Number(o.from.slice(0, 4)) ? o.from : `${y}-01-01`;
    const b = y === Number(o.to.slice(0, 4)) ? o.to : `${y}-12-31`;
    spans.push([a, b]);
  }
  const ins = db.prepare(
    `INSERT OR IGNORE INTO risk_event (ann_id, code, date, kind, personal, title) VALUES (?, ?, ?, ?, ?, ?)`
  );
  let written = 0;
  const failed: string[] = [];
  for (const [key, kind] of RISK_KEYWORDS) {
    for (const [a, b] of spans) {
      try {
        const rows = await fetchRiskEvents(client, key, kind, a, b);
        db.transaction(() => {
          for (const r of rows) written += ins.run(r.annId, r.code, r.date, r.kind, r.personal ? 1 : 0, r.title).changes;
        })();
      } catch (e) {
        failed.push(`${key} ${a}~${b}`);
        recordGap(db, date, client.source, "risk_event", (e as Error).message, true);
      }
    }
  }
  if (failed.length === 0) resolveGapsForKind(db, client.source, "risk_event");
  return { written, failed };
}
