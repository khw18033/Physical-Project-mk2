// verify:blind-link (261203 신설 — 사각지대 탐지 · 실행기 순서)
//
// **실행기(`blindRun.ts`)가 계획서 §5 · §6 의 순서로 돌고, 돌발 때 멈추고 다시 찾으며, 노드에 갈래가 켜지는가.**
// 가짜 트윈(장면 = `twin-stream-mock.mjs`)과 가짜 로봇(명령대로 움직이고 abort 에 멈춘다)으로 돈다.
//
// 막으려는 실패:
//  1. 돌발이 없는데 우회 갈래(T-D6 ~ T-D8)가 켜진다 / 돌발인데 안 켜진다.
//  2. 막혔는데 멈추지 않는다(걷는 중 abort) · 재탐색 경로가 사람 자리를 지난다.
//  3. 잠깐 막혔다 풀렸는데 재탐색한다(T-D7 이 켜진다).
//  4. 길이 없을 때 사람에게 묻지 않고 혼자 계속 돈다 · 「임무 중단」을 골랐는데 간다.
//  5. 정지 뒤에 명령이 더 나간다 · 트윈이 없는데 움직인다.
//  6. 직진 한 걸음이 0.5 m 를 넘는다(걸음 사이에 막힘을 못 본다).
//  7. 순찰(261203 · 끝없는 임무): 한 곳을 보고 끝나 버린다 · 방금 본 곳으로 바로 다시 간다 · 처음 보는 곳이나
//     기준 시간이 지난 곳이 생겼는데 다시 안 돈다 · 「순찰 끝내기」를 눌렀는데 계속 돈다.
//  8. 아는 곳만 이동(261207): 다 채웠는데 더 돈다 · 채움이 멈췄는데 다음 각도로 안 간다 · 시간 상한을 넘긴다 ·
//     더 가까운 자리가 열렸는데 안 다가간다 · 나아지지 않는데 다가간다 · 위치를 못 잡는데 다가간다 ·
//     로봇이 모르는 칸이나 사각지대 칸 위로 걷는다.
//  9. 이동 장애물(261207): 경로 위 수레(장면 물체)에 안 멈춘다 · 이 로봇 자신이나 머문 물체에 멈춘다 ·
//     「미리 피하기」를 켰는데 만나고서야 돈다.
// 대조군 포함.

import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const load = (...p) => import(pathToFileURL(join(root, ...p)).href);

const { mockScene, sceneCoverage } = await load('scripts', 'twin-stream-mock.mjs');
const { runBlindSpot, BLIND_LIMITS } = await load('src', 'physical', 'blindRun.ts');
const { planRoute, gridOf, cellOf } = await load('src', 'blindspot', 'plan.ts');
const { TURN_CMD_SIGN, wrapDeg } = await load('src', 'blindspot', 'frame.ts');

const failures = [];
const controls = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

const LIMITS = {
  ...BLIND_LIMITS, connectWaitMs: 300, poseWaitMs: 300, poseFreshMs: 60_000, quietMaxMs: 60_000, waitClearMs: 120,
  noRouteWaitMs: 300, noRouteRetryMs: 80, dwellMaxMs: 600, lookMaxMs: 3000, pollMs: 8, poseSettleMs: 60, maxReplans: 5,
  // 순찰은 끝이 없다 — 판 하나를 보는 검사는 한 바퀴에서 끊는다(⑩ ⑪ 이 순찰을 본다).
  maxCycles: 1, watchPollMs: 20,
};
const inside = (p, r) => p.x >= r.x[0] && p.x < r.x[1] && p.y >= r.y[0] && p.y < r.y[1];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * 한 판. `opts`:
 *   person(state) → {x, y} | null   지금 사람 자리 (트윈 labels 로 나간다)
 *   front(state)  → Front | null     앞 카메라
 *   noTwin · noRobot · manual · stopWhen(state) · choice · scene
 *   look(robot, p, view, state) → bool  로봇이 칸 p 를 보나(기본: 관측 지점에서 목표 쪽 35° 안). 261207
 *   accumulate                       한 번 본 칸은 계속 채워진 채로(트윈 지도처럼). 기본은 지금 보는 칸만
 *   objects(state) → [{state, xy, robot?, area_m2?}]  장면 물체 (트윈 objects, 261207). 로봇 자신은 `self: true` 면 로봇 자리에
 *   avoid                            「이동 장애물 미리 피하기」 스위치
 */
