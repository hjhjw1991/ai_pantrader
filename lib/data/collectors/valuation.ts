import type { Db } from "@/lib/db";
import type { SourceClient } from "@/lib/data/client";
import { fetchValuations, fetchValuationHistory } from "@/lib/data/sources/eastmoney";
import { tradingDaysBetween } from "@/lib/data/calendar";
import { recordGap, resolveGap, today } from "@/lib/data/gap";

export interface ValuationResult {
  written: number;
  /** 拿到但因为全为空而跳过的行数（退市 / PT / 长期停牌） */
  skipped: number;
}

export interface CollectValuationOpts {
  date?: string;
  pageSize?: number;
  onPage?: (pn: number, got: number, total: number) => void;
  /**
   * 主机轮换参数，透传给 fetchValuations。
   * 默认值（10 个主机 × 多轮退避）对夜间任务是对的，但会让"注定失败"的一轮拖很久 ——
   * 测试与盘中手动触发需要快速失败。
   */
  rounds?: number;
  backoffMs?: number;
  retries?: number;
}

/**
 * 全市场估值快照。
 *
 * 这里取的是**此刻**的快照（clist 没有历史参数）。历史由 backfillValuationHistory
 * 从 datacenter 的估值报表回补（2018 年起逐日都有），见本文件下方。
 * 快照失败仍记 recoverable=false：明天重来拿到的是明天的数；漏掉的那天交给历史回补。
 *
 * 好在你要的"PE 市场分位对比平均"是**横截面**分位（今天这只票 vs 今天全市场），
 * 一天的快照就能算。只有"这只票 vs 它自己过去 N 年"的时序分位才需要攒够历史。
 *
 * 分位本身不入库：它依赖全市场横截面，存进来等于把口径焊死（按全市场还是按行业？
 * 剔不剔亏损股？）。因子层拿当日数据现算，换口径不必重灌。
 */
export async function collectValuation(
  db: Db, client: SourceClient, o: CollectValuationOpts = {}
): Promise<ValuationResult> {
  const date = o.date ?? today();

  let rows;
  try {
    rows = await fetchValuations(client, {
      pageSize: o.pageSize, onPage: o.onPage,
      rounds: o.rounds, backoffMs: o.backoffMs, retries: o.retries,
    });
  } catch (e) {
    const msg = (e as Error).message;
    recordGap(db, date, client.source, "valuation", `估值快照失败：${msg}`, false);
    return { written: 0, skipped: 0 };
  }

  const stmt = db.prepare(
    `INSERT OR REPLACE INTO valuation_daily (code, date, pe, pb, mktcap, float_mktcap)
     VALUES (?, ?, ?, ?, ?, ?)`
  );

  let written = 0, skipped = 0;
  db.transaction(() => {
    for (const r of rows) {
      /**
       * 四个字段全空就不写。
       *
       * 退市股、PT 股、长期停牌票在东财那边全是 "-"，写一行全 null 既占地方
       * 又让"有行=有数据"这个直觉失效。**但负 PE 要写** —— 那是亏损，
       * 是真实读数，过滤掉等于把亏损伪装成没数据。
       */
      if (r.pe === null && r.pb === null && r.mktcap === null && r.floatMktcap === null) {
        skipped++;
        continue;
      }
      stmt.run(r.code, date, r.pe, r.pb, r.mktcap, r.floatMktcap);
      written++;
    }
  })();

  if (written === 0) {
    // 空响应体是限流的典型表现，不是"今天全市场都没有估值"
    recordGap(
      db, date, client.source, "valuation",
      `估值快照 0 条写入（取回 ${rows.length} 行，全部为空）—— 多半是限流`, false
    );
  } else {
    resolveGap(db, date, client.source, "valuation");
  }

  return { written, skipped };
}

export interface ValuationHistoryOpts {
  from: string;
  to: string;
  /** 本次最多花多少毫秒；到点就停，剩下的下一晚接着补 */
  budgetMs?: number;
  /** 某天已有这么多行就算补过了（实时快照或之前的回补） */
  minRows?: number;
  /** 连续失败这么多天就停 —— 多半是被限流，再打只会更糟 */
  maxConsecutiveFail?: number;
  now?: () => number;
}

export interface ValuationHistoryResult {
  /** 成功补上的天数 */
  dates: number;
  written: number;
  failed: number;
  /** 本次结束时仍没补的天数 */
  remaining: number;
}

/**
 * 回补历史估值。从最近一天往前补 —— 擂台按「验证段 2025 起」判过线，近的先到用处最大。
 *
 * INSERT OR IGNORE：实时快照已写过的那天不覆盖（两者 PE 口径不同，见 fetchValuationHistory）。
 * 幂等、可中断：每次只挑行数不足 minRows 的交易日，补完的天下次自然跳过。
 */
export async function backfillValuationHistory(
  db: Db, client: SourceClient, o: ValuationHistoryOpts
): Promise<ValuationHistoryResult> {
  const now = o.now ?? Date.now;
  const t0 = now();
  const budget = o.budgetMs ?? 15 * 60_000;
  const minRows = o.minRows ?? 1000;
  const maxFail = o.maxConsecutiveFail ?? 3;

  const have = new Map(
    (db.prepare(`SELECT date, COUNT(*) n FROM valuation_daily WHERE date >= ? AND date <= ? GROUP BY date`)
      .all(o.from, o.to) as Array<{ date: string; n: number }>).map(r => [r.date, r.n])
  );
  const todo = tradingDaysBetween(db, o.from, o.to).filter(d => (have.get(d) ?? 0) < minRows).reverse();

  const stmt = db.prepare(
    `INSERT OR IGNORE INTO valuation_daily (code, date, pe, pb, mktcap, float_mktcap) VALUES (?, ?, ?, ?, ?, ?)`
  );
  let dates = 0, written = 0, failed = 0, streak = 0, i = 0;
  for (; i < todo.length; i++) {
    if (now() - t0 >= budget || streak >= maxFail) break;
    const d = todo[i];
    try {
      const rows = await fetchValuationHistory(client, d);
      let w = 0;
      db.transaction(() => {
        for (const r of rows) {
          if (r.pe === null && r.pb === null && r.mktcap === null && r.floatMktcap === null) continue;
          w += stmt.run(r.code, d, r.pe, r.pb, r.mktcap, r.floatMktcap).changes;
        }
      })();
      written += w;
      if (rows.length > 0) dates++;
      streak = 0;
    } catch {
      failed++;
      streak++;
    }
  }
  return { dates, written, failed, remaining: todo.length - i + failed };
}
