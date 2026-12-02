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
const summaryBusyPill = document.getElementById('summary-btn');
const summaryLabel = document.getElementById('summary-label');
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
    stage.innerHTML = `<div style="padding:24px;color:var(--fg-muted);">View <code>${escHtml(viewId)}</code> failed to load: ${escHtml(err.message)}</div>`;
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
let modalBusy = false; // a bulk action is running: Escape and backdrop clicks must not close it

function closeModal(value = null) {
  if (modalBusy) return;
  modalBackdrop.hidden = true;
  modalCard.classList.remove('is-summary');
  modalCard.innerHTML = '';
  openSummaryThread = null;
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

function latestSubtreeUpdatedAt(environmentId, threadId) {
  const all = getAllThreads();
  const byParent = new Map();
  let root = null;
  for (const t of all) {
    if (t.threadId === threadId && t._env.environmentId === environmentId) root = t;
    const pid = t.parentThreadId || t.delegatedFrom?.threadId || null;
    if (!pid) continue;
    if (!byParent.has(pid)) byParent.set(pid, []);
    byParent.get(pid).push(t);
  }
  let latest = root?.updatedAt || null;
  const seen = new Set([threadId]);
  const queue = [threadId];
  while (queue.length) {
    const cur = queue.shift();
    for (const ch of byParent.get(cur) || []) {
      if (seen.has(ch.threadId)) continue;
      seen.add(ch.threadId);
      if (ch.updatedAt && (!latest || ch.updatedAt > latest)) latest = ch.updatedAt;
      queue.push(ch.threadId);
    }
  }
  return latest;
}

function isSummaryStale(entry) {
  if (!entry?.generatedAt) return false;
  const gen = Date.parse(entry.generatedAt);
  if (!Number.isFinite(gen)) return false;
  const sourceIso =
    (entry.scope === 'thread' && latestSubtreeUpdatedAt(entry.environmentId, entry.threadId)) ||
    entry.sourceUpdatedAt ||
    null;
  const src = Date.parse(sourceIso || '');
  return Number.isFinite(src) && src > gen + 1000;
}

function syncSummaryIndicator() {}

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

  const d = entry.data || {};
  const stage = d.stage || 'in_progress';
  const pct = Number.isFinite(d.progressPct) ? d.progressPct : 0;
  const items = Array.isArray(d.items) ? d.items : [];
  const children = Array.isArray(d.children) ? d.children : [];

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
        ? `<div class="sum-section-title">Progress breakdown</div>
           <div class="sum-list">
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
    ${
      children.length
        ? `<div class="sum-section-title">Child threads &amp; subagents (${children.length})</div>
           <div class="sum-list">
            ${children
              .map((ch) => {
                const st = ch.stage || 'in_progress';
                const cp = Number.isFinite(ch.progressPct) ? ch.progressPct : 0;
                const sub = [ch.relationship, ch.machine].filter(Boolean).join(' · ');
                return `
                <div class="sum-track" data-sum-env="${escHtml(ch.environmentId || '')}" data-sum-thread="${escHtml(ch.threadId || '')}">
                  <div class="sum-track-top">
                    <button type="button" class="sum-track-title" data-sum-open title="Open thread in T3 Code">${escHtml(ch.title)}</button>
                    <span class="sum-stage sum-stage--${escHtml(st)}">${escHtml(STAGE_LABELS[st] || st)}</span>
                  </div>
                  ${sub ? `<div class="sum-track-sub">${escHtml(sub)}</div>` : ''}
                  <div class="sum-bar-row">
                    <div class="sum-bar-track"><div class="sum-bar-fill sum-bar-fill--${escHtml(st)}" style="width:${cp}%"></div></div>
                    <span class="sum-bar-pct">${cp}%</span>
                  </div>
                  ${ch.note ? `<div class="sum-text">${escHtml(ch.note)}</div>` : ''}
                </div>`;
              })
              .join('')}
          </div>`
        : ''
    }
    ${renderHistoryHtml(entry.history)}`;
}

let hoveredThreadRef = null;
let openSummaryThread = null;
const inflightSummaries = new Map(); // key -> { title, promise }

