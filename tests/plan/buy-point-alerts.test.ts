import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { buildAlerts, buildScanSummary, maybeBuyPointAlerts, withToday } from "@/lib/plan/buy-point-alerts";
import type { Quote } from "@/lib/data/sources/tencent";
import { setMeta } from "@/lib/data/meta";
import type { BuyPointsPayload } from "@/lib/ui/adapters/buy-points";
import type { ChaogeResult } from "@/lib/signals/chaoge";

const T = "2027-01-04";
const Y = "2026-12-31";

function payload(code: string, over: Partial<BuyPointsPayload> = {}): BuyPointsPayload {
  return {
    code, points: [], asOf: T, latest: [], pendingLeft: [], live: {}, limitDownToday: null, prevDate: Y, note: "",
    chaoge: { signals: [], regime: "震荡", regimeNote: "三指数 5 天不创新高新低", latest: [] },
    ...over,
  };
}

const names = new Map([["300750", "宁德时代"], ["600519", "贵州茅台"]]);

describe("buildAlerts", () => {
  it("个股今天的买点与卖点合成一条，持仓打标", () => {
    const a = buildAlerts([payload("300750", {
      points: [{ date: T, kind: "确认", scope: "个股", state: "待次日确认", note: "涨 6.2%" }],
      chaoge: { signals: [{ date: T, kind: "出货?", scope: "个股", side: "卖", note: "60 日涨 40%" }], regime: null, regimeNote: "", latest: [] },
    })], T, names, new Set(["300750"]));
    expect(a).toHaveLength(1);
    expect(a[0].title).toBe("买卖点 宁德时代 300750（持仓）：确认买点、出货?");
    expect(a[0].body).toContain("明天看量");
    expect(a[0].dedupeKey).toBe(`bp:${T}:300750`);
  });

  it("卖点只推持仓：自选没持有的出货? 不推，有买点时只留买点", () => {
    const sell: ChaogeResult = { signals: [{ date: T, kind: "出货?", scope: "个股", side: "卖", note: "60 日涨 40%" }], regime: null, regimeNote: "", latest: [] };
    expect(buildAlerts([payload("300750", { chaoge: sell })], T, names, new Set())).toHaveLength(0);
    const a = buildAlerts([payload("300750", {
      points: [{ date: T, kind: "确认", scope: "个股", state: "待次日确认", note: "涨 6.2%" }], chaoge: sell,
    })], T, names, new Set());
    expect(a).toHaveLength(1);
    expect(a[0].title).toBe("买点 宁德时代 300750：确认买点");
    expect(a[0].body).not.toContain("出货");
  });

  it("只有昨天的信号 / 量未持续 / 今天没接上实时 → 不推", () => {
    const a = buildAlerts([
      payload("300750", { points: [{ date: Y, kind: "止跌", scope: "个股", note: "" }] }),
      payload("600519", { points: [{ date: T, kind: "确认", scope: "个股", state: "量未持续", note: "" }] }),
      payload("000001", { asOf: Y, chaoge: { signals: [{ date: Y, kind: "拔葱", scope: "个股", side: "买", note: "" }], regime: null, regimeNote: "", latest: [] } }),
    ], T, names, new Set());
    expect(a).toEqual([]);
  });

  it("昨天待确认的阳线今天续量成立也推", () => {
    const a = buildAlerts([payload("600519", {
      points: [{ date: Y, kind: "确认", scope: "个股", state: "成立", note: "涨 4.5%" }],
    })], T, names, new Set());
    expect(a.map(x => x.title)).toEqual(["买点 贵州茅台 600519：昨日确认阳线今天续量，确认成立"]);
  });

  it("大盘信号每天一条，不跟着每只票重复", () => {
    const m = { points: [{ date: T, kind: "恐慌" as const, scope: "大盘" as const, note: "上证跌 4%" }] };
    const a = buildAlerts([payload("300750", m), payload("600519", m)], T, names, new Set());
    expect(a.map(x => x.dedupeKey)).toEqual([`bp:${T}:market`]);
    expect(a[0].body).toContain("当前行情：震荡");
  });
});

describe("maybeBuyPointAlerts 门控", () => {
  const mk = () => { const db = new Database(":memory:"); runMigrations(db); return db; };
  // 2027-01-04 14:00 上海 = 06:00Z
  it("14:45 之前不跑", async () => {
    const r = await maybeBuyPointAlerts(mk(), new Date("2027-01-04T06:00:00Z"));
    expect(r.ran).toBe(false);
  });
  it("今天已扫过不重扫", async () => {
    const db = mk();
    setMeta(db, "buy_point_alert_date", T);
    const r = await maybeBuyPointAlerts(db, new Date("2027-01-04T06:50:00Z"));
    expect(r).toMatchObject({ ran: false, reason: "今天已扫过" });
  });
  it("自选和持仓都空：记上已扫，不联网", async () => {
    const r = await maybeBuyPointAlerts(mk(), new Date("2027-01-04T06:50:00Z"));
    expect(r).toMatchObject({ ran: true, notified: 0 });
  });
});

describe("全市场汇总", () => {
  it("按类分组、按成交额排前几只，止跌只给只数，ST 剔掉", () => {
    const a = buildScanSummary([
      { code: "000001", name: "平安银行", amount: 5e8, kinds: ["拔葱"] },
      { code: "000002", name: "万科A", amount: 9e8, kinds: ["拔葱", "止跌"] },
      { code: "000003", name: "*ST某某", amount: 1e9, kinds: ["拔葱"] },
      { code: "000004", name: "某某", amount: 1e7, kinds: ["确认买点"] },
    ], T, 5000, 1)!;
    expect(a.title).toBe(`全市场买点 ${T}：确认买点1、拔葱2、止跌1`);
    expect(a.body).toContain("拔葱 2 只：万科A(000002) …");
    expect(a.body).toContain("止跌 1 只（太多不列）");
  });
  it("没有命中不推", () => {
    expect(buildScanSummary([], T, 5000)).toBeNull();
  });
});

describe("withToday", () => {
  const hist = [{ date: Y, o: 20, h: 21, l: 19, c: 20, vol: 1e6 }];   // 复权价 = 原始 10 × 因子 2
  const q = (over: Partial<Quote> = {}): Quote => ({
    code: "000001", name: "x", price: 10.5, pct: 5, turnover: 1, amplitude: 3, open: 10, high: 10.6, low: 9.9, prevClose: 10,
    quoteTs: "20270104144500", vol: 2e6, amount: 2e7, ...over,
  });
  it("按昨收缩放到复权口径接上今天", () => {
    expect(withToday(hist, q(), T).at(-1)).toEqual({ date: T, o: 20, h: 21.2, l: 19.8, c: 21, vol: 2e6 });
  });
  it("行情时间不是今天 / 停牌 → 不接", () => {
    expect(withToday(hist, q({ quoteTs: "20261231150000" }), T)).toHaveLength(1);
    expect(withToday(hist, q({ vol: 0 }), T)).toHaveLength(1);
  });
});
