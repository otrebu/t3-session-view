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
    t3Bin: 't3',
    controlThreadId: null,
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
  `http://[::1]:${PORT}`,
]);

function openDeepLink(deepLink, cb) {
  if (process.platform === 'darwin') {
    const args = config.t3BundleId ? ['-b', config.t3BundleId, deepLink] : [deepLink];
    execFile('/usr/bin/open', args, cb);
    return;
  }
  execFile('xdg-open', [deepLink], cb);
}

function runT3Cli(args) {
  return new Promise((resolve, reject) => {
    execFile(
      config.t3Bin || 't3',
      args,
      { timeout: 15000, maxBuffer: 5 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || err.message || 't3 CLI failed').trim()));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

function applyOptimisticAction(match, action, payload = {}) {
  const { env, thread } = match;
  const nowIso = new Date().toISOString();
  switch (action) {
    case 'settle':
      thread.settled = true;
      thread.updatedAt = nowIso;
      break;
    case 'unsettle':
      thread.settled = false;
      thread.updatedAt = nowIso;
      break;
    case 'pin':
      thread.pinned = true;
      break;
    case 'unpin':
      thread.pinned = false;
      break;
    case 'snooze':
      thread.snoozed = true;
      thread.snoozedUntil = payload.snoozedUntil || null;
      break;
    case 'unsnooze':
      thread.snoozed = false;
      thread.snoozedUntil = null;
      break;
    case 'archive':
      env.threads = (env.threads || []).filter((t) => t.threadId !== thread.threadId);
      break;
    case 'rename':
      if (payload.title) thread.title = String(payload.title).trim();
      break;
    case 'interrupt':
      if (thread.status === 'running' || thread.status === 'waiting') {
        thread.status = 'interrupted';
      }
      break;
    case 'mark_unread':
      thread.unread = true;
      break;
    default:
      break;
  }
}

function formatControlPrompt(entry) {
  const isRemote = Boolean(entry.environmentId && entry.environmentRole !== 'local');
  const envArg = isRemote ? `, environmentId: "${entry.environmentId}"` : '';
  const patchUrl = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}/api/thread-patch`;

  const lines = [
    `Execute this single T3 Code thread action from t3-session-view and reply in 1 line:`,
    `- action: ${entry.action}`,
    `- environmentId: ${entry.environmentId}${isRemote ? ' (remote — pass environmentId to the MCP tool)' : ' (local)'}`,
    `- threadId: ${entry.threadId}`,
    `- currentTitle: ${entry.threadTitle || ''}`,
  ];
  if (entry.payload && Object.keys(entry.payload).length) {
    lines.push(`- payload: ${JSON.stringify(entry.payload)}`);
  }

  switch (entry.action) {
    case 'regenerate_title':
      lines.push(
        `1. Call t3_thread_update({ action: "regenerate_title", threadId: "${entry.threadId}"${envArg} }).`,
        `2. Wait briefly if regeneration is async, call t3_thread_read({ threadId: "${entry.threadId}"${envArg}, limit: 1 }) to read the updated thread.title.`,
        `3. Push the updated title back to the UI with:`,
        `curl -sS -X POST "${patchUrl}" -H 'Content-Type: application/json' -d '{"environmentId":"${entry.environmentId}","threadId":"${entry.threadId}","patch":{"title":"<NEW_TITLE>"}}'`
      );
      break;
    case 'rename':
      lines.push(
        `1. Call t3_thread_update({ action: "rename", threadId: "${entry.threadId}", title: ${JSON.stringify(entry.payload?.title || '')}${envArg} }).`,
        `2. Confirm via curl POST "${patchUrl}" with {"environmentId":"${entry.environmentId}","threadId":"${entry.threadId}","patch":{"title":${JSON.stringify(entry.payload?.title || '')}}}.`
      );
      break;
    case 'settle':
    case 'unsettle':
    case 'pin':
    case 'unpin':
    case 'archive':
    case 'snooze':
    case 'unsnooze':
    case 'mark_unread':
      lines.push(
        `1. Call t3_thread_organize({ action: "${entry.action}", threadId: "${entry.threadId}"${entry.payload?.snoozedUntil ? `, snoozedUntil: ${JSON.stringify(entry.payload.snoozedUntil)}` : ''}${envArg} }).`,
        entry.action === 'archive'
          ? `2. Confirm removal via curl POST "${patchUrl}" with {"environmentId":"${entry.environmentId}","threadId":"${entry.threadId}","remove":true}.`
          : `2. No extra snapshot push needed unless the organize call failed.`
      );
      break;
    case 'interrupt':
      lines.push(
        `1. Call t3_thread_interrupt({ threadId: "${entry.threadId}"${envArg} }) (or task_cancel if it is a delegated child task).`,
        `2. Push status update via curl POST "${patchUrl}" with {"environmentId":"${entry.environmentId}","threadId":"${entry.threadId}","patch":{"status":"interrupted"}}.`
      );
      break;
    case 'send':
      lines.push(
        `1. Call t3_thread_send({ threadId: "${entry.threadId}", message: ${JSON.stringify(entry.payload?.text || '')}${envArg} }).`
      );
      break;
    default:
      lines.push(`Use the matching t3-code MCP tool.`);
  }
  return lines.join('\n');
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

const handleRequest = async (req, res) => {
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
          hasControlThread: Boolean(config.controlThreadId),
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

    if (pathname === '/api/thread-show' && req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && !ALLOWED_ORIGINS.has(origin)) {
        return sendJson(res, 403, { error: 'Forbidden origin' });
      }
      const { environmentId, threadId, messages = 6 } = (await readJsonBody(req)) || {};
      const match = findKnownThread(environmentId, threadId);
      if (!match) {
        return sendJson(res, 404, { error: 'Unknown environmentId or threadId' });
      }
      if (match.env.role !== 'local') {
        return sendJson(res, 200, {
          ok: true,
          remote: true,
          thread: match.thread,
          items: [],
          note: 'Quick Peek via t3 CLI only reads local threads; open in T3 Code to view remote messages.',
        });
      }
      const count = Math.max(1, Math.min(20, Number(messages) || 6));
      const stdout = await runT3Cli(['thread', 'show', threadId, '--messages', String(count), '--json']);
      const parsed = JSON.parse(stdout);
      return sendJson(res, 200, { ok: true, remote: false, ...parsed });
    }

    if (pathname === '/api/thread-action' && req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && !ALLOWED_ORIGINS.has(origin)) {
        return sendJson(res, 403, { error: 'Forbidden origin' });
      }
      const ALLOWED_ACTIONS = new Set([
        'settle', 'unsettle', 'pin', 'unpin', 'archive',
        'snooze', 'unsnooze', 'mark_unread', 'rename', 'regenerate_title',
        'interrupt', 'send',
      ]);
      const { action, environmentId, threadId, payload = {} } = (await readJsonBody(req)) || {};
      if (!ALLOWED_ACTIONS.has(action)) {
        return sendJson(res, 400, { error: `Unsupported action: ${action}` });
      }
      const match = findKnownThread(environmentId, threadId);
      if (!match) {
        return sendJson(res, 404, { error: 'Unknown environmentId or threadId' });
      }

      // Direct live CLI execution for sending messages to local threads
      if (action === 'send' && match.env.role === 'local') {
        const text = String(payload?.text || '').trim();
        if (!text) return sendJson(res, 400, { error: 'Message text is required' });
        const stdout = await runT3Cli(['thread', 'send', threadId, text, '--json']);
        let cliResult = null;
        try { cliResult = JSON.parse(stdout); } catch {}
        match.thread.updatedAt = new Date().toISOString();
        match.thread.status = 'running';
        state.updatedAt = new Date().toISOString();
        saveSnapshot(state.snapshot);
        broadcast('snapshot', state);
        return sendJson(res, 200, { ok: true, mode: 'cli', cliResult });
      }

      // Optimistic local state update for immediate UI feedback
      applyOptimisticAction(match, action, payload);
      state.updatedAt = new Date().toISOString();
      saveSnapshot(state.snapshot);
      broadcast('snapshot', state);

      const entry = {
        id: crypto.randomUUID().slice(0, 8),
        createdAt: state.updatedAt,
        action,
        type: action,
        environmentId,
        environmentLabel: match.env.label,
        environmentRole: match.env.role,
        threadId,
        threadTitle: match.thread.title,
        isSubagent: Boolean(match.thread.parentThreadId || match.thread.relationshipToParent === 'subagent'),
        payload,
      };

      // Optional auto-dispatch to a configured T3 Code control thread via official `t3 thread send`
      if (config.controlThreadId) {
        try {
          await runT3Cli(['thread', 'send', config.controlThreadId, formatControlPrompt(entry), '--json']);
          return sendJson(res, 200, { ok: true, mode: 'dispatched', entry });
        } catch (err) {
          entry.dispatchError = err.message;
        }
      }

      state.pendingActions.push(entry);
      broadcast('actions', { actions: state.pendingActions });
      return sendJson(res, 200, { ok: true, mode: 'queued', entry });
    }

    if (pathname === '/api/thread-patch' && req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && !ALLOWED_ORIGINS.has(origin)) {
        return sendJson(res, 403, { error: 'Forbidden origin' });
      }
      const { environmentId, threadId, patch, remove } = (await readJsonBody(req)) || {};
      const match = findKnownThread(environmentId, threadId);
      if (!match) {
        return sendJson(res, 404, { error: 'Unknown environmentId or threadId' });
      }
      if (remove) {
        match.env.threads = (match.env.threads || []).filter((t) => t.threadId !== threadId);
      } else if (patch && typeof patch === 'object') {
        const ALLOWED_PATCH_KEYS = ['title', 'status', 'settled', 'pinned', 'snoozed', 'snoozedUntil', 'updatedAt'];
        for (const k of ALLOWED_PATCH_KEYS) {
          if (patch[k] !== undefined) match.thread[k] = patch[k];
        }
      }
      state.updatedAt = new Date().toISOString();
      saveSnapshot(state.snapshot);
      broadcast('snapshot', state);
      return sendJson(res, 200, { ok: true, updatedAt: state.updatedAt });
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
};

const server = http.createServer(handleRequest);
server.listen(PORT, HOST, () => {
  console.log(`T3 Session View running at http://${HOST}:${PORT}`);
});

if (HOST === '127.0.0.1' || HOST === 'localhost') {
  const ipv6Server = http.createServer(handleRequest);
  ipv6Server.on('error', (err) => {
    if (err.code !== 'EADDRNOTAVAIL' && err.code !== 'EAFNOSUPPORT') {
      console.error('IPv6 listener error:', err.message);
    }
  });
  ipv6Server.listen(PORT, '::1', () => {
    console.log(`T3 Session View also listening on http://[::1]:${PORT}`);
  });
}
