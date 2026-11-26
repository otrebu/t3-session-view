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

const LINK_MODES = new Set(['desktop', 'web', 'host']);

function isLoopbackPage() {
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);
}

function resolveInitialLinkMode() {
  const saved = localStorage.getItem('t3-link-mode');
  if (LINK_MODES.has(saved)) return saved;
  const mobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (mobile) return 'web';
  return isLoopbackPage() ? 'host' : 'desktop';
}

const state = {
  snapshot: null,
  environmentAliases: {},
  summaries: {},
  live: null,   // { mode, mcp: {...}, push: {...} } from the server; never contains credentials
  sseOk: false,
  filter: localStorage.getItem('t3-scope') || 'active', // 'live' | 'active' | 'all'
  filters: loadSavedFilters(),
  linkMode: resolveInitialLinkMode(),
  search: '',
  viewId: resolveInitialView(),
  activeInstance: null,
};

const stage = document.getElementById('view-stage');
const searchInput = document.getElementById('global-search');
const countPill = document.getElementById('count-pill');
const livePill = document.getElementById('live-pill');
const liveDot = document.getElementById('live-dot');
const liveLabel = document.getElementById('live-label');
const livePop = document.getElementById('live-pop');
const liveMcpState = document.getElementById('live-mcp-state');
const liveMcpBtn = document.getElementById('live-mcp-btn');
const livePushState = document.getElementById('live-push-state');
const livePushBtn = document.getElementById('live-push-btn');
const liveLinkMode = document.getElementById('live-link-mode');
const liveMeta = document.getElementById('live-meta');
const liveSync = document.getElementById('live-sync');
const toastEl = document.getElementById('toast');
const filterBtn = document.getElementById('filter-btn');
const summaryBtn = document.getElementById('summary-btn');
const summaryLabel = document.getElementById('summary-label');
const summaryDot = document.getElementById('summary-dot');
const filterPop = document.getElementById('filter-pop');
const filterBadge = document.getElementById('filter-badge');
const fpMachines = document.getElementById('fp-machines');
const fpMeta = document.getElementById('fp-meta');
const fpReset = document.getElementById('fp-reset');
const ctxMenu = document.getElementById('ctx-menu');
const modalBackdrop = document.getElementById('modal-backdrop');
const modalCard = document.getElementById('modal-card');
let toastTimer = null;

// Mobile keyboards can shrink the visual viewport without resizing the layout viewport.
if (window.visualViewport) {
  const viewport = window.visualViewport;
  const sizeModal = () => {
    modalBackdrop.style.setProperty('--visible-top', `${viewport.offsetTop}px`);
    modalBackdrop.style.setProperty('--visible-height', `${viewport.height}px`);
  };
  viewport.addEventListener('resize', sizeModal);
  viewport.addEventListener('scroll', sizeModal);
  sizeModal();
}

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
  if (t.relationshipToParent === 'launched' || t.relationshipToParent === 'fork') return false;
  return Boolean(
    t.relationshipToParent === 'subagent' ||
    t.parentThreadId ||
    t.delegatedFrom
  );
}

const LIVE_STATUSES = new Set(['running', 'waiting', 'starting', 'preparing', 'queued']);

function isLiveStatus(status) {
  return LIVE_STATUSES.has(status);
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
          // (keep independent launched/forked threads even if their launcher was settled)
          if (isSubagentThread(t) && !isLiveStatus(t.status) && hasSettledAncestor(t)) continue;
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
    // Shell already applied 'live' & extra filters; only 'active' needs views to filter settled threads
    filter: state.filter === 'active' ? 'active' : 'all',
    search: state.search,
    currentThreadId: state.snapshot?.currentThreadId || null,
    scope: state.filter,
    filters: { ...state.filters },
  };
}

