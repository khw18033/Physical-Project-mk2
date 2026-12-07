/**
 * src/blindspot/twinBackdrop.ts (261207 신설 — 트윈 요약 맵의 실물 바탕 · 맵 확정 명령)
 *
 * **실물 바탕.** 개발 서버 창구 `/vision-stream/twin-backdrop` 이 data_stream 트윈 지도 snapshot 을 위에서 본 5 cm 칸 그림으로
 * 줄여 준다(`scripts/twin-backdrop.mjs`). 칸마다 RGBH 네 바이트 — 색과 가장 높은 점의 높이(0 = 점 없음).
 * 5 초마다 묻되 `since` 를 주어 그림이 바뀌었을 때만 받는다. 요약 맵이 떠 있고 「실물 바탕」이 켜졌을 때만 붙잡는다.
 *
 * **어긋난 칸.** 트윈 coverage 가 장애물로 본 칸 가운데, 실물 점이 바닥 가까이(35 cm 아래)에만 있는 칸이다.
 * 360 깊이 지도는 멀수록 바닥이 떠 보여 빈 바닥을 장애물로 잡는다(261204 실측). 그런 칸일 수 있다는 표시이지 판정이 아니다
 * — 낮은 상자도 여기에 든다.
 *
 * **맵 확정 · 거절.** 창구 `/vision-stream/twin-map-cmd`(POST)가 `twin_map_cmd:<구역>` 에 명령을 넣는다(`scripts/twin-map-cmd.mjs`).
 * 결과는 러너가 맵을 저장할 때(기본 120 초) twin_stream 의 `map_confirmed` 로 온다 — 요약(`twinStore`)이 그것을 받는다.
 */

import { useSyncExternalStore } from 'react';
import { visionRedisUrl } from '../vision/visionClient.ts';
import { holdTwin, twinState } from './twinStore.ts';
import type { TwinCoverageMsg } from './twinTypes.ts';

export const BACKDROP_POLL_MS = 5000;
/** 어긋난 칸: 이 높이(m)보다 높은 점이 하나도 없으면 「바닥 가까이에만 점」. */
export const LOW_TOP_M = 0.35;
/** 어긋난 칸: 칸 안에 점 있는 5 cm 칸이 이만큼은 있어야 본다(점이 거의 없는 칸은 모른다). */
export const LOW_MIN_SUB = 4;

export type Backdrop = {
  id: string;
  mapId: string | null;
  cell: number;
  x0: number;
  y0: number;
  nx: number;
  ny: number;
  points: number;
  /** 칸마다 RGBH. */
  bytes: Uint8Array;
  /** 스트림 시계로 잰 나이(받은 순간). */
  ageMs: number | null;
  receivedAtMs: number;
};

/** 높이 바이트 → m (점 없으면 null). `scripts/twin-backdrop.mjs` 와 같은 식. */
export const byteHeight = (b: number): number | null => (b === 0 ? null : (b - 1) / 100 - 0.1);

function b64bytes(text: string): Uint8Array {
  const raw = globalThis.atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}
function bytesB64(bytes: Uint8Array): string {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return globalThis.btoa(raw);
}

