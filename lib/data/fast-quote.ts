import type { Db } from "@/lib/db";
import type { SourceClient } from "@/lib/data/client";
import { collectQuoteLive } from "@/lib/data/collectors/quote-live";
import { watchPool } from "@/lib/data/watch-pool";
import { ensureTradingDay } from "@/lib/data/calendar";
import { shanghaiTs } from "@/lib/data/clock";

/**
 * 关注票快速报价循环（盘中约每 15 秒）。
 *
 * 为什么要有：全市场快照每 5 分钟一轮、一轮约 45 秒，止损/灾难位这类硬线告警
 * 跟着它走，最坏要晚 5~6 分钟才响。持仓破位是这套系统里最该及时的那条通知。
 * 关注票只有一两百只、1~2 个请求，可以拍得很密而不碰限频。
 *
 * 与调度器的关系：不占 job_run 时点、不参与补跑 —— 它没有"漏了要补"的语义，
 * 漏一拍下一拍就补上。与全市场快照共用同一个 tencent 客户端，所以共用它的限速桶，
 * 快照跑着的时候两边的请求交替排队，不会叠出并发。
 */

export const FAST_QUOTE_DEFAULT_MS = 15_000;
/** 两个请求的量：持仓优先，其后观察池、盘中盯守、今日计划 */
export const FAST_QUOTE_MAX = 120;

/** 连续竞价时段（含收盘集合竞价）：09:30–11:30、13:00–15:00 */
export function inContinuousSession(hm: string): boolean {
  return (hm >= "09:30" && hm <= "11:30") || (hm >= "13:00" && hm <= "15:00");
}

/** 这一拍拉哪些票。持仓排最前：名单被截断时，丢的不能是持仓 */
export function fastQuoteCodes(db: Db, date: string, max = FAST_QUOTE_MAX): string[] {
  const held = db.prepare(`SELECT DISTINCT code FROM position WHERE qty > 0`).all()
    .map((r: any) => String(r.code));
  const rest = watchPool(db, date, Number.MAX_SAFE_INTEGER).codes;
  return [...new Set([...held, ...rest])].slice(0, max);
}

export interface FastQuoteTick {
  ran: boolean;
  reason?: string;
  codes?: number;
  written?: number;
  failedBatches?: number;
  /** 行情时间不是今天（停牌等）而没写入的票数 */
  stale?: number;
  notified?: number;
}

export interface FastQuoteOpts {
  db: Db;
  client: SourceClient;
  /** 拉完报价之后的上层动作（硬线告警、到触发价），由组装根注入：lib/data 不反向依赖上层 */
  onQuotes?: (db: Db) => { notified: number } | Promise<{ notified: number }>;
  everyMs?: number;
  now?: () => Date;
  onTick?: (t: FastQuoteTick) => void;
}

export function createFastQuoteLoop(o: FastQuoteOpts) {
  const now = o.now ?? (() => new Date());
  let busy = false;
  let timer: NodeJS.Timeout | null = null;
  /**
   * 本进程已确认休市的日子。ensureTradingDay 对"探测说没开"的缓存每次都会重探
   * （防开盘前写坏），节假日就会每 15 秒打一次探测请求；开盘 10 分钟后还没开就记住它。
   */
  const closedDays = new Set<string>();

  async function tickOnce(): Promise<FastQuoteTick> {
    // 上一拍没跑完（网络慢）就跳过这一拍，不叠请求
    if (busy) return { ran: false, reason: "上一拍未完成" };
    busy = true;
    try {
      const ts = shanghaiTs(now());
      const date = ts.slice(0, 10), hm = ts.slice(11, 16);
      if (!inContinuousSession(hm)) return { ran: false, reason: "非连续竞价时段" };
      if (closedDays.has(date)) return { ran: false, reason: "非交易日" };
      /**
       * 不能只查日历表：当天那一行是第一轮盘中采集（09:35）才写的，开盘后头几分钟、
       * 或守护进程刚重启时查不到，快速报价就会把开盘那段白白判成"非交易日"。
       * ensureTradingDay 查不到会拿实时行情探一次。
       */
      if (!await ensureTradingDay(o.db, o.client, date, true, now())) {
        if (hm >= "09:40") closedDays.add(date);
        return { ran: false, reason: "非交易日" };
      }
      const codes = fastQuoteCodes(o.db, date);
      if (codes.length === 0) return { ran: false, reason: "没有关注的票" };
      const r = await collectQuoteLive(o.db, o.client, codes);
      let notified = 0;
      if (r.written > 0 && o.onQuotes) {
        // 告警算不出来不该让报价循环停掉
        try { notified = (await o.onQuotes(o.db)).notified; } catch { /* 下一拍再算 */ }
      }
      return { ran: true, codes: codes.length, written: r.written, failedBatches: r.failedBatches, stale: r.stale, notified };
    } catch (e) {
      return { ran: false, reason: `出错：${(e as Error)?.message ?? e}` };
    } finally {
      busy = false;
    }
  }

  return {
    tickOnce,
    start() {
      if (timer !== null) return;
      const ms = o.everyMs ?? FAST_QUOTE_DEFAULT_MS;
      timer = setInterval(() => { void tickOnce().then(t => o.onTick?.(t)); }, ms);
      timer.unref?.();
    },
    stop() {
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
  };
}
