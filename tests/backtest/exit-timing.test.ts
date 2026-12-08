import { describe, it, expect } from "vitest";
import { compareExitTiming, type TimingBar } from "@/lib/backtest/exit-timing";
import type { ClosedTrade, ReplayTrade } from "@/lib/backtest/types";

const SLIP = 0.001;
const COSTS = { slippage: SLIP, feeRate: 0.0005, minFee: 5 };
const feeOf = (px: number, qty: number) => Math.max(COSTS.minFee, px * qty * COSTS.feeRate);
const bars = new Map<string, TimingBar>();
const setBar = (code: string, date: string, b: Partial<TimingBar> & { c: number }) =>
  bars.set(`${code}|${date}`, { o: b.c, h: b.c, l: b.c, prevClose: null, adj: 1, ...b });
const lookup = (code: string, date: string) => bars.get(`${code}|${date}`) ?? null;

function trip(code: string, entryPx: number, decidedOn: string, exitDate: string, exitOpen: number, qty = 100, entryDate = "2026-01-01") {
  const px = exitOpen * (1 - SLIP);
  const fee = feeOf(px, qty);
  const closed: ClosedTrade = {
    code, account: "A" as any, entryDate, exitDate,
    entryPx, exitPx: px, qty, pnl: (px - entryPx) * qty - fee, fees: fee, holdDays: 3,
  };
  const trade: ReplayTrade = { decidedOn, filledOn: exitDate, code, account: "A" as any, side: "sell", px, qty, fee };
  return { closed, trade };
}

