// verify:blind-track (261204 신설 — 사각지대 판의 지도 · 경로 기록과 다시보기)
//
// **판이 도는 동안 트윈 요약 맵 재료가 시각과 함께 남고, 다시보기가 그 시각의 모습을 되살리는가.**
//
// 막으려는 실패:
//  1. 격자 글로 줄였다 풀면 칸(바닥 · 방 · 장애물 · 채워짐)이 달라진다 → 다시보기 사각지대가 실제와 다르다.
//  2. 위치를 매 신호마다 남겨 기록이 커진다 · 거꾸로 움직였는데 안 남는다.
//  3. 같은 격자 · 같은 계획을 또 남긴다.
//  4. 다른 판(다른 시작 시각)의 기록이 이 판 파일에 실린다.
//  5. 다시보기가 막대 시각보다 늦은 위치 · 격자 · 계획을 그린다 · 지나온 길이 그 시각까지가 아니다.
//  6. 다시보기가 아닌데 기록 지도를 그린다 · 옛 기록(모양 다름)을 받아들인다.
//  7. 한 시간 순찰 기록이 너무 크다(임무 이력은 1.5초마다 progress.json 을 통째로 보낸다).
//  8. 연결 · 기록기 · 다시보기 불러오기에 기록이 이어지지 않았다.
//  9. (261207) 이동 장애물이 기록에 안 남는다 · 이 로봇 자신을 남긴다 · 다시보기에서 그 시각의 물체가 안 그려진다 ·
//     오래 서 있던 물체가 다시보기에서 사라진다 · 옛 기록(이동 장애물 칸 없음)에서 깨진다.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const load = (...p) => import(pathToFileURL(join(root, ...p)).href);

const T = await load('src', 'blindspot', 'blindTrack.ts');
const { setBlindRun, patchBlindRun } = await load('src', 'blindspot', 'blindStore.ts');
const { resetTwinStore, pollTwin } = await load('src', 'blindspot', 'twinStore.ts');
const { gridOf } = await load('src', 'blindspot', 'plan.ts');
const { twinSummary } = await load('src', 'blindspot', 'twinSummary.ts');
const { enterRecordReplay, leaveRecordReplay } = await load('src', 'record', 'replayMode.ts');

const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

// ── 가짜 트윈 ───────────────────────────────────────────────────────────
const NX = 20;
const NY = 16;
function coverage(fill = 0, occBand = true) {
  const n = NX * NY;
  const known = []; const room = []; const occupied = []; const counts = [];
  for (let i = 0; i < n; i += 1) {
    const ix = i % NX; const iy = Math.floor(i / NX);
    room.push(ix > 0 && ix < NX - 1 && iy > 0 && iy < NY - 1 ? 1 : 0);
    occupied.push(occBand && ix === 10 && iy > 3 ? 1 : 0);
    known.push(ix < 8 || ix < 8 + fill ? 1 : 0);
    counts.push(ix < 6 + fill ? 3 + (i % 5) : 0);
  }
  return { kind: 'coverage', ts_ms: null, cell_m: 0.25, x0: -1, y0: -2, nx: NX, ny: NY, known, counts, room, occupied, blind: null, estimate: false };
}
let twin = null;
const item = (msg) => ({ id: '1-0', atMs: 0, ageMs: 0, msg });
function setTwin({ cov, people = [], objects = null }) {
  twin = {
    key: 'twin_stream:twin', topId: '1-0', topAtMs: 0, quietMs: 0,
    map: item({ kind: 'map', map_id: 'm1', zone_id: 'twin', seq: 1, ts_ms: 0, voxel_m: 0.05, snapshot: true, sources: [{ source: 'cam360', xyz: [0, 0, 2], quat_xyzw: null, method: null, provider: null }, { source: 'camera-02', xyz: [3, 1.5, 2], quat_xyzw: [0, 0, 1, 0], method: null, provider: null }] }),
    coverage: item(cov),
    labels: item({ kind: 'labels', ts_ms: 0, labels: people.map(([x, y]) => ({ name: 'person', source: 'cam360', conf: 0.9, xyz: [x, y, 0] })), tracks: [], views: [] }),
    hud: null,
    robots: {},
    ...(objects === null ? {} : { objects: item({ kind: 'objects', ts_ms: 0, objects }) }),
  };
  // 실제 상점은 commit 으로 알린다 — 가짜 원천을 다시 꽂아 구독을 깨운다.
  resetTwinStore({ source: () => twin });
}

