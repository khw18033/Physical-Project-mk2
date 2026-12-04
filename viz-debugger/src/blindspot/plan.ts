/**
 * src/blindspot/plan.ts (261203 신설 — 사각지대 탐지 · 계획서 §4)
 *
 * **순수 함수만.** 디지털 트윈의 `coverage` 격자 하나로 사각지대를 묶고, 관측 지점을 고르고, 경로를 낸다.
 * 화면 · 실물을 모른다 — 검사(`verify:blind-plan`)가 그대로 부른다.
 *
 * 칸 (계획서 §1-2 · §4-1)
 *   바닥        known                                   비용 1
 *   알 수 없음  room 이고 known · occupied 둘 다 아님     비용 3 (되도록 피하되 막지는 않음)
 *   막힘        occupied · 방 밖 · 부풀린 칸 · 일시 막힘   못 감
 * 사각지대 = room & ((!known & !occupied) | (known & counts == 0))  — data_stream `coverage.compute` 의 blind 와 같은 식
 */

import { dist, yawTo, type P2 } from './frame.ts';
import type { TwinCoverageMsg } from './twinTypes.ts';

/** Go1 반폭 0.2 m + 여유. 막힘에서 이만큼 안은 못 간다. */
export const ROBOT_R = 0.35;
/** 이보다 작은 사각지대 묶음은 잡음으로 본다(칸 수). */
export const MIN_CLUSTER_CELLS = 2;
/** 관측 지점: 묶음 가장자리에서 이만큼 떨어진 바닥 칸. */
export const VIEW_MIN_M = 0.6;
export const VIEW_MAX_M = 1.5;
/** 관측 지점에서 묶음 칸이 이 비율 넘게 보여야 쓴다. */
export const VIEW_MIN_VISIBLE = 0.5;
const UNKNOWN_COST = 3;
/** 느슨한 지도에서 occupied 칸 비용 — 빈 바닥이 있으면 그쪽으로 돌고, 없을 때만 지난다. */
export const SOFT_OCC_COST = 4;
/** 로봇이 선 자리에서 이 안의 칸은 막힘(부풀림 · 일시 막힘)을 풀어 출발할 수 있게 한다. */
export const START_CLEAR_M = 0.3;
const LOS_STEP_M = 0.05;

export type Disc = { x: number; y: number; r: number };

export type Grid = {
  x0: number; y0: number; nx: number; ny: number; cell: number;
  known: Uint8Array;
  occupied: Uint8Array;
  room: Uint8Array;
  blind: Uint8Array;
  /** 0 = 갈 수 있음 · 1 = 못 감(막힘 · 부풀림 · 일시 막힘). */
  block: Uint8Array;
  /**
   * 느슨한 지도(「지도 장애물 덜 믿기」 스위치, 261204). 트윈의 occupied 칸을 못 가는 칸이 아니라 비싼 칸으로 보고,
   * 시선도 막지 않으며, 관측 지점으로도 쓴다. 360 깊이 지도는 멀수록 바닥이 떠 보여 빈 바닥이 occupied 로 잡히기 때문이다
   * (실측 261204: 방 안 896칸 중 478칸). 진짜 장애물은 로봇 앞 카메라 정지(blockage.ts)가 막는다.
   */
  soft: boolean;
};

export type Cluster = {
  id: string;
  cells: readonly number[];
  center: P2;
  areaM2: number;
  /** 바닥을 본 적 없는 칸이 더 많으면 unseen(들어가지 않고 바라만 본다), 아니면 unwatched. */
  kind: 'unseen' | 'unwatched';
};

export type Viewpoint = { at: P2; faceYawDeg: number; visible: number; costM: number };

export const cellCenter = (g: Pick<Grid, 'x0' | 'y0' | 'nx' | 'cell'>, i: number): P2 => ({
  x: g.x0 + ((i % g.nx) + 0.5) * g.cell,
  y: g.y0 + (Math.floor(i / g.nx) + 0.5) * g.cell,
});

export function cellOf(g: Pick<Grid, 'x0' | 'y0' | 'nx' | 'ny' | 'cell'>, p: P2): number | null {
  const ix = Math.floor((p.x - g.x0) / g.cell);
  const iy = Math.floor((p.y - g.y0) / g.cell);
  if (ix < 0 || iy < 0 || ix >= g.nx || iy >= g.ny) return null;
  return iy * g.nx + ix;
}

