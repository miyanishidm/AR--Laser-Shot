import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function extractClientIp(req, socket) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim().length > 0) {
    return xff.split(',')[0].trim();
  }
  return socket.remoteAddress || 'unknown';
}

function extractUpgradeToken(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  try {
    const parsed = new URL(req.url || '/', 'http://localhost');
    const qToken = parsed.searchParams.get('token');
    if (qToken) return qToken.trim();
  } catch {
    // ignore malformed URL
  }
  return '';
}

/**
 * Hardened, RFC 6455 compliant WebSocket client wrapper with zero external dependencies.
 * Enforces max payload/buffer limits, per-client rate limiting, and optional authentication state.
 */
export class WsClient extends EventEmitter {
  constructor(socket, id, options = {}) {
    super();
    this.socket = socket;
    this.id = id;
    this.ip = options.ip || 'unknown';
    this.user = options.user || null;
    this.authenticated = Boolean(options.authenticated);
    this.closed = false;

    this.maxPayloadBytes = options.maxPayloadBytes ?? 8 * 1024;
    this.maxMessagesPerSec = options.maxMessagesPerSec ?? 30;

    this.buffer = Buffer.alloc(0);
    this.fragmentOpcode = null;
    this.fragmentBuffers = [];
    this.fragmentTotalBytes = 0;

    this.msgWindowStartMs = Date.now();
    this.msgCountInWindow = 0;
    this.lastActivityAtMs = Date.now();

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._handleClose());
    socket.on('error', (err) => {
      this.emit('error', err);
      this._handleClose();
    });
  }

  sendJson(obj) {
    this.sendText(JSON.stringify(obj));
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return;
    const payload = Buffer.from(text, 'utf8');
    this._sendFrame(0x1, payload);
  }

  ping(payload = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return;
    this._sendFrame(0x9, payload);
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 120);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this._sendFrame(0x8, payload);
    } catch {
      // ignore write errors on closing socket
    }
    this.socket.end();
    this._handleClose();
  }

  _sendFrame(opcode, payload) {
    const len = payload.length;
    let header;

    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }

    this.socket.write(Buffer.concat([header, payload]));
  }

  _onData(chunk) {
    if (this.closed) return;
    this.lastActivityAtMs = Date.now();

    if (this.buffer.length + chunk.length > this.maxPayloadBytes * 2 + 64) {
      this.close(1009, 'Buffer limit exceeded');
      return;
    }

    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2 && !this.closed) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < offset + 2) return;
        payloadLen = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.buffer.length < offset + 8) return;
        const bigLen = this.buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.close(1009, 'Message too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.close(1009, 'Message too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + payloadLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen));
      this.buffer = this.buffer.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      this._handleFrame(fin, opcode, payload);
    }
  }

  _consumeRateLimit() {
    const now = Date.now();
    if (now - this.msgWindowStartMs >= 1000) {
      this.msgWindowStartMs = now;
      this.msgCountInWindow = 0;
    }
    this.msgCountInWindow += 1;
    if (this.msgCountInWindow > this.maxMessagesPerSec * 2) {
      this.close(1008, 'Rate limit exceeded');
      return false;
    }
    if (this.msgCountInWindow > this.maxMessagesPerSec) {
      if (this.msgCountInWindow === this.maxMessagesPerSec + 1) {
        this.sendJson({ type: 'error', code: 'RATE_LIMITED', message: 'Muitas mensagens por segundo.' });
      }
      return false;
    }
    return true;
  }

  _handleFrame(fin, opcode, payload) {
    // Control frames
    if (opcode === 0x8) {
      this.close(1000);
      return;
    }
    if (opcode === 0x9) {
      this._sendFrame(0xA, payload.subarray(0, 125));
      return;
    }
    if (opcode === 0xA) {
      this.emit('pong', payload);
      return;
    }

    // Data frames (text or continuation)
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        if (!this._consumeRateLimit()) return;
        this.emit('message', payload.toString('utf8'));
      } else {
        this.fragmentOpcode = opcode;
        this.fragmentBuffers = [payload];
        this.fragmentTotalBytes = payload.length;
      }
    } else if (opcode === 0x0 && this.fragmentOpcode !== null) {
      this.fragmentTotalBytes += payload.length;
      if (this.fragmentTotalBytes > this.maxPayloadBytes) {
        this.close(1009, 'Fragmented message too large');
        return;
      }
      this.fragmentBuffers.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragmentBuffers);
        this.fragmentOpcode = null;
        this.fragmentBuffers = [];
        this.fragmentTotalBytes = 0;
        if (!this._consumeRateLimit()) return;
        this.emit('message', full.toString('utf8'));
      }
    }
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    this.fragmentBuffers = [];
    this.emit('close');
  }
}

