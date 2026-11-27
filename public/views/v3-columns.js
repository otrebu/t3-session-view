// View 3: macOS Finder Miller Columns + Live Branch Drilldown

const ALL_ACTIVE_SCOPE = 'all-active';

function makeThreadKey(environmentId, threadId) {
  return `${environmentId}::${threadId}`;
}

function makeProjectScope(environmentId, projectId) {
  return `project:${environmentId}::${projectId}`;
}

function cleanTitle(raw) {
  if (!raw) return 'Untitled thread';
  return String(raw).replace(/\s+/g, ' ').trim();
}

function formatModel(model) {
  if (!model) return '';
  let m = String(model).trim();
  if (m === 'gemini-pro-orchestrator-neon') return 'gemini-orch';
  m = m.replace(/^claude-/, '');
  return m;
}

function formatMachineShort(env) {
  if (!env) return '';
  if (env.role === 'local') return 'local';
  const m = String(env.machine || '').replace(/\s*\([^)]*\)\s*/g, '').trim();
  return m || env.role || 'remote';
}

function formatRelativeTime(iso, nowMs) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return 'now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 14) return `${days}d`;
  const d = new Date(ts);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function statusPriority(thread, currentThreadId) {
  if (thread.status === 'running') return 0;
  if (thread.status === 'waiting') return 1;
  if (thread.threadId === currentThreadId) return 2;
  if (thread.pinned && !thread.settled) return 3;
  if (!thread.settled) return 4;
  if (thread.pinned) return 5;
  return 6;
}

function compareThreads(a, b, currentThreadId) {
  const pa = statusPriority(a, currentThreadId);
  const pb = statusPriority(b, currentThreadId);
  if (pa !== pb) return pa - pb;
  return (b.updatedMs || 0) - (a.updatedMs || 0);
}

function dotClassForThread(thread) {
  if (thread.status === 'running') return 'v3-dot v3-dot--running';
  if (thread.status === 'waiting') return 'v3-dot v3-dot--waiting';
  if (thread.settled) return 'v3-dot v3-dot--settled';
  if (thread.status === 'completed') return 'v3-dot v3-dot--completed';
  return 'v3-dot v3-dot--idle';
}

function dotClassForList(threads) {
  if (threads.some((t) => t.status === 'running')) return 'v3-dot v3-dot--running';
  if (threads.some((t) => t.status === 'waiting')) return 'v3-dot v3-dot--waiting';
  if (threads.some((t) => !t.settled)) return 'v3-dot v3-dot--active';
  return 'v3-dot v3-dot--settled';
}

function appendHighlightedText(parent, text, query) {
  if (!query) {
    parent.textContent = text;
    return;
  }
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  let idx = 0;
  while (idx < text.length) {
    const matchAt = lower.indexOf(q, idx);
    if (matchAt === -1) {
      parent.appendChild(document.createTextNode(text.slice(idx)));
      break;
    }
    if (matchAt > idx) {
      parent.appendChild(document.createTextNode(text.slice(idx, matchAt)));
    }
    const mark = document.createElement('mark');
    mark.className = 'v3-hl';
    mark.textContent = text.slice(matchAt, matchAt + q.length);
    parent.appendChild(mark);
    idx = matchAt + q.length;
  }
}

/**
 * Build the cross-environment thread graph & visibility index from snapshot + filter/search.
 */
