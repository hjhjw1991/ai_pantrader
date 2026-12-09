import { describe, expect, it } from "vitest";
import { makeTempDb, insDaily } from "./helpers";
import { createSqliteView } from "@/lib/pit/sqlite-view";

/**
 * warmDailyBars 只是提速：调过之后 dailyBars 的每个答案都必须与不调时逐字相同。
 * 夹具专挑会让"按日期窗口批量取"出错的票：停牌（窗口内根数不够）、NULL 行、复权因子跳变、晚于 asOf 的行。
 */
describe("warmDailyBars", () => {
  it("预取前后 dailyBars 逐字相同", () => {
    const t = makeTempDb();
    const days = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08"];
    for (const [i, d] of days.entries()) {
      insDaily(t.db, "600001", d, 10 + i);                                  // 正常
      if (i < 3) insDaily(t.db, "600002", d, 20 + i);                       // 12-03 起停牌
      insDaily(t.db, "600003", d, 30 + i, { adj: i < 4 ? 1 : 1.2 });        // 复权因子跳变
      insDaily(t.db, "600004", d, 40 + i);
    }
    t.db.prepare("UPDATE kline_daily SET vol = NULL WHERE code = '600004' AND date = '2026-12-07'").run();   // 一根坏行
    insDaily(t.db, "600001", "2026-12-09", 99);                              // asOf 之后，不能漏进来

    const codes = ["600001", "600002", "600003", "600004", "600009"];
    for (const n of [1, 3, 5, 10]) {
      const plain = createSqliteView(t.db, "2026-12-08 15:30:00");
      const fast = createSqliteView(t.db, "2026-12-08 15:30:00");
      fast.warmDailyBars!(codes, n);
      for (const c of codes) expect(fast.dailyBars(c, n)).toEqual(plain.dailyBars(c, n));
    }
    t.close();
  });
});
