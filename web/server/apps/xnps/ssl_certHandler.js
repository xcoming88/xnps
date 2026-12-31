const Handler = require('../../lib/mmsrv/handler.js');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const os = require('os');
const path = require('path');
const acme = require('acme-client');
const AdmZip = require('adm-zip');
const { Client: SshClient } = require('ssh2');
const acmeDns = require('./acme_dns');

const manualOrders = new Map(); // certId -> { client, order, challenges, csr, privateKey, domains }
const certTasks = new Map(); // certId -> { state, logs: [], startedAt }
let renewalStarted = false;

class SslCertHandler extends Handler {
    constructor(server) {
        super(server);
        this.app = server;
        this._initOnce();
    }

    _initOnce() {
        if (renewalStarted) return;
        renewalStarted = true;
        setTimeout(() => {
            this._ensureSchema().then(() => {
                setTimeout(() => this._runAutoRenewal().catch(() => {}), 60000);
                setInterval(() => this._runAutoRenewal().catch(() => {}), 12 * 3600 * 1000);
            });
        }, 2000);
    }

    async _ensureSchema() {
        if (!this.app.db) return;
        try {
            await this.app.db.query(`
                CREATE TABLE IF NOT EXISTS ssl_cert (
                    id SERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL,
                    domains TEXT NOT NULL,
                    ca_provider VARCHAR(30) DEFAULT 'letsencrypt',
                    dns_provider VARCHAR(30) DEFAULT 'manual',
                    dns_key_id VARCHAR(255),
                    dns_key_secret VARCHAR(255),
                    eab_kid VARCHAR(255),
                    eab_hmac VARCHAR(255),
                    cert_pem TEXT,
                    key_pem TEXT,
                    expires_at TIMESTAMP,
                    auto_renew SMALLINT DEFAULT 1,
                    ssh_host VARCHAR(100),
                    ssh_port INTEGER DEFAULT 22,
                    ssh_user VARCHAR(100),
                    ssh_password VARCHAR(255),
                    remote_dir VARCHAR(255),
                    cert_filename VARCHAR(100) DEFAULT 'fullchain.pem',
                    key_filename VARCHAR(100) DEFAULT 'privkey.pem',
                    post_cmd VARCHAR(255),
                    status VARCHAR(30) DEFAULT 'pending',
                    last_error TEXT,
                    last_renew_at TIMESTAMP,
                    created_at TIMESTAMP DEFAULT NOW(),
                    updated_at TIMESTAMP DEFAULT NOW()
                );
            `);
        } catch (e) {
            console.error('[SSL] 建表失败:', e.message);
        }
    }

    _getUserId() {
        const userHandler = this.server.routeHandlers['/user'];
        return userHandler ? userHandler.getUserId(this.req) : null;
    }

    async _isAdmin(userId) {
        if (!userId) return false;
        const userHandler = this.server.routeHandlers['/user'];
        if (userHandler && typeof userHandler.isAdmin === 'function') {
            return await userHandler.isAdmin(userId);
        }
        try {
            const res = await this.app.db.query('SELECT COALESCE(is_admin, 0) AS is_admin FROM "user" WHERE id = $1 AND status = 1', [userId]);
            return res.rows.length > 0 && Number(res.rows[0].is_admin) === 1;
        } catch (_) {
            return false;
        }
    }

    _getSelfIps() {
        const ips = new Set(['127.0.0.1', '::1', '0.0.0.0', '::']);
        const nets = os.networkInterfaces();
        for (const list of Object.values(nets)) {
            for (const info of list || []) {
                if (info && info.address) {
                    ips.add(info.address.toLowerCase().replace(/^::ffff:/, ''));
                }
            }
        }
        return ips;
    }

    _isForbiddenSshIp(rawIp) {
        if (!rawIp) return true;
        const ip = String(rawIp).trim().toLowerCase().replace(/^::ffff:/, '');
        if (this._getSelfIps().has(ip)) return true;
        if (ip.includes(':')) {
            if (ip === '::' || ip === '::1' || ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) return true;
            return false;
        }
        const p = ip.split('.').map(Number);
        if (p.length !== 4 || p.some(isNaN)) return true;
        if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
        if (p[0] === 169 && p[1] === 254) return true;
        if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
        if (p[0] === 192 && p[1] === 168) return true;
        if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
        return false;
    }

