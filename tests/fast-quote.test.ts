import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "@/lib/db";
import { runMigrations } from "@/lib/db/migrate";
import { collectQuoteLive } from "@/lib/data/collectors/quote-live";
import { createFastQuoteLoop, fastQuoteCodes, inContinuousSession } from "@/lib/data/fast-quote";
import { fastQuoteMs } from "@/lib/data/autostart";
import { latestQuotes } from "@/lib/ui/queries";
import { diffAndNotify, diffHardLines, readSignalState, recentNotifications } from "@/lib/ui/notify";
import { runFastWatch } from "@/lib/plan/watch";
import type { SignalCard } from "@/lib/contracts";

/**
 * 关注票快速报价循环：持仓/观察池约 15 秒一拍，止损与到触发价不再等 5 分钟的全市场快照。
 */
let dir: string, db: any;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-fast-"));
  db = openDb(path.join(dir, "t.db"));
  runMigrations(db);
  // 2026-08-05 10:00 上海
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-08-05T02:00:00Z"));
  db.prepare("INSERT INTO trading_calendar (date, is_open, source) VALUES ('2026-08-05', 1, 't')").run();
  db.prepare("INSERT INTO account (id, name, type) VALUES ('a', 'A', '波段')").run();
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const gtimgLine = (code: string, price: string) => {
  const f = Array(88).fill("1");
  f[1] = "x"; f[2] = code; f[3] = price; f[4] = "12.0"; f[5] = "12.1";
  f[30] = "20260805100000";
  f[32] = "1.5"; f[33] = "13.2"; f[34] = "12.8"; f[38] = "2.2"; f[43] = "3.1";
  return `v_${code.startsWith("6") ? "sh" : "sz"}${code}="${f.join("~")}";`;
};
const client = (prices: Record<string, string>, ok = true) => ({
  source: "stub",
  breaker: { isOpen: () => false, record() {}, reset() {} } as any,
  calls: 0,
  async get() {
    this.calls++;
    const text = Object.entries(prices).map(([c, p]) => gtimgLine(c, p)).join("\n");
    return ok ? { ok: true as const, text, status: 200, latencyMs: 1 }
              : { ok: false as const, error: "boom", latencyMs: 1 };
  },
});
const hold = (code: string, cost: number, stopPx: number | null = null) =>
  db.prepare(`INSERT INTO position (account_id, code, qty, cost, open_date, stop_px)
              VALUES ('a', ?, 100, ?, '2026-08-01', ?)`).run(code, cost, stopPx);
const watch = (code: string, trigger: number, stop: number | null = null) =>
  db.prepare(`INSERT INTO watchpool (code, name, trigger_px, stop_px, added_at, active)
              VALUES (?, '观察票', ?, ?, '2026-08-01 09:00:00', 1)`).run(code, trigger, stop);
const snap = (ts: string, code: string, price: number) =>
  db.prepare(`INSERT INTO quote_snapshot (ts, code, price, pct, turnover, amplitude, bid_ask_json)
              VALUES (?, ?, ?, 1, 1, 1, '{}')`).run(ts, code, price);
const card = (): SignalCard => ({
  ts: "2026-08-05 10:00:00.000", phase: "盘中", strategyId: "t", strategyName: "t",
  env: { gear: "中性", targetPosition: 0.4, reasons: [], factors: [], lowConfidenceFactors: [] },
  candidates: [], holdings: [], warnings: [], advisorInfluenced: false,
} as any);

describe("时段与名单", () => {
  it("只在连续竞价时段跑", () => {
    for (const hm of ["09:30", "10:00", "11:30", "13:00", "15:00"]) expect(inContinuousSession(hm), hm).toBe(true);
    for (const hm of ["09:25", "11:31", "12:00", "12:59", "15:01"]) expect(inContinuousSession(hm), hm).toBe(false);
  });

  it("持仓排最前，截断时丢的不是持仓", () => {
    for (let i = 0; i < 5; i++) watch(`60000${i}`, 10);
    hold("000001", 10);
    const codes = fastQuoteCodes(db, "2026-08-05", 3);
    expect(codes[0]).toBe("000001");
    expect(codes).toHaveLength(3);
  });

  it("间隔配置：缺省 15 秒，0 关掉，下限 5 秒", () => {
    expect(fastQuoteMs({})).toBe(15_000);
    expect(fastQuoteMs({ PANTRADER_FAST_QUOTE_MS: "0" })).toBe(0);
    expect(fastQuoteMs({ PANTRADER_FAST_QUOTE_MS: "1000" })).toBe(5_000);
    expect(fastQuoteMs({ PANTRADER_FAST_QUOTE_MS: "abc" })).toBe(0);
  });
});

