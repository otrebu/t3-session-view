// T3 Code MCP client: OAuth (PKCE, dynamic client registration), a Streamable-HTTP
// MCP session per origin, and a poller that keeps every environment's projects and
// threads current. Zero dependencies: node: built-ins and global fetch only.
//
// The bearer token never leaves this module except in the Authorization header sent
// to the T3 origin. It is not logged, not put in status objects, errors or callbacks.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { resolveT3Origin } from './t3-origin.mjs';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const MCP_SCOPES = ['orchestration:read', 'orchestration:operate'];

const DEFAULT_INTERVALS = {
  linksMs: 30000,
  localFastMs: 2000,
  localFullMs: 60000,
  remoteFastMs: 5000,
  remoteFullMs: 60000,
};
const MAX_BACKOFF_MS = 60000;
const AUTH_TTL_MS = 10 * 60 * 1000;
const PAGE_LIMIT = 100;
const MAX_PAGES = 200;
const LOCAL_TIMEOUT_MS = 15000;
const REMOTE_TIMEOUT_MS = 30000;
const IDLE_RECHECK_MS = 5000;
const CLIENT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const ORGANIZE_ACTIONS = new Set(['settle', 'unsettle', 'pin', 'unpin', 'archive', 'snooze', 'unsnooze', 'mark_unread']);
export const THREAD_ACTIONS = [
  ...ORGANIZE_ACTIONS,
  'rename',
  'regenerate_title',
  'interrupt',
  'send',
];

export const BATCH_ACTIONS = new Set(['settle', 'archive', 'settle_archive']);
export const BATCH_MAX_TARGETS = 500;
const BATCH_CONCURRENCY = 5;

function codedError(code, message, extra) {
  const error = new Error(message);
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

function nowIso(ms = Date.now()) {
  return new Date(ms).toISOString();
}

function hostPort(origin) {
  try {
    return new URL(origin).host;
  } catch {
    return '';
  }
}

function safeReturnTo(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/';
  return value;
}

async function writeFileAtomic(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, text, { mode: 0o600 });
    await fsp.chmod(tmp, 0o600);
    await fsp.rename(tmp, file);
    await fsp.chmod(file, 0o600);
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

function readJsonSync(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Parse an SSE body incrementally, yielding each event's data string. */
async function* sseData(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  let data = [];
  const reader = body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.search(/\r\n|\r|\n/)) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + (buffer.startsWith('\r\n', newline) ? 2 : 1));
        if (line === '') {
          if (data.length) yield data.join('\n');
          data = [];
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.startsWith('data:')) data.push(buffer.slice(5).replace(/^ /, ''));
    if (data.length) yield data.join('\n');
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Turn a tools/call result into the tool's own object, or throw `tool_error`. */
export function unwrapToolResult(result) {
  if (!result || typeof result !== 'object') return {};
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
  if (result.isError) {
    let message = text || 'The tool reported an error.';
    let toolCode;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && typeof parsed.message === 'string') {
        message = parsed.message;
        toolCode = typeof parsed.code === 'string' ? parsed.code : undefined;
      }
    } catch {
      // Plain text message.
    }
    throw codedError('tool_error', message, toolCode ? { toolCode } : undefined);
  }
  if (result.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent;
  if (text) {
    try {
      return JSON.parse(text);
    } catch {
      return { text };
    }
  }
  return {};
}

function mapProject(row) {
  return { id: row.id, title: row.title ?? '', workspaceRoot: row.workspaceRoot ?? null };
}

function mapThread(environmentId, row) {
  const delegated = row.delegatedFrom && typeof row.delegatedFrom === 'object'
    ? {
        environmentId: row.delegatedFrom.environmentId ?? null,
        threadId: row.delegatedFrom.threadId ?? null,
        title: row.delegatedFrom.title ?? null,
      }
    : null;
  return {
    threadId: row.threadId,
    projectId: row.projectId ?? null,
    title: row.title ?? '',
    url: `t3-thread://v2/${environmentId}/${row.threadId}`,
    status: row.status ?? 'idle',
    model: row.model ?? null,
    provider: row.providerInstanceId ?? null,
    settled: Boolean(row.settled),
    pinned: Boolean(row.pinned),
    snoozed: Boolean(row.snoozed),
    snoozedUntil: row.snoozedUntil ?? null,
    itemCount: Number.isFinite(row.itemCount) ? row.itemCount : 0,
    pullRequestCount: Number.isFinite(row.pullRequestCount) ? row.pullRequestCount : 0,
    openPullRequestCount: Number.isFinite(row.openPullRequestCount) ? row.openPullRequestCount : 0,
    createdAt: row.createdAt ?? null,
    updatedAt: row.updatedAt ?? null,
    parentThreadId: row.parentThreadId ?? null,
    relationshipToParent: row.relationshipToParent ?? null,
    delegatedFrom: delegated,
    pendingBackgroundTasks: Array.isArray(row.pendingBackgroundTasks) ? row.pendingBackgroundTasks : [],
  };
}

function compareThreads(a, b) {
  const left = a.updatedAt || a.createdAt || '';
  const right = b.updatedAt || b.createdAt || '';
  if (left !== right) return left < right ? 1 : -1;
  return a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0;
}

