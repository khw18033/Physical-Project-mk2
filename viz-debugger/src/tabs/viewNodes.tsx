/**
 * src/tabs/viewNodes.tsx (260903 — 노드 캔버스 1단계 신설 · 2단계에서 본문을 채웠다)
 *
 * **캔버스에 주입되는 뷰 노드 4종.** 이 파일이 `tabs/` 안에 있는 것이 요점이다 —
 * 통합 빌드만 이것을 등록하고(`integrated.tsx` → `registerViewNodes`), 단독 빌드는
 * 등록하지 않아 팔레트 자체가 뜨지 않는다. 캔버스 쪽(`src/canvas/`)은 이 파일을 모른다.
 *
 * 그렇게 하지 않으면 `tabs/data/` 스토어가 단독 번들에 딸려 들어와 **논문 측정축 D(계측
 * 오버헤드)가 오염된다.** `verify:standalone` 이 그 순간 실패한다 — `PlanApproval` 을
 * 프롭으로 주입하는 것과 같은 이유이고 같은 패턴이다.
 *
 * ## 요약과 확대 (2단계 · `VZ-N-05`)
 *
 * | 노드 | 접힘 = 요약 카드 | 확대 = 오버레이 |
 * |---|---|---|
 * | 장치·위험 | 4종 상태 + 3층 한 줄 + 위험도 등급 | `RiskPanel` + `DeviceGrid` |
 * | 제어 | 이 대상의 명령 수 + 마지막 명령의 4단계 위치 | `ControlPanel`(감사 이력 포함) |
 * | 지표 | 미니 스파크라인 + **요약/원본 표기** | `MetricsView` |
 * | 영상 | 대표 **정지 프레임** + 탐지 수 + 프레임 참조 유무 | `VideoOverlayView`(재생) |
 *
 * 접는 기준은 **"확대하지 않고도 이상함을 알아챌 수 있는 값"** 이다. 그래서 요약에 이름과
 * 아이콘이 아니라 **판정과 숫자**를 담는다.
 *
 * ## 요약도 자리표시 규칙을 지킨다
 *
 * 값을 `PendingSource` 로 감싼다 — 일반 모드에서는 「누가 줄 데이터인지」가 뜨고, 목·대본
 * 모드에서만 값이 뜬다. 감싸지 않으면 캔버스만 이 저장소의 중심 규칙에서 빠져나가고,
 * 시연에서 「이건 진짜 값이냐」에 답할 수 없게 된다.
 *
 * **부수 효과가 있는 요약은 `PendingSource` 의 자식으로 둔다** — 자리표시가 그려지는 동안
 * 자식은 마운트되지 않으므로 지표 폴링도 영상 구독도 **시작되지 않는다.** 카드를 넷 놓았다고
 * 일반 모드에서 폴링이 넷 도는 일이 없다.
 *
 * ## 영상 노드의 계약 — 접힘은 정지 프레임이다
 *
 * `VideoOverlayView` 를 그대로 접힌 카드에 넣으면 노드를 셋 놓는 순간 `requestAnimationFrame`
 * 루프가 셋 돈다(`VZ-I-06` — 탭에서는 떠나면 언마운트돼 멎었지만 캔버스에서는 떠나지 않는다).
 * 그래서 **접힘은 프레임 한 장을 받고 곧바로 구독을 끊는다.** 재생은 확대에서만 돈다.
 */