stage.addEventListener('pointerover', (e) => {
  const el = e.target.closest?.('[data-thread-id]');
  if (el) {
    hoveredThreadRef = { envId: el.dataset.envId, threadId: el.dataset.threadId };
  }
});
stage.addEventListener('pointerout', (e) => {
  const leaving = e.target.closest?.('[data-thread-id]');
  if (!leaving) return;
  const entering = e.relatedTarget?.closest?.('[data-thread-id]');
  if (!entering) hoveredThreadRef = null;
});
stage.addEventListener('pointerleave', () => { hoveredThreadRef = null; });

function resolveTargetThreadForShortcut() {
  if (hoveredThreadRef) {
    const found = findThreadByIds(hoveredThreadRef.envId, hoveredThreadRef.threadId);
    if (found) return found;
  }
  const el =
    stage.querySelector('.is-kbd[data-thread-id]') ||
    stage.querySelector('.v2-node--focused[data-thread-id]') ||
    [...stage.querySelectorAll('.v3-thread-row.is-selected[data-thread-id]')].pop() ||
    null;
  if (el) {
    const found = findThreadByIds(el.dataset.envId, el.dataset.threadId);
    if (found) return found;
  }
  return null;
}

function setSummaryBusyUi() {
  if (!summaryBusyPill) return;
  const count = inflightSummaries.size;
  summaryBusyPill.hidden = count === 0;
  if (count > 0 && summaryLabel) {
    const first = inflightSummaries.values().next().value;
    summaryLabel.textContent = count > 1
      ? `Summarizing ${count} threads…`
      : `Summarizing ${first?.title || 'thread'}…`;
  }
}

function showSummaryModal(entry, thread = null) {
  const resolvedThread = thread || findThreadByIds(entry.environmentId, entry.threadId);
  openSummaryThread = resolvedThread || {
    threadId: entry.threadId,
    title: entry.title || 'Thread',
    _env: { environmentId: entry.environmentId },
  };
  const titleText = resolvedThread?.title || entry.title || 'Thread summary';

  modalCard.classList.add('is-summary');
  modalCard.innerHTML = `
    <div class="modal-head">
      <div class="sum-head-left">
        <span class="modal-title">${escHtml(titleText)}</span>
      </div>
      <div class="sum-head-actions">
        <button class="modal-btn" type="button" id="sum-refresh" title="Refresh summary (Shift+S)">Refresh</button>
        <button class="modal-close" type="button" aria-label="Close">×</button>
      </div>
    </div>
    <div class="modal-body" id="sum-body"></div>
  `;
  modalBackdrop.hidden = false;

  const bodyEl = modalCard.querySelector('#sum-body');
  bodyEl.innerHTML = renderSummaryBody(entry);

  modalCard.querySelector('.modal-close').addEventListener('click', () => closeModal());
  modalCard.querySelector('#sum-refresh').addEventListener('click', () => {
    const target = openSummaryThread;
    closeModal();
    if (target) openSummaryModal({ thread: target, force: true });
  });

  bodyEl.querySelectorAll('[data-sum-open]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const card = btn.closest('.sum-track');
      const envId = card?.dataset.sumEnv;
      const tid = card?.dataset.sumThread;
      if (envId && tid) focusThread(envId, tid, btn.textContent || '');
    });
  });
}

async function openSummaryModal({ thread = null, force = false } = {}) {
  if (!thread) {
    showToast('Hover or select a thread, then press S to summarize');
    return;
  }
  const envId = thread._env?.environmentId;
  const threadId = thread.threadId;
  if (!envId || !threadId) return;
  const key = `thread:${envId}:${threadId}`;

  const cached = !force ? state.summaries[key] : null;
  if (cached) {
    showSummaryModal(cached, thread);
    return;
  }

  if (inflightSummaries.has(key)) {
    showToast('Summarizing… will open when ready');
    return;
  }

  if (!modalBackdrop.hidden && modalCard.classList.contains('is-summary')) {
    closeModal();
  }

  const payload = { scope: 'thread', environmentId: envId, threadId, force };
  const job = { title: thread.title || 'thread', promise: null };
  job.promise = postJson('/api/summarize', payload)
    .then((data) => {
      if (!data?.entry) return;
      state.summaries[data.entry.key] = data.entry;
      if (modalBackdrop.hidden || modalCard.classList.contains('is-summary')) {
        showSummaryModal(data.entry, thread);
      } else {
        showToast(`Summary ready · ${thread.title}`);
      }
    })
    .catch((err) => {
      showToast(`Summary error: ${err.message}`);
    })
    .finally(() => {
      inflightSummaries.delete(key);
      setSummaryBusyUi();
    });

  inflightSummaries.set(key, job);
  setSummaryBusyUi();
  return job.promise;
}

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

