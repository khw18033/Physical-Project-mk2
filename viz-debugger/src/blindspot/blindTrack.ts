/**
 * src/blindspot/blindTrack.ts (261204 신설 — 사각지대 판의 지도 · 경로 기록과 다시보기)
 *
 * **판이 도는 동안 트윈 요약 맵을 그릴 재료를 시각과 함께 남긴다.** 임무 이력(`progress.json` 의 `blind`)에 실리고,
 * 다시보기에서 시간 막대로 그 시각의 지도 · 로봇 위치 · 지나온 길을 되살린다.
 *
 * 트윈 Redis 는 최근 200건(약 2분)만 들고 있어서 판이 끝난 뒤에는 되찾을 수 없다(실측 261204). 그래서 화면이 받은 것을 남긴다.
 * 임무 이력 서버는 `mission.json` · `progress.json` 두 파일만 받는다(규약) — 따로 파일을 두지 않고 `progress.json` 에 싣는다.
 *
 * 시각 `t` 는 기록 열의 `atSec` 과 같은 시계(`elapsedSec`, 판 시작부터 초)다. 노드 사건과 바로 맞춰 볼 수 있다.
 *
 * | 칸 | 언제 남기나 | 모양 |
 * |---|---|---|
 * | `pose` | 로봇 위치가 3 cm · 3° 넘게 바뀌거나 5초 지남 | `[t, x, y, yaw, via]` (via 0 트윈 · 1 주행 기록 · 2 명령으로 셈 · 3 사람이 찍음) |
 * | `coverage` | 격자가 바뀌었을 때 | 칸 상태 한 글자(a~p = 바닥 1 · 방 2 · 장애물 4 · 채워짐 8)를 줄여 쓴 글 |
 * | `people` | 사람 자리가 바뀌었을 때(1초에 한 번까지) | `[t, [[x, y], …]]` |
 * | `movers` | 이동 장애물(261207)이 바뀌었을 때(1초에 한 번까지) | `[t, [[x, y, r, 종류, 이름], …]]` (종류 0 추적 · 1 이동 중 · 2 이동 물체 · 3 머묾) |
 * | `cams` | 고정 카메라 자세가 바뀌었을 때 | 트윈 `map.sources` · `labels.views` 그대로 |
 * | `plan` | 계획(목표 · 경로 · 버린 경로 · 막힘 · 단계)이 바뀌었을 때 | 실행기 상태에서 위치 · 꼬리를 뺀 것 |
 * | `backdrops` | 실물 바탕(261207) — 처음 · 지도가 바뀔 때 · 10분마다 | 10 cm 칸 RGBH 글(`twinBackdrop.coarsenBackdrop`) |
 *
 * 한 시간 순찰이 수백 KB 안팎이다(위치 1초 · 격자 10초 기준).
 */

import { useSyncExternalStore } from 'react';
import type { P2 } from './frame.ts';
import { isPerson } from './blockage.ts';
import { blindRun, subscribeBlindRun, type BlindPhase, type BlindRun } from './blindStore.ts';
import { subscribeTwin, twinState } from './twinStore.ts';
import { miniMovers, type MiniMover } from './twinSummary.ts';
import { backdropOfRecord, backdropState, coarsenBackdrop, subscribeBackdrop, type Backdrop } from './twinBackdrop.ts';
import type { TwinCoverageMsg, TwinLatest, TwinMapMsg, TwinView } from './twinTypes.ts';
import { isReplayingRecord, subscribeReplayMode } from '../record/replayMode.ts';

export const BLIND_TRACK_VERSION = 1;
const POSE_MOVE_M = 0.03;
const POSE_TURN_DEG = 3;
const POSE_IDLE_S = 5;
const PEOPLE_MIN_S = 1;
/** 사람 칸은 이 나이(초)를 넘으면 안 그린다 — 요약 맵의 실시간 기준(5초)과 같다. */
const PEOPLE_STALE_S = 5;
/** 실물 바탕은 이만큼(초)마다 한 장 — 한 장이 수십 KB 라 자주 싣지 않는다. 지도가 바뀌면 바로. */
const BACKDROP_EVERY_S = 600;
/** 실을 때 칸을 이만큼 성기게(5 cm → 10 cm). */
const BACKDROP_COARSEN = 2;
/** 한 장 상한(글자) — 넘으면 더 성기게. 기록 서버는 progress.json 6 MB 까지 받는다. */
const BACKDROP_SHEET_MAX = 200_000;
/** 판 하나의 바탕 글 합 상한 — 넘으면 지도가 바뀔 때만 싣는다. */
const BACKDROP_TOTAL_MAX = 2_500_000;
/** 다시보기 꼬리 상한 — 넘으면 고르게 솎는다. */
const TRAIL_MAX = 2000;

