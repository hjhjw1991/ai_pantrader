"use client";

import { useMemo } from "react";
import { useStickyState, stickyRef } from "@/components/sticky-state";
import type { SweepReport } from "@/lib/contracts/backtest";
import { DateInput } from "@/components/DateInput";
import { readNdjson } from "@/components/ndjson";
import { useArchiveRefresh } from "@/components/ArchiveSync";

/**
 * 参数扫描 + 热力图（spec §10.4）。
 *
 * 三条显示纪律，来自"这张图会被拿来决定投多少钱"：
 *   1. **格子只有真评估过才上色**，null 一律画成空白并在图例里说明 ——
 *      给没跑过的格子插值/补零，等于把没做过的实验画成结论；
 *   2. **overfitRisk 必须比最优点更显眼**：一个只在某点好、隔壁全烂的参数不是发现，
 *      是巧合。界面把峰陡度放在最优 Calmar 旁边，不折叠、不缩小；
 *   3. **覆盖率与最优点同屏**：覆盖率 60% 的 Calmar 3.0 不如覆盖率 99% 的 1.5。
 */

const btnCls =
  "border border-line rounded-sm px-2 py-0.5 text-[12px] text-ink-2 hover:text-ink hover:border-line-2 disabled:opacity-40";
const inputCls = "num bg-panel-2 border border-line-2 rounded-sm px-1 text-ink";

type Msg = { kind: "ok" | "err" | "warn"; text: string } | null;

/** 一条轴：参数路径 + 逗号分隔的取值 */
interface AxisDraft {
  path: string;
  values: string;
}

/** "0.6, 0.7,0.8" → [0.6,0.7,0.8]；"true,false" → [true,false]。解析不了的原样留着好报错 */
function parseValues(s: string): { ok: true; values: Array<number | boolean> } | { ok: false; bad: string } {
  const parts = s.split(",").map((x) => x.trim()).filter((x) => x !== "");
  const out: Array<number | boolean> = [];
  for (const p of parts) {
    if (p === "true" || p === "false") { out.push(p === "true"); continue; }
    const n = Number(p);
    if (!Number.isFinite(n)) return { ok: false, bad: p };
    out.push(n);
  }
  return { ok: true, values: out };
}

const fmtAxisValue = (v: unknown) =>
  typeof v === "number" ? String(Number(v.toFixed(6))) : String(v);

