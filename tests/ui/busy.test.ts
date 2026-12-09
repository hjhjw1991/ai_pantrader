import { describe, expect, it } from "vitest";
import { busyVisible, isTrackedLinkClick } from "@/lib/ui/busy";

/** 只造判断要用到的那几个字段：vitest 跑在 node 下，没有 DOM */
function anchor(href: string, attrs: Record<string, string> = {}) {
  const all: Record<string, string> = { href, ...attrs };
  const a = {
    getAttribute: (k: string) => all[k] ?? null,
    hasAttribute: (k: string) => k in all,
  };
  // 点中的是链接里的图标 / 文字：closest 往上找到 a
  return { closest: (s: string) => (s === "a[href]" ? a : null) };
}
const click = (target: unknown, over: Partial<MouseEvent> = {}) => ({
  button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false,
  target: target as EventTarget, ...over,
});
const loc = { origin: "http://localhost:3111", pathname: "/", search: "" };

describe("isTrackedLinkClick", () => {
  it("站内换页的链接算", () => {
    expect(isTrackedLinkClick(click(anchor("/market")), loc)).toBe(true);
    expect(isTrackedLinkClick(click(anchor("/positions?fill=600000&side=sell")), loc)).toBe(true);
  });
  it("指向当前页、只改 hash 的不算（否则提示挂到超时）", () => {
    expect(isTrackedLinkClick(click(anchor("/")), loc)).toBe(false);
    expect(isTrackedLinkClick(click(anchor("#x")), loc)).toBe(false);
    expect(isTrackedLinkClick(click(anchor("/market")), { ...loc, pathname: "/market" })).toBe(false);
  });
  it("新标签页 / 外站 / 下载 / 已被拦下的不算", () => {
    expect(isTrackedLinkClick(click(anchor("/market"), { metaKey: true }), loc)).toBe(false);
    expect(isTrackedLinkClick(click(anchor("/market"), { button: 1 }), loc)).toBe(false);
    expect(isTrackedLinkClick(click(anchor("/market", { target: "_blank" })), loc)).toBe(false);
    expect(isTrackedLinkClick(click(anchor("https://www.tradingview.com/")), loc)).toBe(false);
    expect(isTrackedLinkClick(click(anchor("/api/export", { download: "" })), loc)).toBe(false);
    expect(isTrackedLinkClick(click(anchor("/market"), { defaultPrevented: true }), loc)).toBe(false);
  });
  it("没点在链接上不算", () => {
    expect(isTrackedLinkClick(click({ closest: () => null }), loc)).toBe(false);
    expect(isTrackedLinkClick(click(null), loc)).toBe(false);
  });
});

describe("busyVisible", () => {
  it("过了延迟且还在等才显示", () => {
    expect(busyVisible(true, true)).toBe(true);
    expect(busyVisible(true, false)).toBe(false);
    expect(busyVisible(false, true)).toBe(false);
  });
});
