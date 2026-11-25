import { webmcp } from '/webmcp.js';

const VIEW_PATHS = {
  v1: '/views/v1-outline.js',
  v2: '/views/v2-graph.js',
  v3: '/views/v3-columns.js',
};

const DEFAULT_FILTERS = {
  subagents: 'all', // 'all' | 'live-only' | 'none'
  machine: 'all',   // 'all' | environmentId
  status: 'any',    // 'any' | 'running' | 'waiting' | 'pinned' | 'has-pr'
  recency: 'any',   // 'any' | '1h' | '24h' | '7d'
};

const RECENCY_MS = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

function loadSavedFilters() {
  try {
    const raw = localStorage.getItem('t3-filters');
    if (raw) return { ...DEFAULT_FILTERS, ...JSON.parse(raw) };
  } catch {}
  return { ...DEFAULT_FILTERS };
}

const state = {
  snapshot: null,
  environmentAliases: {},
  hasControlThread: false,
  pendingActions: [],
  filter: localStorage.getItem('t3-scope') || 'active', // 'live' | 'active' | 'all'
  filters: loadSavedFilters(),
  search: '',
  viewId: resolveInitialView(),
  activeInstance: null,
};

const stage = document.getElementById('view-stage');
const searchInput = document.getElementById('global-search');
const countPill = document.getElementById('count-pill');
const sseDot = document.getElementById('sse-dot');
const toastEl = document.getElementById('toast');
const filterBtn = document.getElementById('filter-btn');
const filterPop = document.getElementById('filter-pop');
const filterBadge = document.getElementById('filter-badge');
const fpMachines = document.getElementById('fp-machines');
const fpMeta = document.getElementById('fp-meta');
const fpReset = document.getElementById('fp-reset');
const pendingAnchor = document.getElementById('pending-anchor');
const pendingBtn = document.getElementById('pending-btn');
const pendingPop = document.getElementById('pending-pop');
const pendingLabel = document.getElementById('pending-label');
const pendingList = document.getElementById('pending-list');
const pendingCopy = document.getElementById('pending-copy');
const pendingClear = document.getElementById('pending-clear');
const ctxMenu = document.getElementById('ctx-menu');
const modalBackdrop = document.getElementById('modal-backdrop');
const modalCard = document.getElementById('modal-card');
let toastTimer = null;

function resolveInitialView() {
  const hash = (location.hash || '').replace('#', '').trim();
  if (VIEW_PATHS[hash]) return hash;
  const saved = localStorage.getItem('t3-view');
  if (VIEW_PATHS[saved]) return saved;
  return 'v1';
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1800);
}

function getAllThreads(snap = state.snapshot) {
  if (!snap) return [];
  const out = [];
  for (const env of snap.environments || []) {
    for (const t of env.threads || []) {
      out.push({ ...t, _env: env });
    }
  }
  return out;
}

function isSubagentThread(t) {
  return Boolean(
    t.parentThreadId ||
    t.relationshipToParent === 'subagent' ||
    t.delegatedFrom
  );
}

function isLiveStatus(status) {
  return status === 'running' || status === 'waiting';
}

function countExtraFilters() {
  let n = 0;
  for (const [k, def] of Object.entries(DEFAULT_FILTERS)) {
    if (state.filters[k] !== def) n++;
  }
  return n;
}

