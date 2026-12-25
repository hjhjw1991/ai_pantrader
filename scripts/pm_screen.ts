/**
 * 14:30 盘中选股擂台：`pnpm pm:screen [--cost=0.15] [--top=10]`。口径见 lib/research/pm-screen.ts。
 */
import { loadCliEnv } from "@/lib/config";
loadCliEnv();
import { openDb } from "@/lib/db";
import { runPmScreen } from "@/lib/research/pm-screen";

const arg = (k: string) => { const m = process.argv.find(a => a.startsWith(`--${k}=`)); return m ? Number(m.split("=")[1]) : undefined; };
const db = openDb();
runPmScreen(db, s => console.log(s), { ...(arg("cost") !== undefined ? { cost: arg("cost") } : {}), ...(arg("top") !== undefined ? { top: arg("top") } : {}) });
db.close();
