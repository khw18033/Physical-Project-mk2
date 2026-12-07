/**
 * src/blindspot/blockage.ts (261203 신설 — 사각지대 탐지 · 계획서 §5-2)
 *
 * **길이 막혔나.** 둘 중 하나면 막힘이다.
 *
 *   ① 로봇 앞 카메라 — AI 서버 장애물 판정(`autodrive/obstacle.ts`)의 `has_near_obstacle` 이고 거리 < `FRONT_STOP_M`.
 *      빠르지만(0.5 초) 위치가 거칠다. **멈추는 판단은 주로 이것**이다.
 *   ② 트윈 이동 장애물 — 남은 경로 앞 `LOOKAHEAD_M` 안에서 경로에 `PATH_CLEAR_M`(+ 물체가 사람보다 크면 그만큼) 보다 가깝다.
 *      이동 장애물(`isMover`)은 셋이다(261207 「이동 장애물」 계획 — 처음엔 사람만이었다).
 *        - 사람(`labels` 의 탐지 · 추적 중 이름이 사람)
 *        - 추적 물체(`labels.tracks`, 이름과 상관없이 — 추적하는 것은 움직이는 것이다)
 *        - 장면 물체(`objects`) 중 이동 중 · 이동 물체. 「머묾」은 맵에만 그리고 여기 넣지 않는다(잡음이 많고 앞 카메라가 막는다)
 *      탐지 간격이 길 수 있어(2~20 초) 미리 피하는 데(계획에서 칸 막기) 주로 쓴다.
 *
 * 막힌 자리는 「일시 막힘 원」(반지름 `DISC_R_M`, `DISC_TTL_MS` 동안)으로 남겨 재탐색이 피해 간다. 순수 함수만.
 */

import { advance, dist, type P2 } from './frame.ts';
import type { Disc } from './plan.ts';
import type { TwinLatest } from './twinTypes.ts';

export const FRONT_STOP_M = 0.8;
export const LOOKAHEAD_M = 2.0;
export const PATH_CLEAR_M = 0.6;
export const DISC_R_M = 0.6;
export const DISC_TTL_MS = 15_000;
/** 이보다 오래된 사람 위치는 안 쓴다(스트림 시계). */
export const PERSON_MAX_AGE_MS = 3_000;
/** 이보다 오래된 앞 카메라 값은 안 쓴다(이 노트북 시계). */
export const FRONT_MAX_AGE_MS = 2_000;
export const PERSON_NAMES: readonly string[] = ['person', 'people', 'human'];
/** 장면 물체(objects)는 360 깊이가 2~5 초에 한 장이라 사람 위치보다 늦게 온다 — 이보다 오래된 것은 안 쓴다. */
export const OBJECT_MAX_AGE_MS = 8_000;
/** 사람 몸 반지름으로 치는 값. 이동 장애물이 이보다 크면 비켜 갈 거리 · 막힘 원을 그만큼 늘린다. */
export const MOVER_BODY_R = 0.3;
/** 장면 물체 반지름 상한 — 덩어리가 잘못 이어져 방만 해져도 길을 다 막지 않게. */
export const MOVER_R_MAX = 1.2;

export type Front = {
  near: boolean | null;
  /** 가장 가까운 검출까지(m). 모르면 null. */
  distanceM: number | null;
  name: string | null;
  receivedAtMs: number;
};

/**
 * 트윈이 본 것 하나. `kind` 가 없으면 탐지 이름(labels)이다 — 그때는 이름이 사람일 때만 이동 장애물이다.
 * `r` — 몸 반지름(m). 모르면 사람 크기(`MOVER_BODY_R`).
 */
export type Mover = { x: number; y: number; name: string; source: string | null; kind?: 'track' | 'object'; r?: number };
/** 옛 이름 — 처음엔 사람만 봤다. */
export type Person = Mover;

export type BlockCause = 'front' | 'person' | 'mover';
export type TimedDisc = Disc & { untilMs: number; cause: BlockCause; label: string | null };

export type Block =
  | { blocked: false }
  | { blocked: true; cause: BlockCause; distanceM: number | null; label: string | null; disc: TimedDisc };

