"use client";

import { useCallback, useSyncExternalStore } from "react";

/**
 * 跨卸载保留的组件状态（同一个浏览器标签页内）。
 *
 * 为什么需要：抽屉页签只渲染当前页（DrawerTabs），切走就卸载。回测 / 扫描是几分钟到几小时的
 * 流式请求，组件卸载了请求还在跑 —— 以前切回来看到的是一个"空闲"的表单：进度没了、
 * 取消按钮没了，再点开始被服务端 409 拒（单飞锁还被那次请求占着），而界面上没有任何办法取消。
 *
 * 做法：状态放模块级 Map，组件用 useSyncExternalStore 订阅。卸载后，还在跑的异步闭包
 * 照样调 setter 写进 Map；重新挂载时直接读到最新进度和 AbortController。
 * 整页刷新会清空 —— 刷新本身会中断 fetch，服务端随之停手，两边一致。
 *
 * 只在浏览器里写：服务端渲染走 getServerSnapshot 返回初值，不碰模块 Map
 * （服务端的模块状态是所有请求共享的）。
 */

const store = new Map<string, unknown>();
const subs = new Map<string, Set<() => void>>();

export function readSticky<T>(key: string, init: T): T {
  if (!store.has(key)) store.set(key, init);
  return store.get(key) as T;
}

export function writeSticky<T>(key: string, next: T | ((prev: T) => T), init: T): void {
  const prev = readSticky(key, init);
  const v = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
  if (Object.is(v, prev)) return;
  store.set(key, v);
  subs.get(key)?.forEach(f => f());
}

export function subscribeSticky(key: string, f: () => void): () => void {
  let s = subs.get(key);
  if (!s) subs.set(key, (s = new Set()));
  s.add(f);
  return () => { s!.delete(f); };
}

/** 测试用 */
export function resetSticky(): void {
  store.clear();
  subs.clear();
}

export function useStickyState<T>(key: string, init: T): [T, (next: T | ((prev: T) => T)) => void] {
  const v = useSyncExternalStore(
    useCallback(f => subscribeSticky(key, f), [key]),
    () => readSticky(key, init),
    () => init,
  );
  // init 只在第一次读时生效；之后以 Map 里为准，不让每次渲染的新初值覆盖掉
  const set = useCallback((n: T | ((p: T) => T)) => writeSticky(key, n, init), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return [v, set];
}

/** 跨卸载保留的 ref（AbortController、开跑时刻这类不触发渲染的东西） */
export function stickyRef<T>(key: string, init: T): { current: T } {
  // 服务端渲染：模块状态跨请求共享，不能往里写
  if (typeof window === "undefined") return { current: init };
  return readSticky(key, { current: init });
}
