-- 台账结算行的修订留痕。
--
-- 为什么需要：reconcile() 每轮都用当前结算口径重结全部历史行（resettlePriceBasis /
-- resettleStoppedOut / markDirtySettled / voidLateSettled），数不同就 UPDATE 覆盖。
-- 口径一改（复权、T+1、止损判定……），成百条历史行在下一次夜间对账里被静默改写，
-- 旧值无处可查、也无法回滚。
--
-- 这张表只追加：每次覆盖前把 outcome 整行旧值存成 JSON，并记下是哪一步改的。
-- 纯增表，不动 outcome；未迁移的库上写留痕会被跳过（见 lib/ledger/revision.ts）。
CREATE TABLE IF NOT EXISTS outcome_revision (
  pred_id    TEXT NOT NULL,
  revised_at TEXT NOT NULL,
  -- 哪个重结步骤覆盖的：price_basis / stopped_out / dirty / void_late
  reason     TEXT NOT NULL,
  old_json   TEXT NOT NULL,
  PRIMARY KEY (pred_id, revised_at, reason)
);
