/**
 * src/physical/scanApproach.ts (261123 신설 — 스캔 탐지를 data_stream 으로 · S6)
 *
 * **data_stream 결과(`best`) → 로봇에 보낼 이동 명령.** 경로는 가시화가 계산한다(결정 2).
 * 옛 `approachPlan.ts` 는 탐지기가 낸 경로 문장(「왼쪽으로 78.7도」)을 읽는다. 여기는 **부호 있는 방위를 숫자로** 받는다.
 * 하한(회전 5° · 직진 0.05 m · 직진 상한 10 m)과 속도 · 도착 정지는 옛 것과 같다.
 *
 * ```
 * turn_deg  = best.bearing_deg − 회전 오차
 * forward_m = (a × best.distance_m + b) − 정지 거리(params.stop_distance_max_m)   ← 261202 거리 보정식(기본 a 0.85 · b 0)
 * ```
 *
 * ## 거리를 쓰는 규칙 (261124 — data_stream 스캔 창구 변경 대응 요청 A · B)
 *
 * 13:30 문 판(5.82 m → 5.62 m 전진)과 13:35 소화기 판(4.29 m, 실제 1.5~2 m)에서 Go1 어안 카메라의 UniDepth 가 거리를
 * 1.75~2.5배 부풀린 채 valid 로 왔고, 그 값으로 전진했다. 그래서:
 *
 *   - **`distance_valid` 만 본다.** 참일 때만 `distance_m` 으로 전진을 만든다. `distance_source` 로 갈래를 나누지 않는다.
 *     거짓이면 값이 실려 있어도 전진하지 않고 사유(`distance_note`)를 띄운다 — 사람이 판단한다.
 *   - 바닥선(`ground_line`)은 실제보다 2~15% 길게 나왔다(시연 박스 대조). 그래서 **거리의 85% 만 믿고** 거기서 정지 거리를 뺀다.
 *   - **한 각도에서만 보인 검출(`best.isolated`)이면 바로 가지 않는다.** 계획은 세우되 사람이 그림을 보고 눌러야 출발한다
 *     (승인 설정과 상관없이). 11:06 박스 판에서 컴퓨터 본체를 78.7점으로 시연 박스라 잡았다 — 한 각도에서만 보였다.
 *
 * 회전 오차: `turn` 을 여러 번 나눠 돌았으므로 시작 방향과 어긋날 수 있다. 장치가 방위를 주면(시작 · 끝 둘 다)
 * `끝 − 시작` 을 회전 방향(오른쪽 +)으로 바꿔 뺀다. 못 주면 0 이고 그 사실을 적는다.
 *
 * **순수 함수다.** 실패 · 메모는 사전 키와 값으로 돌려주고 글로 푸는 것은 부르는 쪽이 한다.
 */

import { FORWARD_MAX_M, FORWARD_MIN_M, TURN_MIN_DEG, wrapDeg } from './approachPlan.ts';
import { APPROACH_VX, STOP_ACTION, STOP_REASON, TEST_FORWARD_M } from './presets.ts';
import type { TaskCommand } from './missionLink.ts';
import type { ScanBest } from '../detect/scan/types.ts';

/**
 * 장치가 보고한 방위가 `turn` 의 오른쪽 + 와 같은 방향으로 늘면 1, 반대면 −1.
 *
 * **실물 GO1 은 −1 이다** (261123 실측). 화면이 읽는 방위는 MQTT 상태의 `position.heading_deg` 이고 **반시계 +** 다
 * (`navFeed.ts` 주석과 같다). 왼쪽 90° 명령(`turn −90`)에 그 값이 +83 → +172(+89)로 늘었다. `turn` 은 오른쪽 + 라 부호가 반대다.
 * (같은 실측에서 SDK ACK 의 `yaw_deg`(`yaw_unity`)는 시계 + 로 −90 이었다 — 그 값은 여기서 안 읽는다.)
 *
 * 가짜 장치(`fakeDevice.ts`)도 같다 — `turn +45` 에 상태 방위가 −45 된다. 화면 연결 검사(`verify:scan-detect-link`)의 가짜 응답도
 * 반시계 + 로 보고한다.
 */
