/**
 * scripts/twin-stream-mock.mjs (261203 신설 — 사각지대 탐지 · 가짜 디지털 트윈)
 *
 * **data_stream 트윈 러너 없이** `twin_stream:<구역>` 을 흉내 낸다. 작은 Redis(RESP) 서버라 가시화 창구
 * (`/vision-stream/twin`)가 진짜 Redis 처럼 붙는다. 받는 명령은 `XREVRANGE`(창구와 같다) · `XADD`(맵 확정 명령, 261207) · `PING`.
 *
 *   npm run twin:mock -- [--port 6390] [--zone twin] [--person none|stand|walk] [--coverage-every 10] [--no-robot]
 *                        [--drift] [--proposal-every 60] [--mover none|cart]
 *   → 연결 관리의 추론 스트림 Redis 칸에 redis://127.0.0.1:6390 을 넣는다.
 *
 * 261207 — snapshot 에 진짜 모양의 점(float16 · 색)을 싣는다. 바닥 · 책상 · 선반 · 캐비닛 · 벽, 360 에서 가구 뒤로 가려진 쐐기는 비운다.
 * `--drift` 는 먼 바닥이 떠 보이는 자리(점이 바닥 위 20 ~ 30 cm, coverage 는 장애물)를 하나 더한다 — 「어긋난 칸」 표시를 볼 때.
 * `--proposal-every N` 은 N 초마다 맵 확정 제안(map_proposal)을 낸다. 화면이 보낸 확정 · 거절 명령(`XADD twin_map_cmd:<구역>`)은
 * 받아 두고 2 초 뒤 결과(map_confirmed)를 낸다 — 진짜 러너는 맵을 저장할 때(기본 120 초) 처리한다.
 * `--mover cart` 는 장면 물체(objects, 261207 이동 장애물)를 낸다 — 출발 자리와 A 사이를 오가는 수레(이동 물체), 머문 상자 하나,
 * 배경 물체 하나. 로봇이 있으면 로봇 자리에 그 로봇 자신(근거 「로봇 위치 (robot1)」)도 낸다 — 진짜 러너처럼.
 *
 * 장면은 시안 그림(`documents/작업프롬프트/사각지대탐지_시안_261203/`)과 같은 방이다: 360 원점, 책상 · 선반 · 캐비닛,
 * 책상 뒤 사각지대 A, 선반 뒤 B. 로봇(robot1)은 출발 자리에 서 있다(이 가짜는 로봇 명령을 받지 않는다 — 실행기 검사는
 * `verify:blind-link` 가 가짜 로봇을 직접 몬다).
 *
 * 순수 함수(`mockScene` · `sceneCoverage` · `quatOfR`)는 검사(`verify:blind-plan` · `verify:twin-map`)가 그대로 부른다.
 */

import net from 'node:net';
import { encodeCommand, parseResp } from './vision-redis-latest.mjs';
import { encodeBlocks } from './twin-backdrop.mjs';

export function mockScene() {
  return {
    cell: 0.25,
    room: { x: [-0.5, 6.5], y: [-3.0, 3.0] },
    obstacles: [
      { x: [2.0, 3.0], y: [0.5, 2.0], name: 'desk' },
      { x: [4.75, 5.25], y: [-3.0, -1.75], name: 'shelf' },
      { x: [6.0, 6.5], y: [-0.5, 1.0], name: 'cabinet' },
    ],
    // unseen = 바닥을 본 적 없음, unwatched = 바닥은 보였으나 지금 보는 카메라 없음
    blind: [
      { id: 'A', x: [3.0, 4.5], y: [0.75, 2.25], kind: 'unseen' },
      { id: 'B', x: [5.25, 6.5], y: [-3.0, -2.25], kind: 'unwatched' },
    ],
    start: { x: 0.8, y: -1.5, yawDeg: 30 },
    person: { x: 3.0, y: -0.4 },
  };
}

const inside = (p, r) => p.x >= r.x[0] && p.x < r.x[1] && p.y >= r.y[0] && p.y < r.y[1];

