import Link from "next/link";
import type { ReactNode } from "react";
import { EmptyState, NoDatabase } from "@/components/EmptyState";
import { CycleStageLight } from "@/components/CycleStage";
import { ShadowSummary } from "@/components/ShadowPanel";
import { FactorTable } from "@/components/SignalCardView";
import { DecisionBoard } from "@/components/cockpit/DecisionBoard";
import { EnvStrip, type EnvSeg } from "@/components/cockpit/EnvStrip";
import { readDb, dbUnavailable } from "@/lib/ui/db";
import { fmtTs, gearClass } from "@/lib/ui/format";
import { unavailable, ztStats } from "@/lib/ui/derive";
import { todaySignalCard } from "@/lib/ui/adapters/engines";
import { readStrategyConfig } from "@/lib/ui/adapters/strategy";
import { cycleStage, pricingRefs, shadowOverview } from "@/lib/ui/adapters/overview";
import { cockpitItems } from "@/lib/ui/adapters/cockpit";
import { latestZtDate, ztPool } from "@/lib/ui/queries";
import { shanghaiTs } from "@/lib/ui/time";
import { intradayMood } from "@/lib/sentiment/intraday";
import { MoodBar } from "@/components/MoodBar";

/**
 * 作战台 —— 系统唯一的主页：
 *   顶部一行：盘面环境 —— 档位与目标仓位、周期阶段、涨停温度、影子盘待批、信号卡警告；明细点开在条下展开
 *   主体：左边自选列表（今日候选 / 持仓 / 观察池），右边选中那只的决策卡或几只的对比表，下面 K 线
 * 其余功能都是右侧抽屉（lib/ui/drawers.ts），从左侧导航打开。
 *
 * 本页不做任何决策计算：档位、候选、建议全部来自策略引擎。
 */

const STAGE_TONE: Record<string, string> = { 冰点: "text-info", 启动: "text-up", 发酵: "text-up", 高潮: "text-warn", 退潮: "text-down" };

/** 环境条上一格的小标签 + 值 */
function Lbl({ children }: { children: ReactNode }) {
  return <span className="text-[11px] text-ink-3">{children}</span>;
}