function buildModel(data) {
  const snapshot = data?.snapshot || null;
  const filter = data?.filter || 'active';
  const search = (data?.search || '').trim();
  const query = search.toLowerCase();
  const currentThreadId = data?.currentThreadId || snapshot?.currentThreadId || null;

  const snapMs = snapshot?.generatedAt ? Date.parse(snapshot.generatedAt) : 0;
  const nowMs = Math.max(Date.now(), Number.isFinite(snapMs) ? snapMs : 0);

  const envMap = new Map();
  const projectMap = new Map();
  const threadMap = new Map();
  const allNodes = [];

  for (const env of snapshot?.environments || []) {
    envMap.set(env.environmentId, env);
    for (const p of env.projects || []) {
      projectMap.set(makeProjectScope(env.environmentId, p.id), {
        scopeId: makeProjectScope(env.environmentId, p.id),
        environmentId: env.environmentId,
        envLabel: env.label,
        env,
        project: p,
        threads: [],
      });
    }
  }

  for (const env of snapshot?.environments || []) {
    const projById = new Map((env.projects || []).map((p) => [p.id, p]));
    for (const raw of env.threads || []) {
      const key = makeThreadKey(env.environmentId, raw.threadId);
      const proj = projById.get(raw.projectId) || null;
      const node = {
        ...raw,
        key,
        environmentId: env.environmentId,
        envLabel: env.label,
        envRole: env.role,
        envMachine: env.machine,
        env,
        projectTitle: proj ? proj.title : 'workspace',
        cleanTitle: cleanTitle(raw.title),
        updatedMs: raw.updatedAt ? Date.parse(raw.updatedAt) || 0 : 0,
        children: [],
        localParentKey: null,
        delegatedParentKey: null,
      };
      threadMap.set(key, node);
      allNodes.push(node);

      const pScope = makeProjectScope(env.environmentId, raw.projectId);
      if (projectMap.has(pScope)) {
        projectMap.get(pScope).threads.push(node);
      }
    }
  }

  // Wire local parentThreadId AND cross-machine delegatedFrom edges
  for (const node of allNodes) {
    if (node.parentThreadId) {
      const pk = makeThreadKey(node.environmentId, node.parentThreadId);
      if (pk !== node.key && threadMap.has(pk)) {
        node.localParentKey = pk;
        threadMap.get(pk).children.push(node);
      }
    }
    if (node.delegatedFrom?.environmentId && node.delegatedFrom?.threadId) {
      const dk = makeThreadKey(node.delegatedFrom.environmentId, node.delegatedFrom.threadId);
      if (dk !== node.key && dk !== node.localParentKey && threadMap.has(dk)) {
        node.delegatedParentKey = dk;
        threadMap.get(dk).children.push(node);
      }
    }
  }

  // Sort children deterministically
  for (const node of allNodes) {
    if (node.children.length > 1) {
      node.children.sort((a, b) => compareThreads(a, b, currentThreadId));
    }
  }

  // Self-match under filter + search
  const selfMatches = new Map();
  for (const node of allNodes) {
    const passesFilter = filter === 'all' ? true : !node.settled;
    let passesSearch = true;
    if (query) {
      const hay = [
        node.cleanTitle,
        node.model || '',
        node.provider || '',
        node.status || '',
        node.projectTitle || '',
        node.envLabel || '',
        node.threadId || '',
      ]
        .join(' ')
        .toLowerCase();
      passesSearch = hay.includes(query);
    }
    selfMatches.set(node.key, passesFilter && passesSearch);
  }

  // Recursive visibility: visible if self matches OR any descendant matches
  const visibleMap = new Map();
  function isVisible(key, visiting = new Set()) {
    if (visibleMap.has(key)) return visibleMap.get(key);
    if (visiting.has(key)) return false;
    visiting.add(key);
    const node = threadMap.get(key);
    if (!node) return false;
    let ok = Boolean(selfMatches.get(key));
    if (!ok) {
      for (const child of node.children) {
        if (isVisible(child.key, visiting)) {
          ok = true;
          break;
        }
      }
    }
    visibleMap.set(key, ok);
    return ok;
  }

  for (const node of allNodes) {
    isVisible(node.key);
  }

  function getVisibleChildren(node, ancestorKeys = null) {
    return node.children.filter((c) => {
      if (!visibleMap.get(c.key)) return false;
      if (ancestorKeys && ancestorKeys.has(c.key)) return false;
      return true;
    });
  }

  function countVisibleDescendants(node, seen = new Set()) {
    let count = 0;
    for (const c of node.children) {
      if (!visibleMap.get(c.key) || seen.has(c.key)) continue;
      seen.add(c.key);
      count += 1 + countVisibleDescendants(c, seen);
    }
    return count;
  }

  // Build Column 1 items (All Active + grouped environments/projects)
  const visibleAllNodes = allNodes.filter((n) => visibleMap.get(n.key));
  const allActiveRoots = visibleAllNodes
    .filter((n) => {
      const hasVisibleLocalParent = n.localParentKey && visibleMap.get(n.localParentKey);
      const hasVisibleDelegatedParent = n.delegatedParentKey && visibleMap.get(n.delegatedParentKey);
      return !hasVisibleLocalParent && !hasVisibleDelegatedParent;
    })
    .sort((a, b) => compareThreads(a, b, currentThreadId));

  const envGroups = [];
  const navItems = [
    {
      scopeId: ALL_ACTIVE_SCOPE,
      kind: 'quick',
      title: filter === 'active' ? 'All Active' : 'All Active & History',
      count: visibleAllNodes.length,
      rootCount: allActiveRoots.length,
      threads: visibleAllNodes,
      roots: allActiveRoots,
    },
  ];

  const rootsByScope = new Map();
  rootsByScope.set(ALL_ACTIVE_SCOPE, allActiveRoots);

  for (const env of snapshot?.environments || []) {
    const projEntries = [];
    for (const p of env.projects || []) {
      const scopeId = makeProjectScope(env.environmentId, p.id);
      const pInfo = projectMap.get(scopeId);
      const visibleProjThreads = (pInfo?.threads || []).filter((t) => visibleMap.get(t.key));
      const projThreadSet = new Set(visibleProjThreads.map((t) => t.key));

      // Root threads within this project: threads without a visible local parent inside this same project
      const projRoots = visibleProjThreads
        .filter((t) => !(t.localParentKey && projThreadSet.has(t.localParentKey)))
        .sort((a, b) => compareThreads(a, b, currentThreadId));

      rootsByScope.set(scopeId, projRoots);

      // Keep Column 1 super clean: hide empty projects under Active filter or active search
      if ((filter === 'active' || query) && visibleProjThreads.length === 0) {
        continue;
      }

      const item = {
        scopeId,
        kind: 'project',
        projectId: p.id,
        title: p.title,
        environmentId: env.environmentId,
        envLabel: env.label,
        count: visibleProjThreads.length,
        rootCount: projRoots.length,
        threads: visibleProjThreads,
        roots: projRoots,
      };
      projEntries.push(item);
      navItems.push(item);
    }

    if (projEntries.length > 0 || (filter === 'all' && !query)) {
      envGroups.push({
        env,
        projects: projEntries,
      });
    }
  }

  return {
    snapshot,
    filter,
    search,
    query,
    currentThreadId,
    nowMs,
    envMap,
    projectMap,
    threadMap,
    visibleMap,
    selfMatches,
    navItems,
    envGroups,
    rootsByScope,
    getVisibleChildren,
    countVisibleDescendants,
  };
}