import { useLang } from '../shared/language.ts';
import { t } from '../i18n/dict.ts';
import { useEffect, useRef, useState } from 'react';
import { PendingSource } from '../shared/PendingSource.tsx';
import type { ViewNodeEntry, ViewScope } from '../canvas/types.ts';
import { NodeGate, PanelGate } from './ScenarioGate.tsx';
import {
  COMMAND_DISPLAY_LABEL_KEY,
  COMMAND_STAGE_LABEL_KEY,
  DISPLAY_STATUS_LABEL_KEY,
  FrameBuffer,
  RANGE_OPTIONS,
  deriveDisplayStatus,
  formatLayers,
  resolveAlignment,
  seriesExtent,
  subscribeVision,
  type MetricPoint,
} from './data/index.ts';
import { useCommands, useEntities, useMetricsQuery, useZoneSummary } from './data/hooks.ts';
import type { RiskState } from '../transport/index.ts';
import { ControlPanel } from './views/ControlPanel.tsx';
import { DeviceGrid } from './views/DeviceGrid.tsx';
import { METRICS, MetricsView } from './views/MetricsView.tsx';
import { RiskPanel } from './views/RiskPanel.tsx';
import { VideoOverlayView } from './views/VideoOverlayView.tsx';
import { ZoneMapMini } from './views/ZoneMapMini.tsx';
import { DeviceFacts } from '../physical/DeviceFacts.tsx';
import { useDeviceStates } from '../physical/deviceState.ts';
import { hardwareTarget } from '../physical/encode.ts';
import { useRobotSession } from '../physical/robotSession.ts';
import { DetectCam, DetectMap, DetectReason } from '../detect/views/DetectViews.tsx';
import { ObstacleFacts, ObstacleLogCard } from '../autodrive/views/AutodriveViews.tsx';
import { VisionCam } from '../vision/views/VisionViews.tsx';
import { relayDriven, slotDriven, usesFloorPlan } from '../scenarios/library.ts';
import { VirtualMap } from '../virtualmap/VirtualMap.tsx';
import { DeviceCamera } from '../media/views/DeviceCamera.tsx';
import { resolveSlot } from '../data/slots.ts';
import { directCameraPositions, useDirectCameraSources } from '../physical/cameraView.ts';
import { AttachedImage } from '../imagery/AttachedImage.tsx';
import { RtkCard, RtkZoom } from '../sar/RtkView.tsx';
import { SarPassCard, SarPassZoom } from '../sar/SarPassView.tsx';
import { DroneDashCard, DroneDashZoom } from '../dronedash/DroneDash.tsx';
import { Virtual3D } from '../virtualmap/Virtual3D.tsx';
import { CuedVideo } from '../imagery/CuedVideo.tsx';
import { AiCuedCam } from '../autodrive/views/AutodriveViews.tsx';
import { TwinMapNode } from '../blindspot/BlindSpotViews.tsx';

/** 화면이 쓰는 로봇 id. 하드웨어 id 로 바꾸는 것은 경계 안쪽(`hardwareTarget`) 일이다. */
const ROBOT_ENTITY = 'robot-01';

const RISK_LABEL_KEY: Record<RiskState['level'], string> = { normal: 'vn.level.normal', watch: 'vn.level.watch', alert: 'vn.level.alert', recovery: 'vn.level.recover' };

/** 영상 노드가 보는 카메라. `VideoOverlayView` 와 같은 대상이다(구역 1개 전제). */
const VIDEO_CAMERA = 'camera-02';

// ── ① 장치 · 위험 ────────────────────────────────────────────────────────────

/**
 * 연결된 노드는 **그 태스크의 대상 장비 한 대**를, 전역 노드는 **구역 집계**를 보인다.
 * `VZ-U-03`(계층 뷰)이 이 노드에 함께 온다 — 얕은 깊이가 이 카드이고, 깊은 둘(운영자·
 * 개발자)은 확대 안 `RiskPanel` 의 표시 깊이 전환이다. 세 깊이가 요약 ↔ 확대로 갈린다.
 */
function DeviceRiskBody({ scope }: { scope: ViewScope }) {
  useLang();
  const entities = useEntities();
  const zone = useZoneSummary(scope.zoneId);
  const risk = ([...entities.values()].map((record) => record.riskState).find(Boolean)?.payload ?? null) as RiskState | null;
  const record = scope.deviceId === null ? null : entities.get(scope.deviceId) ?? null;
  const riskLine = risk === null
    ? <em className="vn-dim">{t('vn.riskWaiting')}</em>
    : <b className={`vn-risk vn-risk--${risk.level}`}>{t(RISK_LABEL_KEY[risk.level])} {risk.score}</b>;

  if (scope.deviceId === null) {
    // 전역 — 구역 넷의 집계가 「이상함을 알아챌 수 있는 값」이다.
    return <>
      <p className="vn-line">{t('vn.deviceTally', { ok: zone.counts.normal, bad: zone.counts.fault, unknown: zone.counts.unknown, pending: zone.counts.not_deployed })}</p>
      <p className="vn-line">{t('vn.zoneCount', { n: zone.total })}, {riskLine}</p>
    </>;
  }
  if (record === null) {
    return <p className="vn-line"><em className="vn-dim">{t('vn.notInRegistry', { id: scope.deviceId })}</em></p>;
  }
  const layers = record.state?.payload ?? null;
  const status = deriveDisplayStatus(layers);
  const telemetry = record.telemetry?.payload as { battery_pct?: number } | undefined;
  return <>
    <p className="vn-line"><b className={`vn-status vn-status--${status}`}>{t(DISPLAY_STATUS_LABEL_KEY[status])}</b>{telemetry?.battery_pct === undefined ? null : <span>{t('vn.batterySuffix', { pct: telemetry.battery_pct })}</span>}</p>
    {/* 3층은 뭉치지 않는다 — 판정(4종)과 원본 3층을 함께 보여야 「왜 그렇게 판정됐나」가 보인다. */}
    <p className="vn-line vn-mono">{formatLayers(layers)}</p>
    <p className="vn-line">{riskLine}</p>
  </>;
}

// ── ② 제어 ───────────────────────────────────────────────────────────────────

