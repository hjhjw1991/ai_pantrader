import type Database from "better-sqlite3";
type Db = Database.Database;
import { pinyin } from "pinyin-pro";
import { DRAWERS } from "@/lib/ui/drawers";

/**
 * 键盘精灵的检索与排序。纯函数部分（rankSecurities / matchFunctions）不碰数据库，便于测试。
 *
 * 排序口径（同花顺/通达信的习惯）：代码/名称/拼音首字母完全相同 > 代码前缀 > 名称或首字母开头 > 名称或首字母包含 > 代码中间包含；
 * 已退市的排最后。同档按代码升序，保证同一输入每次顺序一样。
 */
export interface QuickSecurity { code: string; name: string; delisted: boolean }
/** 排序时用的内部行：py = 名称拼音首字母（大写，只留字母数字，"*ST长药" → "STCY"） */
type Ranked = QuickSecurity & { py?: string };

export function initialsOf(name: string): string {
  return pinyin(name, { pattern: "first", toneType: "none", type: "array" }).join("").toUpperCase().replace(/[^A-Z0-9]/g, "");
}
export interface QuickFunction { key: string; title: string; slug: string | null }

function tier(s: Ranked, q: string): number {
  const py = s.py ?? "";
  if (s.code === q || s.name === q || py === q) return 0;
  if (s.code.startsWith(q)) return 1;
  if (s.name.startsWith(q) || (py !== "" && py.startsWith(q))) return 2;
  if (s.name.includes(q) || (py !== "" && py.includes(q))) return 3;
  if (s.code.includes(q)) return 4;
  return -1;
}

export function rankSecurities(rows: Ranked[], q: string, limit = 10): QuickSecurity[] {
  const k = q.trim().toUpperCase();
  if (!k) return [];
  return rows
    .map(s => ({ s, t: tier({ ...s, name: s.name.toUpperCase() }, k) }))
    .filter(x => x.t >= 0)
    .sort((a, b) => Number(a.s.delisted) - Number(b.s.delisted) || a.t - b.t || a.s.code.localeCompare(b.s.code))
    .slice(0, limit)
    .map(x => ({ code: x.s.code, name: x.s.name, delisted: x.s.delisted }));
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
 * 拼音首字母索引：全表 5000 来只，算一遍几十毫秒，进程内缓存 10 分钟（改名、新股隔一阵就能搜到）。
 * 按库文件分开缓存，测试里换库不会串。
 */
type PyRow = { code: string; name: string; py: string; delistDate: string | null };
const PY_TTL_MS = 10 * 60 * 1000;
const pyCache = new WeakMap<Db, { at: number; rows: PyRow[] }>();

function pyIndex(db: Db): PyRow[] {
  const hit = pyCache.get(db);
  if (hit && Date.now() - hit.at < PY_TTL_MS) return hit.rows;
  const rows = (db.prepare(`SELECT code, name, delist_date FROM security`).all() as Array<{ code: string; name: string | null; delist_date: string | null }>)
    .map(r => ({ code: r.code, name: r.name ?? "", py: initialsOf(r.name ?? ""), delistDate: r.delist_date }));
  pyCache.set(db, { at: Date.now(), rows });
  return rows;
}

/**
 * 数据库检索：完全相同的先查（名称"模拟2"别被"模拟2xx"挤出 LIMIT），代码前缀单独查一次
 * （输入 "6" 会命中几千行，混在一起粗筛会把 600000 挤出 LIMIT），名称/代码包含再查一次；
 * 输入里带字母时再从拼音首字母索引里捞。合并去重后交给 rankSecurities 排序。SQL 全部走绑定参数。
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
  const isDelisted = (d: string | null) => d !== null && d <= today;
  const seen = new Map<string, Ranked>();
  for (const r of [...exact, ...byCode, ...byName]) {
    if (!seen.has(r.code)) seen.set(r.code, { code: r.code, name: r.name ?? "", delisted: isDelisted(r.delist_date) });
  }
  if (/[a-z]/i.test(k)) {
    const K = k.toUpperCase();
    for (const r of pyIndex(db)) {
      if (!r.py.includes(K)) continue;
      const prev = seen.get(r.code);
      seen.set(r.code, { code: r.code, name: r.name, delisted: prev?.delisted ?? isDelisted(r.delistDate), py: r.py });
    }
  }
  return rankSecurities([...seen.values()], k, limit);
}