export const HEADING_TURN_SIGN = -1;

/**
 * **거리를 이만큼만 믿는다** (261124). 바닥선 거리가 실제보다 2~15% 길게 나와(data_stream 시연 박스 대조), 15% 를 깎는다.
 * 소화기 판(1.686 m)이면 1.686 × 0.85 − 0.2 = 1.23 m 를 간다.
 */
export const SCAN_DISTANCE_TRUST = 0.85;

/**
 * **거리 보정식** (261202) — `실제 거리 = scale × 잰 거리 + offsetM`. 기본은 위 믿음 비율(0.85 × 잰 거리)과 같다.
 * 「이동 경로 산출」(T-B1) 상세에서 사람이 a · b 를 고치거나, 그 판의 실측 거리를 넣어 scale 을 맞춘다(`scanApproachRun.ts`).
 */
export type ScanDistanceCalib = { scale: number; offsetM: number };
export const SCAN_DISTANCE_CALIB_DEFAULT: ScanDistanceCalib = { scale: SCAN_DISTANCE_TRUST, offsetM: 0 };
/** 고를 수 있는 범위 — 엉뚱한 값(0 · 음수 배율)으로 로봇을 멀리 보내지 않게. */
export const SCAN_CALIB_RANGE = { scale: { min: 0.1, max: 3 }, offsetM: { min: -3, max: 3 } } as const;

export function validCalib(calib: ScanDistanceCalib): boolean {
  return Number.isFinite(calib.scale) && Number.isFinite(calib.offsetM)
    && calib.scale >= SCAN_CALIB_RANGE.scale.min && calib.scale <= SCAN_CALIB_RANGE.scale.max
    && calib.offsetM >= SCAN_CALIB_RANGE.offsetM.min && calib.offsetM <= SCAN_CALIB_RANGE.offsetM.max;
}

export type ScanPlanKey = { key: string; vars?: Record<string, string | number> };

export type ScanApproachPlan =
  | {
    ok: true;
    bearingDeg: number;
    /** 뺀 회전 오차(오른쪽 +). 보정이 없으면 null. */
    driftDeg: number | null;
    turnDeg: number;
    plannedForwardM: number;
    issuedForwardM: number;
    forwardVx: number;
    steps: readonly TaskCommand[];
    notes: readonly ScanPlanKey[];
    /**
     * **사람이 보고 눌러야 출발하는 사유** (261124). `isolated` — 한 각도에서만 보였다. null 이면 승인 설정대로 간다.
     * 이 값이 있으면 승인 설정이 꺼져 있어도 저절로 나가지 않는다(`scanDetectLink.ts`).
     */
    confirm: 'isolated' | null;
  }
  | { ok: false; reason: ScanPlanKey };

export type ScanPlanInput = {
  best: ScanBest | null;
  stopDistanceM: number;
  headingStartDeg: number | null;
  headingEndDeg: number | null;
  /** 「테스트」면 직진에 상한(`TEST_FORWARD_M`)을 건다 — 옛 계획과 같다. */
  testMode: boolean;
  /**
   * **사람이 「거리 무시하고 진행」을 눌렀다** (261202). `distance_valid` 가 거짓이어도 실린 `distance_m` 으로 계획을 세운다.
   * 메모(`sd.plan.distanceForced`)가 붙고, 세운 계획은 사람이 「이 경로로 이동」을 눌러야 나간다(`forceScanDistance`).
   */
  forceDistance?: boolean;
  /** 거리 보정식(261202). 없으면 `SCAN_DISTANCE_CALIB_DEFAULT`(0.85 × 잰 거리). */
  calib?: ScanDistanceCalib;
};

/** 시작 · 끝 방위 → 회전 오차(오른쪽 +). 하나라도 없으면 null. */
export function scanDrift(headingStartDeg: number | null, headingEndDeg: number | null): number | null {
  if (headingStartDeg === null || headingEndDeg === null) return null;
  if (!Number.isFinite(headingStartDeg) || !Number.isFinite(headingEndDeg)) return null;
  return wrapDeg((headingEndDeg - headingStartDeg) * HEADING_TURN_SIGN);
}

