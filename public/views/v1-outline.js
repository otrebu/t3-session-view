const SVG_NS = 'http://www.w3.org/2000/svg';

const STATUS_RANK = {
  running: 0,
  waiting: 1,
  completed: 2,
  idle: 3,
};

function cleanTitle(raw) {
  if (!raw) return '(untitled)';
  return String(raw)
    .replace(/\s+/g, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

function shortModel(model) {
  if (!model) return '';
  const m = String(model).trim();
  const known = {
    'gemini-4-neon': 'neon',
    'gemini-4-hydrogen': 'hydrogen',
    'gemini-pro-orchestrator-neon': 'orch-neon',
    'claude-opus-5-5': 'opus-5.5',
    'claude-sonnet-5-5': 'sonnet-5.5',
    'claude-fable-5-2': 'fable-5.2',
    'gpt-6.2-astra': 'astra-6.2',
    'gpt-6.1-sol': 'sol-6.1',
    'gpt-6.2-sol': 'sol-6.2',
    'grok-4.6': 'grok-4.6',
  };
  if (known[m]) return known[m];

  // Pattern: gpt-6.2-astra -> astra-6.2
  const gptMatch = m.match(/^gpt-([\d.]+)-([a-z0-9]+)$/i);
  if (gptMatch) return `${gptMatch[2]}-${gptMatch[1]}`;

  // Pattern: claude-opus-5-5 -> opus-5.5
  const claudeMatch = m.match(/^claude-([a-z]+)-(\d+)-(\d+)$/i);
  if (claudeMatch) return `${claudeMatch[1]}-${claudeMatch[2]}.${claudeMatch[3]}`;

  // Pattern: gemini-4-neon -> neon
  const geminiMatch = m.match(/^gemini-[\d.]+-([a-z0-9-]+)$/i);
  if (geminiMatch) return geminiMatch[1];

  return m.length > 14 ? `${m.slice(0, 13)}…` : m;
}

function shortMachine(env) {
  if (!env) return 'remote';
  if (env.displayName) return env.displayName;
  const raw = env.machine || env.label || 'remote';
  const stripped = raw.replace(/\s*\([^)]*\)\s*/g, '').trim();
  return stripped || env.label || 'remote';
}

function relTime(iso, nowMs) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return 'now';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d`;
  const mo = Math.floor(day / 30);
  if (mo < 12) return `${mo}mo`;
  return `${Math.floor(mo / 12)}y`;
}

function threadTimeMs(t) {
  const ts = Date.parse(t.updatedAt || '');
  return Number.isNaN(ts) ? 0 : ts;
}

function sortThreads(a, b) {
  // Active before settled
  if (Boolean(a.settled) !== Boolean(b.settled)) return a.settled ? 1 : -1;
  // Running / waiting rise to top
  const ra = STATUS_RANK[a.status] ?? 4;
  const rb = STATUS_RANK[b.status] ?? 4;
  if (ra <= 1 || rb <= 1) {
    if (ra !== rb) return ra - rb;
  }
  // Pinned before unpinned among active completed/idle
  if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
  // Most recent first
  return threadTimeMs(b) - threadTimeMs(a);
}

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function createChevronIcon() {
  const svg = svgEl('svg', { viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true' });
  svg.appendChild(
    svgEl('path', {
      d: 'M4.25 2.5L7.75 6L4.25 9.5',
      stroke: 'currentColor',
      'stroke-width': '1.4',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    })
  );
  return svg;
}

function createFolderIcon() {
  const svg = svgEl('svg', { viewBox: '0 0 16 16', fill: 'none', width: 14, height: 14, 'aria-hidden': 'true' });
  svg.appendChild(
    svgEl('path', {
      d: 'M2.25 4.25C2.25 3.42 2.92 2.75 3.75 2.75H6.15C6.55 2.75 6.93 2.91 7.21 3.19L8.02 4H12.25C13.08 4 13.75 4.67 13.75 5.5V11.75C13.75 12.58 13.08 13.25 12.25 13.25H3.75C2.92 13.25 2.25 12.58 2.25 11.75V4.25Z',
      stroke: 'currentColor',
      'stroke-width': '1.25',
      'stroke-linejoin': 'round',
    })
  );
  return svg;
}

function createPinIcon() {
  const svg = svgEl('svg', { viewBox: '0 0 12 12', fill: 'none', width: 11, height: 11, 'aria-hidden': 'true' });
  svg.appendChild(
    svgEl('path', {
      d: 'M7.5 1.8L10.2 4.5L9.1 5.6L8.2 5.3L6.4 7.1L6.7 8.4L5.8 9.3L4.1 7.6L1.9 9.8L1.2 9.1L3.4 6.9L1.7 5.2L2.6 4.3L3.9 4.6L5.7 2.8L5.4 1.9L6.5 0.8L7.5 1.8Z',
      fill: 'currentColor',
    })
  );
  return svg;
}

function createJumpIcon() {
  const svg = svgEl('svg', { viewBox: '0 0 12 12', fill: 'none', width: 11, height: 11, 'aria-hidden': 'true' });
  svg.appendChild(
    svgEl('path', {
      d: 'M3.5 8.5L8.5 3.5M8.5 3.5H4.5M8.5 3.5V7.5',
      stroke: 'currentColor',
      'stroke-width': '1.35',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    })
  );
  return svg;
}

/**
 * Build orthogonal SVG guide columns for a row.
 * Each ancestor depth gets a 22px wide cell with either a full vertical rail or empty space.
 * The final guide cell draws a curved elbow (`├─` or `└─`) connecting into the row.
 */
function createGuides(ancestorRails, isLast, rowHeight, isRemote) {
  const wrap = document.createElement('span');
  wrap.className = 'v1-outline__guides';
  wrap.setAttribute('aria-hidden', 'true');

  const midY = rowHeight / 2;
  const x = 11;
  const r = 6;

  for (const hasMore of ancestorRails) {
    const svg = svgEl('svg', {
      class: 'v1-outline__guide-cell',
      viewBox: `0 0 22 ${rowHeight}`,
      preserveAspectRatio: 'none',
    });
    if (hasMore) {
      svg.appendChild(
        svgEl('line', {
          class: 'v1-outline__guide-line',
          x1: x,
          y1: 0,
          x2: x,
          y2: rowHeight,
        })
      );
    }
    wrap.appendChild(svg);
  }

  // Own branch elbow
  const elbowSvg = svgEl('svg', {
    class: 'v1-outline__guide-cell',
    viewBox: `0 0 22 ${rowHeight}`,
    preserveAspectRatio: 'none',
  });

  if (!isLast) {
    // Full vertical trunk continuing down to next sibling
    elbowSvg.appendChild(
      svgEl('line', {
        class: 'v1-outline__guide-line',
        x1: x,
        y1: 0,
        x2: x,
        y2: rowHeight,
      })
    );
  }

  // Curved elbow from top trunk into row center-right
  const elbowPath = isLast
    ? `M ${x} 0 V ${midY - r} Q ${x} ${midY} ${x + r} ${midY} H 22`
    : `M ${x} ${midY - r} Q ${x} ${midY} ${x + r} ${midY} H 22`;

  elbowSvg.appendChild(
    svgEl('path', {
      class: isRemote
        ? 'v1-outline__guide-line v1-outline__guide-line--remote'
        : 'v1-outline__guide-line',
      d: elbowPath,
    })
  );

  wrap.appendChild(elbowSvg);
  return wrap;
}

/**
 * Draws the subtle downward vertical stub under an expanded parent node's chevron
 * so the child branch visibly springs from the parent.
 */
function createParentStem(rowHeight) {
  const svg = svgEl('svg', {
    class: 'v1-outline__stem',
    viewBox: `0 0 22 ${rowHeight}`,
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
  });
  svg.appendChild(
    svgEl('line', {
      class: 'v1-outline__guide-line',
      x1: 11,
      y1: rowHeight - 8,
      x2: 11,
      y2: rowHeight,
    })
  );
  return svg;
}

function appendHighlightedText(container, text, query) {
  if (!query) {
    container.textContent = text;
    return;
  }
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  let idx = 0;
  let match = lower.indexOf(q, idx);
  if (match === -1) {
    container.textContent = text;
    return;
  }
  while (match !== -1) {
    if (match > idx) {
      container.appendChild(document.createTextNode(text.slice(idx, match)));
    }
    const mark = document.createElement('mark');
    mark.textContent = text.slice(match, match + q.length);
    container.appendChild(mark);
    idx = match + q.length;
    match = lower.indexOf(q, idx);
  }
  if (idx < text.length) {
    container.appendChild(document.createTextNode(text.slice(idx)));
  }
}

/**
 * Builds the filtered, cross-machine-linked hierarchical tree model from snapshot data.
 */
function buildModel(data) {
  const snapshot = data?.snapshot;
  if (!snapshot || !Array.isArray(snapshot.environments)) {
    return { envs: [], emptyReason: 'loading' };
  }

  const filter = data.filter || 'active';
  const search = (data.search || '').trim();
  const searchLower = search.toLowerCase();

  const envMap = new Map();
  const globalThreadMap = new Map(); // `${envId}::${threadId}` -> node

  for (const env of snapshot.environments) {
    envMap.set(env.environmentId, env);
    for (const t of env.threads || []) {
      const node = {
        key: `t:${env.environmentId}:${t.threadId}`,
        thread: t,
        env,
        cleanTitle: cleanTitle(t.title),
        modelShort: shortModel(t.model),
        children: [],
        pendingLeaves: [],
        isRemoteChild: false,
        delegatedParentTitle: null,
        hoistedToRemoteParent: false,
      };
      globalThreadMap.set(`${env.environmentId}::${t.threadId}`, node);
    }
  }

  // Link parent-child within each environment, and cross-machine via delegatedFrom
  const rootsByEnv = new Map();
  for (const env of snapshot.environments) {
    rootsByEnv.set(env.environmentId, []);
  }

  const hasAncestorCycle = (childNode, candidateParent) => {
    let cur = candidateParent;
    let steps = 0;
    while (cur && steps < 32) {
      if (cur === childNode) return true;
      cur = cur._parentRef || null;
      steps++;
    }
    return false;
  };

  for (const env of snapshot.environments) {
    for (const t of env.threads || []) {
      const node = globalThreadMap.get(`${env.environmentId}::${t.threadId}`);
      if (!node) continue;

      // 1) Same-machine parentThreadId
      if (t.parentThreadId) {
        const localParent = globalThreadMap.get(`${env.environmentId}::${t.parentThreadId}`);
        if (localParent && !hasAncestorCycle(node, localParent)) {
          node._parentRef = localParent;
          localParent.children.push(node);
          continue;
        }
      }

      // 2) Cross-machine delegatedFrom
      if (t.delegatedFrom?.environmentId && t.delegatedFrom?.threadId) {
        const remoteParent = globalThreadMap.get(
          `${t.delegatedFrom.environmentId}::${t.delegatedFrom.threadId}`
        );
        if (remoteParent && !hasAncestorCycle(node, remoteParent)) {
          node._parentRef = remoteParent;
          node.isRemoteChild = true;
          node.hoistedToRemoteParent = true;
          node.delegatedParentTitle = cleanTitle(t.delegatedFrom.title || remoteParent.cleanTitle);
          remoteParent.children.push(node);
          continue;
        } else {
          node.delegatedParentTitle = cleanTitle(t.delegatedFrom.title || '');
        }
      }

      rootsByEnv.get(env.environmentId).push(node);
    }
  }

  // Attach any pendingBackgroundTasks that aren't already represented by a child thread
  for (const node of globalThreadMap.values()) {
    const tasks = node.thread.pendingBackgroundTasks;
    if (!Array.isArray(tasks) || tasks.length === 0) continue;
    const childTitles = new Set(node.children.map((c) => c.cleanTitle.toLowerCase()));
    for (const task of tasks) {
      const desc = cleanTitle(task.description || task.kind || 'Background task');
      if (childTitles.has(desc.toLowerCase())) continue;
      node.pendingLeaves.push({
        key: `p:${node.env.environmentId}:${node.thread.threadId}:${task.taskId || desc}`,
        description: desc,
        kind: task.kind || 'task',
      });
    }
  }

  // Filter & prune thread subtrees recursively
  const matchesSearch = (node, projectTitle) => {
    if (!searchLower) return true;
    const hay = [
      node.cleanTitle,
      node.thread.model || '',
      node.modelShort,
      node.thread.status || '',
      node.env.label || '',
      shortMachine(node.env),
      projectTitle || '',
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(searchLower);
  };

  const filterSubtree = (node, projectTitle, ancestorMatchedSearch) => {
    const passesActive = filter === 'all' || !node.thread.settled;
    const selfMatchesSearch = ancestorMatchedSearch || matchesSearch(node, projectTitle);

    const keptChildren = [];
    for (const child of node.children) {
      const pruned = filterSubtree(child, projectTitle, selfMatchesSearch);
      if (pruned) keptChildren.push(pruned);
    }
    keptChildren.sort((a, b) => sortThreads(a.thread, b.thread));

    const keptPending =
      passesActive && (selfMatchesSearch || keptChildren.length > 0)
        ? node.pendingLeaves.filter(
            (p) => !searchLower || selfMatchesSearch || p.description.toLowerCase().includes(searchLower)
          )
        : [];

    // Keep node if:
    // - It has surviving children (ancestor context)
    // - Or it passes active filter AND matches search
    const keepSelf =
      keptChildren.length > 0 || (passesActive && selfMatchesSearch);

    if (!keepSelf) return null;

    return {
      ...node,
      children: keptChildren,
      pendingLeaves: keptPending,
      descendantCount: keptChildren.reduce((acc, c) => acc + 1 + c.descendantCount, 0),
      hasLive:
        node.thread.status === 'running' ||
        node.thread.status === 'waiting' ||
        keptChildren.some((c) => c.hasLive),
      latestMs: Math.max(
        threadTimeMs(node.thread),
        ...keptChildren.map((c) => c.latestMs)
      ),
    };
  };

  const envModels = [];
  let totalVisibleThreads = 0;

  for (const env of snapshot.environments) {
    const projectById = new Map((env.projects || []).map((p) => [p.id, p]));
    const byProject = new Map();

    const roots = rootsByEnv.get(env.environmentId) || [];
    for (const root of roots) {
      const pid = root.thread.projectId || '__unassigned__';
      const proj = projectById.get(pid);
      const projTitle = proj ? proj.title : 'Unassigned';
      const pruned = filterSubtree(root, projTitle, false);
      if (!pruned) continue;

      if (!byProject.has(pid)) {
        byProject.set(pid, {
          key: `proj:${env.environmentId}:${pid}`,
          id: pid,
          title: projTitle,
          workspaceRoot: proj?.workspaceRoot || '',
          env,
          threads: [],
        });
      }
      byProject.get(pid).threads.push(pruned);
    }

    const projects = [];
    for (const p of byProject.values()) {
      p.threads.sort((a, b) => sortThreads(a.thread, b.thread));
      p.threadCount = p.threads.reduce((acc, t) => acc + 1 + t.descendantCount, 0);
      p.hasLive = p.threads.some((t) => t.hasLive);
      p.latestMs = Math.max(0, ...p.threads.map((t) => t.latestMs));
      projects.push(p);
    }

    projects.sort((a, b) => {
      if (a.hasLive !== b.hasLive) return a.hasLive ? -1 : 1;
      return b.latestMs - a.latestMs;
    });

    const envVisibleCount = projects.reduce((acc, p) => acc + p.threadCount, 0);
    totalVisibleThreads += envVisibleCount;

    if (projects.length > 0) {
      envModels.push({
        key: `env:${env.environmentId}`,
        env,
        projects,
        visibleCount: envVisibleCount,
        totalCount: (env.threads || []).length,
      });
    }
  }

  return {
    envs: envModels,
    emptyReason: totalVisibleThreads === 0 ? (search ? 'search' : 'filter') : null,
  };
}

export default {
  id: 'v1',
  label: 'Outline',

  mount(container, { getData, focusThread, threadActionsButton }) {
    const root = document.createElement('div');
    root.className = 'v1-outline';
    root.setAttribute('role', 'tree');
    root.setAttribute('aria-label', 'T3 Code Sessions Outline');
    container.appendChild(root);

    // Persisted UI state across live SSE updates
    const collapsed = new Set();
    const expandedDoneGroups = new Set();
    let kbdKey = null;
    let navItems = []; // ordered list of navigable rows for keyboard control
    let lastData = getData();
    const flashTimers = new Map();

    function isNodeCollapsed(key, hasSearch) {
      if (hasSearch) return false;
      return collapsed.has(key);
    }

    function toggleCollapse(key) {
      if (collapsed.has(key)) {
        collapsed.delete(key);
      } else {
        collapsed.add(key);
      }
      render(lastData);
    }

    function triggerFocus(rowEl, envId, threadId, title) {
      if (rowEl) {
        rowEl.classList.remove('is-flash');
        // Force reflow so rapid clicks re-trigger animation cleanly
        void rowEl.offsetWidth;
        rowEl.classList.add('is-flash');
        clearTimeout(flashTimers.get(rowEl));
        flashTimers.set(
          rowEl,
          setTimeout(() => {
            rowEl.classList.remove('is-flash');
            flashTimers.delete(rowEl);
          }, 540)
        );
      }
      focusThread(envId, threadId, title).catch(() => {});
    }

    function updateKbdHighlight(scrollIntoView = false) {
      for (const item of navItems) {
        const active = item.key === kbdKey;
        item.el.classList.toggle('is-kbd', active);
        if (active && scrollIntoView) {
          item.el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
      }
    }

    const LIVE_OR_ALERT = new Set(['running', 'waiting', 'starting', 'preparing', 'queued', 'failed']);

    function hasAttentionInSubtree(n, currentThreadId) {
      if (
        LIVE_OR_ALERT.has(n.thread.status) ||
        n.thread.pinned ||
        n.thread.threadId === currentThreadId ||
        (n.pendingLeaves && n.pendingLeaves.length > 0)
      ) {
        return true;
      }
      return (n.children || []).some((ch) => hasAttentionInSubtree(ch, currentThreadId));
    }

    function isDoneSubagentNode(n, currentThreadId) {
      return n.thread.relationshipToParent === 'subagent' && !hasAttentionInSubtree(n, currentThreadId);
    }

    function renderThreadNode({
      node,
      ancestorRails,
      isLast,
      depth,
      parentKey,
      nowMs,
      currentThreadId,
      search,
      parentContainer,
    }) {
      const hasChildren = node.children.length > 0 || node.pendingLeaves.length > 0;
      const nodeCollapsed = hasChildren && isNodeCollapsed(node.key, Boolean(search));
      const rowH = 32;

      const row = document.createElement('div');
      row.className = 'v1-outline__row v1-outline__row--thread';
      if (depth > 0) row.classList.add('v1-outline__row--nested');
      if (node.thread.settled) row.classList.add('is-settled');
      if (isDoneSubagentNode(node, currentThreadId)) row.classList.add('is-done-subagent');
      if (node.thread.threadId === currentThreadId) row.classList.add('is-current');
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-level', String(depth + 2));
      if (hasChildren) row.setAttribute('aria-expanded', String(!nodeCollapsed));
      row.dataset.key = node.key;
      row.dataset.threadId = node.thread.threadId;
      row.dataset.envId = node.env.environmentId;

      // Orthogonal SVG guide columns connecting parent -> this row
      row.appendChild(createGuides(ancestorRails, isLast, rowH, node.isRemoteChild));

      // Collapse/expand chevron slot ONLY if this thread has children
      if (hasChildren) {
        const slot = document.createElement('span');
        slot.className = 'v1-outline__node-slot';
        if (!nodeCollapsed) {
          slot.appendChild(createParentStem(rowH));
        }

        const chev = document.createElement('button');
        chev.type = 'button';
        chev.className = `v1-outline__chev${nodeCollapsed ? '' : ' is-open'}`;
        chev.setAttribute('aria-label', nodeCollapsed ? 'Expand subagents' : 'Collapse subagents');
        chev.tabIndex = -1;
        chev.appendChild(createChevronIcon());
        chev.addEventListener('click', (e) => {
          e.stopPropagation();
          kbdKey = node.key;
          toggleCollapse(node.key);
        });

        slot.appendChild(chev);
        row.appendChild(slot);
      }

      // Status dot
      const statusWrap = document.createElement('span');
      statusWrap.className = 'v1-outline__status-wrap';
      statusWrap.title = node.thread.status || 'idle';
      const dot = document.createElement('span');
      const statusCls = ['running', 'waiting', 'completed', 'idle'].includes(node.thread.status)
        ? node.thread.status
        : 'idle';
      dot.className = `v1-outline__dot v1-outline__dot--${statusCls}`;
      statusWrap.appendChild(dot);
      row.appendChild(statusWrap);

      // Main title & subtle inline markers
      const main = document.createElement('div');
      main.className = 'v1-outline__main';

      const titleSpan = document.createElement('span');
      titleSpan.className = 'v1-outline__title';
      titleSpan.title = node.cleanTitle;
      appendHighlightedText(titleSpan, node.cleanTitle, search);
      main.appendChild(titleSpan);

      if (node.thread.pinned) {
        const pin = document.createElement('span');
        pin.className = 'v1-outline__pin';
        pin.title = 'Pinned';
        pin.appendChild(createPinIcon());
        main.appendChild(pin);
      }

      if (node.thread.threadId === currentThreadId) {
        const here = document.createElement('span');
        here.className = 'v1-outline__here';
        here.textContent = 'current';
        main.appendChild(here);
      }

      if (node.isRemoteChild) {
        const tag = document.createElement('span');
        tag.className = 'v1-outline__remote-tag';
        tag.title = `Remote session on ${node.env.label} (${shortMachine(node.env)})`;
        tag.textContent = `↗ ${shortMachine(node.env)}`;
        main.appendChild(tag);
      } else if (node.delegatedParentTitle) {
        const from = document.createElement('span');
        from.className = 'v1-outline__from-tag';
        from.title = `Delegated from: ${node.delegatedParentTitle}`;
        from.textContent = `↖ ${node.delegatedParentTitle}`;
        main.appendChild(from);
      }

      if (nodeCollapsed && node.descendantCount > 0) {
        const badge = document.createElement('span');
        badge.className = 'v1-outline__collapsed-count';
        badge.textContent = `+${node.descendantCount}`;
        main.appendChild(badge);
      }

      row.appendChild(main);

      // Right metadata rail: concise model + aligned relative time + hover jump arrow
      const meta = document.createElement('div');
      meta.className = 'v1-outline__meta';

      if (node.modelShort) {
        const modelEl = document.createElement('span');
        modelEl.className = 'v1-outline__model';
        modelEl.textContent = node.modelShort;
        modelEl.title = node.thread.model || '';
        meta.appendChild(modelEl);
      }

      const timeEl = document.createElement('span');
      timeEl.className = 'v1-outline__time';
      timeEl.textContent = relTime(node.thread.updatedAt, nowMs);
      if (node.thread.updatedAt) {
        timeEl.title = new Date(node.thread.updatedAt).toLocaleString();
      }
      meta.appendChild(timeEl);

      const jumpEl = document.createElement('span');
      jumpEl.className = 'v1-outline__jump';
      jumpEl.setAttribute('aria-hidden', 'true');
      jumpEl.appendChild(createJumpIcon());
      meta.appendChild(jumpEl);

      row.append(meta, threadActionsButton(node.cleanTitle));

      row.addEventListener('click', () => {
        kbdKey = node.key;
        updateKbdHighlight(false);
        triggerFocus(row, node.env.environmentId, node.thread.threadId, node.cleanTitle);
      });

      parentContainer.appendChild(row);

      const navEntry = {
        key: node.key,
        type: 'thread',
        el: row,
        parentKey,
        hasChildren,
        isCollapsed: nodeCollapsed,
        firstChildKey: null,
        activate: () => triggerFocus(row, node.env.environmentId, node.thread.threadId, node.cleanTitle),
      };
      navItems.push(navEntry);

      if (hasChildren && !nodeCollapsed) {
        const frontChildren = [];
        const doneSubagents = [];
        for (const child of node.children) {
          if (isDoneSubagentNode(child, currentThreadId)) doneSubagents.push(child);
          else frontChildren.push(child);
        }

        const hasDoneGroup = doneSubagents.length > 0;
        const doneGroupKey = `done:${node.key}`;
        const doneExpanded = Boolean(search) || expandedDoneGroups.has(doneGroupKey);
        const totalTopSlots = frontChildren.length + node.pendingLeaves.length + (hasDoneGroup ? 1 : 0);
        const nextRails = [...ancestorRails, !isLast];

        frontChildren.forEach((child, idx) => {
          if (idx === 0) navEntry.firstChildKey = child.key;
          renderThreadNode({
            node: child,
            ancestorRails: nextRails,
            isLast: idx === totalTopSlots - 1,
            depth: depth + 1,
            parentKey: node.key,
            nowMs,
            currentThreadId,
            search,
            parentContainer,
          });
        });

        node.pendingLeaves.forEach((leaf, pIdx) => {
          const overallIdx = frontChildren.length + pIdx;
          const leafRow = document.createElement('div');
          leafRow.className = 'v1-outline__row v1-outline__row--pending';
          leafRow.appendChild(createGuides(nextRails, overallIdx === totalTopSlots - 1, 28, true));

          const dotWrap = document.createElement('span');
          dotWrap.className = 'v1-outline__status-wrap';
          const pDot = document.createElement('span');
          pDot.className = 'v1-outline__dot v1-outline__dot--pending';
          dotWrap.appendChild(pDot);
          leafRow.appendChild(dotWrap);

          const pMain = document.createElement('div');
          pMain.className = 'v1-outline__main';
          const pTitle = document.createElement('span');
          pTitle.className = 'v1-outline__title';
          pTitle.title = leaf.description;
          appendHighlightedText(pTitle, leaf.description, search);
          pMain.appendChild(pTitle);
          leafRow.appendChild(pMain);

          const pMeta = document.createElement('div');
          pMeta.className = 'v1-outline__meta';
          const pKind = document.createElement('span');
          pKind.className = 'v1-outline__model';
          pKind.textContent = 'waiting';
          pMeta.appendChild(pKind);
          leafRow.appendChild(pMeta);

          parentContainer.appendChild(leafRow);
        });

        if (hasDoneGroup) {
          const groupRow = document.createElement('div');
          groupRow.className = 'v1-outline__row v1-outline__row--done-group';
          groupRow.setAttribute('role', 'button');
          groupRow.setAttribute('aria-expanded', String(doneExpanded));
          groupRow.dataset.key = doneGroupKey;
          groupRow.appendChild(createGuides(nextRails, true, 28, false));

          const slot = document.createElement('span');
          slot.className = 'v1-outline__node-slot';
          if (doneExpanded) slot.appendChild(createParentStem(28));

          const chev = document.createElement('span');
          chev.className = `v1-outline__chev${doneExpanded ? ' is-open' : ''}`;
          chev.appendChild(createChevronIcon());
          slot.appendChild(chev);
          groupRow.appendChild(slot);

          const label = document.createElement('span');
          label.className = 'v1-outline__done-label';
          label.textContent = `${doneSubagents.length} completed ${doneSubagents.length === 1 ? 'subagent' : 'subagents'}`;
          groupRow.appendChild(label);

          const toggleDoneGroup = () => {
            if (expandedDoneGroups.has(doneGroupKey)) expandedDoneGroups.delete(doneGroupKey);
            else expandedDoneGroups.add(doneGroupKey);
            render(lastData);
          };
          groupRow.addEventListener('click', (e) => {
            e.stopPropagation();
            kbdKey = doneGroupKey;
            toggleDoneGroup();
          });

          parentContainer.appendChild(groupRow);
          if (!navEntry.firstChildKey) navEntry.firstChildKey = doneGroupKey;
          navItems.push({
            key: doneGroupKey,
            type: 'done-group',
            el: groupRow,
            parentKey: node.key,
            hasChildren: true,
            isCollapsed: !doneExpanded,
            firstChildKey: doneExpanded ? doneSubagents[0]?.key || null : null,
            activate: toggleDoneGroup,
          });

          if (doneExpanded) {
            const doneRails = [...nextRails, false];
            doneSubagents.forEach((child, dIdx) => {
              renderThreadNode({
                node: child,
                ancestorRails: doneRails,
                isLast: dIdx === doneSubagents.length - 1,
                depth: depth + 2,
                parentKey: doneGroupKey,
                nowMs,
                currentThreadId,
                search,
                parentContainer,
              });
            });
          }
        }
      }
    }

    function render(data) {
      lastData = data || getData();
      const { envs, emptyReason } = buildModel(lastData);
      const search = (lastData?.search || '').trim();
      const currentThreadId = lastData?.currentThreadId || null;
      const nowMs = Date.now();

      navItems = [];
      root.innerHTML = '';

      const canvas = document.createElement('div');
      canvas.className = 'v1-outline__canvas';

      if (emptyReason) {
        const empty = document.createElement('div');
        empty.className = 'v1-outline__empty';
        const f = lastData?.filters || {};
        const hasExtra = (f.subagents && f.subagents !== 'all') ||
          (f.machine && f.machine !== 'all') ||
          (f.status && f.status !== 'any') ||
          (f.recency && f.recency !== 'any');
        const scope = lastData?.scope || lastData?.filter || 'active';

        const title = document.createElement('div');
        title.className = 'v1-outline__empty-title';
        title.textContent =
          emptyReason === 'loading'
            ? 'Loading sessions…'
            : emptyReason === 'search'
              ? `No sessions match “${search}”`
              : scope === 'live'
                ? 'No live sessions'
                : hasExtra
                  ? 'No sessions match current filters'
                  : scope === 'all'
                    ? 'No sessions'
                    : 'No active sessions';

        const sub = document.createElement('div');
        sub.className = 'v1-outline__empty-sub';
        sub.textContent =
          emptyReason === 'search'
            ? 'Press Esc to clear the search filter.'
            : emptyReason === 'filter'
              ? scope === 'live'
                ? 'Switch to Active or All in the top bar to see finished sessions.'
                : hasExtra
                  ? 'Reset Filters in the top bar to see more sessions.'
                  : 'Switch to All in the top bar to browse settled sessions.'
              : '';

        empty.appendChild(title);
        if (sub.textContent) empty.appendChild(sub);
        canvas.appendChild(empty);
        root.appendChild(canvas);
        return;
      }

      for (const envModel of envs) {
        const section = document.createElement('section');
        section.className = 'v1-outline__env';

        const envCollapsed = isNodeCollapsed(envModel.key, Boolean(search));

        const head = document.createElement('button');
        head.type = 'button';
        head.className = 'v1-outline__env-head';
        head.setAttribute('aria-expanded', String(!envCollapsed));

        const envDot = document.createElement('span');
        envDot.className = `v1-outline__env-dot${envModel.env.status === 'reachable' ? ' is-reachable' : ''}`;
        head.appendChild(envDot);

        const label = document.createElement('span');
        label.className = 'v1-outline__env-label';
        label.textContent = envModel.env.label || envModel.env.environmentId;
        head.appendChild(label);

        const role = document.createElement('span');
        const isRemote = envModel.env.role && envModel.env.role !== 'local';
        role.className = `v1-outline__env-role${isRemote ? ' is-remote' : ''}`;
        role.textContent = isRemote
          ? shortMachine(envModel.env)
          : `local · ${envModel.env.machine || ''}`.replace(/ · $/, '');
        head.appendChild(role);

        const rule = document.createElement('span');
        rule.className = 'v1-outline__env-rule';
        head.appendChild(rule);

        const count = document.createElement('span');
        count.className = 'v1-outline__env-count';
        count.textContent =
          lastData.filter === 'active' && !search
            ? `${envModel.visibleCount} active`
            : `${envModel.visibleCount}`;
        head.appendChild(count);

        head.addEventListener('click', () => {
          kbdKey = envModel.key;
          toggleCollapse(envModel.key);
        });

        section.appendChild(head);

        const envNav = {
          key: envModel.key,
          type: 'env',
          el: head,
          parentKey: null,
          hasChildren: envModel.projects.length > 0,
          isCollapsed: envCollapsed,
          firstChildKey: envModel.projects[0]?.key || null,
          activate: () => toggleCollapse(envModel.key),
        };
        navItems.push(envNav);

        if (!envCollapsed) {
          const body = document.createElement('div');
          body.className = 'v1-outline__env-body';

          for (const proj of envModel.projects) {
            const projCollapsed = isNodeCollapsed(proj.key, Boolean(search));

            const projRow = document.createElement('div');
            projRow.className = 'v1-outline__row v1-outline__row--project';
            projRow.setAttribute('role', 'treeitem');
            projRow.setAttribute('aria-level', '1');
            projRow.setAttribute('aria-expanded', String(!projCollapsed));
            projRow.dataset.key = proj.key;
            projRow.dataset.projectId = proj.id;
            projRow.dataset.envId = envModel.env.environmentId;
            if (proj.workspaceRoot) projRow.title = proj.workspaceRoot;

            const slot = document.createElement('span');
            slot.className = 'v1-outline__node-slot';
            slot.style.marginLeft = '6px';
            if (!projCollapsed && proj.threads.length > 0) {
              slot.appendChild(createParentStem(30));
            }

            const chev = document.createElement('span');
            chev.className = `v1-outline__chev${projCollapsed ? '' : ' is-open'}`;
            chev.appendChild(createChevronIcon());
            slot.appendChild(chev);
            projRow.appendChild(slot);

            const folder = document.createElement('span');
            folder.className = `v1-outline__folder${proj.hasLive ? ' is-live' : ''}`;
            folder.appendChild(createFolderIcon());
            projRow.appendChild(folder);

            const nameEl = document.createElement('span');
            nameEl.className = 'v1-outline__proj-name';
            appendHighlightedText(nameEl, proj.title, search);
            projRow.appendChild(nameEl);

            const countEl = document.createElement('span');
            countEl.className = 'v1-outline__proj-count';
            countEl.textContent = String(proj.threadCount);
            projRow.appendChild(countEl);

            if (proj.hasLive && projCollapsed) {
              const liveDot = document.createElement('span');
              liveDot.className = 'v1-outline__proj-live';
              liveDot.title = 'Has running or waiting session';
              projRow.appendChild(liveDot);
            }

            projRow.addEventListener('click', () => {
              kbdKey = proj.key;
              toggleCollapse(proj.key);
            });

            body.appendChild(projRow);

            const projNav = {
              key: proj.key,
              type: 'project',
              el: projRow,
              parentKey: envModel.key,
              hasChildren: proj.threads.length > 0,
              isCollapsed: projCollapsed,
              firstChildKey: proj.threads[0]?.key || null,
              activate: () => toggleCollapse(proj.key),
            };
            navItems.push(projNav);

            if (!projCollapsed) {
              proj.threads.forEach((tNode, idx) => {
                renderThreadNode({
                  node: tNode,
                  ancestorRails: [],
                  isLast: idx === proj.threads.length - 1,
                  depth: 0,
                  parentKey: proj.key,
                  nowMs,
                  currentThreadId,
                  search,
                  parentContainer: body,
                });
              });
            }
          }

          section.appendChild(body);
        }

        canvas.appendChild(section);
      }

      root.appendChild(canvas);

      // Keep keyboard highlight synced if the highlighted node still exists
      if (kbdKey && !navItems.some((item) => item.key === kbdKey)) {
        kbdKey = null;
      }
      if (kbdKey) {
        updateKbdHighlight(false);
      }
    }

    function onKeyDown(e) {
      if (e.key === 'Enter' && e.target.closest?.('button')) return;
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (navItems.length === 0) return;

      const curIdx = kbdKey ? navItems.findIndex((i) => i.key === kbdKey) : -1;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const nextIdx = curIdx < 0 ? 0 : Math.min(navItems.length - 1, curIdx + 1);
        kbdKey = navItems[nextIdx].key;
        updateKbdHighlight(true);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const prevIdx = curIdx < 0 ? navItems.length - 1 : Math.max(0, curIdx - 1);
        kbdKey = navItems[prevIdx].key;
        updateKbdHighlight(true);
      } else if (e.key === 'ArrowLeft') {
        if (curIdx < 0) return;
        e.preventDefault();
        const item = navItems[curIdx];
        if (item.hasChildren && !item.isCollapsed && !(lastData?.search || '').trim()) {
          if (item.type === 'done-group') item.activate();
          else toggleCollapse(item.key);
          updateKbdHighlight(true);
        } else if (item.parentKey) {
          kbdKey = item.parentKey;
          updateKbdHighlight(true);
        }
      } else if (e.key === 'ArrowRight') {
        if (curIdx < 0) return;
        e.preventDefault();
        const item = navItems[curIdx];
        if (item.hasChildren && item.isCollapsed) {
          if (item.type === 'done-group') item.activate();
          else toggleCollapse(item.key);
          updateKbdHighlight(true);
        } else if (item.hasChildren && item.firstChildKey) {
          kbdKey = item.firstChildKey;
          updateKbdHighlight(true);
        }
      } else if (e.key === 'Enter') {
        if (curIdx < 0) return;
        e.preventDefault();
        navItems[curIdx].activate();
      }
    }

    window.addEventListener('keydown', onKeyDown);
    render(lastData);

    return {
      update(nextData) {
        render(nextData);
      },
      unmount() {
        window.removeEventListener('keydown', onKeyDown);
        for (const timer of flashTimers.values()) clearTimeout(timer);
        flashTimers.clear();
        root.remove();
      },
    };
  },
};
