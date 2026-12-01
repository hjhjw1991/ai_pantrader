-- 决策日志：把"系统为什么这么判、为什么没提示"落成可回看的追加写记录。
--
-- 为什么需要它：notification 表只记**发出去的通知**，回看时只能看到"响了什么"，
-- 看不到"没响什么、为什么没响"。2026-11-30 风华高科进了候选却被降级为观察、
-- 超声电子三路候选来源全不命中——这些关键的"否决/降级"判定在库里一点痕迹都没有，
-- 事后只能翻通知正文倒推。系统要能改进，就必须留下**每一次关键判定的原因**。
--
-- 设计约束：
--   1. 追加写（append-only）：一行一个事件，不 UPDATE、不覆盖，avoid 覆盖式状态丢失历史。
--   2. 不设保存期限（无 TTL、无清理任务）：用户明确要求"暂时不设保存时间限制"。
--      代价是会持续增长，但决策判定一天几十条、一年也就几万行，远小于行情数据。
--   3. 写失败绝不能影响主流程：这是观测设施，不是决策输入。
--
-- 一行 = 一次关键判定。code 可空（档位切换、情绪信号这类与个股无关的事件）。
CREATE TABLE IF NOT EXISTS decision_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts        TEXT NOT NULL,          -- 上海挂钟，判定发生时刻
  day       TEXT NOT NULL,          -- 交易日 YYYY-MM-DD，便于按日回看
  event     TEXT NOT NULL,          -- 事件类型：candidate_observe / candidate_reject /
                                    -- gear_change / reversal / stock_reversal / mood / ...
  code      TEXT,                   -- 相关个股代码；非个股事件为 NULL
  name      TEXT,
  severity  TEXT,                   -- 对应通知级别，便于筛选（critical/warn/info/none）
  detail    TEXT,                   -- 人可读的判定说明：为什么入选/否决/降级/未触发
  notified  INTEGER NOT NULL DEFAULT 0,  -- 这次判定有没有真的发出通知
  dedupe_key TEXT,                  -- 若有通知，对应的去重键，便于和 notification 对账
  extra     TEXT                    -- JSON：结构化补充（rejectedBy/passedFilters/score 等）
);

CREATE INDEX IF NOT EXISTS idx_decision_log_day ON decision_log(day, id);
CREATE INDEX IF NOT EXISTS idx_decision_log_event ON decision_log(event, day);
CREATE INDEX IF NOT EXISTS idx_decision_log_code ON decision_log(code, day);