/** 먼 바닥이 떠 보이는 자리 (`--drift`) — 점은 바닥 위 20 ~ 30 cm, coverage 는 장애물로 본다. */
export const DRIFT_ZONE = { x: [5.5, 6.0], y: [1.75, 2.75], name: 'drift' };

/** 위 장면에 `--drift` 자리를 더한 것. */
export function driftScene(scene = mockScene()) {
  return { ...scene, obstacles: [...scene.obstacles, DRIFT_ZONE] };
}

const OBJECT_LOOK = { desk: { z: 0.75, rgb: [150, 108, 70] }, shelf: { z: 1.8, rgb: [88, 92, 100] }, cabinet: { z: 1.2, rgb: [120, 136, 152] } };

/** 결정적 난수 (점 지도가 판마다 같게). */
function seeded(seed) { let v = seed; return () => { v = (v * 1103515245 + 12345) & 0x7fffffff; return v / 0x7fffffff; }; }

/**
 * 장면 → 점 `[[x, y, z, r, g, b], …]` (5 cm 간격). 360(원점)에서 가구 뒤로 가려진 바닥은 비운다.
 * `drift` 자리는 바닥 대신 20 ~ 30 cm 높이에 바닥 색 점을 둔다.
 */
export function scenePoints(scene = mockScene()) {
  const rnd = seeded(11);
  const pts = [];
  const step = 0.05;
  const solid = scene.obstacles.filter((o) => o.name !== 'drift');
  const shadowed = (x, y) => solid.some((o) => {
    if (inside({ x, y }, o)) return false;
    for (let k = 1; k < 20; k += 1) { const t = k / 20; if (inside({ x: x * t, y: y * t }, o)) return true; }
    return false;
  });
  for (let x = scene.room.x[0] + step / 2; x < scene.room.x[1]; x += step) {
    for (let y = scene.room.y[0] + step / 2; y < scene.room.y[1]; y += step) {
      const p = { x, y };
      const ob = scene.obstacles.find((o) => inside(p, o));
      const wall = x > scene.room.x[1] - 0.1 || y < scene.room.y[0] + 0.1 || y > scene.room.y[1] - 0.1;
      const n = 0.9 + rnd() * 0.2;
      if (ob?.name === 'drift') { const v = 200 * n; pts.push([x, y, 0.2 + rnd() * 0.1, v, v - 8, v - 22]); continue; }
      if (ob) { const look = OBJECT_LOOK[ob.name] ?? { z: 1.0, rgb: [100, 100, 100] }; pts.push([x, y, look.z, ...look.rgb.map((c) => Math.min(255, c * n))]); continue; }
      if (wall) { const v = 165 * n; pts.push([x, y, 1.0 + rnd() * 0.9, v, v, v + 6]); continue; }
      if (shadowed(x, y) || rnd() > Math.max(0.25, 1 - Math.hypot(x, y) / 10)) continue;
      const v = 215 * n - Math.hypot(x, y) * 3;
      pts.push([x, y, (rnd() - 0.5) * 0.02, v, v - 8, v - 22]);
    }
  }
  return pts.map((q) => [q[0], q[1], q[2], Math.round(q[3]), Math.round(q[4]), Math.round(q[5])]);
}

const blockCache = new Map();
function sceneBlocks(scene) {
  const k = JSON.stringify(scene.obstacles);
  if (!blockCache.has(k)) blockCache.set(k, encodeBlocks(scenePoints(scene)));
  return blockCache.get(k);
}

/**
 * 장면 → coverage 메시지 (data_stream `coverage.compute` 와 같은 칸 뜻). `seenBy` 는 로봇이 바라보는 칸을 채운다
 * — `(p) => boolean` 이 참인 칸은 counts 가 1 이 된다(로봇 시야가 그 칸을 본다).
 */