/** 점 p 에서 선분 ab 까지 거리. */
export function segDist(p: P2, a: P2, b: P2): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const L2 = vx * vx + vy * vy;
  const t = L2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / L2));
  return Math.hypot(p.x - (a.x + t * vx), p.y - (a.y + t * vy));
}

/** 경로를 지금 자리에서 앞 `ahead` m 만 잘라 낸다(첫 점 = 지금 자리). */
export function pathAhead(path: readonly P2[], from: P2, ahead = LOOKAHEAD_M): P2[] {
  if (path.length === 0) return [from];
  // 지금 자리에서 가장 가까운 구간부터
  let bestK = 0;
  let bestD = Infinity;
  for (let k = 1; k < path.length; k += 1) {
    const d = segDist(from, path[k - 1], path[k]);
    if (d < bestD) { bestD = d; bestK = k; }
  }
  const out: P2[] = [from];
  let left = ahead;
  let at = from;
  for (let k = Math.max(1, bestK); k < path.length && left > 0; k += 1) {
    const L = dist(at, path[k]);
    if (L >= left) {
      const t = left / L;
      out.push({ x: at.x + (path[k].x - at.x) * t, y: at.y + (path[k].y - at.y) * t });
      left = 0;
      break;
    }
    out.push(path[k]);
    left -= L;
    at = path[k];
  }
  return out;
}

export function isPerson(name: string): boolean {
  return PERSON_NAMES.includes(name.trim().toLowerCase());
}

/** 피해야 할 이동 장애물인가 — 사람이거나, 추적 물체이거나, 움직인 장면 물체. */
export function isMover(p: Mover): boolean {
  return isPerson(p.name) || p.kind === 'track' || p.kind === 'object';
}

/** 사람보다 큰 만큼(m). */
export function moverExtra(p: Mover): number {
  return Math.max(0, Math.min(MOVER_R_MAX, p.r ?? MOVER_BODY_R) - MOVER_BODY_R);
}

/** 이동 장애물 자리 원 — 「이동 장애물 미리 피하기」(261207)가 계획에 넣는다. 시간은 이번 계산에만 쓴다. */
export function moverDiscs(movers: readonly Mover[], nowMs: number): TimedDisc[] {
  return movers.filter(isMover).map((p) => ({
    x: p.x, y: p.y, r: DISC_R_M + moverExtra(p), untilMs: nowMs + 1, cause: isPerson(p.name) ? 'person' as const : 'mover' as const, label: p.name,
  }));
}

/**
 * 막힘 판정. `pose` 는 로봇 위치와 방향(지도 yaw), `path` 는 남은 경로(관측 지점까지).
 * 앞 카메라가 먼저다 — 둘 다 걸리면 앞 카메라 사유로 적는다.
 */
export function judgeBlock(input: {
  pose: P2 & { yawDeg: number };
  path: readonly P2[];
  people: readonly Person[];
  front: Front | null;
  nowMs: number;
  /** 관측 지점까지 남은 거리. 앞 검출이 그보다 멀면(목적지 너머의 가구 · 벽) 막힘으로 보지 않는다. */
  remainingM?: number;
}): Block {
  const { pose, people, front, nowMs } = input;
  const beyondGoal = front !== null && front.distanceM !== null && input.remainingM !== undefined && front.distanceM > input.remainingM + 0.15;
  if (front !== null && front.near === true && nowMs - front.receivedAtMs <= FRONT_MAX_AGE_MS && !beyondGoal
      && (front.distanceM === null || front.distanceM < FRONT_STOP_M)) {
    const ahead = front.distanceM ?? FRONT_STOP_M * 0.75;
    const at = advance(pose, pose.yawDeg, ahead + 0.2);
    return {
      blocked: true, cause: 'front', distanceM: front.distanceM, label: front.name,
      disc: { x: at.x, y: at.y, r: DISC_R_M, untilMs: nowMs + DISC_TTL_MS, cause: 'front', label: front.name },
    };
  }
  const ahead = pathAhead(input.path, pose);
  let hit: { p: Mover; along: number } | null = null;
  for (const p of people) {
    if (!isMover(p)) continue;
    let near = Infinity;
    for (let k = 1; k < ahead.length; k += 1) near = Math.min(near, segDist(p, ahead[k - 1], ahead[k]));
    if (ahead.length === 1) near = dist(p, ahead[0]);
    if (near >= PATH_CLEAR_M + moverExtra(p)) continue;
    const along = dist(p, pose);
    if (hit === null || along < hit.along) hit = { p, along };
  }
  if (hit !== null) {
    const cause: BlockCause = isPerson(hit.p.name) ? 'person' : 'mover';
    return {
      blocked: true, cause, distanceM: Number(hit.along.toFixed(2)), label: hit.p.name,
      disc: { x: hit.p.x, y: hit.p.y, r: DISC_R_M + moverExtra(hit.p), untilMs: nowMs + DISC_TTL_MS, cause, label: hit.p.name },
    };
  }
  return { blocked: false };
}

