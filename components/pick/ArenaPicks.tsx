import { Panel, Tag } from "@/components/Panel";
import { PickChartLink } from "@/components/pick/PickChartLink";
import type { Db } from "@/lib/db";
import { latestArenaSnapshot } from "@/lib/pick/arena-pick";
import { performanceSince } from "@/lib/pick/trend-pick";
import type { ArenaSnapshot } from "@/lib/research/pick-arena";

/**
 * 选股页「多思路选股」：选股擂台各思路在最新收盘日的前 N 只（排雷后），每个思路带上它的历史成绩。
 * 数据由守护进程写研究报告时顺手存下（lib/pick/arena-pick.ts），这里只读。
 * 用户 2026-12-30：不想错失机会，多看几种思路 —— 但每个思路跑没跑赢要摆在名单旁边，免得把没优势的当买入理由。
 */

type Idea = ArenaSnapshot["ideas"][number];
type Stat = Idea["test"];

const pct = (x: number | null | undefined, d = 1) =>
  x === null || x === undefined || !Number.isFinite(x) ? "—" : `${x >= 0 ? "+" : ""}${x.toFixed(d)}%`;
const tone = (x: number | null | undefined) => (x === null || x === undefined ? "text-ink-3" : x > 0 ? "text-up" : x < 0 ? "text-down" : "text-ink-2");
const tStr = (s: Stat) => (s.t === null ? "—" : s.t.toFixed(1));

/** 这个思路的历史结论，一个词 */
function grade(i: Idea, tCrit: number): { label: string; tone: "up" | "info" | "muted" | "down" | "warn" } {
  if (i.control) return { label: "对照（现行风格）", tone: "muted" };
  if (i.test.mean === null || i.test.nDays < 20) return { label: "数据不足", tone: "muted" };
  if (i.verdict === "过线") return { label: `过线（t ≥ ${tCrit.toFixed(2)}）`, tone: "up" };
  if (i.verdict === "接近") return { label: "接近（t ≥ 2）", tone: "info" };
  const m = i.test.mean, t = i.test.t;
  if (m !== null && t !== null && m < 0 && t <= -2) return { label: "显著跑输", tone: "down" };
  return { label: "未见优势", tone: "warn" };
}