function buildFilteredSnapshot() {
  if (!state.snapshot) return null;

  const now = Date.now();
  const maxAge = RECENCY_MS[state.filters.recency] || null;

  // Global thread index across all environments so cross-machine delegatedFrom parents are resolved
  const globalById = new Map();
  for (const env of state.snapshot.environments || []) {
    for (const t of env.threads || []) {
      globalById.set(t.threadId, t);
    }
  }

  function hasSettledAncestor(t) {
    let curPid = t.parentThreadId || t.delegatedFrom?.threadId || null;
    const seen = new Set([t.threadId]);
    while (curPid && !seen.has(curPid)) {
      seen.add(curPid);
      const parent = globalById.get(curPid);
      if (!parent) break;
      if (parent.settled) return true;
      curPid = parent.parentThreadId || parent.delegatedFrom?.threadId || null;
    }
    return false;
  }

  const environments = (state.snapshot.environments || [])
    .filter((env) => state.filters.machine === 'all' || env.environmentId === state.filters.machine)
    .map((env) => {
      const threads = env.threads || [];
      const byId = new Map(threads.map((t) => [t.threadId, t]));

      // Step 1: Decide which threads directly match the scope + extra filters
      const matched = new Set();
      for (const t of threads) {
        if (state.filter === 'active') {
          if (t.settled) continue;
          // Hide finished subagents/remote-delegations whose parent thread is already settled
          if (!isLiveStatus(t.status) && hasSettledAncestor(t)) continue;
        }
        if (state.filter === 'live' && !isLiveStatus(t.status)) continue;

        const isSub = isSubagentThread(t);
        if (state.filters.subagents === 'none' && isSub) continue;
        if (state.filters.subagents === 'live-only' && isSub && !isLiveStatus(t.status)) continue;

        if (state.filters.status === 'running' && t.status !== 'running') continue;
        if (state.filters.status === 'waiting' && t.status !== 'waiting') continue;
        if (state.filters.status === 'pinned' && !t.pinned) continue;
        if (state.filters.status === 'has-pr' && !(t.pullRequestCount > 0 || t.openPullRequestCount > 0)) continue;

        if (maxAge && t.updatedAt) {
          const age = now - new Date(t.updatedAt).getTime();
          if (age > maxAge) continue;
        }

        matched.add(t.threadId);
      }

      // Step 2: Preserve parent chain for any matched subagent so tree hierarchy stays intact
      const kept = new Set(matched);
      if (state.filters.subagents !== 'none') {
        for (const id of matched) {
          let cur = byId.get(id);
          const seen = new Set();
          while (cur?.parentThreadId && byId.has(cur.parentThreadId) && !seen.has(cur.parentThreadId)) {
            seen.add(cur.parentThreadId);
            kept.add(cur.parentThreadId);
            cur = byId.get(cur.parentThreadId);
          }
        }
      }

      const nextThreads = threads
        .filter((t) => kept.has(t.threadId))
        .map((t) => {
          if (state.filters.subagents === 'none' && t.pendingBackgroundTasks?.length) {
            return { ...t, pendingBackgroundTasks: [] };
          }
          return t;
        });

      return {
        ...env,
        displayName: state.environmentAliases[env.environmentId] || env.label || env.role,
        threads: nextThreads,
      };
    });

  return {
    ...state.snapshot,
    environments,
  };
}

function getViewData() {
  const filteredSnap = buildFilteredSnapshot();
  return {
    snapshot: filteredSnap,
    // Views only understand 'active' | 'all'; shell already applied 'live' & extra filters
    filter: state.filter === 'all' ? 'all' : 'active',
    search: state.search,
    currentThreadId: state.snapshot?.currentThreadId || null,
    scope: state.filter,
    filters: { ...state.filters },
  };
}

async function focusThread(environmentId, threadId, title = '') {
  try {
    const res = await fetch('/api/focus-thread', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ environmentId, threadId }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not open thread');
    showToast(`Opened: ${title || data.title || threadId}`);
    return data;
  } catch (err) {
    showToast(`Error: ${err.message}`);
    throw err;
  }
}

function populateMachinePills() {
  const envs = state.snapshot?.environments || [];
  fpMachines.innerHTML = '';

  const allBtn = document.createElement('button');
  allBtn.className = 'fp-pill';
  allBtn.dataset.fval = 'all';
  allBtn.textContent = 'All';
  fpMachines.appendChild(allBtn);

  for (const env of envs) {
    const btn = document.createElement('button');
    btn.className = 'fp-pill';
    btn.dataset.fval = env.environmentId;
    const alias = state.environmentAliases[env.environmentId];
    btn.textContent = alias || env.label || (env.role === 'local' ? 'Local' : 'Remote');
    btn.title = `${env.label} (${env.machine || env.role})`;
    fpMachines.appendChild(btn);
  }
  syncFilterPills();
}

function syncFilterPills() {
  document.querySelectorAll('.fp-pills').forEach((group) => {
    const key = group.dataset.fgroup;
    const val = state.filters[key];
    group.querySelectorAll('.fp-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.fval === val);
    });
  });

  const extra = countExtraFilters();
  filterBtn.classList.toggle('has-filters', extra > 0);
  filterBadge.hidden = extra === 0;
  filterBadge.textContent = String(extra);
  fpReset.disabled = extra === 0;
}

