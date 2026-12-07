/**
 * scripts/twin-redis-latest.mjs (261203 신설 — 사각지대 탐지 · 디지털 트윈 요약)
 *
 * **data_stream 디지털 트윈 러너가 Redis `twin_stream:<구역>` 에 내는 것을 kind 마다 최신 한 건씩 골라 준다.** 쓰지 않는다.
 *
 * 러너(`ds_resources/twin/runner.py`)는 한 스트림에 여러 kind 를 섞어 낸다(`XADD … MAXLEN ~ 200 * data <JSON>`).
 *
 *   snapshot · delta   지도 점(float16 b64). 한 건이 수백 KB 다 — **점은 버리고** `map_id` · `sources`(고정 카메라 자세)만 남긴다
 *   coverage           바닥 0.25 m 칸마다 known · occupied · room · counts (러너 기본 10 초마다, `--labels` 필요 · 런처는 늘 켠다)
 *   robot_pose         로봇 위치 · 방향(yaw 반시계 +, 도) · 지나온 길. 로봇이 여럿이면 소스마다
 *   labels             탐지 이름의 지도 위치 · 추적 · 소스 시야(views)
 *   hud                위치 특정 시도 · 성공 수
 *   map_proposal       맵 확정 제안(점수 · 사유 · 바뀐 넓이) — 261207, 확정 · 거절은 사람이 화면에서(`twin-map-cmd.mjs`)
 *   map_confirmed      확정 · 거절 명령의 결과(판 이름 · 오류) — 261207
 *   objects            장면 물체(`scene_objects.py`) — 261207 이동 장애물. 배경이 아닌 것(머묾 · 이동 중 · 이동 물체)만 남기고,
 *                      움직임 층 점(`dynamic`) · 사건(`changes`) · 근거 글은 버린다. 근거에 「로봇 위치」가 있으면 `robot` 칸에 그 이름
 *   그 밖(zones · wifi · track_stats · event_note)은 이 임무에서 안 쓴다 — 건너뛴다
 *
 * **실물 바탕 (261207).** snapshot 의 점은 화면으로 넘기지 않는 대신, 여기서 위에서 본 5 cm 칸 그림으로 줄여 구역마다 쥔다
 * (`twin-backdrop.mjs`). 화면은 `readTwinBackdrop` 으로 그 그림만 받는다(바뀌었을 때만).
 *
 * ## 읽는 방법 (계획서 §3-1)
 *
 * 명령은 `XREVRANGE` 하나뿐이다(기존 창구 규칙). 처음에는 최신에서 20 건씩 거꾸로 넘기며 필요한 kind 를 다 찾으면 멈추고(최대 200 건),
 * 그 뒤로는 **지난번 맨 위 다음부터 새로 온 것만** 읽는다. 1 초마다 묻더라도 새 건만 오가므로 snapshot 이 몇 번씩 다시 오지 않는다.
 * 그래서 구역마다 상태(`cache`)를 이 프로세스가 쥔다.
 *
 * 시각: `ageMs` 는 **스트림 시계**(맨 위 항목 id 의 ms)에서 그 항목까지다 — 서버와 이 노트북의 시계가 달라도 맞다.
 * 스트림이 멎었는지는 맨 위 id 가 바뀐 때를 **이 프로세스 시계**로 잰다(`quietMs`).
 *
 * 순수 함수(`slimTwinMessage` · `mergeEntries` · `nextId` · `prevId`)는 검사(`verify:twin-map`)가 그대로 부른다.
 */

import net from 'node:net';
import { encodeCommand, parseResp } from './vision-redis-latest.mjs';
import { rasterizeSnapshot } from './twin-backdrop.mjs';

