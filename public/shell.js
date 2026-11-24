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

  const environments = (state.snapshot.environments || [])
    .filter((env) => state.filters.machine === 'all' || env.environmentId === state.filters.machine)
    .map((env) => {
      const threads = env.threads || [];
      const byId = new Map(threads.map((t) => [t.threadId, t]));

      // Step 1: Decide which threads directly match the scope + extra filters
      const matched = new Set();
      for (const t of threads) {
        if (state.filter === 'active' && t.settled) continue;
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
});

searchInput.addEventListener('input', (e) => {
  state.search = e.target.value.trim();
  notifyView();
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !filterPop.hidden) {
    setPopOpen(false);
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

async function boot() {
  const res = await fetch('/api/state');
  const data = await res.json();
  state.snapshot = data.snapshot;
  state.environmentAliases = data.config?.environmentAliases || {};
  populateMachinePills();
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
    populateMachinePills();
    notifyView();
  });
  ev.onerror = () => {
    sseDot.classList.remove('ok');
    sseDot.title = 'SSE reconnecting…';
  };
}

boot();
