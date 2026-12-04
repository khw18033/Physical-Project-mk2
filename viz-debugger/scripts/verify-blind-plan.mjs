// verify:blind-plan (261203 신설 — 사각지대 탐지 · 계획서 §4 · §5-2)
//
// **격자 · 사각지대 묶음 · 관측 지점 · 경로 · 재탐색 · 막힘 판정 · 방위 부호가 맞는가.** 순수 함수만 부른다.
// 장면은 가짜 트윈(`twin-stream-mock.mjs`)과 같은 방이다 — 시안 그림과 같다.
//
// 막으려는 실패:
//  1. 사각지대 식이 data_stream 과 다르다(unseen · unwatched 둘 다 잡아야 한다).
//  2. 경로가 장애물 · 부풀림 칸 · 사람 원을 지난다.
//  3. 재탐색이 사람 원을 안 피한다 / 길이 없는데 길을 낸다.
//  4. 막힘 판정 — 앞 카메라 · 경로 위 사람은 막힘, 경로 뒤 사람 · 목적지 너머 검출 · 오래된 값은 막힘이 아니다.
//  5. 방위 부호 — 지도 반시계 90° 는 turn −90 (오른쪽 +).
// 대조군 포함.

import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const load = (...p) => import(pathToFileURL(join(root, ...p)).href);

const { mockScene, sceneCoverage } = await load('scripts', 'twin-stream-mock.mjs');
const { gridOf, clustersOf, planRoute, cellOf, filledRatio, pathLength, ROBOT_R } = await load('src', 'blindspot', 'plan.ts');
const { judgeBlock, pathAhead, segDist } = await load('src', 'blindspot', 'blockage.ts');
const { turnCmdDeg, yawAfterTurn, wrapDeg, yawOfQuat, toScreen, fromScreen } = await load('src', 'blindspot', 'frame.ts');
const { quatOfR, camR } = await load('scripts', 'twin-stream-mock.mjs');

const failures = [];
const controls = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

const scene = mockScene();
const cov = sceneCoverage(scene);
const inside = (p, r) => p.x >= r.x[0] && p.x < r.x[1] && p.y >= r.y[0] && p.y < r.y[1];

/** 꺾은선을 2 cm 마다 따라가며 장애물(부풀림 포함) · 원과의 거리를 본다. */
function walk(path, fn) {
  for (let k = 1; k < path.length; k += 1) {
    const a = path[k - 1], b = path[k];
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.02));
    for (let i = 0; i <= n; i += 1) fn({ x: a.x + ((b.x - a.x) * i) / n, y: a.y + ((b.y - a.y) * i) / n });
  }
}
function clearance(path) {
  let min = Infinity;
  walk(path, (p) => {
    for (const o of scene.obstacles) {
      const dx = Math.max(o.x[0] - p.x, 0, p.x - o.x[1]);
      const dy = Math.max(o.y[0] - p.y, 0, p.y - o.y[1]);
      min = Math.min(min, Math.hypot(dx, dy));
    }
  });
  return min;
}

// ── 1. 사각지대 ─────────────────────────────────────────────────────────
{
  const g = gridOf(cov);
  const clusters = clustersOf(g);
  check(clusters.length === 2, `사각지대 묶음이 2개가 아니다: ${clusters.length}`);
  const a = clusters.find((c) => inside(c.center, scene.blind[0]));
  const b = clusters.find((c) => inside(c.center, scene.blind[1]));
  check(a?.kind === 'unseen' && a?.cells.length === 36, `A(책상 뒤, 바닥 못 봄)가 unseen 36칸이 아니다: ${a?.kind} ${a?.cells.length}`);
  check(b?.kind === 'unwatched' && b?.cells.length === 15, `B(선반 뒤, 지금 보는 카메라 없음)가 unwatched 15칸이 아니다: ${b?.kind} ${b?.cells.length}`);
  check(clusters[0]?.id === 'A' && clusters[1]?.id === 'B', '묶음 이름이 큰 것부터 A, B 가 아니다');
  // data_stream blind 합계와 같은 식
  let blind = 0;
  for (let i = 0; i < cov.nx * cov.ny; i += 1) if (g.blind[i]) blind += 1;
  check(blind === cov.blind, `사각지대 칸 수가 data_stream 식(blind=${cov.blind})과 다르다: ${blind}`);
  // 부풀림: 책상 가장자리 0.2 m 앞 칸은 막힘, 1 m 앞은 열림
  const near = cellOf(g, { x: 1.9, y: 1.0 });
  const far = cellOf(g, { x: 1.1, y: 1.0 });
  check(g.block[near] === 1, '책상 바로 앞 칸이 부풀림으로 막히지 않았다');
  check(g.block[far] === 0, '책상에서 0.9 m 떨어진 칸이 막혔다');
}