function updateSummary() {
  if (!state.snapshot) return;
  const total = getAllThreads(state.snapshot).length;
  const filteredSnap = buildFilteredSnapshot();
  const visible = getAllThreads(filteredSnap).length;
  const envCount = (filteredSnap?.environments || []).filter((e) => e.threads.length > 0).length;

  countPill.textContent = `${visible} shown · ${envCount} env${envCount === 1 ? '' : 's'}`;
  fpMeta.textContent = `Showing ${visible} of ${total}`;
}

function syncHeaderButtons() {
  document.querySelectorAll('[data-view]').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === state.viewId);
  });
  document.querySelectorAll('[data-filter]').forEach((b) => {
    b.classList.toggle('active', b.dataset.filter === state.filter);
  });
  syncFilterPills();
}

async function mountView(viewId) {
  if (!VIEW_PATHS[viewId]) return;
  state.viewId = viewId;
  localStorage.setItem('t3-view', viewId);
  if (location.hash !== `#${viewId}`) {
    history.replaceState(null, '', `#${viewId}`);
  }
  syncHeaderButtons();

  if (state.activeInstance?.unmount) {
    try {
      state.activeInstance.unmount();
    } catch (err) {
      console.error('Unmount error:', err);
    }
  }
  state.activeInstance = null;
  stage.innerHTML = '';

  try {
    const mod = await import(`${VIEW_PATHS[viewId]}?t=${Date.now()}`);
    const view = mod.default;
    state.activeInstance = view.mount(stage, {
      getData: getViewData,
      focusThread,
      showToast,
    });
  } catch (err) {
    stage.innerHTML = `<div style="padding:24px;color:var(--fg-muted);">View <code>${viewId}</code> failed to load: ${err.message}</div>`;
  }
}

function persistFilters() {
  localStorage.setItem('t3-scope', state.filter);
  localStorage.setItem('t3-filters', JSON.stringify(state.filters));
}

function notifyView() {
  syncHeaderButtons();
  updateSummary();
  if (state.activeInstance?.update) {
    state.activeInstance.update(getViewData());
  }
}

// Header listeners
document.querySelectorAll('[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => mountView(btn.dataset.view));
});

document.querySelectorAll('[data-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.filter = btn.dataset.filter;
    persistFilters();
    notifyView();
  });
});

// Filter popover toggle + click-outside
function setPopOpen(open) {
  filterPop.hidden = !open;
  filterBtn.setAttribute('aria-expanded', String(open));
}

filterBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  setPopOpen(filterPop.hidden);
});

filterPop.addEventListener('click', (e) => {
  e.stopPropagation();
  const pill = e.target.closest('.fp-pill');
  if (!pill) return;
  const group = pill.closest('.fp-pills');
  const key = group?.dataset.fgroup;
  if (!key) return;
  state.filters[key] = pill.dataset.fval;
  persistFilters();
  notifyView();
});

fpReset.addEventListener('click', () => {
  state.filters = { ...DEFAULT_FILTERS };
  persistFilters();
  notifyView();
});

document.addEventListener('click', () => {
  if (!filterPop.hidden) setPopOpen(false);
  if (!pendingPop.hidden) setPendingPopOpen(false);
  if (!ctxMenu.hidden) closeCtxMenu();
});

// Quiet Pending Actions Popover
function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function setPendingPopOpen(open) {
  pendingPop.hidden = !open;
  pendingBtn.setAttribute('aria-expanded', String(open));
}

function renderPendingActions() {
  const n = state.pendingActions.length;
  pendingAnchor.hidden = n === 0;
  pendingLabel.textContent = `${n} pending`;
  if (n === 0) {
    setPendingPopOpen(false);
    return;
  }
  pendingList.innerHTML = state.pendingActions
    .map(
      (a) => `
      <div class="pending-item">
        <span class="pending-item-title" title="${escHtml(a.threadTitle || a.threadId)}">${escHtml(a.threadTitle || a.threadId)}</span>
        <span class="pending-act-tag">${escHtml(a.action || a.type)}</span>
      </div>`
    )
    .join('');
}

pendingBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!filterPop.hidden) setPopOpen(false);
  setPendingPopOpen(pendingPop.hidden);
});

pendingPop.addEventListener('click', (e) => e.stopPropagation());

pendingCopy.addEventListener('click', async () => {
  const lines = [
    'Apply my queued actions from t3-session-view (`consume_pending_actions`) and refresh the snapshot:',
    ...state.pendingActions.map(
      (a) => `- ${a.action || a.type}: ${a.threadTitle || a.threadId} (env=${a.environmentId}, thread=${a.threadId}${a.payload && Object.keys(a.payload).length ? `, payload=${JSON.stringify(a.payload)}` : ''})`
    ),
  ];
  await navigator.clipboard?.writeText(lines.join('\n'));
  showToast('Copied actions prompt — paste in T3 Code');
  setPendingPopOpen(false);
});

pendingClear.addEventListener('click', async () => {
  await fetch('/api/actions/clear', { method: 'POST' });
  showToast('Cleared queued actions');
});

// Modal helpers (Quick Peek, Send Message, Rename)
function closeModal() {
  modalBackdrop.hidden = true;
  modalCard.innerHTML = '';
}

modalBackdrop.addEventListener('click', (e) => {
  if (e.target === modalBackdrop) closeModal();
});

function openPromptModal({ title, placeholder, initialValue = '', multiline = false, submitLabel = 'Apply' }) {
  return new Promise((resolve) => {
    modalCard.innerHTML = `
      <div class="modal-head">
        <span class="modal-title">${escHtml(title)}</span>
        <button class="modal-close" type="button" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        ${
          multiline
            ? `<textarea class="modal-input" id="m-in" rows="4" placeholder="${escHtml(placeholder)}">${escHtml(initialValue)}</textarea>`
            : `<input class="modal-input" id="m-in" type="text" placeholder="${escHtml(placeholder)}" value="${escHtml(initialValue)}" />`
        }
      </div>
      <div class="modal-foot">
        <button class="modal-btn" type="button" id="m-cancel">Cancel</button>
        <button class="modal-btn primary" type="button" id="m-ok">${escHtml(submitLabel)}</button>
      </div>
    `;
    modalBackdrop.hidden = false;
    const input = modalCard.querySelector('#m-in');
    input.focus();
    if (!multiline) input.select();

    const finish = (val) => {
      closeModal();
      resolve(val);
    };
    modalCard.querySelector('.modal-close').addEventListener('click', () => finish(null));
    modalCard.querySelector('#m-cancel').addEventListener('click', () => finish(null));
    modalCard.querySelector('#m-ok').addEventListener('click', () => finish(input.value.trim() || null));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') finish(null);
      if (e.key === 'Enter' && (!multiline || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        finish(input.value.trim() || null);
      }
    });
  });
}

