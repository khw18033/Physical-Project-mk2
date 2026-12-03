/**
 * src/physical/blindRun.ts (261203 신설 — 사각지대 탐지 · 계획서 §5 · §6)
 *
 * **사각지대 탐지 판 하나의 순서.** 실물 · 화면 · Redis 를 모른다 — 의존성(`BlindDeps`)으로 받는다.
 * 실물 연결은 `blindLink.ts` 가 하고, 검사(`verify:blind-link`)는 가짜 트윈 · 가짜 로봇으로 이 함수를 그대로 돈다.
 *
 *   T-D0  트윈 연결 확인      twin_stream 에 지도 · coverage 가 오나
 *   T-D1  시작 위치           robot_pose (없으면 사람이 미니맵에서 찍은 자세)
 *   T-D2  사각지대 지도       coverage → 묶음
 *   T-D3  목표와 관측 지점
 *   T-D4  경로 산출 (A*)
 *   T-D5  이동                0.5 m 걸음. 걸음 앞 · 걷는 중에 막힘을 본다
 *   T-D6  돌발 감지           막힘 → 정지 → 3 초 기다림 (풀리면 같은 길로)
 *   T-D7  경로 재탐색         일시 막힘 원을 넣고 지금 자리에서 다시 (없으면 기다렸다 사람에게 묻는다)
 *   T-D8  우회 이동           다시 막히면 T-D6 ~ T-D8 이 attempt 를 올려 다시 켜진다
 *   T-D9  사각지대 바라보기, 탐지
 *   T-D10 채워짐 확인         도착 뒤 coverage 에서 목표 칸이 채워졌나
 *   T-D11 보고
 *
 * 우회 갈래(T-D6 ~ T-D8)는 처음에 「실행 안 됨」으로 칠해 두고 돌발이 생기면 켠다(노드 집합은 실행 중에 바뀌지 않는다).
 * 돌발이 풀려 목적지에 닿으면 T-D6 을 「완료(해결)」로 바꾼다 — 마일스톤이 끝까지 빨갛게 남지 않게.
 */

import type { TaskStatus } from '../model/types.ts';
import { addDisc, judgeBlock, liveDiscs, PERSON_MAX_AGE_MS, segDist, type Block, type Front, type Person, type TimedDisc } from '../blindspot/blockage.ts';
import type { BlindChoice, BlindRun } from '../blindspot/blindStore.ts';
import { advance, dist, turnCmdDeg, yawAfterTurn, yawTo, type P2 } from '../blindspot/frame.ts';
import { cellCenter, filledRatio, pathLength, planRoute, type RoutePlan } from '../blindspot/plan.ts';
import type { TwinCoverageMsg, TwinLatest } from '../blindspot/twinTypes.ts';

export type Motion = { kind: 'turn'; deg: number } | { kind: 'forward'; m: number };
export type MoveResult = { ok: true } | { ok: false; reason: string };
export type Pose = P2 & { yawDeg: number; via: 'twin' | 'odom' | 'dead' | 'manual' };

export type BlindDeps = {
  twin(): TwinLatest | null;
  /** 창구 · Redis 를 못 읽은 사유. 읽었으면 null. */
  twinError(): string | null;
  /** 이 로봇의 트윈 소스 이름. 모르면 null(트윈에 로봇이 하나뿐이면 그것을 쓴다). */
  source(): string | null;
  front(): Front | null;
  /** 앞 카메라 값이 들어오고 있나. */
  frontLive(): boolean;
  move(motion: Motion, taskId: string): Promise<MoveResult>;
  /** 걷는 중인 명령을 멈춘다(세션은 잠그지 않는다). */
  halt(): Promise<void>;
  emit(taskId: string, status: TaskStatus, payload: Record<string, unknown>, attempt?: number): void;
  stopped(): boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
  manualStart(): (P2 & { yawDeg: number }) | null;
  takeChoice(): BlindChoice | null;
  update(patch: Partial<BlindRun>): void;
};

