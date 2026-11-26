// On-demand status summarizer ("side chat" via one reusable T3 Scratch thread).
// Zero npm dependencies: node: built-ins only.
//
// Reads recent messages from target thread(s) via t3_thread_read, sends a single
// standardized prompt with freshContext:true + outputSchema to a dedicated Scratch
// helper thread, waits for structured JSON output, archives the helper thread so
// T3's sidebar stays clean, and stores timestamped summaries in data/summaries.json.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const HELPER_TITLE = 'T3 Session View · Status Summarizer';
const DEFAULT_MODEL_SELECTION = {
  provider: 'claudeAgent',
  model: 'claude-haiku-5-5',
  options: { effort: 'low' },
};
const MAX_HISTORY = 8;
const WAIT_SLICE_MS = 25000;
const WAIT_HTTP_TIMEOUT_MS = 35000;
const TOTAL_WAIT_MS = 95000;
const STAGES = new Set(['planning', 'in_progress', 'blocked', 'waiting_on_you', 'review', 'done', 'paused']);
const ITEM_STATUSES = new Set(['done', 'in_progress', 'waiting', 'blocked', 'todo']);

export const THREAD_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'stage', 'progressPct', 'summary', 'items', 'children', 'waitingOnYou', 'nextStep'],
  properties: {
    headline: { type: 'string', description: 'Short plain-English 1-line status (under 90 chars).' },
    stage: {
      type: 'string',
      enum: ['planning', 'in_progress', 'blocked', 'waiting_on_you', 'review', 'done', 'paused'],
    },
    progressPct: { type: 'integer', minimum: 0, maximum: 100 },
    summary: { type: 'string', description: '2-3 simple, jargon-free sentences explaining where this thread and its children stand right now.' },
    items: {
      type: 'array',
      description: '3 to 6 concise workstream or milestone rows for this thread.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'status', 'note'],
        properties: {
          label: { type: 'string' },
          status: { type: 'string', enum: ['done', 'in_progress', 'waiting', 'blocked', 'todo'] },
          note: { type: 'string' },
        },
      },
    },
    children: {
      type: 'array',
      description: 'Progress breakdown for each child/subagent/launched thread provided in the input (empty array if none).',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['threadId', 'environmentId', 'title', 'stage', 'progressPct', 'note'],
        properties: {
          threadId: { type: 'string' },
          environmentId: { type: 'string' },
          title: { type: 'string' },
          relationship: { type: 'string' },
          stage: { type: 'string', enum: ['planning', 'in_progress', 'blocked', 'waiting_on_you', 'review', 'done', 'paused'] },
          progressPct: { type: 'integer', minimum: 0, maximum: 100 },
          note: { type: 'string', description: 'Short 1-line plain-English status of this child thread.' },
        },
      },
    },
    waitingOnYou: { type: 'string', description: 'What decision or action is needed from the user, or empty string if none.' },
    nextStep: { type: 'string', description: 'One short concrete next step.' },
  },
};

export const OVERVIEW_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'overallProgressPct', 'summary', 'tracks'],
  properties: {
    headline: { type: 'string', description: 'Short plain-English 1-line status across active work (under 100 chars).' },
    overallProgressPct: { type: 'integer', minimum: 0, maximum: 100 },
    summary: { type: 'string', description: '2-3 simple sentences explaining where everything stands overall.' },
    tracks: {
      type: 'array',
      description: 'One concise entry for each active session track provided in the input.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['threadId', 'environmentId', 'title', 'stage', 'progressPct', 'summary', 'waitingOnYou', 'nextStep'],
        properties: {
          threadId: { type: 'string' },
          environmentId: { type: 'string' },
          title: { type: 'string' },
          machine: { type: 'string' },
          project: { type: 'string' },
          stage: { type: 'string', enum: ['planning', 'in_progress', 'blocked', 'waiting_on_you', 'review', 'done', 'paused'] },
          progressPct: { type: 'integer', minimum: 0, maximum: 100 },
          summary: { type: 'string', description: '1-2 simple sentences on what is done and where it is right now.' },
          waitingOnYou: { type: 'string', description: 'Empty string if nothing is needed from the user.' },
          nextStep: { type: 'string' },
        },
      },
    },
  },
};

