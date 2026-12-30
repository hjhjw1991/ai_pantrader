import Link from "next/link";
import { NoDatabase } from "@/components/EmptyState";
import { Panel, Tag } from "@/components/Panel";
import { PickChartLink } from "@/components/pick/PickChartLink";
import { PickRunButton } from "@/components/pick/PickRunButton";
import { ArenaPicks } from "@/components/pick/ArenaPicks";
import { dbUnavailable, readDb } from "@/lib/ui/db";
import {
  listPickRuns, performanceSince, readPickRun, type PickResult, type PickStock,
} from "@/lib/pick/trend-pick";
import { RULE } from "@/lib/research/trend-pool";

/**
 * 选股抽屉。最上：多思路选股（选股擂台各思路最新名单，见 ArenaPicks）；
 * 其下：按「趋势票池 + 由股反推板块」从全市场选候选行业与个股 —— 按钮 + 本次结果（漏斗 → 候选行业 → 个股，每只票逐条理由）；下：历史选股与后来的表现。
 */

const pct = (x: number | null | undefined, d = 1) =>
  x === null || x === undefined || !Number.isFinite(x) ? "—" : `${x >= 0 ? "+" : ""}${x.toFixed(d)}%`;
const tone = (x: number | null | undefined) => (x === null || x === undefined ? "text-ink-3" : x > 0 ? "text-up" : x < 0 ? "text-down" : "text-ink-2");

