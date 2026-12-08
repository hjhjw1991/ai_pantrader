import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "@/lib/db";
import { runMigrations } from "@/lib/db/migrate";
import { collectMarketSnapshot } from "@/lib/data/collectors/market-snapshot";
import {
  collectZtPool, collectSectorMembers, collectSectorMembersFromListing, refreshSectorMembers,
} from "@/lib/data/collectors/cross-section";
import { parseMarketIndustryPage } from "@/lib/data/sources/eastmoney";
import { collectWatchMinute } from "@/lib/data/collectors/watch-minute";
import { collectDaily, collectIndexDaily, repairTrailingAdjFactors } from "@/lib/data/collectors/daily";
import { collectLhb } from "@/lib/data/collectors/lhb";

let dir: string, db: any;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-"));
  db = openDb(path.join(dir, "t.db"));
  runMigrations(db);
});
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const gtimgLine = (code: string, name: string, price: string) => {
  const f = Array(88).fill("1");
  f[1] = name; f[2] = code; f[3] = price; f[4] = "12.0"; f[5] = "12.1";
  f[32] = "1.5"; f[33] = "13.2"; f[34] = "12.8"; f[38] = "2.2"; f[43] = "3.1";
  return `v_${code.startsWith("6") ? "sh" : "sz"}${code}="${f.join("~")}";`;
};

function clientReturning(text: string, ok = true) {
  return {
    source: "stub-source",
    breaker: { isOpen: () => false, record() {}, reset() {} } as any,
    async get() {
      return ok
        ? { ok: true as const, text, status: 200, latencyMs: 3 }
        : { ok: false as const, error: "empty response body", latencyMs: 3 };
    },
  };
}

