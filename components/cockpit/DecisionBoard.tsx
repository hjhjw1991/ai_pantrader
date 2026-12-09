"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import type { CockpitItem, ItemGroup } from "@/lib/ui/adapters/cockpit";
import { StockChart } from "@/components/StockChart";
import { Hero, HINT_TONE, TONE_TEXT, pctTxt, px } from "@/components/cockpit/Hero";
import { distanceChip } from "@/lib/ui/cockpit-levels";
import { CHART_EVENT, openChart, takePendingChart, type ChartRequest } from "@/components/ChartLink";
import {
  NO_SORT, applyGroupSort, findSortOption, initialDir, rel, sortOptionsFor,
} from "@/lib/ui/cockpit-sort";
import type { SortDir } from "@/lib/ui/sort";

/**
 * 作战台的主体：左边自选列表（持仓 / 候选 / 观察三组，各自成块，默认按离止损 / 离触发价排），右边是选中那只的决策卡或几只的对比表，下面是 K 线。
 *
 * 列表放在决策卡旁边而不是下面：换一只看一眼，眼睛不用上下跑。
 * 决策卡只摆引擎已经给出的结论：大字是结论，价位卡是执行要用的数，技术面提示单独一块、标明参考。
 * 对比表把勾选的几只（最多 4）按同一组行并排，方便在几只候选之间挑一只。
 *
 * 三组各有自己的排序选项（评分、建议仓位只对候选有意义，距止损只对持仓有意义），
 * 定义与派生算式在 `lib/ui/cockpit-sort.ts` —— 决策卡上的价位和这里的排序共用同一条算式。
 * 键盘：↑ / ↓ 换票，c 勾选 / 取消对比，v 在决策卡与对比之间切换，/ 跳到 K 线代码框，? 快捷键表（焦点在输入框里、或抽屉开着时不拦）。
 */

/** 持仓排最前：手里的票出问题是真金白银，候选没买错过了只是少赚 */
const GROUPS: ItemGroup[] = ["持仓", "候选", "观察"];

/** 打开就按风险 / 机会排好：持仓离止损最近的在前，候选 / 观察离触发价最近（或已到价）的在前。可在下拉里改回默认顺序 */
const sameSort = (a?: { key: string; dir: SortDir }, b?: { key: string; dir: SortDir }) =>
  (a?.key ?? null) === (b?.key ?? null) && (a?.dir ?? null) === (b?.dir ?? null);

const DEFAULT_SORTS: Partial<Record<ItemGroup, { key: string; dir: SortDir }>> = {
  持仓: { key: "toStop", dir: "desc" },
  候选: { key: "toTrigger", dir: "desc" },
  观察: { key: "toTrigger", dir: "desc" },
};

function Spark({ xs, up }: { xs: number[]; up: boolean | null }) {
  if (xs.length < 2) return <span className="w-20 h-6 inline-block" />;
  const lo = Math.min(...xs), hi = Math.max(...xs), w = 80, h = 24;
  const pts = xs.map((v, i) => `${(i / (xs.length - 1)) * w},${hi === lo ? h / 2 : h - ((v - lo) / (hi - lo)) * h}`).join(" ");
  return (
    <svg width={w} height={h} className="shrink-0" aria-hidden>
      <polyline points={pts} fill="none" strokeWidth="1.2" className={up === null ? "stroke-ink-3" : up ? "stroke-up" : "stroke-down"} />
    </svg>
  );
}