/**
 * 「이 태스크가 낸 명령」이 요구지만, 추적기의 명령은 **로컬 발행 시각**만 갖고 임무 시각
 * (`headSec`)과 이어져 있지 않다. 지어내서 구간으로 자르지 않고 **대상으로만** 거른다 —
 * 카드에도 그렇게 적는다. 구간까지 자르려면 명령에 임무 시각이 실려야 하고, 그건 이 작업의
 * 범위가 아니다(보고서에 남긴다).
 */
function ControlBody({ scope }: { scope: ViewScope }) {
  useLang();
  const commands = useCommands();
  const mine = scope.deviceId === null ? commands : commands.filter((command) => command.entity === scope.deviceId);
  const last = mine.length === 0 ? null : mine[mine.length - 1];
  if (last === null) {
    return <p className="vn-line"><em className="vn-dim">{t('vn.noCommands', { target: scope.deviceId ?? t('vn.zone') })}</em></p>;
  }
  // 추적기는 발행 시점에 `issued` 를 넣으므로 이력이 빈 명령은 없다. 그래도 여기서 죽지는
  // 않게 둔다 — 카드 한 장 때문에 캔버스 전체가 멎으면 안 된다.
  const stage = last.stages.length === 0 ? null : last.stages[last.stages.length - 1];
  return <>
    <p className="vn-line">{t('vn.commandCountPrefix')} <b>{mine.length}</b>{t('vn.commandCountSuffix')}, <b className={`vn-cmd vn-cmd--${last.display}`}>{t(COMMAND_DISPLAY_LABEL_KEY[last.display])}</b></p>
    {/* 4단계 중 어디인지가 이 카드의 핵심이다 — 「발행했는데 ACK 가 안 왔다」가 여기서 보인다. */}
    <p className="vn-line vn-mono">{stage === null ? t('vn.noStageHistory') : t(COMMAND_STAGE_LABEL_KEY[stage.stage]) ?? stage.stage}</p>
    <p className="vn-line vn-dim">{last.actionLabel}{last.progressPct === null ? '' : `, ${last.progressPct}%`}</p>
  </>;
}

// ── ③ 지표 ───────────────────────────────────────────────────────────────────

/** 이 대상이 내는 지표. 표는 `MetricsView` 하나뿐이라 여기서 베끼지 않고 가져다 쓴다. */
function metricFor(deviceId: string | null): (typeof METRICS)[number] {
  return METRICS.find((metric) => metric.source === deviceId) ?? METRICS[0];
}

/** 점 몇 개를 잇는 선 하나. `MetricsView` 와 같은 이유로 차트 라이브러리를 들이지 않는다. */
function Sparkline({ points }: { points: MetricPoint[] }) {
  useLang();
  if (points.length < 2) return <p className="vn-line vn-dim">{t('vn.notEnoughPoints')}</p>;
  const { min, max } = seriesExtent(points);
  const span = max - min || 1;
  const line = points
    .map((point, index) => `${(index / (points.length - 1)) * 160},${28 - ((point.value - min) / span) * 24}`)
    .join(' ');
  return <svg className="vn-spark" viewBox="0 0 160 30" preserveAspectRatio="none" aria-hidden="true">
    <polyline points={line} />
  </svg>;
}

function MetricsBody({ scope }: { scope: ViewScope }) {
  useLang();
  const metric = metricFor(scope.deviceId);
  // 요약만 본다 — 원본은 엣지 중계를 거치므로 카드가 주기적으로 두드릴 것이 아니다.
  const { series, loading, error } = useMetricsQuery({ entity: metric.source, metric: metric.id, mode: 'summary', rangeMin: RANGE_OPTIONS[0].min });
  if (error !== null) return <p className="vn-line vn-dim">{t('vn.queryFailed', { reason: error })}</p>;
  if (series === null) return <p className="vn-line vn-dim">{loading ? t('vn.querying') : t('vn.noValueYet')}</p>;
  const { last } = seriesExtent(series.points);
  return <>
    <p className="vn-line">{t(metric.labelKey)} <b>{last === null ? '-' : last.toFixed(1)}</b> {metric.unit}</p>
    <Sparkline points={series.points} />
    {/* **이 화면이 존재하는 이유** — 지금 보는 값이 요약인지 원본인지가 보여야 한다 (VZ-C-03). */}
    <p className="vn-line vn-mono" title={series.badge.title}>{series.badge.short}</p>
  </>;
}

// ── ④ 영상 ───────────────────────────────────────────────────────────────────

/**
 * **정지 프레임 한 장.** 프레임을 받는 즉시 구독을 끊는다 — 캔버스에서는 노드가 떠나지
 * 않으므로 루프를 켜 두면 카드 수만큼 프레임 루프가 돈다(`VZ-I-06`).
 *
 * `scope` 를 받지 않는다 — 구역에 카메라가 하나라는 현재 전제(`VZ-C-05`)에서 연결한
 * 태스크가 무엇이든 보는 카메라가 같다. 카메라가 늘면 그때 `scope.deviceId` 로 고른다.
 */
