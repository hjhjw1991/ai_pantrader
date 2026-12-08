"use client";

import { useEffect, useRef } from "react";
import { LineSeries, createChart, type UTCTimestamp } from "lightweight-charts";
import type { BacktestReport } from "@/lib/contracts/backtest";
import { Num } from "@/components/Num";
import { calmarCaveats, configDiff, normalizedEquity } from "@/lib/ui/report-compare";

/**
 * 几份回测并排对比：指标一行一项、净值归一后叠在同一张图、只列出配置不同的参数。
 *
 * 调参真正要回答的是"改了这个数，好了没有"。各看各的报告页，人得自己记住哪份改了什么、
 * 来回翻着比数字；这里三样摆在一起，差异一眼可见。
 *
 * 区间不同的报告也允许放在一起（比如同一配置跑两段行情），但会在表头标出来 ——
 * 不同区间的年化/Calmar 不是同一把尺子量的，不能直接比大小。
 */

const COLORS = ["#4aa8d8", "#f0b429", "#9b7bd8", "#3fb68b"];

export interface CompareItem {
  id: string;
  label: string;
  report: BacktestReport;
}

const fmtVal = (v: unknown) =>
  v === undefined ? "（无）" : typeof v === "string" ? v : JSON.stringify(v);

export function ReportCompare({ items }: { items: CompareItem[] }) {
  const host = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = host.current;
    if (!el || items.length === 0) return;
    const chart = createChart(el, {
      layout: {
        background: { color: "#10141b" },
        textColor: "#97a3b6",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        fontSize: 11,
      },
      grid: { vertLines: { color: "#1b2230" }, horzLines: { color: "#1b2230" } },
      rightPriceScale: { borderColor: "#232b38" },
      timeScale: { borderColor: "#232b38" },
      height: 280,
      autoSize: true,
    });
    const toTime = (d: string) => (Date.parse(`${d}T00:00:00Z`) / 1000) as UTCTimestamp;
    items.forEach((it, i) => {
      const s = chart.addSeries(LineSeries, { color: COLORS[i % COLORS.length], lineWidth: 2 });
      s.setData(normalizedEquity(it.report).map(p => ({ time: toTime(p.date), value: p.value })));
    });
    chart.timeScale().fitContent();
    return () => chart.remove();
  }, [items]);

  const ranges = new Set(items.map(it => `${it.report.range.from}→${it.report.range.to}`));
  const diff = configDiff(items.map(it => it.report.config));

  type Row = { name: string; cell: (r: BacktestReport) => React.ReactNode; hint?: string };
  const rows: Row[] = [
    {
      name: "Calmar", hint: "优化目标；样本不够时记 0（不给分）",
      cell: r => {
        const c = calmarCaveats(r);
        return (
          <span title={c.length ? `记 0 的原因：${c.join("；")}` : undefined}>
            <Num v={r.metrics.calmar} digits={2} />
            {c.length ? <span className="text-warn text-[10px] ml-1">样本不足</span> : null}
          </span>
        );
      },
    },
    { name: "年化收益", cell: r => <Num v={r.metrics.annualReturn} kind="ratio" dir /> },
    { name: "最大回撤", cell: r => <Num v={r.metrics.maxDrawdown} kind="ratio" /> },
    { name: "Sharpe", cell: r => <Num v={r.metrics.sharpe} digits={2} /> },
    { name: "胜率", cell: r => <Num v={r.metrics.winRate} kind="ratio" /> },
    { name: "盈亏比", cell: r => <Num v={r.metrics.profitFactor} digits={2} /> },
    { name: "成交笔数", cell: r => <Num v={r.metrics.trades} kind="int" /> },
    {
      name: "触发率", hint: "买入决策里价格真到了买点的比例",
      cell: r => r.metrics.triggerRate === null
        ? <span className="text-ink-3">—</span>
        : <span><Num v={r.metrics.triggerRate} kind="ratio" /><span className="text-ink-3 text-[10px] ml-1">{r.metrics.buyFilled}/{r.metrics.buyDecisions}</span></span>,
    },
    { name: "数据覆盖率", cell: r => <Num v={r.coverage.coverage} kind="ratio" /> },
    {
      name: "低置信因子", cell: r => (
        <span className={r.coverage.lowConfidenceFactors.length ? "text-danger" : undefined}>
          <Num v={r.coverage.lowConfidenceFactors.length} kind="int" />
        </span>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-3 border border-line rounded-sm p-2">
      <div className="overflow-x-auto">
        <table className="dense">
          <thead>
            <tr>
              <th />
              {items.map((it, i) => (
                <th key={it.id} className="text-right max-w-[16rem]">
                  <span className="inline-block w-2 h-2 mr-1 align-middle" style={{ background: COLORS[i % COLORS.length] }} />
                  <span className="truncate align-middle" title={it.label}>{it.label}</span>
                  <div className="num text-ink-3 font-normal">{it.report.range.from} → {it.report.range.to}</div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.name}>
                <td className="text-ink-2" title={row.hint}>{row.name}</td>
                {items.map(it => <td key={it.id} className="num text-right">{row.cell(it.report)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {ranges.size > 1 ? (
        <p className="text-warn text-[11px]">
          这几份的回测区间不同：年化、Calmar 是在不同行情上量的，不能直接比大小。
        </p>
      ) : null}

      <div>
        <div className="text-ink-3 text-[11px] mb-1">净值（起点归一为 1，颜色同表头）</div>
        <div ref={host} className="w-full" />
      </div>

      <div>
        <div className="text-ink-2 text-[12px] mb-1">配置差异（只列不同的参数）</div>
        {diff.length === 0 ? (
          <p className="text-ink-3 text-[11px]">配置完全相同 —— 差别只可能来自区间或初始资金。</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="dense">
              <thead>
                <tr>
                  <th>参数路径</th>
                  {items.map((it, i) => (
                    <th key={it.id} className="text-right">
                      <span className="inline-block w-2 h-2" style={{ background: COLORS[i % COLORS.length] }} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {diff.map(d => (
                  <tr key={d.path}>
                    <td className="text-ink-2">{d.path}</td>
                    {d.values.map((v, i) => (
                      <td key={items[i].id} className="num text-right max-w-[14rem] truncate" title={fmtVal(v)}>{fmtVal(v)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
