import type { Db } from "@/lib/db";
import type { ErrorType, Phase, Verdict, WinRateStats } from "@/lib/contracts";
import { countsTowardWinRate } from "@/lib/contracts";
import { NOT_DIRTY, NOT_VOID, PHASES, predWhere, round, type LedgerFilter } from "@/lib/ledger/query";

/**
 * 胜率统计（spec §11 第 5 步）。
 *
 * 口径写在这里，别处不要另算：
 *   - 分母 total 只算有方向的判定（命中 + 偏差），判据集中在 countsTowardWinRate。
 *     中性是"没方向承诺"或"落在中性带里"，算进分母会让胜率随中性带宽度变动，
 *     那是在量测阈值而不是量测判断力。
 *   - 未触发同样不进分母，但它和中性是两回事：价格没够到推荐的买点，
 *     这笔推荐从未成为一个仓位。它的统计口径在 lib/ledger/review（触发率），
 *     混进胜率会把"买点定得够不到"伪装成"看得准"。
 *   - settled / neutral / untriggered 单独给出，调用方要看全貌时不用再查库。
 */

export const ERROR_TYPES: ErrorType[] = ["瞬时价误判", "板块漏扫", "逆势扛", "追高", "其他"];

export interface LedgerWinRateStats extends WinRateStats {
  /** 全部已结算条数，含中性与未触发 */
  settled: number;
  neutral: number;
  /** 价格没够到推荐买点的条数。不进胜率分母，但它是复盘的第一道闸 */
  untriggered: number;
}

interface Row {
  phase: Phase;
  verdict: string;
  error_type: ErrorType | null;
}

function rate(hit: number, total: number): number {
  return total > 0 ? round(hit / total, 6) : 0;
}

export function winRate(db: Db, filter: LedgerFilter = {}): LedgerWinRateStats {
  const w = predWhere(filter);
  const rows = db.prepare(
    `SELECT p.phase, o.verdict, o.error_type
     FROM prediction p JOIN outcome o ON o.pred_id = p.id
     WHERE 1=1${NOT_VOID}${NOT_DIRTY}${w.sql}`
  ).all(...w.params) as Row[];

  const byPhase = Object.fromEntries(
    PHASES.map(p => [p, { total: 0, hit: 0 }])
  ) as Record<Phase, { total: number; hit: number }>;
  // 五类键预置为 0：前端不用判空，也能一眼看出"这类一次都没发生"
  const byErrorType: Record<string, number> = Object.fromEntries(ERROR_TYPES.map(e => [e, 0]));

  let total = 0, hit = 0, neutral = 0, untriggered = 0;
  for (const r of rows) {
    if (r.error_type) byErrorType[r.error_type] = (byErrorType[r.error_type] ?? 0) + 1;
    if (!countsTowardWinRate(r.verdict as Verdict)) {
      if (r.verdict === "未触发") untriggered++; else neutral++;
      continue;
    }

    const isHit = r.verdict === "命中";
    total++; if (isHit) hit++;
    if (byPhase[r.phase]) {
      byPhase[r.phase].total++;
      if (isHit) byPhase[r.phase].hit++;
    }
  }

  return {
    total, hit, rate: rate(hit, total),
    settled: rows.length, neutral, untriggered,
    byPhase, byErrorType,
  };
}

