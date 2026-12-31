const dgram = require('dgram');
const os = require('os');
const { EventEmitter } = require('events');
const {
    ReliableUdpSession,
    PKT_DATA,
    PKT_ACK,
    PKT_KEEPALIVE,
    MUX_OPEN,
    MUX_DATA,
    MUX_CLOSE
} = require('./reliable_udp');

function normalizeIp(ip) {
    return ip ? ip.replace(/^::ffff:/, '') : '';
}

function getLocalIps() {
    const ips = [];
    const nets = os.networkInterfaces();
    for (const iface of Object.values(nets)) {
        for (const info of iface || []) {
            if (info.internal) continue;
            if (info.family === 'IPv4') {
                ips.push(info.address);
            } else if (info.family === 'IPv6' && !info.address.startsWith('fe80:')) {
                ips.push(info.address);
            }
        }
    }
    return ips;
}

class P2PManager extends EventEmitter {
    constructor(vkey, serverAddr, serverPort) {
        super();
        this.vkey = vkey;
        this.serverAddr = serverAddr;
        this.serverPort = serverPort;
        this.udpSocket = null;
        this.localUdpPort = 0;
        this.publicUdp = null; // { ip, port }
        this.pingTimer = null;

        this.peers = new Map(); // peerClientId -> { state, session, endpoint, waiters: [] }
        this.endpointToPeer = new Map(); // "ip:port" -> peerClientId
        this.pendingPunches = new Map(); // reqId -> { peerClientId, role, timer, candidates, resolveWaiters }
    }

    start(sendControlFn) {
        this.sendControl = sendControlFn;
        if (this.udpSocket) this.stop();

        this.udpSocket = dgram.createSocket({ type: 'udp6', ipv6Only: false });
        this.udpSocket.on('message', (msg, rinfo) => this._onUdpMessage(msg, rinfo));
        this.udpSocket.on('error', (err) => {
            this.emit('log', `[P2P UDP] 错误: ${err.message}`);
        });

        this.udpSocket.bind(0, '::', () => {
            this.localUdpPort = this.udpSocket.address().port;
            this.emit('log', `[P2P] UDP 端口已绑定 :${this.localUdpPort}`);
            this._sendUdpPing();
            this._reportCandidates();
            this.pingTimer = setInterval(() => {
                this._sendUdpPing();
            }, 20000);
        });
    }

    stop() {
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = null;
        for (const p of this.peers.values()) {
            if (p.session) p.session.close('stop');
        }
        this.peers.clear();
        this.endpointToPeer.clear();
        if (this.udpSocket) {
            try { this.udpSocket.close(); } catch (e) {}
            this.udpSocket = null;
        }
    }

    _sendUdpPing() {
        if (!this.udpSocket) return;
        const msg = Buffer.from(`UDP_PING ${this.vkey}\n`);
        this.udpSocket.send(msg, this.serverPort, this.serverAddr, () => {});
    }

    _reportCandidates() {
        if (!this.sendControl || !this.localUdpPort) return;
        const payload = {
            localIps: getLocalIps(),
            localUdpPort: this.localUdpPort
        };
        this.sendControl(`CANDIDATES ${JSON.stringify(payload)}\n`);
    }

    onControlAuthed() {
        this._sendUdpPing();
        this._reportCandidates();
    }

    _onUdpMessage(msg, rinfo) {
        const ip = normalizeIp(rinfo.address);
        const port = rinfo.port;
        const epKey = `${ip}:${port}`;

        const firstByte = msg.readUInt8(0);
        if (firstByte === PKT_DATA || firstByte === PKT_ACK || firstByte === PKT_KEEPALIVE) {
            const peerId = this.endpointToPeer.get(epKey);
            const peerEntry = peerId ? this.peers.get(peerId) : null;
            if (peerEntry && peerEntry.session) {
                peerEntry.session.handlePacket(msg);
            }
            return;
        }

        const text = msg.toString().trim();
        if (text.startsWith('UDP_PONG ')) {
            const parts = text.split(/\s+/);
            this.publicUdp = { ip: parts[1], port: parseInt(parts[2], 10) };
            this.emit('nat', this.publicUdp);
            return;
        }

        if (text.startsWith('P2P_HELLO ')) {
            const parts = text.split(/\s+/);
            const reqId = parts[1];
            const punch = this.pendingPunches.get(reqId);
            const ackBuf = Buffer.from(`P2P_HELLO_ACK ${reqId}`);
            this.udpSocket.send(ackBuf, port, ip, () => {});
            if (punch) {
                this._activatePeer(punch.peerClientId, ip, port, reqId);
            }
            return;
        }

        if (text.startsWith('P2P_HELLO_ACK ')) {
            const parts = text.split(/\s+/);
            const reqId = parts[1];
            const punch = this.pendingPunches.get(reqId);
            if (punch) {
                this._activatePeer(punch.peerClientId, ip, port, reqId);
            }
        }
    }

