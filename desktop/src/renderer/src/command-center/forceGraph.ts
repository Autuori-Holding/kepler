// The force layout of a note graph and the maths of looking at it. No DOM here.
// Ported from the owner's own knowledge graph, with vaults in place of note kinds.

export type GraphNode = {
  id: string;
  label: string;
  /** What colors it: the vault it lives in, or `missing` for a link to a note not written yet. */
  kind: string;
  degree: number;
};

export type GraphLink = { source: number; target: number; viaTag: boolean };

export type GraphData = {
  nodes: GraphNode[];
  links: GraphLink[];
  /** Neighbour indices per node, both directions. */
  adjacency: number[][];
};

export function withAdjacency(nodes: GraphNode[], links: GraphLink[]): GraphData {
  const adjacency: number[][] = nodes.map(() => []);
  for (const node of nodes) node.degree = 0;
  for (const link of links) {
    adjacency[link.source]?.push(link.target);
    adjacency[link.target]?.push(link.source);
  }
  nodes.forEach((node, i) => {
    node.degree = adjacency[i]?.length ?? 0;
  });
  return { nodes, links, adjacency };
}

export function neighbourhood(graph: GraphData, index: number): Set<number> {
  const out = new Set<number>([index]);
  for (const n of graph.adjacency[index] ?? []) out.add(n);
  return out;
}

/** Node indices by links, most connected first. */
export function rankByDegree(graph: GraphData): number[] {
  return graph.nodes.map((_, i) => i).sort((a, b) => (graph.nodes[b]?.degree ?? 0) - (graph.nodes[a]?.degree ?? 0) || a - b);
}

/** World radius: notes grow with the square root of their links, tags stay small. */
export function nodeRadius(kind: string, degree: number): number {
  if (kind === "missing") return Math.min(7, 2.6 + 0.8 * Math.sqrt(degree));
  return Math.min(18, 4.5 + 2 * Math.sqrt(degree));
}

// Force simulation. Same shape as the classic velocity Verlet layouts: forces add to the velocity,
// the velocity decays, alpha cools to zero so the layout stops by itself.

const ALPHA_DECAY = 1 - Math.pow(0.001, 1 / 260);
export const ALPHA_MIN = 0.002;
const VELOCITY_KEEP = 0.6;
const THETA2 = 0.81;
const CHARGE = 42;
const GRAVITY = 0.06;
const LINK_DISTANCE = 34;
const TAG_LINK_DISTANCE = 26;
const MAX_DEPTH = 32;

type Tree = {
  cap: number;
  count: number;
  ox: Float64Array;
  oy: Float64Array;
  size: Float64Array;
  q: Float64Array;
  cx: Float64Array;
  cy: Float64Array;
  head: Int32Array;
  internal: Uint8Array;
  child: Int32Array;
  next: Int32Array;
  stack: Int32Array;
};

export type Simulation = {
  n: number;
  x: Float64Array;
  y: Float64Array;
  vx: Float64Array;
  vy: Float64Array;
  /** Pinned position while a node is dragged; NaN when free. */
  fx: Float64Array;
  fy: Float64Array;
  radius: Float64Array;
  charge: Float64Array;
  linkSource: Int32Array;
  linkTarget: Int32Array;
  linkDistance: Float64Array;
  linkStrength: Float64Array;
  linkBias: Float64Array;
  alpha: number;
  alphaTarget: number;
  tree: Tree;
};

function makeTree(points: number, cap: number): Tree {
  return {
    cap,
    count: 0,
    ox: new Float64Array(cap),
    oy: new Float64Array(cap),
    size: new Float64Array(cap),
    q: new Float64Array(cap),
    cx: new Float64Array(cap),
    cy: new Float64Array(cap),
    head: new Int32Array(cap),
    internal: new Uint8Array(cap),
    child: new Int32Array(cap * 4),
    next: new Int32Array(Math.max(1, points)),
    stack: new Int32Array(cap * 4 + 8),
  };
}