function VideoStill() {
  useLang();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [snap, setSnap] = useState<{ frameSeq: number; fps: number; detections: number; referenceMissing: boolean } | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    const buffer = new FrameBuffer();
    const stop = subscribeVision(VIDEO_CAMERA, buffer);
    let stopped = false;
    const halt = () => { if (!stopped) { stopped = true; stop(); } };
    // 한 장 잡으면 곧바로 끊는다. 200ms 마다 들여다보는 것으로 충분하다 — 실시간이 아니다.
    const timer = setInterval(() => {
      const frame = buffer.latestFrame;
      if (frame === null) return;
      const report = resolveAlignment(buffer, true, frame);
      const canvas = canvasRef.current;
      if (canvas !== null) {
        const ctx = canvas.getContext('2d');
        if (ctx !== null) {
          const scaleX = canvas.width / frame.reference.width;
          const scaleY = canvas.height / frame.reference.height;
          ctx.fillStyle = '#1d2733';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          for (const object of frame.objects) {
            ctx.fillStyle = object.shape === 'robot' ? '#3ddc84' : '#e8a33d';
            ctx.fillRect((object.cx - object.w / 2) * scaleX, (object.cy - object.h / 2) * scaleY, object.w * scaleX, object.h * scaleY);
          }
        }
      }
      setSnap({
        frameSeq: frame.frame_seq,
        fps: frame.fps,
        detections: report === null ? 0 : report.origins.reduce((sum, origin) => sum + origin.boxes.length, 0),
        // 프레임 참조 유무 — 참조가 가리키는 프레임이 버퍼에 없으면 정합된 값이 아니다.
        referenceMissing: report !== null && report.origins.some((origin) => origin.referenceMissing),
      });
      clearInterval(timer);
      halt();
    }, 200);
    return () => { clearInterval(timer); halt(); };
  }, [nonce]);

  return <>
    <canvas ref={canvasRef} className="vn-still" width={164} height={34} />
    {snap === null
      ? <p className="vn-line vn-dim">{t('vn.waitingFrame')}</p>
      : <p className="vn-line">#{snap.frameSeq}, {snap.fps}fps, {t('vn.detectPrefix')} <b>{snap.detections}</b>{t('vn.detectSuffix')}, {snap.referenceMissing ? <b className="vn-warn">{t('vn.refMissing')}</b> : t('vn.refPresent')}</p>}
    {/* 정지 프레임이라는 사실과, 다시 받는 길을 함께 적는다. 재생은 확대에서만 돈다. */}
    <p className="vn-line vn-dim">{t('vn.stillFrame')} <button type="button" className="vn-refresh" onPointerDown={(event) => event.stopPropagation()} onClick={() => setNonce((value) => value + 1)}>{t('vn.fetchAgain')}</button></p>
  </>;
}

// ── 팔레트 네 칸 ─────────────────────────────────────────────────────────────

/**
 * **팔레트는 이 목록을 훑기만 한다** — 종류를 늘릴 때 팔레트 코드를 고치지 않는다는 것이
 * `VZ-N-01` 의 뒷문장이다.
 *
 * 확대 본문은 옛 탭의 화면 그대로이고 `PanelGate` 를 그대로 지난다 — 대본이 그 축을 몰지
 * 않으면 확대해도 「이 대본엔 없음」 카드가 뜬다. 확대라고 해서 접힘 규칙에서 빠져나가면
 * 1편(로봇)에서 수문 제어 화면이 다시 열린다.
 *
 * 260903(3단계)에 **요약과 확대 둘 다 `NodeGate` 를 지난다** — 탭 단위 접힘이 노드 단위로
 * 내려앉은 자리다. 대본이 그 노드의 축을 하나도 몰지 않으면 이미 놓인 카드가 「이 대본엔
 * 없음」으로 갈음되고, 팔레트 버튼은 흐려지되 막히지 않는다.
 */

/**
 * **로봇 노드** (260910 지시 — 「노드 그래프에서도 확인할 수 있게」).
 *
 * 하드웨어 카드에도 같은 값이 있지만 그 카드는 마일스톤 화면에만 있다. 로봇이 도는 동안
 * 태스크 그래프를 보고 있으면 배터리도 링크도 안 보인다 — 실제로 그 화면에서 시연을 본다.
 *
 * ## 자리표시로 감싸지 않는다
 *
 * 다른 네 노드는 `PendingSource` 로 감싼다. 남이 줄 데이터라 일반 모드에서는 「누가 줄
 * 값인지」를 그려야 하기 때문이다. **이 노드의 값은 지금 실제로 오고 있다** —
 * 장비 상태 채널이 5초마다 민다(주소·토픽은 `src/physical/` 경계 안에 있다). 오는 값을 가리면
 * 「연결 전 테스트처럼 보인다」는 지적으로 되돌아간다.
 *
 * 안 오는 값은 감추는 것이 아니라 **줄을 아예 안 그린다**(`DeviceFacts` 와 같은 규칙).
 */
