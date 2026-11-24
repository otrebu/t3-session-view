import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const SNAPSHOT_FILE = path.join(DATA_DIR, 'snapshot.json');
const LOCAL_CONFIG_FILE = path.join(__dirname, 'config.local.json');

function loadConfig() {
  const defaults = {
    port: 4173,
    host: '127.0.0.1',
    t3BundleId: 'com.t3tools.t3code',
    environmentAliases: {},
  };
  try {
    if (fs.existsSync(LOCAL_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(LOCAL_CONFIG_FILE, 'utf8'));
      return {
        ...defaults,
        ...parsed,
        environmentAliases: {
          ...defaults.environmentAliases,
          ...(parsed.environmentAliases || {}),
        },
      };
    }
  } catch (err) {
    console.error('Failed to load config.local.json:', err.message);
  }
  return defaults;
}

const config = loadConfig();
const PORT = Number(process.env.PORT || config.port);
const HOST = process.env.HOST || config.host;
const ALLOWED_ORIGINS = new Set([
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
]);

function openDeepLink(deepLink, cb) {
  if (process.platform === 'darwin') {
    const args = config.t3BundleId ? ['-b', config.t3BundleId, deepLink] : [deepLink];
    execFile('/usr/bin/open', args, cb);
    return;
  }
  execFile('xdg-open', [deepLink], cb);
}

function findKnownThread(environmentId, threadId) {
  const envs = state.snapshot?.environments || [];
  const env = envs.find((e) => e.environmentId === environmentId);
  if (!env) return null;
  const thread = (env.threads || []).find((t) => t.threadId === threadId);
  if (!thread) return null;
  return { env, thread };
}

fs.mkdirSync(DATA_DIR, { recursive: true });

let state = {
  snapshot: loadSnapshot(),
  pendingActions: [],
  updatedAt: new Date().toISOString(),
};

const sseClients = new Set();

function loadSnapshot() {
  try {
    if (fs.existsSync(SNAPSHOT_FILE)) {
      return JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
    }
  } catch (err) {
    console.error('Failed to load snapshot:', err.message);
  }
  return {
    generatedAt: new Date().toISOString(),
    currentThreadId: null,
    environments: [],
    threadDetails: {},
  };
}

function saveSnapshot(snapshot) {
  fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(snapshot, null, 2));
}

function broadcast(event, data) {
  const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(chunk);
    } catch {
      sseClients.delete(res);
    }
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 10 * 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  try {
    if (pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, updatedAt: state.updatedAt })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      return sendJson(res, 200, {
        ...state,
        config: {
          environmentAliases: config.environmentAliases || {},
        },
      });
    }

    if (pathname === '/api/state' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.snapshot) {
        state.snapshot = body.snapshot;
      } else if (body.threadDetail && body.threadDetail.threadId) {
        state.snapshot.threadDetails = state.snapshot.threadDetails || {};
        state.snapshot.threadDetails[body.threadDetail.threadId] = body.threadDetail;
      } else if (body.environments) {
        state.snapshot = { ...state.snapshot, ...body, generatedAt: new Date().toISOString() };
      }
      state.updatedAt = new Date().toISOString();
      saveSnapshot(state.snapshot);
      broadcast('snapshot', state);
      return sendJson(res, 200, { ok: true, updatedAt: state.updatedAt });
    }

    if (pathname === '/api/focus-thread' && req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && !ALLOWED_ORIGINS.has(origin)) {
        return sendJson(res, 403, { error: 'Forbidden origin' });
      }
      const body = await readJsonBody(req);
      const { environmentId, threadId } = body || {};
      const match = findKnownThread(environmentId, threadId);
      if (!match) {
        return sendJson(res, 404, { error: 'Unknown environmentId or threadId' });
      }
      const deepLink = `t3code://threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
      openDeepLink(deepLink, (err) => {
        if (err) {
          return sendJson(res, 500, { error: err.message });
        }
        sendJson(res, 200, {
          ok: true,
          deepLink,
          environment: match.env.label,
          title: match.thread.title,
        });
      });
      return;
    }

    if (pathname === '/api/actions' && req.method === 'GET') {
      return sendJson(res, 200, { actions: state.pendingActions });
    }

    if (pathname === '/api/actions' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const action = {
        id: crypto.randomUUID().slice(0, 8),
        createdAt: new Date().toISOString(),
        type: body.type || 'custom',
        environmentId: body.environmentId || null,
        threadId: body.threadId || null,
        threadTitle: body.threadTitle || null,
        payload: body.payload || null,
      };
      state.pendingActions.push(action);
      state.updatedAt = new Date().toISOString();
      broadcast('actions', { actions: state.pendingActions });
      return sendJson(res, 201, { ok: true, action });
    }

    if (pathname === '/api/actions/clear' && req.method === 'POST') {
      const popped = [...state.pendingActions];
      state.pendingActions = [];
      state.updatedAt = new Date().toISOString();
      broadcast('actions', { actions: state.pendingActions });
      return sendJson(res, 200, { ok: true, consumed: popped });
    }

    if (pathname.startsWith('/api/actions/') && req.method === 'DELETE') {
      const id = pathname.slice('/api/actions/'.length);
      state.pendingActions = state.pendingActions.filter((a) => a.id !== id);
      broadcast('actions', { actions: state.pendingActions });
      return sendJson(res, 200, { ok: true });
    }

    // Static files
    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(PUBLIC_DIR, safePath);
    if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const ext = path.extname(fullPath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(fullPath).pipe(res);
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`T3 Session View running at http://${HOST}:${PORT}`);
});