export function planScanApproach(input: ScanPlanInput): ScanApproachPlan {
  const { best } = input;
  if (best === null) return { ok: false, reason: { key: 'sd.plan.notFound' } };
  const forced = !best.distance_valid && input.forceDistance === true;
  if (!best.distance_valid && !forced) return { ok: false, reason: { key: 'sd.plan.distanceInvalid', vars: { note: best.distance_note ?? '' } } };
  if (best.distance_m === null || !Number.isFinite(best.distance_m)) return { ok: false, reason: { key: 'sd.plan.noDistance' } };
  if (!Number.isFinite(best.bearing_deg)) return { ok: false, reason: { key: 'sd.plan.noBearing' } };

  const notes: ScanPlanKey[] = [];
  if (forced) notes.push({ key: 'sd.plan.distanceForced', vars: { note: best.distance_note ?? '' } });
  const driftDeg = scanDrift(input.headingStartDeg, input.headingEndDeg);
  if (driftDeg === null) notes.push({ key: 'sd.plan.noDrift' });
  const raw = best.bearing_deg - (driftDeg ?? 0);
  const turnDeg = raw > 180 || raw <= -180 ? wrapDeg(raw) : raw;

  const calib = input.calib !== undefined && validCalib(input.calib) ? input.calib : SCAN_DISTANCE_CALIB_DEFAULT;
  const trustedM = calib.scale * best.distance_m + calib.offsetM;
  const plannedForwardM = trustedM - input.stopDistanceM;
  if (plannedForwardM < FORWARD_MIN_M) {
    return { ok: false, reason: { key: 'sd.plan.alreadyClose', vars: { m: best.distance_m.toFixed(2), stop: input.stopDistanceM } } };
  }
  notes.push({ key: 'sd.plan.calib', vars: { m: best.distance_m.toFixed(2), a: Number(calib.scale.toFixed(3)), b: Number(calib.offsetM.toFixed(2)), trusted: trustedM.toFixed(2) } });
  const issuedForwardM = input.testMode ? Math.min(plannedForwardM, TEST_FORWARD_M) : plannedForwardM;
  if (issuedForwardM > FORWARD_MAX_M) {
    return { ok: false, reason: { key: 'sd.plan.tooFar', vars: { m: issuedForwardM.toFixed(2), max: FORWARD_MAX_M } } };
  }
  if (best.provisional) notes.push({ key: 'sd.plan.provisional' });
  // 방위가 참고값(각도 정면으로 대신 · 어안 보정 없음)이면 메모로 띄운다 — 막지는 않는다. Go1 은 늘 붙는다.
  if (best.bearing_note !== null) notes.push({ key: 'sd.plan.bearingNote', vars: { note: best.bearing_note } });
  const confirm = best.isolated ? 'isolated' as const : null;
  if (confirm !== null) notes.push({ key: 'sd.plan.isolated', vars: { deg: best.rotation_deg } });

  const steps: TaskCommand[] = [];
  if (Math.abs(turnDeg) >= TURN_MIN_DEG) {
    steps.push({ taskId: 'T-B2', action: 'turn', parameters: { deg: Number(turnDeg.toFixed(1)) } });
  } else {
    notes.push({ key: 'sd.plan.turnTooSmall', vars: { deg: turnDeg.toFixed(1), min: TURN_MIN_DEG } });
  }
  steps.push({ taskId: 'T-B2', action: 'move_forward', parameters: { distance_m: Number(issuedForwardM.toFixed(3)), vx: APPROACH_VX } });
  steps.push({ taskId: 'T-B3', action: STOP_ACTION, parameters: { reason: STOP_REASON.screen } });

  return {
    ok: true, bearingDeg: best.bearing_deg, driftDeg, turnDeg, plannedForwardM, issuedForwardM,
    forwardVx: APPROACH_VX, steps, notes, confirm,
  };
}
