/**
 * 提醒信号事后对账：从 decision_log 建行、取提醒时刻参考价、盘后结算 T+1/T+3、
 * 绝对与超额分开、幂等、未迁移库不抛。
 */
import { describe, it, expect } from "vitest";
import { makeTempDb, insCalendar, insDaily, insQuote } from "../pit/helpers";
import { buildDecisionEntry, logDecision } from "@/lib/ui/decision-log";
import {
  settleSignalOutcomes, readOutcomes, outcomeReport, ruleVersionOf, marketReturn,
} from "@/lib/signals/outcome";
import type { Db } from "@/lib/db";

const D0 = "2026-12-01", D1 = "2026-12-02", D2 = "2026-12-03", D3 = "2026-12-04";
const CAL = ["2026-11-30", D0, D1, D2, D3, "2026-12-07", "2026-12-08"];

function logStock(db: Db, ts: string, code: string, extra: Record<string, unknown> = { score: 4 }): void {
  logDecision(db, buildDecisionEntry({
    ts, event: "stock_reversal", code, name: code, detail: "x", severity: "info",
    notified: true, dedupeKey: `stock_reversal:${ts.slice(0, 10)}:${code}`, extra,
  }));
}

function seedMarket(db: Db, upTo: string[]): void {
  // A 是信号票，B/C 只充当市场：B 每天 +2%，C 每天 0
  const px: Record<string, number[]> = {
    A: [10, 10.5, 11, 10.8, 9.45],
    B: [10, 10.2, 10.404, 10.61208, 10.8243216],
    C: [10, 10, 10, 10, 10],
  };
  const dates = ["2026-11-30", D0, D1, D2, D3];
  for (const [code, xs] of Object.entries(px)) {
    dates.forEach((d, i) => { if (upTo.includes(d)) insDaily(db, code, d, xs[i]); });
  }
}