function clampPct(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function cleanStr(value, maxLen = 600) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

function truncateText(text, maxLen = 700) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

async function writeFileAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    await fsp.chmod(tmp, 0o600);
    await fsp.rename(tmp, file);
    await fsp.chmod(file, 0o600);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function loadStore(file) {
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          helperThreadId: typeof parsed.helperThreadId === 'string' ? parsed.helperThreadId : null,
          entries: parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {},
        };
      }
    }
  } catch {
    // start fresh on corrupt file
  }
  return { helperThreadId: null, entries: {} };
}

function parseJsonLoose(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Try fenced JSON block or first {...} span
  }
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      return JSON.parse(fence[1].trim());
    } catch {}
  }
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try {
      return JSON.parse(trimmed.slice(first, last + 1));
    } catch {}
  }
  return null;
}

function normalizeThreadOutput(raw, fallbackTitle, contextChildren = []) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const stage = STAGES.has(obj.stage) ? obj.stage : 'in_progress';
  const items = Array.isArray(obj.items)
    ? obj.items
        .filter((it) => it && typeof it === 'object' && typeof it.label === 'string' && it.label.trim())
        .slice(0, 8)
        .map((it) => ({
          label: cleanStr(it.label, 120),
          status: ITEM_STATUSES.has(it.status) ? it.status : 'in_progress',
          note: cleanStr(it.note || '', 220),
        }))
    : [];
  const childById = new Map(contextChildren.map((c) => [c.threadId, c]));
  const children = Array.isArray(obj.children)
    ? obj.children
        .filter((ch) => ch && typeof ch === 'object')
        .slice(0, 16)
        .map((ch) => {
          const ctx = childById.get(ch.threadId) || null;
          const chStage = STAGES.has(ch.stage) ? ch.stage : 'in_progress';
          return {
            threadId: cleanStr(ch.threadId || ctx?.threadId || '', 200),
            environmentId: cleanStr(ch.environmentId || ctx?.environmentId || '', 120),
            title: cleanStr(ch.title || ctx?.title || 'Child thread', 140),
            relationship: cleanStr(ch.relationship || ctx?.relationshipToParent || 'subagent', 32),
            machine: cleanStr(ctx?.machine || '', 60),
            stage: chStage,
            progressPct: clampPct(ch.progressPct, chStage === 'done' ? 100 : 50),
            note: cleanStr(ch.note || '', 240),
          };
        })
    : [];
  return {
    headline: cleanStr(obj.headline || fallbackTitle || 'Session status', 140),
    stage,
    progressPct: clampPct(obj.progressPct, stage === 'done' ? 100 : 50),
    summary: cleanStr(obj.summary || '', 900),
    items,
    children,
    waitingOnYou: cleanStr(obj.waitingOnYou || '', 300),
    nextStep: cleanStr(obj.nextStep || '', 240),
  };
}

function normalizeOverviewOutput(raw, contextTracks) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const byId = new Map(contextTracks.map((t) => [`${t.environmentId}:${t.threadId}`, t]));
  const byTid = new Map(contextTracks.map((t) => [t.threadId, t]));
  const rawTracks = Array.isArray(obj.tracks) ? obj.tracks : [];
  const tracks = rawTracks
    .filter((tr) => tr && typeof tr === 'object')
    .slice(0, 16)
    .map((tr) => {
      const ctx = byId.get(`${tr.environmentId}:${tr.threadId}`) || byTid.get(tr.threadId) || null;
      const stage = STAGES.has(tr.stage) ? tr.stage : 'in_progress';
      return {
        threadId: cleanStr(tr.threadId || ctx?.threadId || '', 200),
        environmentId: cleanStr(tr.environmentId || ctx?.environmentId || '', 120),
        title: cleanStr(tr.title || ctx?.title || 'Thread', 140),
        machine: cleanStr(tr.machine || ctx?.machine || '', 60),
        project: cleanStr(tr.project || ctx?.project || '', 80),
        stage,
        progressPct: clampPct(tr.progressPct, stage === 'done' ? 100 : 50),
        summary: cleanStr(tr.summary || '', 420),
        waitingOnYou: cleanStr(tr.waitingOnYou || '', 240),
        nextStep: cleanStr(tr.nextStep || '', 220),
      };
    });

  const avgPct = tracks.length
    ? Math.round(tracks.reduce((sum, t) => sum + t.progressPct, 0) / tracks.length)
    : 0;

  return {
    headline: cleanStr(obj.headline || 'Active work status', 140),
    overallProgressPct: clampPct(obj.overallProgressPct, avgPct),
    summary: cleanStr(obj.summary || '', 900),
    tracks,
  };
}

