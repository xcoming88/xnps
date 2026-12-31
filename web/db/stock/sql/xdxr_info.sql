-- 股票历史除权除息明细数据表
CREATE TABLE IF NOT EXISTS xdxr_info (
    id BIGSERIAL PRIMARY KEY,
    code VARCHAR(10) NOT NULL,          -- 股票代码，例如 '300144'
    name VARCHAR(50) NOT NULL,          -- 股票名称，例如 '宋城演艺'
    xd_date DATE NOT NULL,              -- 除权除息生效日期，格式为 YYYY-MM-DD (服务器日期)
    fenhong DECIMAL(16, 4) NOT NULL,    -- 每 10 股红利金额（元）
    songzhuangu DECIMAL(16, 4) NOT NULL, -- 每 10 股送转股数（股）
    peigu DECIMAL(16, 4) NOT NULL,      -- 每 10 股配股数（股）
    peigujia DECIMAL(16, 4) NOT NULL,   -- 配股价格（元）
    
    -- 联合唯一约束以防止重复抓取和录入相同的除权事件
    CONSTRAINT unique_stock_xdxr UNIQUE (code, xd_date)
);

-- 创建索引以加速基于代码和日期的历史除权检索
CREATE INDEX IF NOT EXISTS idx_xdxr_info_code_date ON xdxr_info (code, xd_date);

-- 添加表与字段注释 (严格遵守全局规则3)
COMMENT ON TABLE xdxr_info IS '股票历史除权除息明细事件表，存储最底层的上市公司分红送配参数数据';
COMMENT ON COLUMN xdxr_info.id IS '自增唯一主键ID';
COMMENT ON COLUMN xdxr_info.code IS '股票代码';
COMMENT ON COLUMN xdxr_info.name IS '股票名称';
COMMENT ON COLUMN xdxr_info.xd_date IS '除权除息生效日期（格式：YYYY-MM-DD）';
COMMENT ON COLUMN xdxr_info.fenhong IS '每10股红利分红金额（单位：元）';
COMMENT ON COLUMN xdxr_info.songzhuangu IS '每10股送股与转增股本合计数量（单位：股）';
COMMENT ON COLUMN xdxr_info.peigu IS '每10股配股数量（单位：股）';
COMMENT ON COLUMN xdxr_info.peigujia IS '配股发行价格（单位：元）';

COMMENT ON INDEX idx_xdxr_info_code_date IS '优化基于股票代码和除权日期的时间序列排序与筛选查询';
