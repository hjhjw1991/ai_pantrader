import { afterEach, describe, expect, it } from "vitest";
import { makeTempDb, type TempDb } from "../pit/helpers";
import { atLimitUp, legReturn, planReturn, PLANS, runIntradayEntry, type QuoteAt } from "@/lib/research/intraday-entry";

const plan = (id: string) => PLANS.find(p => p.id === id)!;

describe("单条推荐的收益", () => {
  it("复权倍数两头都有才换算：除权后价格腰斩但倍数翻倍 = 没涨没跌", () => {
    expect(legReturn({ price: 20, pct: 0, f: 1 }, { price: 10, pct: 0, f: 2 })).toBeCloseTo(0);
    expect(legReturn({ price: 20, pct: 0, f: null }, { price: 10, pct: 0, f: 2 })).toBeCloseTo(-50);
  });
  it("涨停价附近按板块判：主板 9.8 算，创业板 9.8 不算、19.6 算", () => {
    expect(atLimitUp("600000", 9.8)).toBe(true);
    expect(atLimitUp("600000", 9.7)).toBe(false);
    expect(atLimitUp("300001", 9.8)).toBe(false);
    expect(atLimitUp("300001", 19.6)).toBe(true);
    expect(atLimitUp("600000", null)).toBe(false);
  });
  it("按方案取买卖两头；缺一头 = null；买入时涨停 = limit", () => {
    const px: Record<string, number> = { "0pm": 10, "1am": 11, "1pm": 12, "2am": 13 };
    const at: QuoteAt = (o, s) => (px[`${o}${s}`] ? { price: px[`${o}${s}`], pct: 0, f: 1 } : undefined);
    expect(planReturn("600000", at, plan("A"))).toEqual({ kind: "ok", ret: expect.closeTo(10, 6) });
    expect(planReturn("600000", at, plan("D"))).toEqual({ kind: "ok", ret: expect.closeTo((13 / 11 - 1) * 100, 6) });
    expect(planReturn("600000", at, plan("C"))).toBeNull();
    const lu: QuoteAt = (o, s) => ({ price: 10, pct: o === 0 ? 10 : 0, f: 1 });
    expect(planReturn("600000", lu, plan("A"))).toEqual({ kind: "limit" });
    expect(planReturn("600000", lu, plan("D"))).toEqual({ kind: "ok", ret: 0 });
  });
});

describe("runIntradayEntry", () => {
  let t: TempDb | null = null;
  afterEach(() => { t?.close(); t = null; });

  it("用 10:40 / 14:30 的快照价重算，减同窗口全市场；涨停买不进单独计数；停牌旧价不进市场", () => {
    t = makeTempDb();
    const db = t.db;
    const days = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 0, 5) + i * 86400000).toISOString().slice(0, 10));
    const k = db.prepare(`INSERT INTO kline_daily (code, date, o, h, l, c, vol, adj_factor) VALUES (?, ?, ?, ?, ?, ?, ?, 1.0)`);
    const q = db.prepare(`INSERT INTO quote_snapshot (ts, code, price, pct, quote_ts) VALUES (?, ?, ?, ?, ?)`);
    const snap = (d: string, hm: string, code: string, price: number, pct: number, qts?: string) =>
      q.run(`${d} ${hm}:00.000`, code, price, pct, qts ?? `${d.replace(/-/g, "")}${hm.replace(":", "")}00`);
    days.forEach((d, i) => {
      // 10 只横盘票当市场
      for (let j = 0; j < 10; j++) {
        const c = `6000${String(j).padStart(2, "0")}`;
        k.run(c, d, 10, 10, 10, 10, 1000);
        snap(d, "10:38", c, 10, 0); snap(d, "14:28", c, 10, 0);
      }
      // 000001：每天 10:40 比前一天 10:40 高 1%，14:30 再比当天 10:40 高 0.5%
      const am = 10 * 1.01 ** i, pm = am * 1.005;
      k.run("000001", d, am, pm, am, pm, 1000);
      snap(d, "10:38", "000001", am, 0); snap(d, "14:28", "000001", pm, 0);
      // 000002：天天挂在涨停价上，价格不动
      k.run("000002", d, 10, 10, 10, 10, 1000);
      snap(d, "10:38", "000002", 10, 10); snap(d, "14:28", "000002", 10, 10);
      // 000004：停牌，报价时间停在旧日子，价格乱跳 —— 进了市场基准就会把超额带歪
      snap(d, "10:38", "000004", i % 2 ? 20 : 10, 0, "20250101150000");
      snap(d, "14:28", "000004", i % 2 ? 10 : 20, 0, "20250101150000");
      // 时点之后的快照（10:45）不该被取到：那是下单之后的价
      snap(d, "10:45", "000001", 999, 0);
    });
    const pred = db.prepare(
      `INSERT INTO shadow_pred (id, variant_id, source, base_date, decided_on, code, account, trigger_px,
         size, gear, strategy_id, slot_lock, created_at)
       VALUES (?, 'baseline', 'replay', ?, ?, ?, 'x', 1, 0.1, '中性', 's', '{}', ?)`
    );
    for (let i = 5; i < 25; i++) for (const c of ["000001", "000002"]) pred.run(`${c}-${i}`, days[i], days[i], c, days[i]);

    const lines: string[] = [];
    runIntradayEntry(db, l => lines.push(l));
    const text = lines.join("\n");
    expect(text).toContain(`盘中快照 30 个交易日（${days[0]} ~ ${days[29]}）`);
    expect(text).toContain("去重 40 条");
    const sec = (id: string) => text.split(`[${id}]`)[1].split("\n  [")[0];
    // D：次日 10:40 → T+2 10:40 = +1%；市场 12 只里只有 000001 动 → 1/12%；扣 0.15% → +0.77%
    expect(sec("D")).toContain("可算 20 条，买入时已涨停买不进 20 条");
    expect(sec("D")).toMatch(/全段 n=20 笔\/20 天\s+日均 \+0\.77%/);
    // A：当天 14:30 → 次日 10:40 = 1.01/1.005 − 1 ≈ 0.4975%；市场 /12；扣成本 → +0.31%
    expect(sec("A")).toMatch(/全段 n=20 笔\/20 天\s+日均 \+0\.31%/);
    expect(sec("A")).toContain("⚠ 需 14:30 出信号");
    // 基准日没涨停分组只有 000001
    expect(sec("D")).toMatch(/基准日没涨停：全段 n=20 笔/);
    expect(text).toContain("· 影子盘变体");
  });

  it("没有快照：一句话", () => {
    t = makeTempDb();
    const lines: string[] = [];
    runIntradayEntry(t.db, l => lines.push(l));
    expect(lines.join("\n")).toContain("还没有盘中快照");
  });
});