/** 한 쪽 크기 — snapshot 이 수백 KB 라 작게 넘긴다. */
export const TWIN_PAGE = 20;
/** 처음 거꾸로 넘길 때 최대 건수 — MAXLEN 이 200 이다. */
export const TWIN_SCAN_MAX = 200;
/** 새로 온 것만 읽을 때 한 번에 받는 최대 건수. */
export const TWIN_TAIL_MAX = 60;
const MAX_REPLY = 48 * 1024 * 1024;
/** 처음 넘길 때 찾으면 멈추는 kind. 로봇 위치는 없을 수 있다(런처에서 로봇 소스를 안 골랐다). */
const WANTED = ['map', 'coverage', 'labels'];
/** 장면 물체 상태(러너가 쓰는 말) → 짧은 이름. 배경은 버린다. */
export const OBJECT_STATES = { '머묾': 'stay', '이동 중': 'moving', '이동 물체': 'mobile' };
/** 한 메시지에서 남기는 물체 수 상한. */
const OBJECTS_MAX = 120;
/** 추적 궤적은 최근 이만큼 점만. */
const TRACK_TRAIL_MAX = 12;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const xyz = (v) => (Array.isArray(v) && v.length >= 2 && v.slice(0, 3).every((c) => typeof c === 'number' && Number.isFinite(c))
  ? [v[0], v[1], typeof v[2] === 'number' ? v[2] : 0] : null);
const intList = (v) => (Array.isArray(v) ? v.map((c) => (typeof c === 'number' && Number.isFinite(c) ? c : 0)) : null);

/** 4×4 행렬이면 그대로(숫자만), 아니면 null. */
function mat4(v) {
  if (!Array.isArray(v) || v.length !== 4) return null;
  const rows = v.map((row) => (Array.isArray(row) && row.length === 4 && row.every((c) => typeof c === 'number' && Number.isFinite(c)) ? row : null));
  return rows.every((row) => row !== null) ? rows : null;
}

/**
 * 러너 메시지 하나 → 화면이 쓰는 작은 모양(`{ kind, … }`). 이 임무가 안 쓰는 kind 면 null.
 * **값을 지어 채우지 않는다** — 모양이 아닌 칸은 null 이고, 핵심 칸이 없으면 메시지째 버린다.
 */
