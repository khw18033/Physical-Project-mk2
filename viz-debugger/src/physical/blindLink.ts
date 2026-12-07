/**
 * src/physical/blindLink.ts (261203 신설 — 사각지대 탐지 · 실물 연결)
 *
 * **새 흐름(`robotFlow: 'blind-spot'`)을 실물에 붙인다.** 순서는 `blindRun.ts` 가 들고, 여기는 그 의존성을 채운다:
 *
 *   트윈       `blindspot/twinStore.ts` — 창구 `/vision-stream/twin` 1 초 폴링 (판 동안 붙잡는다)
 *   로봇       `pickMissionRobot('turn')` 이 고른 한 대. 트윈 소스 이름은 그 장치의 추론 스트림 포트(`robot1` = 10003 …)
 *   이동       `turn` · `move_forward` 를 정량 명령과 같은 함수로 자르고(`stepScript.ts`) `issueStepsToEnd` 로 끝까지 기다린다
 *   멈춤       막히면 `abort`(사유 2 = 화면)를 바로 보낸다. **세션을 잠그지 않는다** — 정지 버튼과 다른 길이라 임무가 이어진다.
 *              돌발 정지에 규약의 `cancel_request` 를 쓰려 했으나 화면 쪽 코덱에 아직 없다(계획서 §8 질문 3 의 대안).
 *   앞 카메라  `autodrive/obstacle.ts` (AI 서버 장애물 판정) — 판 동안 붙잡는다
 *   노드       `receiveRobotProgress` · seq 7,000,000 대역(사람 1M · 생성 2M · 로봇 3M · 탐지 4M · 준비 5M · 스캔 6M 과 안 겹친다)
 *
 * 승인(로봇 관문) + 「임무 시작」이 되면 판마다 한 번 돈다. 정지 버튼은 그대로 `emergencyStop` 이고, 실행기는 매 걸음 앞에서 정지를 본다.
 */

import { currentMission, receiveRobotProgress, recordCommanded } from '../data/scenario.ts';
import type { ScenarioEvent, TaskStatus } from '../model/types.ts';
import { blindSpotFlow } from '../scenarios/library.ts';
import { holdObstaclePolling, obstacleState } from '../autodrive/obstacle.ts';
import type { Front } from '../blindspot/blockage.ts';
import {
  avoidMovers, manualStart, markBlindHalted, noteBlindTask, patchBlindRun, resetBlindChoices, setBlindRun, softOccupied, takeBlindChoice,
} from '../blindspot/blindStore.ts';
import { holdTwin, twinState } from '../blindspot/twinStore.ts';
import { beginBlindTrack, endBlindTrack } from '../blindspot/blindTrack.ts';
import { holdBackdrop } from '../blindspot/twinBackdrop.ts';
import { scanBaseFor } from '../detect/scan/scanAddress.ts';
import { VISION_STREAM_PORTS } from '../vision/presets.ts';
import { visionSources } from '../vision/store.ts';
import { t } from '../i18n/dict.ts';
import { noteIssue } from '../shared/notifications.ts';
import { hardwareTarget } from './encode.ts';
import { pickMissionRobot, pinMissionRobot } from './missionRobot.ts';
import { STOP_ACTION, STOP_REASON } from './presets.ts';
import type { PhysicalClient } from './PhysicalClient.ts';
import { clientForDevice, robotClient } from './robotClient.ts';
import { issueStepsToEnd } from './robotCommands.ts';
import { elapsedSec, robotSession, subscribeRobot } from './robotSession.ts';
import { forwardStepCommands, turnStepCommands } from './stepScript.ts';
import { runBlindSpot, type BlindDeps } from './blindRun.ts';

const ROBOT_ENTITY = 'robot-01';
const FRONT_LIVE_MS = 3000;

let seq = 7_000_000;

/** 노드 칠하기 — seq 7,000,000 대역. 정지 뒤에는 실패만 칠한다. */
export function emitBlindNode(missionId: string, nodeId: string, status: TaskStatus, payload: Record<string, unknown>, attempt?: number): void {
  if (robotSession().stopped !== null && status !== 'failed') return;
  noteBlindTask(nodeId, { status, attempt: attempt ?? 1, payload });
  seq += 1;
  receiveRobotProgress(missionId, {
    seq, atSec: elapsedSec(), nodeId, status,
    kind: status === 'done' || status === 'failed' ? 'evaluated' : status === 'not_executed' ? 'planned' : 'started',
    producedBy: 'backend',
    ...(attempt === undefined || attempt <= 1 ? {} : { attempt }),
    payload,
  } as ScenarioEvent);
}

/**
 * **이 장치의 트윈 소스 이름** — 런처는 로봇 소스 이름(`robot1` · `ep-001`)으로 `--localize` 를 넘긴다.
 * 장치에 묶인 추론 스트림 포트의 `/health` 가 이름을 주면 그것, 아니면 포트 표(`VISION_STREAM_PORTS`). 못 정하면 null.
 */
export function twinSourceFor(device: string): string | null {
  const base = scanBaseFor(device);
  if (base === null) return null;
  const said = visionSources()[base]?.health?.source ?? null;
  if (said !== null && said !== '') return said;
  try {
    const port = Number(new URL(base).port);
    return VISION_STREAM_PORTS.find((row) => row.port === port)?.source ?? null;
  } catch {
    return null;
  }
}

