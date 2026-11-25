// A mock of T3 Code's MCP OAuth endpoints and /mcp, for hermetic tests.
//
//   const mock = createMockT3Mcp(options);   // mount: if (mock.handleRequest(req, res)) return;
//   const mock = await startMockT3Mcp(options); // own server on 127.0.0.1:0 → mock.origin, mock.close()
//
// Mirrors the real server where tests depend on it: Origin header → 403 (checked
// before auth), missing/invalid bearer → 401 invalid_mcp_credential, missing
// session header → 400 empty, unknown session → 404 empty, register → 201, token
// errors → 400 {error, error_description}, issuer derived from the Host header,
// one-time 60 s authorization codes, PKCE S256.

import crypto from 'node:crypto';
import http from 'node:http';

const PROTOCOL_VERSION = '2025-06-18';
const FIXED_TIME = '2026-01-01T00:00:00.000Z';
const SCOPE = 'orchestration:read orchestration:operate';

function fixedTime(minutes) {
  return new Date(Date.parse(FIXED_TIME) + minutes * 60000).toISOString();
}

export function makeThreadRow(overrides = {}) {
  return {
    threadId: 'thread-x',
    projectId: 'project-a',
    title: 'A thread',
    link: null,
    createdBy: 'user',
    creationSource: 'app',
    status: 'idle',
    latestRunId: null,
    providerInstanceId: 'provider-a',
    model: 'model-a',
    runtimeMode: 'auto',
    interactionMode: 'default',
    linkedPullRequest: null,
    pullRequests: [],
    pullRequestCount: 0,
    openPullRequestCount: 0,
    settled: false,
    settledAt: null,
    snoozed: false,
    snoozedUntil: null,
    pinned: false,
    blockedOnThreadWait: false,
    pendingBackgroundTasks: [],
    parentThreadId: null,
    relationshipToParent: null,
    itemCount: 2,
    createdAt: FIXED_TIME,
    updatedAt: FIXED_TIME,
    archivedAt: null,
    unread: false,
    ...overrides,
  };
}

export function defaultMockData() {
  return {
    localEnvironmentId: 'env-local-1',
    environments: {
      'env-local-1': {
        label: 'mock-local',
        platform: { os: 'darwin', arch: 'arm64', machine: 'laptop' },
        projects: [
          { id: 'project-a', title: 'Project A', workspaceRoot: '/work/project-a', archivedAt: null, deletedAt: null },
          { id: 'project-old', title: 'Old project', workspaceRoot: '/work/old', archivedAt: FIXED_TIME, deletedAt: null },
        ],
        threads: [
          makeThreadRow({ threadId: 'thread-a', title: 'Thread A', updatedAt: fixedTime(3), status: 'running' }),
          makeThreadRow({
            threadId: 'thread-b',
            title: 'Thread B',
            updatedAt: fixedTime(2),
            parentThreadId: 'thread-a',
            relationshipToParent: 'subagent',
          }),
          makeThreadRow({ threadId: 'thread-c', title: 'Thread C (settled)', updatedAt: fixedTime(1), settled: true, settledAt: fixedTime(1) }),
        ],
      },
      'env-remote-1': {
        label: 'mock-remote',
        platform: { os: 'linux', arch: 'x64', machine: 'server' },
        projects: [{ id: 'project-r', title: 'Remote project', workspaceRoot: '/srv/project-r', archivedAt: null, deletedAt: null }],
        threads: [
          makeThreadRow({
            threadId: 'thread-r1',
            projectId: 'project-r',
            title: 'Remote thread',
            updatedAt: fixedTime(4),
            delegatedFrom: { environmentId: 'env-local-1', threadId: 'thread-a', title: 'Thread A' },
          }),
        ],
      },
    },
    links: [
      { environmentId: 'env-remote-1', label: 'mock-remote', status: 'reachable', access: 'full-access', expiresAt: '2027-01-01T00:00:00.000Z', lastError: null },
    ],
  };
}

