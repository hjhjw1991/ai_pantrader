"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useReportBusy } from "@/components/shell/BusyIndicator";

/** 「选股」按钮：跑完跳到新的那一次（?run=id），历史列表随之刷新 */
export function PickRunButton({ asOfHint }: { asOfHint: string | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [pending, startTransition] = useTransition();
  const [msg, setMsg] = useState<string | null>(null);
  useReportBusy(busy || pending);

  async function run() {
    setBusy(true);
    setMsg(null);
    const t0 = Date.now();
    try {
      const r = await fetch("/api/pick", { method: "POST" });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
      setMsg(`选出 ${j.nStocks} 只 · ${j.nSectors} 个行业 · 用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
      // 只发一次导航：同一个 transition 里再叠 router.refresh() 会让两次导航互相取消，
      // transition 永远结束不了（实测卡在「加载中」）。地址换成新 id 本身就会重渲染服务端
      startTransition(() => router.replace(`/pick?run=${j.id}`, { scroll: false }));
    } catch (e) {
      setMsg(`选股失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center gap-3">
      <button type="button" onClick={run} disabled={busy || pending}
        className="border border-info/60 bg-info/15 text-ink rounded-sm px-4 py-1.5 font-medium hover:bg-info/25 disabled:opacity-50">
        {busy ? "正在扫全市场…" : "选股"}
      </button>
      <span className="text-ink-3 text-[11px]">
        {msg ?? (asOfHint ? `将用 ${asOfHint} 收盘的日线；全市场扫一遍约几秒` : "全市场扫一遍约几秒")}
      </span>
    </div>
  );
}
