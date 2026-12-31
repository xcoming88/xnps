const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { P2PManager, MUX_OPEN, MUX_DATA, MUX_CLOSE } = require('./p2p_manager');

const IPC_MODE = process.argv.includes('--ipc') || process.env.XNPC_IPC === '1';
const configPath = process.env.XNPC_CONFIG_PATH || path.join(__dirname, 'config.json');

function emitIpc(obj) {
    if (IPC_MODE) {
        process.stdout.write(JSON.stringify(obj) + '\n');
    }
}

function logMsg(msg) {
    const ts = new Date().toLocaleTimeString();
    if (IPC_MODE) {
        emitIpc({ type: 'log', ts, msg });
    } else {
        console.log(`[${ts}] ${msg}`);
    }
}

function loadConfig() {
    if (!fs.existsSync(configPath)) {
        logMsg('❌ 找不到配置文件 xnpc/config.json');
        return null;
    }
    return JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
}

class XNpcClient {
    constructor() {
        this.config = loadConfig();
        if (!this.config) process.exit(1);

        this.controlSocket = null;
        this.heartbeatInterval = null;
        this.mappingTimer = null;
        this.statsTimer = null;
        this.reconnectTimer = null;
        this.reconnectAttempts = 0;
        this.isAuth = false;
        this.stopping = false;

        this.xnpsState = 'connecting';
        this.latencyMs = 0;
        this.lastPingAt = 0;
        this.natEndpoint = '';
        this.p2pState = 'idle';
        this.p2pEndpoint = '';

        this.winUpBytes = 0;
        this.winDownBytes = 0;
        this.totalUp = 0;
        this.totalDown = 0;
        this.activeConns = 0;

        this.visitorServers = new Map(); // listenPort -> { server, rule }
        this.muxStreams = new Map(); // `${peerId}:${streamId}` -> { socket, session, streamId, mappingId }
        this.pendingP2pStats = new Map(); // mappingId -> { inBytes, outBytes }
        this.probeServer = null;
        this.probePort = 0;

        this.selfId = 0;
        this.p2p = new P2PManager(this.config.VKey, this.config.xnps_address, this.config.npc_port || 6002);
        this.p2p.on('log', (m) => logMsg(m));
        this.p2p.on('peer_ctrl', ({ peerId, payload }) => this._onIncomingRemote(peerId, payload, 'p2p'));
        this.p2p.on('nat', (ep) => {
            this.natEndpoint = `${ep.ip}:${ep.port}`;
            this.pushStatus();
        });
        this.p2p.on('p2p_state', (st) => {
            this.p2pState = st.state;
            this.p2pEndpoint = st.endpoint || '';
            this.pushStatus();
        });
        this.p2p.on('mux', (frame) => this._handleMuxFrame(frame));

        this._startStatsLoop();
        if (IPC_MODE) this._setupIpcStdin();
    }

    _setupIpcStdin() {
        let buf = '';
        process.stdin.on('data', (chunk) => {
            buf += chunk.toString();
            let idx;
            while ((idx = buf.indexOf('\n')) !== -1) {
                const line = buf.slice(0, idx).trim();
                buf = buf.slice(idx + 1);
                if (!line) continue;
                try {
                    const cmd = JSON.parse(line);
                    if (cmd.cmd === 'reload') this.reload();
                    else if (cmd.cmd === 'stop') this.shutdown();
                    else if (cmd.cmd === 'status') this.pushStatus();
                    else if (cmd.cmd === 'list_mappings') this._sendControl('LIST_MAPPINGS\n');
                    else if (cmd.cmd === 'list_clients') this._sendControl('LIST_CLIENTS\n');
                    else if (cmd.cmd === 'remote_fwd' && cmd.targetId && cmd.payload) {
                        this._dispatchRemote(parseInt(cmd.targetId, 10), cmd.payload);
                    }
                    else if (cmd.cmd === 'open_rdp_proxy' && cmd.targetId) {
                        this._openRdpProxy(parseInt(cmd.targetId, 10));
                    }
                    else if (cmd.cmd === 'close_rdp_proxy' && cmd.localPort) {
                        this._closeRdpProxy(parseInt(cmd.localPort, 10));
                    }
                } catch (e) {}
            }
        });
    }

