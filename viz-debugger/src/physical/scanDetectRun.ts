/**
 * src/physical/scanDetectRun.ts (261123 신설 — 스캔 탐지를 data_stream 으로 · S3)
 *
 * **새 흐름(`robotFlow: 'scan-detect'`)의 순서.** 계획서 §2-2 · §2-3 그대로다.
 *
 * ```
 * T-A0  prepare → status 폴링(ready, 60초)          ┐ 둘 다 끝나야 돈다
 * T-A2  시작 방위(장치가 주면, 못 주면 모름)        ┘
 * T-A3  mark(0) → [turn 45 → 완료 → mark(45)] ×7 → turn 45 → 완료   (마지막 회전 뒤 mark 없음)
 * T-A5  finish → result 폴링(done | failed, 30초)
 * ```
 *
 * - `mark` 는 **해당 turn 의 완료 응답 뒤에만** 나간다. 완료가 안 오면(시간 초과 · 거절) 멈춘다 — 로봇이 어디를
 *   보는지 모르는 채로 다음 각도를 표시하면 안 된다.
 * - `mark` 가 「프레임 없음」이면 **그 각도에 서서 다시 낸다** (261202). 그림을 받아야 다음 회전으로 가고,
 *   한도(60초) 안에 못 받으면 판을 멈춘다. (전에는 그 각도만 비우고 회전을 계속했다.)
 * - 정지는 매 걸음 앞에서 본다. 멈추면 `cancel` 을 보내고 더 아무것도 안 낸다.
 *
 * **순수한 순서 제어다** — 창구 · 회전 · 방위 · 노드 칠하기 · 시계를 전부 받는다(`ScanRunDeps`). 화면 쪽 연결은
 * `scanDetectLink.ts` 가 하고, 검사(`verify:scan-detect`)는 가짜 창구 + 가짜 회전으로 이 함수를 그대로 돈다.
 */

import type { TaskStatus } from '../model/types.ts';
import type { ScanCall, ScanClient } from '../detect/scan/ScanClient.ts';
import type { ScanEvent, ScanStage } from '../detect/scan/scanStore.ts';
import type { ScanPrepareRequest, ScanResult, ScanTarget } from '../detect/scan/types.ts';

export const SCAN_PREPARE_LIMIT_MS = 60_000;
export const SCAN_RESULT_LIMIT_MS = 30_000;
export const SCAN_POLL_MS = 1000;
/**
 * 한 각도에서 그림을 기다리는 한도 · 다시 내는 간격 (261202). 실물 data_stream 의 targeted 결과가 15~25초 묶음으로 와서
 * `mark` 한 번에 프레임을 못 잡는 일이 잦았다 — 그 각도에 서서 다시 낸다. 준비 한도와 같은 60초.
 */
export const SCAN_MARK_LIMIT_MS = 60_000;
export const SCAN_MARK_RETRY_MS = 1000;
/** 준비가 `no_vision` 일 때 다시 청하는 한도 · 간격 (261202). 비전이 아예 없으면 이 한도 뒤 멈춘다. */
export const SCAN_NO_VISION_RETRY_MS = 30_000;
export const SCAN_NO_VISION_GAP_MS = 1000;
/** 준비 시간 초과 뒤 다시 청하는 횟수 (261202) — 첫 판의 모델 적재를 한 번 견딘다. */
export const SCAN_PREPARE_TIMEOUT_RETRIES = 1;

export type ScanRunSpec = {
  scanId: string;
  missionId: string;
  device: string;
  target: ScanTarget;
  query: string | null;
  queryKo: string | null;
  /** 번역을 버린 사유(261124) — 깨진 번역이라 query 를 비우고 query_ko 만 보냈다. 없으면 null. */
  queryNote?: string | null;
  steps: number;
  stepDeg: number;
  prepareLimitMs?: number;
  resultLimitMs?: number;
  pollMs?: number;
  /** 한 각도에서 그림을 기다리는 한도(ms) — 넘기면 판을 멈춘다. 기본 `SCAN_MARK_LIMIT_MS`. */
  markLimitMs?: number;
  /** 프레임 없음 뒤 mark 를 다시 내기까지(ms). 기본 `SCAN_MARK_RETRY_MS`. */
  markRetryMs?: number;
  /** 준비 `no_vision` 을 다시 청하는 한도(ms). 기본 `SCAN_NO_VISION_RETRY_MS`. 0 이면 다시 청하지 않는다. */
  noVisionRetryMs?: number;
  /** 그 간격(ms). 기본 `SCAN_NO_VISION_GAP_MS`. */
  noVisionGapMs?: number;
  /** 준비 시간 초과 뒤 다시 청하는 횟수. 기본 `SCAN_PREPARE_TIMEOUT_RETRIES`. */
  prepareTimeoutRetries?: number;
};

