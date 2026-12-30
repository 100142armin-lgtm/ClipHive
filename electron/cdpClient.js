// 零依赖纯 Node 本地回环 CDP WebSocket 客户端（RFC 6455）
// 1) 严格仅允许连接 127.0.0.1 / localhost，彻底免疫系统代理（Clash/v2rayN/Surge）劫持本地回环流量
// 2) 完整支持大帧（64-bit payload length，如 captureScreenshot 返回的 1MB+ PNG）、分片续传帧与 Ping/Pong 保活
// 3) 零外部 npm 依赖，Electron 主进程与 Node 单元测试均可直接运行

const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** 校验并解析本地回环 ws:// URL（拒绝任何非本地回环地址，防止 SSRF） */
function parseLoopbackWsUrl(wsUrl) {
  let u;
  try {
    u = new URL(String(wsUrl || ''));
  } catch {
    throw new Error('无效的 CDP WebSocket 地址');
  }
  if (u.protocol !== 'ws:') throw new Error('仅允许本地 ws:// 协议连接 CDP');
  const host = String(u.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`安全策略拒绝连接非本机回环地址：${host}`);
  }
  const port = Number(u.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('无效的本地调试端口');
  }
  return {
    host: host === 'localhost' ? '127.0.0.1' : host,
    port,
    path: (u.pathname || '/') + (u.search || ''),
  };
}

/** 构造 RFC 6455 客户端掩码帧（客户端发往服务端必须置 MASK=1） */
function encodeWsFrame(payloadBuf, opcode = 0x1) {
  const data = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = data.length;
  const mask = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([header, masked]);
}

/** 从粘包缓冲区增量解析 RFC 6455 服务端帧（支持半包等待与大帧） */
function parseWsFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const fin = Boolean(b0 & 0x80);
    const opcode = b0 & 0x0f;
    const masked = Boolean(b1 & 0x80);
    let payloadLen = b1 & 0x7f;
    let pos = offset + 2;

    if (payloadLen === 126) {
      if (pos + 2 > buf.length) break;
      payloadLen = buf.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (pos + 8 > buf.length) break;
      const big = buf.readBigUInt64BE(pos);
      if (big > BigInt(64 * 1024 * 1024)) throw new Error('CDP 帧体积超过 64MB 安全上限');
      payloadLen = Number(big);
      pos += 8;
    }

    let maskKey = null;
    if (masked) {
      if (pos + 4 > buf.length) break;
      maskKey = buf.subarray(pos, pos + 4);
      pos += 4;
    }
    if (pos + payloadLen > buf.length) break;

    let payload = buf.subarray(pos, pos + payloadLen);
    if (maskKey) {
      const out = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) out[i] = payload[i] ^ maskKey[i & 3];
      payload = out;
    } else {
      payload = Buffer.from(payload);
    }
    frames.push({ fin, opcode, payload });
    offset = pos + payloadLen;
  }
  return { frames, rest: offset === 0 ? buf : buf.subarray(offset) };
}

/** 分配一个本机 127.0.0.1 空闲 TCP 端口 */
function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/** 直连 127.0.0.1 拉取 Chrome DevTools JSON 端点（绕过系统代理） */
function fetchJsonLoopback(port, urlPath = '/json/version', timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: Number(port),
      path: urlPath,
      method: 'GET',
      timeout: timeoutMs,
      headers: { Host: `127.0.0.1:${port}` },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`CDP HTTP ${res.statusCode}`));
        }
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(new Error('CDP JSON 解析失败：' + e.message));
        }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('CDP HTTP 超时')); });
    req.on('error', reject);
    req.end();
  });
}