// ── 1. 격자 글 ──────────────────────────────────────────────────────────
for (const [fill, band] of [[0, true], [5, true], [12, false]]) {
  const cov = coverage(fill, band);
  const text = T.encodeGrid(cov);
  const back = T.decodeGrid({ t: 0, cell_m: cov.cell_m, x0: cov.x0, y0: cov.y0, nx: NX, ny: NY, grid: text });
  check(back !== null, `① 격자 글을 못 풀었다 (fill ${fill})`);
  if (back === null) continue;
  const a = gridOf(cov); const b = gridOf(back);
  for (const k of ['known', 'room', 'occupied', 'blind']) check(a[k].every((v, i) => v === b[k][i]), `① 격자 글을 풀면 ${k} 칸이 다르다 (fill ${fill})`);
  check(text.length < NX * NY, `① 격자 글이 줄지 않았다: ${text.length}자 / ${NX * NY}칸`);
}
check(T.decodeGrid({ t: 0, cell_m: 0.25, x0: 0, y0: 0, nx: 4, ny: 4, grid: 'a3' }) === null, '① 칸 수가 모자란 글을 받아들였다');

// ── 2~4. 기록 ───────────────────────────────────────────────────────────
let now = 0;
const RUN_KEY = 1_800_000_000_000;
const baseRun = {
  runKey: RUN_KEY, missionId: 'MSN-261203-01', phase: 'connect', device: 'ep-001', source: 'robot1', clusters: [], target: null, view: null,
  path: [], dropped: [], discs: [], pose: null, trail: [], attempt: 1, ask: null, filled: null, note: null, cycle: 1, visits: [], nextDueS: null,
};
setTwin({ cov: coverage(0) });
setBlindRun(baseRun);
T.beginBlindTrack('MSN-261203-01', RUN_KEY, () => now);

const path = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 1 }];
now = 1; patchBlindRun({ phase: 'plan', clusters: [{ id: 'A', center: { x: 3, y: 1 }, areaM2: 0.5, kind: 'blind' }], target: { id: 'A', center: { x: 3, y: 1 }, areaM2: 0.5, cellsAt: [{ x: 3, y: 1 }] }, path });
now = 1.5; patchBlindRun({ phase: 'move' });
// 1 초마다 5 cm 씩 20 초 — 위치는 3 cm 넘게 바뀔 때마다 남는다
for (let k = 0; k <= 20; k += 1) { now = 2 + k; patchBlindRun({ pose: { x: k * 0.05, y: 0, yawDeg: 0, via: 'twin' } }); }
// 같은 자리 1 초마다 30 번 — 5 초마다 한 번만
for (let k = 1; k <= 30; k += 1) { now = 22 + k; patchBlindRun({ pose: { x: 1, y: 0, yawDeg: 0, via: 'twin' } }); }
// 같은 자리 · 같은 격자를 트윈이 계속 보냄 — 격자는 더 안 남는다
for (let k = 0; k < 5; k += 1) { now = 53 + k; setTwin({ cov: coverage(0) }); }
// 사람이 나타나고 격자가 바뀜(로봇이 칸을 채움)
now = 60; setTwin({ cov: coverage(4), people: [[2, 1]] });
now = 60.2; setTwin({ cov: coverage(4), people: [[2.5, 1]] }); // 1 초 안 — 사람 안 남김
now = 62; setTwin({ cov: coverage(4), people: [] });
// 제자리 회전 10°
now = 63; patchBlindRun({ pose: { x: 1, y: 0, yawDeg: 10, via: 'twin' } });
now = 64; patchBlindRun({ phase: 'done' });
T.endBlindTrack();
now = 70; patchBlindRun({ pose: { x: 9, y: 9, yawDeg: 0, via: 'twin' } }); // 끝난 뒤 — 안 남는다

