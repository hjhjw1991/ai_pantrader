import { describe, it, expect } from "vitest";
import { fillHref, parsePrefill, type PrefillSource } from "@/lib/ui/fill-prefill";

const src = (o: Partial<PrefillSource>): PrefillSource => ({ code: "600519", group: "候选", tone: "buy", account: null, stopPx: null, ...o });
const back = (href: string, accts = ["A1", "B2"]) => parsePrefill(new URL(href, "http://x").searchParams, accts);

describe("fillHref / parsePrefill", () => {
  it("候选买入：带账户和止损，往返一致", () => {
    const h = fillHref(src({ account: "A1", stopPx: 90.98 }));
    expect(h.startsWith("/positions?")).toBe(true);
    expect(back(h)).toEqual({ code: "600519", side: "buy", accountId: "A1", stopPx: "90.98" });
  });

  it("方向：卖出动作→卖；持仓加仓→买；持仓持有→卖；观察等待→买", () => {
    expect(back(fillHref(src({ group: "持仓", tone: "sell", stopPx: 9 })))).toEqual({ code: "600519", side: "sell" });
    expect(back(fillHref(src({ group: "持仓", tone: "buy" })))?.side).toBe("buy");
    expect(back(fillHref(src({ group: "持仓", tone: "hold" })))?.side).toBe("sell");
    expect(back(fillHref(src({ group: "观察", tone: "wait" })))?.side).toBe("buy");
  });

  it("不认识的一律丢：坏代码整条作废，未知账户/坏止损只丢那一项", () => {
    expect(back("/positions?fill=abc&side=buy")).toBeNull();
    expect(back("/positions")).toBeNull();
    expect(back("/positions?fill=000001&side=buy&acct=ZZ&stop=-1")).toEqual({ code: "000001", side: "buy" });
    expect(back("/positions?fill=000001&side=weird&stop=NaN")).toEqual({ code: "000001", side: "buy" });
  });
});
