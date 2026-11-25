import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { channel } from 'node:diagnostics_channel';
import { resolveT3Origin } from './t3-origin.mjs';

const label = 't3-session-view feed';
const messages = {
  auth: 'The feed credential was rejected.',
  protocol: 'The shell protocol is incompatible.',
  network: 'The feed connection failed.',
  decode: 'The shell response was invalid.',
};
class FeedError extends Error {
  constructor(code) { super(messages[code]); this.code = code; }
}
function check(value) { if (!value) throw new FeedError('decode'); }
function sequence(value) { check(Number.isSafeInteger(value) && value >= 0); return value; }
function id(value) { check(typeof value === 'string' && value.length); return value; }
function fields(row, keys) {
  return Object.fromEntries(keys.filter(key => row[key] !== undefined).map(key => [key, row[key]]));
}
function effectiveSnooze(row) {
  if (!(Date.parse(row.snoozedUntil) > Date.now()) || row.pendingGuestMessageCount > 0) return false;
  const afterSnooze = date => !row.snoozedAt || Date.parse(date) > Date.parse(row.snoozedAt);
  const request = row.pendingRuntimeRequest;
  if (request && (request.kind !== 'user_input' || afterSnooze(request.createdAt))) return false;
  return row.status !== 'failed' || !afterSnooze(row.latestRunCompletedAt);
}
function thread(row, environmentId) {
  check(typeof row.title === 'string' && typeof row.status === 'string');
  const tasks = row.pendingBackgroundTasks ?? [];
  check(Array.isArray(tasks));
  const holds = tasks.some(task => task.awaited || ['subagent', 'background_task'].includes(task.kind));
  const snoozed = effectiveSnooze(row);
  const legacyCompleted = ['idle','completed','interrupted','failed','cancelled','rolled_back'].includes(row.status);
  const completedAt = row.latestRunCompletedAt === undefined && legacyCompleted ? row.updatedAt : row.latestRunCompletedAt;
  const completed = Date.parse(completedAt);
  const visited = Date.parse(row.lastVisitedAt);
  const result = {
    threadId: id(row.id), projectId: id(row.projectId), title: row.title,
    url: 't3-thread://v2/' + encodeURIComponent(environmentId) + '/' + encodeURIComponent(row.id),
    status: row.activityRunStatus ?? (holds && row.status !== 'failed' ? 'waiting' : row.status),
    model: row.modelSelection?.model ?? null, provider: row.modelSelection?.instanceId ?? row.providerInstanceId ?? null,
    settled: row.settledOverride === 'settled', pinned: row.pinnedAt != null,
    snoozed, snoozedUntil: snoozed ? row.snoozedUntil : null,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
    parentThreadId: row.lineage?.parentThreadId ?? null, relationshipToParent: row.lineage?.relationshipToParent ?? null,
    delegatedFrom: row.delegatedFrom ? fields(row.delegatedFrom, ['environmentId','threadId','title']) : null,
    pendingBackgroundTasks: tasks.map(task => fields(task, ['taskId','kind','description','childThreadId'])),
    unread: Boolean(row.latestRunId !== null && row.lastVisitedAt && !['interrupted','cancelled'].includes(row.status) &&
      Number.isFinite(completed) && (!Number.isFinite(visited) || completed > visited)),
    pendingRuntimeRequest: row.pendingRuntimeRequest ? fields(row.pendingRuntimeRequest, ['kind','id']) : null,
    titleRegeneration: row.titleRegeneration ? fields(row.titleRegeneration, ['requestId','startedAt']) : null,
  };
  if (row.visibleItemCount != null) result.itemCount = row.visibleItemCount;
  if (Array.isArray(row.pullRequests)) {
    const visible = row.pullRequests.filter(link => link.source !== 'stack-dismissed');
    result.pullRequestCount = visible.length;
    result.openPullRequestCount = visible.filter(link => !['closed','merged'].includes(link.snapshot?.state)).length;
  }
  return result;
}
function put(map, row) {
  const key = id(row?.id);
  if (row.archivedAt || row.deletedAt) map.delete(key);
  else map.set(key, row);
}
function snapshot(value) {
  check(Array.isArray(value?.projects) && Array.isArray(value.threads) && Array.isArray(value.archivedThreads));
  const data = { sequence: sequence(value.snapshotSequence), projects: new Map(), threads: new Map() };
  for (const project of value.projects) put(data.projects, project);
  for (const row of value.threads) put(data.threads, row);
  return data;
}
function environment(info, data) {
  const { os, arch, machine } = info.platform;
  return {
    environmentId: info.environmentId, label: info.label, role: 'local', machine: os + '/' + arch + ' ' + machine,
    status: 'reachable', projects: Array.from(data.projects.values(), row => fields(row, ['id','title','workspaceRoot'])),
    threads: Array.from(data.threads.values(), row => thread(row, info.environmentId)),
  };
}
function reduce(data, item) {
  if (item.kind === 'synchronized') return false;
  if (item.kind === 'snapshot') {
    // Enrichment-only snapshots carry no changes to the fields this feed exposes.
    if (item.resolvedRepositoryIdentityRoots !== undefined || sequence(item.snapshot.snapshotSequence) <= data.sequence) return false;
    Object.assign(data, snapshot(item.snapshot));
    return true;
  }
  const next = sequence(item.sequence);
  if (next <= data.sequence) return false;
  if (item.kind.startsWith('thread.')) check(['active','archive'].includes(item.location));
  switch (item.kind) {
    case 'project.updated': put(data.projects, item.project); break;
    case 'project.removed': data.projects.delete(id(item.projectId)); break;
    case 'thread.updated':
      if (item.location === 'archive') data.threads.delete(id(item.thread.id));
      else put(data.threads, item.thread);
      break;
    case 'thread.removed':
      if (item.location === 'active') data.threads.delete(id(item.threadId));
      break;
    default: throw new FeedError('decode');
  }
  data.sequence = next;
  return true;
}
function httpCode(status) {
  if ([401,403,4401,4403].includes(status)) return 'auth';
  if ([426,1002].includes(status)) return 'protocol';
  return 'network';
}
function rpcCode(frame) {
  const cause = JSON.stringify(frame);
  if (/auth_invalid|operation_forbidden|ForbiddenError|EnvironmentAuth|unauthorized|missing_credential|invalid_ticket/i.test(cause)) return 'auth';
  if (/ClientProtocolError|unknown request tag|protocol.*(mismatch|version|unsupported|incompatible)/i.test(cause)) return 'protocol';
  return 'network';
}

