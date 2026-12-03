/**
 * src/blindspot/twinTypes.ts (261203 신설 — 사각지대 탐지)
 *
 * **창구 `/vision-stream/twin` 이 돌려주는 모양** (`scripts/twin-redis-latest.mjs` 의 `twinView`).
 * 좌표는 data_stream 디지털 트윈 지도 그대로다: 원점 = 첫 고정 카메라(360) 바로 아래 바닥, x = 그 카메라 정면, y = 왼쪽, z = 위, m.
 * 방향(yaw)은 x 축에서 **반시계가 +** 인 도(°)다(`localize.yaw_of`).
 */

export type Xyz = readonly [number, number, number];

export type TwinMapMsg = {
  kind: 'map';
  map_id: string;
  zone_id: string | null;
  seq: number | null;
  ts_ms: number | null;
  voxel_m: number | null;
  snapshot: boolean;
  sources: readonly { source: string; xyz: Xyz | null; quat_xyzw: readonly number[] | null; method: string | null; provider: string | null }[];
};

export type TwinCoverageMsg = {
  kind: 'coverage';
  ts_ms: number | null;
  cell_m: number;
  x0: number;
  y0: number;
  nx: number;
  ny: number;
  /** 행 우선 `iy * nx + ix`. */
  known: readonly number[];
  counts: readonly number[];
  room: readonly number[] | null;
  occupied: readonly number[] | null;
  blind: number | null;
  estimate: boolean;
};

export type TwinPoseMsg = {
  kind: 'robot_pose';
  source: string;
  ts_ms: number | null;
  xyz: Xyz;
  yaw_deg: number;
  /** `odom` 이면 특징점 매칭 없이 주행 기록으로 이어 간 위치다. */
  via: string;
  inliers: number | null;
  trail: readonly Xyz[];
};

export type TwinView = {
  source: string;
  kind: 'pano' | 'pinhole';
  /** 카메라 → 지도 4×4. */
  T: readonly (readonly number[])[];
  K: readonly (readonly number[])[] | null;
  width: number | null;
  height: number | null;
};

export type TwinLabelsMsg = {
  kind: 'labels';
  ts_ms: number | null;
  labels: readonly { name: string; source: string | null; conf: number | null; xyz: Xyz }[];
  tracks: readonly { name: string; source: string | null; track_id: unknown; xyz: Xyz }[];
  views: readonly TwinView[];
};

export type TwinHudMsg = { kind: 'hud'; ts_ms: number | null; localize: Record<string, unknown> | null };

/** 항목 하나. `ageMs` 는 스트림 시계(맨 위 항목)에서 잰 나이다. */
export type TwinItem<T> = { id: string; atMs: number | null; ageMs: number | null; msg: T };

export type TwinLatest = {
  key: string;
  topId: string | null;
  topAtMs: number | null;
  /** 맨 위 항목이 마지막으로 바뀐 뒤 흐른 시간(창구 시계). 크면 러너가 멎었다. */
  quietMs: number | null;
  map: TwinItem<TwinMapMsg> | null;
  coverage: TwinItem<TwinCoverageMsg> | null;
  labels: TwinItem<TwinLabelsMsg> | null;
  hud: TwinItem<TwinHudMsg> | null;
  robots: Readonly<Record<string, TwinItem<TwinPoseMsg> | null>>;
};

/** 창구 답이 이 모양인가 — 아니면 화면이 「창구 답 모양이 아님」으로 내려간다. */
export function isTwinLatest(body: unknown): body is TwinLatest {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  return typeof b.key === 'string' && 'coverage' in b && 'map' in b && typeof b.robots === 'object' && b.robots !== null;
}
