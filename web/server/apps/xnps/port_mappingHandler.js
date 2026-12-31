/**
 * 端口映射处理器 (port_mappingHandler.js)
 */

const Handler = require('../../lib/mmsrv/handler.js');
const dgram = require('dgram');
const net = require('net');

class PortMappingHandler extends Handler {
    /**
     * 构造函数
     * @param {Object} server mmsrv 应用服务实例
     */
    constructor(server) {
        super(server);
        this.app = server;
    }

    /**
     * 动态读取 config.json 中配置的保留端口清单，防止硬编码导致与用户设置脱节
     * @returns {Map<number, string>} 端口号到用途说明的映射表
     * @private
     */
    _getReservedPorts() {
        const cfg = this.app.config || {};
        const reserved = new Map();
        const addPort = (portVal, desc) => {
            const p = Number(portVal);
            if (Number.isInteger(p) && p >= 1 && p <= 65535) {
                if (reserved.has(p)) {
                    reserved.set(p, `${reserved.get(p)} / ${desc}`);
                } else {
                    reserved.set(p, desc);
                }
            }
        };

        addPort(cfg.port, 'Web 管理端服务');
        addPort(cfg.npc_port, 'XNPC 控制/隧道及 P2P 信令服务');
        addPort(cfg.db && cfg.db.port, 'PostgreSQL 数据库服务');
        addPort(cfg.ssh && cfg.ssh.port, '服务器 SSH 运维服务');
        return reserved;
    }

