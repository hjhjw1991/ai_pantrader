import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";

/**
 * 把重活（回测 / 参数扫描）放进子进程跑，网页进程只转发进度。
 *
 * 为什么不在网页进程里跑：回放是纯 CPU 活，0.38 秒/交易日。异步版每天让一次事件循环，
 * 但"让一次"之间那 0.38 秒仍是整块阻塞。实测（mock 库）：回测跑着时首页 160ms → 615ms，
 * 最轻的接口 ~0 → 115ms。回测跑多久，整个网站就卡多久。
 *
 * 为什么是子进程而不是 worker_threads：Next 会把路由代码打包，worker 入口文件
 * 不在打包产物里；采集守护进程已经用 `node --import=tsx scripts/xxx.ts` 这条路
 * （见 instrumentation.ts），同一套机制，不引入第二种。子进程只读库，崩了也不伤网页。
 *
 * 协议（IPC 消息）：
 *   父 → 子：{ type: "run", request }，之后可能有 { type: "abort" }
 *   子 → 父：{ type: "progress", p } * N，最后恰好一条 { type: "result", value } 或 { type: "aborted", done, total }
 *            出错发 { type: "error", message }
 */

export type ChildOutcome<R> =
  | { kind: "result"; value: R }
  | { kind: "aborted"; done: number; total: number };

export interface RunChildOptions<P> {
  onProgress?: (p: P) => void;
  /** 协作式取消标志（与 lib/ui/heavy 的 HeavyJob.abort 同一个对象），这里轮询它 */
  signal?: { aborted: boolean };
  /** 发出 abort 后等子进程自己收尾的时长，超时直接杀 */
  killAfterMs?: number;
  /** 轮询取消标志的间隔 */
  pollMs?: number;
  /** 测试注入：子进程入口与 node 参数 */
  script?: string;
  execArgv?: string[];
}

type ChildMsg<P, R> =
  | { type: "progress"; p: P }
  | { type: "result"; value: R }
  | { type: "aborted"; done: number; total: number }
  | { type: "error"; message: string };

export const HEAVY_WORKER_SCRIPT = (): string => path.join(process.cwd(), "scripts", "heavy-worker.ts");

export function runInChild<Req, P, R>(
  request: Req,
  o: RunChildOptions<P> = {}
): Promise<ChildOutcome<R>> {
  const script = o.script ?? HEAVY_WORKER_SCRIPT();
  const killAfterMs = o.killAfterMs ?? 5000;
  const pollMs = o.pollMs ?? 200;

  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = fork(script, [], {
        execArgv: o.execArgv ?? ["--import=tsx"],
        cwd: process.cwd(),
        env: process.env,
        stdio: ["ignore", "inherit", "pipe", "ipc"],
        // 报告里有 Map 之类的就靠它；JSON 序列化会悄悄丢
        serialization: "advanced",
      });
    } catch (e) {
      reject(new Error(`重活子进程拉不起来：${(e as Error).message}`));
      return;
    }

    let settled = false;
    let stderrTail = "";
    let abortSent = false;
    let killTimer: NodeJS.Timeout | null = null;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      if (killTimer) clearTimeout(killTimer);
      fn();
      // 子进程该退了；没退就收掉，别留孤儿占 CPU
      if (child.exitCode === null && child.signalCode === null) child.kill();
    };

    child.stderr?.on("data", (b: Buffer) => {
      stderrTail = (stderrTail + b.toString()).slice(-2000);
    });

    child.on("message", (raw) => {
      const m = raw as ChildMsg<P, R>;
      switch (m.type) {
        case "progress": o.onProgress?.(m.p); break;
        case "result": finish(() => resolve({ kind: "result", value: m.value })); break;
        case "aborted": finish(() => resolve({ kind: "aborted", done: m.done, total: m.total })); break;
        case "error": finish(() => reject(new Error(m.message))); break;
      }
    });

    child.on("error", (e) => finish(() => reject(new Error(`重活子进程出错：${e.message}`))));

    child.on("exit", (code, sig) => {
      if (abortSent) {
        // 取消后被杀或自己退了，都按取消算 —— 取消不是错误
        finish(() => resolve({ kind: "aborted", done: 0, total: 0 }));
        return;
      }
      const tail = stderrTail.trim();
      finish(() => reject(new Error(
        `重活子进程异常退出（code=${code ?? "-"} signal=${sig ?? "-"}）` + (tail ? `：${tail}` : "")
      )));
    });

    const poll = setInterval(() => {
      if (!o.signal?.aborted || abortSent) return;
      abortSent = true;
      try { child.send({ type: "abort" }); } catch { /* 通道已断，下面的定时器兜底 */ }
      killTimer = setTimeout(() => { if (!settled) child.kill("SIGKILL"); }, killAfterMs);
    }, pollMs);

    child.send({ type: "run", request });
  });
}

/** 子进程认的请求。dbPath 由父进程给：子进程不自己解析配置，免得两边对"哪个库"看法不一 */
export type HeavyRequest =
  | { kind: "backtest"; dbPath: string; input: import("@/lib/ui/adapters/engines").BacktestRunInput }
  | { kind: "sweep"; dbPath: string; input: import("@/lib/ui/adapters/engines").SweepRunInput }
  | { kind: "pick"; dbPath: string };
