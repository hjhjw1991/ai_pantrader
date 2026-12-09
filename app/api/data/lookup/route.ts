import { z } from "zod";
import { ok, parseQuery, withDb } from "@/lib/ui/api";
import { matchFunctions, quickSearch } from "@/lib/ui/quick-search";
import { today } from "@/lib/data/gap";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 键盘精灵：按代码 / 名称找股，顺带列出功能跳转（0–5 与侧边栏同号）。
 * 关键词只做长度限制，之后作为 LIKE 的绑定参数传入，不拼进 SQL。
 */
const QSchema = z.string().trim().min(1).max(20);

export function GET(req: Request) {
  const q = parseQuery(req.url, "q", QSchema);
  if (!q.ok) return q.res;
  return withDb((db) => ok({ funcs: matchFunctions(q.value), securities: quickSearch(db, q.value, today(), 10) }));
}