// Bulk Settle / Archive for a project or a thread and its children.
// Everything is read from the unfiltered snapshot, so hidden (settled, filtered) threads count too.
const UNASSIGNED_PROJECT = '__unassigned__';
const BATCH_VERB = { settle: 'Settle', archive: 'Archive', settle_archive: 'Settle & archive' };
const BATCH_DONE = { settle: 'Settled', archive: 'Archived', settle_archive: 'Settled & archived' };

const threadKeyOf = (envId, threadId) => `${envId}::${threadId}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Children of every thread, keyed by env + thread id: local parentThreadId and cross-machine delegatedFrom. */
function buildChildIndex() {
  const byParent = new Map();
  for (const t of getAllThreads()) {
    const envId = t._env.environmentId;
    const parents = new Set();
    if (t.parentThreadId && t.parentThreadId !== t.threadId) parents.add(threadKeyOf(envId, t.parentThreadId));
    if (t.delegatedFrom?.threadId) parents.add(threadKeyOf(t.delegatedFrom.environmentId || envId, t.delegatedFrom.threadId));
    for (const pk of parents) {
      if (!byParent.has(pk)) byParent.set(pk, []);
      byParent.get(pk).push(t);
    }
  }
  return byParent;
}

/** The given threads plus all their descendants, each once (cycle-safe). */
function withDescendants(roots) {
  const byParent = buildChildIndex();
  const seen = new Set();
  const out = [];
  const queue = [];
  for (const t of roots) {
    const key = threadKeyOf(t._env.environmentId, t.threadId);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    queue.push(key);
  }
  while (queue.length) {
    for (const ch of byParent.get(queue.shift()) || []) {
      const key = threadKeyOf(ch._env.environmentId, ch.threadId);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(ch);
      queue.push(key);
    }
  }
  return out;
}

function collectSubtreeThreads(envId, threadId) {
  const root = findThreadByIds(envId, threadId);
  return root ? withDescendants([root]) : [];
}

function collectProjectThreads(envId, projectId) {
  const roots = getAllThreads().filter((t) => {
    if (t._env.environmentId !== envId) return false;
    return projectId === UNASSIGNED_PROJECT ? !t.projectId : t.projectId === projectId;
  });
  return withDescendants(roots);
}

function batchTargetsFor(action, threads) {
  return action === 'settle' ? threads.filter((t) => !t.settled) : threads;
}

function describeThreadMix(list) {
  const subs = list.filter(isSubagentThread).length;
  const parents = list.length - subs;
  if (!subs) return plural(list.length, 'thread');
  const mix = parents ? `${plural(parents, 'parent')} · ${plural(subs, 'subagent')}` : plural(subs, 'subagent');
  return `${plural(list.length, 'thread')} (${mix})`;
}

function bulkMenuItems(threads, labels) {
  const unsettled = threads.filter((t) => !t.settled).length;
  return [
    ...(unsettled > 0 ? [{ id: 'bulk-settle', label: `${labels.settle} (${unsettled})`, tag: 'live', live: true }] : []),
    { id: 'bulk-archive', label: `${labels.archive} (${threads.length})`, tag: 'live', live: true, danger: true },
    { id: 'bulk-settle_archive', label: `${labels.settleArchive} (${threads.length})`, tag: 'live', live: true, danger: true },
  ];
}

/**
 * Confirm a bulk action. Live threads are skipped unless the user ticks the box.
 * `scope` is { title, subtitle }; `threads` is the full candidate set (already filtered for the action).
 */
function openBatchConfirmModal({ action, scope, threads }) {
  const verb = BATCH_VERB[action];
  const keys = threads.map((t) => [t._env.environmentId, t.threadId]);
  const liveThreads = threads.filter((t) => isLiveStatus(t.status));
  const liveStatuses = [...new Set(liveThreads.map((t) => t.status))].join('/');
  const danger = action !== 'settle';

  modalCard.classList.remove('is-summary');
  openSummaryThread = null;
  modalCard.innerHTML = `
    <div class="modal-head">
      <span class="modal-title">${escHtml(`${verb} · ${scope.title}`)}</span>
      <button class="modal-close" type="button" aria-label="Close">×</button>
    </div>
    <div class="modal-body">
      <div class="batch-scope">${escHtml(scope.subtitle)}</div>
      <div class="batch-summary" id="b-sum"></div>
      ${action === 'settle_archive' ? '<div class="batch-note">Each thread is settled, then archived.</div>' : ''}
      ${liveThreads.length
        ? `<div class="batch-live" id="b-live-note"></div>
           <label class="batch-include"><input type="checkbox" id="b-live" /> ${escHtml(`Include ${plural(liveThreads.length, 'live thread')}`)}</label>`
        : ''}
    </div>
    <div class="modal-foot">
      <button class="modal-btn" type="button" id="b-cancel">Cancel</button>
      <button class="modal-btn ${danger ? 'danger' : 'primary'}" type="button" id="b-ok"></button>
    </div>`;
  modalBackdrop.hidden = false;

  const sumEl = modalCard.querySelector('#b-sum');
  const okBtn = modalCard.querySelector('#b-ok');
  const cancelBtn = modalCard.querySelector('#b-cancel');
  const liveBox = modalCard.querySelector('#b-live');
  const liveNote = modalCard.querySelector('#b-live-note');

  // Status can change while the modal is open, so the final set is re-read from the current snapshot.
  const effectiveTargets = () => {
    const includeLive = Boolean(liveBox?.checked);
    const out = [];
    for (const [envId, threadId] of keys) {
      const t = findThreadByIds(envId, threadId);
      if (!t) continue;
      if (action === 'settle' && t.settled) continue;
      if (!includeLive && isLiveStatus(t.status)) continue;
      out.push(t);
    }
    return out;
  };
  const sync = () => {
    const list = effectiveTargets();
    sumEl.textContent = list.length ? describeThreadMix(list) : 'Nothing to do';
    okBtn.textContent = `${verb} ${plural(list.length, 'thread')}`;
    okBtn.disabled = list.length === 0;
    if (liveNote) {
      liveNote.textContent = `${plural(liveThreads.length, 'live thread')} (${liveStatuses}) will be ${liveBox.checked ? 'included' : 'skipped'}`;
    }
  };
  sync();
  liveBox?.addEventListener('change', sync);
  modalCard.querySelector('.modal-close').addEventListener('click', () => closeModal());
  cancelBtn.addEventListener('click', () => closeModal());
  okBtn.addEventListener('click', async () => {
    if (modalBusy) return;
    const list = effectiveTargets();
    if (!list.length) return sync();
    modalBusy = true;
    for (const b of modalCard.querySelectorAll('button, input')) b.disabled = true;
    okBtn.textContent = 'Working…';
    let message;
    try {
      const ordered = action === 'settle' ? list : [...list].reverse();
      const data = await postJson('/api/thread-batch-action', {
        action,
        targets: ordered.map((t) => ({ environmentId: t._env.environmentId, threadId: t.threadId })),
      });
      const done = data.succeededCount || 0;
      const failed = data.failedCount || 0;
      if (!failed) message = `${BATCH_DONE[action]} ${plural(done, 'thread')}`;
      else if (!done) message = `${verb} failed for ${plural(failed, 'thread')}: ${data.failed?.[0]?.error || 'error'}`;
      else message = `${BATCH_DONE[action]} ${done} of ${plural(done + failed, 'thread')} · ${failed} failed`;
    } catch (err) {
      message = `Error: ${err.message}`;
    } finally {
      modalBusy = false;
      closeModal();
    }
    showToast(message);
  });
  okBtn.focus();
}

function confirmBulk(action, scope, threads) {
  const targets = batchTargetsFor(action, threads);
  if (!targets.length) return showToast('Nothing to do');
  openBatchConfirmModal({ action, scope, threads: targets });
}

function findProject(envId, projectId) {
  const env = (state.snapshot?.environments || []).find((e) => e.environmentId === envId) || null;
  if (!env) return null;
  const proj = (env.projects || []).find((p) => p.id === projectId);
  const title = proj ? proj.title : 'Unassigned';
  return { env, id: projectId, title: title || 'Project' };
}

function openProjectCtxMenu(x, y, envId, projectId) {
  const project = findProject(envId, projectId);
  if (!project) return;
  const threads = collectProjectThreads(envId, projectId);
  const active = threads.filter((t) => !t.settled).length;
  const alias = state.environmentAliases[envId] || project.env.label || envId;
  const items = threads.length
    ? bulkMenuItems(threads, { settle: 'Settle all threads', archive: 'Archive all threads', settleArchive: 'Settle & archive all' })
    : [];
  const scope = { title: project.title, subtitle: `Project on ${alias}` };
  renderCtxMenu(x, y, {
    title: project.title,
    sub: `${alias} · ${plural(threads.length, 'thread')} (${active} active)`,
    items: items.length ? items : [{ id: 'none', label: 'No threads in this project', disabled: true }],
  });
  ctxMenu.onclick = (ev) => {
    ev.stopPropagation();
    const btn = ev.target.closest('[data-ctx]');
    if (!btn || btn.disabled) return;
    closeCtxMenu();
    const action = btn.dataset.ctx.replace(/^bulk-/, '');
    if (BATCH_VERB[action]) confirmBulk(action, scope, collectProjectThreads(envId, projectId));
  };
}

function ctxItemsHtml(items) {
  return items
    .map((it) =>
      it.sep
        ? '<div class="ctx-sep"></div>'
        : `<button class="ctx-item${it.danger ? ' danger' : ''}" type="button" role="menuitem" data-ctx="${escHtml(it.id)}"${it.disabled ? ' disabled' : ''}>
             <span>${escHtml(it.label)}</span>
             ${it.tag ? `<span class="ctx-tag${it.live ? ' live' : ''}">${escHtml(it.tag)}</span>` : ''}
           </button>`
    )
    .join('');
}

function renderCtxMenu(x, y, { title, sub, items }) {
  ctxMenu.innerHTML = `
    <div class="ctx-head">
      <div class="ctx-title">${escHtml(title)}</div>
      <div class="ctx-sub">${escHtml(sub)}</div>
    </div>
    ${ctxItemsHtml(items)}
  `;
  positionCtxMenu(x, y);
}

function positionCtxMenu(x, y) {
  ctxMenu.hidden = false;
  ctxMenu.scrollTop = 0;
  const rect = ctxMenu.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - rect.width - 8);
  const top = Math.min(y, window.innerHeight - rect.height - 8);
  ctxMenu.style.setProperty('--menu-x', `${Math.max(8, left)}px`);
  ctxMenu.style.setProperty('--menu-y', `${Math.max(8, top)}px`);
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
  const subtree = collectSubtreeThreads(thread._env.environmentId, thread.threadId);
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
      label: 'Summarize thread & children',
      tag: state.summaries[`thread:${thread._env.environmentId}:${thread.threadId}`]
        ? `S · ${formatRelAgo(state.summaries[`thread:${thread._env.environmentId}:${thread.threadId}`].generatedAt)}`
        : 'S',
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
    ...(subtree.length > 1
      ? [{ sep: true }, ...bulkMenuItems(subtree, {
          settle: 'Settle thread & children',
          archive: 'Archive thread & children',
          settleArchive: 'Settle & archive all',
        })]
      : []),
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
    ${ctxItemsHtml(items)}
  `;
  positionCtxMenu(x, y);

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
      openSummaryModal({ thread });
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
    } else if (cmd.startsWith('bulk-')) {
      const others = subtree.length - 1;
      confirmBulk(cmd.slice(5), {
        title: thread.title,
        subtitle: `This thread and ${plural(others, 'descendant')} on ${alias}`,
      }, collectSubtreeThreads(thread._env.environmentId, thread.threadId));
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

function openProjectMenu(envId, projectId, x, y) {
  if (!filterPop.hidden) setPopOpen(false);
  if (!livePop.hidden) setLivePopOpen(false);
  openProjectCtxMenu(x, y, envId, projectId);
}

function showThreadMenu(e, x, y) {
  const el = e.target.closest('[data-thread-id]');
  if (!el) {
    const projEl = e.target.closest('[data-project-id]');
    if (!projEl) return;
    e.preventDefault();
    e.stopPropagation();
    openProjectMenu(projEl.dataset.envId, projEl.dataset.projectId, x, y);
    return;
  }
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
let longPress = null; // { pointerId, x, y, envId, threadId | projectId, timer, fired }
let swallowClickUntil = 0;

function cancelLongPress() {
  if (!longPress) return;
  clearTimeout(longPress.timer);
  longPress = null;
}

// Tells the active view a long-press took over, so the Graph stops panning under the sheet.
function announceLongPress(lp) {
  stage.dispatchEvent(new CustomEvent('t3:thread-longpress', {
    detail: { environmentId: lp.envId, threadId: lp.threadId, projectId: lp.projectId || null },
  }));
}

function fireLongPress(lp) {
  lp.fired = true;
  if (lp.projectId) {
    announceLongPress(lp);
    try { navigator.vibrate?.(8); } catch { /* haptics are optional */ }
    openProjectMenu(lp.envId, lp.projectId, lp.x, lp.y);
    return;
  }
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
  const threadEl = e.target.closest('[data-thread-id]');
  const projEl = threadEl ? null : e.target.closest('[data-project-id]');
  const el = threadEl || projEl;
  if (!el) return;
  // A Columns project row is itself a <button>; any other control inside a row keeps its own tap.
  const control = e.target.closest('button, a, input, textarea, select');
  if (control && !(projEl && control === projEl)) return;
  const lp = {
    pointerId: e.pointerId,
    x: e.clientX,
    y: e.clientY,
    envId: el.dataset.envId,
    threadId: threadEl ? el.dataset.threadId : null,
    projectId: projEl ? el.dataset.projectId : null,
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
      } else if (e.key === 'S' && openSummaryThread) {
        e.preventDefault();
        const target = openSummaryThread;
        closeModal();
        openSummaryModal({ thread: target, force: true });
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
    if (e.key === 's' || e.key === 'S') {
      const target = resolveTargetThreadForShortcut();
      openSummaryModal({ thread: target, force: e.key === 'S' });
    }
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
  name: 'batch_thread_action',
  description: 'Settle, archive, or settle & archive many threads in one live T3 Code call: explicit targets, every thread of a project, or a thread and all its children. Live (running/waiting) threads are skipped unless includeLive is true.',
  inputSchema: {
    type: 'object',
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['settle', 'archive', 'settle_archive'] },
      targets: {
        type: 'array',
        maxItems: 500,
        description: 'Explicit threads (used instead of scope); environmentId is looked up when omitted',
        items: { type: 'object', required: ['threadId'], properties: { threadId: { type: 'string' }, environmentId: { type: 'string' } } },
      },
      scope: { type: 'string', enum: ['thread', 'project'] },
      threadId: { type: 'string', description: 'scope=thread: the parent thread' },
      projectId: { type: 'string', description: 'scope=project: the project id (or __unassigned__)' },
      environmentId: { type: 'string', description: 'Machine; required for scope=project when several machines share the project id' },
      includeLive: { type: 'boolean', description: 'Also act on running/waiting threads (default false)' },
    },
  },
  execute: async ({ action, targets: explicit, scope, threadId, projectId, environmentId, includeLive = false } = {}) => {
    if (!BATCH_VERB[action]) throw new Error(`Unsupported action: ${action}`);
    let threads;
    if (Array.isArray(explicit) && explicit.length) {
      threads = explicit.map((t) => {
        const found = findThreadByIds(t?.environmentId, t?.threadId);
        if (!found) throw new Error(`Thread not found: ${t?.threadId}`);
        return found;
      });
    } else if (scope === 'thread') {
      const found = getAllThreads().find((t) => t.threadId === threadId && (!environmentId || t._env.environmentId === environmentId));
      if (!found) throw new Error(`Thread not found: ${threadId}`);
      threads = collectSubtreeThreads(found._env.environmentId, found.threadId);
    } else if (scope === 'project') {
      const owners = (state.snapshot?.environments || []).filter((env) =>
        (!environmentId || env.environmentId === environmentId) &&
        ((env.projects || []).some((p) => p.id === projectId) ||
          (env.threads || []).some((t) => (projectId === UNASSIGNED_PROJECT ? !t.projectId : t.projectId === projectId))));
      if (!owners.length) throw new Error(`Project not found: ${projectId}`);
      if (owners.length > 1) throw new Error('Several machines have this project; pass environmentId.');
      threads = collectProjectThreads(owners[0].environmentId, projectId);
    } else {
      throw new Error(`Unsupported scope: ${scope}`);
    }
    const candidates = batchTargetsFor(action, threads);
    const targets = includeLive ? candidates : candidates.filter((t) => !isLiveStatus(t.status));
    const skippedLive = candidates.length - targets.length;
    if (!targets.length) return { ok: true, action, succeededCount: 0, failedCount: 0, failed: [], skippedLive };
    const data = await postJson('/api/thread-batch-action', {
      action,
      targets: targets.map((t) => ({ environmentId: t._env.environmentId, threadId: t.threadId })),
    });
    return { ...data, skippedLive };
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