function Funnel({ r }: { r: PickResult }) {
  const f = r.funnel;
  const steps: Array<[string, number, string]> = [
    ["当日有行情", f.total, ""],
    ["去掉 ST", f.nonSt, ""],
    ["上市满一年", f.enoughHistory, `≥ ${RULE.minListedBars} 根日线`],
    ["当年风光过", f.strongPast, `两年内涨停 ≥ ${RULE.minLimitUps} 次`],
    ["日线上涨 + 温和放量", f.dailyUp, `站上 20 日线且向上，量比 ${RULE.volRatioMin}~${RULE.volRatioMax}`],
    ["没走加速", f.notAccelerating, `离 20 日线 ≤ ${RULE.maxAboveMa20Pct}%，离 5 日线 ≤ ${RULE.maxAboveMa5Pct}%`],
    ["周线上涨", f.weeklyUp, "站上 60 日线且向上"],
    ["月线位置不高", f.lowPosition, `三年区间 ≤ ${RULE.maxPosition * 100}%`],
  ];
  return (
    <div className="flex flex-wrap items-stretch gap-1 text-[11px]">
      {steps.map(([label, n, need], i) => (
        <div key={label} className="flex items-center gap-1">
          {i > 0 ? <span className="text-ink-3">→</span> : null}
          <div className="border border-line rounded-sm px-2 py-1 bg-panel-2" title={need}>
            <div className="text-ink-3">{label}</div>
            <div className={`num text-[13px] ${i === steps.length - 1 ? "text-info font-medium" : "text-ink"}`}>{n}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

function StockRow({ s, since }: { s: PickStock; since: number | null | undefined }) {
  return (
    <details className="border-b border-line/50 last:border-0 group">
      <summary className="flex items-center gap-3 py-1.5 cursor-pointer list-none hover:bg-panel-2 px-1">
        <span className="text-ink-3 w-3 group-open:rotate-90 transition-transform">›</span>
        <span className="num text-ink w-16">{s.code}</span>
        <span className="text-ink w-20 truncate">{s.name ?? "—"}</span>
        <span className="num text-ink-2 w-16 text-right">{s.close.toFixed(2)}</span>
        <span className="flex gap-1 flex-1 flex-wrap">
          {s.resonant ? <Tag tone="info">行业共振</Tag> : null}
          <Tag tone={s.persistDays >= RULE.persistMin ? "up" : "muted"}>近 5 日入选 {s.persistDays} 天</Tag>
          <Tag tone="muted">涨停 {s.metrics.limitUps} 次</Tag>
        </span>
        {since !== undefined ? <span className={`num w-16 text-right ${tone(since)}`} title="选出后至今涨跌（后复权）">{pct(since)}</span> : null}
        <PickChartLink code={s.code} />
      </summary>
      <table className="ml-7 mb-2 text-[11px]">
        <tbody>
          {s.conditions.map(c => (
            <tr key={c.label}>
              <td className={`pr-2 ${c.ok ? "text-up" : "text-down"}`}>{c.ok ? "✓" : "✗"}</td>
              <td className="pr-4 text-ink-2">{c.label}</td>
              <td className="pr-4 num text-ink">{c.value}</td>
              <td className="text-ink-3">要求 {c.need}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

export default function PickView({ run }: { run?: string | string[] }) {
  const db = readDb();
  if (!db) return <NoDatabase why={dbUnavailable()} />;

  const runs = listPickRuns(db);
  const wanted = typeof run === "string" && /^\d+$/.test(run) ? Number(run) : null;
  const cur = wanted !== null ? readPickRun(db, wanted) : runs.length > 0 ? readPickRun(db, runs[0].id) : null;
  const latestDay = (db.prepare(`SELECT MAX(date) d FROM kline_daily`).get() as { d: string | null } | undefined)?.d ?? null;

  const r = cur?.result ?? null;
  const perf = r ? performanceSince(db, r.asOf, r.stocks.map(s => s.code)) : null;
  const hasPerf = perf !== null && perf.market !== null;
  const avgPick = hasPerf && perf!.byCode.size > 0
    ? [...perf!.byCode.values()].reduce((a, b) => a + b, 0) / perf!.byCode.size : null;

  return (
    <div className="flex flex-col gap-3">
      <ArenaPicks db={db} />

      <Panel title="趋势票池选股" hint="趋势票池 + 由股反推板块（据抖音「背个竹筐」复盘法编码）">
        <div className="flex flex-col gap-2">
          <PickRunButton asOfHint={latestDay} />
          {/* 2026-12-23 研究报告的结论；之后若有一层转正且过检验，再改这段 */}
          <p className="text-[11px] text-danger">
            历史重放（2022 起全市场，每天的研究报告「趋势票池」一节）：这套方法选出的票整体<b>跑输大盘</b> ——
            备胎 T+10 超额 −1.2%（t −9），加上共振与连续入选后好一些但仍不为正。
            在研究报告里某一层转正并通过检验之前，这里的结果只能当「看看市场在走什么」的参考，<b>不要当买入理由</b>。
          </p>
        </div>
      </Panel>

      {r === null ? (
        <Panel title="本次结果">
          <p className="text-ink-3">{wanted !== null ? `找不到第 ${wanted} 次选股记录。` : "还没有选过股。点上面的「选股」。"}</p>
        </Panel>
      ) : (
        <>
          <Panel title={`${r.asOf} 收盘选股`}
            hint={`第 ${cur!.id} 次 · ${cur!.createdAt.slice(0, 16)} 运行 · 规则版本 ${r.ruleVersion}`}
            right={hasPerf ? <span>至 {perf!.latest}：选中平均 <span className={tone(avgPick)}>{pct(avgPick)}</span> · 全市场 <span className={tone(perf!.market)}>{pct(perf!.market)}</span></span> : null}>
            <Funnel r={r} />
          </Panel>

          <Panel title="候选行业" hint={`由入选个股反推：同一申万一级行业 ≥ ${RULE.resonanceMin} 只、且行业 20 日涨幅跑赢全市场（${pct(r.marketRet20)}）= 共振`}>
            {r.sectors.length === 0 ? <p className="text-ink-3">没有票通过全部条件。</p> : (
              <div className="flex flex-wrap gap-2">
                {r.sectors.map(s => (
                  <a key={s.name} href={`#sec-${encodeURIComponent(s.name)}`}
                    className={`border rounded-sm px-2 py-1 text-[12px] ${s.resonant ? "border-info/60 bg-info/10 text-ink" : "border-line text-ink-2"}`}>
                    {s.name} <span className="num">{s.count}</span> 只
                    <span className={`num ml-2 text-[11px] ${tone(s.ret20)}`}>20 日 {pct(s.ret20)}</span>
                    {s.resonant ? <span className="ml-1 text-info text-[11px]">共振</span> : null}
                  </a>
                ))}
              </div>
            )}
          </Panel>

          <Panel title={`候选个股 ${r.stocks.length} 只`} hint="点一行展开逐条理由；排序：共振行业 → 连续入选天数 → 涨停次数（辨识度）→ 离 20 日线近">
            {r.sectors.map(sec => {
              const ss = r.stocks.filter(s => (s.industry ?? "（行业未知）") === sec.name);
              if (ss.length === 0) return null;
              return (
                <div key={sec.name} id={`sec-${encodeURIComponent(sec.name)}`} className="mb-3 last:mb-0">
                  <div className="text-[12px] text-ink-2 mb-1 flex items-center gap-2">
                    <span className="text-ink font-medium">{sec.name}</span>
                    {sec.resonant ? <Tag tone="info">共振</Tag> : null}
                    <span className="text-ink-3">{ss.length} 只</span>
                  </div>
                  {ss.map(s => <StockRow key={s.code} s={s} since={hasPerf ? (perf!.byCode.get(s.code) ?? null) : undefined} />)}
                </div>
              );
            })}
          </Panel>
        </>
      )}

      <Panel title="历史选股" hint="点一行看当时的结果和之后的表现">
        {runs.length === 0 ? <p className="text-ink-3">暂无记录。</p> : (
          <table className="w-full text-[12px]">
            <thead className="text-ink-3 text-[11px]">
              <tr><th className="text-left font-normal py-1">#</th><th className="text-left font-normal">收盘日</th><th className="text-left font-normal">运行时间</th><th className="text-right font-normal">行业</th><th className="text-right font-normal">个股</th><th className="text-left font-normal pl-4">摘要</th></tr>
            </thead>
            <tbody>
              {runs.map(h => (
                <tr key={h.id} className={`border-t border-line/50 ${cur?.id === h.id ? "bg-info/10" : "hover:bg-panel-2"}`}>
                  <td className="py-1 num"><Link href={`/pick?run=${h.id}`} scroll={false} className="text-info hover:underline">{h.id}</Link></td>
                  <td className="num"><Link href={`/pick?run=${h.id}`} scroll={false} className="hover:underline">{h.asOf}</Link></td>
                  <td className="num text-ink-3">{h.createdAt.slice(0, 16)}</td>
                  <td className="num text-right">{h.nSectors}</td>
                  <td className="num text-right">{h.nStocks}</td>
                  <td className="pl-4 text-ink-2 truncate max-w-[24rem]">{h.summary ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </div>
  );
}