// ── 2. 첫 경로 ──────────────────────────────────────────────────────────
let first;
{
  first = planRoute(cov, scene.start);
  check(first.ok, `첫 경로를 못 냈다: ${JSON.stringify(first.reason)}`);
  if (first.ok) {
    check(first.target.cluster.id === 'A', `가장 넓은 A 를 안 골랐다: ${first.target.cluster.id}`);
    check(first.path[0].x === scene.start.x && first.path[0].y === scene.start.y, '경로 첫 점이 로봇 자리가 아니다');
    check(first.target.view.visible >= 0.5, `관측 지점에서 잘 안 보인다: ${first.target.view.visible}`);
    const view = first.target.view.at;
    check(!scene.obstacles.some((o) => inside(view, o)) && !inside(view, scene.blind[0]), '관측 지점이 장애물이나 unseen 사각지대 안이다');
    check(clearance(first.path) >= ROBOT_R - 0.13, `경로가 장애물에 너무 붙는다: ${clearance(first.path).toFixed(2)} m`);
    check(Math.abs(pathLength(first.path) - first.lengthM) < 0.02, '경로 길이 계산이 다르다');
  }
}

// ── 3. 재탐색 ───────────────────────────────────────────────────────────
{
  const here = { x: 2.2, y: -0.7 };
  const disc = { x: 3.0, y: -0.4, r: 0.6 };
  const again = planRoute(cov, here, { discs: [disc], onlyCluster: first.ok ? first.target.cluster.center : null });
  check(again.ok, `사람 원을 넣은 재탐색이 실패했다: ${JSON.stringify(again.reason)}`);
  if (again.ok) {
    let minDisc = Infinity;
    walk(again.path, (p) => { minDisc = Math.min(minDisc, Math.hypot(p.x - disc.x, p.y - disc.y)); });
    check(minDisc > disc.r, `재탐색 경로가 사람 원(0.6 m) 안을 지난다: ${minDisc.toFixed(2)} m`);
    check(again.target.cluster.id === 'A', '재탐색이 다른 사각지대로 바뀌었다(같은 목표여야 한다)');
  }
  // 대조군: 원 없이 같은 자리에서 낸 길은 사람 자리를 지난다(그래서 위 검사가 의미 있다)
  const plain = planRoute(cov, here, { onlyCluster: first.ok ? first.target.cluster.center : null });
  let minPlain = Infinity;
  if (plain.ok) walk(plain.path, (p) => { minPlain = Math.min(minPlain, Math.hypot(p.x - disc.x, p.y - disc.y)); });
  controls.push(`대조군: 원 없는 경로는 사람 자리에서 ${minPlain.toFixed(2)} m`);
  check(plain.ok && minPlain < disc.r, '대조군: 원 없는 경로가 사람 자리를 안 지난다 — 재탐색 검사가 무엇도 안 잰다');

  // 길이 없다: 로봇을 큰 원으로 가둔다
  const boxed = planRoute(cov, here, { discs: [{ x: 2.2, y: -0.2, r: 0.7 }, { x: 2.7, y: -0.9, r: 0.7 }, { x: 2.0, y: -1.4, r: 0.7 }, { x: 1.5, y: -0.6, r: 0.7 }], onlyCluster: first.ok ? first.target.cluster.center : null });
  check(!boxed.ok && (boxed.reason.key === 'bs.plan.noRoute' || boxed.reason.key === 'bs.plan.noViewpoint'), `갇혔는데 길을 냈다: ${JSON.stringify(boxed.ok ? boxed.path : boxed.reason)}`);

  // 사각지대 없음
  const none = planRoute(sceneCoverage({ ...scene, blind: [] }), scene.start);
  check(!none.ok && none.reason.key === 'bs.plan.noBlind', `사각지대가 없는데 ${JSON.stringify(none.ok ? 'ok' : none.reason)}`);
  // 다른 사각지대로(skip)
  const nextOne = planRoute(cov, scene.start, { skip: [first.ok ? first.target.cluster.center : { x: 0, y: 0 }] });
  check(nextOne.ok && nextOne.target.cluster.id === 'B', `A 를 건너뛰었는데 B 를 안 골랐다: ${nextOne.ok ? nextOne.target.cluster.id : JSON.stringify(nextOne.reason)}`);
}

