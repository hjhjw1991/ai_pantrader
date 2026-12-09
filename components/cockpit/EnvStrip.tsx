"use client";

import { useEffect, useState, type ReactNode } from "react";

/**
 * 作战台顶上那一条：盘面环境压成一行。
 *
 * 以前是四张卡片排一排，占掉第一屏 200 多像素，而每天真正要扫一眼的只有几个字
 * （档位、目标仓位、阶段、涨停数、有没有待批）。现在一行放结论，明细点开在条下面展开，
 * 同一时刻只展开一段 —— 四段同时展开就又回到四张卡片了。
 *
 * 明细内容由服务端渲染好传进来（ReactNode），这里只管开合；Esc 收起。
 */

export interface EnvSeg {
  id: string;
  /** 条上那一格：结论，越短越好 */
  summary: ReactNode;
  /** 点开后的明细；没有就不可点 */
  panel?: ReactNode;
  /** 需要人处理时亮起（待批、数据缺口） */
  alert?: "warn" | "danger";
  title?: string;
}

export function EnvStrip({ segs, right }: { segs: EnvSeg[]; right?: ReactNode }) {
  const [open, setOpen] = useState<string | null>(null);
  const cur = segs.find(s => s.id === open && s.panel) ?? null;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <section className="bg-panel border border-line rounded-sm">
      <div className="flex items-stretch min-h-11 overflow-x-auto">
        {segs.map(s => {
          const on = cur?.id === s.id;
          const edge = s.alert === "danger" ? "shadow-[inset_0_-2px_0_var(--color-danger)]"
            : s.alert === "warn" ? "shadow-[inset_0_-2px_0_var(--color-warn)]" : "";
          const body = <span className="flex items-center gap-2 whitespace-nowrap">{s.summary}</span>;
          return s.panel ? (
            <button key={s.id} type="button" onClick={() => setOpen(on ? null : s.id)} aria-expanded={on} title={s.title}
              className={`px-3 flex items-center gap-1.5 border-r border-line text-left ${edge} ${on ? "bg-panel-2" : "hover:bg-panel-2/60"}`}>
              {body}
              <span className={`text-[12px] leading-none text-ink-3 transition-transform ${on ? "rotate-180" : ""}`} aria-hidden>▾</span>
            </button>
          ) : (
            <div key={s.id} title={s.title} className={`px-3 flex items-center border-r border-line ${edge}`}>{body}</div>
          );
        })}
        {right ? <div className="ml-auto px-3 flex items-center text-[11px] whitespace-nowrap">{right}</div> : null}
      </div>
      {cur ? <div className="border-t border-line p-3 max-h-[50vh] overflow-y-auto">{cur.panel}</div> : null}
    </section>
  );
}
