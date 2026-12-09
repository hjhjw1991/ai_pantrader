import { describe, expect, it } from "vitest";
import { distanceChip, ladderPos } from "@/lib/ui/cockpit-levels";
import type { CockpitItem } from "@/lib/ui/adapters/cockpit";

const item = (o: Partial<CockpitItem>): CockpitItem => ({
  key: "k", code: "600000", name: "x", group: "持仓", action: "持有", tone: "hold", account: null,
  triggerPx: null, stopPx: null, targetPx: null, targetRef: false, targetSource: null, rrRatio: null,
  size: null, score: null, mainline: null, thesis: "", reasons: [], hints: [], lean: null,
  daily: null, weekly: null, resistance: null, support: null, filters: [], lowConf: [],
  price: null, pct: null, quoteTs: null, spark: [], ...o,
});

describe("distanceChip", () => {
  it("持仓：按离止损的跌幅分档上色", () => {
    expect(distanceChip(item({ price: 100, stopPx: 90 }))).toMatchObject({ text: "距止损 10.0%", tone: "text-ink-3" });
    expect(distanceChip(item({ price: 100, stopPx: 96 }))).toMatchObject({ text: "距止损 4.0%", tone: "text-warn" });
    expect(distanceChip(item({ price: 100, stopPx: 99 }))).toMatchObject({ text: "距止损 1.0%", tone: "text-danger" });
  });
  it("持仓：现价在止损及以下标出来，但提示按收盘判", () => {
    const c = distanceChip(item({ price: 95, stopPx: 96 }))!;
    expect(c.text).toBe("低于止损");
    expect(c.title).toContain("收盘");
    expect(distanceChip(item({ price: 96, stopPx: 96 }))!.text).toBe("低于止损");
  });
  it("候选：到价 / 接近 / 还远", () => {
    const g = { group: "候选" as const };
    expect(distanceChip(item({ ...g, price: 99, triggerPx: 100 }))!.text).toBe("已到价");
    expect(distanceChip(item({ ...g, price: 100, triggerPx: 100 }))!.text).toBe("已到价");
    expect(distanceChip(item({ ...g, price: 100.5, triggerPx: 100 }))).toMatchObject({ tone: "text-info" });
    expect(distanceChip(item({ ...g, price: 110, triggerPx: 100 }))).toMatchObject({ text: "距触发 9.1%", tone: "text-ink-3" });
  });
  it("缺价不出标签", () => {
    expect(distanceChip(item({ price: null, stopPx: 90 }))).toBeNull();
    expect(distanceChip(item({ group: "观察", price: 10, triggerPx: null }))).toBeNull();
  });
});

describe("ladderPos", () => {
  it("两端留 6%，按比例落点", () => {
    const p = ladderPos([90, 100, 110]);
    expect(p(90)).toBeCloseTo(6);
    expect(p(110)).toBeCloseTo(94);
    expect(p(100)).toBeCloseTo(50);
  });
  it("全相等或只有一个价时放中间", () => {
    expect(ladderPos([5])(5)).toBe(50);
    expect(ladderPos([5, 5])(5)).toBe(50);
  });
});