/** coverage → 격자. 일시 막힘 원(`discs`)은 부풀림과 같이 막는다. */
export function gridOf(cov: TwinCoverageMsg, discs: readonly Disc[] = [], robotR = ROBOT_R, soft = false): Grid {
  const n = cov.nx * cov.ny;
  const known = Uint8Array.from(cov.known, (v) => (v ? 1 : 0));
  const occupied = Uint8Array.from(cov.occupied ?? new Array(n).fill(0), (v) => (v ? 1 : 0));
  // 방 안 칸이 없으면(옛 러너) 상자 전체를 방으로 본다 — 지어 채우는 것이 아니라 「모름」을 넓게 두는 것이다.
  const room = Uint8Array.from(cov.room ?? new Array(n).fill(1), (v) => (v ? 1 : 0));
  const blind = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    if (!room[i]) continue;
    if ((!known[i] && !occupied[i]) || (known[i] && (cov.counts[i] ?? 0) === 0)) blind[i] = 1;
  }
  const g: Grid = { x0: cov.x0, y0: cov.y0, nx: cov.nx, ny: cov.ny, cell: cov.cell_m, known, occupied, room, blind, block: new Uint8Array(n), soft };
  g.block = blockMask(g, discs, robotR);
  return g;
}

/** 못 가는 칸. 막힘(occupied · 방 밖)에서 robotR 안 + 일시 막힘 원 안. */
export function blockMask(g: Omit<Grid, 'block'>, discs: readonly Disc[], robotR = ROBOT_R): Uint8Array {
  const n = g.nx * g.ny;
  const hard = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if ((!g.soft && g.occupied[i]) || !g.room[i]) hard[i] = 1;
  const block = new Uint8Array(n);
  const reach = Math.ceil(robotR / g.cell);
  for (let i = 0; i < n; i += 1) {
    if (!hard[i]) continue;
    const ix = i % g.nx;
    const iy = Math.floor(i / g.nx);
    for (let dy = -reach; dy <= reach; dy += 1) {
      for (let dx = -reach; dx <= reach; dx += 1) {
        const jx = ix + dx;
        const jy = iy + dy;
        if (jx < 0 || jy < 0 || jx >= g.nx || jy >= g.ny) continue;
        // 칸 가운데끼리 거리 − 반 칸(막힘 칸의 가장자리까지)
        if (Math.hypot(dx, dy) * g.cell - g.cell / 2 <= robotR) block[jy * g.nx + jx] = 1;
      }
    }
  }
  for (const d of discs) {
    for (let i = 0; i < n; i += 1) {
      const c = cellCenter(g, i);
      if (Math.hypot(c.x - d.x, c.y - d.y) <= d.r + robotR * 0.5) block[i] = 1;
    }
  }
  return block;
}

