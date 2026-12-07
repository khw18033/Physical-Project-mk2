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
 *   T-D9  사각지대 바라보기, 탐지  정면 → +30° → −30° 각도마다 머물며 채운다(261207)
 *   T-D10 채워짐 확인         채움과 끝난 까닭. 덜 채웠고 더 가까이 설 자리가 열렸으면 다가간다(T-D2 부터 attempt 를 올려, 최대 3번)
 *   T-D11 보고
 *   T-D12 탐지 시각 감시      사각지대마다 마지막으로 가 본 때를 들고 기다린다
 *   T-D13 재탐색 판정         처음 보는 사각지대가 생기거나 마지막 탐지가 `rescanMs`(10분)를 넘으면 T-D0 부터 다시(attempt 를 올려)
 *
 * **끝나지 않는 임무다**(261203 사용자 결정 · 옛 편 MSN-260831-02 의 「10분 넘으면 재탐색」을 옮긴 것).
 * 사람이 T-D12 의 「순찰 끝내기」를 누르거나 정지 버튼을 누를 때까지 돈다. 목표 하나를 못 채워도 판을 끝내지 않고 감시로 간다.
 *
 * 로봇은 아는 바닥으로만 다니고 사각지대 안에는 들어가지 않는다(261207 「아는 곳만 이동」 계획, `plan.ts`).
 *
 * 이동 장애물(261207): 사람만 보던 막힘을 트윈의 추적 물체와 움직인 장면 물체(objects)까지 넓혔다(`moversOf` · `blockage.ts`).
 * 만나면 지금처럼 멈추고, 기다리고, 원을 넣어 다시 찾는다. 「이동 장애물 미리 피하기」 스위치를 켜면 경로를 셀 때부터
 * 지금 보이는 이동 장애물 둘레를 막는다(`avoidMovers`). 이 로봇 자신(근거에 「로봇 위치 (이 소스)」, 또는 0.6 m 안의 물체)은 뺀다.
 *
 * 우회 갈래(T-D6 ~ T-D8)는 처음에 「실행 안 됨」으로 칠해 두고 돌발이 생기면 켠다(노드 집합은 실행 중에 바뀌지 않는다).
 * 돌발이 풀려 목적지에 닿으면 T-D6 을 「완료(해결)」로 바꾼다 — 마일스톤이 끝까지 빨갛게 남지 않게.
 */

import type { TaskStatus } from '../model/types.ts';
import { addDisc, judgeBlock, liveDiscs, moverDiscs, moversOf, segDist, type Block, type Front, type TimedDisc } from '../blindspot/blockage.ts';
export { moversOf, objectRadius, SELF_M } from '../blindspot/blockage.ts';
import type { BlindChoice, BlindRun, BlindVisit } from '../blindspot/blindStore.ts';
import { advance, dist, turnCmdDeg, yawAfterTurn, yawTo, type P2 } from '../blindspot/frame.ts';
import { blindClusters, cellCenter, filledRatio, pathLength, planRoute, sameBlind, unfilledCells, type Cluster, type RoutePlan, type ViewTier } from '../blindspot/plan.ts';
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
  /** 「지도 장애물 덜 믿기」 — 켜져 있으면 트윈 occupied 칸을 비싼 칸으로만 본다(plan.ts `soft`). 판 중에 바꿔도 다음 계산부터 쓴다. */
  softOccupied?(): boolean;
  /** 「이동 장애물 미리 피하기」(261207) — 켜져 있으면 경로를 셀 때 지금 보이는 이동 장애물 둘레를 막는다. */
  avoidMovers?(): boolean;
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
  fillOk: 0.7,
  /** 바라보는 각도(관측 방향에서). 어안 펼침 약 120° 라 ±30° 면 묶음 양끝까지 들어온다. */
  lookAnglesDeg: [0, 30, -30] as readonly number[],
  /** 한 각도에 머무는 상한. coverage 는 10 초마다 오므로 적어도 20 초는 머문다. */
  dwellMaxMs: 40_000,
  /** 바라보기 전체 상한. */
  lookMaxMs: 120_000,
  /** 새 coverage 가 이만큼(비율) 못 늘기를 `stallCount` 번 하면 다음 각도로. */
  stallGain: 0.02,
  stallCount: 2,
  /** 한 사각지대에 다가가는 횟수 상한. */
  approachMax: 3,
  /** 남은 칸까지 이만큼(m) 넘게 가까워지거나 더 가까운 단계여야 다가간다. */
  approachGainM: 0.5,
  pollMs: 200,
  poseSettleMs: 2_500,
  deviateM: 0.6,
  /** 사각지대의 마지막 탐지가 이보다 오래되면 다시 간다(편 `params.rescan_threshold_sec` = 600). */
  rescanMs: 600_000,
  /** 감시(T-D12) 중 coverage 를 보는 간격. */
  watchPollMs: 1_000,
  /** 몇 바퀴까지 도나. 실물은 끝이 없다(검사만 줄인다). */
  maxCycles: Number.POSITIVE_INFINITY,
};
export type BlindLimits = typeof BLIND_LIMITS;