function WatchRow({ it, active, onPick, cmp, onCmp, cmpFull }: {
  it: CockpitItem; active: boolean; onPick: () => void; cmp: boolean; onCmp: () => void; cmpFull: boolean;
}) {
  const up = it.pct === null ? null : it.pct >= 0;
  const chip = distanceChip(it);
  return (
    <div className={`flex items-center border-b border-line/60 last:border-b-0 ${active ? "bg-panel-2 border-l-2 border-l-info" : "hover:bg-panel-2/60 border-l-2 border-l-transparent"}`}>
    <label className="pl-2 pr-1 self-stretch flex items-center cursor-pointer" title={cmp ? "移出对比" : cmpFull ? "最多对比 4 只" : "加入对比"}>
      <input type="checkbox" checked={cmp} disabled={!cmp && cmpFull} onChange={onCmp} className="accent-info" />
    </label>
    <button type="button" onClick={onPick} className="flex-1 min-w-0 text-left flex items-center gap-2 pr-3 py-2">
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="text-ink truncate">{it.name ?? it.code}</span>
          <span className={`text-[10px] ${TONE_TEXT[it.tone]}`}>{it.action}</span>
        </span>
        <span className="flex items-center gap-2 text-[11px]">
          <span className="num text-ink-3">{it.code}</span>
          {chip ? <span className={`num ${chip.tone}`} title={chip.title}>{chip.text}</span> : null}
        </span>
      </span>
      <Spark xs={it.spark} up={up} />
      <span className="w-16 text-right shrink-0">
        <span className="num block text-ink">{px(it.price)}</span>
        <span className={`num block text-[11px] ${up === null ? "text-ink-3" : up ? "text-up" : "text-down"}`}>
          {it.pct === null ? "—" : `${it.pct >= 0 ? "+" : ""}${it.pct.toFixed(2)}%`}
        </span>
      </span>
    </button>
    </div>
  );
}

/* ------------------------------ 对比视图 ------------------------------ */

type Row = { label: string; cell: (it: CockpitItem) => ReactNode; hint?: string };
const ROWS: Row[] = [
  { label: "动作", cell: it => <span className={`font-medium ${TONE_TEXT[it.tone]}`}>{it.action}</span> },
  { label: "分组", cell: it => <span className="text-ink-2">{it.group}{it.account ? ` · ${it.account}` : ""}</span> },
  { label: "现价", cell: it => <span className="num">{px(it.price)} <span className={it.pct === null ? "text-ink-3" : it.pct >= 0 ? "text-up" : "text-down"}>{it.pct === null ? "" : `${it.pct >= 0 ? "+" : ""}${it.pct.toFixed(2)}%`}</span></span> },
  { label: "触发价", cell: it => <span className="num">{px(it.triggerPx)} <span className="text-ink-3">{pctTxt(rel(it.triggerPx, it.price))}</span></span>, hint: "括号 = 距现价" },
  { label: "止损", cell: it => <span className="num text-down">{px(it.stopPx)} <span className="text-ink-3">{pctTxt(rel(it.stopPx, it.triggerPx ?? it.price))}</span></span>, hint: "括号 = 计划亏损" },
  { label: "目标", cell: it => <span className="num text-up">{px(it.targetPx)} <span className="text-ink-3">{pctTxt(rel(it.targetPx, it.triggerPx ?? it.price))}{it.targetRef && it.targetPx !== null ? " 参考" : ""}</span></span>, hint: "括号 = 空间" },
  { label: "盈亏比", cell: it => <span className={`num ${it.rrRatio === null ? "text-ink-3" : it.rrRatio >= 2 ? "text-up" : it.rrRatio >= 1.5 ? "text-info" : "text-warn"}`}>{it.rrRatio === null ? "—" : it.rrRatio.toFixed(2)}</span> },
  { label: "日 / 周 MACD", cell: it => <span className="text-ink-2">{it.daily ?? "—"} / {it.weekly ?? "—"}</span> },
  { label: "阻力 / 支撑", cell: it => <span className="num text-ink-2">{px(it.resistance)} / {px(it.support)}</span> },
  { label: "建议仓位", cell: it => <span className="num text-ink-2">{it.size === null ? "—" : `${(it.size * 100).toFixed(1)}%`}</span> },
  { label: "技术面（参考）", cell: it => it.hints.length === 0 ? <span className="text-ink-3">—</span>
    : <span className="flex flex-col gap-0.5">{it.hints.map((h, i) => <span key={i} className={`text-[12px] ${HINT_TONE[h.tone].split(" ")[0]}`}>{h.text}</span>)}</span> },
  { label: "理由", cell: it => <span className="text-[12px] text-ink-2 leading-5">{(it.group === "观察" ? it.reasons.join("；") : it.thesis) || "—"}</span> },
];