async function openQuickPeek(thread) {
  modalCard.innerHTML = `
    <div class="modal-head">
      <span class="modal-title">${escHtml(thread.title)}</span>
      <button class="modal-close" type="button" aria-label="Close">×</button>
    </div>
    <div class="modal-body">
      <div style="color:var(--fg-muted);font-size:12px;">Loading latest messages…</div>
    </div>
  `;
  modalBackdrop.hidden = false;
  modalCard.querySelector('.modal-close').addEventListener('click', closeModal);

  try {
    const res = await fetch('/api/thread-show', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        environmentId: thread._env.environmentId,
        threadId: thread.threadId,
        messages: 6,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to read thread');
    const items = data.items || data.messages || [];
    const bodyEl = modalCard.querySelector('.modal-body');
    if (data.note) {
      bodyEl.innerHTML = `<div style="color:var(--fg-muted);font-size:12px;">${escHtml(data.note)}</div>`;
    } else if (!items.length) {
      bodyEl.innerHTML = `<div style="color:var(--fg-muted);font-size:12px;">No messages found.</div>`;
    } else {
      bodyEl.innerHTML = items
        .map(
          (m) => `
          <div class="peek-msg">
            <div class="peek-meta">
              <span>${escHtml(m.createdBy || m.role || m.type || 'message')}</span>
              <span>${escHtml((m.updatedAt || m.createdAt || '').slice(0, 19).replace('T', ' '))}</span>
            </div>
            <div class="peek-text">${escHtml(m.text || m.content || '')}</div>
          </div>`
        )
        .join('');
    }
  } catch (err) {
    modalCard.querySelector('.modal-body').innerHTML = `<div style="color:var(--danger);font-size:12px;">${escHtml(err.message)}</div>`;
  }
}

async function runThreadAction(thread, action, payload = {}) {
  try {
    const res = await fetch('/api/thread-action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action,
        environmentId: thread._env.environmentId,
        threadId: thread.threadId,
        payload,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Action failed');
    const verb =
      data.mode === 'cli'
        ? 'Sent live via t3 CLI'
        : data.mode === 'dispatched'
        ? 'Dispatched to T3 control thread'
        : 'Applied locally · queued for T3 sync';
    showToast(`${action}: ${verb}`);
    return data;
  } catch (err) {
    showToast(`Error: ${err.message}`);
    throw err;
  }
}

// Right-Click Context Menu (works across Outline, Graph & Columns)
function closeCtxMenu() {
  ctxMenu.hidden = true;
  ctxMenu.innerHTML = '';
}

function findThreadByIds(envId, threadId) {
  return getAllThreads().find(
    (t) => t.threadId === threadId && (!envId || t._env.environmentId === envId)
  ) || null;
}

function openCtxMenu(x, y, thread) {
  const isLocal = thread._env.role === 'local';
  const isSub = isSubagentThread(thread);
  const isLive = isLiveStatus(thread.status);
  const alias = state.environmentAliases[thread._env.environmentId] || thread._env.label;
  const t3Url = `t3code://threads/${encodeURIComponent(thread._env.environmentId)}/${encodeURIComponent(thread.threadId)}`;
  const mdLink = `[${thread.title}](t3-thread://v2/${thread._env.environmentId}/${thread.threadId})`;
  const modeTag = state.hasControlThread ? 'auto' : 'queue';

  const items = [
    { id: 'open', label: 'Open in T3 Code', tag: '↗', live: true },
    ...(state.viewId === 'v2' ? [{ id: 'zoom-fit', label: 'Zoom to fit branch', tag: '⌖', live: true }] : []),
    ...(isLocal ? [{ id: 'peek', label: 'Quick Peek', tag: 'live', live: true }] : []),
    { id: 'send', label: 'Send message…', tag: isLocal ? 'live' : modeTag, live: isLocal },
    { sep: true },
    { id: thread.settled ? 'unsettle' : 'settle', label: thread.settled ? 'Unsettle' : 'Settle', tag: modeTag },
    { id: thread.pinned ? 'unpin' : 'pin', label: thread.pinned ? 'Unpin' : 'Pin', tag: modeTag },
    ...(thread.snoozed
      ? [{ id: 'unsnooze', label: 'Unsnooze', tag: modeTag }]
      : [
          { id: 'snooze-1h', label: 'Snooze 1 hour', tag: modeTag },
          { id: 'snooze-tomorrow', label: 'Snooze until tomorrow', tag: modeTag },
        ]),
    { id: 'mark_unread', label: 'Mark unread', tag: modeTag },
    { id: 'rename', label: 'Rename…', tag: modeTag },
    { id: 'regenerate_title', label: 'Auto-rename', tag: modeTag },
    ...(isLive ? [{ id: 'interrupt', label: isSub ? 'Cancel subagent' : 'Interrupt run', tag: modeTag, danger: true }] : []),
    { id: 'archive', label: 'Archive', tag: modeTag, danger: true },
    { sep: true },
    { id: 'copy-url', label: 'Copy t3code:// link' },
    { id: 'copy-md', label: 'Copy Chat Markdown link' },
    { id: 'copy-id', label: 'Copy Thread ID' },
  ];

  ctxMenu.innerHTML = `
    <div class="ctx-head">
      <div class="ctx-title">${escHtml(thread.title)}</div>
      <div class="ctx-sub">${escHtml(alias)} · ${escHtml(thread.status || 'idle')}${isSub ? ' · subagent' : ''}</div>
    </div>
    ${items
      .map((it) =>
        it.sep
          ? '<div class="ctx-sep"></div>'
          : `<button class="ctx-item${it.danger ? ' danger' : ''}" type="button" role="menuitem" data-ctx="${escHtml(it.id)}">
               <span>${escHtml(it.label)}</span>
               ${it.tag ? `<span class="ctx-tag${it.live ? ' live' : ''}">${escHtml(it.tag)}</span>` : ''}
             </button>`
      )
      .join('')}
  `;

  ctxMenu.hidden = false;
  const rect = ctxMenu.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - rect.width - 8);
  const top = Math.min(y, window.innerHeight - rect.height - 8);
  ctxMenu.style.left = `${Math.max(8, left)}px`;
  ctxMenu.style.top = `${Math.max(8, top)}px`;

  ctxMenu.onclick = async (ev) => {
    ev.stopPropagation();
    const btn = ev.target.closest('[data-ctx]');
    if (!btn) return;
    const cmd = btn.dataset.ctx;
    closeCtxMenu();

    if (cmd === 'open') {
      focusThread(thread._env.environmentId, thread.threadId, thread.title);
    } else if (cmd === 'zoom-fit') {
      state.activeInstance?.zoomToThread?.(thread._env.environmentId, thread.threadId);
    } else if (cmd === 'peek') {
      openQuickPeek(thread);
    } else if (cmd === 'send') {
      const text = await openPromptModal({
        title: `Send to: ${thread.title}`,
        placeholder: 'Write a message… (Cmd/Ctrl+Enter to send)',
        multiline: true,
        submitLabel: isLocal ? 'Send live' : 'Queue send',
      });
      if (text) await runThreadAction(thread, 'send', { text });
    } else if (cmd === 'rename') {
      const title = await openPromptModal({
        title: 'Rename thread',
        placeholder: 'New thread title…',
        initialValue: thread.title,
        submitLabel: 'Rename',
      });
      if (title && title !== thread.title) await runThreadAction(thread, 'rename', { title });
    } else if (cmd === 'snooze-1h') {
      const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      await runThreadAction(thread, 'snooze', { snoozedUntil: until });
    } else if (cmd === 'snooze-tomorrow') {
      const d = new Date();
      d.setDate(d.getDate() + 1);
      d.setHours(9, 0, 0, 0);
      await runThreadAction(thread, 'snooze', { snoozedUntil: d.toISOString() });
    } else if (cmd === 'copy-url') {
      await navigator.clipboard?.writeText(t3Url);
      showToast('Copied t3code:// link');
    } else if (cmd === 'copy-md') {
      await navigator.clipboard?.writeText(mdLink);
      showToast('Copied Markdown link');
    } else if (cmd === 'copy-id') {
      await navigator.clipboard?.writeText(thread.threadId);
      showToast('Copied Thread ID');
    } else {
      await runThreadAction(thread, cmd);
    }
  };
}

stage.addEventListener('contextmenu', (e) => {
  const el = e.target.closest('[data-thread-id]');
  if (!el) return;
  const thread = findThreadByIds(el.dataset.envId, el.dataset.threadId);
  if (!thread) return;
  e.preventDefault();
  e.stopPropagation();
  if (!filterPop.hidden) setPopOpen(false);
  if (!pendingPop.hidden) setPendingPopOpen(false);
  openCtxMenu(e.clientX, e.clientY, thread);
});

stage.addEventListener('scroll', () => {
  if (!ctxMenu.hidden) closeCtxMenu();
}, true);

searchInput.addEventListener('input', (e) => {
  state.search = e.target.value.trim();
  notifyView();
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !modalBackdrop.hidden) {
    closeModal();
    return;
  }
  if (e.key === 'Escape' && !ctxMenu.hidden) {
    closeCtxMenu();
    return;
  }
  if (e.key === 'Escape' && !pendingPop.hidden) {
    setPendingPopOpen(false);
    return;
  }
  if (e.key === 'Escape' && !filterPop.hidden) {
    setPopOpen(false);
    return;
  }
  if (!modalBackdrop.hidden) return;
  if (e.key === '/' && document.activeElement !== searchInput && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    searchInput.focus();
  } else if (e.key === 'Escape' && document.activeElement === searchInput) {
    searchInput.value = '';
    state.search = '';
    searchInput.blur();
    notifyView();
  } else if (document.activeElement !== searchInput && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (e.key === '1') mountView('v1');
    if (e.key === '2') mountView('v2');
    if (e.key === '3') mountView('v3');
    if (e.key === 'f' || e.key === 'F') setPopOpen(filterPop.hidden);
  }
});