function threadDeepLink(environmentId, threadId) {
  return `t3code://threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

function threadWebUrl(environmentId, threadId) {
  return `https://app.t3.codes/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

function triggerClientDeepLink(url) {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function focusThread(environmentId, threadId, title = '', modeOverride = null) {
  const mode = LINK_MODES.has(modeOverride) ? modeOverride : state.linkMode;
  const label = title || threadId;
  if (mode === 'desktop') {
    const deepLink = threadDeepLink(environmentId, threadId);
    triggerClientDeepLink(deepLink);
    showToast(`Opening in T3 Code: ${label}`);
    return { ok: true, mode, deepLink };
  }
  if (mode === 'web') {
    const webUrl = threadWebUrl(environmentId, threadId);
    window.open(webUrl, '_blank', 'noopener,noreferrer');
    showToast(`Opened in Web: ${label}`);
    return { ok: true, mode, webUrl };
  }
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
  if (
    state.filters.machine !== 'all' &&
    envs.length > 0 &&
    !envs.some((env) => env.environmentId === state.filters.machine)
  ) {
    state.filters.machine = 'all';
    persistFilters();
  }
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
  filterPop.querySelectorAll('[data-fgroup]').forEach((group) => {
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
    if (state.viewId !== viewId || state.activeInstance) return;
    const view = mod.default;
    state.activeInstance = view.mount(stage, {
      getData: getViewData,
      focusThread,
      threadActionsButton,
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
  syncSummaryIndicator();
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
  if (open) setLivePopOpen(false);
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
  if (!livePop.hidden) setLivePopOpen(false);
  if (!ctxMenu.hidden) closeCtxMenu();
});

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// Live status pill + popover (MCP sign-in, instant local push, manual sync)
function setLivePopOpen(open) {
  livePop.hidden = !open;
  livePill.setAttribute('aria-expanded', String(open));
}

function shortTime(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleTimeString([], { hour12: false });
}

function daysUntil(iso) {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - Date.now();
  return Number.isNaN(ms) ? null : Math.floor(ms / (24 * 60 * 60 * 1000));
}

function renderLive() {
  const live = state.live || {};
  const mcp = live.mcp || {};
  const push = live.push || {};
  const mode = state.sseOk ? live.mode || 'offline' : 'down';
  const mcpOn = mcp.state === 'connected';
  const pushOn = push.state === 'connected';

  liveLabel.textContent =
    mode === 'down' ? 'Reconnecting…'
    : mode === 'push+mcp' ? 'Live · Push+MCP'
    : mode === 'mcp' ? 'Live · MCP'
    : mode === 'push' ? 'Live · Push'
    : 'Connect T3';
  liveDot.classList.toggle('ok', mode === 'push+mcp' || mode === 'mcp' || mode === 'push');
  liveDot.classList.toggle('off', mode === 'offline');
  livePill.classList.toggle('needs-auth', mode === 'offline');

  const machines = (mcp.environments || []).length;
  const days = daysUntil(mcp.expiresAt);
  liveMcpState.textContent = mcpOn
    ? `Connected · ${machines} machine${machines === 1 ? '' : 's'}${days !== null && days <= 5 ? ` · expires in ${Math.max(days, 0)}d` : ''}`
    : mcp.state === 'needsAuth' ? 'Sign-in expired'
    : mcp.state === 'error' ? (mcp.lastError || 'Error')
    : 'Not connected';
  liveMcpState.title = mcp.lastError || '';
  liveMcpBtn.textContent = mcpOn ? 'Reconnect' : 'Connect T3 (OAuth)';
  liveMcpBtn.classList.toggle('quiet', mcpOn);

  livePushState.textContent = pushOn ? 'Instant'
    : push.state === 'connecting' ? 'Connecting…'
    : push.state === 'fallback' ? (push.needsToken ? 'Token expired · polling' : 'Reconnecting · polling')
    : mcpOn ? 'Off · polling ~2s' : 'Off';
  livePushState.title = push.lastError || '';
  livePushBtn.textContent = pushOn ? 'On' : 'Enable Instant Push';
  livePushBtn.disabled = pushOn || push.state === 'connecting';
  livePushBtn.classList.toggle('quiet', pushOn);

  const synced = shortTime(pushOn ? push.lastEventAt || mcp.lastSyncAt : mcp.lastSyncAt);
  liveMeta.textContent = synced ? `Updated ${synced}` : '—';
  liveSync.disabled = !mcpOn;
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {}
  if (data.live) {
    state.live = data.live;
    renderLive();
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

livePill.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!filterPop.hidden) setPopOpen(false);
  setLivePopOpen(livePop.hidden);
});

livePop.addEventListener('click', (e) => e.stopPropagation());

function syncLinkModePills() {
  if (!liveLinkMode) return;
  liveLinkMode.querySelectorAll('[data-link-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.linkMode === state.linkMode);
  });
}

liveLinkMode?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-link-mode]');
  if (!btn || !LINK_MODES.has(btn.dataset.linkMode)) return;
  state.linkMode = btn.dataset.linkMode;
  localStorage.setItem('t3-link-mode', state.linkMode);
  syncLinkModePills();
  const labels = { desktop: 'Desktop app (this device)', web: 'app.t3.codes (browser)', host: 'Host machine' };
  showToast(`Open links: ${labels[state.linkMode]}`);
});
syncLinkModePills();

liveMcpBtn.addEventListener('click', async () => {
  liveMcpBtn.disabled = true;
  try {
    const data = await postJson('/api/t3/connect');
    // T3 Code's own approval page; it redirects back here when you approve.
    location.href = data.authorizeUrl;
  } catch (err) {
    showToast(`Error: ${err.message}`);
    liveMcpBtn.disabled = false;
  }
});

livePushBtn.addEventListener('click', async () => {
  livePushBtn.disabled = true;
  livePushState.textContent = 'Connecting…';
  try {
    await postJson('/api/t3/feed-connect');
    showToast('Instant local push is on');
  } catch (err) {
    showToast(`Push: ${err.message}`);
  }
  renderLive();
});

