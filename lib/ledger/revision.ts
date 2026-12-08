import type { Db } from "@/lib/db";

/**
 * 台账结算行被重结覆盖前的旧值留痕（migrations/038）。
 *
 * reconcile() 每轮都会按当前口径重结历史行，口径一改就是成批覆盖。
 * 这里在每一处 UPDATE outcome 之前把整行旧值追加进 outcome_revision，
 * 让"哪天、哪一步、把什么改成了什么"可查，必要时可按旧值恢复。
 *
 * 库还没跑到 038（web 先于守护进程更新）时静默跳过：留痕是附加保障，
 * 不能因为它缺席就让结算本身失败。
 */
const hasTable = new WeakMap<Db, boolean>();

function revisionTableExists(db: Db): boolean {
  let v = hasTable.get(db);
  if (v === undefined) {
    v = !!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outcome_revision'"
    ).get();
    // 只缓存"有"：没有的话守护进程稍后可能迁移上来，下次再查
    if (v) hasTable.set(db, v);
  }
  return v;
}

export type RevisionReason = "price_basis" | "stopped_out" | "dirty" | "void_late";

/** 把 pred_id 那一行 outcome 的当前值追加为一条修订。行不存在就什么都不做 */
export function recordOutcomeRevision(db: Db, predId: string, reason: RevisionReason, at: string): void {
  if (!revisionTableExists(db)) return;
  const row = db.prepare("SELECT * FROM outcome WHERE pred_id = ?").get(predId);
  if (!row) return;
  db.prepare(
    `INSERT OR IGNORE INTO outcome_revision (pred_id, revised_at, reason, old_json)
     VALUES (?, ?, ?, ?)`
  ).run(predId, at, reason, JSON.stringify(row));
}