describe("collectQuoteLive", () => {
  it("每票一行 upsert，不写 quote_snapshot", async () => {
    await collectQuoteLive(db, client({ "600000": "10.0" }) as any, ["600000"]);
    vi.setSystemTime(new Date("2026-08-05T02:00:15Z"));
    const r = await collectQuoteLive(db, client({ "600000": "10.5" }) as any, ["600000"]);
    expect(r).toEqual({ written: 1, failedBatches: 0, stale: 0 });
    const rows = db.prepare("SELECT code, ts, price, quote_ts FROM quote_live").all();
    expect(rows).toEqual([{ code: "600000", ts: "2026-08-05 10:00:15.000", price: 10.5, quote_ts: "20260805100000" }]);
    expect(db.prepare("SELECT COUNT(*) n FROM quote_snapshot").get().n).toBe(0);
  });

  it("批次失败只计数", async () => {
    const r = await collectQuoteLive(db, client({}, false) as any, ["600000"]);
    expect(r).toEqual({ written: 0, failedBatches: 1, stale: 0 });
  });

  it("行情时间不是今天（停牌）的不写，免得旧价被当成今天的价", async () => {
    vi.setSystemTime(new Date("2026-08-06T02:00:00Z"));   // 行情停在 08-05
    const r = await collectQuoteLive(db, client({ "600000": "10.0" }) as any, ["600000"]);
    expect(r).toEqual({ written: 0, failedBatches: 0, stale: 1 });
    expect(db.prepare("SELECT COUNT(*) n FROM quote_live").get().n).toBe(0);
  });
});

describe("latestQuotes 叠加快速报价", () => {
  it("比快照新才盖；坏价跳过退回快照", async () => {
    snap("2026-08-05 09:55:00", "600000", 10);
    snap("2026-08-05 09:55:00", "600001", 20);
    snap("2026-08-05 10:05:00", "600002", 30);   // 快照比快速报价新
    db.prepare(`INSERT INTO quote_live (code, ts, price, pct, turnover, amplitude) VALUES
      ('600000', '2026-08-05 10:00:00.000', 9.5, -5, 1, 1),
      ('600001', '2026-08-05 10:00:00.000', 0, 0, 0, 0),
      ('600002', '2026-08-05 10:00:00.000', 31, 1, 1, 1),
      ('600003', '2026-08-05 10:00:00.000', 40, 1, 1, 1)`).run();
    const m = latestQuotes(db, ["600000", "600001", "600002", "600003"]);
    expect(m.get("600000")!.price).toBe(9.5);
    expect(m.get("600001")!.price).toBe(20);
    expect(m.get("600002")!.price).toBe(30);
    expect(m.get("600003")!.price).toBe(40);   // 只有快速报价也能用
  });

  it("没有 quote_live 表的旧库照常工作", () => {
    db.exec("DROP TABLE quote_live");
    snap("2026-08-05 09:55:00", "600000", 10);
    expect(latestQuotes(db, ["600000"]).get("600000")!.price).toBe(10);
  });
});

describe("硬线告警：快慢两条路共用状态，不重发", () => {
  const alert = [{ code: "600000", line: "止损", level: "danger" }];

  it("还没有任何状态时快路径不响、不建状态", () => {
    expect(diffHardLines(db, alert)).toBe(false);
    expect(readSignalState(db)).toBeNull();
  });

  it("快路径先响，随后 5 分钟那条路看到同一告警不再响", () => {
    diffAndNotify(db, card(), []);                    // 建初始状态
    expect(diffHardLines(db, alert)).toBe(true);
    expect(diffHardLines(db, alert)).toBe(false);    // 下一拍同一告警
    diffAndNotify(db, card(), alert);
    expect(recentNotifications(db).filter(n => n.kind === "hard_line")).toHaveLength(1);
  });

  it("当天回升后再破不重发（防抖）；第二天再破会再响", () => {
    diffAndNotify(db, card(), []);
    expect(diffHardLines(db, alert)).toBe(true);
    expect(diffHardLines(db, [])).toBe(false);         // 回到线上
    expect(diffHardLines(db, alert)).toBe(false);      // 当天再破：不刷屏
    vi.setSystemTime(new Date("2026-08-06T02:00:00Z"));
    expect(diffHardLines(db, [])).toBe(false);
    expect(diffHardLines(db, alert)).toBe(true);       // 第二天再破：响
  });

  it("不知道（null）不改状态", () => {
    diffAndNotify(db, card(), alert);
    diffHardLines(db, null);
    expect(readSignalState(db)!.alertKeys).toBe("600000:止损:danger");
  });
});

