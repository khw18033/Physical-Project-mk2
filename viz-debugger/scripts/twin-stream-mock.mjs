/**
 * scripts/twin-stream-mock.mjs (261203 신설 — 사각지대 탐지 · 가짜 디지털 트윈)
 *
 * **data_stream 트윈 러너 없이** `twin_stream:<구역>` 을 흉내 낸다. 작은 Redis(RESP) 서버라 가시화 창구
 * (`/vision-stream/twin`)가 진짜 Redis 처럼 붙는다. 받는 명령은 `XREVRANGE` 하나(창구와 같다) · `PING`.
 *
 *   npm run twin:mock -- [--port 6390] [--zone twin] [--person none|stand|walk] [--coverage-every 10] [--no-robot]
 *   → 연결 관리의 추론 스트림 Redis 칸에 redis://127.0.0.1:6390 을 넣는다.
 *
 * 장면은 시안 그림(`documents/작업프롬프트/사각지대탐지_시안_261203/`)과 같은 방이다: 360 원점, 책상 · 선반 · 캐비닛,
 * 책상 뒤 사각지대 A, 선반 뒤 B. 로봇(robot1)은 출발 자리에 서 있다(이 가짜는 로봇 명령을 받지 않는다 — 실행기 검사는
 * `verify:blind-link` 가 가짜 로봇을 직접 몬다).
 *
 * 순수 함수(`mockScene` · `sceneCoverage` · `quatOfR`)는 검사(`verify:blind-plan` · `verify:twin-map`)가 그대로 부른다.
 */

import net from 'node:net';
import { encodeCommand, parseResp } from './vision-redis-latest.mjs';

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
export function sceneMessages({ scene = mockScene(), t = 0, person = 'none', robot = true, mapId = 'twin-mock0001', seq = 0, robotPose = null, seenBy = null } = {}) {
  const now = Date.now();
  const rp = robotPose ?? scene.start;
  const personAt = person === 'stand' ? scene.person
    : person === 'walk' ? { x: 3.0, y: -2.2 + 2.0 * (0.5 + 0.5 * Math.sin(t / 3)) } : null;
  const snapshot = {
    schema: 'twin/1', zone_id: 'twin', map_id: mapId, seq, ts_ms: now, map_frame: 'map', voxel_m: 0.025, kind: 'snapshot',
    // 진짜 지도처럼 무거운 점 덩어리 — 창구가 버려야 한다.
    geometry: { blocks_added: [{ key: [0, 0, 0], n: 20000, points_b64: 'A'.repeat(160_000), colors_b64: 'B'.repeat(80_000), src: 'cam360' }], blocks_removed: [] },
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

/** RESP 서버. `streams` 는 키 → MockStream. `log` 에 받은 명령을 쌓는다(검사가 본다). */
export function startRedisMock({ port = 6390, host = '127.0.0.1', streams, log = [] }) {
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
        if (cmd !== 'XREVRANGE') { socket.write(`-ERR mock knows only XREVRANGE\r\n`); continue; }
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
  const stream = new MockStream();
  const streams = new Map([[`twin_stream:${zone}`, stream]]);
  await startRedisMock({ port, streams });
  const t0 = Date.now();
  let tick = 0;
  let lastCov = -Infinity;
  const step = () => {
    const t = (Date.now() - t0) / 1000;
    const { all, coverage } = sceneMessages({ t, person, robot, seq: tick });
    // 러너처럼 1 초에 몇 건 — snapshot 은 2 초마다
    for (const msg of all) if (msg.kind !== 'snapshot' || tick % 2 === 0) stream.add(msg);
    if (t - lastCov >= coverageEvery) { stream.add(coverage); lastCov = t; }
    tick += 1;
  };
  step();
  setInterval(step, 1000);
  console.log(`가짜 트윈 스트림: redis://127.0.0.1:${port} 키 twin_stream:${zone} (사람 ${person}, coverage ${coverageEvery}초마다${robot ? '' : ', 로봇 없음'})`);
}
