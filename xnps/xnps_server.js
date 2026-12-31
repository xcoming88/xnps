const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const TunnelManager = require('./tunnel_manager');

let webConfig = null;
let pool = null;
let tunnelManager = null;
let npcServer = null;
let udpServer = null;

const activeClients = new Map();
const pendingWebTests = new Map();

function normalizeIp(ip) {
    return ip ? ip.replace(/^::ffff:/, '') : '';
}

function isLoopbackIp(ip) {
    const n = normalizeIp(ip);
    return n === '127.0.0.1' || n === '::1';
}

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
    const a = Buffer.from(String(plain), 'utf8');
    const b = Buffer.from(stored, 'utf8');
    const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    return { ok, legacy: ok };
}

async function ensureSchema() {
    if (!pool) return;
    try {
        await pool.query('ALTER TABLE "user" ADD COLUMN IF NOT EXISTS is_admin SMALLINT DEFAULT 0');
        await pool.query('UPDATE "user" SET is_admin = 1 WHERE id = 1 AND COALESCE(is_admin, 0) = 0');
        await pool.query('ALTER TABLE npc_client ADD COLUMN IF NOT EXISTS udp_endpoint VARCHAR(80)');
        await pool.query('ALTER TABLE npc_client ADD COLUMN IF NOT EXISTS public_reachable SMALLINT DEFAULT 0');
        await pool.query('ALTER TABLE port_mapping ADD COLUMN IF NOT EXISTS p2p_enabled SMALLINT DEFAULT 1');
        await pool.query('ALTER TABLE ddns ADD COLUMN IF NOT EXISTS auto_update SMALLINT DEFAULT 1');
        try {
            await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_port_mapping_listen_port ON port_mapping(listen_port)');
        } catch (idxErr) {
            console.error('[数据库] listen_port 唯一索引创建失败（请检查是否有历史重复端口）:', idxErr.message);
        }
    } catch (e) {
        console.error('[数据库] Schema 兼容检查异常:', e.message);
    }
}

function isPublicRoutableIp(ip) {
    if (!ip) return false;
    const s = ip.toLowerCase();
    if (s.includes(':')) {
        if (s === '::1' || s.startsWith('fe80:') || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('::ffff:')) return false;
        return true;
    }
    const p = s.split('.').map(Number);
    if (p.length !== 4 || p.some(isNaN)) return false;
    if (p[0] === 10 || p[0] === 127 || p[0] === 0) return false;
    if (p[0] === 169 && p[1] === 254) return false;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
    if (p[0] === 192 && p[1] === 168) return false;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return false;
    return true;
}

function verifyClientReachability(session, probePort) {
    return new Promise((resolve) => {
        if (!probePort || !isPublicRoutableIp(session.connectIp)) {
            session.publicReachable = false;
            pool.query('UPDATE npc_client SET public_reachable = 0 WHERE id = $1', [session.dbId]).catch(() => {});
            return resolve(false);
        }
        const s = net.connect({ host: session.connectIp, port: probePort, timeout: 3000 });
        let buf = '';
        let done = false;
        const finish = (ok) => {
            if (done) return;
            done = true;
            s.destroy();
            session.publicReachable = ok;
            pool.query('UPDATE npc_client SET public_reachable = $1 WHERE id = $2', [ok ? 1 : 0, session.dbId]).catch(() => {});
            if (ok) {
                console.log(`[DDNS] ✅ 客户端 ${session.name} 公网可达 [${session.connectIp}:${probePort}]，检查域名解析任务...`);
                triggerDdnsUpdate(session.dbId, session.connectIp, true).catch(() => {});
            } else {
                console.log(`[DDNS] ℹ️ 客户端 ${session.name} [${session.connectIp}] 位于 NAT/防火墙后，不上报域名解析`);
            }
            resolve(ok);
        };
        s.on('data', (d) => {
            buf += d.toString();
            if (buf.includes('XNPS_PROBE_OK')) finish(true);
        });
        s.on('timeout', () => finish(false));
        s.on('error', () => finish(false));
    });
}

