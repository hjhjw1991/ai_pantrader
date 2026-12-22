import type { Db } from "@/lib/db";
import { shanghaiTs } from "@/lib/data/clock";
import { readStrategyConfig } from "@/lib/ui/adapters/strategy";
import { todaySignalCard } from "@/lib/ui/adapters/engines";
import { positionAlerts, positionsView } from "@/lib/ui/views";
import { latestQuotes, watchpool } from "@/lib/ui/queries";
import { triggerDistance } from "@/lib/ui/derive";
import { intradayMood } from "@/lib/sentiment/intraday";
import { detectCrossDayReversal, readReversalContext, RULE_VERSION as REVERSAL_RULE } from "@/lib/sentiment/reversal";
import { readBounceTraps, RULE_VERSION as BOUNCE_TRAP_RULE } from "@/lib/sentiment/bounce-trap";
import { diffAndNotify, diffHardLines, pushNotification } from "@/lib/ui/notify";
import { buildDecisionEntry, logDecision } from "@/lib/ui/decision-log";
import { syncIntradayWatch, type IntradayWatchSync } from "@/lib/data/intraday-watch";

/**
 * 盘中信号盯守：每轮采集之后重算信号卡，与上次比对，把**需要人做动作的变化**写成通知。
 *
 * 为什么必须由采集守护来做，而不是等页面去算：
 * diffAndNotify 至今只挂在 /api/signal 上，而前端从来不请求那个接口 ——
 * 作战台是服务端直接算卡片渲染的，绕开了它。结果是 notification 表**一条都没有**，
 * 桌面通知自然从来没响过。通知的意义恰恰在于人没盯着屏幕的时候还能收到，
 * 挂在"有人打开页面"上等于没有。
 *
 * migration 010 也是这么设计的：落库让任意进程当生产者、网页当消费者。
 *
 * 失败不上抛：通知是增强，算不出来绝不能让采集这一轮变成失败。
 */
export async function runSignalWatch(
  db: Db
): Promise<{ notified: number; reason?: string; watch?: IntradayWatchSync }> {
  /**
   * 两段互不依赖：日线信号卡算不出来（策略配置缺失、卡片不可用）时，
   * 盘中情绪照样要算 —— 以前这里提前 return，情绪通知就整段跳过了，
   * 而情绪告警只依赖快照，跟策略配置一点关系都没有。
   */
  let notified = 0;
  let reason: string | undefined;
  let watch: IntradayWatchSync | undefined;
  try {
    const r = cardNotify(db);
    notified += r.notified;
    reason = r.reason;
    watch = r.watch;
  } catch (e) {
    // 卡片这段出错不该挡住情绪那段
    reason = `信号卡计算出错：${(e as Error)?.message ?? e}`;
  }

  const moodNotified = moodNotify(db);
  const triggerNotified = watchTriggerNotify(db);
  const reversalNotified = reversalNotify(db);
  // 个股超跌反包买入提醒 2026-12-22 停用：全市场重放超额 -0.18%（t -0.88），没有选股能力。
  // 判定代码留在 lib/sentiment/stock-reversal.ts，供 reversal:replay 复核。
  const bounceTrapNotified = bounceTrapNotify(db);
  return {
    notified: notified + moodNotified + reversalNotified + bounceTrapNotified + triggerNotified,
    ...(reason !== undefined ? { reason } : {}),
    ...(watch !== undefined ? { watch } : {}),
  };
}

/**
 * 跨日反转：昨天大跌、今天盘中强力收复（宽度/平均涨幅）。
 *
 * 按信号**出现时刻**分两级：
 *   - 强窗（09:30–10:40 / 13:00–13:30）内出现 → warn，要求人重新评估仓位，
 *     写 notification 表 → 飞书 + 桌面通知；去重键 `reversal:日`，一天一次。
 *   - 窗外出现 → info，只进铃铛供回看：尾盘拉起来的"反转"假信号多，不值得打断人。
 *     去重键 `reversal:late:日`，与强信号互不挤占。
 * 失败不上抛，与情绪通知同待遇。
 */
function reversalNotify(db: Db): number {
  try {
    const signal = detectCrossDayReversal(readReversalContext(db));
    if (signal === null) return 0;
    const sent = pushNotification(db, {
      kind: signal.kind, severity: signal.level,
      title: signal.title, body: signal.body, dedupeKey: signal.dedupeKey,
    });
    const ts = shanghaiTs();
    logDecision(db, buildDecisionEntry({
      ts, event: "reversal", detail: `${signal.title}｜${signal.body}`,
      severity: signal.level, notified: sent, dedupeKey: signal.dedupeKey,
      extra: { strength: signal.strength, ruleVersion: REVERSAL_RULE },
    }));
    return sent ? 1 : 0;
  } catch {
    return 0;
  }
}

/**
 * 反抽别追：持仓 / 自选股昨天急跌、今天单日大反弹 5%~8%。口径与回测见 bounce-trap.ts。
 * 持仓 warn（可趁反弹减仓），只在自选 info（别追）。每票每天一条，每条都记决策日志
 * （signal_outcome 夜间对账，看实盘是否延续回测里的跑输）。失败不上抛。
 */
