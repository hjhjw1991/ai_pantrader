import { describe, it, expect } from "vitest";
import {
  closeBreaksStop, entryFill, holdEndOffset, isOneLimitDown, newTrail, takeProfitFill,
  trailAfterDay, trailExitToday, type TrailRule,
} from "@/lib/execution/fill-rules";

const b = (o: number, h: number, l: number, c: number) => ({ o, h, l, c });

describe("execution/fill-rules 入场", () => {
  it("低吸：最低够到触发价，按 min(开盘, 触发价)", () => {
    expect(entryFill("低吸", b(9.8, 10, 9.0, 9.4), 9.5).px).toBe(9.5);
    expect(entryFill("低吸", b(9.3, 10, 9.0, 9.4), 9.5).px).toBe(9.3);
    expect(entryFill("低吸", b(9.8, 10, 9.6, 9.7), 9.5).px).toBeNull();
  });
  it("突破：最高够到触发价，按 max(开盘, 触发价)；一字涨停买不进", () => {
    expect(entryFill("突破", b(10, 10.6, 9.9, 10.4), 10.5).px).toBe(10.5);
    expect(entryFill("突破", b(10.7, 10.9, 10.6, 10.8), 10.5).px).toBe(10.7);
    const lock = entryFill("突破", b(11, 11, 11, 11), 10.5);
    expect(lock.px).toBeNull();
    expect(lock.note).toContain("一字涨停");
  });
});

describe("execution/fill-rules 离场", () => {
  it("止损看收盘价：盘中破位收回来不算，收盘在线下才算", () => {
    expect(closeBreaksStop(b(10, 10.2, 8.5, 9.5), 9)).toBe(false);
    expect(closeBreaksStop(b(10, 10.2, 8.5, 9.0), 9)).toBe(true);
    expect(closeBreaksStop(b(10, 10.2, 8.5, 8.0), null)).toBe(false);
  });
  it("止盈：开盘越过按开盘价，盘中够到按止盈价", () => {
    expect(takeProfitFill(b(11, 11.2, 10.9, 11), 10.5)).toBe(11);
    expect(takeProfitFill(b(10, 10.6, 9.9, 10.2), 10.5)).toBe(10.5);
    expect(takeProfitFill(b(10, 10.4, 9.9, 10.2), 10.5)).toBeNull();
  });
  it("一字跌停 = 全天一个价且收在昨收下；一字涨停不算", () => {
    expect(isOneLimitDown(b(9, 9, 9, 9), 10)).toBe(true);
    expect(isOneLimitDown(b(11, 11, 11, 11), 10)).toBe(false);
    expect(isOneLimitDown(b(9, 9.3, 9, 9.1), 10)).toBe(false);
    // 全天一个价但只跌 1%：数据补出来的平盘行，不是封死的跌停
    expect(isOneLimitDown(b(9.9, 9.9, 9.9, 9.9), 10)).toBe(false);
    expect(isOneLimitDown(b(9.5, 9.5, 9.5, 9.5), 10)).toBe(true);   // ST 5%
  });
});

describe("execution/fill-rules 移动止损", () => {
  const rule: TrailRule = { drawdownPct: 10, activatePct: 0 };
  it("连续两天收盘在线下才离场；中间收回去就重新计数", () => {
    const st = newTrail(10);
    trailAfterDay(st, b(10, 12, 10, 11.5), rule, 10);   // 峰 12 → 线 10.8
    expect(st.level).toBeCloseTo(10.8, 9);
    const d1 = b(11, 11, 10.5, 10.7);                     // 第 1 天收在线下
    expect(trailExitToday(st, d1)).toBe(false);
    trailAfterDay(st, d1, rule, 10);
    const d2 = b(10.9, 11, 10.8, 10.9);                   // 收回线上 → 清零
    expect(trailExitToday(st, d2)).toBe(false);
    trailAfterDay(st, d2, rule, 10);
    expect(st.breachDays).toBe(0);
    const d3 = b(10.7, 10.8, 10.5, 10.6);
    expect(trailExitToday(st, d3)).toBe(false);
    trailAfterDay(st, d3, rule, 10);
    expect(trailExitToday(st, b(10.6, 10.7, 10.4, 10.5))).toBe(true);
  });
  it("当天最高价不参与当天的判定 —— 收盘后才抬线", () => {
    const st = newTrail(10);
    // 当天冲到 20 再收 10.5：若先抬峰值，线 18 → 立刻收在线下；正确做法是线还没激活
    expect(trailExitToday(st, b(10, 20, 10, 10.5))).toBe(false);
  });
  it("浮盈没到起始线不激活", () => {
    const st = newTrail(10);
    trailAfterDay(st, b(10, 10.4, 10, 10.3), { drawdownPct: 5, activatePct: 5 }, 10);
    expect(st.level).toBeNull();
  });
});

describe("execution/fill-rules 持有期", () => {
  it("从买入算：盘中成交日是第 1 天，收盘成交从次日算；至少 T+1", () => {
    expect(holdEndOffset(5, false)).toBe(4);
    expect(holdEndOffset(5, true)).toBe(5);
    expect(holdEndOffset(1, false)).toBe(1);
  });
});
