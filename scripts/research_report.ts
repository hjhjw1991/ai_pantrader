/**
 * 手动补写每日研究报告：`pnpm research:report [--slot=pre|post|night]`。
 * 平时守护进程自动写（见 lib/research/daily-report.ts 与 scripts/daemon.ts）；
 * 守护进程没写出来时用这个补，落点同一个文件 <dataDir>/reports/research-今天.txt。
 * 盘中跑会和采集抢库，尽量在 15:10 之后跑。
 */
import { getConfig, loadCliEnv } from "@/lib/config";
loadCliEnv();
import { openDb } from "@/lib/db";
import { writeResearchReport, type ReportSlot } from "@/lib/research/daily-report";

const SLOTS: readonly ReportSlot[] = ["pre", "post", "night"];
const arg = process.argv.slice(2).find(a => a.startsWith("--slot="))?.split("=")[1] ?? "night";
if (!SLOTS.includes(arg as ReportSlot)) {
  console.error(`--slot 只能是 ${SLOTS.join(" / ")}，收到 ${arg}`);
  process.exit(1);
}
const t0 = Date.now();
const db = openDb();
try {
  const file = writeResearchReport(db, getConfig().dataDir, arg as ReportSlot);
  console.log(`研究报告（${arg}）已写：${file}（耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s）`);
} finally {
  db.close();
}
