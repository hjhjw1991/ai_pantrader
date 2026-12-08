/**
 * 回测"临时参数"：只对这一次回测生效，不写回策略 YAML。
 *
 * 文本格式每行一条 `参数路径 = 值`，值只收数字和 true/false ——
 * 与参数扫描同口径（扫描轴也只能是纯量）。路径存不存在、改完配置合不合法，
 * 交给服务端的 overrideConfigParams 判：前端没有完整 schema，自己判只会和后端漂移。
 */

export type Overrides = Record<string, number | boolean>;

export const OVERRIDES_MAX = 20;

export function parseOverrides(text: string):
  | { ok: true; overrides: Overrides }
  | { ok: false; reason: string } {
  const out: Overrides = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/#.*$/, "").trim();
    if (line === "") continue;
    const eq = line.search(/[=＝:：]/);
    if (eq <= 0) return { ok: false, reason: `第 ${i + 1} 行不是「路径 = 值」：${line}` };
    const path = line.slice(0, eq).trim();
    const raw = line.slice(eq + 1).trim();
    if (/\s/.test(path)) return { ok: false, reason: `第 ${i + 1} 行路径不能含空格：${path}` };
    let value: number | boolean;
    if (raw === "true") value = true;
    else if (raw === "false") value = false;
    else {
      const n = Number(raw);
      if (raw === "" || !Number.isFinite(n)) {
        return { ok: false, reason: `第 ${i + 1} 行的值只能是数字或 true/false：${raw || "（空）"}` };
      }
      value = n;
    }
    if (path in out) return { ok: false, reason: `第 ${i + 1} 行重复设置 ${path}` };
    out[path] = value;
  }
  if (Object.keys(out).length > OVERRIDES_MAX) {
    return { ok: false, reason: `临时参数最多 ${OVERRIDES_MAX} 条` };
  }
  return { ok: true, overrides: out };
}

/** 给存档列表与回执看的一行说明 */
export function describeOverrides(o: Overrides): string {
  return Object.entries(o).map(([k, v]) => `${k}=${v}`).join("，");
}
