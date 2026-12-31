const { EventEmitter } = require('events');

const PKT_DATA = 0x10;
const PKT_ACK = 0x11;
const PKT_KEEPALIVE = 0x12;

const MUX_OPEN = 1;
const MUX_DATA = 2;
const MUX_CLOSE = 3;

const MAX_CHUNK = 1150;
const WINDOW_SIZE = 64;
const RTO_MS = 120;
const MAX_RETRIES = 25;

/**
 * 基于 UDP 的轻量级可靠有序传输 + 多路复用会话
 * 帧格式:
 * - UDP DATA: [type=0x10:1B][seq:4B][ack:4B][payload]
 * - UDP ACK : [type=0x11:1B][ack:4B][sackMask:4B]
 * - MUX 帧  : [streamId:4B][cmd:1B][len:4B][payload]
 */
class ReliableUdpSession extends EventEmitter {
    constructor(udpSocket, remoteIp, remotePort) {
        super();
        this.udpSocket = udpSocket;
        this.remoteIp = remoteIp;
        this.remotePort = remotePort;
        this.closed = false;

        this.nextSeq = 1;
        this.sendBase = 1;
        this.inFlight = new Map(); // seq -> { pkt, sentAt, retries }
        this.sendQueue = [];

        this.recvNext = 1;
        this.recvBuffer = new Map(); // seq -> Buffer
        this.muxBuffer = Buffer.alloc(0);
        this.streams = new Map(); // streamId -> { onData, onClose }
        this.nextStreamId = 1;

        this.lastRecvAt = Date.now();
        this.rttMs = 0;

        this.tickTimer = setInterval(() => this._tick(), 30);
        this.keepaliveTimer = setInterval(() => this._sendKeepalive(), 10000);
    }

    sendMuxFrame(streamId, cmd, payload = Buffer.alloc(0)) {
        if (this.closed) return;
        const header = Buffer.alloc(9);
        header.writeUInt32BE(streamId, 0);
        header.writeUInt8(cmd, 4);
        header.writeUInt32BE(payload.length, 5);
        const frame = payload.length > 0 ? Buffer.concat([header, payload]) : header;

        for (let offset = 0; offset < frame.length; offset += MAX_CHUNK) {
            this.sendQueue.push(frame.subarray(offset, offset + MAX_CHUNK));
        }
        this._flushSendQueue();
    }

    allocStreamId() {
        const id = this.nextStreamId++;
        if (this.nextStreamId > 0x7fffffff) this.nextStreamId = 1;
        return id;
    }

    _flushSendQueue() {
        while (this.sendQueue.length > 0 && (this.nextSeq - this.sendBase) < WINDOW_SIZE) {
            const payload = this.sendQueue.shift();
            const seq = this.nextSeq++;
            const pkt = Buffer.alloc(9 + payload.length);
            pkt.writeUInt8(PKT_DATA, 0);
            pkt.writeUInt32BE(seq, 1);
            pkt.writeUInt32BE(this.recvNext - 1, 5);
            payload.copy(pkt, 9);

            this.inFlight.set(seq, { pkt, sentAt: Date.now(), retries: 0 });
            this._rawSend(pkt);
        }
    }

    _sendAck() {
        if (this.closed) return;
        let mask = 0;
        for (let i = 1; i <= 32; i++) {
            if (this.recvBuffer.has(this.recvNext + i)) {
                mask |= (1 << (i - 1));
            }
        }
        const pkt = Buffer.alloc(9);
        pkt.writeUInt8(PKT_ACK, 0);
        pkt.writeUInt32BE(this.recvNext - 1, 1);
        pkt.writeUInt32BE(mask >>> 0, 5);
        this._rawSend(pkt);
    }

    _sendKeepalive() {
        if (this.closed) return;
        this._rawSend(Buffer.from([PKT_KEEPALIVE]));
    }

    _rawSend(buf) {
        if (this.closed) return;
        this.udpSocket.send(buf, this.remotePort, this.remoteIp, () => {});
    }

    handlePacket(buf) {
        if (this.closed || buf.length < 1) return;
        this.lastRecvAt = Date.now();
        const type = buf.readUInt8(0);

        if (type === PKT_KEEPALIVE) return;

        if (type === PKT_ACK && buf.length >= 9) {
            const ack = buf.readUInt32BE(1);
            const mask = buf.readUInt32BE(5);
            this._processAck(ack, mask);
            return;
        }

        if (type === PKT_DATA && buf.length >= 9) {
            const seq = buf.readUInt32BE(1);
            const piggyAck = buf.readUInt32BE(5);
            if (piggyAck > 0) this._processAck(piggyAck, 0);

            if (seq >= this.recvNext && !this.recvBuffer.has(seq)) {
                this.recvBuffer.set(seq, buf.subarray(9));
            }
            while (this.recvBuffer.has(this.recvNext)) {
                const chunk = this.recvBuffer.get(this.recvNext);
                this.recvBuffer.delete(this.recvNext);
                this.recvNext++;
                this._feedMux(chunk);
            }
            this._sendAck();
        }
    }

    _processAck(ack, mask) {
        const now = Date.now();
        while (this.sendBase <= ack) {
            const entry = this.inFlight.get(this.sendBase);
            if (entry) {
                this.rttMs = Math.max(1, now - entry.sentAt);
                this.inFlight.delete(this.sendBase);
            }
            this.sendBase++;
        }
        if (mask) {
            for (let i = 1; i <= 32; i++) {
                if (mask & (1 << (i - 1))) {
                    this.inFlight.delete(ack + i);
                }
            }
        }
        this._flushSendQueue();
    }

    _feedMux(chunk) {
        this.muxBuffer = Buffer.concat([this.muxBuffer, chunk]);
        while (this.muxBuffer.length >= 9) {
            const streamId = this.muxBuffer.readUInt32BE(0);
            const cmd = this.muxBuffer.readUInt8(4);
            const len = this.muxBuffer.readUInt32BE(5);
            if (this.muxBuffer.length < 9 + len) break;

            const payload = this.muxBuffer.subarray(9, 9 + len);
            this.muxBuffer = this.muxBuffer.subarray(9 + len);
            this.emit('mux', { streamId, cmd, payload });
        }
    }

    _tick() {
        if (this.closed) return;
        const now = Date.now();
        if (now - this.lastRecvAt > 35000) {
            this.close('timeout');
            return;
        }
        for (const [seq, entry] of this.inFlight) {
            if (now - entry.sentAt >= RTO_MS) {
                if (entry.retries >= MAX_RETRIES) {
                    this.close('max_retries');
                    return;
                }
                entry.retries++;
                entry.sentAt = now;
                this._rawSend(entry.pkt);
            }
        }
    }

    close(reason = 'closed') {
        if (this.closed) return;
        this.closed = true;
        clearInterval(this.tickTimer);
        clearInterval(this.keepaliveTimer);
        this.inFlight.clear();
        this.sendQueue = [];
        this.emit('close', reason);
    }
}

module.exports = {
    ReliableUdpSession,
    PKT_DATA,
    PKT_ACK,
    PKT_KEEPALIVE,
    MUX_OPEN,
    MUX_DATA,
    MUX_CLOSE
};