function RobotBody() {
  useLang();
  const session = useRobotSession();
  const devices = useDeviceStates();
  const device = devices[hardwareTarget(ROBOT_ENTITY)] ?? null;

  // 접힘 카드는 **확대하지 않고도 이상함을 알아챌 수 있는 값**만 담는다 (VZ-N-05).
  const bad = device === null
    || device.online === false
    || (device.link !== null && device.link !== 'ok')
    || (device.batteryPct !== null && device.batteryPct < 20);

  return <div className={`robot-node${bad ? ' robot-node--bad' : ''}`}>
    <div className="robot-node-row">
      <b>{ROBOT_ENTITY}</b>
      <span>{t(session.connection.state === 'open' ? 'vn.brokerOk' : 'vn.brokerBad')}</span>
      {device === null
        ? <span>{t('vn.noDeviceStatus')}</span>
        : <span>{t(device.online === true ? 'vn.online' : device.online === false ? 'vn.offline' : 'vn.aliveUnknown')}</span>}
    </div>
    <div className="robot-node-row robot-node-row--sub">
      {/* 지금 무엇을 하고 있나 — 진행률과 단계. 둘 다 없으면 아무 말도 안 한다. */}
      {session.progress !== null && <span>{t('vn.progress', { ack: session.progress.ack, of: session.progress.of })}</span>}
      {session.stage !== null && <span>{session.stage}</span>}
      {session.paused !== null && <b className="robot-node-flag">{t('vn.paused')}</b>}
      {session.stopped !== null && <b className="robot-node-flag">{t('vn.stopped')}</b>}
      {session.progress === null && session.stage === null
        && session.paused === null && session.stopped === null && <span>{t('vn.idle')}</span>}
    </div>
    {/* **장비 값은 확대와 같은 표로 전부** (261001 — 가독성). 링크 · 배터리 · 위치 · 속도 · SDK 가 확대 안에만
        있으면 로봇이 도는 동안 값이 바뀌는 것을 못 본다. 안 오는 값은 줄을 안 그리는 규칙도 그 표의 것이다. */}
    {device !== null && <DeviceFacts entityId={ROBOT_ENTITY} />}
  </div>;
}

/**
 * **팔레트를 임무로 가른다** (260915 — 자율주행 편). 문 찾기 시연의 노드(탐지 셋 · pi7 로봇)는 중계 편
 * (`driver: 'relay'`)의 팔레트에 두지 않고, 자율주행 편의 로봇 영상은 그 편에만 둔다. 시연 편의 팔레트는
 * 전과 한 칸도 다르지 않다.
 */
const notRelay = (missionId: string) => !relayDriven(missionId) && !slotDriven(missionId);
/**
 * **장치 두 대 편의 노드** (260927). 문 찾기 시연의 노드(탐지 셋 · pi7 로봇)는 이 편에서 꺼낼 일이 없어
 * `notRelay` 가 이 편도 뺀다. 이 편의 셋은 다른 편에 두지 않는다.
 */
const onlySlots = (missionId: string) => slotDriven(missionId);
/** **2D 맵을 쓰는 편에만 도면 노드를 둔다** (261027 — 박스 편은 도면 없이 탐지 결과만으로 간다). */
const withFloorPlan = (missionId: string) => notRelay(missionId) && usesFloorPlan(missionId);

