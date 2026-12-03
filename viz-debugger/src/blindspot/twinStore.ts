/**
 * src/blindspot/twinStore.ts (261203 신설 — 사각지대 탐지 · 계획서 §3 [B])
 *
 * **디지털 트윈의 kind 별 최신 값.** 개발 서버 창구 `/vision-stream/twin` 을 1 초마다 묻는다(`scripts/twin-redis-latest.mjs`).
 * 누가 보고 있을 때만 묻는다 — 요약 미니맵 노드가 떠 있거나 사각지대 탐지 판이 돌 때(`holdTwin`).
 *
 * Redis 주소는 연결 관리의 기존 칸(객체 탐지 상태판과 같은 `visionRedisUrl()`)을 쓴다. 새 칸을 만들지 않는다.
 * 구역은 런처가 띄우는 이름 `twin` 이 기본이고, 미니맵 확대에서 바꿀 수 있다(이 브라우저에만 남는다).
 */

import { useSyncExternalStore } from 'react';
import { t } from '../i18n/dict.ts';
import { visionRedisUrl } from '../vision/visionClient.ts';
import { isTwinLatest, type TwinLatest } from './twinTypes.ts';

export const TWIN_POLL_MS = 1000;
/** 런처(`75_twin.ps1`)가 러너에 주는 구역. */
export const TWIN_ZONE_DEFAULT = 'twin';
const ZONE_KEY = 'viz.twin.zone';
const ZONE_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type TwinState = {
  latest: TwinLatest | null;
  error: string | null;
  /** 마지막으로 받은 시각(이 브라우저 시계). */
  receivedAtMs: number | null;
  zone: string;
  redis: string | null;
};

type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

function readZone(): string {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(ZONE_KEY);
    return raw !== null && ZONE_RE.test(raw) ? raw : TWIN_ZONE_DEFAULT;
  } catch {
    return TWIN_ZONE_DEFAULT;
  }
}

let state: TwinState = { latest: null, error: null, receivedAtMs: null, zone: readZone(), redis: null };
const listeners = new Set<() => void>();
let holds = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let inFlight = false;
let fetcher: Fetcher = (url) => globalThis.fetch(url);
/** 검사 · 가짜 판이 갈아 끼우는 원천. 있으면 창구를 묻지 않는다. */
let override: (() => TwinLatest | null) | null = null;

function commit(next: TwinState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function twinState(): TwinState {
  if (override !== null) return { ...state, latest: override(), error: null };
  return state;
}
export function subscribeTwin(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useTwin(): TwinState {
  return useSyncExternalStore(subscribeTwin, () => (override !== null ? twinState() : state), () => state);
}

export function twinUrl(redis: string, zone: string): string {
  return `/vision-stream/twin?redis=${encodeURIComponent(redis)}&zone=${encodeURIComponent(zone)}`;
}

/** 구역을 바꾼다. 형식이 아니면 false. 받은 값은 비운다(다른 지도다). */
export function setTwinZone(zone: string): boolean {
  if (!ZONE_RE.test(zone)) return false;
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(ZONE_KEY, zone); } catch { /* 이 화면에서만 쓴다 */ }
  commit({ latest: null, error: null, receivedAtMs: null, zone, redis: state.redis });
  return true;
}

/** 한 번 묻는다. 검사가 직접 부른다. */
export async function pollTwin(nowMs: () => number = Date.now): Promise<void> {
  if (inFlight || override !== null) return;
  const redis = visionRedisUrl();
  if (redis === null) { commit({ ...state, redis: null, error: t('bs.twin.noRedis') }); return; }
  const zone = state.zone;
  inFlight = true;
  try {
    const response = await fetcher(twinUrl(redis, zone));
    let body: unknown = null;
    try { body = await response.json(); } catch { body = null; }
    if (state.zone !== zone) return;
    if (!response.ok) {
      const why = body !== null && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error : `HTTP ${response.status}`;
      commit({ ...state, redis, error: why });
      return;
    }
    if (!isTwinLatest(body)) { commit({ ...state, redis, error: t('bs.twin.shape') }); return; }
    commit({ latest: body, error: null, receivedAtMs: nowMs(), zone, redis });
  } catch (error) {
    commit({ ...state, redis, error: error instanceof Error ? error.message : String(error) });
  } finally {
    inFlight = false;
  }
}

function ensureTimer(): void {
  if (holds > 0 && timer === null) { void pollTwin(); timer = setInterval(() => { void pollTwin(); }, TWIN_POLL_MS); }
  else if (holds <= 0 && timer !== null) { clearInterval(timer); timer = null; }
}

/** 보는 동안 붙잡는다 — 돌려준 함수로 놓는다. */
export function holdTwin(): () => void {
  holds += 1;
  ensureTimer();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds = Math.max(0, holds - 1);
    ensureTimer();
  };
}

/** 검사가 부른다. */
export function resetTwinStore(next?: { fetcher?: Fetcher; source?: (() => TwinLatest | null) | null }): void {
  if (timer !== null) { clearInterval(timer); timer = null; }
  holds = 0;
  inFlight = false;
  fetcher = next?.fetcher ?? ((url) => globalThis.fetch(url));
  override = next?.source ?? null;
  state = { latest: null, error: null, receivedAtMs: null, zone: readZone(), redis: null };
  for (const listener of listeners) listener();
}
