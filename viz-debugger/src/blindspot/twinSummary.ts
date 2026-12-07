/**
 * src/blindspot/twinSummary.ts (261203 신설 — 요약 미니맵 · 계획서 §6-1)
 *
 * **디지털 트윈의 핵심만 2D 로 그릴 모양을 만든다.** 순수 함수 — 그림(`TwinMiniMap.tsx`)은 이 결과만 그리고,
 * 검사(`verify:twin-map`)는 이 함수를 본다.
 *
 * 그리는 것: 방 · 장애물 칸, 원점(360), 다른 고정 카메라와 시야, 로봇과 시야 · 지나온 길, 사각지대 · 목적지,
 * 관측 지점, 경로(버린 경로 · 우회), 사람 · 일시 막힘, 이동 장애물(261207 — 추적 물체 · 장면 물체, 머문 물체는 따로).
 * 점 지도 · 복셀 · 탐지 상자는 그리지 않는다.
 */

import { hfovOf, poseOfT, yawOfQuat, type P2 } from './frame.ts';
import { cellCenter, clustersOf, gridOf } from './plan.ts';
import { isPerson, objectRadius, OBJECT_MAX_AGE_MS, SELF_M } from './blockage.ts';
import type { BlindRun } from './blindStore.ts';
import type { TwinLatest } from './twinTypes.ts';
import { lowObstacleCells, type Backdrop } from './twinBackdrop.ts';

export type Say = { key: string; vars?: Record<string, string | number> };

export type MiniCell = { x: number; y: number; kind: 'occ' | 'blind' | 'target' | 'floor' };
export type MiniCamera = { name: string; x: number; y: number; yawDeg: number | null; fovDeg: number | null; pano: boolean; origin: boolean };
export type MiniRobot = { name: string; x: number; y: number; yawDeg: number; via: string; trail: readonly P2[]; mine: boolean; fovDeg: number };
/**
 * 이동 장애물(261207). `kind` — track 추적 물체 · moving 이동 중 · mobile 이동 물체 · stay 머묾(피하지 않고 그리기만).
 * 사람은 `people` 에 따로 있다. 이 로봇 자신은 뺀다.
 */
export type MiniMover = { x: number; y: number; r: number; kind: 'track' | 'moving' | 'mobile' | 'stay'; name: string; trail: readonly P2[] };

export type TwinSummary = {
  cell: number;
  bounds: { xMin: number; xMax: number; yMin: number; yMax: number };
  cells: readonly MiniCell[];
  roomOutline: readonly P2[];
  cameras: readonly MiniCamera[];
  robots: readonly MiniRobot[];
  people: readonly P2[];
  /** 261207 — 옛 검사 값에는 없을 수 있어 그림은 `?? []` 로 읽는다. */
  movers: readonly MiniMover[];
  blindLabels: readonly { id: string; x: number; y: number; target: boolean }[];
  plan: {
    path: readonly P2[];
    dropped: readonly (readonly P2[])[];
    discs: readonly { x: number; y: number; r: number }[];
    /** `tier` — 관측 단계(261207). 옛 기록에는 없다. */
    view: { x: number; y: number; faceYawDeg: number; tier?: 'near' | 'far' | 'edge' } | null;
    target: { id: string; x: number; y: number } | null;
    detour: boolean;
  } | null;
  /** 원천마다 나이(초, 스트림 시계). 모르면 null. */
  ages: { coverage: number | null; robot: number | null; people: number | null };
  /** 그림을 못 그리거나 덜 그리는 사유 — 화면에 그대로 적는다. */
  warnings: readonly Say[];
  mapId: string | null;
  /** 어긋난 칸(261207) — 트윈은 장애물인데 실물 점이 바닥 가까이에만 있는 칸. 칸 왼쪽 아래 모서리. 바탕이 없으면 빈 목록. */
  lowCells: readonly P2[];
};

const STALE = { coverageMs: 30_000, robotMs: 5_000, quietMs: 8_000 };
const ROBOT_FOV_DEG = 120;
const s1 = (ms: number | null) => (ms === null ? null : Math.round(ms / 1000));

