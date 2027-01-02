import { describe, expect, it } from "vitest";
import type { DayBar } from "@/lib/signals/buy-points";
import { computeChaoge, doubleKill, iceDays, regimeSignals, stockChaoge, type Breadth } from "@/lib/signals/chaoge";

const day = (i: number) => {
  const d = new Date(Date.UTC(2024, 0, 1) + i * 86400000);
  return d.toISOString().slice(0, 10);
};

/** 平稳的底：收盘 base 附近小幅摆动，量 vol */
function flat(n: number, base = 10, vol = 1000, amp = 0.002): DayBar[] {
  return Array.from({ length: n }, (_, i) => {
    const c = base * (1 + (i % 2 === 0 ? amp : -amp));
    return { date: day(i), o: c, h: c * 1.003, l: c * 0.997, c, vol };
  });
}

describe("冰点 / 双杀", () => {
  it("连续暴跌天数计数，缺数据断开", () => {
    const dates = [day(0), day(1), day(2), day(3), day(4)];
    const br = new Map<string, Breadth>([
      [day(0), { up: 4500, down: 500, flat: 0, avgPct: 1 }],
      [day(1), { up: 500, down: 4500, flat: 0, avgPct: -2.5 }],
      [day(2), { up: 300, down: 4700, flat: 0, avgPct: -3.1 }],
      [day(3), { up: 2000, down: 3000, flat: 0, avgPct: -2.2 }],   // 下跌占比 60%，不算
      [day(4), { up: 400, down: 4600, flat: 0, avgPct: -2.0 }],
    ]);
    const r = iceDays(dates, br);
    expect(r.map(s => [s.date, s.n])).toEqual([[day(1), 1], [day(2), 2], [day(4), 1]]);
  });

  it("双杀要两个指数同时过线", () => {
    const sh = flat(3, 3000), sz = flat(3, 10000);
    sh[2] = { ...sh[2], c: sh[1].c * 0.965 };
    sz[2] = { ...sz[2], c: sz[1].c * 0.94 };
    expect(doubleKill(sh, sz).map(s => s.date)).toEqual([day(2)]);
    sz[2] = { ...sz[2], c: sz[1].c * 0.96 };
    expect(doubleKill(sh, sz)).toEqual([]);
  });
});

describe("单边 / 震荡", () => {
  it("三指数上涨后同时 3 天不创新高 → 标一次震荡起，状态为震荡", () => {
    const mk = () => {
      const b: DayBar[] = [];
      for (let i = 0; i < 40; i++) { const c = 100 + i; b.push({ date: day(i), o: c - 0.5, h: c + 0.5, l: c - 1, c, vol: 1000 }); }
      for (let i = 40; i < 46; i++) { const c = 137; b.push({ date: day(i), o: c, h: 138, l: 136, c, vol: 800 }); }
      return b;
    };
    const idx = { sh000001: mk(), sz399001: mk(), sz399006: mk() };
    const r = regimeSignals(idx);
    expect(r.signals.map(s => s.date)).toEqual([day(42)]);
    expect(r.regime).toBe("震荡");
  });

  it("还在创新高 = 单边上", () => {
    const mk = () => Array.from({ length: 40 }, (_, i) => ({ date: day(i), o: 100 + i, h: 101 + i, l: 99 + i, c: 100.5 + i, vol: 1000 }));
    expect(regimeSignals({ sh000001: mk(), sz399001: mk(), sz399006: mk() }).regime).toBe("单边上");
  });
});

describe("个股形态", () => {
  it("旱地拔葱：粘合窄幅后放量中阳一阳穿三线", () => {
    const b = flat(80);
    const p = b[79];
    b.push({ date: day(80), o: p.c * 0.99, h: p.c * 1.06, l: p.c * 0.985, c: p.c * 1.055, vol: 3000 });
    const s = stockChaoge(b, "主板");
    expect(s.map(x => x.kind)).toEqual(["拔葱"]);
  });

  it("阴买：上升趋势里中阳次日缩量冲高回落小阴", () => {
    const b: DayBar[] = [];
    for (let i = 0; i < 78; i++) { const c = 10 * (1 + 0.004 * i); b.push({ date: day(i), o: c * 0.998, h: c * 1.005, l: c * 0.995, c, vol: 1000 }); }
    const p = b[77];
    b.push({ date: day(78), o: p.c, h: p.c * 1.055, l: p.c * 0.998, c: p.c * 1.05, vol: 2500 });
    const y = b[78];
    b.push({ date: day(79), o: y.c * 1.01, h: y.c * 1.03, l: y.c * 0.99, c: y.c * 0.998, vol: 1500 });
    const kinds = stockChaoge(b, "主板").map(x => [x.date, x.kind]);
    expect(kinds).toContainEqual([day(79), "阴买"]);
  });

  it("出货?：大涨之后放量大阴吞没前一天中阳", () => {
    const b: DayBar[] = [];
    for (let i = 0; i < 78; i++) { const c = 10 * (1 + 0.006 * i); b.push({ date: day(i), o: c * 0.998, h: c * 1.005, l: c * 0.995, c, vol: 1000 }); }
    const p = b[77];
    b.push({ date: day(78), o: p.c, h: p.c * 1.06, l: p.c * 0.998, c: p.c * 1.05, vol: 2000 });
    const y = b[78];
    b.push({ date: day(79), o: y.c * 1.01, h: y.c * 1.015, l: p.c * 0.97, c: p.c * 0.98, vol: 3000 });
    expect(stockChaoge(b, "主板").map(x => [x.date, x.kind])).toContainEqual([day(79), "出货?"]);
  });

  it("平稳走势不出信号", () => {
    expect(stockChaoge(flat(120), "主板")).toEqual([]);
  });
});

describe("computeChaoge", () => {
  it("合并大盘与个股信号，latest 取最后一根", () => {
    const b = flat(80);
    const p = b[79];
    b.push({ date: day(80), o: p.c * 0.99, h: p.c * 1.06, l: p.c * 0.985, c: p.c * 1.055, vol: 3000 });
    const r = computeChaoge({ stock: b, board: "主板", indices: {}, breadth: new Map() });
    expect(r.latest.map(s => s.kind)).toEqual(["拔葱"]);
    expect(r.regime).toBeNull();
  });
});