function Compare({ list, onOpen, onDrop }: { list: CockpitItem[]; onOpen: (k: string) => void; onDrop: (k: string) => void }) {
  if (list.length === 0) {
    return <section className="bg-panel border border-line rounded-sm p-6 text-ink-3">在左边列表里勾选要对比的票（最多 4 只）。</section>;
  }
  return (
    <section className="bg-panel border border-line rounded-sm overflow-x-auto">
      <table className="w-full text-[13px] border-collapse">
        <thead>
          <tr className="border-b border-line bg-panel-2">
            <th className="w-28 px-3 py-2 text-left text-[11px] font-normal text-ink-3">点列头看决策卡</th>
            {list.map(it => (
              <th key={it.key} className="px-3 py-2 text-left font-normal border-l border-line min-w-[11rem]">
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => onOpen(it.key)} className="text-ink hover:text-info text-left">
                    {it.name ?? it.code} <span className="num text-ink-3 text-[11px]">{it.code}</span>
                  </button>
                  <button type="button" onClick={() => onDrop(it.key)} className="ml-auto text-ink-3 hover:text-ink" aria-label="移出对比">×</button>
                </div>
                <div className="mt-1"><Spark xs={it.spark} up={it.pct === null ? null : it.pct >= 0} /></div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ROWS.map(r => (
            <tr key={r.label} className="border-b border-line/60 last:border-0 align-top">
              <td className="px-3 py-2 text-[11px] text-ink-3" title={r.hint}>{r.label}</td>
              {list.map(it => <td key={it.key} className="px-3 py-2 border-l border-line">{r.cell(it)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/**
 * 一组的排序控件：维度下拉 + 升降序开关。
 *
 * ── 为什么这里不是一个 `<table>` 的表头 ──
 *
 * 侧栏只有 300px，一行已经有勾选框、名称、代码、迷你走势、价格五样东西，
 * 再塞一行列头就什么也看不清了。所以这里是下拉选，不是点列头。
 *
 * ── 方向为什么要单独一个按钮 ──
 *
 * 把方向编进选项里（"评分 ↑" / "评分 ↓"）只会让选项数翻倍，而反向一次
 * （看完"最高的"再看"最低的"）明明是最常见的第二步。
 */
function SortPick({
  group, pick, onPick, onFlip,
}: {
  group: ItemGroup;
  pick: { key: string; dir: SortDir } | undefined;
  onPick: (key: string) => void;
  onFlip: () => void;
}) {
  const def = pick ? findSortOption(group, pick.key) : null;
  return (
    <span className="ml-auto flex items-center gap-1 min-w-0">
      <select
        value={pick?.key ?? NO_SORT}
        onChange={(e) => onPick(e.target.value)}
        aria-label={`${group}排序`}
        title={def?.title ?? "选一个维度排序"}
        className="bg-panel border border-line-2 rounded-sm px-1 py-0.5 text-[11px] text-ink-2 max-w-[6.5rem] truncate"
      >
        <option value={NO_SORT}>默认顺序</option>
        {sortOptionsFor(group).map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
      </select>
      <button
        type="button"
        onClick={onFlip}
        disabled={!pick}
        title={pick ? `现在是${pick.dir === "desc" ? "降" : "升"}序，点击反向` : "先选一个排序维度"}
        aria-label={pick ? (pick.dir === "desc" ? "改为升序" : "改为降序") : "切换升降序"}
        className={`w-5 py-0.5 border border-line-2 rounded-sm text-[11px] leading-none ${
          pick ? "text-ink hover:border-info" : "text-ink-3 opacity-50 cursor-default"
        }`}
      >
        {pick?.dir === "asc" ? "↑" : "↓"}
      </button>
    </span>
  );
}

/** 快捷键一览。与 Sidebar / DecisionBoard 里真正监听的键保持一致 —— 改键时两边一起改 */
const KEYS: [string, string][] = [
  ["↑ / ↓", "列表里换上一只 / 下一只"],
  ["c", "当前这只加入 / 移出对比（最多 4 只）"],
  ["v", "决策卡与对比表之间切换"],
  ["/ 或 ⌘K", "键盘精灵：敲代码、名称或拼音首字母跳到它的 K 线；0–5 跳抽屉"],
  ["1 – 5", "打开抽屉：我的股票、影子盘、盘面、复盘与回测、设置"],
  ["0", "关掉抽屉，回作战台"],
  ["r", "立即刷新页面数据"],
  ["[", "收起 / 展开侧边栏"],
  ["Esc", "收起展开的明细、关掉这张表"],
];

function KeyHelp({ onClose }: { onClose: () => void }) {
  return (
    <section className="bg-panel border border-line rounded-sm p-3">
      <div className="flex items-baseline mb-2">
        <h2 className="text-ink text-[13px] font-medium">快捷键</h2>
        <span className="ml-2 text-[11px] text-ink-3">焦点在输入框里时不生效</span>
        <button type="button" onClick={onClose} className="ml-auto text-ink-3 hover:text-ink" aria-label="关闭快捷键表">×</button>
      </div>
      <dl className="grid grid-cols-[5rem_1fr] md:grid-cols-[5rem_1fr_5rem_1fr] gap-x-3 gap-y-1 text-[12px]">
        {KEYS.map(([k, d]) => (
          <div key={k} className="contents">
            <dt><kbd className="num text-ink border border-line-2 rounded-sm px-1.5 bg-panel-2">{k}</kbd></dt>
            <dd className="text-ink-2">{d}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

const GROUP_STYLE: Record<ItemGroup, { title: string; bar: string; empty: string }> = {
  候选: { title: "今日候选", bar: "bg-up", empty: "今日无买入候选" },
  持仓: { title: "持仓", bar: "bg-info", empty: "没有持仓" },
  观察: { title: "观察池", bar: "bg-warn", empty: "观察池是空的" },
};

export function DecisionBoard({ items, emptyNote }: { items: CockpitItem[]; emptyNote: string }) {
  const [sel, setSel] = useState<string | null>(null);
  const [view, setView] = useState<"card" | "compare">("card");
  const [help, setHelp] = useState(false);
  const [cmp, setCmp] = useState<string[]>([]);
  const [sorts, setSorts] = useState<Partial<Record<ItemGroup, { key: string; dir: SortDir }>>>(DEFAULT_SORTS);

  const cmpList = useMemo(() => cmp.map(k => items.find(i => i.key === k)).filter((x): x is CockpitItem => x !== undefined), [cmp, items]);
  const toggleCmp = (k: string) => setCmp(c => (c.includes(k) ? c.filter(x => x !== k) : c.length >= 4 ? c : [...c, k]));

  /**
   * 三组各自排序后的结果，以及它们的拼接 —— 「视觉顺序」。
   *
   * ── 为什么要注意这个顺序 ──
   *
   * ↑ / ↓ 换票以前直接在 props 传来的 items 上走 index。一旦各组有了排序，
   * 屏幕上的顺序就不再等于 props 的顺序 —— 按评分排完再按 ↓，光标会突然跳到列表另一头。
   * 所以键盘走 `ordered`（= 三组排序后首尾相接），`items` 只作为数据源。
   *
   * ── 为什么价格刷新后不用重新点排序 ──
   *
   * 这个组件是 client component：`router.refresh()` 只替换服务端渲染的那部分，
   * 这里的 state（选中哪个维度、什么方向）是保留的，而新的价格随着 props 一起进来，
   * useMemo 的依赖 `items` 变了就重排一遍。所以"排序结果在每次价格更新后更新"
   * 不需要写任何同步代码 —— 只是别把排序结果缓存到 items 之外的地方。
   */
  const sorted = useMemo(() => {
    const m = {} as Record<ItemGroup, CockpitItem[]>;
    for (const g of GROUPS) {
      const list = items.filter(i => i.group === g);
      const pick = sorts[g];
      m[g] = applyGroupSort(list, pick ? findSortOption(g, pick.key) : null, pick?.dir ?? "desc");
    }
    return m;
  }, [items, sorts]);
  const ordered = useMemo(() => GROUPS.flatMap(g => sorted[g]), [sorted]);
  // 没点过就选屏幕上第一只（持仓里离止损最近的那只），而不是引擎输出的第一只
  const cur = useMemo(() => items.find(i => i.key === sel) ?? ordered[0] ?? null, [items, sel, ordered]);

  const pickSort = (g: ItemGroup, key: string) => setSorts(prev => {
    if (key === NO_SORT) {
      const { [g]: _drop, ...rest } = prev;
      return rest;
    }
    return { ...prev, [g]: { key, dir: initialDir(g, key, items.filter(i => i.group === g)) } };
  });
  const flipDir = (g: ItemGroup) => setSorts(prev => {
    const p = prev[g];
    return p ? { ...prev, [g]: { key: p.key, dir: p.dir === "asc" ? "desc" : "asc" } } : prev;
  });

  // 首屏把"屏幕上第一只"钉成选中：不钉的话新价一来重排，选中会自己跳到另一只
  useEffect(() => {
    if (sel === null && ordered[0]) setSel(ordered[0].key);
  }, [sel, ordered]);

  // 选中哪只，K 线就换成哪只并带上计划价位
  useEffect(() => {
    if (cur) openChart({ code: cur.code, levels: { trigger: cur.triggerPx, stop: cur.stopPx, target: cur.targetPx } });
  }, [cur?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  // 别处（键盘精灵、"看图"按钮）换了票：这只在列表里的话顺带选中它，决策卡跟着换
  useEffect(() => {
    const on = (e: Event) => {
      const code = (e as CustomEvent<ChartRequest>).detail?.code;
      // 同一只票可能同时在持仓和候选里：当前选中的已经是它就别动，免得点候选那行被拽回持仓行
      setSel(prev => {
        if (items.find(i => i.key === prev)?.code === code) return prev;
        return items.find(i => i.code === code)?.key ?? prev;
      });
    };
    window.addEventListener(CHART_EVENT, on);
    return () => window.removeEventListener(CHART_EVENT, on);
  }, [items]);

  // 从抽屉里用键盘精灵换的票：作战台若是刚重新挂上的，事件已经错过了，这里补一次。
  // 必须排在上面两个 effect 之后：先让"选中第一只"的那次换票发出去，再用这张覆盖它
  useEffect(() => {
    const p = takePendingChart();
    if (p) openChart(p);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (document.querySelector("[role=dialog]")) return;   // 抽屉开着时不抢它的按键
      if (e.key === "?") { setHelp(h => !h); return; }
      if (e.key === "Escape") { setHelp(false); return; }
      if (e.key === "c" && cur) { toggleCmp(cur.key); return; }
      if (e.key === "v") { setView(v => (v === "card" ? "compare" : "card")); return; }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const i = ordered.findIndex(x => x.key === cur?.key);
      const j = e.key === "ArrowDown" ? Math.min(ordered.length - 1, i + 1) : Math.max(0, i - 1);
      if (ordered[j]) { e.preventDefault(); setSel(ordered[j].key); setView("card"); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ordered, cur?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  const tab = (v: "card" | "compare", label: string) => (
    <button type="button" onClick={() => setView(v)}
      className={`px-3 py-1.5 text-[13px] -mb-px border-b-2 ${view === v ? "border-info text-ink" : "border-transparent text-ink-2 hover:text-ink"}`}>{label}</button>
  );

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[300px_minmax(0,1fr)] gap-3 items-start">
      {/* 左：自选列表。放在决策卡旁边而不是下面 —— 换一只看一眼，眼睛不用上下跑 */}
      <aside className="flex flex-col gap-2 lg:sticky lg:top-0">
        <div className="flex items-baseline gap-2 px-1">
          <span className="text-warn">★</span>
          <span className="text-ink font-medium">自选</span>
          <span className="text-[11px] text-ink-3" title="默认按离止损 / 离触发价排，新价进来自动重排">{items.length} 只 · ↑↓ 切换 · c 勾对比</span>
          <Link href="/positions" scroll={false} className="ml-auto text-[11px] text-info shrink-0">管理 →</Link>
        </div>
        {/*
         * 有组在排序时才出现的说明。下拉控件只有 6.5rem 宽，说不清"这个排序会不会自己更新"，
         * 而这件事不说清楚，用户只能靠盯着看才知道 —— 所以单独占一行。
         */}
        {GROUPS.some(g => !sameSort(sorts[g], DEFAULT_SORTS[g]) && items.filter(i => i.group === g).length > 1) ? (
          <p className="px-1 -mt-1 text-[10px] leading-4 text-ink-3">
            {GROUPS.filter(g => !sameSort(sorts[g], DEFAULT_SORTS[g]) && items.filter(i => i.group === g).length > 1).map(g => {
              if (!sorts[g]) return `${GROUP_STYLE[g].title}：引擎原顺序`;
              const p = sorts[g];
              const o = findSortOption(g, p.key);
              return `${GROUP_STYLE[g].title}：${o?.label ?? p.key} ${p.dir === "desc" ? "降" : "升"}序`;
            }).join(" · ")}
            <span> · 有新高价进来会自动按新价重排</span>
          </p>
        ) : null}
        {GROUPS.map(g => {
          const raw = items.filter(i => i.group === g);
          const list = sorted[g];
          const st = GROUP_STYLE[g];
          const pick = sorts[g];
          return (
            <section key={g} className="bg-panel border border-line rounded-sm overflow-hidden">
              <header className="flex items-center gap-2 px-3 py-1.5 bg-panel-2 border-b border-line">
                <span className={`w-1 h-3.5 rounded-sm shrink-0 ${st.bar}`} />
                <span className="text-[12px] text-ink shrink-0">{st.title}</span>
                <span className="num text-[11px] text-ink-2 bg-panel rounded-sm px-1.5 shrink-0">{raw.length}</span>
                {/* 只有一两行的组不摆排序控件：排了也是白费一次点击 */}
                {raw.length > 1 ? (
                  <SortPick group={g} pick={pick} onPick={k => pickSort(g, k)} onFlip={() => flipDir(g)} />
                ) : null}
              </header>
              {list.length === 0 ? <div className="px-3 py-2 text-[11px] text-ink-3">{st.empty}</div>
                : list.map(it => (
                  <WatchRow key={it.key} it={it} active={view === "card" && cur?.key === it.key}
                    onPick={() => { setSel(it.key); setView("card"); }}
                    cmp={cmp.includes(it.key)} cmpFull={cmp.length >= 4} onCmp={() => toggleCmp(it.key)} />
                ))}
            </section>
          );
        })}
      </aside>

      {/* 右：决策卡 / 对比 + K 线 */}
      <div className="flex flex-col gap-3 min-w-0">
        <div className="flex items-end gap-1 border-b border-line">
          {tab("card", cur ? `决策卡 · ${cur.name ?? cur.code}` : "决策卡")}
          {tab("compare", `对比${cmpList.length > 0 ? ` (${cmpList.length})` : ""}`)}
          {cmpList.length > 0 ? (
            <button type="button" onClick={() => setCmp([])} className="ml-auto mb-1 text-[11px] text-ink-3 hover:text-ink">清空对比</button>
          ) : null}
          <button type="button" onClick={() => setHelp(h => !h)} aria-expanded={help}
            className={`${cmpList.length > 0 ? "" : "ml-auto"} mb-1 text-[11px] text-ink-3 hover:text-ink border border-line-2 rounded-sm px-1.5`}
            title="快捷键（?）">快捷键 ?</button>
        </div>
        {help ? <KeyHelp onClose={() => setHelp(false)} /> : null}
        {view === "compare" ? <Compare list={cmpList} onOpen={k => { setSel(k); setView("card"); }} onDrop={k => toggleCmp(k)} />
          : cur ? <Hero it={cur} cmp={cmp.includes(cur.key)} cmpFull={cmp.length >= 4} onCmp={() => toggleCmp(cur.key)} /> : (
            <section className="bg-panel border border-line rounded-sm p-6 text-ink-3">{emptyNote}</section>
          )}
        <section id="chart" className="bg-panel border border-line rounded-sm p-3 min-w-0">
          <StockChart initialCode={cur?.code} initialLevels={cur ? { trigger: cur.triggerPx, stop: cur.stopPx, target: cur.targetPx } : undefined} />
        </section>
      </div>
    </div>
  );
}