function toolFailure(message, code = 'invalid_request') {
  const error = new Error(message);
  error.toolFailure = { code, message };
  return error;
}

export function createMockT3Mcp(options = {}) {
  const config = {
    autoApprove: options.autoApprove !== false,
    tokenTtlSec: options.tokenTtlSec ?? 30 * 24 * 3600,
    sse: Boolean(options.sse),
    ssePing: Boolean(options.ssePing),
    textOnly: Boolean(options.textOnly),
    latencyMs: options.latencyMs ?? 0,
  };
  const initialData = options.data || defaultMockData();
  const state = {};
  const calls = []; // { name, args, environmentId }
  const requests = []; // { method, path, headers }

  function reset({ auth = false } = {}) {
    const data = structuredClone(initialData);
    state.data = data;
    state.config = config;
    state.initializeCount = 0;
    state.pingReplies = [];
    state.sessions = state.sessions && !auth ? state.sessions : new Set();
    state.codes = auth || !state.codes ? new Map() : state.codes;
    state.tokens = auth || !state.tokens ? new Map() : state.tokens;
    state.registrations = auth || !state.registrations ? [] : state.registrations;
    state.toolOverrides = { ...(options.tools || {}) };
    calls.length = 0;
    requests.length = 0;
  }
  reset({ auth: true });

  const envOf = (args) => {
    const id = args.environmentId ?? state.data.localEnvironmentId;
    const env = state.data.environments[id];
    if (!env) throw toolFailure(`Environment ${id} is not linked.`, 'target_required');
    return { id, env };
  };
  const findThread = (args) => {
    const { env } = envOf(args);
    const thread = env.threads.find((row) => row.threadId === args.threadId);
    if (!thread) throw toolFailure('Thread not found.', 'thread_not_found');
    return thread;
  };
  const page = (rows, args) => {
    const cursor = Number.isInteger(args.cursor) ? args.cursor : 0;
    const limit = Math.min(Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 50, 100);
    const slice = rows.slice(cursor, cursor + limit);
    return { slice, nextCursor: cursor + limit < rows.length ? cursor + limit : null, total: rows.length };
  };
  let clock = 0;
  const touch = (thread) => {
    clock += 1;
    thread.updatedAt = new Date(Date.parse('2026-06-01T00:00:00.000Z') + clock * 1000).toISOString();
  };

  const defaultTools = {
    t3_environment_read(args) {
      const { id, env } = envOf(args);
      return { environmentId: id, label: env.label, serverVersion: '0.0.0-mock', platform: env.platform, preferences: {} };
    },
    t3_environment_links() {
      return { environmentId: state.data.localEnvironmentId, links: structuredClone(state.data.links), notListed: '' };
    },
    t3_project_list(args) {
      const { env } = envOf(args);
      const { slice, nextCursor } = page(env.projects, args);
      return { projects: structuredClone(slice), ...(nextCursor === null ? {} : { nextCursor }) };
    },
    t3_thread_list(args) {
      const { env } = envOf(args);
      let rows = env.threads.filter((row) => !row.archivedAt);
      if (typeof args.settled === 'boolean') rows = rows.filter((row) => Boolean(row.settled) === args.settled);
      if (args.includeSubagents === false) rows = rows.filter((row) => !row.parentThreadId);
      rows = [...rows].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
      const { slice, nextCursor, total } = page(rows, args);
      return { projectId: null, currentThreadId: null, threads: structuredClone(slice), nextCursor, total };
    },
    t3_thread_read(args) {
      const thread = findThread(args);
      const firstItem = { position: 0, itemId: 'item-1', createdBy: 'user', type: 'user_message', status: 'completed', text: 'Hello', updatedAt: thread.createdAt };
      if (thread.senderThreadId) firstItem.senderThreadId = thread.senderThreadId;
      const items = [
        firstItem,
        { position: 1, itemId: 'item-2', createdBy: 'agent', type: 'assistant_message', status: 'completed', text: 'Hi there', updatedAt: thread.updatedAt },
      ];
      const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : items.length;
      const sliced = args.afterPosition === -1 ? items.slice(0, limit) : items.slice(-limit);
      return { thread: structuredClone(thread), recentRuns: [], items: sliced, nextPosition: 2, hasMore: false, earlierPosition: null };
    },
    t3_thread_organize(args) {
      const thread = findThread(args);
      switch (args.action) {
        case 'pin': thread.pinned = true; break;
        case 'unpin': thread.pinned = false; break;
        case 'settle': thread.settled = true; thread.settledAt = FIXED_TIME; break;
        case 'unsettle': thread.settled = false; thread.settledAt = null; break;
        case 'archive': thread.archivedAt = FIXED_TIME; break;
        case 'unarchive': thread.archivedAt = null; break;
        case 'snooze':
          if (!args.snoozedUntil) throw toolFailure('snooze needs snoozedUntil.');
          thread.snoozed = true; thread.snoozedUntil = args.snoozedUntil; break;
        case 'unsnooze': thread.snoozed = false; thread.snoozedUntil = null; break;
        case 'mark_unread': thread.unread = true; break;
        default: throw toolFailure(`Unknown action ${args.action}.`);
      }
      touch(thread);
      return { threadId: thread.threadId, action: args.action, ok: true };
    },
    t3_thread_update(args) {
      const thread = findThread(args);
      if (args.action === 'rename') {
        if (!args.title) throw toolFailure('rename needs a title.');
        thread.title = args.title;
      } else if (args.action === 'regenerate_title') {
        thread.title = `Regenerated: ${thread.title}`;
      } else {
        throw toolFailure(`Unknown action ${args.action}.`);
      }
      touch(thread);
      return { threadId: thread.threadId, title: thread.title };
    },
    t3_thread_send(args) {
      const thread = findThread(args);
      if (!args.message) throw toolFailure('message is required.');
      thread.status = 'running';
      thread.itemCount += 1;
      touch(thread);
      return { threadId: thread.threadId, accepted: true, mode: args.mode ?? 'auto' };
    },
    t3_thread_interrupt(args) {
      const thread = findThread(args);
      thread.status = 'interrupted';
      touch(thread);
      return { threadId: thread.threadId, interrupted: true };
    },
  };

  // ---- helpers for tests ----------------------------------------------------------
  function issueToken({ ttlSec = config.tokenTtlSec } = {}) {
    const value = `mock-token-${crypto.randomBytes(16).toString('hex')}`;
    state.tokens.set(value, { expiresAtMs: Date.now() + ttlSec * 1000 });
    return { accessToken: value, expiresAt: new Date(Date.now() + ttlSec * 1000).toISOString() };
  }
  function revokeTokens() {
    state.tokens.clear();
  }
  function expireSessions() {
    state.sessions.clear();
  }
  function setSse(on, { ping = config.ssePing } = {}) {
    config.sse = Boolean(on);
    config.ssePing = Boolean(ping);
  }
  function setTool(name, handler) {
    if (handler) state.toolOverrides[name] = handler;
    else delete state.toolOverrides[name];
  }
  function environment(id = state.data.localEnvironmentId) {
    return state.data.environments[id];
  }
  function thread(envId, threadId) {
    return environment(envId)?.threads.find((row) => row.threadId === threadId);
  }

  // ---- HTTP -----------------------------------------------------------------------
  const send = (res, status, body, headers = {}) => {
    if (body === undefined) {
      res.writeHead(status, { 'cache-control': 'no-store', ...headers });
      res.end();
      return;
    }
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json',
      'cache-control': 'no-store',
      ...headers,
    });
    res.end(text);
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
  const issuerOf = (req) => `http://${req.headers.host}`;
  const validRedirect = (value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    } catch {
      return false;
    }
  };
  const redirectMatches = (registered, presented) => {
    try {
      const a = new URL(registered);
      const b = new URL(presented);
      return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
    } catch {
      return false;
    }
  };

  function discovery(req) {
    const issuer = issuerOf(req);
    return {
      issuer,
      authorization_endpoint: `${issuer}/oauth/mcp/authorize`,
      token_endpoint: `${issuer}/oauth/mcp/token`,
      registration_endpoint: `${issuer}/oauth/mcp/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: SCOPE.split(' '),
      authorization_response_iss_parameter_supported: true,
    };
  }

  async function register(req, res) {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return send(res, 400, { error: 'invalid_client_metadata', error_description: 'Invalid client metadata.' });
    }
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (uris.length === 0 || !uris.every(validRedirect)) {
      return send(res, 400, { error: 'invalid_redirect_uri', error_description: 'Redirect URIs must be http on loopback.' });
    }
    const clientId = `mock-client-${crypto.randomBytes(8).toString('hex')}`;
    const client = { clientId, name: body.client_name || 'MCP client', redirectUris: uris };
    state.registrations.push(client);
    return send(res, 201, {
      client_id: clientId,
      client_name: client.name,
      redirect_uris: uris,
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  }

  function validateAuthorize(req, params) {
    const client = state.registrations.find((entry) => entry.clientId === params.get('client_id'));
    if (!client) return { page: 'This sign-in link names an unknown app.' };
    const redirectUri = params.get('redirect_uri');
    if (!redirectUri || !client.redirectUris.some((uri) => redirectMatches(uri, redirectUri))) {
      return { page: 'This sign-in link sends you to an address the app did not register.' };
    }
    const fail = (error, description) => ({ redirect: withParams(redirectUri, { error, error_description: description, state: params.get('state'), iss: issuerOf(req) }) });
    if (params.get('response_type') !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported.');
    const challenge = params.get('code_challenge');
    if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge || '')) return fail('invalid_request', 'PKCE S256 is required.');
    const resource = params.get('resource');
    if (resource && resource.replace(/\/+$/, '') !== `${issuerOf(req)}/mcp`) return fail('invalid_target', 'Wrong resource.');
    return { client, redirectUri, challenge, state: params.get('state') };
  }

  function withParams(base, params) {
    const url = new URL(base);
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) url.searchParams.set(key, value);
    return url.toString();
  }

  function approve(req, res, params) {
    const checked = validateAuthorize(req, params);
    if (checked.page) return send(res, 400, `<!doctype html><p>${checked.page}</p>`);
    if (checked.redirect) return send(res, 302, undefined, { location: checked.redirect });
    const code = crypto.randomBytes(32).toString('base64url');
    state.codes.set(code, {
      clientId: checked.client.clientId,
      redirectUri: checked.redirectUri,
      challenge: checked.challenge,
      resource: `${issuerOf(req)}/mcp`,
      expiresAtMs: Date.now() + 60000,
    });
    return send(res, 302, undefined, { location: withParams(checked.redirectUri, { code, state: checked.state, iss: issuerOf(req) }) });
  }

  function authorize(req, res, url) {
    if (config.autoApprove) return approve(req, res, url.searchParams);
    const checked = validateAuthorize(req, url.searchParams);
    if (checked.page) return send(res, 400, `<!doctype html><p>${checked.page}</p>`);
    if (checked.redirect) return send(res, 302, undefined, { location: checked.redirect });
    const approveHref = `/oauth/mcp/mock-approve${url.search}`;
    const denyHref = `/oauth/mcp/mock-deny${url.search}`;
    return send(res, 200, `<!doctype html><title>Mock T3 approval</title><h1>Approve ${checked.client.name}?</h1><a id="approve" href="${approveHref}">Approve</a> <a id="deny" href="${denyHref}">Deny</a>`);
  }

  function deny(req, res, url) {
    const checked = validateAuthorize(req, url.searchParams);
    if (checked.page) return send(res, 400, `<!doctype html><p>${checked.page}</p>`);
    return send(res, 302, undefined, { location: withParams(checked.redirectUri, { error: 'access_denied', state: checked.state, iss: issuerOf(req) }) });
  }

  async function tokenEndpoint(req, res) {
    const form = new URLSearchParams(await readBody(req));
    const fail = (error, description) => send(res, 400, { error, error_description: description });
    if (form.get('grant_type') !== 'authorization_code') return fail('unsupported_grant_type', 'Only authorization_code is supported.');
    const code = form.get('code');
    const verifier = form.get('code_verifier');
    if (!code || !form.get('redirect_uri') || !form.get('client_id') || !verifier) {
      return fail('invalid_request', 'code, redirect_uri, client_id and code_verifier are required.');
    }
    const pending = state.codes.get(code);
    state.codes.delete(code); // one-time
    const resource = form.get('resource');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    if (
      !pending
      || pending.expiresAtMs <= Date.now()
      || pending.clientId !== form.get('client_id')
      || pending.redirectUri !== form.get('redirect_uri')
      || (resource && resource.replace(/\/+$/, '') !== pending.resource)
      || challenge !== pending.challenge
    ) {
      return fail('invalid_grant', 'The authorization code is invalid or expired.');
    }
    const issued = issueToken();
    return send(res, 200, { access_token: issued.accessToken, token_type: 'Bearer', expires_in: config.tokenTtlSec, scope: SCOPE });
  }

  function rpcResult(res, id, result, sessionId) {
    const headers = sessionId ? { 'mcp-session-id': sessionId } : {};
    const message = { jsonrpc: '2.0', id, result };
    if (config.sse) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', ...headers });
      if (config.ssePing) res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: `ping-${id}`, method: 'ping' })}\n\n`);
      res.write(': keep-alive comment\n\n');
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info' } })}\n\n`);
      res.end(`event: message\nid: 1\ndata: ${JSON.stringify(message)}\n\n`);
      return;
    }
    send(res, 200, message, headers);
  }

  function rpcError(res, id, code, message) {
    send(res, 200, { jsonrpc: '2.0', id, error: { code, message } });
  }

  async function mcp(req, res) {
    if (req.headers.origin !== undefined) return send(res, 403);
    const auth = req.headers.authorization || '';
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    const tokenEntry = bearer ? state.tokens.get(bearer) : undefined;
    if (!tokenEntry || tokenEntry.expiresAtMs <= Date.now()) {
      return send(res, 401, { error: 'invalid_mcp_credential', message: 'A valid T3 Code MCP credential is required.' }, {
        'www-authenticate': `Bearer resource_metadata="${issuerOf(req)}/.well-known/oauth-protected-resource/mcp"${bearer ? ', error="invalid_token"' : ''}`,
      });
    }
    if (req.method === 'DELETE') {
      state.sessions.delete(req.headers['mcp-session-id']);
      return send(res, 202);
    }
    if (req.method !== 'POST') return send(res, 405);
    let message;
    try {
      message = JSON.parse(await readBody(req));
    } catch {
      return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    if (config.latencyMs) await new Promise((resolve) => setTimeout(resolve, config.latencyMs));
    if (message.method === 'initialize') {
      const sessionId = `mock-session-${crypto.randomBytes(8).toString('hex')}`;
      state.sessions.add(sessionId);
      state.initializeCount += 1;
      return send(res, 200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'mock-t3', version: '0.0.0' } },
      }, { 'mcp-session-id': sessionId });
    }
    const sessionId = req.headers['mcp-session-id'];
    if (sessionId === undefined) return send(res, 400);
    if (!state.sessions.has(sessionId)) return send(res, 404);
    if (message.method === undefined && message.id !== undefined) {
      state.pingReplies.push(message);
      return send(res, 202);
    }
    if (message.id === undefined) return send(res, 202); // notification
    if (message.method === 'ping') return rpcResult(res, message.id, {});
    if (message.method === 'tools/list') {
      const names = new Set([...Object.keys(defaultTools), ...Object.keys(state.toolOverrides)]);
      return rpcResult(res, message.id, { tools: [...names].map((name) => ({ name, inputSchema: { type: 'object' } })) });
    }
    if (message.method !== 'tools/call') return rpcError(res, message.id, -32601, 'Method not found');
    const name = message.params?.name;
    const args = message.params?.arguments ?? {};
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return rpcError(res, message.id, -32602, 'Invalid params');
    const handler = state.toolOverrides[name] || defaultTools[name];
    if (!handler) return rpcError(res, message.id, -32602, `Unknown tool: ${name}`);
    calls.push({ name, args: structuredClone(args), environmentId: args.environmentId });
    try {
      const value = await handler(args, { state, calls });
      const result = config.textOnly
        ? { isError: false, content: [{ type: 'text', text: JSON.stringify(value) }] }
        : { isError: false, structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] };
      return rpcResult(res, message.id, result);
    } catch (error) {
      if (error?.rpcError) return rpcError(res, message.id, error.rpcError.code, error.rpcError.message);
      const text = error?.toolFailure ? error.toolFailure.message : String(error?.message || error);
      return rpcResult(res, message.id, { isError: true, content: [{ type: 'text', text }] });
    }
  }

  const ROUTES = new Set([
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
    '/oauth/mcp/register',
    '/oauth/mcp/authorize',
    '/oauth/mcp/mock-approve',
    '/oauth/mcp/mock-deny',
    '/oauth/mcp/token',
    '/mcp',
  ]);

  /** Synchronously decides by path; returns true if it took the request. */
  function handleRequest(req, res) {
    const url = new URL(req.url, 'http://mock.invalid');
    if (!ROUTES.has(url.pathname)) return false;
    requests.push({ method: req.method, path: url.pathname, headers: { ...req.headers } });
    const run = async () => {
      switch (url.pathname) {
        case '/.well-known/oauth-authorization-server':
          return send(res, 200, discovery(req));
        case '/.well-known/oauth-protected-resource':
        case '/.well-known/oauth-protected-resource/mcp':
          return send(res, 200, {
            resource: `${issuerOf(req)}/mcp`,
            authorization_servers: [issuerOf(req)],
            scopes_supported: SCOPE.split(' '),
            bearer_methods_supported: ['header'],
            resource_name: 'T3 Code',
          });
        case '/oauth/mcp/register':
          return req.method === 'POST' ? register(req, res) : send(res, 405);
        case '/oauth/mcp/authorize':
          return authorize(req, res, url);
        case '/oauth/mcp/mock-approve':
          return approve(req, res, url.searchParams);
        case '/oauth/mcp/mock-deny':
          return deny(req, res, url);
        case '/oauth/mcp/token':
          return req.method === 'POST' ? tokenEndpoint(req, res) : send(res, 405);
        case '/mcp':
          return mcp(req, res);
        default:
          return send(res, 404);
      }
    };
    run().catch((error) => {
      if (!res.headersSent) send(res, 500, { error: 'mock_failure', message: String(error?.message || error) });
      else res.end();
    });
    return true;
  }

  return {
    handleRequest,
    state,
    calls,
    requests,
    reset,
    issueToken,
    revokeTokens,
    expireSessions,
    setSse,
    setTool,
    environment,
    thread,
    toolFailure,
    defaultTools,
  };
}

export async function startMockT3Mcp(options = {}) {
  const mock = createMockT3Mcp(options);
  const server = http.createServer((req, res) => {
    if (!mock.handleRequest(req, res)) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    ...mock,
    origin: `http://127.0.0.1:${port}`,
    server,
    close() {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
