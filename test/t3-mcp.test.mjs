import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';

import { createT3Mcp, unwrapToolResult } from '../lib/t3-mcp.mjs';
import { makeThreadRow, startMockT3Mcp } from './helpers/mock-t3-mcp.mjs';

const REDIRECT_URI = 'http://127.0.0.1:4173/oauth/callback';

async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 5, message = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let tmpRoot;
let mock;
const clients = [];

before(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 't3-mcp-test-'));
  mock = await startMockT3Mcp();
});

after(async () => {
  await mock.close();
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

afterEach(() => {
  while (clients.length) clients.pop().stop();
  mock.reset({ auth: true });
  mock.setSse(false, { ping: false });
  mock.state.config.textOnly = false;
});

function captureLogger() {
  const lines = [];
  const push = (...args) => lines.push(args.map(String).join(' '));
  return { lines, logger: { info: push, warn: push, error: push } };
}

async function newClient(opts = {}) {
  const dir = await fsp.mkdtemp(path.join(tmpRoot, 'c-'));
  const tokenFile = path.join(dir, 'data', 't3-mcp-token.json');
  const envEvents = [];
  const statusEvents = [];
  const log = captureLogger();
  let token = null;
  if (opts.withToken !== false) {
    const issued = mock.issueToken();
    token = issued.accessToken;
    await fsp.mkdir(path.dirname(tokenFile), { recursive: true });
    await fsp.writeFile(tokenFile, JSON.stringify({
      origin: mock.origin,
      accessToken: issued.accessToken,
      tokenType: 'Bearer',
      scope: 'orchestration:read orchestration:operate',
      obtainedAt: new Date().toISOString(),
      expiresAt: opts.expiresAt ?? issued.expiresAt,
      clientId: 'mock-client-preissued',
      redirectUri: REDIRECT_URI,
    }), { mode: 0o600 });
  }
  const state = { clientCount: opts.clientCount ?? 0, pushActive: opts.pushActive ?? false };
  const client = createT3Mcp({
    tokenFile,
    getRedirectUri: () => REDIRECT_URI,
    origin: mock.origin,
    getClientCount: () => state.clientCount,
    isLocalPushActive: () => state.pushActive,
    onEnvironments: (environments, meta) => envEvents.push({ environments, meta }),
    onStatus: (status) => statusEvents.push(status),
    intervals: { linksMs: 60000, localFastMs: 60000, localFullMs: 60000, remoteFastMs: 60000, remoteFullMs: 60000, ...(opts.intervals || {}) },
    logger: log.logger,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  clients.push(client);
  return { client, tokenFile, envEvents, statusEvents, log, state, get token() { return token; } };
}

async function runOAuth(client, { returnTo = '/graph' } = {}) {
  const { authorizeUrl } = await client.beginAuth({ returnTo });
  const response = await fetch(authorizeUrl, { redirect: 'manual' });
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get('location'));
  return { authorizeUrl: new URL(authorizeUrl), location, params: Object.fromEntries(location.searchParams) };
}

describe('OAuth', () => {
  test('full PKCE flow writes a 0600 token file and keeps the token out of status', async () => {
    const ctx = await newClient({ withToken: false, clientCount: 1 });
    assert.equal(ctx.client.getStatus().state, 'unauthenticated');
    await assert.rejects(ctx.client.callTool('t3_environment_read', {}), { code: 'needs_auth' });

    const { authorizeUrl, location, params } = await runOAuth(ctx.client);
    const q = authorizeUrl.searchParams;
    assert.equal(q.get('response_type'), 'code');
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.equal(q.get('redirect_uri'), REDIRECT_URI);
    assert.equal(q.get('resource'), `${mock.origin}/mcp`);
    assert.match(q.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
    assert.equal(`${location.origin}${location.pathname}`, REDIRECT_URI);
    assert.equal(params.iss, mock.origin);

    const done = await ctx.client.completeAuth({ code: params.code, state: params.state, iss: params.iss });
    assert.deepEqual(done, { ok: true, returnTo: '/graph' });

    const stat = fs.statSync(ctx.tokenFile);
    assert.equal(stat.mode & 0o777, 0o600);
    const saved = JSON.parse(fs.readFileSync(ctx.tokenFile, 'utf8'));
    assert.equal(saved.origin, mock.origin);
    assert.equal(saved.tokenType, 'Bearer');
    assert.equal(saved.redirectUri, REDIRECT_URI);
    assert.ok(saved.accessToken.startsWith('mock-token-'));
    assert.ok(saved.clientId.startsWith('mock-client-'));
    assert.ok(Date.parse(saved.expiresAt) > Date.now());

    const status = ctx.client.getStatus();
    assert.equal(status.state, 'connected');
    assert.equal(status.expiresAt, saved.expiresAt);
    // completeAuth kicks a sync
    await waitFor(() => ctx.envEvents.length > 0, { message: 'sync after auth' });
    const everything = JSON.stringify({ status: ctx.client.getStatus(), statusEvents: ctx.statusEvents, envEvents: ctx.envEvents, log: ctx.log.lines });
    assert.ok(!everything.includes(saved.accessToken), 'token leaked into status, callbacks or logs');

    // The code is one-time: replaying the same state fails.
    await assert.rejects(ctx.client.completeAuth({ code: params.code, state: params.state, iss: params.iss }), { code: 'bad_request' });

    // A second sign-in reuses the cached client registration.
    const before = mock.state.registrations.length;
    await ctx.client.beginAuth({ returnTo: '/' });
    assert.equal(mock.state.registrations.length, before);
  });

  test('state mismatch is rejected', async () => {
    const ctx = await newClient({ withToken: false });
    const { params } = await runOAuth(ctx.client);
    await assert.rejects(ctx.client.completeAuth({ code: params.code, state: 'not-the-state', iss: params.iss }), { code: 'bad_request' });
    assert.equal(fs.existsSync(ctx.tokenFile), false);
  });

  test('issuer mismatch and denied sign-in are rejected', async () => {
    const ctx = await newClient({ withToken: false });
    const first = await runOAuth(ctx.client);
    await assert.rejects(
      ctx.client.completeAuth({ code: first.params.code, state: first.params.state, iss: 'http://127.0.0.1:1' }),
      { code: 'bad_request' },
    );
    const second = await runOAuth(ctx.client);
    await assert.rejects(
      ctx.client.completeAuth({ error: 'access_denied', state: second.params.state, iss: second.params.iss }),
      (error) => error.code === 'bad_request' && /access_denied/.test(error.message),
    );
    assert.equal(fs.existsSync(ctx.tokenFile), false);
  });

  test('unsafe returnTo collapses to /', async () => {
    const ctx = await newClient({ withToken: false });
    const { params } = await runOAuth(ctx.client, { returnTo: '//evil.example/x' });
    const done = await ctx.client.completeAuth({ code: params.code, state: params.state, iss: params.iss });
    assert.equal(done.returnTo, '/');
  });

  test('disconnect deletes the token file', async () => {
    const ctx = await newClient();
    assert.equal(ctx.client.getStatus().state, 'connected');
    await ctx.client.disconnect();
    assert.equal(fs.existsSync(ctx.tokenFile), false);
    assert.equal(ctx.client.getStatus().state, 'unauthenticated');
    await assert.rejects(ctx.client.callTool('t3_environment_read', {}), { code: 'needs_auth' });
  });

  test('an expired token reports needsAuth and makes no requests', async () => {
    const ctx = await newClient({ expiresAt: new Date(Date.now() - 1000).toISOString(), clientCount: 1 });
    assert.equal(ctx.client.getStatus().state, 'needsAuth');
    await assert.rejects(ctx.client.callTool('t3_environment_read', {}), { code: 'needs_auth' });
    ctx.client.start();
    await sleep(50);
    assert.equal(mock.requests.length, 0);
  });
});

describe('MCP transport', () => {
  test('JSON and SSE tools/call both unwrap, ping on the stream is answered', async () => {
    const ctx = await newClient();
    const json = await ctx.client.callTool('t3_environment_read', {});
    assert.equal(json.environmentId, 'env-local-1');
    assert.equal(json.platform.machine, 'laptop');

    mock.setSse(true, { ping: true });
    const sse = await ctx.client.callTool('t3_environment_links', {});
    assert.equal(sse.links[0].environmentId, 'env-remote-1');
    await waitFor(() => mock.state.pingReplies.length === 1, { message: 'ping reply' });
    assert.deepEqual(mock.state.pingReplies[0].result, {});

    mock.setSse(false);
    mock.state.config.textOnly = true;
    const text = await ctx.client.callTool('t3_environment_read', {});
    assert.equal(text.label, 'mock-local');
  });

  test('sends the MCP headers, never an Origin header, and shares one handshake', async () => {
    const ctx = await newClient();
    await Promise.all([
      ctx.client.callTool('t3_environment_read', {}),
      ctx.client.callTool('t3_environment_links', {}),
      ctx.client.callTool('t3_project_list', { limit: 10 }),
    ]);
    assert.equal(mock.state.initializeCount, 1);
    const mcpRequests = mock.requests.filter((r) => r.path === '/mcp');
    assert.ok(mcpRequests.length >= 5);
    for (const request of mcpRequests) {
      assert.equal(request.headers.origin, undefined);
      assert.equal(request.headers.authorization, `Bearer ${ctx.token}`);
      assert.equal(request.headers['content-type'], 'application/json');
      assert.equal(request.headers.accept, 'application/json, text/event-stream');
    }
    const toolCalls = mcpRequests.slice(2);
    for (const request of toolCalls) {
      assert.ok(request.headers['mcp-session-id']);
      assert.equal(request.headers['mcp-protocol-version'], '2025-06-18');
    }
  });

  test('404 on an expired session re-initializes once and succeeds', async () => {
    const ctx = await newClient();
    await ctx.client.callTool('t3_environment_read', {});
    assert.equal(mock.state.initializeCount, 1);
    mock.expireSessions();
    const result = await ctx.client.callTool('t3_environment_read', {});
    assert.equal(result.environmentId, 'env-local-1');
    assert.equal(mock.state.initializeCount, 2);
  });

  test('401 throws needs_auth and flips status to needsAuth', async () => {
    const ctx = await newClient();
    await ctx.client.callTool('t3_environment_read', {});
    mock.revokeTokens();
    await assert.rejects(ctx.client.callTool('t3_environment_read', {}), { code: 'needs_auth' });
    assert.equal(ctx.client.getStatus().state, 'needsAuth');
    assert.equal(ctx.statusEvents.at(-1).state, 'needsAuth');
    const count = mock.requests.length;
    await assert.rejects(ctx.client.callTool('t3_environment_read', {}), { code: 'needs_auth' });
    assert.equal(mock.requests.length, count, 'no request is sent after a 401');
  });

  test('tool errors and JSON-RPC errors become tool_error', async () => {
    const ctx = await newClient();
    await assert.rejects(ctx.client.callTool('t3_thread_read', { threadId: 'thread-missing' }), (error) => {
      assert.equal(error.code, 'tool_error');
      assert.equal(error.message, 'Thread not found.');
      return true;
    });
    await assert.rejects(ctx.client.callTool('t3_no_such_tool', {}), { code: 'tool_error' });
    assert.throws(
      () => unwrapToolResult({ isError: true, content: [{ type: 'text', text: JSON.stringify({ _tag: 'OrchestratorMcpFailure', code: 'thread_not_found', message: 'Nope.' }) }] }),
      (error) => error.code === 'tool_error' && error.message === 'Nope.' && error.toolCode === 'thread_not_found',
    );
    assert.deepEqual(unwrapToolResult({ isError: false, content: [] }), {});
  });

  test('a slow answer times out with code timeout', async () => {
    const ctx = await newClient();
    mock.setTool('t3_environment_read', () => sleep(300).then(() => ({ environmentId: 'env-local-1' })));
    await assert.rejects(ctx.client.callTool('t3_environment_read', {}, { timeoutMs: 50 }), { code: 'timeout' });
  });

  test('an unreachable origin is an http_error', async () => {
    const dir = await fsp.mkdtemp(path.join(tmpRoot, 'c-'));
    const tokenFile = path.join(dir, 'token.json');
    await fsp.writeFile(tokenFile, JSON.stringify({ origin: 'http://127.0.0.1:1', accessToken: 'mock-token-x', expiresAt: null }), { mode: 0o600 });
    const client = createT3Mcp({ tokenFile, getRedirectUri: () => REDIRECT_URI, origin: 'http://127.0.0.1:1', logger: captureLogger().logger });
    clients.push(client);
    await assert.rejects(client.callTool('t3_environment_read', {}), { code: 'http_error' });
  });
});

describe('thread API', () => {
  test('readThread passes environmentId only for the remote', async () => {
    const ctx = await newClient();
    const local = await ctx.client.readThread({ threadId: 'thread-a', limit: 1 });
    assert.equal(local.thread.threadId, 'thread-a');
    assert.equal(local.items.length, 1);
    assert.deepEqual(mock.calls.at(-1), { name: 't3_thread_read', args: { threadId: 'thread-a', limit: 1 }, environmentId: undefined });

    const localById = await ctx.client.readThread({ environmentId: 'env-local-1', threadId: 'thread-a' });
    assert.equal(localById.thread.threadId, 'thread-a');
    assert.equal(mock.calls.at(-1).environmentId, undefined);

    const remote = await ctx.client.readThread({ environmentId: 'env-remote-1', threadId: 'thread-r1' });
    assert.equal(remote.thread.threadId, 'thread-r1');
    assert.equal(mock.calls.at(-1).environmentId, 'env-remote-1');
  });

  test('all 12 actions map to the right tools and arguments', async () => {
    const ctx = await newClient();
    const until = '2026-12-01T09:00:00.000Z';
    const cases = [
      ['settle', {}, 't3_thread_organize', { action: 'settle', threadId: 'thread-a' }],
      ['unsettle', {}, 't3_thread_organize', { action: 'unsettle', threadId: 'thread-a' }],
      ['pin', {}, 't3_thread_organize', { action: 'pin', threadId: 'thread-a' }],
      ['unpin', {}, 't3_thread_organize', { action: 'unpin', threadId: 'thread-a' }],
      ['archive', {}, 't3_thread_organize', { action: 'archive', threadId: 'thread-a' }],
      ['snooze', { snoozedUntil: until }, 't3_thread_organize', { action: 'snooze', threadId: 'thread-a', snoozedUntil: until }],
      ['unsnooze', {}, 't3_thread_organize', { action: 'unsnooze', threadId: 'thread-a' }],
      ['mark_unread', {}, 't3_thread_organize', { action: 'mark_unread', threadId: 'thread-a' }],
      ['rename', { title: 'New name' }, 't3_thread_update', { action: 'rename', threadId: 'thread-a', title: 'New name' }],
      ['regenerate_title', {}, 't3_thread_update', { action: 'regenerate_title', threadId: 'thread-a' }],
      ['interrupt', {}, 't3_thread_interrupt', { threadId: 'thread-a' }],
      ['send', { text: 'Carry on' }, 't3_thread_send', { threadId: 'thread-a', message: 'Carry on', mode: 'auto' }],
    ];
    assert.equal(cases.length, 12);
    for (const [action, payload, tool, args] of cases) {
      const out = await ctx.client.threadAction({ action, threadId: 'thread-a', payload });
      assert.equal(out.tool, tool, action);
      assert.deepEqual(out.args, args, action);
      const last = mock.calls.filter((c) => c.name === tool).at(-1);
      assert.deepEqual(last.args, args, action);
    }
    const steer = await ctx.client.threadAction({ action: 'send', threadId: 'thread-a', payload: { text: 'Now', mode: 'steer' } });
    assert.equal(steer.args.mode, 'steer');
    // the mock really mutated
    assert.equal(mock.thread('env-local-1', 'thread-a').title, 'Regenerated: New name');

    const remote = await ctx.client.threadAction({ action: 'pin', environmentId: 'env-remote-1', threadId: 'thread-r1' });
    assert.deepEqual(remote.args, { action: 'pin', threadId: 'thread-r1', environmentId: 'env-remote-1' });
    assert.equal(mock.calls.filter((c) => c.name === 't3_thread_organize').at(-1).environmentId, 'env-remote-1');
    assert.equal(mock.thread('env-remote-1', 'thread-r1').pinned, true);
    const localById = await ctx.client.threadAction({ action: 'unpin', environmentId: 'env-local-1', threadId: 'thread-a' });
    assert.equal(localById.args.environmentId, undefined);
  });

  test('unknown actions and missing payload are bad_request without a call', async () => {
    const ctx = await newClient();
    const before = mock.calls.length;
    const bad = [
      { action: 'explode', threadId: 'thread-a' },
      { action: 'snooze', threadId: 'thread-a', payload: {} },
      { action: 'rename', threadId: 'thread-a', payload: { title: '  ' } },
      { action: 'send', threadId: 'thread-a', payload: { text: '' } },
      { action: 'send', threadId: 'thread-a', payload: { text: 'x', mode: 'loud' } },
      { action: 'pin' },
    ];
    for (const input of bad) await assert.rejects(ctx.client.threadAction(input), { code: 'bad_request' }, JSON.stringify(input));
    assert.equal(mock.calls.length, before);
  });

  test('a successful action refreshes that environment', async () => {
    const ctx = await newClient();
    await ctx.client.syncNow();
    const listsBefore = mock.calls.filter((c) => c.name === 't3_thread_list').length;
    await ctx.client.threadAction({ action: 'rename', threadId: 'thread-b', payload: { title: 'Renamed B' } });
    await waitFor(() => ctx.client.getEnvironments()[0].threads.find((t) => t.threadId === 'thread-b').title === 'Renamed B', { message: 'refresh after action' });
    assert.ok(mock.calls.filter((c) => c.name === 't3_thread_list').length > listsBefore);
    assert.equal(ctx.envEvents.at(-1).meta.reason, 'action');
  });
});

describe('sync and poller', () => {
  test('syncNow maps environments in the frozen shape, local first, even with zero clients', async () => {
    const ctx = await newClient({ clientCount: 0 });
    const { ok, environments } = await ctx.client.syncNow();
    assert.equal(ok, true);
    assert.deepEqual(environments.map((e) => [e.environmentId, e.role, e.status]), [
      ['env-local-1', 'local', 'reachable'],
      ['env-remote-1', 'linked-remote', 'reachable'],
    ]);
    const [local, remote] = environments;
    assert.equal(local.label, 'mock-local');
    assert.equal(local.machine, 'darwin/arm64 laptop');
    assert.equal(remote.machine, '');
    assert.deepEqual(local.projects, [{ id: 'project-a', title: 'Project A', workspaceRoot: '/work/project-a' }]);
    assert.deepEqual(local.threads.map((t) => t.threadId), ['thread-a', 'thread-b', 'thread-c']);
    const b = local.threads[1];
    assert.deepEqual(Object.keys(b).sort(), [
      'createdAt', 'delegatedFrom', 'itemCount', 'model', 'openPullRequestCount', 'parentThreadId', 'pendingBackgroundTasks',
      'pinned', 'projectId', 'provider', 'pullRequestCount', 'relationshipToParent', 'settled', 'snoozed', 'snoozedUntil',
      'status', 'threadId', 'title', 'updatedAt', 'url',
    ]);
    assert.equal(b.url, 't3-thread://v2/env-local-1/thread-b');
    assert.equal(b.provider, 'provider-a');
    assert.equal(b.parentThreadId, 'thread-a');
    assert.equal(b.relationshipToParent, 'subagent');
    assert.equal(b.delegatedFrom, null);
    assert.equal(local.threads[2].settled, true);
    assert.deepEqual(remote.threads[0].delegatedFrom, { environmentId: 'env-local-1', threadId: 'thread-a', title: 'Thread A' });
    assert.equal(remote.threads[0].url, 't3-thread://v2/env-remote-1/thread-r1');
    // remote polls carry environmentId, local ones do not
    for (const call of mock.calls.filter((c) => c.name === 't3_thread_list' || c.name === 't3_project_list')) {
      assert.ok(call.environmentId === undefined || call.environmentId === 'env-remote-1');
    }
    assert.ok(mock.calls.some((c) => c.name === 't3_thread_list' && c.environmentId === 'env-remote-1'));
    const status = ctx.client.getStatus();
    assert.equal(status.localEnvironmentId, 'env-local-1');
    assert.ok(status.lastSyncAt);
    assert.deepEqual(status.environments.map((e) => e.environmentId), ['env-local-1', 'env-remote-1']);
    assert.ok(!JSON.stringify(status).includes(ctx.token));
  });

  test('pagination follows nextCursor across pages', async () => {
    const local = mock.environment('env-local-1');
    for (let i = 0; i < 250; i += 1) {
      local.threads.push(makeThreadRow({ threadId: `thread-p${String(i).padStart(3, '0')}`, updatedAt: `2025-01-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z` }));
    }
    for (let i = 0; i < 120; i += 1) local.projects.push({ id: `project-p${i}`, title: `P${i}`, workspaceRoot: `/work/p${i}`, archivedAt: null, deletedAt: null });
    const ctx = await newClient();
    const { environments } = await ctx.client.syncNow();
    assert.equal(environments[0].threads.length, 253);
    assert.equal(environments[0].projects.length, 121);
    const cursors = mock.calls.filter((c) => c.name === 't3_thread_list' && c.environmentId === undefined).map((c) => c.args.cursor);
    assert.deepEqual(cursors, [undefined, 100, 200]);
    assert.ok(mock.calls.filter((c) => c.name === 't3_thread_list').every((c) => c.args.limit === 100));
  });

  test('a partial page failure keeps the previous data', async () => {
    const local = mock.environment('env-local-1');
    for (let i = 0; i < 150; i += 1) local.threads.push(makeThreadRow({ threadId: `thread-q${i}`, updatedAt: '2025-01-01T00:00:00.000Z' }));
    const ctx = await newClient();
    await ctx.client.syncNow();
    assert.equal(ctx.client.getEnvironments()[0].threads.length, 153);
    mock.setTool('t3_thread_list', (args) => {
      if (!args.environmentId && args.cursor === 100) throw mock.toolFailure('page two broke', 'orchestration_error');
      return mock.defaultTools.t3_thread_list(args);
    });
    mock.thread('env-local-1', 'thread-a').title = 'Changed on page one';
    local.threads.splice(10, 5);
    await ctx.client.syncNow();
    const env = ctx.client.getEnvironments()[0];
    assert.equal(env.threads.length, 153, 'kept previous thread set');
    assert.equal(env.threads.find((x) => x.threadId === 'thread-a').title, 'Thread A', 'no half-applied sweep');
    assert.equal(ctx.client.getStatus().environments[0].lastError, 'page two broke');
    assert.equal(ctx.client.getStatus().state, 'connected');
  });

  test('poller is idle with zero clients and active with one', async () => {
    const ctx = await newClient({ clientCount: 0, intervals: { linksMs: 40, localFastMs: 20, localFullMs: 200, remoteFastMs: 30, remoteFullMs: 200 } });
    ctx.client.start();
    await sleep(150);
    assert.equal(mock.requests.length, 0, 'no HTTP requests while idle');
    assert.equal(ctx.envEvents.length, 0);

    ctx.state.clientCount = 1;
    ctx.client.wake();
    await waitFor(() => ctx.envEvents.length > 0, { message: 'first sweep' });
    assert.deepEqual(ctx.envEvents[0].environments.map((e) => e.environmentId).slice(0, 1), ['env-local-1']);
    await waitFor(() => mock.calls.filter((c) => c.name === 't3_thread_list' && c.args.settled === false && !c.environmentId).length >= 2, { message: 'local fast polls' });
    await waitFor(() => mock.calls.filter((c) => c.name === 't3_thread_list' && c.args.settled === false && c.environmentId === 'env-remote-1').length >= 2, { message: 'remote fast polls' });

    ctx.state.clientCount = 0;
    await sleep(60); // let in-flight polls drain
    const count = mock.requests.length;
    await sleep(150);
    assert.equal(mock.requests.length, count, 'polling stops when the last tab leaves');
  });

  test('local fast poll is skipped while push is active; the full sweep still runs', async () => {
    const ctx = await newClient({ clientCount: 1, pushActive: true, intervals: { linksMs: 10000, localFastMs: 15, localFullMs: 80, remoteFastMs: 15, remoteFullMs: 10000 } });
    ctx.client.start();
    await waitFor(() => mock.calls.filter((c) => c.name === 't3_thread_list' && !c.environmentId && c.args.settled === undefined).length >= 3, { message: 'local full sweeps', timeoutMs: 1500 });
    const localFast = mock.calls.filter((c) => c.name === 't3_thread_list' && !c.environmentId && c.args.settled === false);
    assert.equal(localFast.length, 0);
    assert.ok(mock.calls.filter((c) => c.name === 't3_thread_list' && c.environmentId === 'env-remote-1' && c.args.settled === false).length > 0);
    ctx.state.pushActive = false;
    await waitFor(() => mock.calls.some((c) => c.name === 't3_thread_list' && !c.environmentId && c.args.settled === false), { message: 'local fast poll after push stops' });
  });

  test('a thread leaving the unsettled set triggers a full sweep', async () => {
    const ctx = await newClient({ clientCount: 1, intervals: { linksMs: 10000, localFastMs: 20, localFullMs: 60000, remoteFastMs: 10000, remoteFullMs: 60000 } });
    ctx.client.start();
    await waitFor(() => ctx.client.getEnvironments()[0]?.threads.length === 3, { message: 'initial sweep' });
    await waitFor(() => mock.calls.some((c) => c.name === 't3_thread_list' && !c.environmentId && c.args.settled === false), { message: 'a fast poll' });
    const fullsBefore = mock.calls.filter((c) => c.name === 't3_thread_list' && !c.environmentId && c.args.settled === undefined).length;
    // Settled behind the module's back (e.g. in the T3 app).
    const row = mock.thread('env-local-1', 'thread-b');
    row.settled = true;
    row.settledAt = '2026-01-01T00:10:00.000Z';
    await waitFor(() => ctx.client.getEnvironments()[0].threads.find((t) => t.threadId === 'thread-b').settled === true, { message: 'settled via full sweep' });
    const fullsAfter = mock.calls.filter((c) => c.name === 't3_thread_list' && !c.environmentId && c.args.settled === undefined).length;
    assert.equal(fullsAfter, fullsBefore + 1);
    // Archived: drops out of the full sweep too.
    mock.thread('env-local-1', 'thread-a').archivedAt = '2026-01-01T00:11:00.000Z';
    await waitFor(() => !ctx.client.getEnvironments()[0].threads.some((t) => t.threadId === 'thread-a'), { message: 'archived thread removed' });
    // Stable afterwards: no repeated full sweeps.
    const settledCount = mock.calls.filter((c) => c.name === 't3_thread_list' && !c.environmentId && c.args.settled === undefined).length;
    await sleep(120);
    assert.equal(mock.calls.filter((c) => c.name === 't3_thread_list' && !c.environmentId && c.args.settled === undefined).length, settledCount);
  });

  test('onEnvironments is not called when nothing changed', async () => {
    const ctx = await newClient({ clientCount: 1, intervals: { linksMs: 30, localFastMs: 10, localFullMs: 40, remoteFastMs: 10, remoteFullMs: 40 } });
    ctx.client.start();
    await waitFor(() => ctx.envEvents.length > 0 && ctx.client.getEnvironments().length === 2 && ctx.client.getEnvironments()[1].threads.length === 1, { message: 'initial data' });
    await sleep(60);
    const events = ctx.envEvents.length;
    const statuses = ctx.statusEvents.length;
    const pollsBefore = mock.calls.length;
    await waitFor(() => mock.calls.length > pollsBefore + 10, { message: 'polls kept running' });
    assert.equal(ctx.envEvents.length, events, 'no onEnvironments without a change');
    assert.equal(ctx.statusEvents.length, statuses, 'no onStatus without a change');
    mock.thread('env-remote-1', 'thread-r1').status = 'running';
    await waitFor(() => ctx.envEvents.length > events, { message: 'change emitted' });
    assert.equal(ctx.envEvents.at(-1).environments[1].threads[0].status, 'running');
  });

  test('an environment is emitted only after its first full sweep; unreachable links at once', async () => {
    mock.state.data.links.push({ environmentId: 'env-remote-2', label: 'mock-offline', status: 'unreachable', access: 'full-access', expiresAt: null, lastError: 'offline' });
    mock.state.data.environments['env-remote-2'] = { label: 'mock-offline', platform: {}, projects: [], threads: [] };
    mock.setTool('t3_thread_list', async (args) => {
      if (args.environmentId === 'env-remote-1') await sleep(150);
      return mock.defaultTools.t3_thread_list(args);
    });
    const ctx = await newClient({ clientCount: 1 });
    ctx.client.start();
    await waitFor(() => ctx.envEvents.length > 0, { message: 'first event' });
    for (const event of ctx.envEvents) {
      for (const env of event.environments) {
        if (env.status === 'reachable') assert.ok(env.threads.length > 0, `${env.environmentId} emitted before it loaded`);
      }
    }
    assert.ok(ctx.envEvents[0].environments.some((e) => e.environmentId === 'env-remote-2' && e.status === 'unreachable'));
    assert.ok(!ctx.envEvents[0].environments.some((e) => e.environmentId === 'env-remote-1'));
    await waitFor(() => ctx.client.getEnvironments().some((e) => e.environmentId === 'env-remote-1'), { message: 'remote after its sweep' });
    assert.deepEqual(ctx.client.getEnvironments().map((e) => e.environmentId), ['env-local-1', 'env-remote-1', 'env-remote-2']);
    assert.equal(ctx.client.getStatus().environments.length, 3);
  });

  test('an unreachable link keeps its last threads and is not polled', async () => {
    const ctx = await newClient({ clientCount: 1, intervals: { linksMs: 30, localFastMs: 20, localFullMs: 60000, remoteFastMs: 10, remoteFullMs: 60000 } });
    ctx.client.start();
    await waitFor(() => ctx.client.getEnvironments()[1]?.threads.length === 1, { message: 'remote data' });
    mock.state.data.links[0].status = 'unreachable';
    mock.state.data.links[0].lastError = 'connection refused';
    await waitFor(() => ctx.client.getEnvironments()[1].status === 'unreachable', { message: 'link status' });
    const remoteCalls = () => mock.calls.filter((c) => c.environmentId === 'env-remote-1').length;
    await sleep(30);
    const n = remoteCalls();
    await sleep(100);
    assert.equal(remoteCalls(), n);
    const [, remote] = ctx.client.getEnvironments();
    assert.equal(remote.threads.length, 1);
    const status = ctx.client.getStatus().environments[1];
    assert.equal(status.status, 'unreachable');
    assert.equal(status.lastError, 'connection refused');
    // removed links disappear
    mock.state.data.links.length = 0;
    await waitFor(() => ctx.client.getEnvironments().length === 1, { message: 'link removed' });
  });

  test('a failing remote backs off without flipping the global status or blocking local', async () => {
    const ctx = await newClient({ clientCount: 1, intervals: { linksMs: 10000, localFastMs: 10, localFullMs: 60000, remoteFastMs: 10, remoteFullMs: 60000 } });
    const defaults = mock.defaultTools;
    mock.setTool('t3_thread_list', async (args) => {
      if (args.environmentId === 'env-remote-1') {
        await sleep(20);
        throw mock.toolFailure('remote is down', 'orchestration_error');
      }
      return defaults.t3_thread_list(args);
    });
    ctx.client.start();
    await waitFor(() => ctx.client.getStatus().environments[1]?.lastError === 'remote is down', { message: 'remote error recorded' });
    const remoteBefore = mock.calls.filter((c) => c.environmentId === 'env-remote-1' && c.name === 't3_thread_list').length;
    const localBefore = mock.calls.filter((c) => !c.environmentId && c.name === 't3_thread_list').length;
    await waitFor(() => mock.calls.filter((c) => !c.environmentId && c.name === 't3_thread_list').length >= localBefore + 8, { message: 'local kept polling' });
    const remoteAfter = mock.calls.filter((c) => c.environmentId === 'env-remote-1' && c.name === 't3_thread_list').length;
    // 8 local polls at 10 ms ≈ 80 ms+; with backoff 20, 40, 80 ms… the remote manages far fewer.
    assert.ok(remoteAfter - remoteBefore <= 4, `remote backed off (${remoteAfter - remoteBefore})`);
    assert.equal(ctx.client.getStatus().state, 'connected');
  });

  test('a 401 during polling stops the poller until re-auth', async () => {
    const ctx = await newClient({ clientCount: 1, intervals: { linksMs: 10000, localFastMs: 10, localFullMs: 60000, remoteFastMs: 10, remoteFullMs: 60000 } });
    ctx.client.start();
    await waitFor(() => ctx.envEvents.length > 0, { message: 'first sweep' });
    mock.revokeTokens();
    await waitFor(() => ctx.client.getStatus().state === 'needsAuth', { message: 'needsAuth' });
    await sleep(30);
    const n = mock.requests.length;
    await sleep(100);
    assert.equal(mock.requests.length, n);
  });

  test('resolves senderThreadId for mcp-launched threads once and nests them as launched', async () => {
    mock.state.data.environments['env-local-1'].threads.push({
      threadId: 'mcp:launch:child-launched-1',
      projectId: 'proj-a',
      title: 'Launched feature thread',
      createdBy: 'agent',
      creationSource: 'mcp',
      status: 'completed',
      model: 'mock-model',
      providerInstanceId: 'mock',
      settled: false,
      pinned: false,
      snoozed: false,
      snoozedUntil: null,
      itemCount: 4,
      pullRequestCount: 0,
      openPullRequestCount: 0,
      createdAt: '2026-11-24T12:05:00.000Z',
      updatedAt: '2026-11-24T12:06:00.000Z',
      parentThreadId: null,
      relationshipToParent: null,
      delegatedFrom: null,
      pendingBackgroundTasks: [],
      senderThreadId: 'thread-a',
    });

    const ctx = await newClient({ clientCount: 1, intervals: { linksMs: 10000, localFastMs: 25, localFullMs: 60000, remoteFastMs: 60000, remoteFullMs: 60000 } });
    ctx.client.start();
    await waitFor(() => {
      const local = ctx.client.getEnvironments().find((e) => e.environmentId === 'env-local-1');
      const launched = local?.threads?.find((t) => t.threadId === 'mcp:launch:child-launched-1');
      return launched?.parentThreadId === 'thread-a' && launched?.relationshipToParent === 'launched';
    }, { message: 'launched thread nested under senderThreadId' });

    const readsBefore = mock.calls.filter((c) => c.name === 't3_thread_read' && c.args.threadId === 'mcp:launch:child-launched-1').length;
    assert.equal(readsBefore, 1);
    await sleep(80);
    const readsAfter = mock.calls.filter((c) => c.name === 't3_thread_read' && c.args.threadId === 'mcp:launch:child-launched-1').length;
    assert.equal(readsAfter, 1, 'cached senderThreadId should not be re-fetched on later polls');
  });
});

describe('threadBatchAction', () => {
  const organizeCalls = () => mock.calls.filter((c) => c.name === 't3_thread_organize');
  const sweepsOf = (envId) => mock.calls.filter((c) => c.name === 't3_project_list' && c.environmentId === envId).length;

  test('settle, archive and settle_archive each call t3_thread_organize per target', async () => {
    const ctx = await newClient();
    const settle = await ctx.client.threadBatchAction({ action: 'settle', targets: [{ threadId: 'thread-a' }, { threadId: 'thread-b' }] });
    assert.deepEqual(settle, {
      ok: true,
      action: 'settle',
      succeeded: [{ environmentId: null, threadId: 'thread-a' }, { environmentId: null, threadId: 'thread-b' }],
      failed: [],
    });
    assert.deepEqual(organizeCalls().map((c) => c.args).sort((x, y) => x.threadId.localeCompare(y.threadId)), [
      { action: 'settle', threadId: 'thread-a' },
      { action: 'settle', threadId: 'thread-b' },
    ]);
    assert.equal(mock.thread('env-local-1', 'thread-a').settled, true);

    mock.calls.length = 0;
    const archive = await ctx.client.threadBatchAction({ action: 'archive', targets: [{ environmentId: 'env-remote-1', threadId: 'thread-r1' }] });
    assert.equal(archive.ok, true);
    assert.deepEqual(archive.succeeded, [{ environmentId: 'env-remote-1', threadId: 'thread-r1' }]);
    assert.deepEqual(organizeCalls().map((c) => c.args), [{ action: 'archive', threadId: 'thread-r1', environmentId: 'env-remote-1' }]);
    assert.ok(mock.thread('env-remote-1', 'thread-r1').archivedAt);

    mock.calls.length = 0;
    const both = await ctx.client.threadBatchAction({ action: 'settle_archive', targets: [{ environmentId: 'env-local-1', threadId: 'thread-c' }] });
    assert.equal(both.ok, true);
    // The local machine's own id is echoed back but never sent to T3.
    assert.deepEqual(both.succeeded, [{ environmentId: 'env-local-1', threadId: 'thread-c' }]);
    assert.deepEqual(organizeCalls().map((c) => c.args), [
      { action: 'settle', threadId: 'thread-c' },
      { action: 'archive', threadId: 'thread-c' },
    ]);
    assert.ok(mock.thread('env-local-1', 'thread-c').archivedAt);
  });

  test('dedupes targets and validates before any call', async () => {
    const ctx = await newClient();
    const out = await ctx.client.threadBatchAction({
      action: 'settle',
      targets: [{ threadId: 'thread-a' }, { threadId: 'thread-a' }, { environmentId: 'env-remote-1', threadId: 'thread-r1' }, { environmentId: 'env-remote-1', threadId: 'thread-r1' }],
    });
    assert.equal(out.succeeded.length, 2);
    assert.equal(organizeCalls().length, 2);

    mock.calls.length = 0;
    const bad = [
      { action: 'pin', targets: [{ threadId: 'thread-a' }] },
      { action: 'settle', targets: [] },
      { action: 'settle', targets: 'thread-a' },
      { action: 'archive', targets: [{ threadId: 'thread-a' }, { threadId: '' }] },
      { action: 'archive', targets: Array.from({ length: 501 }, (_, i) => ({ threadId: `t-${i}` })) },
    ];
    for (const input of bad) await assert.rejects(ctx.client.threadBatchAction(input), { code: 'bad_request' });
    assert.equal(mock.calls.length, 0);
  });

  test('one failing target does not stop the rest, and settle failure skips its archive', async () => {
    const ctx = await newClient();
    mock.setTool('t3_thread_organize', (args) => {
      if (args.threadId === 'thread-b') throw new Error('boom');
      return { ok: true, threadId: args.threadId, action: args.action };
    });
    const out = await ctx.client.threadBatchAction({
      action: 'settle_archive',
      targets: [{ threadId: 'thread-a' }, { threadId: 'thread-b' }, { threadId: 'thread-c' }],
    });
    assert.equal(out.ok, false);
    assert.deepEqual(out.succeeded.map((t) => t.threadId).sort(), ['thread-a', 'thread-c']);
    assert.equal(out.failed.length, 1);
    assert.equal(out.failed[0].threadId, 'thread-b');
    assert.match(out.failed[0].error, /boom/);
    assert.deepEqual(organizeCalls().filter((c) => c.args.threadId === 'thread-b').map((c) => c.args.action), ['settle']);
  });

  test('needs_auth aborts the batch and rethrows', async () => {
    const ctx = await newClient({ withToken: false });
    await assert.rejects(ctx.client.threadBatchAction({ action: 'settle', targets: [{ threadId: 'thread-a' }] }), { code: 'needs_auth' });
  });

  test('refreshes each machine with a success once, and none whose targets all failed', async () => {
    const ctx = await newClient();
    await ctx.client.syncNow();
    mock.calls.length = 0;
    const out = await ctx.client.threadBatchAction({
      action: 'settle',
      targets: [
        { threadId: 'thread-a' },
        { environmentId: 'env-local-1', threadId: 'thread-b' },
        { environmentId: 'env-remote-1', threadId: 'missing-remote' },
      ],
    });
    assert.equal(out.succeeded.length, 2);
    assert.equal(out.failed.length, 1);
    await waitFor(() => sweepsOf(undefined) >= 1, { message: 'local refresh' });
    await sleep(80);
    assert.equal(sweepsOf(undefined), 1, 'local refreshed once for both spellings of its id');
    assert.equal(sweepsOf('env-remote-1'), 0, 'machine with only failures is not refreshed');
    assert.equal(ctx.envEvents.at(-1).meta.reason, 'action');
  });
});