const tr = T.recordableBlindTrack('MSN-261203-01', RUN_KEY);
check(tr !== null, '④ 이 판 기록을 못 꺼냈다');
check(T.recordableBlindTrack('MSN-261203-01', RUN_KEY + 1) === null, '④ 다른 판(시작 시각 다름)에 이 기록을 실었다');
check(T.recordableBlindTrack('MSN-260831-01', RUN_KEY) === null, '④ 다른 임무에 이 기록을 실었다');
if (tr !== null) {
  const moving = tr.pose.filter((p) => p[0] >= 2 && p[0] <= 22);
  check(moving.length === 21, `② 5 cm 씩 움직인 21 점이 다 남아야 한다: ${moving.length}`);
  const idle = tr.pose.filter((p) => p[0] > 22 && p[0] <= 52);
  check(idle.length === 6, `② 가만히 30 초면 5 초마다 6 점: ${idle.length}`);
  check(tr.pose.some((p) => p[0] === 63 && p[3] === 10), '② 제자리 회전 10° 를 안 남겼다');
  check(!tr.pose.some((p) => p[1] === 9), '② 기록을 끝낸 뒤의 위치를 남겼다');
  check(tr.coverage.length === 2, `③ 격자는 바뀐 두 번만: ${tr.coverage.length}`);
  check(tr.coverage[1]?.t === 60, `③ 바뀐 격자 시각이 60 이어야: ${tr.coverage[1]?.t}`);
  check(tr.people.length === 3 && tr.people[1][1].length === 1 && tr.people[2][1].length === 0, `③ 사람 기록(없음 → 있음 → 없음, 1 초 안 변화는 건너뜀): ${JSON.stringify(tr.people)}`);
  const phases = tr.plan.map((p) => p.phase);
  check(JSON.stringify(phases) === JSON.stringify(['connect', 'plan', 'move', 'done']), `③ 계획은 바뀐 때만: ${phases.join(',')}`);
  check(tr.cams.length === 1 && tr.cams[0].sources.length === 2, `③ 카메라 자세는 한 번: ${tr.cams.length}`);

  // ── 5. 다시보기 ───────────────────────────────────────────────────────
  check(T.blindReplay() === null, '⑥ 다시보기가 아닌데 기록 지도가 있다');
  enterRecordReplay('261204', '120000_MSN-261203-01');
  const saved = JSON.parse(JSON.stringify(tr)); // 파일로 갔다 온 모양
  T.restoreBlindTrack(saved, 50);
  const rp = T.blindReplay();
  check(rp !== null && rp.endSec === 64 && rp.cursorSec === 64, `⑤ 막대는 끝(64초)에서 시작: ${rp?.endSec} ${rp?.cursorSec}`);

  const at10 = T.twinAt(saved, 10);
  const r10 = at10.robots.robot1;
  check(r10 !== undefined && Math.abs(r10.msg.xyz[0] - 0.4) < 1e-9, `⑤ 10초의 로봇 x 는 0.4: ${r10?.msg.xyz[0]}`);
  check(r10 !== undefined && r10.msg.trail.length === 9 && r10.msg.trail.every((p) => p[0] <= 0.4), `⑤ 10초의 지나온 길은 그때까지 9 점: ${r10?.msg.trail.length}`);
  check(at10.coverage !== null && at10.coverage.msg.known.filter(Boolean).length === T.decodeGrid(saved.coverage[0]).known.filter(Boolean).length, '⑤ 10초에 60초 격자를 그렸다');
  check(at10.labels.msg.labels.length === 0, '⑤ 10초에 60초의 사람을 그렸다');
  const at61 = T.twinAt(saved, 61);
  check(at61.labels.msg.labels.length === 1 && at61.coverage.msg.known.filter(Boolean).length > at10.coverage.msg.known.filter(Boolean).length, '⑤ 61초에 사람 · 바뀐 격자가 안 보인다');
  check(T.runAt(saved, 0.5)?.phase === 'connect' && T.runAt(saved, 1)?.target?.id === 'A' && T.runAt(saved, 64)?.phase === 'done', '⑤ 시각별 계획 단계가 틀렸다');
  check(T.runAt({ ...saved, plan: [] }, 10) === null, '⑤ 계획 기록이 없는데 계획을 지어냈다');

  const sum = twinSummary(at10, T.runAt(saved, 10), { source: 'robot1' });
  const robot = sum.robots.find((r) => r.name === 'robot1');
  check(robot !== undefined && robot.mine && robot.trail.length === 9, `⑤ 요약 맵에 기록 로봇 · 꼬리가 안 그려진다: ${JSON.stringify(robot)?.slice(0, 120)}`);
  check(sum.plan !== null && sum.plan.target?.id === 'A' && sum.plan.path.length === 3, '⑤ 요약 맵에 계획 경로 · 목표가 안 그려진다');
  check(sum.cameras.some((c) => c.name === 'camera-02'), '⑤ 요약 맵에 고정 카메라가 없다');
  check(sum.cells.some((c) => c.kind === 'blind') && sum.cells.some((c) => c.kind === 'occ'), '⑤ 요약 맵에 사각지대 · 장애물 칸이 없다');
  check(!sum.warnings.some((w) => w.key === 'bs.mm.noStream' || w.key === 'bs.mm.quiet'), `⑤ 기록 그림에 실시간 경고가 붙었다: ${sum.warnings.map((w) => w.key)}`);

  T.setBlindReplayCursor(999);
  check(T.blindReplay()?.cursorSec === 64, '⑤ 막대가 끝을 넘었다');
  T.setBlindReplayCursor(-5);
  check(T.blindReplay()?.cursorSec === 0, '⑤ 막대가 0 아래로 갔다');

  // ── 6. 옛 기록 · 다시보기 끝 ─────────────────────────────────────────
  T.restoreBlindTrack({ v: 0, pose: [] }, 10);
  check(T.blindReplay() === null, '⑥ 모양이 다른 기록을 받아들였다');
  T.restoreBlindTrack(saved, 0);
  leaveRecordReplay();
  check(T.blindReplay() === null, '⑥ 다시보기를 닫았는데 기록 지도를 그린다');
}

