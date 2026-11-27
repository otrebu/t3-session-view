/**
 * View 2 — Spatial Left-to-Right Visual Tree Canvas ("Graph")
 * Pure vanilla SVG + HTML nodes, zero external dependencies.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

// Layout constants (px)
const ENV_W = 216;
const ENV_H = 66;
const PROJ_W = 196;
const PROJ_H = 54;
const THREAD_W = 268;
const THREAD_H = 74;
const DONE_GROUP_W = 192;
const DONE_GROUP_H = 38;

const LIVE_OR_ALERT_STATUSES = new Set(['running', 'waiting', 'starting', 'preparing', 'queued', 'failed']);

const COL_GAP = 76;
const NODE_V_GAP = 14;
const PROJ_V_GAP = 26;
const ENV_V_GAP = 54;

const MIN_SCALE = 0.18;
const MAX_SCALE = 2.2;
const FIT_PAD = 44;

// Touch gesture tuning
const MOUSE_SLOP = 4; // px before a mouse press becomes a pan
const TOUCH_SLOP = 9; // px before a finger becomes a pan or pinch (absorbs tap jitter)
const TAP_MAX_MS = 440; // longest press that still counts as a tap (long-press opens actions at 450)
const TWO_FINGER_TAP_MAX_MS = 420;
const DOUBLE_TAP_MS = 290; // window for the second tap; also the touch single-tap delay
const DOUBLE_TAP_DIST = 36; // px between the two taps of a double-tap
const DOUBLE_TAP_ZOOM = 2;
const CAMERA_ANIM_MS = 340;

/**
 * Camera between `from` and `to` at progress t (0..1). Scale moves geometrically
 * around the one screen point both cameras agree on, so a zoom about an anchor
 * keeps that anchor still and a fit glides instead of swinging.
 */
export function interpolateCamera(from, to, t) {
  if (t <= 0) return { ...from };
  if (t >= 1) return { ...to };
  const s0 = from.scale;
  const s1 = to.scale;
  const logRatio = Math.log(s1 / s0);
  if (!Number.isFinite(logRatio) || Math.abs(logRatio) < 1e-3) {
    return {
      scale: s0 + (s1 - s0) * t,
      tx: from.tx + (to.tx - from.tx) * t,
      ty: from.ty + (to.ty - from.ty) * t,
    };
  }
  const scale = s0 * Math.exp(logRatio * t);
  const px = (from.tx * s1 - to.tx * s0) / (s1 - s0);
  const py = (from.ty * s1 - to.ty * s0) / (s1 - s0);
  const k = scale / s0;
  return { scale, tx: px - (px - from.tx) * k, ty: py - (py - from.ty) * k };
}

/** What a finished touch gesture was: 'tap', 'two-finger-tap', or null. */
export function classifyGesture(g, now) {
  if (!g || g.cancelled || g.moved) return null;
  const dur = now - g.startTime;
  if (g.maxPointers === 1 && dur <= TAP_MAX_MS) return 'tap';
  if (g.maxPointers === 2 && dur <= TWO_FINGER_TAP_MAX_MS) return 'two-finger-tap';
  return null;
}

/** Whether `next` completes a double-tap begun by `prev` (same target, close in time and place). */
export function isDoubleTap(prev, next) {
  if (!prev || !next || prev.key !== next.key) return false;
  if (next.downTime - prev.time > DOUBLE_TAP_MS) return false;
  return Math.hypot(next.x - prev.x, next.y - prev.y) <= DOUBLE_TAP_DIST;
}

const STATUS_RANK = {
  running: 0,
  waiting: 1,
  completed: 2,
  idle: 3,
  failed: 4,
};

function cleanTitle(raw) {
  if (!raw) return 'Untitled thread';
  return String(raw)
    .replace(/\r?\n+/g, ' ')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function shortModel(model) {
  if (!model) return '';
  return String(model)
    .replace(/^claude-/, '')
    .replace(/^gemini-pro-orchestrator-/, 'gemini-orch-')
    .trim();
}

function formatRelTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h`;
  const diffDay = Math.round(diffHr / 24);
  return `${diffDay}d`;
}

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  }
  return el;
}

function iconLaptop() {
  return `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="8" rx="1.4"/><path d="M1 13h14"/></svg>`;
}

function iconServer() {
  return `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="4.5" rx="1.2"/><rect x="2" y="9" width="12" height="4.5" rx="1.2"/><circle cx="4.6" cy="4.75" r="0.6" fill="currentColor"/><circle cx="4.6" cy="11.25" r="0.6" fill="currentColor"/></svg>`;
}

function iconFolder() {
  return `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.6h4.8A1.5 1.5 0 0 1 14 6.1v5.4A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z"/></svg>`;
}

function compareThreads(a, b, currentThreadId) {
  const ra = STATUS_RANK[a.status] ?? 5;
  const rb = STATUS_RANK[b.status] ?? 5;
  if (ra !== rb) return ra - rb;
  if (a.threadId === currentThreadId && b.threadId !== currentThreadId) return -1;
  if (b.threadId === currentThreadId && a.threadId !== currentThreadId) return 1;
  if (!!a.settled !== !!b.settled) return a.settled ? 1 : -1;
  if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
  return (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0);
}

