/**
 * 重活子进程：回测 / 参数扫描 / 选股。由 lib/ui/heavy-child.ts 的 runInChild 拉起，不单独运行。
 *
 * 只读打开库，算完把结果经 IPC 发回去；存档仍由网页进程写（写路径只有一条）。
 * 父进程发 abort → 置协作式取消标志 → 回放在两个交易日之间停下 → 回 aborted。
 */
import Database from "better-sqlite3";
import { ReplayAborted, runBacktestAsync, runSweepAsync } from "@/lib/ui/adapters/engines";
import { runTrendPick } from "@/lib/pick/trend-pick";
import type { HeavyRequest } from "@/lib/ui/heavy-child";

const signal = { aborted: false };
const send = (m: unknown) => { if (process.send) process.send(m); };
/**
 * 最后一条消息要等它真的写出去再断开通道：process.send 是异步的，几十 KB 的报告
 * 超过管道缓冲，紧跟着 disconnect 可能把它截掉 —— 父进程就会把跑完的回测报成"异常退出"。
 */
const sendLast = (m: unknown) => new Promise<void>(res => {
  if (!process.send) return res();
  process.send(m, undefined, {}, () => res());
});

async function run(req: HeavyRequest): Promise<unknown> {
  let db: Database.Database | null = null;
  try {
    db = new Database(req.dbPath, { readonly: true, fileMustExist: true });
    db.pragma("busy_timeout = 3000");
    // 选股只看最新一个交易日，几秒就完，不报进度、不支持中途取消
    const value = req.kind === "pick"
      ? runTrendPick(db)
      : req.kind === "backtest"
        ? await runBacktestAsync(db, req.input, { signal, onProgress: p => send({ type: "progress", p }) })
        : await runSweepAsync(db, req.input, { signal, onProgress: p => send({ type: "progress", p }) });
    return { type: "result", value };
  } catch (e) {
    if (e instanceof ReplayAborted) return { type: "aborted", done: e.done, total: e.total };
    return { type: "error", message: (e as Error).message };
  } finally {
    db?.close();
  }
}

process.on("message", (m: { type: string; request?: HeavyRequest }) => {
  if (m.type === "abort") { signal.aborted = true; return; }
  if (m.type === "run" && m.request) {
    run(m.request)
      .then(sendLast)
      .finally(() => process.disconnect?.());
  }
});
// 父进程没了（网页重启）就跟着退，不留孤儿跑几小时的扫描
process.on("disconnect", () => { signal.aborted = true; setTimeout(() => process.exit(0), 1000).unref(); });
