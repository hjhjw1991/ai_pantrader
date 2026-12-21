/**
 * 提醒信号对账报表 + 生效参数：`pnpm signal:report [--settle] [--since=YYYY-MM-DD]`。
 * 逻辑见 lib/research/signal-report.ts（守护进程每天收盘后也自动跑一遍写进研究报告）。
 */
import { loadCliEnv } from "@/lib/config";
loadCliEnv();
import { openDb } from "@/lib/db";
import { runSignalReport } from "@/lib/research/signal-report";

const args = process.argv.slice(2);
const db = openDb();
runSignalReport(db, s => console.log(s), {
  settle: args.includes("--settle"),
  since: args.find(a => a.startsWith("--since="))?.split("=")[1],
});
db.close();