    _startStatsLoop() {
        this.statsTimer = setInterval(() => {
            const upBps = this.winUpBytes;
            const downBps = this.winDownBytes;
            this.winUpBytes = 0;
            this.winDownBytes = 0;
            this.pushStatus(upBps, downBps);
        }, 1000);
    }

    pushStatus(upBps = 0, downBps = 0) {
        emitIpc({
            type: 'status',
            xnps: this.xnpsState,
            latencyMs: this.latencyMs,
            nat: this.natEndpoint,
            p2p: this.p2pState,
            p2pEndpoint: this.p2pEndpoint,
            upBps,
            downBps,
            totalUp: this.totalUp,
            totalDown: this.totalDown,
            activeConns: this.activeConns,
            mappingsCount: this.visitorServers.size,
            server: `${this.config.xnps_address}:${this.config.npc_port || 6002}`
        });
    }

    _sendControl(line) {
        if (this.controlSocket && this.controlSocket.writable) {
            this.controlSocket.write(line);
        }
    }

    async start() {
        this._startProbeServer();
        if (!this.config.VKey && this.config.username && this.config.password) {
            const ok = await this._autoFetchVKey();
            if (!ok) {
                logMsg('❌ 账号自动认证失败，请检查 username/password 或 VKey 配置');
                setTimeout(() => this.start(), 10000);
                return;
            }
            this.p2p.vkey = this.config.VKey;
        }
        this.p2p.start((line) => this._sendControl(line));
        this.connect();
    }

    _startProbeServer() {
        if (this.probeServer) return;
        this.probeServer = net.createServer((s) => {
            s.end('XNPS_PROBE_OK\n');
        });
        this.probeServer.on('error', () => {});
        this.probeServer.listen(0, '::', () => {
            this.probePort = this.probeServer.address().port;
            if (this.isAuth) this._sendControl(`PROBE_PORT ${this.probePort}\n`);
        });
    }

    _autoFetchVKey() {
        return new Promise((resolve) => {
            const addr = this.config.xnps_address;
            const port = this.config.npc_port || 6002;
            const sock = net.connect(port, addr, () => {
                sock.write(`AUTH ${JSON.stringify({ username: this.config.username, password: this.config.password })}\n`);
            });
            let buf = '';
            sock.on('data', (chunk) => {
                buf += chunk.toString();
                const idx = buf.indexOf('\n');
                if (idx === -1) return;
                const line = buf.slice(0, idx).trim();
                sock.destroy();
                if (line.startsWith('AUTH_OK ')) {
                    try {
                        const data = JSON.parse(line.slice(8));
                        const preferred = this.config.client_name
                            ? data.clients.find(c => c.client_name === this.config.client_name)
                            : data.clients[0];
                        if (preferred) {
                            this.config.VKey = preferred.client_key;
                            fs.writeFileSync(configPath, JSON.stringify(this.config, null, 4), 'utf8');
                            logMsg(`🔑 已自动获取客户端 [${preferred.client_name}] VKey`);
                            return resolve(true);
                        }
                        // 无客户端则自动新建一个
                        const s2 = net.connect(port, addr, () => {
                            s2.write(`CREATE_CLIENT ${JSON.stringify({ username: this.config.username, password: this.config.password, clientName: this.config.client_name || os.hostname() })}\n`);
                        });
                        let b2 = '';
                        s2.on('data', (c2) => {
                            b2 += c2.toString();
                            const i2 = b2.indexOf('\n');
                            if (i2 === -1) return;
                            const l2 = b2.slice(0, i2).trim();
                            s2.destroy();
                            if (l2.startsWith('CREATE_CLIENT_OK ')) {
                                const created = JSON.parse(l2.slice(17));
                                this.config.VKey = created.client_key;
                                fs.writeFileSync(configPath, JSON.stringify(this.config, null, 4), 'utf8');
                                logMsg(`🆕 已自动创建客户端 [${created.client_name}] 并获取 VKey`);
                                return resolve(true);
                            }
                            resolve(false);
                        });
                        s2.on('error', () => resolve(false));
                        return;
                    } catch (e) {}
                }
                resolve(false);
            });
            sock.on('error', () => resolve(false));
        });
    }

