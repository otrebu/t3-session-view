import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

import { BATCH_ACTIONS, BATCH_MAX_TARGETS, createT3Mcp } from './lib/t3-mcp.mjs';
import { createT3ShellFeed } from './lib/t3-shell-feed.mjs';
import { createT3Summarizer } from './lib/t3-summarizer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const DEFAULT_CONFIG = {
  port: 4173,
  host: '127.0.0.1',
  t3BundleId: 'com.t3tools.t3code',
  t3Bin: 't3',
  t3Origin: null,
  environmentAliases: {},
  allowedOrigins: [],
  allowedHosts: [],
  allowedTailscaleUsers: [],
};

const OPTIMISTIC_TTL_MS = 4000;

const THREAD_ACTIONS = new Set([
  'settle', 'unsettle', 'pin', 'unpin', 'archive',
  'snooze', 'unsnooze', 'mark_unread', 'rename', 'regenerate_title',
  'interrupt', 'send',
]);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function loadConfig(configFile, overrides = {}) {
  let parsed = {};
  if (configFile) {
    try {
      if (fs.existsSync(configFile)) parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } catch (err) {
      console.error(`Failed to load ${path.basename(configFile)}:`, err.message);
    }
  }
  return {
    ...DEFAULT_CONFIG,
    ...parsed,
    ...overrides,
    environmentAliases: {
      ...(parsed.environmentAliases || {}),
      ...(overrides.environmentAliases || {}),
    },
  };
}

