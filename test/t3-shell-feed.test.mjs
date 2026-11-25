import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createT3ShellFeed } from '../lib/t3-shell-feed.mjs';
import { startMockT3Shell } from './helpers/mock-t3-shell.mjs';

const project = { id: 'project-a', title: 'Demo', workspaceRoot: '/demo' };
const date = '2025-01-01T00:00:00.000Z';
const completed = '2025-01-02T00:00:00.000Z';
const row = { id: 'thread-a', projectId: project.id, title: 'Task', modelSelection: { model: 'example', instanceId: 'provider-a' },
  lineage: { parentThreadId: 'thread-parent', relationshipToParent: 'subagent' }, status: 'completed',
  updatedAt: completed, createdAt: date, latestRunCompletedAt: completed, lastVisitedAt: date, settledOverride: 'settled', pinnedAt: date,
  snoozedUntil: '2099-01-01T00:00:00.000Z', pendingRuntimeRequest: { kind: 'approval', id: 'approval-a' },
  titleRegeneration: { requestId: 'regen-a', startedAt: date }, visibleItemCount: 4 };
const snapshot = { schemaVersion: 2, snapshotSequence: 10, projects: [project], threads: [row, { ...row, id: 'archived', archivedAt: date }],
  archivedThreads: [{ ...row, id: 'archive-only' }] };
