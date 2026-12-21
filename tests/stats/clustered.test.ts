import { describe, it, expect } from "vitest";
import {
  clusteredStat, dailySeries, halvesStat, excessVs, formatStat, formatHalves, type DayObs,
} from "@/lib/stats/clustered";

const days = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`);

describe("clusteredStat — 按日聚类", () => {
  it("同一天复制 10 份完全相关的观测，日度均值/SE/t 与 1 份时完全一样（逐笔口径会把 t 放大 √10 倍）", () => {
    const base: DayObs[] = days(20).map((day, i) => ({ day, ret: (i % 3) - 0.8 }));
    const tenfold = base.flatMap(o => Array.from({ length: 10 }, () => ({ ...o })));
    const a = clusteredStat(base), b = clusteredStat(tenfold);
    expect(b.nRows).toBe(200);
    expect(b.nDays).toBe(20);
    expect(b.mean).toBeCloseTo(a.mean!, 9);
    expect(b.se).toBeCloseTo(a.se!, 9);
    expect(b.t).toBeCloseTo(a.t!, 9);
  });

  it("日度等权：一天 9 条 +1%、另一天 1 条 −1% → 日均 0，不是逐笔的 +0.8", () => {
    const obs: DayObs[] = [
      ...Array.from({ length: 9 }, () => ({ day: "2026-01-02", ret: 1 })),
      { day: "2026-01-03", ret: -1 },
    ];
    const s = clusteredStat(obs);
    expect(s.mean).toBe(0);
    expect(s.winRate).toBeCloseTo(0.9, 9);
  });

  it("SE 用日度序列样本方差（n−1）", () => {
    const s = clusteredStat([{ day: "a1", ret: 1 }, { day: "a2", ret: 3 }]);
    // 均值 2，样本方差 2，se = sqrt(2/2) = 1
    expect(s.mean).toBe(2);
    expect(s.se).toBeCloseTo(1, 9);
    expect(s.t).toBeCloseTo(2, 9);
  });

  it("只有 1 天 → se/t 为 null，不给假显著", () => {
    const s = clusteredStat([{ day: "d", ret: 5 }, { day: "d", ret: 7 }]);
    expect(s.nDays).toBe(1);
    expect(s.se).toBeNull();
    expect(s.t).toBeNull();
  });

  it("去尾均值去掉最好的 5%：一笔 +100% 撑起来的均值会露馅", () => {
    const obs: DayObs[] = days(20).map((day, i) => ({ day, ret: i === 0 ? 100 : 0 }));
    const s = clusteredStat(obs);
    expect(s.mean).toBe(5);
    expect(s.trimmedMean).toBe(0);
  });

  it("中位数按逐笔，偶数取中间两数均值", () => {
    expect(clusteredStat([1, 2, 3, 10].map((ret, i) => ({ day: `d${i}`, ret }))).median).toBe(2.5);
  });

  it("NaN / 空日期被剔除；空输入全 null", () => {
    const s = clusteredStat([{ day: "d1", ret: NaN }, { day: "", ret: 1 }, { day: "d2", ret: 1 }]);
    expect(s.nRows).toBe(1);
    const e = clusteredStat([]);
    expect(e.mean).toBeNull();
    expect(formatStat(e)).toBe("无样本");
  });
});

describe("dailySeries", () => {
  it("同日平均、按日期升序", () => {
    expect(dailySeries([
      { day: "2026-01-03", ret: 4 }, { day: "2026-01-02", ret: 1 }, { day: "2026-01-03", ret: 2 },
    ])).toEqual([{ day: "2026-01-02", ret: 1 }, { day: "2026-01-03", ret: 3 }]);
  });
});

describe("halvesStat — 前后两段", () => {
  it("按交易日对半切，不按笔：前 1 天 100 笔、后 3 天各 1 笔 → 切在第 3 个交易日", () => {
    const obs: DayObs[] = [
      ...Array.from({ length: 100 }, () => ({ day: "2026-01-01", ret: 1 })),
      { day: "2026-01-02", ret: 1 }, { day: "2026-01-03", ret: -1 }, { day: "2026-01-04", ret: -1 },
    ];
    const h = halvesStat(obs);
    expect(h.cut).toBe("2026-01-03");
    expect(h.first.nDays).toBe(2);
    expect(h.second.nDays).toBe(2);
    expect(h.first.mean).toBe(1);
    expect(h.second.mean).toBe(-1);
    expect(h.sameSign).toBe(false);
    expect(formatHalves(h)).toContain("方向相反");
  });

  it("固定切分日", () => {
    const obs = days(10).map(day => ({ day, ret: 1 }));
    const h = halvesStat(obs, "2026-01-08");
    expect(h.first.nDays).toBe(7);
    expect(h.second.nDays).toBe(3);
    expect(h.sameSign).toBe(true);
  });

  it("两段同向但不显著 → 证据不足；|t|≥2 且同向 → 可信", () => {
    const noisy = days(10).map((day, i) => ({ day, ret: i % 2 ? 3 : -2.5 }));
    expect(formatHalves(halvesStat(noisy))).toMatch(/证据不足|方向相反/);
    const strong = days(20).map((day, i) => ({ day, ret: 1 + (i % 2) * 0.1 }));
    expect(formatHalves(halvesStat(strong))).toContain("可信");
  });
});

describe("excessVs — 超额", () => {
  it("减同日基准；基准缺失的那天整天丢掉，不拿 0 顶替", () => {
    const bench = new Map([["d1", 2]]);
    expect(excessVs([{ day: "d1", ret: 3 }, { day: "d2", ret: 5 }], bench)).toEqual([{ day: "d1", ret: 1 }]);
  });
});