async function runCase(opts = {}) {
  const scene = opts.scene ?? mockScene();
  const robot = { x: scene.start.x, y: scene.start.y, yaw: scene.start.yawDeg };
  const state = { t0: Date.now(), moves: [], halts: 0, emits: [], updates: [], robot, halted: false, poseId: 1, covId: 1, stopped: false, minPerson: Infinity, minMover: Infinity, phase: 'idle', askSeen: null, stopAtMoves: null, onBlind: [] };
  const view = () => state.updates.reduce((acc, u) => ({ ...acc, ...u }), {});
  /** 로봇이 관측 지점에서 목표 쪽을 보면 그 칸이 채워진다(트윈이 로봇 시야를 센다). */
  const filledSet = new Set();
  const seenBy = (p) => {
    const k = `${p.x.toFixed(3)},${p.y.toFixed(3)}`;
    if (opts.accumulate && filledSet.has(k)) return true;
    const v = view().view;
    if (!v || opts.noRobot) return false;
    let now;
    if (opts.look) now = opts.look(robot, p, v, state);
    else {
      const near = Math.hypot(robot.x - v.at.x, robot.y - v.at.y) < 0.45;
      const facing = Math.abs(wrapDeg(robot.yaw - v.faceYawDeg)) < 35;
      now = near && facing && scene.blind.some((b) => inside(p, b));
    }
    if (now && opts.accumulate) filledSet.add(k);
    return now;
  };
  let coverage = sceneCoverage(scene);
  const covTimer = setInterval(() => { coverage = sceneCoverage(scene, seenBy); state.covId += 1; }, 40);
  /** 장면 물체 — `self` 는 로봇 자리를 따라다니는 이 로봇 자신(근거 「로봇 위치 (robot1)」). */
  const objectsNow = () => (opts.objects ? opts.objects(state) : []).map((o, k) => ({
    id: k, state: o.state, xy: o.self ? [robot.x, robot.y] : o.xy, cls: o.self ? 'robot1' : null, area_m2: o.area_m2 ?? 0.36, moved_m: 1, robot: o.self ? 'robot1' : null,
  }));
  const twin = () => {
    if (opts.noTwin) return null;
    const p = opts.person ? opts.person(state) : null;
    if (p) state.minPerson = Math.min(state.minPerson, Math.hypot(robot.x - p.x, robot.y - p.y));
    const now = Date.now();
    return {
      key: 'twin_stream:twin', topId: `${now}-0`, topAtMs: now, quietMs: 0,
      map: { id: '1-0', atMs: now, ageMs: 0, msg: { kind: 'map', map_id: 'm1', zone_id: 'twin', seq: 1, ts_ms: now, voxel_m: 0.025, snapshot: true, sources: [] } },
      coverage: { id: `c-${state.covId}`, atMs: now, ageMs: 0, msg: coverage },
      labels: { id: `l-${now}`, atMs: now, ageMs: 0, msg: { kind: 'labels', ts_ms: now, labels: [], tracks: p ? [{ name: 'person', source: 'cam360', track_id: 1, xyz: [p.x, p.y, 0] }] : [], views: [] } },
      hud: null,
      ...(opts.objects ? { objects: { id: `o-${now}`, atMs: now, ageMs: 0, msg: { kind: 'objects', ts_ms: now, objects: objectsNow() } } } : {}),
      robots: opts.noRobot ? {} : { robot1: { id: `p-${state.poseId}`, atMs: now, ageMs: 0, msg: { kind: 'robot_pose', source: 'robot1', ts_ms: now, xyz: [robot.x, robot.y, 0.3], yaw_deg: robot.yaw, via: 'match', inliers: 60, trail: [] } } },
    };
  };
  const deps = {
    twin,
    twinError: () => null,
    source: () => 'robot1',
    front: () => (opts.front ? opts.front(state) : null),
    frontLive: () => true,
    async move(motion, taskId) {
      if (state.stopped) throw new Error('정지 뒤에 명령이 나갔다');
      state.moves.push({ ...motion, taskId, at: Date.now() - state.t0 });
      if (opts.stopWhen && opts.stopWhen(state)) state.stopped = true;
      state.halted = false;
      if (motion.kind === 'turn') {
        await sleep(5);
        robot.yaw = wrapDeg(robot.yaw + motion.deg / TURN_CMD_SIGN);
        state.poseId += 1;
        return { ok: true };
      }
      const a = (robot.yaw * Math.PI) / 180;
      const parts = 4;
      for (let k = 0; k < parts; k += 1) {
        await sleep(6);
        if (state.halted) { state.poseId += 1; return { ok: false, reason: 'ABORTED' }; }
        robot.x += (Math.cos(a) * motion.m) / parts;
        robot.y += (Math.sin(a) * motion.m) / parts;
        // 걸은 자리가 그때 지도의 사각지대(모르는 칸 포함) 칸인가 — 출발 0.3 m 안은 뺀다(계획도 그 칸을 열어 둔다).
        { const g = gridOf(coverage); const i = cellOf(g, robot); if (i !== null && g.blind[i] && Math.hypot(robot.x - scene.start.x, robot.y - scene.start.y) > 0.3) state.onBlind.push({ x: robot.x, y: robot.y }); }
        if (opts.person) { const p = opts.person(state); if (p) state.minPerson = Math.min(state.minPerson, Math.hypot(robot.x - p.x, robot.y - p.y)); }
        for (const o of objectsNow()) if (o.robot === null && o.state !== 'stay') state.minMover = Math.min(state.minMover, Math.hypot(robot.x - o.xy[0], robot.y - o.xy[1]));
      }
      state.poseId += 1;
      return { ok: true };
    },
    async halt() { state.halts += 1; state.halted = true; },
    emit: (taskId, status, payload, attempt) => state.emits.push({ taskId, status, payload, attempt: attempt ?? 1, at: Date.now() - state.t0 }),
    stopped: () => state.stopped,
    sleep,
    now: () => Date.now(),
    manualStart: () => opts.manual ?? null,
    takeChoice: () => {
      if (opts.choice && state.phase === (opts.choicePhase ?? 'ask')) { const c = opts.choice; state.askSeen = view().ask; opts.choice = null; return c; }
      return null;
    },
    update: (patch) => { state.updates.push(patch); if (patch.phase) state.phase = patch.phase; },
    avoidMovers: () => opts.avoid === true,
  };
  let outcome;
  // 멈춘 판은 20초 뒤 정지로 끊고 실패로 적는다 — 검사가 영영 안 끝나는 일이 없게.
  const watchdog = setTimeout(() => { state.stopped = true; state.timedOut = true; }, opts.maxMs ?? 20_000);
  try {
    outcome = await runBlindSpot({ missionId: 'MSN-261203-01' }, deps, { ...LIMITS, ...(opts.limits ?? {}) });
  } catch (error) {
    outcome = { ok: false, reason: `throw: ${error.message}` };
  } finally {
    clearInterval(covTimer);
    clearTimeout(watchdog);
  }
  if (state.timedOut) {
    const tail = state.emits.slice(-6).map((e) => `${e.taskId}:${e.status}`).join(' ');
    failures.push(`${opts.name ?? '판'} 이 20초 안에 안 끝났다 (단계 ${state.phase}, 마지막 노드 ${tail}, 명령 ${state.moves.length})`);
  }
  if (process.env.BLIND_DEBUG) console.log(opts.name, JSON.stringify(outcome), state.emits.map((e) => `${e.taskId}:${e.status}${e.attempt > 1 ? '#' + e.attempt : ''}`).join(' '));
  const statusOf = (id) => state.emits.filter((e) => e.taskId === id).map((e) => e.status);
  const last = (id) => state.emits.filter((e) => e.taskId === id).at(-1) ?? null;
  // 감시(T-D12)로 가면 목표 · 관측 지점을 비운다 — 마지막으로 세운 것을 돌려준다.
  const planned = state.updates.filter((u) => u.view).at(-1)?.view ?? null;
  return { outcome, state, statusOf, last, view: { ...view(), view: planned }, scene };
}

