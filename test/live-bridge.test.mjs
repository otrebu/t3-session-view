// End-to-end test of server.mjs against one mock T3 Code server that speaks
// OAuth + MCP (Stage 1) and the shell HTTP/WebSocket feed (Stage 2).
// Nothing here touches a real T3 Code server or creates real credentials.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

import { startServer } from '../server.mjs';
import { createMockT3Mcp } from './helpers/mock-t3-mcp.mjs';
import { createMockT3Shell } from './helpers/mock-t3-shell.mjs';

const LOCAL = 'env-local-1';
const REMOTE = 'env-remote-1';
const FEED_TOKEN = 'mock-feed-secret';

async function until(predicate, what = 'condition', timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await delay(10);
  }
}

const shellRow = (id, patch = {}) => ({
  id,
  projectId: 'project-a',
  title: `Shell ${id}`,
  status: 'idle',
  modelSelection: { model: 'model-a', instanceId: 'provider-a' },
  lineage: { parentThreadId: null, relationshipToParent: null },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:05:00.000Z',
  ...patch,
});

async function setup(t, extraConfig = {}) {
  const shellOptions = {
    validToken: FEED_TOKEN,
    snapshot: {
      schemaVersion: 2,
      snapshotSequence: 10,
      projects: [{ id: 'project-a', title: 'Demo', workspaceRoot: '/demo' }],
      threads: [shellRow('thread-a', { title: 'Thread A', status: 'running' }), shellRow('thread-c', { settledOverride: 'settled' })],
      archivedThreads: [],
    },
  };
  const mcpMock = createMockT3Mcp({ autoApprove: true });
  const shellMock = createMockT3Shell(shellOptions);
  const t3 = http.createServer((req, res) => {
    if (mcpMock.handleRequest(req, res) || shellMock.handleRequest(req, res)) return;
    res.writeHead(404);
    res.end();
  });
  t3.on('upgrade', (req, socket, head) => {
    if (!shellMock.handleUpgrade(req, socket, head)) socket.destroy();
  });
  t3.listen(0, '127.0.0.1');
  await once(t3, 'listening');
  const t3Origin = `http://127.0.0.1:${t3.address().port}`;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3sv-bridge-'));
  let feedTokensIssued = 0;
  const deepLinks = [];
  const app = await startServer({
    configFile: null,
    config: { t3Origin, ...extraConfig },
    port: 0,
    ipv6: false,
    quiet: true,
    dataDir,
    intervals: { linksMs: 150, localFastMs: 30, localFullMs: 120, remoteFastMs: 40, remoteFullMs: 120 },
    feedBackoff: { minMs: 20, maxMs: 60 },
    issueFeedToken: async () => {
      feedTokensIssued += 1;
      return FEED_TOKEN;
    },
    openDeepLink: (link, cb) => {
      deepLinks.push(link);
      cb(null);
    },
  });

  const sse = { events: [], controller: null };
  async function openTab() {
    sse.controller = new AbortController();
    const res = await fetch(`${app.origin}/api/events`, { signal: sse.controller.signal });
    assert.equal(res.status, 200);
    (async () => {
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for await (const chunk of res.body) {
          buffer += decoder.decode(chunk, { stream: true });
          let cut;
          while ((cut = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            const event = /^event: (.*)$/m.exec(block)?.[1];
            const data = /^data: (.*)$/m.exec(block)?.[1];
            if (event && data) sse.events.push({ event, data, json: JSON.parse(data) });
          }
        }
      } catch {
        // aborted
      }
    })();
    await until(() => app.getClientCount() === 1, 'SSE client registered');
  }
  async function closeTab() {
    sse.controller?.abort();
    await until(() => app.getClientCount() === 0, 'SSE client gone');
  }

  t.after(async () => {
    sse.controller?.abort();
    await app.close();
    shellMock.dropConnections();
    t3.closeAllConnections();
    await new Promise((resolve) => t3.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const api = async (route, body, headers = {}) => {
    const res = await fetch(`${app.origin}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    let json = null;
    try {
      json = await res.json();
    } catch {}
    return { status: res.status, json, headers: res.headers };
  };
  const state = async () => (await api('/api/state')).json;
  const env = async (id) => (await state()).snapshot.environments.find((e) => e.environmentId === id);
  const thread = async (envId, threadId) => (await env(envId))?.threads.find((x) => x.threadId === threadId);

  async function signIn(pageOrigin = `http://localhost:${app.port}`) {
    const begin = await api('/api/t3/connect', {}, { origin: pageOrigin });
    assert.equal(begin.status, 200, JSON.stringify(begin.json));
    const approve = await fetch(begin.json.authorizeUrl, { redirect: 'manual' });
    assert.equal(approve.status, 302);
    const callback = await fetch(approve.headers.get('location'), { redirect: 'manual' });
    return { begin, callback };
  }

  const localFastPolls = () => mcpMock.calls.filter(
    (c) => c.name === 't3_thread_list' && c.args.settled === false && !c.args.environmentId,
  ).length;

  return {
    app, mcpMock, shellMock, shellOptions, dataDir, sse, deepLinks, api, state, env, thread, signIn,
    openTab, closeTab, localFastPolls, feedTokensIssued: () => feedTokensIssued,
  };
}

test('starts idle: no credentials minted, no T3 traffic, static page served', async (t) => {
  const { app, mcpMock, shellMock, state, feedTokensIssued } = await setup(t);
  const page = await fetch(`${app.origin}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /live-pill/);

  const s = await state();
  assert.equal(s.live.mode, 'offline');
  assert.equal(s.live.mcp.state, 'unauthenticated');
  assert.equal(s.live.push.state, 'unconfigured');
  await delay(120);
  assert.equal(mcpMock.requests.length, 0);
  assert.equal(shellMock.state.httpRequests.length, 0);
  assert.equal(feedTokensIssued(), 0);
});

test('legacy LLM controller endpoints are gone', async (t) => {
  const { api } = await setup(t);
  assert.equal((await api('/api/thread-patch', {})).status, 404);
  assert.equal((await api('/api/actions')).status, 404);
  assert.equal((await api('/api/actions/clear', {})).status, 404);
  const s = (await api('/api/state')).json;
  assert.equal('pendingActions' in s, false);
  assert.equal('hasControlThread' in s.config, false);
});

test('refuses foreign Origin and Host on API routes', async (t) => {
  const { app, api } = await setup(t);
  assert.equal((await api('/api/thread-action', { action: 'pin' }, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await api('/api/t3/connect', {}, { origin: 'http://evil.example' })).status, 403);
  // DNS-rebinding shape: right socket, wrong Host header.
  const status = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: app.port, path: '/api/state', headers: { host: 'evil.example' } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
});

test('OAuth PKCE sign-in → live MCP data, controls and Quick Peek on local and remote', async (t) => {
  const ctx = await setup(t);
  const { app, mcpMock, dataDir, api, state, thread, signIn, openTab, closeTab, sse, deepLinks } = ctx;

  // Controls need a connection first.
  await api('/api/state', { snapshot: { environments: [{ environmentId: LOCAL, role: 'local', label: 'x', threads: [{ threadId: 'thread-a', title: 'Stale' }] }] } });
  const early = await api('/api/thread-action', { action: 'pin', environmentId: LOCAL, threadId: 'thread-a' });
  assert.equal(early.status, 401);
  assert.equal(early.json.code, 'needs_auth');

  // Register → authorize (PKCE S256) → callback → token exchange.
  const { callback } = await signIn();
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('location'), `http://localhost:${app.port}/`, 'returns to the origin that started it');

  const tokenFile = path.join(dataDir, 't3-mcp-token.json');
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  const { accessToken } = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  assert.ok(accessToken);

  // Signing in triggers one sync; after that nothing polls until a tab is open.
  await until(async () => (await state()).snapshot.environments.length === 2, 'sign-in sync');
  await delay(80);
  const idle = mcpMock.calls.length;
  await delay(250);
  assert.equal(mcpMock.calls.length, idle, 'no polling without a browser tab');

  await openTab();
  await until(async () => (await state()).snapshot.environments.length === 2, 'both machines loaded');
  const s = await state();
  assert.equal(s.live.mode, 'mcp');
  assert.deepEqual(s.snapshot.environments.map((e) => [e.environmentId, e.role]), [[LOCAL, 'local'], [REMOTE, 'linked-remote']]);
  const a = await thread(LOCAL, 'thread-a');
  assert.equal(a.url, `t3-thread://v2/${LOCAL}/thread-a`);
  assert.equal(a.provider, 'provider-a');
  assert.ok(await thread(LOCAL, 'thread-b'), 'subagent rows included');
  assert.ok(await thread(REMOTE, 'thread-r1'));
  for (const request of mcpMock.requests.filter((r) => r.path === '/mcp')) {
    assert.equal(request.headers.origin, undefined, 'MCP calls never carry an Origin header');
  }

  // Controls route straight to MCP tools; environmentId only for the remote machine.
  mcpMock.calls.length = 0;
  const pin = await api('/api/thread-action', { action: 'pin', environmentId: LOCAL, threadId: 'thread-a' });
  assert.deepEqual([pin.status, pin.json.mode, pin.json.tool], [200, 'live', 't3_thread_organize']);
  const pinCall = mcpMock.calls.find((c) => c.name === 't3_thread_organize');
  assert.deepEqual(pinCall.args, { action: 'pin', threadId: 'thread-a' });
  assert.equal((await thread(LOCAL, 'thread-a')).pinned, true);

  const rename = await api('/api/thread-action', { action: 'rename', environmentId: REMOTE, threadId: 'thread-r1', payload: { title: 'Renamed remotely' } });
  assert.equal(rename.status, 200);
  const renameCall = mcpMock.calls.find((c) => c.name === 't3_thread_update');
  assert.deepEqual(renameCall.args, { action: 'rename', threadId: 'thread-r1', title: 'Renamed remotely', environmentId: REMOTE });
  await until(async () => (await thread(REMOTE, 'thread-r1')).title === 'Renamed remotely', 'remote rename visible');

  const send = await api('/api/thread-action', { action: 'send', environmentId: REMOTE, threadId: 'thread-r1', payload: { text: 'hello' } });
  assert.equal(send.status, 200);
  const sendCall = mcpMock.calls.find((c) => c.name === 't3_thread_send');
  assert.equal(sendCall.args.message, 'hello');
  assert.equal(sendCall.args.environmentId, REMOTE);

  const interrupt = await api('/api/thread-action', { action: 'interrupt', environmentId: LOCAL, threadId: 'thread-a' });
  assert.equal(interrupt.json.tool, 't3_thread_interrupt');

  const archive = await api('/api/thread-action', { action: 'archive', environmentId: LOCAL, threadId: 'thread-c' });
  assert.equal(archive.status, 200);
  await until(async () => !(await thread(LOCAL, 'thread-c')), 'archived thread leaves the tree');

  assert.equal((await api('/api/thread-action', { action: 'nuke', environmentId: LOCAL, threadId: 'thread-a' })).status, 400);
  assert.equal((await api('/api/thread-action', { action: 'pin', environmentId: LOCAL, threadId: 'nope' })).status, 404);
  assert.equal((await api('/api/thread-action', { action: 'send', environmentId: LOCAL, threadId: 'thread-a', payload: {} })).status, 400);

  // Quick Peek through t3_thread_read, remote included.
  mcpMock.calls.length = 0;
  const peekRemote = await api('/api/thread-show', { environmentId: REMOTE, threadId: 'thread-r1', messages: 4 });
  assert.equal(peekRemote.status, 200);
  assert.equal(peekRemote.json.remote, true);
  assert.ok(Array.isArray(peekRemote.json.items));
  const readRemote = mcpMock.calls.find((c) => c.name === 't3_thread_read');
  assert.deepEqual([readRemote.args.threadId, readRemote.args.environmentId, readRemote.args.limit], ['thread-r1', REMOTE, 4]);
  mcpMock.calls.length = 0;
  const peekLocal = await api('/api/thread-show', { environmentId: LOCAL, threadId: 'thread-a' });
  assert.equal(peekLocal.json.remote, false);
  assert.equal(mcpMock.calls.find((c) => c.name === 't3_thread_read').args.environmentId, undefined);

  // Focus still deep-links into the desktop app.
  const focus = await api('/api/focus-thread', { environmentId: LOCAL, threadId: 'thread-a' });
  assert.equal(focus.status, 200);
  assert.deepEqual(deepLinks, [`t3code://threads/${LOCAL}/thread-a`]);

  // Manual sync works and the credential never reaches the browser.
  assert.equal((await api('/api/t3/sync', {})).status, 200);
  assert.ok(!JSON.stringify(await state()).includes(accessToken));
  assert.ok(!JSON.stringify((await api('/api/t3/status')).json).includes(accessToken));
  assert.ok(sse.events.length > 0);
  assert.ok(sse.events.every((e) => !e.data.includes(accessToken)));

  // Closing the last tab pauses polling.
  await closeTab();
  await delay(80);
  const quiet = mcpMock.calls.length;
  await delay(200);
  assert.equal(mcpMock.calls.length, quiet, 'polling pauses with zero tabs');
});

test('bulk settle / archive: validation, live MCP calls and immediate optimistic tree', async (t) => {
  const { mcpMock, api, state, thread, signIn, openTab } = await setup(t);

  await api('/api/state', { snapshot: { environments: [{ environmentId: LOCAL, role: 'local', label: 'x', threads: [{ threadId: 'thread-a', title: 'Stale' }] }] } });
  const early = await api('/api/thread-batch-action', { action: 'settle', targets: [{ environmentId: LOCAL, threadId: 'thread-a' }] });
  assert.equal(early.status, 401);
  assert.equal(early.json.code, 'needs_auth');

  await signIn();
  await openTab();
  await until(async () => (await state()).snapshot.environments.length === 2 && (await thread(REMOTE, 'thread-r1')), 'both machines loaded');

  const target = (envId, threadId) => ({ environmentId: envId, threadId });
  assert.equal((await api('/api/thread-batch-action', { action: 'pin', targets: [target(LOCAL, 'thread-a')] })).status, 400);
  assert.equal((await api('/api/thread-batch-action', { action: 'settle', targets: [] })).status, 400);
  assert.equal((await api('/api/thread-batch-action', { action: 'settle' })).status, 400);
  assert.equal((await api('/api/thread-batch-action', { action: 'settle', targets: [{ environmentId: LOCAL }] })).status, 400);
  const tooMany = Array.from({ length: 501 }, (_, i) => target(LOCAL, `t-${i}`));
  assert.equal((await api('/api/thread-batch-action', { action: 'archive', targets: tooMany })).status, 400);
  assert.equal((await api('/api/thread-batch-action', { action: 'archive', targets: [target(LOCAL, 'nope')] })).status, 404);

  mcpMock.calls.length = 0;
  const settle = await api('/api/thread-batch-action', { action: 'settle', targets: [target(LOCAL, 'thread-a')] });
  assert.equal(settle.status, 200);
  assert.deepEqual(settle.json, { ok: true, action: 'settle', succeededCount: 1, failedCount: 0, failed: [] });
  assert.deepEqual(mcpMock.calls.filter((c) => c.name === 't3_thread_organize').map((c) => c.args), [{ action: 'settle', threadId: 'thread-a' }]);
  assert.equal((await thread(LOCAL, 'thread-a')).settled, true, 'settled at once, before any poll');

  mcpMock.calls.length = 0;
  const both = await api('/api/thread-batch-action', {
    action: 'settle_archive',
    targets: [target(LOCAL, 'thread-b'), target(REMOTE, 'thread-r1'), target(LOCAL, 'nope')],
  });
  assert.equal(both.status, 200);
  assert.equal(both.json.ok, false);
  assert.deepEqual([both.json.succeededCount, both.json.failedCount], [2, 1]);
  assert.equal(both.json.failed[0].threadId, 'nope');
  const organize = mcpMock.calls.filter((c) => c.name === 't3_thread_organize').map((c) => [c.args.threadId, c.args.action, c.args.environmentId]);
  assert.deepEqual(organize.filter((c) => c[0] === 'thread-b'), [['thread-b', 'settle', undefined], ['thread-b', 'archive', undefined]]);
  assert.deepEqual(organize.filter((c) => c[0] === 'thread-r1'), [['thread-r1', 'settle', REMOTE], ['thread-r1', 'archive', REMOTE]]);
  assert.equal(await thread(LOCAL, 'thread-b'), undefined, 'archived threads leave the tree at once');
  assert.equal(await thread(REMOTE, 'thread-r1'), undefined);
  assert.ok(mcpMock.thread(REMOTE, 'thread-r1').archivedAt);

  // T3 accepts but its data has not caught up: the optimistic layer alone hides the thread.
  mcpMock.setTool('t3_thread_organize', (args) => ({ ok: true, threadId: args.threadId, action: args.action }));
  const accepted = await api('/api/thread-batch-action', { action: 'archive', targets: [target(LOCAL, 'thread-c')] });
  assert.equal(accepted.json.succeededCount, 1);
  assert.equal(mcpMock.thread(LOCAL, 'thread-c').archivedAt, null);
  assert.equal(await thread(LOCAL, 'thread-c'), undefined);

  // A target T3 rejects is reported, and not removed from the tree.
  mcpMock.setTool('t3_thread_organize', () => { throw new Error('refused'); });
  const refused = await api('/api/thread-batch-action', { action: 'archive', targets: [target(LOCAL, 'thread-a')] });
  assert.equal(refused.status, 200);
  assert.deepEqual([refused.json.ok, refused.json.succeededCount, refused.json.failedCount], [false, 0, 1]);
  assert.match(refused.json.failed[0].error, /refused/);
  assert.ok(await thread(LOCAL, 'thread-a'));
});

test('Stage 2 push: Chunk/Ack, delta reduction, and automatic fallback to MCP polling', async (t) => {
  const ctx = await setup(t);
  const { mcpMock, shellMock, shellOptions, dataDir, api, state, thread, signIn, openTab, sse, localFastPolls, feedTokensIssued } = ctx;

  await signIn();
  await openTab();
  await until(async () => (await state()).live.mode === 'mcp', 'MCP live');
  await until(() => localFastPolls() > 2, 'local fast poll running');
  assert.equal(feedTokensIssued(), 0, 'no feed token until the user asks');

  // User clicks "Enable Instant Push".
  const enable = await api('/api/t3/feed-connect', {});
  assert.equal(enable.status, 200, JSON.stringify(enable.json));
  assert.equal(enable.json.live.mode, 'push+mcp');
  assert.equal(feedTokensIssued(), 1);
  const feedFile = path.join(dataDir, 't3-feed-token.json');
  assert.equal(fs.statSync(feedFile).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(await state()).includes(FEED_TOKEN));

  const subscribe = await until(() => shellMock.state.requests[0], 'subscribeShell request');
  assert.equal(subscribe.tag, 'orchestration.subscribeShell');
  assert.equal(subscribe.payload.afterSequence, 10);
  assert.equal(subscribe.payload.httpSnapshotFallback, true);

  // Local rows now come from the feed, back-filled with MCP-only fields; the local fast poll stops.
  await until(async () => (await thread(LOCAL, 'thread-a'))?.unread !== undefined, 'feed rows in snapshot');
  const fed = await thread(LOCAL, 'thread-a');
  assert.equal(fed.status, 'running');
  assert.equal(fed.itemCount, 2, 'itemCount back-filled from the MCP sweep');
  assert.ok(await thread(REMOTE, 'thread-r1'), 'remote machine still served by MCP');
  await delay(100);
  const pausedAt = localFastPolls();
  const remoteFastBefore = mcpMock.calls.filter((c) => c.name === 't3_thread_list' && c.args.environmentId === REMOTE).length;
  await delay(250);
  assert.equal(localFastPolls(), pausedAt, 'local fast poll paused while push is live');
  assert.ok(
    mcpMock.calls.filter((c) => c.name === 't3_thread_list' && c.args.environmentId === REMOTE).length > remoteFastBefore,
    'remote polling continues',
  );

  // thread.updated (changed + new), every Chunk acked, more than 8 chunks keep flowing.
  const acksBefore = shellMock.state.acks.length;
  shellMock.pushItems([
    { kind: 'thread.updated', sequence: 11, location: 'active', thread: shellRow('thread-a', { title: 'Pushed title', status: 'running', pendingRuntimeRequest: { kind: 'approval', id: 'req-1' } }) },
    { kind: 'thread.updated', sequence: 12, location: 'active', thread: shellRow('thread-new', { lineage: { parentThreadId: 'thread-a', relationshipToParent: 'subagent' } }) },
  ]);
  await until(async () => (await thread(LOCAL, 'thread-a'))?.title === 'Pushed title', 'pushed title');
  assert.deepEqual((await thread(LOCAL, 'thread-a')).pendingRuntimeRequest, { kind: 'approval', id: 'req-1' });
  const fresh = await thread(LOCAL, 'thread-new');
  assert.equal(fresh.parentThreadId, 'thread-a');
  assert.equal(fresh.relationshipToParent, 'subagent');
  await until(() => sse.events.some((e) => e.event === 'snapshot' && e.data.includes('Pushed title')), 'SSE broadcast of the push');

  for (let i = 0; i < 12; i += 1) {
    shellMock.pushItems([{ kind: 'thread.updated', sequence: 13 + i, location: 'active', thread: shellRow('thread-a', { title: `Burst ${i}` }) }]);
  }
  await until(async () => (await thread(LOCAL, 'thread-a'))?.title === 'Burst 11', 'all 12 chunks delivered past the 8-chunk window');
  assert.equal(shellMock.state.acks.length - acksBefore, 13, 'one Ack per Chunk');
  assert.ok(shellMock.state.acks.every((ack) => ack._tag === 'Ack' && ack.requestId === subscribe.id));

  // thread.removed
  shellMock.pushItems([{ kind: 'thread.removed', sequence: 30, location: 'active', threadId: 'thread-new' }]);
  await until(async () => !(await thread(LOCAL, 'thread-new')), 'removed thread gone');

  // snapshot-required → refetch over HTTP and resubscribe, staying connected.
  shellMock.setSnapshot({
    schemaVersion: 2,
    snapshotSequence: 40,
    projects: [{ id: 'project-a', title: 'Demo', workspaceRoot: '/demo' }],
    threads: [shellRow('thread-a', { title: 'After resync' })],
    archivedThreads: [],
  });
  shellMock.requireSnapshot();
  await until(async () => (await thread(LOCAL, 'thread-a'))?.title === 'After resync', 'resynced snapshot');
  assert.equal((await state()).live.mode, 'push+mcp');
  assert.equal(shellMock.state.requests.at(-1).payload.afterSequence, 40);

  // The feed breaks (as after a T3 update): fall back to MCP polling by itself.
  shellOptions.rejectUpgrade = 426;
  shellMock.dropConnections();
  await until(async () => (await state()).live.mode === 'mcp', 'fallback to MCP');
  const s = await state();
  assert.equal(s.live.push.state, 'fallback');
  const resumedFrom = localFastPolls();
  await until(() => localFastPolls() > resumedFrom + 2, 'local fast poll resumed');
  await until(async () => (await thread(LOCAL, 'thread-a'))?.title === 'Thread A', 'local rows served by MCP again');
  assert.ok(sse.events.some((e) => e.event === 'status' && e.json.mode === 'mcp' && e.json.push.state === 'fallback'));

  // And recovers when the feed works again.
  shellOptions.rejectUpgrade = undefined;
  await until(async () => (await state()).live.mode === 'push+mcp', 'push recovered', 6000);
  assert.equal(feedTokensIssued(), 1, 'reconnects reuse the saved token');
});

test('a reconnecting tab gets the current tree, and saved machines survive a partial start', async (t) => {
  const { app, mcpMock, api, state, signIn, openTab, sse } = await setup(t);

  // A machine saved from an earlier run that T3 still lists but that is slow to load.
  const saved = {
    environments: [
      { environmentId: LOCAL, role: 'local', label: 'saved-local', threads: [{ threadId: 'old-local', title: 'Old local' }] },
      { environmentId: REMOTE, role: 'linked-remote', label: 'saved-remote', status: 'reachable', threads: [{ threadId: 'old-remote', title: 'Old remote' }] },
    ],
  };
  await api('/api/state', { snapshot: saved });
  let releaseRemote;
  const remoteGate = new Promise((resolve) => { releaseRemote = resolve; });
  const realList = mcpMock.defaultTools.t3_thread_list;
  mcpMock.setTool('t3_thread_list', async (args) => {
    if (args.environmentId === REMOTE) await remoteGate;
    return realList(args);
  });

  await signIn();
  await openTab();
  // First SSE frames: connected, then the full current snapshot.
  await until(() => sse.events.length >= 2, 'initial SSE frames');
  assert.deepEqual(sse.events.slice(0, 2).map((e) => e.event), ['connected', 'snapshot']);
  assert.ok(sse.events[1].json.snapshot.environments.length >= 1);

  // Local loads; the remote is still sweeping, so its saved rows stay put.
  await until(async () => (await state()).snapshot.environments[0].threads.some((x) => x.threadId === 'thread-a'), 'local loaded');
  const mid = (await state()).snapshot.environments.find((e) => e.environmentId === REMOTE);
  assert.ok(mid, 'remote machine not dropped while loading');
  assert.equal(mid.threads[0].threadId, 'old-remote');

  releaseRemote();
  await until(async () => (await state()).snapshot.environments.find((e) => e.environmentId === REMOTE)?.threads.some((x) => x.threadId === 'thread-r1'), 'remote loaded');
  assert.equal(app.getClientCount(), 1);
});

test('refuses to bind to a non-loopback address', async () => {
  await assert.rejects(
    startServer({ configFile: null, config: { host: '0.0.0.0' }, port: 0, quiet: true, dataDir: path.join(os.tmpdir(), 't3sv-never-created') }),
    /loopback/,
  );
});

test('allows opt-in reverse-proxy origins/hosts and enforces Tailscale user allowlist', async (t) => {
  const { app, api } = await setup(t, {
    allowedOrigins: ['https://box.example.ts.net:4173'],
    allowedHosts: ['box.example.ts.net:4173'],
    allowedTailscaleUsers: ['alice@example.com'],
  });

  // Direct loopback remains accessible without Tailscale headers.
  assert.equal((await api('/api/state')).status, 200);

  // Proxied Tailscale Serve request from the allowed user passes.
  const ok = await api('/api/state', undefined, {
    origin: 'https://box.example.ts.net:4173',
    'x-forwarded-host': 'box.example.ts.net:4173',
    'tailscale-user-login': 'alice@example.com',
    'sec-fetch-site': 'same-origin',
  });
  assert.equal(ok.status, 200);

  // Cross-site fetches, foreign origins, and unlisted forwarded hosts are blocked.
  assert.equal(
    (await api('/api/state', undefined, {
      origin: 'https://box.example.ts.net:4173',
      'x-forwarded-host': 'box.example.ts.net:4173',
      'tailscale-user-login': 'alice@example.com',
      'sec-fetch-site': 'cross-site',
    })).status,
    403,
  );
  assert.equal(
    (await api('/api/state', undefined, {
      origin: 'https://evil.example',
      'x-forwarded-host': 'box.example.ts.net:4173',
      'tailscale-user-login': 'alice@example.com',
    })).status,
    403,
  );
  assert.equal(
    (await api('/api/state', undefined, {
      origin: 'https://box.example.ts.net:4173',
      'x-forwarded-host': 'other.example.ts.net:4173',
      'tailscale-user-login': 'alice@example.com',
    })).status,
    403,
  );

  // Proxied requests from an unlisted or missing Tailscale user are blocked on API and static routes.
  assert.equal(
    (await api('/api/state', undefined, {
      origin: 'https://box.example.ts.net:4173',
      'x-forwarded-host': 'box.example.ts.net:4173',
      'tailscale-user-login': 'bob@example.com',
    })).status,
    403,
  );
  assert.equal(
    (await api('/api/state', undefined, {
      origin: 'https://box.example.ts.net:4173',
      'x-forwarded-host': 'box.example.ts.net:4173',
    })).status,
    403,
  );
  const staticDenied = await fetch(`${app.origin}/`, {
    headers: {
      'x-forwarded-host': 'box.example.ts.net:4173',
      'tailscale-user-login': 'bob@example.com',
    },
  });
  assert.equal(staticDenied.status, 403);
  const staticAllowed = await fetch(`${app.origin}/`, {
    headers: {
      'x-forwarded-host': 'box.example.ts.net:4173',
      'tailscale-user-login': 'alice@example.com',
    },
  });
  assert.equal(staticAllowed.status, 200);
});
