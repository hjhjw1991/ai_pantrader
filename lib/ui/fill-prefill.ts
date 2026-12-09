/**
 * 决策卡"回填成交"→ 持仓抽屉里的回填表单：用查询串把这只票带过去，省得再敲一遍。
 *
 * 只带确定的东西：代码、方向、账户、（买入时）计划止损。
 * 不带理由 —— 表单上没有这一栏，带过去就成了看不见却会提交的内容。
 * 不带成交价 —— 那必须是券商里的实际成交价，预填一个参考价最容易被顺手提交成错账；
 * 不带数量 —— 持仓数量按账户分，建议仓位是比例不是股数。
 * 纯函数，不做决策：方向只是照抄引擎给的动作。
 */
export interface FillPrefill { code: string; side: "buy" | "sell"; accountId?: string; stopPx?: string }

export interface PrefillSource {
  code: string; group: "持仓" | "候选" | "观察"; tone: string;
  account: string | null; stopPx: number | null;
}

export function fillHref(it: PrefillSource): string {
  // 先看引擎给的动作（持仓也可能是"加仓"），动作不定向时持仓默认卖、其余默认买
  const side = it.tone === "sell" ? "sell" : it.tone === "buy" ? "buy" : it.group === "持仓" ? "sell" : "buy";
  const q = new URLSearchParams({ fill: it.code, side });
  if (it.account) q.set("acct", it.account);
  if (side === "buy" && it.stopPx !== null && Number.isFinite(it.stopPx)) q.set("stop", String(it.stopPx));
  return `/positions?${q.toString()}`;
}

/** 反过来解析：不认识的值一律丢掉（账户不在可用列表里也丢），绝不猜 */
export function parsePrefill(sp: URLSearchParams, accountIds: string[]): FillPrefill | null {
  const code = sp.get("fill");
  if (!code || !/^\d{6}$/.test(code)) return null;
  const sideRaw = sp.get("side");
  const side = sideRaw === "sell" ? "sell" : "buy";
  const out: FillPrefill = { code, side };
  const acct = sp.get("acct");
  if (acct && accountIds.includes(acct)) out.accountId = acct;
  const stop = sp.get("stop");
  if (side === "buy" && stop && Number.isFinite(Number(stop)) && Number(stop) > 0) out.stopPx = stop;
  return out;
}