const firstPlan = planRoute(sceneCoverage(mockScene()), mockScene().start);
if (!firstPlan.ok) { console.error('❌ 장면에서 첫 경로가 안 선다 — 검사를 못 한다'); process.exit(1); }
/** 첫 경로 한가운데 — 사람을 세울 자리. */
const midFirst = (() => {
  const [a, b] = [firstPlan.path[0], firstPlan.path[firstPlan.path.length - 1]];
  return { x: a.x + (b.x - a.x) * 0.55, y: a.y + (b.y - a.y) * 0.55 };
})();

// ── 1. 평소 — 돌발 없음 ──────────────────────────────────────────────────
{
  const { outcome, state, statusOf, last, view } = await runCase({ name: '평소' });
  check(outcome.ok && outcome.filled >= 0.7, `평소 판이 채워짐으로 안 끝난다: ${JSON.stringify(outcome)}`);
  for (const id of ['T-D6', 'T-D7', 'T-D8']) check(statusOf(id).join(',') === 'not_executed', `돌발이 없는데 ${id} 가 ${statusOf(id).join(',')}`);
  for (const id of ['T-D0', 'T-D1', 'T-D2', 'T-D3', 'T-D4', 'T-D5', 'T-D9', 'T-D10', 'T-D11']) check(last(id)?.status === 'done', `${id} 가 완료로 안 끝났다: ${last(id)?.status}`);
  check(state.moves.filter((m) => m.kind === 'forward').every((m) => m.m <= 0.5 + 1e-9), '직진 한 걸음이 0.5 m 를 넘는다');
  check(state.moves.some((m) => m.taskId === 'T-D9' && m.kind === 'turn') || Math.abs(wrapDeg(state.robot.yaw - view.view.faceYawDeg)) < 8, '도착 뒤 사각지대 쪽으로 안 돌았다');
  check(Math.hypot(state.robot.x - view.view.at.x, state.robot.y - view.view.at.y) < 0.35, '관측 지점에 안 닿았다');
  check(state.halts === 0, '돌발이 없는데 멈춤(abort)을 냈다');
  const order = state.emits.map((e) => e.taskId);
  check(order.indexOf('T-D4') < order.lastIndexOf('T-D5') && order.lastIndexOf('T-D5') < order.lastIndexOf('T-D10'), '노드 순서가 틀렸다');
}

