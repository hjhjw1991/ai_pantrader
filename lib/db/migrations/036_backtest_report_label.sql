-- 回测存档增加"这次跑的是谁"的说明。
--
-- 为什么需要：strategy_id@strategy_ver 分不出"同一版本 + 影子盘组合"或
-- "同一版本 + 临时参数"——三次不同的回测在存档列表里长得一模一样。
-- 完整配置本来就在 report_json 里（报告是不可变快照），这里只存一行给列表看的说明。
--
-- 纯增列、可空：旧存档为 NULL，列表退回显示 strategy_id@strategy_ver，历史数据不动。
ALTER TABLE backtest_report ADD COLUMN label TEXT;