/** 아직 살아 있는 원만. */
export function liveDiscs(discs: readonly TimedDisc[], nowMs: number): TimedDisc[] {
  return discs.filter((d) => d.untilMs > nowMs);
}

/** 같은 자리(원 안)에 다시 걸리면 시간을 늘린다. 아니면 더한다. */
export function addDisc(discs: readonly TimedDisc[], next: TimedDisc): TimedDisc[] {
  const same = discs.findIndex((d) => Math.hypot(d.x - next.x, d.y - next.y) < d.r);
  if (same < 0) return [...discs, next];
  return discs.map((d, k) => (k === same ? { ...d, untilMs: Math.max(d.untilMs, next.untilMs) } : d));
}

/** 이 로봇 자리에서 이만큼 안의 (사람 아닌) 이동 장애물은 로봇 자신으로 본다. */
export const SELF_M = 0.6;
/** 장면 물체가 사람 · 추적 물체와 이만큼 가까우면 같은 것으로 보고 하나만 쓴다. */
const SAME_MOVER_M = 0.5;

/** 장면 물체 넓이 → 반지름(m). 모르면 사람 크기. */
export function objectRadius(areaM2: number | null): number {
  if (areaM2 === null || !(areaM2 > 0)) return MOVER_BODY_R;
  return Math.max(0.15, Math.min(MOVER_R_MAX, Math.sqrt(areaM2 / Math.PI)));
}

/**
 * 트윈이 본 것 — 막힘 판정 · 미리 피하기 · 맵이 쓴다. 스트림 시계로 신선한 것만.
 *   labels 의 탐지(이름 그대로, 사람일 때만 막는다) · 추적(사람이 아니면 `track`) · objects 중 이동 중 · 이동 물체(`object`)
 * `self` 는 이 로봇의 트윈 소스, `at` 은 지금 자리 — 이 로봇 자신은 뺀다.
 */
export function moversOf(twin: TwinLatest | null, opts: { self?: string | null; at?: P2 | null } = {}, maxAgeMs = PERSON_MAX_AGE_MS): Mover[] {
  const out: Mover[] = [];
  const labels = twin?.labels;
  if (labels && labels.ageMs !== null && labels.ageMs <= maxAgeMs) {
    for (const tr of labels.msg.tracks) out.push({ x: tr.xyz[0], y: tr.xyz[1], name: tr.name, source: tr.source, ...(isPerson(tr.name) ? {} : { kind: 'track' as const }) });
    for (const l of labels.msg.labels) out.push({ x: l.xyz[0], y: l.xyz[1], name: l.name, source: l.source });
  }
  const objects = twin?.objects;
  if (objects && objects.ageMs !== null && objects.ageMs <= OBJECT_MAX_AGE_MS) {
    const self = opts.self ?? null;
    for (const o of objects.msg.objects) {
      if (o.state !== 'moving' && o.state !== 'mobile') continue;
      if (self !== null && (o.robot === self || o.cls === self)) continue;
      const p = { x: o.xy[0], y: o.xy[1] };
      if (out.some((q) => isMover(q) && dist(q, p) < SAME_MOVER_M)) continue;
      out.push({ ...p, name: o.cls ?? 'object', source: null, kind: 'object', r: objectRadius(o.area_m2) });
    }
  }
  const at = opts.at ?? null;
  return at === null ? out : out.filter((p) => isPerson(p.name) || p.kind === undefined || dist(p, at) >= SELF_M);
}