function bounceTrapNotify(db: Db): number {
  try {
    const ts = shanghaiTs();
    let n = 0;
    for (const s of readBounceTraps(db, ts.slice(0, 10))) {
      const sent = pushNotification(db, {
        kind: "bounce_trap", severity: s.level,
        title: s.title, body: s.body, dedupeKey: s.dedupeKey,
      });
      if (!sent) continue;
      n++;
      logDecision(db, buildDecisionEntry({
        ts, event: "bounce_trap", code: s.code, name: s.name ?? undefined,
        detail: `${s.title}｜${s.body}`, severity: s.level, notified: true, dedupeKey: s.dedupeKey,
        extra: { scope: s.scope, prevPct: s.prevPct, pct: s.pct, ruleVersion: BOUNCE_TRAP_RULE },
      }));
    }
    return n;
  } catch {
    return 0;
  }
}

/** 日线口径的信号卡：档位、候选、硬线告警的变化 */
function cardNotify(db: Db): { notified: number; reason?: string; watch?: IntradayWatchSync } {
  const cfg = readStrategyConfig();
  if (!cfg.available) return { notified: 0, reason: `策略配置不可用：${cfg.reason}` };

  const ts = shanghaiTs();
  const out = todaySignalCard(db, ts, cfg.config);
  if (!out.available) return { notified: 0, reason: out.reason };

  /**
   * 顺手把"这一轮还在候选池里的票"抄给采集层 —— 这是唯一一处每 5 分钟
   * 真算过候选的地方，另起一次引擎跑一遍纯属浪费（作战台实测 2~8 秒）。
   *
   * 卡片算不出来时传 null：那不是"今天没有候选"，是"不知道"。把不知道
   * 当成空，一次引擎报错就会清空盯守名单，那一整段盘中分钟线就永久没了。
   *
   * 落在 signalWatch 里而不是采集之前，是因为候选要拿这一轮刚写进去的快照算。
   * 盘中 job 里信号排在分钟线之前（见 jobs.ts intraday），所以新候选这一轮就会被采到；
   * 即便漏了一轮也没关系：新浪一次返回最近 240 根（约 5 个交易日），
   * 当天更早的分钟线会一并带回来，不会有洞。
   */
  let watch: IntradayWatchSync | undefined;
  let reason: string | undefined;
  try {
    const r = syncIntradayWatch(db, {
      date: ts.slice(0, 10), ts, candidates: out.card.candidates,
    });
    if (r !== null) watch = r;
  } catch (e) {
    // 名单写不进去不该让这一轮的通知停掉
    reason = `盘中盯守名单更新失败：${(e as Error)?.message ?? e}`;
  }

  // 硬线告警从持仓视图来：破止损/破灾难位是 critical 级，必须响。
  // 传**告警数组**而不是数量 —— 数量每天会随着"开盘前无报价→0、开盘后恢复→4"
  // 反复跳变，用数量比较会天天重发同一批告警（11-30~12-04 连发 5 条就是这么来的）。
  // diffAndNotify 用 code:line:level 身份差集判定，只有真出现新告警才响。
  let alerts: Array<{ code: string; line: string; level?: string; message?: string }> | null = [];
  try {
    const pv = positionsView(db, cfg.config);
    alerts = pv.alerts;
    /**
     * 有持仓、但一只报价都没有 = 数据还没到，不是"没有告警"。
     * 此时必须传 null 让 diffAndNotify 保留上次状态：传空数组会把告警身份清空，
     * 开盘后价格一回来就全被当成"新增"，又是一轮重发。
     */
    if (pv.rows.length > 0 && pv.rows.every(r => r.quote === null)) alerts = null;
  } catch {
    alerts = null;   // 算不出来同样是"不知道"，不是"没有"
  }
  return {
    notified: diffAndNotify(db, out.card, alerts).length,
    ...(reason !== undefined ? { reason } : {}),
    ...(watch !== undefined ? { watch } : {}),
  };
}

/** 通知表里是否已经有这个去重键 */
/** 决策日志里这件事是否已经记过（去重键自带日期，所以等于"今天记过"） */
function decisionLogged(db: Db, dedupeKey: string): boolean {
  try {
    return db.prepare("SELECT 1 FROM decision_log WHERE dedupe_key = ? LIMIT 1").get(dedupeKey) !== undefined;
  } catch {
    return false;    // 表还没迁移：照旧记（logDecision 自己也会吞错）
  }
}

function alreadyNotified(db: Db, dedupeKey: string): boolean {
  return db.prepare(`SELECT 1 FROM notification WHERE dedupe_key = ? LIMIT 1`).get(dedupeKey) !== undefined;
}

/**
 * 盘中情绪。
 * 上面那张卡是日线口径，盘中永远是昨收的结论，突发转弱它不会有任何反应。
 * 这里补上快照口径的情绪转变。失败不上抛：通知是增强。
 */
