/**
 * 盘中信号盯守：日线信号卡与盘中情绪两段互不依赖。
 *
 * 起因：策略配置不可用 / 信号卡算不出来时，runSignalWatch 以前直接 return，
 * 于是只依赖快照的盘中情绪告警整段被跳过 —— 最该响的时候一条都不响。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDb, type TempDb } from "../pit/helpers";
import type { MoodSignal } from "@/lib/sentiment/intraday";

const state = vi.hoisted(() => ({
  strategy: { available: false, reason: "测试：没有策略文件" } as Record<string, unknown>,
  signals: [] as MoodSignal[],
  moodThrows: false,
}));

vi.mock("@/lib/ui/adapters/strategy", () => ({
  readStrategyConfig: () => state.strategy,
}));
vi.mock("@/lib/sentiment/intraday", () => ({
  intradayMood: () => {
    if (state.moodThrows) throw new Error("快照表坏了");
    return { signals: state.signals };
  },
}));
// 绝不真的外发
vi.mock("@/lib/ui/push", () => ({ pushOutbound: () => {} }));

const { runSignalWatch } = await import("@/lib/plan/watch");

const DAY = "2026-09-24";
const weak = (level: "warn" | "critical"): MoodSignal => ({
  kind: "mood_shift", level, title: "盘中情绪转弱", body: "x",
  dedupeKey: level === "critical" ? `mood:weak:critical:${DAY}` : `mood:weak:${DAY}`,
  ...(level === "warn" ? { supersededBy: `mood:weak:critical:${DAY}` } : {}),
});

let t: TempDb;
beforeEach(() => {
  t = makeTempDb();
  state.strategy = { available: false, reason: "测试：没有策略文件" };
  state.signals = [];
  state.moodThrows = false;
});
afterEach(() => { t.close(); });

const keys = () => (t.db.prepare("SELECT dedupe_key FROM notification ORDER BY id").all() as Array<{ dedupe_key: string }>)
  .map(r => r.dedupe_key);

describe("runSignalWatch", () => {
  it("策略配置不可用时，盘中情绪通知照样发", async () => {
    state.signals = [weak("critical")];
    const r = await runSignalWatch(t.db);
    expect(r.notified).toBe(1);
    expect(r.reason).toContain("策略配置不可用");
    expect(keys()).toEqual([`mood:weak:critical:${DAY}`]);
  });

  it("信号卡那段抛异常也不挡情绪，且整体不抛", async () => {
    state.strategy = { get available(): boolean { throw new Error("yaml 解析炸了"); } };
    state.signals = [weak("warn")];
    const r = await runSignalWatch(t.db);
    expect(r.notified).toBe(1);
    expect(r.reason).toContain("yaml 解析炸了");
  });

  it("情绪算不出来也不抛", async () => {
    state.moodThrows = true;
    await expect(runSignalWatch(t.db)).resolves.toMatchObject({ notified: 0 });
  });

  it("info 级不弹", async () => {
    state.signals = [{ kind: "overheat", level: "info", title: "过热", body: "", dedupeKey: `hot:${DAY}` }];
    expect((await runSignalWatch(t.db)).notified).toBe(0);
  });

  it("warn 之后升级到 critical 照样响；critical 之后再来 warn 不再响", async () => {
    state.signals = [weak("warn")];
    expect((await runSignalWatch(t.db)).notified).toBe(1);
    state.signals = [weak("critical")];
    expect((await runSignalWatch(t.db)).notified).toBe(1);
    expect(keys()).toEqual([`mood:weak:${DAY}`, `mood:weak:critical:${DAY}`]);

    // 另一种顺序：先 critical，再 warn
    t.db.prepare("DELETE FROM notification").run();
    state.signals = [weak("critical")];
    expect((await runSignalWatch(t.db)).notified).toBe(1);
    state.signals = [weak("warn")];
    expect((await runSignalWatch(t.db)).notified).toBe(0);
    expect(keys()).toEqual([`mood:weak:critical:${DAY}`]);
  });

  /**
   * 回归（2026-12-22 生产报告）：「持续走弱」去重键按天，手机只响一次，
   * 但每 5 分钟一轮都往决策日志写一条「已通知」，一天 30 条，看着像推了 30 次。
   */
  it("同一件事当天只记一条决策日志，且「已通知」只在真推出去时才写", async () => {
    const logs = () => t.db.prepare(
      "SELECT event, notified, detail FROM decision_log WHERE event LIKE 'mood_%' ORDER BY id",
    ).all() as Array<{ event: string; notified: number; detail: string }>;

    state.signals = [weak("warn")];
    for (let i = 0; i < 3; i++) await runSignalWatch(t.db);
    expect(logs()).toHaveLength(1);
    expect(logs()[0].notified).toBe(1);

    // 通知表里已经有了（比如重启前推过），日志第一次记也不能说「已通知」
    t.db.prepare("DELETE FROM decision_log").run();
    await runSignalWatch(t.db);
    expect(logs()).toHaveLength(1);
    expect(logs()[0].notified).toBe(0);
    expect(logs()[0].detail).toMatch(/｜今天已通知过，不重复推$/);

    // info 级同样只记一条
    t.db.prepare("DELETE FROM decision_log").run();
    state.signals = [{ kind: "overheat", level: "info", title: "过热", body: "", dedupeKey: `hot:${DAY}` }];
    for (let i = 0; i < 3; i++) await runSignalWatch(t.db);
    expect(logs()).toHaveLength(1);
  });
});

describe("反抽别追", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("持仓急跌后单日反弹 → warn 通知 + 决策日志（带规则版本，供夜间对账）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-21T02:30:00Z")); // 上海 10:30
    const db = t.db;
    db.prepare("INSERT INTO account (id, name, type) VALUES ('a', 'A', '波段')").run();
    db.prepare(`INSERT INTO position (account_id, code, qty, cost, open_date, stop_px)
                VALUES ('a', '000001', 100, 10, '2026-08-01', NULL)`).run();
    const k = db.prepare(`INSERT INTO kline_daily (code, date, o, h, l, c, vol, amount, adj_factor)
                          VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1)`);
    k.run("000001", "2026-12-17", 10, 10, 10, 10);
    k.run("000001", "2026-12-18", 9.7, 9.7, 9.7, 9.7);
    db.prepare(`INSERT INTO quote_snapshot (ts, code, price, pct, turnover, amplitude, bid_ask_json)
                VALUES ('2026-12-21 10:29:00', '000001', 10.28, 6, 1, 1, '{}')`).run();

    await runSignalWatch(db);
    const n = db.prepare("SELECT kind, severity, dedupe_key FROM notification").all();
    expect(n).toEqual([{ kind: "bounce_trap", severity: "warn", dedupe_key: "bounce_trap:2026-12-21:000001" }]);
    const log = db.prepare("SELECT event, code, extra FROM decision_log").all() as Array<{ event: string; code: string; extra: string }>;
    expect(log.map(r => [r.event, r.code])).toEqual([["bounce_trap", "000001"]]);
    expect(JSON.parse(log[0].extra)).toMatchObject({ scope: "holding", ruleVersion: "2026-12-22" });

    // 同日再跑：去重，不再发、不再记
    await runSignalWatch(db);
    expect(db.prepare("SELECT COUNT(*) n FROM notification").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) n FROM decision_log").get()).toEqual({ n: 1 });
  });
});
