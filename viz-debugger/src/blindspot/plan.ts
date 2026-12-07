/**
 * src/blindspot/plan.ts (261203 신설 — 사각지대 탐지 · 계획서 §4)
 *
 * **순수 함수만.** 디지털 트윈의 `coverage` 격자 하나로 사각지대를 묶고, 관측 지점을 고르고, 경로를 낸다.
 * 화면 · 실물을 모른다 — 검사(`verify:blind-plan`)가 그대로 부른다.
 *
 * 칸 (계획서 §1-2 · §4-1, 261207 「아는 곳만 이동」 계획 §2-1 로 바꿈)
 *   아는 바닥   known & counts > 0                       비용 1
 *   사각지대    room & ((!known & !occupied) | (known & counts == 0))   못 감(부풀리지 않음) — 들어가지 않고 바라만 본다
 *   막힘        occupied · 방 밖 · 부풀린 칸 · 일시 막힘   못 감. 스위치(soft)를 켜면 occupied 는 비용 4 로 다닌다
 * 사각지대 식은 data_stream `coverage.compute` 의 blind 와 같다. 모르는 칸(바닥을 본 적 없음)은 모두 사각지대에 든다.
 *
 * 관측 지점은 묶음 밖 다닐 수 있는 칸에서 단계로 찾는다 — 가까이(0.6 ~ 1.5 m) → 멀리(1.5 ~ 3 m) → 닿는 곳 끝(가장 가까운 칸).
 */

import { dist, yawTo, type P2 } from './frame.ts';
import type { TwinCoverageMsg } from './twinTypes.ts';

/** Go1 반폭 0.2 m + 여유. 막힘에서 이만큼 안은 못 간다. */
export const ROBOT_R = 0.35;
/** 이보다 작은 사각지대 묶음은 잡음으로 본다(칸 수). */
export const MIN_CLUSTER_CELLS = 2;
/** 관측 지점: 묶음 가장자리에서 이만큼 떨어진 바닥 칸(가까이 단계). */
export const VIEW_MIN_M = 0.6;
export const VIEW_MAX_M = 1.5;
/** 멀리 단계 상한. 로봇 카메라 점이 지도에 쓸 만하게 더해지는 거리를 모르고 잡은 값이다 — 실물에서 고친다. */
export const VIEW_FAR_M = 3.0;
/** 관측 지점에서 묶음 칸이 이 비율 넘게 보여야 쓴다(가까이 · 멀리). */
export const VIEW_MIN_VISIBLE = 0.5;
/** 닿는 곳 끝 단계의 보이는 비율 하한. */
export const EDGE_MIN_VISIBLE = 0.2;
/** 단계별 점수 배율 — 여러 묶음 가운데 고를 때 가까이 볼 수 있는 곳을 앞에 둔다. */
const TIER_WEIGHT = { near: 1, far: 0.7, edge: 0.4 } as const;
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

export type ViewTier = 'near' | 'far' | 'edge';
/** `nearM` — 묶음 칸까지 가장 가까운 거리. 다가가기(실행기)가 「더 가까워졌나」를 잰다. */
export type Viewpoint = { at: P2; faceYawDeg: number; visible: number; costM: number; tier: ViewTier; nearM: number };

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

/** 못 가는 칸. 막힘(occupied · 방 밖)에서 robotR 안 + 일시 막힘 원 안 + 사각지대 칸(부풀리지 않음, 261207). */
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
  // 사각지대(모르는 칸 포함)는 들어가지 않는다 — 데이터가 있는 칸으로만 다닌다. 모르는 칸이 곧 장애물은 아니고 칸이 25 cm 라
  // 부풀리면 다닐 곳이 거의 남지 않으므로 그 칸만 막는다. 몸 가장자리 쪽은 앞 카메라 정지가 막는다.
  for (let i = 0; i < n; i += 1) if (g.blind[i]) block[i] = 1;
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