export function sceneCoverage(scene = mockScene(), seenBy = null) {
  const { cell, room } = scene;
  const nx = Math.round((room.x[1] - room.x[0]) / cell);
  const ny = Math.round((room.y[1] - room.y[0]) / cell);
  const known = [], counts = [], roomArr = [], occupied = [];
  let blindN = 0;
  for (let iy = 0; iy < ny; iy += 1) {
    for (let ix = 0; ix < nx; ix += 1) {
      const p = { x: room.x[0] + (ix + 0.5) * cell, y: room.y[0] + (iy + 0.5) * cell };
      const occ = scene.obstacles.some((o) => inside(p, o));
      const b = scene.blind.find((z) => inside(p, z)) ?? null;
      const seen = seenBy !== null && seenBy(p);
      roomArr.push(1);
      occupied.push(occ ? 1 : 0);
      if (occ) { known.push(0); counts.push(0); continue; }
      if (b === null) { known.push(1); counts.push(1); continue; }
      if (b.kind === 'unseen') { known.push(seen ? 1 : 0); counts.push(seen ? 1 : 0); if (!seen) blindN += 1; continue; }
      known.push(1); counts.push(seen ? 1 : 0); if (!seen) blindN += 1;
    }
  }
  return { kind: 'coverage', schema: 'twin/1', ts_ms: Date.now(), cell_m: cell, x0: room.x[0], y0: room.y[0], nx, ny, counts, known, room: roomArr, occupied, estimate: true, blind: blindN };
}

/** 3×3 회전 → 쿼터니언(x, y, z, w). */
export function quatOfR(R) {
  const tr = R[0][0] + R[1][1] + R[2][2];
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    return [(R[2][1] - R[1][2]) / s, (R[0][2] - R[2][0]) / s, (R[1][0] - R[0][1]) / s, s / 4];
  }
  if (R[0][0] > R[1][1] && R[0][0] > R[2][2]) {
    const s = Math.sqrt(1 + R[0][0] - R[1][1] - R[2][2]) * 2;
    return [s / 4, (R[0][1] + R[1][0]) / s, (R[0][2] + R[2][0]) / s, (R[2][1] - R[1][2]) / s];
  }
  if (R[1][1] > R[2][2]) {
    const s = Math.sqrt(1 + R[1][1] - R[0][0] - R[2][2]) * 2;
    return [(R[0][1] + R[1][0]) / s, s / 4, (R[1][2] + R[2][1]) / s, (R[0][2] - R[2][0]) / s];
  }
  const s = Math.sqrt(1 + R[2][2] - R[0][0] - R[1][1]) * 2;
  return [(R[0][2] + R[2][0]) / s, (R[1][2] + R[2][1]) / s, s / 4, (R[1][0] - R[0][1]) / s];
}

/** 광학 카메라(x 오른쪽 · y 아래 · z 앞)가 지도 yaw 방향을 수평으로 볼 때 카메라 → 지도 회전. */
export function camR(yawDeg) {
  const a = (yawDeg * Math.PI) / 180;
  const f = [Math.cos(a), Math.sin(a), 0];          // z → 앞
  const r = [Math.sin(a), -Math.cos(a), 0];         // x → 오른쪽
  const d = [0, 0, -1];                             // y → 아래
  return [[r[0], d[0], f[0]], [r[1], d[1], f[1]], [r[2], d[2], f[2]]];
}
export function camT(x, y, z, yawDeg) {
  const R = camR(yawDeg);
  return [[...R[0], x], [...R[1], y], [...R[2], z], [0, 0, 0, 1]];
}
const K = (w, h, hfov) => { const f = w / 2 / Math.tan((hfov * Math.PI) / 360); return [[f, 0, w / 2], [0, f, h / 2], [0, 0, 1]]; };

/** 지금 장면의 메시지들. `t` 는 초. */
/** 오가는 수레 자리 (`--mover cart`) — x 1.9 에서 y −2.5 ~ 0 사이를 8 초쯤에 한 번 오간다. */
export function cartAt(t) {
  return { x: 1.9, y: -2.5 + 2.5 * (0.5 + 0.5 * Math.sin(t / 2.5)) };
}

