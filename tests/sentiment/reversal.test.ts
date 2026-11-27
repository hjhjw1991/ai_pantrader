/**
 * 跨日反转信号：昨天大跌、今天盘中强力收复。
 *
 * 纯判定函数逐条测四个条件（缺一不可）；db 读取路径用真库验证：
 * 前一日跌幅取 kline_daily 相邻两根、今日/昨收取快照聚合、asOf 截断不漏未来。
 */
import { describe, expect, it } from "vitest";
import { makeTempDb, insQuote, insSecurity, insDaily, type TempDb } from "../pit/helpers";
import {
  detectCrossDayReversal, readReversalContext, type ReversalInput,
  PREV_DROP_PCT, TODAY_BREADTH_MIN, TODAY_AVG_PCT_MIN,
  RECOVER_BREADTH_DELTA, RECOVER_LIMIT_DOWN_MAX, REVERSAL_DEDUPE_PREFIX,
} from "@/lib/sentiment/reversal";

const DAY = "2026-11-27";
const PREV = "2026-11-26";
const N = 1000;   // MIN_SAMPLE：少于此的快照时点会被整行丢弃

/** 一份"昨天大跌、今天反转"的标准输入，各用例在此基础上改一个字段 */
function baseInput(over: Partial<ReversalInput> = {}): ReversalInput {
  return {
    day: DAY,
    prevIndexPct: -2.4,
    prevClose: { breadth: 0.18, avgPct: -2.5, limitDown: 40 },
    now: { breadth: 0.62, avgPct: 1.3, limitDown: 4 },
    ...over,
  };
}

describe("detectCrossDayReversal — 纯判定", () => {
  it("昨天大跌 + 今天宽度/幅度双收复 → warn 级反转信号", () => {
    const s = detectCrossDayReversal(baseInput());
    expect(s).not.toBeNull();
    expect(s!.kind).toBe("cross_day_reversal");
    expect(s!.level).toBe("warn");
    expect(s!.dedupeKey).toBe(`${REVERSAL_DEDUPE_PREFIX}${DAY}`);
    expect(s!.title).toContain("-2.40%");
    expect(s!.body).toContain("62%");       // 今日上涨占比
    expect(s!.body).toContain("+44pp");     // 宽度回升 0.18 → 0.62
  });

  it("昨天没跌够（跌幅阈值内）→ 不报，普涨不是反转", () => {
    expect(detectCrossDayReversal(baseInput({ prevIndexPct: PREV_DROP_PCT + 0.1 }))).toBeNull();
  });

  it("今天宽度不够 → 不报，还没有真正收复", () => {
    expect(detectCrossDayReversal(baseInput({
      now: { breadth: TODAY_BREADTH_MIN - 0.01, avgPct: 1.3, limitDown: 4 },
    }))).toBeNull();
  });

  it("今天平均涨幅不够 → 不报，虚涨不算收复", () => {
    expect(detectCrossDayReversal(baseInput({
      now: { breadth: 0.62, avgPct: TODAY_AVG_PCT_MIN - 0.01, limitDown: 4 },
    }))).toBeNull();
  });

  it("相对昨收宽度回升不够 → 不报，可能只是高位续涨", () => {
    // now.breadth - prevClose.breadth = 0.62 - 0.45 = 0.17 < 0.20
    expect(detectCrossDayReversal(baseInput({
      prevClose: { breadth: 0.45, avgPct: -2.5, limitDown: 40 },
    }))).toBeNull();
  });

  it("回升够但还有跌停潮 → 不报，局部崩塌未止", () => {
    expect(detectCrossDayReversal(baseInput({
      now: { breadth: 0.62, avgPct: 1.3, limitDown: RECOVER_LIMIT_DOWN_MAX + 1 },
    }))).toBeNull();
  });

  it("阈值边界正好达标 → 报（>=  semantics）", () => {
    expect(detectCrossDayReversal(baseInput({
      prevIndexPct: PREV_DROP_PCT,
      prevClose: { breadth: 0.30, avgPct: -2.5, limitDown: 40 },
      now: {
        breadth: TODAY_BREADTH_MIN,
        avgPct: TODAY_AVG_PCT_MIN,
        limitDown: RECOVER_LIMIT_DOWN_MAX,
      },
    }))).not.toBeNull();
  });

  it("昨日指数数据缺失 → 不报（宁漏勿误报）", () => {
    expect(detectCrossDayReversal(baseInput({ prevIndexPct: null }))).toBeNull();
  });

  it("昨收快照缺失 → 不报", () => {
    expect(detectCrossDayReversal(baseInput({ prevClose: null }))).toBeNull();
  });

  it("今日无快照 → 不报", () => {
    expect(detectCrossDayReversal(baseInput({ now: null }))).toBeNull();
  });
});

