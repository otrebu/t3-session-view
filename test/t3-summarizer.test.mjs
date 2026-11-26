import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createT3Summarizer } from '../lib/t3-summarizer.mjs';

function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3sv-sum-'));
  return { dir, file: path.join(dir, 'summaries.json') };
}

function sampleSnapshot() {
  return {
    environments: [
      {
        environmentId: 'env-local',
        label: 'Local',
        role: 'local',
        projects: [{ id: 'p1', title: 'alpha' }],
        threads: [
          {
            threadId: 't1',
            projectId: 'p1',
            title: 'Ship widget dashboard',
            status: 'running',
            settled: false,
            pinned: true,
            updatedAt: '2026-11-26T10:00:00.000Z',
            parentThreadId: null,
            relationshipToParent: null,
          },
          {
            threadId: 't1-sub',
            projectId: 'p1',
            title: 'Subagent check',
            status: 'completed',
            settled: false,
            pinned: false,
            updatedAt: '2026-11-26T09:50:00.000Z',
            parentThreadId: 't1',
            relationshipToParent: 'subagent',
          },
          {
            threadId: 't2',
            projectId: 'p1',
            title: 'Old settled task',
            status: 'completed',
            settled: true,
            pinned: false,
            updatedAt: '2026-11-25T10:00:00.000Z',
            parentThreadId: null,
            relationshipToParent: null,
          },
        ],
      },
      {
        environmentId: 'env-remote',
        label: 'Remote',
        role: 'linked-remote',
        projects: [{ id: 'p2', title: 'beta' }],
        threads: [
          {
            threadId: 't3',
            projectId: 'p2',
            title: 'API sync service',
            status: 'completed',
            settled: false,
            pinned: false,
            updatedAt: '2026-11-26T09:00:00.000Z',
            parentThreadId: null,
            relationshipToParent: null,
          },
        ],
      },
    ],
  };
}