/** 장면 물체 메시지 — 러너(`scene_objects.summary`)와 같은 모양(상태는 러너가 쓰는 말 그대로). */
export function objectsMessage({ t = 0, mover = 'cart', robotPose = null, now = Date.now() } = {}) {
  const objects = [{ id: 1, state: '배경', xy: [6.2, 0.2], cls: null, moved_m: 0, area_m2: 0.7, since: 0, evidence: [] }];
  if (mover === 'cart') {
    const c = cartAt(t);
    objects.push(
      { id: 2, state: '이동 물체', xy: [c.x, c.y], cls: null, moved_m: 6.0, area_m2: 0.36, since: 0, evidence: ['깊이 변화', '이동 1.2 m'] },
      { id: 3, state: '머묾', xy: [4.2, -1.2], cls: null, moved_m: 0, area_m2: 0.16, since: 0, evidence: ['깊이 변화'] },
    );
  }
  if (robotPose !== null) objects.push({ id: 9, state: '이동 물체', xy: [robotPose.x, robotPose.y], cls: 'robot1', moved_m: 1.0, area_m2: 0.3, since: 0, evidence: ['로봇 위치 (robot1)'] });
  return { schema: 'twin/1', kind: 'objects', source: 'cam360', zone: 'twin', map_id: 'twin-mock0001', ts_ms: now, objects, changes: [], dynamic: { n: 0, points_b64: '', colors_b64: '' } };
}

export function sceneMessages({ scene = mockScene(), t = 0, person = 'none', robot = true, mapId = 'twin-mock0001', seq = 0, robotPose = null, seenBy = null, mover = 'none' } = {}) {
  const now = Date.now();
  const rp = robotPose ?? scene.start;
  const personAt = person === 'stand' ? scene.person
    : person === 'walk' ? { x: 3.0, y: -2.2 + 2.0 * (0.5 + 0.5 * Math.sin(t / 3)) } : null;
  const snapshot = {
    schema: 'twin/1', zone_id: 'twin', map_id: mapId, seq, ts_ms: now, map_frame: 'map', voxel_m: 0.025, kind: 'snapshot',
    // 진짜 지도처럼 무거운 점 덩어리 — 요약 창구는 버리고, 바탕 창구는 위에서 본 칸 그림으로 줄인다(261207).
    geometry: { blocks_added: sceneBlocks(scene), blocks_removed: [] },
    snapshot_url: null, anchors: [],
    sources: [
      { source: 'cam360', frame: 'cam360/rig', T_map_frame: { xyz: [0, 0, 0.9], quat_xyzw: quatOfR(camR(0)) }, method: 'floor_plane', provider: 'mono360_depth', ts_ms: now },
      { source: 'realsense', frame: 'realsense/rig', T_map_frame: { xyz: [6.2, 2.7, 1.2], quat_xyzw: quatOfR(camR(-135)) }, method: 'lightglue', provider: 'realsense_depth', ts_ms: now },
    ],
    objects: [], trajectories: [],
  };
  const views = [
    { source: 'cam360', kind: 'pano', T: camT(0, 0, 0.9, 0), K: null, width: 1920, height: 960 },
    { source: 'realsense', kind: 'pinhole', T: camT(6.2, 2.7, 1.2, -135), K: K(1280, 720, 87), width: 1280, height: 720 },
  ];
  if (robot) views.push({ source: 'robot1', kind: 'pinhole', T: camT(rp.x, rp.y, 0.3, rp.yawDeg), K: K(1280, 720, 120), width: 1280, height: 720 });
  const labels = {
    kind: 'labels', schema: 'twin/1', ts_ms: now, views, texts: [],
    labels: personAt === null ? [] : [{ source: 'cam360', model: 'yolo', name: 'person', conf: 0.9, xyz: [personAt.x, personAt.y, 0.9], how: 'ray' }],
    tracks: personAt === null ? [] : [{ source: 'cam360', track_id: 7, name: 'person', xyz: [personAt.x, personAt.y, 0], trail: [] }],
  };
  const out = [
    snapshot,
    labels,
    { kind: 'hud', schema: 'twin/1', ts_ms: now, sources: {}, voxels: 22000, frames: Math.round(t * 5), localize: robot ? { robot1: { tries: Math.round(t), ok: Math.round(t * 0.9) } } : {} },
    { kind: 'zones', schema: 'twin/1', ts_ms: now, zones: [] },
  ];
  if (mover !== 'none' || robot) out.push(objectsMessage({ t, mover, robotPose: robot ? rp : null, now }));
  if (robot) out.push({ kind: 'robot_pose', schema: 'twin/1', source: 'robot1', ts_ms: now, pose: { xyz: [rp.x, rp.y, 0.3], yaw_deg: rp.yawDeg, inliers: 60, via: 'match' }, trail: [[scene.start.x, scene.start.y, 0.3], [rp.x, rp.y, 0.3]], experimental: true });
  return { all: out, coverage: { ...sceneCoverage(scene, seenBy), ts_ms: now } };
}

