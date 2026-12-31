/**
 * 用户处理器 - 处理用户登录、认证等请求
 * 使用 app.db 统一连接池
 */
const Handler = require('../../lib/mmsrv/handler.js');
const crypto = require('crypto');

function hashPassword(plain) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(plain), salt, 64).toString('hex');
    return `scrypt$${salt}$${derived}`;
}

function verifyPassword(plain, stored) {
    if (!stored || typeof stored !== 'string') return { ok: false, legacy: false };
    if (stored.startsWith('scrypt$')) {
        const parts = stored.split('$');
        if (parts.length !== 3) return { ok: false, legacy: false };
        const derived = crypto.scryptSync(String(plain), parts[1], 64);
        const expected = Buffer.from(parts[2], 'hex');
        const ok = derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
        return { ok, legacy: false };
    }
    // 兼容历史明文密码，登录成功后会自动升级为 scrypt 哈希
    const a = Buffer.from(String(plain), 'utf8');
    const b = Buffer.from(stored, 'utf8');
    const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    return { ok, legacy: ok };
}

class UserHandler extends Handler {
    constructor(server) {
        super(server);
        this.app = server;
    }

    /**
     * 统一身份解析方法：从请求签名 Cookie 中获取当前登录用户 ID（禁止未签名 Base64 回退）
     * @returns {number|null} 用户ID，未登录或签名校验失败返回 null
     */
    getUserId(req = null) {
        const targetReq = req || this.req;
        if (!targetReq || !targetReq.headers) return null;
        const cookie = targetReq.headers.cookie || '';
        const match = cookie.match(/(?:^|;\s*)xnps_user=([^;]+)/);
        if (!match) return null;

        const userData = this._decryptCookie(match[1]);
        const uid = userData && Number(userData.userId);
        return (Number.isInteger(uid) && uid > 0) ? uid : null;
    }

    /**
     * 查询指定用户是否为管理员 (is_admin = 1)
     * @param {number} userId
     * @param {Object} [dbClient] 可选已有数据库连接
     * @returns {Promise<boolean>}
     */
    async isAdmin(userId, dbClient = null) {
        if (!userId) return false;
        const client = dbClient || await this.app.db.connect();
        try {
            const res = await client.query(
                'SELECT COALESCE(is_admin, 0) AS is_admin FROM "user" WHERE id = $1 AND status = 1',
                [userId]
            );
            return res.rows.length > 0 && Number(res.rows[0].is_admin) === 1;
        } catch (e) {
            return false;
        } finally {
            if (!dbClient) client.release();
        }
    }

    /**
     * 用户登录
     * @param {string} username - 用户名
     * @param {string} password - 密码
     * @returns {Object} 登录结果
     */
    async login(username, password) {
        const client = await this.app.db.connect();
        try {
            const result = await client.query(
                'SELECT id, username, password, status, COALESCE(is_admin, 0) AS is_admin FROM "user" WHERE username = $1',
                [username]
            );

            if (result.rows.length === 0) {
                return { success: false, error: '用户名或密码错误' };
            }

            const user = result.rows[0];
            const check = verifyPassword(password, user.password);
            if (!check.ok) {
                return { success: false, error: '用户名或密码错误' };
            }

            if (user.status !== 1) {
                return { success: false, error: '账号已被禁用' };
            }

            // 历史明文密码自动升级为 scrypt 加盐哈希
            if (check.legacy) {
                const newHash = hashPassword(password);
                await client.query('UPDATE "user" SET password = $1, updated_at = NOW() WHERE id = $2', [newHash, user.id]).catch(() => {});
            }

            const token = `${user.id}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;

            const userData = {
                userId: user.id,
                username: user.username,
                is_admin: Number(user.is_admin) === 1 ? 1 : 0,
                token: token,
                expireTime: '永久'
            };

            // 始终使用 HMAC-SHA256 签名 Cookie，禁止明文伪造
            const cookieValue = this._encryptCookie(userData);
            if (!cookieValue) {
                return { success: false, error: '服务端签名密钥未配置' };
            }

            // 设置 Cookie（有效期1年）
            const expires = new Date();
            expires.setFullYear(expires.getFullYear() + 1);
            this.res.setHeader('Set-Cookie', `xnps_user=${cookieValue}; Path=/; Expires=${expires.toUTCString()}; SameSite=Strict`);

            return {
                userId: user.id,
                username: user.username,
                is_admin: Number(user.is_admin) === 1 ? 1 : 0,
                token: token
            };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 用户自助注册并自动登录（始终为普通用户 is_admin = 0）
     * @param {string} username - 用户名
     * @param {string} password - 密码
     */
    async register(username, password) {
        const name = String(username || '').trim();
        const pwd = String(password || '');
        if (!/^[a-zA-Z0-9_]{3,32}$/.test(name)) {
            return { success: false, error: '用户名需为 3~32 位字母、数字或下划线' };
        }
        if (pwd.length < 6) {
            return { success: false, error: '密码长度不能少于 6 位' };
        }

        const client = await this.app.db.connect();
        try {
            const exist = await client.query('SELECT id FROM "user" WHERE username = $1', [name]);
            if (exist.rows.length > 0) {
                return { success: false, error: '用户名已存在' };
            }
            const hashed = hashPassword(pwd);
            await client.query(
                'INSERT INTO "user" (username, password, status, is_admin) VALUES ($1, $2, 1, 0)',
                [name, hashed]
            );
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }

        return await this.login(name, pwd);
    }

    /**
     * 验证token有效性
     * @param {string} token - 令牌
     * @returns {boolean} 是否有效
     */
    async validateToken(token) {
        if (!token || typeof token !== 'string') {
            return false;
        }

        const parts = token.split('-');
        return parts.length === 3 && parseInt(parts[0]) > 0;
    }

    /**
     * 用户登出
     */
    async logout() {
        this.res.setHeader('Set-Cookie', 'xnps_user=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 UTC; SameSite=Strict');
        return {};
    }

    /**
     * 获取当前登录用户信息（禁止按任意 token 查询他人信息）
     */
    async getUserInfo() {
        const userId = this.getUserId();
        if (!userId) return { success: false, error: '请先登录' };

        const client = await this.app.db.connect();
        try {
            const result = await client.query(
                'SELECT id, username, COALESCE(is_admin, 0) AS is_admin, created_at FROM "user" WHERE id = $1',
                [userId]
            );

            if (result.rows.length === 0) {
                return { success: false, error: '用户不存在' };
            }

            return result.rows[0];
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }

    /**
     * 修改密码
     * @param {string} oldPassword - 旧密码
     * @param {string} newPassword - 新密码
     */
    async updatePassword(oldPassword, newPassword) {
        const userId = this.getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        if (!newPassword || String(newPassword).length < 6) {
            return { success: false, error: '新密码长度不能少于 6 位' };
        }

        const client = await this.app.db.connect();
        try {
            const checkResult = await client.query(
                'SELECT id, password FROM "user" WHERE id = $1',
                [userId]
            );

            if (checkResult.rows.length === 0 || !verifyPassword(oldPassword, checkResult.rows[0].password).ok) {
                return { success: false, error: '旧密码错误' };
            }

            const hashed = hashPassword(newPassword);
            await client.query(
                'UPDATE "user" SET password = $1, updated_at = NOW() WHERE id = $2',
                [hashed, userId]
            );

            return { success: true };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            client.release();
        }
    }
}

module.exports = UserHandler;
