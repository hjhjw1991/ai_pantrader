/**
 * 选股擂台：`pnpm pick:arena [--cost=0.15] [--top=10]`。口径见 lib/research/pick-arena.ts。
 */
import { loadCliEnv } from "@/lib/config";
loadCliEnv();
import { openDb } from "@/lib/db";
import { runPickArena } from "@/lib/research/pick-arena";

const arg = (k: string) => { const m = process.argv.find(a => a.startsWith(`--${k}=`)); return m ? Number(m.split("=")[1]) : undefined; };
const db = openDb();
runPickArena(db, s => console.log(s), { ...(arg("cost") !== undefined ? { cost: arg("cost") } : {}), ...(arg("top") !== undefined ? { top: arg("top") } : {}) });
db.close();