/** 다닐 수 있는 칸의 비용 — 아는 바닥 1, 느슨한 지도의 occupied 4. 출발 자리로 열어 둔 사각지대 칸도 4 로 본다. */
const costOf = (g: Grid, i: number): number => (g.known[i] && !g.blind[i] ? 1 : SOFT_OCC_COST);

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

/** 관측 지점 단계 — 처음 나온 단계를 쓴다. 끝 단계(`edge`)는 거리 상한 없이 묶음에 가장 가까운 칸. */
const TIERS: readonly { tier: ViewTier; min: number; max: number; visible: number }[] = [
  { tier: 'near', min: VIEW_MIN_M, max: VIEW_MAX_M, visible: VIEW_MIN_VISIBLE },
  { tier: 'far', min: VIEW_MAX_M, max: VIEW_FAR_M, visible: VIEW_MIN_VISIBLE },
  { tier: 'edge', min: 0, max: Infinity, visible: EDGE_MIN_VISIBLE },
];

/**
 * 묶음마다 가장 좋은 관측 지점. 갈 수 없거나 잘 안 보이면 null.
 * 설 수 있는 칸: 다닐 수 있고(막힘 · 사각지대 아님) 지금 자리에서 길이 닿는 칸. 묶음 안에는 서지 않는다(261207).
 */