describe("compareExitTiming", () => {
  it("破位后隔夜低开：收盘卖把亏损变小，胜率可能翻转", () => {
    bars.clear();
    setBar("600001", "2026-02-02", { c: 10.2, o: 10.5, h: 10.6, l: 10.1, prevClose: 10.6 });
    setBar("600001", "2026-02-03", { c: 9.5, o: 9.6 });
    const t = trip("600001", 10, "2026-02-02", "2026-02-03", 9.6);
    const s = compareExitTiming([t.closed], [t.trade], COSTS, lookup);
    expect(s.all.n).toBe(1);
    expect(s.rows[0].actualRet).toBeLessThan(0);
    expect(s.rows[0].altRet).toBeGreaterThan(0);          // 10.2 收盘卖还是赚的
    expect(s.all.winRateActual).toBe(0);
    expect(s.all.winRateAlt).toBe(1);
    expect(s.all.altBetter).toBe(1);
    expect(s.rows[0].gap).toBeCloseTo(9.6 / 10.2 - 1, 9);
    expect(s.gainExits.n).toBe(1);                        // 决策日收盘 10.2 > 成本 → 浮盈离场
  });

  it("隔夜高开：次日开盘卖更好", () => {
    bars.clear();
    setBar("600002", "2026-02-02", { c: 9.0, o: 9.4, h: 9.5, l: 8.9, prevClose: 9.5 });
    setBar("600002", "2026-02-03", { c: 9.3, o: 9.3 });
    const t = trip("600002", 10, "2026-02-02", "2026-02-03", 9.3);
    const s = compareExitTiming([t.closed], [t.trade], COSTS, lookup);
    expect(s.all.altWorse).toBe(1);
    expect(s.lossExits.n).toBe(1);
    expect(s.rows[0].altRet).toBeLessThan(s.rows[0].actualRet);
  });

  it("决策日收盘一字跌停：收盘也卖不出，反事实等于实际", () => {
    bars.clear();
    setBar("600003", "2026-02-02", { c: 9.0, prevClose: 10 });     // o=h=l=c=9.0，跌 10%
    setBar("600003", "2026-02-03", { c: 8.5, o: 8.5 });
    const t = trip("600003", 10, "2026-02-02", "2026-02-03", 8.5);
    const s = compareExitTiming([t.closed], [t.trade], COSTS, lookup);
    expect(s.lockedAtClose).toBe(1);
    expect(s.rows[0].altRet).toBeCloseTo(s.rows[0].actualRet, 12);
    expect(s.all.same).toBe(1);
  });

  it("次日除权：收盘价换到成交日复权口径再比，不把分红当成跳空", () => {
    bars.clear();
    // 10 送 10：成交日原始价减半、因子翻倍。真实隔夜没跳空
    setBar("600004", "2026-02-02", { c: 12, o: 12, h: 12.2, l: 11.8, prevClose: 12, adj: 1 });
    setBar("600004", "2026-02-03", { c: 6, o: 6, adj: 2 });
    const t = trip("600004", 5, "2026-02-02", "2026-02-03", 6);
    const s = compareExitTiming([t.closed], [t.trade], COSTS, lookup);
    expect(s.rows[0].gap).toBeCloseTo(0, 12);
    expect(s.rows[0].altRet).toBeCloseTo(s.rows[0].actualRet, 12);
  });

  it("限价离场、退市清算、缺行情都跳过并计数", () => {
    bars.clear();
    setBar("600005", "2026-02-02", { c: 10, o: 10, h: 10.2, l: 9.9 });
    setBar("600005", "2026-02-03", { c: 11, o: 10.5, h: 11.2, l: 10.4 });
    const lim = trip("600005", 9, "2026-02-02", "2026-02-03", 10.5);
    lim.closed.exitPx = 11 * (1 - SLIP); lim.trade.px = lim.closed.exitPx;       // 止盈限价 11 成交，不是开盘价
    const del = trip("600006", 9, "2026-02-03", "2026-02-03", 9);
    const miss = trip("600007", 9, "2026-02-02", "2026-02-03", 9);
    const orphan = trip("600008", 9, "2026-02-02", "2026-02-03", 9);
    const s = compareExitTiming(
      [lim.closed, del.closed, miss.closed, orphan.closed], [lim.trade, del.trade, miss.trade], COSTS, lookup
    );
    expect(s.all.n).toBe(0);
    expect(s.skipped).toEqual({ 退市清算: 1, 找不到卖出决策: 1, 缺行情: 1, 限价离场: 1, 决策日刚买入: 0 });
  });

  it("决策日当天买入的仓：T+1 当天收盘卖不出，跳过", () => {
    bars.clear();
    setBar("600009", "2026-02-02", { c: 10.2, o: 10, h: 10.3, l: 9.9 });
    setBar("600009", "2026-02-03", { c: 9.5, o: 9.6 });
    const t = trip("600009", 10, "2026-02-02", "2026-02-03", 9.6, 100, "2026-02-02");
    const s = compareExitTiming([t.closed], [t.trade], COSTS, lookup);
    expect(s.all.n).toBe(0);
    expect(s.skipped.决策日刚买入).toBe(1);
  });

  it("反事实卖出费按 replay 同式重算：小单吃 5 元最低收费，不按价格比例缩放", () => {
    bars.clear();
    setBar("600010", "2026-02-02", { c: 12, o: 11, h: 12.1, l: 10.9 });
    setBar("600010", "2026-02-03", { c: 9.5, o: 9.6 });
    const t = trip("600010", 10, "2026-02-02", "2026-02-03", 9.6);
    const s = compareExitTiming([t.closed], [t.trade], COSTS, lookup);
    const altPx = 12 * (1 - SLIP);
    expect(s.rows[0].altRet).toBeCloseTo(((altPx - 10) * 100 - 5) / 1000, 12);
    // 大单：按费率
    const big = trip("600010", 10, "2026-02-02", "2026-02-03", 9.6, 100_000);
    const s2 = compareExitTiming([big.closed], [big.trade], COSTS, lookup);
    expect(s2.rows[0].altRet).toBeCloseTo(((altPx - 10) * 100_000 - altPx * 100_000 * 0.0005) / 1_000_000, 12);
  });

  it("同账户同票同日两笔卖出：按序各配各的决策", () => {
    bars.clear();
    setBar("600011", "2026-02-01", { c: 11, o: 11, h: 11.2, l: 10.8 });
    setBar("600011", "2026-02-02", { c: 10.2, o: 10.5, h: 10.6, l: 10.1 });
    setBar("600011", "2026-02-03", { c: 9.5, o: 9.6 });
    const a = trip("600011", 10, "2026-02-01", "2026-02-03", 9.6, 100);
    const b = trip("600011", 10, "2026-02-02", "2026-02-03", 9.6, 200);
    const s = compareExitTiming([a.closed, b.closed], [a.trade, b.trade], COSTS, lookup);
    expect(s.all.n).toBe(2);
    expect(s.rows.map(r => r.decidedOn)).toEqual(["2026-02-01", "2026-02-02"]);
  });
});