describe("collectMarketSnapshot", () => {
  it("落库快照并返回写入条数", async () => {
    const text = [gtimgLine("601012", "隆基绿能", "13.0"),
                  gtimgLine("000001", "平安银行", "11.0")].join("\n");
    const r = await collectMarketSnapshot(db, clientReturning(text) as any, ["601012", "000001"]);
    expect(r.written).toBe(2);
    expect(r.failedBatches).toBe(0);
    const n = db.prepare("SELECT COUNT(*) n FROM quote_snapshot").get() as any;
    expect(n.n).toBe(2);
  });

  it("存行情源自带的报价时间 quote_ts；源没给就存 NULL，不拿采集时刻冒充", async () => {
    const withTs = gtimgLine("601012", "隆基绿能", "13.0").replace(/^(v_\w+="(?:[^~]*~){30})[^~]*/, "$120261209143000");
    const text = [withTs, gtimgLine("000001", "平安银行", "11.0").replace(/^(v_\w+="(?:[^~]*~){30})[^~]*/, "$1")].join("\n");
    await collectMarketSnapshot(db, clientReturning(text) as any, ["601012", "000001"]);
    const rows = db.prepare("SELECT code, quote_ts FROM quote_snapshot ORDER BY code").all();
    expect(rows).toEqual([{ code: "000001", quote_ts: null }, { code: "601012", quote_ts: "20261209143000" }]);
  });

  it("库还没迁移到 039（没有 quote_ts 列）时照旧写快照", async () => {
    db.exec("ALTER TABLE quote_snapshot DROP COLUMN quote_ts");
    const r = await collectMarketSnapshot(db, clientReturning(gtimgLine("601012", "隆基绿能", "13.0")) as any, ["601012"]);
    expect(r.written).toBe(1);
    expect((db.prepare("SELECT COUNT(*) n FROM quote_snapshot").get() as any).n).toBe(1);
  });

  it("批次失败时记 data_gap，不抛穿也不静默", async () => {
    const r = await collectMarketSnapshot(db, clientReturning("", false) as any, ["601012"]);
    expect(r.written).toBe(0);
    expect(r.failedBatches).toBe(1);
    const gaps = db.prepare("SELECT * FROM data_gap").all();
    expect(gaps.length).toBe(1);
    expect((gaps[0] as any).recoverable).toBe(0);   // 快照不可回补
    expect((gaps[0] as any).kind).toBe("quote_snapshot");
  });

  /**
   * A round must become visible all at once. The SSE route treats a new MAX(ts) as
   * "fresh data" and the page refreshes immediately; if batches commit one by one,
   * the page renders a snapshot that is ~1% written.
   */
  it("一轮快照整体可见：采集中途读者看不到本轮任何一行", async () => {
    const codes = Array.from({ length: 130 }, (_, i) => String(600000 + i));
    const text = codes.map(c => gtimgLine(c, "x", "1.0")).join("\n");
    const seenMidway: number[] = [];
    let calls = 0;
    const client = {
      ...clientReturning(text),
      async get() {
        if (calls++ > 0) {
          seenMidway.push((db.prepare("SELECT COUNT(*) n FROM quote_snapshot").get() as any).n);
        }
        return { ok: true as const, text, status: 200, latencyMs: 3 };
      },
    };
    const r = await collectMarketSnapshot(db, client as any, codes);
    expect(seenMidway).toEqual([0, 0]);
    expect(r.failedBatches).toBe(0);
    expect((db.prepare("SELECT COUNT(*) n FROM quote_snapshot").get() as any).n).toBe(130);
  });

  it("部分批次失败：成功的那部分仍然落库", async () => {
    const codes = Array.from({ length: 130 }, (_, i) => String(600000 + i));
    const text = codes.map(c => gtimgLine(c, "x", "1.0")).join("\n");
    let calls = 0;
    const client = {
      ...clientReturning(text),
      async get() {
        return calls++ === 1
          ? { ok: false as const, error: "boom", latencyMs: 1 }
          : { ok: true as const, text, status: 200, latencyMs: 3 };
      },
    };
    const r = await collectMarketSnapshot(db, client as any, codes);
    expect(r.failedBatches).toBe(1);
    expect(r.written).toBeGreaterThan(0);
    // the stub returns every line for every batch, so rows are deduped by (ts, code)
    expect((db.prepare("SELECT COUNT(*) n FROM quote_snapshot").get() as any).n).toBe(130);
  });

  it("整轮落库失败：不抛穿，记缺口，按全部批次失败返回", async () => {
    db.exec(`CREATE TRIGGER t_fail BEFORE INSERT ON quote_snapshot
             BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const codes = Array.from({ length: 130 }, (_, i) => String(600000 + i));
    const text = codes.map(c => gtimgLine(c, "x", "1.0")).join("\n");
    const r = await collectMarketSnapshot(db, clientReturning(text) as any, codes);
    expect(r).toEqual({ written: 0, failedBatches: 3 });
    expect((db.prepare("SELECT COUNT(*) n FROM quote_snapshot").get() as any).n).toBe(0);
    const gaps = db.prepare("SELECT kind FROM data_gap").all() as any[];
    expect(gaps).toHaveLength(1);
    expect(gaps[0].kind).toBe("quote_snapshot");
  });

  it("超过 60 只自动分批", async () => {
    const codes = Array.from({ length: 130 }, (_, i) => String(600000 + i));
    const text = codes.map(c => gtimgLine(c, "x", "1.0")).join("\n");
    const r = await collectMarketSnapshot(db, clientReturning(text) as any, codes);
    // 3 批 (60+60+10)，每批 stub 都返回全部 130 行
    expect(r.failedBatches).toBe(0);
    expect(r.written).toBeGreaterThan(0);
  });
});

describe("collectZtPool", () => {
  it("落库涨停池", async () => {
    const payload = JSON.stringify({
      data: { qdate: 20260731, tc: 1, pool: [
        { c: "000593", n: "德龙汇能", lbc: 1, fund: 1000, zbc: 0,
          fbt: 93005, lbt: 145900, hybk: "燃气", hs: 1.81 }] },
    });
    const n = await collectZtPool(db, clientReturning(payload) as any, "20260731");
    expect(n).toBe(1);
    const row = db.prepare("SELECT * FROM zt_pool").get() as any;
    expect(row.code).toBe("000593");
    expect(row.date).toBe("2026-07-31");
    expect(row.first_seal_ts).toBe("09:30:05");
  });

  it("涨停池抓取失败记不可回补 gap 并抛错", async () => {
    await expect(collectZtPool(db, clientReturning("", false) as any, "20260731"))
      .rejects.toThrow();
    const gaps = db.prepare("SELECT * FROM data_gap WHERE kind='zt_pool'").all();
    expect(gaps.length).toBe(1);
    expect((gaps[0] as any).recoverable).toBe(0);
    expect((gaps[0] as any).date).toBe("2026-07-31");
  });
});

describe("collectWatchMinute", () => {
  it("落库分钟线", async () => {
    const bars = JSON.stringify([
      { day: "2026-07-31 14:55:00", open: "1", high: "2", low: "0.5", close: "1.5", volume: "100" },
    ]);
    const r = await collectWatchMinute(db, clientReturning(bars) as any, ["601012"], 5);
    expect(r.written).toBe(1);
    const row = db.prepare("SELECT * FROM kline_min").get() as any;
    expect(row.period).toBe("m5");
    expect(row.code).toBe("601012");
  });

  it("单只失败不影响其他，每只各记一条可回补 gap", async () => {
    const r = await collectWatchMinute(db, clientReturning("", false) as any, ["601012", "000001"], 5);
    expect(r.failed).toEqual(["601012", "000001"]);
    // 窗口内的瞬时失败是可回补的：下一轮的 240 根会带回来
    const gaps = db.prepare("SELECT COUNT(*) n FROM data_gap WHERE recoverable = 1").get() as any;
    expect(gaps.n).toBe(2);
  });
});

describe("collectDaily", () => {
  it("落库日线", async () => {
    const bars = JSON.stringify([
      { day: "2026-07-31", open: "1", high: "2", low: "0.5", close: "1.5", volume: "100" },
    ]);
    const r = await collectDaily(db, clientReturning(bars) as any, ["601012"], 10);
    expect(r.written).toBe(1);
    const row = db.prepare("SELECT * FROM kline_daily").get() as any;
    expect(row.date).toBe("2026-07-31");
    expect(row.adj_factor).toBe(1.0);
  });

  it("日线失败记的是可回补 gap", async () => {
    await collectDaily(db, clientReturning("", false) as any, ["601012"], 10);
    const g = db.prepare("SELECT * FROM data_gap").get() as any;
    expect(g.recoverable).toBe(1);
  });

  /**
   * 回归：2026-09-27 实测太极实业 600667，2026-09-23 真实收盘 20.59
   * 在决策卡 K 线上显示成 119.50（× 5.80）。
   *
   * 前复权价 = 后复权价 ÷ **最新一根的复权因子**。新一根若落回默认 1.0，
   * 归一化等于没做，历史整段按后复权价原样显示 —— 错的是一整张图，不是一根。
   */
  it("新一根日线顺延上一根的复权因子，不落回 1.0", async () => {
    db.prepare(
      `INSERT INTO kline_daily (code,date,o,h,l,c,vol,amount,adj_factor)
       VALUES ('601012','2026-07-30',1,2,0.5,1.5,100,NULL,5.8038)`
    ).run();
    const bars = JSON.stringify([
      { day: "2026-07-31", open: "1", high: "2", low: "0.5", close: "1.5", volume: "100" },
    ]);
    await collectDaily(db, clientReturning(bars) as any, ["601012"], 10);
    const rows = db
      .prepare("SELECT date, adj_factor FROM kline_daily ORDER BY date")
      .all() as any[];
    expect(rows.map((r) => r.adj_factor)).toEqual([5.8038, 5.8038]);
  });

  it("重采同一天更新价格但不覆盖既有复权因子", async () => {
    db.prepare(
      `INSERT INTO kline_daily (code,date,o,h,l,c,vol,amount,adj_factor)
       VALUES ('601012','2026-07-31',1,2,0.5,1.5,100,NULL,5.8038)`
    ).run();
    const bars = JSON.stringify([
      { day: "2026-07-31", open: "9", high: "9.5", low: "8", close: "8.8", volume: "200" },
    ]);
    await collectDaily(db, clientReturning(bars) as any, ["601012"], 10);
    const row = db
      .prepare("SELECT c, adj_factor FROM kline_daily WHERE date = '2026-07-31'")
      .get() as any;
    expect(row.c).toBe(8.8);
    expect(row.adj_factor).toBe(5.8038);
  });

  it("首根日线没有上一根可顺延时才用默认 1.0", async () => {
    const bars = JSON.stringify([
      { day: "2026-07-31", open: "1", high: "2", low: "0.5", close: "1.5", volume: "100" },
    ]);
    await collectDaily(db, clientReturning(bars) as any, ["601012"], 10);
    const row = db.prepare("SELECT adj_factor FROM kline_daily").get() as any;
    expect(row.adj_factor).toBe(1.0);
  });
});

/**
 * repairTrailingAdjFactors 是插入时那条顺延 SQL 的**兜底**，不是重复实现。
 *
 * 插入时的 COALESCE 是"先保住既有值"——那保护了回填任务算出的正确因子，
 * 但它同时也意味着：某行一旦被写成 1.0，之后每次重采都把这个错值保住。
 * 写坏的那一刻起，错值自我延续，再跑多少次采集都不会好。
 * 实测 2026-09-28：负责采集的 daemon 是常驻进程、代码冻结在修复前那一刻，
 * 于是最新一根又是 1.0，全市场 5,534 行无一幸免。
 */
describe("repairTrailingAdjFactors", () => {
  const put = (code: string, date: string, c: number, adj: number) =>
    db.prepare("INSERT INTO kline_daily (code,date,o,h,l,c,vol,amount,adj_factor) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(code, date, c, c, c, c, 100, null, adj);

  it("把前一交易日因子非 1、自己却是 1 的行顺延回来", () => {
    put("600667", "2026-09-24", 19.41, 5.8038154471747);
    put("600667", "2026-09-28", 17.81, 1.0);   // 写坏的最新一根

    expect(repairTrailingAdjFactors(db)).toBe(1);
    const row = db.prepare("SELECT adj_factor FROM kline_daily WHERE code='600667' AND date='2026-09-28'").get() as any;
    // 顺延后该序列因子一致，图上就不再出现 112.65 → 17.81 的断崖
    expect(row.adj_factor).toBeCloseTo(5.8038154471747, 10);
  });

  it("幂等：已修好的不会被重复改写", () => {
    put("600667", "2026-09-24", 19.41, 5.8038154471747);
    put("600667", "2026-09-28", 17.81, 1.0);
    expect(repairTrailingAdjFactors(db)).toBe(1);
    expect(repairTrailingAdjFactors(db)).toBe(0);
  });

  /** 这 123 只票整段都是 1.0 —— 它们没有"非 1 的前一根"，不该被碰到 */
  it("真没有除权记录的票整段 1.0，不被误伤", () => {
    put("601398", "2026-09-24", 5.0, 1.0);
    put("601398", "2026-09-28", 5.1, 1.0);
    expect(repairTrailingAdjFactors(db)).toBe(0);
    expect(db.prepare("SELECT COUNT(*) c FROM kline_daily WHERE code='601398' AND adj_factor=1.0").get())
      .toMatchObject({ c: 2 });
  });

  /** 指数代码形如 sh000001，不是 6 位纯数字；它的 1.0 是正确答案 */
  it("指数行情不带 6 位数字代码，不会被顺延成个股的因子", () => {
    put("sh000001", "2026-09-24", 3000, 1.0);
    put("600667", "2026-09-24", 19.41, 5.8038154471747);
    put("600667", "2026-09-28", 17.81, 1.0);
    expect(repairTrailingAdjFactors(db)).toBe(1);
    const idx = db.prepare("SELECT adj_factor FROM kline_daily WHERE code='sh000001'").get() as any;
    expect(idx.adj_factor).toBe(1.0);
  });
});

describe("collectLhb", () => {
  /**
   * collectLhb 依次请求 明细 / 买方席位 / 卖方席位，所以桩要按调用顺序回不同的 payload。
   */
  function seqClient(payloads: string[]) {
    let i = 0;
    return {
      source: "eastmoney",
      async get() {
        const text = payloads[Math.min(i++, payloads.length - 1)];
        return { ok: true as const, text, status: 200, latencyMs: 1 };
      },
    };
  }

  const detail = (rows: any[]) => JSON.stringify({ result: { pages: 1, data: rows } });
  const noSeats = detail([]);

  it("落库龙虎榜并解决既有 gap", async () => {
    const payload = detail([{
      SECURITY_CODE: "601012", SECURITY_NAME_ABBR: "隆基绿能", CHANGE_TYPE: "137001001",
      TRADE_ID: 1, BILLBOARD_NET_AMT: 100, BILLBOARD_BUY_AMT: 200, BILLBOARD_SELL_AMT: 100,
      EXPLANATION: "日振幅值达到15%的前5只证券", EXPLAIN: "3家机构买入，成功率38%",
      TURNOVERRATE: 12.3, D1_CLOSE_ADJCHRATE: 1.2,
      D5_CLOSE_ADJCHRATE: null, D10_CLOSE_ADJCHRATE: null,
    }]);
    const r = await collectLhb(db, seqClient([payload, noSeats, noSeats]) as any, "2026-07-31");
    expect(r.fetched).toBe(1);
    expect(r.stored).toBe(1);
    const row = db.prepare("SELECT * FROM lhb").get() as any;
    expect(row.d1_chg).toBe(1.2);
    expect(row.d10_chg).toBe(null);
    expect(row.explanation).toBe("日振幅值达到15%的前5只证券");
    expect(row.explain_stat).toBe("3家机构买入，成功率38%");
  });

  it("同票多条上榜原因全部落库，不折叠", async () => {
    const mk = (ct: string, net: number) => ({
      SECURITY_CODE: "002131", SECURITY_NAME_ABBR: "利欧股份", CHANGE_TYPE: ct,
      BILLBOARD_NET_AMT: net, BILLBOARD_BUY_AMT: net, BILLBOARD_SELL_AMT: 0,
      EXPLANATION: `原因${ct}`, EXPLAIN: "stat",
    });
    const payload = detail([mk("137001004001", 1), mk("137001002001001", 2), mk("137001002001002", 3)]);
    const r = await collectLhb(db, seqClient([payload, noSeats, noSeats]) as any, "2026-07-31");
    expect(r.stored).toBe(3);
    const n = db.prepare("SELECT COUNT(*) n FROM lhb WHERE code='002131'").get() as any;
    expect(n.n).toBe(3);
  });

  it("落库行数少于抓取行数就抛错 —— 这是防主键折叠静默丢数据的断言", async () => {
    // 同一 (date, code, change_type) 出现两次：主键会折叠，stored 必然小于 fetched
    const same = {
      SECURITY_CODE: "002131", CHANGE_TYPE: "137001001",
      BILLBOARD_NET_AMT: 1, BILLBOARD_BUY_AMT: 1, BILLBOARD_SELL_AMT: 0,
      EXPLANATION: "x", EXPLAIN: "y",
    };
    const payload = detail([same, { ...same, BILLBOARD_NET_AMT: 2 }]);
    await expect(
      collectLhb(db, seqClient([payload, noSeats, noSeats]) as any, "2026-07-31")
    ).rejects.toThrow(/row loss/i);
    const g = db.prepare("SELECT * FROM data_gap").get() as any;
    expect(g.recoverable).toBe(1);
  });

  it("席位明细落库，重复采集同一天不翻倍", async () => {
    const seat = (dept: string, net: number) => ({
      SECURITY_CODE: "002131", CHANGE_TYPE: "137001001",
      OPERATEDEPT_CODE: "0", OPERATEDEPT_NAME: dept,
      BUY: 10, SELL: 1, NET: net, RISE_PROBABILITY_3DAY: 38.4,
    });
    // 两条都是 dept_code=0（机构专用），业务键做主键会丢一条
    const buy = detail([seat("机构专用", 9), seat("机构专用", 8)]);
    const payloads = [detail([]), buy, detail([])];
    const r1 = await collectLhb(db, seqClient(payloads) as any, "2026-07-31");
    expect(r1.seatsStored).toBe(2);
    const r2 = await collectLhb(db, seqClient(payloads) as any, "2026-07-31");
    expect(r2.seatsStored).toBe(2);
  });

  it("龙虎榜失败记的是可回补 gap", async () => {
    await expect(collectLhb(db, clientReturning("", false) as any, "2026-07-31"))
      .rejects.toThrow();
    const g = db.prepare("SELECT * FROM data_gap").get() as any;
    expect(g.recoverable).toBe(1);
  });
});

describe("collectDaily 的无序列处理", () => {
  const nullClient = {
    source: "sina",
    async get() { return { ok: true as const, text: "null", status: 200, latencyMs: 1 }; },
  };

  it("无序列的代码不记缺口 —— 记了就永远回补不掉", async () => {
    const r = await collectDaily(db, nullClient as any, ["001232"], 10);
    expect(r.noData).toEqual(["001232"]);
    expect(r.failed).toEqual([]);
    const g = db.prepare("SELECT COUNT(*) n FROM data_gap").get() as any;
    expect(g.n).toBe(0);
  });

  it("无序列占比过高时反而要告警 —— 大面积无数据更可能是限频", async () => {
    const codes = Array.from({ length: 120 }, (_, i) => String(600000 + i));
    const r = await collectDaily(db, nullClient as any, codes, 10);
    expect(r.noData.length).toBe(120);
    const g = db.prepare(
      "SELECT * FROM data_gap WHERE kind = 'kline_daily:no_data_spike'").get() as any;
    expect(g).toBeDefined();
    expect(g.reason).toMatch(/限频/);
  });

  it("正常水位（14/5888 量级）不触发告警", async () => {
    // 前 2 只无序列，其余正常 —— 2/120 远低于 5% 阈值
    let i = 0;
    const mixed = {
      source: "sina",
      async get() {
        const text = i++ < 2 ? "null" : JSON.stringify(
          [{ day: "2026-08-03", open: 1, high: 2, low: 1, close: 2, volume: 100 }]);
        return { ok: true as const, text, status: 200, latencyMs: 1 };
      },
    };
    const codes = Array.from({ length: 120 }, (_, k) => String(600000 + k));
    const r = await collectDaily(db, mixed as any, codes, 10);
    expect(r.noData.length).toBe(2);
    const g = db.prepare(
      "SELECT COUNT(*) n FROM data_gap WHERE kind = 'kline_daily:no_data_spike'").get() as any;
    expect(g.n).toBe(0);
  });
});

describe("collectWatchMinute 的无序列处理", () => {
  const nullClient = {
    source: "sina",
    async get() { return { ok: true as const, text: "null", status: 200, latencyMs: 1 }; },
  };

  it("无分钟序列的代码不记缺口 —— 分钟线 recoverable=0，记了就永远挂在告警里", async () => {
    const r = await collectWatchMinute(db, nullClient as any, ["000003"], 5);
    expect(r.noData).toEqual(["000003"]);
    expect(r.failed).toEqual([]);
    const n = db.prepare("SELECT COUNT(*) n FROM data_gap").get() as any;
    expect(n.n).toBe(0);
  });

  it("瞬时失败记可回补 —— 下一轮的 240 根会把它带回来", async () => {
    const r = await collectWatchMinute(db, clientReturning("", false) as any, ["601012"], 5);
    expect(r.failed).toEqual(["601012"]);
    expect(r.noData).toEqual([]);
    const g = db.prepare("SELECT * FROM data_gap").get() as any;
    // 早期版本标 0，一次限频就留 50 条永远消不掉的缺口，把真告警淹掉
    expect(g.recoverable).toBe(1);
  });

  it("下一轮成功会自动解决上一轮的缺口", async () => {
    await collectWatchMinute(db, clientReturning("", false) as any, ["601012"], 5);
    expect((db.prepare(
      "SELECT COUNT(*) n FROM data_gap WHERE resolved_at IS NULL").get() as any).n).toBe(1);

    const bars = JSON.stringify([
      { day: "2026-07-31 14:55:00", open: "1", high: "2", low: "0.5", close: "1.5", volume: "100" },
    ]);
    await collectWatchMinute(db, clientReturning(bars) as any, ["601012"], 5);
    expect((db.prepare(
      "SELECT COUNT(*) n FROM data_gap WHERE resolved_at IS NULL").get() as any).n).toBe(0);
  });
});

/**
 * 批次进度回调。
 *
 * 手动采集一轮全市场约 99 个批次、实测 45 秒，界面要画进度条。
 * 三条要求都是从"进度条骗人会怎样"倒推出来的：
 *   done 单调递增（失败批次也要计数，否则失败一批进度就永远卡在那里，看起来像挂了）；
 *   total 一开始就是最终值（中途变大的话进度条会倒退）；
 *   最后一次回调的 written / failedBatches 必须与返回值一致（结尾数字对不上会让人以为丢了数据）。
 */
describe("collectMarketSnapshot 的进度回调", () => {
  const codes = Array.from({ length: 130 }, (_, i) => String(600000 + i));

  it("每批一次回调，done 单调递增到 total", async () => {
    const text = gtimgLine("601012", "隆基绿能", "13.0");
    const seen: Array<{ done: number; total: number }> = [];
    const r = await collectMarketSnapshot(
      db, clientReturning(text) as any, codes,
      p => seen.push({ done: p.done, total: p.total })
    );
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((p, i) => i === 0 || p.done === seen[i - 1].done + 1)).toBe(true);
    expect(seen[seen.length - 1].done).toBe(seen[0].total);
    expect(r.written).toBeGreaterThan(0);
  });

  it("total 从第一条起就是最终值 —— 中途变大会让进度条倒退", async () => {
    const seen: number[] = [];
    await collectMarketSnapshot(
      db, clientReturning(gtimgLine("601012", "x", "13.0")) as any, codes,
      p => seen.push(p.total)
    );
    expect(new Set(seen).size).toBe(1);
  });

  it("批次失败也报进度，并把失败数带出来 —— 卡住的进度条会被当成程序死了", async () => {
    const failing = {
      source: "tencent",
      breaker: { isOpen: () => false, record() {}, reset() {} },
      async get() { return { ok: false as const, error: "boom", latencyMs: 1 }; },
    };
    const seen: Array<{ done: number; failedBatches: number }> = [];
    const r = await collectMarketSnapshot(
      db, failing as any, codes,
      p => seen.push({ done: p.done, failedBatches: p.failedBatches })
    );
    expect(seen.length).toBeGreaterThan(1);
    expect(seen[seen.length - 1].done).toBe(seen.length);
    expect(seen[seen.length - 1].failedBatches).toBe(r.failedBatches);
    expect(r.failedBatches).toBeGreaterThan(0);
  });

  it("不传回调也照常工作 —— 定时任务没人看着，不该为进度付开销", async () => {
    const r = await collectMarketSnapshot(
      db, clientReturning(gtimgLine("601012", "x", "13.0")) as any, ["601012"]
    );
    expect(r.written).toBe(1);
  });
});

/**
 * 日线拉取成功要**关掉**该代码的历史缺口。
 *
 * 这是实测踩出来的：库里 5 条未解决的 kline_daily 缺口，其中 4 条的数据早就补上了
 * （夜间全量拉取覆盖 1023 个交易日），但 resolved_at 一直是 NULL，因为
 * 只有分钟线/涨停池/龙虎榜的采集器调 resolveGap，日线这条从来没调过。
 *
 * 三个后果，最后一个最贵：
 *   selfcheck 的 unresolvedGaps 只增不减（实测 5→6→7）；
 *   设置页显示永远修不好的幽灵缺口；
 *   **回测里 hasGap(date) 是不带 kind 调的** —— 那天只要有任何一条未解决缺口，
 *   整个交易日对全部 5,888 只票直接跳过。于是一只票的一次 timeout，
 *   会让所有回测永久少掉一整天。
 *
 * 关的时候不能只关"今天"：缺口记在当初失败的那天（08-17/08-19/08-21），
 * 而一次成功拉取覆盖 1023 天，意味着那只票的历史整段都填上了。
 */
describe("collectDaily 关闭历史缺口", () => {
  const bar = (d: string) => `${d.replace(/-/g, "")},10.0,11.0,9.5,10.5,1000000`;
  const sinaOk = (dates: string[]) => ({
    source: "sina",
    breaker: { isOpen: () => false, record() {}, reset() {} },
    async get() {
      return { ok: true as const, latencyMs: 1, status: 200,
        text: JSON.stringify(dates.map(d => ({
          day: d, open: "10.0", high: "11.0", low: "9.5", close: "10.5", volume: "1000000",
        }))) };
    },
  });

  it("拉取成功后，该代码所有日期的未解决缺口都被关掉", async () => {
    const g = db.prepare(
      `INSERT INTO data_gap (date, source, kind, reason, recoverable, detected_at)
       VALUES (?,?,?,?,1,?)`
    );
    g.run("2026-08-17", "sina", "kline_daily:300414", "database is locked", "2026-08-17 22:00:00.000");
    g.run("2026-08-21", "sina", "kline_daily:300414", "timeout", "2026-08-21 22:00:00.000");
    // 别人的缺口不该被顺手关掉
    g.run("2026-08-21", "sina", "kline_daily:600577", "timeout", "2026-08-21 22:00:00.000");

    await collectDaily(db, sinaOk(["2026-08-17", "2026-08-21"]) as any, ["300414"], 1023);

    const open = db.prepare(
      "SELECT kind, date FROM data_gap WHERE resolved_at IS NULL ORDER BY date"
    ).all() as any[];
    expect(open.map((r) => `${r.kind}@${r.date}`)).toEqual(["kline_daily:600577@2026-08-21"]);
  });

  it("拉取失败不关缺口 —— 关了等于把没拿到的数据记成拿到了", async () => {
    db.prepare(
      `INSERT INTO data_gap (date, source, kind, reason, recoverable, detected_at)
       VALUES (?,?,?,?,1,?)`
    ).run("2026-08-17", "sina", "kline_daily:300414", "boom", "2026-08-17 22:00:00.000");

    const failing = {
      source: "sina",
      breaker: { isOpen: () => false, record() {}, reset() {} },
      async get() { return { ok: false as const, error: "timeout", latencyMs: 1 }; },
    };
    await collectDaily(db, failing as any, ["300414"], 1023);

    const n = db.prepare(
      "SELECT COUNT(*) n FROM data_gap WHERE resolved_at IS NULL AND kind = 'kline_daily:300414'"
    ).get() as any;
    expect(n.n).toBeGreaterThan(0);
  });
});

/**
 * 指数日线。
 *
 * 起因：`盘面强度` 有 30% 权重来自指数分项（默认 sh000001），但日线采集只拉
 * security 表里的 6 位股票代码，指数序列从来没进过库 —— 那一项一直取不到值、
 * 一直退化成中性 0.5，而且**不报错**。实测确认：库里 `code='sh000001'` 是 0 行。
 *
 * 指数不能走 collectDaily：它按"6 开头即沪市"拼 symbol，
 * 000001 会被拼成 sz000001（平安银行），拿回来的是完全不相干的一条序列。
 */
describe("collectIndexDaily", () => {
  const sinaBars = (dates: string[]) => ({
    source: "sina",
    breaker: { isOpen: () => false, record() {}, reset() {} },
    lastUrl: "" as string,
    async get(url: string) {
      (this as any).lastUrl = url;
      return { ok: true as const, latencyMs: 1, status: 200,
        text: JSON.stringify(dates.map(d => ({
          day: d, open: "10", high: "11", low: "9", close: "10.5", volume: "1000",
        }))) };
    },
  });

  it("按 symbol 原样落库，不做 6 位代码那套市场推断", async () => {
    const c = sinaBars(["2026-08-25", "2026-08-26"]) as any;
    const r = await collectIndexDaily(db, c, [{ symbol: "sh000001", name: "上证指数", why: "" }], 1023);
    expect(r.written).toBe(2);
    const rows = db.prepare("SELECT code, date FROM kline_daily ORDER BY date").all() as any[];
    expect(rows.map(x => x.code)).toEqual(["sh000001", "sh000001"]);
    // 请求里用的必须是 sh000001 本身
    expect(c.lastUrl).toContain("symbol=sh000001");
  });

  it("复权因子固定 1.0 —— 指数没有除权", async () => {
    const c = sinaBars(["2026-08-26"]) as any;
    await collectIndexDaily(db, c, [{ symbol: "sh000300", name: "沪深300", why: "" }], 1023);
    const r = db.prepare("SELECT adj_factor FROM kline_daily WHERE code='sh000300'").get() as any;
    expect(r.adj_factor).toBe(1);
  });

  it("单条失败只记自己的缺口，其余照采", async () => {
    let n = 0;
    const flaky = {
      source: "sina",
      breaker: { isOpen: () => false, record() {}, reset() {} },
      async get() {
        n++;
        return n === 1
          ? { ok: false as const, error: "timeout", latencyMs: 1 }
          : { ok: true as const, latencyMs: 1, status: 200,
              text: JSON.stringify([{ day: "2026-08-26", open: "1", high: "1", low: "1", close: "1", volume: "1" }]) };
      },
    } as any;
    const r = await collectIndexDaily(db, flaky, [
      { symbol: "sh000001", name: "上证指数", why: "" },
      { symbol: "sh000300", name: "沪深300", why: "" },
    ], 1023);
    expect(r.failed).toEqual(["sh000001"]);
    expect(r.written).toBe(1);
    const gaps = db.prepare(
      "SELECT kind FROM data_gap WHERE resolved_at IS NULL"
    ).all() as any[];
    expect(gaps.map(g => g.kind)).toEqual(["kline_daily:sh000001"]);
  });
});

/**
 * 行业映射的多轮重试。
 *
 * 这一路曾经连续 5 个夜里整批失败（security_sector 一直是 0 行，
 * 「量价」候选来源因此从来没工作过）。实测出来的机制不是限流，是熔断级联：
 * 东财这个接口单次失败率 30~50%，每次失败记进按主机的熔断器
 * （3 次连续失败即开、冷却 5 分钟），批越长开的主机越多
 * （75 个行业时 0/10 开，100 个时 3/10，150 个时 6/10），
 * 等 10 个主机全开，剩下的行业每个都在 circuit open 上瞬间失败，
 * 一个请求都发不出去 —— 实测 496 个行业成功 63、失败 433，几秒内跑完。
 *
 * 所以要的不是更慢，是把失败的攒起来、等冷却过去再来一轮。
 */
describe("collectSectorMembers 多轮重试", () => {
  const SECTORS = [
    { bk: "BK1", sector: "半导体" },
    { bk: "BK2", sector: "电网设备" },
    { bk: "BK3", sector: "光模块" },
  ];
  const payload = (code: string) =>
    JSON.stringify({ data: { total: 1, diff: [{ f12: code, f14: "某股" }] } });

  /** 按 bk 决定第几次调用才成功，用来模拟"抖动但会好" */
  function flakyClient(okOnAttempt: Record<string, number>, allOpen = false) {
    const tries: Record<string, number> = {};
    let resets = 0;
    return {
      client: {
        source: "eastmoney",
        breakers: { reset: () => { resets++; }, allOpen: () => allOpen } as any,
        breakerFor: () => ({ isOpen: () => false, record() {}, reset() {} }) as any,
        async get(url: string) {
          const bk = /b%3A(BK\d+)/.exec(url)?.[1] ?? "?";
          tries[bk] = (tries[bk] ?? 0) + 1;
          return tries[bk] >= (okOnAttempt[bk] ?? 1)
            ? { ok: true as const, text: payload(`00000${bk.slice(-1)}`), status: 200, latencyMs: 1 }
            : { ok: false as const, error: "other side closed", latencyMs: 1 };
        },
      } as any,
      resets: () => resets,
      tries: () => tries,
    };
  }

  const noSleep = async () => {};

  it("第一轮失败的行业在第二轮补回来", async () => {
    // BK2 要到第 2 次调用才成功。fetchSectorMembers 单轮会把 10 个主机各试一次，
    // 所以"第 2 次"在第一轮内就会碰到 —— 这里用更大的数字确保它跨轮
    const f = flakyClient({ BK1: 1, BK2: 11, BK3: 1 });
    const r = await collectSectorMembers(db, f.client, SECTORS, { passes: 3, sleep: noSleep });
    expect(r.failed).toEqual([]);
    expect(r.sectors).toBe(3);
    expect(r.passes).toBe(2);
    const rows = db.prepare("SELECT COUNT(*) n FROM security_sector").get() as any;
    expect(rows.n).toBe(3);
  });

  it("成功过的行业不会在后续轮里被重复请求 —— 重试只针对失败的那些", async () => {
    const f = flakyClient({ BK1: 1, BK2: 11, BK3: 1 });
    await collectSectorMembers(db, f.client, SECTORS, { passes: 3, sleep: noSleep });
    const t = f.tries();
    // BK1/BK3 第一轮就成功，之后不该再被碰
    expect(t.BK1).toBe(1);
    expect(t.BK3).toBe(1);
  });

  it("轮间重置熔断器 —— 主机没死，只是抖，不重置的话后面几轮全是 circuit open", async () => {
    const f = flakyClient({ BK1: 1, BK2: 11, BK3: 1 });
    await collectSectorMembers(db, f.client, SECTORS, { passes: 3, sleep: noSleep });
    expect(f.resets()).toBe(1);            // 只在第 2 轮开始前重置一次
  });

  it("先停顿再重置：顺序反了等于主机还没喘过气就又被放行", async () => {
    const order: string[] = [];
    const f = flakyClient({ BK1: 1, BK2: 11, BK3: 1 });
    f.client.breakers = { reset: () => order.push("reset"), allOpen: () => false } as any;
    await collectSectorMembers(db, f.client, SECTORS, {
      passes: 2, sleep: async () => { order.push("sleep"); },
    });
    expect(order).toEqual(["sleep", "reset"]);
  });

  it("轮数用完仍失败的如实记进缺口，并带上重试了几轮", async () => {
    const f = flakyClient({ BK1: 1, BK2: 999, BK3: 1 });
    const r = await collectSectorMembers(db, f.client, SECTORS, { passes: 2, sleep: noSleep });
    expect(r.failed).toEqual(["电网设备(BK2)"]);
    expect(r.passes).toBe(2);
    const gap = db.prepare(
      "SELECT reason FROM data_gap WHERE kind='security_sector' ORDER BY rowid DESC LIMIT 1"
    ).get() as any;
    expect(gap.reason).toContain("1/3");
    expect(gap.reason).toContain("已重试 2 轮");
    // 拿到的那两个照样入库：部分映射比整批丢弃有用得多
    expect((db.prepare("SELECT COUNT(*) n FROM security_sector").get() as any).n).toBe(2);
  });

  it("全部一轮成功时不留缺口，也不做多余的停顿", async () => {
    let slept = 0;
    const f = flakyClient({});
    const r = await collectSectorMembers(db, f.client, SECTORS, {
      passes: 3, sleep: async () => { slept++; },
    });
    expect(r.failed).toEqual([]);
    expect(r.passes).toBe(1);
    expect(slept).toBe(0);
    expect(f.resets()).toBe(0);
    expect((db.prepare(
      "SELECT COUNT(*) n FROM data_gap WHERE kind='security_sector' AND resolved_at IS NULL"
    ).get() as any).n).toBe(0);
  });

  /**
   * 10 个主机全熔断时，后面每个行业都在 circuit open 上瞬间失败，
   * 一个请求都发不出去 —— 这正是"496 个行业几秒内失败 433 个"的成因。
   * 与其把这一轮剩下的几百个白白烧掉，不如就地停一下再放行。
   */
  it("一轮之内全部主机熔断就就地停顿+重置，不把剩下的白白烧掉", async () => {
    let slept = 0;
    const f = flakyClient({}, true);          // allOpen 恒为 true
    await collectSectorMembers(db, f.client, SECTORS, {
      passes: 1, sleep: async () => { slept++; },
    });
    // 3 个行业各触发一次救场（上限 3）
    expect(slept).toBe(3);
    expect(f.resets()).toBe(3);
  });

  it("救场有次数上限 —— 源真挂了不能变成无限期干等", async () => {
    let slept = 0;
    const many = Array.from({ length: 10 }, (_, i) => ({ bk: `BK${i}`, sector: `S${i}` }));
    const f = flakyClient({}, true);
    await collectSectorMembers(db, f.client, many, {
      passes: 1, sleep: async () => { slept++; },
    });
    expect(slept).toBe(3);                     // MAX_MID_PASS_RESCUES
  });

  it("passes=1 退化成老行为 —— 不重试、不停顿", async () => {
    let slept = 0;
    const f = flakyClient({ BK2: 999 });
    const r = await collectSectorMembers(db, f.client, SECTORS, {
      passes: 1, sleep: async () => { slept++; },
    });
    expect(r.passes).toBe(1);
    expect(slept).toBe(0);
    expect(r.failed).toHaveLength(1);
  });
});

/* ───────────── 代码→行业：全市场列表路 ───────────── */

/**
 * 换这条路的动因是实测数据：逐个板块拉成分要 496 个板块 × 翻页 ≈ 800 次请求，
 * 而这个接口单次失败率 30~50%，实测只成功 146 个行业 —— 5,888 只票里只有
 * 3,248 只有行业。用户看到的就是「这只有 K 线、有量价，就是查不到行业」
 * （600667 太极实业、603155 新亚强 所属板块都在失败的那 350 个里）。
 * 全市场列表自带行业字段（f100），一次遍历约 60 页拿全，请求数少一个数量级。
 */
describe("collectSectorMembersFromListing", () => {
  const BOARDS = [{ bk: "BK1", sector: "半导体" }, { bk: "BK2", sector: "化学制品" }];
  const PZ = 100;                       // 与源层 CLIST_PAGE_MAX 一致

  /** 造 n 行「全市场 + 行业」 */
  const mkRows = (n: number, sector = "银行Ⅱ", start = 1) =>
    Array.from({ length: n }, (_, i) => ({
      f12: String(start + i).padStart(6, "0"), f14: `票${i}`, f100: sector,
    }));

  const onePage = (rows: any[], total: number) =>
    JSON.stringify({ data: { total, diff: rows } });

  /**
   * 按 pn 分页真实切片的客户端。
   *
   * failUntil 用来模拟"抖动但会好"：某个页前 k 次请求失败，之后恢复。
   * 这里的 k 要大于 10（主机轮换一轮 10 次），否则会在同一轮内就碰上成功。
   */
  function listingClient(rows: any[] | null, failPn: Record<number, number> = {}) {
    const tries: Record<number, number> = {};
    const seen: number[] = [];
    const client = {
      source: "eastmoney",
      breakers: { reset() {}, allOpen: () => false } as any,
      async get(url: string) {
        const pn = Number(new URL(url).searchParams.get("pn") ?? "1");
        seen.push(pn);
        tries[pn] = (tries[pn] ?? 0) + 1;
        if ((failPn[pn] ?? 0) >= tries[pn]) {
          return { ok: false as const, error: "other side closed", latencyMs: 1 };
        }
        // rows 为 null 表示"接口回了没有 total 也没有数据的空报文"
        if (rows === null) {
          return { ok: true as const, status: 200, latencyMs: 1,
            text: JSON.stringify({ data: { diff: null } }) };
        }
        const slice = rows.slice((pn - 1) * PZ, pn * PZ);
        return { ok: true as const, status: 200, latencyMs: 1,
          text: onePage(slice, rows.length) };
      },
    };
    return { client, seen, tries };
  }

  const noSleep = async () => {};

  it("解析：diff 数组/对象都认，且不给没有行业名的行发通行证", () => {
    const asArray = JSON.stringify({ data: { total: 3, diff: [
      { f12: "600667", f14: "太极实业", f100: "工程咨询服务Ⅱ" },
      { f12: "000003", f14: "PT金田A", f100: "-" },
      { f12: "BK1234", f14: "某板块", f100: "半导体" },
    ] } });
    // 退市老代码东财给 '-'，不过滤的话 '-' 会变成一个"行业名"进映射表，
    // 主线筛一匹配就命中，等于给僵尸票发了通行证
    expect(parseMarketIndustryPage(asArray)).toEqual({
      rows: [{ code: "600667", name: "太极实业", sector: "工程咨询服务Ⅱ" }],
      total: 3,
    });
  });

  it("按 total 翻页取全，行业名翻成板块代码", async () => {
    const rows = [
      ...mkRows(100, "半导体"),
      { f12: "600667", f14: "太极实业", f100: "工程咨询服务Ⅱ" },
      { f12: "603155", f14: "新亚强", f100: "化学制品" },
    ];
    const { client, seen } = listingClient(rows);
    const r = await collectSectorMembersFromListing(db, client as any, BOARDS, {
      passes: 2, sleep: noSleep,
    });
    expect(seen).toEqual([1, 2]);
    expect(r.codes).toBe(102);
    // 化学制品在板块清单里 → 带上 bk；工程咨询服务Ⅱ 不在清单里 → 留空串，
    // 而不是因为拿不到板块代码就把这一行的行业归属一起丢掉
    expect(db.prepare("SELECT sector, bk FROM security_sector WHERE code='603155'").get())
      .toMatchObject({ sector: "化学制品", bk: "BK2" });
    expect(db.prepare("SELECT sector, bk FROM security_sector WHERE code='600667'").get())
      .toMatchObject({ sector: "工程咨询服务Ⅱ", bk: "" });
  });

  /**
   * 按代码升序翻页时，中途失败一页意味着**后面所有页都拿不到** ——
   * 实测第 21 页失败时只拿到 2000/5920 行，全是 000/002 开头，
   * 600/300/920 一只没有。那不是"部分成功"，是系统性偏到半个市场。
   */
  it("sectors 报的是这一次刷到的行业数，不是整张表的历史累计", async () => {
    // 表里先放一批以前刷进来的、这次列表里已经没有的行业
    const old = db.prepare("INSERT INTO security_sector (code, sector, bk, ts) VALUES (?, ?, '', 't')");
    old.run("999001", "旧行业A"); old.run("999002", "旧行业B");
    const rows = [...mkRows(3, "半导体"), ...mkRows(2, "化学制品", 10)];
    const { client } = listingClient(rows);
    const r = await collectSectorMembersFromListing(db, client as any, BOARDS, {
      passes: 1, sleep: noSleep,
    });
    expect(r.sectors).toBe(2);
  });

  it("中途失败的页会重来一轮，不是就此收尾", async () => {
    const rows = mkRows(150);
    const { client } = listingClient(rows, { 2: 11 });   // 第 2 页前十次都失败
    const r = await collectSectorMembersFromListing(db, client as any, BOARDS, {
      passes: 3, sleep: noSleep,
    });
    expect(r.failed).toEqual([]);
    expect(r.codes).toBe(150);
    expect(r.passes).toBe(2);
  });

  it("第一页既没 total 也没数据就直接抛，不按未知页数瞎翻", async () => {
    const { client } = listingClient(null);   // null = 回一个没有 total 也没有数据的空报文
    await expect(
      collectSectorMembersFromListing(db, client as any, BOARDS, { passes: 1, sleep: noSleep })
    ).rejects.toThrow(/拒绝按未知页数翻页/);
  });

  it("页面拿不到时如实记缺口，拿到的那部分照样入库", async () => {
    const rows = mkRows(150);
    const { client } = listingClient(rows, { 2: 999 });  // 第 2 页永远失败
    const r = await collectSectorMembersFromListing(db, client as any, BOARDS, {
      passes: 1, sleep: noSleep,
    });
    expect(r.failed).toEqual(["第2页"]);
    expect(r.codes).toBe(100);
    const gap = db.prepare(
      "SELECT reason FROM data_gap WHERE kind='security_sector' ORDER BY rowid DESC LIMIT 1"
    ).get() as any;
    expect(gap.reason).toContain("1/2");
  });
});

/**
 * 两条路的编排：主路拿够就不跑那 800 次请求的兜底路。
 * 判比例而不是判条数 —— 市场在扩容，写死一个数字会慢慢失效。
 */
describe("refreshSectorMembers 选路", () => {
  const noSleep = async () => {};

  /**
   * 一个客户端同时伺候两路：带 f100 的是全市场列表，其余是板块那一路
   * （板块清单 fs=m%3A90%2Bt%3A2、板块成分 fs=b%3ABK…）。
   * marketRows 为空数组表示"列表路回了空报文"。
   */
  function dualClient(marketRows: any[], boardBks: string[], declaredTotal?: number) {
    const calls = { market: 0, boardList: 0, boardMember: 0 };
    const client = {
      source: "eastmoney",
      breakers: { reset() {}, allOpen: () => false } as any,
      async get(url: string) {
        const pn = Number(new URL(url).searchParams.get("pn") ?? "1");
        if (!/f100/.test(url)) {
          // fs=b%3ABK… 是逐板块拉成分（兜底路），其余是板块清单
          if (/b%3ABK/.test(url)) {
            calls.boardMember++;
            // 成分必须是 6 位 A 股代码，否则解析阶段全被过滤掉
            return { ok: true as const, status: 200, latencyMs: 1,
              text: JSON.stringify({ data: { total: boardBks.length,
                diff: boardBks.map((_, i) => ({ f12: `60000${i}`, f14: "票" })) } }) };
          }
          calls.boardList++;
          return { ok: true as const, status: 200, latencyMs: 1,
            text: JSON.stringify({ data: { total: boardBks.length,
              // f3 必须给数字：解析阶段会把缺 f3 的行整条丢掉
              diff: boardBks.map((c, i) => ({ f12: c, f14: `行业${i}`, f3: 1.5 })) } }) };
        }
        calls.market++;
        const slice = marketRows.slice((pn - 1) * 100, pn * 100);
        return { ok: true as const, status: 200, latencyMs: 1,
          text: JSON.stringify({
            data: { total: declaredTotal ?? marketRows.length, diff: slice } }) };
      },
    };
    return { client, calls };
  }

  it("列表路拿够 80% 就收工，不白烧那 800 次请求", async () => {
    const rows = Array.from({ length: 150 }, (_, i) => ({
      f12: String(i + 1).padStart(6, "0"), f14: "票", f100: "半导体",
    }));
    const { client, calls } = dualClient(rows, ["BK1"]);
    const r = await refreshSectorMembers(db, client as any, { passes: 1, sleep: noSleep });
    expect(r.route).toBe("listing");
    expect(r.codes).toBe(150);
    // 板块清单照拉（拿行业名→bk 的对照表），但逐板块拉成分一次都没跑
    expect(calls.boardList).toBeGreaterThan(0);
    expect(calls.boardMember).toBe(0);
  });

  it("列表路拿不到东西时退回逐板块路，并把路线标出来", async () => {
    // 用"回空报文"而不是网络失败：网络失败要先走 getWithHostRotation 的三轮退避（45s），
    // 这里要测的是选路，不是退避
    const { client } = dualClient([], ["BK1", "BK2"]);
    const r = await refreshSectorMembers(db, client as any, { passes: 1, sleep: noSleep });
    expect(r.route).toBe("boards");
    expect(r.codes).toBeGreaterThan(0);
  });

  /**
   * 这条是刻意的取舍：列表路成功一半（盘中常被限流砍掉一部分）时**不去**跑
   * 800 次请求的逐板块路，而是标成 listing-partial，让下一次夜里的低价重试去补。
   * 实测退回去跑 20 分钟都没完，还去和 5 分钟一轮的盘中快照抢限流额度。
   */
  it("列表路只拿到了一部分：标记出来，但不退回去烧那 800 次请求", async () => {
    // 第一页给 100 行、总数是 1000 —— 覆盖 10%，远低于 80% 那条线
    const rows = Array.from({ length: 100 }, (_, i) => ({
      f12: String(i + 1).padStart(6, "0"), f14: "票", f100: "半导体",
    }));
    const { client, calls } = dualClient(rows, ["BK1"], 1000);
    const r = await refreshSectorMembers(db, client as any, { passes: 1, sleep: noSleep });
    expect(r.route).toBe("listing-partial");
    expect(r.codes).toBe(100);
    expect(calls.boardMember).toBe(0);
  });
});

/**
 * 熔断是进程内的（3 次失败即开）。一次刷新要连着跑好几段，
 * 上一段把 10 台主机试炸之后，下一段会以一个请求都发不出去的方式失败 ——
 * 实测第二次跑就是这样：清单段 fetch 全挂 → 列表段全线 circuit open → 整次零产出。
 */
describe("refreshSectorMembers 段间重置熔断", () => {
  const noSleep = async () => {};

  it("每段开始前都重置，不让上一段的熔断闷死下一段", async () => {
    let resets = 0;
    let trip = false;                       // 模拟"这一段结束时把熔断打到了开"
    const client = {
      source: "eastmoney",
      breakers: {
        reset: () => { resets++; trip = false; },
        allOpen: () => trip,
      } as any,
      async get(url: string) {
        const pn = Number(new URL(url).searchParams.get("pn") ?? "1");
        if (!/f100/.test(url)) {
          // 板块清单：给数据的同时把熔断打到开（模拟上一段结束时的状态）
          trip = true;
          return { ok: true as const, status: 200, latencyMs: 1,
            text: JSON.stringify({ data: { total: 1,
              diff: [{ f12: "BK1", f14: "半导体", f3: 1.2 }] } }) };
        }
        // 列表段：熔断还开着的话一页也拿不到
        if (trip) return { ok: false as const, error: "circuit open", latencyMs: 1 };
        const diff: Record<string, any> = {};
        for (let i = 0; i < 100; i++) {
          diff[String(i)] = { f12: String(600000 + i + (pn - 1) * 100), f14: "票", f100: "半导体" };
        }
        return { ok: true as const, status: 200, latencyMs: 1,
          text: JSON.stringify({ data: { total: 100, diff } }) };
      },
    };
    const r = await refreshSectorMembers(db, client as any, { passes: 1, sleep: noSleep });
    // 每段开始前各重置一次（清单段 + 列表段）
    expect(resets).toBe(2);
    expect(r.route).toBe("listing");
    expect(r.codes).toBe(100);
  });
});