const VIA = ['twin', 'odom', 'dead', 'manual'] as const;
type Via = (typeof VIA)[number];

export type TrackPose = [t: number, x: number, y: number, yaw: number, via: number];
export type TrackCoverage = { t: number; cell_m: number; x0: number; y0: number; nx: number; ny: number; grid: string };
export type TrackPeople = [t: number, people: [number, number][]];
export type TrackMover = [x: number, y: number, r: number, kind: number, name: string];
export type TrackMovers = [t: number, movers: TrackMover[]];
const MOVER_KINDS = ['track', 'moving', 'mobile', 'stay'] as const;
export type TrackCams = { t: number; sources: TwinMapMsg['sources']; views: readonly TwinView[] };
export type TrackBackdrop = { t: number; mapId: string | null; cell: number; x0: number; y0: number; nx: number; ny: number; data: string };
export type TrackPlan = {
  t: number;
  phase: BlindPhase;
  device: string | null;
  source: string | null;
  cycle: number;
  attempt: number;
  filled: number | null;
  clusters: BlindRun['clusters'];
  target: BlindRun['target'];
  view: BlindRun['view'];
  path: readonly P2[];
  dropped: readonly (readonly P2[])[];
  discs: readonly { x: number; y: number; r: number }[];
};

export type BlindTrack = {
  v: number;
  missionId: string;
  runKey: number;
  pose: TrackPose[];
  coverage: TrackCoverage[];
  people: TrackPeople[];
  cams: TrackCams[];
  plan: TrackPlan[];
  /** 261207 — 실물 바탕. 그 전 기록에는 없다. */
  backdrops?: TrackBackdrop[];
  /** 261207 — 이동 장애물. 그 전 기록에는 없다. */
  movers?: TrackMovers[];
};

const r2 = (v: number) => Math.round(v * 100) / 100;
const r1 = (v: number) => Math.round(v * 10) / 10;
const p2 = (p: P2): P2 => ({ x: r2(p.x), y: r2(p.y) });

// ── 격자 글 ──────────────────────────────────────────────────────────────────

/** 칸 상태(0~15)를 a~p 로, 같은 글자가 이어지면 뒤에 개수를 붙인다(`a120c3b`). */
export function encodeGrid(cov: TwinCoverageMsg): string {
  const n = cov.nx * cov.ny;
  let out = '';
  let prev = -1;
  let run = 0;
  const flush = () => { if (run > 0) out += String.fromCharCode(97 + prev) + (run > 1 ? String(run) : ''); };
  for (let i = 0; i < n; i += 1) {
    const s = (cov.known[i] ? 1 : 0) | ((cov.room === null ? 1 : cov.room[i]) ? 2 : 0) | (cov.occupied?.[i] ? 4 : 0) | ((cov.counts[i] ?? 0) > 0 ? 8 : 0);
    if (s === prev) { run += 1; continue; }
    flush();
    prev = s;
    run = 1;
  }
  flush();
  return out;
}

/** 글 → coverage 메시지. 칸 수가 안 맞으면 null. */
export function decodeGrid(c: TrackCoverage): TwinCoverageMsg | null {
  const n = c.nx * c.ny;
  const known = new Array<number>(n);
  const room = new Array<number>(n);
  const occupied = new Array<number>(n);
  const counts = new Array<number>(n);
  let i = 0;
  const re = /([a-p])(\d*)/g;
  for (let m = re.exec(c.grid); m !== null; m = re.exec(c.grid)) {
    const s = m[1].charCodeAt(0) - 97;
    const k = m[2] === '' ? 1 : Number(m[2]);
    for (let j = 0; j < k && i < n; j += 1, i += 1) {
      known[i] = s & 1; room[i] = (s >> 1) & 1; occupied[i] = (s >> 2) & 1; counts[i] = (s >> 3) & 1;
    }
  }
  if (i !== n) return null;
  return { kind: 'coverage', ts_ms: null, cell_m: c.cell_m, x0: c.x0, y0: c.y0, nx: c.nx, ny: c.ny, known, counts, room, occupied, blind: null, estimate: false };
}

