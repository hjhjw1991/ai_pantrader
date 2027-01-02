"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { fmtNoticeTs } from "@/lib/ui/format";
import { toShanghaiWall } from "@/lib/ui/time";
import { shanghaiDay, shanghaiTs } from "@/lib/data/clock";
import { intradayIntervalMin } from "@/lib/data/schedule";
import { useCollectScan, CollectProgress } from "@/components/CollectScan";
import { dedupeMerge, liveCap, markReadLocal, maxUnreadId, olderCursor, unreadCount } from "@/lib/ui/notice-list";
import { createRefreshCoalescer, type RefreshCoalescer } from "@/lib/ui/refresh-coalescer";

/**
 * 实时条：合并软刷新 + SSE 推送 + 桌面通知 + 立即采集按钮。
 *
 * 三个节奏是**故意不同**的，别合并：
 *   页面刷新   SSE 连着时由 data/notify 驱动（合并成一次），5 分钟兜底；SSE 断了退回 1 分钟
 *   采集轮次   5 分钟   一轮全市场约 45 秒，1 分钟一轮只剩 15 秒余量，一次抖动就叠着跑
 *   SSE 轮询   3 秒     只在真有变化时推，静默期开销是一条 SELECT MAX(ts)
 *
 * 刷新用 router.refresh() 而不是 location.reload()：
 * 前者只重跑 server component，保留滚动位置与展开状态 ——
 * 盘中正看着某只票的明细，被整页重载打回顶部是很烦的。
 */

const REFRESH_MS = 60_000;
/**
 * SSE 连着时，新数据与新通知都会推过来，定时刷新只剩兜底作用（相对时间文案、漏推）。
 * 每分钟整页重算一次纯属白算 —— 在真实库上那是 0.35–2.5 秒的服务端渲染。
 */
const REFRESH_LIVE_MS = 5 * 60_000;
/** 同一个 SSE 轮询里常常 data + 几条 notify 一起到，合并成一次刷新 */
const COALESCE_MS = 1_500;
/** 采集节奏取自时刻表，不手打 —— 时刻表改了这行字必须跟着改 */
const SCAN_MIN = intradayIntervalMin();

/**
 * 铃铛里默认露出的条数。
 *
 * 通知是越积越多的（一个交易日几十条），全量铺开等于把交通事故现场摆到顶栏，
 * 而 90% 的情况人只想看最近那几条。所以：**默认 10 条，剩下的自己点。**
 * 不是截掉，是折叠 —— 且渲染只做前 10 条，翻页前列表一屏就装得下，不用靠 max-height 兜。
 */
const PAGE_SIZE = 10;
/* 会话内保留上限（MAX_KEPT）与合并规则在 lib/ui/notice-list.ts，那里有它和"加载更多"怎么共存的说明 */

type Notice = {
  id: number; ts: string; kind: string;
  severity: "critical" | "warn" | "info";
  title: string; body: string | null;
  /** 已读时间；null = 未读。用于"未读"标记与小红点计数 */
  readAt: string | null;
};

