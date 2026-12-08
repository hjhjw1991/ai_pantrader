/**
 * 重活子进程：回测 / 参数扫描。由 lib/ui/heavy-child.ts 的 runInChild 拉起，不单独运行。
 *
 * 只读打开库，算完把结果经 IPC 发回去；存档仍由网页进程写（写路径只有一条）。
 * 父进程发 abort → 置协作式取消标志 → 回放在两个交易日之间停下 → 回 aborted。
 */
import Database from "better-sqlite3";
import { ReplayAborted, runBacktestAsync, runSweepAsync } from "@/lib/ui/adapters/engines";
import type { HeavyRequest } from "@/lib/ui/heavy-child";

const signal = { aborted: false };
const send = (m: unknown) => { if (process.send) process.send(m); };

async function run(req: HeavyRequest): Promise<void> {
  const db = new Database(req.dbPath, { readonly: true, fileMustExist: true });
  db.pragma("busy_timeout = 3000");
  try {
    const value = req.kind === "backtest"
      ? await runBacktestAsync(db, req.input, { signal, onProgress: p => send({ type: "progress", p }) })
      : await runSweepAsync(db, req.input, { signal, onProgress: p => send({ type: "progress", p }) });
    send({ type: "result", value });
  } catch (e) {
    if (e instanceof ReplayAborted) send({ type: "aborted", done: e.done, total: e.total });
    else send({ type: "error", message: (e as Error).message });
  } finally {
    db.close();
  }
}

process.on("message", (m: { type: string; request?: HeavyRequest }) => {
  if (m.type === "abort") { signal.aborted = true; return; }
  if (m.type === "run" && m.request) {
    run(m.request).finally(() => process.disconnect?.());
  }
});
// 父进程没了（网页重启）就跟着退，不留孤儿跑几小时的扫描
process.on("disconnect", () => { signal.aborted = true; setTimeout(() => process.exit(0), 1000).unref(); });
