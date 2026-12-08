import { describe, it, expect } from "vitest";
import { calmarCaveats, configDiff, normalizedEquity } from "@/lib/ui/report-compare";

const eq = (vals: number[]) => vals.map((v, i) => ({ date: `2025-01-${String(i + 1).padStart(2, "0")}`, equity: v, position: 0 }));

describe("calmarCaveats", () => {
  it("短区间少成交：列出原因", () => {
    const c = calmarCaveats({ equity: eq([100, 99, 101]), metrics: { trades: 7 } as any });
    expect(c).toEqual(["成交 7 笔 < 30", "3 个交易日 < 252"]);
  });
  it("零回撤单列", () => {
    expect(calmarCaveats({ equity: eq([100, 101, 102]), metrics: { trades: 40 } as any })[0]).toBe("零回撤");
  });
  it("样本够：没有原因", () => {
    const v = Array.from({ length: 300 }, (_, i) => 100 + Math.sin(i) * 5);
    expect(calmarCaveats({ equity: eq(v).map((p, i) => ({ ...p, date: `d${i}` })), metrics: { trades: 40 } as any })).toEqual([]);
  });
});

describe("normalizedEquity", () => {
  it("起点归一为 1", () => {
    expect(normalizedEquity({ equity: eq([200, 220]) }).map(p => p.value)).toEqual([1, 1.1]);
  });
  it("起点非正：空", () => {
    expect(normalizedEquity({ equity: eq([0, 1]) })).toEqual([]);
    expect(normalizedEquity({ equity: [] })).toEqual([]);
  });
});

describe("configDiff", () => {
  it("只列不同的参数，缺失记 undefined，数组整体比较", () => {
    const a = { version: "1.0", 择时: { 进攻: 0.7, 中性: 0.4 }, 止盈: [0.08, 0.15] };
    const b = { version: "1.0", 择时: { 进攻: 0.5, 中性: 0.4 }, 止盈: [0.08, 0.2], 新参数: 1 };
    expect(configDiff([a, b])).toEqual([
      { path: "择时.进攻", values: [0.7, 0.5] },
      { path: "新参数", values: [undefined, 1] },
      { path: "止盈", values: [[0.08, 0.15], [0.08, 0.2]] },
    ]);
  });
  it("缺 config 的老存档：当空配置，不多出空路径行", () => {
    expect(configDiff([{ a: 1 }, undefined])).toEqual([{ path: "a", values: [1, undefined] }]);
  });
  it("完全相同：空", () => {
    expect(configDiff([{ a: 1 }, { a: 1 }])).toEqual([]);
  });
});