    handleOffer(reqId, mappingId, role, peerInfo) {
        const peerId = peerInfo.clientId;
        const candidates = [];
        for (const lip of peerInfo.localIps || []) {
            if (peerInfo.localUdpPort) candidates.push({ ip: lip, port: peerInfo.localUdpPort });
        }
        if (peerInfo.natIp && peerInfo.natPort) {
            candidates.push({ ip: peerInfo.natIp, port: peerInfo.natPort });
        }

        this.emit('log', `[P2P] 收到打洞邀请 (${role}) 对端=${peerInfo.name} 候选数=${candidates.length}`);

        if (candidates.length === 0) {
            this._resolveWaiters(peerId, null);
            return;
        }

        const helloBuf = Buffer.from(`P2P_HELLO ${reqId}`);
        let attempts = 0;
        const timer = setInterval(() => {
            attempts++;
            if (attempts > 20 || !this.pendingPunches.has(reqId)) {
                clearInterval(timer);
                if (this.pendingPunches.has(reqId)) {
                    this.pendingPunches.delete(reqId);
                    const pEntry = this.peers.get(peerId);
                    if (pEntry) pEntry.cooldownUntil = Date.now() + 60000;
                    this.emit('log', `[P2P] 打洞超时 (${peerInfo.name})，60秒内将直接走云中转`);
                    this._resolveWaiters(peerId, null);
                }
                return;
            }
            for (const c of candidates) {
                this.udpSocket.send(helloBuf, c.port, c.ip, () => {});
            }
        }, 150);

        this.pendingPunches.set(reqId, { peerClientId: peerId, role, timer, candidates });
        for (const c of candidates) {
            this.udpSocket.send(helloBuf, c.port, c.ip, () => {});
        }
    }

    handleFail(reqId, reason) {
        const punch = this.pendingPunches.get(reqId);
        if (punch) {
            clearInterval(punch.timer);
            this.pendingPunches.delete(reqId);
            const pEntry = this.peers.get(punch.peerClientId);
            if (pEntry) pEntry.cooldownUntil = Date.now() + 60000;
            this._resolveWaiters(punch.peerClientId, null);
        }
        this.emit('log', `[P2P] 协商失败 (${reqId}): ${reason}`);
    }

    _activatePeer(peerId, ip, port, reqId) {
        const punch = this.pendingPunches.get(reqId);
        if (punch) {
            clearInterval(punch.timer);
            this.pendingPunches.delete(reqId);
        }

        let entry = this.peers.get(peerId);
        if (entry && entry.session && !entry.session.closed) {
            this._resolveWaiters(peerId, entry.session);
            return;
        }

        const session = new ReliableUdpSession(this.udpSocket, ip, port);
        const epKey = `${ip}:${port}`;
        this.endpointToPeer.set(epKey, peerId);

        if (!entry) entry = { state: 'connected', session: null, endpoint: epKey, waiters: [] };
        entry.state = 'connected';
        entry.session = session;
        entry.endpoint = epKey;
        this.peers.set(peerId, entry);

        this.emit('log', `[P2P] 🎉 打洞直连成功！对端=${epKey}`);
        this.emit('p2p_state', { peerId, state: 'connected', endpoint: epKey });

        session.on('mux', (frame) => {
            if (frame.streamId === 0 && frame.type === MUX_DATA) {
                try {
                    const payload = JSON.parse(frame.data.toString('utf8'));
                    this.emit('peer_ctrl', { peerId, payload });
                } catch (e) {}
                return;
            }
            this.emit('mux', { peerId, session, ...frame });
        });
        session.on('close', (reason) => {
            this.endpointToPeer.delete(epKey);
            if (entry.session === session) {
                entry.state = 'idle';
                entry.session = null;
            }
            this.emit('log', `[P2P] 隧道断开 (${epKey}): ${reason}`);
            this.emit('p2p_state', { peerId, state: 'idle', endpoint: '' });
        });

        this._resolveWaiters(peerId, session);
    }

    _resolveWaiters(peerId, session) {
        const entry = this.peers.get(peerId);
        if (!entry) return;
        const waiters = entry.waiters.splice(0);
        for (const fn of waiters) fn(session);
    }

    /**
     * 获取或尝试建立到指定客户端的 P2P 会话（UDP 不通或冷却期内 0ms 立即降级，否则最多等待 3 秒）
     */
    ensureSession(mappingId, peerId, timeoutMs = 3000) {
        const existing = this.peers.get(peerId);
        if (existing && existing.session && !existing.session.closed) {
            return Promise.resolve(existing.session);
        }
        if (!this.sendControl || !this.publicUdp) {
            return Promise.resolve(null);
        }
        if (existing && existing.cooldownUntil && Date.now() < existing.cooldownUntil) {
            return Promise.resolve(null);
        }

        return new Promise((resolve) => {
            let entry = this.peers.get(peerId);
            if (!entry) {
                entry = { state: 'punching', session: null, endpoint: '', waiters: [], cooldownUntil: 0 };
                this.peers.set(peerId, entry);
            }
            let settled = false;
            const done = (sess) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(sess);
            };
            const timer = setTimeout(() => {
                const idx = entry.waiters.indexOf(done);
                if (idx !== -1) entry.waiters.splice(idx, 1);
                entry.cooldownUntil = Date.now() + 60000;
                done(null);
            }, timeoutMs);

            entry.waiters.push(done);
            const reqId = `r${Date.now()}_${Math.floor(Math.random() * 1000)}`;
            if (mappingId > 0) {
                this.sendControl(`P2P_REQ ${mappingId} ${reqId}\n`);
            } else {
                this.sendControl(`P2P_PEER_REQ ${peerId} ${reqId}\n`);
            }
        });
    }

    /**
     * 尝试通过 P2P 直连隧道发送远程控制信令；若尚未就绪则异步触发打洞并返回 false（由调用方降级走云中转）
     */
    sendPeerCtrl(peerId, payload) {
        const entry = this.peers.get(peerId);
        if (entry && entry.session && !entry.session.closed) {
            entry.session.sendMux(MUX_DATA, 0, Buffer.from(JSON.stringify(payload), 'utf8'));
            return true;
        }
        this.ensureSession(0, peerId, 3000).catch(() => {});
        return false;
    }
}

module.exports = {
    P2PManager,
    MUX_OPEN,
    MUX_DATA,
    MUX_CLOSE
};
