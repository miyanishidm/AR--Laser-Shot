import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Minimal, RFC 6455 compliant WebSocket client wrapper with zero external dependencies.
 * Works natively with Unity System.Net.WebSockets.ClientWebSocket and standard browsers/Node.
 */
export class WsClient extends EventEmitter {
  constructor(socket, id) {
    super();
    this.socket = socket;
    this.id = id;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.fragmentOpcode = null;
    this.fragmentBuffers = [];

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
    const reasonBuf = Buffer.from(reason, 'utf8');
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
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2) {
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
        if (bigLen > 1024n * 1024n) {
          this.close(1009, 'Message too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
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

  _handleFrame(fin, opcode, payload) {
    // Control frames
    if (opcode === 0x8) {
      // Close
      this.close(1000);
      return;
    }
    if (opcode === 0x9) {
      // Ping -> Pong
      this._sendFrame(0xA, payload);
      return;
    }
    if (opcode === 0xA) {
      // Pong
      this.emit('pong', payload);
      return;
    }

    // Data frames (text or continuation)
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this.emit('message', payload.toString('utf8'));
      } else {
        this.fragmentOpcode = opcode;
        this.fragmentBuffers = [payload];
      }
    } else if (opcode === 0x0 && this.fragmentOpcode !== null) {
      this.fragmentBuffers.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragmentBuffers);
        this.fragmentOpcode = null;
        this.fragmentBuffers = [];
        this.emit('message', full.toString('utf8'));
      }
    }
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

/**
 * HTTP + WebSocket server with health check endpoint.
 */
export class WsServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.clients = new Map();
    this.nextId = 1;
    this.statusProvider = options.statusProvider || (() => ({ ok: true }));

    this.httpServer = http.createServer((req, res) => {
      if (req.url === '/health' || req.url === '/') {
        const body = JSON.stringify({
          service: 'ar-laser-tag-server',
          status: 'ok',
          connectedClients: this.clients.size,
          ...this.statusProvider(),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    this.httpServer.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      if (!key) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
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
      const client = new WsClient(socket, clientId);
      this.clients.set(clientId, client);

      client.on('close', () => {
        this.clients.delete(clientId);
      });

      this.emit('connection', client, req);
    });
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
    for (const client of this.clients.values()) {
      client.close(1001, 'Server shutting down');
    }
    this.clients.clear();
    return new Promise((resolve) => {
      this.httpServer.close(() => resolve());
    });
  }
}