    /**
     * 尝试绑定指定地址的 TCP 端口，探测是否已被系统其他进程占用
     * @param {number} port 待检测端口号 (1-65535)
     * @param {string} host 绑定地址，如 '::'、'0.0.0.0'、'127.0.0.1'
     * @returns {Promise<boolean>} true 表示已被占用，false 表示空闲或该地址族不适用
     * @private
     */
    _probeTcpBind(port, host) {
        return new Promise((resolve) => {
            let settled = false;
            const server = net.createServer();
            const finish = (busy) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(busy);
            };
            const timer = setTimeout(() => {
                try { server.close(); } catch (_) {}
                finish(false);
            }, 1500);

            server.once('listening', () => {
                server.close(() => finish(false));
            });
            server.once('error', (err) => {
                const ignoreCodes = ['EAFNOSUPPORT', 'EADDRNOTAVAIL'];
                finish(!ignoreCodes.includes(err.code));
            });
            try {
                server.listen(port, host);
            } catch (_) {
                finish(false);
            }
        });
    }

    /**
     * 尝试绑定指定地址的 UDP 端口，探测是否已被系统其他进程占用
     * @param {number} port 待检测端口号 (1-65535)
     * @param {string} host 绑定地址，如 '::' 或 '0.0.0.0'
     * @returns {Promise<boolean>} true 表示已被占用，false 表示空闲或该地址族不适用
     * @private
     */
    _probeUdpBind(port, host) {
        return new Promise((resolve) => {
            let settled = false;
            const socket = dgram.createSocket({ type: host === '::' ? 'udp6' : 'udp4' });
            const finish = (busy) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { socket.close(); } catch (_) {}
                resolve(busy);
            };
            const timer = setTimeout(() => finish(false), 1500);

            socket.once('listening', () => finish(false));
            socket.once('error', (err) => {
                const ignoreCodes = ['EAFNOSUPPORT', 'EADDRNOTAVAIL'];
                finish(!ignoreCodes.includes(err.code));
            });
            try {
                socket.bind(port, host);
            } catch (_) {
                finish(false);
            }
        });
    }

    /**
     * 综合探测系统端口是否被占用（对齐 xnps_server.js 双栈监听与回环/UDP 场景）
     * @param {number} port 待检测端口号
     * @param {string} [protocol='tcp'] 映射协议 ('tcp' | 'udp')
     * @returns {Promise<boolean>} true 表示端口已被系统占用，false 表示空闲可用
     * @private
     */
    async _isPortBusy(port, protocol = 'tcp') {
        const tcpHosts = ['::', '0.0.0.0', '127.0.0.1'];
        for (const host of tcpHosts) {
            if (await this._probeTcpBind(port, host)) return true;
        }
        if (String(protocol).toLowerCase() === 'udp') {
            const udpHosts = ['::', '0.0.0.0'];
            for (const host of udpHosts) {
                if (await this._probeUdpBind(port, host)) return true;
            }
        }
        return false;
    }

    /**
     * 统一校验监听端口是否合法且无冲突（配置保留端口 + 映射表全局唯一 + 系统实时探测）
     * @param {Object} client PostgreSQL 数据库连接实例
     * @param {number|string} rawPort 待校验的监听端口号
     * @param {string} [protocol='tcp'] 映射协议 ('tcp' | 'udp')
     * @param {Object} [options={}] 校验选项
     * @param {number|string|null} [options.excludeId=null] 编辑/启用时需排除的自身规则 ID
     * @param {boolean} [options.skipSystemProbe=false] 是否跳过系统端口占用探测（如编辑未改端口且已启用时）
     * @returns {Promise<{ok: boolean, port?: number, error?: string}>} 校验结果对象
     * @private
     */
    async _validateListenPort(client, rawPort, protocol = 'tcp', options = {}) {
        const { excludeId = null, skipSystemProbe = false, userId = null, isAdmin = false } = options;
        const port = Number(rawPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            return { ok: false, error: '监听端口必须为 1 ~ 65535 之间的整数' };
        }

        // 0. 80 / 443 仅允许管理员使用
        if ((port === 80 || port === 443) && !isAdmin) {
            return {
                ok: false,
                error: `端口 ${port} 仅允许管理员使用，请更换其他端口`
            };
        }

        // 1. 检查是否为 config.json 动态配置的保留端口
        const reserved = this._getReservedPorts();
        if (reserved.has(port)) {
            return {
                ok: false,
                error: `端口 ${port} 为系统配置保留端口（${reserved.get(port)}），禁止用于外部映射`
            };
        }

        // 2. 检查 port_mapping 表全局唯一性（不区分协议，包含禁用状态的规则；不泄露他人规则名称）
        const sql = excludeId
            ? 'SELECT id, user_id, name, status, protocol FROM port_mapping WHERE listen_port = $1 AND id != $2 LIMIT 1'
            : 'SELECT id, user_id, name, status, protocol FROM port_mapping WHERE listen_port = $1 LIMIT 1';
        const params = excludeId ? [port, excludeId] : [port];
        const check = await client.query(sql, params);
        if (check.rows.length > 0) {
            const exist = check.rows[0];
            if (userId && Number(exist.user_id) === Number(userId)) {
                const statusText = exist.status === 1 ? '已启用' : '已禁用';
                return {
                    ok: false,
                    error: `端口 ${port} 已被您的映射规则「${exist.name}」（${statusText}）占用`
                };
            }
            return {
                ok: false,
                error: `端口 ${port} 已被其他用户占用，请更换其他端口`
            };
        }

        // 3. 实时探测服务器系统端口占用情况
        if (!skipSystemProbe && await this._isPortBusy(port, protocol)) {
            return { ok: false, error: `系统端口 ${port} 已被其他程序占用，请更换其他端口` };
        }

        return { ok: true, port };
    }

    /**
     * 核心变更：按客户端增量刷新监听规则（不踢断其他用户）
     */
    _notifyXnpsReload(clientIds = []) {
        const npcPort = this.app.config.npc_port;
        const ids = [...new Set((Array.isArray(clientIds) ? clientIds : [clientIds]).map(Number).filter(n => Number.isInteger(n) && n > 0))];
        const cmd = ids.length > 0 ? `RELOAD_CLIENT ${ids.join(',')}\n` : 'RELOAD\n';
        const socket = net.connect(npcPort, '127.0.0.1', () => {
            socket.write(cmd);
        });
        socket.on('data', (data) => {
            console.log('[XNPS] Server Reload Response:', data.toString().trim());
            socket.end();
        });
        socket.on('error', (err) => {
            console.error('[XNPS] Failed to notify server reload:', err.message);
        });
    }

    _getUserId() {
        const userHandler = this.server.routeHandlers['/user'];
        return userHandler ? userHandler.getUserId(this.req) : null;
    }

    async _isAdmin(userId, client = null) {
        const userHandler = this.server.routeHandlers['/user'];
        return userHandler && typeof userHandler.isAdmin === 'function'
            ? await userHandler.isAdmin(userId, client)
            : false;
    }

    async list() {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const client = await this.app.db.connect();
        try {
            const result = await client.query(
                `SELECT m.*, c.client_name FROM port_mapping m
                 LEFT JOIN npc_client c ON m.npc_client_id = c.id
                 WHERE m.user_id = $1 ORDER BY m.created_at DESC`,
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
     * 前端端口冲突预检接口（在新增/编辑弹窗提交前或失焦时调用）
     * @param {Object} data 预检参数
     * @param {number|string} data.listen_port 待校验的监听端口
     * @param {string} [data.protocol='tcp'] 映射协议
     * @param {number|string|null} [data.id] 编辑模式下的当前规则 ID
     * @returns {Promise<{success: boolean, error?: string}>} 校验结果
     */
    async checkPort(data = {}) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };

        const { listen_port, protocol, id } = data;
        const client = await this.app.db.connect();
        try {
            let skipSystemProbe = false;
            if (id) {
                const existRes = await client.query(
                    'SELECT listen_port, status FROM port_mapping WHERE id = $1 AND user_id = $2',
                    [id, userId]
                );
                if (existRes.rows.length > 0) {
                    const exist = existRes.rows[0];
                    skipSystemProbe = (Number(exist.listen_port) === Number(listen_port) && exist.status === 1);
                }
            }
            const isAdmin = await this._isAdmin(userId, client);
            const check = await this._validateListenPort(client, listen_port, protocol, {
                excludeId: id || null,
                skipSystemProbe,
                userId,
                isAdmin
            });
            return check.ok ? { success: true } : { success: false, error: check.error };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 新增端口映射规则
     * @param {Object} data 映射规则表单数据
     * @returns {Promise<{success: boolean, error?: string}>} 保存结果
     */
    async add(data) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const { npc_client_id, name, listen_port, target_host, target_port, protocol, p2p_enabled } = data;
        const client = await this.app.db.connect();
        try {
            // 校验 npc_client_id 归属当前用户，防止跨用户劫持
            const ownCli = await client.query('SELECT id FROM npc_client WHERE id = $1 AND user_id = $2', [npc_client_id, userId]);
            if (ownCli.rows.length === 0) {
                return { success: false, error: '所选客户端不存在或无权操作' };
            }
            const isAdmin = await this._isAdmin(userId, client);
            const check = await this._validateListenPort(client, listen_port, protocol, { userId, isAdmin });
            if (!check.ok) return { success: false, error: check.error };

            await client.query(
                `INSERT INTO port_mapping (user_id, npc_client_id, name, listen_port, target_host, target_port, protocol, p2p_enabled, status) 
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1)`,
                [userId, npc_client_id, name, check.port, target_host, target_port, protocol || 'tcp', p2p_enabled === 0 || p2p_enabled === false ? 0 : 1]
            );
            this._notifyXnpsReload([npc_client_id]);
            return { success: true };
        } catch (e) {
            if (e.code === '23505') return { success: false, error: `端口 ${listen_port} 已被占用，请更换其他端口` };
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 更新端口映射规则（排除自身后校验保留端口、映射表全局唯一及系统端口占用）
     * @param {Object} data 映射规则表单数据（必须包含 id）
     * @returns {Promise<{success: boolean, error?: string}>} 更新结果
     */
    async update(data) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const { id, npc_client_id, name, listen_port, target_host, target_port, protocol, p2p_enabled } = data;
        const client = await this.app.db.connect();
        try {
            const existRes = await client.query(
                'SELECT id, npc_client_id, listen_port, status FROM port_mapping WHERE id = $1 AND user_id = $2',
                [id, userId]
            );
            if (existRes.rows.length === 0) {
                return { success: false, error: '映射规则不存在或无权操作' };
            }
            const ownCli = await client.query('SELECT id FROM npc_client WHERE id = $1 AND user_id = $2', [npc_client_id, userId]);
            if (ownCli.rows.length === 0) {
                return { success: false, error: '所选客户端不存在或无权操作' };
            }
            const existing = existRes.rows[0];
            const skipSystemProbe = (Number(existing.listen_port) === Number(listen_port) && existing.status === 1);
            const isAdmin = await this._isAdmin(userId, client);
            const check = await this._validateListenPort(client, listen_port, protocol, {
                excludeId: id,
                skipSystemProbe,
                userId,
                isAdmin
            });
            if (!check.ok) return { success: false, error: check.error };

            await client.query(
                `UPDATE port_mapping SET npc_client_id = $1, name = $2, listen_port = $3, target_host = $4, target_port = $5, protocol = $6, p2p_enabled = $7, updated_at = NOW()
                 WHERE id = $8 AND user_id = $9`,
                [npc_client_id, name, check.port, target_host, target_port, protocol || 'tcp', p2p_enabled === 0 || p2p_enabled === false ? 0 : 1, id, userId]
            );
            this._notifyXnpsReload([existing.npc_client_id, npc_client_id]);
            return { success: true };
        } catch (e) {
            if (e.code === '23505') return { success: false, error: `端口 ${listen_port} 已被占用，请更换其他端口` };
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 切换映射规则 P2P 直连开关
     * @param {number|string} id 映射规则 ID
     * @param {boolean} enabled 是否启用 P2P
     * @returns {Promise<{success: boolean, error?: string}>} 操作结果
     */
    async toggleP2p(id, enabled) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const client = await this.app.db.connect();
        try {
            await client.query(
                'UPDATE port_mapping SET p2p_enabled = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3',
                [enabled ? 1 : 0, id, userId]
            );
            return { success: true };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 删除指定端口映射规则
     * @param {number|string} id 映射规则 ID
     * @returns {Promise<{success: boolean, error?: string}>} 删除结果
     */
    async delete(id) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const client = await this.app.db.connect();
        try {
            const delRes = await client.query('DELETE FROM port_mapping WHERE id = $1 AND user_id = $2 RETURNING npc_client_id', [id, userId]);
            if (delRes.rows.length > 0) this._notifyXnpsReload([delRes.rows[0].npc_client_id]);
            return { success: true };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 切换映射规则启用/禁用状态；启用前校验端口是否被保留或被系统其他进程占用
     * @param {number|string} id 映射规则 ID
     * @param {number|boolean} status 目标状态（1/true 启用，0/false 禁用）
     * @returns {Promise<{success: boolean, error?: string}>} 操作结果
     */
    async toggleStatus(id, status) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const nextStatus = status ? 1 : 0;
        const client = await this.app.db.connect();
        try {
            const existRes = await client.query(
                'SELECT id, npc_client_id, listen_port, protocol, status FROM port_mapping WHERE id = $1 AND user_id = $2',
                [id, userId]
            );
            if (existRes.rows.length === 0) {
                return { success: false, error: '映射规则不存在或无权操作' };
            }
            const row = existRes.rows[0];
            if (nextStatus === 1 && row.status !== 1) {
                const isAdmin = await this._isAdmin(userId, client);
                const check = await this._validateListenPort(client, row.listen_port, row.protocol, {
                    excludeId: id,
                    skipSystemProbe: false,
                    userId,
                    isAdmin
                });
                if (!check.ok) return { success: false, error: check.error };
            }

            await client.query(
                'UPDATE port_mapping SET status = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3',
                [nextStatus, id, userId]
            );
            this._notifyXnpsReload([row.npc_client_id]);
            return { success: true };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }
}

module.exports = PortMappingHandler;
