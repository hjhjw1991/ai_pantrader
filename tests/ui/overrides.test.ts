import { describe, it, expect } from "vitest";
import { describeOverrides, parseOverrides, OVERRIDES_MAX } from "@/lib/ui/overrides";

describe("parseOverrides：回测临时参数", () => {
  it("数字、布尔、注释、空行、全角等号", () => {
    const r = parseOverrides("择时.仓位档位.进攻 = 0.6\n\n# 注释\n风控.开关=true\n选股.上限＝8 # 行尾注释");
    expect(r).toEqual({ ok: true, overrides: { "择时.仓位档位.进攻": 0.6, "风控.开关": true, "选股.上限": 8 } });
  });
  it("空文本 = 没有临时参数", () => {
    expect(parseOverrides("  \n")).toEqual({ ok: true, overrides: {} });
  });
  it("坏行报出行号", () => {
    expect(parseOverrides("a=1\nb")).toMatchObject({ ok: false, reason: expect.stringContaining("第 2 行") });
    expect(parseOverrides("a=abc")).toMatchObject({ ok: false, reason: expect.stringContaining("数字或 true/false") });
    expect(parseOverrides("a=")).toMatchObject({ ok: false });
    expect(parseOverrides("a b=1")).toMatchObject({ ok: false, reason: expect.stringContaining("空格") });
    expect(parseOverrides("a=1\na=2")).toMatchObject({ ok: false, reason: expect.stringContaining("重复") });
  });
  it("条数上限", () => {
    const t = Array.from({ length: OVERRIDES_MAX + 1 }, (_, i) => `p${i}=1`).join("\n");
    expect(parseOverrides(t)).toMatchObject({ ok: false });
  });
  it("describeOverrides", () => {
    expect(describeOverrides({ a: 1, b: false })).toBe("a=1，b=false");
  });
});
