import { describe, it, expect } from "vitest";
import { computePbo } from "@/lib/backtest/pbo";

/** 可复现的伪随机（LCG），测试不能靠 Math.random */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32 - 0.5; };
}
const series = (T: number, f: (t: number) => number) => Array.from({ length: T }, (_, t) => f(t));

describe("computePbo（CSCV）", () => {
  it("一组参数每段都更好 → PBO = 0", () => {
    const r = rng(1);
    const noise = series(160, () => r() * 0.01);
    const good = noise.map(x => x + 0.003);
    const bad = noise.map(x => x - 0.003);
    const out = computePbo([bad, good])!;
    expect(out.combos).toBe(70);
    expect(out.pbo).toBe(0);
    expect(out.overfitSuspected).toBe(false);
  });

  // 70 种切法里 34 种样本内偏向某一半（冠军到样本外必输），另 36 种两半各占两段、由噪声决定
  // → 理论值约 34/70 + 36/70 × 0.5 ≈ 0.74
  it("前半段好、后半段差 vs 反过来：样本内冠军到样本外多半要输 → PBO 远高于 0.5", () => {
    const r = rng(2);
    const a = series(160, t => (t < 80 ? 0.004 : -0.004) + r() * 0.002);
    const b = series(160, t => (t < 80 ? -0.004 : 0.004) + r() * 0.002);
    const out = computePbo([a, b])!;
    expect(out.pbo).toBeGreaterThanOrEqual(0.7);
    expect(out.overfitSuspected).toBe(true);
  });

  it("纯噪音的一堆参数 → PBO 在 0.5 附近（挑选没有信息量）", () => {
    const r = rng(3);
    const rs = Array.from({ length: 16 }, () => series(240, () => r() * 0.02));
    const out = computePbo(rs)!;
    expect(out.pbo).toBeGreaterThan(0.2);
    expect(out.pbo).toBeLessThan(0.8);
  });

  it("样本不够或输入不合法 → null，不编数", () => {
    expect(computePbo([series(160, () => 0.01)])).toBeNull();                 // 只有一组
    expect(computePbo([series(30, () => 0), series(30, () => 0)])).toBeNull(); // 每段不足 5 天
    expect(computePbo([series(160, () => 0), series(150, () => 0)])).toBeNull(); // 不等长
    expect(computePbo([series(160, () => 0), series(160, () => 0)], 7)).toBeNull(); // 奇数段
  });
});