// ── 2. 사람이 경로에 서 있다 — 정지 · 재탐색 · 우회 ─────────────────────
{
  const { outcome, state, statusOf, last } = await runCase({ name: '사람 막힘', person: () => midFirst });
  check(outcome.ok, `우회 판이 안 끝났다: ${JSON.stringify(outcome)}`);
  check(statusOf('T-D5').includes('skipped'), `막혔는데 T-D5 가 중단으로 안 칠해졌다: ${statusOf('T-D5')}`);
  check(statusOf('T-D6').includes('failed'), `T-D6(돌발 감지)이 안 켜졌다: ${statusOf('T-D6')}`);
  check(statusOf('T-D7').includes('done'), `T-D7(재탐색)이 완료로 안 칠해졌다: ${statusOf('T-D7')}`);
  check(last('T-D8')?.status === 'done', `T-D8(우회 이동)이 완료로 안 끝났다: ${statusOf('T-D8')}`);
  check(last('T-D6')?.status === 'done' && last('T-D6')?.payload.resolved === true, '도착했는데 T-D6 이 「해결」로 안 바뀌었다');
  const d6 = state.emits.find((e) => e.taskId === 'T-D6' && e.status === 'failed');
  check(d6?.payload.cause === 'person', `돌발 근거가 사람이 아니다: ${d6?.payload.cause}`);
  check(state.minPerson > 0.55, `로봇이 사람에게 ${state.minPerson.toFixed(2)} m 까지 다가갔다`);
  const d7 = last('T-D7');
  check(Array.isArray(d7?.payload.waypoints) && d7.payload.new_m > 0, 'T-D7 에 새 경로가 안 실렸다');
  check(state.moves.some((m) => m.taskId === 'T-D8'), '우회 이동 명령이 T-D8 로 안 나갔다');
}

// ── 3. 잠깐 막혔다 풀림 — 같은 길로 재개, 재탐색 없음 ────────────────────
{
  let appearedAt = null;
  const person = (s) => {
    const near = Math.hypot(s.robot.x - midFirst.x, s.robot.y - midFirst.y) < 1.9;
    if (near && appearedAt === null) appearedAt = Date.now();
    if (appearedAt !== null && Date.now() - appearedAt < 50) return midFirst;
    return null;
  };
  const { outcome, state, statusOf, last } = await runCase({ name: '잠깐 막힘', person });
  check(outcome.ok, `잠깐 막힌 판이 안 끝났다: ${JSON.stringify(outcome)}`);
  check(statusOf('T-D6').includes('failed') && last('T-D6')?.status === 'done', `잠깐 막혔는데 T-D6 이 켜졌다 꺼지지 않았다: ${statusOf('T-D6')}`);
  check(statusOf('T-D7').join(',') === 'not_executed', `풀렸는데 재탐색했다: ${statusOf('T-D7')}`);
  check(statusOf('T-D8').join(',') === 'not_executed', `풀렸는데 우회했다: ${statusOf('T-D8')}`);
  check(state.emits.some((e) => e.taskId === 'T-D6' && e.status === 'done' && e.payload.resumed === true), '잠깐 막혔다 풀렸는데 「같은 경로로 재개」가 안 적혔다');
  controls.push(`잠깐 막힘: T-D6 ${statusOf('T-D6').join(' → ')}`);
}

// ── 4. 앞 카메라가 걷는 중에 장애물을 봤다 — 걷던 걸음을 멈춘다 ──────────
{
  let firedAt = null;
  const front = (s) => {
    const walked = s.moves.filter((m) => m.kind === 'forward').length;
    if (walked >= 2 && firedAt === null) firedAt = Date.now();
    const on = firedAt !== null && Date.now() - firedAt < 400;
    return { near: on, distanceM: on ? 0.5 : null, name: on ? 'person' : null, receivedAtMs: Date.now() };
  };
  const { outcome, state, statusOf } = await runCase({ name: '앞 카메라', front });
  check(outcome.ok, `앞 카메라 판이 안 끝났다: ${JSON.stringify(outcome)}`);
  check(state.halts >= 1, '걷는 중 앞 카메라가 막힘을 봤는데 멈춤(abort)을 안 냈다');
  const d6 = state.emits.find((e) => e.taskId === 'T-D6' && e.status === 'failed');
  check(d6?.payload.cause === 'front', `돌발 근거가 앞 카메라가 아니다: ${d6?.payload.cause}`);
  check(statusOf('T-D7').includes('done') || statusOf('T-D6').includes('done'), '앞 카메라 막힘 뒤 재개도 재탐색도 안 했다');
}

// ── 5. 계속 막힌다 — 재탐색 한도 → 사람에게 묻기 → 「임무 중단」 ────────
{
  const front = () => ({ near: true, distanceM: 0.5, name: 'box', receivedAtMs: Date.now() });
  const { outcome, state, statusOf, last } = await runCase({ name: '길 없음', front, choice: 'abort', limits: { maxReplans: 2 } });
  check(!outcome.ok && outcome.reason === 'bs.ask.aborted', `중단을 골랐는데 ${JSON.stringify(outcome)}`);
  check(state.askSeen !== null && state.askSeen !== undefined, '길이 없는데 사람에게 안 물었다');
  check(last('T-D7')?.status === 'failed', `물은 뒤 T-D7 이 실패로 안 남았다: ${statusOf('T-D7')}`);
  check(statusOf('T-D7').filter((s) => s === 'rerunning').length >= 1 || statusOf('T-D6').length >= 3, '여러 번 막혔는데 attempt 가 안 올랐다');
  const attempts = state.emits.filter((e) => e.taskId === 'T-D6').map((e) => e.attempt);
  check(Math.max(...attempts) >= 2, `T-D6 attempt 가 안 올랐다: ${attempts}`);
  const after = state.moves.filter((m) => m.at > (state.emits.find((e) => e.payload?.ask)?.at ?? Infinity));
  check(after.length === 0, '묻는 중에 명령이 나갔다');
}

