-- 「选股」抽屉的每一次运行（用户 2026-12-23：周末点一下选股，看候选板块与个股、每只票为什么入选、历史选股）。
--
-- 一次运行一行，结果整份存 JSON：漏斗、候选行业、个股与逐条入选理由。
-- 不拆子表 —— 结果只按"某一次运行"整份读，没有跨运行按个股查询的需求；
-- 字段随方法迭代会变，JSON 让老记录照样能读（界面按 method / rule_version 认格式）。
--
-- 不可再生：结果取决于当时库里的日线与行业归属（之后复权因子修正、行业调整都会让重跑结果不同），
-- 所以进 .ptbak（见 lib/backup/export.ts BAK_TABLES）。
CREATE TABLE IF NOT EXISTS pick_run (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at   TEXT NOT NULL,          -- 点"选股"的时刻（上海挂钟）
  as_of        TEXT NOT NULL,          -- 用的是哪个交易日的收盘
  method       TEXT NOT NULL,          -- 选股方法，如 trend-pool
  rule_version TEXT NOT NULL,          -- 方法规则版本：阈值改了要升，旧记录按旧版本解读
  n_sectors    INTEGER NOT NULL,
  n_stocks     INTEGER NOT NULL,
  summary      TEXT,                   -- 一句话摘要（历史列表直接展示）
  result_json  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pick_run_created ON pick_run(created_at);
