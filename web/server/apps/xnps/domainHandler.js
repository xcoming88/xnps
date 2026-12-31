'use strict';

/**
 * 域名解析处理器 (domainHandler.js)
 * 提供域名 DDNS 任务规则及服务商 API 凭证的 CRUD 服务，并实时触发穿透控制端 reload
 */

const Handler = require('../../lib/mmsrv/handler.js');
const net = require('net');

class DomainHandler extends Handler {
    /**
     * 构造函数，初始化服务实例与数据库池
     * @param {Object} server mmsrv 应用服务实例
     */
    constructor(server) {
        super(server);
        this.app = server;
    }

    /**
     * 向穿透服务器 (xnps_server.js) 发送 TCP 'RELOAD' 信号以热加载配置并同步 DDNS 状态
     * @private
     */
    _notifyXnpsReload() {
        const npcPort = this.app.config.npc_port;
        const socket = net.connect(npcPort, '127.0.0.1', () => {
            socket.write('RELOAD_DDNS\n');
        });
        socket.on('data', (data) => {
            console.log('[XNPS] 域名更新重载响应:', data.toString().trim());
            socket.end();
        });
        socket.on('error', (err) => {
            console.error('[XNPS] 通知服务器重载失败:', err.message);
        });
    }

    /**
     * 获取当前登录用户的 ID
     * @returns {number|null} 返回用户ID，未登录返回 null
     * @private
     */
    _getUserId() {
        const userHandler = this.server.routeHandlers['/user'];
        return userHandler ? userHandler.getUserId(this.req) : null;
    }

    /**
     * 获取当前用户的全部域名解析规则及相关客户端的连接 IP (多表联查，完全遵循规范 11)
     * @returns {Promise<Array<Object>|Object>} 返回域名解析数组或错误对象
     */
    async list() {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };

        const client = await this.app.db.connect();
        try {
            // 遵循规范 11：后端读取数据时读取全部字段 (d.*, c.* 等)
            const result = await client.query(
                `SELECT d.*, COALESCE(d.auto_update, 1) AS auto_update, c.client_name, c.connect_ip, c.status AS client_status, COALESCE(c.public_reachable, 0) AS client_public_reachable
                 FROM ddns d
                 LEFT JOIN npc_client c ON d.npc_client_id = c.id
                 WHERE d.user_id = $1 ORDER BY d.updated_at DESC`,
                [userId]
            );
            return result.rows;
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 获取单条域名解析规则的详细信息，用于弹窗编辑回显，并将 API 密钥进行脱敏处理
     * @param {Object} data 包含 id 的数据包
     * @returns {Promise<Object>} 返回带凭证的解析详情或错误对象
     */
    async getDetail(data) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };

        const { id } = data;
        const client = await this.app.db.connect();
        try {
            const result = await client.query(
                `SELECT d.*, t.access_key_id, t.access_key_secret 
                 FROM ddns d
                 LEFT JOIN ddns_provder t ON d.user_id = t.user_id AND d.provider = t.provider
                 WHERE d.id = $1 AND d.user_id = $2`,
                [id, userId]
            );

            if (result.rows.length === 0) {
                return { success: false, error: '记录不存在' };
            }

            const row = result.rows[0];
            if (row.access_key_secret) row.access_key_secret = '******';
            return { success: true, data: row };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 新增域名解析配置，并在数据库凭证表中 Upsert 厂商密钥 (包含安全检查)
     * @param {Object} data 新增数据对象：包含 npc_client_id, provider (ali / dnshe), domain, access_key_id, access_key_secret
     * @returns {Promise<Object>} 成功返回 { success: true } 否则返回错误信息
     */
    async add(data) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };

        const { npc_client_id, provider, domain, access_key_id, access_key_secret } = data;
        if (!npc_client_id || !provider || !domain || !access_key_id || !access_key_secret) {
            return { success: false, error: '参数不完整' };
        }