const fmtDur = (ms: number) =>
  ms < 60_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60_000)} 分钟`;

export function SweepRunner({
  paramPaths,
  defaultRange,
  maxPoints,
}: {
  /** 可选轴 = 当前配置里的纯量路径。不让用户手打，打错了要跑完才知道 */
  paramPaths: string[];
  defaultRange: { from: string; to: string };
  maxPoints: number;
}) {
  // 表单与运行态跨卸载保留（components/sticky-state.ts）：切抽屉页签再切回来，进度与取消按钮还在
  const [from, setFrom] = useStickyState("sweep:from", defaultRange.from);
  const [to, setTo] = useStickyState("sweep:to", defaultRange.to);
  const [cash, setCash] = useStickyState("sweep:cash", "100000");
  const [axes, setAxes] = useStickyState<AxisDraft[]>("sweep:axes", [
    { path: paramPaths[0] ?? "", values: "" },
    { path: paramPaths[1] ?? "", values: "" },
  ]);
  const [busy, setBusy] = useStickyState("sweep:busy", false);
  const [msg, setMsg] = useStickyState<Msg>("sweep:msg", null);
  const [report, setReport] = useStickyState<SweepReport | null>("sweep:report", null);
  /** 实测单点耗时（毫秒）。null = 还没测 */
  const [perPointMs, setPerPointMs] = useStickyState<number | null>("sweep:perPointMs", null);
  /** 扫描进度：第几个点 / 该点第几个交易日 */
  const [prog, setProg] = useStickyState<{ point: number; points: number; day: number; days: number; date: string }>(
    "sweep:prog", { point: 0, points: 0, day: 0, days: 0, date: "" }
  );
  const startedAt = stickyRef("sweep:startedAt", 0);
  // 取消靠中断请求：服务端在两个交易日之间停手，不会留下跑一半的热力图
  const abortRef = stickyRef<AbortController | null>("sweep:abort", null);
  /** 跑完让存档列表立刻重画 —— 与删档、单次回测共用同一段刷新逻辑 */
  const { refresh: refreshArchive } = useArchiveRefresh();

  const parsed = useMemo(
    () => axes.map((a) => ({ path: a.path, r: parseValues(a.values) })),
    [axes]
  );
  const badAxis = parsed.find((p) => !p.r.ok);
  const counts = parsed.map((p) => (p.r.ok ? p.r.values.length : 0));
  const points = counts.every((c) => c >= 2) ? counts.reduce((a, b) => a * b, 1) : 0;
  const overCap = points > maxPoints;
  const dupPath = new Set(axes.map((a) => a.path)).size !== axes.length;
  const canRun =
    !busy && points >= 4 && !overCap && !dupPath && badAxis === undefined && from !== "" && to !== "";
  const estMs = perPointMs === null || points === 0 ? null : perPointMs * points;

  /**
   * 测速：拿当前区间跑**一次**普通回测并计时。
   *
   * 为什么必须实测而不是给个经验值：单点耗时几乎全由区间长度决定 ——
   * 实测过 2026-06-01~06-30 是约 34 秒/点，36 点就是 20 分钟同步阻塞；
   * 换成 5 天区间可能 3 秒/点，同样 36 点两分钟就完。
   * 点数上限拦不住这件事，只有"先量一次再乘"能。
   */
  async function measure() {
    setBusy(true);
    setMsg(null);
    const t0 = performance.now();
    try {
      const r = await fetch("/api/backtest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from, to, initialCash: Number(cash) }),
      });
      // 测速这一次本身就是一次真回测，同样走流；进度顺便显示出来
      const outcome = await readNdjson(r, ev => {
        if (ev.phase === "day") {
          setProg({ point: 1, points: 1, day: Number(ev.done ?? 0), days: Number(ev.total ?? 0), date: String(ev.date ?? "") });
        }
      });
      const ms = performance.now() - t0;
      if (outcome.kind === "rejected") {
        setMsg({ kind: "err", text: `测速失败：${outcome.error}` });
        return;
      }
      if (outcome.last?.phase !== "done") {
        setMsg({ kind: "err", text: `测速失败：${String(outcome.last?.reason ?? "未收到结束消息")}` });
        return;
      }
      setPerPointMs(ms);
      // 测速本身就是一次真回测，存档里也多了一份 —— 列表要跟着变
      const listed = await refreshArchive();
      setMsg({
        kind: "ok",
        text: `单点实测 ${(ms / 1000).toFixed(1)} 秒（这一次也是一次真回测）`
          + (listed ? "" : "，但存档列表没取到 —— 刷新页面可见"),
      });
    } catch (e) {
      setMsg({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function run() {
    // 已有一个在跑就不开新的。服务端也挡（409，回测与扫描共用一把锁），这里挡是为了不白发请求
    if (abortRef.current !== null) return;
    const ac = new AbortController();
    abortRef.current = ac;
    startedAt.current = Date.now();
    setBusy(true);
    setMsg(null);
    setReport(null);
    setProg({ point: 0, points: 0, day: 0, days: 0, date: "" });
    const grid: Record<string, Array<number | boolean>> = {};
    for (const p of parsed) if (p.r.ok) grid[p.path] = p.r.values;
    try {
      const r = await fetch("/api/backtest/sweep", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from, to,
          initialCash: Number(cash),
          grid,
          axisX: axes[0].path,
          axisY: axes[1].path,
        }),
        signal: ac.signal,
      });
      const outcome = await readNdjson(r, ev => {
        if (ev.phase === "point") {
          setProg({
            point: Number(ev.point ?? 0), points: Number(ev.points ?? 0),
            day: Number(ev.day ?? 0), days: Number(ev.days ?? 0), date: String(ev.date ?? ""),
          });
        }
      });
      if (outcome.kind === "rejected") {
        setMsg({ kind: "err", text: outcome.error });
        return;
      }
      const last = outcome.last;
      // 结论只能从消息体里读：流式响应的状态码在第一个字节就定死了
      if (last?.phase === "done") {
        const rep = last.report as SweepReport;
        setReport(rep);
        // 扫描跑了几小时，结果必须立刻出现在存档表里 —— 等整页刷新才看见，
        // 那份列表和"我这几小时白跑了"在界面上没有区别
        const listed = await refreshArchive();
        setMsg({
          kind: "ok",
          text: `扫完 ${rep.evaluated} 个点`
            + (listed ? "" : "，但存档列表没取到 —— 刷新页面可见"),
        });
      } else if (last?.phase === "aborted") {
        setMsg({ kind: "err", text: String(last.reason ?? "已取消") });
      } else {
        setMsg({ kind: "err", text: String(last?.reason ?? "扫描中断，未收到结束消息") });
      }
    } catch (e) {
      // 自己点的取消不算错误
      setMsg({ kind: "err", text: (e as Error).name === "AbortError" ? "已取消" : (e as Error).message });
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-0.5">
          <span className="text-ink-3 text-[11px]">起</span>
          {/* 与 LabRunner 同一个控件：扫描的每个点都是一次完整回测，区间选错的代价一样 */}
          <DateInput
            className="w-36"
            value={from}
            onChange={setFrom}
            min={defaultRange.from}
            max={to || defaultRange.to}
          />
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-ink-3 text-[11px]">止</span>
          <DateInput
            className="w-36"
            value={to}
            onChange={setTo}
            min={from || defaultRange.from}
            max={defaultRange.to}
          />
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-ink-3 text-[11px]">初始资金</span>
          <input className={`${inputCls} w-24`} value={cash} onChange={(e) => setCash(e.target.value)} />
        </label>
      </div>

      {axes.map((a, i) => (
        <div key={i} className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-0.5">
            <span className="text-ink-3 text-[11px]">{i === 0 ? "x 轴参数" : "y 轴参数"}</span>
            <select
              className="bg-panel-2 border border-line rounded-sm px-1 py-0.5 text-[12px] text-ink w-64"
              value={a.path}
              onChange={(e) =>
                setAxes((prev) => prev.map((x, k) => (k === i ? { ...x, path: e.target.value } : x)))
              }
            >
              {paramPaths.map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-ink-3 text-[11px]">取值（逗号分隔，2~6 个）</span>
            <input
              className={`${inputCls} w-56`}
              placeholder="0.6, 0.7, 0.8"
              value={a.values}
              onChange={(e) =>
                setAxes((prev) => prev.map((x, k) => (k === i ? { ...x, values: e.target.value } : x)))
              }
            />
          </label>
          <span className="text-ink-3 text-[11px]">{counts[i]} 个取值</span>
        </div>
      ))}

      <div className="flex flex-wrap items-center gap-2">
        <button className={btnCls} disabled={busy || from === "" || to === ""} type="button" onClick={() => void measure()}>
          测速（跑 1 次回测）
        </button>
        <button
          className={btnCls}
          disabled={!canRun}
          type="button"
          onClick={() => {
            if (estMs !== null && estMs > 5 * 60_000) {
              if (!confirm(
                `预计 ${fmtDur(estMs)}。期间可以随时点"取消"停下来，但刷新页面会丢掉进度条`
                + `（扫描本身仍在服务端跑，得回来再取消）。继续？\n`
                + `想更快就缩短区间或减少取值个数。`
              )) return;
            }
            void run();
          }}
        >
          {busy ? "扫描中…" : "开始扫描"}
        </button>
        {busy ? (
          <button
            type="button"
            onClick={() => abortRef.current?.abort()}
            className="border border-danger/60 rounded-sm px-2 py-1 text-[12px] text-danger hover:bg-danger/10"
          >
            取消
          </button>
        ) : null}
        <span className={overCap ? "text-danger text-[11px]" : "text-ink-3 text-[11px]"}>
          {points} 个网格点 / 上限 {maxPoints}
          {overCap ? " —— 超了，减少取值个数" : "，每点一次完整回测"}
        </span>
        <span className={estMs !== null && estMs > 5 * 60_000 ? "text-warn text-[11px]" : "text-ink-3 text-[11px]"}>
          {perPointMs === null
            ? "耗时未知 —— 先测速。单点耗时几乎只由区间长度决定，点数上限拦不住它"
            : `预计 ${estMs === null ? "—" : fmtDur(estMs)}（单点 ${(perPointMs / 1000).toFixed(1)}s × ${points}）`}
        </span>
        {badAxis !== undefined && !badAxis.r.ok ? (
          <span className="text-danger text-[11px]">取值 “{badAxis.r.bad}” 不是数字或 true/false</span>
        ) : null}
        {dupPath ? <span className="text-danger text-[11px]">两条轴选了同一个参数</span> : null}
        {msg !== null ? (
          <span className={msg.kind === "ok" ? "text-down text-[12px]" : "text-danger text-[12px]"}>
            {msg.text}
          </span>
        ) : null}
      </div>

      <SweepProgress busy={busy} prog={prog} startedAt={startedAt.current} />

      <p className="text-ink-3 text-[11px]">
        扫描在服务端逐个交易日跑，随时可以取消；{maxPoints} 点上限仍在 —— 每点是一次完整回测。
        切到别的页签再回来，进度与取消按钮还在；刷新或关闭页面会中断扫描。
        非法参数组合（越界值等）会在开跑**之前**整体拒绝，不会跑一半留下缺格的图。
      </p>

      {report !== null ? <SweepResult r={report} /> : null}
    </div>
  );
}

function SweepResult({ r }: { r: SweepReport }) {
  const flat = r.heatmap.cells.flat().filter((c): c is number => c !== null);
  const lo = Math.min(...flat);
  const hi = Math.max(...flat);
  /** 颜色只表达"在本次扫描内的相对高低"，不跨扫描比较 —— 跨图比颜色会看出不存在的结论 */
  const shade = (v: number | null) => {
    if (v === null) return { background: "transparent" };
    const t = hi === lo ? 0.5 : (v - lo) / (hi - lo);
    return { background: `color-mix(in srgb, var(--color-down) ${Math.round(t * 70)}%, transparent)` };
  };
  const bestX = r.best.params[r.heatmap.axisX];
  const bestY = r.best.params[r.heatmap.axisY];

  return (
    <div className="flex flex-col gap-2 mt-1">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[12px]">
        <span className="text-ink-3">最优 Calmar</span>
        <span className="num text-ink">{r.best.metrics.calmar.toFixed(3)}</span>
        {/* 去水后：扣掉"试了 N 次"送的那部分运气。这是真正该拿去下结论的数，
            和最优 Calmar 并排 —— 只印最优那个等于把挑选动作的成绩算成策略的本事 */}
        <span className="text-ink-3">去水后</span>
        <span className={`num ${r.selection.overfitSuspected ? "text-danger" : "text-ink"}`}>
          {r.selection.deflated.toFixed(3)}
        </span>
        <span className="text-ink-3">峰陡度</span>
        <span className={r.peak.overfitRisk ? "num text-danger" : "num text-ink"}>
          {r.peak.sharpness.toFixed(3)}
        </span>
        {r.peak.overfitRisk ? (
          <span className="text-danger border border-danger/60 rounded px-1">
            过拟合风险：邻域均值 {r.peak.neighbourMeanCalmar.toFixed(3)}，只有这一点好
          </span>
        ) : (
          <span className="text-ink-3">邻域均值 {r.peak.neighbourMeanCalmar.toFixed(3)}</span>
        )}
        <span className="text-ink-3">覆盖率</span>
        <span className={r.coverage.coverage < 0.9 ? "num text-warn" : "num text-ink"}>
          {(r.coverage.coverage * 100).toFixed(1)}%
        </span>
        <span className="text-ink-3">缺口 {r.coverage.gapDays} 天</span>
      </div>

      {/*
        去水后的解释必须写在数字旁边：光看见"去水后 −0.29"没人知道那是什么，
        而不知道的数字不会改变任何判断，等于没印。
      */}
      <p className={r.selection.overfitSuspected ? "text-danger text-[11px]" : "text-ink-3 text-[11px]"}>
        {r.selection.note}
        {r.selection.overfitSuspected
          ? " 也就是说：这些参数里挑出来的最好成绩，没有超过「光靠挑」能给的高度 —— 它更像是试出来的，不是找出来的。"
          : " 峰陡度看形状（旁边是不是悬崖），去水看次数（挑了多少次），两个都要看。"}
      </p>
      <PboLine pbo={r.pbo} />

      {r.coverage.coverage < 0.9 ? (
        <p className="text-warn text-[11px]">
          覆盖率不足 90%，这张图的颜色深浅不能当结论 ——
          覆盖率 60% 的 Calmar 3.0 不如覆盖率 99% 的 1.5。
        </p>
      ) : null}

      <div className="overflow-x-auto">
        <table className="dense">
          <thead>
            <tr>
              <th className="text-ink-3">
                {r.heatmap.axisY} \ {r.heatmap.axisX}
              </th>
              {r.heatmap.x.map((xv, xi) => (
                <th key={xi} className="num text-right">{fmtAxisValue(xv)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {r.heatmap.y.map((yv, yi) => (
              <tr key={yi}>
                <td className="num text-ink-2">{fmtAxisValue(yv)}</td>
                {r.heatmap.x.map((xv, xi) => {
                  const v = r.heatmap.cells[yi][xi];
                  const isBest = xv === bestX && yv === bestY;
                  return (
                    <td
                      key={xi}
                      className={`num text-right ${isBest ? "text-ink font-medium outline outline-1 outline-down" : "text-ink-2"}`}
                      style={shade(v)}
                      title={v === null ? "未评估" : `Calmar ${v}`}
                    >
                      {v === null ? "—" : v.toFixed(2)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {hi === lo ? (
        <p className="text-warn text-[11px]">
          所有格子的 Calmar 都是 {lo}，**颜色深浅在这张图里没有任何含义** ——
          参数在这个区间内没有区分度（常见成因：区间太短没成交、或指标退化被记成 0，见下方 warnings）。
        </p>
      ) : null}
      <p className="text-ink-3 text-[11px]">
        单元格是该组合的最好 Calmar，颜色只表示**本次扫描内**的相对高低，不跨扫描比较。
        破折号 = 该组合没评估过（不插值、不补零：没做过的实验不画成结论）。描边格 = 最优点。
      </p>

      {r.sensitivity.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="dense">
            <thead>
              <tr>
                <th>轴</th>
                <th>取值</th>
                <th className="text-right">最好 Calmar</th>
                <th className="text-right">平均 Calmar</th>
              </tr>
            </thead>
            <tbody>
              {r.sensitivity.flatMap((s) =>
                s.points.map((p, k) => (
                  <tr key={`${s.axis}-${k}`}>
                    <td className="text-ink-2">{k === 0 ? s.axis : ""}</td>
                    <td className="num">{fmtAxisValue(p.value)}</td>
                    <td className="num text-right text-ink">{p.bestCalmar.toFixed(3)}</td>
                    <td className="num text-right text-ink-2">{p.meanCalmar.toFixed(3)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
          <p className="mt-1 text-ink-3 text-[11px]">
            看**平均**那一列比看最好那列更有用：平均随取值平滑变化 = 这条轴稳；
            只有某一个取值的最好值突出而平均很低 = 那是噪音里的尖峰。
          </p>
        </div>
      ) : null}

      {r.warnings.length > 0 ? (
        <ul className="text-warn text-[11px] leading-5">
          {r.warnings.map((w, k) => (
            <li key={k}>· {w}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * 扫描进度。两层：第几个网格点、该点跑到第几个交易日。
 *
 * 只报点序是不够的：单点四年跨度就要 6 分钟，只看"第 3/36 点"会有六分钟一动不动，
 * 和卡死没有区别。剩余时间按**已完成的点**外推，不按天 ——
 * 每个点的天数相同，用点做单位的估算稳得多。
 */
function SweepProgress({
  busy,
  prog,
  startedAt,
}: {
  busy: boolean;
  prog: { point: number; points: number; day: number; days: number; date: string };
  startedAt: number;
}) {
  if (!busy) return null;

  // 总进度 = 已完成的点 + 当前点内的进度
  const frac = prog.points > 0 && prog.days > 0
    ? ((prog.point - 1) + prog.day / prog.days) / prog.points
    : null;
  const pct = frac === null ? null : Math.round(frac * 100);
  const elapsed = startedAt > 0 ? Date.now() - startedAt : 0;
  const leftSec = frac !== null && frac > 0.02
    ? Math.round((elapsed / frac - elapsed) / 1000)
    : null;
  const fmtLeft = (s: number) =>
    s >= 3600 ? `约 ${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`
      : s >= 60 ? `约 ${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, "0")} 秒`
      : `约 ${s} 秒`;

  return (
    <div className="flex flex-col gap-1">
      <div className="h-1 w-full rounded-sm bg-panel-2 overflow-hidden">
        <div
          className={pct === null ? "h-full w-1/4 bg-info animate-pulse" : "h-full bg-info"}
          style={pct === null ? undefined : { width: `${pct}%` }}
        />
      </div>
      <span className="text-ink-3 text-[11px] num">
        {pct === null
          ? "正在校验网格与取交易日历…"
          : `第 ${prog.point}/${prog.points} 个网格点 · 回放 ${prog.day}/${prog.days} 天`
            + (prog.date ? ` · ${prog.date}` : "")
            + ` · 总进度 ${pct}%`
            + (leftSec !== null ? ` · 预计还需${fmtLeft(leftSec)}` : "")}
      </span>
    </div>
  );
}

/**
 * 过拟合概率一行。三种情况分开说：老结果没算过 / 区间太短算不了 / 算出来了。
 * 混成一句"—"会让人分不清是"没问题"还是"不知道"。
 */
export function PboLine({ pbo }: { pbo: SweepReport["pbo"] }) {
  if (pbo === undefined) {
    return <p className="text-ink-3 text-[11px]">过拟合概率（PBO）：这份结果跑在加入 PBO 之前，没有算过。</p>;
  }
  if (pbo === null) {
    return (
      <p className="text-ink-3 text-[11px]">
        过拟合概率（PBO）：算不了 —— 区间太短（切 8 段后每段不足 5 个交易日）或有效参数组不足 2 组，不编一个数。
      </p>
    );
  }
  return (
    <p className={pbo.overfitSuspected ? "text-danger text-[11px]" : "text-ink-3 text-[11px]"}>
      过拟合概率（PBO）<span className="num">{(pbo.pbo * 100).toFixed(0)}%</span>
      <span className="text-ink-3">（{pbo.blocks} 段 · {pbo.combos} 种样本内/外切法 · {pbo.trials} 组参数）</span>：
      {pbo.note}
    </p>
  );
}