/** data_stream 에 낸 요청 한 건 — 명령 기록에 남긴다(노드는 T-A0 · T-A4-n · T-A5). */
export type ScanCallRecord = {
  taskId: string;
  call: 'prepare' | 'mark' | 'finish' | 'cancel';
  body: Record<string, unknown>;
  ok: boolean;
  answer: string;
  angleIndex?: number;
};

export type TurnOutcome = { ok: true } | { ok: false; reason: string };

export type ScanRunDeps = {
  client: ScanClient;
  /** `turn` 하나를 보내고 **완료 응답까지** 기다린다. */
  turn(deg: number, angleIndex: number): Promise<TurnOutcome>;
  /** 시작 방위를 기다린다(T-A2). 못 주는 장치면 null. */
  startHeading(): Promise<number | null>;
  /** 지금 방위. 못 주면 null. */
  heading(): number | null;
  /** 노드 칠하기. */
  emit(taskId: string, status: TaskStatus, payload?: Record<string, unknown>): void;
  /** 상태 저장소로 가는 사건. */
  event(event: ScanEvent): void;
  record(entry: ScanCallRecord): void;
  stopped(): boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
};

export type ScanRunOutcome =
  | { ok: true; scanId: string; result: ScanResult; headingStartDeg: number | null; headingEndDeg: number | null }
  | { ok: false; stage: ScanStage; code: string; detail: string };

/** 각도 칸 노드 이름 — 옛 흐름과 같다. */
export const angleTaskId = (index: number) => `T-A4-${index}`;

const describe = <T>(call: ScanCall<T>, ok: (value: T) => string): string => (call.ok ? ok(call.value) : `${call.code} ${call.detail}`);