describe("runFastWatch", () => {
  it("持仓破逐票止损价 → critical 一次", () => {
    hold("600000", 10, 9.6);
    diffAndNotify(db, card(), []);
    db.prepare(`INSERT INTO quote_live (code, ts, price, pct, turnover, amplitude)
                VALUES ('600000', '2026-08-05 10:00:00.000', 9.5, -5, 1, 1)`).run();
    expect(runFastWatch(db).notified).toBe(1);
    expect(runFastWatch(db).notified).toBe(0);
    const n = recentNotifications(db).filter(x => x.kind === "hard_line");
    expect(n).toHaveLength(1);
    expect(n[0].severity).toBe("critical");
  });

  it("有持仓但一只报价都没有：不知道，不清空已有告警状态", () => {
    hold("600000", 10, 9.6);
    diffAndNotify(db, card(), [{ code: "600000", line: "止损", level: "danger" }]);
    runFastWatch(db);
    expect(readSignalState(db)!.alertKeys).toBe("600000:止损:danger");
  });

  it("观察池到触发价 → warn，每票每天一次；昨天的价不算", () => {
    watch("600001", 10, 9.5);
    snap("2026-08-04 14:55:00", "600001", 9.8);      // 昨天就在触发价下方
    expect(runFastWatch(db).notified).toBe(0);
    db.prepare(`INSERT INTO quote_live (code, ts, price, pct, turnover, amplitude)
                VALUES ('600001', '2026-08-05 10:00:00.000', 9.9, -1, 1, 1)`).run();
    expect(runFastWatch(db).notified).toBe(1);
    expect(runFastWatch(db).notified).toBe(0);
    const n = recentNotifications(db).filter(x => x.kind === "watch_trigger");
    expect(n).toHaveLength(1);
    expect(n[0].severity).toBe("warn");
    expect(n[0].title).toContain("600001");
  });
});

describe("createFastQuoteLoop", () => {
  it("时段内交易日：拉报价并调上层告警", async () => {
    hold("600000", 10);
    let called = 0;
    const loop = createFastQuoteLoop({
      db, client: client({ "600000": "10.2" }) as any,
      onQuotes: () => { called++; return { notified: 0 }; },
    });
    const t = await loop.tickOnce();
    expect(t).toMatchObject({ ran: true, codes: 1, written: 1 });
    expect(called).toBe(1);
  });

  it("午休 / 非交易日 / 没有关注票 不跑", async () => {
    const c = client({ "600000": "10" });
    const loop = createFastQuoteLoop({ db, client: c as any });
    expect((await loop.tickOnce()).reason).toBe("没有关注的票");
    hold("600000", 10);
    vi.setSystemTime(new Date("2026-08-05T04:00:00Z"));   // 12:00
    expect((await loop.tickOnce()).reason).toBe("非连续竞价时段");
    expect(c.calls).toBe(0);
    vi.setSystemTime(new Date("2026-08-08T02:00:00Z"));   // 周六：不探测直接判休市
    expect((await loop.tickOnce()).reason).toBe("非交易日");
    expect(c.calls).toBe(0);
    // 周四日历里没有，探测拿到的行情时间是 08-05 → 没开；09:40 之后记住，不再每拍探测
    vi.setSystemTime(new Date("2026-08-06T01:45:00Z"));   // 09:45
    expect((await loop.tickOnce()).reason).toBe("非交易日");
    const probes = c.calls;
    expect(probes).toBeGreaterThan(0);
    expect((await loop.tickOnce()).reason).toBe("非交易日");
    expect(c.calls).toBe(probes);
  });

  it("日历里还没有今天（开盘头几分钟）：探测确认开市后照常跑", async () => {
    db.prepare("DELETE FROM trading_calendar").run();
    hold("600000", 10);
    vi.setSystemTime(new Date("2026-08-05T01:31:00Z"));   // 09:31
    const loop = createFastQuoteLoop({ db, client: client({ "600000": "10" }) as any });
    expect(await loop.tickOnce()).toMatchObject({ ran: true, written: 1 });
  });

  it("上一拍没跑完就跳过，不叠请求", async () => {
    hold("600000", 10);
    let release!: () => void;
    const slow = {
      ...client({ "600000": "10" }),
      get: () => new Promise<any>(res => { release = () => res({ ok: true, text: gtimgLine("600000", "10"), status: 200, latencyMs: 1 }); }),
    };
    const loop = createFastQuoteLoop({ db, client: slow as any });
    const first = loop.tickOnce();
    await Promise.resolve();
    expect((await loop.tickOnce()).reason).toBe("上一拍未完成");
    release();
    expect((await first).ran).toBe(true);
  });

  it("上层告警抛错不影响报价落库", async () => {
    hold("600000", 10);
    const loop = createFastQuoteLoop({
      db, client: client({ "600000": "10" }) as any,
      onQuotes: () => { throw new Error("x"); },
    });
    expect(await loop.tickOnce()).toMatchObject({ ran: true, written: 1, notified: 0 });
  });
});
