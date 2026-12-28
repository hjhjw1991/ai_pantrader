import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireLock, releaseLock, isAlive, touchLock, lockIsLive } from "@/lib/platform/singleton";
import { LOCK_STALE_MS, lockLooksDead } from "@/lib/data/daemon-log";

let dir: string, lock: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-lock-"));
  lock = path.join(dir, "scheduler.pid");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("单实例锁", () => {
  it("首次取锁成功并写入 pid", () => {
    const r = acquireLock(lock, 1234);
    expect(r.acquired).toBe(true);
    expect(fs.readFileSync(lock, "utf8")).toBe("1234");
  });

  it("活进程持锁时第二个取不到 —— 两个进程同时拉 5888 只会互相把源打挂", () => {
    acquireLock(lock, process.pid);        // 当前进程一定活着
    const r = acquireLock(lock, 999999);
    expect(r.acquired).toBe(false);
    expect(r.heldBy).toBe(process.pid);
  });

  it("僵尸锁（进程已死）会被接管 —— 否则崩一次就再也起不来", () => {
    // 写一个几乎不可能存在的 pid
    fs.writeFileSync(lock, "4294967", "utf8");
    const r = acquireLock(lock, 4321);
    expect(r.acquired).toBe(true);
    expect(fs.readFileSync(lock, "utf8")).toBe("4321");
  });

  it("锁文件内容损坏也能接管，不抛错", () => {
    fs.writeFileSync(lock, "not-a-pid", "utf8");
    expect(acquireLock(lock, 42).acquired).toBe(true);
  });

  it("只释放自己写的锁，不误删别人接管后的锁", () => {
    acquireLock(lock, 111);
    releaseLock(lock, 222);               // 不是自己的，不该删
    expect(fs.existsSync(lock)).toBe(true);
    releaseLock(lock, 111);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("isAlive 对当前进程为真、对非法 pid 为假", () => {
    expect(isAlive(process.pid)).toBe(true);
    expect(isAlive(0)).toBe(false);
    expect(isAlive(-1)).toBe(false);
  });

  it("pid 被系统复用（活着但不是采集进程）—— 接管，不再卡死一整天", () => {
    acquireLock(lock, process.pid);   // 活 pid，心跳新鲜
    const r = acquireLock(lock, 4321, { isDaemon: () => false });
    expect(r.acquired).toBe(true);
    expect(r.tookOver).toEqual({ from: process.pid, why: "pid-reused" });
    expect(fs.readFileSync(lock, "utf8")).toBe("4321");
  });

  it("持锁的是真采集进程且心跳新鲜 —— 不接管", () => {
    acquireLock(lock, process.pid);
    expect(acquireLock(lock, 4321, { isDaemon: () => true }).acquired).toBe(false);
    expect(acquireLock(lock, 4321, { isDaemon: () => null }).acquired).toBe(false);
  });

  it("心跳过期 —— 即使 pid 活着、查不到命令行也接管", () => {
    acquireLock(lock, process.pid);
    const now = fs.statSync(lock).mtimeMs;
    expect(acquireLock(lock, 4321, { isDaemon: () => null, now: now + LOCK_STALE_MS - 1000 }).acquired).toBe(false);
    const r = acquireLock(lock, 4321, { isDaemon: () => null, now: now + LOCK_STALE_MS + 1000 });
    expect(r.acquired).toBe(true);
    expect(r.tookOver?.why).toBe("stale");
  });

  it("touchLock：自己的锁续心跳；被别人拿走报 lost；没了报 missing", () => {
    acquireLock(lock, 111);
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(lock, old, old);
    expect(touchLock(lock, 111)).toBe("ok");
    expect(Date.now() - fs.statSync(lock).mtimeMs).toBeLessThan(60_000);
    expect(touchLock(lock, 222)).toBe("lost");
    fs.rmSync(lock);
    expect(touchLock(lock, 111)).toBe("missing");
  });

  it("lockIsLive / lockLooksDead 看心跳，不只看 pid 活不活", () => {
    expect(lockIsLive(lock)).toBe(false);
    expect(lockLooksDead(dir)).toBe(true);
    acquireLock(lock, process.pid);
    expect(lockIsLive(lock)).toBe(true);
    expect(lockLooksDead(dir)).toBe(false);
    const old = new Date(Date.now() - LOCK_STALE_MS - 60_000);
    fs.utimesSync(lock, old, old);
    expect(lockIsLive(lock)).toBe(false);
    expect(lockLooksDead(dir)).toBe(true);
  });
});
