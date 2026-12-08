-- 关注票的最新报价（持仓、观察池、盘中盯守、今日计划），盘中约每 15 秒刷新一次。
--
-- 为什么单独一张表、不写进 quote_snapshot：quote_snapshot 的每个 ts 是"一整轮全市场"，
-- 情绪温度、涨跌家数、反转判定都按"最新一轮"统计。往里插几十只票的高频行，
-- 最新一轮就变成了几十只 —— 全市场口径的统计会全部算错。
--
-- 每只票只留最新一行（code 主键，upsert），表永远只有一两百行：它是"现在多少钱"，
-- 不是历史。历史仍以 quote_snapshot 为准。
--
-- 纯新增表：旧库没有它时，读取方按"没有更新的报价"处理，行为与以前一致。
CREATE TABLE IF NOT EXISTS quote_live (
  code      TEXT PRIMARY KEY,
  ts        TEXT NOT NULL,     -- 采到的时刻，上海挂钟（与 quote_snapshot.ts 同口径）
  quote_ts  TEXT,              -- 行情源自带的时间（YYYYMMDDHHMMSS），停牌时会停在旧时刻
  price     REAL,
  pct       REAL,
  turnover  REAL,
  amplitude REAL,
  high      REAL,
  low       REAL
);