    async _validateSshHost(rawHost, userId) {
        const host = String(rawHost || '').trim();
        if (!host) return { ok: true };
        if (await this._isAdmin(userId)) return { ok: true };

        const lower = host.toLowerCase().replace(/^\[|\]$/g, '');
        if (lower === 'localhost' || lower.endsWith('.localhost') || lower === 'localhost.localdomain') {
            return { ok: false, error: '普通用户禁止将 SSH 部署目标设为当前服务器或本机/内网地址，请填写您自己的公网服务器地址' };
        }
        if (net.isIP(lower)) {
            if (this._isForbiddenSshIp(lower)) {
                return { ok: false, error: '普通用户禁止将 SSH 部署目标设为当前服务器或本机/内网地址，请填写您自己的公网服务器地址' };
            }
            return { ok: true };
        }
        try {
            const addrs = await dns.lookup(lower, { all: true });
            if (!addrs || addrs.length === 0) {
                return { ok: false, error: `SSH 目标域名 ${host} 无法解析` };
            }
            for (const a of addrs) {
                if (this._isForbiddenSshIp(a.address)) {
                    return { ok: false, error: `SSH 目标域名 ${host} 解析到了当前服务器或本机/内网地址，普通用户禁止使用` };
                }
            }
            return { ok: true };
        } catch (e) {
            return { ok: false, error: `SSH 目标主机 ${host} 解析失败: ${e.message}` };
        }
    }

    _parseDomains(raw) {
        return [...new Set(String(raw || '').split(/[\s,;，；]+/).map(s => s.trim().toLowerCase()).filter(Boolean))];
    }

    async _createAcmeClient(row) {
        const dirUrl = row.ca_provider === 'zerossl'
            ? acme.directory.zerossl.production
            : acme.directory.letsencrypt.production;
        const accountKey = await acme.crypto.createPrivateKey();
        const client = new acme.Client({
            directoryUrl: dirUrl,
            accountKey,
            ...(row.ca_provider === 'zerossl' && row.eab_kid && row.eab_hmac
                ? { externalAccountBinding: { kid: row.eab_kid, hmacKey: row.eab_hmac } }
                : {})
        });
        await client.createAccount({ termsOfServiceAgreed: true });
        return client;
    }

    async _deployViaSsh(row, certPem, keyPem) {
        if (!row.ssh_host || !row.ssh_user || !row.remote_dir) return false;
        const hostCheck = await this._validateSshHost(row.ssh_host, row.user_id);
        if (!hostCheck.ok) {
            throw new Error(hostCheck.error);
        }
        const remoteDir = row.remote_dir.replace(/\/+$/, '');
        const certFile = `${remoteDir}/${row.cert_filename || 'fullchain.pem'}`;
        const keyFile = `${remoteDir}/${row.key_filename || 'privkey.pem'}`;

        return new Promise((resolve, reject) => {
            const conn = new SshClient();
            conn.on('ready', () => {
                conn.sftp((err, sftp) => {
                    if (err) { conn.end(); return reject(err); }
                    sftp.writeFile(certFile, Buffer.from(certPem, 'utf8'), (e1) => {
                        if (e1) { conn.end(); return reject(e1); }
                        sftp.writeFile(keyFile, Buffer.from(keyPem, 'utf8'), (e2) => {
                            if (e2) { conn.end(); return reject(e2); }
                            if (!row.post_cmd) {
                                conn.end();
                                return resolve(true);
                            }
                            conn.exec(row.post_cmd, (e3, stream) => {
                                if (e3) { conn.end(); return reject(e3); }
                                stream.on('close', () => { conn.end(); resolve(true); });
                                stream.on('data', () => {});
                                stream.stderr.on('data', () => {});
                            });
                        });
                    });
                });
            });
            conn.on('error', reject);
            conn.connect({
                host: row.ssh_host,
                port: parseInt(row.ssh_port, 10) || 22,
                username: row.ssh_user,
                password: row.ssh_password || '',
                readyTimeout: 10000
            });
        });
    }