function moodNotify(db: Db): number {
  let moodNotified = 0;
  try {
    const mood = intradayMood(db, shanghaiTs());
    for (const s of mood.signals) {
      // info 级不弹："转强"与"过热"是让人知道，不是要求人做动作。
      // 通知的原则是"要求人做动作的才响"，弹多了连 critical 一起被无视。
      // 但即使不响也记决策日志 —— 回看时要能看到"系统当时判断转强了，只是没打扰你"。
      const isInfo = s.level === "info";
      const superseded = !isInfo && s.supersededBy !== undefined
        && alreadyNotified(db, s.supersededBy);
      let sent = false;
      if (!isInfo && !superseded) {
        sent = pushNotification(db, {
          kind: `mood_${s.kind}`, severity: s.level,
          title: s.title, body: s.body, dedupeKey: s.dedupeKey,
        });
        if (sent) moodNotified++;
      }
      // 信号每 5 分钟一轮都会重新判出来（"持续走弱"可以从上午挂到收盘），
      // 去重键按天，手机只响一次 —— 日志也只记第一次，否则一天几十条「已通知」看着像推了几十次
      if (decisionLogged(db, s.dedupeKey)) continue;
      const how = isInfo ? "info 不弹窗" : superseded ? "已被更重信号覆盖" : sent ? "已通知" : "今天已通知过，不重复推";
      logDecision(db, buildDecisionEntry({
        ts: shanghaiTs(), event: `mood_${s.kind}`,
        detail: `${s.title}｜${s.body}｜${how}`,
        severity: s.level, notified: sent, dedupeKey: s.dedupeKey,
      }));
    }
  } catch {
    // 情绪算不出来不该挡住档位与候选的通知
  }
  return moodNotified;
}

/**
 * 快速报价循环（约 15 秒一拍，lib/data/fast-quote.ts）拉完关注票之后调这里。
 *
 * 只做两件"价格一到就该响"的事，不重算信号卡（作战台实测 2~8 秒，15 秒一拍扛不住）：
 *   1. 持仓硬线：止损 / 灾难位 / 止盈。与 5 分钟那条路共用 signal_state.alert_keys，谁先看到谁响；
 *   2. 观察池到触发价。
 * 失败不上抛：报价循环不能因为告警算不出来就停。
 */
export function runFastWatch(db: Db): { notified: number } {
  let notified = 0;
  try {
    const cfg = readStrategyConfig();
    // 轻量版：只算告警，不算盘中情绪/风控占比（那些给页面看，15 秒一拍算不起）。
    // 有持仓却一只报价都没有时返回 null = 不知道，不是"没有告警"（与 cardNotify 同口径）
    if (diffHardLines(db, positionAlerts(db, cfg.available ? cfg.config : null))) notified++;
  } catch { /* 下一拍再算 */ }
  notified += watchTriggerNotify(db);
  return { notified };
}

/**
 * 观察池的票跌到触发价（回踩低吸的买点）。以前只在页面上标"可买（到触发价）"，
 * 人不盯着屏幕就错过了 —— 这正是观察池存在的意义。
 *
 * warn 级（要求动作：去券商挂单），每票每天最多一次。只认**今天**的报价：
 * 开盘前最新价还是昨天的，拿它判"到价"等于用昨天的价格叫人今天下单。
 */
function watchTriggerNotify(db: Db): number {
  try {
    const ts = shanghaiTs();
    const day = ts.slice(0, 10);
    let n = 0;
    // 不走 watchpoolView：那个还要算盘中情绪和名称，给页面用的；这里每 15 秒一次只要价格
    const rows = watchpool(db);
    const quotes = latestQuotes(db, rows.map(r => r.code));
    for (const row of rows) {
      const quote = quotes.get(row.code) ?? null;
      if (quote === null || row.triggerPx === null) continue;
      if (!triggerDistance(quote.price, row.triggerPx).reached) continue;
      if (quote.ts.slice(0, 10) !== day) continue;
      const triggerPx = row.triggerPx;
      const w = {
        row: { ...row, triggerPx }, quote, name: row.name,
        inconsistent: row.stopPx !== null && row.stopPx >= triggerPx,
      };
      const name = w.name ?? "";
      const dedupeKey = `wp_trigger:${day}:${w.row.code}`;
      const sent = pushNotification(db, {
        kind: "watch_trigger", severity: "warn",
        title: `到触发价 ${w.row.code} ${name}`.trim(),
        body: `现价 ${w.quote.price.toFixed(2)} ≤ 触发价 ${w.row.triggerPx.toFixed(2)}`
          + (w.row.stopPx !== null ? `，止损 ${w.row.stopPx.toFixed(2)}` : "")
          + (w.inconsistent ? "（注意：止损不低于触发价，这单一开就在止损下方）" : "")
          + "。在券商 App 里挂单，成交后回来回填。",
        dedupeKey,
      });
      if (sent) {
        n++;
        logDecision(db, buildDecisionEntry({
          ts, event: "watch_trigger", code: w.row.code, name: w.name ?? undefined,
          detail: `现价 ${w.quote.price} ≤ 触发价 ${w.row.triggerPx}`,
          severity: "warn", notified: true, dedupeKey,
        }));
      }
    }
    return n;
  } catch {
    return 0;
  }
}
