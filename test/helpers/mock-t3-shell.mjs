import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';

function frame(opcode, bytes) {
  const data = Buffer.from(bytes);
  const header = Buffer.alloc(data.length < 126 ? 2 : data.length < 65536 ? 4 : 10);
  header[0] = 0x80 | opcode;
  header[1] = header.length === 2 ? data.length : header.length === 4 ? 126 : 127;
  if (header.length === 4) header.writeUInt16BE(data.length, 2);
  if (header.length === 10) header.writeBigUInt64BE(BigInt(data.length), 2);
  return Buffer.concat([header, data]);
}

function readFrames(socket, onMessage) {
  let buffer = Buffer.alloc(0);
  return bytes => {
    buffer = Buffer.concat([buffer, bytes]);
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 15;
      let size = buffer[1] & 127, offset = 2;
      if (!(buffer[1] & 128)) return socket.destroy();
      if (size === 126) {
        if (buffer.length < 4) return;
        size = buffer.readUInt16BE(2);
        offset = 4;
      } else if (size === 127) {
        if (buffer.length < 10) return;
        size = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + 4 + size) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = buffer.subarray(offset + 4, offset + 4 + size);
      buffer = buffer.subarray(offset + 4 + size);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      if (opcode === 8) return socket.end(frame(8, payload));
      if (opcode === 9) socket.write(frame(10, payload));
      if (opcode === 1) {
        try { onMessage(JSON.parse(payload.toString())); } catch { return socket.destroy(); }
      }
    }
  };
}
export function createMockT3Shell(options = {}) {
  const initial = options.snapshot ?? { schemaVersion: 2, snapshotSequence: 1, projects: [], threads: [], archivedThreads: [] };
  let snapshot = initial;
  const clients = new Map();
  const state = { validToken: options.validToken ?? 'mock-feed-secret', tickets: new Set(),
    requests: [], frames: [], httpRequests: [], acks: [], connectionCount: 0 };
  function flush(client) {
    while (client.queue.length && client.outstanding < (options.maxUnacked ?? 8)) {
      client.outstanding++;
      client.socket.write(frame(1, JSON.stringify({ _tag: 'Chunk', requestId: client.id, values: client.queue.shift() })));
    }
  }
  function pushItems(items) {
    for (const client of clients.values()) {
      if (!client.id) continue;
      client.queue.push(items);
      flush(client);
    }
  }
  function broadcast(text) { for (const client of clients.values()) client.socket.write(frame(1, text)); }
  function dropConnections() { for (const socket of clients.keys()) socket.destroy(); clients.clear(); }
  return {
    state, pushItems, dropConnections, setSnapshot(value) { snapshot = value; },
    sendMalformed() { broadcast('{'); }, sendFrame(value) { broadcast(JSON.stringify(value)); },
    requireSnapshot() { pushItems([{ kind: 'snapshot-required' }]); },
    reset() {
      dropConnections(); snapshot = initial;
      state.tickets.clear(); state.connectionCount = 0;
      for (const list of [state.requests,state.frames,state.httpRequests,state.acks]) list.length = 0;
    },
    handleRequest(req, res) {
      const url = new URL(req.url, 'http://localhost');
      const discovery = '/.well-known/t3/environment', shell = '/api/orchestration/shell', ticket = '/api/auth/websocket-ticket/rpc';
      if (![discovery,shell,ticket].includes(url.pathname)) return false;
      state.httpRequests.push({ method: req.method, path: req.url });
      function reply(status, body) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }
      if (url.pathname === discovery) reply(200, options.environment ?? { environmentId: 'env-local-1', label: 'Local',
        platform: { os: 'mock', arch: 'mock', machine: 'laptop' }, orchestrationProtocolVersion: 2 });
      else if (options.rejectAuth || req.headers.authorization !== 'Bearer ' + state.validToken) reply(401, { code: 'auth_invalid' });
      else if (options.protocolMismatch || (url.pathname === shell && req.headers['x-t3-orchestration-protocol'] !== '2')) reply(426, {});
      else if (url.pathname === shell) reply(200, options.resume && url.searchParams.has('resumeFrom') ? { resumable: true } : snapshot);
      else if (req.method !== 'POST' || req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) reply(400, {});
      else {
        const issued = randomUUID();
        state.tickets.add(issued); reply(200, { ticket: issued, expiresAt: new Date(Date.now() + 300000).toISOString() });
      }
      return true;
    },
    handleUpgrade(req, socket, head) {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/ws') return false;
      if (url.searchParams.get('orchestrationProtocol') !== '2' || options.rejectUpgrade === 426)
        socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n');
      else if (!state.tickets.delete(url.searchParams.get('wsTicket')) || options.rejectUpgrade === 401 || options.rejectAuth)
        socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
      else {
        const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
        state.connectionCount++;
        const client = { socket, id: null, outstanding: 0, queue: [] };
        clients.set(socket, client);
        socket.on('close', () => clients.delete(socket));
        socket.on('error', () => socket.destroy());
        const read = readFrames(socket, message => {
          state.frames.push(message);
          if (message._tag === 'Request') {
            client.id = message.id; client.outstanding = 0; client.queue = [];
            state.requests.push(message);
            if (options.sendMalformed) socket.write(frame(1, '{'));
            if (options.snapshotRequired && state.requests.length === 1) pushItems([{ kind: 'snapshot-required' }]);
          } else if (message._tag === 'Ack') {
            state.acks.push(message);
            if (message.requestId === client.id) { client.outstanding--; flush(client); }
          } else if (message._tag === 'Interrupt' && client.id === message.requestId) client.id = null;
        });
        socket.on('data', read); read(head);
      }
      return true;
    },
  };
}
export async function startMockT3Shell(options) {
  const mock = createMockT3Shell(options);
  const server = http.createServer((req, res) => {
    if (!mock.handleRequest(req, res)) { res.writeHead(404); res.end(); }
  });
  server.on('upgrade', (req, socket, head) => { if (!mock.handleUpgrade(req, socket, head)) socket.destroy(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { ...mock, origin: 'http://127.0.0.1:' + server.address().port,
    async close() {
      mock.dropConnections();
      const closed = once(server, 'close');
      server.close(); server.closeAllConnections(); await closed;
    },
  };
}