    _addTaskLog(certId, msg) {
        const ts = new Date().toLocaleTimeString();
        let t = certTasks.get(certId);
        if (!t) {
            t = { state: 'running', logs: [], startedAt: Date.now() };
            certTasks.set(certId, t);
        }
        t.logs.push(`[${ts}] ${msg}`);
        if (t.logs.length > 30) t.logs.shift();
    }

    async _issueAuto(row) {
        const domainList = this._parseDomains(row.domains);
        if (domainList.length === 0) throw new Error('域名不能为空');

        this._addTaskLog(row.id, `开始为 [${row.domains}] 申请证书 (${row.ca_provider})...`);
        const client = await this._createAcmeClient(row);
        this._addTaskLog(row.id, 'ACME 账号已就绪，正在生成 CSR...');
        const [privateKey, csr] = await acme.crypto.createCsr({
            commonName: domainList[0],
            altNames: domainList
        });

        const txtRecords = [];
        let certPem;
        try {
            certPem = await client.auto({
                csr,
                termsOfServiceAgreed: true,
                challengePriority: ['dns-01'],
                challengeCreateFn: async (authz, challenge, keyAuthorization) => {
                    this._addTaskLog(row.id, `正在添加 DNS TXT 验证记录 (${authz.identifier.value})...`);
                    const ctx = await acmeDns.addTxtRecord(
                        row.dns_provider,
                        row.dns_key_id,
                        row.dns_key_secret,
                        authz.identifier.value,
                        keyAuthorization
                    );
                    txtRecords.push(ctx);
                    this._addTaskLog(row.id, `TXT 已添加，等待 DNS 解析生效 (8秒)...`);
                    await new Promise(r => setTimeout(r, 8000));
                },
                challengeRemoveFn: async () => {}
            });
        } finally {
            for (const ctx of txtRecords) {
                await acmeDns.removeTxtRecord(ctx, row.dns_key_id, row.dns_key_secret);
            }
        }

        this._addTaskLog(row.id, 'CA 验证通过，正在保存证书到数据库...');
        const keyStr = privateKey.toString();
        const x509 = new crypto.X509Certificate(certPem);
        const expiresAt = new Date(x509.validTo);

        await this.app.db.query(
            `UPDATE ssl_cert SET cert_pem = $1, key_pem = $2, expires_at = $3, status = 'active', last_error = NULL, last_renew_at = NOW(), updated_at = NOW() WHERE id = $4`,
            [certPem, keyStr, expiresAt, row.id]
        );

        let sshDeployed = false;
        if (row.ssh_host && row.ssh_user && row.remote_dir) {
            this._addTaskLog(row.id, `正在通过 SSH 上传证书到 ${row.ssh_host}:${row.remote_dir}...`);
            await this._deployViaSsh(row, certPem, keyStr);
            sshDeployed = true;
            this._addTaskLog(row.id, '✅ SSH 部署与命令执行完成！');
        } else {
            this._addTaskLog(row.id, '✅ 证书签发完成！');
        }
        return { success: true, expires_at: expiresAt, sshDeployed };
    }

    async _runAutoRenewal() {
        const res = await this.app.db.query(
            `SELECT * FROM ssl_cert WHERE auto_renew = 1 AND dns_provider <> 'manual' AND (expires_at IS NULL OR expires_at < NOW() + INTERVAL '30 days')`
        );
        for (const row of res.rows) {
            try {
                console.log(`[SSL] 🔄 自动续期证书: ${row.domains}`);
                await this._issueAuto(row);
            } catch (e) {
                console.error(`[SSL] ❌ 自动续期失败 (${row.domains}):`, e.message);
                await this.app.db.query(
                    `UPDATE ssl_cert SET status = 'error', last_error = $1, updated_at = NOW() WHERE id = $2`,
                    [e.message, row.id]
                ).catch(() => {});
            }
        }
    }

