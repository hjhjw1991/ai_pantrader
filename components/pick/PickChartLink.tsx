"use client";

import { openChartAcrossNav } from "@/components/ChartLink";
import { useDrawerGate } from "@/components/drawer/DrawerGate";

/**
 * 选股抽屉里的「看图」：K 线在作战台上、被抽屉盖着，所以先关抽屉再换图（同键盘精灵）。
 * 按钮在 <summary> 里：preventDefault 不让这一下顺带展开/收起理由。
 */
export function PickChartLink({ code }: { code: string }) {
  const { close } = useDrawerGate();
  return (
    <button type="button" className="text-info text-[11px] hover:underline px-1" title="关掉抽屉，在作战台 K 线图里看这只"
      onClick={e => { e.preventDefault(); e.stopPropagation(); close(); openChartAcrossNav({ code }); }}>
      看图
    </button>
  );
}
