import type { Db } from "@/lib/db";
import type { SourceClient } from "@/lib/data/client";
import { fetchEarningsForecast } from "@/lib/data/sources/eastmoney";
import { recordGap, resolveGapsForKind, today } from "@/lib/data/gap";

export interface CollectEarningsForecastOpts {
  from: string;
  to: string;
  /** 记缺口用的日期 */
  date?: string;
}

/**
 * 业绩预告采集：按公告日区间拉，按自然年切段（一年 10 来页），每段一个事务 upsert。
 * 某段失败记可回补缺口、不影响其他段；返回失败的段。
 */
export async function collectEarningsForecast(
  db: Db, client: SourceClient, o: CollectEarningsForecastOpts
): Promise<{ written: number; failed: string[] }> {
  const date = o.date ?? today();
  const ins = db.prepare(
    `INSERT OR REPLACE INTO earnings_forecast
       (code, notice_date, report_date, type, amp_lower, amp_upper, amt_lower, amt_upper, prev_amt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  let written = 0;
  const failed: string[] = [];
  for (let y = Number(o.from.slice(0, 4)); y <= Number(o.to.slice(0, 4)); y++) {
    const a = y === Number(o.from.slice(0, 4)) ? o.from : `${y}-01-01`;
    const b = y === Number(o.to.slice(0, 4)) ? o.to : `${y}-12-31`;
    try {
      const rows = await fetchEarningsForecast(client, a, b);
      db.transaction(() => {
        for (const r of rows) {
          ins.run(r.code, r.noticeDate, r.reportDate, r.type, r.ampLower, r.ampUpper, r.amtLower, r.amtUpper, r.prevAmt);
        }
      })();
      written += rows.length;
    } catch (e) {
      failed.push(`${a}~${b}`);
      recordGap(db, date, client.source, "earnings_forecast", `业绩预告 ${a}~${b} 失败：${(e as Error).message}`, true);
    }
  }
  if (failed.length === 0) resolveGapsForKind(db, client.source, "earnings_forecast");
  return { written, failed };
}