export function slimTwinMessage(msg) {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return null;
  const kind = msg.kind;
  if (kind === 'snapshot' || kind === 'delta') {
    if (typeof msg.map_id !== 'string') return null;
    const sources = Array.isArray(msg.sources) ? msg.sources.flatMap((s) => {
      if (s === null || typeof s !== 'object' || typeof s.source !== 'string') return [];
      const T = s.T_map_frame ?? null;
      const at = T !== null && typeof T === 'object' ? xyz(T.xyz) : null;
      const quat = T !== null && typeof T === 'object' && Array.isArray(T.quat_xyzw) && T.quat_xyzw.length === 4 && T.quat_xyzw.every((c) => typeof c === 'number') ? T.quat_xyzw : null;
      return [{ source: s.source, xyz: at, quat_xyzw: quat, method: typeof s.method === 'string' ? s.method : null, provider: typeof s.provider === 'string' ? s.provider : null }];
    }) : [];
    return { kind: 'map', map_id: msg.map_id, zone_id: typeof msg.zone_id === 'string' ? msg.zone_id : null, seq: num(msg.seq), ts_ms: num(msg.ts_ms), voxel_m: num(msg.voxel_m), snapshot: kind === 'snapshot', sources };
  }
  if (kind === 'coverage') {
    const nx = num(msg.nx);
    const ny = num(msg.ny);
    const cell = num(msg.cell_m);
    if (nx === null || ny === null || cell === null || nx <= 0 || ny <= 0) return null;
    const n = nx * ny;
    const known = intList(msg.known);
    const counts = intList(msg.counts);
    if (known === null || counts === null || known.length !== n || counts.length !== n) return null;
    const room = intList(msg.room);
    const occupied = intList(msg.occupied);
    return {
      kind, ts_ms: num(msg.ts_ms), cell_m: cell, x0: num(msg.x0) ?? 0, y0: num(msg.y0) ?? 0, nx, ny, known, counts,
      // room · occupied 는 나중에 더해진 칸이다 — 없으면 null 로 둔다(화면이 「방 안 모름」으로 그린다).
      room: room !== null && room.length === n ? room : null,
      occupied: occupied !== null && occupied.length === n ? occupied : null,
      blind: num(msg.blind), estimate: msg.estimate === true,
    };
  }
  if (kind === 'robot_pose') {
    const pose = msg.pose ?? null;
    if (typeof msg.source !== 'string' || pose === null || typeof pose !== 'object') return null;
    const at = xyz(pose.xyz);
    const yaw = num(pose.yaw_deg);
    if (at === null || yaw === null) return null;
    const trail = Array.isArray(msg.trail) ? msg.trail.map(xyz).filter((p) => p !== null).slice(-60) : [];
    return { kind, source: msg.source, ts_ms: num(msg.ts_ms), xyz: at, yaw_deg: yaw, via: typeof pose.via === 'string' ? pose.via : 'match', inliers: num(pose.inliers), trail };
  }
  if (kind === 'labels') {
    const labels = Array.isArray(msg.labels) ? msg.labels.flatMap((l) => {
      const at = l !== null && typeof l === 'object' ? xyz(l.xyz) : null;
      return at === null || typeof l.name !== 'string' ? [] : [{ name: l.name, source: typeof l.source === 'string' ? l.source : null, conf: num(l.conf), xyz: at }];
    }) : [];
    const tracks = Array.isArray(msg.tracks) ? msg.tracks.flatMap((tr) => {
      const at = tr !== null && typeof tr === 'object' ? xyz(tr.xyz) : null;
      if (at === null) return [];
      const trail = Array.isArray(tr.trail) ? tr.trail.map(xyz).filter((p) => p !== null).slice(-TRACK_TRAIL_MAX) : [];
      return [{ name: typeof tr.name === 'string' ? tr.name : '?', source: typeof tr.source === 'string' ? tr.source : null, track_id: tr.track_id ?? null, xyz: at, trail }];
    }) : [];
    const views = Array.isArray(msg.views) ? msg.views.flatMap((v) => {
      if (v === null || typeof v !== 'object' || typeof v.source !== 'string') return [];
      const T = mat4(v.T);
      if (T === null) return [];
      const K = Array.isArray(v.K) && v.K.length === 3 && v.K.every((row) => Array.isArray(row) && row.length === 3) ? v.K : null;
      return [{ source: v.source, kind: v.kind === 'pano' || K === null ? 'pano' : 'pinhole', T, K, width: num(v.width), height: num(v.height) }];
    }) : [];
    return { kind, ts_ms: num(msg.ts_ms), labels, tracks, views };
  }
  if (kind === 'map_proposal') {
    if (typeof msg.map_id !== 'string') return null;
    const reason = Array.isArray(msg.reason) ? msg.reason.filter((r) => typeof r === 'string') : [];
    const metrics = msg.metrics !== null && typeof msg.metrics === 'object' && !Array.isArray(msg.metrics) ? msg.metrics : {};
    const missing = Array.isArray(metrics.missing) ? metrics.missing.filter((r) => typeof r === 'string') : [];
    const diff = msg.diff !== null && typeof msg.diff === 'object' && !Array.isArray(msg.diff) ? msg.diff : null;
    return {
      kind, map_id: msg.map_id, ts_ms: num(msg.ts_ms), work_saved_at_ms: num(msg.work_saved_at_ms), score: num(msg.score),
      plateau: msg.plateau === true, reason, missing,
      diff: diff === null ? null : {
        against: typeof diff.against === 'string' ? diff.against : null,
        unknown_to_known_m2: num(diff.unknown_to_known_m2), free_to_occ_m2: num(diff.free_to_occ_m2), occ_to_free_m2: num(diff.occ_to_free_m2),
      },
    };
  }
  if (kind === 'map_confirmed') {
    const cmd = msg.cmd === 'confirm' || msg.cmd === 'reject' ? msg.cmd : null;
    return {
      kind, ts_ms: num(msg.ts_ms), ok: msg.ok === true, cmd, map_id: typeof msg.map_id === 'string' ? msg.map_id : null,
      version: typeof msg.version === 'string' ? msg.version : null, by: typeof msg.by === 'string' ? msg.by : null,
      error: typeof msg.error === 'string' ? msg.error : null,
    };
  }
  if (kind === 'objects') {
    const objects = Array.isArray(msg.objects) ? msg.objects.flatMap((o) => {
      if (o === null || typeof o !== 'object') return [];
      const state = OBJECT_STATES[o.state] ?? (Object.values(OBJECT_STATES).includes(o.state) ? o.state : null);
      const at = xyz(o.xy);
      if (state === null || at === null) return [];
      const evidence = Array.isArray(o.evidence) ? o.evidence.filter((e) => typeof e === 'string') : [];
      const self = evidence.map((e) => /^로봇 위치 \((.+)\)$/.exec(e)?.[1] ?? null).find((n) => n !== null) ?? null;
      return [{ id: o.id ?? null, state, xy: [at[0], at[1]], cls: typeof o.cls === 'string' ? o.cls : null, area_m2: num(o.area_m2), moved_m: num(o.moved_m), robot: self }];
    }).slice(0, OBJECTS_MAX) : [];
    return { kind, ts_ms: num(msg.ts_ms), objects };
  }
  if (kind === 'hud') {
    const localize = msg.localize !== null && typeof msg.localize === 'object' && !Array.isArray(msg.localize) ? msg.localize : null;
    return { kind, ts_ms: num(msg.ts_ms), localize };
  }
  return null;
}

