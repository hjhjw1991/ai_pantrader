import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRefreshCoalescer } from "@/lib/ui/refresh-coalescer";

/**
 * Every refresh re-renders the whole dashboard on the server (0.35–2.5 s on a real DB).
 * Several triggers (SSE data, each SSE notify, fallback timer) used to fire one refresh
 * each; a burst of notifications became a burst of full re-renders.
 */
describe("createRefreshCoalescer", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a burst of requests within the window becomes one refresh", () => {
    const refresh = vi.fn();
    const c = createRefreshCoalescer({ refresh, delayMs: 1500, isHidden: () => false });
    c.request(); c.request(); c.request();
    vi.advanceTimersByTime(1499);
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("requests after a refresh start a new window", () => {
    const refresh = vi.fn();
    const c = createRefreshCoalescer({ refresh, delayMs: 1000, isHidden: () => false });
    c.request();
    vi.advanceTimersByTime(1000);
    c.request();
    vi.advanceTimersByTime(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("a hidden tab defers the refresh until it becomes visible, then refreshes once", () => {
    const refresh = vi.fn();
    let hidden = true;
    const c = createRefreshCoalescer({ refresh, delayMs: 500, isHidden: () => hidden });
    c.request(); c.request();
    vi.advanceTimersByTime(5000);
    expect(refresh).not.toHaveBeenCalled();
    hidden = false;
    c.onVisible();
    expect(refresh).toHaveBeenCalledTimes(1);
    c.onVisible();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("onVisible with nothing pending does not refresh", () => {
    const refresh = vi.fn();
    const c = createRefreshCoalescer({ refresh, delayMs: 500, isHidden: () => false });
    c.onVisible();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("dispose cancels a pending refresh", () => {
    const refresh = vi.fn();
    const c = createRefreshCoalescer({ refresh, delayMs: 500, isHidden: () => false });
    c.request();
    c.dispose();
    vi.advanceTimersByTime(1000);
    expect(refresh).not.toHaveBeenCalled();
  });
});