// ── 작은 Redis ────────────────────────────────────────────────────────────────

/** 스트림 하나(새것이 뒤). id 는 `ms-seq`. */
export class MockStream {
  constructor(maxlen = 200) { this.entries = []; this.maxlen = maxlen; this.lastMs = 0; this.seq = 0; }
  add(msg, ms = Date.now()) {
    if (ms <= this.lastMs) { ms = this.lastMs; this.seq += 1; } else { this.lastMs = ms; this.seq = 0; }
    const id = `${ms}-${this.seq}`;
    this.entries.push({ id, data: JSON.stringify(msg) });
    if (this.entries.length > this.maxlen) this.entries.splice(0, this.entries.length - this.maxlen);
    return id;
  }
  /** XREVRANGE end start COUNT n — 경계는 포함, `+` · `-` 는 끝. */
  revrange(end, start, count) {
    const cmp = (a, b) => {
      const [am, as] = a.split('-').map(BigInt);
      const [bm, bs] = b.split('-').map(BigInt);
      return am === bm ? (as === bs ? 0 : as < bs ? -1 : 1) : am < bm ? -1 : 1;
    };
    const norm = (id) => (id.includes('-') ? id : `${id}-0`);
    const out = [];
    for (let k = this.entries.length - 1; k >= 0 && out.length < count; k -= 1) {
      const e = this.entries[k];
      if (end !== '+' && cmp(e.id, norm(end)) > 0) continue;
      if (start !== '-' && cmp(e.id, norm(start)) < 0) break;
      out.push(e);
    }
    return out;
  }
}

function respOf(entries) {
  const parts = [Buffer.from(`*${entries.length}\r\n`)];
  for (const e of entries) {
    const id = Buffer.from(e.id);
    const data = Buffer.from(e.data);
    parts.push(Buffer.from(`*2\r\n$${id.length}\r\n`), id, Buffer.from(`\r\n*2\r\n$4\r\ndata\r\n$${data.length}\r\n`), data, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}

/**
 * RESP 서버. `streams` 는 키 → MockStream. `log` 에 받은 명령을 쌓는다(검사가 본다).
 * 261207 — `XADD key [MAXLEN ~ n] * data <JSON>` 도 받는다(맵 확정 명령). 받으면 `onAdd(key, data, id)` 를 부른다.
 */
export function startRedisMock({ port = 6390, host = '127.0.0.1', streams, log = [], onAdd = null }) {
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        let got;
        try { got = parseResp(buf); } catch { socket.destroy(); return; }
        if (got === null) return;
        buf = buf.subarray(got[1]);
        const args = (got[0] ?? []).map((v) => (Buffer.isBuffer(v) ? v.toString('utf8') : String(v)));
        log.push(args);
        const cmd = (args[0] ?? '').toUpperCase();
        if (cmd === 'PING') { socket.write('+PONG\r\n'); continue; }
        if (cmd === 'XADD') {
          const key = args[1];
          const at = args.indexOf('*');
          if (at < 0 || args[at + 1] !== 'data' || args[at + 2] === undefined) { socket.write('-ERR mock XADD wants * data <json>\r\n'); continue; }
          if (!streams.has(key)) streams.set(key, new MockStream(100));
          let data;
          try { data = JSON.parse(args[at + 2]); } catch { data = args[at + 2]; }
          const id = streams.get(key).add(data);
          socket.write(`$${Buffer.byteLength(id)}\r\n${id}\r\n`);
          if (onAdd !== null) onAdd(key, data, id);
          continue;
        }
        if (cmd !== 'XREVRANGE') { socket.write(`-ERR mock knows only XREVRANGE, XADD\r\n`); continue; }
        const [, key, end, start, , n] = args;
        const stream = streams.get(key);
        socket.write(stream === undefined ? '*0\r\n' : respOf(stream.revrange(end, start, Number(n ?? 10))));
      }
    });
    socket.on('error', () => undefined);
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

