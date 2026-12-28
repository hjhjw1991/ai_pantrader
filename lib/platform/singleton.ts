import fs from "node:fs";
import path from "node:path";
import { LOCK_STALE_MS } from "@/lib/data/daemon-log";

/**
 * 跨平台单实例锁（PID 文件）。
 *
 * 为什么需要：采集守护进程可能被多个入口拉起 —— 网页服务启动时、用户手敲
 * `pnpm daemon`、开发模式热重载。重复拉起的后果不只是浪费：几个免费源都很容易
 * 限频（实测东财十几次请求就整体掉线），两个进程同时拉 5888 只快照会互相把对方打挂。
 *
 * job_run 表已经做了"同一时点只执行一次"的去重，这把锁解决的是更前一层：
 * 别让多余的进程活着。
 *
 * 用 PID 文件而不是端口占用：不需要监听端口，且 Windows/macOS/Linux 行为一致。
 * 存活判定用 `process.kill(pid, 0)` —— 不发信号只做权限/存在性检查，三个平台的
 * Node 都实现了。
 */

export interface LockResult {
  acquired: boolean;
  /** 已持有锁的进程 pid（acquired=false 时有意义） */
  heldBy?: number;
  path: string;
  /** 接管了谁的锁、为什么（只在接管活 pid 的锁时有） */
  tookOver?: { from: number; why: "pid-reused" | "stale" };
}

export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    // EPERM = 进程存在但不属于当前用户，仍算活着
    return e?.code === "EPERM";
  }
}

export interface AcquireOpts {
  /** 当前时间（测试注入） */
  now?: number;
  /** 心跳过期门槛，默认 LOCK_STALE_MS */
  staleMs?: number;
  /**
   * 这个 pid 是不是采集进程（看命令行里有没有 daemon 脚本名）。
   * false = pid 已被系统分给别的程序，锁可接管；null = 查不出来，只按心跳判。
   */
  isDaemon?: (pid: number) => boolean | null;
}

/**
 * 尝试取锁。已有活着的采集进程持锁则返回 acquired:false。以下情况接管：
 *   - 持锁进程已死（崩溃留下的僵尸锁）；
 *   - 持锁 pid 活着但不是采集进程（pid 复用，isDaemon 判 false）；
 *   - 锁文件心跳超过 staleMs 没更新（持锁进程卡死，或 pid 复用而查不到命令行）。
 * 只看"pid 活不活"是 2026-12-26 起停采一整天的原因（见 LOCK_STALE_MS）。
 */
export function acquireLock(lockPath: string, pid: number = process.pid, o: AcquireOpts = {}): LockResult {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  let tookOver: LockResult["tookOver"];
  if (fs.existsSync(lockPath)) {
    const raw = fs.readFileSync(lockPath, "utf8").trim();
    const held = Number.parseInt(raw, 10);
    if (isAlive(held) && held !== pid) {
      const age = (o.now ?? Date.now()) - fs.statSync(lockPath).mtimeMs;
      if (o.isDaemon?.(held) === false) tookOver = { from: held, why: "pid-reused" };
      else if (age > (o.staleMs ?? LOCK_STALE_MS)) tookOver = { from: held, why: "stale" };
      else return { acquired: false, heldBy: held, path: lockPath };
    }
    // 陈旧锁：进程没了。直接覆盖，否则崩一次就再也起不来
  }

  fs.writeFileSync(lockPath, String(pid), "utf8");
  return { acquired: true, path: lockPath, ...(tookOver ? { tookOver } : {}) };
}

/**
 * 心跳：锁还是我的就摸一下 mtime 返回 "ok"；锁被别的 pid 写了返回 "lost"；锁文件没了返回 "missing"。
 */
export function touchLock(lockPath: string, pid: number = process.pid, now: number = Date.now()): "ok" | "lost" | "missing" {
  let held: number;
  try {
    held = Number.parseInt(fs.readFileSync(lockPath, "utf8").trim(), 10);
  } catch {
    return "missing";
  }
  if (held !== pid) return "lost";
  const t = new Date(now);
  try { fs.utimesSync(lockPath, t, t); } catch { /* 摸不到下次再摸 */ }
  return "ok";
}

/** 持锁 pid 活着且心跳新鲜 —— 设置页"采集在跑"用这个，不能只看 pid 活不活 */
export function lockIsLive(lockPath: string, now: number = Date.now(), staleMs: number = LOCK_STALE_MS): boolean {
  try {
    const held = Number.parseInt(fs.readFileSync(lockPath, "utf8").trim(), 10);
    return isAlive(held) && now - fs.statSync(lockPath).mtimeMs <= staleMs;
  } catch {
    return false;
  }
}

/** 释放锁。只删自己写的那把，避免误删别人接管后的锁 */
export function releaseLock(lockPath: string, pid: number = process.pid): void {
  try {
    if (!fs.existsSync(lockPath)) return;
    const held = Number.parseInt(fs.readFileSync(lockPath, "utf8").trim(), 10);
    if (held === pid) fs.rmSync(lockPath);
  } catch { /* 释放失败不该影响退出流程 */ }
}