/** `XREVRANGE` 한 항목 → `{ id, atMs, msg }`. `data` 칸이 JSON 이 아니면 null. */
export function entryMessage(entry) {
  if (!Array.isArray(entry) || entry.length !== 2 || !Array.isArray(entry[1])) return null;
  const id = Buffer.isBuffer(entry[0]) ? entry[0].toString('utf8') : String(entry[0]);
  let data = null;
  for (let i = 0; i + 1 < entry[1].length; i += 2) {
    const name = Buffer.isBuffer(entry[1][i]) ? entry[1][i].toString('utf8') : String(entry[1][i]);
    if (name === 'data') data = entry[1][i + 1];
  }
  if (data === null) return null;
  let msg;
  try { msg = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)); } catch { return null; }
  const ms = Number(id.split('-')[0]);
  return { id, atMs: Number.isFinite(ms) ? ms : null, msg };
}

/** id 비교 — `ms-seq`. */
export function compareId(a, b) {
  const [am, as] = String(a).split('-').map(BigInt);
  const [bm, bs] = String(b).split('-').map(BigInt);
  if (am !== bm) return am < bm ? -1 : 1;
  return as === bs ? 0 : as < bs ? -1 : 1;
}
/** 바로 다음 id (그것보다 큰 가장 작은 id) — 새로 온 것만 읽는 아래 끝. */
export function nextId(id) {
  const [ms, seq] = String(id).split('-').map(BigInt);
  return `${ms}-${(seq ?? 0n) + 1n}`;
}
/** 바로 앞 id — 거꾸로 넘길 때 위 끝. `(id` 꼴(Redis 6.2+)을 안 써서 옛 Redis 에서도 돈다. */
export function prevId(id) {
  const [ms, seq] = String(id).split('-').map(BigInt);
  if ((seq ?? 0n) > 0n) return `${ms}-${seq - 1n}`;
  return ms > 0n ? `${ms - 1n}-18446744073709551615` : null;
}

/** 빈 상태. */
export function emptyTwinState() {
  return { topId: null, topAtMs: null, topChangedAt: null, latest: { map: null, coverage: null, labels: null, hud: null, map_proposal: null, map_confirmed: null, objects: null }, robots: {} };
}

/**
 * 항목들(**새것이 앞** — XREVRANGE 순서)을 상태에 합친다. kind 마다 지금 것보다 새것이면 갈아 끼운다.
 * 지도가 새로 시작되면(`map_id` 가 바뀜) 그보다 오래된 사각지대 · 탐지 · 로봇 위치는 버린다 — 좌표가 다른 지도다.
 */