export const BLIND_LIMITS = {
  connectWaitMs: 15_000,
  poseWaitMs: 60_000,
  /** 이보다 오래된(스트림 시계) 트윈 위치는 안 쓴다. */
  poseFreshMs: 4_000,
  /** 러너가 이만큼 아무것도 안 내면 멎은 것이다. */
  quietMaxMs: 8_000,
  stepM: 0.5,
  turnTolDeg: 8,
  arriveM: 0.3,
  waitClearMs: 3_000,
  noRouteWaitMs: 20_000,
  noRouteRetryMs: 5_000,
  maxReplans: 5,
  /** 재탐색 경로가 남은 원래 길의 이 배수를 넘으면 사람에게 묻는다. */
  detourRatioMax: 2.5,
  coverageWaitCount: 3,
  coverageWaitMs: 45_000,
  fillOk: 0.7,
  pollMs: 200,
  poseSettleMs: 2_500,
  deviateM: 0.6,
  lookDeg: 30,
};
export type BlindLimits = typeof BLIND_LIMITS;

export type BlindOutcome = { ok: true; filled: number | null; detours: number } | { ok: false; reason: string };

const r2 = (v: number) => Number(v.toFixed(2));
const p2 = (p: P2) => [r2(p.x), r2(p.y)];

/** 사람 위치 — tracks 와 labels 중 사람, 스트림 시계로 신선한 것만. */
export function peopleOf(twin: TwinLatest | null, maxAgeMs = PERSON_MAX_AGE_MS): Person[] {
  const labels = twin?.labels;
  if (!labels || labels.ageMs === null || labels.ageMs > maxAgeMs) return [];
  const out: Person[] = [];
  for (const tr of labels.msg.tracks) out.push({ x: tr.xyz[0], y: tr.xyz[1], name: tr.name, source: tr.source });
  for (const l of labels.msg.labels) out.push({ x: l.xyz[0], y: l.xyz[1], name: l.name, source: l.source });
  return out;
}

/** 이 로봇의 트윈 소스. 정한 이름이 트윈에 있으면 그것, 없고 로봇이 하나뿐이면 그것. */
export function pickSource(twin: TwinLatest | null, wanted: string | null): string | null {
  const names = Object.keys(twin?.robots ?? {});
  if (wanted !== null && names.includes(wanted)) return wanted;
  if (wanted === null && names.length === 1) return names[0];
  return wanted;
}