// 직접 실행
if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')}` || process.argv[1]?.endsWith('twin-stream-mock.mjs')) {
  const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
  const port = Number(arg('port', '6390'));
  const zone = arg('zone', 'twin');
  const person = arg('person', 'none');
  const coverageEvery = Number(arg('coverage-every', '10'));
  const robot = !process.argv.includes('--no-robot');
  const drift = process.argv.includes('--drift');
  const proposalEvery = Number(arg('proposal-every', '0'));
  const mover = arg('mover', 'none');
  const scene = drift ? driftScene() : mockScene();
  const stream = new MockStream();
  const streams = new Map([[`twin_stream:${zone}`, stream]]);
  const mapId = 'twin-mock0001';
  let savedAt = Date.now();
  let version = 0;
  // 화면이 보낸 확정 · 거절 → 2 초 뒤 결과 (진짜 러너는 맵 저장 때)
  const onAdd = (key, data) => {
    if (key !== `twin_map_cmd:${zone}` || data === null || typeof data !== 'object') return;
    setTimeout(() => {
      const by = data.by || 'web';
      let res;
      if (data.cmd === 'confirm' && data.expect_work_saved_at_ms !== undefined && data.expect_work_saved_at_ms !== savedAt) res = { ok: false, error: `제안 뒤 지도가 바뀜 (제안 ${data.expect_work_saved_at_ms} · 지금 ${savedAt})` };
      else if (data.cmd === 'confirm') { version += 1; res = { ok: true, version: `v${String(version).padStart(4, '0')}` }; }
      else if (data.cmd === 'reject') res = { ok: true };
      else res = { ok: false, error: '모르는 명령' };
      stream.add({ schema: 'twin/1', kind: 'map_confirmed', zone, ts_ms: Date.now(), cmd: data.cmd ?? null, map_id: data.map_id || mapId, by, version: null, error: null, ...res });
      console.log(`맵 명령 ${data.cmd} (${by}) → ${res.ok ? res.version ?? '거절함' : res.error}`);
    }, 2000);
  };
  await startRedisMock({ port, streams, onAdd });
  const t0 = Date.now();
  let tick = 0;
  let lastCov = -Infinity;
  const step = () => {
    const t = (Date.now() - t0) / 1000;
    const { all, coverage } = sceneMessages({ scene, t, person, robot, seq: tick, mapId, mover });
    if (proposalEvery > 0 && tick > 0 && tick % proposalEvery === 0) {
      savedAt = Date.now();
      stream.add({ schema: 'twin/1', kind: 'map_proposal', zone, map_id: mapId, ts_ms: savedAt, work_saved_at_ms: savedAt, score: 0.62, plateau: true,
        reason: ['완성도 62%', '6번 그대로', '더 채워지지 않음'], metrics: { score: 0.62, missing: ['사각지대 38%'] },
        diff: { against: version > 0 ? `v${String(version).padStart(4, '0')}` : null, unknown_to_known_m2: 1.5, free_to_occ_m2: 0.25, occ_to_free_m2: 0.5 } });
    }
    // 러너처럼 1 초에 몇 건 — snapshot 은 2 초마다
    for (const msg of all) if (msg.kind !== 'snapshot' || tick % 2 === 0) stream.add(msg);
    if (t - lastCov >= coverageEvery) { stream.add(coverage); lastCov = t; }
    tick += 1;
  };
  step();
  setInterval(step, 1000);
  console.log(`가짜 트윈 스트림: redis://127.0.0.1:${port} 키 twin_stream:${zone} (사람 ${person}, coverage ${coverageEvery}초마다${robot ? '' : ', 로봇 없음'}${drift ? ', 떠 보이는 바닥' : ''}${proposalEvery > 0 ? `, 확정 제안 ${proposalEvery}초마다` : ''}${mover !== 'none' ? `, 이동 장애물 ${mover}` : ''})`);
}