export function viewpointFor(g: Grid, c: Cluster, field: { cost: Float64Array }, opened: Uint8Array | null = null): Viewpoint | null {
  // 보는 표본 — 칸이 많으면 고르게 솎는다.
  const sample = c.cells.filter((_, k) => k % Math.max(1, Math.floor(c.cells.length / 24)) === 0).map((i) => cellCenter(g, i));
  const cellsAt = c.cells.map((j) => cellCenter(g, j));
  const cands: { i: number; at: P2; near: number }[] = [];
  for (let i = 0; i < g.nx * g.ny; i += 1) {
    // 출발하려고 연 칸(막힘 · 사람 원 · 사각지대였던 칸)에는 서지 않는다 — 갇혔을 때 제자리를 관측 지점으로 고르지 않게.
    if (g.block[i] || g.blind[i] || (opened !== null && opened[i]) || !Number.isFinite(field.cost[i])) continue;
    // 바닥을 본 칸에만 선다. 느슨한 지도면 occupied 칸(떠 보이는 바닥일 수 있다)에도 선다.
    if (!g.known[i] && !(g.soft && g.occupied[i])) continue;
    const at = cellCenter(g, i);
    let near = Infinity;
    for (const p of cellsAt) near = Math.min(near, dist(at, p));
    cands.push({ i, at, near });
  }
  const seenOf = new Map<number, number>();
  const visibleAt = (k: { i: number; at: P2 }): number => {
    const have = seenOf.get(k.i);
    if (have !== undefined) return have;
    let seen = 0;
    for (const p of sample) if (!sightBlocked(g, k.at, p)) seen += 1;
    const v = seen / sample.length;
    seenOf.set(k.i, v);
    return v;
  };
  for (const t of TIERS) {
    let best: Viewpoint | null = null;
    let bestScore = -Infinity;
    for (const k of cands) {
      if (k.near < t.min || k.near > t.max) continue;
      const visible = visibleAt(k);
      if (visible < t.visible) continue;
      // 끝 단계는 가장 가까운 칸이 먼저다(거리 1 m 마다 크게 깎는다).
      const score = t.tier === 'edge'
        ? visible - k.near * 2 - field.cost[k.i] * 0.1
        : visible * 3 - field.cost[k.i] * 0.4 - Math.abs(k.near - 1.0) * 0.5;
      if (score > bestScore) {
        bestScore = score;
        best = {
          at: k.at, faceYawDeg: Number(yawTo(k.at, c.center).toFixed(1)), visible: Number(visible.toFixed(2)),
          costM: Number(field.cost[k.i].toFixed(2)), tier: t.tier, nearM: Number(k.near.toFixed(2)),
        };
      }
    }
    if (best !== null) return best;
  }
  return null;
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
export function planRoute(cov: TwinCoverageMsg, from: P2, opts: { discs?: readonly Disc[]; onlyCluster?: P2 | null; onlyCells?: readonly P2[] | null; skip?: readonly P2[]; softOccupied?: boolean } = {}): RoutePlan {
  const g = gridOf(cov, opts.discs ?? [], ROBOT_R, opts.softOccupied === true);
  // 로봇이 이미 서 있는 자리 둘레는 막지 않는다 — 앞에 원이 서거나 벽 가까이 섰을 때 출발 칸이 막혀 길이 아예 없어진다.
  // 사각지대 칸 위에 서 있을 때(첫 시작, 지도가 바뀐 뒤)도 같다 — 아는 칸으로 나갈 수 있게 연다.
  const opened = new Uint8Array(g.nx * g.ny);
  for (let i = 0; i < g.nx * g.ny; i += 1) {
    if (g.block[i] && !g.occupied[i] && g.room[i] && dist(cellCenter(g, i), from) <= START_CLEAR_M) { g.block[i] = 0; opened[i] = 1; }
  }
  const clusters = clustersOf(g);
  if (clusters.length === 0) return { ok: false, reason: { key: 'bs.plan.noBlind' }, clusters };
  if (cellOf(g, from) === null) return { ok: false, reason: { key: 'bs.plan.robotOutside' }, clusters };
  const field = costField(g, from);
  // 같은 묶음을 다시 찾을 때는 이름이 바뀔 수 있어(칸이 채워지면 순서가 바뀐다) 가운데 자리로 찾는다.
  const near = (c: Cluster, p: P2) => sameBlind(g, c, p);
  let pool = clusters.filter((c) => !(opts.skip ?? []).some((p) => near(c, p)));
  const onlyCells = opts.onlyCells ?? null;
  // 남은 것이 모두 뺄 것(최근에 본 곳 · 사람이 넘긴 곳)이다 — 갈 곳이 없는 것이지 길이 없는 것이 아니다.
  if (pool.length === 0 && !opts.onlyCluster && onlyCells === null) return { ok: false, reason: { key: 'bs.plan.allRecent' }, clusters };
  if (onlyCells !== null) {
    // 다가가기(261207) — 덜 채운 사각지대의 남은 칸을 품은 묶음만. 남은 칸이 가장 많이 든 것 하나.
    const idx = new Set(onlyCells.map((p) => cellOf(g, p)).filter((i): i is number => i !== null));
    const hits = (c: Cluster) => c.cells.reduce((n, i) => n + (idx.has(i) ? 1 : 0), 0);
    pool = clusters.filter((c) => hits(c) > 0).sort((a, b) => hits(b) - hits(a)).slice(0, 1);
    if (pool.length === 0) return { ok: false, reason: { key: 'bs.plan.noBlind' }, clusters };
  } else if (opts.onlyCluster) {
    const only = opts.onlyCluster;
    pool = pool.filter((c) => near(c, only)).sort((a, b) => dist(a.center, only) - dist(b.center, only)).slice(0, 1);
  }
  let best: { target: Target; score: number } | null = null;
  for (const c of pool) {
    const view = viewpointFor(g, c, field, opened);
    if (view === null) continue;
    const score = (c.areaM2 * view.visible * TIER_WEIGHT[view.tier]) / (1 + view.costM / 5);
    if (best === null || score > best.score) best = { target: { cluster: c, view }, score };
  }
  if (best === null) return { ok: false, reason: { key: opts.onlyCluster || onlyCells !== null ? 'bs.plan.noRoute' : 'bs.plan.noViewpoint' }, clusters };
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

/** 묶음 칸 가운데 아직 안 채워진 칸 자리(다가가기가 남은 칸으로 다시 센다, 261207). */
export function unfilledCells(cov: TwinCoverageMsg, cellsAt: readonly P2[]): P2[] {
  const g = { x0: cov.x0, y0: cov.y0, nx: cov.nx, ny: cov.ny, cell: cov.cell_m };
  return cellsAt.filter((p) => {
    const i = cellOf(g, p);
    return i !== null && (cov.counts[i] ?? 0) === 0;
  });
}