// ── 기록 ────────────────────────────────────────────────────────────────────

let track: BlindTrack | null = null;
let clock: () => number = () => 0;
let unsubscribe: (() => void) | null = null;
const last = { coverage: '', people: '', peopleT: -Infinity, movers: '', moversT: -Infinity, cams: '', plan: '', backdropId: '', backdropMap: '' as string | null, backdropT: -Infinity };

/** 지금 이동 장애물 — 이 판 로봇(실행기 위치가 있으면 그것, 없으면 트윈 위치)은 뺀다. */
function moversNow(latest: TwinLatest, run: BlindRun | null, people: readonly [number, number][]): TrackMover[] {
  const name = run?.source ?? null;
  const pose = run?.pose ?? (name !== null ? latest.robots[name]?.msg ?? null : null);
  const at = pose === null ? null : 'xyz' in pose ? { x: pose.xyz[0], y: pose.xyz[1] } : { x: pose.x, y: pose.y };
  const mine = name !== null && at !== null ? { name, ...at } : null;
  return miniMovers(latest, mine, people.map(([x, y]) => ({ x, y })))
    .map((m: MiniMover): TrackMover => [r2(m.x), r2(m.y), r2(m.r), MOVER_KINDS.indexOf(m.kind), m.name]);
}

function peopleOf(latest: TwinLatest): [number, number][] {
  const labels = latest.labels;
  if (labels === null || (labels.ageMs ?? 0) > PEOPLE_STALE_S * 1000) return [];
  const out: [number, number][] = [];
  for (const p of [...labels.msg.tracks, ...labels.msg.labels]) {
    if (!isPerson(p.name)) continue;
    if (out.some((q) => Math.hypot(q[0] - p.xyz[0], q[1] - p.xyz[1]) < 0.3)) continue;
    out.push([r2(p.xyz[0]), r2(p.xyz[1])]);
  }
  return out;
}

function planOf(run: BlindRun, t: number): TrackPlan {
  return {
    t, phase: run.phase, device: run.device, source: run.source, cycle: run.cycle, attempt: run.attempt, filled: run.filled,
    clusters: run.clusters.map((k) => ({ id: k.id, center: p2(k.center), areaM2: r2(k.areaM2), kind: k.kind })),
    target: run.target === null ? null : { id: run.target.id, center: p2(run.target.center), areaM2: r2(run.target.areaM2), cellsAt: run.target.cellsAt.map(p2) },
    view: run.view,
    path: run.path.map(p2),
    dropped: run.dropped.map((d) => d.map(p2)),
    discs: run.discs.map((d) => ({ x: r2(d.x), y: r2(d.y), r: r2(d.r) })),
  };
}

