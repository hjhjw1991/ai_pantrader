"use client";

import Link from "next/link";
import type { CockpitItem } from "@/lib/ui/adapters/cockpit";
import { rel } from "@/lib/ui/cockpit-sort";
import { fillHref } from "@/lib/ui/fill-prefill";
import { ladderPos } from "@/lib/ui/cockpit-levels";

/**
 * 决策卡：选中那只的结论 + 执行要用的价位。
 *
 * 价位用一条「价位梯」画：止损、触发价、现价、目标按真实比例落在同一条刻度上。
 * 以前是四张并排的价位卡，数都在，但"现价离止损还有多远、离买点还有多远"得自己心算；
 * 画在一条线上一眼就看出来。数值和百分比照旧写在刻度下面，不靠图形猜数。
 *
 * 操作按钮放进卡头（回填成交、加入对比），不再沉在卡底。
 * 技术面提示与 MACD / 支撑阻力等依据收进「依据」，默认收起 —— 它们是参考，不是结论。
 */

export const TONE_TEXT: Record<CockpitItem["tone"], string> = {
  buy: "text-up", sell: "text-down", hold: "text-info", wait: "text-warn", no: "text-ink-3",
};
const TONE_BG: Record<CockpitItem["tone"], string> = {
  buy: "bg-up", sell: "bg-down", hold: "bg-info", wait: "bg-warn", no: "bg-line-2",
};
export const HINT_TONE: Record<string, string> = { 正面: "text-up border-up/40", 负面: "text-down border-down/40", 中性: "text-ink-2 border-line-2" };

export const px = (x: number | null | undefined) => (typeof x === "number" && Number.isFinite(x) ? x.toFixed(2) : "—");
export const pctTxt = (x: number | null) => (x === null ? "" : `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`);

export function nextStep(it: CockpitItem): string {
  if (it.group === "候选") {
    return it.triggerPx === null ? "引擎没给触发价，先别动。"
      : `价格回落到 ${px(it.triggerPx)} 及以下再挂限价买入${it.stopPx !== null ? `，止损 ${px(it.stopPx)}` : "（该账户没配止损，自己定好再买）"}；成交后回来在「我的股票」里回填。`;
  }
  if (it.group === "持仓") {
    if (it.tone === "sell") return `纪律要求${it.action}：按纪律执行，执行后回填成交。`;
    return `纪律：${it.action}${it.stopPx !== null ? `，收盘跌破 ${px(it.stopPx)} 离场` : ""}。技术面倾向「${it.lean ?? "—"}」只作参考。`;
  }
  if (it.tone === "buy") return `到价 ${px(it.triggerPx)} 可买${it.stopPx !== null ? `，止损 ${px(it.stopPx)}` : ""}。`;
  return "今天不买，理由见上。";
}

/* ------------------------------ 价位梯 ------------------------------ */

interface Mark { key: string; label: string; value: number; sub?: string; tone: string; tick: string }