export function createT3Mcp(options = {}) {
  const {
    tokenFile,
    getRedirectUri,
    origin: explicitOrigin,
    runtimeFile,
    fallbackOrigin,
    clientName = 't3-session-view',
    getClientCount = () => 0,
    isLocalPushActive = () => false,
    onEnvironments = () => {},
    onStatus = () => {},
    logger = console,
  } = options;
  if (!tokenFile || typeof tokenFile !== 'string') throw new TypeError('createT3Mcp: tokenFile is required');
  if (typeof getRedirectUri !== 'function') throw new TypeError('createT3Mcp: getRedirectUri is required');
  const intervals = { ...DEFAULT_INTERVALS, ...(options.intervals || {}) };
  const fetchImpl = options.fetch || globalThis.fetch;
  const clientsFile = path.join(path.dirname(tokenFile), `${path.basename(tokenFile, path.extname(tokenFile))}.clients.json`);

  // ---- state -------------------------------------------------------------------
  let token = loadToken();
  let authInvalid = false; // a 401 was seen for the current token
  let globalError = null; // last error of the links/environment sweep
  let lastSyncAt = null;
  let localEnvironmentId = null;
  let linksLoaded = false; // the linked-environment list has been read at least once
  const pendingAuth = new Map(); // state -> { verifier, returnTo, createdAt, origin, redirectUri, clientId, issuer, tokenEndpoint }
  const environments = new Map(); // environmentId -> env record
  const inflight = new Set(); // AbortControllers
  let session = null; // { origin, id, protocolVersion, ready: Promise }
  let started = false;
  let stopped = false;
  let timer = null;
  let linksBusy = null;
  let nextLinksAt = 0;
  let everSynced = false;
  let lastStatusKey = null;
  let lastVisibleIds = '';
  const lastErrorLogged = new Map();
  // Cached launcher lineage for threads created via t3_thread_launch / create_threads
  // (threadId -> senderThreadId string, or null when message 0 had no senderThreadId).
  const launchedFromCache = new Map();
  const launchedFromInflight = new Set();
  if (options.initialLaunchedFrom && typeof options.initialLaunchedFrom === 'object') {
    for (const [tid, sid] of Object.entries(options.initialLaunchedFrom)) {
      if (typeof tid === 'string' && typeof sid === 'string' && sid && sid !== tid) {
        launchedFromCache.set(tid, sid);
      }
    }
  }

  function isLaunchedCandidate(row, mapped) {
    if (!row || !mapped || mapped.parentThreadId || mapped.delegatedFrom) return false;
    if ((mapped.itemCount || 0) <= 0) return false;
    if (launchedFromCache.has(mapped.threadId) || launchedFromInflight.has(mapped.threadId)) return false;
    return (
      row.creationSource === 'mcp' ||
      row.createdBy === 'agent' ||
      /^mcp:launch:|^thread:mcp:/.test(mapped.threadId)
    );
  }

  function applyLaunchedParent(mapped) {
    if (!mapped || mapped.parentThreadId || mapped.delegatedFrom) return mapped;
    const senderId = launchedFromCache.get(mapped.threadId);
    if (typeof senderId === 'string' && senderId && senderId !== mapped.threadId) {
      mapped.parentThreadId = senderId;
      mapped.relationshipToParent = 'launched';
    }
    return mapped;
  }

  function resolveLaunchedParents(env, candidateIds) {
    const queue = candidateIds.filter(
      (id) => !launchedFromCache.has(id) && !launchedFromInflight.has(id)
    );
    if (!queue.length || stopped || !hasUsableToken()) return;

    const envId = env.environmentId;
    const argsBase = envArgs(envId);
    let idx = 0;
    let changed = false;

    async function worker() {
      while (idx < queue.length && !stopped && hasUsableToken()) {
        const threadId = queue[idx++];
        if (launchedFromCache.has(threadId) || launchedFromInflight.has(threadId)) continue;
        launchedFromInflight.add(threadId);
        try {
          const res = await callTool('t3_thread_read', { ...argsBase, threadId, afterPosition: -1, limit: 1 });
          const items = Array.isArray(res?.items) ? res.items : [];
          if (items.length > 0) {
            const first = items[0];
            const senderId =
              typeof first?.senderThreadId === 'string' && first.senderThreadId && first.senderThreadId !== threadId
                ? first.senderThreadId
                : null;
            launchedFromCache.set(threadId, senderId);
            if (senderId) {
              const liveEnv = environments.get(envId);
              const existing = liveEnv?.threads?.get(threadId);
              if (existing && !existing.parentThreadId && !existing.delegatedFrom) {
                existing.parentThreadId = senderId;
                existing.relationshipToParent = 'launched';
                changed = true;
              }
            }
          }
        } catch (error) {
          if (error?.code === 'needs_auth' || error?.code === 'aborted') return;
        } finally {
          launchedFromInflight.delete(threadId);
        }
      }
    }

    const concurrency = Math.min(4, queue.length);
    Promise.all(Array.from({ length: concurrency }, () => worker())).then(() => {
      if (changed && !stopped) emitIfChanged('launched-lineage');
    }, () => {});
  }

  function loadToken() {
    const data = readJsonSync(tokenFile);
    if (!data || typeof data.accessToken !== 'string' || !data.accessToken) return null;
    return data;
  }

  function logWarn(key, message) {
    if (lastErrorLogged.get(key) === message) return;
    lastErrorLogged.set(key, message);
    try {
      logger?.warn?.(`[t3-mcp] ${message}`);
    } catch {
      // ignore logger failures
    }
  }

  function resolveOrigin() {
    return resolveT3Origin({ origin: explicitOrigin, runtimeFile, fallbackOrigin });
  }

  function tokenExpired() {
    if (!token?.expiresAt) return false;
    const at = Date.parse(token.expiresAt);
    return Number.isFinite(at) && at <= Date.now();
  }

  /** The bearer is only ever sent to the T3 origin that issued it. */
  function originMoved() {
    return Boolean(token?.origin) && token.origin !== resolveOrigin();
  }

  function hasUsableToken() {
    return Boolean(token) && !authInvalid && !tokenExpired() && !originMoved();
  }

  function stateName() {
    if (!token) return 'unauthenticated';
    if (authInvalid || tokenExpired() || originMoved()) return 'needsAuth';
    if (globalError) return 'error';
    return 'connected';
  }

  // ---- status ------------------------------------------------------------------
  function getStatus() {
    return {
      state: stateName(),
      origin: resolveOrigin(),
      expiresAt: token?.expiresAt ?? null,
      lastSyncAt,
      lastError: authInvalid
        ? 'T3 Code rejected the saved credential. Connect again.'
        : token && originMoved() ? 'T3 Code is running at a different address. Connect again.' : globalError,
      localEnvironmentId,
      linksLoaded,
      environments: orderedEnvs().map((env) => ({
        environmentId: env.environmentId,
        label: env.label,
        role: env.role,
        status: env.status,
        lastPolledAt: env.lastPolledAt,
        lastError: env.lastError,
        loaded: env.fullEverSucceeded,
      })),
    };
  }

  /** onStatus fires when anything but the poll timestamps changes. */
  function emitStatus() {
    const status = getStatus();
    const key = JSON.stringify({
      ...status,
      lastSyncAt: undefined,
      environments: status.environments.map((env) => ({ ...env, lastPolledAt: undefined })),
    });
    if (key === lastStatusKey) return;
    lastStatusKey = key;
    try {
      onStatus(status);
    } catch (error) {
      logWarn('onStatus', `onStatus callback failed: ${error.message}`);
    }
  }

  // ---- environments ------------------------------------------------------------
  function newEnv(environmentId, role) {
    return {
      environmentId,
      role,
      label: '',
      machine: '',
      status: role === 'local' ? 'reachable' : 'unknown',
      projects: [],
      threads: new Map(),
      lastPolledAt: null,
      lastError: null,
      failures: 0,
      backoffUntil: 0,
      nextFastAt: 0,
      nextFullAt: 0,
      fullRequested: true,
      fullEverSucceeded: false,
      running: null,
      hash: null,
      lastTriggerMissing: null,
    };
  }

  function orderedEnvs() {
    const list = [...environments.values()];
    return list.sort((a, b) => {
      if (a.role !== b.role) return a.role === 'local' ? -1 : 1;
      return a.environmentId < b.environmentId ? -1 : a.environmentId > b.environmentId ? 1 : 0;
    });
  }

  function envView(env) {
    return {
      environmentId: env.environmentId,
      label: env.label,
      role: env.role,
      machine: env.machine,
      status: env.status,
      projects: env.projects.map((project) => ({ ...project })),
      threads: [...env.threads.values()].sort(compareThreads).map((thread) => ({ ...thread })),
    };
  }

  /**
   * A pollable environment stays hidden until its first full sweep succeeds, so
   * callers never mistake "not loaded yet" for "no threads". Unreachable links are
   * shown at once, since surfacing their status is the point.
   */
  function visibleEnvs() {
    return orderedEnvs().filter((env) => env.fullEverSucceeded || !pollable(env));
  }

  function getEnvironments() {
    return visibleEnvs().map(envView);
  }

  /** Emit the full list only if some environment's mapped data changed. */
  function emitIfChanged(reason, force = false) {
    let changed = force;
    const visible = visibleEnvs();
    const ids = visible.map((env) => env.environmentId).join(' ');
    if (ids !== lastVisibleIds) {
      lastVisibleIds = ids;
      changed = true;
    }
    for (const env of visible) {
      const hash = crypto.createHash('sha1').update(JSON.stringify(envView(env))).digest('hex');
      if (hash !== env.hash) {
        env.hash = hash;
        changed = true;
      }
    }
    if (!changed) return false;
    try {
      onEnvironments(getEnvironments(), { reason });
    } catch (error) {
      logWarn('onEnvironments', `onEnvironments callback failed: ${error.message}`);
    }
    return true;
  }

  function envArgs(environmentId) {
    return environmentId && environmentId !== localEnvironmentId ? { environmentId } : {};
  }

  // ---- HTTP / MCP transport ----------------------------------------------------
  function markAuthInvalid() {
    if (!authInvalid) {
      authInvalid = true;
      session = null;
      emitStatus();
    }
  }

  function needsAuthError() {
    if (!token) return codedError('needs_auth', 'Not connected to T3 Code. Connect first.');
    if (tokenExpired()) return codedError('needs_auth', 'The T3 Code credential has expired. Connect again.');
    if (originMoved()) return codedError('needs_auth', 'T3 Code is running at a different address. Connect again.');
    return codedError('needs_auth', 'T3 Code rejected the saved credential. Connect again.');
  }

  /**
   * POST one JSON-RPC message to /mcp and return the matching response envelope
   * (or null for notifications/responses). Timeout covers the body read too.
   */
  async function post(endpoint, message, { sessionId, protocolVersion, timeoutMs }) {
    if (!token) throw needsAuthError();
    const controller = new AbortController();
    inflight.add(controller);
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timeout.unref?.();
    const headers = {
      authorization: `Bearer ${token.accessToken}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (sessionId) headers['mcp-session-id'] = sessionId;
    if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion;
    try {
      let response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(message),
          signal: controller.signal,
          redirect: 'error',
        });
      } catch (error) {
        if (timedOut) throw codedError('timeout', `T3 Code did not answer ${message.method || 'a request'} in time.`);
        if (controller.signal.aborted) throw codedError('aborted', 'The request was cancelled.');
        throw codedError('http_error', `T3 Code is not reachable at ${new URL(endpoint).origin} (${error.cause?.code || error.message}).`);
      }
      const responseSessionId = response.headers.get('mcp-session-id');
      if (response.status === 401) {
        await response.body?.cancel().catch(() => {});
        markAuthInvalid();
        throw needsAuthError();
      }
      if (response.status === 404 || response.status === 400) {
        const text = await response.text().catch(() => '');
        if (response.status === 404 || text.trim() === '') {
          throw codedError('session_lost', `T3 Code MCP session is no longer valid (HTTP ${response.status}).`, { status: response.status });
        }
        throw codedError('http_error', `T3 Code MCP endpoint responded with HTTP ${response.status}.`, { status: response.status });
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw codedError('http_error', `T3 Code MCP endpoint responded with HTTP ${response.status}.`, { status: response.status });
      }
      if (message.id === undefined || message.method === undefined || response.status === 202) {
        await response.body?.cancel().catch(() => {});
        return { envelope: null, sessionId: responseSessionId };
      }
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('text/event-stream')) {
        for await (const data of sseData(response.body)) {
          let parsed;
          try {
            parsed = JSON.parse(data);
          } catch {
            continue;
          }
          for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
            if (!entry || typeof entry !== 'object') continue;
            if (entry.id !== undefined && typeof entry.method === 'string') {
              // A server->client request on the stream: answer ping, refuse the rest.
              const reply = entry.method === 'ping'
                ? { jsonrpc: '2.0', id: entry.id, result: {} }
                : { jsonrpc: '2.0', id: entry.id, error: { code: -32601, message: 'Method not found' } };
              post(endpoint, reply, { sessionId: responseSessionId || sessionId, protocolVersion, timeoutMs }).catch(() => {});
              continue;
            }
            if (entry.id === message.id && ('result' in entry || 'error' in entry)) {
              return { envelope: entry, sessionId: responseSessionId };
            }
          }
        }
        throw codedError('http_error', `T3 Code closed the event stream without answering ${message.method}.`);
      }
      const text = await response.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw codedError('http_error', `T3 Code answered ${message.method} with a body that is not JSON.`);
      }
      const envelope = (Array.isArray(parsed) ? parsed : [parsed]).find((entry) => entry && entry.id === message.id);
      if (!envelope) throw codedError('http_error', `T3 Code did not answer ${message.method}.`);
      return { envelope, sessionId: responseSessionId };
    } catch (error) {
      if (timedOut && error.code !== 'timeout') throw codedError('timeout', `T3 Code did not answer ${message.method || 'a request'} in time.`);
      if (controller.signal.aborted && !error.code) throw codedError('aborted', 'The request was cancelled.');
      throw error;
    } finally {
      clearTimeout(timeout);
      inflight.delete(controller);
    }
  }

  let nextId = 0;

  /** One handshake per origin; concurrent callers share it. */
  function ensureSession(origin, timeoutMs) {
    if (session && session.origin === origin) {
      const existing = session;
      return existing.ready.then(() => existing.current);
    }
    const record = { origin, current: null, ready: null };
    session = record;
    const endpoint = `${origin}/mcp`;
    record.ready = (async () => {
      const id = `t3sv-${++nextId}`;
      const { envelope, sessionId } = await post(endpoint, {
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: clientName, version: '0.1.0' } },
      }, { timeoutMs });
      if (envelope.error) throw codedError('http_error', `T3 Code MCP initialize failed: ${envelope.error.message || JSON.stringify(envelope.error)}`);
      const protocolVersion = typeof envelope.result?.protocolVersion === 'string' ? envelope.result.protocolVersion : MCP_PROTOCOL_VERSION;
      await post(endpoint, { jsonrpc: '2.0', method: 'notifications/initialized' }, { sessionId, protocolVersion, timeoutMs });
      record.current = { id: sessionId, protocolVersion };
    })();
    record.ready.catch(() => {
      if (session === record) session = null;
    });
    return record.ready.then(() => record.current);
  }

  async function rpc(method, params, { timeoutMs }) {
    if (!hasUsableToken()) {
      if (tokenExpired()) emitStatus();
      throw needsAuthError();
    }
    const origin = token.origin || resolveOrigin();
    const endpoint = `${origin}/mcp`;
    for (let attempt = 0; ; attempt += 1) {
      let current = null;
      try {
        current = await ensureSession(origin, timeoutMs);
        const { envelope } = await post(endpoint, { jsonrpc: '2.0', id: `t3sv-${++nextId}`, method, params }, {
          sessionId: current.id,
          protocolVersion: current.protocolVersion,
          timeoutMs,
        });
        if (envelope.error) {
          throw codedError('tool_error', envelope.error.message || `T3 Code MCP ${method} failed.`, { rpcCode: envelope.error.code });
        }
        return envelope.result;
      } catch (error) {
        if (error.code !== 'session_lost') throw error;
        // Drop the session only if nobody replaced it already, then retry once.
        if (session && session.origin === origin && current !== null && session.current === current) session = null;
        if (attempt >= 1) throw codedError('http_error', error.message, { status: error.status });
      }
    }
  }

  async function callTool(name, args = {}, { timeoutMs } = {}) {
    const timeout = timeoutMs ?? (args && args.environmentId ? REMOTE_TIMEOUT_MS : LOCAL_TIMEOUT_MS);
    const result = await rpc('tools/call', { name, arguments: args || {} }, { timeoutMs: timeout });
    return unwrapToolResult(result);
  }

  // ---- OAuth -------------------------------------------------------------------
  async function fetchJson(url, init, what) {
    let response;
    try {
      response = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(LOCAL_TIMEOUT_MS) });
    } catch (error) {
      throw codedError('http_error', `T3 Code is not reachable for ${what} (${error.cause?.code || error.name}).`);
    }
    const text = await response.text().catch(() => '');
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { response, body };
  }

  function readClients() {
    const data = readJsonSync(clientsFile);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  }

  async function discover(origin) {
    const { response, body } = await fetchJson(`${origin}/.well-known/oauth-authorization-server`, { method: 'GET' }, 'OAuth discovery');
    if (!response.ok || !body || typeof body !== 'object') {
      return {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/mcp/authorize`,
        token_endpoint: `${origin}/oauth/mcp/token`,
        registration_endpoint: `${origin}/oauth/mcp/register`,
      };
    }
    return body;
  }

  async function registerClient(origin, redirectUri, metadata) {
    // Keyed by host:port, so a T3 restart on a new port registers afresh there.
    // T3 client ids are stateless signed blobs; re-register daily so a reinstalled
    // T3 (new signing key) cannot leave a stale id cached for long.
    const key = `${hostPort(origin)} ${redirectUri}`;
    const clients = readClients();
    const cached = clients[key];
    if (cached?.clientId && Date.now() - Date.parse(cached.registeredAt || 0) < CLIENT_CACHE_TTL_MS) return cached.clientId;
    const { response, body } = await fetchJson(metadata.registration_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
    }, 'client registration');
    if (!response.ok || typeof body?.client_id !== 'string') {
      throw codedError('http_error', `T3 Code refused the client registration (HTTP ${response.status}${body?.error_description ? `: ${body.error_description}` : ''}).`);
    }
    clients[key] = { clientId: body.client_id, registeredAt: nowIso() };
    await writeFileAtomic(clientsFile, `${JSON.stringify(clients, null, 2)}\n`);
    return body.client_id;
  }

  function prunePending() {
    const cutoff = Date.now() - AUTH_TTL_MS;
    for (const [state, entry] of pendingAuth) if (entry.createdAt < cutoff) pendingAuth.delete(state);
  }

  async function beginAuth({ returnTo } = {}) {
    prunePending();
    const origin = resolveOrigin();
    const redirectUri = getRedirectUri();
    const metadata = await discover(origin);
    const clientId = await registerClient(origin, redirectUri, metadata);
    const verifier = base64url(crypto.randomBytes(48));
    const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
    const state = base64url(crypto.randomBytes(24));
    pendingAuth.set(state, {
      verifier,
      returnTo: safeReturnTo(returnTo),
      createdAt: Date.now(),
      origin,
      redirectUri,
      clientId,
      issuer: metadata.issuer || origin,
      tokenEndpoint: metadata.token_endpoint || `${origin}/oauth/mcp/token`,
    });
    const url = new URL(metadata.authorization_endpoint || `${origin}/oauth/mcp/authorize`);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', state);
    url.searchParams.set('scope', MCP_SCOPES.join(' '));
    url.searchParams.set('resource', `${origin}/mcp`);
    return { authorizeUrl: url.toString() };
  }

  async function completeAuth({ code, state, iss, error, error_description: errorDescription } = {}) {
    prunePending();
    const pending = typeof state === 'string' ? pendingAuth.get(state) : undefined;
    if (!pending) throw codedError('bad_request', 'This sign-in is unknown or has expired. Start it again.');
    pendingAuth.delete(state);
    if (iss && iss !== pending.issuer) throw codedError('bad_request', 'The sign-in answer came from a different T3 Code server.');
    if (error) throw codedError('bad_request', `T3 Code did not approve the sign-in (${error}${errorDescription ? `: ${errorDescription}` : ''}).`);
    if (typeof code !== 'string' || !code) throw codedError('bad_request', 'The sign-in answer carries no authorization code.');
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: pending.redirectUri,
      client_id: pending.clientId,
      code_verifier: pending.verifier,
      resource: `${pending.origin}/mcp`,
    });
    const { response, body } = await fetchJson(pending.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
    }, 'the token exchange');
    if (!response.ok || typeof body?.access_token !== 'string' || !body.access_token) {
      // Only the server's error code, never the body itself.
      const reason = typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`;
      throw codedError('http_error', `T3 Code refused the token exchange (${reason}).`);
    }
    const obtainedAt = Date.now();
    const expiresIn = Number(body.expires_in);
    const record = {
      origin: pending.origin,
      accessToken: body.access_token,
      tokenType: body.token_type || 'Bearer',
      scope: typeof body.scope === 'string' ? body.scope : '',
      obtainedAt: nowIso(obtainedAt),
      expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? nowIso(obtainedAt + expiresIn * 1000) : null,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
    };
    await writeFileAtomic(tokenFile, `${JSON.stringify(record, null, 2)}\n`);
    token = record;
    authInvalid = false;
    globalError = null;
    session = null;
    for (const env of environments.values()) {
      env.fullRequested = true;
      env.failures = 0;
      env.backoffUntil = 0;
    }
    nextLinksAt = 0;
    emitStatus();
    syncNow().catch((err) => logWarn('sync', `sync after sign-in failed: ${err.message}`));
    return { ok: true, returnTo: pending.returnTo };
  }

  async function disconnect() {
    token = null;
    authInvalid = false;
    globalError = null;
    session = null;
    for (const controller of inflight) controller.abort();
    await fsp.rm(tokenFile, { force: true });
    emitStatus();
  }

  // ---- polling -----------------------------------------------------------------
  async function listAllPages(tool, baseArgs, key) {
    const rows = [];
    const seen = new Set();
    let cursor;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const args = { ...baseArgs, limit: PAGE_LIMIT };
      if (cursor !== undefined && cursor !== null) args.cursor = cursor;
      const result = await callTool(tool, args);
      if (Array.isArray(result?.[key])) rows.push(...result[key]);
      const next = result?.nextCursor;
      if (next === undefined || next === null) return rows;
      const marker = JSON.stringify(next);
      if (seen.has(marker)) throw codedError('http_error', `${tool} returned a repeated cursor.`);
      seen.add(marker);
      cursor = next;
    }
    throw codedError('http_error', `${tool} returned more than ${MAX_PAGES} pages.`);
  }

  function ensureLocalEnv() {
    if (!localEnvironmentId) return null;
    let env = environments.get(localEnvironmentId);
    if (!env) {
      env = newEnv(localEnvironmentId, 'local');
      environments.set(localEnvironmentId, env);
    }
    return env;
  }

  async function ensureLocalId() {
    if (localEnvironmentId) return localEnvironmentId;
    const info = await callTool('t3_environment_read', {});
    applyEnvironmentRead(info);
    return localEnvironmentId;
  }

  function applyEnvironmentRead(info) {
    if (!info || typeof info.environmentId !== 'string') throw codedError('http_error', 't3_environment_read returned no environmentId.');
    if (localEnvironmentId && localEnvironmentId !== info.environmentId) {
      environments.delete(localEnvironmentId);
    }
    localEnvironmentId = info.environmentId;
    const env = ensureLocalEnv();
    env.label = typeof info.label === 'string' ? info.label : '';
    const platform = info.platform || {};
    env.machine = platform.os || platform.arch || platform.machine
      ? `${platform.os ?? ''}/${platform.arch ?? ''} ${platform.machine ?? ''}`.trim()
      : '';
    env.status = 'reachable';
  }

  async function syncLinks() {
    if (linksBusy) return linksBusy;
    linksBusy = (async () => {
      try {
        const info = await callTool('t3_environment_read', {});
        applyEnvironmentRead(info);
        const result = await callTool('t3_environment_links', {});
        const links = Array.isArray(result?.links) ? result.links : [];
        const listed = new Set();
        for (const link of links) {
          if (!link || typeof link.environmentId !== 'string' || link.environmentId === localEnvironmentId) continue;
          listed.add(link.environmentId);
          let env = environments.get(link.environmentId);
          if (!env) {
            env = newEnv(link.environmentId, 'linked-remote');
            environments.set(link.environmentId, env);
          }
          const status = typeof link.status === 'string' ? link.status : 'unknown';
          if (status === 'reachable' && env.status !== 'reachable') {
            env.fullRequested = true;
            env.backoffUntil = 0;
          }
          env.status = status;
          env.label = typeof link.label === 'string' ? link.label : env.label;
          env.linkError = link.lastError ?? null;
          if (status !== 'reachable' && link.lastError) env.lastError = String(link.lastError);
        }
        for (const [id, env] of environments) {
          if (env.role === 'linked-remote' && !listed.has(id)) environments.delete(id);
        }
        linksLoaded = true;
        globalError = null;
        lastErrorLogged.delete('links');
        emitIfChanged('links');
      } catch (error) {
        if (error.code === 'needs_auth' || error.code === 'aborted') throw error;
        globalError = error.message;
        logWarn('links', `environment sweep failed: ${error.message}`);
        throw error;
      } finally {
        nextLinksAt = Date.now() + intervals.linksMs;
        emitStatus();
      }
    })();
    try {
      return await linksBusy;
    } finally {
      linksBusy = null;
    }
  }

  function intervalsFor(env) {
    return env.role === 'local'
      ? { fast: intervals.localFastMs, full: intervals.localFullMs }
      : { fast: intervals.remoteFastMs, full: intervals.remoteFullMs };
  }

  async function fullSweep(env) {
    const args = envArgs(env.environmentId);
    const projects = await listAllPages('t3_project_list', args, 'projects');
    const threads = await listAllPages('t3_thread_list', { ...args, allProjects: true, includeSubagents: true }, 'threads');
    env.projects = projects
      .filter((project) => project && project.id && !project.archivedAt && !project.deletedAt)
      .map(mapProject);
    const map = new Map();
    const launchedCandidates = [];
    for (const row of threads) {
      if (!row || !row.threadId) continue;
      const mapped = applyLaunchedParent(mapThread(env.environmentId, row));
      map.set(row.threadId, mapped);
      if (isLaunchedCandidate(row, mapped)) launchedCandidates.push(row.threadId);
    }
    env.threads = map;
    if (launchedCandidates.length) resolveLaunchedParents(env, launchedCandidates);
    env.fullEverSucceeded = true;
    const missing = env.lastTriggerMissing;
    if (missing) {
      // Threads that the last fast poll missed but this sweep still calls unsettled
      // are not re-triggered again (T3's filters disagree); remember them.
      env.stillUnsettledMissing = new Set([...missing].filter((id) => map.get(id) && !map.get(id).settled));
      env.lastTriggerMissing = null;
    }
    const { full, fast } = intervalsFor(env);
    env.nextFullAt = Date.now() + full;
    env.nextFastAt = Date.now() + fast;
    if (env.role === 'local') lastSyncAt = nowIso();
  }

  async function fastPoll(env) {
    const args = envArgs(env.environmentId);
    const rows = await listAllPages('t3_thread_list', { ...args, allProjects: true, includeSubagents: true, settled: false }, 'threads');
    const returned = new Set();
    const launchedCandidates = [];
    for (const row of rows) {
      if (!row || !row.threadId) continue;
      returned.add(row.threadId);
      const mapped = applyLaunchedParent(mapThread(env.environmentId, row));
      env.threads.set(row.threadId, mapped);
      if (isLaunchedCandidate(row, mapped)) launchedCandidates.push(row.threadId);
    }
    if (launchedCandidates.length) resolveLaunchedParents(env, launchedCandidates);
    const ignore = env.stillUnsettledMissing || new Set();
    const missing = new Set();
    for (const [id, thread] of env.threads) {
      if (!thread.settled && !returned.has(id) && !ignore.has(id)) missing.add(id);
    }
    // Threads that are back in the unsettled set no longer need ignoring.
    if (env.stillUnsettledMissing) for (const id of returned) env.stillUnsettledMissing.delete(id);
    env.nextFastAt = Date.now() + intervalsFor(env).fast;
    if (missing.size) {
      env.lastTriggerMissing = missing;
      env.fullRequested = true;
    }
  }

  /** Run one poll of an environment; never overlaps another poll of the same one. */
  async function runEnv(env, kind, reason) {
    while (env.running) await env.running.catch(() => {});
    if (!environments.has(env.environmentId)) return;
    const task = (async () => {
      try {
        if (kind === 'full') {
          env.fullRequested = false;
          env.fullQueued = false;
          await fullSweep(env);
        } else {
          await fastPoll(env);
        }
        env.failures = 0;
        env.backoffUntil = 0;
        env.lastError = env.status === 'reachable' ? null : env.lastError;
        lastErrorLogged.delete(`env:${env.environmentId}`);
      } catch (error) {
        if (kind === 'full') env.fullRequested = true;
        if (error.code === 'needs_auth' || error.code === 'aborted') throw error;
        env.failures += 1;
        env.backoffUntil = Date.now() + Math.min(intervalsFor(env).fast * 2 ** env.failures, MAX_BACKOFF_MS);
        env.lastError = error.message;
        logWarn(`env:${env.environmentId}`, `${env.role} environment ${env.environmentId}: ${error.message}`);
        throw error;
      } finally {
        env.lastPolledAt = nowIso();
        emitIfChanged(reason || kind);
        emitStatus();
      }
    })();
    env.running = task;
    try {
      await task;
    } finally {
      if (env.running === task) env.running = null;
    }
  }

  function canPoll() {
    return started && !stopped && hasUsableToken() && getClientCount() > 0;
  }

  function pollable(env) {
    return env.role === 'local' || env.status === 'reachable';
  }

  function schedule(delay) {
    if (stopped || !started) return;
    if (timer) clearTimeout(timer);
    let wait = delay;
    if (wait === undefined) {
      if (!canPoll()) {
        wait = IDLE_RECHECK_MS;
      } else {
        const now = Date.now();
        let due = linksBusy ? Infinity : nextLinksAt;
        for (const env of environments.values()) {
          if (env.running || !pollable(env)) continue;
          const backoff = env.backoffUntil;
          const fastSkipped = env.role === 'local' && safePushActive();
          const next = env.fullRequested ? 0 : Math.min(env.nextFullAt, fastSkipped ? Infinity : env.nextFastAt);
          due = Math.min(due, Math.max(next, backoff));
        }
        wait = Math.max(0, Math.min(due - now, IDLE_RECHECK_MS));
      }
    }
    timer = setTimeout(tick, wait);
    timer.unref?.();
  }

  function safePushActive() {
    try {
      return Boolean(isLocalPushActive());
    } catch {
      return false;
    }
  }

  function swallow(error) {
    if (error?.code === 'needs_auth' || error?.code === 'aborted') return;
  }

  function tick() {
    timer = null;
    if (stopped || !started) return;
    if (!canPoll()) {
      if (token && tokenExpired()) emitStatus();
      schedule();
      return;
    }
    const now = Date.now();
    if (!linksBusy && (nextLinksAt <= now || !localEnvironmentId)) {
      syncLinks().then(() => schedule(), (error) => {
        swallow(error);
        schedule();
      });
    }
    if (localEnvironmentId) {
      for (const env of environments.values()) {
        if (env.running || !pollable(env) || env.backoffUntil > now) continue;
        let kind = null;
        if (env.fullRequested || env.nextFullAt <= now) kind = 'full';
        else if (env.nextFastAt <= now) {
          if (env.role === 'local' && safePushActive()) {
            env.nextFastAt = now + intervalsFor(env).fast;
          } else {
            kind = 'fast';
          }
        }
        if (!kind) continue;
        runEnv(env, kind).then(() => schedule(), (error) => {
          swallow(error);
          schedule();
        });
      }
    }
    schedule();
  }

  function markEverythingDue() {
    nextLinksAt = 0;
    for (const env of environments.values()) {
      env.fullRequested = true;
      env.backoffUntil = 0;
    }
  }

  function start() {
    if (started && !stopped) return;
    started = true;
    stopped = false;
    if (!everSynced) markEverythingDue();
    everSynced = true;
    emitStatus();
    schedule(0);
  }

  function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    for (const controller of inflight) controller.abort();
    inflight.clear();
  }

  function wake() {
    if (!started || stopped) return;
    if (!everSynced) markEverythingDue();
    everSynced = true;
    schedule(0);
  }

  async function syncNow() {
    if (!hasUsableToken()) throw needsAuthError();
    await syncLinks();
    const tasks = [];
    const failed = [];
    for (const env of environments.values()) {
      if (!pollable(env)) continue;
      tasks.push(runEnv(env, 'full', 'sync').catch((error) => {
        if (error.code === 'needs_auth') throw error;
        failed.push(env.environmentId);
      }));
    }
    await Promise.all(tasks);
    if (started && !stopped) schedule();
    return { ok: failed.length === 0, failed, environments: getEnvironments() };
  }

  function refreshEnvironment(environmentId) {
    const id = environmentId || localEnvironmentId;
    const env = id ? environments.get(id) : null;
    if (!env || !pollable(env) || !hasUsableToken()) return;
    env.fullRequested = true;
    env.backoffUntil = 0;
    if (env.fullQueued) return; // one queued sweep covers every action made meanwhile
    env.fullQueued = true;
    runEnv(env, 'full', 'action').catch(swallow).finally(() => {
      env.fullQueued = false;
    });
  }

  // ---- thread API ---------------------------------------------------------------
  async function readThread({ environmentId, threadId, limit, afterPosition, maxCharsPerItem } = {}) {
    if (typeof threadId !== 'string' || !threadId) throw codedError('bad_request', 'threadId is required.');
    if (environmentId) await ensureLocalId();
    const args = { threadId, ...envArgs(environmentId) };
    if (Number.isFinite(limit) && limit > 0) args.limit = Math.floor(limit);
    if (Number.isFinite(afterPosition)) args.afterPosition = Math.floor(afterPosition);
    if (Number.isFinite(maxCharsPerItem) && maxCharsPerItem > 0) args.maxCharsPerItem = Math.floor(maxCharsPerItem);
    return callTool('t3_thread_read', args);
  }

  function actionCall(action, threadId, payload) {
    if (ORGANIZE_ACTIONS.has(action)) {
      const args = { action, threadId };
      if (action === 'snooze') {
        const until = payload?.snoozedUntil;
        if (typeof until !== 'string' || !Number.isFinite(Date.parse(until))) {
          throw codedError('bad_request', 'snooze needs payload.snoozedUntil as an ISO date.');
        }
        args.snoozedUntil = until;
      }
      return { tool: 't3_thread_organize', args };
    }
    switch (action) {
      case 'rename': {
        const title = typeof payload?.title === 'string' ? payload.title.trim() : '';
        if (!title) throw codedError('bad_request', 'rename needs a non-empty payload.title.');
        return { tool: 't3_thread_update', args: { action: 'rename', threadId, title } };
      }
      case 'regenerate_title':
        return { tool: 't3_thread_update', args: { action: 'regenerate_title', threadId } };
      case 'interrupt': {
        const args = { threadId };
        if (typeof payload?.runId === 'string' && payload.runId) args.runId = payload.runId;
        if (typeof payload?.stop === 'boolean') args.stop = payload.stop;
        if (typeof payload?.reason === 'string' && payload.reason) args.reason = payload.reason;
        return { tool: 't3_thread_interrupt', args };
      }
      case 'send': {
        const text = typeof payload?.text === 'string' ? payload.text : '';
        if (!text.trim()) throw codedError('bad_request', 'send needs a non-empty payload.text.');
        const mode = payload?.mode || 'auto';
        if (!['auto', 'queue', 'steer', 'restart'].includes(mode)) throw codedError('bad_request', `Unknown send mode: ${mode}.`);
        return { tool: 't3_thread_send', args: { threadId, message: text, mode } };
      }
      default:
        throw codedError('bad_request', `Unknown thread action: ${action}.`);
    }
  }

  async function threadAction({ action, environmentId, threadId, payload } = {}) {
    if (typeof action !== 'string' || !action) throw codedError('bad_request', 'action is required.');
    if (typeof threadId !== 'string' || !threadId) throw codedError('bad_request', 'threadId is required.');
    const call = actionCall(action, threadId, payload || {});
    if (typeof payload?.clientRequestId === 'string' && call.tool !== 't3_thread_organize') call.args.clientRequestId = payload.clientRequestId;
    if (environmentId) await ensureLocalId();
    const args = { ...call.args, ...envArgs(environmentId) };
    const result = await callTool(call.tool, args);
    refreshEnvironment(environmentId || localEnvironmentId);
    return { tool: call.tool, args, result };
  }

  /**
   * Run settle / archive / settle_archive over many threads, 5 at a time.
   * One target failing does not stop the rest (except needs_auth, which aborts
   * and rethrows). Each machine with at least one success is refreshed once.
   */
  async function threadBatchAction({ action, targets } = {}) {
    if (!BATCH_ACTIONS.has(action)) throw codedError('bad_request', `Unsupported batch action: ${action}.`);
    if (!Array.isArray(targets) || targets.length === 0) throw codedError('bad_request', 'targets must be a non-empty array.');
    const unique = [];
    const seen = new Set();
    for (const target of targets) {
      const threadId = target?.threadId;
      if (typeof threadId !== 'string' || !threadId) throw codedError('bad_request', 'Every target needs a non-empty threadId.');
      const environmentId = typeof target.environmentId === 'string' && target.environmentId ? target.environmentId : null;
      const key = `${environmentId || ''}::${threadId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push({ environmentId, threadId });
    }
    if (unique.length > BATCH_MAX_TARGETS) throw codedError('bad_request', `At most ${BATCH_MAX_TARGETS} targets per batch.`);
    if (unique.some((t) => t.environmentId)) await ensureLocalId();

    const steps = action === 'settle_archive' ? ['settle', 'archive'] : [action];
    const succeeded = [];
    const failed = [];
    let authError = null;
    let next = 0;
    async function worker() {
      while (!authError && next < unique.length) {
        const target = unique[next++];
        try {
          for (const step of steps) {
            await callTool('t3_thread_organize', { action: step, threadId: target.threadId, ...envArgs(target.environmentId) });
          }
          succeeded.push({ environmentId: target.environmentId, threadId: target.threadId });
        } catch (error) {
          if (error?.code === 'needs_auth') {
            authError = error;
            return;
          }
          failed.push({ environmentId: target.environmentId, threadId: target.threadId, error: error?.message || String(error) });
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, unique.length) }, worker));
    if (authError) throw authError;

    const refreshed = new Set();
    for (const target of succeeded) {
      const id = target.environmentId || localEnvironmentId;
      if (refreshed.has(id)) continue;
      refreshed.add(id);
      refreshEnvironment(id);
    }
    return { ok: failed.length === 0, action, succeeded, failed };
  }

  return {
    resolveOrigin,
    beginAuth,
    completeAuth,
    disconnect,
    getStatus,
    callTool,
    start,
    stop,
    wake,
    syncNow,
    refreshEnvironment,
    getEnvironments,
    readThread,
    threadAction,
    threadBatchAction,
  };
}