export async function runScanDetect(spec: ScanRunSpec, deps: ScanRunDeps): Promise<ScanRunOutcome> {
  const { client } = deps;
  /** 판 번호 — `no_vision` 으로 준비를 다시 청하면 `-r2` · `-r3` … 이 붙는다(261202). 끝난 결과에 실어 돌려준다. */
  let scanId = spec.scanId;
  const pollMs = spec.pollMs ?? SCAN_POLL_MS;

  const failed = (stage: ScanStage, code: string, detail: string, taskId: string): ScanRunOutcome => {
    deps.event({ kind: 'fail', scanId, failure: { stage, code, detail } });
    deps.emit(taskId, 'failed', { stage, code, detail });
    return { ok: false, stage, code, detail };
  };
  const stoppedNow = async (): Promise<ScanRunOutcome | null> => {
    if (!deps.stopped()) return null;
    const answer = await client.cancel(scanId);
    deps.record({ taskId: 'T-A0', call: 'cancel', body: { scan_id: scanId }, ok: answer.ok, answer: describe(answer, (v) => v.state) });
    deps.event({ kind: 'cancel', scanId });
    return { ok: false, stage: 'turn', code: 'stopped', detail: '' };
  };

  const begin = () => deps.event({
    kind: 'begin', scanId, missionId: spec.missionId, device: spec.device, base: client.base, target: spec.target,
    query: spec.query, queryKo: spec.queryKo, queryNote: spec.queryNote ?? null, steps: spec.steps, stepDeg: spec.stepDeg,
  });
  begin();

  // ── T-A0 준비 · T-A2 방위 ───────────────────────────────────────────
  deps.emit('T-A0', 'running', { device: spec.device, target: spec.target, query: spec.query, query_ko: spec.queryKo, base: client.base });
  const headingPromise = deps.startHeading();
  /**
   * 261202 — **`no_vision` 이면 준비를 다시 청한다.** 창구는 마지막 targeted 결과가 5초 안이어야 준비를 받는데
   * (`scan_desk.py` `STREAM_FRESH_S`), 실물 targeted 가 5초 남짓에 한 장씩 나와 준비가 반반으로 갈렸다. 한도
   * (`noVisionRetryMs`) 안에서 1초마다 다시 낸다. 실패한 판 번호는 창구가 같은 판으로 돌려주므로(멱등) 번호를 새로 단다.
   */
  /**
   * 261202 — **준비가 시간 초과면 한 번 더 청한다.** 비전을 다시 띄운 뒤 첫 판은 자유 입력 대상에 쓸 모델을 처음 올리느라
   * 60초를 넘겼고(실측: 결과가 40초 끊김), 모델이 올라간 뒤의 판은 4~9초에 ready 였다. 다시 청할 때는 앞 판을 취소하고
   * 새 번호를 단다. 한도는 `prepareTimeoutRetries`(기본 1번).
   */
  const timeoutRetries = spec.prepareTimeoutRetries ?? SCAN_PREPARE_TIMEOUT_RETRIES;
  let attempt = 1;
  let body: ScanPrepareRequest;
  let prepared: Awaited<ReturnType<typeof client.prepare>>;
  let state: string;
  let error: string | null;
  for (let round = 0; ; round += 1) {
    const noVisionUntil = deps.now() + (spec.noVisionRetryMs ?? SCAN_NO_VISION_RETRY_MS);
    for (;;) {
      body = {
        scan_id: scanId, device: spec.device, target: spec.target, query: spec.query, query_ko: spec.queryKo,
        steps: spec.steps, step_deg: spec.stepDeg,
      };
      prepared = await client.prepare(body);
      deps.record({ taskId: 'T-A0', call: 'prepare', body, ok: prepared.ok, answer: describe(prepared, (v) => `${v.state}${v.error ? ` ${v.error}` : ''}`) });
      if (!prepared.ok) return failed('prepare', prepared.code, prepared.busyScanId ?? prepared.detail, 'T-A0');
      const noVision = prepared.value.state === 'failed' && prepared.value.error === 'no_vision';
      if (!noVision || deps.now() >= noVisionUntil) break;
      deps.emit('T-A0', 'running', { waiting: 'no_vision', attempt });
      const stop = await stoppedNow();
      if (stop !== null) return stop;
      await deps.sleep(spec.noVisionGapMs ?? SCAN_NO_VISION_GAP_MS);
      attempt += 1;
      scanId = `${spec.scanId}-r${attempt}`;
      begin();
    }
    deps.event({ kind: 'prepare', scanId, answer: prepared.value });
    state = prepared.value.state;
    error = prepared.value.error;
    const prepareUntil = deps.now() + (spec.prepareLimitMs ?? SCAN_PREPARE_LIMIT_MS);
    let timedOut = false;
    while (state === 'loading') {
      const stop = await stoppedNow();
      if (stop !== null) return stop;
      if (deps.now() >= prepareUntil) { timedOut = true; break; }
      await deps.sleep(pollMs);
      const status = await client.status(scanId);
      if (!status.ok) continue; // 한 번 못 받은 것은 다음 폴링이 메운다 — 한도가 끊는다
      deps.event({ kind: 'status', scanId, answer: status.value });
      state = status.value.state;
      error = status.value.error;
    }
    // 웹 한도에 걸렸거나 창구가 시간 초과로 닫았다 — 한도 안이면 앞 판을 취소하고 새 번호로 한 번 더.
    const isTimeout = timedOut || (state === 'failed' && error === 'timeout');
    if (!isTimeout || round >= timeoutRetries) {
      if (timedOut) return failed('prepare', 'timeout', `${spec.prepareLimitMs ?? SCAN_PREPARE_LIMIT_MS}ms`, 'T-A0');
      break;
    }
    const cancelled = await client.cancel(scanId);
    deps.record({ taskId: 'T-A0', call: 'cancel', body: { scan_id: scanId }, ok: cancelled.ok, answer: describe(cancelled, (v) => v.state) });
    deps.emit('T-A0', 'running', { waiting: 'prepare_timeout', retry: round + 1 });
    attempt += 1;
    scanId = `${spec.scanId}-r${attempt}`;
    begin();
  }
  if (state !== 'ready') return failed('prepare', error ?? state, state, 'T-A0');
  deps.emit('T-A0', 'done', { stream: prepared.value.stream, targets: prepared.value.targets });

  const headingStartDeg = await headingPromise;
  deps.event({ kind: 'heading', scanId, which: 'start', deg: headingStartDeg });

  // ── T-A3 회전 · T-A4-n 각도 표시 ─────────────────────────────────────
  deps.emit('T-A3', 'running', { steps: spec.steps, step_deg: spec.stepDeg });
  for (let index = 0; index < spec.steps; index += 1) {
    const stop = await stoppedNow();
    if (stop !== null) return stop;
    const deg = index * spec.stepDeg;
    const taskId = angleTaskId(index);
    deps.emit(taskId, 'running', { rotation_deg: deg });
    // 261202 — **그림을 받아야 다음 회전으로 간다.** 프레임 없음 · 망 오류 · 시간 초과면 같은 각도에 mark 를 다시 낸다
    // (로봇은 서 있다). 한도(`markLimitMs`) 안에 못 받으면 판을 멈춘다 — 그림 없는 각도를 남기고 돌지 않는다.
    // 창구가 거절한 것(409 bad_state 등 http)은 다시 내도 같으므로 바로 멈춘다.
    const markUntil = deps.now() + (spec.markLimitMs ?? SCAN_MARK_LIMIT_MS);
    let tries = 0;
    for (;;) {
      tries += 1;
      const mark = await client.mark(scanId, deg);
      deps.record({
        taskId, call: 'mark', body: { scan_id: scanId, rotation_deg: deg }, ok: mark.ok, angleIndex: index,
        answer: describe(mark, (v) => (v.frame_captured ? `frame ${v.frame_n}` : 'no frame')),
      });
      deps.event({ kind: 'mark', scanId, index, answer: mark.ok ? mark.value : null });
      if (mark.ok && mark.value.frame_captured) {
        deps.emit(taskId, 'done', { rotation_deg: deg, frame_n: mark.value.frame_n, frame_captured: true, tries });
        break;
      }
      const why = mark.ok ? 'no frame' : `${mark.code} ${mark.detail}`;
      if (!mark.ok && mark.code !== 'network' && mark.code !== 'timeout') return failed('mark', mark.code, `${deg}° ${mark.detail}`, taskId);
      if (deps.now() >= markUntil) {
        return failed('mark', 'no_frame', `${deg}°, ${tries} tries, ${spec.markLimitMs ?? SCAN_MARK_LIMIT_MS}ms (${why})`, taskId);
      }
      deps.emit(taskId, 'running', { rotation_deg: deg, frame_captured: false, tries, waiting: why });
      const stopWaiting = await stoppedNow();
      if (stopWaiting !== null) return stopWaiting;
      await deps.sleep(spec.markRetryMs ?? SCAN_MARK_RETRY_MS);
    }

    const stopBeforeTurn = await stoppedNow();
    if (stopBeforeTurn !== null) return stopBeforeTurn;
    const turned = await deps.turn(spec.stepDeg, index);
    if (!turned.ok) return failed('turn', 'turn_failed', turned.reason, 'T-A3');
  }
  deps.emit('T-A3', 'done', {});
  const headingEndDeg = deps.heading();
  deps.event({ kind: 'heading', scanId, which: 'end', deg: headingEndDeg });

  // ── T-A5 산출 ───────────────────────────────────────────────────────
  const stopBeforeFinish = await stoppedNow();
  if (stopBeforeFinish !== null) return stopBeforeFinish;
  deps.emit('T-A5', 'running', {});
  const finished = await client.finish(scanId);
  deps.record({ taskId: 'T-A5', call: 'finish', body: { scan_id: scanId }, ok: finished.ok, answer: describe(finished, (v) => v.state) });
  if (!finished.ok) return failed('finish', finished.code, finished.detail, 'T-A5');
  const resultUntil = deps.now() + (spec.resultLimitMs ?? SCAN_RESULT_LIMIT_MS);
  for (;;) {
    const stop = await stoppedNow();
    if (stop !== null) return stop;
    if (deps.now() >= resultUntil) return failed('result', 'timeout', `${spec.resultLimitMs ?? SCAN_RESULT_LIMIT_MS}ms`, 'T-A5');
    await deps.sleep(pollMs);
    const answer = await client.result(scanId);
    if (!answer.ok) {
      if (answer.code === 'shape') return failed('result', 'shape', answer.detail, 'T-A5');
      continue;
    }
    const result = answer.value;
    if (result.scan_id !== scanId) continue; // 지난 판의 답 — 버린다
    if (result.state === 'running' || result.state === 'collecting') continue;
    deps.event({ kind: 'result', scanId, result });
    if (result.state !== 'done') return failed('result', result.error ?? result.state, result.reason, 'T-A5');
    return { ok: true, scanId, result, headingStartDeg, headingEndDeg };
  }
}

/**
 * 결과를 받은 뒤의 판정 — 판 도중 프로필이 바뀌었으면(결과의 번호 ≠ ready 때 번호) 그 결과로 움직이지 않는다
 * (요청 문서 §7). 둘 중 하나라도 모르면 따지지 않는다.
 */
export function profileChanged(readyVersion: number | null, result: ScanResult): boolean {
  return readyVersion !== null && result.profile_version !== null && readyVersion !== result.profile_version;
}