function growTree(tree: Tree): void {
  const cap = tree.cap * 2;
  const copy = <T extends Float64Array | Int32Array | Uint8Array>(from: T, make: (n: number) => T, size: number): T => {
    const to = make(size);
    to.set(from);
    return to;
  };
  tree.ox = copy(tree.ox, (n) => new Float64Array(n), cap);
  tree.oy = copy(tree.oy, (n) => new Float64Array(n), cap);
  tree.size = copy(tree.size, (n) => new Float64Array(n), cap);
  tree.q = copy(tree.q, (n) => new Float64Array(n), cap);
  tree.cx = copy(tree.cx, (n) => new Float64Array(n), cap);
  tree.cy = copy(tree.cy, (n) => new Float64Array(n), cap);
  tree.head = copy(tree.head, (n) => new Int32Array(n), cap);
  tree.internal = copy(tree.internal, (n) => new Uint8Array(n), cap);
  tree.child = copy(tree.child, (n) => new Int32Array(n), cap * 4);
  tree.stack = new Int32Array(cap * 4 + 8);
  tree.cap = cap;
}

function newCell(tree: Tree, parent: number, quadrant: number): number {
  if (tree.count >= tree.cap) growTree(tree);
  const cell = tree.count++;
  const half = tree.size[parent] / 2;
  tree.ox[cell] = tree.ox[parent] + (quadrant & 1 ? half : 0);
  tree.oy[cell] = tree.oy[parent] + (quadrant & 2 ? half : 0);
  tree.size[cell] = half;
  tree.head[cell] = -1;
  tree.internal[cell] = 0;
  tree.child.fill(-1, cell * 4, cell * 4 + 4);
  tree.child[parent * 4 + quadrant] = cell;
  return cell;
}

function quadrantOf(tree: Tree, cell: number, px: number, py: number): number {
  const half = tree.size[cell] / 2;
  return (px >= tree.ox[cell] + half ? 1 : 0) | (py >= tree.oy[cell] + half ? 2 : 0);
}

function insertPoint(tree: Tree, sim: Simulation, i: number): void {
  const { x, y } = sim;
  let cell = 0;
  let depth = 0;
  for (;;) {
    if (tree.internal[cell] === 0) {
      const head = tree.head[cell];
      if (head === -1) {
        tree.head[cell] = i;
        tree.next[i] = -1;
        return;
      }
      // Same spot or too deep: points share the leaf as a list instead of splitting forever.
      if (depth >= MAX_DEPTH || (x[head] === x[i] && y[head] === y[i])) {
        tree.next[i] = head;
        tree.head[cell] = i;
        return;
      }
      tree.internal[cell] = 1;
      tree.head[cell] = -1;
      const moved = newCell(tree, cell, quadrantOf(tree, cell, x[head], y[head]));
      tree.head[moved] = head;
    }
    const quadrant = quadrantOf(tree, cell, x[i], y[i]);
    const next = tree.child[cell * 4 + quadrant];
    if (next === -1) {
      const leaf = newCell(tree, cell, quadrant);
      tree.head[leaf] = i;
      tree.next[i] = -1;
      return;
    }
    cell = next;
    depth += 1;
  }
}

