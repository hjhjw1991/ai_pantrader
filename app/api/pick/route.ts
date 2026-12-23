import { err, ok } from "@/lib/ui/api";
import { dbPath, openRead, writeDb } from "@/lib/ui/db";
import { runInChild, type HeavyRequest } from "@/lib/ui/heavy-child";
import { release, tryAcquire } from "@/lib/ui/heavy";
import { shanghaiTs } from "@/lib/ui/time";
import { runMigrations } from "@/lib/db/migrate";
import { savePickRun, type PickResult } from "@/lib/pick/trend-pick";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 选股抽屉的「选股」按钮：在最新一个交易日收盘上跑一遍趋势票池，存进 pick_run，回新记录的 id。
 *
 * 在重活子进程里跑（全市场每只票读 ~800 根日线，生产库几秒），与回测 / 扫描共用一把锁 ——
 * 它们抢的是同一个 CPU。只是读日线、写一行结果，不改任何策略与台账。
 */
export async function POST() {
  const r = openRead();
  if (!r.ok) {
    return r.why.kind === "missing"
      ? err(503, `数据库不存在：${r.why.path}`)
      : err(503, `数据库打不开（文件存在）：${r.why.path} —— ${r.why.detail}`);
  }

  const lock = tryAcquire("pick", "选股");
  if (!lock.ok) return err(409, lock.reason);
  try {
    const child = await runInChild<HeavyRequest, never, PickResult | { error: string }>(
      { kind: "pick", dbPath: dbPath() },
      { signal: lock.job.abort },
    );
    if (child.kind === "aborted") return err(499, "选股被取消");
    const res = child.value;
    if ("error" in res) return err(422, res.error);

    const w = writeDb();
    try {
      // 网页可能比守护进程先更新：pick_run 表还没建时就地补跑迁移（只加不改，幂等）
      runMigrations(w);
      const id = savePickRun(w, res, shanghaiTs());
      return ok({ id, asOf: res.asOf, nStocks: res.stocks.length, nSectors: res.sectors.length });
    } finally {
      w.close();
    }
  } catch (e) {
    return err(500, `选股失败：${(e as Error).message}`);
  } finally {
    release(lock.job);
  }
}