    async list() {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        await this._ensureSchema();
        const res = await this.app.db.query(
            `SELECT id, domains, ca_provider, dns_provider, dns_key_id,
                    CASE WHEN dns_key_secret IS NOT NULL AND dns_key_secret <> '' THEN '******' ELSE '' END AS dns_key_secret,
                    eab_kid, expires_at, auto_renew, ssh_host, ssh_port, ssh_user,
                    CASE WHEN ssh_password IS NOT NULL AND ssh_password <> '' THEN '******' ELSE '' END AS ssh_password_mask,
                    remote_dir, cert_filename, key_filename, post_cmd, status, last_error, last_renew_at,
                    (cert_pem IS NOT NULL AND cert_pem <> '') AS has_cert
             FROM ssl_cert WHERE user_id = $1 ORDER BY id DESC`,
            [userId]
        );
        return res.rows;
    }

    async save(data) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const domains = this._parseDomains(data.domains).join(', ');
        if (!domains) return { success: false, error: '请至少输入一个有效域名' };

        if (data.ssh_host) {
            const hostCheck = await this._validateSshHost(data.ssh_host, userId);
            if (!hostCheck.ok) return { success: false, error: hostCheck.error };
        }

        const ca = data.ca_provider || 'letsencrypt';
        const dns = data.dns_provider || 'manual';
        const autoRenew = data.auto_renew === 0 || data.auto_renew === false ? 0 : 1;

        if (data.id) {
            const oldRes = await this.app.db.query('SELECT dns_key_secret, ssh_password FROM ssl_cert WHERE id = $1 AND user_id = $2', [data.id, userId]);
            if (oldRes.rows.length === 0) return { success: false, error: '记录不存在' };
            const secret = data.dns_key_secret && data.dns_key_secret !== '******' ? data.dns_key_secret : oldRes.rows[0].dns_key_secret;
            const sshPwd = data.ssh_password && data.ssh_password !== '******' ? data.ssh_password : oldRes.rows[0].ssh_password;

            await this.app.db.query(
                `UPDATE ssl_cert SET domains=$1, ca_provider=$2, dns_provider=$3, dns_key_id=$4, dns_key_secret=$5,
                 eab_kid=$6, eab_hmac=$7, auto_renew=$8, ssh_host=$9, ssh_port=$10, ssh_user=$11, ssh_password=$12,
                 remote_dir=$13, cert_filename=$14, key_filename=$15, post_cmd=$16, updated_at=NOW()
                 WHERE id=$17 AND user_id=$18`,
                [domains, ca, dns, data.dns_key_id || '', secret || '', data.eab_kid || '', data.eab_hmac || '',
                 autoRenew, data.ssh_host || '', parseInt(data.ssh_port, 10) || 22, data.ssh_user || '', sshPwd || '',
                 data.remote_dir || '', data.cert_filename || 'fullchain.pem', data.key_filename || 'privkey.pem', data.post_cmd || '',
                 data.id, userId]
            );
            return { success: true, id: data.id };
        }

        let secret = data.dns_key_secret || '';
        let sshPwd = data.ssh_password || '';
        if (!data.id && data.clone_from_id) {
            const srcRes = await this.app.db.query('SELECT dns_key_secret, ssh_password FROM ssl_cert WHERE id = $1 AND user_id = $2', [data.clone_from_id, userId]);
            if (srcRes.rows.length > 0) {
                if (!secret || secret === '******') secret = srcRes.rows[0].dns_key_secret || '';
                if (!sshPwd || sshPwd === '******') sshPwd = srcRes.rows[0].ssh_password || '';
            }
        }
        if (secret === '******') secret = '';
        if (sshPwd === '******') sshPwd = '';