export function createT3ShellFeed(options) {
  const { tokenFile, t3Bin = 't3', fetch: request = fetch, WebSocketImpl = WebSocket } = options;
  if (!path.isAbsolute(tokenFile)) throw new Error('An absolute token file path is required.');
  const issue = options.issueToken ?? (async () => (await promisify(execFile)(t3Bin,
    ['auth','session','issue','--scope','orchestration:read','--ttl','30d','--label',label,'--token-only'],
    { timeout: 20000 })).stdout.trim());
  const { minMs = 1000, maxMs = 30000 } = options.backoff ?? {};
  let status = { state: 'unconfigured', needsToken: true, lastError: null, lastErrorCode: null,
    lastEventAt: null, sequence: null, reconnectAttempt: 0, origin: resolveT3Origin(options) };
  let started = false;
  let latest = null, saved = null, epoch = 0, timer, controller, socket, finishOpen, unobserve, pendingIssue;
  function change(patch) {
    status = { ...status, ...patch };
    options.onStatus?.({ ...status });
  }
  function cancel() {
    epoch++;
    clearTimeout(timer);
    unobserve?.();
    finishOpen?.();
    controller?.abort();
    socket?.close();
    socket = null;
  }
  function fail(code, token, message = messages[code]) {
    cancel();
    const attempt = status.reconnectAttempt + 1;
    if (token && code !== 'auth') {
      const delay = code === 'protocol' ? maxMs : Math.min(maxMs, minMs * 2 ** Math.min(attempt - 1, 30) * (1 + Math.random()/2));
      timer = setTimeout(() => connect(token), delay);
    }
    change({ state: 'fallback', lastErrorCode: code, lastError: message, needsToken: code === 'auth', reconnectAttempt: attempt });
  }
  async function connect(token) {
    cancel();
    const current = epoch;
    const live = () => current === epoch;
    const origin = resolveT3Origin(options);
    controller = new AbortController();
    const signal = controller.signal;
    change({ state: 'connecting', needsToken: false, lastError: null, lastErrorCode: null, origin });
    async function json(route, init) {
      const res = await request(origin + route, { ...init, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) });
      if (!res.ok) { await res.body?.cancel(); throw new FeedError(httpCode(res.status)); }
      try { return await res.json(); } catch { throw new FeedError('decode'); }
    }
    const headers = { authorization: 'Bearer ' + token, 'x-t3-orchestration-protocol': '2' };
    const shell = (suffix = '') => json('/api/orchestration/shell' + suffix, { headers });
    try {
      const info = await json('/.well-known/t3/environment');
      if (info.orchestrationProtocolVersion !== 2) throw new FeedError('protocol');
      id(info.environmentId);
      check(info.platform);
      const previous = saved?.environmentId === info.environmentId ? saved.data : null;
      const response = await shell(previous ? '?resumeFrom=' + previous.sequence : '');
      let data = previous && response.resumable === true ? previous : snapshot(response);
      const { ticket } = await json('/api/auth/websocket-ticket/rpc', { method: 'POST', headers });
      id(ticket);
      if (!live()) return;
      const url = new URL('/ws', origin);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.search = new URLSearchParams({ orchestrationProtocol: '2', wsTicket: ticket });
      // The WebSocket error event hides the HTTP upgrade status. Undici publishes it here.
      const diagnostics = channel('undici:request:headers');
      let upgradeCode, requestId = 0;
      const observe = event => {
        if (event.request.path === url.pathname + url.search && event.response.statusCode !== 101)
          upgradeCode = httpCode(event.response.statusCode);
      };
      diagnostics.subscribe(observe);
      unobserve = () => { diagnostics.unsubscribe(observe); unobserve = null; };
      const ws = socket = new WebSocketImpl(url.href);
      const send = frame => ws.send(JSON.stringify(frame));
      function subscribe() {
        send({ _tag: 'Request', id: String(++requestId), tag: 'orchestration.subscribeShell',
          payload: { afterSequence: data.sequence, httpSnapshotFallback: true }, headers: [] });
      }
      function publish(reason) {
        const env = environment(info, data);
        latest = env;
        saved = { environmentId: info.environmentId, data };
        change({ state: 'connected', sequence: data.sequence, reconnectAttempt: 0, lastEventAt: new Date().toISOString() });
        if (live()) options.onEnvironment?.(env, { reason, sequence: data.sequence });
      }
      await new Promise(resolve => {
        const timeout = setTimeout(() => { if (live()) fail('network', token); }, 20000);
        finishOpen = () => { clearTimeout(timeout); finishOpen = null; resolve(); };
        ws.onopen = () => {
          if (!live()) return;
          unobserve?.();
          try { subscribe(); publish('snapshot'); finishOpen?.(); }
          catch { fail('decode', token); }
        };
        ws.onerror = () => { if (live()) fail(upgradeCode ?? 'network', token); };
        ws.onclose = event => { if (live()) fail(httpCode(event.code), token); };
        let resyncing = false;
        ws.onmessage = async event => {
          if (!live()) return;
          try {
            const frame = JSON.parse(event.data);
            if (frame._tag === 'Ping') return send({ _tag: 'Pong' });
            if (frame._tag === 'Pong') return;
            if (frame._tag === 'Chunk') {
              send({ _tag: 'Ack', requestId: frame.requestId });
              check(typeof frame.requestId === 'string');
            }
            if (frame.requestId != null && frame.requestId !== String(requestId)) return;
            if (['Defect','ClientProtocolError','Exit'].includes(frame._tag)) {
              if (resyncing && frame._tag === 'Exit' && frame.exit?._tag === 'Success') return;
              throw new FeedError(rpcCode(frame));
            }
            check(frame._tag === 'Chunk' && Array.isArray(frame.values));
            if (resyncing) return;
            // Commit the cursor with the whole chunk, so a bad row cannot corrupt resume.
            const next = { ...data, projects: new Map(data.projects), threads: new Map(data.threads) };
            let changed = false;
            for (const item of frame.values) {
              if (item.kind === 'snapshot-required') {
                resyncing = true;
                let fresh;
                try { fresh = await shell(); } catch (err) { throw new FeedError(err instanceof FeedError ? err.code : 'network'); }
                if (!live()) return;
                data = snapshot(fresh);
                send({ _tag: 'Interrupt', requestId: String(requestId) });
                subscribe();
                resyncing = false;
                publish('resync');
                return;
              }
              if (reduce(next, item)) changed = true;
            }
            if (changed) { data = next; publish('delta'); }
          } catch (err) { if (live()) fail(err instanceof FeedError ? err.code : 'decode', token); }
        };
      });
    } catch (err) { if (live()) fail(err instanceof FeedError ? err.code : 'network', token); }
  }
  function unconfigured() {
    saved = latest = null;
    change({ state: 'unconfigured', needsToken: true, lastError: null, lastErrorCode: null,
      sequence: null, lastEventAt: null, reconnectAttempt: 0 });
  }
  return {
    async start() {
      if (started) return;
      started = true;
      let token;
      try { token = JSON.parse(fs.readFileSync(tokenFile, 'utf8')).token; }
      catch (err) {
        cancel();
        if (err.code === 'ENOENT') unconfigured(); else fail('auth');
        return;
      }
      if (typeof token !== 'string' || !token.trim()) { cancel(); unconfigured(); return; }
      await connect(token);
    },
    stop() { started = false; cancel(); status = { ...status, state: status.needsToken ? 'unconfigured' : 'fallback' }; },
    issueAndConnect() {
      if (pendingIssue) return pendingIssue;
      started = true;
      cancel();
      const current = epoch;
      change({ state: 'connecting', lastError: null, lastErrorCode: null });
      pendingIssue = (async () => {
        try {
          const token = await issue();
          if (current !== epoch) return { ...status };
          if (typeof token !== 'string' || !token.trim()) throw new Error();
          fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
          const temp = tokenFile + '.' + randomUUID();
          try {
            fs.writeFileSync(temp, JSON.stringify({ token, issuedAt: new Date().toISOString(), label }), { mode: 0o600, flag: 'wx' });
            fs.chmodSync(temp, 0o600);
            fs.renameSync(temp, tokenFile);
          } finally { fs.rmSync(temp, { force: true }); }
          await connect(token);
        } catch { if (current === epoch) fail('auth', undefined, 'Could not issue a feed token with the t3 CLI.'); }
        return { ...status };
      })().finally(() => { pendingIssue = null; });
      return pendingIssue;
    },
    async disconnect() { started = false; cancel(); fs.rmSync(tokenFile, { force: true }); unconfigured(); },
    getStatus: () => ({ ...status }), isConnected: () => status.state === 'connected', getEnvironment: () => latest,
  };
}