function Ladder({ it }: { it: CockpitItem }) {
  const base = it.triggerPx ?? it.price;
  const marks: Mark[] = [];
  if (it.stopPx !== null) marks.push({ key: "stop", label: "止损", value: it.stopPx, sub: it.group === "持仓" ? `距现价 ${pctTxt(rel(it.stopPx, it.price))}` : `亏 ${pctTxt(rel(it.stopPx, base))}`, tone: "text-down", tick: "bg-down" });
  if (it.triggerPx !== null) marks.push({ key: "trig", label: it.group === "持仓" ? "参考价" : "触发价", value: it.triggerPx, sub: it.group === "持仓" ? undefined : `距现价 ${pctTxt(rel(it.triggerPx, it.price))}`, tone: "text-ink", tick: "bg-ink-2" });
  if (it.targetPx !== null) marks.push({ key: "tgt", label: it.targetRef ? "目标(参考)" : "目标", value: it.targetPx, sub: `空间 ${pctTxt(rel(it.targetPx, base))}`, tone: "text-up", tick: "bg-up" });
  const all = [...marks.map(m => m.value), ...(it.price !== null ? [it.price] : [])];
  if (all.length === 0) return <p className="text-[12px] text-ink-3">引擎没给价位。</p>;
  const pos = ladderPos(all);
  const sorted = [...marks].sort((a, b) => a.value - b.value);
  const at = (m: Mark | undefined) => (m ? pos(m.value) : null);
  const stopX = at(marks.find(m => m.key === "stop"));
  const entryX = it.triggerPx !== null ? pos(it.triggerPx) : it.price !== null ? pos(it.price) : null;
  const tgtX = at(marks.find(m => m.key === "tgt"));
  const up = it.pct === null ? null : it.pct >= 0;

  return (
    <div className="relative h-[84px] select-none" role="img"
      aria-label={`价位梯：${marks.map(m => `${m.label} ${px(m.value)}`).join("，")}${it.price !== null ? `，现价 ${px(it.price)}` : ""}`}>
      {/* 现价标签在线上方 */}
      {it.price !== null ? (
        <div className="absolute top-0 -translate-x-1/2 text-center whitespace-nowrap" style={{ left: `${pos(it.price)}%` }}>
          <span className={`num text-[15px] font-medium ${up === null ? "text-ink" : up ? "text-up" : "text-down"}`}>{px(it.price)}</span>
          <span className={`num text-[11px] ml-1 ${up === null ? "text-ink-3" : up ? "text-up" : "text-down"}`}>{it.pct === null ? "" : `${it.pct >= 0 ? "+" : ""}${it.pct.toFixed(2)}%`}</span>
        </div>
      ) : null}
      {/* 轨道：止损→入场 = 风险段，入场→目标 = 空间段 */}
      <div className="absolute left-0 right-0 top-[30px] h-1.5 bg-panel-2 rounded-sm" />
      {stopX !== null && entryX !== null ? (
        <div className="absolute top-[30px] h-1.5 bg-down/35" style={{ left: `${Math.min(stopX, entryX)}%`, width: `${Math.abs(entryX - stopX)}%` }} />
      ) : null}
      {tgtX !== null && entryX !== null ? (
        <div className="absolute top-[30px] h-1.5 bg-up/35" style={{ left: `${Math.min(tgtX, entryX)}%`, width: `${Math.abs(tgtX - entryX)}%` }} />
      ) : null}
      {sorted.map(m => (
        <div key={m.key} className={`absolute top-[26px] w-0.5 h-3.5 -translate-x-1/2 ${m.tick}`} style={{ left: `${pos(m.value)}%` }} />
      ))}
      {it.price !== null ? (
        <div className="absolute top-[25px] w-4 h-4 -translate-x-1/2 rounded-full bg-ink border-2 border-panel" style={{ left: `${pos(it.price)}%` }} />
      ) : null}
      {/* 价位标签在线下方；最左的靠左对齐、最右的靠右对齐，中间居中 */}
      {sorted.map((m, i) => {
        const x = pos(m.value);
        const align = i === 0 && x < 20 ? "" : i === sorted.length - 1 && x > 80 ? "-translate-x-full text-right" : "-translate-x-1/2 text-center";
        return (
          <div key={m.key} className={`absolute top-[44px] whitespace-nowrap ${align}`} style={{ left: `${x}%` }}>
            <div className="text-[11px] text-ink-3">{m.label} <span className={`num text-[13px] ${m.tone}`}>{px(m.value)}</span></div>
            {m.sub ? <div className="num text-[11px] text-ink-3">{m.sub}</div> : null}
          </div>
        );
      })}
    </div>
  );
}

/* ------------------------------ 决策卡 ------------------------------ */

