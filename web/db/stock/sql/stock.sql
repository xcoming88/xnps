-- ============================================================
-- stock.sql - 股票管理表
-- 用途：存储用户关注的股票列表（code + name）
-- 注意：删除本表记录不会影响 data 等历史抓取数据表
-- ============================================================

CREATE TABLE IF NOT EXISTS stock (
    id   SERIAL PRIMARY KEY,         -- 自增唯一主键ID
    code VARCHAR(10) NOT NULL,       -- 股票代码，例如 '300144'
    name VARCHAR(50)  NOT NULL,      -- 股票名称，例如 '宋城演艺'

    -- 股票代码唯一约束，防止重复录入
    CONSTRAINT unique_stock_code UNIQUE (code)
);

-- 添加表注释
COMMENT ON TABLE stock IS '用户关注股票列表，存储股票代码与名称';

-- 添加字段注释
COMMENT ON COLUMN stock.id   IS '自增唯一主键ID';
COMMENT ON COLUMN stock.code IS '股票代码（唯一），例如：300144';
COMMENT ON COLUMN stock.name IS '股票名称，例如：宋城演艺';

-- 添加约束注释
COMMENT ON CONSTRAINT unique_stock_code ON stock IS '股票代码唯一约束，防止重复录入';
