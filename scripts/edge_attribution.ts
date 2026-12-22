/**
 * 选股环节归因：`pnpm edge:attr [--cost=0.15]`。逻辑与口径见 lib/research/edge-attribution.ts。
 */
import { loadCliEnv } from "@/lib/config";
loadCliEnv();
import { openDb } from "@/lib/db";
import { runEdgeAttribution } from "@/lib/research/edge-attribution";

const m = process.argv.find(a => a.startsWith("--cost="));
const db = openDb();
runEdgeAttribution(db, s => console.log(s), m ? { cost: Number(m.split("=")[1]) } : {});
db.close();
