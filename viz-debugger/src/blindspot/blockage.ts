/**
 * src/blindspot/blockage.ts (261203 신설 — 사각지대 탐지 · 계획서 §5-2)
 *
 * **길이 막혔나.** 둘 중 하나면 막힘이다.
 *
 *   ① 로봇 앞 카메라 — AI 서버 장애물 판정(`autodrive/obstacle.ts`)의 `has_near_obstacle` 이고 거리 < `FRONT_STOP_M`.
 *      빠르지만(0.5 초) 위치가 거칠다. **멈추는 판단은 주로 이것**이다.
 *   ② 트윈 사람 위치 — `labels` 의 tracks · labels 중 사람(`person`)이 남은 경로 앞 `LOOKAHEAD_M` 안에서 경로에 `PATH_CLEAR_M` 보다 가깝다.
 *      탐지 간격이 길 수 있어(10~20 초) 미리 피하는 데(계획에서 칸 막기) 주로 쓴다.
 *
 * 막힌 자리는 「일시 막힘 원」(반지름 `DISC_R_M`, `DISC_TTL_MS` 동안)으로 남겨 재탐색이 피해 간다. 순수 함수만.
 */

import { advance, dist, type P2 } from './frame.ts';
import type { Disc } from './plan.ts';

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

export type Front = {
  near: boolean | null;
  /** 가장 가까운 검출까지(m). 모르면 null. */
  distanceM: number | null;
  name: string | null;
  receivedAtMs: number;
};

export type Person = { x: number; y: number; name: string; source: string | null };

export type TimedDisc = Disc & { untilMs: number; cause: 'front' | 'person'; label: string | null };

export type Block =
  | { blocked: false }
  | { blocked: true; cause: 'front' | 'person'; distanceM: number | null; label: string | null; disc: TimedDisc };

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
  let hit: { p: Person; along: number } | null = null;
  for (const p of people) {
    if (!isPerson(p.name)) continue;
    let near = Infinity;
    for (let k = 1; k < ahead.length; k += 1) near = Math.min(near, segDist(p, ahead[k - 1], ahead[k]));
    if (ahead.length === 1) near = dist(p, ahead[0]);
    if (near >= PATH_CLEAR_M) continue;
    const along = dist(p, pose);
    if (hit === null || along < hit.along) hit = { p, along };
  }
  if (hit !== null) {
    return {
      blocked: true, cause: 'person', distanceM: Number(hit.along.toFixed(2)), label: hit.p.name,
      disc: { x: hit.p.x, y: hit.p.y, r: DISC_R_M, untilMs: nowMs + DISC_TTL_MS, cause: 'person', label: hit.p.name },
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