export function Hero({ it, cmp, cmpFull, onCmp }: { it: CockpitItem; cmp: boolean; cmpFull: boolean; onCmp: () => void }) {
  const why = it.group === "观察" ? it.reasons.join("；") : it.thesis;
  const rrTone = it.rrRatio === null ? "text-ink-3" : it.rrRatio >= 2 ? "text-up" : it.rrRatio >= 1.5 ? "text-info" : "text-warn";
  return (
    <section className="bg-panel border border-line rounded-sm overflow-hidden">
      <div className={`h-1 ${TONE_BG[it.tone]}`} />
      <div className="px-4 pt-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className={`text-3xl font-semibold tracking-wide ${TONE_TEXT[it.tone]}`}>{it.action}</span>
        <span className="text-lg text-ink">{it.name ?? "—"}</span>
        <span className="num text-ink-2">{it.code}</span>
        <span className="text-[11px] border border-line-2 rounded-sm px-1 text-ink-2">{it.group}</span>
        {it.account ? <span className="text-[11px] text-ink-3">账户 {it.account}</span> : null}
        <span className="ml-auto flex items-center gap-2 self-center">
          <button type="button" onClick={onCmp} disabled={!cmp && cmpFull}
            title={cmp ? "移出对比（c）" : cmpFull ? "最多对比 4 只" : "加入对比（c）"}
            className={`text-[12px] border rounded-sm px-2 py-0.5 ${cmp ? "border-info text-info" : "border-line-2 text-ink-2 hover:text-ink disabled:opacity-40"}`}>
            {cmp ? "已在对比" : "加入对比"}
          </button>
          <Link href={fillHref(it)} scroll={false} title="带上代码、方向、账户、止损；成交价与数量自己填" className="text-[12px] border border-info/60 bg-info/10 rounded-sm px-2 py-0.5 text-info hover:bg-info/20">回填成交</Link>
        </span>
      </div>
      <p className="px-4 mt-1 text-[13px] leading-6 text-ink-2 line-clamp-2" title={why}>{why || "—"}</p>

      <div className="px-4 pt-2 pb-1 flex items-center gap-5">
        <div className="flex-1 min-w-0"><Ladder it={it} /></div>
        <div className="shrink-0 text-center w-16" title="目标空间与计划亏损之比；低于 1.5 标黄">
          <div className={`num text-2xl font-medium ${rrTone}`}>{it.rrRatio === null ? "—" : it.rrRatio.toFixed(2)}</div>
          <div className="text-[11px] text-ink-3">盈亏比</div>
        </div>
      </div>

      <div className="px-4 py-2.5 border-t border-line border-l-2 border-l-info bg-info/5 flex items-center gap-3">
        <span className="text-info text-[12px] font-medium shrink-0">下一步</span>
        <span className="text-[13px] text-ink">{nextStep(it)}</span>
      </div>

      <details className="border-t border-line group">
        <summary className="px-4 py-1.5 cursor-pointer text-[11px] text-ink-3 hover:text-ink-2">
          依据
          <span className="ml-2">技术面 {it.hints.length} 条</span>
          <span className="ml-2">日 / 周 MACD {it.daily ?? "—"} / {it.weekly ?? "—"}</span>
          {it.size !== null ? <span className="ml-2">建议仓位 <span className="num">{(it.size * 100).toFixed(1)}%</span></span> : null}
          {it.score !== null ? <span className="ml-2">评分 <span className="num">{it.score.toFixed(2)}</span></span> : null}
          {it.lowConf.length > 0 ? <span className="ml-2 text-warn">低置信 {it.lowConf.length}</span> : null}
        </summary>
        <div className="px-4 pb-3 flex flex-col gap-2">
          {it.hints.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              <span className="text-[11px] text-ink-3 mr-1 self-center">技术面（参考）</span>
              {it.hints.map((h, i) => <span key={i} className={`text-[12px] border rounded-sm px-1.5 py-0.5 ${HINT_TONE[h.tone]}`}>{h.text}</span>)}
            </div>
          ) : null}
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-ink-3">
            {it.lean ? <span>技术面倾向 <span className="text-ink-2">{it.lean}</span></span> : null}
            <span>阻力 / 支撑 <span className="num text-ink-2">{px(it.resistance)} / {px(it.support)}</span></span>
            {it.mainline ? <span>主线 <span className="text-ink-2">{it.mainline}</span></span> : null}
            {it.filters.length > 0 ? <span>过筛 <span className="text-ink-2">{it.filters.join(" / ")}</span></span> : null}
            {it.lowConf.length > 0 ? <span>低置信 <span className="text-warn">{it.lowConf.join(" ")}</span></span> : null}
          </div>
        </div>
      </details>
    </section>
  );
}