/** 앞 카메라 값 → 판정 재료. 가장 가까운 검출의 거리와 이름. */
function frontNow(): Front | null {
  const latest = obstacleState().latest;
  if (latest === null) return null;
  let nearest: { m: number; name: string } | null = null;
  for (const d of latest.detections) {
    if (d.distanceCm === null) continue;
    if (nearest === null || d.distanceCm / 100 < nearest.m) nearest = { m: d.distanceCm / 100, name: d.name };
  }
  return { near: latest.hasNearObstacle, distanceM: nearest?.m ?? null, name: nearest?.name ?? null, receivedAtMs: latest.receivedAtMs };
}

let runningKey: number | null = null;

async function launch(missionId: string, runKey: number): Promise<void> {
  const pick = pickMissionRobot('turn');
  const device = pick.ok ? pick.deviceId : hardwareTarget(ROBOT_ENTITY);
  const client: PhysicalClient | null = pick.ok ? clientForDevice(device) : robotClient();
  pinMissionRobot(runKey, pick.ok ? device : null);
  resetBlindChoices();
  setBlindRun({
    runKey, missionId, phase: 'connect', device, source: null, clusters: [], target: null, view: null, path: [], dropped: [],
    discs: [], pose: null, trail: [], attempt: 1, ask: null, filled: null, note: null, cycle: 1, visits: [], nextDueS: null,
  });
  const emit = (taskId: string, status: TaskStatus, payload: Record<string, unknown>, attempt?: number) => emitBlindNode(missionId, taskId, status, payload, attempt);

  if (!pick.ok && pick.how !== 'none') {
    emit('T-D0', 'failed', { reason: 'bs.d0.robotChoice', detail: pick.reason });
    noteIssue('blind-spot', 'robot', pick.reason);
    patchBlindRun({ phase: 'failed' });
    return;
  }
  if (client === null) { emit('T-D0', 'failed', { reason: 'bs.d0.noSocket', detail: t('mr.noSocket', { device }) }); patchBlindRun({ phase: 'failed' }); return; }

  // 실물 바탕도 판 동안 받는다 — 임무 이력에 10분마다 한 장 싣는다(261207). 바뀌었을 때만 오가서 가볍다.
  const releaseTwin = holdTwin();
  const releaseBackdrop = holdBackdrop();
  // 지도 · 경로를 시각과 함께 남긴다 — 임무 이력 다시보기의 시간 막대(261204).
  beginBlindTrack(missionId, runKey, elapsedSec);
  const releaseFront = holdObstaclePolling();
  /** 지금 걷고 있는 명령 — 막히면 멈춘 것으로 적는다. */
  const inFlight = new Set<string>();
  let currentTask = 'T-D5';

  const deps: BlindDeps = {
    twin: () => twinState().latest,
    twinError: () => twinState().error,
    source: () => twinSourceFor(device),
    front: frontNow,
    frontLive: () => {
      const s = obstacleState();
      return s.latest !== null && s.error === null && Date.now() - s.latest.receivedAtMs < FRONT_LIVE_MS;
    },
    async move(motion, taskId) {
      currentTask = taskId;
      const steps = motion.kind === 'turn' ? turnStepCommands(motion.deg, taskId).steps : forwardStepCommands(motion.m, taskId).steps;
      if (steps.length === 0) return { ok: true };
      const issued = await issueStepsToEnd(client, steps, (_order, outcome) => { if (outcome.commandId !== '') inFlight.add(outcome.commandId); });
      inFlight.clear();
      return issued.sent ? { ok: true } : { ok: false, reason: issued.reason ?? t('robot.notSent') };
    },
    async halt() {
      for (const id of inFlight) markBlindHalted(id);
      const out = client.send(STOP_ACTION, { reason: STOP_REASON.screen });
      if (out.sent) {
        markBlindHalted(out.commandId);
        recordCommanded({ commandId: out.commandId, taskId: currentTask, action: STOP_ACTION, parameters: { reason: STOP_REASON.screen }, issuedBy: 'mission', device: client.targetOf?.(out.commandId) ?? null });
      } else {
        noteIssue('blind-spot', 'robot', t('bs.haltNotSent', { reason: out.reason ?? '' }));
      }
    },
    emit,
    stopped: () => robotSession().stopped !== null || robotSession().startedAtMs !== runKey,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    now: () => Date.now(),
    manualStart,
    takeChoice: takeBlindChoice,
    softOccupied,
    avoidMovers,
    update: patchBlindRun,
  };
  try {
    const outcome = await runBlindSpot({ missionId }, deps);
    if (!outcome.ok && outcome.reason !== 'stopped') noteIssue('blind-spot', 'robot', t('bs.runFailed', { reason: t(outcome.reason) }));
  } catch (error) {
    noteIssue('blind-spot', 'robot', t('bs.runFailed', { reason: error instanceof Error ? error.message : String(error) }));
    patchBlindRun({ phase: 'failed' });
  } finally {
    endBlindTrack();
    releaseBackdrop();
    releaseTwin();
    releaseFront();
  }
}

function check(): void {
  const session = robotSession();
  const missionId = currentMission().missionId;
  if (!blindSpotFlow(missionId)) return;
  if (!session.approved || !session.started || session.startedAtMs === null || session.stopped !== null) return;
  if (runningKey === session.startedAtMs) return;
  runningKey = session.startedAtMs;
  void launch(missionId, session.startedAtMs);
}

/** 앱이 살아 있는 동안 한 번 건다(`main.tsx`). 돌려준 함수로 푼다. */
export function startBlindLink(): () => void {
  const off = subscribeRobot(check);
  check();
  return off;
}
