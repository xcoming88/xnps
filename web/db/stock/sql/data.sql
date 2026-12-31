-- 股票逐笔交易原始明细表 (数据无损录入)
CREATE TABLE IF NOT EXISTS data (
    id BIGSERIAL PRIMARY KEY,
    code VARCHAR(10) NOT NULL,        -- 股票代码，例如 '300144'
    name VARCHAR(50) NOT NULL,        -- 股票名称，例如 '宋城演艺'
    trade_date DATE NOT NULL,         -- 交易日期，格式为 YYYY-MM-DD
    time VARCHAR(8) NOT NULL,         -- 交易时间，格式为 HH:MM
    price DECIMAL(16, 4) NOT NULL,    -- 原始交易单价（元）
    vol INT NOT NULL,                 -- 主动成交手数量（手）
    buyorsell INT NOT NULL,           -- 买卖性质代码（0：主动买入，1：主动卖出，2：中性盘）
    
    -- 联合唯一约束以防止抓取重叠时间时发生重复插入
    CONSTRAINT unique_stock_data_tick UNIQUE (code, trade_date, time, price, vol, buyorsell)
);

-- 创建索引以优化时间序列查询与抓取时的最新数据检测
CREATE INDEX IF NOT EXISTS idx_data_code_date ON data (code, trade_date);

-- 添加表与字段注释 (必须满足规则4)
COMMENT ON TABLE data IS '股票逐笔成交明细原始数据表，用于无损存储最低层成交记录';
COMMENT ON COLUMN data.id IS '自增唯一主键ID';
COMMENT ON COLUMN data.code IS '股票代码';
COMMENT ON COLUMN data.name IS '股票名称';
COMMENT ON COLUMN data.trade_date IS '交易发生日期（服务器日期格式：YYYY-MM-DD）';
COMMENT ON COLUMN data.time IS '交易具体时间（分级格式：HH:MM）';
COMMENT ON COLUMN data.price IS '该笔原始成交单价（元）';
COMMENT ON COLUMN data.vol IS '成交量（单位：手）';
COMMENT ON COLUMN data.buyorsell IS '买卖方向性质（0: 主动买入B，1: 主动卖出S，2: 中性盘M）';

COMMENT ON INDEX idx_data_code_date IS '优化基于股票代码和交易日期的过滤、排序与增量抓取时的最新数据查找';