function IdeaBlock({ i, tCrit, hold, names, since, open }: {
  i: Idea; tCrit: number; hold: number; names: Map<string, string>;
  since: Map<string, number> | null; open: boolean;
}) {
  const g = grade(i, tCrit);
  const avg = since && i.picks.length > 0
    ? (() => { const xs = i.picks.map(p => since.get(p.code)).filter((x): x is number => x !== undefined); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null; })()
    : null;
  return (
    <details open={open} className="border-b border-line/50 last:border-0 group/idea">
      <summary className="flex flex-wrap md:flex-nowrap items-center gap-x-3 gap-y-0.5 py-1.5 px-1 cursor-pointer list-none hover:bg-panel-2 text-[12px]">
        <span className="text-ink-3 w-3 group-open/idea:rotate-90 transition-transform">›</span>
        <span className="text-ink font-medium w-28 md:w-36 md:shrink-0 truncate">{i.name}</span>
        <span className="md:w-32 md:shrink-0 whitespace-nowrap"><Tag tone={g.tone}>{g.label}</Tag></span>
        <span className="num text-ink-2 md:w-56 md:shrink-0 whitespace-nowrap" title={`主口径：次日尾盘买、持有 ${hold} 天，扣成本、减全市场等权；验证段 = 2025 年起`}>
          <span className="hidden md:inline">验证段 </span><span className={tone(i.test.mean)}>{pct(i.test.mean, 2)}</span>
          <span className="text-ink-3"> t {tStr(i.test)} · {i.test.nDays} 天</span>
        </span>
        <span className="text-ink-3 md:w-14 text-right whitespace-nowrap">{i.picks.length} 只</span>
        {avg !== null ? <span className={`num md:w-24 text-right whitespace-nowrap ${tone(avg)}`} title="这批票选出后至今平均涨跌（后复权）">至今 {pct(avg)}</span> : null}
      </summary>
      <div className="ml-2 md:ml-7 mb-2 text-[11px] overflow-x-auto">
        <p className="text-ink-3 mb-1">
          {i.why}。训练段（~2024）<span className={tone(i.train.mean)}>{pct(i.train.mean, 2)}</span> t {tStr(i.train)}；
          排雷后验证段 <span className={tone(i.testClean.mean)}>{pct(i.testClean.mean, 2)}</span> t {tStr(i.testClean)}
        </p>
        {i.picks.length === 0 ? <p className="text-ink-3">这天没有票符合这个思路。</p> : (
          <table className="text-[12px]">
            <tbody>
              {i.picks.map((p, k) => (
                <tr key={p.code} className="hover:bg-panel-2">
                  <td className="pr-3 num text-ink-3 w-6">{k + 1}</td>
                  <td className="pr-3 num text-ink w-16">{p.code}</td>
                  <td className="pr-3 text-ink w-20 truncate">{names.get(p.code) ?? "—"}</td>
                  <td className="pr-4 num text-ink-2 w-40">{p.basis}</td>
                  {since ? <td className={`pr-3 num w-16 text-right ${tone(since.get(p.code))}`}>{pct(since.get(p.code))}</td> : null}
                  <td><PickChartLink code={p.code} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {i.dropped.length > 0 ? (
          <p className="text-ink-3 mt-1">
            排雷剔掉：{i.dropped.map(d => `${d.code} ${names.get(d.code) ?? ""}（${d.tags.join("、") || "—"}）`).join("；")}
          </p>
        ) : null}
      </div>
    </details>
  );
}

export function ArenaPicks({ db }: { db: Db }) {
  const got = latestArenaSnapshot(db);
  if (got === null) {
    return (
      <Panel title="多思路选股" hint="选股擂台各思路的最新名单">
        <p className="text-ink-3">还没有名单。守护进程每天收盘后（15:10 起）和夜里写研究报告时会顺手生成，开着 pnpm dev 等下一次即可。</p>
      </Panel>
    );
  }
  const { snap, createdAt } = got;
  const codes = [...new Set(snap.ideas.flatMap(i => [...i.picks.map(p => p.code), ...i.dropped.map(d => d.code)]))];
  const names = new Map<string, string>();
  if (codes.length > 0) {
    const q = db.prepare(`SELECT code, name FROM security WHERE code IN (${codes.map(() => "?").join(",")})`);
    for (const r of q.all(...codes) as Array<{ code: string; name: string | null }>) if (r.name) names.set(r.code, r.name);
  }
  const perf = performanceSince(db, snap.asOf, codes);
  const since = perf.market !== null ? perf.byCode : null;
  // 过线 → 接近 → 其余按验证段均值；对照放最后
  const rank = (i: Idea) => (i.control ? 3 : i.verdict === "过线" ? 0 : i.verdict === "接近" ? 1 : 2);
  const ideas = [...snap.ideas].sort((a, b) => rank(a) - rank(b) || (b.test.mean ?? -1e9) - (a.test.mean ?? -1e9));
  const passed = ideas.filter(i => i.verdict === "过线");

  return (
    <Panel title={`多思路选股 · ${snap.asOf} 收盘`}
      hint={`选股擂台 ${snap.ideas.length} 个思路，各取前 10（已排雷）· ${createdAt.slice(0, 16)} 生成`}
      right={since ? <span>至 {perf.latest}：全市场 <span className={tone(perf.market)}>{pct(perf.market)}</span></span> : null}>
      <p className={`text-[11px] mb-2 ${passed.length ? "text-ink-2" : "text-danger"}`}>
        {passed.length
          ? <>过线思路：<b>{passed.map(p => p.name).join("、")}</b>（2025 年起验证段扣成本后仍显著跑赢）。其余只当观察名单。</>
          : <>目前<b>没有思路过线</b>：2025 年起的验证段里，扣 0.15% 成本后没有一个显著跑赢全市场。这些名单是「看看各种思路今天会选什么、别错过机会」，<b>不是买入理由</b>；每个思路旁边的成绩就是它过去的真实表现。</>}
      </p>
      {ideas.map(i => (
        <IdeaBlock key={i.id} i={i} tCrit={snap.tCrit} hold={snap.mainHold} names={names} since={since}
          open={i.verdict === "过线" || i.verdict === "接近"} />
      ))}
    </Panel>
  );
}