function buildTree(sim: Simulation): void {
  const { tree, x, y, n } = sim;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    minX = Math.min(minX, x[i]);
    minY = Math.min(minY, y[i]);
    maxX = Math.max(maxX, x[i]);
    maxY = Math.max(maxY, y[i]);
  }
  tree.count = 1;
  tree.ox[0] = minX;
  tree.oy[0] = minY;
  tree.size[0] = Math.max(maxX - minX, maxY - minY) + 1;
  tree.head[0] = -1;
  tree.internal[0] = 0;
  tree.child.fill(-1, 0, 4);
  for (let i = 0; i < n; i++) insertPoint(tree, sim, i);
  // Children always get a higher index than their parent, so one backward pass sums bottom-up.
  for (let cell = tree.count - 1; cell >= 0; cell--) {
    let q = 0;
    let sx = 0;
    let sy = 0;
    if (tree.internal[cell] === 1) {
      for (let k = 0; k < 4; k++) {
        const c = tree.child[cell * 4 + k];
        if (c === -1) continue;
        const cq = tree.q[c];
        q += cq;
        sx += tree.cx[c] * cq;
        sy += tree.cy[c] * cq;
      }
    } else {
      for (let p = tree.head[cell]; p !== -1; p = tree.next[p]) {
        const c = sim.charge[p];
        q += c;
        sx += x[p] * c;
        sy += y[p] * c;
      }
    }
    tree.q[cell] = q;
    tree.cx[cell] = q > 0 ? sx / q : 0;
    tree.cy[cell] = q > 0 ? sy / q : 0;
  }
}

// Barnes-Hut: a far cell acts as one body at its centre of charge, so a tick costs O(n log n).
function applyCharge(sim: Simulation): void {
  buildTree(sim);
  const { tree, x, y, vx, vy, n, alpha } = sim;
  const stack = tree.stack;
  for (let i = 0; i < n; i++) {
    const xi = x[i];
    const yi = y[i];
    let ax = 0;
    let ay = 0;
    let top = 0;
    stack[top++] = 0;
    while (top > 0) {
      const cell = stack[--top];
      const q = tree.q[cell];
      if (q === 0) continue;
      if (tree.internal[cell] === 1) {
        const dx = tree.cx[cell] - xi;
        const dy = tree.cy[cell] - yi;
        const d2 = dx * dx + dy * dy;
        const s = tree.size[cell];
        if (s * s < THETA2 * d2) {
          const w = (q * alpha) / d2;
          ax -= dx * w;
          ay -= dy * w;
          continue;
        }
        if (top + 4 > stack.length) continue;
        for (let k = 0; k < 4; k++) {
          const c = tree.child[cell * 4 + k];
          if (c !== -1) stack[top++] = c;
        }
        continue;
      }
      for (let p = tree.head[cell]; p !== -1; p = tree.next[p]) {
        if (p === i) continue;
        let dx = x[p] - xi;
        let dy = y[p] - yi;
        // Two nodes on the same spot get pushed apart along a fixed direction picked from their indices.
        if (dx === 0 && dy === 0) {
          dx = ((p * 7919 + i * 104729) % 17) / 17 - 0.5 || 0.1;
          dy = ((p * 104729 + i * 7919) % 13) / 13 - 0.5 || 0.1;
        }
        const d2 = Math.max(1, dx * dx + dy * dy);
        const w = (sim.charge[p] * alpha) / d2;
        ax -= dx * w;
        ay -= dy * w;
      }
    }
    vx[i] = vx[i] + ax;
    vy[i] = vy[i] + ay;
  }
}

function applyLinks(sim: Simulation): void {
  const { x, y, vx, vy, alpha, linkSource, linkTarget, linkDistance, linkStrength, linkBias } = sim;
  for (let l = 0; l < linkSource.length; l++) {
    const s = linkSource[l];
    const t = linkTarget[l];
    let dx = x[t] + vx[t] - x[s] - vx[s];
    let dy = y[t] + vy[t] - y[s] - vy[s];
    let d = Math.sqrt(dx * dx + dy * dy);
    if (d === 0) {
      dx = 0.01;
      dy = 0.01;
      d = Math.SQRT2 * 0.01;
    }
    const f = ((d - linkDistance[l]) / d) * alpha * linkStrength[l];
    dx *= f;
    dy *= f;
    const b = linkBias[l];
    vx[t] = vx[t] - dx * b;
    vy[t] = vy[t] - dy * b;
    vx[s] = vx[s] + dx * (1 - b);
    vy[s] = vy[s] + dy * (1 - b);
  }
}

