-- 业绩预告（东财 RPT_PUBLIC_OP_NEWPREDICT，只存「归属于上市公司股东的净利润」那一行，PREDICT_FINANCE_CODE=004）。
-- 选股擂台的「业绩预增」思路用：公告后几天的漂移。
-- 同一只票同一报告期可能多次预告（修正），按公告日各存一条。
CREATE TABLE IF NOT EXISTS earnings_forecast (
  code         TEXT NOT NULL,
  notice_date  TEXT NOT NULL,   -- 公告日 YYYY-MM-DD（多在收盘后发，次日才反映）
  report_date  TEXT NOT NULL,   -- 报告期 YYYY-MM-DD
  type         TEXT,            -- 预增 / 略增 / 扭亏 / 续盈 / 预减 / 略减 / 首亏 / 续亏 / 不确定 …
  amp_lower    REAL,            -- 同比增幅下限，百分数
  amp_upper    REAL,
  amt_lower    REAL,            -- 预计净利润下限，元
  amt_upper    REAL,
  prev_amt     REAL,            -- 上年同期净利润，元
  PRIMARY KEY (code, notice_date, report_date)
);
CREATE INDEX IF NOT EXISTS idx_earnings_forecast_notice ON earnings_forecast(notice_date);