const update = (sequence, patch = {}) => ({ kind: 'thread.updated', sequence, thread: { ...row, ...patch }, location: 'active' });
async function until(predicate) {
  const end = Date.now() + 2500;
  while (!predicate()) { assert.ok(Date.now() < end, 'timed out waiting for ' + predicate); await delay(5); }
}
async function setup(t, options = {}) {
  const mock = await startMockT3Shell({ snapshot, ...options });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-test-'));
  const tokenFile = path.join(dir, 'nested', 'feed.json');
  const statuses = [], events = [];
  let issues = 0;
  const feed = createT3ShellFeed({ origin: mock.origin, tokenFile, backoff: { minMs: 12, maxMs: 40 },
    issueToken: async () => { issues++; return mock.state.validToken; },
    onStatus: status => statuses.push(status), onEnvironment: (env, meta) => events.push({ env, meta }) });
  t.after(async () => { feed.stop(); await mock.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function connect() {
    assert.equal((await feed.issueAndConnect()).state, 'connected');
    await until(() => mock.state.requests.length);
  }
  return { mock, feed, tokenFile, statuses, events, connect, issues: () => issues };
}
test('missing token starts unconfigured without traffic or issuance', async t => {
  const { feed, mock, issues } = await setup(t);
  await feed.start();
  assert.equal(feed.getStatus().state, 'unconfigured'); assert.equal(feed.getStatus().needsToken, true);
  assert.equal(mock.state.httpRequests.length, 0); assert.equal(issues(), 0);
});
test('explicit issue persists privately and publishes projected rows and subscription', async t => {
  const { feed, mock, tokenFile, events, statuses, connect } = await setup(t);
  await connect();
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile)).token, mock.state.validToken);
  assert.deepEqual(mock.state.requests[0], { _tag: 'Request', id: '1', tag: 'orchestration.subscribeShell',
    payload: { afterSequence: 10, httpSnapshotFallback: true }, headers: [] });
  assert.deepEqual(feed.getEnvironment(), { environmentId: 'env-local-1', label: 'Local', role: 'local', machine: 'mock/mock laptop',
    status: 'reachable', projects: [project], threads: [{ threadId: row.id, projectId: project.id, title: 'Task',
      url: 't3-thread://v2/env-local-1/thread-a', status: 'completed', model: 'example', provider: 'provider-a',
      settled: true, pinned: true, snoozed: false, snoozedUntil: null, unread: true, parentThreadId: 'thread-parent',
      relationshipToParent: 'subagent', delegatedFrom: null, pendingBackgroundTasks: [], pendingRuntimeRequest: row.pendingRuntimeRequest,
      titleRegeneration: row.titleRegeneration, itemCount: 4, createdAt: date, updatedAt: completed }] });
  assert.equal(JSON.stringify({ events, statuses }).includes(mock.state.validToken), false);
  await feed.disconnect();
  assert.equal(fs.existsSync(tokenFile), false); assert.equal(feed.isConnected(), false);
});
test('more than eight chunks drain under the acknowledgement window', async t => {
  const { mock, feed, connect } = await setup(t);
  await connect();
  for (let i = 11; i <= 35; i++) mock.pushItems([update(i, { title: String(i) })]);
  await until(() => mock.state.acks.length === 25);
  assert.ok(mock.state.acks.every(ack => ack.requestId === '1'));
  assert.equal(feed.getEnvironment().threads[0].title, '35');
});
test('ordered deltas create, move, change and remove rows atomically', async t => {
  const { mock, feed, events, connect } = await setup(t);
  await connect();
  mock.pushItems([update(11, { id: 'thread-b' }), update(12, { title: 'Changed' }), update(11),
    { kind: 'project.updated', sequence: 13, project: { ...project, title: 'Changed' } }]);
  await until(() => feed.getStatus().sequence === 13);
  assert.equal(events.length, 2); assert.equal(feed.getEnvironment().threads.length, 2);
  assert.equal(feed.getEnvironment().threads[0].title, 'Changed');
  assert.equal(feed.getEnvironment().projects[0].title, 'Changed');
  mock.pushItems([{ ...update(14), location: 'archive' }, { kind: 'thread.removed', location: 'active', sequence: 15, threadId: 'thread-b' },
    { kind: 'project.removed', sequence: 16, projectId: project.id }]);
  await until(() => feed.getStatus().sequence === 16);
  assert.deepEqual(feed.getEnvironment().threads, []); assert.deepEqual(feed.getEnvironment().projects, []);
});
test('snapshot-required replaces rows and resubscribes without relinquishing authority', async t => {
  const { mock, statuses, events, connect } = await setup(t);
  await connect(); mock.setSnapshot({ ...snapshot, snapshotSequence: 30, threads: [] }); mock.requireSnapshot();
  await until(() => mock.state.requests.length === 2);
  assert.deepEqual(events.at(-1).meta, { reason: 'resync', sequence: 30 }); assert.deepEqual(events.at(-1).env.threads, []);
  assert.equal(mock.state.requests[1].payload.afterSequence, 30);
  assert.equal(statuses.some(s => s.state === 'fallback'), false);
});
for (const mode of ['socket drop','decode','invalid delta']) test(mode + ' relinquishes authority and resumes', async t => {
  const { mock, statuses, feed, issues, connect } = await setup(t, { resume: true });
  await connect();
  mock.pushItems([update(11)]);
  await until(() => feed.getStatus().sequence === 11);
  if (mode === 'decode') mock.sendMalformed();
  else if (mode === 'invalid delta') mock.pushItems([update(12), { kind: 'bad', sequence: 13 }]);
  else mock.dropConnections();
  await until(() => mock.state.requests.length === 2);
  assert.ok(statuses.some(s => s.state === 'fallback' && s.lastErrorCode === (mode === 'socket drop' ? 'network' : 'decode')));
  assert.ok(mock.state.httpRequests.some(req => req.path.endsWith('?resumeFrom=11')));
  assert.equal(mock.state.requests.at(-1).payload.afterSequence, 11);
  assert.equal(feed.isConnected(), true); assert.equal(issues(), 1);
});
for (const options of [{ rejectAuth: true }, { rejectUpgrade: 401 }, { protocolMismatch: true }, { rejectUpgrade: 426 }]) {
  test('failure classification ' + JSON.stringify(options), async t => {
    const { mock, feed } = await setup(t, options);
    const status = await feed.issueAndConnect();
    const auth = options.rejectAuth || options.rejectUpgrade === 401;
    assert.equal(status.state, 'fallback'); assert.equal(status.lastErrorCode, auth ? 'auth' : 'protocol');
    assert.equal(status.needsToken, Boolean(auth));
    if (auth) { const count = mock.state.httpRequests.length; await delay(100); assert.equal(mock.state.httpRequests.length, count); }
  });
}
test('RPC ping is answered and an auth Exit halts retries', async t => {
  const { mock, feed, connect } = await setup(t);
  await connect();
  mock.sendFrame({ _tag: 'Ping' }); await until(() => mock.state.frames.some(f => f._tag === 'Pong'));
  mock.sendFrame({ _tag: 'Exit', requestId: '1', exit: { _tag: 'Failure', cause: [{ _tag: 'Fail', error: { code: 'auth_invalid' } }] } });
  await until(() => feed.getStatus().lastErrorCode === 'auth'); assert.equal(feed.isConnected(), false);
});
test('stop suppresses later callbacks, cancels retry, and permits restart from disk', async t => {
  const { mock, feed, statuses, issues, connect } = await setup(t);
  await connect(); feed.stop(); const count = statuses.length;
  mock.dropConnections(); await delay(70); assert.equal(statuses.length, count);
  await feed.start(); assert.equal(feed.isConnected(), true); assert.equal(issues(), 1);
});
test('enrichment snapshot preserves the cursor and thread metadata matches list rules', async t => {
  const { mock, feed, connect } = await setup(t);
  await connect();
  mock.pushItems([{ kind: 'snapshot', resolvedRepositoryIdentityRoots: ['/demo'],
    snapshot: { ...snapshot, threads: [], snapshotSequence: 100 } }, update(11, {
    pendingRuntimeRequest: null, settledOverride: 'active', settledAt: date, pendingBackgroundTasks: [{ kind: 'subagent', taskId: 'task-a' }],
    pullRequests: [{ source: 'stack-dismissed' }, { snapshot: { state: 'closed' } }, { snapshot: { state: 'open' } }],
    latestRunId: null,
  })]);
  await until(() => feed.getStatus().sequence === 11);
  const [thread] = feed.getEnvironment().threads;
  assert.equal(thread.status, 'waiting'); assert.equal(thread.unread, false); assert.equal(thread.settled, false);
  assert.equal(thread.snoozed, true); assert.equal(thread.pullRequestCount, 2); assert.equal(thread.openPullRequestCount, 1);
  mock.pushItems([update(12, { status: 'failed', snoozedAt: date, pendingRuntimeRequest: null, activityRunStatus: 'running' })]);
  await until(() => feed.getStatus().sequence === 12);
  assert.equal(feed.getEnvironment().threads[0].snoozed, false); assert.equal(feed.getEnvironment().threads[0].status, 'running');
});
