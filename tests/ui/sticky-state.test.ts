import { describe, it, expect, beforeEach } from "vitest";
import { readSticky, writeSticky, subscribeSticky, resetSticky } from "@/components/sticky-state";

describe("sticky-state：组件卸载后状态仍在", () => {
  beforeEach(() => resetSticky());

  it("首次读取用初值，之后以存储为准（初值变了也不覆盖）", () => {
    expect(readSticky("k", 1)).toBe(1);
    writeSticky("k", 5, 1);
    expect(readSticky("k", 999)).toBe(5);
  });

  it("没有订阅者（组件已卸载）时写入照样生效，重新订阅能读到", () => {
    const off = subscribeSticky("busy", () => {});
    off();
    writeSticky("busy", true, false);
    writeSticky<number>("n", p => p + 1, 10);
    expect(readSticky("busy", false)).toBe(true);
    expect(readSticky("n", 0)).toBe(11);
  });

  it("值变了才通知，同值不通知", () => {
    let hits = 0;
    subscribeSticky("x", () => hits++);
    writeSticky("x", 1, 0);
    writeSticky("x", 1, 0);
    expect(hits).toBe(1);
  });
});
