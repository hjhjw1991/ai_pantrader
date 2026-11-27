/**
 * 跨日反转信号：昨天大跌、今天盘中强力收复。
 *
 * 纯判定函数逐条测四个条件（缺一不可）；db 读取路径用真库验证：
 * 前一日跌幅取 kline_daily 相邻两根、今日/昨收取快照聚合、asOf 截断不漏未来。
 */
import { describe, expect, it } from "vitest";
import { makeTempDb, insQuote, insSecurity, insDaily, type TempDb } from "../pit/helpers";
import {
  detectCrossDayReversal, readReversalContext, reversalStrength, type ReversalInput,
  type ReversalStrength,
  PREV_DROP_PCT, TODAY_BREADTH_MIN, TODAY_AVG_PCT_MIN,
  RECOVER_BREADTH_DELTA, RECOVER_LIMIT_DOWN_MAX,
  REVERSAL_DEDUPE_PREFIX, REVERSAL_LATE_DEDUPE_PREFIX,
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
    nowTs: `${DAY} 10:05:00.000`,
    firstHeldTs: `${DAY} 10:05:00.000`,
    ...over,
  };
}

describe("reversalStrength — 强反转时间窗", () => {
  const cases: Array<[string | null, ReversalStrength]> = [
    [`${DAY} 09:29:59.000`, "late"],      // 集合竞价时段不算盘中反转
    [`${DAY} 09:30:00.000`, "strong"],    // 含首
    [`${DAY} 10:39:59.000`, "strong"],
    [`${DAY} 10:40:00.000`, "late"],      // 不含尾
    [`${DAY} 11:20:00.000`, "late"],
    [`${DAY} 12:30:00.000`, "late"],      // 午休
    [`${DAY} 13:00:00.000`, "strong"],
    [`${DAY} 13:29:59.000`, "strong"],
    [`${DAY} 13:30:00.000`, "late"],
    [`${DAY} 14:50:00.000`, "late"],
    ["2026-11-27T01:35:00.000Z", "strong"], // UTC 01:35 = 上海 09:35，不能按 UTC 截字符串
    [null, "late"],
  ];
  for (const [ts, expected] of cases) {
    it(`${ts ?? "null"} → ${expected}`, () => {
      expect(reversalStrength(ts)).toBe(expected);
    });
  }
});

describe("detectCrossDayReversal — 纯判定", () => {
  it("昨天大跌 + 今天宽度/幅度双收复 → warn 级反转信号", () => {
    const s = detectCrossDayReversal(baseInput());
    expect(s).not.toBeNull();
    expect(s!.kind).toBe("cross_day_reversal");
    expect(s!.level).toBe("warn");
    expect(s!.strength).toBe("strong");
    expect(s!.dedupeKey).toBe(`${REVERSAL_DEDUPE_PREFIX}${DAY}`);
    expect(s!.title).toContain("强反转");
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

  it("强窗之外才出现 → 降为 info 一般反转，去重键与强信号分开", () => {
    const s = detectCrossDayReversal(baseInput({
      nowTs: `${DAY} 14:10:00.000`, firstHeldTs: `${DAY} 14:10:00.000`,
    }));
    expect(s).not.toBeNull();
    expect(s!.level).toBe("info");
    expect(s!.strength).toBe("late");
    expect(s!.title).toContain("一般反转");
    expect(s!.body).toContain("已过强窗");
    expect(s!.dedupeKey).toBe(`${REVERSAL_LATE_DEDUPE_PREFIX}${DAY}`);
    expect(s!.dedupeKey).not.toBe(`${REVERSAL_DEDUPE_PREFIX}${DAY}`);
  });

  it("首次出现在强窗、最新快照已过窗 → 仍判强（按出现时刻，不按扫描时刻）", () => {
    const s = detectCrossDayReversal(baseInput({
      nowTs: `${DAY} 10:45:00.000`, firstHeldTs: `${DAY} 09:40:00.000`,
    }));
    expect(s!.strength).toBe("strong");
    expect(s!.level).toBe("warn");
  });

  it("首次出现在窗外、最新快照回到强窗 → 仍是一般，不因采样抖动升级", () => {
    const s = detectCrossDayReversal(baseInput({
      nowTs: `${DAY} 13:05:00.000`, firstHeldTs: `${DAY} 11:25:00.000`,
    }));
    expect(s!.strength).toBe("late");
    expect(s!.level).toBe("info");
  });

  it("首次时点缺失时退回 nowTs 判定", () => {
    expect(detectCrossDayReversal(baseInput({
      firstHeldTs: null, nowTs: `${DAY} 09:45:00.000`,
    }))!.level).toBe("warn");
    expect(detectCrossDayReversal(baseInput({
      firstHeldTs: null, nowTs: `${DAY} 14:00:00.000`,
    }))!.level).toBe("info");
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
    expect(ctx.nowTs).toBe(`${DAY} 10:05:00.000`);
    expect(ctx.firstHeldTs).toBe(`${DAY} 10:05:00.000`);
    expect(detectCrossDayReversal(ctx)!.level).toBe("warn");
    t.close();
  });

  it("早盘强窗内先出现、窗外仍满足 → firstHeldTs 留住早盘时刻，仍判强", () => {
    const t = setup();
    insDaily(t.db, "sh000001", "2026-11-25", 3200);
    insDaily(t.db, "sh000001", PREV, 3120);
    seedPoint(t.db, `${PREV} 15:05:00.000`, 0.18, 1, -3.4);
    seedPoint(t.db, `${DAY} 09:40:00.000`, 0.62, 2, -0.4);
    seedPoint(t.db, `${DAY} 14:10:00.000`, 0.62, 2, -0.4);

    const ctx = readReversalContext(t.db, `${DAY} 14:11:00.000`);
    expect(ctx.nowTs).toBe(`${DAY} 14:10:00.000`);
    expect(ctx.firstHeldTs).toBe(`${DAY} 09:40:00.000`);
    expect(detectCrossDayReversal(ctx)!.level).toBe("warn");
    t.close();
  });

  it("盘中一直没达标，尾盘才转强 → firstHeldTs 落在窗外，判一般", () => {
    const t = setup();
    insDaily(t.db, "sh000001", "2026-11-25", 3200);
    insDaily(t.db, "sh000001", PREV, 3120);
    seedPoint(t.db, `${PREV} 15:05:00.000`, 0.18, 1, -3.4);
    seedPoint(t.db, `${DAY} 10:05:00.000`, 0.30, 2, -0.4);  // 宽度不够
    seedPoint(t.db, `${DAY} 14:10:00.000`, 0.62, 2, -0.4);

    const ctx = readReversalContext(t.db, `${DAY} 14:11:00.000`);
    expect(ctx.firstHeldTs).toBe(`${DAY} 14:10:00.000`);
    expect(detectCrossDayReversal(ctx)!.level).toBe("info");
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
    expect(ctx.firstHeldTs).toBeNull();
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
