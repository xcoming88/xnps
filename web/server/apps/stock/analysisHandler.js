/**
 * analysisHandler.js（服务端）- 股票分析与统计路由处理器类
 * --------------------------------------------------
 * 职责：
 *   继承自 Handler 标准类，对 v_stock_ticks 视图进行深度分析与统计。
 *   提供日级别收盘价、日总成交额，以及特定交易日期内的分桶分布、主动买卖日净值数据。
 * 
 * 规范：
 *   1. 严格遵守“所有时间采用服务器时间，格式为yyyy-MM-dd，不要有hh:mm:ss部分”（规则 10）。
 *   2. 方法前均有详尽的 JSDoc 参数与功能说明注释（规则 4）。
 */

'use strict';

const Handler = require('../../lib/mmsrv/handler.js');

class AnalysisHandler extends Handler {
    /**
     * AnalysisHandler 构造函数
     * @param {Object} server - mmsrv Server 服务端实例
     */
    constructor(server) {
        super(server);
        /** @type {Object} 数据库连接池引用挂载 */
        this.app = server;
    }

    /**
     * 根据股票代码，从 v_stock_ticks 视图中查询该股票在所有交易日内的日收盘价与日总成交额等汇总信息
     * 每日最后一笔交易的复权价格作为日收盘价
     * 
     * @param {string} code - 股票代码 (如 300144)
     * @returns {Promise<Array<Object>>} 返回包含交易日期、收盘价、总成交额、总笔数及极值价格的行记录数组
     */
    async dailySummary(code) {
        if (!code) {
            throw new Error('参数 code 不能为空');
        }

        const sql = `
            WITH daily_ticks AS (
                SELECT 
                    trade_date,
                    adj_price,
                    amount,
                    ROW_NUMBER() OVER (PARTITION BY trade_date ORDER BY time DESC, id DESC) as rn
                FROM v_stock_ticks
                WHERE code = $1
            ),
            daily_close AS (
                SELECT trade_date, adj_price as close_price
                FROM daily_ticks
                WHERE rn = 1
            ),
            daily_sum AS (
                SELECT 
                    trade_date, 
                    SUM(amount) as total_amount,
                    COUNT(*) as total_ticks,
                    SUM(vol) as total_vol,
                    MAX(adj_price) as max_price,
                    MIN(adj_price) as min_price
                FROM v_stock_ticks
                WHERE code = $1
                GROUP BY trade_date
            )
            SELECT 
                TO_CHAR(c.trade_date, 'YYYY-MM-DD') as trade_date,
                c.close_price,
                s.total_amount,
                s.total_ticks,
                s.total_vol,
                s.max_price,
                s.min_price
            FROM daily_close c
            JOIN daily_sum s ON c.trade_date = s.trade_date
            ORDER BY c.trade_date ASC;
        `;

        try {
            const result = await this.app.db.query(sql, [code.trim()]);
            return result.rows;
        } catch (err) {
            console.error('[analysis] daily-summary error:', err.message);
            throw err;
        }
    }

    /**
     * 对特定股票在指定交易日期内的所有单笔成交明细 (amount) 进行分桶区间聚合统计
     * 
     * @param {string} code - 股票代码 (如 300144)
     * @param {Array<string>} dates - 交易日期数组 (格式 yyyy-MM-dd)
     * @param {number} bucket_size - 分桶区间分割基准金额大小 (元，如 100000 代表十万元为界)
     * @returns {Promise<Array<Object>>} 返回分桶指数、方向、汇总成交额、交易笔数等统计信息数组
     */
    async tickDistribution(code, dates, bucket_size) {
        if (!code) {
            throw new Error('参数 code 不能为空');
        }
        if (!dates || !Array.isArray(dates) || dates.length === 0) {
            throw new Error('参数 dates 不能为空且必须为非空数组');
        }
        const parsedBucketSize = parseFloat(bucket_size);
        if (isNaN(parsedBucketSize) || parsedBucketSize <= 0) {
            throw new Error('参数 bucket_size 必须为大于0的有效数值');
        }

        const sql = `
            SELECT 
                buyorsell,
                floor(amount / $3) as bucket_index,
                SUM(amount) as total_amount,
                COUNT(*) as tick_count,
                SUM(vol) as total_vol,
                MAX(amount) as max_tick_amount,
                MIN(amount) as min_tick_amount
            FROM v_stock_ticks
            WHERE code = $1 AND trade_date = ANY($2::date[]) AND buyorsell IN (0, 1)
            GROUP BY buyorsell, bucket_index
            ORDER BY buyorsell ASC, bucket_index ASC;
        `;

        try {
            const result = await this.app.db.query(sql, [code.trim(), dates, parsedBucketSize]);
            return result.rows;
        } catch (err) {
            console.error('[analysis] tick-distribution error:', err.message);
            throw err;
        }
    }

