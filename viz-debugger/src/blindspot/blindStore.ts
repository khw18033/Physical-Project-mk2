/**
 * src/blindspot/blindStore.ts (261203 신설 — 사각지대 탐지)
 *
 * **지금 판의 계획 상태** — 실행기(`physical/blindRun.ts`)가 쓰고, 요약 미니맵 · 노드 상세가 읽는다.
 * 경로 · 버린 경로 · 일시 막힘 · 목표 · 로봇 추정 위치처럼 트윈 스트림에 없는 것(가시화가 계산한 것)만 든다.
 * 사람이 고르는 것(막혔을 때의 선택 · 시작 위치 찍기)도 여기 둔다 — 화면은 실행기 모듈을 끌어오지 않는다.
 */

import { useSyncExternalStore } from 'react';
import type { P2 } from './frame.ts';
import type { TimedDisc } from './blockage.ts';
import type { Cluster, Viewpoint } from './plan.ts';

export type BlindPhase = 'idle' | 'connect' | 'pose' | 'plan' | 'move' | 'blocked' | 'replan' | 'detour' | 'ask' | 'look' | 'confirm' | 'watch' | 'done' | 'failed' | 'stopped';

export type BlindRun = {
  runKey: number;
  missionId: string;
  phase: BlindPhase;
  /** 모는 로봇(장치 id)과 트윈 소스 이름. */
  device: string | null;
  source: string | null;
  clusters: readonly Pick<Cluster, 'id' | 'center' | 'areaM2' | 'kind'>[];
  target: { id: string; center: P2; areaM2: number; cellsAt: readonly P2[] } | null;
  view: Viewpoint | null;
  /** 지금 따라가는 경로(첫 점 = 계획한 순간의 로봇 자리). */
  path: readonly P2[];
  /** 재탐색으로 버린 경로들 — 미니맵이 회색 점선으로. */
  dropped: readonly (readonly P2[])[];
  discs: readonly TimedDisc[];
  /** 실행기가 쓰는 로봇 위치(트윈 위치가 늦으면 명령으로 셈한 위치). */
  pose: (P2 & { yawDeg: number; via: 'twin' | 'odom' | 'dead' | 'manual' }) | null;
  /** 지나온 길(실행기 추정). */
  trail: readonly P2[];
  attempt: number;
  /** 사람에게 묻는 중이면 그 사유. */
  ask: { key: string; vars?: Record<string, string | number> } | null;
  filled: number | null;
  note: { key: string; vars?: Record<string, string | number> } | null;
  /** 몇 바퀴째인가(T-D0 부터 다시 돈 횟수 + 1). */
  cycle: number;
  /** 사각지대마다 마지막으로 가 본 때(이 노트북 시계). 재탐색 감시(T-D12)가 이것으로 고른다. */
  visits: readonly BlindVisit[];
  /** 감시 중이면 다음 재탐색까지 남은 초. 모르면 null. */
  nextDueS: number | null;
};

export type BlindVisit = { id: string; center: P2; atMs: number; filled: number | null; ok: boolean };

let run: BlindRun | null = null;
const listeners = new Set<() => void>();

