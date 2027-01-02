/**
 * 视频三法买点历史回看：`pnpm buy:points`。口径见 lib/research/buy-points-eval.ts。
 */
import { loadCliEnv } from "@/lib/config";
loadCliEnv();
import { openDb } from "@/lib/db";
import { runBuyPointsEval } from "@/lib/research/buy-points-eval";

const db = openDb();
runBuyPointsEval(db, s => console.log(s));
db.close();