export default {
  id: 'v3',
  label: 'Columns',

  mount(container, { getData, focusThread, threadActionsButton }) {
    const root = document.createElement('div');
    root.className = 'v3-columns';
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'T3 Code Session Columns');

    const compact = matchMedia('(max-width: 768px)');
    const panesEl = document.createElement('div');
    panesEl.className = 'v3-panes';

    const breadcrumbEl = document.createElement('footer');
    breadcrumbEl.className = 'v3-breadcrumb';
    breadcrumbEl.setAttribute('aria-label', 'Selection path');

    root.appendChild(panesEl);
    root.appendChild(breadcrumbEl);
    container.appendChild(root);

    // Local view state
    const ui = {
      data: getData(),
      model: null,
      selectedScope: ALL_ACTIVE_SCOPE,
      selectedPath: [], // array of thread keys for Col 2, Col 3, Col 4...
      focusedCol: 1, // 0 = nav column, 1 = root threads column, 2+ = subagent columns
      initialized: false,
      lastSearch: '',
      lastColumnCount: 0,
      openingKey: null,
      openingTimer: null,
      lastFocusCall: { key: null, ts: 0 },
      expandedDoneParents: new Set(),
    };

    const LIVE_OR_ALERT = new Set(['running', 'waiting', 'starting', 'preparing', 'queued', 'failed']);

    function hasAttentionInSubtree(node, model, ancestors) {
      if (
        LIVE_OR_ALERT.has(node.status) ||
        node.pinned ||
        node.threadId === model.currentThreadId
      ) {
        return true;
      }
      const nextAnc = new Set(ancestors);
      nextAnc.add(node.key);
      return model
        .getVisibleChildren(node, nextAnc)
        .some((ch) => hasAttentionInSubtree(ch, model, nextAnc));
    }

    function isDoneSubagent(node, model, ancestors) {
      return node.relationshipToParent === 'subagent' && !hasAttentionInSubtree(node, model, ancestors);
    }

    function triggerFocusThread(node) {
      if (!node) return;
      const now = Date.now();
      // Guard against double-triggering when double-clicking a leaf thread
      if (ui.lastFocusCall.key === node.key && now - ui.lastFocusCall.ts < 380) {
        return;
      }
      ui.lastFocusCall = { key: node.key, ts: now };

      ui.openingKey = node.key;
      clearTimeout(ui.openingTimer);
      ui.openingTimer = setTimeout(() => {
        if (ui.openingKey === node.key) {
          ui.openingKey = null;
          const row = panesEl.querySelector(`[data-thread-key="${CSS.escape(node.key)}"]`);
          if (row) row.classList.remove('is-opening');
        }
      }, 650);

      const row = panesEl.querySelector(`[data-thread-key="${CSS.escape(node.key)}"]`);
      if (row) row.classList.add('is-opening');

      Promise.resolve(focusThread(node.environmentId, node.threadId, node.cleanTitle)).catch(() => {
        // Shell displays error toast
      });
    }

    function reconcileSelection(model) {
      // Ensure selectedScope exists in current navItems
      const hasScope = model.navItems.some((item) => item.scopeId === ui.selectedScope);
      if (!hasScope) {
        ui.selectedScope = ALL_ACTIVE_SCOPE;
        ui.selectedPath = [];
      }

      const roots = model.rootsByScope.get(ui.selectedScope) || [];

      // On very first mount with data, auto-select a branch with children so Miller Columns shines immediately
      if (!ui.initialized && model.snapshot) {
        ui.initialized = true;
        if (!compact.matches && roots.length > 0) {
          const withChildren =
            roots.find((r) => r.threadId === model.currentThreadId && model.getVisibleChildren(r).length > 0) ||
            roots.find((r) => model.getVisibleChildren(r).length > 0) ||
            roots[0];
          ui.selectedPath = [withChildren.key];
          ui.focusedCol = 1;
        }
      }

      // Prune stale path entries that no longer exist or are no longer children of the preceding level
      const validPath = [];
      const ancestors = new Set();
      let currentList = roots;

      for (let i = 0; i < ui.selectedPath.length; i++) {
        const key = ui.selectedPath[i];
        const found = currentList.find((t) => t.key === key);
        if (!found) break;
        validPath.push(key);
        ancestors.add(key);
        currentList = model.getVisibleChildren(found, ancestors);
      }

      ui.selectedPath = validPath;

      // When the search query changes to a non-empty string, auto-drill to the first matching deep branch
      const searchChanged = model.query !== ui.lastSearch;
      ui.lastSearch = model.query;
      if (model.query && (searchChanged || ui.selectedPath.length === 0) && roots.length > 0) {
        const autoPath = [];
        const seen = new Set();
        let candidates = roots;
        while (candidates.length > 0) {
          const nextNode =
            candidates.find((t) => model.selfMatches.get(t.key)) || candidates[0];
          if (!nextNode || seen.has(nextNode.key)) break;
          autoPath.push(nextNode.key);
          seen.add(nextNode.key);
          if (model.selfMatches.get(nextNode.key)) break;
          candidates = model.getVisibleChildren(nextNode, seen);
        }
        if (autoPath.length > 0) {
          ui.selectedPath = autoPath;
          ui.focusedCol = autoPath.length;
        }
      }

      // Compute total column count to clamp focusedCol
      const cols = computeColumns(model);
      if (ui.focusedCol >= cols.length) {
        ui.focusedCol = Math.max(0, cols.length - 1);
      }
    }

    /**
     * Returns an array of column descriptors:
     * index 0: nav column (Machines & Projects)
     * index 1: root threads for selectedScope
     * index 2+: child threads for selectedPath[0], selectedPath[1], ...
     */
    function computeColumns(model) {
      const cols = [
        {
          index: 0,
          kind: 'nav',
          title: 'Workspaces',
          meta: `${(model.snapshot?.environments || []).length} envs`,
        },
      ];

      const navItem = model.navItems.find((n) => n.scopeId === ui.selectedScope) || model.navItems[0];
      const roots = model.rootsByScope.get(ui.selectedScope) || [];
      cols.push({
        index: 1,
        kind: 'threads',
        title: navItem ? navItem.title : 'Threads',
        meta: `${roots.length}`,
        threads: roots,
        parentNode: null,
        selectedKey: ui.selectedPath[0] || null,
        showScopeTag: ui.selectedScope === ALL_ACTIVE_SCOPE,
      });

      const ancestors = new Set();
      for (let depth = 0; depth < ui.selectedPath.length; depth++) {
        const parentKey = ui.selectedPath[depth];
        const parentNode = model.threadMap.get(parentKey);
        if (!parentNode) break;
        ancestors.add(parentKey);
        const children = model.getVisibleChildren(parentNode, ancestors);
        if (children.length === 0) break;

        const hasRemote = children.some((c) => c.environmentId !== parentNode.environmentId);
        const hasLocal = children.some((c) => c.environmentId === parentNode.environmentId);
        let colTitle = depth === 0 ? 'Subagents' : `Level ${depth + 2}`;
        if (hasRemote && !hasLocal) colTitle = 'Delegated';
        else if (hasRemote && hasLocal) colTitle = 'Subagents & Delegated';

        cols.push({
          index: depth + 2,
          kind: 'threads',
          title: colTitle,
          meta: `${children.length}`,
          threads: children,
          parentNode,
          selectedKey: ui.selectedPath[depth + 1] || null,
          showScopeTag: false,
        });
      }

      return cols;
    }

    function renderNavColumn(col, model) {
      const colEl = document.createElement('section');
      colEl.className = `v3-col v3-col--nav${ui.focusedCol === 0 ? ' is-focused' : ''}`;
      colEl.dataset.colIndex = '0';

      const head = document.createElement('div');
      head.className = 'v3-col-head';
      head.innerHTML = `<span class="v3-col-title"></span><span class="v3-col-meta"></span>`;
      head.querySelector('.v3-col-title').textContent = col.title;
      head.querySelector('.v3-col-meta').textContent = col.meta;
      colEl.appendChild(head);

      const body = document.createElement('div');
      body.className = 'v3-col-body';
      body.setAttribute('role', 'listbox');
      body.setAttribute('aria-label', 'Machines and Projects');

      // Quick "All Active" top item
      const quickItem = model.navItems[0];
      if (quickItem) {
        const btn = buildNavRow(quickItem, true);
        body.appendChild(btn);
      }

      const divider = document.createElement('div');
      divider.className = 'v3-divider';
      body.appendChild(divider);

      // Grouped quietly by environment
      for (const group of model.envGroups) {
        const envWrap = document.createElement('div');
        envWrap.className = 'v3-env-group';

        const envHead = document.createElement('div');
        envHead.className = 'v3-env-head';

        const nameWrap = document.createElement('div');
        nameWrap.className = 'v3-env-name-wrap';

        const envDot = document.createElement('span');
        envDot.className = `v3-env-dot${group.env.status === 'reachable' ? ' is-reachable' : ''}`;
        envDot.title = group.env.status || '';

        const envLabel = document.createElement('span');
        envLabel.className = 'v3-env-label';
        envLabel.textContent = group.env.label;

        nameWrap.appendChild(envDot);
        nameWrap.appendChild(envLabel);

        const envRole = document.createElement('span');
        envRole.className = 'v3-env-role';
        envRole.textContent = formatMachineShort(group.env);

        envHead.appendChild(nameWrap);
        envHead.appendChild(envRole);
        envWrap.appendChild(envHead);

        for (const projItem of group.projects) {
          envWrap.appendChild(buildNavRow(projItem, false));
        }

        body.appendChild(envWrap);
      }

      if (model.envGroups.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'v3-empty';
        empty.innerHTML = `<div class="v3-empty-title">No matching projects</div>Try clearing the search or switching to All.`;
        body.appendChild(empty);
      }

      colEl.appendChild(body);
      return colEl;
    }

    function buildNavRow(item, isQuick) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = ui.selectedScope === item.scopeId;
      btn.className = `v3-nav-row${isQuick ? ' v3-nav-row--quick' : ''}${isSelected ? ' is-selected' : ''}${
        item.count === 0 ? ' is-empty' : ''
      }`;
      btn.dataset.scopeId = item.scopeId;
      if (item.kind === 'project') {
        btn.dataset.projectId = item.projectId;
        btn.dataset.envId = item.environmentId;
      }
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(isSelected));

      const left = document.createElement('span');
      left.className = 'v3-nav-left';

      const dot = document.createElement('span');
      dot.className = dotClassForList(item.threads);

      const title = document.createElement('span');
      title.className = 'v3-nav-title';
      title.textContent = item.title;

      left.appendChild(dot);
      left.appendChild(title);

      const right = document.createElement('span');
      right.className = 'v3-nav-right';

      const count = document.createElement('span');
      count.className = 'v3-count';
      count.textContent = String(item.count);

      const chev = document.createElement('span');
      chev.className = 'v3-chevron';
      chev.textContent = '›';

      right.appendChild(count);
      right.appendChild(chev);

      btn.appendChild(left);
      btn.appendChild(right);

      btn.addEventListener('click', () => {
        ui.selectedScope = item.scopeId;
        ui.selectedPath = [];
        ui.focusedCol = compact.matches ? 1 : 0;
        render({ scrollToEnd: compact.matches });
      });

      btn.addEventListener('dblclick', () => {
        ui.selectedScope = item.scopeId;
        const roots = ui.model.rootsByScope.get(item.scopeId) || [];
        if (roots.length > 0) {
          ui.selectedPath = [roots[0].key];
          ui.focusedCol = 1;
        }
        render({ scrollToEnd: true });
      });

      return btn;
    }

    function renderThreadColumn(col, model, isNewCol) {
      const colEl = document.createElement('section');
      colEl.className = `v3-col${ui.focusedCol === col.index ? ' is-focused' : ''}${isNewCol ? ' v3-col--enter' : ''}`;
      colEl.dataset.colIndex = String(col.index);

      const head = document.createElement('div');
      head.className = 'v3-col-head';
      head.innerHTML = `<span class="v3-col-title"></span><span class="v3-col-meta"></span>`;
      head.querySelector('.v3-col-title').textContent = col.title;
      head.querySelector('.v3-col-meta').textContent = col.meta;
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'v3-pane-back';
      back.textContent = '‹ Back';
      back.addEventListener('click', () => revealPane(col.index - 1));
      head.prepend(back);
      colEl.appendChild(head);

      const body = document.createElement('div');
      body.className = 'v3-col-body';
      body.setAttribute('role', 'listbox');
      body.setAttribute('aria-label', col.title);

      if (!col.threads.length) {
        const empty = document.createElement('div');
        empty.className = 'v3-empty';
        empty.innerHTML = `<div class="v3-empty-title">No threads here</div>${
          model.search
            ? 'No sessions match your filter.'
            : model.filter === 'active'
              ? 'Switch to All to see settled sessions.'
              : 'No sessions recorded in this scope.'
        }`;
        body.appendChild(empty);
        colEl.appendChild(body);
        return colEl;
      }

      const depth = col.index - 1; // 0 for Col 2, 1 for Col 3, etc.
      const ancestorSet = new Set(ui.selectedPath.slice(0, depth));

      if (depth > 0) {
        const frontThreads = [];
        const doneSubagents = [];
        for (const thread of col.threads) {
          if (isDoneSubagent(thread, model, ancestorSet)) doneSubagents.push(thread);
          else frontThreads.push(thread);
        }

        for (const thread of frontThreads) {
          body.appendChild(buildThreadRow(thread, col, depth, ancestorSet, model, false));
        }

        if (doneSubagents.length > 0) {
          const parentKey = col.parentNode?.key || `col:${col.index}`;
          const selectedIsDone = doneSubagents.some((t) => t.key === col.selectedKey);
          const isOpen = Boolean(model.search) || selectedIsDone || ui.expandedDoneParents.has(parentKey);

          const toggle = document.createElement('button');
          toggle.type = 'button';
          toggle.className = `v3-done-toggle${isOpen ? ' is-open' : ''}`;
          toggle.setAttribute('aria-expanded', String(isOpen));
          toggle.innerHTML = `<span class="v3-done-chev">${isOpen ? '▾' : '▸'}</span><span>${doneSubagents.length} completed ${doneSubagents.length === 1 ? 'subagent' : 'subagents'}</span>`;
          toggle.addEventListener('click', () => {
            if (ui.expandedDoneParents.has(parentKey)) ui.expandedDoneParents.delete(parentKey);
            else ui.expandedDoneParents.add(parentKey);
            render();
          });
          body.appendChild(toggle);

          if (isOpen) {
            for (const thread of doneSubagents) {
              body.appendChild(buildThreadRow(thread, col, depth, ancestorSet, model, true));
            }
          }
        }
      } else {
        for (const thread of col.threads) {
          const row = buildThreadRow(thread, col, depth, ancestorSet, model, false);
          body.appendChild(row);
        }
      }

      colEl.appendChild(body);
      return colEl;
    }

    function buildThreadRow(thread, col, depth, ancestorSet, model, isDone = false) {
      const nextAncestors = new Set(ancestorSet);
      nextAncestors.add(thread.key);
      const children = model.getVisibleChildren(thread, nextAncestors);
      const hasChildren = children.length > 0;
      const isSelected = col.selectedKey === thread.key;
      const isCurrent = thread.threadId === model.currentThreadId;
      const isCrossMachine = Boolean(col.parentNode && thread.environmentId !== col.parentNode.environmentId);

      const row = document.createElement('div');
      row.className = [
        'v3-thread-row',
        isSelected ? 'is-selected' : '',
        thread.settled ? 'is-settled' : '',
        isDone ? 'is-done-subagent' : '',
        isCurrent ? 'is-current' : '',
        ui.openingKey === thread.key ? 'is-opening' : '',
      ]
        .filter(Boolean)
        .join(' ');
      row.dataset.threadKey = thread.key;
      row.dataset.threadId = thread.threadId;
      row.dataset.envId = thread.env.environmentId;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(isSelected));
      row.tabIndex = -1;
      row.title = thread.cleanTitle;

      // Top line: status dot + title + actions (open button + child count badge)
      const top = document.createElement('div');
      top.className = 'v3-row-top';

      const dot = document.createElement('span');
      dot.className = dotClassForThread(thread);
      dot.title = `${thread.status}${thread.settled ? ' (settled)' : ''}`;

      const titleEl = document.createElement('span');
      titleEl.className = 'v3-thread-title';
      appendHighlightedText(titleEl, thread.cleanTitle, model.search);

      const actions = document.createElement('div');
      actions.className = 'v3-row-actions';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'v3-open-btn';
      openBtn.textContent = '↗';
      openBtn.title = 'Open thread';
      openBtn.setAttribute('aria-label', `Open ${thread.cleanTitle}`);
      openBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        ui.selectedPath = [...ui.selectedPath.slice(0, depth), thread.key];
        ui.focusedCol = col.index;
        render({ scrollToEnd: false });
        triggerFocusThread(thread);
      });
      actions.append(openBtn, threadActionsButton(thread.cleanTitle));

      if (hasChildren) {
        const hasLiveChild = children.some((c) => c.status === 'running' || c.status === 'waiting');
        const hasRemoteChild = children.some((c) => c.environmentId !== thread.environmentId);
        const badge = document.createElement('span');
        badge.className = `v3-child-badge${hasLiveChild ? ' has-live' : hasRemoteChild ? ' has-remote' : ''}`;
        badge.textContent = `› ${children.length}`;
        badge.title = hasRemoteChild
          ? `${children.length} child thread${children.length === 1 ? '' : 's'} (includes remote machine)`
          : `${children.length} subagent${children.length === 1 ? '' : 's'}`;
        actions.appendChild(badge);
      }

      top.appendChild(dot);
      top.appendChild(titleEl);
      top.appendChild(actions);

      // Bottom line: concise metadata pills + relative time
      const meta = document.createElement('div');
      meta.className = 'v3-row-meta';

      const pills = document.createElement('div');
      pills.className = 'v3-meta-pills';

      if (isCurrent) {
        const curPill = document.createElement('span');
        curPill.className = 'v3-pill v3-pill--current';
        curPill.textContent = 'current';
        pills.appendChild(curPill);
      }

      if (isCrossMachine) {
        const remotePill = document.createElement('span');
        remotePill.className = 'v3-pill v3-pill--remote';
        remotePill.textContent = `⇄ ${thread.envLabel}`;
        remotePill.title = `Delegated to ${thread.envLabel} (${formatMachineShort(thread.env)})`;
        pills.appendChild(remotePill);
      } else if (depth === 0 && thread.delegatedFrom && !col.showScopeTag) {
        const originEnv = model.envMap.get(thread.delegatedFrom.environmentId);
        const originPill = document.createElement('span');
        originPill.className = 'v3-pill v3-pill--origin';
        originPill.textContent = `← ${originEnv ? originEnv.label : 'delegated'}`;
        originPill.title = `Delegated from ${thread.delegatedFrom.title || thread.delegatedFrom.threadId}`;
        pills.appendChild(originPill);
      }

      const shortModel = formatModel(thread.model);
      if (shortModel) {
        const modelPill = document.createElement('span');
        modelPill.className = 'v3-pill';
        modelPill.textContent = shortModel;
        modelPill.title = thread.provider ? `${thread.model} (${thread.provider})` : thread.model;
        pills.appendChild(modelPill);
      }

      if (col.showScopeTag) {
        const scopePill = document.createElement('span');
        scopePill.className = 'v3-pill v3-pill--scope';
        scopePill.textContent = `${thread.projectTitle} · ${formatMachineShort(thread.env)}`;
        scopePill.title = `${thread.envLabel} / ${thread.projectTitle}`;
        pills.appendChild(scopePill);
      }

      if (thread.pinned) {
        const pinPill = document.createElement('span');
        pinPill.className = 'v3-pill v3-pill--pin';
        pinPill.textContent = 'pinned';
        pills.appendChild(pinPill);
      }

      const timeEl = document.createElement('span');
      timeEl.className = 'v3-time';
      timeEl.textContent = formatRelativeTime(thread.updatedAt, model.nowMs);
      if (thread.updatedAt) timeEl.title = thread.updatedAt;

      meta.appendChild(pills);
      meta.appendChild(timeEl);

      row.appendChild(top);
      row.appendChild(meta);

      // Click interaction:
      // - Thread with children: drill into children column
      // - Leaf thread: select AND immediately jump straight into T3 Code Desktop
      row.addEventListener('click', () => {
        ui.selectedPath = [...ui.selectedPath.slice(0, depth), thread.key];
        ui.focusedCol = col.index;
        render({ scrollToEnd: hasChildren });
        if (!hasChildren) {
          triggerFocusThread(thread);
        }
      });

      // Double-click on any thread (especially parents) jumps straight into T3 Code Desktop
      row.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        ui.selectedPath = [...ui.selectedPath.slice(0, depth), thread.key];
        ui.focusedCol = col.index;
        render({ scrollToEnd: false });
        triggerFocusThread(thread);
      });

      return row;
    }

    function renderBreadcrumb(model) {
      breadcrumbEl.innerHTML = '';

      const crumbsWrap = document.createElement('div');
      crumbsWrap.className = 'v3-crumbs';

      const segments = [];
      const navItem = model.navItems.find((n) => n.scopeId === ui.selectedScope) || model.navItems[0];

      if (navItem) {
        if (navItem.kind === 'project') {
          segments.push({
            label: navItem.envLabel,
            onClick: () => {
              ui.focusedCol = 0;
              render({ scrollToEnd: false });
            },
          });
          segments.push({
            label: navItem.title,
            onClick: () => {
              ui.selectedPath = [];
              ui.focusedCol = 1;
              render({ scrollToEnd: false });
            },
          });
        } else {
          segments.push({
            label: navItem.title,
            onClick: () => {
              ui.selectedPath = [];
              ui.focusedCol = 0;
              render({ scrollToEnd: false });
            },
          });
        }
      }

      for (let i = 0; i < ui.selectedPath.length; i++) {
        const key = ui.selectedPath[i];
        const node = model.threadMap.get(key);
        if (!node) break;
        const targetDepth = i;
        segments.push({
          label: node.cleanTitle,
          title: `${node.envLabel} · ${node.projectTitle} · ${node.cleanTitle}`,
          onClick: () => {
            ui.selectedPath = ui.selectedPath.slice(0, targetDepth + 1);
            ui.focusedCol = targetDepth + 1;
            render({ scrollToEnd: false });
          },
        });
      }

      segments.forEach((seg, idx) => {
        if (idx > 0) {
          const sep = document.createElement('span');
          sep.className = 'v3-crumb-sep';
          sep.textContent = '›';
          crumbsWrap.appendChild(sep);
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `v3-crumb-btn${idx === segments.length - 1 ? ' is-last' : ''}`;
        btn.textContent = seg.label;
        btn.title = seg.title || seg.label;
        btn.addEventListener('click', () => {
          seg.onClick();
          if (compact.matches) revealPane(ui.focusedCol);
        });
        crumbsWrap.appendChild(btn);
      });

      const hint = document.createElement('span');
      hint.className = 'v3-kbd-hint';
      hint.textContent = '←→ columns · ↑↓ select · ↵ open';

      breadcrumbEl.appendChild(crumbsWrap);
      breadcrumbEl.appendChild(hint);
    }

    function revealPane(index) {
      const pane = panesEl.children[index];
      if (!pane) return;
      ui.focusedCol = index;
      for (const col of panesEl.children) col.classList.toggle('is-focused', col === pane);
      pane.scrollIntoView({ block: 'nearest', inline: 'start',
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    }

    function captureScrollPositions() {
      const map = new Map();
      panesEl.querySelectorAll('.v3-col').forEach((colEl) => {
        const idx = colEl.dataset.colIndex;
        const body = colEl.querySelector('.v3-col-body');
        if (body) map.set(idx, body.scrollTop);
      });
      return map;
    }

    function render({ scrollToEnd = false, ensureSelectedVisible = false } = {}) {
      const model = buildModel(ui.data);
      ui.model = model;
      reconcileSelection(model);

      const prevScrolls = captureScrollPositions();
      const prevPaneScrollLeft = panesEl.scrollLeft;
      const cols = computeColumns(model);

      const frag = document.createDocumentFragment();
      for (const col of cols) {
        const isNewCol = col.index >= ui.lastColumnCount && col.index >= 2;
        const el =
          col.kind === 'nav'
            ? renderNavColumn(col, model)
            : renderThreadColumn(col, model, isNewCol);
        frag.appendChild(el);
      }

      panesEl.innerHTML = '';
      panesEl.appendChild(frag);
      renderBreadcrumb(model);

      // Restore vertical scroll positions so live updates never jump
      panesEl.querySelectorAll('.v3-col').forEach((colEl) => {
        const idx = colEl.dataset.colIndex;
        const body = colEl.querySelector('.v3-col-body');
        if (body && prevScrolls.has(idx)) {
          body.scrollTop = prevScrolls.get(idx);
        }
      });

      if (scrollToEnd && compact.matches) {
        revealPane(cols.length - 1);
      } else if (scrollToEnd && cols.length > 2) {
        requestAnimationFrame(() => {
          panesEl.scrollTo({ left: panesEl.scrollWidth, behavior: 'smooth' });
        });
      } else {
        panesEl.scrollLeft = prevPaneScrollLeft;
      }

      if (ensureSelectedVisible) {
        requestAnimationFrame(() => {
          const activeColEl = panesEl.querySelector(`.v3-col[data-col-index="${ui.focusedCol}"]`);
          if (activeColEl) {
            const sel = activeColEl.querySelector('.is-selected');
            if (sel) sel.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            activeColEl.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
          }
        });
      }

      ui.lastColumnCount = cols.length;
    }

    // Smooth Keyboard Navigation (ArrowLeft/Right/Up/Down, Enter, Home/End)
    function onKeyDown(e) {
      if (e.key === 'Enter' && e.target.closest?.('button')) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const activeTag = document.activeElement?.tagName;
      if (
        activeTag === 'INPUT' ||
        activeTag === 'TEXTAREA' ||
        activeTag === 'SELECT' ||
        document.activeElement?.isContentEditable
      ) {
        return;
      }
      if (!ui.model) return;

      const keys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Home', 'End'];
      if (!keys.includes(e.key)) return;

      const cols = computeColumns(ui.model);
      if (!cols.length) return;

      e.preventDefault();

      // Column 0: Nav (Machines & Projects)
      if (ui.focusedCol === 0) {
        const items = ui.model.navItems;
        if (!items.length) return;
        const curIdx = Math.max(
          0,
          items.findIndex((it) => it.scopeId === ui.selectedScope)
        );

        if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
          let nextIdx = curIdx;
          if (e.key === 'ArrowDown') nextIdx = Math.min(items.length - 1, curIdx + 1);
          else if (e.key === 'ArrowUp') nextIdx = Math.max(0, curIdx - 1);
          else if (e.key === 'Home') nextIdx = 0;
          else if (e.key === 'End') nextIdx = items.length - 1;

          if (nextIdx !== curIdx) {
            ui.selectedScope = items[nextIdx].scopeId;
            ui.selectedPath = [];
            render({ ensureSelectedVisible: true });
          }
          return;
        }

        if (e.key === 'ArrowRight' || e.key === 'Enter') {
          const roots = ui.model.rootsByScope.get(ui.selectedScope) || [];
          if (roots.length > 0) {
            if (!ui.selectedPath[0]) {
              ui.selectedPath = [roots[0].key];
            }
            ui.focusedCol = 1;
            render({ ensureSelectedVisible: true });
          }
          return;
        }
        return;
      }

      // Thread Columns (index >= 1)
      const col = cols[ui.focusedCol];
      if (!col || col.kind !== 'threads') return;
      const depth = col.index - 1;
      const list = col.threads;

      if (e.key === 'ArrowLeft') {
        ui.focusedCol = Math.max(0, ui.focusedCol - 1);
        render({ ensureSelectedVisible: true });
        return;
      }

      if (!list.length) return;

      const curKey = ui.selectedPath[depth] || null;
      const curIdx = curKey ? list.findIndex((t) => t.key === curKey) : -1;

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        let nextIdx;
        if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = list.length - 1;
        else if (curIdx === -1) nextIdx = 0;
        else if (e.key === 'ArrowDown') nextIdx = Math.min(list.length - 1, curIdx + 1);
        else nextIdx = Math.max(0, curIdx - 1);

        const nextThread = list[nextIdx];
        if (nextThread) {
          ui.selectedPath = [...ui.selectedPath.slice(0, depth), nextThread.key];
          render({ ensureSelectedVisible: true });
        }
        return;
      }

      if (e.key === 'ArrowRight') {
        const selected = curIdx >= 0 ? list[curIdx] : list[0];
        if (!selected) return;
        ui.selectedPath = [...ui.selectedPath.slice(0, depth), selected.key];
        const nextCols = computeColumns(ui.model);
        const childCol = nextCols[col.index + 1];
        if (childCol && childCol.threads.length > 0) {
          ui.selectedPath = [...ui.selectedPath.slice(0, depth + 1), childCol.threads[0].key];
          ui.focusedCol = col.index + 1;
          render({ scrollToEnd: true, ensureSelectedVisible: true });
        }
        return;
      }

      if (e.key === 'Enter') {
        const selected = curIdx >= 0 ? list[curIdx] : list[0];
        if (selected) {
          triggerFocusThread(selected);
        }
      }
    }

    window.addEventListener('keydown', onKeyDown);

    // Initial render
    render({ scrollToEnd: false });

    return {
      update(nextData) {
        ui.data = nextData;
        render({ scrollToEnd: false });
      },
      unmount() {
        clearTimeout(ui.openingTimer);
        window.removeEventListener('keydown', onKeyDown);
        container.innerHTML = '';
      },
    };
  },
};