/** 사각지대 칸을 4-이웃으로 묶는다. 작은 묶음은 버린다. 큰 것부터. */
export function clustersOf(g: Grid): Cluster[] {
  const seen = new Uint8Array(g.nx * g.ny);
  const out: Cluster[] = [];
  for (let start = 0; start < seen.length; start += 1) {
    if (!g.blind[start] || seen[start]) continue;
    const cells: number[] = [];
    const stack = [start];
    seen[start] = 1;
    while (stack.length > 0) {
      const i = stack.pop() as number;
      cells.push(i);
      const ix = i % g.nx;
      const iy = Math.floor(i / g.nx);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const jx = ix + dx;
        const jy = iy + dy;
        if (jx < 0 || jy < 0 || jx >= g.nx || jy >= g.ny) continue;
        const j = jy * g.nx + jx;
        if (g.blind[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
      }
    }
    if (cells.length < MIN_CLUSTER_CELLS) continue;
    let sx = 0;
    let sy = 0;
    let unseen = 0;
    for (const i of cells) { const c = cellCenter(g, i); sx += c.x; sy += c.y; if (!g.known[i]) unseen += 1; }
    out.push({
      id: '', cells, center: { x: sx / cells.length, y: sy / cells.length },
      areaM2: Number((cells.length * g.cell * g.cell).toFixed(3)), kind: unseen * 2 > cells.length ? 'unseen' : 'unwatched',
    });
  }
  out.sort((a, b) => b.cells.length - a.cells.length);
  // 이름은 큰 것부터 A, B, C … — 노드와 미니맵이 같은 이름을 쓴다.
  return out.map((c, k) => ({ ...c, id: k < 26 ? String.fromCharCode(65 + k) : `Z${k}` }));
}

/** a → b 선분이 occupied(벽 · 가구) 칸을 지나나. 끝 칸(바라보는 칸)과 a 가 선 칸은 보지 않는다. */
export function sightBlocked(g: Grid, a: P2, b: P2): boolean {
  const L = dist(a, b);
  const steps = Math.max(1, Math.ceil(L / LOS_STEP_M));
  const from = cellOf(g, a);
  const to = cellOf(g, b);
  for (let k = 1; k < steps; k += 1) {
    const p = { x: a.x + ((b.x - a.x) * k) / steps, y: a.y + ((b.y - a.y) * k) / steps };
    const i = cellOf(g, p);
    if (i === null) return true;
    if (i === from || i === to) continue;
    if ((!g.soft && g.occupied[i]) || !g.room[i]) return true;
  }
  return false;
}

/** a → b 선분이 갈 수 있는 칸만 지나나(끈 당기기). */
function passable(g: Grid, a: P2, b: P2): boolean {
  const L = dist(a, b);
  const steps = Math.max(1, Math.ceil(L / LOS_STEP_M));
  for (let k = 0; k <= steps; k += 1) {
    const p = { x: a.x + ((b.x - a.x) * k) / steps, y: a.y + ((b.y - a.y) * k) / steps };
    const i = cellOf(g, p);
    if (i === null || g.block[i]) return false;
  }
  return true;
}

const costOf = (g: Grid, i: number): number => (g.known[i] ? 1 : g.soft && g.occupied[i] ? SOFT_OCC_COST : UNKNOWN_COST);

/**
 * 한 출발점에서 모든 칸까지 최소 비용(Dijkstra, 8-이웃, 대각선은 양옆이 다 열렸을 때만). 비용 단위는 m × 칸 비용.
 * 출발 칸이 막힘이면(벽 가까이 서 있다) 그 칸만 열어 둔다 — 로봇은 이미 거기 있다.
 */
export function costField(g: Grid, start: P2): { cost: Float64Array; prev: Int32Array; start: number | null } {
  const n = g.nx * g.ny;
  const cost = new Float64Array(n).fill(Infinity);
  const prev = new Int32Array(n).fill(-1);
  const s = cellOf(g, start);
  if (s === null) return { cost, prev, start: null };
  cost[s] = 0;
  // 작은 이진 힙
  const heap: number[] = [s];
  const push = (i: number) => {
    heap.push(i);
    let k = heap.length - 1;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (cost[heap[p]] <= cost[heap[k]]) break;
      [heap[p], heap[k]] = [heap[k], heap[p]];
      k = p;
    }
  };
  const pop = (): number => {
    const top = heap[0];
    const last = heap.pop() as number;
    if (heap.length > 0) {
      heap[0] = last;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1;
        const r = l + 1;
        let m = k;
        if (l < heap.length && cost[heap[l]] < cost[heap[m]]) m = l;
        if (r < heap.length && cost[heap[r]] < cost[heap[m]]) m = r;
        if (m === k) break;
        [heap[m], heap[k]] = [heap[k], heap[m]];
        k = m;
      }
    }
    return top;
  };
  const done = new Uint8Array(n);
  while (heap.length > 0) {
    const i = pop();
    if (done[i]) continue;
    done[i] = 1;
    const ix = i % g.nx;
    const iy = Math.floor(i / g.nx);
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        if (dx === 0 && dy === 0) continue;
        const jx = ix + dx;
        const jy = iy + dy;
        if (jx < 0 || jy < 0 || jx >= g.nx || jy >= g.ny) continue;
        const j = jy * g.nx + jx;
        if (g.block[j]) continue;
        if (dx !== 0 && dy !== 0 && (g.block[iy * g.nx + jx] || g.block[jy * g.nx + ix])) continue;   // 모서리 질러가기 금지
        const step = (dx !== 0 && dy !== 0 ? Math.SQRT2 : 1) * g.cell * (costOf(g, i) + costOf(g, j)) / 2;
        if (cost[i] + step < cost[j]) { cost[j] = cost[i] + step; prev[j] = i; push(j); }
      }
    }
  }
  return { cost, prev, start: s };
}

