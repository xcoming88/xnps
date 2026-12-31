/**
 * stockHandler.js（服务端）- 股票管理路由处理器类
 * --------------------------------------------------
 * 职责：
 *   继承自 Handler 标准类，管理 stock 数据表的增删改查。
 *   客户端通过 mmsrv.server.stock.method() 动态远程调用。
 * 
 * 规范：
 *   1. 每个方法前具有详细的 JSDoc 参数及职责注释（规范 4）。
 */

'use strict';

const Handler = require('../../lib/mmsrv/handler.js');

class StockHandler extends Handler {
    /**
     * StockHandler 构造函数
     * @param {Object} server - mmsrv Server 服务端实例
     */
    constructor(server) {
        super(server);
        /** @type {Object} 数据库连接池引用挂载 */
        this.app = server;
    }

    /**
     * 获取全部股票列表
     * 从 stock 表中查询所有股票数据，按 id 升序排序返回
     * 
     * @returns {Promise<Array<Object>>} 返回股票数据对象数组
     */
    async list() {
        try {
            const result = await this.app.db.query('SELECT * FROM stock ORDER BY id ASC');
            return result.rows;
        } catch (err) {
            console.error('[stock] list error:', err.message);
            throw err;
        }
    }

    /**
     * 新增一条股票记录
     * 
     * @param {string} code - 股票代码 (必填且唯一，如 300144)
     * @param {string} name - 股票名称 (必填，如 宋城演艺)
     * @returns {Promise<Object>} 返回新增成功的股票行数据对象
     */
    async add(code, name) {
        if (!code || !name) {
            throw new Error('股票代码和名称不能为空');
        }
        try {
            const result = await this.app.db.query(
                'INSERT INTO stock (code, name) VALUES ($1, $2) RETURNING *',
                [code.trim(), name.trim()]
            );
            return result.rows[0];
        } catch (err) {
            console.error('[stock] add error:', err.message);
            throw err;
        }
    }

    /**
     * 修改指定 ID 的股票记录
     * 
     * @param {number} id - 股票记录物理 ID (必填)
     * @param {string} code - 新的股票代码 (必填)
     * @param {string} name - 新的股票名称 (必填)
     * @returns {Promise<Object>} 返回更新成功后的股票行数据对象
     */
    async update(id, code, name) {
        if (!id || !code || !name) {
            throw new Error('id、股票代码和名称不能为空');
        }
        try {
            const result = await this.app.db.query(
                'UPDATE stock SET code=$1, name=$2 WHERE id=$3 RETURNING *',
                [code.trim(), name.trim(), id]
            );
            if (result.rowCount === 0) {
                throw new Error('未找到该股票记录');
            }
            return result.rows[0];
        } catch (err) {
            console.error('[stock] update error:', err.message);
            throw err;
        }
    }

    /**
     * 删除指定 ID 的股票记录
     * 仅删除 stock 表中行，不级联物理删除历史抓取数据 data 表
     * 
     * @param {number} id - 股票物理 ID (必填)
     * @returns {Promise<Object>} 返回操作成功指示对象
     */
    async delete(id) {
        if (!id) {
            throw new Error('id 不能为空');
        }
        try {
            const result = await this.app.db.query('DELETE FROM stock WHERE id=$1', [id]);
            if (result.rowCount === 0) {
                throw new Error('未找到该股票记录');
            }
            return { success: true };
        } catch (err) {
            console.error('[stock] delete error:', err.message);
            throw err;
        }
    }
}

module.exports = StockHandler;
