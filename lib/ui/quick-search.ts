import type Database from "better-sqlite3";
type Db = Database.Database;
import { DRAWERS } from "@/lib/ui/drawers";

/**
 * 键盘精灵的检索与排序。纯函数部分（rankSecurities / matchFunctions）不碰数据库，便于测试。
 *
 * 排序口径（同花顺/通达信的习惯）：代码或名称完全相同 > 代码前缀命中 > 名称开头命中 > 名称包含 > 代码中间包含；
 * 已退市的排最后。同档按代码升序，保证同一输入每次顺序一样。
 */
export interface QuickSecurity { code: string; name: string; delisted: boolean }
export interface QuickFunction { key: string; title: string; slug: string | null }

function tier(s: QuickSecurity, q: string): number {
  if (s.code === q || s.name === q) return 0;
  if (s.code.startsWith(q)) return 1;
  if (s.name.startsWith(q)) return 2;
  if (s.name.includes(q)) return 3;
  if (s.code.includes(q)) return 4;
  return -1;
}

export function rankSecurities(rows: QuickSecurity[], q: string, limit = 10): QuickSecurity[] {
  const k = q.trim().toUpperCase();
  if (!k) return [];
  return rows
    .map(s => ({ s, t: tier({ ...s, name: s.name.toUpperCase() }, k) }))
    .filter(x => x.t >= 0)
    .sort((a, b) => Number(a.s.delisted) - Number(b.s.delisted) || a.t - b.t || a.s.code.localeCompare(b.s.code))
    .slice(0, limit)
    .map(x => x.s);
}

/** 功能跳转：单个数字键对应侧边栏同一个数字；也能按抽屉名找（"盘面"、"设置"） */
const FUNCS: QuickFunction[] = [
  { key: "0", title: "作战台", slug: null },
  ...DRAWERS.map(d => ({ key: d.key, title: d.title, slug: d.slug })),
];

export function matchFunctions(q: string): QuickFunction[] {
  const k = q.trim();
  if (!k) return [];
  return FUNCS.filter(f => f.key === k || f.title.includes(k));
}

/**
 * 数据库检索：完全相同的先查（名称"模拟2"别被"模拟2xx"挤出 LIMIT），代码前缀单独查一次（输入 "6" 会命中几千行，混在一起粗筛会把 600000 挤出 LIMIT），
 * 名称/代码包含再查一次，合并去重后交给 rankSecurities 排序。全部走绑定参数，不拼 SQL。
 */
export function quickSearch(db: Db, q: string, today: string, limit = 10): QuickSecurity[] {
  const k = q.trim();
  if (!k) return [];
  type Row = { code: string; name: string | null; delist_date: string | null };
  const exact = db.prepare(`SELECT code, name, delist_date FROM security WHERE code = ? OR name = ?`).all(k, k) as Row[];
  const byCode = db.prepare(`SELECT code, name, delist_date FROM security WHERE code LIKE ? ORDER BY code LIMIT ?`)
    .all(`${k}%`, limit * 2) as Row[];
  const byName = db.prepare(`SELECT code, name, delist_date FROM security WHERE name LIKE ? OR code LIKE ? ORDER BY code LIMIT 200`)
    .all(`%${k}%`, `%${k}%`) as Row[];
  const seen = new Map<string, QuickSecurity>();
  for (const r of [...exact, ...byCode, ...byName]) {
    if (!seen.has(r.code)) seen.set(r.code, { code: r.code, name: r.name ?? "", delisted: r.delist_date !== null && r.delist_date <= today });
  }
  return rankSecurities([...seen.values()], k, limit);
}