// ── 6. 정지 ────────────────────────────────────────────────────────────
{
  const { outcome, state } = await runCase({ name: '정지', stopWhen: (s) => s.moves.filter((m) => m.kind === 'forward').length >= 2 });
  check(!outcome.ok && outcome.reason === 'stopped', `정지했는데 ${JSON.stringify(outcome)}`);
  check(state.moves.filter((m) => m.kind === 'forward').length === 2, `정지 뒤에 걸음이 더 나갔다: ${state.moves.length}`);
}

// ── 7. 트윈 없음 ───────────────────────────────────────────────────────
{
  const { outcome, state, last } = await runCase({ name: '트윈 없음', noTwin: true });
  check(!outcome.ok && last('T-D0')?.status === 'failed' && last('T-D0')?.payload.reason === 'bs.d0.noStream', `트윈이 없는데 T-D0: ${JSON.stringify(last('T-D0'))}`);
  check(state.moves.length === 0, '트윈이 없는데 움직였다');
}

// ── 8. 로봇 위치 없음 → 사람이 찍은 시작 위치 ────────────────────────────
{
  const none = await runCase({ name: '위치 없음', noRobot: true });
  check(!none.outcome.ok && none.last('T-D1')?.payload.reason === 'bs.d1.noPose' && none.state.moves.length === 0, `위치가 없고 찍지도 않았는데 ${JSON.stringify(none.last('T-D1'))}`);
  const s = mockScene().start;
  const hand = await runCase({ name: '수동 시작', noRobot: true, manual: { x: s.x, y: s.y, yawDeg: s.yawDeg }, stopWhen: (st) => st.moves.length >= 1 });
  check(hand.last('T-D1')?.status === 'done' && hand.last('T-D1')?.payload.via === 'manual', `찍은 시작 위치를 안 썼다: ${JSON.stringify(hand.last('T-D1'))}`);
  check(hand.state.moves.length >= 1, '찍은 시작 위치로 출발하지 않았다');
}

// ── 9. 사각지대 없음 ───────────────────────────────────────────────────
{
  const { outcome, state, last } = await runCase({ name: '사각지대 없음', scene: { ...mockScene(), blind: [] } });
  check(outcome.ok && last('T-D11')?.payload.result === 'bs.report.noBlind' && state.moves.length === 0, `사각지대가 없는데 ${JSON.stringify(last('T-D11'))} 움직임 ${state.moves.length}`);
}

// ── 10. 순찰 — 다음 사각지대 · 기준 시간 지난 곳 다시 ─────────────────────
{
  const { outcome, state, statusOf } = await runCase({ name: '순찰', limits: { maxCycles: 3, rescanMs: 400 } });
  check(outcome.ok && outcome.cycles === 3 && outcome.ended === 'limit', `세 바퀴를 안 돌았다: ${JSON.stringify(outcome)}`);
  const targets = state.emits.filter((e) => e.taskId === 'T-D3' && e.status === 'done').map((e) => e.payload.blind);
  check(targets.length === 3, `바퀴마다 목표를 하나씩 안 골랐다: ${targets.join(',')}`);
  check(targets[0] !== targets[1], `방금 본 곳(${targets[0]})으로 바로 다시 갔다: ${targets.join(',')}`);
  check(targets[2] === targets[0], `기준 시간이 지난 첫 곳을 다시 안 봤다: ${targets.join(',')}`);
  const whys = state.emits.filter((e) => e.taskId === 'T-D13' && e.payload.result === 'bs.d13.rescan').map((e) => e.payload.why);
  check(whys[0] === 'bs.d13.new' && whys[1] === 'bs.d13.stale', `재탐색 까닭이 「처음 보는 곳 → 시간 지남」이 아니다: ${whys.join(',')}`);
  const d0 = state.emits.filter((e) => e.taskId === 'T-D0' && e.status === 'rerunning').map((e) => e.attempt);
  check(d0.join(',') === '2,3', `T-D0 이 바퀴마다 attempt 를 올려 다시 켜지지 않았다: ${d0.join(',')}`);
  check(statusOf('T-D12').includes('rerunning'), `T-D12(감시)가 다시 켜지지 않았다: ${statusOf('T-D12')}`);
  check(statusOf('T-D6').every((st) => st === 'not_executed'), `돌발이 없는 순찰에서 우회 갈래가 켜졌다: ${statusOf('T-D6')}`);
  controls.push(`순찰: 목표 ${targets.join(' → ')}, 까닭 ${whys.map((w) => w.replace('bs.d13.', '')).join(' → ')}`);
}