        const client = await this.app.db.connect();
        try {
            // 校验 npc_client_id 归属当前用户，防止跨用户绑定他人客户端 IP
            const ownCli = await client.query('SELECT id FROM npc_client WHERE id = $1 AND user_id = $2', [npc_client_id, userId]);
            if (ownCli.rows.length === 0) {
                return { success: false, error: '所选客户端不存在或无权操作' };
            }
            await client.query('BEGIN');

            // 1. 插入或更新服务商凭据表 (ddns_provder)
            await client.query(
                `INSERT INTO ddns_provder (user_id, provider, access_key_id, access_key_secret, updated_at)
                 VALUES ($1, $2, $3, $4, NOW())
                 ON CONFLICT (user_id, provider) DO UPDATE 
                 SET access_key_id = EXCLUDED.access_key_id, access_key_secret = EXCLUDED.access_key_secret, updated_at = NOW()`,
                [userId, provider, access_key_id, access_key_secret]
            );

            // 2. 写入域名解析记录表 (ddns)
            await client.query(
                `INSERT INTO ddns (user_id, npc_client_id, provider, domain, updated_at)
                 VALUES ($1, $2, $3, $4, NOW())`,
                [userId, npc_client_id, provider, domain.trim()]
            );

            await client.query('COMMIT');
            this._notifyXnpsReload();
            return { success: true };
        } catch (e) {
            await client.query('ROLLBACK');
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 编辑更新域名解析配置与凭证 (如密钥输入为脱敏掩码，则静默保留数据库原值)
     * @param {Object} data 编辑更新数据包
     * @returns {Promise<Object>} 成功返回 { success: true }，否则返回异常
     */
    async update(data) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };

        const { id, npc_client_id, provider, domain, access_key_id, access_key_secret } = data;
        if (!id || !npc_client_id || !provider || !domain || !access_key_id || !access_key_secret) {
            return { success: false, error: '参数不完整' };
        }

        const client = await this.app.db.connect();
        try {
            // 校验 npc_client_id 归属当前用户，防止跨用户绑定他人客户端 IP
            const ownCli = await client.query('SELECT id FROM npc_client WHERE id = $1 AND user_id = $2', [npc_client_id, userId]);
            if (ownCli.rows.length === 0) {
                return { success: false, error: '所选客户端不存在或无权操作' };
            }
            await client.query('BEGIN');

            // 判定 access_key_secret 是否为前端脱敏字符串，若是则查出旧密码复用，防止被覆盖为掩码
            let finalSecret = access_key_secret;
            if (access_key_secret.startsWith('******')) {
                const oldToken = await client.query(
                    'SELECT access_key_secret FROM ddns_provder WHERE user_id = $1 AND provider = $2',
                    [userId, provider]
                );
                if (oldToken.rows.length > 0) {
                    finalSecret = oldToken.rows[0].access_key_secret;
                }
            }

            // 1. 插入或更新服务商凭据表
            await client.query(
                `INSERT INTO ddns_provder (user_id, provider, access_key_id, access_key_secret, updated_at)
                 VALUES ($1, $2, $3, $4, NOW())
                 ON CONFLICT (user_id, provider) DO UPDATE 
                 SET access_key_id = EXCLUDED.access_key_id, access_key_secret = EXCLUDED.access_key_secret, updated_at = NOW()`,
                [userId, provider, access_key_id, finalSecret]
            );

            // 2. 更新域名解析配置记录
            await client.query(
                `UPDATE ddns SET npc_client_id = $1, provider = $2, domain = $3, updated_at = NOW()
                 WHERE id = $4 AND user_id = $5`,
                [npc_client_id, provider, domain.trim(), id, userId]
            );

            await client.query('COMMIT');
            this._notifyXnpsReload();
            return { success: true };
        } catch (e) {
            await client.query('ROLLBACK');
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    async toggleAutoUpdate(id, enabled) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const client = await this.app.db.connect();
        try {
            if (enabled) {
                const chk = await client.query(
                    `SELECT COALESCE(c.public_reachable, 0) AS pr
                     FROM ddns d JOIN npc_client c ON d.npc_client_id = c.id
                     WHERE d.id = $1 AND d.user_id = $2`,
                    [id, userId]
                );
                if (chk.rows.length === 0) return { success: false, error: '记录不存在' };
                if (chk.rows[0].pr !== 1) {
                    return { success: false, error: '客户端位于 NAT/防火墙后，公网不可直连，不允许开启自动上报' };
                }
            }
            await client.query(
                'UPDATE ddns SET auto_update = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3',
                [enabled ? 1 : 0, id, userId]
            );
            if (enabled) this._notifyXnpsReload();
            return { success: true };
        } finally {
            client.release();
        }
    }

