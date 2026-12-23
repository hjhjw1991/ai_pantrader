/**
 * 按 10:40 / 14:30 买卖重算影子盘推荐：`pnpm intraday:entry [--cost=0.15]`。口径见 lib/research/intraday-entry.ts。
 */
import { loadCliEnv } from "@/lib/config";
loadCliEnv();
import { openDb } from "@/lib/db";
import { runIntradayEntry } from "@/lib/research/intraday-entry";

const m = process.argv.find(a => a.startsWith("--cost="));
const db = openDb();
runIntradayEntry(db, s => console.log(s), m ? { cost: Number(m.split("=")[1]) } : {});
db.close();