test('summarizeThread launches Scratch helper once, caches with timestamp, reuses with freshContext, and archives', async () => {
  const { dir, file } = makeTempStore();
  try {
    const calls = [];
    let callNum = 0;
    const mcp = {
      async readThread({ threadId, afterPosition }) {
        calls.push({ tool: 'readThread', threadId, afterPosition });
        if (afterPosition === -1) {
          return { items: [{ position: 0, createdBy: 'user', text: 'Build widget dashboard' }] };
        }
        return {
          items: [
            { position: 5, createdBy: 'agent', text: 'Layout done, wiring charts next.', updatedAt: '2026-11-26T10:00:00.000Z' },
          ],
        };
      },
      async callTool(name, args) {
        calls.push({ tool: name, args });
        if (name === 't3_thread_launch') {
          return { threadId: 'scratch-helper-1', runId: 'run-1', model: 'claude-haiku-5-5' };
        }
        if (name === 't3_thread_send') {
          return { runId: 'run-2' };
        }
        if (name === 't3_thread_wait') {
          callNum++;
          return {
            status: 'completed',
            output: {
              headline: callNum === 1 ? 'Layout done, wiring charts' : 'Charts wired, ready for review',
              stage: callNum === 1 ? 'in_progress' : 'review',
              progressPct: callNum === 1 ? 65 : 90,
              summary: 'Main layout is done and charts are being connected.',
              items: [
                { label: 'Layout', status: 'done', note: 'Merged on main' },
                { label: 'Charts', status: 'in_progress', note: 'Connecting live feed' },
              ],
              children: [
                {
                  threadId: 't1-sub',
                  environmentId: 'env-local',
                  title: 'Subagent check',
                  relationship: 'subagent',
                  stage: 'done',
                  progressPct: 100,
                  note: 'Finished verification',
                },
              ],
              waitingOnYou: '',
              nextStep: 'Finish chart tests',
            },
          };
        }
        if (name === 't3_thread_organize') return { ok: true };
        throw new Error(`Unexpected tool: ${name}`);
      },
    };

    const updates = [];
    const sum = createT3Summarizer({
      storeFile: file,
      mcp,
      getSnapshot: sampleSnapshot,
      onUpdate: (entries) => updates.push(entries),
    });

    // 1. First run creates Scratch helper, waits, archives, stores with timestamp
    const first = await sum.summarizeThread({ environmentId: 'env-local', threadId: 't1' });
    assert.equal(first.cached, false);
    assert.equal(first.entry.data.progressPct, 65);
    assert.equal(first.entry.data.stage, 'in_progress');
    assert.equal(first.entry.data.children.length, 1);
    assert.equal(first.entry.data.children[0].threadId, 't1-sub');
    assert.ok(calls.some((c) => c.tool === 'readThread' && c.threadId === 't1-sub'));
    assert.ok(Date.parse(first.entry.generatedAt) > 0);
    assert.equal(sum.getHelperThreadId(), 'scratch-helper-1');
    assert.ok(calls.some((c) => c.tool === 't3_thread_launch' && c.args.scratch === true));
    assert.ok(calls.some((c) => c.tool === 't3_thread_organize' && c.args.action === 'archive' && c.args.threadId === 'scratch-helper-1'));
    assert.equal(updates.length, 1);

    // 2. Non-forced call returns cached summary without hitting MCP
    const countBefore = calls.length;
    const second = await sum.summarizeThread({ environmentId: 'env-local', threadId: 't1', force: false });
    assert.equal(second.cached, true);
    assert.equal(calls.length, countBefore);

    // 3. Forced refresh reuses helper with freshContext:true and appends previous summary to history
    const third = await sum.summarizeThread({ environmentId: 'env-local', threadId: 't1', force: true });
    assert.equal(third.cached, false);
    assert.equal(third.entry.data.progressPct, 90);
    assert.equal(third.entry.history.length, 1);
    assert.equal(third.entry.history[0].progressPct, 65);
    assert.ok(calls.some((c) => c.tool === 't3_thread_send' && c.args.freshContext === true && c.args.threadId === 'scratch-helper-1'));

    // 4. Persisted to disk cleanly
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(persisted.helperThreadId, 'scratch-helper-1');
    assert.equal(persisted.entries['thread:env-local:t1'].data.progressPct, 90);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('summarizeOverview aggregates active root tracks across environments and falls back to assistant JSON text', async () => {
  const { dir, file } = makeTempStore();
  try {
    const readIds = [];
    const mcp = {
      async readThread({ threadId, afterPosition }) {
        if (threadId === 'scratch-helper-2') {
          return {
            items: [
              {
                position: 1,
                type: 'assistant_message',
                text: '```json\n' + JSON.stringify({
                  headline: 'Two active tracks moving smoothly',
                  overallProgressPct: 75,
                  summary: 'Widget dashboard is running locally and API sync is ready on Remote.',
                  tracks: [
                    {
                      threadId: 't1',
                      environmentId: 'env-local',
                      title: 'Ship widget dashboard',
                      stage: 'in_progress',
                      progressPct: 60,
                      summary: 'Wiring charts now.',
                      waitingOnYou: '',
                      nextStep: 'Review chart layout',
                    },
                    {
                      threadId: 't3',
                      environmentId: 'env-remote',
                      title: 'API sync service',
                      stage: 'waiting_on_you',
                      progressPct: 90,
                      summary: 'Ready to deploy.',
                      waitingOnYou: 'Approve deploy',
                      nextStep: 'Deploy to prod',
                    },
                  ],
                }) + '\n```',
              },
            ],
          };
        }
        if (afterPosition === -1) readIds.push(threadId);
        return { items: [{ position: 0, createdBy: 'user', text: `Goal for ${threadId}` }] };
      },
      async callTool(name) {
        if (name === 't3_thread_launch') return { threadId: 'scratch-helper-2', runId: 'run-ov' };
        if (name === 't3_thread_wait') return { status: 'completed', output: null };
        if (name === 't3_thread_organize') return { ok: true };
        throw new Error(`Unexpected tool: ${name}`);
      },
    };

    const sum = createT3Summarizer({
      storeFile: file,
      mcp,
      getSnapshot: sampleSnapshot,
      getEnvironmentAliases: () => ({ 'env-local': 'Laptop', 'env-remote': 'Studio' }),
    });

    const res = await sum.summarizeOverview();
    assert.equal(res.cached, false);
    // Should include t1 (active local root) and t3 (active remote root), NOT t1-sub (subagent) or t2 (settled)
    assert.deepEqual(readIds.sort(), ['t1', 't3']);
    assert.equal(res.entry.data.overallProgressPct, 75);
    assert.equal(res.entry.data.tracks.length, 2);
    assert.equal(res.entry.data.tracks[0].machine, 'Laptop');
    assert.equal(res.entry.data.tracks[1].machine, 'Studio');
    assert.equal(res.entry.data.tracks[1].waitingOnYou, 'Approve deploy');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
