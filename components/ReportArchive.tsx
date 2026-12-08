"use client";

import { useState } from "react";
import type { BacktestReport, SweepReport } from "@/lib/contracts/backtest";
import { BacktestReportView } from "@/components/BacktestReportView";
import { deleteOutcome, useArchiveRefresh, useArchiveRows } from "@/components/ArchiveSync";
import { NoRows } from "@/components/EmptyState";
import { Panel } from "@/components/Panel";
import type { ReportSummary } from "@/lib/ui/queries";
import { ReportCompare, type CompareItem } from "@/components/ReportCompare";
import { PboLine } from "@/components/SweepRunner";
import { COMPARE_MAX } from "@/lib/ui/report-compare";

/**
 * 回测/扫描存档。
 *
 * 为什么值得一张表：报告原本只活在页面的 React state 里，切走就没了，
 * 而重算的代价是实打实的 —— 四年跨度的单次回测约 6 分钟，36 点扫描约 3.7 小时。
 *
 * 列表只显示摘要（服务端查询就没读整份 JSON），点开某一条才去取完整报告。
 */
export function ReportArchive({ rows: serverRows, keep }: { rows: ReportSummary[]; keep: number }) {
  // 刷新走 ArchiveSync 里那一份实现：删档、跑完回测、扫完参数是同一段逻辑，
  // 而不是这里抄一遍 —— 两处各写一份，迟早有一份落后于另一份
  const { refresh, refreshing } = useArchiveRefresh();
  const shown = useArchiveRows(serverRows);
  const [openId, setOpenId] = useState<string | null>(null);
  const [report, setReport] = useState<BacktestReport | null>(null);
  const [sweep, setSweep] = useState<SweepReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<{ kind: "ok" | "warn"; text: string } | null>(null);
  /** 勾选来对比的回测（扫描没有单条净值，不参与对比） */
  const [picked, setPicked] = useState<string[]>([]);
  const [compare, setCompare] = useState<CompareItem[] | null>(null);
  // 删除请求在飞、或服务端重渲染还在路上，按钮都不该重新可点
  const working = busy || refreshing;

  function togglePick(id: string) {
    setPicked(p => p.includes(id) ? p.filter(x => x !== id) : p.length >= COMPARE_MAX ? p : [...p, id]);
  }

  /** 并行取完整报告再渲染对比；任一份取不到就整体报错，不拿缺了一份的对比冒充完整 */
  async function runCompare() {
    // 已删掉的不再对比
    const ids = picked.filter(id => shown.some(r => r.id === id));
    if (ids.length < 2) return;
    setBusy(true); setErr(null); setCompare(null);
    try {
      const items = await Promise.all(ids.map(async (id) => {
        const r = await fetch(`/api/backtest/reports?id=${encodeURIComponent(id)}`);
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
        if (j.kind !== "backtest") throw new Error("扫描存档不能参与对比");
        const row = shown.find(x => x.id === id)!;
        return {
          id,
          label: `${row.ts.slice(5, 16)} ${row.label ?? `${row.strategyId}@${row.strategyVersion}`}`,
          report: j.report as BacktestReport,
        };
      }));
      setCompare(items);
    } catch (e) {
      setErr(`对比失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function open(id: string) {
    if (openId === id) { setOpenId(null); setReport(null); setSweep(null); return; }
    setBusy(true); setErr(null); setReport(null); setSweep(null);
    try {
      const r = await fetch(`/api/backtest/reports?id=${encodeURIComponent(id)}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
      if (j.kind === "sweep") setSweep(j.report as SweepReport);
      else setReport(j.report as BacktestReport);
      setOpenId(id);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  /**
   * 删除是**阻塞**的：await 到 DELETE 的响应才继续，而那个响应是服务端同步写完之后才发的
   * —— 所以走到下一行时，这份存档在库里已经没了，不存在"删到一半"的中间态。
   *
   * 删完立刻 refresh（先重画表格、再对齐服务端），和跑完回测时走的是同一段代码。
   */
  async function remove(row: ReportSummary) {
    const id = row.id;
    // 删了就是真没了：报告是不可变快照，四年跨度重跑约 6 分钟，36 点扫描约 3.7 小时
    const label = `${row.ts.slice(5, 19)} ${row.label ?? `${row.strategyId}@${row.strategyVersion}`} ${row.from} → ${row.to}`;
    if (!window.confirm(`删除这份存档？\n${label}\n\n删掉只能重跑，不会自动回来。`)) return;

    setBusy(true); setDeletingId(id); setErr(null); setNote(null);
    try {
      const r = await fetch(`/api/backtest/reports?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      const j = await r.json().catch(() => ({}));
      const outcome = deleteOutcome(r);
      // 服务端没删到就如实报错，不拿"已删除"糊过去
      if (outcome === "failed") throw new Error(j?.error ?? `HTTP ${r.status}`);

      if (openId === id) { setOpenId(null); setReport(null); setSweep(null); }

      // 列表没取到也如实说一句：整页 refresh 仍会发起（ArchiveSync 里无论成败都发），最终会对齐，
      // 但"已删除"这句话不能建立在没拿到的列表上
      const listed = await refresh();
      if (outcome === "alreadyGone") {
        // 404 = 点之前就没了。不当错误报：照样刷新把这条鬼行清掉，再说一句它本来就不在了
        setNote({
          kind: "warn",
          text: listed
            ? "这份存档已经不在了（可能刚在别处删过，或被保留数挤掉），列表已刷新"
            : "这份存档已经不在了，但列表没取到 —— 刷新页面可见",
        });
      } else {
        setNote(
          listed
            ? { kind: "ok", text: "已删除" }
            : { kind: "warn", text: "已删除，但列表没取到 —— 刷新页面可见" }
        );
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false); setDeletingId(null);
    }
  }

  const pct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(1)}%`);

  return (
    <Panel
      title="回测存档"
      hint="报告不再只活在页面里 —— 四年跨度一次回测约 6 分钟，36 点扫描约 3.7 小时，切走就没了太贵"
      // 份数跟着 shown 走而不是服务端那份：删完/跑完立刻就变，
      // 不然标题写着 0 份而下面躺着一行，人不知道该信哪个
      right={`最近 ${shown.length} 份 / 上限 ${keep}`}
    >
      <div className="flex flex-col gap-2">
        {shown.length === 0 ? (
          <NoRows what="还没有存档" hint="跑一次回测或参数扫描，结果会自动存下来" />
        ) : (
          <div className="overflow-x-auto">
            <table className="dense">
              <thead>
                <tr>
                  <th title={`勾选 2~${COMPARE_MAX} 份回测并排对比`}>比</th>
                  <th>跑于</th>
                  <th>类型</th>
                  <th>策略</th>
                  <th>区间</th>
                  <th className="text-right">年化</th>
                  <th className="text-right">最大回撤</th>
                  <th className="text-right">Calmar</th>
                  <th className="text-right">成交</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.id} className={openId === r.id ? "text-ink" : undefined}>
                    <td>
                      {r.kind === "backtest" ? (
                        <input
                          type="checkbox"
                          aria-label="加入对比"
                          checked={picked.includes(r.id)}
                          disabled={!picked.includes(r.id) && picked.length >= COMPARE_MAX}
                          onChange={() => togglePick(r.id)}
                        />
                      ) : null}
                    </td>
                    <td className="num text-ink-3">{r.ts.slice(5, 19)}</td>
                    <td>{r.kind === "sweep" ? `扫描 ${r.evaluated ?? "—"} 点` : "回测"}</td>
                    <td className="text-ink-2 max-w-[22rem] truncate" title={r.label ?? undefined}>
                      {r.label ?? `${r.strategyId}@${r.strategyVersion}`}
                    </td>
                    <td className="num text-ink-3">{r.from} → {r.to}</td>
                    {/* 扫描没有单点指标，如实画破折号，不拿最优点的数字冒充整体 */}
                    <td className="num">{pct(r.annualReturn)}</td>
                    <td className="num">{pct(r.maxDrawdown)}</td>
                    {/* 0 多半是"样本不够不给分"，不是"策略很差"：点开或对比能看到具体原因 */}
                    <td
                      className="num"
                      title={r.calmar === 0 ? "Calmar 记 0：样本不足一年 / 成交少于 30 笔 / 零回撤之一。查看或对比可见具体原因" : undefined}
                    >
                      {r.calmar === null ? "—" : r.calmar.toFixed(2)}
                      {r.calmar === 0 ? <span className="text-ink-3">*</span> : null}
                    </td>
                    <td className="num">{r.trades ?? "—"}</td>
                    <td className="whitespace-nowrap">
                      <button
                        className="text-info hover:underline disabled:opacity-40"
                        disabled={working}
                        onClick={() => void open(r.id)}
                      >
                        {openId === r.id ? "收起" : "查看"}
                      </button>
                      <button
                        className="ml-2 text-ink-3 hover:text-danger disabled:opacity-40"
                        disabled={working}
                        onClick={() => void remove(r)}
                        title="删掉这份存档（不可恢复，只能重跑）"
                      >
                        {deletingId === r.id ? "删除中…" : "删除"}
                      </button>
                      {/* 扫描报告的 JSON 结构不同，导不出来 —— 压根不给入口，比点了再报错好 */}
                      {r.kind === "backtest" ? (
                        <a
                          className="ml-2 text-info hover:underline"
                          href={`/api/backtest/report-html?id=${encodeURIComponent(r.id)}`}
                          title="下载一份自包含 HTML：图表是内联 SVG，不带任何外部请求"
                        >
                          导出
                        </a>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {shown.some(r => r.kind === "backtest") ? (
          <div className="flex items-center gap-2 text-[11px]">
            <button
              className="border border-line-2 rounded-sm px-2 py-0.5 text-ink-2 hover:text-ink disabled:opacity-40"
              disabled={working || picked.filter(id => shown.some(r => r.id === id)).length < 2}
              onClick={() => void runCompare()}
            >
              对比所选（{picked.filter(id => shown.some(r => r.id === id)).length}）
            </button>
            {compare !== null || picked.length > 0 ? (
              <button className="text-ink-3 hover:text-ink" onClick={() => { setPicked([]); setCompare(null); }}>
                清空
              </button>
            ) : null}
            <span className="text-ink-3">勾 2~{COMPARE_MAX} 份回测：指标并排、净值叠图、只列不同的参数</span>
          </div>
        ) : null}

        {compare !== null ? <ReportCompare items={compare} /> : null}

        {/* 删除成功但服务端还在重渲染时也要有话讲：这中间几秒界面上什么都没变，
            不写"刷新中…"的话，看上去和删除失败没有区别 */}
        {err !== null ? (
          <span className="text-danger text-[11px]">{err}</span>
        ) : refreshing ? (
          <span className="text-ink-3 text-[11px]">
            {note !== null ? `${note.text} · ` : ""}刷新中…
          </span>
        ) : note !== null ? (
          <span className={`text-[11px] ${note.kind === "ok" ? "text-down" : "text-warn"}`}>
            {note.text}
          </span>
        ) : null}

        <p className="text-ink-3 text-[11px]">
          只留最近 {keep} 份，超出的从旧到新自动删。报告是不可变快照：
          参数改过之后重跑给不出同一个答案，所以它进 .ptbak 备份。
        </p>

        {report !== null ? <BacktestReportView report={report} /> : null}
      {sweep !== null ? (
        <div className="flex flex-col gap-1">
          <p className="text-ink-2 text-[12px]">
            扫描存档：扫了 {sweep.evaluated} 个点，最优 Calmar{" "}
            <span className="num">{sweep.best.metrics.calmar.toFixed(2)}</span>
            {" "}@ {JSON.stringify(sweep.best.params)}
          </p>
          {/* 去水成绩是后补的字段，老存档里没有 —— 如实说"这份没算过"，
              不拿 0 冒充"成绩全是运气"，也不干脆不提 */}
          {sweep.selection === undefined ? (
            <p className="text-ink-3 text-[11px]">
              这份存档跑在选择偏差校正之前，没有去水成绩。
            </p>
          ) : (
            <p className={sweep.selection.overfitSuspected ? "text-danger text-[11px]" : "text-ink-3 text-[11px]"}>
              去水后 <span className="num">{sweep.selection.deflated.toFixed(2)}</span>：{sweep.selection.note}
            </p>
          )}
          <PboLine pbo={sweep.pbo} />
        </div>
      ) : null}
      </div>
    </Panel>
  );
}
