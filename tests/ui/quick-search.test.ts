import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "@/lib/db";
import { runMigrations } from "@/lib/db/migrate";
import { initialsOf, matchFunctions, quickSearch, rankSecurities, type QuickSecurity } from "@/lib/ui/quick-search";

const s = (code: string, name: string, delisted = false): QuickSecurity => ({ code, name, delisted });

describe("rankSecurities", () => {
  const rows = [s("000600", "建投能源"), s("600000", "浦发银行"), s("601600", "中国铝业"), s("600519", "贵州茅台"), s("000001", "平安银行")];

  it("代码前缀排在代码中间包含之前", () => {
    expect(rankSecurities(rows, "600").map(r => r.code)).toEqual(["600000", "600519", "000600", "601600"]);
  });

  it("名称开头排在名称包含之前", () => {
    const r = rankSecurities([s("000002", "万科A"), s("600036", "招商银行"), s("601398", "银行工商")], "银行");
    expect(r.map(x => x.code)).toEqual(["601398", "600036"]);
  });

  it("退市的排最后，空输入不返回，结果受 limit 约束", () => {
    const r = rankSecurities([s("600001", "邯郸钢铁", true), s("600002", "齐鲁石化")], "6000");
    expect(r.map(x => x.code)).toEqual(["600002", "600001"]);
    expect(rankSecurities(rows, "  ")).toEqual([]);
    expect(rankSecurities(rows, "6", 2)).toHaveLength(2);
  });

  it("完全相同的名称排第一，哪怕代码更靠后", () => {
    const r = rankSecurities([s("001022", "模拟22"), s("300002", "模拟2"), s("001200", "模拟200")], "模拟2");
    expect(r.map(x => x.code)).toEqual(["300002", "001022", "001200"]);
  });

  it("字母不分大小写", () => {
    expect(rankSecurities([s("000002", "万科A")], "a").map(x => x.code)).toEqual(["000002"]);
  });
});

describe("拼音首字母", () => {
  it("取首字母，多音字按词处理，非字母数字去掉", () => {
    expect(initialsOf("贵州茅台")).toBe("GZMT");
    expect(initialsOf("重庆啤酒")).toBe("CQPJ");
    expect(initialsOf("*ST长药")).toBe("STCY");
    expect(initialsOf("万科A")).toBe("WKA");
  });

  it("首字母完全相同排第一，首字母开头先于包含", () => {
    const rows = [
      { code: "600519", name: "贵州茅台", delisted: false, py: "GZMT" },
      { code: "000001", name: "某某GZMT", delisted: false, py: "MMGZMT" },
      { code: "600000", name: "贵州茅台酒", delisted: false, py: "GZMTJ" },
    ];
    expect(rankSecurities(rows, "gzmt").map(r => r.code)).toEqual(["600519", "600000", "000001"]);
    expect(rankSecurities(rows, "gzmt")[0]).toEqual({ code: "600519", name: "贵州茅台", delisted: false });
  });
});

describe("matchFunctions", () => {
  it("单个数字对应侧边栏同号；按名字也能找", () => {
    expect(matchFunctions("0")).toEqual([{ key: "0", title: "作战台", slug: null }]);
    expect(matchFunctions("3").map(f => f.slug)).toEqual(["market"]);
    expect(matchFunctions("设置").map(f => f.key)).toEqual(["5"]);
    expect(matchFunctions("600519")).toEqual([]);
  });
});

describe("quickSearch（真库）", () => {
  let dir: string;
  let db: ReturnType<typeof openDb>;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "qs-"));
    db = openDb(path.join(dir, "t.db"));
    runMigrations(db);
  });
  afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it("代码前缀不会被大量'包含'命中挤掉；退市按日期判", () => {
    const ins = db.prepare("INSERT INTO security (code, name, board, delist_date) VALUES (?, ?, '主板', ?)");
    // 300 只代码里带 6 但不以 6 开头的，排在 600000 之前（按代码序）
    for (let i = 0; i < 300; i++) ins.run(`00${String(1600 + i).padStart(4, "0")}`, `票${i}`, null);
    ins.run("600000", "浦发银行", null);
    ins.run("600001", "邯郸钢铁", "2009-12-29");
    ins.run("600002", "未来退市", "2099-01-01");
    const r = quickSearch(db, "6000", "2026-12-09", 5);
    expect(r.map(x => [x.code, x.delisted])).toEqual([["600000", false], ["600002", false], ["600001", true]]);
    // 在市的都排在退市前：名称"票6"（名称包含）先于只是代码里带 6 的
    expect(quickSearch(db, "6", "2026-12-09", 3).map(x => x.code)).toEqual(["600000", "600002", "001606"]);
    expect(quickSearch(db, "浦发", "2026-12-09").map(x => x.code)).toEqual(["600000"]);
    expect(quickSearch(db, "pfyh", "2026-12-09").map(x => x.code)).toEqual(["600000"]);
    expect(quickSearch(db, "HD", "2026-12-09").map(x => [x.code, x.delisted])).toEqual([["600001", true]]);
  });
});