function matchesSearch(q, thread, project, env) {
  if (!q) return true;
  const hay = [
    thread.title,
    thread.model,
    thread.provider,
    thread.status,
    thread.threadId,
    project?.title,
    env?.label,
    env?.machine,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

/**
 * Build the filtered hierarchical forest: Env -> Project -> Thread -> Subagent...
 */
function buildForest(data, collapseMap) {
  const { snapshot, filter = 'active', search = '', currentThreadId = null } = data || {};
  const envs = snapshot?.environments || [];
  const q = (search || '').trim().toLowerCase();

  const sortedEnvs = [...envs].sort((a, b) => {
    if (a.role === 'local' && b.role !== 'local') return -1;
    if (b.role === 'local' && a.role !== 'local') return 1;
    return (a.label || '').localeCompare(b.label || '');
  });

  const envNodes = [];

  for (const env of sortedEnvs) {
    const allThreads = env.threads || [];
    const byId = new Map(allThreads.map((t) => [t.threadId, t]));
    const projectsById = new Map((env.projects || []).map((p) => [p.id, p]));

    // Determine which threads pass the filter/search directly
    const directKeep = new Set();
    for (const t of allThreads) {
      if (filter === 'active' && t.settled) continue;
      const proj = projectsById.get(t.projectId);
      if (matchesSearch(q, t, proj, env)) {
        directKeep.add(t.threadId);
      }
    }

    // Pull in ancestors of any kept thread so tree paths never break
    const keptIds = new Set(directKeep);
    for (const id of directKeep) {
      let cur = byId.get(id);
      const seen = new Set([id]);
      while (cur && cur.parentThreadId && byId.has(cur.parentThreadId) && !seen.has(cur.parentThreadId)) {
        seen.add(cur.parentThreadId);
        keptIds.add(cur.parentThreadId);
        cur = byId.get(cur.parentThreadId);
      }
    }

    if (keptIds.size === 0) continue;

    // Group kept threads by project & parent relationships
    const childrenByParent = new Map();
    const rootsByProject = new Map();

    for (const id of keptIds) {
      const t = byId.get(id);
      const hasKeptParent = t.parentThreadId && keptIds.has(t.parentThreadId) && t.parentThreadId !== t.threadId;
      if (hasKeptParent) {
        if (!childrenByParent.has(t.parentThreadId)) childrenByParent.set(t.parentThreadId, []);
        childrenByParent.get(t.parentThreadId).push(t);
      } else {
        const pid = t.projectId || '__unassigned__';
        if (!rootsByProject.has(pid)) rootsByProject.set(pid, []);
        rootsByProject.get(pid).push(t);
      }
    }

    // Recursive thread node builder (guards against cycles)
    const buildThreadNode = (t, depth, ancestry) => {
      const key = `thread:${env.environmentId}:${t.threadId}`;
      const rawChildren = (childrenByParent.get(t.threadId) || [])
        .filter((c) => !ancestry.has(c.threadId))
        .sort((a, b) => compareThreads(a, b, currentThreadId));

      const nextAncestry = new Set(ancestry);
      nextAncestry.add(t.threadId);
      const rawChildNodes = rawChildren.map((c) => buildThreadNode(c, depth + 1, nextAncestry));

      const hasAttention = (n) => {
        if (n.kind === 'done-group') return false;
        if (
          LIVE_OR_ALERT_STATUSES.has(n.thread.status) ||
          n.thread.pinned ||
          n.isCurrent
        ) {
          return true;
        }
        return (n.children || []).some(hasAttention);
      };

      const shiftDepth = (n, delta) => {
        n.depth += delta;
        for (const ch of n.children || []) shiftDepth(ch, delta);
      };

      const frontChildren = [];
      const doneSubagents = [];
      for (const cn of rawChildNodes) {
        if (cn.thread.relationshipToParent === 'subagent' && !hasAttention(cn)) {
          cn.isDoneSubagent = true;
          doneSubagents.push(cn);
        } else {
          frontChildren.push(cn);
        }
      }

      const childNodes = [...frontChildren];
      if (doneSubagents.length > 0) {
        for (const dn of doneSubagents) shiftDepth(dn, 1);
        const groupKey = `done-group:${env.environmentId}:${t.threadId}`;
        const groupCollapsed = q ? false : (collapseMap.has(groupKey) ? Boolean(collapseMap.get(groupKey)) : true);
        const doneTotal = doneSubagents.reduce((acc, c) => acc + 1 + c.totalDescendants, 0);
        childNodes.push({
          key: groupKey,
          kind: 'done-group',
          env,
          parentThreadId: t.threadId,
          count: doneSubagents.length,
          depth: depth + 1,
          w: DONE_GROUP_W,
          h: DONE_GROUP_H,
          x: 0,
          y: 0,
          subtreeH: DONE_GROUP_H,
          children: doneSubagents,
          visibleChildren: groupCollapsed ? [] : doneSubagents,
          collapsed: groupCollapsed,
          totalDescendants: doneTotal,
        });
      }

      const totalDescendants = rawChildNodes.reduce((acc, c) => acc + 1 + c.totalDescendants, 0);

      const userCollapsed = collapseMap.get(key);
      const collapsed = q ? false : Boolean(userCollapsed);

      return {
        key,
        kind: 'thread',
        env,
        thread: t,
        depth,
        w: THREAD_W,
        h: THREAD_H,
        x: 0,
        y: 0,
        subtreeH: THREAD_H,
        children: childNodes,
        visibleChildren: collapsed ? [] : childNodes,
        collapsed,
        totalDescendants,
        isCurrent: t.threadId === currentThreadId,
        isDoneSubagent: false,
      };
    };

    const projectNodes = [];
    for (const [pid, rootThreads] of rootsByProject.entries()) {
      const proj = projectsById.get(pid) || {
        id: pid,
        title: pid === '__unassigned__' ? 'Unassigned' : pid.slice(0, 10),
        workspaceRoot: '',
      };

      const sortedRoots = [...rootThreads].sort((a, b) => compareThreads(a, b, currentThreadId));
      const threadNodes = sortedRoots.map((t) => buildThreadNode(t, 0, new Set([t.threadId])));

      const countStats = (nodes) => {
        let total = 0;
        let active = 0;
        let live = 0;
        let delegated = 0;
        let latestTs = 0;
        const walk = (n) => {
          if (n.kind === 'thread') {
            total += 1;
            if (!n.thread.settled) active += 1;
            if (LIVE_OR_ALERT_STATUSES.has(n.thread.status) && n.thread.status !== 'failed') live += 1;
            if (n.thread.delegatedFrom) delegated += 1;
            const ts = Date.parse(n.thread.updatedAt || '') || 0;
            if (ts > latestTs) latestTs = ts;
          }
          for (const ch of n.children || []) walk(ch);
        };
        for (const n of nodes) walk(n);
        return { total, active, live, delegated, latestTs };
      };

      const stats = countStats(threadNodes);
      const key = `proj:${env.environmentId}:${pid}`;

      // Keep dense settled-only projects cleanly collapsed by default in "All" mode
      let collapsed = false;
      if (!q) {
        if (collapseMap.has(key)) {
          collapsed = collapseMap.get(key);
        } else if (filter === 'all' && stats.active === 0 && stats.total > 12) {
          collapsed = true;
        }
      }

      projectNodes.push({
        key,
        kind: 'project',
        env,
        project: proj,
        w: PROJ_W,
        h: PROJ_H,
        x: 0,
        y: 0,
        subtreeH: PROJ_H,
        children: threadNodes,
        visibleChildren: collapsed ? [] : threadNodes,
        collapsed,
        totalDescendants: stats.total,
        stats,
      });
    }

    // Sort projects: cross-delegated live work near env boundary, then live, active, recency
    projectNodes.sort((a, b) => {
      if (b.stats.delegated !== a.stats.delegated) return b.stats.delegated - a.stats.delegated;
      if (b.stats.live !== a.stats.live) return b.stats.live - a.stats.live;
      if (b.stats.active !== a.stats.active) return b.stats.active - a.stats.active;
      return b.stats.latestTs - a.stats.latestTs;
    });

    const envKey = `env:${env.environmentId}`;
    const envTotalThreads = projectNodes.reduce((s, p) => s + p.stats.total, 0);
    const envActiveThreads = projectNodes.reduce((s, p) => s + p.stats.active, 0);
    const envCollapsed = q ? false : Boolean(collapseMap.get(envKey));

    envNodes.push({
      key: envKey,
      kind: 'env',
      env,
      w: ENV_W,
      h: ENV_H,
      x: 0,
      y: 0,
      subtreeH: ENV_H,
      children: projectNodes,
      visibleChildren: envCollapsed ? [] : projectNodes,
      collapsed: envCollapsed,
      totalDescendants: envTotalThreads,
      stats: { total: envTotalThreads, active: envActiveThreads },
    });
  }

  return envNodes;
}

/**
 * Tidy left-to-right tree layout with guaranteed zero overlaps.
 */
function layoutForest(envNodes) {
  const xForNode = (node) => {
    if (node.kind === 'env') return 0;
    if (node.kind === 'project') return ENV_W + COL_GAP;
    return ENV_W + COL_GAP + PROJ_W + COL_GAP + node.depth * (THREAD_W + COL_GAP);
  };

  const gapForChildren = (node) => {
    if (node.kind === 'env') return PROJ_V_GAP;
    return NODE_V_GAP;
  };

  const measure = (node) => {
    node.x = xForNode(node);
    const kids = node.visibleChildren;
    if (!kids.length) {
      node.subtreeH = node.h;
      return node.subtreeH;
    }
    const gap = gapForChildren(node);
    let sum = 0;
    for (let i = 0; i < kids.length; i++) {
      sum += measure(kids[i]);
      if (i > 0) sum += gap;
    }
    node.subtreeH = Math.max(node.h, sum);
    return node.subtreeH;
  };

  const assign = (node, topY, parent) => {
    node.parent = parent || null;
    node.y = topY + (node.subtreeH - node.h) / 2;
    const kids = node.visibleChildren;
    if (!kids.length) return;
    const gap = gapForChildren(node);
    let childrenH = 0;
    for (let i = 0; i < kids.length; i++) {
      childrenH += kids[i].subtreeH;
      if (i > 0) childrenH += gap;
    }
    let cy = topY + (node.subtreeH - childrenH) / 2;
    for (const child of kids) {
      assign(child, cy, node);
      cy += child.subtreeH + gap;
    }
  };

  let curY = 0;
  for (let i = 0; i < envNodes.length; i++) {
    const envNode = envNodes[i];
    measure(envNode);
    assign(envNode, curY, null);
    curY += envNode.subtreeH + ENV_V_GAP;
  }

  // Collect flat node list, hierarchy edges, and lookup maps (including collapsed ancestors)
  const visibleNodes = [];
  const edges = [];
  const threadVisibleMap = new Map(); // `${envId}:${threadId}` -> visible node (or collapsed ancestor)
  const threadExactMap = new Map(); // `${envId}:${threadId}` -> exact thread node if visible
  const threadByIdFallback = new Map();

  const registerHiddenSubtree = (node, visibleAncestor) => {
    if (node.kind === 'thread') {
      const fullKey = `${node.env.environmentId}:${node.thread.threadId}`;
      threadVisibleMap.set(fullKey, { node: visibleAncestor, exact: false });
      if (!threadByIdFallback.has(node.thread.threadId)) {
        threadByIdFallback.set(node.thread.threadId, { node: visibleAncestor, exact: false });
      }
    }
    for (const ch of node.children) registerHiddenSubtree(ch, visibleAncestor);
  };

  const collect = (node) => {
    visibleNodes.push(node);
    if (node.kind === 'thread') {
      const fullKey = `${node.env.environmentId}:${node.thread.threadId}`;
      const entry = { node, exact: true };
      threadVisibleMap.set(fullKey, entry);
      threadExactMap.set(fullKey, node);
      threadByIdFallback.set(node.thread.threadId, entry);
    }

    if (node.collapsed && node.children.length) {
      for (const ch of node.children) registerHiddenSubtree(ch, node);
      return;
    }

    for (const child of node.visibleChildren) {
      edges.push({ from: node, to: child });
      collect(child);
    }
  };

  for (const envNode of envNodes) collect(envNode);

  // Discover cross-machine delegatedFrom links
  const crossLinks = [];
  const seenCross = new Set();

  const scanCross = (node) => {
    if (node.kind === 'thread' && node.thread.delegatedFrom) {
      const df = node.thread.delegatedFrom;
      const srcKey = `${df.environmentId}:${df.threadId}`;
      const dstKey = `${node.env.environmentId}:${node.thread.threadId}`;
      const srcEntry = threadVisibleMap.get(srcKey) || threadByIdFallback.get(df.threadId);
      const dstEntry = threadVisibleMap.get(dstKey);
      if (srcEntry && dstEntry && srcEntry.node !== dstEntry.node) {
        const dedupeKey = `${srcEntry.node.key}->${dstEntry.node.key}`;
        if (!seenCross.has(dedupeKey)) {
          seenCross.add(dedupeKey);
          crossLinks.push({
            id: `cross:${srcEntry.node.key}:${dstEntry.node.key}`,
            src: srcEntry.node,
            dst: dstEntry.node,
            exact: srcEntry.exact && dstEntry.exact,
            label: node.env.role === 'local' ? 'local' : 'remote',
          });
        }
      }
    }
    for (const ch of node.children) scanCross(ch);
  };

  for (const envNode of envNodes) scanCross(envNode);

  // Compute bounding box (accounting for rightward cross-machine Bézier bows)
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const n of visibleNodes) {
    if (n.x < minX) minX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.x + n.w + 18 > maxX) maxX = n.x + n.w + 18;
    if (n.y + n.h > maxY) maxY = n.y + n.h;
  }

  // Precompute cross-link bow offsets so arcs sweep cleanly inside the column corridor
  const bowBySrcCount = new Map();
  for (const link of crossLinks) {
    const idx = bowBySrcCount.get(link.src.key) || 0;
    bowBySrcCount.set(link.src.key, idx + 1);
    const dy = Math.abs((link.dst.y + link.dst.h / 2) - (link.src.y + link.src.h / 2));
    const baseBow = Math.min(54, Math.max(40, dy * 0.14));
    link.bow = baseBow + idx * 20;
    const peakX = Math.max(link.src.x + link.src.w, link.dst.x + link.dst.w) + link.bow * 0.78 + 32;
    if (peakX > maxX) maxX = peakX;
  }

  if (!visibleNodes.length) {
    minX = 0;
    minY = 0;
    maxX = 0;
    maxY = 0;
  }

  return {
    visibleNodes,
    edges,
    crossLinks,
    bounds: { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY },
  };
}