/** Phyllotaxis spiral: an even, deterministic start where the most connected sit at the centre. */
function spiral(rank: number): [number, number] {
  const r = 9 * Math.sqrt(0.5 + rank);
  const a = rank * Math.PI * (3 - Math.sqrt(5));
  return [r * Math.cos(a), r * Math.sin(a)];
}

export type Positions = ReadonlyMap<string, { x: number; y: number }>;

/** A simulation for the graph; nodes already on screen keep their place (`previous`). */
export function createSimulation(graph: GraphData, previous?: Positions): Simulation {
  const n = graph.nodes.length;
  const m = graph.links.length;
  const sim: Simulation = {
    n,
    x: new Float64Array(n),
    y: new Float64Array(n),
    vx: new Float64Array(n),
    vy: new Float64Array(n),
    fx: new Float64Array(n).fill(Number.NaN),
    fy: new Float64Array(n).fill(Number.NaN),
    radius: new Float64Array(n),
    charge: new Float64Array(n),
    linkSource: new Int32Array(m),
    linkTarget: new Int32Array(m),
    linkDistance: new Float64Array(m),
    linkStrength: new Float64Array(m),
    linkBias: new Float64Array(m),
    alpha: 1,
    alphaTarget: 0,
    tree: makeTree(n, Math.max(16, n * 4)),
  };

  const placed = new Uint8Array(n);
  graph.nodes.forEach((node, i) => {
    sim.radius[i] = nodeRadius(node.kind, node.degree);
    sim.charge[i] = CHARGE * (node.kind === "missing" ? 0.6 : 1 + 0.25 * Math.sqrt(node.degree));
    const old = previous?.get(node.id);
    if (old) {
      sim.x[i] = old.x;
      sim.y[i] = old.y;
      placed[i] = 1;
    }
  });
  rankByDegree(graph).forEach((i, rank) => {
    if (placed[i]) return;
    // A new node next to a neighbour already on screen appears where it belongs.
    const anchor = (graph.adjacency[i] ?? []).find((nb) => placed[nb] === 1);
    const [sx, sy] = spiral(rank);
    if (anchor !== undefined) {
      sim.x[i] = sim.x[anchor] + sx * 0.15;
      sim.y[i] = sim.y[anchor] + sy * 0.15;
    } else {
      sim.x[i] = sx;
      sim.y[i] = sy;
    }
  });

  graph.links.forEach((link, l) => {
    const ds = graph.nodes[link.source]?.degree ?? 1;
    const dt = graph.nodes[link.target]?.degree ?? 1;
    sim.linkSource[l] = link.source;
    sim.linkTarget[l] = link.target;
    sim.linkDistance[l] = link.viaTag ? TAG_LINK_DISTANCE : LINK_DISTANCE;
    // A hub's springs are weaker each, so a node with fifty links is not crushed by them.
    sim.linkStrength[l] = 1 / Math.max(1, Math.min(ds, dt));
    sim.linkBias[l] = ds / Math.max(1, ds + dt);
  });
  if (previous && previous.size > 0) sim.alpha = 0.5;
  return sim;
}

export function tick(sim: Simulation): void {
  sim.alpha += (sim.alphaTarget - sim.alpha) * ALPHA_DECAY;
  const { n, x, y, vx, vy, fx, fy, alpha } = sim;
  applyLinks(sim);
  if (n > 1) applyCharge(sim);
  for (let i = 0; i < n; i++) {
    vx[i] = vx[i] - x[i] * GRAVITY * alpha;
    vy[i] = vy[i] - y[i] * GRAVITY * alpha;
  }
  for (let i = 0; i < n; i++) {
    if (!Number.isNaN(fx[i])) {
      x[i] = fx[i];
      y[i] = fy[i];
      vx[i] = 0;
      vy[i] = 0;
      continue;
    }
    vx[i] = vx[i] * VELOCITY_KEEP;
    vy[i] = vy[i] * VELOCITY_KEEP;
    x[i] = x[i] + vx[i];
    y[i] = y[i] + vy[i];
  }
}

