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
  /** `trail` — 최근 궤적(261207, 옛 창구 값에는 없다). */
  tracks: readonly { name: string; source: string | null; track_id: unknown; xyz: Xyz; trail?: readonly Xyz[] }[];
  views: readonly TwinView[];
};

export type TwinHudMsg = { kind: 'hud'; ts_ms: number | null; localize: Record<string, unknown> | null };

/** 맵 확정 제안 (data_stream `mapflow.py`, 261207). 점수 0~1, 사유는 러너가 쓴 글 그대로. */
export type TwinProposalMsg = {
  kind: 'map_proposal';
  map_id: string;
  ts_ms: number | null;
  /** 제안한 work 판의 저장 시각 — 확정할 때 그대로 돌려보내면 그 뒤 지도가 바뀐 경우 러너가 거절한다. */
  work_saved_at_ms: number | null;
  score: number | null;
  /** 더 채워지지 않아서 낸 제안(완성도가 문턱 아래일 수 있다). */
  plateau: boolean;
  reason: readonly string[];
  missing: readonly string[];
  diff: { against: string | null; unknown_to_known_m2: number | null; free_to_occ_m2: number | null; occ_to_free_m2: number | null } | null;
};

/** 확정 · 거절 명령의 결과 (data_stream `mapflow.py` `poll`). */
export type TwinConfirmedMsg = {
  kind: 'map_confirmed';
  ts_ms: number | null;
  ok: boolean;
  cmd: 'confirm' | 'reject' | null;
  map_id: string | null;
  version: string | null;
  by: string | null;
  error: string | null;
};

/**
 * 장면 물체 (data_stream `scene_objects.py`, 261207 이동 장애물). 배경이 아닌 것만 온다.
 *   stay   머묾 — 새로 나타나 서 있음(맵에만 그린다)
 *   moving 이동 중 — 움직였다(사람이 옮긴 의자 등)
 *   mobile 이동 물체 — 스스로 움직이는 것(멈춰도 60 초 기억)
 * `robot` — 근거에 「로봇 위치 (이름)」이 있으면 그 이름(그 로봇 자신이다).
 */
export type TwinObjectState = 'stay' | 'moving' | 'mobile';
export type TwinObject = { id: unknown; state: TwinObjectState; xy: readonly [number, number]; cls: string | null; area_m2: number | null; moved_m: number | null; robot: string | null };
export type TwinObjectsMsg = { kind: 'objects'; ts_ms: number | null; objects: readonly TwinObject[] };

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
  /** 261207 — 맵 확정 제안 · 명령 결과. 옛 창구 · 검사 값에는 없다. */
  proposal?: TwinItem<TwinProposalMsg> | null;
  confirmed?: TwinItem<TwinConfirmedMsg> | null;
  /** 261207 — 장면 물체(이동 장애물). 옛 창구 · 검사 값에는 없다. */
  objects?: TwinItem<TwinObjectsMsg> | null;
};

/** 창구 답이 이 모양인가 — 아니면 화면이 「창구 답 모양이 아님」으로 내려간다. */
export function isTwinLatest(body: unknown): body is TwinLatest {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  return typeof b.key === 'string' && 'coverage' in b && 'map' in b && typeof b.robots === 'object' && b.robots !== null;
}
