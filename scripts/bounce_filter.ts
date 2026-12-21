/**
 * 「反抽别追」能不能当选股排除条件：`pnpm bounce:filter [--cost=0.15]`。逻辑与口径见 lib/research/bounce-filter.ts。
 */
import { loadCliEnv } from "@/lib/config";
loadCliEnv();
import { openDb } from "@/lib/db";
import { runBounceFilter } from "@/lib/research/bounce-filter";

const m = process.argv.find(a => a.startsWith("--cost="));
const db = openDb();
runBounceFilter(db, s => console.log(s), m ? { cost: Number(m.split("=")[1]) } : {});
db.close();