/** 창구 답 → 바탕. 모양이 아니면 null. */
export function decodeBackdrop(body: unknown, receivedAtMs = Date.now()): Backdrop | null {
  if (body === null || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const nx = n(b.nx), ny = n(b.ny), cell = n(b.cell), x0 = n(b.x0), y0 = n(b.y0);
  if (typeof b.id !== 'string' || typeof b.data !== 'string' || nx === null || ny === null || cell === null || x0 === null || y0 === null || nx <= 0 || ny <= 0 || cell <= 0) return null;
  let bytes: Uint8Array;
  try { bytes = b64bytes(b.data); } catch { return null; }
  if (bytes.length !== nx * ny * 4) return null;
  return {
    id: b.id, mapId: typeof b.mapId === 'string' ? b.mapId : null, cell, x0, y0, nx, ny,
    points: n(b.points) ?? 0, bytes, ageMs: n(b.ageMs), receivedAtMs,
  };
}

/**
 * 어긋난 칸 — coverage 칸 번호 목록. 장애물로 본 칸 가운데 실물 점이 `LOW_MIN_SUB` 칸 넘게 있고
 * 그 점이 모두 `LOW_TOP_M` 아래인 칸. 지도가 다르면(바탕이 다른 map_id) 부르는 쪽이 넘기지 않는다.
 */
export function lowObstacleCells(cov: TwinCoverageMsg, bd: Pick<Backdrop, 'cell' | 'x0' | 'y0' | 'nx' | 'ny' | 'bytes'>, topM = LOW_TOP_M, minSub = LOW_MIN_SUB): number[] {
  const out: number[] = [];
  if (cov.occupied === null) return out;
  for (let i = 0; i < cov.nx * cov.ny; i += 1) {
    if (!cov.occupied[i]) continue;
    const cx0 = cov.x0 + (i % cov.nx) * cov.cell_m;
    const cy0 = cov.y0 + Math.floor(i / cov.nx) * cov.cell_m;
    const ix0 = Math.max(0, Math.floor((cx0 - bd.x0) / bd.cell + 1e-6));
    const ix1 = Math.min(bd.nx - 1, Math.ceil((cx0 + cov.cell_m - bd.x0) / bd.cell - 1e-6) - 1);
    const iy0 = Math.max(0, Math.floor((cy0 - bd.y0) / bd.cell + 1e-6));
    const iy1 = Math.min(bd.ny - 1, Math.ceil((cy0 + cov.cell_m - bd.y0) / bd.cell - 1e-6) - 1);
    let seen = 0;
    let tall = false;
    for (let iy = iy0; iy <= iy1 && !tall; iy += 1) {
      for (let ix = ix0; ix <= ix1; ix += 1) {
        const h = byteHeight(bd.bytes[(iy * bd.nx + ix) * 4 + 3]);
        if (h === null) continue;
        seen += 1;
        if (h >= topM) { tall = true; break; }
      }
    }
    if (!tall && seen >= minSub) out.push(i);
  }
  return out;
}

/** 칸을 `factor` 배로 성기게(가장 높은 점을 남긴다) — 임무 이력에 실을 때(`blindTrack.ts`). */
export function coarsenBackdrop(bd: Pick<Backdrop, 'cell' | 'x0' | 'y0' | 'nx' | 'ny' | 'bytes'>, factor: number): { cell: number; x0: number; y0: number; nx: number; ny: number; data: string } {
  const nx = Math.ceil(bd.nx / factor), ny = Math.ceil(bd.ny / factor);
  const out = new Uint8Array(nx * ny * 4);
  for (let iy = 0; iy < bd.ny; iy += 1) {
    for (let ix = 0; ix < bd.nx; ix += 1) {
      const src = (iy * bd.nx + ix) * 4;
      const h = bd.bytes[src + 3];
      if (h === 0) continue;
      const dst = (Math.floor(iy / factor) * nx + Math.floor(ix / factor)) * 4;
      if (h <= out[dst + 3]) continue;
      out.set(bd.bytes.subarray(src, src + 4), dst);
    }
  }
  return { cell: bd.cell * factor, x0: bd.x0, y0: bd.y0, nx, ny, data: bytesB64(out) };
}

/** 기록한 것 → 바탕 (다시보기). */
export function backdropOfRecord(rec: { cell: number; x0: number; y0: number; nx: number; ny: number; data: string; mapId?: string | null }, id: string): Backdrop | null {
  return decodeBackdrop({ ...rec, id, points: 0 }, 0);
}

// ── 그림 (브라우저) ─────────────────────────────────────────────────────────

const urls = new WeakMap<Uint8Array, string>();

/**
 * 화면에 깔 그림 주소. 지도 +x 가 위, +y 가 왼쪽이라 그림 열 0 = 가장 큰 y, 행 0 = 가장 큰 x 다(`frame.ts` `toScreen`).
 * 캔버스가 없으면(검사) null.
 */
export function backdropImageUrl(bd: Backdrop): string | null {
  const have = urls.get(bd.bytes);
  if (have !== undefined) return have;
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = bd.ny;
  canvas.height = bd.nx;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return null;
  const img = ctx.createImageData(bd.ny, bd.nx);
  for (let ix = 0; ix < bd.nx; ix += 1) {
    for (let iy = 0; iy < bd.ny; iy += 1) {
      const src = (iy * bd.nx + ix) * 4;
      if (bd.bytes[src + 3] === 0) continue;
      const dst = ((bd.nx - 1 - ix) * bd.ny + (bd.ny - 1 - iy)) * 4;
      img.data[dst] = bd.bytes[src];
      img.data[dst + 1] = bd.bytes[src + 1];
      img.data[dst + 2] = bd.bytes[src + 2];
      img.data[dst + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const url = canvas.toDataURL();
  urls.set(bd.bytes, url);
  return url;
}

// ── 설정 (이 브라우저에 남는다) ─────────────────────────────────────────────

export type BackdropSettings = { show: boolean; opacity: number; cells: boolean; ghost: boolean };
const SET_KEY = 'viz.twin.backdrop';
const DEFAULTS: BackdropSettings = { show: true, opacity: 0.85, cells: true, ghost: true };
let settings: BackdropSettings = (() => {
  try {
    const raw = globalThis.localStorage?.getItem(SET_KEY);
    if (!raw) return DEFAULTS;
    const v = JSON.parse(raw) as Partial<BackdropSettings>;
    return {
      show: typeof v.show === 'boolean' ? v.show : DEFAULTS.show,
      opacity: typeof v.opacity === 'number' && v.opacity >= 0.1 && v.opacity <= 1 ? v.opacity : DEFAULTS.opacity,
      cells: typeof v.cells === 'boolean' ? v.cells : DEFAULTS.cells,
      ghost: typeof v.ghost === 'boolean' ? v.ghost : DEFAULTS.ghost,
    };
  } catch { return DEFAULTS; }
})();
const listeners = new Set<() => void>();
const notify = () => { for (const l of listeners) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export function backdropSettings(): BackdropSettings { return settings; }
export function setBackdropSettings(patch: Partial<BackdropSettings>): void {
  settings = { ...settings, ...patch };
  try { globalThis.localStorage?.setItem(SET_KEY, JSON.stringify(settings)); } catch { /* 이 화면에서만 쓴다 */ }
  notify();
}
export function useBackdropSettings(): BackdropSettings {
  return useSyncExternalStore(subscribe, backdropSettings, backdropSettings);
}

// ── 받기 ────────────────────────────────────────────────────────────────────

export type BackdropState = { backdrop: Backdrop | null; error: string | null; none: boolean };
let state: BackdropState = { backdrop: null, error: null, none: false };
let holds = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let inFlight = false;
let lastKey = '';
type Fetcher = (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
let fetcher: Fetcher = (url, init) => globalThis.fetch(url, init);

export function backdropState(): BackdropState { return state; }
/** 바탕 · 설정 · 명령이 바뀌면 부른다(`blindTrack.ts` 가 기록하려고 구독). */
export function subscribeBackdrop(listener: () => void): () => void { return subscribe(listener); }
export function useBackdrop(): BackdropState {
  return useSyncExternalStore(subscribe, backdropState, backdropState);
}

export function backdropUrl(redis: string, zone: string, since: string | null): string {
  return `/vision-stream/twin-backdrop?redis=${encodeURIComponent(redis)}&zone=${encodeURIComponent(zone)}${since === null ? '' : `&since=${encodeURIComponent(since)}`}`;
}

/** 한 번 묻는다. 검사가 직접 부른다. */
export async function pollBackdrop(nowMs: () => number = Date.now): Promise<void> {
  if (inFlight) return;
  const redis = visionRedisUrl();
  const zone = twinState().zone;
  if (redis === null) { state = { ...state, error: null }; notify(); return; }
  const key = `${redis}|${zone}`;
  // 다른 Redis · 구역이면 쥔 그림을 버린다 — 다른 지도다.
  if (key !== lastKey) { lastKey = key; state = { backdrop: null, error: null, none: false }; }
  inFlight = true;
  try {
    const response = await fetcher(backdropUrl(redis, zone, state.backdrop?.id ?? null));
    const body = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (lastKey !== key) return;
    if (!response.ok) { state = { ...state, error: typeof body?.error === 'string' ? body.error : `HTTP ${response.status}` }; return; }
    if (body !== null && body.same === true && state.backdrop !== null) {
      const ageMs = typeof body.ageMs === 'number' ? body.ageMs : null;
      if (ageMs !== state.backdrop.ageMs || state.error !== null) state = { ...state, error: null, backdrop: { ...state.backdrop, ageMs, receivedAtMs: nowMs() } };
      return;
    }
    if (body !== null && body.id === null) { state = { backdrop: null, error: null, none: true }; return; }
    const bd = decodeBackdrop(body, nowMs());
    state = bd === null ? { ...state, error: 'shape' } : { backdrop: bd, error: null, none: false };
  } catch (error) {
    state = { ...state, error: error instanceof Error ? error.message : String(error) };
  } finally {
    inFlight = false;
    notify();
  }
}

function ensureTimer(): void {
  if (holds > 0 && timer === null) { void pollBackdrop(); timer = setInterval(() => { void pollBackdrop(); }, BACKDROP_POLL_MS); }
  else if (holds <= 0 && timer !== null) { clearInterval(timer); timer = null; }
}

/** 보는 동안 붙잡는다 — 바탕을 받으려면 요약(`twinStore`)도 돌아야 나이가 맞는다. */
export function holdBackdrop(): () => void {
  holds += 1;
  const releaseTwin = holdTwin();
  ensureTimer();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds = Math.max(0, holds - 1);
    releaseTwin();
    ensureTimer();
  };
}

// ── 맵 확정 · 거절 ──────────────────────────────────────────────────────────

export type MapCmd = { cmd: 'confirm' | 'reject'; map_id: string | null; by: string; note: string; expect_work_saved_at_ms?: number };
/** 보낸 명령 — `id` 는 Redis 가 준 항목 id(같은 Redis 시계라 결과 항목 id 와 견줄 수 있다). */
export type MapCmdSent = { cmd: MapCmd; id: string | null; sentAtMs: number; error: string | null; sending: boolean };
let sent: MapCmdSent | null = null;
const BY_KEY = 'viz.twin.mapBy';

export function mapCmdSent(): MapCmdSent | null { return sent; }
export function useMapCmdSent(): MapCmdSent | null {
  return useSyncExternalStore(subscribe, mapCmdSent, mapCmdSent);
}
export function rememberedBy(): string {
  try { return globalThis.localStorage?.getItem(BY_KEY) ?? ''; } catch { return ''; }
}

/** 명령을 보낸다. 결과는 나중에 `map_confirmed` 로 온다. */
export async function sendMapCmd(cmd: MapCmd, nowMs: () => number = Date.now): Promise<void> {
  const redis = visionRedisUrl();
  if (redis === null) { sent = { cmd, id: null, sentAtMs: nowMs(), error: 'noRedis', sending: false }; notify(); return; }
  try { globalThis.localStorage?.setItem(BY_KEY, cmd.by); } catch { /* 이번만 */ }
  sent = { cmd, id: null, sentAtMs: nowMs(), error: null, sending: true };
  notify();
  try {
    const zone = twinState().zone;
    const response = await fetcher(`/vision-stream/twin-map-cmd?redis=${encodeURIComponent(redis)}&zone=${encodeURIComponent(zone)}`, {
      method: 'POST', body: JSON.stringify(cmd), headers: { 'Content-Type': 'application/json' },
    });
    const body = await response.json().catch(() => null) as Record<string, unknown> | null;
    sent = response.ok && typeof body?.id === 'string'
      ? { cmd, id: body.id, sentAtMs: nowMs(), error: null, sending: false }
      : { cmd, id: null, sentAtMs: nowMs(), error: typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`, sending: false };
  } catch (error) {
    sent = { cmd, id: null, sentAtMs: nowMs(), error: error instanceof Error ? error.message : String(error), sending: false };
  }
  notify();
}

/** 검사가 부른다. */
export function resetBackdropStore(next?: { fetcher?: Fetcher }): void {
  if (timer !== null) { clearInterval(timer); timer = null; }
  holds = 0;
  inFlight = false;
  lastKey = '';
  fetcher = next?.fetcher ?? ((url, init) => globalThis.fetch(url, init));
  state = { backdrop: null, error: null, none: false };
  sent = null;
  notify();
}
