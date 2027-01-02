"use client";

import { useEffect, useRef, useState } from "react";
import {
  CandlestickSeries, HistogramSeries, LineSeries, LineStyle, createChart, createSeriesMarkers,
  type IChartApi, type IPriceLine, type ISeriesApi, type SeriesMarker, type Time, type UTCTimestamp,
} from "lightweight-charts";
import type { ChartData } from "@/lib/ui/adapters/chart";
import { CHART_EVENT, type ChartRequest } from "@/components/ChartLink";
import type { BuyPointsPayload } from "@/lib/ui/adapters/buy-points";
import type { BuyPoint } from "@/lib/signals/buy-points";
import type { ChaogeSignal } from "@/lib/signals/chaoge";

/**
 * 个股 K 线：前复权日线 + MA20 + 成交量，下方日线 MACD。
 *
 * 图上的标注全部来自因子层（结构位、M 顶 W 底、MACD 交叉），不在前端另算信号 ——
 * 图上随手画的箭头会被当成系统给的信号，所以只画引擎也看得到的东西。
 * 计划价位（触发 / 止损 / 目标 / 成本）由调用方传进来：从候选或持仓点过来时才有。
 *
 * 红涨绿跌（中国惯例）。
 */

export interface PlanLevels { trigger?: number | null; stop?: number | null; target?: number | null; cost?: number | null }

const C = {
  up: "#f45b5b", down: "#3fb27f", warn: "#e0b341", info: "#4aa8d8", ink2: "#97a3b6", ink3: "#5d6778",
  bg: "#10141b", grid: "#1b2230", border: "#232b38", violet: "#b18cf0",
};
const toTime = (d: string) => (Date.parse(`${d}T00:00:00Z`) / 1000) as UTCTimestamp;

type Layer = "交叉" | "周线" | "结构位" | "形态" | "计划" | "买点" | "超哥";
const LAYERS: Layer[] = ["交叉", "周线", "结构位", "形态", "计划", "买点", "超哥"];

/** 超哥其他视频的信号：看多画 K 线下方向上箭头，出货警示画上方向下箭头，大盘状态画方块 */
function chaogeMarker(s: ChaogeSignal): SeriesMarker<Time> {
  const t = toTime(s.date);
  if (s.side === "卖") return { time: t, position: "aboveBar", color: C.down, shape: "arrowDown", text: s.kind };
  if (s.side === "市") return { time: t, position: "aboveBar", color: C.ink2, shape: "square", text: "震荡" };
  if (s.scope === "大盘") return { time: t, position: "belowBar", color: C.warn, shape: "circle", text: s.kind === "冰点" ? `冰${s.n}` : s.kind };
  return { time: t, position: "belowBar", color: C.violet, shape: "arrowUp", text: s.kind };
}

const cgLine = (s: ChaogeSignal) => `${s.date} ${s.scope}${s.kind}${s.kind === "冰点" ? ` 第${s.n}天` : ""}：${s.note}`;

/** 买点标记的样式：左侧（恐慌 / 共振 / 止跌）在 K 线下方画圆点，右侧确认画向上箭头 */
function buyMarker(p: BuyPoint): SeriesMarker<Time> {
  const t = toTime(p.date);
  if (p.kind === "确认") {
    const txt = p.state === "成立" ? "确认" : p.state === "待次日确认" ? "确认?" : "确认✗";
    return { time: t, position: "belowBar", color: p.state === "量未持续" ? C.ink3 : C.up, shape: "arrowUp", text: txt };
  }
  // 标签越短越好：相邻几天的标记会挤在一起。大盘信号带"盘"字，个股的不带
  const txt = p.scope === "大盘" ? `盘${p.kind}` : p.kind;
  return { time: t, position: "belowBar", color: p.kind === "恐慌" ? C.warn : C.info, shape: "circle", text: txt };
}

function bpLine(p: BuyPoint): string {
  const k = p.kind === "确认" ? `确认买点（${p.state}）` : `${p.scope}${p.kind}`;
  return `${p.date} ${k}：${p.note}`;
}