    reload() {
        const nextCfg = loadConfig();
        if (!nextCfg) return;
        logMsg('🔄 正在重载配置并重连...');
        this.config = nextCfg;
        this.p2p.stop();
        this.p2p.vkey = nextCfg.VKey;
        this.p2p.serverAddr = nextCfg.xnps_address;
        this.p2p.serverPort = nextCfg.npc_port || 6002;
        this._closeVisitorServers();
        if (this.controlSocket) this.controlSocket.destroy();
        clearTimeout(this.reconnectTimer);
        this.start();
    }

    _handleRemotePty(fromId, payload) {
        const { spawn } = require('child_process');
        if (!this._ptys) this._ptys = new Map();
        const sid = String(payload.sessionId || 'default');
        if (payload.kind === 'pty_open') {
            if (this._ptys.has(sid)) {
                try { this._ptys.get(sid).kill(); } catch (e) {}
                this._ptys.delete(sid);
            }
            let proc;
            const env = Object.assign({}, process.env, { TERM: 'xterm-256color' });
            if (process.platform === 'win32') {
                const isPs = payload.shell === 'powershell';
                proc = spawn(
                    isPs ? 'powershell.exe' : 'cmd.exe',
                    isPs
                        ? ['-NoLogo', '-NoExit', '-Command', '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;[Console]::InputEncoding=[System.Text.Encoding]::UTF8']
                        : ['/K', 'chcp 65001 >nul'],
                    { env }
                );
                proc._isWinPipe = true;
                proc._isPs = isPs;
                proc._lineBuf = '';
                proc._history = [];
                proc._histIdx = -1;
            } else {
                const cols = parseInt(payload.cols, 10) || 80;
                const rows = parseInt(payload.rows, 10) || 24;
                const py = `import pty,os,fcntl,termios,struct; pid,fd=pty.fork();\nif pid==0:\n os.execvpe('/bin/bash',['/bin/bash','-l'],os.environ)\nelse:\n import select,sys\n fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',${rows},${cols},0,0))\n while True:\n  r,_,_=select.select([fd,0],[],[])\n  if fd in r:\n   try:\n    d=os.read(fd,4096)\n    if not d: break\n    os.write(1,d)\n   except: break\n  if 0 in r:\n   d=os.read(0,4096)\n   if not d: break\n   os.write(fd,d)`;
                proc = spawn('python3', ['-c', py], { env });
            }
            this._ptys.set(sid, proc);
            const sendOut = (chunk) => {
                this._dispatchRemote(fromId, { kind: 'pty_out', sessionId: sid, b64: chunk.toString('base64') });
            };
            proc.stdout.on('data', sendOut);
            proc.stderr.on('data', sendOut);
            proc.on('close', () => {
                this._ptys.delete(sid);
                this._dispatchRemote(fromId, { kind: 'pty_out', sessionId: sid, b64: Buffer.from('\r\n[Process exited]\r\n').toString('base64') });
            });
        } else if (payload.kind === 'pty_in') {
            const proc = this._ptys.get(sid);
            if (proc && proc.stdin.writable && payload.b64) {
                const raw = Buffer.from(payload.b64, 'base64').toString('utf8');
                if (!proc._isWinPipe) {
                    proc.stdin.write(Buffer.from(payload.b64, 'base64'));
                    return;
                }
                if (proc._isPs) {
                    proc.stdin.write(raw.replace(/\r(?!\n)/g, '\r\n'));
                    return;
                }
                const emitEcho = (txt) => {
                    this._dispatchRemote(fromId, { kind: 'pty_out', sessionId: sid, b64: Buffer.from(txt, 'utf8').toString('base64') });
                };
                if (raw === '\x1b[A' || raw === '\x1b[B') {
                    if (proc._history.length > 0) {
                        if (raw === '\x1b[A') proc._histIdx = Math.max(0, proc._histIdx === -1 ? proc._history.length - 1 : proc._histIdx - 1);
                        else proc._histIdx = proc._histIdx === -1 ? -1 : Math.min(proc._history.length, proc._histIdx + 1);
                        const next = proc._histIdx >= 0 && proc._histIdx < proc._history.length ? proc._history[proc._histIdx] : '';
                        emitEcho('\b \b'.repeat(proc._lineBuf.length) + next);
                        proc._lineBuf = next;
                    }
                    return;
                }
                for (const ch of raw) {
                    if (ch === '\r' || ch === '\n') {
                        emitEcho('\r\n');
                        if (proc._lineBuf.trim()) proc._history.push(proc._lineBuf);
                        proc._histIdx = -1;
                        proc.stdin.write(proc._lineBuf + '\r\n');
                        proc._lineBuf = '';
                    } else if (ch === '\x7f' || ch === '\b') {
                        if (proc._lineBuf.length > 0) {
                            proc._lineBuf = proc._lineBuf.slice(0, -1);
                            emitEcho('\b \b');
                        }
                    } else if (ch >= ' ') {
                        proc._lineBuf += ch;
                        emitEcho(ch);
                    }
                }
            }
        } else if (payload.kind === 'pty_close') {
            const proc = this._ptys.get(sid);
            if (proc) {
                try { proc.kill(); } catch (e) {}
                this._ptys.delete(sid);
            }
        }
    }