export function LiveBar() {
  const router = useRouter();
  const [live, setLive] = useState(false);
  const [lastEvent, setLastEvent] = useState<string | null>(null);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [collectMsg, setCollectMsg] = useState<string | null>(null);
  /**
   * 桌面通知开关。
   *
   * 初值必须从 Notification.permission 读回来，不能写死 false ——
   * 浏览器权限是持久的，而这个 state 不是：写死 false 的话，授权过的人**每刷新一次页面
   * 就又关掉一次**，按钮还一直显示"开启桌面通知"，于是通知永远不弹。
   * （实测就是这样：notification 表本来也是空的，两个 bug 叠在一起，从没响过。）
   *
   * 用惰性初值而不是 useEffect：服务端渲染没有 Notification，直接读会炸；
   * 惰性初值在客户端首次渲染时求值，正好避开。
   */
  const [notifyOn, setNotifyOn] = useState(
    () => typeof Notification !== "undefined" && Notification.permission === "granted"
  );
  const lastIdRef = useRef(0);
  /** SSE 回调里要能打开铃铛（桌面通知点击），而 openBell 定义在后面且会变 */
  const openBellRef = useRef<() => void>(() => {});
  /**
   * 铃铛里已展开的条数，给 SSE 回调截断用（回调闭包里读不到最新的 revealed state）。
   * 推新通知时不能把人已经翻出来看的旧通知截掉，见 liveCap。
   */
  const revealedRef = useRef(PAGE_SIZE);

  // ── 合并刷新：所有自动触发源都走这里，不直接调 router.refresh() ──
  const coalescerRef = useRef<RefreshCoalescer | null>(null);
  useEffect(() => {
    const c = createRefreshCoalescer({
      refresh: () => router.refresh(),
      delayMs: COALESCE_MS,
      isHidden: () => document.visibilityState === "hidden",
    });
    coalescerRef.current = c;
    const onVis = () => c.onVisible();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      c.dispose();
      coalescerRef.current = null;
    };
  }, [router]);
  const requestRefresh = useCallback(() => coalescerRef.current?.request(), []);

  // ── 兜底定时刷新：SSE 连着 5 分钟，断了 1 分钟 ──
  useEffect(() => {
    const t = setInterval(requestRefresh, live ? REFRESH_LIVE_MS : REFRESH_MS);
    return () => clearInterval(t);
  }, [live, requestRefresh]);

  // ── SSE ──
  useEffect(() => {
    const es = new EventSource(`/api/events?sinceId=${lastIdRef.current}`);
    es.onopen = () => setLive(true);
    es.onerror = () => setLive(false);   // EventSource 自己重连，不手动重建

    es.addEventListener("data", e => {
      const d = JSON.parse((e as MessageEvent).data);
      setLastEvent(d.latestQuoteTs ?? null);
      // 数据变了就软刷新，但不弹通知 —— 数据刷新不需要人做动作
      requestRefresh();
    });

    es.addEventListener("notify", e => {
      const n: Notice = JSON.parse((e as MessageEvent).data);
      lastIdRef.current = Math.max(lastIdRef.current, n.id);
      // 不再截断成 8 条：显示多少由铃铛里的"加载更多"管，这里是数据源不该替 UI 做决定
      setNotices(prev => dedupeMerge(prev, [n], liveCap(revealedRef.current)));
      requestRefresh();
      // 只有 critical / warn 才弹桌面通知（spec §13：只有关键信号才响）。
      // info 也弹的话，用户两天后就会关掉通知权限，等于把 critical 一起弄哑
      if (notifyOn && n.severity !== "info" && typeof Notification !== "undefined"
          && Notification.permission === "granted") {
        const dn = new Notification(n.title, {
          body: n.body ?? undefined,
          // 同一件事重复推送时替换旧通知，不堆一屏
          tag: `pantrader-${n.kind}-${n.id}`,
          requireInteraction: n.severity === "critical",
        } as NotificationOptions);
        // 点桌面通知 = 回到页面并打开铃铛看这条；关铃铛时按已读写库
        dn.onclick = () => { window.focus(); dn.close(); openBellRef.current(); };
      }
    });

    /**
     * 历史回填（连接时一次性推下来，供铃铛与顶栏硬线展示）。
     * 关键：**不弹桌面通知、不触发 router.refresh**。
     * 它和 live 的 notify 分开，正是为了避免每次刷新都把历史重弹一遍 ——
     * 桌面弹窗只在 notify 分支发生，而 notify 现在只承载连接之后新产生的通知。
     */
    es.addEventListener("history", e => {
      const arr: Notice[] = JSON.parse((e as MessageEvent).data);
      setNotices(prev => dedupeMerge(prev, arr, null));
      let max = 0;
      for (const n of arr) if (n.id > max) max = n.id;
      lastIdRef.current = Math.max(lastIdRef.current, max);
    });

    return () => es.close();
  }, [requestRefresh, notifyOn]);

  // 权限只能由用户点击触发（浏览器要求），不能页面一加载就弹
  const enableNotify = useCallback(async () => {
    if (typeof Notification === "undefined") {
      setCollectMsg("此浏览器不支持桌面通知");
      return;
    }
    const p = await Notification.requestPermission();
    setNotifyOn(p === "granted");
    if (p !== "granted") setCollectMsg("桌面通知未授权，关键信号只会显示在页面上");
  }, []);

  // 采集逻辑与候选池那个按钮共用一份：/api/collect 现在是 NDJSON 流，
  // 两处各写一遍解析必然漂移，而漂移的那一份只在少用的入口上炸
  const scan = useCollectScan();

  const [open, setOpen] = useState(false);
  const [revealed, setRevealed] = useState(PAGE_SIZE);
  useEffect(() => { revealedRef.current = revealed; }, [revealed]);
  /** 服务端通知总数。用于算"还有几条"，以及判断该不该显示加载更多 */
  const [total, setTotal] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  /**
   * 历史只拉一次。铃铛反复开关不该反复打服务端 ——
   * 期间漏掉的新通知由 SSE 兜住，不会丢。
   */
  const historyLoadedRef = useRef(false);
  /**
   * 未读数只认持久化的 readAt（见 notice-list 里"已读"一节为什么不再用会话 seen 游标）。
   * 点开铃铛时红点保留，好让人一眼看出哪几条是新的；关上铃铛才写库标已读。
   */
  const unread = unreadCount(notices);
  const btn = "border border-line-2 rounded-sm px-2 py-0.5 text-[11px] hover:bg-panel-2 disabled:opacity-50";

  /** 拉一页更旧的通知。before=0 表示第一页（最新的 PAGE_SIZE 条） */
  const loadOlder = useCallback(async (before: number): Promise<Notice[]> => {
    setLoadingOlder(true);
    setLoadErr(null);
    try {
      const res = await fetch(
        `/api/notifications?limit=${PAGE_SIZE}${before > 0 ? `&before=${before}` : ""}`,
        { cache: "no-store" }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      const items: Notice[] = d.items ?? [];
      // 总数而不是"剩余"：SSE 首推已经给过一批，服务端算的剩余会把重复的那部分算两遍
      setTotal(t => Math.max(t, Number(d.total ?? 0)));
      // 人主动翻出来的旧通知不截断：截了游标就不前进，"加载更多"会原地打转
      setNotices(prev => dedupeMerge(prev, items, null));
      return items;
    } catch {
      // 拿不到历史不许伪装成"没有更多"，否则那条加载更多按钮会静默失效
      setLoadErr("加载失败，重试一下");
      return [];
    } finally {
      setLoadingOlder(false);
    }
  }, []);

  /** 写库标已读到 upToId，并同步本地（立刻消红点，不等刷新） */
  const markReadUpTo = useCallback(async (upToId: number) => {
    if (upToId <= 0) return;
    try {
      const res = await fetch("/api/notifications/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ upToId }),
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const now = shanghaiTs();
      setNotices(prev => markReadLocal(prev, upToId, now));
    } catch {
      setLoadErr("标记已读失败，重试一下");
    }
  }, []);

  const openBell = useCallback(() => {
    setOpen(true);
    if (historyLoadedRef.current) return;
    historyLoadedRef.current = true;
    void loadOlder(0);
  }, [loadOlder]);
  useEffect(() => { openBellRef.current = openBell; }, [openBell]);

  /** 关铃铛 = 看过了：把手上的未读写成已读。之后新推来的 id 更大，不受影响 */
  const closeBell = useCallback(() => {
    setOpen(false);
    void markReadUpTo(maxUnreadId(notices));
  }, [notices, markReadUpTo]);

  const toggleBell = useCallback(() => (open ? closeBell() : openBell()), [open, openBell, closeBell]);

  /** 点铃铛面板外面也算关上（同样标已读）—— 不然一直开着、一直不算看过 */
  const bellRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (bellRef.current && !bellRef.current.contains(e.target as Node)) closeBell();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, closeBell]);

  /** 手动"全部已读"：不必等关铃铛 */
  const markAllRead = useCallback(() => markReadUpTo(maxUnreadId(notices)), [notices, markReadUpTo]);

  /**
   * 还有几条没显示。展示的永远是最新的 revealed 条，所以"没显示"就等于"比它们旧"的
   * 那些 —— 总数减已展示数即可，不必区分哪些拉过哪些没拉过。
   *
   * 取 max(服务端总数, 手上已有条数)：盘中新来的通知先落到 SSE 这边，
   * 而 total 只在翻页时才刷新，只看 total 会漏掉它们（最终表现为底下最后几条点不出来）。
   */
  const hidden = Math.max(0, Math.max(total, notices.length) - revealed);
  const canLoadMore = hidden > 0;
  const loadMore = async () => {
    // 本地已经拿到的先展开（免掉一次往返），不够了再去服务端要下一页
    if (notices.length < revealed + PAGE_SIZE && hidden > 0) {
      await loadOlder(olderCursor(notices));
    }
    setRevealed(r => r + PAGE_SIZE);
  };

  const visible = notices.slice(0, revealed);

  /**
   * 顶栏里的紧凑版：连接状态、立即采集、桌面通知、通知铃。
   * 通知不再平铺在页面上（一早上的买入提醒能占满半屏），收进铃铛；硬线告警（critical）另外常驻显示。
   */
  /**
   * 常驻的硬线告警条只认**今天**的。
   *
   * 铃铛现在会拉历史，一条三天前的 critical 要是能占住这条位置，
   * 就等于顶栏永远挂着一件早就不作数的事 —— 而真正今天破线的那条被挤掉。
   */
  const today = shanghaiDay();
  const critical = notices.filter(n => {
    if (n.severity !== "critical") return false;
    const wall = toShanghaiWall(n.ts);
    return wall !== null && wall.slice(0, 10) === today;
  });
  return (
    <div className="flex items-center gap-2 text-[11px] text-ink-3">
      <span className="flex items-center gap-1" title={`页面 1 分钟自刷 · 采集 ${SCAN_MIN} 分钟一轮`}>
        <span className={live ? "inline-block w-1.5 h-1.5 rounded-full bg-down" : "inline-block w-1.5 h-1.5 rounded-full bg-ink-3"} />
        {live ? "实时" : "未连接"}
        {lastEvent ? <span className="num ml-1 hidden sm:inline">{lastEvent.slice(11, 19)}</span> : null}
      </span>
      {critical.slice(0, 1).map(n => (
        <span key={n.id} className="text-danger max-w-[8rem] md:max-w-[22rem] truncate" title={n.body ?? ""}>⚠ {n.title}</span>
      ))}
      <button className={btn} disabled={scan.busy} onClick={scan.run} type="button">
        {scan.busy ? (scan.total > 0 ? `采集中 ${scan.done}/${scan.total}` : "采集中…") : "立即采集"}
      </button>
      {scan.busy ? <span className="hidden md:block w-40"><CollectProgress s={scan} /></span> : null}
      {collectMsg ? <span className="hidden md:inline text-ink-2">{collectMsg}</span> : null}
      <div className="relative" ref={bellRef}>
        <button type="button" aria-label="通知" onClick={toggleBell}
          className="relative w-7 h-7 flex items-center justify-center rounded-sm hover:bg-panel-2 text-ink-2">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
            <path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
          </svg>
          {unread > 0 ? <span className="absolute -top-0.5 -right-0.5 min-w-4 h-4 px-1 rounded-full bg-danger text-white text-[10px] leading-4 text-center">{unread}</span> : null}
        </button>
        {open ? (
          <div className="absolute right-0 top-8 z-50 w-[min(30rem,calc(100vw-1rem))] flex flex-col bg-panel border border-line-2 rounded-sm shadow-2xl">
            <div className="flex items-center px-3 py-2 border-b border-line text-ink">
              通知
              {unread > 0 ? <span className="ml-2 text-ink-3">{unread} 条未读</span> : null}
              {loadErr ? <span className="ml-2 text-danger">{loadErr}</span> : null}
              {unread > 0 ? (
                <button className={`${btn} ml-2`} onClick={markAllRead} type="button">全部已读</button>
              ) : null}
              {!notifyOn ? (
                <button className={`${btn} ml-auto`} onClick={enableNotify} type="button">开启桌面通知</button>
              ) : <span className="ml-auto text-down">桌面通知已开</span>}
            </div>
            {/* 列表自己滚，加载更多钉在最下面：否则刚过 10 条按钮就被挤到滚动区外面，
                人以为到底了。 */}
            <div className="max-h-[60vh] overflow-y-auto">
              {visible.length === 0 ? (
                <div className="px-3 py-3 text-ink-3">
                  {loadingOlder ? "加载中…" : "还没有任何通知"}
                </div>
              ) : (
                <ul>
                  {visible.map(n => (
                    <li key={n.id} className="px-3 py-2 border-b border-line/60">
                      <div className={n.severity === "critical" ? "text-danger" : n.severity === "warn" ? "text-warn" : "text-ink-2"}>
                        {/* 未读项前面加个红点，一眼区分看没看过；已读的勿扰 */}
                        {n.readAt === null ? <span className="inline-block w-1.5 h-1.5 rounded-full bg-danger mr-1 align-middle" /> : null}
                        {/* 带日期：只看 HH:MM:SS 分不清"今天早上"和"上周二"，
                            而这条通知还作不作数，多半就取决于它多老了 */}
                        <span className="num text-ink-3 mr-1" title={n.ts}>{fmtNoticeTs(n.ts)}</span>{n.title}
                      </div>
                      {n.body ? <div className="text-ink-3 mt-0.5 leading-5">{n.body}</div> : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {canLoadMore ? (
              <button type="button" onClick={loadMore} disabled={loadingOlder}
                className="w-full px-3 py-2 border-t border-line text-[11px] text-ink-2 hover:bg-panel-2 disabled:opacity-50">
                {loadingOlder ? "加载中…" : `加载更多${hidden > 0 ? `（还有 ${hidden} 条）` : ""}`}
              </button>
            ) : visible.length > 0 ? (
              <div className="px-3 py-2 border-t border-line text-[11px] text-ink-3">没有更早的了</div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
