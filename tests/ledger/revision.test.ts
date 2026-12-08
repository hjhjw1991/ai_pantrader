import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Db } from "@/lib/db";
import { recordOutcomeRevision } from "@/lib/ledger/revision";
import { cleanup, tmpDb } from "./helpers";

let db: Db, dir: string;
beforeEach(() => { ({ db, dir } = tmpDb()); });
afterEach(() => cleanup(db, dir));

describe("ledger/revision 未迁移库容忍", () => {
  it("outcome_revision 表还没建（守护进程未迁移）时静默跳过，不让结算失败", () => {
    db.exec("DROP TABLE outcome_revision");
    expect(() => recordOutcomeRevision(db, "nope", "price_basis", "2026-08-11T00:00:00Z")).not.toThrow();
  });

  it("行不存在不写留痕", () => {
    recordOutcomeRevision(db, "nope", "price_basis", "2026-08-11T00:00:00Z");
    expect((db.prepare("SELECT COUNT(*) c FROM outcome_revision").get() as any).c).toBe(0);
  });
});