    _handleRemoteExec(fromId, payload) {
        const { exec } = require('child_process');
        const reqId = payload.reqId || '';
        const command = String(payload.command || '');
        const shell = String(payload.shell || '');
        const opts = { timeout: 30000, maxBuffer: 1024 * 1024 };
        if (process.platform === 'win32') {
            opts.shell = shell === 'powershell' ? 'powershell.exe' : 'cmd.exe';
        } else {
            opts.shell = '/bin/bash';
        }
        exec(command, opts, (err, stdout, stderr) => {
            const res = {
                kind: 'exec_res',
                reqId,
                stdout: stdout || '',
                stderr: stderr || (err && !stderr ? err.message : ''),
                code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0)
            };
            this._dispatchRemote(fromId, res);
        });
    }

    _dispatchRemote(targetId, payload) {
        if (this.selfId && targetId === this.selfId) {
            setImmediate(() => this._onIncomingRemote(targetId, payload, 'local'));
            return;
        }
        const okP2p = this.p2p.sendPeerCtrl(targetId, payload);
        if (!okP2p) {
            this._sendControl(`REMOTE_FWD ${targetId} ${JSON.stringify(payload)}\n`);
        }
        if (typeof emitIpc === 'function') {
            emitIpc({ type: 'remote_mode', peerId: targetId, mode: okP2p ? 'p2p' : 'relay' });
        }
    }

    _onIncomingRemote(fromId, payload, via) {
        if (!payload || !payload.kind) return;
        if (payload.kind === 'exec_req') {
            this._handleRemoteExec(fromId, payload);
        } else if (payload.kind === 'pty_open' || payload.kind === 'pty_in' || payload.kind === 'pty_close') {
            this._handleRemotePty(fromId, payload);
        } else if (payload.kind === 'rdp_open' || payload.kind === 'rdp_data' || payload.kind === 'rdp_close') {
            this._handleRdpTunnel(fromId, payload);
        } else if (typeof emitIpc === 'function') {
            emitIpc({ type: 'remote_fwd', fromId, payload, via });
        }
    }

    _openRdpProxy(targetId) {
        if (!this._rdpServers) this._rdpServers = new Map();
        if (!this._rdpConns) this._rdpConns = new Map();
        // 预先触发 P2P 打洞
        this.p2p.ensureSession(0, targetId, 3000).catch(() => {});
        const srv = net.createServer((sock) => {
            const connId = 'rdp_' + Date.now() + '_' + Math.floor(Math.random() * 100000);
            this._rdpConns.set(connId, sock);
            this._dispatchRemote(targetId, { kind: 'rdp_open', connId });
            sock.on('data', (chunk) => {
                this._dispatchRemote(targetId, { kind: 'rdp_data', connId, b64: chunk.toString('base64') });
            });
            const cleanup = () => {
                if (this._rdpConns.has(connId)) {
                    this._rdpConns.delete(connId);
                    this._dispatchRemote(targetId, { kind: 'rdp_close', connId });
                }
            };
            sock.on('close', cleanup);
            sock.on('error', cleanup);
        });
        srv.listen(0, '127.0.0.1', () => {
            const port = srv.address().port;
            this._rdpServers.set(port, srv);
            if (typeof emitIpc === 'function') {
                emitIpc({ type: 'rdp_proxy_ready', targetId, localPort: port });
            }
        });
    }

    _closeRdpProxy(port) {
        if (this._rdpServers && this._rdpServers.has(port)) {
            try { this._rdpServers.get(port).close(); } catch (e) {}
            this._rdpServers.delete(port);
        }
    }

    _handleRdpTunnel(fromId, payload) {
        if (!this._rdpConns) this._rdpConns = new Map();
        const connId = payload.connId;
        if (payload.kind === 'rdp_open') {
            const sock = net.connect(3389, '127.0.0.1');
            sock._rdpOwnerId = fromId;
            this._rdpConns.set(connId, sock);
            sock.on('data', (chunk) => {
                this._dispatchRemote(fromId, { kind: 'rdp_data', connId, b64: chunk.toString('base64') });
            });
            const cleanup = () => {
                if (this._rdpConns.has(connId)) {
                    this._rdpConns.delete(connId);
                    this._dispatchRemote(fromId, { kind: 'rdp_close', connId });
                }
            };
            sock.on('close', cleanup);
            sock.on('error', cleanup);
        } else if (payload.kind === 'rdp_data') {
            const sock = this._rdpConns.get(connId);
            if (sock && sock._rdpOwnerId === fromId && !sock.destroyed && payload.b64) {
                sock.write(Buffer.from(payload.b64, 'base64'));
            }
        } else if (payload.kind === 'rdp_close') {
            const sock = this._rdpConns.get(connId);
            if (sock && sock._rdpOwnerId === fromId) {
                this._rdpConns.delete(connId);
                try { sock.destroy(); } catch (e) {}
            }
        }
    }

    shutdown() {
        this.stopping = true;
        clearInterval(this.heartbeatInterval);
        clearInterval(this.mappingTimer);
        clearInterval(this.statsTimer);
        clearTimeout(this.reconnectTimer);
        this._closeVisitorServers();
        this.p2p.stop();
        if (this.controlSocket) this.controlSocket.destroy();
        process.exit(0);
    }

    connect() {
        if (this.stopping) return;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.controlSocket) {
            const old = this.controlSocket;
            this.controlSocket = null;
            try { old.removeAllListeners(); old.destroy(); } catch (e) {}
        }
        const addr = this.config.xnps_address;
        const port = this.config.npc_port || 6002;
        this.xnpsState = 'connecting';
        this.pushStatus();
        logMsg(`📡 正在连接服务端 ${addr}:${port}`);

        const sock = net.connect(port, addr, () => {
            if (this.controlSocket !== sock) return;
            logMsg('✅ 控制通道物理连接已建立，正在认证 (REG)...');
            sock.write(`REG ${this.config.VKey}\n`);
            this.reconnectAttempts = 0;
        });
        this.controlSocket = sock;

        let buffer = '';
        sock.on('data', (data) => {
            if (this.controlSocket !== sock) return;
            buffer += data.toString();
            let boundary = buffer.indexOf('\n');
            while (boundary !== -1) {
                const line = buffer.substring(0, boundary).trim();
                buffer = buffer.substring(boundary + 1);
                if (line) this.handleMessage(line);
                boundary = buffer.indexOf('\n');
            }
        });

        sock.on('close', () => {
            if (this.controlSocket !== sock) return;
            this.controlSocket = null;
            logMsg('⚠️ 与服务端的控制连接已断开。');
            this.isAuth = false;
            this.xnpsState = 'disconnected';
            this.pushStatus();
            this.handleDisconnect();
        });

        sock.on('error', (err) => {
            if (this.controlSocket !== sock) return;
            logMsg(`❌ 控制连接错误: ${err.message}`);
        });
    }

    handleMessage(line) {
        const spaceIdx = line.indexOf(' ');
        const cmd = spaceIdx === -1 ? line : line.slice(0, spaceIdx);
        const rest = spaceIdx === -1 ? '' : line.slice(spaceIdx + 1);

        if (cmd === 'REG_OK') {
            logMsg('🚀 认证成功！');
            this.isAuth = true;
            this.xnpsState = 'connected';
            this.p2p.onControlAuthed();
            if (this.probePort) this._sendControl(`PROBE_PORT ${this.probePort}\n`);
            this.startHeartbeat();
            const osType = process.platform === 'win32' ? 'windows' : 'linux';
            this._sendControl(`CLIENT_META ${JSON.stringify({ os_type: osType })}\n`);
            this._sendControl('LIST_MAPPINGS\n');
            this._sendControl('LIST_CLIENTS\n');
            if (!this._syncTimer) {
                this._syncTimer = setInterval(() => {
                    if (this.isAuth) {
                        this._sendControl('LIST_MAPPINGS\n');
                        this._sendControl('LIST_CLIENTS\n');
                    }
                }, 15000);
            }
            this.pushStatus();
        } else if (cmd === 'NEW_CONN') {
            this.handleNewConnection(line.split(/\s+/));
        } else if (cmd === 'START_SPEED_TEST') {
            this.runSpeedTest(rest.trim());
        } else if (cmd === 'PONG') {
            if (this.lastPingAt) this.latencyMs = Date.now() - this.lastPingAt;
            this.pushStatus();
        } else if (cmd === 'MAPPINGS') {
            try {
                const list = JSON.parse(rest);
                if (typeof emitIpc === 'function') emitIpc({ type: 'mappings', data: list });
                this._syncVisitorServers(list);
            } catch (e) {}
        } else if (cmd === 'CLIENTS') {
            try {
                const list = JSON.parse(rest);
                const selfItem = list.find(c => c.is_self);
                if (selfItem) this.selfId = selfItem.id;
                logMsg('📋 收到客户端列表: ' + list.length + ' 个');
                if (typeof emitIpc === 'function') emitIpc({ type: 'clients', data: list });
            } catch (e) {}
        } else if (cmd === 'REMOTE_FWD') {
            const sp = rest.indexOf(' ');
            if (sp > 0) {
                const fromId = parseInt(rest.slice(0, sp), 10);
                try {
                    const payload = JSON.parse(rest.slice(sp + 1));
                    this._onIncomingRemote(fromId, payload, 'relay');
                } catch (e) {}
            }
        } else if (cmd === 'P2P_OFFER') {
            const m = rest.match(/^(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/);
            if (m) {
                try {
                    const peerInfo = JSON.parse(m[4]);
                    this.p2p.handleOffer(m[1], parseInt(m[2], 10), m[3], peerInfo);
                } catch (e) {}
            }
        } else if (cmd === 'P2P_FAIL') {
            const parts = rest.split(/\s+/);
            this.p2p.handleFail(parts[0], parts[1] || 'unknown');
        }
    }

    startHeartbeat() {
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        if (this.mappingTimer) clearInterval(this.mappingTimer);

        this.heartbeatInterval = setInterval(() => {
            if (this.controlSocket?.writable) {
                this.lastPingAt = Date.now();
                this.controlSocket.write('PING\n');
                this._flushP2pStats();
            }
        }, 30000);

        if (this.config.visitor_enabled !== false) {
            this.mappingTimer = setInterval(() => {
                if (this.controlSocket?.writable) this.controlSocket.write('LIST_MAPPINGS\n');
            }, 60000);
        }
    }

    _flushP2pStats() {
        for (const [mappingId, st] of this.pendingP2pStats) {
            if (st.inBytes > 0 || st.outBytes > 0) {
                this._sendControl(`P2P_STATS ${mappingId} ${st.inBytes} ${st.outBytes}\n`);
                st.inBytes = 0;
                st.outBytes = 0;
            }
        }
    }

    _recordTraffic(bytes, isUp, mappingId = 0) {
        this.totalUp += isUp ? bytes : 0;
        this.totalDown += isUp ? 0 : bytes;
        this.winUpBytes += isUp ? bytes : 0;
        this.winDownBytes += isUp ? 0 : bytes;
        if (mappingId) {
            let st = this.pendingP2pStats.get(mappingId);
            if (!st) {
                st = { inBytes: 0, outBytes: 0 };
                this.pendingP2pStats.set(mappingId, st);
            }
            if (isUp) st.outBytes += bytes;
            else st.inBytes += bytes;
        }
    }

    handleDisconnect() {
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        if (this.mappingTimer) clearInterval(this.mappingTimer);
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.stopping) return;
        this.reconnectAttempts++;
        const delay = this.reconnectAttempts <= 5 ? 5000 : 15000;
        logMsg(`🔄 将在 ${delay / 1000} 秒后重连 (第 ${this.reconnectAttempts} 次)`);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, delay);
    }

    _closeVisitorServers() {
        for (const entry of this.visitorServers.values()) {
            try { entry.server.close(); } catch (e) {}
        }
        this.visitorServers.clear();
        this._lastMappingsSig = null;
    }

    _syncVisitorServers(list) {
        const sig = JSON.stringify(list.map(r => [r.id, r.listen_port, r.target_host, r.target_port, r.protocol, r.p2p_enabled, r.peer_client_id, r.peer_name]));
        const isUpdate = Boolean(this._lastMappingsSig && this._lastMappingsSig !== sig);
        this._lastMappingsSig = sig;
        if (isUpdate) {
            logMsg(`[Visitor] 🔄 检测到服务端映射变更，当前共 ${list.length} 条本地代理:`);
        }

        const activePorts = new Set(list.map(r => r.listen_port));
        for (const [port, entry] of this.visitorServers) {
            if (!activePorts.has(port)) {
                try { entry.server.close(); } catch (e) {}
                this.visitorServers.delete(port);
            }
        }
        for (const rule of list) {
            if (this.visitorServers.has(rule.listen_port)) {
                this.visitorServers.get(rule.listen_port).rule = rule;
                if (isUpdate) {
                    logMsg(`[Visitor] 🎧 本地代理已就绪 127.0.0.1:${rule.listen_port} -> ${rule.peer_name} (${rule.target_host}:${rule.target_port})`);
                }
                continue;
            }
            const srv = net.createServer((localSock) => this._handleVisitorConn(localSock, this.visitorServers.get(rule.listen_port).rule));
            srv.on('error', (err) => {
                if (err.code !== 'EADDRINUSE') logMsg(`[Visitor] 监听 :${rule.listen_port} 失败: ${err.message}`);
                this.visitorServers.delete(rule.listen_port);
            });
            srv.listen(rule.listen_port, '127.0.0.1', () => {
                logMsg(`[Visitor] 🎧 本地代理已就绪 127.0.0.1:${rule.listen_port} -> ${rule.peer_name} (${rule.target_host}:${rule.target_port})`);
                this.pushStatus();
            });
            this.visitorServers.set(rule.listen_port, { server: srv, rule });
        }
    }

    async _handleVisitorConn(localSock, rule) {
        this.activeConns++;
        const buffered = [];
        let attached = false;
        const onPreData = (chunk) => {
            if (!attached) buffered.push(chunk);
        };
        localSock.on('data', onPreData);

        let session = null;
        if (rule.p2p_enabled && rule.peer_online) {
            session = await this.p2p.ensureSession(rule.id, rule.peer_client_id, 3000);
        }

        if (localSock.destroyed) {
            this.activeConns = Math.max(0, this.activeConns - 1);
            return;
        }

        if (session && !session.closed) {
            attached = true;
            localSock.removeListener('data', onPreData);
            // P2P 直连模式
            const streamId = session.allocStreamId();
            const key = `${rule.peer_client_id}:${streamId}`;
            this.muxStreams.set(key, { socket: localSock, session, streamId, mappingId: rule.id });

            const openPayload = Buffer.from(JSON.stringify({
                host: rule.target_host,
                port: rule.target_port,
                mappingId: rule.id
            }));
            session.sendMuxFrame(streamId, MUX_OPEN, openPayload);
            for (const c of buffered) {
                this._recordTraffic(c.length, true, rule.id);
                session.sendMuxFrame(streamId, MUX_DATA, c);
            }

            localSock.on('data', (chunk) => {
                this._recordTraffic(chunk.length, true, rule.id);
                session.sendMuxFrame(streamId, MUX_DATA, chunk);
            });
            const closeStream = () => {
                if (this.muxStreams.delete(key)) {
                    this.activeConns = Math.max(0, this.activeConns - 1);
                    session.sendMuxFrame(streamId, MUX_CLOSE);
                }
                localSock.destroy();
            };
            localSock.on('close', closeStream);
            localSock.on('error', closeStream);
        } else {
            // 自动降级：云中转 Relay
            this.p2pState = 'relay';
            this.pushStatus();
            logMsg(`[降级] :${rule.listen_port} 使用云中转 (${this.config.xnps_address}:${rule.listen_port})`);
            const relaySock = net.connect(rule.listen_port, this.config.xnps_address, () => {
                attached = true;
                localSock.removeListener('data', onPreData);
                for (const c of buffered) {
                    this._recordTraffic(c.length, true);
                    relaySock.write(c);
                }
                localSock.on('data', (c) => this._recordTraffic(c.length, true));
                relaySock.on('data', (c) => this._recordTraffic(c.length, false));
                localSock.pipe(relaySock);
                relaySock.pipe(localSock);
            });
            const cleanup = () => {
                this.activeConns = Math.max(0, this.activeConns - 1);
                localSock.destroy();
                relaySock.destroy();
            };
            relaySock.on('error', (err) => {
                logMsg(`[中转] ❌ 连接 ${this.config.xnps_address}:${rule.listen_port} 失败: ${err.message}`);
                cleanup();
            });
            relaySock.on('close', cleanup);
            localSock.on('error', cleanup);
            localSock.on('close', cleanup);
        }
    }

    _handleMuxFrame({ peerId, session, streamId, cmd, payload }) {
        const key = `${peerId}:${streamId}`;
        if (cmd === MUX_OPEN) {
            let target;
            try { target = JSON.parse(payload.toString()); } catch (e) { return; }
            this.activeConns++;
            const localSock = net.connect(parseInt(target.port, 10), target.host, () => {
                this.muxStreams.set(key, { socket: localSock, session, streamId, mappingId: target.mappingId });
                localSock.on('data', (chunk) => {
                    this._recordTraffic(chunk.length, true, target.mappingId);
                    session.sendMuxFrame(streamId, MUX_DATA, chunk);
                });
            });
            const closeStream = () => {
                if (this.muxStreams.delete(key)) {
                    this.activeConns = Math.max(0, this.activeConns - 1);
                    session.sendMuxFrame(streamId, MUX_CLOSE);
                }
                localSock.destroy();
            };
            localSock.on('error', closeStream);
            localSock.on('close', closeStream);
            return;
        }

        const entry = this.muxStreams.get(key);
        if (!entry) return;
        if (cmd === MUX_DATA) {
            this._recordTraffic(payload.length, false, entry.mappingId);
            if (entry.socket.writable) entry.socket.write(payload);
        } else if (cmd === MUX_CLOSE) {
            this.muxStreams.delete(key);
            this.activeConns = Math.max(0, this.activeConns - 1);
            entry.socket.destroy();
        }
    }

    runSpeedTest(sessionTag) {
        logMsg(`🚀 开始测速任务: ${sessionTag}`);
        const addr = this.config.xnps_address;
        const port = this.config.npc_port || 6002;
        const testSocket = net.connect(port, addr, () => {
            testSocket.write(sessionTag + '\n');
            if (sessionTag.startsWith('SPEED_UP_')) {
                const buf = Buffer.alloc(16 * 1024, 'X');
                const startTime = Date.now();
                const pump = () => {
                    while (testSocket.writable) {
                        if (Date.now() - startTime > 10500) { testSocket.end(); return; }
                        if (!testSocket.write(buf)) break;
                    }
                };
                testSocket.on('drain', pump);
                pump();
            } else {
                testSocket.on('data', () => {});
            }
        });
        testSocket.on('error', () => {});
        setTimeout(() => testSocket.destroy(), 12000);
    }

    handleNewConnection(parts) {
        const [_, sessionId, , , , , targetHost, targetPort] = parts;
        const tPort = parseInt(targetPort, 10);
        if (!sessionId || !targetHost || !Number.isInteger(tPort) || tPort <= 0 || tPort >= 65536) {
            logMsg(`[隧道] ⚠️ 忽略无效 NEW_CONN 指令: ${parts.join(' ')}`);
            return;
        }
        const addr = this.config.xnps_address;
        const port = this.config.npc_port || 6002;
        this.activeConns++;

        const localSocket = net.connect(tPort, targetHost, () => {
            const tunnelSocket = net.connect(port, addr, () => {
                tunnelSocket.write(sessionId + '\n');
                localSocket.on('data', (c) => this._recordTraffic(c.length, true));
                tunnelSocket.on('data', (c) => this._recordTraffic(c.length, false));
                localSocket.pipe(tunnelSocket);
                tunnelSocket.pipe(localSocket);
            });
            const cleanup = () => {
                this.activeConns = Math.max(0, this.activeConns - 1);
                localSocket.destroy();
                tunnelSocket.destroy();
            };
            tunnelSocket.on('error', cleanup);
            tunnelSocket.on('close', cleanup);
            localSocket.on('error', cleanup);
            localSocket.on('close', cleanup);
        });
        localSocket.on('error', () => {
            this.activeConns = Math.max(0, this.activeConns - 1);
        });
    }
}

new XNpcClient().start();
