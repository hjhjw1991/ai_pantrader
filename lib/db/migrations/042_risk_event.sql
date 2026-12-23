-- 排雷用的监管 / 审计事件（用户 2026-12-24：排雷加上「半年内有财务造假」这类信息）。
--
-- 来源：巨潮资讯公告全文检索（标题关键词）。一条公告一行，ann_id 是巨潮的公告 id。
--   立案     —— 收到证监会《立案告知书》（多为信息披露违法违规，财务造假走这条）
--   处罚     —— 《行政处罚事先告知书》《行政处罚决定书》、虚假记载
--   非标审计 —— 年报审计意见非标（保留 / 无法表示 / 否定 / 带强调事项段）
--   警示函   —— 证监局警示函（最轻的一档，单独一类，让擂台自己量要不要排）
-- 只记"公告当天"：选股时只看公告日 ≤ 当天的事件，不偷看。
--
-- 不可再生（巨潮检索结果会随时间调整、历史公告可能下架），进 .ptbak。
CREATE TABLE IF NOT EXISTS risk_event (
  ann_id   TEXT PRIMARY KEY,
  code     TEXT NOT NULL,
  date     TEXT NOT NULL,       -- 公告日（上海）
  kind     TEXT NOT NULL,       -- 立案 / 处罚 / 非标审计 / 警示函
  -- 当事人是个人（董监高、股东）而非公司本身。仍是治理红旗，但比公司被查轻
  personal INTEGER NOT NULL DEFAULT 0,
  title    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_risk_event_code_date ON risk_event(code, date);