/** 지금 값을 한 번 본다. 바뀐 것만 남는다. 검사가 직접 부른다. */
export function sampleBlindTrack(): void {
  if (track === null) return;
  const t = r1(clock());
  const run = blindRun();
  const latest = twinState().latest;

  if (run !== null && run.runKey === track.runKey) {
    if (run.pose !== null) {
      const prev = track.pose[track.pose.length - 1];
      const via = Math.max(0, VIA.indexOf(run.pose.via as Via));
      const next: TrackPose = [t, r2(run.pose.x), r2(run.pose.y), Math.round(run.pose.yawDeg), via];
      const turned = prev === undefined ? Infinity : Math.abs(((next[3] - prev[3] + 540) % 360) - 180);
      if (prev === undefined || Math.hypot(next[1] - prev[1], next[2] - prev[2]) >= POSE_MOVE_M || turned >= POSE_TURN_DEG || via !== prev[4] || t - prev[0] >= POSE_IDLE_S) {
        track.pose.push(next);
      }
    }
    const plan = planOf(run, t);
    const sig = JSON.stringify({ ...plan, t: 0 });
    if (sig !== last.plan) { last.plan = sig; track.plan.push(plan); }
  }

  if (latest !== null) {
    const cov = latest.coverage?.msg ?? null;
    if (cov !== null) {
      const grid = encodeGrid(cov);
      const sig = `${cov.cell_m},${cov.x0},${cov.y0},${cov.nx},${cov.ny},${grid}`;
      if (sig !== last.coverage) {
        last.coverage = sig;
        track.coverage.push({ t, cell_m: cov.cell_m, x0: cov.x0, y0: cov.y0, nx: cov.nx, ny: cov.ny, grid });
      }
    }
    const people = peopleOf(latest);
    const ps = JSON.stringify(people);
    if (ps !== last.people && t - last.peopleT >= PEOPLE_MIN_S) {
      last.people = ps;
      last.peopleT = t;
      track.people.push([t, people]);
    }
    const movers = moversNow(latest, run !== null && run.runKey === track.runKey ? run : null, people);
    const ms = JSON.stringify(movers);
    if (ms !== last.movers && t - last.moversT >= PEOPLE_MIN_S) {
      last.movers = ms;
      last.moversT = t;
      (track.movers ??= []).push([t, movers]);
    }
    const bd: Backdrop | null = backdropState().backdrop;
    if (bd !== null && bd.id !== last.backdropId && (bd.mapId !== last.backdropMap || t - last.backdropT >= BACKDROP_EVERY_S)) {
      const changed = bd.mapId !== last.backdropMap;
      last.backdropId = bd.id;
      last.backdropMap = bd.mapId;
      last.backdropT = t;
      const list = (track.backdrops ??= []);
      const total = list.reduce((n, b) => n + b.data.length, 0);
      let sheet = coarsenBackdrop(bd, BACKDROP_COARSEN);
      for (let f = BACKDROP_COARSEN * 2; sheet.data.length > BACKDROP_SHEET_MAX && f <= 16; f *= 2) sheet = coarsenBackdrop(bd, f);
      if (changed || total + sheet.data.length <= BACKDROP_TOTAL_MAX) list.push({ t, mapId: bd.mapId, ...sheet });
    }
    const sources = latest.map?.msg.sources ?? [];
    const robotNames = new Set(Object.keys(latest.robots));
    const views = (latest.labels?.msg.views ?? []).filter((v) => !robotNames.has(v.source));
    const cs = JSON.stringify([sources, views]);
    if ((sources.length > 0 || views.length > 0) && cs !== last.cams) {
      last.cams = cs;
      track.cams.push({ t, sources, views });
    }
  }
}

/** 판이 서면 실행기 연결(`blindLink.ts`)이 부른다. 앞 판 기록은 버린다(이미 그 판 파일에 들어갔다). */
export function beginBlindTrack(missionId: string, runKey: number, now: () => number): void {
  endBlindTrack();
  track = { v: BLIND_TRACK_VERSION, missionId, runKey, pose: [], coverage: [], people: [], cams: [], plan: [], backdrops: [], movers: [] };
  clock = now;
  last.coverage = ''; last.people = ''; last.peopleT = -Infinity; last.movers = ''; last.moversT = -Infinity; last.cams = ''; last.plan = '';
  last.backdropId = ''; last.backdropMap = ''; last.backdropT = -Infinity;
  const offTwin = subscribeTwin(sampleBlindTrack);
  const offRun = subscribeBlindRun(sampleBlindTrack);
  const offBackdrop = subscribeBackdrop(sampleBlindTrack);
  unsubscribe = () => { offTwin(); offRun(); offBackdrop(); };
  sampleBlindTrack();
}

/** 판이 끝나면 더 받지 않는다. 기록은 남겨 둔다 — 기록기가 마지막으로 한 번 더 적는다. */
export function endBlindTrack(): void {
  if (unsubscribe !== null) { sampleBlindTrack(); unsubscribe(); unsubscribe = null; }
}