liveSync.addEventListener('click', async () => {
  liveSync.disabled = true;
  try {
    const data = await postJson('/api/t3/sync');
    const failed = (data.failed || []).length;
    showToast(failed ? `Synced · ${failed} machine${failed === 1 ? '' : 's'} did not answer` : 'Synced with T3');
  } catch (err) {
    showToast(`Error: ${err.message}`);
  }
  renderLive();
});

// Modal helpers (Quick Peek, Send Message, Rename)
let resolvePrompt = null;

function closeModal(value = null) {
  modalBackdrop.hidden = true;
  modalCard.classList.remove('is-summary');
  modalCard.innerHTML = '';
  resolvePrompt?.(value);
  resolvePrompt = null;
}

modalBackdrop.addEventListener('click', (e) => {
  if (e.target === modalBackdrop) closeModal();
});

function openPromptModal({ title, placeholder, initialValue = '', multiline = false, submitLabel = 'Apply' }) {
  return new Promise((resolve) => {
    resolvePrompt = resolve;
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

    modalCard.querySelector('.modal-close').addEventListener('click', () => closeModal());
    modalCard.querySelector('#m-cancel').addEventListener('click', () => closeModal());
    modalCard.querySelector('#m-ok').addEventListener('click', () => closeModal(input.value.trim() || null));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeModal();
      if (e.key === 'Enter' && (!multiline || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        closeModal(input.value.trim() || null);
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
  modalCard.querySelector('.modal-close').addEventListener('click', () => closeModal());
  // The answer belongs to this modal only; if it was closed or replaced meanwhile, drop it.
  const bodyEl = modalCard.querySelector('.modal-body');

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
    if (!bodyEl.isConnected) return;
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
    if (bodyEl.isConnected) bodyEl.innerHTML = `<div style="color:var(--danger);font-size:12px;">${escHtml(err.message)}</div>`;
  }
}

const STAGE_LABELS = {
  planning: 'Planning',
  in_progress: 'In progress',
  waiting_on_you: 'Waiting on you',
  review: 'In review',
  blocked: 'Blocked',
  done: 'Done',
  paused: 'Paused',
};

const ITEM_ICONS = {
  done: '✓',
  in_progress: '●',
  waiting: '◐',
  blocked: '✕',
  todo: '○',
};

function formatRelAgo(iso) {
  if (!iso) return '';
  const diff = Math.max(0, Date.now() - Date.parse(iso));
  if (!Number.isFinite(diff)) return '';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function formatStamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${formatRelAgo(iso)} · ${hm}`;
}

function overviewSummaryKey() {
  return state.filters.machine && state.filters.machine !== 'all'
    ? `overview:${state.filters.machine}`
    : 'overview';
}

function latestActiveTimestamp(machine = 'all') {
  let latest = null;
  for (const env of state.snapshot?.environments || []) {
    if (machine && machine !== 'all' && env.environmentId !== machine) continue;
    for (const t of env.threads || []) {
      if (t.settled) continue;
      if (t.updatedAt && (!latest || t.updatedAt > latest)) latest = t.updatedAt;
    }
  }
  return latest;
}

function isSummaryStale(entry) {
  if (!entry?.generatedAt) return false;
  const gen = Date.parse(entry.generatedAt);
  if (!Number.isFinite(gen)) return false;
  let sourceIso = entry.sourceUpdatedAt || null;
  if (entry.scope === 'thread') {
    const live = findThreadByIds(entry.environmentId, entry.threadId);
    if (live?.updatedAt) sourceIso = live.updatedAt;
  } else {
    const liveLatest = latestActiveTimestamp(entry.machine || 'all');
    if (liveLatest) sourceIso = liveLatest;
  }
  const src = Date.parse(sourceIso || '');
  return Number.isFinite(src) && src > gen + 1000;
}

function syncSummaryIndicator() {
  if (!summaryDot) return;
  const entry = state.summaries[overviewSummaryKey()];
  summaryDot.hidden = !entry;
  if (entry) summaryDot.classList.toggle('is-stale', isSummaryStale(entry));
}

function renderHistoryHtml(history) {
  if (!Array.isArray(history) || !history.length) return '';
  return `
    <details class="sum-history">
      <summary>Previous snapshots (${history.length})</summary>
      <div class="sum-history-list">
        ${history
          .map(
            (h) => `
          <div class="sum-history-row">
            <span class="sum-history-ts" title="${escHtml(h.generatedAt || '')}">${escHtml(formatStamp(h.generatedAt))}</span>
            ${h.progressPct != null ? `<span class="sum-count-chip">${escHtml(String(h.progressPct))}%</span>` : ''}
            <span>${escHtml(h.headline || h.summary || '')}</span>
          </div>`
          )
          .join('')}
      </div>
    </details>`;
}

function renderSummaryBody(entry) {
  const stale = isSummaryStale(entry);
  const fullTs = entry.generatedAt ? new Date(entry.generatedAt).toLocaleString() : '';
  const metaBar = `
    <div class="sum-meta-bar">
      <span title="${escHtml(fullTs)}">Summarized ${escHtml(formatStamp(entry.generatedAt))}${entry.model ? ` · ${escHtml(entry.model)}` : ''}</span>
      ${stale ? '<span class="sum-stale-pill">New activity since summary</span>' : ''}
    </div>`;

  if (entry.scope === 'thread') {
    const d = entry.data || {};
    const stage = d.stage || 'in_progress';
    const pct = Number.isFinite(d.progressPct) ? d.progressPct : 0;
    const items = Array.isArray(d.items) ? d.items : [];
    return `
      ${metaBar}
      <div class="sum-hero">
        <div class="sum-hero-top">
          <div class="sum-headline">${escHtml(d.headline || entry.title || 'Status')}</div>
          <span class="sum-stage sum-stage--${escHtml(stage)}">${escHtml(STAGE_LABELS[stage] || stage)}</span>
        </div>
        <div class="sum-bar-row">
          <div class="sum-bar-track"><div class="sum-bar-fill sum-bar-fill--${escHtml(stage)}" style="width:${pct}%"></div></div>
          <span class="sum-bar-pct">${pct}%</span>
        </div>
        ${d.summary ? `<div class="sum-text">${escHtml(d.summary)}</div>` : ''}
        ${d.waitingOnYou ? `<div class="sum-waiting"><strong>Needs you:</strong> ${escHtml(d.waitingOnYou)}</div>` : ''}
        ${d.nextStep ? `<div class="sum-next"><strong>Next:</strong> ${escHtml(d.nextStep)}</div>` : ''}
      </div>
      ${
        items.length
          ? `<div class="sum-list">
              ${items
                .map(
                  (it) => `
                <div class="sum-item">
                  <span class="sum-item-ico sum-item-ico--${escHtml(it.status || 'todo')}">${ITEM_ICONS[it.status] || '○'}</span>
                  <div class="sum-item-body">
                    <div class="sum-item-label">${escHtml(it.label)}</div>
                    ${it.note ? `<div class="sum-item-note">${escHtml(it.note)}</div>` : ''}
                  </div>
                </div>`
                )
                .join('')}
            </div>`
          : ''
      }
      ${renderHistoryHtml(entry.history)}`;
  }

  const d = entry.data || {};
  const pct = Number.isFinite(d.overallProgressPct) ? d.overallProgressPct : 0;
  const tracks = Array.isArray(d.tracks) ? d.tracks : [];
  const counts = {};
  for (const tr of tracks) counts[tr.stage || 'in_progress'] = (counts[tr.stage || 'in_progress'] || 0) + 1;
  const countChips = Object.entries(counts)
    .map(([st, n]) => `<span class="sum-count-chip">${n} ${escHtml((STAGE_LABELS[st] || st).toLowerCase())}</span>`)
    .join('');

  return `
    ${metaBar}
    <div class="sum-hero">
      <div class="sum-hero-top">
        <div class="sum-headline">${escHtml(d.headline || 'Where things stand')}</div>
        <span class="sum-count-chip">${tracks.length} ${tracks.length === 1 ? 'track' : 'tracks'}</span>
      </div>
      <div class="sum-bar-row">
        <div class="sum-bar-track"><div class="sum-bar-fill${pct >= 100 ? ' sum-bar-fill--done' : ''}" style="width:${pct}%"></div></div>
        <span class="sum-bar-pct">${pct}%</span>
      </div>
      ${d.summary ? `<div class="sum-text">${escHtml(d.summary)}</div>` : ''}
      ${countChips ? `<div class="sum-counts">${countChips}</div>` : ''}
    </div>
    ${
      tracks.length
        ? `<div class="sum-list">
            ${tracks
              .map((tr) => {
                const st = tr.stage || 'in_progress';
                const tp = Number.isFinite(tr.progressPct) ? tr.progressPct : 0;
                const sub = [tr.machine, tr.project].filter(Boolean).join(' · ');
                return `
                <div class="sum-track" data-sum-env="${escHtml(tr.environmentId || '')}" data-sum-thread="${escHtml(tr.threadId || '')}">
                  <div class="sum-track-top">
                    <button type="button" class="sum-track-title" data-sum-open title="Open thread in T3 Code">${escHtml(tr.title)}</button>
                    <span class="sum-stage sum-stage--${escHtml(st)}">${escHtml(STAGE_LABELS[st] || st)}</span>
                  </div>
                  ${sub ? `<div class="sum-track-sub">${escHtml(sub)}</div>` : ''}
                  <div class="sum-bar-row">
                    <div class="sum-bar-track"><div class="sum-bar-fill sum-bar-fill--${escHtml(st)}" style="width:${tp}%"></div></div>
                    <span class="sum-bar-pct">${tp}%</span>
                  </div>
                  ${tr.summary ? `<div class="sum-text">${escHtml(tr.summary)}</div>` : ''}
                  ${tr.waitingOnYou ? `<div class="sum-waiting"><strong>Needs you:</strong> ${escHtml(tr.waitingOnYou)}</div>` : ''}
                  <div class="sum-track-foot">
                    <span class="sum-next">${tr.nextStep ? `<strong>Next:</strong> ${escHtml(tr.nextStep)}` : ''}</span>
                    ${tr.threadId && tr.environmentId ? '<button type="button" class="sum-mini-btn" data-sum-detail>Breakdown</button>' : ''}
                  </div>
                </div>`;
              })
              .join('')}
          </div>`
        : ''
    }
    ${renderHistoryHtml(entry.history)}`;
}

let activeSummaryJobs = 0;
const inflightSummaries = new Map();

function setSummaryBusyUi() {
  if (!summaryBtn) return;
  const busy = activeSummaryJobs > 0;
  summaryBtn.classList.toggle('is-busy', busy);
  summaryBtn.setAttribute('aria-busy', String(busy));
  if (summaryLabel) summaryLabel.textContent = busy ? 'Summarizing…' : 'Summary';
}

function showSummaryModal(entry, { scope = 'overview', thread = null } = {}) {
  const isThread = scope === 'thread' && (thread || (entry.environmentId && entry.threadId));
  const resolvedThread = thread || (isThread ? findThreadByIds(entry.environmentId, entry.threadId) : null);
  const machine = isThread ? 'all' : entry.machine || state.filters.machine || 'all';
  const titleText = isThread
    ? `Summary · ${resolvedThread?.title || entry.title || 'Thread'}`
    : machine !== 'all'
      ? `Where things are · ${state.environmentAliases[machine] || 'Machine'}`
      : 'Where things are';

  modalCard.classList.add('is-summary');
  modalCard.innerHTML = `
    <div class="modal-head">
      <div class="sum-head-left">
        ${isThread ? '<button class="sum-mini-btn" type="button" id="sum-back" title="Back to overall summary">← All</button>' : ''}
        <span class="modal-title">${escHtml(titleText)}</span>
      </div>
      <div class="sum-head-actions">
        <button class="modal-btn" type="button" id="sum-refresh" title="Generate fresh summary (Shift+S)">Refresh</button>
        <button class="modal-close" type="button" aria-label="Close">×</button>
      </div>
    </div>
    <div class="modal-body" id="sum-body"></div>
  `;
  modalBackdrop.hidden = false;

  const bodyEl = modalCard.querySelector('#sum-body');
  bodyEl.innerHTML = renderSummaryBody(entry);

  modalCard.querySelector('.modal-close').addEventListener('click', () => closeModal());
  modalCard.querySelector('#sum-back')?.addEventListener('click', () => openSummaryModal({ scope: 'overview' }));
  modalCard.querySelector('#sum-refresh').addEventListener('click', () => {
    closeModal();
    openSummaryModal({ scope: isThread ? 'thread' : 'overview', thread: resolvedThread, force: true });
  });

  bodyEl.querySelectorAll('[data-sum-open]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const card = btn.closest('.sum-track');
      const envId = card?.dataset.sumEnv;
      const tid = card?.dataset.sumThread;
      if (envId && tid) focusThread(envId, tid, btn.textContent || '');
    });
  });
  bodyEl.querySelectorAll('[data-sum-detail]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const card = btn.closest('.sum-track');
      const found = findThreadByIds(card?.dataset.sumEnv, card?.dataset.sumThread);
      if (found) openSummaryModal({ scope: 'thread', thread: found });
    });
  });
}

async function openSummaryModal({ scope = 'overview', thread = null, force = false } = {}) {
  const isThread = scope === 'thread' && thread;
  const machine = isThread ? 'all' : state.filters.machine || 'all';
  const key = isThread
    ? `thread:${thread._env.environmentId}:${thread.threadId}`
    : overviewSummaryKey();

  const cached = !force ? state.summaries[key] : null;
  if (cached) {
    showSummaryModal(cached, { scope: isThread ? 'thread' : 'overview', thread });
    return;
  }

  // Already generating this summary: keep the top-bar animation running and wait for it to pop up
  if (inflightSummaries.has(key)) {
    showToast('Summarizing… will open when ready');
    return;
  }

  // Close any open summary modal while regenerating so the view stays unobstructed until ready
  if (!modalBackdrop.hidden && modalCard.classList.contains('is-summary')) {
    closeModal();
  }

  activeSummaryJobs += 1;
  setSummaryBusyUi();

  const payload = isThread
    ? { scope: 'thread', environmentId: thread._env.environmentId, threadId: thread.threadId, force }
    : { scope: 'overview', machine, filter: state.filter, force };

  const task = postJson('/api/summarize', payload)
    .then((data) => {
      if (!data?.entry) return;
      state.summaries[data.entry.key] = data.entry;
      syncSummaryIndicator();
      // Only pop up if user isn't mid-input in another dialog (Rename/Send)
      if (modalBackdrop.hidden || modalCard.classList.contains('is-summary')) {
        showSummaryModal(data.entry, { scope: isThread ? 'thread' : 'overview', thread });
      } else {
        showToast('Summary ready — press S to view');
      }
    })
    .catch((err) => {
      showToast(`Summary error: ${err.message}`);
    })
    .finally(() => {
      inflightSummaries.delete(key);
      activeSummaryJobs = Math.max(0, activeSummaryJobs - 1);
      setSummaryBusyUi();
    });

  inflightSummaries.set(key, task);
  return task;
}

summaryBtn?.addEventListener('click', (e) => {
  if (!filterPop.hidden) setPopOpen(false);
  if (!livePop.hidden) setLivePopOpen(false);
  openSummaryModal({ scope: 'overview', force: e.shiftKey });
});

const ACTION_DONE = {
  settle: 'Settled', unsettle: 'Unsettled', pin: 'Pinned', unpin: 'Unpinned',
  archive: 'Archived', snooze: 'Snoozed', unsnooze: 'Unsnoozed', mark_unread: 'Marked unread',
  rename: 'Renamed', regenerate_title: 'Renaming', interrupt: 'Interrupted', send: 'Sent',
};

async function runThreadAction(thread, action, payload = {}) {
  try {
    const data = await postJson('/api/thread-action', {
      action,
      environmentId: thread._env.environmentId,
      threadId: thread.threadId,
      payload,
    });
    showToast(`${ACTION_DONE[action] || action} · ${thread.title}`);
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
  const isSub = isSubagentThread(thread);
  const isLive = isLiveStatus(thread.status);
  const alias = state.environmentAliases[thread._env.environmentId] || thread._env.label;
  const t3Url = `t3code://threads/${encodeURIComponent(thread._env.environmentId)}/${encodeURIComponent(thread.threadId)}`;
  const mdLink = `[${thread.title}](t3-thread://v2/${thread._env.environmentId}/${thread.threadId})`;
  // Every control is a direct T3 MCP call, local or linked remote.
  const modeTag = 'live';
  const flags = [
    thread.unread ? 'unread' : null,
    thread.pendingRuntimeRequest ? 'needs input' : null,
    thread.titleRegeneration ? 'renaming…' : null,
    thread.snoozed ? 'snoozed' : null,
  ].filter(Boolean);

  const items = [
    { id: 'open', label: 'Open thread', tag: '↗', live: true },
    { id: 'open-web', label: 'Open in Web (app.t3.codes)', tag: '↗' },
    ...(state.viewId === 'v2' ? [{ id: 'zoom-fit', label: 'Zoom to fit branch', tag: '⌖', live: true }] : []),
    { id: 'peek', label: 'Quick Peek', tag: modeTag, live: true },
    {
      id: 'summarize',
      label: 'Summarize status',
      tag: state.summaries[`thread:${thread._env.environmentId}:${thread.threadId}`]
        ? formatRelAgo(state.summaries[`thread:${thread._env.environmentId}:${thread.threadId}`].generatedAt)
        : 'side chat',
      live: Boolean(state.summaries[`thread:${thread._env.environmentId}:${thread.threadId}`]),
    },
    { id: 'send', label: 'Send message…', tag: modeTag, live: true },
    { sep: true },
    { id: thread.settled ? 'unsettle' : 'settle', label: thread.settled ? 'Unsettle' : 'Settle', tag: modeTag, live: true },
    { id: thread.pinned ? 'unpin' : 'pin', label: thread.pinned ? 'Unpin' : 'Pin', tag: modeTag, live: true },
    ...(thread.snoozed
      ? [{ id: 'unsnooze', label: 'Unsnooze', tag: modeTag, live: true }]
      : [
          { id: 'snooze-1h', label: 'Snooze 1 hour', tag: modeTag, live: true },
          { id: 'snooze-tomorrow', label: 'Snooze until tomorrow', tag: modeTag, live: true },
        ]),
    { id: 'mark_unread', label: 'Mark unread', tag: modeTag, live: true },
    { id: 'rename', label: 'Rename…', tag: modeTag, live: true },
    { id: 'regenerate_title', label: 'Auto-rename', tag: modeTag, live: true },
    ...(isLive ? [{ id: 'interrupt', label: 'Interrupt run', tag: modeTag, live: true, danger: true }] : []),
    { id: 'archive', label: 'Archive', tag: modeTag, live: true, danger: true },
    { sep: true },
    { id: 'copy-url', label: 'Copy t3code:// link' },
    { id: 'copy-md', label: 'Copy Chat Markdown link' },
    { id: 'copy-id', label: 'Copy Thread ID' },
  ];

  ctxMenu.innerHTML = `
    <div class="ctx-head">
      <div class="ctx-title">${escHtml(thread.title)}</div>
      <div class="ctx-sub">${escHtml(alias)} · ${escHtml(thread.status || 'idle')}${isSub ? ' · subagent' : ''}${flags.length ? ` · ${escHtml(flags.join(' · '))}` : ''}</div>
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
  ctxMenu.scrollTop = 0;
  const rect = ctxMenu.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - rect.width - 8);
  const top = Math.min(y, window.innerHeight - rect.height - 8);
  ctxMenu.style.setProperty('--menu-x', `${Math.max(8, left)}px`);
  ctxMenu.style.setProperty('--menu-y', `${Math.max(8, top)}px`);

  ctxMenu.onclick = async (ev) => {
    ev.stopPropagation();
    const btn = ev.target.closest('[data-ctx]');
    if (!btn) return;
    const cmd = btn.dataset.ctx;
    closeCtxMenu();

    if (cmd === 'open') {
      focusThread(thread._env.environmentId, thread.threadId, thread.title);
    } else if (cmd === 'open-web') {
      focusThread(thread._env.environmentId, thread.threadId, thread.title, 'web');
    } else if (cmd === 'zoom-fit') {
      state.activeInstance?.zoomToThread?.(thread._env.environmentId, thread.threadId);
    } else if (cmd === 'peek') {
      openQuickPeek(thread);
    } else if (cmd === 'summarize') {
      openSummaryModal({ scope: 'thread', thread });
    } else if (cmd === 'send') {
      const text = await openPromptModal({
        title: `Send to: ${thread.title}`,
        placeholder: 'Write a message… (Cmd/Ctrl+Enter to send)',
        multiline: true,
        submitLabel: 'Send',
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

function threadActionsButton(title) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'thread-actions';
  button.textContent = '⋯';
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-label', `Actions for ${title}`);
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    const rect = button.getBoundingClientRect();
    showThreadMenu(event, rect.left, rect.bottom);
  });
  return button;
}

function openThreadMenu(thread, x, y) {
  if (!filterPop.hidden) setPopOpen(false);
  if (!livePop.hidden) setLivePopOpen(false);
  openCtxMenu(x, y, thread);
}

function showThreadMenu(e, x, y) {
  const el = e.target.closest('[data-thread-id]');
  if (!el) return;
  const thread = findThreadByIds(el.dataset.envId, el.dataset.threadId);
  if (!thread) return;
  e.preventDefault();
  e.stopPropagation();
  openThreadMenu(thread, x, y);
}

// Touch long-press on any thread row or Graph node opens the action sheet, in every view.
// It cancels if the finger moves past the slop, the list scrolls, or a second finger lands.
// Android also fires a native contextmenu on long-press; whichever comes first opens the
// sheet and the other is ignored.
const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP = 10;
const touchPointers = new Set();
let longPress = null; // { pointerId, x, y, envId, threadId, timer, fired }
let swallowClickUntil = 0;

function cancelLongPress() {
  if (!longPress) return;
  clearTimeout(longPress.timer);
  longPress = null;
}

// Tells the active view a long-press took over, so the Graph stops panning under the sheet.
function announceLongPress(lp) {
  stage.dispatchEvent(new CustomEvent('t3:thread-longpress', {
    detail: { environmentId: lp.envId, threadId: lp.threadId },
  }));
}

function fireLongPress(lp) {
  lp.fired = true;
  const thread = findThreadByIds(lp.envId, lp.threadId);
  if (!thread) return;
  announceLongPress(lp);
  try { navigator.vibrate?.(8); } catch { /* haptics are optional */ }
  openThreadMenu(thread, lp.x, lp.y);
}

stage.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse') return;
  if (e.isPrimary) touchPointers.clear();
  touchPointers.add(e.pointerId);
  cancelLongPress();
  if (touchPointers.size > 1) return;
  const el = e.target.closest('[data-thread-id]');
  if (!el || e.target.closest('button, a, input, textarea, select')) return;
  const lp = {
    pointerId: e.pointerId,
    x: e.clientX,
    y: e.clientY,
    envId: el.dataset.envId,
    threadId: el.dataset.threadId,
    fired: false,
    timer: 0,
  };
  lp.timer = setTimeout(() => {
    if (longPress === lp) fireLongPress(lp);
  }, LONG_PRESS_MS);
  longPress = lp;
});

window.addEventListener('pointermove', (e) => {
  if (!longPress || longPress.fired || e.pointerId !== longPress.pointerId) return;
  if (Math.hypot(e.clientX - longPress.x, e.clientY - longPress.y) > LONG_PRESS_SLOP) cancelLongPress();
});

function endLongPressPointer(e) {
  touchPointers.delete(e.pointerId);
  if (!longPress || e.pointerId !== longPress.pointerId) return;
  if (longPress.fired) swallowClickUntil = performance.now() + 500;
  cancelLongPress();
}
window.addEventListener('pointerup', endLongPressPointer);
window.addEventListener('pointercancel', endLongPressPointer);

// The lift click can land anywhere, including on a sheet item that slid in under the
// finger, so swallow it wherever it lands. Any new press ends the window, so a real tap
// on the sheet always goes through.
window.addEventListener('pointerdown', () => { swallowClickUntil = 0; }, true);
window.addEventListener('click', (e) => {
  if (!e.isTrusted || performance.now() >= swallowClickUntil) return;
  swallowClickUntil = 0;
  e.preventDefault();
  e.stopPropagation();
}, true);

// Once a long-press has opened the sheet, a late native contextmenu can land on the sheet
// itself (it slides in under the finger), so drop it wherever it lands.
window.addEventListener('contextmenu', (e) => {
  if (!longPress?.fired && performance.now() >= swallowClickUntil) return;
  e.preventDefault();
  e.stopPropagation();
}, true);

stage.addEventListener('contextmenu', (e) => {
  if (longPress) {
    // The native long-press beat our timer: let it open the sheet, then treat it as fired.
    clearTimeout(longPress.timer);
    longPress.fired = true;
    announceLongPress(longPress);
  }
  showThreadMenu(e, e.clientX, e.clientY);
});

stage.addEventListener('scroll', () => {
  cancelLongPress();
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
  if (e.key === 'Escape' && !livePop.hidden) {
    setLivePopOpen(false);
    return;
  }
  if (e.key === 'Escape' && !filterPop.hidden) {
    setPopOpen(false);
    return;
  }
  if (!modalBackdrop.hidden) {
    if (modalCard.classList.contains('is-summary') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (e.key === 's') {
        e.preventDefault();
        closeModal();
      } else if (e.key === 'S') {
        e.preventDefault();
        openSummaryModal({ scope: 'overview', force: true });
      }
    }
    return;
  }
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
    if (e.key === 's') openSummaryModal({ scope: 'overview' });
    if (e.key === 'S') openSummaryModal({ scope: 'overview', force: true });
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
      unread: t.unread,
      needsInput: t.pendingRuntimeRequest ? true : undefined,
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
  name: 'thread_action',
  description: 'Run a live T3 Code thread control directly (no agent in between): settle, unsettle, pin, unpin, archive, snooze, unsnooze, mark_unread, rename, regenerate_title, interrupt, or send.',
  inputSchema: {
    type: 'object',
    required: ['threadId', 'action'],
    properties: {
      threadId: { type: 'string' },
      action: {
        type: 'string',
        enum: ['settle', 'unsettle', 'pin', 'unpin', 'archive', 'snooze', 'unsnooze', 'mark_unread', 'rename', 'regenerate_title', 'interrupt', 'send'],
      },
      payload: {
        type: 'object',
        description: 'rename: { title } · snooze: { snoozedUntil } · send: { text }',
      },
    },
  },
  execute: async ({ threadId, action, payload = {} }) => {
    const found = getAllThreads().find((t) => t.threadId === threadId);
    if (!found) throw new Error(`Thread not found: ${threadId}`);
    return await runThreadAction(found, action, payload);
  },
});

webmcp.registerTool({
  name: 'summarize_sessions',
  description: 'Get or refresh a plain-English progress-bar status summary via the Scratch side-chat for the active view or one thread.',
  inputSchema: {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: ['overview', 'thread'] },
      threadId: { type: 'string' },
      force: { type: 'boolean' },
    },
  },
  execute: async ({ scope = 'overview', threadId, force = false } = {}) => {
    if (scope === 'thread') {
      const found = getAllThreads().find((t) => t.threadId === threadId);
      if (!found) throw new Error(`Thread not found: ${threadId}`);
      return await postJson('/api/summarize', {
        scope: 'thread',
        environmentId: found._env.environmentId,
        threadId: found.threadId,
        force,
      });
    }
    return await postJson('/api/summarize', {
      scope: 'overview',
      machine: state.filters.machine || 'all',
      filter: state.filter,
      force,
    });
  },
});

async function boot() {
  const [res, sumRes] = await Promise.all([
    fetch('/api/state'),
    fetch('/api/summaries').catch(() => null),
  ]);
  const data = await res.json();
  state.snapshot = data.snapshot;
  state.environmentAliases = data.config?.environmentAliases || {};
  state.live = data.live || null;
  if (sumRes?.ok) {
    try {
      const sumData = await sumRes.json();
      state.summaries = sumData.entries || {};
    } catch {}
  }
  populateMachinePills();
  renderLive();
  syncSummaryIndicator();
  updateSummary();
  await mountView(state.viewId);

  const ev = new EventSource('/api/events');
  ev.addEventListener('connected', (e) => {
    state.sseOk = true;
    try {
      state.live = JSON.parse(e.data).live || state.live;
    } catch {}
    renderLive();
  });
  ev.addEventListener('snapshot', (e) => {
    const next = JSON.parse(e.data);
    state.snapshot = next.snapshot;
    if (next.live) state.live = next.live;
    populateMachinePills();
    renderLive();
    syncSummaryIndicator();
    notifyView();
  });
  ev.addEventListener('summaries', (e) => {
    try {
      const next = JSON.parse(e.data);
      if (next?.entries) state.summaries = next.entries;
      syncSummaryIndicator();
    } catch {}
  });
  ev.addEventListener('status', (e) => {
    state.live = JSON.parse(e.data);
    renderLive();
  });
  ev.onerror = () => {
    state.sseOk = false;
    renderLive();
  };
}

boot();