// ── 11. 순찰 끝내기 — 감시 중에 사람이 끝낸다 ──────────────────────────────
{
  const { outcome, state, last } = await runCase({ name: '순찰 끝내기', choice: 'finish', choicePhase: 'watch', limits: { maxCycles: Number.POSITIVE_INFINITY, rescanMs: 60_000 } });
  check(outcome.ok && outcome.ended === 'finish' && outcome.cycles === 1 && state.emits.filter((e) => e.taskId === 'T-D0').every((e) => e.attempt === 1), `감시 중 끝내기를 눌렀는데 ${JSON.stringify(outcome)}`);
  check(last('T-D13')?.payload.result === 'bs.d13.finished', `끝낸 판의 T-D13 이 ${JSON.stringify(last('T-D13'))}`);
  const endAt = state.updates.findIndex((u) => u.phase === 'done');
  check(endAt >= 0 && !state.updates.slice(endAt + 1).some((u) => u.phase !== undefined), '끝낸 뒤에도 단계가 바뀌었다');
}

// ── 12. 아는 곳만 이동 — 바라보며 채우기 · 다가가기 (261207 계획 §6 ⑥ ~ ⑩) ──────────
{
  const sceneA = mockScene();
  const A = sceneA.blind[0];
  const inA = (p) => inside(p, A);
  /** 로봇 방향이 관측 방향에서 얼마나 돌았나(+ 왼쪽). */
  const offOf = (robotNow, v) => wrapDeg(robotNow.yaw - v.faceYawDeg);
  const d9Turns = (st) => st.moves.filter((m) => m.taskId === 'T-D9' && m.kind === 'turn').length;

  // ⑥ 정면에서 다 채우면 좌우로 돌지 않는다.
  {
    const { outcome, state, last } = await runCase({ name: '정면에서 채움', accumulate: true, maxMs: 8000 });
    check(outcome.ok && outcome.filled >= 0.7, `정면에서 채워지는 판이 채움으로 안 끝난다: ${JSON.stringify(outcome)}`);
    check(last('T-D10')?.payload.why === 'bs.look.filled', `다 채웠는데 까닭이 ${last('T-D10')?.payload.why}`);
    check(d9Turns(state) <= 1, `정면에서 다 채웠는데 더 돌았다: T-D9 회전 ${d9Turns(state)}번`);
    check(state.onBlind.length === 0, `로봇이 사각지대 칸 위를 걸었다: ${JSON.stringify(state.onBlind.slice(0, 3))}`);
  }

  // ⑦ 정면에서 반만 채워지고 멈추면 왼쪽(+30°), 오른쪽(−30°) 순서로 돌며 마저 채운다.
  {
    const look = (r, p, v, st) => {
      if (!inA(p) || Math.hypot(r.x - v.at.x, r.y - v.at.y) > 0.45) return false;
      const off = offOf(r, v);
      if (Math.abs(off) < 10) return p.x < 3.75;          // 정면: 앞쪽 반
      // 오른쪽: 나머지 — 바라보기 회전(정면, 왼쪽) 뒤에만. 도착 방향이 관측 방향 −30° 라 정면으로 돌기 전에 세면 미리 채워진다(261207 경합 고침).
      if (off < -20) return d9Turns(st) >= 2;
      return false;                                        // 왼쪽: 아무것도
    };
    const { outcome, state, last } = await runCase({ name: '각도마다 머묾', accumulate: true, look, maxMs: 8000 });
    const turns = state.moves.filter((m) => m.taskId === 'T-D9' && m.kind === 'turn').map((m) => m.deg);
    check(outcome.ok && outcome.filled >= 0.7, `왼쪽 · 오른쪽을 돌아 채우지 못했다: ${JSON.stringify(outcome)}`);
    // 지도 기준 방향 변화(+ 반시계 = 왼쪽): 정면으로 돈 뒤 +30°, 그다음 −60°.
    const deltas = turns.map((d) => d / TURN_CMD_SIGN);
    check(deltas.length >= 3 && Math.abs(deltas.at(-2) - 30) < 10 && Math.abs(deltas.at(-1) + 60) < 10, `회전이 정면 → 왼쪽 → 오른쪽이 아니다(지도 기준): ${deltas.join(', ')}`);
    const looks = last('T-D9')?.payload.looks ?? [];
    check(looks.length === 3 && looks.map((l) => l.vars.dir).join(',') === 'bs.look.front,bs.look.left,bs.look.right', `각도 기록이 세 방향이 아니다: ${JSON.stringify(looks)}`);
    controls.push(`각도마다 머묾: 지도 기준 회전 ${deltas.join(' → ')}, 채움 ${looks.map((l) => l.vars.pct + '%').join(' → ')}`);
  }

  // ⑦-2 채움이 늘지 않으면(멈춤 판정 끔) 각도마다 상한까지만, 전체는 바라보기 상한까지만 머문다.
  {
    const look = () => false;
    const limits = { dwellMaxMs: 300, lookMaxMs: 700, stallCount: 1000, approachMax: 0 };
    const { state, last } = await runCase({ name: '시간 상한', accumulate: true, look, limits, maxMs: 8000 });
    const start = state.emits.find((e) => e.taskId === 'T-D9' && e.status === 'running')?.at ?? 0;
    const end = state.emits.find((e) => e.taskId === 'T-D10' && e.status !== 'running')?.at ?? Infinity;
    check(last('T-D10')?.payload.why === 'bs.look.time', `바라보기 상한을 다 썼는데 까닭이 ${last('T-D10')?.payload.why}`);
    check(end - start <= 700 + 250, `바라보기가 상한(0.7초)을 넘겼다: ${end - start} ms`);
    check((last('T-D9')?.payload.looks ?? []).length === 3, `0.3초씩이면 세 방향을 봐야 한다(마지막은 잘림): ${JSON.stringify(last('T-D9')?.payload.looks)}`);
  }

  // ⑧ 처음엔 먼 자리 — 바라보는 동안 앞쪽 모르는 칸이 채워져 다닐 수 있게 되면 더 가까이 다가가 마저 본다.
  //    A 남쪽에 모르는 칸(F)을 붙인다(묶음 하나). 로봇은 2.2 m 안, 앞 ±60° 안 칸만 채운다.
  const fogScene = { ...sceneA, blind: [...sceneA.blind, { id: 'F', x: [3.0, 4.5], y: [-0.75, 0.75], kind: 'unseen' }] };
  const reachLook = (r, p) => {
    if (!fogScene.blind.some((b) => inside(p, b))) return false;
    const d = Math.hypot(p.x - r.x, p.y - r.y);
    const bearing = (Math.atan2(p.y - r.y, p.x - r.x) * 180) / Math.PI;
    return d <= 2.2 && Math.abs(wrapDeg(bearing - r.yaw)) <= 60;
  };
  {
    const { outcome, state } = await runCase({ name: '다가가기', scene: fogScene, accumulate: true, look: reachLook, maxMs: 12_000 });
    const d10 = state.emits.filter((e) => e.taskId === 'T-D10' && e.status !== 'running');
    const approached = d10.filter((e) => e.payload.next === 'bs.next.approach').length;
    check(approached >= 1 && approached <= 3, `더 가까운 자리가 열렸는데 다가가지 않았다(또는 3번 넘게): ${d10.map((e) => e.payload.next).join(',')}`);
    const d3 = state.emits.filter((e) => e.taskId === 'T-D3' && e.status === 'done');
    check(d3.length === approached + 1 && d3.at(-1).payload.approach === approached, `다가갈 때 T-D3 이 다시 안 켜졌거나 횟수가 안 실렸다: ${d3.map((e) => e.payload.approach ?? 0).join(',')}`);
    check(d3.every((e, k) => k === 0 || e.attempt > d3[k - 1].attempt), `다가갈 때 T-D3 attempt 가 안 올랐다: ${d3.map((e) => e.attempt).join(',')}`);
    check(outcome.ok && outcome.filled >= 0.7, `다가간 뒤에도 못 채웠다: ${JSON.stringify(outcome)}`);
    check(state.onBlind.length === 0, `다가가는 동안 로봇이 사각지대 칸 위를 걸었다: ${JSON.stringify(state.onBlind.slice(0, 3))}`);
    controls.push(`다가가기: ${approached}번, 관측 단계 ${d3.map((e) => `${e.payload.tier} ${e.payload.near_m} m`).join(' → ')}, 채움 ${outcome.filled}`);
    // 대조군: 다가가기 상한 0 이면 같은 장면에서 다가가지 않고 「못 채움」으로 다음으로 간다.
    const capped = await runCase({ name: '다가가기 상한 0', scene: fogScene, accumulate: true, look: reachLook, limits: { approachMax: 0 }, maxMs: 12_000 });
    const capD10 = capped.last('T-D10');
    check(capD10?.status === 'failed' && capD10.payload.next === 'bs.next.nextBlind', `대조군: 상한 0 인데 ${JSON.stringify(capD10?.payload)}`);
  }

  // ⑨ 나아지지 않으면(같은 자리밖에 없음) 다가가지 않고 다음으로 간다.
  {
    const { state, last } = await runCase({ name: '나아지지 않음', accumulate: true, look: () => false, limits: { stallCount: 1 }, maxMs: 8000 });
    const d10 = last('T-D10');
    check(d10?.status === 'failed' && d10.payload.next === 'bs.next.nextBlind', `나아지지 않는데 ${JSON.stringify(d10?.payload)}`);
    check(state.emits.filter((e) => e.taskId === 'T-D3' && e.status === 'done').length === 1, '나아지지 않는데 다가갔다');
  }

  // ⑩ 위치를 못 잡으면(트윈 위치 없음, 사람이 찍은 시작) 다가가지 않고 「위치 못 잡음」, 판은 계속(감시로).
  {
    const s = sceneA.start;
    const { outcome, state, last } = await runCase({ name: '위치 못 잡음', scene: fogScene, noRobot: true, manual: { x: s.x, y: s.y, yawDeg: s.yawDeg }, limits: { stallCount: 1 }, maxMs: 8000 });
    check(last('T-D10')?.payload.why === 'bs.fill.notLocalized', `위치를 못 잡는데 까닭이 ${last('T-D10')?.payload.why}`);
    check(state.emits.filter((e) => e.taskId === 'T-D3' && e.status === 'done').length === 1, '위치를 못 잡는데 다가갔다');
    check(outcome.ok, `위치를 못 잡아 못 채웠다고 판이 멈췄다: ${JSON.stringify(outcome)}`);
  }
}