// ── 3-2. 지도 장애물 덜 믿기 (261204) ────────────────────────────────────
// 실물 트윈은 360 깊이 지도의 바닥이 떠 보여 빈 바닥이 occupied 로 잡힌다(방 896칸 중 478칸). 방을 가로지르는
// occupied 띠를 세우면, 스위치가 꺼졌을 때는 띠 너머 사각지대로 못 가고 켜면 띠를 건너 간다. 띠에 틈이 있으면 켜도 틈으로 돈다.
{
  const scene = mockScene();
  const band = { x: [2.25, 2.75], y: [-3.0, 3.0], name: 'floor-looks-raised' };
  const banded = { ...scene, obstacles: [...scene.obstacles, band] };
  const cov = sceneCoverage(banded);
  const strict = planRoute(cov, scene.start);
  check(!strict.ok, `occupied 띠가 방을 가르는데 스위치 꺼짐에서 길을 냈다: ${strict.ok ? strict.target.cluster.id : ''}`);
  const soft = planRoute(cov, scene.start, { softOccupied: true });
  check(soft.ok, `스위치를 켰는데 띠 너머로 못 간다: ${soft.ok ? '' : JSON.stringify(soft.reason)}`);
  // 켜면 띠가 시선도 막지 않아, 띠 앞에서 건너다보는 관측 지점이 설 수 있다(건너가는 것은 그 자리가 없을 때뿐).
  if (soft.ok) controls.push(`지도 장애물 덜 믿기: 목표 ${soft.target.cluster.id}, 관측 지점 (${soft.target.view.at.x.toFixed(2)}, ${soft.target.view.at.y.toFixed(2)}), 보이는 비율 ${soft.target.view.visible}`);
  // 띠에 틈(y 2.0~3.0)을 내면 켜도 빈 바닥으로 돈다 — occupied 를 비싼 칸으로 본다.
  const gapped = { ...scene, obstacles: [...scene.obstacles, { ...band, y: [-3.0, 1.0] }] };
  const covGap = sceneCoverage(gapped);
  const viaGap = planRoute(covGap, scene.start, { softOccupied: true });
  if (viaGap.ok) {
    const gg = gridOf(covGap, [], ROBOT_R, true);
    const onOcc = viaGap.path.slice(1, -1).filter((p) => { const i = cellOf(gg, p); return i !== null && gg.occupied[i]; }).length;
    controls.push(`지도 장애물 덜 믿기: 띠 꺼짐 ${strict.ok ? '길 있음' : '길 없음'}, 켬 ${soft.ok ? soft.lengthM + ' m' : '없음'}, 틈 있는 띠에서 꺾는 점 중 occupied ${onOcc}개`);
  }
  check(viaGap.ok, `틈이 있는데 길이 없다: ${viaGap.ok ? '' : JSON.stringify(viaGap.reason)}`);
}

// ── 4. 채워짐 ───────────────────────────────────────────────────────────
{
  const cells = [];
  for (let x = 3.125; x < 4.5; x += 0.25) for (let y = 0.875; y < 2.25; y += 0.25) cells.push({ x, y });
  check(filledRatio(cov, cells) === 0, '아무도 안 본 칸이 채워졌다고 센다');
  const seen = sceneCoverage(scene, (p) => inside(p, scene.blind[0]) && p.y < 1.8);
  const ratio = filledRatio(seen, cells);
  check(ratio > 0.5 && ratio < 1, `일부 본 칸의 비율이 이상하다: ${ratio}`);
}