function emptySnapshot() {
  return {
    generatedAt: new Date().toISOString(),
    currentThreadId: null,
    environments: [],
    threadDetails: {},
  };
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function firstHeaderToken(raw) {
  return String(raw || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
}

function normalizeOriginEntry(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

function normalizeHostEntry(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed || null;
}

function normalizeStringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()) : [];
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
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
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(res, status, title, message, backHref) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<body style="font:14px -apple-system,system-ui,sans-serif;background:#0b0c0f;color:#eaedf3;padding:40px">
<h3 style="margin:0 0 8px">${escapeHtml(title)}</h3>
<p style="color:#9098ac">${escapeHtml(message)}</p>
<p><a style="color:#5b9bff" href="${escapeHtml(backHref)}">Back to T3 Sessions</a></p></body>`);
}

/**
 * Return `environments` with one accepted action reflected on its thread.
 * Copies what it changes; rows owned by a live source are never mutated.
 */
function withOptimisticAction(environments, { environmentId, threadId, action, payload = {}, at }) {
  return environments.map((env) => {
    if (env.environmentId !== environmentId) return env;
    const threads = env.threads || [];
    if (!threads.some((t) => t.threadId === threadId)) return env;
    if (action === 'archive') return { ...env, threads: threads.filter((t) => t.threadId !== threadId) };
    return {
      ...env,
      threads: threads.map((thread) => {
        if (thread.threadId !== threadId) return thread;
        const next = { ...thread };
        switch (action) {
          case 'settle': next.settled = true; next.updatedAt = at; break;
          case 'unsettle': next.settled = false; next.updatedAt = at; break;
          case 'pin': next.pinned = true; break;
          case 'unpin': next.pinned = false; break;
          case 'snooze': next.snoozed = true; next.snoozedUntil = payload.snoozedUntil || null; break;
          case 'unsnooze': next.snoozed = false; next.snoozedUntil = null; break;
          case 'rename': if (payload.title) next.title = String(payload.title).trim(); break;
          case 'interrupt':
            if (next.status === 'running' || next.status === 'waiting') next.status = 'interrupted';
            break;
          case 'mark_unread': next.unread = true; break;
          default: break;
        }
        return next;
      }),
    };
  });
}

/** Fill keys the push feed does not carry (counts, …) from the last MCP row for the same thread. */
function backfillEnvironment(primary, secondary) {
  if (!secondary) return primary;
  const fallbackById = new Map((secondary.threads || []).map((t) => [t.threadId, t]));
  return {
    ...primary,
    threads: (primary.threads || []).map((thread) => {
      const fallback = fallbackById.get(thread.threadId);
      if (!fallback) return thread;
      const merged = { ...thread };
      for (const [key, value] of Object.entries(fallback)) {
        if (merged[key] === undefined) merged[key] = value;
      }
      if (!merged.parentThreadId && fallback.relationshipToParent === 'launched' && fallback.parentThreadId) {
        merged.parentThreadId = fallback.parentThreadId;
        merged.relationshipToParent = 'launched';
      }
      return merged;
    }),
  };
}

export async function startServer(options = {}) {
  const configFile = options.configFile === undefined
    ? path.join(__dirname, 'config.local.json')
    : options.configFile;
  const config = loadConfig(configFile, options.config);
  const dataDir = options.dataDir || path.join(__dirname, 'data');
  const snapshotFile = path.join(dataDir, 'snapshot.json');
  const log = options.quiet
    ? { info() {}, warn() {}, error() {} }
    : { info: console.log, warn: console.warn, error: console.error };

  const requestedPort = Number(options.port ?? process.env.PORT ?? config.port);
  const HOST = options.host || process.env.HOST || config.host;
  // This process holds a T3 credential and has no login of its own, so it is
  // only ever reachable from this machine.
  if (!isLoopbackHost(HOST)) {
    throw new Error(`host must be a loopback address (127.0.0.1, localhost or ::1), got "${HOST}"`);
  }
  let PORT = requestedPort;
  let loopbackHosts = new Set();
  let allowedOrigins = new Set();
  let allowedHosts = new Set();
  const allowedTailscaleUsers = new Set(
    normalizeStringList(config.allowedTailscaleUsers).map((u) => u.trim().toLowerCase()),
  );

  fs.mkdirSync(dataDir, { recursive: true });

  function loadSnapshot() {
    try {
      if (fs.existsSync(snapshotFile)) {
        const parsed = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
        if (parsed && Array.isArray(parsed.environments)) return parsed;
      }
    } catch (err) {
      log.error('Failed to load snapshot:', err.message);
    }
    return emptySnapshot();
  }

  const state = {
    snapshot: loadSnapshot(),
    updatedAt: new Date().toISOString(),
  };

  const sseClients = new Set();
  let saveTimer = null;
  let broadcastTimer = null;
  let closed = false;

  function flushSnapshot() {
    clearTimeout(saveTimer);
    saveTimer = null;
    try {
      fs.writeFileSync(snapshotFile, JSON.stringify(state.snapshot, null, 2), { mode: 0o600 });
    } catch (err) {
      log.error('Failed to save snapshot:', err.message);
    }
  }

  function scheduleSave() {
    if (saveTimer || closed) return;
    saveTimer = setTimeout(flushSnapshot, 1500);
    saveTimer.unref?.();
  }

  function sendEvent(event, data) {
    const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(chunk);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  // --- Live sources -------------------------------------------------------

  // Declared up front: either factory may call back before the other exists.
  let mcp = null;
  let feed = null;
  let summarizer = null;
  let pushWasConnected = false;
  let localHeldSince = null; // set when push drops; cleared by the next MCP full local sweep
  let holdTimer = null;
  let optimistic = []; // accepted actions shown until their source confirms (short TTL)
  const authReturnOrigins = new Map(); // OAuth state → page origin that started the sign-in

  const initialLaunchedFrom = {};
  for (const env of state.snapshot.environments || []) {
    for (const t of env.threads || []) {
      if (t.relationshipToParent === 'launched') {
        const pid = t.parentThreadId || t.delegatedFrom?.threadId;
        if (pid) initialLaunchedFrom[t.threadId] = pid;
      }
    }
  }

  mcp = createT3Mcp({
    tokenFile: path.join(dataDir, 't3-mcp-token.json'),
    getRedirectUri: () => `http://127.0.0.1:${PORT}/oauth/callback`,
    origin: config.t3Origin || undefined,
    runtimeFile: options.runtimeFile,
    initialLaunchedFrom,
    getClientCount: () => sseClients.size,
    isLocalPushActive: () => Boolean(feed?.isConnected()),
    onEnvironments: () => recompose('mcp'),
    onStatus: () => publishStatus(),
    intervals: options.intervals,
    logger: log,
  });

  feed = createT3ShellFeed({
    tokenFile: path.join(dataDir, 't3-feed-token.json'),
    origin: config.t3Origin || undefined,
    runtimeFile: options.runtimeFile,
    t3Bin: config.t3Bin || 't3',
    issueToken: options.issueFeedToken,
    onEnvironment: () => recompose('push'),
    onStatus: () => {
      // The feed reports status on every delta; only a connect/disconnect matters here.
      const connected = Boolean(feed?.isConnected());
      if (connected !== pushWasConnected) {
        pushWasConnected = connected;
        if (connected) {
          localHeldSince = null;
        } else {
          // MCP's local rows went stale while push was authoritative (its fast poll
          // was paused). Keep showing the last pushed rows until a fresh full sweep lands.
          localHeldSince = Date.now();
          mcp?.refreshEnvironment(feed?.getEnvironment()?.environmentId);
          // An unchanged sweep emits nothing, so watch for its completion: briskly
          // at first, then slowly (T3 Code may simply be closed).
          const heldAt = localHeldSince;
          const check = () => {
            if (closed || localHeldSince !== heldAt) return;
            if (Date.parse(mcp.getStatus().lastSyncAt || '') > heldAt) return recompose('hold-released');
            holdTimer = setTimeout(check, Date.now() - heldAt < 30000 ? 250 : 5000);
            holdTimer.unref?.();
          };
          clearTimeout(holdTimer);
          holdTimer = setTimeout(check, 250);
          holdTimer.unref?.();
        }
        mcp?.wake(); // drop or resume the local fast poll now
        recompose('push-status');
      }
      publishStatus();
    },
    backoff: options.feedBackoff,
    logger: log,
  });

  summarizer = createT3Summarizer({
    storeFile: path.join(dataDir, 'summaries.json'),
    mcp,
    getSnapshot: () => state.snapshot,
    getEnvironmentAliases: () => config.environmentAliases || {},
    modelSelection: config.summaryModelSelection || undefined,
    onUpdate: (entries) => sendEvent('summaries', { entries }),
    logger: log,
  });

  function liveStatus() {
    const m = mcp?.getStatus() || { state: 'unauthenticated' };
    const f = feed?.getStatus() || { state: 'unconfigured', needsToken: true };
    const mcpLive = m.state === 'connected';
    const pushLive = Boolean(feed?.isConnected());
    return {
      mode: mcpLive && pushLive ? 'push+mcp' : mcpLive ? 'mcp' : pushLive ? 'push' : 'offline',
      mcp: {
        state: m.state,
        expiresAt: m.expiresAt ?? null,
        lastSyncAt: m.lastSyncAt ?? null,
        lastError: m.lastError ?? null,
        environments: (m.environments || []).map((e) => ({
          environmentId: e.environmentId,
          label: e.label,
          role: e.role,
          status: e.status,
          lastPolledAt: e.lastPolledAt ?? null,
          lastError: e.lastError ?? null,
        })),
      },
      push: {
        state: f.state,
        needsToken: Boolean(f.needsToken),
        lastError: f.lastError ?? null,
        lastErrorCode: f.lastErrorCode ?? null,
        lastEventAt: f.lastEventAt ?? null,
      },
    };
  }

  // Everything a browser ever sees is built here: no tokens, no file paths.
  function publicState() {
    return {
      snapshot: state.snapshot,
      updatedAt: state.updatedAt,
      config: { environmentAliases: config.environmentAliases || {} },
      live: liveStatus(),
    };
  }

  // Status goes out at once when something meaningful changes; timestamp-only
  // ticks (every poll or push delta) are held to one event per 10 s.
  let lastStatusKey = '';
  let lastStatusJson = '';
  let lastStatusSentAt = 0;
  function publishStatus() {
    if (closed) return;
    const status = liveStatus();
    const json = JSON.stringify(status);
    if (json === lastStatusJson) return;
    const key = JSON.stringify(status, (k, v) => (k === 'lastSyncAt' || k === 'lastEventAt' || k === 'lastPolledAt' ? undefined : v));
    const now = Date.now();
    if (key === lastStatusKey && now - lastStatusSentAt < 10000) return;
    lastStatusKey = key;
    lastStatusJson = json;
    lastStatusSentAt = now;
    sendEvent('status', status);
  }

  function scheduleBroadcast() {
    if (broadcastTimer || closed) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      sendEvent('snapshot', publicState());
    }, 120);
    broadcastTimer.unref?.();
  }

  function commit() {
    state.updatedAt = new Date().toISOString();
    scheduleSave();
    scheduleBroadcast();
  }

  /**
   * Merge the two live sources into the snapshot the views render.
   * Local rows come from the push feed while it is connected (MCP rows only
   * back-fill keys the feed lacks); otherwise from the MCP poller. Linked
   * remote machines always come from MCP. Saved rows are kept per machine
   * until that machine has really been loaded, so the tree never blanks out
   * or loses a machine while (re)connecting.
   */
  function recompose() {
    if (closed || !mcp || !feed) return;
    const previous = state.snapshot.environments || [];
    const previousById = new Map(previous.map((e) => [e.environmentId, e]));
    const previousLocal = previous.find((e) => e.role === 'local') || null;
    const mcpEnvs = mcp.getEnvironments() || [];
    const mcpStatus = mcp.getStatus();
    const known = new Map((mcpStatus.environments || []).map((e) => [e.environmentId, e]));
    const feedEnv = feed.isConnected() ? feed.getEnvironment() : null;

    // Local machine
    const mcpLocal =
      mcpEnvs.find((e) => e.role === 'local') ||
      (feedEnv && mcpEnvs.find((e) => e.environmentId === feedEnv.environmentId)) ||
      null;
    if (localHeldSince !== null && Date.parse(mcpStatus.lastSyncAt || '') > localHeldSince) localHeldSince = null;
    let local;
    if (feedEnv) local = backfillEnvironment(feedEnv, mcpLocal || previousLocal);
    else if (localHeldSince !== null && previousLocal) local = previousLocal;
    else local = mcpLocal || previousLocal;
    const localId = local?.environmentId;

    // Linked remote machines
    const remotes = new Map();
    for (const env of mcpEnvs) {
      if (env === mcpLocal || env.environmentId === localId) continue;
      const saved = previousById.get(env.environmentId);
      // Listed but never loaded (unreachable since start-up): keep its saved rows, show its real status.
      const neverLoaded = known.get(env.environmentId)?.loaded === false;
      remotes.set(env.environmentId, neverLoaded && saved
        ? { ...saved, label: env.label || saved.label, role: env.role, status: env.status }
        : env);
    }
    for (const saved of previous) {
      const id = saved.environmentId;
      if (saved.role === 'local' || id === localId || remotes.has(id)) continue;
      // Still loading, or the link list has not been read yet: keep. Unlinked for real: drop.
      if (!mcpStatus.linksLoaded || known.has(id)) remotes.set(id, saved);
    }

    let next = [];
    if (local) next.push(local);
    next.push(...[...remotes.values()].sort((a, b) => (a.environmentId < b.environmentId ? -1 : 1)));

    // Resolve cross-machine launched threads: if a `launched` thread's parentThreadId
    // lives on a different environment, express it as `delegatedFrom` so all views link it cleanly.
    const threadOwner = new Map();
    for (const env of next) {
      for (const t of env.threads || []) {
        threadOwner.set(t.threadId, { environmentId: env.environmentId, title: t.title });
      }
    }
    next = next.map((env) => {
      const localIds = new Set((env.threads || []).map((t) => t.threadId));
      let modified = false;
      const mappedThreads = (env.threads || []).map((t) => {
        if (t.relationshipToParent === 'launched' && t.parentThreadId && !localIds.has(t.parentThreadId)) {
          const owner = threadOwner.get(t.parentThreadId);
          if (owner && owner.environmentId !== env.environmentId) {
            modified = true;
            return {
              ...t,
              parentThreadId: null,
              delegatedFrom: {
                environmentId: owner.environmentId,
                threadId: t.parentThreadId,
                title: owner.title || null,
              },
            };
          }
        }
        return t;
      });
      return modified ? { ...env, threads: mappedThreads } : env;
    });

    const now = Date.now();
    optimistic = optimistic.filter((entry) => entry.until > now);
    for (const entry of optimistic) next = withOptimisticAction(next, entry);

    // Hide the reusable Scratch summarizer helper thread so it never flickers into the views.
    const helperThreadId = summarizer?.getHelperThreadId();
    if (helperThreadId) {
      next = next.map((env) => {
        const list = env.threads || [];
        if (!list.some((t) => t.threadId === helperThreadId)) return env;
        return { ...env, threads: list.filter((t) => t.threadId !== helperThreadId) };
      });
    }

    if (JSON.stringify(next) === JSON.stringify(previous)) return;
    state.snapshot = { ...state.snapshot, environments: next, generatedAt: new Date().toISOString() };
    commit();
  }

  /** Show an accepted action at once and keep it through recomposes until the source catches up. */
  function rememberOptimistic(entry) {
    const record = { ...entry, at: new Date().toISOString(), until: Date.now() + OPTIMISTIC_TTL_MS };
    optimistic.push(record);
    state.snapshot = {
      ...state.snapshot,
      environments: withOptimisticAction(state.snapshot.environments || [], record),
    };
    commit();
    // If the source never confirms, fall back to what it really says.
    const timer = setTimeout(() => recompose('optimistic-expired'), OPTIMISTIC_TTL_MS + 50);
    timer.unref?.();
  }

  /** Like rememberOptimistic for many threads at once: one snapshot update, one broadcast, one expiry. */
  function rememberOptimisticBatch(entries) {
    if (!entries.length) return;
    const at = new Date().toISOString();
    const until = Date.now() + OPTIMISTIC_TTL_MS;
    let environments = state.snapshot.environments || [];
    for (const entry of entries) {
      const record = { ...entry, at, until };
      optimistic.push(record);
      environments = withOptimisticAction(environments, record);
    }
    state.snapshot = { ...state.snapshot, environments };
    commit();
    const timer = setTimeout(() => recompose('optimistic-expired'), OPTIMISTIC_TTL_MS + 50);
    timer.unref?.();
  }

  function findKnownThread(environmentId, threadId) {
    const env = (state.snapshot?.environments || []).find((e) => e.environmentId === environmentId);
    if (!env) return null;
    const thread = (env.threads || []).find((t) => t.threadId === threadId);
    if (!thread) return null;
    return { env, thread };
  }

  function openDeepLink(deepLink, cb) {
    if (options.openDeepLink) return options.openDeepLink(deepLink, cb);
    if (process.platform === 'darwin') {
      const args = config.t3BundleId ? ['-b', config.t3BundleId, deepLink] : [deepLink];
      execFile('/usr/bin/open', args, cb);
      return;
    }
    execFile('xdg-open', [deepLink], cb);
  }

  // --- HTTP ---------------------------------------------------------------

  // The server holds a T3 credential, so API calls are only served to this
  // page (and explicitly opted-in reverse-proxy origins/hosts): a foreign
  // Origin, Host, X-Forwarded-Host, or cross-site fetch is refused.
  function isProxiedRequest(req) {
    if (
      req.headers['x-forwarded-host'] ||
      req.headers['x-forwarded-for'] ||
      req.headers['tailscale-user-login']
    ) {
      return true;
    }
    const host = firstHeaderToken(req.headers.host);
    return Boolean(host) && !loopbackHosts.has(host);
  }

  function isAllowedTailscaleUser(req) {
    if (allowedTailscaleUsers.size === 0) return true;
    if (!isProxiedRequest(req)) return true;
    const login = firstHeaderToken(req.headers['tailscale-user-login']);
    return Boolean(login) && allowedTailscaleUsers.has(login);
  }

  function isTrustedRequest(req) {
    if (firstHeaderToken(req.headers['sec-fetch-site']) === 'cross-site') return false;
    const origin = req.headers.origin;
    if (origin) {
      const normalizedOrigin = normalizeOriginEntry(origin);
      if (!normalizedOrigin || !allowedOrigins.has(normalizedOrigin)) return false;
    }
    const host = firstHeaderToken(req.headers.host);
    if (!allowedHosts.has(host)) return false;
    const forwardedHost = firstHeaderToken(req.headers['x-forwarded-host']);
    if (forwardedHost && !allowedHosts.has(forwardedHost)) return false;
    if (!isAllowedTailscaleUser(req)) return false;
    return true;
  }

  function sendLiveError(res, err) {
    const code = err?.code || 'error';
    const status =
      code === 'needs_auth' ? 401 : code === 'bad_request' ? 400 : code === 'timeout' ? 504 : 502;
    const message = code === 'needs_auth' ? 'T3 is not connected. Use Connect T3 in the header.' : err.message;
    return sendJson(res, status, { error: message, code });
  }

  const handleRequest = async (req, res) => {
    let pathname = '/';
    try {
      // Only path and query matter for routing, so the base is a fixed placeholder.
      const url = new URL(req.url || '/', 'http://localhost');
      pathname = url.pathname;
      const isApi = pathname.startsWith('/api/') || pathname === '/oauth/callback';

      if (!isAllowedTailscaleUser(req)) {
        return sendJson(res, 403, { error: 'Forbidden user' });
      }
      if (isApi && !isTrustedRequest(req)) {
        return sendJson(res, 403, { error: 'Forbidden origin' });
      }

      if (pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, updatedAt: state.updatedAt, live: liveStatus() })}\n\n`);
        // A tab that just (re)connected may have missed changes; hand it the current tree.
        res.write(`event: snapshot\ndata: ${JSON.stringify(publicState())}\n\n`);
        sseClients.add(res);
        mcp.wake(); // first tab opens → polling resumes immediately
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (pathname === '/api/state' && req.method === 'GET') {
        return sendJson(res, 200, publicState());
      }

      // Manual snapshot push (testing / seeding). Live sources overwrite it on their next change.
      if (pathname === '/api/state' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.snapshot && Array.isArray(body.snapshot.environments)) {
          state.snapshot = body.snapshot;
        } else if (body.threadDetail && body.threadDetail.threadId) {
          state.snapshot.threadDetails = state.snapshot.threadDetails || {};
          state.snapshot.threadDetails[body.threadDetail.threadId] = body.threadDetail;
        } else if (Array.isArray(body.environments)) {
          state.snapshot = { ...state.snapshot, ...body, generatedAt: new Date().toISOString() };
        } else {
          return sendJson(res, 400, { error: 'Expected { snapshot }, { environments } or { threadDetail }' });
        }
        commit();
        flushSnapshot();
        return sendJson(res, 200, { ok: true, updatedAt: state.updatedAt });
      }

      if (pathname === '/api/t3/status' && req.method === 'GET') {
        return sendJson(res, 200, liveStatus());
      }

      // Step 1 of the OAuth flow: the page POSTs here, then navigates to the returned T3 approval URL.
      if (pathname === '/api/t3/connect' && req.method === 'POST') {
        try {
          const { authorizeUrl } = await mcp.beginAuth({ returnTo: '/' });
          // Remember which of this page's origins (localhost / 127.0.0.1 / ::1) asked,
          // so the callback lands back where the user's saved view lives.
          const origin = req.headers.origin;
          const authState = new URL(authorizeUrl).searchParams.get('state');
          if (authState && origin && allowedOrigins.has(origin)) {
            if (authReturnOrigins.size > 50) authReturnOrigins.clear();
            authReturnOrigins.set(authState, origin);
          }
          return sendJson(res, 200, { ok: true, authorizeUrl });
        } catch (err) {
          return sendJson(res, 502, { error: `Could not start the T3 sign-in: ${err.message}`, code: err.code || 'error' });
        }
      }

      // Step 2: T3 redirects the browser back here with the one-time code.
      if (pathname === '/oauth/callback' && req.method === 'GET') {
        const authState = url.searchParams.get('state');
        const home = `${authReturnOrigins.get(authState) || `http://127.0.0.1:${PORT}`}/`;
        authReturnOrigins.delete(authState);
        try {
          await mcp.completeAuth({
            code: url.searchParams.get('code'),
            state: authState,
            iss: url.searchParams.get('iss'),
            error: url.searchParams.get('error'),
            error_description: url.searchParams.get('error_description'),
          });
          publishStatus();
          res.writeHead(302, { Location: home, 'Cache-Control': 'no-store' });
          res.end();
        } catch (err) {
          sendHtml(res, 400, 'T3 connection failed', err.message, home);
        }
        return;
      }

      if (pathname === '/api/t3/feed-connect' && req.method === 'POST') {
        try {
          await feed.issueAndConnect();
        } catch (err) {
          return sendJson(res, 502, { error: err.message, code: err.code || 'error', live: liveStatus() });
        }
        const live = liveStatus();
        if (live.push.state !== 'connected') {
          return sendJson(res, 502, {
            error: live.push.lastError || 'Instant push could not connect; still polling via MCP.',
            code: live.push.lastErrorCode || 'error',
            live,
          });
        }
        return sendJson(res, 200, { ok: true, live });
      }

      if (pathname === '/api/t3/sync' && req.method === 'POST') {
        let result;
        try {
          result = await mcp.syncNow();
        } catch (err) {
          return sendLiveError(res, err);
        }
        recompose('sync');
        return sendJson(res, 200, { ok: true, failed: result?.failed || [], live: liveStatus() });
      }

      if (pathname === '/api/focus-thread' && req.method === 'POST') {
        const { environmentId, threadId } = (await readJsonBody(req)) || {};
        const match = findKnownThread(environmentId, threadId);
        if (!match) return sendJson(res, 404, { error: 'Unknown environmentId or threadId' });
        const deepLink = `t3code://threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
        openDeepLink(deepLink, (err) => {
          if (err) return sendJson(res, 500, { error: err.message });
          sendJson(res, 200, { ok: true, deepLink, environment: match.env.label, title: match.thread.title });
        });
        return;
      }

      // Quick Peek: latest messages straight from T3 (local or linked remote).
      if (pathname === '/api/thread-show' && req.method === 'POST') {
        const { environmentId, threadId, messages = 6 } = (await readJsonBody(req)) || {};
        const match = findKnownThread(environmentId, threadId);
        if (!match) return sendJson(res, 404, { error: 'Unknown environmentId or threadId' });
        const limit = Math.max(1, Math.min(20, Number(messages) || 6));
        try {
          const result = await mcp.readThread({ environmentId, threadId, limit });
          return sendJson(res, 200, {
            ok: true,
            remote: match.env.role !== 'local',
            thread: result?.thread || match.thread,
            items: Array.isArray(result?.items) ? result.items : [],
          });
        } catch (err) {
          return sendLiveError(res, err);
        }
      }

      // Right-click controls: one direct MCP tool call each, no agent in between.
      if (pathname === '/api/thread-action' && req.method === 'POST') {
        const { action, environmentId, threadId, payload = {} } = (await readJsonBody(req)) || {};
        if (!THREAD_ACTIONS.has(action)) {
          return sendJson(res, 400, { error: `Unsupported action: ${action}` });
        }
        const match = findKnownThread(environmentId, threadId);
        if (!match) return sendJson(res, 404, { error: 'Unknown environmentId or threadId' });
        let outcome;
        try {
          outcome = await mcp.threadAction({ action, environmentId, threadId, payload: payload || {} });
        } catch (err) {
          return sendLiveError(res, err);
        }
        // T3 accepted it: reflect it now; the next push/poll confirms with real data.
        rememberOptimistic({ environmentId, threadId, action, payload: payload || {} });
        return sendJson(res, 200, { ok: true, mode: 'live', tool: outcome?.tool || null });
      }

      // Bulk settle / archive / settle & archive for a project or a thread and its children.
      if (pathname === '/api/thread-batch-action' && req.method === 'POST') {
        const { action, targets } = (await readJsonBody(req)) || {};
        if (!BATCH_ACTIONS.has(action)) return sendJson(res, 400, { error: `Unsupported batch action: ${action}` });
        if (!Array.isArray(targets) || targets.length === 0) {
          return sendJson(res, 400, { error: 'Expected a non-empty targets array' });
        }
        if (targets.length > BATCH_MAX_TARGETS) {
          return sendJson(res, 400, { error: `At most ${BATCH_MAX_TARGETS} targets per batch` });
        }
        const knownTargets = [];
        const unknown = [];
        for (const target of targets) {
          const environmentId = target?.environmentId;
          const threadId = target?.threadId;
          if (typeof threadId !== 'string' || !threadId) return sendJson(res, 400, { error: 'Every target needs a threadId' });
          if (findKnownThread(environmentId, threadId)) knownTargets.push({ environmentId, threadId });
          else unknown.push({ environmentId: environmentId ?? null, threadId, error: 'Unknown environmentId or threadId' });
        }
        if (knownTargets.length === 0) return sendJson(res, 404, { error: 'None of the targets are known threads' });
        let outcome;
        try {
          outcome = await mcp.threadBatchAction({ action, targets: knownTargets });
        } catch (err) {
          return sendLiveError(res, err);
        }
        // settle_archive ends archived, so the thread leaves the tree at once.
        const optimisticAction = action === 'settle' ? 'settle' : 'archive';
        rememberOptimisticBatch(outcome.succeeded.map(({ environmentId, threadId }) => ({ environmentId, threadId, action: optimisticAction })));
        const failed = [...outcome.failed, ...unknown];
        return sendJson(res, 200, {
          ok: outcome.ok && unknown.length === 0,
          action,
          succeededCount: outcome.succeeded.length,
          failedCount: failed.length,
          failed,
        });
      }

      if (pathname === '/api/summaries' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, entries: summarizer.list() });
      }

      if (pathname === '/api/summarize' && req.method === 'POST') {
        const body = (await readJsonBody(req)) || {};
        const scope = body.scope === 'thread' ? 'thread' : 'overview';
        const force = Boolean(body.force);
        try {
          const result = scope === 'thread'
            ? await summarizer.summarizeThread({
                environmentId: body.environmentId,
                threadId: body.threadId,
                force,
              })
            : await summarizer.summarizeOverview({
                force,
                machine: typeof body.machine === 'string' ? body.machine : 'all',
                scope: typeof body.filter === 'string' ? body.filter : 'active',
              });
          return sendJson(res, 200, { ok: true, entry: result.entry, cached: result.cached });
        } catch (err) {
          if (err.code === 'not_found') return sendJson(res, 404, { error: err.message });
          if (err.code === 'bad_request') return sendJson(res, 400, { error: err.message });
          return sendLiveError(res, err);
        }
      }

      if (isApi) return sendJson(res, 404, { error: 'Not found' });

      // Static files
      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(PUBLIC_DIR, safePath);
      if (!fullPath.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      fs.createReadStream(fullPath).pipe(res);
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { error: err.message });
      else res.end();
    }
  };

  const servers = [];
  const server = http.createServer(handleRequest);
  servers.push(server);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, HOST, resolve);
  });
  PORT = server.address().port;
  loopbackHosts = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`]);
  allowedOrigins = new Set([
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`,
    `http://[::1]:${PORT}`,
  ]);
  for (const entry of normalizeStringList(config.allowedOrigins)) {
    const normalized = normalizeOriginEntry(entry);
    if (normalized) allowedOrigins.add(normalized);
  }
  allowedHosts = new Set(loopbackHosts);
  for (const entry of normalizeStringList(config.allowedHosts)) {
    const normalized = normalizeHostEntry(entry);
    if (normalized) allowedHosts.add(normalized);
  }
  log.info(`T3 Session View running at http://${HOST}:${PORT}`);

  // `localhost` resolves to ::1 first in most browsers, so listen there too.
  if (HOST !== '::1' && options.ipv6 !== false) {
    const ipv6Server = http.createServer(handleRequest);
    ipv6Server.on('error', (err) => {
      if (!['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EADDRINUSE'].includes(err.code)) {
        log.error('IPv6 listener error:', err.message);
      }
    });
    ipv6Server.listen(PORT, '::1', () => {
      log.info(`T3 Session View also listening on http://[::1]:${PORT}`);
    });
    servers.push(ipv6Server);
  }

  const keepAlive = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': keep-alive\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25000);
  keepAlive.unref?.();

  mcp.start();
  feed.start();

  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(keepAlive);
    clearTimeout(holdTimer);
    clearTimeout(broadcastTimer);
    mcp.stop();
    feed.stop();
    flushSnapshot();
    for (const res of sseClients) res.end();
    sseClients.clear();
    await Promise.all(servers.map((s) => new Promise((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections?.();
    })));
  }

  return {
    port: PORT,
    origin: `http://127.0.0.1:${PORT}`,
    close,
    mcp,
    feed,
    getState: publicState,
    getClientCount: () => sseClients.size,
  };
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  const app = await startServer();
  const shutdown = () => {
    app.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