function refreshConfig() {
    try {
        const configPath = path.join(__dirname, '../web/server/apps/xnps/config.json');
        webConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (!pool) {
            pool = new Pool(webConfig.db);
            tunnelManager = new TunnelManager(pool);
            console.log(`[数据库] 🛢️ 连接池初始化成功。`);
            ensureSchema();
        }
        // 异步且非阻塞启动全局在线客户端的域名解析同步 (需求 1)
        triggerAllDdnsUpdates().catch((err) => {
            console.error('[DDNS] 启动全局同步异常:', err.message);
        });
    } catch (e) { console.error('[配置] ❌ 错误:', e.message); }
}

function startUdpServer() {
    const bind = () => {
        udpServer = dgram.createSocket({ type: 'udp6', ipv6Only: false });
        udpServer.on('message', (msg, rinfo) => {
            const text = msg.toString().trim();
            if (!text.startsWith('UDP_PING ')) return;
            const clientKey = text.slice(9).trim();
            const session = activeClients.get(clientKey);
            const natIp = normalizeIp(rinfo.address);
            const natPort = rinfo.port;

            if (session) {
                const endpointStr = `${natIp}:${natPort}`;
                const changed = !session.udpEndpoint || `${session.udpEndpoint.ip}:${session.udpEndpoint.port}` !== endpointStr;
                session.udpEndpoint = { ip: natIp, port: natPort, updatedAt: Date.now() };
                if (changed && pool) {
                    pool.query('UPDATE npc_client SET udp_endpoint = $1 WHERE id = $2', [endpointStr, session.dbId]).catch(() => {});
                }
            }
            const reply = Buffer.from(`UDP_PONG ${natIp} ${natPort}\n`);
            udpServer.send(reply, rinfo.port, rinfo.address, () => {});
        });
        udpServer.on('error', (err) => {
            console.error('[UDP 信令] ❌ 错误:', err.message);
        });
        udpServer.bind(webConfig.npc_port, '::', () => {
            console.log(`📡 [UDP 信令] 正在监听端口 :${webConfig.npc_port}`);
        });
    };
    if (udpServer) udpServer.close(() => bind());
    else bind();
}

function startNpcServer() {
    const listen = () => {
        npcServer = net.createServer((socket) => {
            let identified = false;
            let buffer = Buffer.alloc(0);

            socket.on('data', (chunk) => {
                if (identified) return;
                buffer = Buffer.concat([buffer, chunk]);
                const str = buffer.toString();
                const lineEnd = str.indexOf('\n');

                if (lineEnd !== -1) {
                    identified = true;
                    const line = str.slice(0, lineEnd).trim();
                    const remaining = buffer.slice(lineEnd + 1);
                    socket.removeAllListeners('data');
                    handleIncomingConnection(socket, line, remaining);
                }
            });
            socket.on('error', () => {
                socket.destroy();
            });
        });
        npcServer.listen(webConfig.npc_port, '::', () => {
            console.log(`🚀 [NPC 核心] 正在监听端口 :${webConfig.npc_port}`);
        });
    };
    if (npcServer) npcServer.close(() => listen());
    else listen();
    startUdpServer();
}