// ── 5. 막힘 판정 ────────────────────────────────────────────────────────
{
  const now = 1_000_000;
  const pose = { x: 1.0, y: 0, yawDeg: 0 };
  const path = [{ x: 1.0, y: 0 }, { x: 4.0, y: 0 }];
  const person = (x, y) => [{ x, y, name: 'person', source: 'cam360' }];
  check(judgeBlock({ pose, path, people: person(2.0, 0.2), front: null, nowMs: now }).blocked, '경로 1 m 앞 0.2 m 옆 사람을 막힘으로 안 본다');
  check(!judgeBlock({ pose, path, people: person(0.2, 0), front: null, nowMs: now }).blocked, '로봇 뒤 사람을 막힘으로 본다');
  check(!judgeBlock({ pose, path, people: person(3.6, 0), front: null, nowMs: now }).blocked, '2 m 보다 먼 사람을 지금 막힘으로 본다');
  check(!judgeBlock({ pose, path, people: person(2.0, 1.0), front: null, nowMs: now }).blocked, '경로에서 1 m 떨어진 사람을 막힘으로 본다');
  check(!judgeBlock({ pose, path, people: [{ x: 2.0, y: 0, name: 'chair', source: null }], front: null, nowMs: now }).blocked, '사람이 아닌 이름을 사람으로 본다');
  const front = (near, d, age = 0) => ({ near, distanceM: d, name: 'person', receivedAtMs: now - age });
  const f1 = judgeBlock({ pose, path, people: [], front: front(true, 0.5), nowMs: now, remainingM: 3 });
  check(f1.blocked && f1.cause === 'front' && f1.disc.x > pose.x, `앞 카메라 0.5 m 를 막힘으로 안 보거나 원이 앞에 안 선다: ${JSON.stringify(f1)}`);
  check(!judgeBlock({ pose, path, people: [], front: front(true, 0.5, 5000), nowMs: now, remainingM: 3 }).blocked, '5초 묵은 앞 카메라 값으로 멈춘다');
  check(!judgeBlock({ pose, path, people: [], front: front(true, 0.7), nowMs: now, remainingM: 0.4 }).blocked, '목적지 너머(0.7 m > 남은 0.4 m) 검출로 멈춘다');
  check(!judgeBlock({ pose, path, people: [], front: front(false, 0.5), nowMs: now }).blocked, '가까운 장애물 없음인데 멈춘다');
  const ahead = pathAhead([{ x: 0, y: 0 }, { x: 10, y: 0 }], { x: 1, y: 0 }, 2);
  check(Math.abs(ahead[ahead.length - 1].x - 3) < 1e-6, `앞 2 m 자르기가 틀렸다: ${JSON.stringify(ahead)}`);
  check(Math.abs(segDist({ x: 1, y: 1 }, { x: 0, y: 0 }, { x: 2, y: 0 }) - 1) < 1e-9, '선분 거리 계산이 틀렸다');
}

// ── 6. 방위 · 좌표 ──────────────────────────────────────────────────────
{
  check(turnCmdDeg(0, 90) === -90, `지도 반시계 90° 가 turn −90 이 아니다: ${turnCmdDeg(0, 90)}`);
  check(turnCmdDeg(170, -170) === -20, `170° → −170° 는 반시계 20°(turn −20)여야 한다: ${turnCmdDeg(170, -170)}`);
  check(Math.abs(yawAfterTurn(10, -90) - 100) < 1e-9, 'turn −90 뒤 yaw 가 +90 늘지 않는다');
  check(wrapDeg(540) === 180 && wrapDeg(-181) === 179, 'wrapDeg 가 틀렸다');
  for (const yaw of [0, 45, -135, 170]) {
    const got = yawOfQuat(quatOfR(camR(yaw)));
    check(Math.abs(wrapDeg(got - yaw)) < 0.01, `쿼터니언 → yaw 가 ${yaw}° 를 ${got.toFixed(2)}° 로 낸다`);
  }
  const view = { scale: 40, cx: 200, xMax: 6, top: 10 };
  const s = toScreen({ x: 1, y: 2 }, view);
  const back = fromScreen(s.sx, s.sy, view);
  check(Math.abs(back.x - 1) < 1e-9 && Math.abs(back.y - 2) < 1e-9, '미니맵 화면 ↔ 지도 왕복이 틀렸다');
  check(toScreen({ x: 2, y: 0 }, view).sy < toScreen({ x: 1, y: 0 }, view).sy, '360 정면(+x)이 위가 아니다');
  check(toScreen({ x: 0, y: 1 }, view).sx < toScreen({ x: 0, y: 0 }, view).sx, '왼쪽(+y)이 화면 왼쪽이 아니다');
}

for (const line of controls) console.log(`  ${line}`);
if (failures.length > 0) {
  console.error(`❌ verify:blind-plan 실패 ${failures.length}건`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('✅ verify:blind-plan — 사각지대 식 · 경로 · 재탐색 · 막힘 판정 · 방위 부호 · 지도 장애물 덜 믿기');
