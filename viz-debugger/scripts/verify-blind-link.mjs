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
// 대조군 포함.

import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const load = (...p) => import(pathToFileURL(join(root, ...p)).href);

const { mockScene, sceneCoverage } = await load('scripts', 'twin-stream-mock.mjs');
const { runBlindSpot, BLIND_LIMITS } = await load('src', 'physical', 'blindRun.ts');
const { planRoute } = await load('src', 'blindspot', 'plan.ts');
const { TURN_CMD_SIGN, wrapDeg } = await load('src', 'blindspot', 'frame.ts');

const failures = [];
const controls = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

const LIMITS = {
  ...BLIND_LIMITS, connectWaitMs: 300, poseWaitMs: 300, poseFreshMs: 60_000, quietMaxMs: 60_000, waitClearMs: 120,
  noRouteWaitMs: 300, noRouteRetryMs: 80, coverageWaitMs: 3000, pollMs: 8, poseSettleMs: 60, maxReplans: 5,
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
 */
async function runCase(opts = {}) {
  const scene = opts.scene ?? mockScene();
  const robot = { x: scene.start.x, y: scene.start.y, yaw: scene.start.yawDeg };
  const state = { t0: Date.now(), moves: [], halts: 0, emits: [], updates: [], robot, halted: false, poseId: 1, covId: 1, stopped: false, minPerson: Infinity, phase: 'idle', askSeen: null, stopAtMoves: null };
  const view = () => state.updates.reduce((acc, u) => ({ ...acc, ...u }), {});
  /** 로봇이 관측 지점에서 목표 쪽을 보면 그 칸이 채워진다(트윈이 로봇 시야를 센다). */
  const seenBy = (p) => {
    const v = view().view;
    if (!v || opts.noRobot) return false;
    const near = Math.hypot(robot.x - v.at.x, robot.y - v.at.y) < 0.45;
    const facing = Math.abs(wrapDeg(robot.yaw - v.faceYawDeg)) < 35;
    return near && facing && scene.blind.some((b) => inside(p, b));
  };
  let coverage = sceneCoverage(scene);
  const covTimer = setInterval(() => { coverage = sceneCoverage(scene, seenBy); state.covId += 1; }, 40);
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
        if (opts.person) { const p = opts.person(state); if (p) state.minPerson = Math.min(state.minPerson, Math.hypot(robot.x - p.x, robot.y - p.y)); }
      }
      state.poseId += 1;
      return { ok: true };
    },
    async halt() { state.halts += 1; state.halted = true; },
    emit: (taskId, status, payload, attempt) => state.emits.push({ taskId, status, payload, attempt: attempt ?? 1 }),
    stopped: () => state.stopped,
    sleep,
    now: () => Date.now(),
    manualStart: () => opts.manual ?? null,
    takeChoice: () => {
      if (opts.choice && state.phase === (opts.choicePhase ?? 'ask')) { const c = opts.choice; state.askSeen = view().ask; opts.choice = null; return c; }
      return null;
    },
    update: (patch) => { state.updates.push(patch); if (patch.phase) state.phase = patch.phase; },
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

// 돌연변이 확인 (261203): 사람 판정(isPerson)을 끄면 ② 가 「사람에게 0.02 m 까지 다가갔다」로, 걷는 중 halt 를 빼면 ④ 가 실패한다.
controls.push('사람 판 최소 거리는 ② 가 잰다 (0.55 m 넘어야 통과)');

for (const line of controls) console.log(`  ${line}`);
const real = failures;
if (real.length > 0) {
  console.error(`❌ verify:blind-link 실패 ${real.length}건`);
  for (const f of real) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('✅ verify:blind-link — 평소 · 사람 막힘 우회 · 잠깐 막힘 재개 · 앞 카메라 멈춤 · 길 없음 묻기 · 정지 · 트윈 없음 · 수동 시작 · 사각지대 없음 · 순찰 · 순찰 끝내기');