// ── 7. 크기 — 한 시간 순찰 ───────────────────────────────────────────────
{
  T.resetBlindTrack();
  const key = RUN_KEY + 7;
  setTwin({ cov: coverage(0) });
  setBlindRun({ ...baseRun, runKey: key });
  now = 0;
  T.beginBlindTrack('MSN-261203-01', key, () => now);
  for (let s = 1; s <= 3600; s += 1) {
    now = s;
    const a = s / 60;
    patchBlindRun({ pose: { x: 2 + Math.cos(a) * 1.5, y: Math.sin(a) * 1.5, yawDeg: (a * 57.3) % 360, via: 'twin' } });
    if (s % 10 === 0) setTwin({ cov: coverage(Math.floor(s / 10) % 12, (s / 10) % 2 === 0), people: s % 30 === 0 ? [[1 + (s % 7) * 0.3, 0.5]] : [] });
    if (s % 120 === 0) patchBlindRun({ phase: 'move', path: [{ x: 0, y: 0 }, { x: s / 1000, y: 1 }, { x: 3, y: 1 }], cycle: Math.floor(s / 600) + 1 });
  }
  T.endBlindTrack();
  const big = JSON.stringify(T.recordableBlindTrack('MSN-261203-01', key));
  const kb = Math.round(big.length / 1024);
  console.log(`  한 시간 순찰(1초마다 움직임, 10초마다 격자 바뀜) 기록: ${kb} KB`);
  check(big.length < 1024 * 1024, `⑦ 한 시간 기록이 1 MB 를 넘는다: ${kb} KB`);
}