/** 묶음마다 가장 좋은 관측 지점. 갈 수 없거나 잘 안 보이면 null. */
export function viewpointFor(g: Grid, c: Cluster, field: { cost: Float64Array }): Viewpoint | null {
  const inCluster = new Set(c.cells);
  // 보는 표본 — 칸이 많으면 고르게 솎는다.
  const sample = c.cells.filter((_, k) => k % Math.max(1, Math.floor(c.cells.length / 24)) === 0).map((i) => cellCenter(g, i));
  let best: Viewpoint | null = null;
  let bestScore = -Infinity;
  for (let i = 0; i < g.nx * g.ny; i += 1) {
    if (g.block[i] || !Number.isFinite(field.cost[i])) continue;
    // unseen 묶음 안으로는 들어가지 않는다(바닥을 모른다). unwatched 묶음은 바닥이 보였던 칸이라 들어가도 된다.
    if (inCluster.has(i) && c.kind === 'unseen') continue;
    // 바닥을 본 칸에만 선다. 느슨한 지도면 occupied 칸(떠 보이는 바닥일 수 있다)에도 선다.
    if (!g.known[i] && !inCluster.has(i) && !(g.soft && g.occupied[i])) continue;
    const at = cellCenter(g, i);
    let near = Infinity;
    for (const j of c.cells) near = Math.min(near, dist(at, cellCenter(g, j)));
    const min = c.kind === 'unwatched' ? 0 : VIEW_MIN_M;
    if (near < min || near > VIEW_MAX_M) continue;
    let seen = 0;
    for (const p of sample) if (!sightBlocked(g, at, p)) seen += 1;
    const visible = seen / sample.length;
    if (visible < VIEW_MIN_VISIBLE) continue;
    const score = visible * 3 - field.cost[i] * 0.4 - Math.abs(near - 1.0) * 0.5;
    if (score > bestScore) {
      bestScore = score;
      best = { at, faceYawDeg: Number(yawTo(at, c.center).toFixed(1)), visible: Number(visible.toFixed(2)), costM: Number(field.cost[i].toFixed(2)) };
    }
  }
  return best;
}

/** 칸 경로 → 꺾은선. 출발은 로봇 실제 위치, 끝은 관측 지점. 시야가 트인 점끼리 건너뛴다(끈 당기기). */
export function pathTo(g: Grid, field: { prev: Int32Array; start: number | null }, from: P2, goal: number): P2[] | null {
  const cells: number[] = [];
  let k = goal;
  for (let guard = 0; k !== -1 && guard < g.nx * g.ny; guard += 1) {
    cells.push(k);
    if (k === field.start) break;
    k = field.prev[k];
  }
  if (cells[cells.length - 1] !== field.start) return null;
  cells.reverse();
  const raw = [from, ...cells.slice(1).map((i) => cellCenter(g, i))];
  const out: P2[] = [raw[0]];
  let at = 0;
  while (at < raw.length - 1) {
    let far = at + 1;
    for (let j = raw.length - 1; j > at + 1; j -= 1) if (passable(g, raw[at], raw[j])) { far = j; break; }
    out.push(raw[far]);
    at = far;
  }
  return out.map((p) => ({ x: Number(p.x.toFixed(3)), y: Number(p.y.toFixed(3)) }));
}

export const pathLength = (path: readonly P2[]): number =>
  path.reduce((sum, p, k) => (k === 0 ? 0 : sum + dist(path[k - 1], p)), 0);

/** 두 묶음의 가운데가 이보다 가까우면 같은 사각지대로 본다(이름은 칸이 채워지면 바뀐다). */
export const SAME_BLIND_M = 0.75;

/**
 * 묶음 c 가 자리 p 에 있던 사각지대와 같은가 — 가운데가 `SAME_BLIND_M` 안이거나, 묶음 칸 하나가 p 에서 반 m 안.
 * 로봇이 일부를 채우면 가운데가 밀리므로 칸으로도 본다(안 그러면 방금 본 곳을 「처음 보는 곳」으로 알고 다시 간다).
 */
export function sameBlind(g: Pick<Grid, 'x0' | 'y0' | 'nx' | 'cell'>, c: Pick<Cluster, 'center' | 'cells'>, p: P2): boolean {
  if (dist(c.center, p) < SAME_BLIND_M) return true;
  return c.cells.some((i) => dist(cellCenter(g, i), p) < 0.5);
}

