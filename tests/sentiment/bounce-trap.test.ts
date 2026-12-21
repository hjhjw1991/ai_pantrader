import { afterEach, describe, expect, it } from "vitest";
import { makeTempDb, insDaily, insQuote, insSecurity, type TempDb } from "../pit/helpers";
import { isBounceTrap, readBounceTraps } from "@/lib/sentiment/bounce-trap";

describe("isBounceTrap", () => {
  it("昨跌 ≤-2%、今涨 [5,8)、两日累计 [2,8] 才算", () => {
    expect(isBounceTrap(-3, 6)).toBe(true);
  });
  it("边界", () => {
    expect(isBounceTrap(-2.0, 5.0)).toBe(true);  // 昨 -2 含、今 5 含、累计 3
    expect(isBounceTrap(-1.99, 6)).toBe(false);  // 昨日不够急跌
    expect(isBounceTrap(-3, 4.99)).toBe(false);  // 反弹不够
    expect(isBounceTrap(-3, 8)).toBe(false);     // 8 不含：接近涨停是另一种形态
    expect(isBounceTrap(-4, 5.5)).toBe(false);   // 累计 1.5 < 2：没涨回来
    expect(isBounceTrap(-2.5, 7.9)).toBe(true);  // 累计 5.4
  });
  it("缺值 / 非数不报", () => {
    expect(isBounceTrap(null, 6)).toBe(false);
    expect(isBounceTrap(-3, null)).toBe(false);
    expect(isBounceTrap(-3, Number.NaN)).toBe(false);
  });
});

describe("readBounceTraps", () => {
  let t: TempDb | null = null;
  afterEach(() => { t?.close(); t = null; });

  const D0 = "2026-12-17", D1 = "2026-12-18", DAY = "2026-12-21";
  function setup(): TempDb {
    t = makeTempDb();
    t.db.prepare("INSERT INTO account (id, name, type) VALUES ('a', 'A', '波段')").run();
    return t;
  }
  const hold = (db: TempDb["db"], code: string) =>
    db.prepare(`INSERT INTO position (account_id, code, qty, cost, open_date, stop_px)
                VALUES ('a', ?, 100, 10, '2026-08-01', NULL)`).run(code);
  const watch = (db: TempDb["db"], code: string) =>
    db.prepare(`INSERT INTO watchpool (code, name, trigger_px, stop_px, added_at, active)
                VALUES (?, '观察票', 9, NULL, '2026-08-01 09:00:00', 1)`).run(code);
  /** 昨日 -3%，今日盘中 pct */
  function pattern(db: TempDb["db"], code: string, pct: number, quoteDay = DAY) {
    insDaily(db, code, D0, 10);
    insDaily(db, code, D1, 9.7);
    insQuote(db, code, `${quoteDay} 10:00:00`, 9.7 * (1 + pct / 100), { pct });
  }

  it("持仓命中 → warn；只在自选 → info；持仓排前", () => {
    const { db } = setup();
    hold(db, "000001"); pattern(db, "000001", 6);
    watch(db, "000002"); pattern(db, "000002", 6);
    insSecurity(db, "000001", { name: "持仓票" });
    const out = readBounceTraps(db, DAY);
    expect(out.map(x => [x.code, x.scope, x.level])).toEqual([
      ["000001", "holding", "warn"], ["000002", "watch", "info"],
    ]);
    expect(out[0].title).toContain("持仓票");
    expect(out[0].dedupeKey).toBe(`bounce_trap:${DAY}:000001`);
    expect(out[0].prevPct).toBeCloseTo(-3, 6);
  });

  it("既持仓又自选：算持仓、只出一条", () => {
    const { db } = setup();
    hold(db, "000001"); watch(db, "000001"); pattern(db, "000001", 6);
    expect(readBounceTraps(db, DAY).map(x => x.scope)).toEqual(["holding"]);
  });

  it("不在持仓 / 自选的不扫", () => {
    const { db } = setup();
    pattern(db, "000003", 6);
    expect(readBounceTraps(db, DAY)).toEqual([]);
  });

  it("报价不是今天的不算（开盘前还是昨天的价）", () => {
    const { db } = setup();
    hold(db, "000001"); pattern(db, "000001", 6, D1);
    expect(readBounceTraps(db, DAY)).toEqual([]);
  });

  it("昨天停牌（缺全市场昨日那根）不算", () => {
    const { db } = setup();
    hold(db, "000001");
    insDaily(db, "000009", D0, 10); insDaily(db, "000009", D1, 10); // 全市场有 D1
    insDaily(db, "000001", "2026-12-16", 10.3);
    insDaily(db, "000001", D0, 10);                                  // 本票缺 D1
    insQuote(db, "000001", `${DAY} 10:00:00`, 10.6, { pct: 6 });
    expect(readBounceTraps(db, DAY)).toEqual([]);
  });

  it("除权日不制造假急跌：复权后昨日 -3% 才算", () => {
    const { db } = setup();
    hold(db, "000001");
    // 10 送 10：价格减半、因子翻倍，复权后昨日 -3%
    insDaily(db, "000001", D0, 10, { adj: 1 });
    insDaily(db, "000001", D1, 4.85, { adj: 2 });
    insQuote(db, "000001", `${DAY} 10:00:00`, 5.14, { pct: 6 });
    expect(readBounceTraps(db, DAY).map(x => x.code)).toEqual(["000001"]);
    // 若不复权会是 -51.5%，累计远小于 2，不会报 —— 上面能报说明复权生效
  });

  it("涨幅不在区间不报", () => {
    const { db } = setup();
    hold(db, "000001"); pattern(db, "000001", 9);
    expect(readBounceTraps(db, DAY)).toEqual([]);
  });
});
