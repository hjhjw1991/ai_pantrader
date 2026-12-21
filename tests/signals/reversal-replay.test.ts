import { describe, expect, it } from "vitest";
import { adjustBars, capPerDay, LEGACY, replaySeries, type RawBar, type ReplayHit } from "@/lib/signals/reversal-replay";

/** 造一段日线：先横盘 n 根，再按 tail 给的 [开, 收, 量] 续上（h/l 取开收两端） */
function series(n: number, tail: Array<[number, number, number]>): RawBar[] {
  const out: RawBar[] = [];
  const d0 = Date.UTC(2025, 0, 1);
  const day = (i: number) => new Date(d0 + i * 86400000).toISOString().slice(0, 10);
  for (let i = 0; i < n; i++) {
    const c = 10 + (i % 2 ? 0.05 : -0.05);
    out.push({ date: day(i), o: c, h: c + 0.1, l: c - 0.1, c, vol: 1000, f: 1 });
  }
  tail.forEach(([o, c, vol], k) => {
    out.push({ date: day(n + k), o, h: Math.max(o, c) + 0.01, l: Math.min(o, c) - 0.01, c, vol, f: 1 });
  });
  return out;
}
const prevMap = (rows: RawBar[]) => new Map(rows.slice(1).map((r, i) => [r.date, rows[i].date]));

/** 连跌 6 天到深度超跌，昨日阴线 -5%，今日 +6% 缩量吞没昨开 */
const OVERSOLD_TAIL: Array<[number, number, number]> = [
  [10, 9.5, 1000], [9.5, 9.0, 1000], [9.0, 8.5, 1000], [8.5, 8.1, 1000], [8.1, 7.7, 1000],
  [7.75, 7.3, 1000],   // 昨日：-5.2% 阴线，开 7.75
  [7.3, 7.74, 900],    // 今日：+6.0%，越过昨开（7.75→ +6.16% 需要更高）
];

describe("replaySeries", () => {
  it("深度超跌 + 缩量吞没：新规则命中", () => {
    const tail = OVERSOLD_TAIL.slice();
    tail[6] = [7.3, 7.78, 900]; // +6.6%，> 昨开 7.75
    const rows = series(70, tail);
    const hits = replaySeries("000001", adjustBars(rows), prevMap(rows));
    const last = rows[rows.length - 1].date;
    expect(hits.some(h => h.rule === "new" && h.date === last)).toBe(true);
  });

  it("没越过昨开（未吞没阴线实体）：新规则不命中", () => {
    const rows = series(70, OVERSOLD_TAIL); // 收 7.74 < 昨开 7.75
    const hits = replaySeries("000001", adjustBars(rows), prevMap(rows));
    expect(hits.filter(h => h.rule === "new")).toHaveLength(0);
  });

  it("放量反包（量比 ≥ 1.3）：新规则不命中", () => {
    const tail = OVERSOLD_TAIL.slice();
    tail[6] = [7.3, 7.78, 1300];
    const rows = series(70, tail);
    expect(replaySeries("000001", adjustBars(rows), prevMap(rows)).filter(h => h.rule === "new")).toHaveLength(0);
  });

  it("横盘中普通一跌一涨：旧规则命中、新规则不命中（一般的跌不算超跌）", () => {
    const rows = series(70, [[10, 9.75, 1000], [9.75, 10.3, 900]]); // -2.5% 阴线 → +5.6%
    const hits = replaySeries("000001", adjustBars(rows), prevMap(rows));
    expect(hits.map(h => h.rule)).toEqual(["legacy"]);
  });

  it("昨天停牌（该票最后一根不是全市场昨日）不算", () => {
    const rows = series(70, [[10, 9.75, 1000], [9.75, 10.3, 900]]);
    const prev = prevMap(rows);
    prev.set(rows[rows.length - 1].date, "1999-01-01");
    expect(replaySeries("000001", adjustBars(rows), prev)).toHaveLength(0);
  });

  it("旧规则两日累计超出 [2, 8] 不算", () => {
    expect(LEGACY.netMin).toBe(2);
    const rows = series(70, [[10, 9.0, 1000], [9.0, 9.5, 900]]); // -10% → +5.6%，累计 -4.4
    expect(replaySeries("000001", adjustBars(rows), prevMap(rows))).toHaveLength(0);
  });

  it("除权台阶不制造假暴跌", () => {
    const rows = series(70, [[10, 9.75, 1000], [9.75, 10.3, 900]]);
    // 倒数第二根起价格减半、因子翻倍：复权后与原序列一致
    for (let i = rows.length - 2; i < rows.length; i++) {
      const r = rows[i];
      rows[i] = { ...r, o: r.o / 2, h: r.h / 2, l: r.l / 2, c: r.c / 2, f: 2 };
    }
    const hits = replaySeries("000001", adjustBars(rows), prevMap(rows));
    expect(hits.map(h => h.rule)).toEqual(["legacy"]);
  });
});

describe("capPerDay", () => {
  const h = (code: string, score: number, volRatio: number, date = "2025-01-02"): ReplayHit =>
    ({ date, code, rule: "new", score, volRatio });
  it("每日按超跌分降序、量比升序截断", () => {
    const out = capPerDay([h("a", 3, 1.0), h("b", 5, 1.2), h("c", 5, 0.8), h("d", 4, 0.5)], 2);
    expect(out.map(x => x.code)).toEqual(["c", "b"]);
  });
  it("各日独立截断", () => {
    const out = capPerDay([h("a", 3, 1, "d1"), h("b", 3, 1, "d1"), h("c", 3, 1, "d2")], 1);
    expect(out.map(x => x.code).sort()).toEqual(["a", "c"]);
  });
});