export function mergeEntries(state, entries, nowMs = Date.now()) {
  const next = { ...state, latest: { ...state.latest }, robots: { ...state.robots } };
  for (const entry of entries) {
    const got = entryMessage(entry);
    if (got === null) continue;
    if (next.topId === null || compareId(got.id, next.topId) > 0) {
      next.topId = got.id;
      next.topAtMs = got.atMs;
      next.topChangedAt = nowMs;
    }
    const slim = slimTwinMessage(got.msg);
    if (slim === null) continue;
    const item = { id: got.id, atMs: got.atMs, msg: slim };
    if (slim.kind === 'robot_pose') {
      const have = next.robots[slim.source];
      if (have === undefined || compareId(got.id, have.id) > 0) next.robots[slim.source] = item;
      continue;
    }
    const have = next.latest[slim.kind] ?? null;
    if (have === null || compareId(got.id, have.id) > 0) next.latest[slim.kind] = item;
  }
  // 지도가 바뀌었다 — 그 지도 첫 항목보다 오래된 것은 다른 좌표계다.
  const map = next.latest.map;
  if (map !== null && state.latest.map !== null && state.latest.map.msg.map_id !== map.msg.map_id) {
    for (const kind of ['coverage', 'labels', 'hud', 'objects']) {
      const it = next.latest[kind];
      if (it !== null && compareId(it.id, map.id) < 0) next.latest[kind] = null;
    }
    for (const [src, it] of Object.entries(next.robots)) if (compareId(it.id, map.id) < 0) delete next.robots[src];
  }
  return next;
}

/** 처음 넘길 때 다 찾았나. */
export function foundWanted(state) {
  return WANTED.every((kind) => state.latest[kind] !== null);
}

/** 화면에 보낼 모양 — 항목마다 스트림 시계로 잰 나이를 붙인다. */
export function twinView(state, key, nowMs = Date.now()) {
  const age = (item) => (item === null || item.atMs === null || state.topAtMs === null ? null : Math.max(0, state.topAtMs - item.atMs));
  const wrap = (item) => (item === null ? null : { id: item.id, atMs: item.atMs, ageMs: age(item), msg: item.msg });
  return {
    key,
    topId: state.topId,
    topAtMs: state.topAtMs,
    quietMs: state.topChangedAt === null ? null : Math.max(0, nowMs - state.topChangedAt),
    map: wrap(state.latest.map),
    coverage: wrap(state.latest.coverage),
    labels: wrap(state.latest.labels),
    hud: wrap(state.latest.hud),
    proposal: wrap(state.latest.map_proposal ?? null),
    confirmed: wrap(state.latest.map_confirmed ?? null),
    objects: wrap(state.latest.objects ?? null),
    robots: Object.fromEntries(Object.entries(state.robots).map(([src, item]) => [src, wrap(item)])),
  };
}

/** `XREVRANGE key end start COUNT n` 한 번 → 항목 배열(새것이 앞). `connect` 는 검사가 갈아 끼운다. */
export function readRange({ host, port, key, end = '+', start = '-', count, timeoutMs = 4000, connect = net.connect }) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    let buf = Buffer.alloc(0);
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`${timeoutMs / 1000}초 안에 Redis 가 답하지 않았습니다`)), timeoutMs);
    socket.on('connect', () => socket.write(encodeCommand(['XREVRANGE', key, end, start, 'COUNT', String(count)])));
    socket.on('error', (error) => finish(error));
    socket.on('close', () => finish(new Error('Redis 가 답 없이 닫았습니다')));
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_REPLY) { finish(new Error('Redis 답이 너무 큽니다')); return; }
      let got;
      try { got = parseResp(buf); } catch (error) { finish(error); return; }
      if (got === null) return;
      const [value] = got;
      if (value !== null && typeof value === 'object' && !Array.isArray(value) && 'error' in value) { finish(new Error(`Redis: ${value.error}`)); return; }
      finish(null, Array.isArray(value) ? value : []);
    });
  });
}

/** 구역(`host:port/key`)마다 상태. */
const caches = new Map();

/**
 * 한 번 묻는다 → `twinView` 모양. 처음이면 거꾸로 넘기고, 그다음부터는 새로 온 것만 읽는다.
 * `range` 는 검사가 갈아 끼운다(`readRange` 와 같은 인자).
 */