export const VIEW_NODE_RENDERERS: readonly ViewNodeEntry[] = [
  {
    // 장치 두 대 편 (260927). **Unity 인지 2D 맵인지는 연결 관리가 정한다** — 버튼을 둘로 늘리지 않는다.
    // 재생 머리를 넘긴다 — 장치 위치와 경로가 되감기를 따라간다.
    kind: 'virtual-map',
    shape: 'media',
    labelKey: 'viewnode.virtualMap',
    hintKey: 'viewnode.virtualMap.hint',
    showFor: onlySlots,
    summary: (scope) => <NodeGate card kind="virtual-map"><VirtualMap headSec={scope.headSec} /></NodeGate>,
    zoom: (scope) => <NodeGate kind="virtual-map"><VirtualMap headSec={scope.headSec} zoom /></NodeGate>,
  },
  {
    // 장치 두 대 편 (260927). **장치마다 버튼을 늘리지 않는다** — 같은 노드를 두 장 놓고 확대(더블클릭)에서
    // 각자 장치를 고른다. 고르지 않았으면 연결한 태스크의 장치(자리를 푼 값)를 쓴다.
    kind: 'device-cam',
    shape: 'media',
    labelKey: 'viewnode.camera',
    hintKey: 'viewnode.camera.hint',
    showFor: onlySlots,
    summary: (scope, node) => <NodeGate card kind="device-cam"><DeviceCamera nodeId={node?.id ?? 'device-cam'} taskDeviceId={resolveSlot(scope.deviceId)} useDirectSources={useDirectCameraSources} positionsFor={directCameraPositions} /></NodeGate>,
    zoom: (scope, node) => <NodeGate kind="device-cam"><DeviceCamera nodeId={node?.id ?? 'device-cam'} taskDeviceId={resolveSlot(scope.deviceId)} zoom useDirectSources={useDirectCameraSources} positionsFor={directCameraPositions} /></NodeGate>,
  },
  {
    // 장치 두 대 편 (260927). 자율주행 편의 「장애물 탐지」 액션 아이템을 **그대로** 쓴다(`ObstacleFacts`).
    // 자리표시로 감싸지 않는다 — AI 서버가 실제로 미는 값이다.
    kind: 'obstacle-log',
    labelKey: 'viewnode.detectLog',
    hintKey: 'viewnode.detectLog.hint',
    // 260929 — **모든 편에 선다.** 장애물 탐지 주소가 여럿이면 확대에서 주소를 고른다(노드마다 따로).
    summary: (_scope, node) => <NodeGate card kind="obstacle-log"><ObstacleLogCard nodeId={node?.id ?? 'obstacle-log'} /></NodeGate>,
    zoom: (_scope, node) => <NodeGate kind="obstacle-log"><ObstacleFacts nodeId={node?.id ?? 'obstacle-log'} /></NodeGate>,
  },
  {
    // 260929 — **3D 가상환경.** 연결 관리의 「3D 가상환경」 주소(기본 사용자가 준 주소)를 틀에 띄운다. 모든 편에 선다.
    kind: 'virtual-3d',
    shape: 'media',
    labelKey: 'viewnode.virtual3d',
    hintKey: 'viewnode.virtual3d.hint',
    // 260929 — 연결 관리에 동영상을 붙였고 이 편이 재생 시점을 적었으면(이상 탐지 편) 그 영상을, 아니면 3D 화면을.
    summary: () => <NodeGate card kind="virtual-3d"><CuedVideo target="virtual-3d" storageKey="virtual-3d.video"><Virtual3D /></CuedVideo></NodeGate>,
    zoom: () => <NodeGate kind="virtual-3d"><CuedVideo target="virtual-3d" storageKey="virtual-3d.video" zoom><Virtual3D zoom /></CuedVideo></NodeGate>,
  },
  {
    // 260929 — **SAR.** 연결 관리의 「SAR 영상」에 붙인 것을 띄운다(주소가 있으면 주소, 없으면 붙인 파일).
    // 모든 편 팔레트에 선다(결정 12-A) — `showFor` 가 없다. 자리표시로 감싸지 않는다: 사람이 붙인 것을 그대로 보인다.
    kind: 'sar',
    shape: 'media',
    labelKey: 'viewnode.sar',
    hintKey: 'viewnode.sar.hint',
    summary: () => <NodeGate card kind="sar"><AttachedImage target="sar" /></NodeGate>,
    zoom: () => <NodeGate kind="sar"><AttachedImage target="sar" zoom /></NodeGate>,
  },
  {
    // 260929 — **3D 복원.** SAR 과 같은 규칙이다. 지금은 결과 이미지 한 장이고, 뷰어가 생기면 렌더러만 바꾼다(종류 id 는 그대로).
    kind: 'recon-3d',
    shape: 'media',
    labelKey: 'viewnode.recon3d',
    hintKey: 'viewnode.recon3d.hint',
    summary: () => <NodeGate card kind="recon-3d"><AttachedImage target="recon-3d" /></NodeGate>,
    zoom: () => <NodeGate kind="recon-3d"><AttachedImage target="recon-3d" zoom /></NodeGate>,
  },
  {
    // 261002 — **RTK 상태 (드론 파트).** 장비가 보고한 `gps` 묶음을 그대로 그린다. 기종을 묻지 않는다 —
    // `gps` 를 보고한 장비면 누구든 한 줄이다. 실물 값이라 자리표시로 감싸지 않는다. 모든 편 팔레트에 선다.
    kind: 'drone-rtk',
    labelKey: 'viewnode.rtk',
    hintKey: 'viewnode.rtk.hint',
    summary: () => <NodeGate card kind="drone-rtk"><RtkCard /></NodeGate>,
    zoom: () => <NodeGate kind="drone-rtk"><RtkZoom /></NodeGate>,
  },
  {
    // 261002 — **SAR 패스 비행 (드론 파트).** 직선 등속 패스의 계획 · 시작/중단 · 캡처 진행 · 패스 기록.
    // 명령은 `sar_start` 를 선언한 장비에게만 나간다(`physical/sarCommands.ts`). 실물 값이라 자리표시로 감싸지 않는다.
    kind: 'sar-pass',
    labelKey: 'viewnode.sarPass',
    hintKey: 'viewnode.sarPass.hint',
    summary: () => <NodeGate card kind="sar-pass"><SarPassCard /></NodeGate>,
    zoom: () => <NodeGate kind="sar-pass"><SarPassZoom /></NodeGate>,
  },
  {
    // 261002 — **드론 상태판 (드론 파트).** MicoConfigurator · QGC 의 상태 화면을 노드 하나로 — 자세계 · 지도 · 그래프 ·
    // GPS/RTK · EKF · 센서 건강 · 진동 · 배터리 셀 · 메시지. FC 확장 텔레메트리(fcx)가 있으면 전부, 없으면 기본 상태만.
    kind: 'drone-dash',
    labelKey: 'viewnode.droneDash',
    hintKey: 'viewnode.droneDash.hint',
    summary: () => <NodeGate card kind="drone-dash"><DroneDashCard /></NodeGate>,
    zoom: () => <NodeGate kind="drone-dash"><DroneDashZoom /></NodeGate>,
  },
  {
    // 자율주행 편 (260915) — AI 서버의 로봇 앞 카메라 영상을 **그대로**. 접힘은 한 장씩, 실시간은 확대에서.
    // 문 찾기 시연의 「탐지 영상」과 서버도 코드도 다르다(`src/autodrive/`). 자리표시로 감싸지 않는다 — 실제로 오는 값이다.
    // 260929 — **「탐지 영상」으로 이름을 바꾸고 모든 편에 선다.** 연결 관리의 「장애물 탐지 영상」 주소가 여럿이면
    // 같은 노드를 여러 장 놓고 확대에서 각자 주소를 고른다(노드마다 따로 · `autodrive/sourceChoice.ts`).
    kind: 'autodrive-cam',
    shape: 'media',
    labelKey: 'viewnode.obstacleVideo',
    hintKey: 'viewnode.obstacleVideo.hint',
    // 260929 — 고른 주소에 동영상을 붙였고 이 편이 재생 시점을 적었으면 그 영상을 튼다(`AiCuedCam`). 주소마다 따로다.
    summary: (_scope, node) => <NodeGate card kind="autodrive-cam"><AiCuedCam nodeId={node?.id ?? 'autodrive-cam'} /></NodeGate>,
    zoom: (_scope, node) => <NodeGate kind="autodrive-cam"><AiCuedCam zoom nodeId={node?.id ?? 'autodrive-cam'} /></NodeGate>,
  },
  {
    // 261001 — **객체 탐지 추론 영상.** 스트림 서버(포트 = 소스)의 모델별 오버레이를 나란히 보인다. 모든 편에 선다.
    // 포트는 연결한 태스크의 장비에 묶인 포트가 기본이고(`vision/binding.ts`), 확대에서 포트 · 모델(여럿)을 고른다.
    // 문 찾기 시연(`detect-cam`) · 장애물 탐지(`autodrive-cam`)와 서버도 코드도 다르다(`src/vision/`).
    kind: 'vision-stream',
    shape: 'media',
    labelKey: 'viewnode.visionCam',
    hintKey: 'viewnode.visionCam.hint',
    summary: (scope, node) => <NodeGate card kind="vision-stream"><VisionCam nodeId={node?.id ?? 'vision-stream'} taskDeviceId={resolveSlot(scope.deviceId)} /></NodeGate>,
    zoom: (scope, node) => <NodeGate kind="vision-stream"><VisionCam zoom nodeId={node?.id ?? 'vision-stream'} taskDeviceId={resolveSlot(scope.deviceId)} /></NodeGate>,
  },
  {
    // 탐지 셋 (260912) — 자리표시로 비어 있던 `video-stream` · `detections` · `zone-map`.
    // **자리표시로 감싸지 않는다** — 실제로 오는 값이다.
    kind: 'detect-cam',
    shape: 'media',
    labelKey: 'viewnode.detectVideo',
    hintKey: 'viewnode.detectVideo.hint',
    showFor: notRelay,
    summary: () => <NodeGate card kind="detect-cam"><DetectCam /></NodeGate>,
    zoom: () => <NodeGate kind="detect-cam"><DetectCam zoom /></NodeGate>,
  },
  {
    kind: 'detect-reason',
    labelKey: 'viewnode.rationale',
    hintKey: 'viewnode.rationale.hint',
    showFor: notRelay,
    summary: () => <NodeGate card kind="detect-reason"><DetectReason /></NodeGate>,
    zoom: () => <NodeGate kind="detect-reason"><DetectReason zoom /></NodeGate>,
  },
  {
    kind: 'detect-map',
    shape: 'media',
    labelKey: 'viewnode.map2d',
    hintKey: 'viewnode.map2d.hint',
    showFor: withFloorPlan,
    // **재생 머리를 넘긴다** (260914) — 도면은 T-A1 이 끝난 뒤에 뜨고, 되감으면 그 시각을 따른다.
    summary: (scope) => <NodeGate card kind="detect-map"><DetectMap headSec={scope.headSec} /></NodeGate>,
    zoom: (scope) => <NodeGate kind="detect-map"><DetectMap zoom headSec={scope.headSec} /></NodeGate>,
  },
  {
    // 디지털 트윈 요약 맵 (261203 — 사각지대 탐지 · 계획서 §6-1). data_stream 트윈 러너가 Redis 에 미는 값을 그린다 —
    // 대본이 아니라 서비스 값이라 축 표에 없다. 원점(360) · 카메라 · 로봇 · 사각지대(목적지) · 경로를 한 장으로.
    kind: 'twin-map',
    shape: 'media',
    labelKey: 'viewnode.twinMap',
    hintKey: 'viewnode.twinMap.hint',
    summary: () => <NodeGate card kind="twin-map"><TwinMapNode /></NodeGate>,
    zoom: () => <NodeGate kind="twin-map"><TwinMapNode zoom /></NodeGate>,
  },
  {
    kind: 'robot',
    labelKey: 'viewnode.robot',
    hintKey: 'viewnode.robot.hint',
    // pi7(문 찾기 시연) 로봇이다 — 자율주행 편(pi1)의 로봇이 아니다.
    showFor: notRelay,
    // **자리표시로 감싸지 않는다** — 지금 실제로 오고 있는 값이다.
    summary: () => <NodeGate card kind="robot"><RobotBody /></NodeGate>,
    zoom: () => <NodeGate kind="robot"><DeviceFacts entityId={ROBOT_ENTITY} /></NodeGate>,
  },
  {
    kind: 'device-risk',
    labelKey: 'viewnode.deviceRisk',
    hintKey: 'viewnode.deviceRisk.hint',
    summary: (scope) => <NodeGate card kind="device-risk"><PendingSource id="device-cards" inline entity={scope.deviceId ?? undefined}><DeviceRiskBody scope={scope} /></PendingSource></NodeGate>,
    // 구역 맵(ZoneMapMini)이 여기로 들어왔다 (260903 3단계) — 탭②가 사라지면서 갈 곳이
    // 없어졌다. 축이 coverage·position 이라 장치·위험 노드가 그 집이다. **요구는 하나도
    // 죽지 않는다**(VZ-I-03). 패널마다 축이 달라 각자 접히는 것은 그대로다.
    zoom: () => <NodeGate kind="device-risk">
      <PanelGate id="risk"><RiskPanel /></PanelGate>
      <PanelGate id="zone-map"><ZoneMapMini /></PanelGate>
      <PanelGate id="device-grid"><DeviceGrid /></PanelGate>
    </NodeGate>,
  },
  {
    kind: 'control',
    labelKey: 'viewnode.control',
    hintKey: 'viewnode.control.hint',
    summary: (scope) => <NodeGate card kind="control"><PendingSource id="command-result" inline entity={scope.deviceId ?? undefined} axis="command"><ControlBody scope={scope} /></PendingSource></NodeGate>,
    zoom: () => <NodeGate kind="control"><PanelGate id="control"><ControlPanel /></PanelGate></NodeGate>,
  },
  {
    kind: 'metrics',
    labelKey: 'viewnode.metrics',
    hintKey: 'viewnode.metrics.hint',
    summary: (scope) => <NodeGate card kind="metrics"><PendingSource id="metrics-query" inline entity={metricFor(scope.deviceId).source}><MetricsBody scope={scope} /></PendingSource></NodeGate>,
    zoom: () => <NodeGate kind="metrics"><MetricsView /></NodeGate>,
  },
  {
    kind: 'video',
    shape: 'media',
    labelKey: 'viewnode.video',
    hintKey: 'viewnode.video.hint',
    // **팔레트에서 뺀다** (260914 지시) — 「탐지 영상」과 겹친다. 렌더러는 남긴다: 옛 대본의
    // 안내줄 「영상 노드로」와 이미 저장된 캔버스가 이 노드를 그린다.
    inPalette: false,
    // 카메라가 하나라 범위를 안 쓴다 — 위 VideoStill 의 주석이 그 이유다.
    summary: () => <NodeGate card kind="video"><PendingSource id="video-stream" inline entity={VIDEO_CAMERA} axis="video"><VideoStill /></PendingSource></NodeGate>,
    zoom: () => <NodeGate kind="video"><PanelGate id="video"><VideoOverlayView /></PanelGate></NodeGate>,
  },
];