export const isSettled = (sim: Simulation) => sim.alphaTarget === 0 && sim.alpha < ALPHA_MIN;

/** Run the layout to rest at once: used when motion is reduced and in tests. */
export function settle(sim: Simulation, maxTicks = 400): number {
  let ticks = 0;
  while (!isSettled(sim) && ticks < maxTicks) {
    tick(sim);
    ticks += 1;
  }
  return ticks;
}

export function reheat(sim: Simulation, alpha: number): void {
  sim.alpha = Math.max(sim.alpha, alpha);
}

export function positionsOf(graph: GraphData, sim: Simulation): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  graph.nodes.forEach((node, i) => {
    if (i < sim.n) out.set(node.id, { x: sim.x[i], y: sim.y[i] });
  });
  return out;
}

/** Nearest node whose disc, widened by `slop` world units, contains the point; -1 when none. */
export function nodeAt(sim: Simulation, wx: number, wy: number, slop: number, skip?: (i: number) => boolean): number {
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < sim.n; i++) {
    if (skip?.(i)) continue;
    const dx = sim.x[i] - wx;
    const dy = sim.y[i] - wy;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d <= sim.radius[i] + slop && d < bestD) {
      best = i;
      bestD = d;
    }
  }
  return best;
}

// View: screen = world * k + (x, y), in CSS pixels.
export type View = { k: number; x: number; y: number };

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 8;

export const clampZoom = (k: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));

export const toWorld = (view: View, sx: number, sy: number): [number, number] => [(sx - view.x) / view.k, (sy - view.y) / view.k];

/** Zoom by `factor` keeping the screen point (sx, sy) still. */
export function zoomAt(view: View, sx: number, sy: number, factor: number): View {
  const k = clampZoom(view.k * factor);
  const [wx, wy] = toWorld(view, sx, sy);
  return { k, x: sx - wx * k, y: sy - wy * k };
}

/** The view that shows every node (or the given ones) inside the box, with `pad` pixels free. */
export function fitView(sim: Simulation, width: number, height: number, pad: number, only?: ReadonlySet<number>, maxZoom = 2): View {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < sim.n; i++) {
    if (only && !only.has(i)) continue;
    const r = sim.radius[i];
    minX = Math.min(minX, sim.x[i] - r);
    minY = Math.min(minY, sim.y[i] - r);
    maxX = Math.max(maxX, sim.x[i] + r);
    maxY = Math.max(maxY, sim.y[i] + r);
  }
  if (!Number.isFinite(minX)) return { k: 1, x: width / 2, y: height / 2 };
  const w = Math.max(1, maxX - minX);
  const h = Math.max(1, maxY - minY);
  const k = clampZoom(Math.min(maxZoom, (width - 2 * pad) / w, (height - 2 * pad) / h));
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  return { k, x: width / 2 - cx * k, y: height / 2 - cy * k };
}

/** A step from view `a` to `b`: the world point under the screen centre (cx, cy) moves straight. */
export function lerpView(a: View, b: View, t: number, cx: number, cy: number): View {
  // Interpolating the scale in log space keeps a zoom from rushing at one end.
  const k = Math.exp(Math.log(a.k) + (Math.log(b.k) - Math.log(a.k)) * t);
  const [ax, ay] = toWorld(a, cx, cy);
  const [bx, by] = toWorld(b, cx, cy);
  const wx = ax + (bx - ax) * t;
  const wy = ay + (by - ay) * t;
  return { k, x: cx - wx * k, y: cy - wy * k };
}

/** Label opacity from the node's size on screen: big notes show their name first, as you zoom in. */
export function labelAlpha(radius: number, k: number): number {
  const onScreen = radius * k;
  // Names of the bigger notes read at the first glance, the small ones as you zoom in.
  return Math.max(0, Math.min(1, (onScreen - 6.5) / 3));
}