/**
 * Smooth horizontal cubic Bézier between parent right-center and child left-center.
 */
function hierarchyPath(from, to) {
  const x1 = from.x + from.w;
  const y1 = from.y + from.h / 2;
  const x2 = to.x;
  const y2 = to.y + to.h / 2;
  const dx = Math.max(24, (x2 - x1) * 0.52);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

/**
 * Concentric rightward-sweeping cubic Bézier for cross-machine delegation links.
 * Never cuts across Column 0/1/2 cards even when source & target share the same column.
 */
function crossMachineGeometry(link) {
  const { src, dst, bow } = link;
  const x1 = src.x + src.w;
  const y1 = src.y + src.h * 0.5;

  // If destination has visible children on its right edge, dock cleanly at top-right corner
  const dstHasRightKids = dst.visibleChildren && dst.visibleChildren.length > 0;
  const x2 = dstHasRightKids ? dst.x + dst.w - 18 : dst.x + dst.w;
  const y2 = dstHasRightKids ? dst.y : dst.y + dst.h * 0.5;

  const ctrlX = Math.max(x1, dst.x + dst.w) + bow;
  const c1x = ctrlX;
  const c1y = y1;
  const c2x = dstHasRightKids ? Math.max(ctrlX, x2 + 40) : ctrlX;
  const c2y = dstHasRightKids ? y2 - 42 : y2;

  const d = `M ${x1} ${y1} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${x2} ${y2}`;

  // Cubic Bézier midpoint at t = 0.5 for the subtle badge
  const midX = 0.125 * x1 + 0.375 * c1x + 0.375 * c2x + 0.125 * x2;
  const midY = 0.125 * y1 + 0.375 * c1y + 0.375 * c2y + 0.125 * y2;

  return { d, x1, y1, x2, y2, midX, midY };
}

export default {
  id: 'v2',
  label: 'Graph',

  mount(container, { getData, focusThread, threadActionsButton }) {
    const root = document.createElement('div');
    root.className = 'v2-graph';

    const world = document.createElement('div');
    world.className = 'v2-world';

    const edgesSvg = svgEl('svg', { class: 'v2-edges-svg' });
    const nodesLayer = document.createElement('div');
    nodesLayer.className = 'v2-nodes';
    const crossSvg = svgEl('svg', { class: 'v2-cross-svg' });

    world.appendChild(edgesSvg);
    world.appendChild(nodesLayer);
    world.appendChild(crossSvg);

    const emptyEl = document.createElement('div');
    emptyEl.className = 'v2-empty';
    emptyEl.hidden = true;

    // Minimal floating bottom-right zoom pill
    const controls = document.createElement('div');
    controls.className = 'v2-controls';
    controls.innerHTML = `
      <button type="button" class="v2-ctrl-btn" data-act="zoom-out" title="Zoom out" aria-label="Zoom out">−</button>
      <span class="v2-ctrl-sep"></span>
      <button type="button" class="v2-ctrl-btn" data-act="fit" title="Fit all (0 / Esc)" aria-label="Fit to view">Fit</button>
      <span class="v2-ctrl-sep"></span>
      <button type="button" class="v2-ctrl-btn" data-act="zoom-in" title="Zoom in" aria-label="Zoom in">+</button>
    `;

    // Minimal floating bottom-left focus breadcrumb (hidden when viewing all)
    const crumbBar = document.createElement('div');
    crumbBar.className = 'v2-crumb';
    crumbBar.hidden = true;

    root.appendChild(world);
    root.appendChild(emptyEl);
    root.appendChild(crumbBar);
    root.appendChild(controls);
    container.appendChild(root);

    // View state
    const collapseMap = new Map();
    const cam = { tx: 40, ty: 40, scale: 1 };
    let currentData = getData();
    let currentLayout = null;
    let minimumZoom = MIN_SCALE;
    let lastFilterSig = filterSignature(currentData);
    let focusedNodeKey = null;
    let hasFittedOnce = false;
    const shown = { ...cam }; // camera currently painted (differs from `cam` mid-tween)
    let tween = null;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let peekTimer = null;
    let peekedEl = null;

    const PEEK_DWELL_MS = 420;

    function clearPeek() {
      clearTimeout(peekTimer);
      peekTimer = null;
      if (peekedEl) {
        peekedEl.classList.remove('v2-node--peek');
        peekedEl.style.removeProperty('--peek-scale');
        peekedEl.style.removeProperty('transform-origin');
        peekedEl = null;
      }
    }

    function activatePeek(el) {
      if (!el || pointers.size || !el.isConnected) return;
      clearPeek();

      // Scale card up to comfortable ~1.06x screen legibility when zoomed out,
      // or a gentle 1.12x focus pop when already near 1:1
      const targetVisualScale = cam.scale < 0.92 ? 1.06 : 1.12;
      const localScale = Math.max(1.1, Math.min(2.4, targetVisualScale / Math.max(0.25, cam.scale)));

      // Smart transform-origin so zoomed card stays inside viewport edges
      const rootRect = root.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const extraW = (elRect.width * (localScale - 1)) / 2 + 16;
      const extraH = (elRect.height * (localScale - 1)) / 2 + 24;

      let ox = 'center';
      if (elRect.left - rootRect.left < extraW) ox = 'left';
      else if (rootRect.right - elRect.right < extraW) ox = 'right';

      let oy = 'center';
      if (elRect.top - rootRect.top < extraH) oy = 'top';
      else if (rootRect.bottom - elRect.bottom < extraH) oy = 'bottom';

      el.style.setProperty('--peek-scale', localScale.toFixed(3));
      el.style.transformOrigin = `${ox} ${oy}`;
      el.classList.add('v2-node--peek');
      peekedEl = el;
    }

    function schedulePeek(el) {
      clearTimeout(peekTimer);
      peekTimer = setTimeout(() => activatePeek(el), PEEK_DWELL_MS);
    }

    function filterSignature(d) {
      return JSON.stringify({
        filter: d?.filter || '',
        scope: d?.scope || '',
        filters: d?.filters || null,
        search: d?.search || '',
      });
    }

    // Indexed DOM references for fast hover highlighting
    let nodeElMap = new Map();
    let nodeActions = new Map(); // node key -> single tap/click action
    let edgeEntries = [];
    let crossEntries = [];

    function paint(c) {
      world.style.transform = `translate3d(${c.tx}px, ${c.ty}px, 0) scale(${c.scale})`;
      // Parallax dot grid with camera
      const dotSize = Math.max(12, Math.min(48, 24 * c.scale));
      root.style.backgroundSize = `${dotSize}px ${dotSize}px`;
      root.style.backgroundPosition = `${c.tx % dotSize}px ${c.ty % dotSize}px`;
      shown.tx = c.tx;
      shown.ty = c.ty;
      shown.scale = c.scale;
    }

    // Stop a camera glide. By default the camera stays where it is on screen,
    // so a pan or pinch that interrupts it continues without a jump.
    function stopTween({ adopt = true } = {}) {
      if (!tween) return;
      cancelAnimationFrame(tween.raf);
      tween = null;
      if (adopt) {
        cam.tx = shown.tx;
        cam.ty = shown.ty;
        cam.scale = shown.scale;
      }
    }

    // `cam` is always the target. With animate, glide the painted camera to it.
    function applyTransform(animate = false) {
      if (!animate || reduceMotion?.matches) {
        stopTween({ adopt: false });
        paint(cam);
        return;
      }
      stopTween({ adopt: false });
      const from = { ...shown };
      const to = { ...cam };
      const start = performance.now();
      const tw = { raf: 0 };
      const step = (now) => {
        if (tween !== tw) return;
        const t = Math.min(1, (now - start) / CAMERA_ANIM_MS);
        paint(interpolateCamera(from, to, 1 - (1 - t) ** 3));
        if (t < 1) tw.raf = requestAnimationFrame(step);
        else tween = null;
      };
      tween = tw;
      tw.raf = requestAnimationFrame(step);
    }

    const FIT_ALL_OPTS = { maxScale: 1.06, padX: FIT_PAD, padY: FIT_PAD };

    function nodeFitOpts(node) {
      const maxScale = node.kind === 'thread' && !node.visibleChildren?.length ? 1.18 : 1.12;
      return { maxScale, padX: 56, padY: 64 };
    }

    // Camera that fits `bounds` in the viewport, or null before layout.
    function computeFit(bounds, { maxScale = 1.08, padX = FIT_PAD, padY = FIT_PAD } = {}) {
      const rect = root.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) return null;

      const compact = rect.width <= 768;
      const availW = Math.max(80, rect.width - (compact ? Math.min(padX, 16) : padX) * 2);
      const availH = Math.max(80, rect.height - padY * 2);
      const contentW = Math.max(1, bounds.width);
      const contentH = Math.max(1, bounds.height);

      if (bounds === currentLayout?.bounds) {
        minimumZoom = compact ? Math.min(MIN_SCALE, availW / contentW, availH / contentH) : MIN_SCALE;
      }
      const scale = Math.max(minimumZoom, Math.min(maxScale, availW / contentW, availH / contentH));
      const tx = (rect.width - contentW * scale) / 2 - bounds.minX * scale;
      const ty = (rect.height - contentH * scale) / 2 - bounds.minY * scale;
      return { scale, tx, ty };
    }

    function fitToBounds(bounds, { animate = true, ...opts } = {}) {
      const target = computeFit(bounds, opts);
      if (!target) return;
      cam.scale = target.scale;
      cam.tx = target.tx;
      cam.ty = target.ty;
      hasFittedOnce = true;
      applyTransform(animate);
    }

    // Whether the camera (or the target of a glide in progress) already shows `target`.
    function cameraMatches(target) {
      if (!target) return false;
      return Math.abs(cam.scale - target.scale) <= target.scale * 0.01
        && Math.abs(cam.tx - target.tx) <= 3
        && Math.abs(cam.ty - target.ty) <= 3;
    }

    function isFittedAll() {
      return Boolean(currentLayout?.visibleNodes?.length) && cameraMatches(computeFit(currentLayout.bounds, FIT_ALL_OPTS));
    }

    function isFittedToNode(node) {
      return cameraMatches(computeFit(computeSubtreeBounds(node), nodeFitOpts(node)));
    }

    function computeSubtreeBounds(node) {
      let minX = node.x;
      let minY = node.y;
      let maxX = node.x + node.w;
      let maxY = node.y + node.h;

      const visit = (n) => {
        if (n.x < minX) minX = n.x;
        if (n.y < minY) minY = n.y;
        if (n.x + n.w > maxX) maxX = n.x + n.w;
        if (n.y + n.h > maxY) maxY = n.y + n.h;
        for (const ch of n.visibleChildren || []) visit(ch);
      };
      visit(node);

      // For a leaf subagent, include its immediate parent so you keep spatial context
      if (node.kind === 'thread' && (!node.visibleChildren || node.visibleChildren.length === 0) && node.parent?.kind === 'thread') {
        const p = node.parent;
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x + p.w > maxX) maxX = p.x + p.w;
        if (p.y + p.h > maxY) maxY = p.y + p.h;
      }

      return {
        minX,
        minY,
        maxX,
        maxY,
        width: Math.max(1, maxX - minX),
        height: Math.max(1, maxY - minY),
      };
    }

    function nodeLabel(node) {
      if (node.kind === 'env') return node.env.displayName || node.env.label || 'Environment';
      if (node.kind === 'project') return node.project.title || 'Project';
      if (node.kind === 'done-group') return `${node.count} completed`;
      return cleanTitle(node.thread?.title || 'Thread');
    }

    function updateFocusVisuals() {
      for (const [key, el] of nodeElMap.entries()) {
        el.classList.toggle('v2-node--focused', key === focusedNodeKey);
      }

      if (!focusedNodeKey || !currentLayout) {
        crumbBar.hidden = true;
        crumbBar.innerHTML = '';
        return;
      }

      const target = currentLayout.visibleNodes.find((n) => n.key === focusedNodeKey);
      if (!target) {
        focusedNodeKey = null;
        crumbBar.hidden = true;
        crumbBar.innerHTML = '';
        return;
      }

      const chain = [];
      let cur = target;
      while (cur) {
        chain.unshift(cur);
        cur = cur.parent;
      }

      crumbBar.innerHTML = '';
      const allBtn = document.createElement('button');
      allBtn.type = 'button';
      allBtn.className = 'v2-crumb-btn';
      allBtn.textContent = 'All';
      allBtn.addEventListener('click', () => fitToView(true));
      crumbBar.appendChild(allBtn);

      for (let i = 0; i < chain.length; i++) {
        const sep = document.createElement('span');
        sep.className = 'v2-crumb-sep';
        sep.textContent = '›';
        crumbBar.appendChild(sep);

        const n = chain[i];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `v2-crumb-btn${i === chain.length - 1 ? ' is-active' : ''}`;
        const lbl = nodeLabel(n);
        btn.textContent = lbl.length > 26 ? `${lbl.slice(0, 25)}…` : lbl;
        btn.title = lbl;
        btn.addEventListener('click', () => fitToNode(n, true));
        crumbBar.appendChild(btn);
      }
      crumbBar.hidden = false;
    }

    function fitToNode(node, animate = true) {
      if (!node) return;
      // If collapsed with children, auto-expand first so zoom-to-fit shows its whole branch
      if (node.collapsed && node.children?.length > 0) {
        collapseMap.set(node.key, false);
        focusedNodeKey = node.key;
        render(false);
        const refreshed = currentLayout?.visibleNodes?.find((n) => n.key === node.key);
        if (refreshed) {
          requestAnimationFrame(() => {
            fitToBounds(computeSubtreeBounds(refreshed), { animate, ...nodeFitOpts(refreshed) });
            updateFocusVisuals();
          });
        }
        return;
      }

      focusedNodeKey = node.key;
      fitToBounds(computeSubtreeBounds(node), { animate, ...nodeFitOpts(node) });
      updateFocusVisuals();
    }

    function fitToView(animate = true) {
      focusedNodeKey = null;
      if (!currentLayout || !currentLayout.visibleNodes.length) {
        updateFocusVisuals();
        return;
      }
      fitToBounds(currentLayout.bounds, { animate, ...FIT_ALL_OPTS });
      updateFocusVisuals();
    }

    // Double-tap on a node: fit its branch, or back out to everything if it's already fitted.
    function toggleFitNode(node) {
      if (isFittedToNode(node)) fitToView(true);
      else fitToNode(node, true);
    }

    function zoomAround(clientX, clientY, factor, animate = false) {
      const rect = root.getBoundingClientRect();
      const px = clientX - rect.left;
      const py = clientY - rect.top;
      const nextScale = Math.max(minimumZoom, Math.min(MAX_SCALE, cam.scale * factor));
      if (nextScale === cam.scale) return;

      const ratio = nextScale / cam.scale;
      cam.tx = px - (px - cam.tx) * ratio;
      cam.ty = py - (py - cam.ty) * ratio;
      cam.scale = nextScale;
      applyTransform(animate);
    }

    function clearHover() {
      root.classList.remove('v2-has-hover');
      for (const el of nodeElMap.values()) {
        el.classList.remove('v2-node--hi', 'v2-node--cross-hi');
      }
      for (const e of edgeEntries) e.el.classList.remove('v2-edge--hi');
      for (const c of crossEntries) c.el.classList.remove('v2-cross--hi');
    }

    function applyHover(node) {
      root.classList.add('v2-has-hover');
      const hiKeys = new Set();

      // Walk ancestors up to environment root
      let cur = node;
      while (cur) {
        hiKeys.add(cur.key);
        cur = cur.parent;
      }

      // Include direct children
      for (const ch of node.visibleChildren || []) {
        hiKeys.add(ch.key);
      }

      // Highlight connected hierarchy edges
      for (const e of edgeEntries) {
        if (hiKeys.has(e.from.key) && hiKeys.has(e.to.key)) {
          e.el.classList.add('v2-edge--hi');
        }
      }

      // Highlight cross-machine delegation links & counterpart node
      const crossNodeKeys = new Set();
      for (const c of crossEntries) {
        if (c.link.src.key === node.key || c.link.dst.key === node.key) {
          c.el.classList.add('v2-cross--hi');
          hiKeys.add(c.link.src.key);
          hiKeys.add(c.link.dst.key);
          crossNodeKeys.add(c.link.src.key);
          crossNodeKeys.add(c.link.dst.key);
        }
      }

      for (const key of hiKeys) {
        const el = nodeElMap.get(key);
        if (el) el.classList.add('v2-node--hi');
      }
      for (const key of crossNodeKeys) {
        const el = nodeElMap.get(key);
        if (el) el.classList.add('v2-node--cross-hi');
      }
    }

    function toggleCollapse(node, { fitOnExpand = false } = {}) {
      const next = !node.collapsed;
      collapseMap.set(node.key, next);
      render(false);
      if (!next && fitOnExpand) {
        const refreshed = currentLayout?.visibleNodes?.find((n) => n.key === node.key);
        if (refreshed) {
          requestAnimationFrame(() => fitToNode(refreshed, true));
        }
      }
    }

    function makeZoomBtn(node, labelText) {
      const zbtn = document.createElement('button');
      zbtn.type = 'button';
      zbtn.className = 'v2-zoom-btn';
      zbtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="4.5"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2"/></svg>`;
      zbtn.title = `Zoom to fit ${labelText}`;
      zbtn.setAttribute('aria-label', `Zoom to fit ${labelText}`);
      zbtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (focusedNodeKey === node.key) {
          if (node.parent) fitToNode(node.parent, true);
          else fitToView(true);
        } else {
          fitToNode(node, true);
        }
      });
      return zbtn;
    }

    function render(shouldAutoFit = false) {
      clearPeek();
      clearHover();
      nodeElMap = new Map();
      nodeActions = new Map();
      edgeEntries = [];
      crossEntries = [];

      if (!currentData?.snapshot) {
        edgesSvg.innerHTML = '';
        crossSvg.innerHTML = '';
        nodesLayer.innerHTML = '';
        emptyEl.textContent = 'Loading session graph…';
        emptyEl.hidden = false;
        currentLayout = null;
        return;
      }

      const forest = buildForest(currentData, collapseMap);
      const layout = layoutForest(forest);
      currentLayout = layout;

      if (!layout.visibleNodes.length) {
        edgesSvg.innerHTML = '';
        crossSvg.innerHTML = '';
        nodesLayer.innerHTML = '';
        const f = currentData.filters || {};
        const hasExtra = (f.subagents && f.subagents !== 'all') ||
          (f.machine && f.machine !== 'all') ||
          (f.status && f.status !== 'any') ||
          (f.recency && f.recency !== 'any');
        emptyEl.textContent = currentData.search
          ? `No sessions matching “${currentData.search}”`
          : currentData.scope === 'live'
            ? 'No live sessions'
            : hasExtra
              ? 'No sessions match current filters'
              : currentData.scope === 'all'
                ? 'No sessions'
                : 'No active sessions';
        emptyEl.hidden = false;
        return;
      }

      emptyEl.hidden = true;
      emptyEl.textContent = '';

      // Track nodes that participate in cross-machine links
      const crossParticipantKeys = new Set();
      const outgoingCrossKeys = new Set();
      const incomingCrossKeys = new Set();
      for (const link of layout.crossLinks) {
        crossParticipantKeys.add(link.src.key);
        crossParticipantKeys.add(link.dst.key);
        outgoingCrossKeys.add(link.src.key);
        incomingCrossKeys.add(link.dst.key);
      }

      // 1. Render hierarchy SVG edges
      edgesSvg.innerHTML = '';
      const edgeFrag = document.createDocumentFragment();
      for (const edge of layout.edges) {
        const cls = ['v2-edge'];
        if (edge.from.kind === 'env') cls.push('v2-edge--env');
        if (edge.from.kind === 'thread') cls.push('v2-edge--subagent');
        if (edge.to.kind === 'done-group' || edge.from.kind === 'done-group' || edge.to.isDoneSubagent) {
          cls.push('v2-edge--done');
        }
        if (edge.to.kind === 'thread') {
          if (edge.to.thread.status === 'running') cls.push('v2-edge--live');
          else if (edge.to.thread.status === 'waiting') cls.push('v2-edge--waiting');
          if (edge.to.thread.settled) cls.push('v2-edge--settled');
        }
        const path = svgEl('path', {
          class: cls.join(' '),
          d: hierarchyPath(edge.from, edge.to),
        });
        edgeFrag.appendChild(path);
        edgeEntries.push({ from: edge.from, to: edge.to, el: path });
      }
      edgesSvg.appendChild(edgeFrag);

      // 2. Render glowing cross-machine delegation Bézier arcs
      crossSvg.innerHTML = '';
      if (layout.crossLinks.length) {
        const defs = svgEl('defs');
        const grad = svgEl('linearGradient', {
          id: 'v2-cross-grad',
          gradientUnits: 'userSpaceOnUse',
          x1: 0,
          y1: layout.bounds.minY,
          x2: 0,
          y2: layout.bounds.maxY || 400,
        });
        grad.appendChild(svgEl('stop', { offset: '0%', 'stop-color': '#a78bfa' }));
        grad.appendChild(svgEl('stop', { offset: '55%', 'stop-color': '#7dd3fc' }));
        grad.appendChild(svgEl('stop', { offset: '100%', 'stop-color': '#38bdf8' }));
        defs.appendChild(grad);
        crossSvg.appendChild(defs);

        const crossFrag = document.createDocumentFragment();
        for (const link of layout.crossLinks) {
          const geom = crossMachineGeometry(link);
          const group = svgEl('g', { class: 'v2-cross-group' });

          const glow = svgEl('path', {
            class: link.exact ? 'v2-cross-glow' : 'v2-cross-glow v2-cross-glow--faded',
            d: geom.d,
            stroke: 'url(#v2-cross-grad)',
          });
          const dash = svgEl('path', {
            class: link.exact ? 'v2-cross-path' : 'v2-cross-path v2-cross-path--faded',
            d: geom.d,
            stroke: 'url(#v2-cross-grad)',
          });

          const srcDot = svgEl('circle', {
            class: 'v2-cross-dot',
            cx: geom.x1,
            cy: geom.y1,
            r: 4,
            fill: '#a78bfa',
            stroke: '#0b0c0f',
            'stroke-width': 1.5,
          });
          const dstDot = svgEl('circle', {
            class: 'v2-cross-dot',
            cx: geom.x2,
            cy: geom.y2,
            r: 4.5,
            fill: '#38bdf8',
            stroke: '#0b0c0f',
            'stroke-width': 1.5,
          });

          // Compact midpoint delegation pill
          const pillW = 54;
          const pillH = 16;
          const pillBg = svgEl('rect', {
            class: 'v2-cross-pill-bg',
            x: geom.midX - pillW / 2,
            y: geom.midY - pillH / 2,
            width: pillW,
            height: pillH,
            rx: 8,
          });
          const pillText = svgEl('text', {
            class: 'v2-cross-pill-text',
            x: geom.midX,
            y: geom.midY,
          });
          pillText.textContent = 'remote';

          group.appendChild(glow);
          group.appendChild(dash);
          group.appendChild(srcDot);
          group.appendChild(dstDot);
          group.appendChild(pillBg);
          group.appendChild(pillText);

          crossFrag.appendChild(group);
          crossEntries.push({ link, el: group });
        }
        crossSvg.appendChild(crossFrag);
      }

      // 3. Render HTML node cards
      nodesLayer.innerHTML = '';
      const nodeFrag = document.createDocumentFragment();

      for (const node of layout.visibleNodes) {
        const el = document.createElement('div');
        el.dataset.key = node.key;
        el.style.left = `${node.x}px`;
        el.style.top = `${node.y}px`;
        el.style.width = `${node.w}px`;
        el.style.height = `${node.h}px`;

        if (node.kind === 'env') {
          const isRemote = node.env.role !== 'local';
          el.className = `v2-node v2-node--env${isRemote ? ' v2-node--env-remote' : ''}`;
          el.title = `${node.env.label} — ${node.env.machine || node.env.role}`;

          const top = document.createElement('div');
          top.className = 'v2-env-top';
          top.innerHTML = `
            <span class="v2-env-icon">${isRemote ? iconServer() : iconLaptop()}</span>
            <span class="v2-env-name"></span>
            <span class="v2-env-role">${isRemote ? 'remote' : 'local'}</span>
          `;
          top.querySelector('.v2-env-name').textContent = node.env.displayName || node.env.label || node.env.environmentId;

          const sub = document.createElement('div');
          sub.className = 'v2-env-sub';
          const statusDot = document.createElement('span');
          statusDot.className = `v2-dot ${node.env.status === 'reachable' ? 'v2-dot--reachable' : ''}`;
          const machineSpan = document.createElement('span');
          machineSpan.className = 'v2-env-machine';
          machineSpan.textContent = node.env.machine || node.env.status || '';
          const countSpan = document.createElement('span');
          countSpan.className = 'v2-env-count';
          countSpan.textContent = `${node.stats.total}`;
          sub.append(statusDot, machineSpan, countSpan);

          el.append(top, sub, makeZoomBtn(node, nodeLabel(node)));

          if (node.children.length > 0) {
            const pill = document.createElement('button');
            pill.type = 'button';
            pill.className = `v2-toggle-pill${node.collapsed ? ' v2-toggle-pill--collapsed' : ''}`;
            pill.textContent = node.collapsed ? `+${node.totalDescendants}` : '−';
            pill.title = node.collapsed ? 'Expand environment' : 'Collapse environment';
            pill.addEventListener('click', (ev) => {
              ev.stopPropagation();
              toggleCollapse(node, { fitOnExpand: true });
            });
            el.appendChild(pill);
          }

          nodeActions.set(node.key, () => {
            if (focusedNodeKey === node.key) {
              fitToView(true);
            } else {
              fitToNode(node, true);
            }
          });
        } else if (node.kind === 'project') {
          el.className = `v2-node v2-node--project${node.collapsed ? ' v2-node--collapsed' : ''}`;
          el.dataset.projectId = node.project.id;
          el.dataset.envId = node.env.environmentId;
          el.title = `${node.project.workspaceRoot || node.project.title}\nClick to zoom to project`;

          const top = document.createElement('div');
          top.className = 'v2-proj-top';
          top.innerHTML = `<span class="v2-proj-icon">${iconFolder()}</span><span class="v2-proj-name"></span>`;
          top.querySelector('.v2-proj-name').textContent = node.project.title;

          const meta = document.createElement('div');
          meta.className = 'v2-proj-meta';
          const parts = [`${node.stats.total} ${node.stats.total === 1 ? 'thread' : 'threads'}`];
          const countText = document.createElement('span');
          countText.textContent = parts[0];
          meta.appendChild(countText);
          if (node.stats.live > 0) {
            const liveSpan = document.createElement('span');
            liveSpan.className = 'v2-proj-live';
            liveSpan.textContent = `· ${node.stats.live} live`;
            meta.appendChild(liveSpan);
          }

          el.append(top, meta, makeZoomBtn(node, node.project.title));

          if (node.children.length > 0) {
            const pill = document.createElement('button');
            pill.type = 'button';
            pill.className = `v2-toggle-pill${node.collapsed ? ' v2-toggle-pill--collapsed' : ''}`;
            pill.textContent = node.collapsed ? `+${node.totalDescendants}` : '−';
            pill.title = node.collapsed
              ? `Expand ${node.totalDescendants} threads`
              : 'Collapse project';
            pill.addEventListener('click', (ev) => {
              ev.stopPropagation();
              toggleCollapse(node, { fitOnExpand: true });
            });
            el.appendChild(pill);
          }

          nodeActions.set(node.key, () => {
            if (focusedNodeKey === node.key) {
              if (node.parent) fitToNode(node.parent, true);
              else fitToView(true);
            } else {
              fitToNode(node, true);
            }
          });
        } else if (node.kind === 'done-group') {
          el.className = `v2-node v2-node--done-group${node.collapsed ? '' : ' is-open'}`;
          el.title = node.collapsed
            ? `Show ${node.count} completed subagent${node.count === 1 ? '' : 's'}`
            : `Hide ${node.count} completed subagent${node.count === 1 ? '' : 's'}`;
          el.innerHTML = `
            <span class="v2-done-chev">${node.collapsed ? '▸' : '▾'}</span>
            <span class="v2-done-text">${node.count} completed</span>
          `;
          nodeActions.set(node.key, () => {
            toggleCollapse(node, { fitOnExpand: true });
          });
        } else if (node.kind === 'thread') {
          const t = node.thread;
          const classes = ['v2-node', 'v2-node--thread'];
          if (node.depth > 0 || t.relationshipToParent === 'subagent') classes.push('v2-node--subagent');
          if (node.isDoneSubagent) classes.push('v2-node--done-subagent');
          if (t.status === 'running') classes.push('v2-node--running');
          else if (t.status === 'waiting') classes.push('v2-node--waiting');
          if (t.settled) classes.push('v2-node--settled');
          if (node.isCurrent) classes.push('v2-node--current');
          if (crossParticipantKeys.has(node.key)) classes.push('v2-node--delegated-linked');
          el.className = classes.join(' ');
          el.dataset.threadId = t.threadId;
          el.dataset.envId = node.env.environmentId;

          const displayTitle = cleanTitle(t.title);
          el.title = `${displayTitle}\n${node.env.label} · ${t.status || 'idle'}${t.model ? ` · ${t.model}` : ''}\nOpen thread`;

          const head = document.createElement('div');
          head.className = 'v2-thread-head';
          const dot = document.createElement('span');
          dot.className = `v2-dot v2-dot--${t.status || 'idle'}`;
          const titleEl = document.createElement('div');
          titleEl.className = 'v2-thread-title';
          titleEl.textContent = displayTitle;
          head.append(dot, titleEl, threadActionsButton(displayTitle));

          const foot = document.createElement('div');
          foot.className = 'v2-thread-foot';

          const modelLabel = shortModel(t.model);
          if (modelLabel) {
            const m = document.createElement('span');
            m.className = 'v2-model';
            m.textContent = modelLabel;
            foot.appendChild(m);
          }

          if (node.isCurrent) {
            const b = document.createElement('span');
            b.className = 'v2-badge v2-badge--you';
            b.textContent = 'here';
            foot.appendChild(b);
          } else if (incomingCrossKeys.has(node.key)) {
            const b = document.createElement('span');
            b.className = 'v2-badge v2-badge--remote';
            b.textContent = '⇠ delegated';
            foot.appendChild(b);
          } else if (outgoingCrossKeys.has(node.key)) {
            const b = document.createElement('span');
            b.className = 'v2-badge v2-badge--remote';
            b.textContent = 'delegated ⇢';
            foot.appendChild(b);
          }

          if (t.pinned) {
            const pin = document.createElement('span');
            pin.className = 'v2-badge v2-badge--pin';
            pin.textContent = '★';
            pin.title = 'Pinned';
            foot.appendChild(pin);
          }

          const spacer = document.createElement('span');
          spacer.className = 'v2-spacer';
          foot.appendChild(spacer);

          if (typeof t.itemCount === 'number' && t.itemCount > 0) {
            const items = document.createElement('span');
            items.className = 'v2-meta-stat';
            items.textContent = `${t.itemCount}`;
            items.title = `${t.itemCount} items`;
            foot.appendChild(items);
          }

          const rel = formatRelTime(t.updatedAt);
          if (rel) {
            const timeEl = document.createElement('span');
            timeEl.className = 'v2-meta-stat';
            timeEl.textContent = rel;
            foot.appendChild(timeEl);
          }

          el.append(head, foot, makeZoomBtn(node, node.children.length > 0 ? 'thread & subagents' : 'thread'));

          if (node.children.length > 0) {
            const pill = document.createElement('button');
            pill.type = 'button';
            pill.className = `v2-toggle-pill${node.collapsed ? ' v2-toggle-pill--collapsed' : ''}`;
            pill.textContent = node.collapsed ? `+${node.totalDescendants}` : '−';
            pill.title = node.collapsed
              ? `Expand ${node.totalDescendants} subagents`
              : 'Collapse subagents';
            pill.addEventListener('click', (ev) => {
              ev.stopPropagation();
              toggleCollapse(node, { fitOnExpand: true });
            });
            el.appendChild(pill);
          }

          nodeActions.set(node.key, (ev = {}) => {
            if (ev.shiftKey || ev.altKey) {
              fitToNode(node, true);
              return;
            }
            el.classList.add('v2-node--clicked');
            setTimeout(() => el.classList.remove('v2-node--clicked'), 420);
            Promise.resolve(focusThread(node.env.environmentId, t.threadId, displayTitle)).catch(() => {});
          });
        }

        // Mouse clicks act at once. Touch taps are resolved by the gesture layer
        // below, which waits briefly so a double-tap doesn't open the thread first.
        el.addEventListener('click', (ev) => {
          if (dragMoved || isTouchClick()) return;
          nodeActions.get(node.key)?.(ev);
        });

        el.addEventListener('pointerenter', (e) => {
          if (e.pointerType === 'mouse' && !pointers.size) {
            applyHover(node);
            if (node.kind !== 'done-group') schedulePeek(el);
          }
        });
        el.addEventListener('pointerleave', () => {
          clearPeek();
          clearHover();
        });

        nodeElMap.set(node.key, el);
        nodeFrag.appendChild(el);
      }

      nodesLayer.appendChild(nodeFrag);

      if (shouldAutoFit || !hasFittedOnce) {
        requestAnimationFrame(() => fitToView(hasFittedOnce));
      } else {
        // A data refresh mid-glide must not cut the camera animation short.
        if (!tween) applyTransform(false);
        updateFocusVisuals();
      }
    }

    // Pan, pinch & tap interaction.
    // Mouse: drag to pan, native click/dblclick. Touch and pen: one finger pans,
    // two fingers pinch, and taps are classified here (tap, double-tap, two-finger tap).
    const pointers = new Map(); // pointerId -> { x, y, sx, sy, touch }
    let dragMoved = false;
    let gesture = null; // the press in progress, from first pointer down to last up
    let pendingTap = null; // a touch tap waiting to see whether a second tap follows
    let lastTouchAt = -Infinity;
    let lastDownWasTouch = false;

    const isTouchLike = (e) => e.pointerType === 'touch' || e.pointerType === 'pen';

    // A click the browser synthesized from a touch tap the gesture layer already handles.
    function isTouchClick() {
      return lastDownWasTouch && performance.now() - lastTouchAt < 900;
    }

    // What a touch tap would act on. Buttons (⋯, toggle pill, zoom) keep their native click.
    function tapTargetOf(target) {
      if (target.closest('button, a, input, textarea, select')) return null;
      const el = target.closest('.v2-node');
      if (el?.dataset.key) return { kind: 'node', key: `node:${el.dataset.key}`, nodeKey: el.dataset.key };
      return { kind: 'canvas', key: 'canvas' };
    }

    function clearPress() {
      if (gesture?.pressedEl) {
        gesture.pressedEl.classList.remove('v2-node--pressed');
        gesture.pressedEl = null;
      }
    }

    function cancelPendingTap() {
      if (!pendingTap) return;
      clearTimeout(pendingTap.timer);
      pendingTap = null;
    }

    function runSingleTap(tap) {
      if (tap.kind === 'node') nodeActions.get(tap.nodeKey)?.({});
    }

    function flushPendingTap() {
      const tap = pendingTap;
      cancelPendingTap();
      if (tap) runSingleTap(tap);
    }

    function runDoubleTap(tap) {
      if (tap.kind === 'node') {
        const node = currentLayout?.visibleNodes?.find((n) => n.key === tap.nodeKey);
        if (node) toggleFitNode(node);
      } else if (isFittedAll()) {
        zoomAround(tap.x, tap.y, DOUBLE_TAP_ZOOM, true);
      } else {
        fitToView(true);
      }
    }

    function handleTap(g, x, y, now) {
      const target = g.target;
      if (!target) {
        // A button tap: its own click handler runs; drop any earlier pending tap.
        cancelPendingTap();
        return;
      }
      const tap = { ...target, x, y, time: now, downTime: g.startTime };
      if (pendingTap && isDoubleTap(pendingTap, tap)) {
        cancelPendingTap();
        runDoubleTap(tap);
        return;
      }
      flushPendingTap();
      if (target.kind === 'canvas') {
        // A lone canvas tap does nothing, so only remember it for a possible double-tap.
        pendingTap = tap;
        tap.timer = setTimeout(() => { if (pendingTap === tap) pendingTap = null; }, DOUBLE_TAP_MS);
        return;
      }
      pendingTap = tap;
      // Scheduled from pointerup, so a delayed open still counts as user-initiated.
      tap.timer = setTimeout(() => {
        if (pendingTap !== tap) return;
        pendingTap = null;
        runSingleTap(tap);
      }, DOUBLE_TAP_MS);
    }

    // Drop every tracked pointer and any gesture in progress (cancel, blur, long-press menu).
    function resetGesture() {
      clearPress();
      pointers.clear();
      gesture = null;
      cancelPendingTap();
      root.classList.remove('v2-dragging');
    }

    const onPointerDown = (e) => {
      if (e.button !== 0 || e.target.closest('.v2-controls, .v2-crumb')) return;
      const touch = isTouchLike(e);
      lastDownWasTouch = touch;
      if (touch) {
        lastTouchAt = performance.now();
        // The first finger of a new touch: forget fingers whose pointerup was never delivered.
        if (e.isPrimary) {
          for (const [id, p] of pointers) if (p.touch) pointers.delete(id);
        }
      }
      if (!pointers.size) {
        dragMoved = false;
        clearPress();
        gesture = null;
      }
      if (!touch && e.target.closest('button')) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, touch });
      if (!gesture) {
        gesture = {
          startTime: performance.now(),
          maxPointers: 0,
          moved: false,
          cancelled: false,
          touch,
          target: touch ? tapTargetOf(e.target) : null,
          pressedEl: null,
        };
        // Hold the pending first tap while this press decides whether it's the second one.
        if (pendingTap) clearTimeout(pendingTap.timer);
        if (gesture.target?.kind === 'node') {
          gesture.pressedEl = e.target.closest('.v2-node');
          gesture.pressedEl?.classList.add('v2-node--pressed');
        }
      }
      gesture.maxPointers = Math.max(gesture.maxPointers, pointers.size);
      if (pointers.size > 1) {
        dragMoved = true;
        cancelPendingTap();
        clearPress();
      }
    };

    const onPointerMove = (e) => {
      const prev = pointers.get(e.pointerId);
      if (!prev) return;
      if (!gesture?.moved) {
        // Pan and pinch start only past the slop, measured from where each finger landed,
        // so tap jitter never nudges the camera. The first move then catches up in one step.
        const slop = prev.touch ? TOUCH_SLOP : MOUSE_SLOP;
        if (Math.hypot(e.clientX - prev.sx, e.clientY - prev.sy) <= slop) return;
        if (gesture) gesture.moved = true;
        stopTween();
        cancelPendingTap();
        clearPress();
      }
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      if (!root.classList.contains('v2-dragging')) {
        root.classList.add('v2-dragging');
        clearPeek();
        clearHover();
      }
      dragMoved = true;
      if (pointers.size === 2) {
        const other = [...pointers.values()].find(point => point !== prev);
        const distance = Math.hypot(prev.x - other.x, prev.y - other.y);
        const nextDistance = Math.hypot(e.clientX - other.x, e.clientY - other.y);
        if (distance > 0 && nextDistance > 0) {
          zoomAround((prev.x + other.x) / 2, (prev.y + other.y) / 2, nextDistance / distance);
        }
        cam.tx += dx / 2;
        cam.ty += dy / 2;
      } else if (pointers.size === 1) {
        // Also the hand-off after a pinch: the remaining finger pans from where it is now.
        cam.tx += dx;
        cam.ty += dy;
      }
      prev.x = e.clientX;
      prev.y = e.clientY;
      applyTransform(false);
    };

    const onPointerUp = (e) => {
      const p = pointers.get(e.pointerId);
      if (!p) return;
      pointers.delete(e.pointerId);
      const now = performance.now();
      if (p.touch) lastTouchAt = now;
      if (pointers.size) return;
      root.classList.remove('v2-dragging');
      clearPress();
      const g = gesture;
      gesture = null;
      if (!g?.touch) {
        cancelPendingTap();
        return;
      }
      const kind = classifyGesture(g, now);
      if (kind === 'two-finger-tap') {
        cancelPendingTap();
        fitToView(true);
      } else if (kind === 'tap') {
        handleTap(g, e.clientX, e.clientY, now);
      } else {
        // A hold, pan or pinch: it was not the second tap.
        cancelPendingTap();
      }
    };

    const onPointerCancel = (e) => {
      const p = pointers.get(e.pointerId);
      if (!p) return;
      pointers.delete(e.pointerId);
      if (gesture) gesture.cancelled = true;
      cancelPendingTap();
      if (!pointers.size) resetGesture();
    };

    // Shell opened the thread sheet from a long-press: stop panning under it.
    const onThreadLongPress = () => resetGesture();
    const onWindowBlur = () => resetGesture();

    // A pinch or pan can finish over a card or its controls and synthesize a click.
    root.addEventListener('click', (e) => {
      if (dragMoved && e.detail && !e.target.closest('.v2-controls, .v2-crumb')) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);

    const onWheel = (e) => {
      e.preventDefault();
      clearPeek();
      stopTween();
      // Pinch-to-zoom (ctrlKey on trackpad) or wheel zoom around cursor
      const sensitivity = e.ctrlKey ? 0.01 : 0.0024;
      const clampedDelta = Math.max(-160, Math.min(160, e.deltaY));
      const factor = Math.exp(-clampedDelta * sensitivity);
      zoomAround(e.clientX, e.clientY, factor, false);
    };

    // Mouse double-click on empty canvas fits everything. Touch double-taps are
    // handled above, so a browser-synthesized dblclick from touch is ignored.
    const onDblClick = (e) => {
      if (isTouchClick()) return;
      if (e.target.closest('.v2-node') || e.target.closest('.v2-controls') || e.target.closest('.v2-crumb')) return;
      fitToView(true);
    };

    const onKeyDown = (e) => {
      if (document.activeElement && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '0') {
        fitToView(true);
      } else if (e.key === 'Escape' && focusedNodeKey) {
        const cur = currentLayout?.visibleNodes?.find((n) => n.key === focusedNodeKey);
        if (cur?.parent) fitToNode(cur.parent, true);
        else fitToView(true);
      }
    };

    const onControlClick = (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const rect = root.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const act = btn.dataset.act;
      if (act === 'zoom-in') zoomAround(cx, cy, 1.25, true);
      else if (act === 'zoom-out') zoomAround(cx, cy, 0.8, true);
      else if (act === 'fit') fitToView(true);
    };

    root.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('keydown', onKeyDown);
    root.addEventListener('wheel', onWheel, { passive: false });
    root.addEventListener('dblclick', onDblClick);
    container.addEventListener('t3:thread-longpress', onThreadLongPress);
    controls.addEventListener('click', onControlClick);

    let resizeObserver = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (!hasFittedOnce && currentLayout?.visibleNodes?.length) {
          fitToView(false);
        }
      });
      resizeObserver.observe(root);
    }

    // Initial render
    paint(cam);
    render(true);

    return {
      update(nextData) {
        const nextSig = filterSignature(nextData);
        const filterOrSearchChanged = nextSig !== lastFilterSig;
        currentData = nextData;
        lastFilterSig = nextSig;
        if (filterOrSearchChanged) focusedNodeKey = null;
        render(filterOrSearchChanged || !hasFittedOnce);
      },

      zoomToThread(envId, threadId) {
        const target = currentLayout?.visibleNodes?.find(
          (n) => n.kind === 'thread' && n.thread.threadId === threadId && (!envId || n.env.environmentId === envId)
        );
        if (target) fitToNode(target, true);
      },

      unmount() {
        clearPeek();
        stopTween({ adopt: false });
        resetGesture();
        root.removeEventListener('pointerdown', onPointerDown);
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        window.removeEventListener('blur', onWindowBlur);
        window.removeEventListener('keydown', onKeyDown);
        root.removeEventListener('wheel', onWheel);
        root.removeEventListener('dblclick', onDblClick);
        container.removeEventListener('t3:thread-longpress', onThreadLongPress);
        controls.removeEventListener('click', onControlClick);
        if (resizeObserver) resizeObserver.disconnect();
        root.remove();
      },
    };
  },
};
