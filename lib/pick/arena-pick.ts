/**
 * 选股页「多思路选股」：选股擂台（lib/research/pick-arena.ts）每次重放顺手留下的
 * 最新一个交易日各思路前 N 只 + 该思路的历史成绩。
 *
 * 用户 2026-12-30：趋势票池跑输，但选股页要留着「不想错失机会」，多呈现几种思路的结果。
 * 擂台本来就在每日研究报告里全市场重放一遍（约 100 秒），名单是它的副产品 ——
 * 不另起计算，由守护进程写报告时存进 pick_run（method = arena），网页只读。
 * 同一收盘日只留最新一份（收盘后与夜里各写一次，夜里那次日线最全）。
 */
import type { Db } from "@/lib/db";
import type { ArenaSnapshot } from "@/lib/research/pick-arena";

export const ARENA_METHOD = "arena";

function hasTable(db: Db, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

/** 存一份快照；同一 as_of 的旧快照替换掉。返回新行 id */
export function saveArenaSnapshot(db: Db, s: ArenaSnapshot, createdAt: string): number {
  const nStocks = new Set(s.ideas.flatMap(i => i.picks.map(p => p.code))).size;
  const passed = s.ideas.filter(i => i.verdict === "过线").map(i => i.name);
  const summary = `${s.ideas.length} 个思路，${nStocks} 只不重复；过线：${passed.length ? passed.join("、") : "无"}`;
  let id = 0;
  db.transaction(() => {
    db.prepare(`DELETE FROM pick_run WHERE method = ? AND as_of = ?`).run(ARENA_METHOD, s.asOf);
    id = Number(db.prepare(
      `INSERT INTO pick_run (created_at, as_of, method, rule_version, n_sectors, n_stocks, summary, result_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(createdAt, s.asOf, ARENA_METHOD, "2026-12-30", s.ideas.length, nStocks, summary, JSON.stringify(s)).lastInsertRowid);
  })();
  return id;
}

/** 最新一份快照（按收盘日）。没有表 / 没有记录 / JSON 坏了 = null */
export function latestArenaSnapshot(db: Db): { createdAt: string; snap: ArenaSnapshot } | null {
  if (!hasTable(db, "pick_run")) return null;
  const r = db.prepare(
    `SELECT created_at, result_json FROM pick_run WHERE method = ? ORDER BY as_of DESC, id DESC LIMIT 1`
  ).get(ARENA_METHOD) as { created_at: string; result_json: string } | undefined;
  if (!r) return null;
  try { return { createdAt: r.created_at, snap: JSON.parse(r.result_json) as ArenaSnapshot }; } catch { return null; }
}