/** 지금 coverage 의 사각지대 묶음만(경로는 안 센다). 재탐색 감시(T-D12)가 쓴다. */
export function blindClusters(cov: TwinCoverageMsg): Cluster[] {
  return clustersOf(gridOf(cov));
}

export type Target = { cluster: Cluster; view: Viewpoint };

export type RoutePlan =
  | { ok: true; target: Target; path: P2[]; lengthM: number; clusters: Cluster[] }
  | { ok: false; reason: { key: string; vars?: Record<string, string | number> }; clusters: Cluster[] };

/**
 * 사각지대 하나를 골라 경로를 낸다. `onlyCluster` 가 있으면 그 묶음(이름)만, `skip` 에 든 묶음은 빼고.
 * 고르는 기준: 넓고 잘 보이고 가까운 것 — `넓이 × 보이는 비율 ÷ (1 + 비용/5)`.
 */
export function planRoute(cov: TwinCoverageMsg, from: P2, opts: { discs?: readonly Disc[]; onlyCluster?: P2 | null; skip?: readonly P2[]; softOccupied?: boolean } = {}): RoutePlan {
  const g = gridOf(cov, opts.discs ?? [], ROBOT_R, opts.softOccupied === true);
  // 로봇이 이미 서 있는 자리 둘레는 막지 않는다 — 앞에 원이 서거나 벽 가까이 섰을 때 출발 칸이 막혀 길이 아예 없어진다.
  for (let i = 0; i < g.nx * g.ny; i += 1) {
    if (g.block[i] && !g.occupied[i] && g.room[i] && dist(cellCenter(g, i), from) <= START_CLEAR_M) g.block[i] = 0;
  }
  const clusters = clustersOf(g);
  if (clusters.length === 0) return { ok: false, reason: { key: 'bs.plan.noBlind' }, clusters };
  if (cellOf(g, from) === null) return { ok: false, reason: { key: 'bs.plan.robotOutside' }, clusters };
  const field = costField(g, from);
  // 같은 묶음을 다시 찾을 때는 이름이 바뀔 수 있어(칸이 채워지면 순서가 바뀐다) 가운데 자리로 찾는다.
  const near = (c: Cluster, p: P2) => sameBlind(g, c, p);
  let pool = clusters.filter((c) => !(opts.skip ?? []).some((p) => near(c, p)));
  // 남은 것이 모두 뺄 것(최근에 본 곳 · 사람이 넘긴 곳)이다 — 갈 곳이 없는 것이지 길이 없는 것이 아니다.
  if (pool.length === 0 && !opts.onlyCluster) return { ok: false, reason: { key: 'bs.plan.allRecent' }, clusters };
  if (opts.onlyCluster) {
    const only = opts.onlyCluster;
    pool = pool.filter((c) => near(c, only)).sort((a, b) => dist(a.center, only) - dist(b.center, only)).slice(0, 1);
  }
  let best: { target: Target; score: number } | null = null;
  for (const c of pool) {
    const view = viewpointFor(g, c, field);
    if (view === null) continue;
    const score = (c.areaM2 * view.visible) / (1 + view.costM / 5);
    if (best === null || score > best.score) best = { target: { cluster: c, view }, score };
  }
  if (best === null) return { ok: false, reason: { key: opts.onlyCluster ? 'bs.plan.noRoute' : 'bs.plan.noViewpoint' }, clusters };
  const goal = cellOf(g, best.target.view.at);
  const path = goal === null ? null : pathTo(g, field, from, goal);
  if (path === null) return { ok: false, reason: { key: 'bs.plan.noRoute' }, clusters };
  return { ok: true, target: best.target, path, lengthM: Number(pathLength(path).toFixed(2)), clusters };
}

/** 묶음 칸 가운데 지금 coverage 에서 채워진(본 소스가 있거나 바닥이 새로 보인) 비율. 묶음 칸 좌표로 찾는다. */
export function filledRatio(cov: TwinCoverageMsg, cellsAt: readonly P2[]): number {
  if (cellsAt.length === 0) return 0;
  let filled = 0;
  for (const p of cellsAt) {
    const i = cellOf({ x0: cov.x0, y0: cov.y0, nx: cov.nx, ny: cov.ny, cell: cov.cell_m }, p);
    if (i === null) continue;
    if ((cov.counts[i] ?? 0) > 0) filled += 1;
  }
  return Number((filled / cellsAt.length).toFixed(2));
}