export type BlindOutcome =
  | { ok: true; filled: number | null; detours: number; cycles: number; visits: number; ended: 'finish' | 'limit' }
  | { ok: false; reason: string };

export type Due =
  | { kind: 'due'; cluster: Cluster; why: 'new' | 'stale'; ageMs: number | null }
  | { kind: 'wait'; nextInMs: number | null };

/**
 * 다시 갈 사각지대 — 처음 보는 곳(가 본 기록이 없는 묶음)이 먼저(큰 것부터), 없으면 가장 오래 전에 본 곳이 `rescanMs` 를 넘었을 때.
 * 둘 다 없으면 다음 재탐색까지 남은 시간.
 */
export function dueBlind(cov: TwinCoverageMsg, visits: readonly BlindVisit[], nowMs: number, rescanMs: number): Due {
  const g = { x0: cov.x0, y0: cov.y0, nx: cov.nx, cell: cov.cell_m };
  let stale: { cluster: Cluster; ageMs: number } | null = null;
  let nextInMs: number | null = null;
  for (const c of blindClusters(cov)) {
    const seen = visits.filter((v) => sameBlind(g, c, v.center));
    if (seen.length === 0) return { kind: 'due', cluster: c, why: 'new', ageMs: null };
    const ageMs = nowMs - Math.max(...seen.map((v) => v.atMs));
    if (ageMs >= rescanMs) {
      if (stale === null || ageMs > stale.ageMs) stale = { cluster: c, ageMs };
    } else {
      nextInMs = nextInMs === null ? rescanMs - ageMs : Math.min(nextInMs, rescanMs - ageMs);
    }
  }
  if (stale !== null) return { kind: 'due', cluster: stale.cluster, why: 'stale', ageMs: stale.ageMs };
  return { kind: 'wait', nextInMs };
}