// Silent WebMCP tools
webmcp.registerTool({
  name: 'switch_view',
  description: 'Switch between the 3 tree views: v1 (Outline), v2 (Graph), or v3 (Columns).',
  inputSchema: {
    type: 'object',
    required: ['viewId'],
    properties: { viewId: { type: 'string', enum: ['v1', 'v2', 'v3'] } },
  },
  execute: async ({ viewId }) => {
    await mountView(viewId);
    return { ok: true, viewId };
  },
});

webmcp.registerTool({
  name: 'set_filter',
  description: 'Set scope (live | active | all), subagents (all | live-only | none), machine, status, recency, or search.',
  inputSchema: {
    type: 'object',
    properties: {
      filter: { type: 'string', enum: ['live', 'active', 'all'] },
      subagents: { type: 'string', enum: ['all', 'live-only', 'none'] },
      machine: { type: 'string' },
      status: { type: 'string', enum: ['any', 'running', 'waiting', 'pinned', 'has-pr'] },
      recency: { type: 'string', enum: ['any', '1h', '24h', '7d'] },
      search: { type: 'string' },
    },
  },
  execute: (args = {}) => {
    if (['live', 'active', 'all'].includes(args.filter)) state.filter = args.filter;
    for (const k of Object.keys(DEFAULT_FILTERS)) {
      if (args[k] !== undefined) state.filters[k] = args[k];
    }
    if (typeof args.search === 'string') {
      state.search = args.search;
      searchInput.value = args.search;
    }
    persistFilters();
    notifyView();
    return { filter: state.filter, filters: state.filters, search: state.search };
  },
});

