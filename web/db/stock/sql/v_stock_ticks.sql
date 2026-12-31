-- 创建或更新前复权计算视图
CREATE OR REPLACE VIEW v_stock_ticks AS
SELECT 
    d.id,
    d.code,
    d.name,
    d.trade_date,
    d.time,
    d.price AS raw_price,                             -- 原始交易单价
    (d.price * COALESCE(f.factor, 1.0)) AS adj_price,   -- 计算得到的真实持续前复权价格
    d.vol,
    (d.price * d.vol * 100) AS amount,                -- 根据原始单价计算的成交金额
    d.buyorsell
FROM data d
LEFT JOIN adj_factor f 
    ON d.code = f.code 
    AND d.trade_date = f.trade_date;

-- 注释语句 (符合规则4)
COMMENT ON VIEW v_stock_ticks IS '股票前复权计算视图，动态联接原始成交明细与日级前复权因子，实现无缝连续价格查询';