class CdpClient extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(60);
    this._socket = null;
    this._connected = false;
    this._closed = false;
    this._nextId = 1;
    this._pending = new Map();
    this._rxBuf = Buffer.alloc(0);
    this._fragOpcode = 0;
    this._fragChunks = [];
  }

  get connected() {
    return this._connected && !this._closed;
  }

  connect(wsUrl, timeoutMs = 15000) {
    const { host, port, path: wsPath } = parseLoopbackWsUrl(wsUrl);
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(val);
      };
      const timer = setTimeout(() => {
        try { sock.destroy(); } catch { /* ignore */ }
        done(reject, new Error('连接本地 Chrome CDP 超时'));
      }, timeoutMs);

      const wsKey = crypto.randomBytes(16).toString('base64');
      const expectedAccept = crypto
        .createHash('sha1')
        .update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');

      const sock = net.createConnection({ host, port });
      this._socket = sock;
      sock.setNoDelay(true);

      let handshakeDone = false;
      let headerBuf = Buffer.alloc(0);

      sock.on('connect', () => {
        const reqLines = [
          `GET ${wsPath} HTTP/1.1`,
          `Host: ${host}:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${wsKey}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n');
        sock.write(reqLines);
      });

      sock.on('data', (chunk) => {
        if (!handshakeDone) {
          headerBuf = Buffer.concat([headerBuf, chunk]);
          const idx = headerBuf.indexOf('\r\n\r\n');
          if (idx === -1) {
            if (headerBuf.length > 16384) {
              sock.destroy();
              done(reject, new Error('CDP 握手响应头异常'));
            }
            return;
          }
          const headStr = headerBuf.subarray(0, idx).toString('utf8');
          const rest = headerBuf.subarray(idx + 4);
          if (!/^HTTP\/1\.1\s+101\b/i.test(headStr)) {
            sock.destroy();
            return done(reject, new Error('CDP WebSocket 升级失败：' + headStr.split('\r\n')[0]));
          }
          const m = /sec-websocket-accept:\s*([^\r\n]+)/i.exec(headStr);
          if (!m || m[1].trim() !== expectedAccept) {
            sock.destroy();
            return done(reject, new Error('CDP WebSocket 握手校验失败'));
          }
          handshakeDone = true;
          this._connected = true;
          done(resolve, this);
          if (rest.length) this._onWsBytes(rest);
          return;
        }
        this._onWsBytes(chunk);
      });

      sock.on('error', (err) => {
        if (!handshakeDone) done(reject, err);
        this._handleClose(err);
      });

      sock.on('close', () => {
        if (!handshakeDone) done(reject, new Error('CDP 连接在握手前关闭'));
        this._handleClose();
      });
    });
  }

  _onWsBytes(chunk) {
    this._rxBuf = this._rxBuf.length ? Buffer.concat([this._rxBuf, chunk]) : chunk;
    let parsed;
    try {
      parsed = parseWsFrames(this._rxBuf);
    } catch (e) {
      this.close();
      return;
    }
    this._rxBuf = parsed.rest;
    for (const f of parsed.frames) {
      if (f.opcode === 0x8) { // Close
        this.close();
        return;
      }
      if (f.opcode === 0x9) { // Ping -> Pong
        try { if (this._socket && !this._socket.destroyed) this._socket.write(encodeWsFrame(f.payload, 0xA)); } catch { /* ignore */ }
        continue;
      }
      if (f.opcode === 0xA) continue; // Pong
      if (f.opcode === 0x1 || f.opcode === 0x2) {
        if (f.fin) {
          this._onMessageText(f.payload.toString('utf8'));
        } else {
          this._fragOpcode = f.opcode;
          this._fragChunks = [f.payload];
        }
      } else if (f.opcode === 0x0 && this._fragOpcode) {
        this._fragChunks.push(f.payload);
        if (f.fin) {
          const merged = Buffer.concat(this._fragChunks).toString('utf8');
          this._fragOpcode = 0;
          this._fragChunks = [];
          this._onMessageText(merged);
        }
      }
    }
  }

  _onMessageText(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (msg.id && this._pending.has(msg.id)) {
      const entry = this._pending.get(msg.id);
      this._pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(`CDP ${entry.method} 失败：${msg.error.message || JSON.stringify(msg.error)}`));
      } else {
        entry.resolve(msg.result || {});
      }
      return;
    }
    if (msg.method) {
      this.emit('event', msg.method, msg.params || {}, msg.sessionId || '');
    }
  }

  send(method, params = {}, sessionId = '', timeoutMs = 30000) {
    if (!this.connected || !this._socket || this._socket.destroyed) {
      return Promise.reject(new Error('Chrome CDP 连接已断开'));
    }
    const id = this._nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pending.has(id)) {
          this._pending.delete(id);
          reject(new Error(`CDP ${method} 执行超时 (${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer, method });
      try {
        this._socket.write(encodeWsFrame(JSON.stringify(payload), 0x1));
      } catch (e) {
        this._pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  _handleClose(err) {
    if (this._closed) return;
    this._closed = true;
    this._connected = false;
    const reason = err ? new Error(`Chrome CDP 已断开：${err.message || err}`) : new Error('Chrome CDP 连接已关闭');
    for (const entry of this._pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
    this._pending.clear();
    this.emit('close');
  }

  close() {
    if (this._closed) return;
    try {
      if (this._socket && !this._socket.destroyed) {
        this._socket.write(encodeWsFrame(Buffer.alloc(0), 0x8));
        this._socket.end();
      }
    } catch { /* ignore */ }
    try { if (this._socket && !this._socket.destroyed) this._socket.destroy(); } catch { /* ignore */ }
    this._handleClose();
  }
}

module.exports = {
  CdpClient,
  parseLoopbackWsUrl,
  encodeWsFrame,
  parseWsFrames,
  findFreePort,
  fetchJsonLoopback,
};