webmcp.registerTool({
  name: 'list_threads',
  description: 'List currently visible T3 Code threads across environments.',
  annotations: { readOnlyHint: true },
  execute: () =>
    getAllThreads(buildFilteredSnapshot()).map((t) => ({
      environmentId: t._env.environmentId,
      environment: t._env.label,
      threadId: t.threadId,
      title: t.title,
      status: t.status,
      settled: t.settled,
      parentThreadId: t.parentThreadId,
    })),
});

webmcp.registerTool({
  name: 'focus_in_t3_code',
  description: 'Open and focus a thread directly in T3 Code Desktop.',
  inputSchema: {
    type: 'object',
    required: ['threadId'],
    properties: { threadId: { type: 'string' } },
  },
  execute: async ({ threadId }) => {
    const found = getAllThreads().find((t) => t.threadId === threadId);
    if (!found) throw new Error(`Thread not found: ${threadId}`);
    return await focusThread(found._env.environmentId, found.threadId, found.title);
  },
});

webmcp.registerTool({
  name: 'consume_pending_actions',
  description: 'Pop all user-queued thread actions (settle, archive, pin, snooze, rename, interrupt, send) for T3 Code execution.',
  execute: async () => {
    const res = await fetch('/api/actions/clear', { method: 'POST' });
    return await res.json();
  },
});

async function boot() {
  const res = await fetch('/api/state');
  const data = await res.json();
  state.snapshot = data.snapshot;
  state.environmentAliases = data.config?.environmentAliases || {};
  state.hasControlThread = Boolean(data.config?.hasControlThread);
  state.pendingActions = data.pendingActions || [];
  populateMachinePills();
  renderPendingActions();
  updateSummary();
  await mountView(state.viewId);

  const ev = new EventSource('/api/events');
  ev.addEventListener('connected', () => {
    sseDot.classList.add('ok');
    sseDot.title = 'SSE live';
  });
  ev.addEventListener('snapshot', (e) => {
    const next = JSON.parse(e.data);
    state.snapshot = next.snapshot;
    if (Array.isArray(next.pendingActions)) {
      state.pendingActions = next.pendingActions;
      renderPendingActions();
    }
    populateMachinePills();
    notifyView();
  });
  ev.addEventListener('actions', (e) => {
    const next = JSON.parse(e.data);
    state.pendingActions = next.actions || [];
    renderPendingActions();
  });
  ev.onerror = () => {
    sseDot.classList.remove('ok');
    sseDot.title = 'SSE reconnecting…';
  };
}

boot();