function handleIncomingConnection(socket, line, remaining) {
    if (line === 'RELOAD' || line === 'RELOAD_DDNS' || line.startsWith('RELOAD_CLIENT ')) {
        if (!isLoopbackIp(socket.remoteAddress)) {
            console.warn(`[安全] ⚠️ 拒绝非本机控制指令 (${line}) 来自 ${socket.remoteAddress}`);
            return socket.destroy();
        }
        if (line === 'RELOAD_DDNS') {
            triggerAllDdnsUpdates().catch((err) => console.error('[DDNS] 增量同步异常:', err.message));
            return socket.end('RELOAD_DDNS_OK\n');
        }
        if (line.startsWith('RELOAD_CLIENT ')) {
            const ids = line.slice(14).split(',').map(s => parseInt(s.trim(), 10)).filter(n => Number.isInteger(n) && n > 0);
            for (const session of activeClients.values()) {
                if (ids.includes(session.dbId)) {
                    loadAndOpenRules(session).catch(() => {});
                }
            }
            return socket.end('RELOAD_CLIENT_OK\n');
        }
        refreshConfig();
        for (const [key, session] of activeClients) session.socket.destroy();
        socket.end('RELOAD_OK\n');
        return;
    }

    if (line.startsWith('REG ')) {
        handleControlConnection(socket, line.split(' ')[1]);
    } else if (line.startsWith('AUTH ')) {
        handleAccountAuth(socket, line.slice(5), false);
    } else if (line.startsWith('CREATE_CLIENT ')) {
        handleAccountAuth(socket, line.slice(14), true);
    } else if (line.length === 16) {
        if (remaining.length > 0) socket.unshift(remaining);
        tunnelManager.pairSocket(line, socket);
    } else if (line.startsWith('SPEED_UP_') || line.startsWith('SPEED_DN_')) {
        handleSpeedTestConnection(socket, line, remaining);
    } else if (line.startsWith('WEB_SPEED_TEST')) {
        if (!isLoopbackIp(socket.remoteAddress)) {
            console.warn(`[安全] ⚠️ 拒绝非本机测速指令来自 ${socket.remoteAddress}`);
            return socket.destroy();
        }
        handleWebSpeedTestRequest(socket, line);
    } else {
        socket.destroy();
    }
}

async function handleAccountAuth(socket, jsonStr, createNew) {
    try {
        const req = JSON.parse(jsonStr);
        const username = String(req.username || '').trim();
        const password = String(req.password || '');
        if (!username || !password) {
            socket.end('AUTH_FAIL 用户名或密码不能为空\n');
            return;
        }
        const userRes = await pool.query('SELECT id, username, password, status FROM "user" WHERE username = $1', [username]);
        if (userRes.rows.length === 0) {
            socket.end('AUTH_FAIL 用户名或密码错误\n');
            return;
        }
        const user = userRes.rows[0];
        const pwdCheck = verifyPassword(password, user.password);
        if (!pwdCheck.ok) {
            socket.end('AUTH_FAIL 用户名或密码错误\n');
            return;
        }
        if (user.status !== 1) {
            socket.end('AUTH_FAIL 账号已被禁用\n');
            return;
        }
        if (pwdCheck.legacy) {
            pool.query('UPDATE "user" SET password = $1, updated_at = NOW() WHERE id = $2', [hashPassword(password), user.id]).catch(() => {});
        }

        if (createNew) {
            const clientName = String(req.clientName || 'my_pc').trim().slice(0, 80) || 'my_pc';
            const clientKey = crypto.randomBytes(16).toString('hex');
            const ins = await pool.query(
                'INSERT INTO npc_client (user_id, client_name, client_key, status) VALUES ($1, $2, $3, 0) RETURNING id, client_name, client_key, status',
                [user.id, clientName, clientKey]
            );
            socket.end(`CREATE_CLIENT_OK ${JSON.stringify(ins.rows[0])}\n`);
            return;
        }

        const clientsRes = await pool.query(
            'SELECT id, client_name, client_key, status FROM npc_client WHERE user_id = $1 ORDER BY id DESC',
            [user.id]
        );
        socket.end(`AUTH_OK ${JSON.stringify({ userId: user.id, username: user.username, clients: clientsRes.rows })}\n`);
    } catch (e) {
        socket.end('AUTH_FAIL 服务器处理异常\n');
    }
}

