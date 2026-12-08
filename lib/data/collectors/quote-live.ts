import type { Db } from "@/lib/db";
import type { SourceClient } from "@/lib/data/client";
import { fetchGtimgBatch, chunk, GTIMG_BATCH_SIZE } from "@/lib/data/sources/tencent";
import { shanghaiTs } from "@/lib/data/clock";

/**
 * 关注票的快速报价：持仓 / 观察池 / 盯守，一两百只，1~2 个请求。
 *
 * 写 quote_live（每票一行 upsert），不写 quote_snapshot —— 后者每个 ts 是一整轮全市场，
 * 混进几十只票的行会让"最新一轮"的全市场统计全部算错（见 migration 037）。
 *
 * 失败不记缺口：这是全市场快照之外的加速层，漏一拍下一拍（十几秒后）就补上，
 * 真正不可回补的历史仍由 5 分钟的全市场快照负责。
 */
export async function collectQuoteLive(
  db: Db, client: SourceClient, codes: string[]
): Promise<{ written: number; failedBatches: number; stale: number }> {
  if (codes.length === 0) return { written: 0, failedBatches: 0, stale: 0 };
  const ts = shanghaiTs();
  const today = ts.slice(0, 10).replace(/-/g, "");
  type Quotes = Awaited<ReturnType<typeof fetchGtimgBatch>>;
  const got: Quotes = [];
  let failedBatches = 0;
  for (const batch of chunk(codes, GTIMG_BATCH_SIZE)) {
    try {
      got.push(...await fetchGtimgBatch(client, batch));
    } catch {
      failedBatches++;
    }
  }
  const stmt = db.prepare(
    `INSERT INTO quote_live (code, ts, quote_ts, price, pct, turnover, amplitude, high, low)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(code) DO UPDATE SET ts = excluded.ts, quote_ts = excluded.quote_ts,
       price = excluded.price, pct = excluded.pct, turnover = excluded.turnover,
       amplitude = excluded.amplitude, high = excluded.high, low = excluded.low`
  );
  /**
   * 行情自带时间不是今天的不写：停牌票返回的是停牌前最后一笔，若打上"现在"的 ts，
   * 它就会盖掉快照、被当成今天的价 —— 停牌票会被报"到触发价"，相对强弱也会拿昨天的涨幅算。
   * 没带行情时间的同理当作不可信。
   */
  const fresh = got.filter(q => typeof q.quoteTs === "string" && q.quoteTs.slice(0, 8) === today);
  const stale = got.length - fresh.length;
  db.transaction((qs: Quotes) => {
    for (const q of qs) {
      stmt.run(q.code, ts, q.quoteTs || null, q.price, q.pct, q.turnover, q.amplitude, q.high, q.low);
    }
  })(fresh);
  return { written: fresh.length, failedBatches, stale };
}
