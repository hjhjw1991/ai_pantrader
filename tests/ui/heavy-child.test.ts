import { describe, it, expect } from "vitest";
import path from "node:path";
import { runInChild } from "@/lib/ui/heavy-child";

const script = path.join(__dirname, "../fixtures/heavy-child/worker.mjs");
const opts = { script, execArgv: [] as string[], pollMs: 20 };

describe("runInChild：重活放子进程跑", () => {
  it("转发进度并拿回结果（advanced 序列化保住 Map）", async () => {
    const seen: number[] = [];
    const out = await runInChild<{ mode: string }, { done: number }, { echo: unknown; map: Map<string, number> }>(
      { mode: "ok" }, { ...opts, onProgress: p => seen.push(p.done) });
    expect(seen).toEqual([1, 2, 3]);
    expect(out.kind).toBe("result");
    if (out.kind === "result") {
      expect(out.value.echo).toEqual({ mode: "ok" });
      expect(out.value.map.get("k")).toBe(1);
    }
  });

  it("置取消标志 → 子进程协作停下，回 aborted 而不是报错", async () => {
    const signal = { aborted: false };
    const p = runInChild({ mode: "slow" }, { ...opts, signal, onProgress: (x: { done: number }) => { if (x.done === 5) signal.aborted = true; } });
    const out = await p;
    expect(out.kind).toBe("aborted");
    if (out.kind === "aborted") expect(out.done).toBeGreaterThanOrEqual(5);
  });

  it("子进程不理取消 → 超时硬杀，仍按取消算", async () => {
    const signal = { aborted: true };
    const t0 = Date.now();
    const out = await runInChild({ mode: "stuck" }, { ...opts, signal, killAfterMs: 200 });
    expect(out.kind).toBe("aborted");
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("子进程报错 → reject 带原话", async () => {
    await expect(runInChild({ mode: "error" }, opts)).rejects.toThrow("回测失败：炸了");
  });

  it("子进程崩溃 → reject 带退出码和 stderr 尾巴", async () => {
    await expect(runInChild({ mode: "crash" }, opts)).rejects.toThrow(/code=3.*boom stack/s);
  });
});

describe("真实 scripts/heavy-worker.ts", () => {
  it("能在 tsx 下加载（路径别名可用），库打不开时如实回报错误而不是异常退出", async () => {
    const p = runInChild({ kind: "backtest", dbPath: "/nonexistent/pt.db", input: {} }, { pollMs: 20 });
    await expect(p).rejects.toThrow(/nonexistent|unable to open|directory does not exist/i);
  }, 30_000);
});