async function handleControlConnection(socket, clientKey) {
    const remoteIp = normalizeIp(socket.remoteAddress);
    try {
        // 连入时，将 id、user_id、client_name 以及上一期记录在库中的 connect_ip (旧IP) 顺便查询出来
        const res = await pool.query('SELECT id, user_id, client_name, connect_ip FROM npc_client WHERE client_key = $1', [clientKey]);
        if (res.rows.length === 0) {
            console.error(`[认证] ❌ 密钥 [${clientKey}] 不存在。`);
            return socket.destroy();
        }

        const clientInfo = res.rows[0];
        console.log(`[认证] ✅ 成功: ${clientInfo.client_name}`);

        if (activeClients.has(clientKey)) {
            const old = activeClients.get(clientKey);
            old.listeners.forEach(s => { try { s.close(); } catch (e) {} });
            old.listeners = [];
            old.socket.destroy();
        }

        const session = {
            socket,
            dbId: clientInfo.id,
            userId: clientInfo.user_id,
            name: clientInfo.client_name,
            osType: 'unknown',
            connectIp: remoteIp,
            publicReachable: false,
            listeners: [],
            udpEndpoint: null,
            candidates: null
        };
        activeClients.set(clientKey, session);

        await pool.query('UPDATE npc_client SET status = 1, connect_ip = $1, public_reachable = 0, last_heartbeat = NOW() WHERE id = $2', [remoteIp, clientInfo.id]);

        let ctrlBuffer = '';
        socket.on('data', (data) => {
            ctrlBuffer += data.toString();
            let idx;
            while ((idx = ctrlBuffer.indexOf('\n')) !== -1) {
                const msg = ctrlBuffer.slice(0, idx).trim();
                ctrlBuffer = ctrlBuffer.slice(idx + 1);
                if (msg) handleControlMessage(session, clientKey, msg);
            }
        });

        socket.write('REG_OK\n');
        await loadAndOpenRules(session);

        socket.on('close', async () => {
            const cur = activeClients.get(clientKey);
            if (cur?.socket === socket) {
                cur.listeners.forEach(s => s.close());
                activeClients.delete(clientKey);
                await pool.query('UPDATE npc_client SET status = 0 WHERE id = $1', [clientInfo.id]).catch(() => {});
                console.log(`[控制] 🔌 ${clientInfo.client_name} 已离线。`);
            }
        });
    } catch (err) {
        socket.destroy();
    }
}

