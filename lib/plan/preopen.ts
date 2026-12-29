import type { Db } from "@/lib/db";
import { shanghaiTs } from "@/lib/data/clock";
import { readStrategyConfig } from "@/lib/ui/adapters/strategy";
import { todaySignalCard } from "@/lib/ui/adapters/engines";
import { pushNotification } from "@/lib/ui/notify";
import { recordPlan, type RecordPlanResult } from "@/lib/plan/record";
import { retireDefaults, seedVariants, runShadowDay, type ShadowDayResult } from "@/lib/shadow/book";
import { incumbentOf } from "@/lib/shadow/switch";
import { canonicalJson } from "@/lib/backtest/hash";
import { sectorMap } from "@/lib/ui/queries";

/**
 * 盘前作战计划：09:15 跑一次策略引擎，把当天的候选推到通知里。
 *
 * 为什么 09:15 这个时点有意义 —— 而不是"随时打开页面看一眼就行"：
 *
 * 候选池的重活（全市场 5,888 只的筛选打分）读的是**日线与截面**，而当天的日线要等
 * 22:00 的 night job 才落库。也就是说盘中任何时刻算出来的候选，用的都是截至昨收的
 * 那份数据 —— 今天的实时快照只在最后一步用于算"现价距触发价还差多少"。
 * 既然选股结论在开盘前就已经确定，它就该在开盘前交到人手上，
 * 而不是等人想起来去开页面。09:15 是集合竞价开始的时刻，正好是看这张单子的时候。
 *
 * **写台账**。prediction 表是胜率闭环的输入，往里写等于宣告"策略做了这些预测、
 * 请按它们统计胜率" —— 这个决定现在做了：不落台账就永远没有样本可量
 * （实测台账自建成起 prediction 一直是 0 行，整套复盘机器从没通过电）。
 * 一天只在这里记一批，理由见 lib/plan/record.ts。
 *
 * 记台账失败不拖垮通知：盘前计划本身是要人看的，
 * 因为台账写不进去就连计划都不推，是把小故障升级成大故障。
 *
 * 分层：本模块在 lib/data 之上（它要用 strategy/factors/config）。
 * lib/data 从不反向依赖 lib/ui，所以 job 那边只留一个可选钩子，
 * 由组装根（scripts/daemon.ts、scripts/job.ts）把这个实现注进去。
 */

export interface PreopenPlan {
  ok: boolean;
  reason?: string;
  gear?: string;
  candidates: Array<{ code: string; name?: string; triggerPx: number | null; thesis?: string }>;
  /** 引擎自己报的警告条数，写进通知正文的提示里 */
  warnings: number;
  notified: boolean;
  /** 落台账的结果。null = 没跑到这一步（配置不可用等） */
  ledger: RecordPlanResult | null;
  /** 影子盘的结果。null = 没跑到这一步 */
  shadow?: ShadowDayResult | null;
}

