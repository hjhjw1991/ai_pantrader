import type { Db } from "@/lib/db";
import { shanghaiTs } from "@/lib/data/clock";
import type { SignalCard } from "@/lib/contracts";
import { pushOutbound } from "@/lib/ui/push";
import { logDecision, planDecisionEntries, rejectWarningsOf } from "@/lib/ui/decision-log";

/**
 * 通知的产生与读取。spec §13：只有关键信号才响。
 *
 * 判定"关键"的原则：**要求人做动作的才响**。
 * 数据刷新了、某轮采集完成了 —— 界面更新即可，弹通知只会训练用户忽略通知，
 * 最后连硬线告警一起被无视。
 */

export type Severity = "critical" | "warn" | "info";

export interface Notification {
  id: number;
  ts: string;
  kind: string;
  severity: Severity;
  title: string;
  body: string | null;
  readAt: string | null;
}

/** 写入一条通知。带 dedupeKey 时同一件事只留一条。 */
export function pushNotification(
  db: Db,
  n: { kind: string; severity: Severity; title: string; body?: string; dedupeKey?: string }
): boolean {
  try {
    const ts = shanghaiTs();
    db.prepare(
      `INSERT INTO notification (ts, kind, severity, title, body, dedupe_key)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(ts, n.kind, n.severity, n.title, n.body ?? null, n.dedupeKey ?? null);
    // 外发到手机。写库成功才推，避免 dedupe 冲突时把同一件事重复炸到手机上。
    // pushOutbound 内部：没配就零开销返回，失败静默，不等网络。
    pushOutbound({ kind: n.kind, severity: n.severity, title: n.title, body: n.body ?? null, ts });
    return true;
  } catch {
    return false;    // dedupe_key 冲突 = 这件事已经通知过
  }
}

function rowToNotification(r: any): Notification {
  return {
    id: r.id, ts: r.ts, kind: r.kind, severity: r.severity,
    title: r.title, body: r.body, readAt: r.read_at,
  };
}

export function recentNotifications(db: Db, sinceId = 0, limit = 50): Notification[] {
  return (db.prepare(
    `SELECT id, ts, kind, severity, title, body, read_at FROM notification
     WHERE id > ? ORDER BY id DESC LIMIT ?`
  ).all(sinceId, limit) as any[]).map(rowToNotification);
}

/**
 * 倒序翻页（铃铛里的"加载更多"）。
 *
 * beforeId = 0 是第一页（最新的 limit 条），之后每页传当前已加载的最小 id。
 * 用 id 游标而不是 OFFSET：通知在盘中不断写入，OFFSET 会因为新插入的行
 * 把已经在展示的那几条又推回来一次（重复项），而 id 游标不受插入影响。
 */
export function notificationsPage(db: Db, beforeId: number, limit: number): Notification[] {
  const rows = (beforeId > 0
    ? db.prepare(
        `SELECT id, ts, kind, severity, title, body, read_at FROM notification
         WHERE id < ? ORDER BY id DESC LIMIT ?`
      ).all(beforeId, limit)
    : db.prepare(
        `SELECT id, ts, kind, severity, title, body, read_at FROM notification
         ORDER BY id DESC LIMIT ?`
      ).all(limit)) as any[];
  return rows.map(rowToNotification);
}

/** 通知总条数。铃铛拿它算"还有 N 条没显示" */
export function countNotifications(db: Db): number {
  const r = db.prepare(`SELECT COUNT(*) n FROM notification`).get() as any;
  return Number(r?.n ?? 0);
}

/**
 * 当前最大通知 id。
 *
 * 给 SSE 用的"连接时刻水位"：一个通知连接建立时记下这个值，之后只推送 id 比它大的
 * （即连接之后才产生的）通知，连接之前的历史走单独的 history 事件回填，避免每次刷新
 * 把全部历史当新消息弹一遍桌面通知。
 */
export function maxNotificationId(db: Db): number {
  const r = db.prepare(`SELECT MAX(id) m FROM notification`).get() as any;
  return Number(r?.m ?? 0);
}

/**
 * SSE 连接建立时该回填的「历史」与「水位」。
 *
 * 历史（最新的 limit 条）走 `history` 事件一次性推给铃铛与顶栏硬线展示；
 * 水位 = max(sinceId, 当前最大 id) 之后的通知，才在后续轮询里作为 `notify` 事件推送 ——
 * 客户端只对 `notify` 弹桌面通知，于是历史不会在每次刷新时被重弹一遍。
 *
 * 把这段逻辑从 SSE 路由里抽出来，是因为它既是这次 bug 修复的核心（历史/实时的分界），
 * 又必须能被纯函数测试覆盖而不用把整个 next 路由拉进测试（后者会触发 SSR 转译缓存写入，
 * 在受限环境里偶发 EPERM，把整文件测试拖垮）。
 */
export interface ConnectionFeed {
  history: Notification[];
  waterMark: number;
}

export function connectionBackfill(db: Db, sinceId: number, limit = 50): ConnectionFeed {
  const history = recentNotifications(db, 0, limit);
  const waterMark = Math.max(sinceId, maxNotificationId(db));
  return { history, waterMark };
}

/**
 * 校验「标记已读」的 upToId。非法（非 number / 非整数 / 负数 / null / undefined / 字符串）返回 null。
 *
 * 用 typeof 先拦：Number(null) === 0、Number(undefined) === NaN，单独用 Number() 会把
 * null 误判进非负整数分支（当成"标 0 条"），必须显式拒绝非 number。
 */
export function parseReadUpToId(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) return null;
  return raw;
}

export function markRead(db: Db, upToId: number): number {
  const r = db.prepare(
    `UPDATE notification SET read_at = ? WHERE id <= ? AND read_at IS NULL`
  ).run(shanghaiTs(), upToId);
  return r.changes;
}

export interface SignalState {
  gear: string | null;
  candidates: string;
  alertCount: number;
  /**
   * 告警身份集合（code:line:level，排序拼接）。用于判断"出现了哪几条新告警"，
   * 而不是只看数量 —— 开盘前无报价把数清零、开盘后恢复，数量比较会天天误报。
   */
  alertKeys: string;
}

export function readSignalState(db: Db): SignalState | null {
  const r = db.prepare(`SELECT gear, candidates, alert_count, alert_keys FROM signal_state WHERE id = 1`)
    .get() as any;
  return r === undefined
    ? null
    : { gear: r.gear, candidates: r.candidates, alertCount: r.alert_count, alertKeys: r.alert_keys ?? "" };
}

function writeSignalState(db: Db, s: SignalState): void {
  db.prepare(
    `INSERT INTO signal_state (id, ts, gear, candidates, alert_count, alert_keys) VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET ts = excluded.ts, gear = excluded.gear,
       candidates = excluded.candidates, alert_count = excluded.alert_count,
       alert_keys = excluded.alert_keys`
  ).run(shanghaiTs(), s.gear, s.candidates, s.alertCount, s.alertKeys);
}

/**
 * 一条硬线告警的身份：同一持仓的同一条线，级别变了算新告警（止损 warn → 灾难位 danger）。
 * 身份用于跨轮询比对"哪几条是新增的"；正文里的具体价格会变，不能拿正文当身份。
 */
export function alertIdentity(a: { code: string; line: string; level?: string }): string {
  return `${a.code}:${a.line}:${a.level ?? ""}`;
}

/**
 * 有上次没有的具体告警（身份差集非空）才响。
 *
 * 去重键 = 当天 + **新增的那几条**：
 *   - 一直挂着的告警不会重发（它不在"新增"里，跨天也一样 —— 告警是状态）；
 *   - 破位 → 回到线上 → 当天再破，不重发：15 秒一拍时价格在止损线附近来回抖是常态，
 *     每抖一次响一次等于刷屏；
 *   - 第二天再破会再响一次。
 * 以前键是"整个告警集合"且不含日期：某条告警恢复后过几天再破，集合与当初相同，
 * 唯一索引把这次通知静默吞掉了 —— 真破位收不到提醒。
 */
/**
 * 硬线告警的行动提示。止损按收盘价判（lib/execution/fill-rules.ts）：盘中破线是预警，
 * 尾盘 14:57 仍在线下才执行 —— 在收盘集合竞价卖出。提示里不写清楚，人会在盘中第一次破线就割。
 */
export const HARD_LINE_HINT =
  "持仓触及止损或灾难位。止损按收盘价判：尾盘 14:57 仍在线下就在收盘集合竞价卖出，纪律优先于当下的盘面感觉。";

function notifyNewHardLines(db: Db, prevKeys: string, identities: string[]): boolean {
  const prevSet = new Set(prevKeys.split(",").filter(Boolean));
  const added = identities.filter(k => !prevSet.has(k));
  if (added.length === 0) return false;
  return pushNotification(db, {
    kind: "hard_line", severity: "critical",
    title: `硬线告警 ${identities.length} 条`,
    body: `新增：${added.join(" / ")}。${HARD_LINE_HINT}`,
    dedupeKey: `hardline:${shanghaiTs().slice(0, 10)}:${added.join(",")}`,
  });
}

/**
 * 只比对硬线告警（快速报价循环用，约 15 秒一拍，见 lib/data/fast-quote.ts）。
 *
 * 与 diffAndNotify 读写**同一份** signal_state.alert_keys：哪条路先看到新告警哪条路响，
 * 另一条路随后看到的是"已知告警"，不会重发。只改告警两列，不碰档位与候选 ——
 * 那两项要信号卡才算得出来，这条快路径不算卡。
 *
 * - alerts 为 null（不知道，比如持仓一只报价都没有）：什么都不改；
 * - 还没有任何状态（系统第一次跑）：不建状态、不响 —— 由 5 分钟那条路建，与"首次不通知"同口径。
 */
export function diffHardLines(
  db: Db,
  alerts: Array<{ code: string; line: string; level?: string }> | null
): boolean {
  if (alerts === null) return false;
  const prev = readSignalState(db);
  if (prev === null) return false;
  const identities = [...new Set(alerts.map(alertIdentity))].sort();
  db.prepare(`UPDATE signal_state SET ts = ?, alert_count = ?, alert_keys = ? WHERE id = 1`)
    .run(shanghaiTs(), identities.length, identities.join(","));
  return notifyNewHardLines(db, prev.alertKeys ?? "", identities);
}

/**
 * 比对信号卡与上次状态，把变化写成通知与决策日志。
 *
 * 通知按级别：
 *   档位切换   —— warn / 切防守 critical
 *   新增候选   —— 买入/加仓 warn（要求动作）；观察 info（只进铃铛，不弹窗不推飞书）
 *   硬线告警   —— critical
 * 首次运行（没有上次状态）不通知：那不是"变化"，只是第一次看到。
 *
 * 同时记决策日志（append-only、无保存期限）：候选进/出/否决、档位切换。
 * notification 只留"响了什么"，回看时看不到"抓到了却降级为观察/被否决"的判定 ——
 * 2026-11-30 风华高科就是活例子。日志写入吞异常，绝不影响通知主流程。
 *
 * 硬线告警按**身份集合**比对，不按数量：
 *   - 老调用传数字（数量），只为兼容测试/旧接口，仍走数量比较；
 *   - 主路径传告警数组，用 code:line:level 的差集判"新出现的告警"，
 *     且去重键不含日期 —— 同一条告警挂一周也只响一次，不会每天重发；
 *   - 传 null = 告警数据不可用（持仓有票但全无报价，或算失败）。此时**保留上次的
 *     告警状态**、不做比对 —— 把"不知道"当成"没有"，开盘后价格一恢复就会
 *     把老告警误判成新增（正是 11-30~12-04 连发 5 天的根因）。
 */
export function diffAndNotify(
  db: Db,
  card: SignalCard,
  alerts: number | Array<{ code: string; line: string; level?: string; message?: string }> | null = 0
): Notification[] {
  const codes = [...new Set(card.candidates.map(c => c.code))].sort().join(",");
  const prev = readSignalState(db);
  const isList = Array.isArray(alerts);
  const identities = isList
    ? [...new Set(alerts.map(alertIdentity))].sort()
    : [];
  const next: SignalState = {
    gear: card.env.gear,
    candidates: codes,
    // null（数据不可用）沿用上次值；只有确实算出空集合才清零
    alertCount: alerts === null ? (prev?.alertCount ?? 0) : isList ? identities.length : alerts,
    alertKeys: alerts === null ? (prev?.alertKeys ?? "") : identities.join(","),
  };
  writeSignalState(db, next);

  // 决策日志：变化才记，首次跳过（与通知同一口径）。失败不影响主流程。
  try {
    const entries = planDecisionEntries({
      ts: shanghaiTs(), card,
      prevCodes: prev === null ? null : prev.candidates.split(",").filter(Boolean),
      prevGear: prev?.gear ?? null,
      rejectWarnings: rejectWarningsOf(card),
      first: prev === null,
    });
    for (const e of entries) logDecision(db, e);
  } catch { /* 观测设施，失败不致命 */ }

  if (prev === null) return [];    // 首次，无从比较

  const day = shanghaiTs().slice(0, 10);
  const fired: string[] = [];

  if (prev.gear !== next.gear) {
    const toDefense = next.gear === "防守";
    if (pushNotification(db, {
      kind: "gear_change",
      // 切防守要求立刻降到空仓，不是"留意一下"
      severity: toDefense ? "critical" : "warn",
      title: `环境档位 ${prev.gear} → ${next.gear}`,
      body: toDefense
        ? "防守档 = 空仓，不是轻仓。按纪律清掉波动仓。"
        : `目标仓位 ${card.env.targetPosition}`,
      dedupeKey: `gear:${day}:${prev.gear}->${next.gear}`,
    })) fired.push("gear_change");
  }

  const prevSet = new Set(prev.candidates.split(",").filter(Boolean));
  const added = card.candidates.filter(c => !prevSet.has(c.code));
  for (const c of added) {
    const actionable = c.action === "买入" || c.action === "加仓";
    /**
     * 观察级也留痕：发 info 级候选提示。info 只进铃铛（前端 notify 分支跳过 info 的
     * 桌面弹窗、pushOutbound 默认门槛 warn 也不推飞书），不打断人，但回看能看到
     * "系统抓到了这只票，只是没到可买条件/额度满了"。
     * 2026-11-30 风华高科被降级为观察却一声不吭，就是这个缺口。
     */
    const dedupeKey = actionable
      ? `cand:${day}:${c.code}:${c.action}`
      : `cand_observe:${day}:${c.code}`;
    if (pushNotification(db, {
      kind: actionable ? "new_candidate" : "candidate_observe",
      severity: actionable ? "warn" : "info",
      title: actionable
        ? `${c.action} ${c.code} ${c.name}`
        : `观察 ${c.code} ${c.name}（未到可买条件）`,
      body: `触发 ${c.triggerPx ?? "—"} / 止损 ${c.stopPx ?? "—"}｜${c.thesis}` +
        (c.rejectedBy?.length ? `｜未买入：${c.rejectedBy.join(" / ")}` : ""),
      dedupeKey,
    })) fired.push(actionable ? "new_candidate" : "candidate_observe");
  }

  /**
   * 硬线告警：告警是**状态**，不是增量。
   *
   * 老 bug（11-30~12-04 连发 5 天）：开盘前无报价 → alerts=0 写进状态；
   * 开盘后价格进来 → 恢复成 4 → next(4) > prev(0) → 每天一条 critical。
   * 用户看到的是同一批挂着的告警天天重发，很快就对 critical 脱敏。
   *
   * 新口径：只有出现**上次没有的具体告警**（身份差集非空）才响；去重键不含日期，
   * 同一条告警全生命周期只响一次。告警数变多但都是老面孔（比如某票报价恢复）→ 不响。
   * 传数字的老调用维持原数量比较，仅为兼容。
   */
  if (alerts !== null) {
    if (isList) {
      if (notifyNewHardLines(db, prev.alertKeys ?? "", identities)) fired.push("hard_line");
    } else if (next.alertCount > prev.alertCount) {
      // 传数字的老调用：维持原数量比较，仅为兼容
      if (pushNotification(db, {
        kind: "hard_line", severity: "critical",
        title: `硬线告警 ${next.alertCount} 条`,
        body: HARD_LINE_HINT,
        dedupeKey: `hardline:${day}:${next.alertCount}`,
      })) fired.push("hard_line");
    }
  }

  return fired.length === 0 ? [] : recentNotifications(db, 0, fired.length);
}