const r2 = (v: number) => Number(v.toFixed(2));
/** 관측 단계 순위 — 작을수록 가깝다. */
const TIER_RANK: Record<ViewTier, number> = { near: 0, far: 1, edge: 2 };
const p2 = (p: P2) => [r2(p.x), r2(p.y)];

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

  const people = () => moversOf(deps.twin(), { self: pickSource(deps.twin(), source), at: pose });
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

  const coverage = (): TwinCoverageMsg => (deps.twin()?.coverage?.msg ?? null) as TwinCoverageMsg;
  const soft = (): boolean => deps.softOccupied?.() === true;
  const avoid = (): boolean => deps.avoidMovers?.() === true;
  /** 계획에 넣을 원 — 막혔던 자리(시간이 지나면 풀린다)에, 스위치가 켜졌으면 지금 보이는 이동 장애물 둘레를 더한다. */
  const planDiscs = (): TimedDisc[] => {
    const now = deps.now();
    const live = liveDiscs(discs, now);
    return avoid() ? [...live, ...moverDiscs(people(), now)] : live;
  };
  const visits: BlindVisit[] = [];
  let detours = 0;
  let replans = 0;
  let a6 = 0;
  let a7 = 0;
  let a8 = 0;
  /** 목표를 하나 고를 때마다 하나씩(T-D2 ~ T-D5 · T-D9 ~ T-D11 의 attempt). */
  let pass = 0;
  let lastFilled: number | null = null;

  /** 가 본 기록 — 같은 사각지대(자리)면 고쳐 쓴다. */
  const remember = (c: Pick<Cluster, 'id' | 'center' | 'cells'>, filled: number | null, ok: boolean) => {
    const cov = coverage();
    const g = { x0: cov.x0, y0: cov.y0, nx: cov.nx, cell: cov.cell_m };
    const at = visits.findIndex((v) => sameBlind(g, c, v.center));
    const next: BlindVisit = { id: c.id, center: c.center, atMs: deps.now(), filled, ok };
    if (at < 0) visits.push(next); else visits[at] = next;
    deps.update({ visits: visits.slice() });
  };
  /** 아직 다시 갈 때가 안 된 곳 — 계획에서 뺀다. */
  const recent = (): P2[] => visits.filter((v) => deps.now() - v.atMs < L.rescanMs).map((v) => v.center);
  const ended = (cycles: number, why: 'finish' | 'limit'): BlindOutcome => {
    deps.update({ phase: 'done', nextDueS: null, note: { key: why === 'finish' ? 'bs.d13.finished' : 'bs.d13.limit' } });
    return { ok: true, filled: lastFilled, detours, cycles, visits: visits.length, ended: why };
  };

  for (let cycle = 1; ; cycle += 1) {
    if (deps.stopped()) return stoppedOutcome();
    deps.update({ cycle, nextDueS: null });
    // 우회 갈래는 바퀴마다 「실행 안 됨」으로 돌려 둔다 — 이번 바퀴에 돌발이 있었는지가 보이게(attempt 는 이어 센다).
    for (const id of ['T-D6', 'T-D7', 'T-D8']) deps.emit(id, 'not_executed', {});

    // T-D0 트윈 연결 확인
    deps.update({ phase: 'connect' });
    deps.emit('T-D0', cycle === 1 ? 'running' : 'rerunning', {}, cycle);
    {
      let until = deps.now() + L.connectWaitMs;
      for (;;) {
        if (deps.stopped()) return stoppedOutcome();
        const twin = deps.twin();
        if (twin !== null && twin.coverage !== null && twin.map !== null && (twin.quietMs ?? 0) <= L.quietMaxMs) break;
        if (deps.now() >= until) {
          const why = deps.twinError();
          const key = why !== null ? 'bs.d0.relay' : twin === null || twin.topId === null ? 'bs.d0.noStream' : twin.map === null ? 'bs.d0.noMap' : twin.coverage === null ? 'bs.d0.noCoverage' : 'bs.d0.quiet';
          if (cycle === 1) return fail('T-D0', key, { detail: why ?? '', key: twin?.key ?? '' });
          // 순찰 중에 끊겼다 — 판을 끝내지 않고 다시 붙기를 기다린다.
          deps.emit('T-D0', 'failed', { reason: key, detail: why ?? '', waiting: true }, cycle);
          deps.update({ note: { key: 'bs.note.twinLost' } });
          until = Number.POSITIVE_INFINITY;
        }
        await deps.sleep(L.pollMs * 2);
      }
      const twin = deps.twin() as TwinLatest;
      const warnings: string[] = [];
      if (!deps.frontLive()) warnings.push('bs.warn.noFront');
      if (twin.labels === null) warnings.push('bs.warn.noPeople');
      if (!twin.objects) warnings.push('bs.warn.noObjects');
      if (soft() && !deps.frontLive()) warnings.push('bs.warn.softNoFront');
      deps.update({ note: null });
      deps.emit('T-D0', 'done', {
        key: twin.key, map_id: twin.map?.msg.map_id ?? null, coverage_age_s: twin.coverage?.ageMs === null || twin.coverage === null ? null : r2((twin.coverage.ageMs ?? 0) / 1000),
        robots: Object.keys(twin.robots), warnings,
      }, cycle);
    }

    // T-D1 시작 위치 — 둘째 바퀴부터는 지금 위치(트윈이 새로 주면 그것, 아니면 실행기가 들고 있던 것).
    deps.update({ phase: 'pose' });
    deps.emit('T-D1', cycle === 1 ? 'running' : 'rerunning', {}, cycle);
    source = pickSource(deps.twin(), deps.source());
    deps.update({ source });
    if (cycle === 1) {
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
    } else {
      const got = twinPose();
      if (got !== null) { poseId = got.id; setPose(got.pose); }
    }
    {
      const here = cur();
      deps.update({ source, note: null });
      deps.emit('T-D1', 'done', { source: source ?? null, x: r2(here.x), y: r2(here.y), yaw_deg: r2(here.yawDeg), via: here.via }, cycle);
    }

    /** 이번 바퀴에 사람이 「다른 사각지대로」로 넘긴 곳. */
    const skip: P2[] = [];
    /** 다가가기(261207) — 덜 채운 사각지대를 더 가까이서 다시 볼 때. 미리 세운 계획과 처음 묶음 칸을 들고 간다. */
    let focus: { plan: Extract<RoutePlan, { ok: true }>; allCells: P2[]; approaches: number } | null = null;

    // 목표 하나씩 (사람이 「다른 사각지대로」를 고르면 다음 묶음으로 다시)
    for (;;) {
      if (deps.stopped()) return stoppedOutcome();
      pass += 1;
      const round = pass;
      // T-D2 사각지대 지도 · T-D3 목표 · T-D4 경로
      deps.update({ phase: 'plan', attempt: round });
      deps.emit('T-D2', round === 1 ? 'running' : 'rerunning', {}, round);
      const here0 = cur();
      const plan: RoutePlan = focus !== null ? focus.plan
        : planRoute(coverage(), here0, { discs: planDiscs(), skip: [...skip, ...recent()], softOccupied: soft() });
      const approaches: number = focus?.approaches ?? 0;
      const focusCells: P2[] | null = focus?.allCells ?? null;
      focus = null;
      const clusters = plan.clusters.map((c) => ({ id: c.id, center: c.center, areaM2: c.areaM2, kind: c.kind }));
      deps.update({ clusters });
      deps.emit('T-D2', 'done', {
        clusters: clusters.length, area_m2: r2(clusters.reduce((s, c) => s + c.areaM2, 0)),
        list: clusters.slice(0, 6).map((c) => `${c.id} ${c.areaM2} m²`),
      }, round);
      if (!plan.ok) {
        const key = plan.reason.key;
        if (key === 'bs.plan.noBlind' || key === 'bs.plan.allRecent') {
          for (const id of ['T-D3', 'T-D4', 'T-D5', 'T-D9', 'T-D10']) deps.emit(id, 'not_executed', {});
          const result = key === 'bs.plan.noBlind' ? 'bs.report.noBlind' : 'bs.report.allRecent';
          deps.emit('T-D11', 'done', { result, cycle, visited: visits.length }, round);
          deps.update({ note: { key: result } });
          break;
        }
        // 갈 수 없다(관측 지점 · 길 없음, 로봇이 방 밖) — 판을 끝내지 않는다. 지금 묶음을 「가 봤지만 못 채움」으로 적고 감시로.
        // 스위치가 꺼져 있으면 「지도 장애물 덜 믿기」를 권한다(트윈 장애물 칸에 막혀 못 가는 일이 많다 · 실측 261204).
        deps.emit('T-D3', 'failed', { reason: key, ...(plan.reason.vars ?? {}), ...(!soft() && key !== 'bs.plan.robotOutside' ? { hint: 'bs.soft.tryHint' } : {}) }, round);
        for (const id of ['T-D4', 'T-D5', 'T-D9', 'T-D10']) deps.emit(id, 'not_executed', {});
        for (const c of plan.clusters) if (!recent().some((p) => sameBlind({ x0: coverage().x0, y0: coverage().y0, nx: coverage().nx, cell: coverage().cell_m }, c, p))) remember(c, null, false);
        deps.emit('T-D11', 'done', { result: 'bs.report.unreachable', why: key, cycle, visited: visits.length }, round);
        deps.update({ note: { key: 'bs.report.unreachable' } });
        break;
      }
      const { target } = plan;
      const g = { x0: coverage().x0, y0: coverage().y0, nx: coverage().nx, cell: coverage().cell_m };
      // 채움은 처음 고른 묶음 칸으로 잰다(다가가는 동안 묶음이 줄어도 같은 기준).
      const cellsAt: P2[] = focusCells ?? target.cluster.cells.map((i) => cellCenter(g, i));
      deps.update({
        target: { id: target.cluster.id, center: target.cluster.center, areaM2: target.cluster.areaM2, cellsAt },
        view: target.view, path: plan.path, dropped: [],
      });
      deps.emit('T-D3', 'done', {
        blind: target.cluster.id, area_m2: target.cluster.areaM2, kind: target.cluster.kind,
        view: p2(target.view.at), face_deg: target.view.faceYawDeg, visible: target.view.visible,
        tier: target.view.tier, near_m: target.view.nearM, ...(approaches > 0 ? { approach: approaches } : {}),
      }, round);
      deps.emit('T-D4', 'done', {
        length_m: plan.lengthM, waypoints: plan.path.map(p2), known_only: true, ...(soft() ? { soft_map: true } : {}),
        ...(avoid() ? { avoid_movers: moverDiscs(people(), deps.now()).length } : {}),
      }, round);

      // 이동 (T-D5, 막히면 T-D6 → T-D7 → T-D8)
      let path: P2[] = plan.path;
      let moveTask: 'T-D5' | 'T-D8' = 'T-D5';
      let blockedHere = 0;
      let next: 'arrived' | 'nextCluster' = 'arrived';
      replans = 0;
      deps.update({ phase: 'move' });
      deps.emit('T-D5', round === 1 ? 'running' : 'rerunning', { length_m: plan.lengthM }, round);
      for (;;) {
        const r = await follow(path, moveTask);
        if (r.kind === 'stopped') return stoppedOutcome();
        if (r.kind === 'failed') return fail(moveTask, 'bs.move.failed', { detail: r.reason }, moveTask === 'T-D8' ? a8 : round);
        if (r.kind === 'arrived') {
          deps.emit(moveTask, 'done', { at: p2(cur()) }, moveTask === 'T-D8' ? a8 : round);
          if (blockedHere > 0) deps.emit('T-D6', 'done', { resolved: true, count: blockedHere }, a6);
          break;
        }
        if (r.kind === 'deviated') {
          // 위치가 계획에서 벗어났다 — 돌발이 아니다. 같은 목표로 지금 자리에서 다시 센다(노드는 그대로, 상세에 적는다).
          const again = planRoute(coverage(), cur(), { discs: planDiscs(), onlyCluster: target.cluster.center, softOccupied: soft() });
          if (!again.ok) return fail(moveTask, again.reason.key, { why: 'deviated' });
          path = again.path;
          deps.update({ path, note: { key: 'bs.note.deviated' } });
          deps.emit(moveTask, 'running', { re_planned: 'deviated', length_m: again.lengthM }, moveTask === 'T-D8' ? a8 : round);
          continue;
        }
        // 막혔다 — 정지는 걷는 중이면 이미 했다(halt).
        const block = r.block;
        a6 += 1;
        blockedHere += 1;
        detours += 1;
        discs = addDisc(liveDiscs(discs, deps.now()), block.disc);
        deps.update({ phase: 'blocked', discs, note: { key: block.cause === 'front' ? 'bs.note.blockFront' : block.cause === 'person' ? 'bs.note.blockPerson' : 'bs.note.blockMover' } });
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
          const p = planRoute(coverage(), cur(), { discs: planDiscs(), onlyCluster: target.cluster.center, softOccupied: soft() });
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
            if (choice === 'abort' || choice === 'finish') return fail('T-D7', 'bs.ask.aborted', {}, a7);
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

      // T-D9 사각지대 바라보기 · 탐지 — 각도마다 머물며 채운다(261207 계획 §2-3).
      deps.update({ phase: 'look', note: null });
      deps.emit('T-D9', round === 1 ? 'running' : 'rerunning', {}, round);
      const seen = (): string[] => {
        const twin = deps.twin();
        const name = pickSource(twin, source);
        const box = { x0: Math.min(...cellsAt.map((p) => p.x)) - 0.5, x1: Math.max(...cellsAt.map((p) => p.x)) + 0.5, y0: Math.min(...cellsAt.map((p) => p.y)) - 0.5, y1: Math.max(...cellsAt.map((p) => p.y)) + 0.5 };
        const names = (twin?.labels?.msg.labels ?? []).filter((l) => (name === null || l.source === name) && l.xyz[0] >= box.x0 && l.xyz[0] <= box.x1 && l.xyz[1] >= box.y0 && l.xyz[1] <= box.y1).map((l) => l.name);
        return [...new Set(names)];
      };
      let filled: number | null = null;
      let fresh = 0;
      let lastId = deps.twin()?.coverage?.id ?? null;
      const looks: { deg: number; s: number; filled: number | null }[] = [];
      const lookUntil = deps.now() + L.lookMaxMs;
      let lookWhy: 'bs.look.filled' | 'bs.look.allAngles' | 'bs.look.time' = 'bs.look.allAngles';
      for (const off of L.lookAnglesDeg) {
        if (deps.now() >= lookUntil) { lookWhy = 'bs.look.time'; break; }
        const here = cur();
        const turn = turnCmdDeg(here.yawDeg, target.view.faceYawDeg + off);
        if (Math.abs(turn) >= 5) {
          const moved = await deps.move({ kind: 'turn', deg: turn }, 'T-D9');
          if (deps.stopped()) return stoppedOutcome();
          if (!moved.ok) return fail('T-D9', 'bs.move.failed', { detail: moved.reason }, round);
          await settlePose({ ...here, yawDeg: yawAfterTurn(here.yawDeg, turn), via: 'dead' });
        }
        const t0 = deps.now();
        const until = Math.min(t0 + L.dwellMaxMs, lookUntil);
        let ref = filled ?? 0;
        let stall = 0;
        while (deps.now() < until) {
          if (deps.stopped()) return stoppedOutcome();
          await deps.sleep(L.pollMs * 2);
          const item = deps.twin()?.coverage ?? null;
          if (item === null || item.id === lastId) continue;
          lastId = item.id;
          fresh += 1;
          filled = filledRatio(item.msg, cellsAt);
          deps.update({ filled });
          if (filled >= L.fillOk) break;
          if (filled >= ref + L.stallGain) { ref = filled; stall = 0; } else stall += 1;
          if (stall >= L.stallCount) break;
        }
        looks.push({ deg: off, s: Math.round((deps.now() - t0) / 1000), filled });
        if (filled !== null && filled >= L.fillOk) { lookWhy = 'bs.look.filled'; break; }
        if (deps.now() >= lookUntil) { lookWhy = 'bs.look.time'; break; }
      }
      const lookRows = looks.map((l) => ({
        key: 'bs.look.row', vars: { dir: l.deg === 0 ? 'bs.look.front' : l.deg > 0 ? 'bs.look.left' : 'bs.look.right', s: l.s, pct: l.filled === null ? '-' : Math.round(l.filled * 100) },
      }));
      deps.emit('T-D9', 'done', { facing_deg: target.view.faceYawDeg, looks: lookRows, seen: seen() }, round);

      // T-D10 채워짐 확인 → 다가가기 또는 다음 사각지대
      deps.update({ phase: 'confirm' });
      deps.emit('T-D10', round === 1 ? 'running' : 'rerunning', {}, round);
      lastFilled = filled;
      const ok = filled !== null && filled >= L.fillOk;
      const localized = cur().via === 'twin' || cur().via === 'odom';
      if (!ok && localized && approaches < L.approachMax) {
        // 덜 채웠다 — 바라보는 동안 채워진 칸이 다닐 수 있는 칸이 되어 더 가까운 자리가 열렸을 수 있다. 남은 칸으로 다시 센다.
        const cov = coverage();
        const remaining = unfilledCells(cov, cellsAt);
        const again = remaining.length === 0 ? null
          : planRoute(cov, cur(), { discs: planDiscs(), onlyCells: remaining, softOccupied: soft() });
        if (again !== null && again.ok) {
          const nowNear = Math.min(...remaining.map((p) => dist(cur(), p)));
          const closer = TIER_RANK[again.target.view.tier] < TIER_RANK[target.view.tier] || nowNear - again.target.view.nearM > L.approachGainM;
          if (closer) {
            deps.emit('T-D10', 'done', { filled, fresh, why: lookWhy, next: 'bs.next.approach' }, round);
            deps.update({ note: { key: 'bs.note.approach', vars: { n: approaches + 1 } } });
            focus = { plan: again, allCells: cellsAt, approaches: approaches + 1 };
            continue;
          }
        }
      }
      remember(target.cluster, filled, ok);
      if (!ok) {
        deps.emit('T-D10', 'failed', { filled, wanted: L.fillOk, fresh, why: localized ? lookWhy : 'bs.fill.notLocalized', next: 'bs.next.nextBlind' }, round);
        deps.emit('T-D11', 'done', { blind: target.cluster.id, filled, detours, approach: approaches, cycle, visited: visits.length, result: 'bs.report.notFilled' }, round);
        deps.update({ note: { key: 'bs.report.notFilled' } });
        break;
      }
      deps.emit('T-D10', 'done', { filled, fresh, why: lookWhy, next: 'bs.next.nextBlind' }, round);
      deps.emit('T-D11', 'done', {
        mission: input.missionId, blind: target.cluster.id, area_m2: target.cluster.areaM2, filled, detours, approach: approaches, cycle, visited: visits.length, result: 'bs.report.filled',
      }, round);
      deps.update({ note: { key: 'bs.report.filled' } });
      break;
    }

    // T-D12 탐지 시각 감시 → T-D13 재탐색 판정
    deps.update({ phase: 'watch', target: null, view: null, path: [], dropped: [] });
    deps.emit('T-D12', cycle === 1 ? 'running' : 'rerunning', { visited: visits.length, threshold_s: Math.round(L.rescanMs / 1000) }, cycle);
    if (cycle >= L.maxCycles) {
      deps.emit('T-D12', 'done', { visited: visits.length, limit: true }, cycle);
      deps.emit('T-D13', 'done', { result: 'bs.d13.limit', cycle }, cycle);
      return ended(cycle, 'limit');
    }
    for (;;) {
      if (deps.stopped()) return stoppedOutcome();
      const choice = deps.takeChoice();
      if (choice === 'finish' || choice === 'abort') {
        deps.emit('T-D12', 'done', { visited: visits.length, finished: true }, cycle);
        deps.emit('T-D13', 'done', { result: 'bs.d13.finished', cycle }, cycle);
        return ended(cycle, 'finish');
      }
      const cov = deps.twin()?.coverage?.msg ?? null;
      const due = cov === null ? { kind: 'wait' as const, nextInMs: null } : dueBlind(cov, visits, deps.now(), L.rescanMs);
      if (due.kind === 'due') {
        const ageS = due.ageMs === null ? null : Math.round(due.ageMs / 1000);
        deps.emit('T-D12', 'done', { visited: visits.length, due: due.cluster.id, why: due.why === 'new' ? 'bs.d13.new' : 'bs.d13.stale', age_s: ageS }, cycle);
        deps.emit('T-D13', 'done', {
          result: 'bs.d13.rescan', blind: due.cluster.id, why: due.why === 'new' ? 'bs.d13.new' : 'bs.d13.stale', age_s: ageS, threshold_s: Math.round(L.rescanMs / 1000), cycle,
        }, cycle);
        deps.update({ nextDueS: null, note: { key: due.why === 'new' ? 'bs.d13.new' : 'bs.d13.stale' } });
        break;
      }
      deps.update({ nextDueS: due.nextInMs === null ? null : Math.ceil(due.nextInMs / 1000) });
      await deps.sleep(L.watchPollMs);
    }
  }
}
