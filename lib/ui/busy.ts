/**
 * 全局等待提示（components/shell/BusyIndicator.tsx）的纯判断部分，单测在 tests/ui/busy.test.ts。
 */

/** 已过延迟且仍在等才显示：busy 先灭的话 shown 残留的那一帧也不显示 */
export function busyVisible(busy: boolean, shown: boolean): boolean {
  return busy && shown;
}

type ClickLike = Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "defaultPrevented"> & {
  target: EventTarget | null;
};
type Loc = Pick<Location, "origin" | "pathname" | "search">;

/**
 * 这次点击会不会触发一次站内换页（值得亮等待提示）。
 *
 * 不算：修饰键 / 中键（新标签页打开）、target=_blank、download、外站、
 * 只改 #hash、指向当前这一页（Link 什么都不做，提示会挂到超时）。
 * 侧边栏"再点一次当前抽屉 = 关掉"走 onClick 拦截，href 就是当前页，自然被排除；
 * 关抽屉的等待由 useBusyNav().push 报。
 */
export function isTrackedLinkClick(e: ClickLike, loc: Loc): boolean {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
  const el = e.target as (Element & { closest?: (s: string) => Element | null }) | null;
  const a = el && typeof el.closest === "function" ? (el.closest("a[href]") as HTMLAnchorElement | null) : null;
  if (!a) return false;
  const tgt = a.getAttribute("target");
  if ((tgt && tgt !== "_self") || a.hasAttribute("download")) return false;
  let url: URL;
  try { url = new URL(a.getAttribute("href")!, loc.origin + loc.pathname + loc.search); } catch { return false; }
  if (url.origin !== loc.origin) return false;
  return url.pathname + url.search !== loc.pathname + loc.search;
}