export async function readTwin({ host, port, key, range = readRange, nowMs = () => Date.now(), cache = caches }) {
  const at = `${host}:${port}/${key}`;
  let state = cache.get(at) ?? emptyTwinState();
  if (state.topId === null) {
    let end = '+';
    let scanned = 0;
    while (scanned < TWIN_SCAN_MAX) {
      const entries = await range({ host, port, key, end, start: '-', count: TWIN_PAGE });
      if (entries.length === 0) break;
      noteSnapshots(at, entries);
      state = mergeEntries(state, entries, nowMs());
      scanned += entries.length;
      if (foundWanted(state) || entries.length < TWIN_PAGE) break;
      const last = entryMessage(entries[entries.length - 1])?.id ?? (Buffer.isBuffer(entries[entries.length - 1]?.[0]) ? entries[entries.length - 1][0].toString('utf8') : null);
      end = last === null ? null : prevId(last);
      if (end === null) break;
    }
  } else {
    const entries = await range({ host, port, key, end: '+', start: nextId(state.topId), count: TWIN_TAIL_MAX });
    noteSnapshots(at, entries);
    state = mergeEntries(state, entries, nowMs());
  }
  cache.set(at, state);
  return twinView(state, key, nowMs());
}

// ── 실물 바탕 (261207) ──────────────────────────────────────────────────────

/** 바탕 그림을 찾으러 거꾸로 넘길 때 한 쪽 — snapshot 한 건이 수 MB 일 수 있어 작게. */
export const BACKDROP_PAGE = 4;
/** 구역(`host:port/key`)마다 마지막 바탕 그림 `{ id, atMs, raster }`. */
const backdrops = new Map();
const missedAt = new Map();
export const BACKDROP_RESCAN_MS = 10_000;

/** 받은 항목(새것이 앞) 가운데 가장 새 snapshot 을 그림으로 줄여 둔다. 이미 쥔 것보다 새것일 때만. */
export function noteSnapshots(at, entries, cache = backdrops) {
  for (const entry of entries) {
    const got = entryMessage(entry);
    if (got === null || got.msg?.kind !== 'snapshot') continue;
    const have = cache.get(at);
    if (have !== undefined && compareId(got.id, have.id) <= 0) return;
    const raster = rasterizeSnapshot(got.msg);
    if (raster !== null) cache.set(at, { id: got.id, atMs: got.atMs, raster });
    return;
  }
}

/**
 * 바탕 그림 한 번 묻기. `since` 가 지금 쥔 것과 같으면 `{ same: true, id }` 만(그림이 안 바뀜).
 * 아직 없으면 스트림을 거꾸로 넘겨 가장 새 snapshot 을 찾는다(최대 200 건). 그래도 없으면 `{ id: null }`.
 * 나이(`ageMs`)는 요약(`readTwin`)과 같은 스트림 시계로 잰다.
 */
export async function readTwinBackdrop({ host, port, key, since = null, range = readRange, cache = backdrops, twinCache = caches, nowMs = () => Date.now() }) {
  const at = `${host}:${port}/${key}`;
  // snapshot 이 없던 스트림을 묻는 때마다 200 건씩 다시 넘기지 않게 — 10 초에 한 번만 다시 찾는다.
  if (!cache.has(at) && nowMs() - (missedAt.get(at) ?? -Infinity) >= BACKDROP_RESCAN_MS) {
    missedAt.set(at, nowMs());
    let end = '+';
    let scanned = 0;
    while (scanned < TWIN_SCAN_MAX && !cache.has(at)) {
      const entries = await range({ host, port, key, end, start: '-', count: BACKDROP_PAGE });
      if (entries.length === 0) break;
      noteSnapshots(at, entries, cache);
      scanned += entries.length;
      if (entries.length < BACKDROP_PAGE) break;
      const last = entryMessage(entries[entries.length - 1])?.id ?? null;
      end = last === null ? null : prevId(last);
      if (end === null) break;
    }
  }
  const have = cache.get(at);
  if (have === undefined) return { key, id: null };
  const top = twinCache.get(at)?.topAtMs ?? null;
  const ageMs = top === null || have.atMs === null ? null : Math.max(0, top - have.atMs);
  if (since !== null && since === have.id) return { key, id: have.id, same: true, ageMs };
  return { key, id: have.id, atMs: have.atMs, ageMs, ...have.raster };
}