// ── 13. 이동 장애물 (261207) — 사람만이 아니라 움직이는 물체도 피한다 ──────────────
{
  const cart = [midFirst.x, midFirst.y];
  // ⑪ 수레(이동 물체)가 경로 한가운데 서 있다 — 사람 판처럼 멈추고 돌아간다. 이 로봇 자신은 계속 따라다녀도 안 막는다.
  const a = await runCase({ name: '수레 막힘', objects: () => [{ state: 'mobile', xy: cart }, { state: 'mobile', self: true }] });
  const d6 = a.state.emits.find((e) => e.taskId === 'T-D6' && e.status === 'failed');
  check(a.outcome.ok, `수레 판이 안 끝났다: ${JSON.stringify(a.outcome)}`);
  check(d6?.payload.cause === 'mover', `돌발 근거가 이동 장애물이 아니다: ${d6?.payload.cause}`);
  check(a.statusOf('T-D7').includes('done') && a.last('T-D8')?.status === 'done', `수레를 돌아가지 않았다: T-D7 ${a.statusOf('T-D7')}, T-D8 ${a.statusOf('T-D8')}`);
  check(a.state.updates.some((u) => u.note?.key === 'bs.note.blockMover'), '막힘 알림이 「움직이는 물체」가 아니다');
  check(a.state.minMover > 0.55, `로봇이 수레에 ${a.state.minMover.toFixed(2)} m 까지 다가갔다`);
  const blocks = (r) => r.statusOf('T-D6').filter((x) => x === 'failed').length;
  controls.push(`수레 막힘: 막힘 ${blocks(a)}번, 수레까지 가장 가까이 ${a.state.minMover.toFixed(2)} m`);

  // ⑫ 이 로봇 자신과 머문 상자(경로 위)만 있다 — 막힘이 아니다.
  const b = await runCase({ name: '자기 자신 · 머묾', objects: () => [{ state: 'mobile', self: true }, { state: 'stay', xy: cart }] });
  check(b.outcome.ok && b.statusOf('T-D6').join(',') === 'not_executed' && b.state.halts === 0, `자기 자신이나 머문 물체에 멈췄다: T-D6 ${b.statusOf('T-D6')}, 정지 ${b.state.halts}`);

  // ⑬ 「미리 피하기」 — 켜면 처음부터 수레를 비켜 가서 만나지 않는다(⑪ 이 같은 장면의 끈 판 = 대조군).
  const c = await runCase({ name: '미리 피하기', avoid: true, objects: () => [{ state: 'mobile', xy: cart }, { state: 'mobile', self: true }] });
  check(c.outcome.ok && c.statusOf('T-D6').join(',') === 'not_executed' && c.state.halts === 0, `미리 피하기를 켰는데 수레를 만나 멈췄다: T-D6 ${c.statusOf('T-D6')}, 정지 ${c.state.halts}`);
  check(c.last('T-D4')?.payload.avoid_movers === 1, `T-D4 에 미리 피한 수 1 이 안 실렸다: ${c.last('T-D4')?.payload.avoid_movers}`);
  check(c.state.minMover > 0.55, `미리 피했는데 수레에 ${c.state.minMover.toFixed(2)} m 까지 갔다`);
  check(a.statusOf('T-D6').includes('failed'), '대조군: 끈 판(⑪)이 수레를 만나지 않았다 — ⑬ 이 무엇도 안 잰다');
  controls.push(`미리 피하기: 켬 막힘 ${blocks(c)}번, 수레까지 ${c.state.minMover.toFixed(2)} m / 끔 막힘 ${blocks(a)}번`);
}

// 돌연변이 확인 (261203): 사람 판정(isPerson)을 끄면 ② 가 「사람에게 0.02 m 까지 다가갔다」로, 걷는 중 halt 를 빼면 ④ 가 실패한다.
controls.push('사람 판 최소 거리는 ② 가 잰다 (0.55 m 넘어야 통과)');

for (const line of controls) console.log(`  ${line}`);
const real = failures;
if (real.length > 0) {
  console.error(`❌ verify:blind-link 실패 ${real.length}건`);
  for (const f of real) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('✅ verify:blind-link — 평소 · 사람 막힘 우회 · 잠깐 막힘 재개 · 앞 카메라 멈춤 · 길 없음 묻기 · 정지 · 트윈 없음 · 수동 시작 · 사각지대 없음 · 순찰 · 순찰 끝내기 · 각도마다 머묾 · 다가가기 · 사각지대 안 걷기 · 이동 장애물 · 미리 피하기');