/** 볼록 껍질(반시계) — 방 테두리. */
function hull(points: readonly P2[]): P2[] {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (pts.length < 3) return pts;
  const cross = (o: P2, a: P2, b: P2) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: P2[] = [];
  for (const p of pts) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
  const upper: P2[] = [];
  for (const p of [...pts].reverse()) { while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

/**
 * 맵에 그릴 이동 장애물 — 사람이 아닌 추적 물체(5 초 안)와 장면 물체(8 초 안, 머묾 포함).
 * 이 로봇 자신(근거 이름 · 0.6 m 안)과 사람 · 추적과 0.5 m 안에 겹친 것은 뺀다. 기록(`blindTrack.ts`)도 이것을 남긴다.
 */
export function miniMovers(latest: TwinLatest, mine: { name: string; x: number; y: number } | null, people: readonly P2[]): MiniMover[] {
  const movers: MiniMover[] = [];
  const taken: P2[] = [...people];
  const notSelf = (p: P2) => mine === null || Math.hypot(p.x - mine.x, p.y - mine.y) >= SELF_M;
  const labels = latest.labels;
  if (labels !== null && (labels.ageMs ?? 0) <= 5_000) {
    for (const tr of labels.msg.tracks) {
      if (isPerson(tr.name)) continue;
      const p = { x: tr.xyz[0], y: tr.xyz[1] };
      if (!notSelf(p)) continue;
      movers.push({ ...p, r: 0.3, kind: 'track', name: tr.name, trail: (tr.trail ?? []).map((q) => ({ x: q[0], y: q[1] })) });
      taken.push(p);
    }
  }
  const objects = latest.objects ?? null;
  if (objects !== null && (objects.ageMs ?? 0) <= OBJECT_MAX_AGE_MS) {
    for (const o of objects.msg.objects) {
      if (mine !== null && (o.robot === mine.name || o.cls === mine.name)) continue;
      const p = { x: o.xy[0], y: o.xy[1] };
      if (!notSelf(p) || taken.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 0.5)) continue;
      movers.push({ ...p, r: objectRadius(o.area_m2), kind: o.state, name: o.cls ?? '', trail: [] });
    }
  }
  return movers;
}

export function twinSummary(
  latest: TwinLatest | null,
  run: BlindRun | null,
  opts: { error?: string | null; source?: string | null; backdrop?: Pick<Backdrop, 'mapId' | 'cell' | 'x0' | 'y0' | 'nx' | 'ny' | 'bytes'> | null } = {},
): TwinSummary {
  const warnings: Say[] = [];
  const out: TwinSummary = {
    cell: 0.25, bounds: { xMin: -1, xMax: 4, yMin: -2.5, yMax: 2.5 }, cells: [], roomOutline: [], cameras: [], robots: [], people: [], movers: [],
    blindLabels: [], plan: null, ages: { coverage: null, robot: null, people: null }, warnings, mapId: null, lowCells: [],
  };
  if (opts.error) warnings.push({ key: 'bs.mm.relayErr', vars: { why: opts.error } });
  if (latest === null || latest.topId === null) {
    if (!opts.error) warnings.push({ key: 'bs.mm.noStream', vars: { key: latest?.key ?? 'twin_stream:twin' } });
    return out;
  }
  if ((latest.quietMs ?? 0) > STALE.quietMs) warnings.push({ key: 'bs.mm.quiet', vars: { sec: s1(latest.quietMs) ?? 0 } });
  out.mapId = latest.map?.msg.map_id ?? null;

  // 방 · 칸
  const cov = latest.coverage;
  const pts: P2[] = [];
  if (cov === null) {
    warnings.push({ key: 'bs.mm.noCoverage' });
  } else {
    const c = cov.msg;
    out.cell = c.cell_m;
    out.ages.coverage = s1(cov.ageMs);
    if ((cov.ageMs ?? 0) > STALE.coverageMs) warnings.push({ key: 'bs.mm.staleCoverage', vars: { sec: s1(cov.ageMs) ?? 0 } });
    const g = gridOf(c, []);
    const targetCells = new Set<string>();
    for (const p of run?.target?.cellsAt ?? []) targetCells.add(`${Math.floor((p.x - c.x0) / c.cell_m)},${Math.floor((p.y - c.y0) / c.cell_m)}`);
    const cells: MiniCell[] = [];
    const roomPts: P2[] = [];
    for (let i = 0; i < c.nx * c.ny; i += 1) {
      const at = cellCenter(g, i);
      if (g.room[i]) roomPts.push(at);
      const key = `${i % c.nx},${Math.floor(i / c.nx)}`;
      if (g.occupied[i]) cells.push({ ...at, kind: 'occ' });
      else if (g.blind[i]) cells.push({ ...at, kind: targetCells.has(key) ? 'target' : 'blind' });
      else if (g.known[i]) cells.push({ ...at, kind: 'floor' });
    }
    out.cells = cells;
    // 방 테두리 — 칸 네 귀퉁이를 넣어 껍질을 칸 바깥 선에 맞춘다.
    const h = c.cell_m / 2;
    out.roomOutline = hull(roomPts.flatMap((p) => [{ x: p.x - h, y: p.y - h }, { x: p.x + h, y: p.y - h }, { x: p.x - h, y: p.y + h }, { x: p.x + h, y: p.y + h }]));
    pts.push({ x: c.x0, y: c.y0 }, { x: c.x0 + c.nx * c.cell_m, y: c.y0 + c.ny * c.cell_m });
    // 어긋난 칸 — 바탕이 같은 지도일 때만(다른 map_id 면 좌표가 다르다).
    const bd = opts.backdrop ?? null;
    if (bd !== null && (bd.mapId === null || out.mapId === null || bd.mapId === out.mapId)) {
      out.lowCells = lowObstacleCells(c, bd).map((i) => ({ x: c.x0 + (i % c.nx) * c.cell_m, y: c.y0 + Math.floor(i / c.nx) * c.cell_m }));
    }
    const clusters = run?.clusters?.length ? run.clusters : clustersOf(g);
    out.blindLabels = clusters.map((k) => ({ id: k.id, x: k.center.x, y: k.center.y, target: run?.target?.id === k.id }));
  }

  // 카메라 — 지도 메시지의 고정 카메라 자세가 먼저, 시야(화각)는 labels.views 에서.
  const views = latest.labels?.msg.views ?? [];
  const robotNames = new Set(Object.keys(latest.robots));
  const cams: MiniCamera[] = [];
  (latest.map?.msg.sources ?? []).forEach((src, k) => {
    const view = views.find((v) => v.source === src.source);
    const fromView = view ? poseOfT(view.T) : null;
    const x = src.xyz?.[0] ?? fromView?.x ?? (k === 0 ? 0 : null);
    const y = src.xyz?.[1] ?? fromView?.y ?? (k === 0 ? 0 : null);
    if (x === null || y === null) return;
    const pano = view ? view.kind === 'pano' : /360|mono360/.test(`${src.source}${src.provider ?? ''}`);
    cams.push({
      name: src.source, x, y, origin: k === 0, pano,
      yawDeg: src.quat_xyzw ? yawOfQuat(src.quat_xyzw) : fromView?.yawDeg ?? null,
      fovDeg: pano ? null : hfovOf(view?.K ?? null, view?.width ?? null),
    });
  });
  for (const view of views) {
    if (robotNames.has(view.source) || cams.some((cam) => cam.name === view.source)) continue;
    const p = poseOfT(view.T);
    cams.push({ name: view.source, x: p.x, y: p.y, yawDeg: p.yawDeg, fovDeg: view.kind === 'pano' ? null : hfovOf(view.K, view.width), pano: view.kind === 'pano', origin: false });
  }
  if (cams.length === 0) cams.push({ name: '360', x: 0, y: 0, yawDeg: 0, fovDeg: null, pano: true, origin: true });
  out.cameras = cams;
  for (const cam of cams) pts.push(cam);

  // 로봇
  const robots: MiniRobot[] = [];
  let freshest: number | null = null;
  for (const [name, item] of Object.entries(latest.robots)) {
    if (item === null) continue;
    const mine = opts.source !== undefined && opts.source !== null ? name === opts.source : robotNames.size === 1;
    const view = views.find((v) => v.source === name);
    robots.push({
      name, x: item.msg.xyz[0], y: item.msg.xyz[1], yawDeg: item.msg.yaw_deg, via: item.msg.via,
      trail: item.msg.trail.map((p) => ({ x: p[0], y: p[1] })), mine,
      fovDeg: hfovOf(view?.K ?? null, view?.width ?? null) ?? ROBOT_FOV_DEG,
    });
    if (item.ageMs !== null && (freshest === null || item.ageMs < freshest)) freshest = item.ageMs;
    pts.push({ x: item.msg.xyz[0], y: item.msg.xyz[1] });
  }
  // 실행기가 쓰는 위치(트윈 위치가 늦거나 사람이 찍었을 때)는 그 로봇 자리를 갈아 끼운다.
  if (run?.pose && run.pose.via !== 'twin' && run.pose.via !== 'odom') {
    const name = run.source ?? 'robot';
    const at = robots.findIndex((r) => r.name === name);
    const entry: MiniRobot = { name, x: run.pose.x, y: run.pose.y, yawDeg: run.pose.yawDeg, via: run.pose.via, trail: run.trail, mine: true, fovDeg: ROBOT_FOV_DEG };
    if (at >= 0) robots[at] = entry; else robots.push(entry);
  }
  out.robots = robots;
  out.ages.robot = s1(freshest);
  if (robots.length === 0) warnings.push({ key: 'bs.mm.noRobot' });
  else if (freshest !== null && freshest > STALE.robotMs && !(run?.pose && run.pose.via !== 'twin')) warnings.push({ key: 'bs.mm.staleRobot', vars: { sec: s1(freshest) ?? 0 } });

  // 사람
  const labels = latest.labels;
  if (labels !== null) {
    out.ages.people = s1(labels.ageMs);
    const people: P2[] = [];
    for (const p of [...labels.msg.tracks, ...labels.msg.labels]) {
      if (!isPerson(p.name)) continue;
      if (people.some((q) => Math.hypot(q.x - p.xyz[0], q.y - p.xyz[1]) < 0.3)) continue;
      people.push({ x: p.xyz[0], y: p.xyz[1] });
    }
    out.people = (labels.ageMs ?? 0) <= 5_000 ? people : [];
  }

  // 이동 장애물
  out.movers = miniMovers(latest, robots.find((r) => r.mine) ?? null, out.people);

  // 계획(가시화가 계산한 것)
  if (run !== null && run.path.length > 0) {
    out.plan = {
      path: run.path, dropped: run.dropped, discs: run.discs.map((d) => ({ x: d.x, y: d.y, r: d.r })),
      view: run.view === null ? null : { x: run.view.at.x, y: run.view.at.y, faceYawDeg: run.view.faceYawDeg, ...(run.view.tier ? { tier: run.view.tier } : {}) },
      target: run.target === null ? null : { id: run.target.id, x: run.target.center.x, y: run.target.center.y },
      detour: run.dropped.length > 0,
    };
    for (const p of run.path) pts.push(p);
  }

  // 범위 — 칸 · 카메라 · 로봇이 다 들어가게, 0.5 m 여유.
  if (pts.length > 0) {
    out.bounds = {
      xMin: Math.min(...pts.map((p) => p.x)) - 0.5, xMax: Math.max(...pts.map((p) => p.x)) + 0.5,
      yMin: Math.min(...pts.map((p) => p.y)) - 0.5, yMax: Math.max(...pts.map((p) => p.y)) + 0.5,
    };
  }
  return out;
}