        const ins = await this.app.db.query(
            `INSERT INTO ssl_cert (user_id, domains, ca_provider, dns_provider, dns_key_id, dns_key_secret, eab_kid, eab_hmac,
             auto_renew, ssh_host, ssh_port, ssh_user, ssh_password, remote_dir, cert_filename, key_filename, post_cmd)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
            [userId, domains, ca, dns, data.dns_key_id || '', secret, data.eab_kid || '', data.eab_hmac || '',
             autoRenew, data.ssh_host || '', parseInt(data.ssh_port, 10) || 22, data.ssh_user || '', sshPwd,
             data.remote_dir || '', data.cert_filename || 'fullchain.pem', data.key_filename || 'privkey.pem', data.post_cmd || '']
        );
        return { success: true, id: ins.rows[0].id };
    }

    async delete(id) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        manualOrders.delete(id);
        await this.app.db.query('DELETE FROM ssl_cert WHERE id = $1 AND user_id = $2', [id, userId]);
        return { success: true };
    }

    async applyAuto(id) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const res = await this.app.db.query('SELECT * FROM ssl_cert WHERE id = $1 AND user_id = $2', [id, userId]);
        if (res.rows.length === 0) return { success: false, error: '证书记录不存在' };
        const row = res.rows[0];
        if (row.dns_provider === 'manual') return { success: false, error: '当前为手动 DNS 模式，请使用手动验证签发' };

        certTasks.set(id, { state: 'running', logs: [`[${new Date().toLocaleTimeString()}] 已提交后台签发任务...`], startedAt: Date.now() });
        this._issueAuto(row).then(() => {
            const t = certTasks.get(id);
            if (t) t.state = 'done';
        }).catch(async (e) => {
            this._addTaskLog(id, `❌ 失败: ${e.message}`);
            const t = certTasks.get(id);
            if (t) t.state = 'error';
            await this.app.db.query(`UPDATE ssl_cert SET status='error', last_error=$1, updated_at=NOW() WHERE id=$2`, [e.message, id]).catch(() => {});
        });
        return { success: true, started: true };
    }

    async getProgress(id) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const t = certTasks.get(id);
        if (t) return { success: true, state: t.state, logs: t.logs };

        const res = await this.app.db.query('SELECT status, last_error, expires_at, last_renew_at FROM ssl_cert WHERE id = $1 AND user_id = $2', [id, userId]);
        if (res.rows.length === 0) return { success: false };
        const r = res.rows[0];
        if (r.status === 'active') {
            return { success: true, state: 'done', logs: ['✅ 证书签发并部署完成（服务已重启生效）'] };
        }
        return { success: true, state: r.status === 'error' ? 'error' : 'idle', logs: r.last_error ? [`❌ ${r.last_error}`] : [] };
    }

    async startManual(id) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const res = await this.app.db.query('SELECT * FROM ssl_cert WHERE id = $1 AND user_id = $2', [id, userId]);
        if (res.rows.length === 0) return { success: false, error: '证书记录不存在' };
        const row = res.rows[0];
        const domainList = this._parseDomains(row.domains);
        if (domainList.length === 0) return { success: false, error: '域名不能为空' };

        try {
            const client = await this._createAcmeClient(row);
            const [privateKey, csr] = await acme.crypto.createCsr({ commonName: domainList[0], altNames: domainList });
            const order = await client.createOrder({ identifiers: domainList.map(d => ({ type: 'dns', value: d })) });
            const authzs = await client.getAuthorizations(order);

            const challenges = [];
            const txtList = [];
            for (const authz of authzs) {
                const ch = authz.challenges.find(c => c.type === 'dns-01');
                if (!ch) continue;
                const keyAuth = await client.getChallengeKeyAuthorization(ch);
                const { rootDomain, sub } = acmeDns.splitDomain(authz.identifier.value);
                const rr = sub ? `_acme-challenge.${sub}` : '_acme-challenge';
                challenges.push({ authz, ch });
                txtList.push({ domain: authz.identifier.value, rootDomain, rr, fqdn: `${rr}.${rootDomain}`, value: keyAuth });
            }

            manualOrders.set(row.id, { client, order, challenges, csr, privateKey });
            return { success: true, records: txtList };
        } catch (e) {
            return { success: false, error: e.message };
        }
    }

    async verifyManual(id) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const res = await this.app.db.query('SELECT * FROM ssl_cert WHERE id = $1 AND user_id = $2', [id, userId]);
        if (res.rows.length === 0) return { success: false, error: '证书记录不存在' };
        const row = res.rows[0];
        const pending = manualOrders.get(row.id);
        if (!pending) return { success: false, error: '未找到待验证订单，请重新点击「手动申请」获取 TXT 记录' };

        try {
            for (const item of pending.challenges) {
                await pending.client.completeChallenge(item.ch);
                await pending.client.waitForValidStatus(item.ch);
            }
            const finalized = await pending.client.finalizeOrder(pending.order, pending.csr);
            const certPem = await pending.client.getCertificate(finalized);
            const keyStr = pending.privateKey.toString();
            const x509 = new crypto.X509Certificate(certPem);
            const expiresAt = new Date(x509.validTo);

            await this.app.db.query(
                `UPDATE ssl_cert SET cert_pem=$1, key_pem=$2, expires_at=$3, status='active', last_error=NULL, last_renew_at=NOW(), updated_at=NOW() WHERE id=$4`,
                [certPem, keyStr, expiresAt, row.id]
            );
            manualOrders.delete(row.id);

            let sshDeployed = false;
            if (row.ssh_host && row.ssh_user && row.remote_dir) {
                await this._deployViaSsh(row, certPem, keyStr);
                sshDeployed = true;
            }
            return { success: true, expires_at: expiresAt, sshDeployed };
        } catch (e) {
            await this.app.db.query(`UPDATE ssl_cert SET status='error', last_error=$1, updated_at=NOW() WHERE id=$2`, [e.message, row.id]);
            return { success: false, error: e.message };
        }
    }

    async pushSsh(id) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const res = await this.app.db.query('SELECT * FROM ssl_cert WHERE id = $1 AND user_id = $2', [id, userId]);
        if (res.rows.length === 0) return { success: false, error: '记录不存在' };
        const row = res.rows[0];
        if (!row.cert_pem || !row.key_pem) return { success: false, error: '尚未签发证书' };
        if (!row.ssh_host || !row.ssh_user || !row.remote_dir) return { success: false, error: '未配置完整的 SSH 部署信息' };
        try {
            await this._deployViaSsh(row, row.cert_pem, row.key_pem);
            return { success: true };
        } catch (e) {
            return { success: false, error: e.message };
        }
    }

    async downloadZip(id) {
        const userId = this._getUserId();
        if (!userId) return { success: false, error: '请先登录' };
        const res = await this.app.db.query('SELECT domains, cert_pem, key_pem, cert_filename, key_filename FROM ssl_cert WHERE id = $1 AND user_id = $2', [id, userId]);
        if (res.rows.length === 0 || !res.rows[0].cert_pem) return { success: false, error: '暂无可下载证书' };
        const r = res.rows[0];
        const zip = new AdmZip();
        const certBuf = Buffer.from(r.cert_pem, 'utf8');
        const keyBuf = Buffer.from(r.key_pem, 'utf8');

        // 1. 通用 / 本系统 PEM 格式
        zip.addFile(r.cert_filename || 'fullchain.pem', certBuf);
        zip.addFile(r.key_filename || 'privkey.pem', keyBuf);

        // 2. Nginx (.crt / .key) 格式
        zip.addFile('nginx/fullchain.crt', certBuf);
        zip.addFile('nginx/privkey.key', keyBuf);

        // 3. Apache 拆分格式 (cert.pem + chain.pem + privkey.pem)
        const certs = r.cert_pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [r.cert_pem];
        zip.addFile('apache/cert.pem', Buffer.from(certs[0] + '\n', 'utf8'));
        if (certs.length > 1) {
            zip.addFile('apache/chain.pem', Buffer.from(certs.slice(1).join('\n') + '\n', 'utf8'));
        }
        zip.addFile('apache/fullchain.pem', certBuf);
        zip.addFile('apache/privkey.pem', keyBuf);

        zip.addFile('说明.txt', Buffer.from(
            '1. 根目录 fullchain.pem / privkey.pem：适用于本系统 (xnps_web)、Node.js 及通用 PEM 环境\n' +
            '2. nginx/ 目录：fullchain.crt + privkey.key 适用于 Nginx\n' +
            '3. apache/ 目录：cert.pem + chain.pem + privkey.pem 适用于 Apache\n',
            'utf8'
        ));

        return {
            success: true,
            filename: `${r.domains.split(',')[0].trim().replace(/\*/g, '_')}_ssl.zip`,
            base64: zip.toBuffer().toString('base64')
        };
    }
}

module.exports = SslCertHandler;