function formatMessagesForPrompt(firstItem, recentItems) {
  const lines = [];
  const seen = new Set();
  if (firstItem && firstItem.text) {
    seen.add(firstItem.itemId || firstItem.position);
    lines.push(`[INITIAL GOAL · ${firstItem.createdBy || firstItem.type || 'user'}]: ${truncateText(firstItem.text, 650)}`);
  }
  const ordered = [...(recentItems || [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  for (const item of ordered) {
    const key = item.itemId || item.position;
    if (seen.has(key)) continue;
    seen.add(key);
    const text = truncateText(item.text || item.content || '', 650);
    if (!text) continue;
    const who = item.createdBy || item.type || 'message';
    const when = item.updatedAt ? ` (${item.updatedAt.slice(0, 16).replace('T', ' ')})` : '';
    lines.push(`[${who}${when}]: ${text}`);
  }
  return lines.join('\n');
}

function buildThreadPrompt(context) {
  const childBlocks = context.children.length
    ? context.children
        .map((c, idx) => {
          const lines = [
            `  ${idx + 1}. ${c.title}`,
            `     threadId: ${c.threadId} | environmentId: ${c.environmentId} | role: ${c.relationshipToParent || 'subagent'} | status: ${c.status}${c.machine && c.machine !== context.machine ? ` | machine: ${c.machine}` : ''}`,
          ];
          if (c.excerpt) lines.push(`     recent: ${truncateText(c.excerpt, 360)}`);
          return lines.join('\n');
        })
        .join('\n')
    : '(none)';

  return [
    'Summarize where this thread AND its child/subagent threads currently stand in plain, simple language.',
    'Do NOT run shell commands, do NOT inspect files, and do NOT call any tools other than t3_submit_output.',
    'Estimate progressPct realistically (0-100) from what was requested vs completed. Keep every field short, clear, and scannable.',
    'In the `children` array, include one entry per child thread listed below (preserving exact threadId and environmentId), or [] if there are none.',
    '',
    `Thread: ${context.title}`,
    `Machine: ${context.machine} | Project: ${context.project} | Status: ${context.status}${context.settled ? ' (settled)' : ''}${context.pinned ? ' (pinned)' : ''}`,
    `Updated: ${context.updatedAt || 'unknown'} | Open PRs: ${context.openPullRequestCount || 0}/${context.pullRequestCount || 0}`,
    '',
    `Child / subagent threads (${context.children.length} shown of ${context.totalDescendants} total):`,
    childBlocks,
    '',
    'Main thread conversation excerpts (goal + most recent turns):',
    context.excerpt || '(no messages yet)',
    '',
    'Submit the structured JSON via t3_submit_output matching the required schema.',
  ].join('\n');
}

function buildOverviewPrompt(tracks) {
  const blocks = tracks.map((t, idx) => {
    const subSummary = t.childCount > 0
      ? `Subagents: ${t.childCount} total (${t.liveChildCount} live, ${t.doneChildCount} finished)`
      : 'Subagents: none';
    return [
      `### Track ${idx + 1}: ${t.title}`,
      `threadId: ${t.threadId}`,
      `environmentId: ${t.environmentId}`,
      `machine: ${t.machine} | project: ${t.project} | status: ${t.status} | updatedAt: ${t.updatedAt || 'unknown'}`,
      subSummary,
      'Excerpts:',
      t.excerpt || '(no messages)',
    ].join('\n');
  });

  return [
    'Produce a crisp, plain-English "where things are right now" progress breakdown across these active T3 Code sessions.',
    'Do NOT run shell commands, do NOT inspect files, and do NOT call any tools other than t3_submit_output.',
    'Include one track entry per session below (preserve exact threadId and environmentId), with a realistic 0-100 progressPct, stage, 1-2 simple sentences, anything waiting on the user, and one short next step.',
    '',
    ...blocks,
    '',
    'Submit the structured JSON via t3_submit_output matching the required schema.',
  ].join('\n');
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export function createT3Summarizer(options = {}) {
  const {
    storeFile,
    mcp,
    getSnapshot,
    getEnvironmentAliases = () => ({}),
    modelSelection = DEFAULT_MODEL_SELECTION,
    onUpdate = () => {},
    logger = console,
  } = options;

  if (!storeFile || typeof storeFile !== 'string') throw new TypeError('createT3Summarizer: storeFile is required');
  if (!mcp) throw new TypeError('createT3Summarizer: mcp is required');

  const store = loadStore(storeFile);
  let helperQueue = Promise.resolve();
  const inflightByKey = new Map();

  function getHelperThreadId() {
    return store.helperThreadId;
  }

  function list() {
    const out = {};
    for (const [key, entry] of Object.entries(store.entries)) {
      out[key] = entry;
    }
    return out;
  }

  function get(key) {
    return store.entries[key] || null;
  }

  async function saveStore() {
    await writeFileAtomic(storeFile, store);
  }

  function envDisplayName(env) {
    const aliases = getEnvironmentAliases() || {};
    return aliases[env.environmentId] || env.label || env.role || 'Machine';
  }

  function projectTitle(env, projectId) {
    const p = (env.projects || []).find((pr) => pr.id === projectId);
    return p?.title || 'workspace';
  }

  async function readExcerpt(environmentId, threadId, recentLimit = 12) {
    let firstItem = null;
    let recentItems = [];
    try {
      const [firstRes, recentRes] = await Promise.all([
        mcp.readThread({ environmentId, threadId, afterPosition: -1, limit: 1, maxCharsPerItem: 900 }).catch(() => null),
        mcp.readThread({ environmentId, threadId, limit: recentLimit, maxCharsPerItem: 900 }),
      ]);
      firstItem = Array.isArray(firstRes?.items) ? firstRes.items[0] || null : null;
      recentItems = Array.isArray(recentRes?.items) ? recentRes.items : [];
    } catch (err) {
      logger?.warn?.(`[t3-summarizer] readThread failed for ${threadId}: ${err.message}`);
    }
    return formatMessagesForPrompt(firstItem, recentItems);
  }

  function enqueueHelper(fn) {
    const run = helperQueue.then(fn, fn);
    helperQueue = run.then(() => {}, () => {});
    return run;
  }

  async function waitForResult(threadId, runId) {
    const deadline = Date.now() + TOTAL_WAIT_MS;
    let lastWait = null;
    while (Date.now() < deadline) {
      const remaining = Math.max(1000, Math.min(WAIT_SLICE_MS, deadline - Date.now()));
      lastWait = await mcp.callTool(
        't3_thread_wait',
        {
          threadId,
          ...(runId ? { runId } : {}),
          untilOutput: true,
          timeoutMs: remaining,
        },
        { timeoutMs: WAIT_HTTP_TIMEOUT_MS },
      );
      if (lastWait?.output !== undefined && lastWait?.output !== null) {
        return { output: lastWait.output, wait: lastWait };
      }
      const status = lastWait?.status || lastWait?.run?.status || '';
      if (['completed', 'idle', 'failed', 'interrupted', 'cancelled'].includes(status) && !lastWait?.timedOut) {
        break;
      }
    }

    // Fallback: inspect last assistant message in case provider wrote JSON text directly
    try {
      const read = await mcp.readThread({ threadId, limit: 4, maxCharsPerItem: 8000 });
      const items = Array.isArray(read?.items) ? read.items : [];
      const assistant = [...items]
        .reverse()
        .find((it) => it.type === 'assistant_message' || it.createdBy === 'agent');
      if (assistant?.text) {
        const parsed = parseJsonLoose(assistant.text);
        if (parsed) return { output: parsed, wait: lastWait };
        return { output: { summary: assistant.text }, wait: lastWait };
      }
    } catch {
      // ignore fallback read error
    }

    throw new Error('Summary side-chat did not return a result in time.');
  }

  async function runSideChat(prompt, outputSchema) {
    return enqueueHelper(async () => {
      let threadId = store.helperThreadId;
      let runId = null;

      const launchFresh = async () => {
        const baseArgs = {
          scratch: true,
          title: HELPER_TITLE,
          message: prompt,
          outputSchema,
        };
        let res;
        try {
          res = await mcp.callTool(
            't3_thread_launch',
            modelSelection ? { ...baseArgs, modelSelection } : baseArgs,
            { timeoutMs: 25000 },
          );
        } catch (err) {
          // If the preferred fast model isn't available on this machine, fall back to T3's default model.
          if (!modelSelection || err.code === 'needs_auth') throw err;
          res = await mcp.callTool('t3_thread_launch', baseArgs, { timeoutMs: 25000 });
        }
        const createdId = res?.threadId || res?.thread?.threadId;
        if (!createdId) throw new Error('t3_thread_launch returned no threadId.');
        store.helperThreadId = createdId;
        await saveStore();
        return {
          threadId: createdId,
          runId: res?.runId || res?.run?.runId || null,
          modelUsed: res?.model || modelSelection?.model || null,
        };
      };

      let modelUsed = modelSelection?.model || null;
      if (threadId) {
        try {
          // Unarchive before sending (no-op if already unarchived), then run with freshContext.
          await mcp.callTool('t3_thread_organize', { action: 'unarchive', threadId }, { timeoutMs: 10000 }).catch(() => {});
          const sent = await mcp.callTool(
            't3_thread_send',
            {
              threadId,
              message: prompt,
              freshContext: true,
              mode: 'queue',
              outputSchema,
            },
            { timeoutMs: 25000 },
          );
          runId = sent?.runId || sent?.run?.runId || null;
        } catch (err) {
          if (err.code === 'needs_auth') throw err;
          // Saved helper thread was deleted or unavailable: spin up a fresh Scratch helper once.
          const created = await launchFresh();
          threadId = created.threadId;
          runId = created.runId;
          modelUsed = created.modelUsed;
        }
      } else {
        const created = await launchFresh();
        threadId = created.threadId;
        runId = created.runId;
        modelUsed = created.modelUsed;
      }

      try {
        const { output } = await waitForResult(threadId, runId);
        return { output, modelUsed };
      } finally {
        // Keep T3's sidebar clean by archiving the helper thread right after reading its reply.
        if (threadId) {
          await mcp.callTool('t3_thread_organize', { action: 'archive', threadId }, { timeoutMs: 10000 }).catch(() => {});
        }
      }
    });
  }

  function recordEntry(key, nextPayload) {
    const prev = store.entries[key];
    const history = [];
    if (prev) {
      history.push({
        generatedAt: prev.generatedAt,
        headline: prev.data?.headline || '',
        progressPct: prev.data?.progressPct ?? prev.data?.overallProgressPct ?? null,
        stage: prev.data?.stage || null,
        summary: prev.data?.summary || '',
      });
      if (Array.isArray(prev.history)) {
        history.push(...prev.history);
      }
    }
    const entry = {
      ...nextPayload,
      history: history.slice(0, MAX_HISTORY),
    };
    store.entries[key] = entry;
    return entry;
  }

  async function summarizeThread({ environmentId, threadId, force = false } = {}) {
    if (!environmentId || !threadId) {
      const err = new Error('environmentId and threadId are required.');
      err.code = 'bad_request';
      throw err;
    }
    const key = `thread:${environmentId}:${threadId}`;
    if (!force && store.entries[key]) {
      return { entry: store.entries[key], cached: true };
    }
    if (inflightByKey.has(key)) return inflightByKey.get(key);

    const task = (async () => {
      const snapshot = getSnapshot?.();
      const env = (snapshot?.environments || []).find((e) => e.environmentId === environmentId);
      const thread = (env?.threads || []).find((t) => t.threadId === threadId);
      if (!env || !thread) {
        const err = new Error('Unknown environmentId or threadId');
        err.code = 'not_found';
        throw err;
      }

      // Collect all descendants of this thread across local & cross-machine delegated links
      const allByParent = new Map();
      for (const e of snapshot?.environments || []) {
        const machineName = envDisplayName(e);
        for (const t of e.threads || []) {
          if (t.threadId === store.helperThreadId) continue;
          const pid = t.parentThreadId || t.delegatedFrom?.threadId || null;
          if (!pid) continue;
          if (!allByParent.has(pid)) allByParent.set(pid, []);
          allByParent.get(pid).push({
            ...t,
            environmentId: e.environmentId,
            machine: machineName,
          });
        }
      }

      const descendants = [];
      const seenDesc = new Set([threadId]);
      const queue = [{ id: threadId, depth: 0 }];
      while (queue.length) {
        const cur = queue.shift();
        for (const ch of allByParent.get(cur.id) || []) {
          if (seenDesc.has(ch.threadId)) continue;
          seenDesc.add(ch.threadId);
          descendants.push({ ...ch, depth: cur.depth + 1 });
          queue.push({ id: ch.threadId, depth: cur.depth + 1 });
        }
      }

      const liveSet = new Set(['running', 'waiting', 'starting', 'preparing', 'queued', 'failed']);
      descendants.sort((a, b) => {
        const aLive = liveSet.has(a.status) ? 1 : 0;
        const bLive = liveSet.has(b.status) ? 1 : 0;
        if (aLive !== bLive) return bLive - aLive;
        if (a.depth !== b.depth) return a.depth - b.depth;
        return (b.updatedAt || '').localeCompare(a.updatedAt || '');
      });

      let latestUpdatedAt = thread.updatedAt || null;
      for (const d of descendants) {
        if (d.updatedAt && (!latestUpdatedAt || d.updatedAt > latestUpdatedAt)) {
          latestUpdatedAt = d.updatedAt;
        }
      }

      const topChildren = descendants.slice(0, 10);
      const [excerpt, enrichedChildren] = await Promise.all([
        readExcerpt(environmentId, threadId, 14),
        mapWithConcurrency(topChildren, 4, async (c) => {
          const childExcerpt = await readExcerpt(c.environmentId, c.threadId, 3);
          return {
            environmentId: c.environmentId,
            threadId: c.threadId,
            title: c.title || c.threadId,
            status: c.status || 'idle',
            relationshipToParent: c.relationshipToParent || (c.delegatedFrom ? 'delegated' : 'subagent'),
            machine: c.machine,
            updatedAt: c.updatedAt || null,
            excerpt: childExcerpt,
          };
        }),
      ]);

      const context = {
        environmentId,
        threadId,
        title: thread.title || threadId,
        machine: envDisplayName(env),
        project: projectTitle(env, thread.projectId),
        status: thread.status || 'idle',
        settled: Boolean(thread.settled),
        pinned: Boolean(thread.pinned),
        updatedAt: latestUpdatedAt,
        pullRequestCount: thread.pullRequestCount || 0,
        openPullRequestCount: thread.openPullRequestCount || 0,
        totalDescendants: descendants.length,
        children: enrichedChildren,
        excerpt,
      };

      const prompt = buildThreadPrompt(context);
      const { output, modelUsed } = await runSideChat(prompt, THREAD_SUMMARY_SCHEMA);
      const normalized = normalizeThreadOutput(output, context.title, enrichedChildren);

      const entry = recordEntry(key, {
        key,
        scope: 'thread',
        environmentId,
        threadId,
        title: context.title,
        machine: context.machine,
        project: context.project,
        generatedAt: new Date().toISOString(),
        sourceUpdatedAt: latestUpdatedAt,
        model: modelUsed,
        data: normalized,
      });

      await saveStore();
      onUpdate(list());
      return { entry, cached: false };
    })().finally(() => {
      inflightByKey.delete(key);
    });

    inflightByKey.set(key, task);
    return task;
  }

  async function summarizeOverview({ force = false, machine = 'all', scope = 'active' } = {}) {
    const key = machine && machine !== 'all' ? `overview:${machine}` : 'overview';
    if (!force && store.entries[key]) {
      return { entry: store.entries[key], cached: true };
    }
    if (inflightByKey.has(key)) return inflightByKey.get(key);

    const task = (async () => {
      const snapshot = getSnapshot?.();
      const envs = (snapshot?.environments || []).filter(
        (e) => !machine || machine === 'all' || e.environmentId === machine,
      );

      const liveSet = new Set(['running', 'waiting', 'starting', 'preparing', 'queued']);
      const candidates = [];
      let latestUpdatedAt = null;

      for (const env of envs) {
        const all = env.threads || [];
        const byId = new Map(all.map((t) => [t.threadId, t]));
        const childMap = new Map();
        for (const t of all) {
          if (t.parentThreadId && byId.has(t.parentThreadId)) {
            if (!childMap.has(t.parentThreadId)) childMap.set(t.parentThreadId, []);
            childMap.get(t.parentThreadId).push(t);
          }
        }

        for (const t of all) {
          if (t.threadId === store.helperThreadId) continue;
          if (scope === 'live' && !liveSet.has(t.status)) continue;
          if (scope !== 'all' && t.settled) continue;
          // Focus on top-level tracks (plus independent launched/forked threads); subagents roll up into their parent
          const isSub = t.relationshipToParent === 'subagent' && t.parentThreadId && byId.has(t.parentThreadId);
          if (isSub) continue;

          const kids = childMap.get(t.threadId) || [];
          const liveChildCount = kids.filter((c) => liveSet.has(c.status)).length;
          if (t.updatedAt && (!latestUpdatedAt || t.updatedAt > latestUpdatedAt)) {
            latestUpdatedAt = t.updatedAt;
          }
          candidates.push({
            environmentId: env.environmentId,
            threadId: t.threadId,
            title: t.title || t.threadId,
            machine: envDisplayName(env),
            project: projectTitle(env, t.projectId),
            status: t.status || 'idle',
            updatedAt: t.updatedAt || null,
            pinned: Boolean(t.pinned),
            childCount: kids.length,
            liveChildCount,
            doneChildCount: kids.length - liveChildCount,
          });
        }
      }

      // Prioritize live > pinned > most recently updated, cap at 12 tracks for fast concise briefing
      candidates.sort((a, b) => {
        const aLive = liveSet.has(a.status) || a.liveChildCount > 0 ? 1 : 0;
        const bLive = liveSet.has(b.status) || b.liveChildCount > 0 ? 1 : 0;
        if (aLive !== bLive) return bLive - aLive;
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return (b.updatedAt || '').localeCompare(a.updatedAt || '');
      });
      const selected = candidates.slice(0, 12);

      if (!selected.length) {
        const entry = recordEntry(key, {
          key,
          scope: 'overview',
          machine: machine || 'all',
          generatedAt: new Date().toISOString(),
          sourceUpdatedAt: null,
          model: null,
          data: {
            headline: 'No active sessions right now',
            overallProgressPct: 100,
            summary: 'There are currently no active sessions to summarize.',
            tracks: [],
          },
        });
        await saveStore();
        onUpdate(list());
        return { entry, cached: false };
      }

      const enriched = await mapWithConcurrency(selected, 4, async (track) => {
        const excerpt = await readExcerpt(track.environmentId, track.threadId, 4);
        return { ...track, excerpt };
      });

      const prompt = buildOverviewPrompt(enriched);
      const { output, modelUsed } = await runSideChat(prompt, OVERVIEW_SUMMARY_SCHEMA);
      const normalized = normalizeOverviewOutput(output, enriched);

      const entry = recordEntry(key, {
        key,
        scope: 'overview',
        machine: machine || 'all',
        generatedAt: new Date().toISOString(),
        sourceUpdatedAt: latestUpdatedAt,
        model: modelUsed,
        data: normalized,
      });

      await saveStore();
      onUpdate(list());
      return { entry, cached: false };
    })().finally(() => {
      inflightByKey.delete(key);
    });

    inflightByKey.set(key, task);
    return task;
  }

  return {
    getHelperThreadId,
    list,
    get,
    summarizeThread,
    summarizeOverview,
  };
}