export async function runBlindSpot(input: { missionId: string }, deps: BlindDeps, limits: BlindLimits = BLIND_LIMITS): Promise<BlindOutcome> {
  const L = limits;
  let pose: Pose | null = null;
  let poseId: string | null = null;
  let source: string | null = null;
  let discs: TimedDisc[] = [];
  const trail: P2[] = [];
  /** 지금 자세 — 시작 위치(T-D1) 뒤에만 부른다. */
  const cur = (): Pose => pose as Pose;

  const fail = (taskId: string, reason: string, payload: Record<string, unknown> = {}, attempt?: number): BlindOutcome => {
    deps.emit(taskId, 'failed', { reason, ...payload }, attempt);
    deps.update({ phase: 'failed', note: { key: 'bs.note.failed', vars: { task: taskId } } });
    return { ok: false, reason };
  };
  const stoppedOutcome = (): BlindOutcome => {
    deps.update({ phase: 'stopped' });
    return { ok: false, reason: 'stopped' };
  };
  const setPose = (next: Pose) => {
    pose = next;
    trail.push({ x: next.x, y: next.y });
    deps.update({ pose: next, trail: trail.slice(-200) });
  };

  /** 트윈 위치 — 신선하고, 지난번과 다른 항목일 때만(`afterId`). */
  const twinPose = (afterId: string | null = null): { pose: Pose; id: string } | null => {
    const twin = deps.twin();
    const name = pickSource(twin, source);
    const item = name === null ? null : twin?.robots[name] ?? null;
    if (item === null || item === undefined || item.ageMs === null || item.ageMs > L.poseFreshMs) return null;
    if ((twin?.quietMs ?? 0) > L.quietMaxMs) return null;
    if (afterId !== null && item.id === afterId) return null;
    return { pose: { x: item.msg.xyz[0], y: item.msg.xyz[1], yawDeg: item.msg.yaw_deg, via: item.msg.via === 'odom' ? 'odom' : 'twin' }, id: item.id };
  };

  /** 움직인 뒤 — 새 트윈 위치를 잠깐 기다리고, 안 오면 명령으로 셈한 위치를 쓴다. */
  const settlePose = async (dead: Pose) => {
    const before = poseId;
    const until = deps.now() + L.poseSettleMs;
    while (deps.now() < until) {
      const got = twinPose(before);
      if (got !== null) { poseId = got.id; setPose(got.pose); return; }
      await deps.sleep(L.pollMs);
    }
    setPose({ ...dead, via: 'dead' });
  };

  const people = () => peopleOf(deps.twin());
  const blockNow = (path: readonly P2[], goal: P2): Block => {
    const here = pose as Pose;
    return judgeBlock({ pose: here, path, people: people(), front: deps.front(), nowMs: deps.now(), remainingM: dist(here, goal) });
  };

  /** 경로 위에서 다음으로 향할 점 — 지금 자리에서 가장 가까운 구간의 끝. 그 점에 거의 닿았으면 다음 점. */
  const nextWaypoint = (path: readonly P2[], here: P2): P2 => {
    let bestK = 1;
    let bestD = Infinity;
    for (let k = 1; k < path.length; k += 1) {
      const d = segDist(here, path[k - 1], path[k]);
      if (d < bestD - 1e-9) { bestD = d; bestK = k; }
    }
    let k = bestK;
    while (k < path.length - 1 && dist(here, path[k]) < 0.15) k += 1;
    return path[k];
  };

  type Follow = { kind: 'arrived' } | { kind: 'blocked'; block: Extract<Block, { blocked: true }>; progressM: number } | { kind: 'deviated' } | { kind: 'failed'; reason: string } | { kind: 'stopped' };

  /** 경로를 따라간다. 걸음마다 지금 자리에서 다음 점을 다시 센다(닫힌 고리). */
  const follow = async (path: readonly P2[], taskId: string): Promise<Follow> => {
    const goal = path[path.length - 1];
    let progressM = 0;
    for (let guard = 0; guard < 400; guard += 1) {
      if (deps.stopped()) return { kind: 'stopped' };
      const here = pose as Pose;
      if (dist(here, goal) < L.arriveM) return { kind: 'arrived' };
      let off = Infinity;
      for (let k = 1; k < path.length; k += 1) off = Math.min(off, segDist(here, path[k - 1], path[k]));
      if (path.length > 1 && off > L.deviateM) return { kind: 'deviated' };
      const wp = nextWaypoint(path, here);
      const want = yawTo(here, wp);
      const turn = turnCmdDeg(here.yawDeg, want);
      if (Math.abs(turn) >= L.turnTolDeg) {
        const moved = await deps.move({ kind: 'turn', deg: turn }, taskId);
        if (deps.stopped()) return { kind: 'stopped' };
        if (!moved.ok) return { kind: 'failed', reason: moved.reason };
        await settlePose({ ...here, yawDeg: yawAfterTurn(here.yawDeg, turn), via: 'dead' });
        continue;
      }
      const before = blockNow(path, goal);
      if (before.blocked) return { kind: 'blocked', block: before, progressM };
      const m = r2(Math.min(L.stepM, dist(here, wp)));
      if (m < 0.05) { setPose({ ...here, x: wp.x, y: wp.y, via: here.via }); continue; }
      // 걷는 중에도 본다 — 막히면 멈춘다.
      let block: Extract<Block, { blocked: true }> | null = null;
      let settled = false;
      const walking = deps.move({ kind: 'forward', m }, taskId).then((res) => { settled = true; return res; });
      while (!settled) {
        await deps.sleep(L.pollMs);
        if (settled) break;
        if (deps.stopped()) break;
        const b = blockNow(path, goal);
        if (b.blocked) { block = b; await deps.halt(); break; }
      }
      const res = await walking;
      if (deps.stopped()) return { kind: 'stopped' };
      const went = block === null ? m : m / 2;
      progressM += went;
      await settlePose({ ...advance(here, here.yawDeg, went), yawDeg: here.yawDeg, via: 'dead' });
      if (block !== null) return { kind: 'blocked', block, progressM };
      if (!res.ok) return { kind: 'failed', reason: res.reason };
    }
    return { kind: 'failed', reason: 'steps' };
  };

  // ── 시작 ──────────────────────────────────────────────────────────────
  for (const id of ['T-D6', 'T-D7', 'T-D8']) deps.emit(id, 'not_executed', {});

  // T-D0 트윈 연결 확인
  deps.update({ phase: 'connect' });
  deps.emit('T-D0', 'running', {});
  {
    const until = deps.now() + L.connectWaitMs;
    for (;;) {
      if (deps.stopped()) return stoppedOutcome();
      const twin = deps.twin();
      if (twin !== null && twin.coverage !== null && twin.map !== null && (twin.quietMs ?? 0) <= L.quietMaxMs) break;
      if (deps.now() >= until) {
        const why = deps.twinError();
        const key = why !== null ? 'bs.d0.relay' : twin === null || twin.topId === null ? 'bs.d0.noStream' : twin.map === null ? 'bs.d0.noMap' : twin.coverage === null ? 'bs.d0.noCoverage' : 'bs.d0.quiet';
        return fail('T-D0', key, { detail: why ?? '', key: twin?.key ?? '' });
      }
      await deps.sleep(L.pollMs * 2);
    }
    const twin = deps.twin() as TwinLatest;
    const warnings: string[] = [];
    if (!deps.frontLive()) warnings.push('bs.warn.noFront');
    if (twin.labels === null) warnings.push('bs.warn.noPeople');
    deps.emit('T-D0', 'done', {
      key: twin.key, map_id: twin.map?.msg.map_id ?? null, coverage_age_s: twin.coverage?.ageMs === null || twin.coverage === null ? null : r2((twin.coverage.ageMs ?? 0) / 1000),
      robots: Object.keys(twin.robots), warnings,
    });
  }

  // T-D1 시작 위치
  deps.update({ phase: 'pose' });
  deps.emit('T-D1', 'running', {});
  source = pickSource(deps.twin(), deps.source());
  deps.update({ source });
  {
    const until = deps.now() + L.poseWaitMs;
    for (;;) {
      if (deps.stopped()) return stoppedOutcome();
      source = pickSource(deps.twin(), deps.source());
      const got = twinPose();
      if (got !== null) { poseId = got.id; setPose(got.pose); break; }
      const hand = deps.manualStart();
      if (hand !== null) { setPose({ ...hand, via: 'manual' }); break; }
      if (deps.now() >= until) return fail('T-D1', 'bs.d1.noPose', { source: source ?? '' });
      deps.update({ note: { key: 'bs.d1.waiting', vars: { source: source ?? '-' } } });
      await deps.sleep(L.pollMs * 2);
    }
    const here = cur();
    deps.update({ source, note: null });
    deps.emit('T-D1', 'done', { source: source ?? null, x: r2(here.x), y: r2(here.y), yaw_deg: r2(here.yawDeg), via: here.via });
  }

  const coverage = (): TwinCoverageMsg => (deps.twin()?.coverage?.msg ?? null) as TwinCoverageMsg;
  const skip: P2[] = [];
  let detours = 0;
  let replans = 0;

  // 목표 하나씩 (사람이 「다른 사각지대로」를 고르면 다음 묶음으로 다시)
  for (let round = 1; ; round += 1) {
    if (deps.stopped()) return stoppedOutcome();
    // T-D2 사각지대 지도 · T-D3 목표 · T-D4 경로
    deps.update({ phase: 'plan', attempt: round });
    deps.emit('T-D2', round === 1 ? 'running' : 'rerunning', {}, round);
    const here0 = cur();
    const plan: RoutePlan = planRoute(coverage(), here0, { discs: liveDiscs(discs, deps.now()), skip });
    const clusters = plan.clusters.map((c) => ({ id: c.id, center: c.center, areaM2: c.areaM2, kind: c.kind }));
    deps.update({ clusters });
    deps.emit('T-D2', 'done', {
      clusters: clusters.length, area_m2: r2(clusters.reduce((s, c) => s + c.areaM2, 0)),
      list: clusters.slice(0, 6).map((c) => `${c.id} ${c.areaM2} m²`),
    }, round);
    if (!plan.ok) {
      if (plan.reason.key === 'bs.plan.noBlind') {
        for (const id of ['T-D3', 'T-D4', 'T-D5', 'T-D9', 'T-D10']) deps.emit(id, 'not_executed', {});
        deps.emit('T-D11', 'done', { result: 'bs.report.noBlind' });
        deps.update({ phase: 'done', note: { key: 'bs.report.noBlind' } });
        return { ok: true, filled: null, detours: 0 };
      }
      return fail('T-D3', plan.reason.key, plan.reason.vars ?? {});
    }
    const { target } = plan;
    const g = { x0: coverage().x0, y0: coverage().y0, nx: coverage().nx, cell: coverage().cell_m };
    const cellsAt = target.cluster.cells.map((i) => cellCenter(g, i));
    deps.update({
      target: { id: target.cluster.id, center: target.cluster.center, areaM2: target.cluster.areaM2, cellsAt },
      view: target.view, path: plan.path, dropped: [],
    });
    deps.emit('T-D3', 'done', {
      blind: target.cluster.id, area_m2: target.cluster.areaM2, kind: target.cluster.kind,
      view: p2(target.view.at), face_deg: target.view.faceYawDeg, visible: target.view.visible,
    }, round);
    deps.emit('T-D4', 'done', { length_m: plan.lengthM, waypoints: plan.path.map(p2) }, round);

    // 이동 (T-D5, 막히면 T-D6 → T-D7 → T-D8)
    let path: P2[] = plan.path;
    let moveTask: 'T-D5' | 'T-D8' = 'T-D5';
    let a8 = 0;
    let a6 = 0;
    let a7 = 0;
    let next: 'arrived' | 'nextCluster' = 'arrived';
    deps.update({ phase: 'move' });
    deps.emit('T-D5', round === 1 ? 'running' : 'rerunning', { length_m: plan.lengthM }, round);
    for (;;) {
      const r = await follow(path, moveTask);
      if (r.kind === 'stopped') return stoppedOutcome();
      if (r.kind === 'failed') return fail(moveTask, 'bs.move.failed', { detail: r.reason });
      if (r.kind === 'arrived') {
        deps.emit(moveTask, 'done', { at: p2(cur()) }, moveTask === 'T-D8' ? a8 : round);
        if (a6 > 0) deps.emit('T-D6', 'done', { resolved: true, count: a6 }, a6);
        break;
      }
      if (r.kind === 'deviated') {
        // 위치가 계획에서 벗어났다 — 돌발이 아니다. 같은 목표로 지금 자리에서 다시 센다(노드는 그대로, 상세에 적는다).
        const again = planRoute(coverage(), cur(), { discs: liveDiscs(discs, deps.now()), onlyCluster: target.cluster.center });
        if (!again.ok) return fail(moveTask, again.reason.key, { why: 'deviated' });
        path = again.path;
        deps.update({ path, note: { key: 'bs.note.deviated' } });
        deps.emit(moveTask, 'running', { re_planned: 'deviated', length_m: again.lengthM }, moveTask === 'T-D8' ? a8 : round);
        continue;
      }
      // 막혔다 — 정지는 걷는 중이면 이미 했다(halt).
      const block = r.block;
      a6 += 1;
      detours += 1;
      discs = addDisc(liveDiscs(discs, deps.now()), block.disc);
      deps.update({ phase: 'blocked', discs, note: { key: block.cause === 'front' ? 'bs.note.blockFront' : 'bs.note.blockPerson' } });
      const remainingBefore = pathLength([cur(), ...path.slice(1)]);
      deps.emit(moveTask, 'skipped', { blocked: true, progress_m: r2(r.progressM), remaining_m: r2(remainingBefore) }, moveTask === 'T-D8' ? a8 : round);
      deps.emit('T-D6', 'failed', {
        cause: block.cause, label: block.label, distance_m: block.distanceM === null ? null : r2(block.distanceM), at: p2(block.disc),
      }, a6);

      // 잠깐 기다린다 — 지나가는 사람이면 풀린다.
      const waitUntil = deps.now() + L.waitClearMs;
      let cleared = false;
      while (deps.now() < waitUntil) {
        await deps.sleep(L.pollMs);
        if (deps.stopped()) return stoppedOutcome();
        if (!blockNow(path, path[path.length - 1]).blocked) { cleared = true; break; }
      }
      if (cleared) {
        deps.emit('T-D6', 'done', { resumed: true, waited_s: r2(L.waitClearMs / 1000) }, a6);
        deps.update({ phase: moveTask === 'T-D5' ? 'move' : 'detour', note: { key: 'bs.note.resumed' } });
        deps.emit(moveTask, 'running', { resumed: true }, moveTask === 'T-D8' ? a8 : round);
        continue;
      }

      // 재탐색
      a7 += 1;
      replans += 1;
      deps.update({ phase: 'replan' });
      deps.emit('T-D7', a7 === 1 ? 'running' : 'rerunning', {}, a7);
      const remainingOld = remainingBefore;
      let found: Extract<RoutePlan, { ok: true }> | null = null;
      let tooLong = false;
      const tryPlan = () => {
        const p = planRoute(coverage(), cur(), { discs: liveDiscs(discs, deps.now()), onlyCluster: target.cluster.center });
        if (!p.ok) return null;
        if (p.lengthM > Math.max(remainingOld * L.detourRatioMax, remainingOld + 2)) { tooLong = true; return null; }
        return p;
      };
      found = replans <= L.maxReplans ? tryPlan() : null;
      // 길이 없다 — 잠깐씩 기다리며 다시(일시 막힘 원은 시간이 지나면 풀린다). 그래도 없으면 사람에게.
      const giveUp = deps.now() + L.noRouteWaitMs;
      while (found === null && replans <= L.maxReplans && deps.now() < giveUp) {
        deps.update({ note: { key: 'bs.note.noRouteWait' } });
        const wake = deps.now() + L.noRouteRetryMs;
        while (deps.now() < wake) { await deps.sleep(L.pollMs); if (deps.stopped()) return stoppedOutcome(); }
        tooLong = false;
        found = tryPlan();
      }
      if (found === null) {
        let askKey = replans > L.maxReplans ? 'bs.ask.tooMany' : tooLong ? 'bs.ask.tooLong' : 'bs.ask.noRoute';
        // 사람이 고를 때까지 묻는다 — 「다시 찾기」 · 「다른 사각지대로」 · 「임무 중단」.
        while (found === null) {
          deps.emit('T-D7', 'failed', { ask: askKey, replans }, a7);
          deps.update({ phase: 'ask', ask: { key: askKey, vars: { n: replans } } });
          let choice: BlindChoice | null = null;
          while (choice === null) {
            if (deps.stopped()) return stoppedOutcome();
            await deps.sleep(L.pollMs);
            choice = deps.takeChoice();
          }
          deps.update({ ask: null });
          if (choice === 'abort') return fail('T-D7', 'bs.ask.aborted', {}, a7);
          if (choice === 'next') { skip.push(target.cluster.center); next = 'nextCluster'; break; }
          // 다시 찾기 — 횟수를 새로 센다.
          replans = 0;
          a7 += 1;
          tooLong = false;
          deps.emit('T-D7', 'rerunning', { retry: true }, a7);
          found = tryPlan();
          askKey = tooLong ? 'bs.ask.tooLong' : 'bs.ask.noRoute';
        }
        if (next === 'nextCluster') break;
        if (found === null) continue;
      }
      const dropped = [path.slice()];
      path = found.path;
      a8 += 1;
      moveTask = 'T-D8';
      deps.update({ phase: 'detour', path, dropped: [...(dropped)], discs, note: { key: 'bs.note.detour' } });
      deps.emit('T-D7', 'done', {
        old_m: r2(remainingOld), new_m: found.lengthM, waypoints: found.path.map(p2), discs: liveDiscs(discs, deps.now()).length,
      }, a7);
      deps.emit('T-D8', a8 === 1 ? 'running' : 'rerunning', { length_m: found.lengthM }, a8);
    }
    if (next === 'nextCluster') continue;

    // T-D9 사각지대 바라보기 · 탐지
    deps.update({ phase: 'look', note: null });
    deps.emit('T-D9', round === 1 ? 'running' : 'rerunning', {}, round);
    const covIdAtArrive = deps.twin()?.coverage?.id ?? null;
    {
      const here = cur();
      const turn = turnCmdDeg(here.yawDeg, target.view.faceYawDeg);
      if (Math.abs(turn) >= 5) {
        const moved = await deps.move({ kind: 'turn', deg: turn }, 'T-D9');
        if (deps.stopped()) return stoppedOutcome();
        if (!moved.ok) return fail('T-D9', 'bs.move.failed', { detail: moved.reason });
        await settlePose({ ...here, yawDeg: yawAfterTurn(here.yawDeg, turn), via: 'dead' });
      }
    }
    const seen = (): string[] => {
      const twin = deps.twin();
      const name = pickSource(twin, source);
      const box = { x0: Math.min(...cellsAt.map((p) => p.x)) - 0.5, x1: Math.max(...cellsAt.map((p) => p.x)) + 0.5, y0: Math.min(...cellsAt.map((p) => p.y)) - 0.5, y1: Math.max(...cellsAt.map((p) => p.y)) + 0.5 };
      const names = (twin?.labels?.msg.labels ?? []).filter((l) => (name === null || l.source === name) && l.xyz[0] >= box.x0 && l.xyz[0] <= box.x1 && l.xyz[1] >= box.y0 && l.xyz[1] <= box.y1).map((l) => l.name);
      return [...new Set(names)];
    };
    deps.emit('T-D9', 'done', { facing_deg: target.view.faceYawDeg, seen: seen() }, round);

    // T-D10 채워짐 확인 — 도착 뒤 새로 온 coverage 를 본다.
    deps.update({ phase: 'confirm' });
    deps.emit('T-D10', round === 1 ? 'running' : 'rerunning', {}, round);
    let filled: number | null = null;
    let fresh = 0;
    let lastId = covIdAtArrive;
    let looked = false;
    const confirmUntil = deps.now() + L.coverageWaitMs;
    while (fresh < L.coverageWaitCount && deps.now() < confirmUntil) {
      if (deps.stopped()) return stoppedOutcome();
      await deps.sleep(L.pollMs * 2);
      const item = deps.twin()?.coverage ?? null;
      if (item === null || item.id === lastId) continue;
      lastId = item.id;
      fresh += 1;
      filled = filledRatio(item.msg, cellsAt);
      deps.update({ filled });
      if (filled >= L.fillOk) break;
      // 두 번 봐도 모자라면 좌우로 한 번 둘러본다.
      if (fresh === 2 && !looked) {
        looked = true;
        for (const deg of [L.lookDeg, -2 * L.lookDeg, L.lookDeg]) {
          const here = cur();
          const moved = await deps.move({ kind: 'turn', deg }, 'T-D10');
          if (deps.stopped()) return stoppedOutcome();
          if (!moved.ok) break;
          await settlePose({ ...here, yawDeg: yawAfterTurn(here.yawDeg, deg), via: 'dead' });
        }
      }
    }
    const localized = cur().via === 'twin' || cur().via === 'odom';
    if (filled === null || filled < L.fillOk) {
      deps.emit('T-D10', 'failed', { filled, wanted: L.fillOk, fresh, why: localized ? 'bs.fill.notEnough' : 'bs.fill.notLocalized' }, round);
      deps.emit('T-D11', 'done', { blind: target.cluster.id, filled, detours, result: 'bs.report.notFilled' });
      deps.update({ phase: 'done', note: { key: 'bs.report.notFilled' } });
      return { ok: true, filled, detours };
    }
    deps.emit('T-D10', 'done', { filled, fresh }, round);
    deps.emit('T-D11', 'done', { mission: input.missionId, blind: target.cluster.id, area_m2: target.cluster.areaM2, filled, detours, result: 'bs.report.filled' });
    deps.update({ phase: 'done', note: { key: 'bs.report.filled' } });
    return { ok: true, filled, detours };
  }
}