// ── 9. 이동 장애물 (261207) ─────────────────────────────────────────────
{
  T.resetBlindTrack();
  const key = RUN_KEY + 9;
  const o = (state, x, y, extra = {}) => ({ id: null, state, xy: [x, y], cls: null, area_m2: 0.36, moved_m: 1, robot: null, ...extra });
  const self = o('mobile', 1, 0, { cls: 'robot1', robot: 'robot1' });
  setTwin({ cov: coverage(0) });
  setBlindRun({ ...baseRun, runKey: key, pose: { x: 1, y: 0, yawDeg: 0, via: 'twin' } });
  now = 0;
  T.beginBlindTrack('MSN-261203-01', key, () => now);
  now = 5; setTwin({ cov: coverage(0), objects: [self, o('mobile', 2, 1), o('stay', 3, -1)] });
  now = 5.3; setTwin({ cov: coverage(0), objects: [self, o('mobile', 2.1, 1), o('stay', 3, -1)] });   // 1 초 안 — 안 남김
  now = 8; setTwin({ cov: coverage(0), objects: [self, o('mobile', 2.5, 1), o('stay', 3, -1)] });
  now = 40; setTwin({ cov: coverage(0), objects: [self] });                                           // 다 떠남
  T.endBlindTrack();
  const tr = T.recordableBlindTrack('MSN-261203-01', key);
  const mv = tr?.movers ?? [];
  check(mv.length === 4, `⑨ 이동 장애물 기록은 처음(없음) · 5초 · 8초 · 40초 네 번: ${JSON.stringify(mv)}`);
  check(mv.every(([, list]) => list.every((m) => !(m[0] === 1 && m[1] === 0))), '⑨ 이 로봇 자신을 이동 장애물로 남겼다');
  check(mv[1]?.[1].length === 2 && mv[1][1].some((m) => m[3] === 2) && mv[1][1].some((m) => m[3] === 3), `⑨ 5초에 수레(이동 물체) · 상자(머묾)를 안 남겼다: ${JSON.stringify(mv[1])}`);
  enterRecordReplay('261207', '120000_MSN-261203-01');
  const saved = JSON.parse(JSON.stringify(tr));
  T.restoreBlindTrack(saved, 0);
  // 30초 — 8초 기록이 22초 전이지만 그때 모습 그대로 그린다(기록은 바뀔 때만 남는다).
  const at30 = twinSummary(T.twinAt(saved, 30), T.runAt(saved, 30), { source: 'robot1' });
  const kinds = at30.movers.map((m) => `${m.kind}@${m.x}`).sort().join(' ');
  check(kinds === 'mobile@2.5 stay@3', `⑨ 30초 다시보기의 이동 장애물이 틀렸다(8초 모습 그대로여야): ${kinds}`);
  check(twinSummary(T.twinAt(saved, 6), null, {}).movers.some((m) => m.kind === 'mobile' && m.x === 2), '⑨ 6초 다시보기에 그때 수레 자리(2, 1)가 안 그려진다');
  check(twinSummary(T.twinAt(saved, 45), null, {}).movers.length === 0, '⑨ 다 떠난 뒤(45초)에도 물체를 그린다');
  // 옛 기록(이동 장애물 칸 없음)
  const old = { ...saved };
  delete old.movers;
  const oldAt = T.twinAt(old, 30);
  check(oldAt.objects === null && twinSummary(oldAt, null, {}).movers.length === 0, '⑨ 옛 기록에서 이동 장애물을 지어냈다');
  leaveRecordReplay();
}

// ── 8. 이어 붙임 ────────────────────────────────────────────────────────
{
  const src = (...p) => readFileSync(join(root, ...p), 'utf8');
  const link = src('src', 'physical', 'blindLink.ts');
  check(/beginBlindTrack\(missionId, runKey, elapsedSec\)/.test(link), '⑧ 실행기 연결이 판 시작에 기록을 안 연다(시계는 기록 열과 같은 elapsedSec)');
  check(/finally \{\s*endBlindTrack\(\)/.test(link), '⑧ 실행기 연결이 판 끝에 기록을 안 닫는다');
  check(/blind: recordableBlindTrack\(view\.missionId, robotSession\(\)\.startedAtMs\)/.test(src('src', 'record', 'recorder.ts')), '⑧ 기록기가 progress.json 에 blind 를 안 싣는다');
  check(/restoreBlindTrack\(progress\.blind \?\? null/.test(src('src', 'record', 'loadRecord.ts')), '⑧ 다시보기 불러오기가 blind 를 안 채운다');
  const { ko, en } = await load('src', 'i18n', 'dict.ts');
  for (const k of Object.keys(ko).filter((k) => k.startsWith('bs.rp.'))) {
    check(en[k] !== undefined, `⑧ 영문 열쇠 없음: ${k}`);
    check(!/[·—]/.test(ko[k]), `⑧ 화면 문구에 가운뎃점이나 줄표: ${k}`);
  }
}

void pollTwin;
if (failures.length > 0) {
  console.error(`verify:blind-track 실패 ${failures.length}건`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('verify:blind-track 통과 — 격자 글 왕복 · 위치 솎기 · 바뀐 때만 · 다른 판 차단 · 시각별 되살리기 · 한 시간 크기 · 이어 붙임 · 이동 장애물');
