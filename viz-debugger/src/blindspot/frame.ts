/**
 * src/blindspot/frame.ts (261203 신설 — 사각지대 탐지 · 계획서 §3-2)
 *
 * **좌표 · 방위 변환은 이 파일 한 곳에서만 한다.**
 *
 * | 대상 | 좌표 |
 * |---|---|
 * | 디지털 트윈 지도 (계획 · 판정 모두 이 좌표) | x 앞(360 정면) · y 왼쪽 · yaw 반시계 + (도) |
 * | Go1 `turn` 명령 | 오른쪽(시계)이 + |
 * | 요약 미니맵 화면 | 360 정면(+x)이 위, 왼쪽(+y)이 왼쪽 |
 *
 * `TURN_CMD_SIGN` 은 지도에서 반시계로 돌고 싶을 때 `turn` 에 곱하는 부호다. 스캔 탐지 때 실물 Go1 로 잰 것과 같다
 * (`scanApproach.ts` 의 `HEADING_TURN_SIGN = −1`: 왼쪽 90° 명령에 상태 방위 +89). **실물에서 왼쪽 90° 한 번으로 다시 확인한다.**
 */

export type P2 = { x: number; y: number };

/** 지도 반시계 + 각도 → `turn` 매개변수 부호. */
export const TURN_CMD_SIGN = -1;

/** −180 ~ 180 으로 접는다. */
export function wrapDeg(deg: number): number {
  const w = ((deg % 360) + 540) % 360 - 180;
  return w === -180 ? 180 : w;
}

/** a → b 방향(지도 yaw, 도). */
export function yawTo(a: P2, b: P2): number {
  return (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
}

/** 지금 방향에서 목표 방향으로 돌 `turn` 값(도, 오른쪽 +). */
export function turnCmdDeg(currentYawDeg: number, targetYawDeg: number): number {
  return Number((TURN_CMD_SIGN * wrapDeg(targetYawDeg - currentYawDeg)).toFixed(1));
}

/** `turn` 을 낸 뒤의 지도 yaw (계산 위치 — 주행 기록이 없을 때). */
export function yawAfterTurn(currentYawDeg: number, cmdDeg: number): number {
  return wrapDeg(currentYawDeg + cmdDeg / TURN_CMD_SIGN);
}

/** 앞으로 m 간 뒤의 위치. */
export function advance(p: P2, yawDeg: number, metres: number): P2 {
  const a = (yawDeg * Math.PI) / 180;
  return { x: p.x + Math.cos(a) * metres, y: p.y + Math.sin(a) * metres };
}

export const dist = (a: P2, b: P2): number => Math.hypot(a.x - b.x, a.y - b.y);

/** 쿼터니언(x, y, z, w) → 그 카메라 광축(z)을 바닥에 내린 방향(지도 yaw, 도). `localize.yaw_of` 와 같은 정의. */
export function yawOfQuat(q: readonly number[]): number {
  const [x, y, z, w] = q;
  // 회전 행렬의 3열 = R · (0, 0, 1)
  const fx = 2 * (x * z + w * y);
  const fy = 2 * (y * z - w * x);
  return (Math.atan2(fy, fx) * 180) / Math.PI;
}

/** 카메라 → 지도 4×4 의 광축 방향(지도 yaw, 도) · 위치. */
export function poseOfT(T: readonly (readonly number[])[]): { x: number; y: number; yawDeg: number } {
  return { x: T[0][3], y: T[1][3], yawDeg: (Math.atan2(T[1][2], T[0][2]) * 180) / Math.PI };
}

/** 원근 카메라 K · 폭 → 수평 화각(도). 모르면 null. */
export function hfovOf(K: readonly (readonly number[])[] | null, width: number | null): number | null {
  if (K === null || width === null || !(K[0][0] > 0)) return null;
  return (2 * Math.atan(width / (2 * K[0][0])) * 180) / Math.PI;
}

/** 미니맵 화면 좌표 — 360 정면(+x)이 위. `scale` 은 m 당 픽셀, (cx, top) 은 지도 (x = xMax, y = 0) 가 놓일 자리. */
export function toScreen(p: P2, view: { scale: number; cx: number; xMax: number; top: number }): { sx: number; sy: number } {
  return { sx: view.cx - p.y * view.scale, sy: view.top + (view.xMax - p.x) * view.scale };
}

/** 화면 → 지도 (시작 위치 찍기). */
export function fromScreen(sx: number, sy: number, view: { scale: number; cx: number; xMax: number; top: number }): P2 {
  return { x: view.xMax - (sy - view.top) / view.scale, y: (view.cx - sx) / view.scale };
}