async function handleControlMessage(session, clientKey, msg) {
    if (msg === 'PING') {
        session.socket.write('PONG\n');
        pool.query('UPDATE npc_client SET last_heartbeat = NOW() WHERE id = $1', [session.dbId]).catch(() => {});
        return;
    }

    if (msg.startsWith('PROBE_PORT ')) {
        const probePort = parseInt(msg.slice(11).trim(), 10);
        verifyClientReachability(session, probePort).catch(() => {});
        return;
    }

    if (msg.startsWith('CANDIDATES ')) {
        try {
            session.candidates = JSON.parse(msg.slice(11));
        } catch (e) {}
        return;
    }

    if (msg === 'LIST_MAPPINGS') {
        try {
            const res = await pool.query(
                `SELECT m.id, m.name, m.listen_port, m.target_host, m.target_port, m.protocol,
                        COALESCE(m.p2p_enabled, 1) AS p2p_enabled, m.npc_client_id, c.client_name
                 FROM port_mapping m
                 JOIN npc_client c ON m.npc_client_id = c.id
                 WHERE m.user_id = $1 AND m.status = 1 AND m.npc_client_id <> $2
                 ORDER BY m.id ASC`,
                [session.userId, session.dbId]
            );
            const list = res.rows.map(r => {
                const peer = [...activeClients.values()].find(c => c.dbId === r.npc_client_id);
                return {
                    id: r.id,
                    name: r.name,
                    listen_port: r.listen_port,
                    target_host: r.target_host,
                    target_port: r.target_port,
                    protocol: r.protocol,
                    p2p_enabled: r.p2p_enabled === 1,
                    peer_client_id: r.npc_client_id,
                    peer_name: r.client_name,
                    peer_online: Boolean(peer)
                };
            });
            session.socket.write(`MAPPINGS ${JSON.stringify(list)}\n`);
        } catch (e) {
            session.socket.write('MAPPINGS []\n');
        }
        return;
    }

    if (msg.startsWith('CLIENT_META ')) {
        try {
            const meta = JSON.parse(msg.slice(12));
            if (meta && meta.os_type) session.osType = String(meta.os_type);
        } catch (e) { }
        return;
    }

    if (msg === 'LIST_CLIENTS') {
        console.log(`[控制] 📋 收到 LIST_CLIENTS 请求: ${session.name} (userId=${session.userId})`);
        try {
            const res = await pool.query(
                'SELECT id, client_name, client_key FROM npc_client WHERE user_id = $1 ORDER BY id DESC',
                [session.userId]
            );
            const list = res.rows.map(r => {
                const peer = [...activeClients.values()].find(c => c.dbId === r.id);
                return {
                    id: r.id,
                    client_name: r.client_name,
                    client_key: r.client_key,
                    online: Boolean(peer),
                    os_type: peer ? peer.osType : 'unknown',
                    is_self: r.id === session.dbId
                };
            });
            session.socket.write(`CLIENTS ${JSON.stringify(list)}\n`);
        } catch (e) {
            session.socket.write('CLIENTS []\n');
        }
        return;
    }

    if (msg.startsWith('REMOTE_FWD ')) {
        const rest = msg.slice(11);
        const spIdx = rest.indexOf(' ');
        if (spIdx > 0) {
            const targetId = parseInt(rest.slice(0, spIdx), 10);
            const payload = rest.slice(spIdx + 1);
            const peer = [...activeClients.values()].find(c => c.dbId === targetId && c.userId === session.userId);
            if (peer && !peer.socket.destroyed) {
                peer.socket.write(`REMOTE_FWD ${session.dbId} ${payload}\n`);
            }
        }
        return;
    }

    if (msg.startsWith('P2P_PEER_REQ ')) {
        const parts = msg.split(/\s+/);
        const targetId = parseInt(parts[1], 10);
        const reqId = parts[2] || ('peer_' + Date.now());
        const peer = [...activeClients.values()].find(c => c.dbId === targetId && c.userId === session.userId);
        if (!peer) {
            session.socket.write(`P2P_FAIL ${reqId} offline\n`);
            return;
        }
        sendP2pOfferPair(session, peer, 0, reqId);
        return;
    }

    if (msg.startsWith('P2P_REQ ')) {
        const parts = msg.split(/\s+/);
        const mappingId = parseInt(parts[1], 10);
        const reqId = parts[2] || String(Date.now());
        try {
            const res = await pool.query(
                'SELECT id, npc_client_id, target_host, target_port, COALESCE(p2p_enabled, 1) AS p2p_enabled FROM port_mapping WHERE id = $1 AND user_id = $2 AND status = 1',
                [mappingId, session.userId]
            );
            if (res.rows.length === 0 || res.rows[0].p2p_enabled !== 1) {
                session.socket.write(`P2P_FAIL ${reqId} disabled\n`);
                return;
            }
            const rule = res.rows[0];
            const peer = [...activeClients.values()].find(c => c.dbId === rule.npc_client_id);
            if (!peer) {
                session.socket.write(`P2P_FAIL ${reqId} offline\n`);
                return;
            }
            sendP2pOfferPair(session, peer, mappingId, reqId);
        } catch (e) {
            session.socket.write(`P2P_FAIL ${reqId} error\n`);
        }
        return;
    }

    if (msg.startsWith('P2P_STATS ')) {
        const parts = msg.split(/\s+/);
        const mappingId = parseInt(parts[1], 10);
        const bytesIn = parseInt(parts[2], 10) || 0;
        const bytesOut = parseInt(parts[3], 10) || 0;
        if (tunnelManager && mappingId) {
            tunnelManager.saveTraffic(mappingId, bytesIn, bytesOut).catch(() => {});
        }
    }
}

function sendP2pOfferPair(session, peer, mappingId, reqId) {
    const buildPayload = (s) => ({
        clientId: s.dbId,
        name: s.name,
        natIp: s.udpEndpoint ? s.udpEndpoint.ip : s.connectIp,
        natPort: s.udpEndpoint ? s.udpEndpoint.port : 0,
        localIps: s.candidates?.localIps || [],
        localUdpPort: s.candidates?.localUdpPort || 0
    });
    const visitorInfo = buildPayload(session);
    const peerInfo = buildPayload(peer);
    peer.socket.write(`P2P_OFFER ${reqId} ${mappingId} peer ${JSON.stringify(visitorInfo)}\n`);
    session.socket.write(`P2P_OFFER ${reqId} ${mappingId} visitor ${JSON.stringify(peerInfo)}\n`);
}

