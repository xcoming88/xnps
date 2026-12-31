-- 股票前复权因子表
CREATE TABLE IF NOT EXISTS adj_factor (
    id BIGSERIAL PRIMARY KEY,
    code VARCHAR(10) NOT NULL,        -- 股票代码，例如 '300144'
    name VARCHAR(50) NOT NULL,        -- 股票名称，例如 '宋城演艺'
    trade_date DATE NOT NULL,         -- 因子生效日期，格式为 YYYY-MM-DD
    factor DECIMAL(16, 8) NOT NULL,   -- 当前最新交易日基准下的前复权因子
    
    -- 联合唯一约束以防止重复
    CONSTRAINT unique_adj_factor UNIQUE (code, trade_date)
);

-- 创建优化索引
CREATE INDEX IF NOT EXISTS idx_adj_factor_code_date ON adj_factor (code, trade_date);

-- 添加表与字段注释 (必须满足规则4)
COMMENT ON TABLE adj_factor IS '股票前复权因子历史记录表，用于存储动态计算的日级前复权乘数';
COMMENT ON COLUMN adj_factor.id IS '自增唯一主键ID';
COMMENT ON COLUMN adj_factor.code IS '股票代码';
COMMENT ON COLUMN adj_factor.name IS '股票名称';
COMMENT ON COLUMN adj_factor.trade_date IS '因子对应的交易日期（格式 YYYY-MM-DD）';
COMMENT ON COLUMN adj_factor.factor IS '前复权系数（前复权价 / 原始价）';

COMMENT ON INDEX idx_adj_factor_code_date IS '加速获取指定股票在特定日期前复权因子的联接索引';
