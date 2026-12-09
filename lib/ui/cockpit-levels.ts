import type { CockpitItem } from "@/lib/ui/adapters/cockpit";
import { rel } from "@/lib/ui/cockpit-sort";

/**
 * 作战台上"价位离现价多远"的展示算式：列表行的距离标签、决策卡价位梯的刻度位置。
 * 纯展示，引擎的结论不读这里。
 */

const px = (x: number | null) => (x !== null && Number.isFinite(x) ? x.toFixed(2) : "—");

/**
 * 列表行右下角的距离：持仓看离止损还有多远，候选 / 观察看离触发价还有多远。
 * 纯展示 —— 颜色只是提醒看一眼，不是信号；止损按收盘价判（见 settlement 规则），盘中跌穿不等于已经止损。
 * 阈值（止损 2% / 5%、触发 1%）只决定颜色深浅，引擎的结论不读它。
 */
export function distanceChip(it: CockpitItem): { text: string; tone: string; title: string } | null {
  if (it.group === "持仓") {
    const d = rel(it.stopPx, it.price);
    if (d === null) return null;
    if (d >= 0) return { text: "低于止损", tone: "text-danger", title: `现价 ${px(it.price)} 已在止损 ${px(it.stopPx)} 下方；止损按收盘价判` };
    const room = -d;
    return { text: `距止损 ${(room * 100).toFixed(1)}%`, tone: room < 0.02 ? "text-danger" : room < 0.05 ? "text-warn" : "text-ink-3", title: `止损 ${px(it.stopPx)}，再跌 ${(room * 100).toFixed(1)}% 触及` };
  }
  const d = rel(it.triggerPx, it.price);
  if (d === null) return null;
  if (d >= 0) return { text: "已到价", tone: "text-up", title: `现价 ${px(it.price)} 已在触发价 ${px(it.triggerPx)} 及以下` };
  const room = -d;
  return { text: `距触发 ${(room * 100).toFixed(1)}%`, tone: room < 0.01 ? "text-info" : "text-ink-3", title: `触发价 ${px(it.triggerPx)}，再回落 ${(room * 100).toFixed(1)}% 到价` };
}

/**
 * 刻度位置：把几个价按真实比例放到 0–100%，两头各留 6% 空白，免得端点贴边。
 * 只有一个价（或几个价相等）时都放中间。纯函数，测试直接调。
 */
export function ladderPos(values: number[]): (v: number) => number {
  const lo = Math.min(...values), hi = Math.max(...values);
  if (!(hi > lo)) return () => 50;
  return (v) => 6 + ((v - lo) / (hi - lo)) * 88;
}