export async function runPreopenPlan(db: Db): Promise<PreopenPlan> {
  const cfg = readStrategyConfig();
  if (!cfg.available) {
    // 配置不可用要**响**：盘前没算出计划，人不该到开盘才发现
    pushNotification(db, {
      kind: "preopen_plan", severity: "warn",
      title: "盘前计划未生成", body: `策略配置不可用：${cfg.reason}`,
    });
    return { ok: false, reason: cfg.reason, candidates: [], warnings: 0, notified: true, ledger: null };
  }

  const out = todaySignalCard(db, shanghaiTs(), cfg.config);
  if (!out.available) {
    pushNotification(db, {
      kind: "preopen_plan", severity: "warn",
      title: "盘前计划未生成", body: out.reason,
    });
    return { ok: false, reason: out.reason, candidates: [], warnings: 0, notified: true, ledger: null };
  }

  const card = out.card;
  const candidates = card.candidates.map(c => ({
    code: c.code,
    name: (c as { name?: string }).name,
    triggerPx: (c as { triggerPx?: number | null }).triggerPx ?? null,
    thesis: (c as { thesis?: string }).thesis,
  }));
  const warnings = card.warnings?.length ?? 0;
  const gear = card.env?.gear;

  /**
   * 落台账。放在推通知之前：这批预测的"发出时刻"就是现在，
   * 而通知推送可能因为去重被跳过 —— 台账不该跟着通知的去重逻辑走。
   *
   * 吞异常：台账写失败（日历不够、id 冲突）不能让盘前计划推不出去。
   * 但要留声，否则会变成"胜率一直没样本，也没人知道为什么"。
   */
  let ledger: RecordPlanResult | null = null;
  try {
    ledger = recordPlan(db, card, shanghaiTs().slice(0, 10), card.ts, undefined, cfg.config.version);
    if (ledger.skipped) console.error(`[盘前计划] 未落台账：${ledger.reason}`);
  } catch (e) {
    console.error(`[盘前计划] 落台账失败（不影响通知）：${(e as Error).message}`);
  }

  /**
   * 影子盘：同一时点、同一份配置与行业映射，各变体只换槽位组合，各出一批候选。
   *
   * 基准日 = 上一个交易日：09:15 的判断读的是昨收的日线（见本文件抬头），
   * 所以成交看的是今天 —— 与回放样本"基准日收盘后判断、次日成交"同一口径。
   *
   * 吞异常：影子盘是考核用的，它出问题不能让正式计划推不出去。但要留声。
   */
  let shadow: ShadowDayResult | null = null;
  try {
    const today = shanghaiTs().slice(0, 10);
    const base = (db.prepare(
      "SELECT date FROM trading_calendar WHERE is_open = 1 AND date < ? ORDER BY date DESC LIMIT 1"
    ).get(today) as { date: string } | undefined)?.date;
    if (base !== undefined) {
      seedVariants(db);
      const retired = retireDefaults(db, incumbentOf(db, canonicalJson(cfg.config.槽位 ?? {})));
      if (retired.length > 0) console.log(`[影子盘] 已退役：${retired.join("、")}`);
      const sm = sectorMap(db);
      shadow = runShadowDay(db, {
        decidedOn: today, baseDate: base, asOf: card.ts, phase: out.phase, config: cfg.config, source: "live",
        sectorOf: (code: string) => sm.byCode.get(code) ?? null,
        ...(sm.at === null ? {} : { sectorMapAt: sm.at }),
      });
      for (const f of shadow.failed) console.error(`[影子盘] 变体 ${f.variant} 失败：${f.error}`);
    } else {
      console.error("[影子盘] 交易日历里找不到上一个交易日，本次未跑");
    }
  } catch (e) {
    console.error(`[影子盘] 失败（不影响正式计划）：${(e as Error).message}`);
  }

  /**
   * severity 按"有没有要人做的动作"分，不按"消息重不重要"分：
   * 有候选 → warn（会弹桌面通知，人要在开盘前看一眼触发价）；
   * 没有候选 → info（不弹）。防守档 0 仓、或全被过滤器否决，都是正常且正确的结果，
   * 为它弹一次通知，几天之后人就会把通知权限关掉，那等于把真正的硬线告警一起弄哑。
   */
  const body = candidates.length === 0
    ? `档位 ${gear ?? "?"}，无买入候选`
      + (warnings > 0 ? `；引擎有 ${warnings} 条警告，见作战台` : "")
    : candidates
        .map(c => `${c.code}${c.name ? " " + c.name : ""}`
          + (c.triggerPx === null ? "（未给触发价）" : ` 触发 ${c.triggerPx}`))
        .join("；")
      + (warnings > 0 ? `｜引擎有 ${warnings} 条警告，见作战台` : "");

  const notified = pushNotification(db, {
    kind: "preopen_plan",
    severity: candidates.length > 0 ? "warn" : "info",
    title: `盘前计划：${gear ?? "?"}档 · ${candidates.length} 只候选`,
    body,
    // 一天只推一次：job 重跑（唤醒补偿、手动触发）不该把同一份计划推第二遍
    dedupeKey: `preopen_plan:${shanghaiTs().slice(0, 10)}`,
  });

  return { ok: true, gear, candidates, warnings, notified, ledger, shadow };
}