describe("settleSignalOutcomes", () => {
  it("建行取提醒时刻之前最后一张快照为参考价；同信号多次留痕只建一行；T+3 未到留 pending", () => {
    const t = makeTempDb();
    insCalendar(t.db, CAL);
    seedMarket(t.db, ["2026-11-30", D0, D1]);
    insQuote(t.db, "A", `${D0} 09:55:00.000`, 10.4, { pct: 4 });
    insQuote(t.db, "A", `${D0} 10:05:00.000`, 10.6, { pct: 6 });
    logStock(t.db, `${D0} 10:00:30.000`, "A");
    logStock(t.db, `${D0} 10:05:30.000`, "A");   // 同信号下一轮又留痕一次

    const r = settleSignalOutcomes(t.db, D1);
    expect(r.created).toBe(1);
    expect(r.pending).toBe(1);
    const [o] = readOutcomes(t.db);
    expect(o.refKind).toBe("snapshot");
    expect(o.ret1).toBeCloseTo((11 / 10.4 - 1) * 100, 6);
    expect(o.cc1).toBeCloseTo((11 / 10.5 - 1) * 100, 6);
    // 市场等权：A +4.76%、B +2%、C 0
    expect(o.mkt1).toBeCloseTo(((11 / 10.5 - 1) + 0.02 + 0) / 3 * 100, 6);
    expect(o.ret3).toBeNull();
    expect(o.status).toBe("pending");
    t.close();
  });

  it("T+3 日线落库后结算完成；再跑一遍不重复建行、数不变（幂等）", () => {
    const t = makeTempDb();
    insCalendar(t.db, CAL);
    seedMarket(t.db, ["2026-11-30", D0, D1, D2, D3]);
    insQuote(t.db, "A", `${D0} 09:55:00.000`, 10.4, { pct: 4 });
    logStock(t.db, `${D0} 10:00:30.000`, "A");

    expect(settleSignalOutcomes(t.db, D3).settled).toBe(1);
    const first = readOutcomes(t.db)[0];
    expect(first.status).toBe("settled");
    expect(first.ret3).toBeCloseTo((9.45 / 10.4 - 1) * 100, 6);
    expect(first.cc3).toBeCloseTo((9.45 / 10.5 - 1) * 100, 6);

    const again = settleSignalOutcomes(t.db, D3);
    expect(again).toEqual({ created: 0, settled: 0, pending: 0, noData: 0 });
    expect(readOutcomes(t.db)).toEqual([first]);
    t.close();
  });

  it("T+k 用交易日历偏移（跳过周末），不是自然日", () => {
    const t = makeTempDb();
    insCalendar(t.db, CAL);
    // 信号在周五 D3，T+1 = 下周一 12-07
    for (const [d, c] of [[D3, 10], ["2026-12-07", 11]] as const) {
      insDaily(t.db, "A", d, c); insDaily(t.db, "B", d, 10);
    }
    insQuote(t.db, "A", `${D3} 10:00:00.000`, 10, { pct: 3 });
    logStock(t.db, `${D3} 10:00:30.000`, "A");
    settleSignalOutcomes(t.db, "2026-12-07");
    expect(readOutcomes(t.db)[0].ret1).toBeCloseTo(10, 6);
    t.close();
  });

  it("信号日到 T+3 之间除权：按后复权比，除权缺口不算亏损", () => {
    const t = makeTempDb();
    insCalendar(t.db, CAL);
    insDaily(t.db, "A", D0, 10);
    insDaily(t.db, "A", D1, 10.2);
    insDaily(t.db, "A", D2, 5.1, { adj: 2 });   // 10 送 10：原始价减半、因子 2
    insDaily(t.db, "A", D3, 5.5, { adj: 2 });
    insQuote(t.db, "A", `${D0} 10:00:00.000`, 10, { pct: 3 });
    logStock(t.db, `${D0} 10:00:30.000`, "A");
    settleSignalOutcomes(t.db, D3);
    expect(readOutcomes(t.db)[0].ret3).toBeCloseTo(10, 6);   // 5.5×2 / 10 − 1
    t.close();
  });

  it("信号日已处在复权台阶上（因子 2）：快照参考价也要乘因子，与日线同一基准", () => {
    const t = makeTempDb();
    insCalendar(t.db, CAL);
    for (const [d, c] of [[D0, 5], [D1, 5.5], [D2, 5.5], [D3, 5.5]] as const) insDaily(t.db, "A", d, c, { adj: 2 });
    insQuote(t.db, "A", `${D0} 10:00:00.000`, 5, { pct: 3 });
    logStock(t.db, `${D0} 10:00:30.000`, "A");
    settleSignalOutcomes(t.db, D3);
    expect(readOutcomes(t.db)[0].ret1).toBeCloseTo(10, 6);   // 5.5×2 / (5×2) − 1
    t.close();
  });

  it("T+k 当天只有快照、日线还没落库 → 留 pending，不拿盘中快照价冒充收盘", () => {
    const t = makeTempDb();
    insCalendar(t.db, CAL);
    seedMarket(t.db, ["2026-11-30", D0]);
    insDaily(t.db, "B", D1, 10.2);   // 市场有数，A 的 T+1 只有快照
    insQuote(t.db, "A", `${D0} 10:00:00.000`, 10.4, { pct: 4 });
    insQuote(t.db, "A", `${D1} 14:00:00.000`, 12, { pct: 9 });
    logStock(t.db, `${D0} 10:00:30.000`, "A");
    settleSignalOutcomes(t.db, D1);
    const o = readOutcomes(t.db)[0];
    expect(o.ret1).toBeNull();
    expect(o.status).toBe("pending");
    t.close();
  });

  it("没有快照时退回信号日收盘作参考价，ref_kind 标 close", () => {
    const t = makeTempDb();
    insCalendar(t.db, CAL);
    seedMarket(t.db, ["2026-11-30", D0, D1, D2, D3]);
    logStock(t.db, `${D0} 10:00:30.000`, "A");
    settleSignalOutcomes(t.db, D3);
    const o = readOutcomes(t.db)[0];
    expect(o.refKind).toBe("close");
    expect(o.ret3).toBeCloseTo(o.cc3!, 9);
    t.close();
  });

  it("长期停牌：20 个交易日后仍无价 → no_data，不再重试", () => {
    const t = makeTempDb();
    const cal: string[] = [];
    const d = new Date(`${D0}T00:00:00Z`);
    while (cal.length < 30) { if (d.getUTCDay() % 6) cal.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
    insCalendar(t.db, cal);
    insDaily(t.db, "A", D0, 10);
    insQuote(t.db, "A", `${D0} 10:00:00.000`, 10, { pct: 3 });
    logStock(t.db, `${D0} 10:00:30.000`, "A");
    expect(settleSignalOutcomes(t.db, cal[5]).pending).toBe(1);
    expect(settleSignalOutcomes(t.db, cal[25]).noData).toBe(1);
    expect(settleSignalOutcomes(t.db, cal[26])).toEqual({ created: 0, settled: 0, pending: 0, noData: 0 });
    t.close();
  });

  it("大盘反转（无代码）：三列都是市场等权收益；强窗/窗外两个去重键各算一条", () => {
    const t = makeTempDb();
    insCalendar(t.db, CAL);
    seedMarket(t.db, ["2026-11-30", D0, D1, D2, D3]);
    for (const key of [`reversal:${D0}`, `reversal:late:${D0}`]) {
      logDecision(t.db, buildDecisionEntry({
        ts: `${D0} 10:00:00.000`, event: "reversal", detail: "x", severity: "warn",
        notified: true, dedupeKey: key, extra: { strength: "strong" },
      }));
    }
    settleSignalOutcomes(t.db, D3);
    const rows = readOutcomes(t.db, { event: "reversal" });
    expect(rows).toHaveLength(2);
    const want = marketReturn(t.db, D0, D3)!;
    expect(rows[0].ret3).toBeCloseTo(want, 9);
    expect(rows[0].cc3).toBeCloseTo(want, 9);
    expect(rows[0].mkt3).toBeCloseTo(want, 9);
    expect(rows[0].ruleVersion).toBe("legacy");   // D0 = 12-01，早于 12-04 改口径
    t.close();
  });

  it("未迁移的库（没有 signal_outcome 表）→ 全 0，不抛", () => {
    const t = makeTempDb();
    t.db.exec(`DROP TABLE signal_outcome`);
    expect(settleSignalOutcomes(t.db, D3)).toEqual({ created: 0, settled: 0, pending: 0, noData: 0 });
    expect(readOutcomes(t.db)).toEqual([]);
    t.close();
  });
});

describe("marketReturn", () => {
  it("等权、后复权、剔除 ±100% 以上的异常（复权写坏）", () => {
    const t = makeTempDb();
    insDaily(t.db, "A", D0, 10); insDaily(t.db, "A", D1, 11);
    insDaily(t.db, "B", D0, 10); insDaily(t.db, "B", D1, 9);
    insDaily(t.db, "C", D0, 10); insDaily(t.db, "C", D1, 30);        // +200%：脏数据
    insDaily(t.db, "D", D0, 10, { adj: 2 }); insDaily(t.db, "D", D1, 10.5, { adj: 1 }); // 1.0 写坏 → 顺延 2
    expect(marketReturn(t.db, D0, D1)).toBeCloseTo((10 - 10 + 5) / 3, 9);
    t.close();
  });
});

describe("ruleVersionOf", () => {
  it("优先 extra.ruleVersion；个股反包有 score 的是重做后口径；坏 JSON 不抛", () => {
    expect(ruleVersionOf("stock_reversal", JSON.stringify({ ruleVersion: "r9", score: 3 }))).toBe("r9");
    expect(ruleVersionOf("stock_reversal", JSON.stringify({ score: 3 }))).toBe("2026-12-21");
    expect(ruleVersionOf("stock_reversal", JSON.stringify({ netPct: 5 }))).toBe("legacy");
    expect(ruleVersionOf("reversal", "{bad")).toBe("legacy");
    expect(ruleVersionOf("reversal", "{}", "2026-12-04")).toBe("legacy");
    expect(ruleVersionOf("reversal", "{}", "2026-12-05")).toBe("2026-12-04");
  });
});

describe("outcomeReport", () => {
  it("按 事件 × 规则版本 分组；个股报超额（cc − 同日市场），大盘不报超额", () => {
    const rows = [
      { event: "stock_reversal", code: "A", day: D0, ruleVersion: "v2", refKind: "snapshot",
        ret1: 1, cc1: 1, mkt1: 0, ret3: 3, cc3: 4, mkt3: 1, status: "settled" },
      { event: "stock_reversal", code: "B", day: D1, ruleVersion: "v2", refKind: "snapshot",
        ret1: -1, cc1: -1, mkt1: 0, ret3: -2, cc3: -1, mkt3: 1, status: "settled" },
      { event: "stock_reversal", code: "C", day: D1, ruleVersion: "legacy", refKind: "close",
        ret1: null, cc1: null, mkt1: null, ret3: null, cc3: null, mkt3: null, status: "pending" },
      { event: "reversal", code: null, day: D0, ruleVersion: "legacy", refKind: "close",
        ret1: 0.5, cc1: 0.5, mkt1: 0.5, ret3: 1, cc3: 1, mkt3: 1, status: "settled" },
    ];
    const rep = outcomeReport(rows);
    expect(rep.map(g => `${g.event}/${g.ruleVersion}`)).toEqual(["reversal/legacy", "stock_reversal/legacy", "stock_reversal/v2"]);
    const v2 = rep[2];
    expect(v2.t3.all.mean).toBe(0.5);           // (3 + −2) / 2 天
    expect(v2.t3Excess!.all.mean).toBe(0.5);     // (4−1 + −1−1) / 2
    expect(rep[1].pending).toBe(1);
    expect(rep[0].t3Excess).toBeNull();
  });
});