/** 造一个时点：前 upRatio 比例的票涨 pctUp，其余跌 pctDown */
function seedPoint(db: TempDb["db"], ts: string, upRatio: number, pctUp = 1, pctDown = -1): void {
  const ins = db.prepare(
    `INSERT OR REPLACE INTO quote_snapshot (ts, code, price, pct, turnover, amplitude, bid_ask_json)
     VALUES (?, ?, ?, ?, 1, 1, NULL)`
  );
  const nUp = Math.round(N * upRatio);
  db.transaction(() => {
    for (let i = 0; i < N; i++) {
      const code = `6${String(i).padStart(5, "0")}`;
      ins.run(ts, code, 10, i < nUp ? pctUp : pctDown);
    }
  })();
}

function setup(): TempDb {
  const t = makeTempDb();
  const ins = t.db.prepare(
    `INSERT OR REPLACE INTO security (code, name, list_date, delist_date, board, is_st_history_json)
     VALUES (?, ?, '2010-01-01', NULL, '主板', NULL)`
  );
  t.db.transaction(() => {
    for (let i = 0; i < N; i++) ins.run(`6${String(i).padStart(5, "0")}`, `S${i}`);
  })();
  return t;
}

describe("readReversalContext — db 读取", () => {
  it("取到昨日指数跌幅（相邻两根日线）+ 今昨快照，判出反转", () => {
    const t = setup();
    // 前天 3200 → 昨天 3120 = −2.5%
    insDaily(t.db, "sh000001", "2026-11-25", 3200);
    insDaily(t.db, "sh000001", PREV, 3120);
    // 昨收：18% 上涨、平均 −2.5%
    seedPoint(t.db, `${PREV} 15:05:00.000`, 0.18, 1, -3.4);
    // 今日盘中：62% 上涨、平均 +1.09%（62%×2 + 38%×−0.4）
    seedPoint(t.db, `${DAY} 10:05:00.000`, 0.62, 2, -0.4);

    const ctx = readReversalContext(t.db, `${DAY} 10:06:00.000`);
    expect(ctx.now!.avgPct).toBeGreaterThan(TODAY_AVG_PCT_MIN);
    expect(ctx.day).toBe(DAY);
    expect(ctx.prevIndexPct).toBeCloseTo(-2.5, 6);
    expect(ctx.prevClose!.breadth).toBeCloseTo(0.18, 6);
    expect(ctx.now!.breadth).toBeCloseTo(0.62, 6);
    expect(detectCrossDayReversal(ctx)).not.toBeNull();
    t.close();
  });

  it("asOf 截断：10:00 问，拿到的是 09:35，不是 10:05 的未来快照", () => {
    const t = setup();
    insDaily(t.db, "sh000001", "2026-11-25", 3200);
    insDaily(t.db, "sh000001", PREV, 3120);
    seedPoint(t.db, `${PREV} 15:05:00.000`, 0.18, 1, -3.4);
    seedPoint(t.db, `${DAY} 09:35:00.000`, 0.20, 1, -1);
    seedPoint(t.db, `${DAY} 10:05:00.000`, 0.90, 5, 5);   // 未来时点：全是平盘、待会不该被看到

    const ctx = readReversalContext(t.db, `${DAY} 10:00:00.000`);
    // 09:35 的 20% 上涨 → 没到 50%，不该报；若误取 10:05 的 90% 就会误报
    expect(ctx.now!.breadth).toBeCloseTo(0.20, 6);
    expect(detectCrossDayReversal(ctx)).toBeNull();
    t.close();
  });

  it("昨日只有一根日线（算不出跌幅）→ prevIndexPct 为 null", () => {
    const t = setup();
    insDaily(t.db, "sh000001", PREV, 3120);
    seedPoint(t.db, `${PREV} 15:05:00.000`, 0.18, 1, -3.4);
    seedPoint(t.db, `${DAY} 10:05:00.000`, 0.62, 1, -0.4);
    expect(readReversalContext(t.db, `${DAY} 10:06:00.000`).prevIndexPct).toBeNull();
    t.close();
  });

  it("今天还没有快照 → now 为 null，不报", () => {
    const t = setup();
    insDaily(t.db, "sh000001", "2026-11-25", 3200);
    insDaily(t.db, "sh000001", PREV, 3120);
    seedPoint(t.db, `${PREV} 15:05:00.000`, 0.18, 1, -3.4);
    const ctx = readReversalContext(t.db, `${DAY} 09:00:00.000`);
    expect(ctx.now).toBeNull();
    expect(detectCrossDayReversal(ctx)).toBeNull();
    t.close();
  });

  it("昨日收盘快照缺失 → prevClose 为 null，不报", () => {
    const t = setup();
    insDaily(t.db, "sh000001", "2026-11-25", 3200);
    insDaily(t.db, "sh000001", PREV, 3120);
    seedPoint(t.db, `${DAY} 10:05:00.000`, 0.62, 1, -0.4);
    const ctx = readReversalContext(t.db, `${DAY} 10:06:00.000`);
    expect(ctx.prevClose).toBeNull();
    expect(detectCrossDayReversal(ctx)).toBeNull();
    t.close();
  });
});
