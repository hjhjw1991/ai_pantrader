"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { busyVisible, isTrackedLinkClick } from "@/lib/ui/busy";

/**
 * 全局"在等服务端"提示：顶部一条细进度条 + 右下角「加载中」+ 标签页标题前加 ⏳ + 鼠标转圈。
 *
 * 为什么要有：作战台每次重算 ~0.2–0.5s（正式库更久），数据库读取是同步的，
 * 期间点抽屉、关抽屉、按 r 刷新都在排队。之前界面在这段时间里一动不动，
 * 分不清是慢、是没点中、还是挂了 —— 于是又点一次，把事情弄得更糟。
 *
 * 三个来源，任一在等就亮：
 *   1. 站内链接点击：捕获阶段记下"点了一个要换 URL 的链接"，URL 一变（= 新页面已提交）就灭。
 *      不在这里拦截导航本身 —— Link 自己的 onClick（比如侧边栏再点一次 = 关抽屉）照常工作。
 *   2. 程序导航：push / refresh 走 useBusyNav()，包在 transition 里，isPending 就是真实的等待。
 *   3. 组件自己的 transition（表单提交后刷新、抽屉页签）：useReportBusy(pending) 报上来。
 *
 * 自动刷新（实时条 SSE / 兜底定时）**不**报：那是后台换数，旧画面一直可用，人没在等它。
 * 快于 SHOW_DELAY_MS 的不显示，免得每次点击都闪一下。
 */

const SHOW_DELAY_MS = 150;
/** 点了链接但 URL 一直没变（被 onClick 拦了、导航失败）时的兜底熄灭 */
const LINK_TIMEOUT_MS = 15_000;

type BusyCtx = {
  push: (href: string) => void;
  refresh: () => void;
  report: (id: symbol, on: boolean) => void;
};

const Ctx = createContext<BusyCtx | null>(null);

/** push / refresh 并且让全局提示知道在等。拿不到 provider 时退回普通 router（测试、孤立渲染） */
export function useBusyNav(): { push: (href: string) => void; refresh: () => void } {
  const v = useContext(Ctx);
  const router = useRouter();
  return useMemo(() => v ?? {
    push: (href: string) => router.push(href, { scroll: false }),
    refresh: () => router.refresh(),
  }, [v, router]);
}

/** 组件自己的 pending（useTransition / 提交中）报给全局提示 */
export function useReportBusy(pending: boolean): void {
  const v = useContext(Ctx);
  const id = useRef(Symbol("busy")).current;
  useEffect(() => {
    if (!v) return;
    v.report(id, pending);
    return () => v.report(id, false);
  }, [v, id, pending]);
}

export function BusyProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const here = pathname + (sp.toString() ? `?${sp.toString()}` : "");

  const [navPending, startNav] = useTransition();
  const [linkSince, setLinkSince] = useState<number | null>(null);
  const [reported, setReported] = useState<ReadonlySet<symbol>>(new Set());

  // URL 变了 = 链接导航已提交
  useEffect(() => { setLinkSince(null); }, [here]);

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (isTrackedLinkClick(e, window.location)) setLinkSince(Date.now());
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  useEffect(() => {
    if (linkSince === null) return;
    const t = setTimeout(() => setLinkSince(null), LINK_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [linkSince]);

  const report = useCallback((id: symbol, on: boolean) => {
    setReported(prev => {
      if (prev.has(id) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(id); else next.delete(id);
      return next;
    });
  }, []);

  const value = useMemo<BusyCtx>(() => ({
    push: href => startNav(() => router.push(href, { scroll: false })),
    refresh: () => startNav(() => router.refresh()),
    report,
  }), [router, report]);

  const busy = navPending || linkSince !== null || reported.size > 0;
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!busy) { setShown(false); return; }
    const t = setTimeout(() => setShown(true), SHOW_DELAY_MS);
    return () => clearTimeout(t);
  }, [busy]);
  const visible = busyVisible(busy, shown);

  // 标签页标题与鼠标：切到别的标签页 / 盯着别处时也看得出在等
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("pt-busy", visible);
    if (!visible) return;
    const mark = "⏳ ";
    if (!document.title.startsWith(mark)) document.title = mark + document.title;
    return () => {
      root.classList.remove("pt-busy");
      if (document.title.startsWith(mark)) document.title = document.title.slice(mark.length);
    };
  }, [visible]);

  return (
    <Ctx.Provider value={value}>
      {children}
      {visible ? (
        <div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 top-0 z-[70]">
          <div className="h-[2px] w-full overflow-hidden bg-info/20">
            <div className="pt-busy-bar h-full w-1/3 bg-info" />
          </div>
          {/* 放右下角，像浏览器状态栏：右上角是抽屉的「关闭」按钮，不能盖住 */}
          <span className="fixed bottom-3 right-3 flex items-center gap-1.5 rounded-sm border border-line-2 bg-panel-2 px-2.5 py-1 text-[12px] text-ink-2 shadow-lg">
            <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-info border-t-transparent" aria-hidden />
            加载中…
          </span>
        </div>
      ) : null}
    </Ctx.Provider>
  );
}