async function loadAndOpenRules(session) {
    try {
        // 先关闭该客户端之前的监听，避免局部重载时重复监听端口
        if (session.listeners && session.listeners.length > 0) {
            for (const s of session.listeners) {
                try { s.close(); } catch (e) {}
            }
            session.listeners = [];
        }
        const res = await pool.query('SELECT id, name, listen_port, target_host, target_port FROM port_mapping WHERE npc_client_id = $1 AND status = 1', [session.dbId]);
        console.log(`[规则] 🛠️ 为 [${session.name}] 开启 ${res.rows.length} 条映射。`);
        res.rows.forEach(rule => {
            const proxy = net.createServer((userSocket) => {
                userSocket.on('error', () => userSocket.destroy());
                if (userSocket.destroyed || !userSocket.remoteAddress) return userSocket.destroy();
                const clientIp = normalizeIp(userSocket.remoteAddress) || '0.0.0.0';
                const localIp = normalizeIp(userSocket.localAddress) || '0.0.0.0';
                console.log(`[代理] 🌐 端口 ${rule.listen_port} 收到连接，来自 ${userSocket.remoteAddress}`);
                // 🚀 记录访客信息，用于生成访问日志
                const sessionId = tunnelManager.createSession(userSocket, rule.id, {
                    clientIp: clientIp,
                    targetHost: rule.target_host,
                    targetPort: rule.target_port
                });
                session.socket.write(`NEW_CONN ${sessionId} ${clientIp} ${localIp} ${userSocket.remotePort || 0} ${userSocket.localPort || 0} ${rule.target_host} ${rule.target_port}\n`);
            });
            proxy.on('error', (err) => {
                console.error(`[规则] ❌ 端口 ${rule.listen_port} 监听失败 (${err.code}): ${err.message}`);
            });
            proxy.listen(rule.listen_port, '::');
            session.listeners.push(proxy);
        });
    } catch (e) { }
}

async function handleWebSpeedTestRequest(webSocket, msg) {
    const parts = msg.split(' ');
    const vkey = parts[1];
    const clientId = parts[2];
    const mode = parts[3];

    const target = activeClients.get(vkey);
    if (!target || String(target.dbId) !== String(clientId)) return webSocket.end('ERROR: Offline\n');

    const sessionTag = `SPEED_${mode === 'upload' ? 'UP' : 'DN'}_${Date.now()}`;
    pendingWebTests.set(sessionTag, webSocket);
    target.socket.write(`START_SPEED_TEST ${sessionTag}\n`);
}

function handleSpeedTestConnection(socket, sessionTag, initialChunk) {
    const webSocket = pendingWebTests.get(sessionTag);
    if (!webSocket) return socket.destroy();

    const isUpload = sessionTag.startsWith('SPEED_UP_');
    let totalBytes = initialChunk.length;
    let windowBytes = totalBytes;
    const startTime = Date.now();
    let lastSampleTime = startTime;

    const sampleTimer = setInterval(() => {
        const now = Date.now();
        const delta = (now - lastSampleTime) / 1000;
        const mbps = ((windowBytes * 8) / (1024 * 1024) / (delta || 0.1)).toFixed(2);
        if (webSocket.writable) webSocket.write(`PROGRESS ${mbps}\n`);
        windowBytes = 0;
        lastSampleTime = now;
        if (now - startTime > 15000) stopTest();
    }, 500);

    const stopTest = () => {
        clearInterval(sampleTimer);
        const finalMbps = ((totalBytes * 8) / (1024 * 1024) / ((Date.now() - startTime) / 1000)).toFixed(2);
        if (webSocket.writable) {
            webSocket.write(`RESULT ${finalMbps}\n`);
            webSocket.end();
        }
        socket.destroy();
        pendingWebTests.delete(sessionTag);
    };

    if (isUpload) {
        socket.on('data', (chunk) => {
            totalBytes += chunk.length;
            windowBytes += chunk.length;
        });
        socket.on('close', stopTest);
    } else {
        const buf = Buffer.alloc(32 * 1024, 'X');
        const pump = () => {
            while (socket.writable) {
                totalBytes += buf.length;
                windowBytes += buf.length;
                if (!socket.write(buf)) break;
            }
        };
        socket.on('drain', pump);
        pump();
        socket.on('close', stopTest);
    }
}

