/**
 * 「趋势票池 + 由股反推板块」选股法的历史重放：`pnpm trend:pool`。逻辑与口径见 lib/research/trend-pool.ts。
 */
import { loadCliEnv } from "@/lib/config";
loadCliEnv();
import { openDb } from "@/lib/db";
import { runTrendPool } from "@/lib/research/trend-pool";

const db = openDb();
runTrendPool(db, s => console.log(s));
db.close();