/**
 * Hardened HTTP + WebSocket server with health check, IP connection limits,
 * message rate limiting, payload caps, heartbeat cleanup, and optional token verification.
 */
export class WsServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.clients = new Map();
    this.ipConnectionCounts = new Map();
    this.nextId = 1;
    this.statusProvider = options.statusProvider || (() => ({ ok: true }));
    this.httpRequestHandler = options.httpRequestHandler || null;
    this.authVerifier = options.authVerifier || null;
    this.maxConnections = options.maxConnections ?? 200;
    this.maxConnectionsPerIp = options.maxConnectionsPerIp ?? 10;
    this.maxPayloadBytes = options.maxPayloadBytes ?? 8 * 1024;
    this.maxMessagesPerSec = options.maxMessagesPerSec ?? 30;
    this.authTimeoutMs = options.authTimeoutMs ?? 10_000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 70_000;

    this.httpServer = http.createServer(async (req, res) => {
      if (this.httpRequestHandler) {
        try {
          const handled = await this.httpRequestHandler(req, res);
          if (handled) return;
        } catch {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Internal server error' }));
          }
          return;
        }
      }

      if (req.url === '/health' || req.url === '/') {
        const body = JSON.stringify({
          service: 'ar-laser-tag-server',
          status: 'ok',
          authRequired: Boolean(this.authVerifier),
          connectedClients: this.clients.size,
          ...this.statusProvider(),
        });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      res.writeHead(404, { 'X-Content-Type-Options': 'nosniff' });
      res.end('Not found');
    });

    this.httpServer.on('upgrade', (req, socket) => {
      void this._handleUpgrade(req, socket);
    });

    this.heartbeatInterval = setInterval(() => {
      const now = Date.now();
      for (const client of this.clients.values()) {
        if (now - client.lastActivityAtMs > this.idleTimeoutMs) {
          client.close(1001, 'Idle timeout');
        } else {
          client.ping();
        }
      }
    }, 30_000);
    this.heartbeatInterval.unref?.();
  }

  async _handleUpgrade(req, socket) {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const ip = extractClientIp(req, socket);
    const currentIpCount = this.ipConnectionCounts.get(ip) || 0;
    if (this.clients.size >= this.maxConnections || currentIpCount >= this.maxConnectionsPerIp) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }

    let verifiedUser = null;
    const upgradeToken = extractUpgradeToken(req);
    if (this.authVerifier && upgradeToken) {
      try {
        verifiedUser = await this.authVerifier(upgradeToken);
      } catch {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      if (socket.destroyed) return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64');

    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ];
    socket.write(headers.join('\r\n'));

    const clientId = `p_${crypto.randomBytes(4).toString('hex')}_${this.nextId++}`;
    const isAuthenticated = !this.authVerifier || Boolean(verifiedUser);
    const client = new WsClient(socket, clientId, {
      ip,
      user: verifiedUser,
      authenticated: isAuthenticated,
      maxPayloadBytes: this.maxPayloadBytes,
      maxMessagesPerSec: this.maxMessagesPerSec,
    });

    this.clients.set(clientId, client);
    this.ipConnectionCounts.set(ip, currentIpCount + 1);

    let authTimer = null;
    if (!isAuthenticated) {
      authTimer = setTimeout(() => {
        if (!client.authenticated && !client.closed) {
          client.sendJson({
            type: 'error',
            code: 'AUTH_TIMEOUT',
            message: 'Autenticação obrigatória não recebida a tempo.',
          });
          client.close(4001, 'Auth timeout');
        }
      }, this.authTimeoutMs);
      authTimer.unref?.();
    }

    client.on('close', () => {
      if (authTimer) clearTimeout(authTimer);
      this.clients.delete(clientId);
      const count = (this.ipConnectionCounts.get(ip) || 1) - 1;
      if (count <= 0) this.ipConnectionCounts.delete(ip);
      else this.ipConnectionCounts.set(ip, count);
    });

    this.emit('connection', client, req);
  }

  listen(port, host = '0.0.0.0') {
    return new Promise((resolve) => {
      this.httpServer.listen(port, host, () => {
        const addr = this.httpServer.address();
        resolve(addr);
      });
    });
  }

  close() {
    clearInterval(this.heartbeatInterval);
    for (const client of this.clients.values()) {
      client.close(1001, 'Server shutting down');
    }
    this.clients.clear();
    this.ipConnectionCounts.clear();
    return new Promise((resolve) => {
      this.httpServer.close(() => resolve());
    });
  }
}