/** 기록기(`recorder.ts`)가 싣는 값. 이 판(같은 임무 · 같은 시작)의 것이 아니면 null. */
export function recordableBlindTrack(missionId: string, runKey: number | null): BlindTrack | null {
  if (track === null || track.missionId !== missionId || track.runKey !== runKey) return null;
  return track;
}

/** 검사가 부른다. */
export function resetBlindTrack(): void {
  endBlindTrack();
  track = null;
}

// ── 다시보기 ────────────────────────────────────────────────────────────────

export type BlindReplay = { track: BlindTrack; endSec: number; cursorSec: number };

let replay: BlindReplay | null = null;
const replayListeners = new Set<() => void>();
function notifyReplay(): void { for (const l of replayListeners) l(); }

/** 기록 모양인가 — 옛 기록 · 다른 편 기록에는 없다. */
export function isBlindTrack(raw: unknown): raw is BlindTrack {
  if (raw === null || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return r.v === BLIND_TRACK_VERSION && typeof r.missionId === 'string'
    && ['pose', 'coverage', 'people', 'cams', 'plan'].every((k) => Array.isArray(r[k]));
}

/** 다시보기(`loadRecord.ts`)가 부른다. 없으면 비운다. 시간 막대는 끝(판의 마지막 모습)에서 시작한다. */
export function restoreBlindTrack(raw: unknown, headSec = 0): void {
  if (!isBlindTrack(raw)) { replay = null; notifyReplay(); return; }
  const lastT = Math.max(0, ...raw.pose.map((p) => p[0]), ...raw.coverage.map((c) => c.t), ...raw.plan.map((p) => p.t), ...raw.people.map((p) => p[0]));
  const endSec = Math.ceil(Math.max(lastT, headSec));
  replay = { track: raw, endSec, cursorSec: endSec };
  notifyReplay();
}

export function blindReplay(): BlindReplay | null {
  return isReplayingRecord() ? replay : null;
}
export function setBlindReplayCursor(sec: number): void {
  if (replay === null) return;
  const next = Math.max(0, Math.min(replay.endSec, sec));
  if (next === replay.cursorSec) return;
  replay = { ...replay, cursorSec: next };
  notifyReplay();
}
function subscribeBlindReplay(listener: () => void): () => void {
  replayListeners.add(listener);
  const off = subscribeReplayMode(listener);
  return () => { replayListeners.delete(listener); off(); };
}
export function useBlindReplay(): BlindReplay | null {
  return useSyncExternalStore(subscribeBlindReplay, blindReplay, blindReplay);
}
/** 다시보기 중인가(기록에 지도가 없어도). */
export function useReplayingRecord(): boolean {
  return useSyncExternalStore(subscribeReplayMode, isReplayingRecord, isReplayingRecord);
}

/** t 보다 늦지 않은 마지막 항목의 자리. 없으면 -1. */
function lastAt<T>(items: readonly T[], t: number, timeOf: (item: T) => number): number {
  let lo = 0;
  let hi = items.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (timeOf(items[mid]) <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

/** 그 시각의 트윈 모습 — 요약 맵(`twinSummary`)이 그대로 그린다. 나이는 기록 시각 차이로 적는다. */
export function twinAt(tr: BlindTrack, t: number): TwinLatest {
  const ms = (at: number) => Math.max(0, Math.round((t - at) * 1000));
  const ci = lastAt(tr.coverage, t, (c) => c.t);
  const cov = ci < 0 ? null : decodeGrid(tr.coverage[ci]);
  const ki = lastAt(tr.cams, t, (c) => c.t);
  const cams = ki < 0 ? null : tr.cams[ki];
  const pi = lastAt(tr.people, t, (p) => p[0]);
  const people = pi < 0 ? null : tr.people[pi];
  const qi = lastAt(tr.pose, t, (p) => p[0]);
  const plan = tr.plan[lastAt(tr.plan, t, (p) => p.t)] ?? tr.plan[0] ?? null;
  const source = plan?.source ?? 'robot';

  const robots: Record<string, TwinLatest['robots'][string]> = {};
  if (qi >= 0) {
    const now = tr.pose[qi];
    let trail = tr.pose.slice(0, qi + 1);
    if (trail.length > TRAIL_MAX) { const step = trail.length / TRAIL_MAX; trail = Array.from({ length: TRAIL_MAX }, (_, k) => trail[Math.floor(k * step)]).concat([now]); }
    robots[source] = {
      id: `replay-${now[0]}`, atMs: null, ageMs: ms(now[0]),
      msg: { kind: 'robot_pose', source, ts_ms: null, xyz: [now[1], now[2], 0], yaw_deg: now[3], via: VIA[now[4]] ?? 'twin', inliers: null, trail: trail.map((p) => [p[1], p[2], 0] as const) },
    };
  }
  const peopleLabels = (people?.[1] ?? []).map(([x, y]) => ({ name: 'person', source: null, conf: null, xyz: [x, y, 0] as const }));
  const mi = lastAt(tr.movers ?? [], t, (m) => m[0]);
  const movers = mi < 0 ? null : (tr.movers ?? [])[mi];
  // 기록은 바뀔 때만 남는다 — 마지막 기록이 그 시각의 모습이다. 추적 물체도 장면 물체(이동 물체)로 되살린다(사람 칸의 나이에 묶이지 않게).
  const moverObjects = (movers?.[1] ?? []).filter((m) => m[3] >= 0 && m[3] < MOVER_KINDS.length).map(([x, y, r, k, name]) => ({
    id: null, state: (k === 0 ? 'mobile' : MOVER_KINDS[k]) as Exclude<MiniMover['kind'], 'track'>, xy: [x, y] as const, cls: name || null, area_m2: Math.PI * r * r, moved_m: null, robot: null,
  }));
  return {
    key: 'record', topId: 'record', topAtMs: null, quietMs: 0,
    map: cams === null ? null : { id: 'record-map', atMs: null, ageMs: ms(cams.t), msg: { kind: 'map', map_id: 'record', zone_id: null, seq: null, ts_ms: null, voxel_m: null, snapshot: false, sources: cams.sources } },
    coverage: cov === null ? null : { id: 'record-cov', atMs: null, ageMs: ms(tr.coverage[ci].t), msg: cov },
    labels: { id: 'record-labels', atMs: null, ageMs: people === null ? null : ms(people[0]), msg: { kind: 'labels', ts_ms: null, labels: peopleLabels, tracks: [], views: cams?.views ?? [] } },
    hud: null,
    // 이동 장애물 — 기록 때 이미 이 로봇과 오래된 것을 뺐다.
    objects: movers === null ? null : { id: 'record-objects', atMs: null, ageMs: 0, msg: { kind: 'objects', ts_ms: null, objects: moverObjects } },
    robots,
  };
}

const recordedBackdrops = new WeakMap<TrackBackdrop, Backdrop | null>();

/** 그 시각의 실물 바탕(그 전 마지막 한 장). 없으면 null. 푼 것은 기억해 둔다(재생 중 다시 풀지 않게). */
export function backdropAt(tr: BlindTrack, t: number): Backdrop | null {
  const list = tr.backdrops ?? [];
  const i = lastAt(list, t, (b) => b.t);
  if (i < 0) return null;
  const rec = list[i];
  if (!recordedBackdrops.has(rec)) recordedBackdrops.set(rec, backdropOfRecord(rec, `rec-${rec.t}`));
  return recordedBackdrops.get(rec) ?? null;
}

/** 그 시각의 계획 — 위치 · 꼬리는 트윈 칸(`twinAt` 의 robots)이 그린다. 계획 기록이 아직 없으면 null. */
export function runAt(tr: BlindTrack, t: number): BlindRun | null {
  const i = lastAt(tr.plan, t, (p) => p.t);
  if (i < 0) return null;
  const p = tr.plan[i];
  return {
    runKey: tr.runKey, missionId: tr.missionId, phase: p.phase, device: p.device, source: p.source,
    clusters: p.clusters, target: p.target, view: p.view, path: p.path, dropped: p.dropped,
    discs: p.discs.map((d) => ({ ...d, untilMs: 0, cause: 'person' as const, label: null })),
    pose: null, trail: [], attempt: p.attempt, ask: null, filled: p.filled, note: null, cycle: p.cycle, visits: [], nextDueS: null,
  };
}
