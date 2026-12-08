-- quote_snapshot 加两样东西，都是纯新增：
--
-- 1. quote_ts：行情源自带的报价时间（gtimg 第 30 段，YYYYMMDDHHMMSS，与 quote_live.quote_ts 同口径）。
--    ts 是"我们采到的时刻"，一轮全市场要 40 多秒，同一轮里前后批次差得出半分钟；
--    停牌票的报价时间还会停在旧时刻。回测/复盘要知道这条价到底是几点的价，只能看 quote_ts。
--    旧行没有这个值（NULL），读取方按"未知"处理，不要拿 ts 冒充。
--
-- 2. (code, ts) 索引，替换只按 code 的旧索引。
--    按票取"某时刻之前最新一条"（回测 view.quote、归因、台账价源回退、某票某日的盘中轨迹）
--    以前只能按 code 捞出这只票的全部快照（每天 48 轮 × 几百天）再排序；
--    有了 (code, ts) 直接定位到那一条。模拟库实测单票 0.09ms → 0.004ms。
--    (code, ts) 覆盖了所有只按 code 的查询，旧索引留着只是白占空间、拖慢写入。
--
-- 建索引要扫一遍全表（几百万行），守护进程启动时多花十几秒，只发生一次。
ALTER TABLE quote_snapshot ADD COLUMN quote_ts TEXT;
CREATE INDEX IF NOT EXISTS idx_quote_snapshot_code_ts ON quote_snapshot(code, ts);
DROP INDEX IF EXISTS idx_quote_snapshot_code;
