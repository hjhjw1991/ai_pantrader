-- 提醒信号事后对账：每条大盘反转 / 个股超跌反包提醒，盘后自动结算 T+1 / T+3 表现。
--
-- 为什么需要它（2026-12-21 圆桌）：提醒发出去之后就没有下文了 —— notification 只存文本，
-- decision_log 只写不读，没人知道"反包准不准"。阈值靠离线回测定，而离线回测
-- 一用日线近似盘中、二是幸存者样本、三曾经用逐笔 t 高估显著性。
-- 只有每条实盘提醒都自动结算，阈值调整才有可信依据。
--
-- 这张表是**纯派生**：由 decision_log（不可再生，进备份）+ 行情重算得到，
-- 所以不进 .ptbak（见 lib/backup/export.ts EPHEMERAL_TABLES），换机后重跑结算即可。
--
-- 口径（与交易盈亏刻意分开，不走 lib/execution/fill-rules.ts）：
--   ret_*  = 从提醒时刻的参考价到 T+k 收盘（后复权）的涨跌幅 —— "看到提醒就买"能拿到什么
--   cc_*   = 从信号日收盘到 T+k 收盘 —— 与市场基准同口径，用来算超额
--   mkt_*  = 同区间全市场等权收益 —— 超额 = cc − mkt，扣掉"那几天大盘涨了"
-- 大盘反转没有个股，三列都填市场等权收益。
CREATE TABLE IF NOT EXISTS signal_outcome (
  decision_id  INTEGER PRIMARY KEY,   -- decision_log.id（同一信号多次留痕只取第一条）
  event        TEXT NOT NULL,         -- stock_reversal / reversal
  code         TEXT,                  -- 个股代码；大盘信号为 NULL
  day          TEXT NOT NULL,         -- 信号日
  sig_ts       TEXT NOT NULL,         -- 提醒时刻（上海挂钟）
  rule_version TEXT NOT NULL,         -- 规则版本：改阈值前后分开统计
  ref_px       REAL,                  -- 参考价（后复权）
  ref_kind     TEXT,                  -- snapshot = 提醒时刻快照价；close = 信号日收盘
  ret_1 REAL, cc_1 REAL, mkt_1 REAL,
  ret_3 REAL, cc_3 REAL, mkt_3 REAL,
  status       TEXT NOT NULL DEFAULT 'pending',  -- pending / settled / no_data
  settled_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_signal_outcome_event ON signal_outcome(event, rule_version, day);
CREATE INDEX IF NOT EXISTS idx_signal_outcome_status ON signal_outcome(status, day);