export function blindRun(): BlindRun | null { return run; }
export function setBlindRun(next: BlindRun | null): void {
  run = next;
  for (const listener of listeners) listener();
}
export function patchBlindRun(patch: Partial<BlindRun>): void {
  if (run === null) return;
  setBlindRun({ ...run, ...patch });
}
export function subscribeBlindRun(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useBlindRun(): BlindRun | null {
  return useSyncExternalStore(subscribeBlindRun, blindRun, blindRun);
}

// ── 사람이 고르는 것 ──────────────────────────────────────────────────────────

export type BlindChoice = 'retry' | 'next' | 'abort' | 'finish';
let choice: BlindChoice | null = null;
/** 막혀 길이 없을 때 사람이 누른 것(`finish` 는 감시 중 「순찰 끝내기」). 실행기가 읽고 비운다. */
export function chooseBlind(next: BlindChoice): void { choice = next; for (const l of listeners) l(); }
export function takeBlindChoice(): BlindChoice | null { const c = choice; choice = null; return c; }

/** 위치 특정이 안 될 때 사람이 미니맵에서 찍은 시작 자세. */
let manual: (P2 & { yawDeg: number }) | null = null;
export function setManualStart(next: (P2 & { yawDeg: number }) | null): void { manual = next; for (const l of listeners) l(); }
export function manualStart(): (P2 & { yawDeg: number }) | null { return manual; }
export function useManualStart(): (P2 & { yawDeg: number }) | null {
  return useSyncExternalStore(subscribeBlindRun, manualStart, manualStart);
}

// ── 실행기가 일부러 멈춘 명령 ─────────────────────────────────────────────────
// 막힘으로 걷던 걸음을 멈추면(abort) 로봇은 그 걸음을 실패로 끝낸다. 그것은 고장이 아니라 판단이라
// 「태스크 실패」 알림을 띄우지 않는다(`robotBridge.ts`).
const halted = new Set<string>();
export function markBlindHalted(commandId: string): void { if (commandId !== '') halted.add(commandId); }
export function wasBlindHalted(commandId: string): boolean { return halted.has(commandId); }

// ── 노드마다 마지막으로 칠한 값 ────────────────────────────────────────────────
// 노드 상세(`BlindSpotViews.tsx`)가 사유 · 수치를 사람 말로 그린다. 기록 열에도 같은 값이 사건 payload 로 들어간다.

export type BlindTaskNote = { status: string; attempt: number; payload: Readonly<Record<string, unknown>> };
let tasks: Readonly<Record<string, BlindTaskNote>> = {};
export function noteBlindTask(taskId: string, note: BlindTaskNote): void {
  tasks = { ...tasks, [taskId]: note };
  for (const l of listeners) l();
}
export function blindTasks(): Readonly<Record<string, BlindTaskNote>> { return tasks; }
export function useBlindTasks(): Readonly<Record<string, BlindTaskNote>> {
  return useSyncExternalStore(subscribeBlindRun, blindTasks, blindTasks);
}

// ── 「지도 장애물 덜 믿기」 스위치 (261204) ──────────────────────────────────────
// 켜면 트윈이 장애물로 본 칸도 지나가고 그 자리에서 사각지대를 본다(plan.ts `soft`). 이 브라우저에 남는다.
const SOFT_KEY = 'viz.blind.softOccupied';
let soft = (() => { try { return globalThis.localStorage?.getItem(SOFT_KEY) === '1'; } catch { return false; } })();
export function softOccupied(): boolean { return soft; }
export function setSoftOccupied(next: boolean): void {
  soft = next;
  try { globalThis.localStorage?.setItem(SOFT_KEY, next ? '1' : '0'); } catch { /* 저장 못 해도 이번 판에는 쓴다 */ }
  for (const l of listeners) l();
}
export function useSoftOccupied(): boolean {
  return useSyncExternalStore(subscribeBlindRun, softOccupied, softOccupied);
}

// ── 「이동 장애물 미리 피하기」 스위치 (261207) ──────────────────────────────────
// 켜면 경로를 셀 때부터 지금 보이는 이동 장애물(사람 · 추적 물체 · 움직인 장면 물체) 둘레를 막는다. 끄면 만났을 때만 피한다.
// 멈춘 이동 물체는 트윈이 60 초 기억해서 그동안 길을 막을 수 있다 — 그래서 기본은 끔. 이 브라우저에 남는다.
const AVOID_KEY = 'viz.blind.avoidMovers';
let avoid = (() => { try { return globalThis.localStorage?.getItem(AVOID_KEY) === '1'; } catch { return false; } })();
export function avoidMovers(): boolean { return avoid; }
export function setAvoidMovers(next: boolean): void {
  avoid = next;
  try { globalThis.localStorage?.setItem(AVOID_KEY, next ? '1' : '0'); } catch { /* 저장 못 해도 이번 판에는 쓴다 */ }
  for (const l of listeners) l();
}
export function useAvoidMovers(): boolean {
  return useSyncExternalStore(subscribeBlindRun, avoidMovers, avoidMovers);
}

/** 판이 끝나거나 새로 시작할 때. */
export function resetBlindChoices(): void { choice = null; manual = null; tasks = {}; halted.clear(); }