    /**
     * 统计指定股票在每日特定分桶区间内（或全量）的主动买卖额/量博弈净差值指标
     * 
     * @param {string} code - 股票代码 (如 300144)
     * @param {number} bucket_size - 分割区间基准金额 (可选，如 100000)
     * @param {number} bucket_index - 分桶区间索引 (可选，为 -1 或未提供时代表全量主动买卖差)
     * @returns {Promise<Array<Object>>} 返回每日成交日期、买入总额、卖出总额、净买入额等完整净值曲线数组
     */
    async dailyNet(code, bucket_size, bucket_index) {
        if (!code) {
            throw new Error('参数 code 不能为空');
        }

        const parsedBucketSize = parseFloat(bucket_size);
        const parsedBucketIndex = parseInt(bucket_index);

        let sql = '';
        let params = [];

        // 如果传入了有效的单笔分割基准并且 bucket_index >= 0，则按特定区间进行过滤聚合
        if (!isNaN(parsedBucketSize) && parsedBucketSize > 0 && !isNaN(parsedBucketIndex) && parsedBucketIndex >= 0) {
            sql = `
                SELECT 
                    TO_CHAR(trade_date, 'YYYY-MM-DD') as trade_date,
                    SUM(CASE WHEN buyorsell = 0 THEN amount ELSE 0 END) as buy_amount,
                    SUM(CASE WHEN buyorsell = 1 THEN amount ELSE 0 END) as sell_amount,
                    SUM(CASE WHEN buyorsell = 0 THEN amount ELSE 0 END) - SUM(CASE WHEN buyorsell = 1 THEN amount ELSE 0 END) as net_amount,
                    SUM(CASE WHEN buyorsell = 0 THEN vol ELSE 0 END) as buy_vol,
                    SUM(CASE WHEN buyorsell = 1 THEN vol ELSE 0 END) as sell_vol,
                    SUM(CASE WHEN buyorsell = 0 THEN vol ELSE 0 END) - SUM(CASE WHEN buyorsell = 1 THEN vol ELSE 0 END) as net_vol,
                    COUNT(CASE WHEN buyorsell = 0 THEN 1 END) as buy_ticks,
                    COUNT(CASE WHEN buyorsell = 1 THEN 1 END) as sell_ticks,
                    COUNT(CASE WHEN buyorsell = 0 THEN 1 END) - COUNT(CASE WHEN buyorsell = 1 THEN 1 END) as net_ticks
                FROM v_stock_ticks
                WHERE code = $1 AND buyorsell IN (0, 1) AND floor(amount / $2) = $3
                GROUP BY trade_date
                ORDER BY trade_date ASC;
            `;
            params = [code.trim(), parsedBucketSize, parsedBucketIndex];
        } else {
            // 否则，返回全量（总量）主动买卖博弈的每日净值曲线
            sql = `
                SELECT 
                    TO_CHAR(trade_date, 'YYYY-MM-DD') as trade_date,
                    SUM(CASE WHEN buyorsell = 0 THEN amount ELSE 0 END) as buy_amount,
                    SUM(CASE WHEN buyorsell = 1 THEN amount ELSE 0 END) as sell_amount,
                    SUM(CASE WHEN buyorsell = 0 THEN amount ELSE 0 END) - SUM(CASE WHEN buyorsell = 1 THEN amount ELSE 0 END) as net_amount,
                    SUM(CASE WHEN buyorsell = 0 THEN vol ELSE 0 END) as buy_vol,
                    SUM(CASE WHEN buyorsell = 1 THEN vol ELSE 0 END) as sell_vol,
                    SUM(CASE WHEN buyorsell = 0 THEN vol ELSE 0 END) - SUM(CASE WHEN buyorsell = 1 THEN vol ELSE 0 END) as net_vol,
                    COUNT(CASE WHEN buyorsell = 0 THEN 1 END) as buy_ticks,
                    COUNT(CASE WHEN buyorsell = 1 THEN 1 END) as sell_ticks,
                    COUNT(CASE WHEN buyorsell = 0 THEN 1 END) - COUNT(CASE WHEN buyorsell = 1 THEN 1 END) as net_ticks
                FROM v_stock_ticks
                WHERE code = $1 AND buyorsell IN (0, 1)
                GROUP BY trade_date
                ORDER BY trade_date ASC;
            `;
            params = [code.trim()];
        }

        try {
            const result = await this.app.db.query(sql, params);
            return result.rows;
        } catch (err) {
            console.error('[analysis] daily-net error:', err.message);
            throw err;
        }
    }
}

module.exports = AnalysisHandler;