    /**
     * 删除指定域名解析配置 (级联关系下将物理删除)
     * @param {Object} data 包含要删除记录的 id 字段对象
     * @returns {Promise<Object>} 成功返回 { success: true }
     */
    async delete(data) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };

        const { id } = data;
        const client = await this.app.db.connect();
        try {
            await client.query(
                'DELETE FROM ddns WHERE id = $1 AND user_id = $2',
                [id, userId]
            );
            this._notifyXnpsReload();
            return { success: true };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 获取当前用户的全部域名服务商凭证列表 (脱敏处理，完全遵循规范 11)
     * @returns {Promise<Array<Object>|Object>} 返回凭证数组或错误
     */
    async tokenList() {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };

        const client = await this.app.db.connect();
        try {
            const result = await client.query(
                `SELECT id, provider, access_key_id,
                        CASE WHEN access_key_secret IS NOT NULL AND access_key_secret <> '' THEN '******' ELSE '' END AS access_key_secret,
                        updated_at
                 FROM ddns_provder
                 WHERE user_id = $1 ORDER BY updated_at DESC`,
                [userId]
            );

            return result.rows;
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 获取指定域名服务商的凭证详情，若无则返回空数据，若有则对密钥进行脱敏处理 (满足规范 4)
     * @param {Object} data 包含 provider 的数据包
     * @returns {Promise<Object>} 返回凭证详情或错误信息
     */
    async getToken(data) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };

        const { provider } = data;
        const client = await this.app.db.connect();
        try {
            const result = await client.query(
                'SELECT provider, access_key_id, access_key_secret FROM ddns_provder WHERE user_id = $1 AND provider = $2',
                [userId, provider]
            );
            if (result.rows.length === 0) {
                return { success: true, data: { provider, access_key_id: '', access_key_secret: '' } };
            }
            const row = result.rows[0];
            if (row.access_key_secret) row.access_key_secret = '******';
            return { success: true, data: row };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 保存或更新独立域名服务商凭证 (Upsert模式，若输入为掩码则静默保留原密匙)
     * @param {Object} data 保存凭证数据包：provider, access_key_id, access_key_secret
     * @returns {Promise<Object>} 成功返回 { success: true }
     */
    async saveToken(data) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };

        const { provider, access_key_id, access_key_secret } = data;
        if (!provider || !access_key_id || !access_key_secret) {
            return { success: false, error: '参数不完整' };
        }

        const client = await this.app.db.connect();
        try {
            let finalSecret = access_key_secret;
            if (access_key_secret.startsWith('******')) {
                const oldToken = await client.query(
                    'SELECT access_key_secret FROM ddns_provder WHERE user_id = $1 AND provider = $2',
                    [userId, provider]
                );
                if (oldToken.rows.length > 0) {
                    finalSecret = oldToken.rows[0].access_key_secret;
                }
            }

            await client.query(
                `INSERT INTO ddns_provder (user_id, provider, access_key_id, access_key_secret, updated_at)
                 VALUES ($1, $2, $3, $4, NOW())
                 ON CONFLICT (user_id, provider) DO UPDATE 
                 SET access_key_id = EXCLUDED.access_key_id, access_key_secret = EXCLUDED.access_key_secret, updated_at = NOW()`,
                [userId, provider, access_key_id, finalSecret]
            );
            this._notifyXnpsReload();
            return { success: true };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 删除指定服务商凭证 (物理删除，不级联)
     * @param {Object} data 包含 id 的数据包
     * @returns {Promise<Object>} 成功返回 { success: true }
     */
    async deleteToken(data) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };

        const { id } = data;
        const client = await this.app.db.connect();
        try {
            await client.query(
                'DELETE FROM ddns_provder WHERE id = $1 AND user_id = $2',
                [id, userId]
            );
            this._notifyXnpsReload();
            return { success: true };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }
}

module.exports = DomainHandler;
