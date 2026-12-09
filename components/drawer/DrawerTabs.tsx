"use client";

import { useState, useTransition, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useReportBusy } from "@/components/shell/BusyIndicator";

/**
 * 抽屉里的页签。**只有当前页签在服务端渲染**，内容由调用方按 `?tab=` 选好传进来。
 *
 * 以前两页都渲染、用 hidden 藏掉一页：切页签不回服务端，但代价是每次软刷新
 * （SSE 推数据、通知、兜底定时器）都把没人看的那一页也重算一遍 —— 台账那一页
 * 带着整个回测实验室。刷新远比切页签频繁，所以换成：切页签走一次地址变更，
 * 平时的刷新只算眼前这一页。切换期间按钮先高亮、内容半透明，不让人以为没点上。
 */
export function DrawerTabs({ labels, active, children }: {
  labels: string[];
  active: number;
  children: ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [pending, startTransition] = useTransition();
  useReportBusy(pending);
  const [target, setTarget] = useState(active);
  const shown = pending ? target : active;

  const go = (k: number) => {
    if (k === active) return;
    setTarget(k);
    startTransition(() => router.replace(`${pathname}?tab=${k}`, { scroll: false }));
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-1 border-b border-line">
        {labels.map((label, k) => (
          <button key={label} type="button" onClick={() => go(k)}
            className={`px-3 py-1.5 text-[13px] -mb-px border-b-2 ${k === shown ? "border-info text-ink" : "border-transparent text-ink-2 hover:text-ink"}`}>
            {label}
          </button>
        ))}
      </div>
      <div className={pending ? "opacity-50 transition-opacity" : undefined} aria-busy={pending}>
        {children}
      </div>
    </div>
  );
}
