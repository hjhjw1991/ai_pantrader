import { err, ok, parseQuery } from "@/lib/ui/api";
import { CodeSchema } from "@/lib/ui/validate";
import { openRead } from "@/lib/ui/db";
import { liveBuyPoints } from "@/lib/ui/adapters/buy-points";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** 现算某只票的三类买点（恐慌 / 共振 / 确认），盘中接新浪实时日线 */
export async function GET(req: Request) {
  const code = parseQuery(req.url, "code", CodeSchema);
  if (!code.ok) return code.res;
  const r = openRead();
  if (!r.ok) return err(503, r.why.kind === "missing" ? `数据库不存在：${r.why.path}` : `数据库打不开：${r.why.detail}`);
  try {
    return ok(await liveBuyPoints(r.db, code.value));
  } catch (e) {
    return err(500, `买点计算失败：${(e as Error).message}`);
  }
}