export function StockChart({ initialCode, initialLevels }: { initialCode?: string; initialLevels?: PlanLevels }) {
  const [input, setInput] = useState(initialCode ?? "");
  const [code, setCode] = useState(initialCode ?? "");
  const [levels, setLevels] = useState<PlanLevels | undefined>(initialLevels);

  // 页面里任意"看图"按钮都通过这个事件换票，不跳页、不重算整页
  useEffect(() => {
    const on = (e: Event) => {
      const r = (e as CustomEvent<ChartRequest>).detail;
      if (!r || !/^\d{6}$/.test(r.code)) return;
      setInput(r.code); setCode(r.code); setLevels(r.levels);
    };
    window.addEventListener(CHART_EVENT, on);
    return () => window.removeEventListener(CHART_EVENT, on);
  }, []);
  const [data, setData] = useState<ChartData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [on, setOn] = useState<Record<Layer, boolean>>({ 交叉: true, 周线: true, 结构位: true, 形态: true, 计划: true, 买点: true, 超哥: true });
  const [bp, setBp] = useState<BuyPointsPayload | null>(null);
  const [bpBusy, setBpBusy] = useState(false);
  const [bpErr, setBpErr] = useState<string | null>(null);
  // 换票就作废上一只的买点
  useEffect(() => { setBp(null); setBpErr(null); }, [code]);
  const calcBuyPoints = () => {
    if (!code) return;
    setBpBusy(true); setBpErr(null);
    fetch(`/api/data/buy-points?code=${encodeURIComponent(code)}`)
      .then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`); return j as BuyPointsPayload; })
      .then(j => { if (j.code === code) { setBp(j); setOn(o => ({ ...o, 买点: true, 超哥: true })); } })
      .catch((e: Error) => setBpErr(e.message))
      .finally(() => setBpBusy(false));
  };
  const [hover, setHover] = useState<ChartData["bars"][number] | null>(null);
  const host = useRef<HTMLDivElement | null>(null);
  /** 底图句柄：叠加层 effect 往上面挂东西。换票时随底图一起重建 */
  const base = useRef<{ chart: IChartApi; candles: ISeriesApi<"Candlestick">; dif: ISeriesApi<"Line"> } | null>(null);

  useEffect(() => {
    if (!code) return;
    let alive = true;
    setLoading(true); setErr(null);
    fetch(`/api/data/chart?code=${encodeURIComponent(code)}&n=250`)
      .then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`); return j as ChartData; })
      .then(j => { if (alive) setData(j); })
      .catch((e: Error) => { if (alive) { setErr(e.message); setData(null); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [code]);

  useEffect(() => {
    const el = host.current;
    if (!el || !data || data.bars.length === 0) return;
    const chart: IChartApi = createChart(el, {
      layout: { background: { color: C.bg }, textColor: C.ink2, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11 },
      grid: { vertLines: { color: C.grid }, horzLines: { color: C.grid } },
      rightPriceScale: { borderColor: C.border },
      timeScale: { borderColor: C.border, rightOffset: 6 },
      crosshair: { mode: 0 },
      height: 520, autoSize: true,
      // 滚轮交给下面自己接管：库默认"上下滚 = 缩放"，触控板双指上下滑本想滚页面，结果把 K 线缩没了
      handleScale: { mouseWheel: false },
      handleScroll: { mouseWheel: false },
    });

    /**
     * 滚轮 / 触控板手势：
     *   双指上下滑（deltaY 为主） → 不拦，页面照常滚动
     *   双指左右滑（deltaX 为主） → 平移 K 线
     *   双指捏合（浏览器报成 ctrlKey + wheel） → 以指针所在处为中心缩放
     */
    const onWheel = (e: WheelEvent) => {
      const ts = chart.timeScale();
      const r = ts.getVisibleLogicalRange();
      if (r === null) return;
      if (e.ctrlKey) {
        e.preventDefault();
        const span = r.to - r.from;
        const next = Math.min(Math.max(span * Math.exp(e.deltaY * 0.005), 30), data.bars.length + 20);
        const rect = el.getBoundingClientRect();
        const anchor = r.from + span * Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
        const k = (anchor - r.from) / span;
        ts.setVisibleLogicalRange({ from: anchor - next * k, to: anchor + next * (1 - k) });
        return;
      }
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault();
        const perPx = (r.to - r.from) / Math.max(1, el.clientWidth);
        const d = e.deltaX * perPx;
        ts.setVisibleLogicalRange({ from: r.from + d, to: r.to + d });
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });

    /* ── 价格窗 ── */
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: C.up, downColor: C.down, borderUpColor: C.up, borderDownColor: C.down, wickUpColor: C.up, wickDownColor: C.down,
    });
    candles.setData(data.bars.map(b => ({ time: toTime(b.date), open: b.o, high: b.h, low: b.l, close: b.c })));

    const ma = chart.addSeries(LineSeries, { color: C.warn, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
    const N = 20, maData: Array<{ time: UTCTimestamp; value: number }> = [];
    for (let i = N - 1; i < data.bars.length; i++) {
      let s = 0; for (let j = i - N + 1; j <= i; j++) s += data.bars[j].c;
      maData.push({ time: toTime(data.bars[i].date), value: s / N });
    }
    ma.setData(maData);

    const vol = chart.addSeries(HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
    chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    vol.setData(data.bars.map(b => ({ time: toTime(b.date), value: b.vol, color: b.c >= b.o ? "rgba(244,91,91,0.35)" : "rgba(63,178,127,0.35)" })));

    /* ── MACD 窗 ── */
    const hist = chart.addSeries(HistogramSeries, { priceLineVisible: false, lastValueVisible: false }, 1);
    hist.setData(data.macd.map(m => ({ time: toTime(m.date), value: m.hist, color: m.hist >= 0 ? "rgba(244,91,91,0.6)" : "rgba(63,178,127,0.6)" })));
    const dif = chart.addSeries(LineSeries, { color: "#e6e9ef", lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, 1);
    dif.setData(data.macd.map(m => ({ time: toTime(m.date), value: m.dif })));
    const dea = chart.addSeries(LineSeries, { color: C.warn, lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, 1);
    dea.setData(data.macd.map(m => ({ time: toTime(m.date), value: m.dea })));
    const panes = chart.panes();
    if (panes.length > 1) panes[1].setHeight(140);

    const byTime = new Map(data.bars.map(b => [toTime(b.date) as number, b]));
    chart.subscribeCrosshairMove(p => setHover(p.time === undefined ? null : byTime.get(p.time as number) ?? null));
    chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, data.bars.length - 160), to: data.bars.length + 4 });
    base.current = { chart, candles, dif };
    return () => { base.current = null; el.removeEventListener("wheel", onWheel); chart.remove(); };
  }, [data]);

  /**
   * 叠加层（价位线、标记、形态折线）单独一个 effect。
   *
   * 以前图层开关、计划价位都在上面那个 effect 的依赖里：勾一下"周线"就整张图
   * remove() 再 createChart()、六七条序列重新 setData —— 闪一下，而且**缩放和平移位置全丢**，
   * 拖到半年前看的人被弹回最近 160 根。现在只增删叠加物，底图不动。
   */
  useEffect(() => {
    const b0 = base.current;
    if (!b0 || !data || data.bars.length === 0) return;
    const { chart, candles, dif } = b0;
    const priceLines: IPriceLine[] = [];
    const extraSeries: ISeriesApi<any>[] = [];
    const markerPlugins: Array<{ detach: () => void }> = [];

    const line = (s: ISeriesApi<any>, price: number | null | undefined, color: string, title: string, style = LineStyle.Dashed) => {
      if (typeof price === "number" && Number.isFinite(price)) {
        priceLines.push(s.createPriceLine({ price, color, lineWidth: 1, lineStyle: style, axisLabelVisible: true, title }));
      }
    };
    if (on.结构位 && data.structure) {
      line(candles, data.structure.resistance, C.warn, "阻力", LineStyle.Dotted);
      line(candles, data.structure.support, C.info, "支撑", LineStyle.Dotted);
    }
    if (on.计划 && levels) {
      line(candles, levels.trigger, C.ink2, "触发", LineStyle.Solid);
      line(candles, levels.stop, C.down, "止损", LineStyle.Solid);
      line(candles, levels.target, C.up, "目标", LineStyle.Solid);
      line(candles, levels.cost, C.violet, "成本", LineStyle.Dashed);
    }

    const priceMarkers: SeriesMarker<Time>[] = [];
    if (on.周线) {
      for (const x of data.weeklyCrosses) {
        priceMarkers.push({
          time: toTime(x.date), position: x.kind === "金叉" ? "belowBar" : "aboveBar",
          color: x.kind === "金叉" ? C.up : C.down, shape: x.kind === "金叉" ? "arrowUp" : "arrowDown", text: `周${x.kind}`,
        });
      }
    }
    if (on.形态 && data.pattern) {
      const p = data.pattern;
      const poly = chart.addSeries(LineSeries, { color: C.violet, lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
      const pts = [...p.points].sort((a, b) => (a.date < b.date ? -1 : 1));
      poly.setData(pts.map(x => ({ time: toTime(x.date), value: x.price })));
      const last = data.bars[data.bars.length - 1].date;
      extraSeries.push(poly);
      const neck = chart.addSeries(LineSeries, { color: C.violet, lineWidth: 1, lineStyle: LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
      neck.setData([{ time: toTime(pts[0].date), value: p.neckline }, { time: toTime(last), value: p.neckline }]);
      extraSeries.push(neck);
      for (const x of pts) {
        priceMarkers.push({ time: toTime(x.date), position: p.kind === "M顶" ? "aboveBar" : "belowBar", color: C.violet, shape: "circle", text: x.role });
      }
      if (p.breakDate) priceMarkers.push({ time: toTime(p.breakDate), position: p.kind === "M顶" ? "aboveBar" : "belowBar", color: C.violet, shape: "square", text: "破颈" });
    }
    if (on.买点 && bp && bp.code === data.code) {
      const have = new Set(data.bars.map(x => x.date));
      for (const p of bp.points) if (have.has(p.date)) priceMarkers.push(buyMarker(p));
    }
    if (on.超哥 && bp && bp.code === data.code && bp.chaoge) {
      const have = new Set(data.bars.map(x => x.date));
      for (const s of bp.chaoge.signals) if (have.has(s.date)) priceMarkers.push(chaogeMarker(s));
    }
    priceMarkers.sort((a, b) => (a.time as number) - (b.time as number));
    markerPlugins.push(createSeriesMarkers(candles, priceMarkers));

    if (on.交叉) {
      markerPlugins.push(createSeriesMarkers(dif, data.dailyCrosses.map(x => ({
        time: toTime(x.date), position: x.kind === "金叉" ? "belowBar" : "aboveBar",
        color: x.kind === "金叉" ? C.up : C.down, shape: x.kind === "金叉" ? "arrowUp" : "arrowDown",
        text: x.aboveZero ? x.kind : "",
      })), { autoScale: false }));   // MACD 窗只有 140px：放大后标记跟着变大，会把刻度撑到几百
    }

    return () => {
      // 底图已被上一个 effect 的清理拆掉时（换票），这些句柄跟着失效，不能再调
      if (base.current?.chart !== chart) return;
      for (const m of markerPlugins) m.detach();
      for (const pl of priceLines) candles.removePriceLine(pl);
      for (const x of extraSeries) chart.removeSeries(x);
    };
  }, [data, on, levels, bp]);

  const last = data && data.bars.length > 0 ? data.bars[data.bars.length - 1] : null;
  const b = hover ?? last;
  const prev = b && data ? data.bars[data.bars.findIndex(x => x.date === b.date) - 1] : undefined;
  const chg = b && prev ? b.c / prev.c - 1 : null;

  return (
    <div>
      <form className="flex flex-wrap items-center gap-2 mb-2" onSubmit={e => {
        e.preventDefault();
        const v = input.trim();
        if (/^\d{6}$/.test(v)) { if (v !== code) setLevels(undefined); setCode(v); setErr(null); } else setErr("代码必须是 6 位数字");
      }}>
        <input id="chart-code" value={input} onChange={e => setInput(e.target.value)} placeholder="600519" inputMode="numeric"
          className="num w-36 bg-panel-2 border border-line-2 rounded-sm px-2 py-1 text-ink" />
        <button type="submit" className="border border-line-2 rounded-sm px-2 py-1 text-ink-2 hover:text-ink">载入</button>
        {data ? <span className="text-ink">{data.code} {data.name ?? ""}</span> : null}
        {loading ? <span className="text-ink-3">读取中…</span> : null}
        {err ? <span className="text-danger">{err}</span> : null}
        {code ? (
          <button type="button" onClick={calcBuyPoints} disabled={bpBusy}
            title="按视频《下降途中做反弹，有三个好的买点》的三法现算：恐慌 / 共振（左侧）→ 放量中阳确认（右侧）。盘中接实时日线"
            className="border border-line-2 rounded-sm px-2 py-1 text-ink-2 hover:text-ink disabled:opacity-50">
            {bpBusy ? "计算中…" : bp ? "重算买点" : "算买点"}
          </button>
        ) : null}
        <span className="ml-auto flex gap-2 text-[11px]">
          {LAYERS.map(k => (
            <label key={k} className="flex items-center gap-1 text-ink-2 cursor-pointer">
              <input type="checkbox" checked={on[k]} onChange={e => setOn({ ...on, [k]: e.target.checked })} />{k}
            </label>
          ))}
        </span>
      </form>

      {!code ? <p className="text-ink-3">输入代码，或在候选池 / 持仓里点"看图"。</p>
        : data && data.bars.length === 0 ? <p className="text-warn">{data.note}</p> : null}

      {b ? (
        <div className="num text-[11px] text-ink-2 mb-1 flex flex-wrap gap-x-3">
          <span className="text-ink">{b.date}</span>
          <span>开 {b.o.toFixed(2)}</span><span>高 {b.h.toFixed(2)}</span><span>低 {b.l.toFixed(2)}</span>
          <span>收 <span className={chg === null ? "" : chg >= 0 ? "text-up" : "text-down"}>{b.c.toFixed(2)}</span></span>
          {chg !== null ? <span className={chg >= 0 ? "text-up" : "text-down"}>{(chg * 100).toFixed(2)}%</span> : null}
          {data?.structure ? <span>结构位：阻力 {data.structure.resistance ?? "—"} / 支撑 {data.structure.support ?? "—"}（{data.structure.label}）</span> : null}
          {data?.pattern ? <span className="text-[#b18cf0]">{data.pattern.kind}{data.pattern.state} · 颈线 {data.pattern.neckline.toFixed(2)}</span> : null}
          {data?.atr ? <span>ATR {data.atr.toFixed(2)}</span> : null}
        </div>
      ) : null}

      {bpErr ? <p className="text-danger text-[11px] mb-1">买点：{bpErr}</p> : null}
      {bp && bp.code === code ? <BuyPointSummary bp={bp} /> : null}
      {bp && bp.code === code && bp.chaoge ? <ChaogeSummary bp={bp} /> : null}

      <div ref={host} className="w-full" />
      {data && data.bars.length > 0 ? (
        <p className="mt-1 text-[11px] text-ink-3">
          {data.bars.length} 根日线 · {data.bars[0].date} → {data.bars[data.bars.length - 1].date} · 黄线 MA20 ·
          下窗 MACD(12,26,9)，箭头 = 日线金叉/死叉（零轴上方的标字）· 价格窗箭头 = 周线交叉 · 紫色 = M 顶 / W 底与颈线 ·
          点线 = 结构位 · 实线 = 计划价位。{data.note}
        </p>
      ) : null}
    </div>
  );
}

/** 买点结论：最新一根落在什么买点、近 10 天有哪些左侧信号在等确认、历史列表（可展开） */
function BuyPointSummary({ bp }: { bp: BuyPointsPayload }) {
  const [open, setOpen] = useState(false);
  const recent = [...bp.points].reverse().slice(0, 30);
  return (
    <div className="text-[11px] mb-1 border border-line-2 rounded-sm px-2 py-1">
      <div className="flex flex-wrap gap-x-3">
        <span className="text-ink">买点（截至 {bp.asOf ?? "—"}）</span>
        {bp.latest.length > 0
          ? bp.latest.map((p, i) => <span key={i} className={p.kind === "确认" ? "text-up" : "text-warn"}>{bpLine(p)}</span>)
          : <span className="text-ink-2">最新一根不在买点上</span>}
        {bp.pendingLeft.length > 0 && bp.latest.every(p => p.kind !== "确认")
          ? <span className="text-info">近 10 天有左侧信号（{bp.pendingLeft.map(p => `${p.date.slice(5)} ${p.scope}${p.kind}`).join("、")}），等放量中阳确认</span>
          : null}
        {bp.limitDownToday !== null ? <span className="text-ink-3">今日跌停 {bp.limitDownToday} 家</span> : null}
        <button type="button" className="text-ink-3 hover:text-ink underline" onClick={() => setOpen(!open)}>{open ? "收起" : `历史 ${bp.points.length} 个`}</button>
      </div>
      {open ? (
        <ul className="mt-1 num text-ink-2 max-h-48 overflow-auto">
          {recent.map((p, i) => <li key={i}>{bpLine(p)}</li>)}
        </ul>
      ) : null}
      <p className="text-ink-3 mt-0.5">
        视频三法（恐慌 / 共振为左侧，放量中阳 + 次日续量为确认）。图上：圆点 = 左侧（"盘"字 = 大盘信号），箭头 = 确认，"?" = 待次日量，"✗" = 量没续上。系统未验证过能赚钱，只做标注；{bp.note}
      </p>
    </div>
  );
}

/** 超哥其他视频的信号：当前行情状态（单边 / 震荡）、最新一根的信号、历史列表 */
function ChaogeSummary({ bp }: { bp: BuyPointsPayload }) {
  const [open, setOpen] = useState(false);
  const cg = bp.chaoge;
  const recent = [...cg.signals].reverse().slice(0, 30);
  const rc = cg.regime === "单边上" ? "text-up" : cg.regime === "单边下" ? "text-down" : "text-warn";
  return (
    <div className="text-[11px] mb-1 border border-line-2 rounded-sm px-2 py-1">
      <div className="flex flex-wrap gap-x-3">
        <span className="text-ink">超哥信号</span>
        {cg.regime ? <span className={rc}>行情：{cg.regime}（{cg.regimeNote}）</span> : <span className="text-ink-3">{cg.regimeNote}</span>}
        {cg.latest.length > 0
          ? cg.latest.map((s, i) => <span key={i} className={s.side === "卖" ? "text-down" : "text-up"}>{cgLine(s)}</span>)
          : <span className="text-ink-2">最新一根没有信号</span>}
        <button type="button" className="text-ink-3 hover:text-ink underline" onClick={() => setOpen(!open)}>{open ? "收起" : `历史 ${cg.signals.length} 个`}</button>
      </div>
      {open ? (
        <ul className="mt-1 num text-ink-2 max-h-48 overflow-auto">
          {recent.map((s, i) => <li key={i}>{cgLine(s)}</li>)}
        </ul>
      ) : null}
      <p className="text-ink-3 mt-0.5">
        来自他其他视频：冰N = 全市场暴跌连续第 N 天（他称第 N+1 天买次日胜率 50/70/90%），双杀 = 上证跌 3% 且深成跌 5%，震荡 = 三指数 3 天不创新高/新低，
        紫箭头 = 旱地拔葱 / 仙人指路 / 上升趋势阴线买点，绿色向下 = 出货警示。胜率是他自报的，系统未验证，只做标注。
      </p>
    </div>
  );
}