export default function CockpitView() {
  const db = readDb();
  if (!db) return <NoDatabase why={dbUnavailable()} />;

  const now = new Date();
  const cfg = readStrategyConfig();
  // asOf 显式传入：因子层禁用 Date.now，同一次渲染里所有因子必须看到同一个"现在"
  const asOf = shanghaiTs(now);
  const card = cfg.available
    ? todaySignalCard(db, asOf, cfg.config, { advice: true })
    : unavailable(`策略配置不可用：${cfg.reason}`, cfg.needs);
  const stage = cfg.available ? cycleStage(db, asOf, cfg.config) : null;
  const timerInUse = cfg.available && cfg.config.槽位?.择时器?.用 === "五段状态机";
  const pricing = cfg.available && card.available ? pricingRefs(db, asOf, cfg.config, card.card.candidates) : undefined;
  const shadow = shadowOverview(db);
  const items = card.available ? cockpitItems(db, card.card, pricing) : [];
  const ztDate = latestZtDate(db);
  const zt = ztStats(ztDate ? ztPool(db, ztDate) : []);

  const env = card.available ? card.card.env : null;
  const warns = card.available ? card.card.warnings : [];

  /**
   * 盘中情绪。与上面那张「情绪阶段」卡片刻意并列放在一起 ——
   * 两者口径不同（日线 vs 快照）、结论也可以不同，摆在一起才看得出差异，
   * 而不是让人以为其中一个是对的。
   */
  const mood = db === null ? null : (() => {
    try { return intradayMood(db, asOf); } catch { return null; }
  })();

  const pending = shadow.available ? shadow.status?.pending ?? null : null;
  const hasGap = warns.some(w => w.includes("缺口"));

  const segs: EnvSeg[] = [
    {
      id: "gear",
      title: env ? env.reasons.join("；") : undefined,
      summary: env === null ? <span className="text-ink-3 text-[12px]">档位不可用</span> : (
        <>
          <Lbl>档位</Lbl>
          <span className={`text-lg font-semibold leading-none ${gearClass(env.gear)}`}>{env.gear}</span>
          <span className="text-[12px] text-ink-2">仓位 <span className="num text-ink">{(env.targetPosition * 100).toFixed(0)}%</span></span>
          {env.gear === "防守" ? <span className="text-down text-[11px]">0 仓，不是轻仓</span> : null}
          <span className="text-[11px] text-ink-3 max-w-[16rem] truncate">{env.reasons[0] ?? ""}</span>
          {env.lowConfidenceFactors.length > 0 ? <span className="text-[11px] text-warn">低置信 {env.lowConfidenceFactors.length}</span> : null}
        </>
      ),
      panel: env === null ? <EmptyState u={card as any} compact /> : (
        <div className="flex flex-col gap-1.5">
          <ul className="text-[12px] text-ink-2 leading-5 list-disc pl-4">{env.reasons.map((r, k) => <li key={k}>{r}</li>)}</ul>
          {env.lowConfidenceFactors.length > 0 ? <p className="text-[11px] text-warn">低置信：{env.lowConfidenceFactors.join(" ")}（情绪类因子由日线代理重建）</p> : null}
          <FactorTable factors={env.factors} />
        </div>
      ),
    },
    {
      id: "stage",
      summary: stage === null || !stage.available ? <><Lbl>阶段</Lbl><span className="text-[12px] text-ink-3">不可用</span></> : (
        <>
          <Lbl>阶段</Lbl>
          <span className={`text-[13px] font-medium ${STAGE_TONE[stage.stage ?? ""] ?? "text-ink-3"}`}>{stage.stage ?? stage.label}</span>
          {stage.stage ? <span className="text-[11px] text-ink-3">第 <span className="num text-ink-2">{stage.days ?? "—"}</span> 天</span> : null}
        </>
      ),
      panel: stage === null ? <EmptyState u={cfg as any} compact /> : !stage.available ? <EmptyState u={stage} compact /> : (
        <div className="flex flex-col gap-2">
          <p className="text-[11px] text-ink-3">按 {stage.date} 收盘 · 热度 <span className="num text-ink-2">{stage.heat?.toFixed(2) ?? "—"}</span>{timerInUse ? "" : " · 正式策略目前不按阶段定档"}</p>
          <CycleStageLight s={stage} timerInUse={timerInUse} />
        </div>
      ),
    },
    {
      id: "zt",
      summary: (
        <>
          <Lbl>涨停</Lbl><span className="num text-[13px] text-up">{zt.count}</span>
          <Lbl>最高板</Lbl><span className="num text-[13px] text-up">{zt.maxLbc}</span>
          <Lbl>炸板</Lbl><span className="num text-[13px] text-down">{zt.openTimesTotal}</span>
        </>
      ),
      title: ztDate ? `涨停池 ${ztDate}` : "没有涨停池数据",
      panel: (
        <p className="text-[12px] text-ink-2">
          {ztDate ?? "无数据"} · 涨停 {zt.count} · 最高板 {zt.maxLbc} · 连板 {zt.ladder.length} 只 · 炸板 {zt.openTimesTotal} 次。
          <Link href="/market" scroll={false} className="ml-2 text-info">打开盘面（3）</Link>
        </p>
      ),
    },
    {
      id: "shadow",
      alert: pending ? "warn" : undefined,
      summary: (
        <>
          <Lbl>影子盘</Lbl>
          {!shadow.available ? <span className="text-[12px] text-ink-3">不可用</span>
            : pending ? <span className="text-[12px] text-warn">待批 #{pending.id}</span>
            : <span className="text-[12px] text-ink-2">无待批</span>}
        </>
      ),
      panel: !shadow.available ? <EmptyState u={shadow} compact /> : (
        <div className="flex flex-col gap-2">
          <ShadowSummary v={shadow} />
          <Link href="/shadow" scroll={false} className="text-[11px] text-info">打开影子盘（2）</Link>
        </div>
      ),
    },
  ];
  if (warns.length > 0) {
    segs.push({
      id: "warn",
      alert: hasGap ? "danger" : "warn",
      summary: <span className={`text-[12px] ${hasGap ? "text-danger" : "text-warn"}`}>警告 {warns.length}{hasGap ? " · 含数据缺口" : ""}</span>,
      panel: <ul className="list-disc pl-4 text-[12px] text-ink-2 leading-5">{warns.map((w, k) => <li key={k}>{w}</li>)}</ul>,
    });
  }

  return (
    <div className="flex flex-col gap-3">
      {/* ── 顶部：盘面环境压成一行，明细点开在条下展开 ── */}
      <EnvStrip segs={segs} right={cfg.available
        ? <Link href="/settings" scroll={false} className="text-info" title="当前策略配置">{cfg.config.名称 ?? cfg.config.id}@{cfg.config.version}</Link>
        : null} />

      <MoodBar mood={mood} />

      {/* ── 主体：自选列表 | 决策卡 / 对比 + K 线 ── */}
      {!card.available ? <EmptyState u={card} /> : (
        <DecisionBoard
          items={items}
          emptyNote={`引擎已跑（${card.card.phase} · ${fmtTs(card.asOf)}），今天没有候选、持仓或观察中的票。档位为防守或全部被过滤器否决时这是正常结果。`}
        />
      )}
      <p className="text-ink-3 text-[11px]">
        执行是手工的：本界面只出信号，下单在券商 App 里手敲，回来回填成交。本页不构成投资建议；价格来自免费非官方接口，非交易级。
        {card.available ? ` 信号 asOf ${fmtTs(card.asOf)}。` : ""}
      </p>
    </div>
  );
}
