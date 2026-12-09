"use client";

import { usePathname } from "next/navigation";
import { useBusyNav } from "@/components/shell/BusyIndicator";
import { useEffect, useRef, useState } from "react";
import { openChart, openChartAcrossNav } from "@/components/ChartLink";
import { useDrawerGate } from "@/components/drawer/DrawerGate";
import { drawerAt } from "@/lib/ui/drawers";
import type { QuickFunction, QuickSecurity } from "@/lib/ui/quick-search";

/**
 * 键盘精灵（同花顺 / 通达信 / TradingView 都有的那个框）：任何界面按 / 或 Ctrl/⌘+K 唤出，
 * 敲代码、名称或拼音首字母，↑↓ 选、回车跳。股票 → K 线换成它（在决策列表里的顺带选中那一行）；
 * 功能 → 和侧边栏同号的抽屉。
 *
 * 不用"直接敲数字就弹出"：侧边栏的 0–5 已经是抽屉快捷键，A 股代码又以 0/3/6 开头，两者必然打架。
 * 只做跳转，不做任何决策计算。
 */
type Hit = { kind: "func"; f: QuickFunction } | { kind: "sec"; s: QuickSecurity };

export function KeyWizard() {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [idx, setIdx] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  /** hits 对应的是哪次输入：去抖/请求途中不显示"没有匹配" */
  const [doneFor, setDoneFor] = useState("");
  /** 结果还没回来就按了回车：记下来，等这次输入的结果到了直接跳第一条（快手敲完就回车很常见） */
  const [enterWaiting, setEnterWaiting] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const nav = useBusyNav();
  const pathname = usePathname();
  const { close } = useDrawerGate();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = t?.tagName === "INPUT" || t?.tagName === "TEXTAREA" || t?.tagName === "SELECT" || t?.isContentEditable;
      const cmdK = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k";
      if (cmdK || (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === "/")) {
        e.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (open) { setEnterWaiting(false); setQ(""); setHits([]); setIdx(0); setErr(null); requestAnimationFrame(() => input.current?.focus()); }
  }, [open]);

  // 去抖 120ms；新输入作废旧请求，免得慢的旧结果盖住新的
  useEffect(() => {
    const k = q.trim();
    if (!open || !k) { setHits([]); return; }
    const ac = new AbortController();
    const t = setTimeout(() => {
      fetch(`/api/data/lookup?q=${encodeURIComponent(k)}`, { signal: ac.signal })
        .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((d: { funcs: QuickFunction[]; securities: QuickSecurity[] }) => {
          setHits([...d.funcs.map(f => ({ kind: "func" as const, f })), ...d.securities.map(s => ({ kind: "sec" as const, s }))]);
          setIdx(0); setErr(null); setDoneFor(k);
        })
        .catch(e => { if (!ac.signal.aborted) setErr(String(e instanceof Error ? e.message : e)); });
    }, 120);
    return () => { clearTimeout(t); ac.abort(); };
  }, [q, open]);

  useEffect(() => {
    if (enterWaiting && q.trim() && doneFor === q.trim()) { setEnterWaiting(false); pick(hits[0]); }
  }, [enterWaiting, doneFor, hits]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (h: Hit | undefined) => {
    if (!h) return;
    setOpen(false);
    if (h.kind === "func") {
      if (h.f.slug === null) { if (drawerAt(pathname)) close(); }
      else nav.push(`/${h.f.slug}`);
      return;
    }
    if (drawerAt(pathname)) { close(); openChartAcrossNav({ code: h.s.code }); }
    else openChart({ code: h.s.code });
  };

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[18vh] bg-black/40" onMouseDown={() => setOpen(false)}>
      <div role="dialog" aria-label="键盘精灵" className="w-[420px] bg-panel border border-line-2 shadow-2xl" onMouseDown={e => e.stopPropagation()}>
        <input
          ref={input} value={q} onChange={e => { setQ(e.target.value); setEnterWaiting(false); }} placeholder="代码 / 名称 / 拼音首字母；数字 0–5 跳抽屉"
          className="w-full h-11 px-3 bg-bg text-[15px] text-ink outline-none border-b border-line placeholder:text-ink-3"
          onKeyDown={e => {
            if (e.key === "Escape") { e.preventDefault(); setOpen(false); }
            else if (e.key === "ArrowDown") { e.preventDefault(); setIdx(i => Math.min(hits.length - 1, i + 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setIdx(i => Math.max(0, i - 1)); }
            else if (e.key === "Enter") {
              e.preventDefault();
              // 列表还是上一次输入的结果时不能照着选，否则会跳到别的票
              if (doneFor === q.trim()) pick(hits[idx]); else if (q.trim()) setEnterWaiting(true);
            }
          }}
        />
        <ul className="max-h-[360px] overflow-y-auto py-1 text-[13px]">
          {hits.map((h, i) => (
            <li key={h.kind === "func" ? `f${h.f.key}` : h.s.code}>
              <button type="button" onMouseEnter={() => setIdx(i)} onClick={() => pick(h)}
                className={`w-full flex items-center gap-3 px-3 h-8 text-left ${i === idx ? "bg-panel-2 text-ink" : "text-ink-2"}`}>
                {h.kind === "func" ? (
                  <>
                    <span className="w-14 font-mono text-info">{h.f.key}</span>
                    <span>{h.f.title}</span>
                    <span className="ml-auto text-[11px] text-ink-3">功能</span>
                  </>
                ) : (
                  <>
                    <span className="w-14 font-mono">{h.s.code}</span>
                    <span className={h.s.delisted ? "text-ink-3 line-through" : ""}>{h.s.name}</span>
                    {h.s.delisted ? <span className="ml-auto text-[11px] text-ink-3">已退市</span> : null}
                  </>
                )}
              </button>
            </li>
          ))}
        </ul>
        <div className="px-3 h-7 flex items-center gap-3 border-t border-line text-[11px] text-ink-3">
          {err ? <span className="text-danger">查询失败：{err}</span>
            : q.trim() && doneFor === q.trim() && hits.length === 0 ? <span>没有匹配</span>
            : <span>↑↓ 选择 · 回车跳转 · Esc 关闭</span>}
        </div>
      </div>
    </div>
  );
}