/**
 * 对指定客户端绑定的所有域名规则执行增量解析同步更新 (多商户/单阿里分发器，若无绑定则直接返回)
 * @param {number} npcClientId 绑定的客户端主键 ID
 * @param {string} currentIp 待解析指向的最新公网 IPv6 地址
 * @returns {Promise<void>} 无返回值
 */
async function triggerDdnsUpdate(npcClientId, currentIp, verifiedReachable = false) {
    if (!verifiedReachable || !currentIp || !isPublicRoutableIp(currentIp)) {
        return;
    }
    
    try {
        const res = await pool.query(
            `SELECT d.*, t.access_key_id, t.access_key_secret 
             FROM ddns d
             LEFT JOIN ddns_provder t ON d.user_id = t.user_id AND d.provider = t.provider
             WHERE d.npc_client_id = $1 AND COALESCE(d.auto_update, 1) = 1`,
            [npcClientId]
        );
        
        if (res.rows.length === 0) return;
        
        const DDNS_Ali = require('./ddns_ali');
        for (const row of res.rows) {
            if (!row.access_key_id || !row.access_key_secret) {
                console.error(`[DDNS] ❌ 域名 ${row.domain} 服务商 ${row.provider} 未配置有效凭证`);
                continue;
            }
            
            // 数据库增量防刷校验：若 IP 无变动且记录一致，跳过外部 API 请求
            if (row.ipv6_address === currentIp) {
                continue;
            }
            
            if (row.provider === 'ali') {
                try {
                    const aliDdns = new DDNS_Ali(row.access_key_id, row.access_key_secret);
                    const success = await aliDdns.update(row.domain, currentIp);
                    if (success) {
                        await pool.query(
                            'UPDATE ddns SET ipv6_address = $1, updated_at = NOW() WHERE id = $2',
                            [currentIp, row.id]
                        );
                        console.log(`[DDNS] ✅ 域名 ${row.domain} AAAA 同步成功 [${currentIp}]`);
                    }
                } catch (e) {
                    console.error(`[DDNS] ❌ 域名 ${row.domain} 解析同步异常:`, e.message);
                }
            } else if (row.provider === 'dnshe') {
                try {
                    const DDNS_Dnshe = require('./ddns_dnshe');
                    const heDdns = new DDNS_Dnshe(row.access_key_id, row.access_key_secret);
                    const success = await heDdns.update(row.domain, currentIp);
                    if (success) {
                        await pool.query(
                            'UPDATE ddns SET ipv6_address = $1, updated_at = NOW() WHERE id = $2',
                            [currentIp, row.id]
                        );
                        console.log(`[DDNS] ✅ 域名 ${row.domain} AAAA 同步成功 [${currentIp}]`);
                    }
                } catch (e) {
                    console.error(`[DDNS] ❌ 域名 ${row.domain} 解析同步异常:`, e.message);
                }
            }
        }
    } catch (err) {
        console.error('[DDNS] ❌ 巡检特定客户端解析记录失败:', err.message);
    }
}

/**
 * 遍历全网在线的所有客户端，并依次对其绑定的域名发起非阻塞解析同步 (全局同步分发器)
 * @returns {Promise<void>} 无返回值
 */
async function triggerAllDdnsUpdates() {
    if (!pool) return;
    try {
        const res = await pool.query('SELECT id, connect_ip, COALESCE(public_reachable, 0) AS public_reachable FROM npc_client WHERE status = 1');
        if (res.rows.length === 0) return;
        
        for (const client of res.rows) {
            if (client.connect_ip && client.public_reachable === 1) {
                try {
                    await triggerDdnsUpdate(client.id, client.connect_ip, true);
                } catch (e) {}
            }
        }
    } catch (err) {
        console.error('[DDNS] ❌ 启动全局轮询解析更新异常:', err.message);
    }
}

try { refreshConfig(); startNpcServer(); } catch (e) { }
process.on('SIGINT', async () => { if (pool) await pool.end(); process.exit(0); });
process.on('SIGTERM', async () => { if (pool) await pool.end(); process.exit(0); });
