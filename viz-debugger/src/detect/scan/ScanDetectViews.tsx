/**
 * src/detect/scan/ScanDetectViews.tsx (261123 신설 — 스캔 탐지를 data_stream 으로 · S5 · S7)
 *
 * 새 흐름(`scan-detect`) 노드 상세에 붙는 것. 옛 `DetectViews.tsx` 는 그대로 둔다 — 창구도 모양도 다르다.
 *
 *   T-A0      준비 — 창구 주소 · 소스 · 대상 · @ 질의(원문 → 영어) · 상태
 *   T-A3      여덟 각도 한 줄 요약
 *   T-A4-n    그 각도의 대표 그림 — mark 전 빈 칸 · 수집됨(원본) · 결과 뒤 찾음(overlay · 초록) / 아님(원본 · 이유) · 받지 못함(주황)
 *   T-A5·A6   위치(방위 · 거리 · 거리 출처 · 측정 전 하한) · 근거 표 · 이유 · 대상 그림
 *   T-B1·B2   경로(회전 · 직진 · 회전 오차 보정) · 정지 거리 칸(바꾸면 다시 센다 · 261124) · 승인 대기면 「이동」 버튼
 *
 * 그림은 data_stream 창구(`/scan/frame`)에서 받는다 — 로봇 MQTT 프레임에 기대지 않으므로 어느 장치든 같다.
 * 단서 이름은 data_stream 이 영어로 주므로, 사전에 있는 이름만 옮기고 없으면 영어 그대로 둔다.
 */

import { useState } from 'react';
import { t } from '../../i18n/dict.ts';
import { getLang, useLang } from '../../shared/language.ts';
import { currentMission } from '../../data/scenario.ts';
import {
  SCAN_STOP_RANGE, calibrateScanFromActual, canForceScanDistance, forceScanDistance, issueScanApproach, retryScanQuery, scanCalibEdited,
  scanStopDistance, scanStopEdited, setScanDistanceCalib, setScanStopDistance, useScanApproach, useScanDistanceCalib, useScanStopVersion,
} from '../../physical/scanApproachRun.ts';
import { SCAN_CALIB_RANGE } from '../../physical/scanApproach.ts';
import { scanClient } from './ScanClient.ts';
import { recordFileUrl, scanImagePath } from '../../record/recordClient.ts';
import { isReplayingRecord } from '../../record/replayMode.ts';
import type { ScanImageKind } from './types.ts';
import { frameResultAt, useScanRun, type ScanAngle, type ScanRunState } from './scanStore.ts';

const ANGLE_TASK = /^T-A4-(\d+)$/;

/** 단서 이름(영어) → 사전 키. data_stream 계획 §3.1 의 런처 이름이다. 없는 것은 영어 그대로. */
const CUE_KEYS: Record<string, string> = {
  detector: 'sd.cue.detector', class: 'sd.cue.detector', semantic: 'sd.cue.semantic', 'text description': 'sd.cue.semantic',
  dict_features: 'sd.cue.dict', 'feature dictionary': 'sd.cue.dict', match: 'sd.cue.match', 'reference photo': 'sd.cue.match',
  shape: 'sd.cue.shape', colour: 'sd.cue.colour', 'clip colour': 'sd.cue.clipColour', 'clip shape': 'sd.cue.clipShape',
  saturation: 'sd.cue.saturation', hue: 'sd.cue.hue', aspect: 'sd.cue.aspect', 'ovd pair iou': 'sd.cue.ovdPair',
  ground: 'sd.cue.ground', size_veto: 'sd.cue.sizeVeto', 'size veto': 'sd.cue.sizeVeto', lookalike: 'sd.cue.lookalike',
};

function cueName(name: string): string {
  if (getLang() !== 'ko') return name;
  const key = CUE_KEYS[name.trim().toLowerCase()];
  return key === undefined ? name : t(key);
}

/** 그 각도 그림의 주소 — 지금 판은 data_stream 창구, 임무 이력에서 연 판은 그 기록 폴더(기록기가 떠 둔 것 · 261124). */
function scanImageUrl(run: ScanRunState, deg: number, kind: ScanImageKind): string {
  if (run.recorded !== null) return recordFileUrl(run.recorded.date, run.recorded.run, scanImagePath(deg, kind));
  return scanClient(run.base).frameUrl(run.scanId, deg, kind);
}

function angleImage(run: ScanRunState, angle: ScanAngle): { url: string | null; tone: string; label: string } {
  if (angle.captured === null) return { url: null, tone: 'empty', label: t('sd.angle.empty') };
  if (angle.captured === false) return { url: null, tone: 'missed', label: t('sd.angle.missed') };
  const frame = frameResultAt(run, angle.deg);
  if (frame === null) return { url: scanImageUrl(run, angle.deg, 'original'), tone: 'captured', label: t('sd.angle.captured') };
  if (frame.found) {
    // 한 각도에서만 보인 검출은 흐리게 · 「1각도」 (261124 · 요청 B). 같이 보인 각도가 있으면 그 목록을 붙인다.
    if (frame.isolated === true) {
      return { url: scanImageUrl(run, angle.deg, 'overlay'), tone: 'found scan-angle--isolated', label: `${t('sd.angle.found', { score: frame.score ?? '–' })}, ${t('sd.angle.isolated')}` };
    }
    const seen = frame.seen_at.filter((deg) => deg !== angle.deg);
    const also = seen.length > 0 ? `, ${t('sd.angle.seenAt', { degs: seen.map((deg) => `${deg}°`).join(' ') })}` : '';
    return { url: scanImageUrl(run, angle.deg, 'overlay'), tone: 'found', label: `${t('sd.angle.found', { score: frame.score ?? '–' })}${also}` };
  }
  return { url: scanImageUrl(run, angle.deg, 'original'), tone: 'not', label: frame.reason ?? t('sd.angle.notFound') };
}

const fmt = (value: number | null | undefined, digits = 1) => (value === null || value === undefined ? '–' : value.toFixed(digits));

/** 실제로 찾은 이름 — 결과의 `query_used` · `query_source` (261124 · 요청 C). 옛 창구면 안 그린다. */
function QueryUsed({ run }: { run: ScanRunState }) {
  useLang();
  const used = run.result?.query_used ?? null;
  if (used === null) return null;
  return <><dt>{t('sd.f.queryUsed')}</dt><dd><code>{used}</code>{run.result?.query_source ? `, ${run.result.query_source}` : ''}</dd></>;
}

function Prepare({ run }: { run: ScanRunState }) {
  useLang();
  return <>
    <dl className="scan-facts">
      <dt>{t('sd.f.base')}</dt><dd><code>{run.base || '–'}</code></dd>
      <dt>{t('sd.f.stream')}</dt><dd>{run.stream ?? '–'}</dd>
      <dt>{t('sd.f.targets')}</dt><dd>{run.targets.length > 0 ? run.targets.join(', ') : run.target}</dd>
      {run.queryKo !== null && <><dt>{t('sd.f.query')}</dt><dd>{run.queryKo} → {run.query ?? (run.queryNote ? t('sd.query.notSent') : '…')}</dd></>}
      {run.queryNote && <><dt>{t('sd.f.queryDropped')}</dt><dd className="scan-facts__bad">{run.queryNote}</dd></>}
      <QueryUsed run={run} />
      <dt>{t('sd.f.state')}</dt><dd>{run.serverState ?? '…'}{run.profileVersion !== null && `, profile ${run.profileVersion}`}</dd>
    </dl>
    {run.target === 'object' && run.failure?.stage === 'prepare' && run.recorded === null && <QueryRetry key={run.scanId} run={run} />}
  </>;
}

/**
 * **찾을 이름 다시 적기** (261124 — 400 `bad_query` · 요청 C). data_stream 이 이름을 못 받았으면 그 사유를 보이고 영어 이름을 받는다.
 * 적은 이름은 보내기 전에 같은 검사를 지난다(소문자 영어 · 공백 · 하이픈 · 40자 · 「or」 없음).
 */
function QueryRetry({ run }: { run: ScanRunState }) {
  useLang();
  const [text, setText] = useState(run.query ?? '');
  const [said, setSaid] = useState<string | null>(null);
  const submit = () => {
    const answer = retryScanQuery(text);
    setSaid(answer.ok ? t('sd.query.retrying') : answer.reason);
  };
  return <div className="scan-query">
    {run.failure?.code === 'bad_query' && <p className="scan-facts__bad">{t('sd.query.badQuery', { detail: run.failure.detail })}</p>}
    <label>
      <span>{t('sd.query.label', { ko: run.queryKo ?? '' })}</span>
      <input type="text" value={text} placeholder="fire extinguisher" spellCheck={false}
        onChange={(event) => { setText(event.target.value); setSaid(null); }}
        onKeyDown={(event) => { if (event.key === 'Enter') submit(); }} />
    </label>
    <button type="button" onClick={submit}>{t('sd.query.retry')}</button>
    {said !== null && <small>{said}</small>}
  </div>;
}

function Angle({ run, index }: { run: ScanRunState; index: number }) {
  useLang();
  const angle = run.angles[index];
  if (angle === undefined) return null;
  const view = angleImage(run, angle);
  return <figure className={`scan-angle scan-angle--${view.tone}`}>
    {view.url !== null ? <img src={view.url} alt={t('sd.angle.alt', { deg: angle.deg })} /> : <div className="scan-angle__blank" />}
    <figcaption>{angle.deg}°, {view.label}{angle.frameN !== null && `, #${angle.frameN}`}</figcaption>
  </figure>;
}

function Sweep({ run }: { run: ScanRunState }) {
  useLang();
  return <div className="scan-sweep">
    {run.angles.map((angle) => <Angle key={angle.index} run={run} index={angle.index} />)}
  </div>;
}

function Evidence({ run }: { run: ScanRunState }) {
  useLang();
  const result = run.result;
  if (result === null) return <p className="scan-facts__wait">{t('sd.waitResult')}</p>;
  const best = result.best;
  return <div className="scan-evidence">
    <p>{result.reason}</p>
    {best === null
      ? <p className="scan-facts__bad">{t('sd.notFound')}</p>
      : <dl className="scan-facts">
        <dt>{t('sd.f.bearing')}</dt><dd>{fmt(best.bearing_deg)}° ({t('sd.f.atAngle', { deg: best.rotation_deg })})</dd>
        <dt>{t('sd.f.distance')}</dt><dd>{fmt(best.distance_m, 2)} m, {best.distance_source ?? '–'}{!best.distance_valid && `, ${t('sd.f.distanceInvalid')}`}</dd>
        {/* 261124 — 거리를 못 믿는 사유는 따로 한 줄. 이 값으로는 전진하지 않는다(요청 A2) */}
        {!best.distance_valid && best.distance_note && <><dt>{t('sd.f.distanceNote')}</dt><dd className="scan-facts__bad">{best.distance_note}</dd></>}
        <dt>{t('sd.f.seenAt')}</dt><dd className={best.isolated ? 'scan-facts__bad' : undefined}>
          {best.isolated ? t('sd.f.isolated') : best.seen_at.length > 0 ? best.seen_at.map((deg) => `${deg}°`).join(', ') : '–'}
        </dd>
        <QueryUsed run={run} />
        {best.provisional && <><dt>{t('sd.f.threshold')}</dt><dd>{t('sd.f.provisional')}</dd></>}
        {result.score_basis !== null && <><dt>{t('sd.f.basis')}</dt><dd>{t(`sd.f.basis.${result.score_basis}`)}</dd></>}
      </dl>}
    {result.cues.length > 0 && <table className="scan-cues">
      <tbody>{result.cues.map((cue, i) => <tr key={i}><th>{cueName(cue.name)}</th><td>{fmt(cue.value, 2)}</td><td>{cue.note}</td></tr>)}</tbody>
    </table>}
    {best !== null && <img className="scan-evidence__crop" src={scanImageUrl(run, best.rotation_deg, 'crop')} alt={t('sd.cropAlt')} />}
  </div>;
}

/**
 * **정지 거리 칸** (261124 — 실물 Go1 시험). 대상 앞 몇 m 에서 설지. 결과 전에 바꿔 두면 그 값으로 세고, 결과 뒤(이동 전)에
 * 바꾸면 그 자리에서 다시 센다 — 다시 센 경로는 「이 경로로 이동」을 눌러야 나간다. 이동이 나간 뒤에는 잠근다.
 */
function StopDistanceField({ missionId, locked: lockedByRun }: { missionId: string; locked: boolean }) {
  useLang();
  useScanStopVersion();
  const approach = useScanApproach();
  // 임무 이력에서 연 판은 고칠 것이 없다 — 그 판에 쓴 값을 보여 주고 잠근다(261124).
  const replay = isReplayingRecord();
  const locked = lockedByRun || replay;
  const used = approach !== null && approach.missionId === missionId ? approach.input.stopDistanceM : null;
  const value = replay && used !== null ? used
    : scanStopDistance(missionId, (currentMission().params as Record<string, unknown>).stop_distance_max_m);
  const [text, setText] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  const apply = () => {
    if (text === null) return;
    const meters = Number(text.trim().replace(',', '.'));
    const ok = text.trim() !== '' && setScanStopDistance(missionId, meters);
    setBad(!ok);
    if (ok) setText(null);
  };
  return <div className="scan-stop">
    <label title={replay ? t('sd.stop.replay') : locked ? t('sd.stop.locked') : t('sd.stop.title')}>
      <span>{t('sd.stop.label')}</span>
      <input
        type="number" inputMode="decimal" step={0.05} min={SCAN_STOP_RANGE.min} max={SCAN_STOP_RANGE.max} disabled={locked}
        value={text ?? String(value)}
        onChange={(event) => { setText(event.target.value); setBad(false); }}
        onBlur={apply}
        onKeyDown={(event) => { if (event.key === 'Enter') apply(); }}
      /> m
      {!replay && scanStopEdited(missionId) && <small>{t('sd.stop.edited')}</small>}
    </label>
    {bad && <p className="scan-facts__bad">{t('sd.stop.bad', { min: SCAN_STOP_RANGE.min, max: SCAN_STOP_RANGE.max })}</p>}
  </div>;
}

/**
 * **거리 보정식 칸** (261202). `실제 = a × 잰 거리 + b` 의 a · b 를 고치거나, 이 판의 실측 거리를 넣어 a 를 맞춘다.
 * 바꾸면 이동 전 경로를 다시 세고, 다시 센 경로는 「이 경로로 이동」을 눌러야 나간다. 값은 새로고침해도 남는다.
 */
function DistanceCalibField({ locked: lockedByRun }: { locked: boolean }) {
  useLang();
  const calib = useScanDistanceCalib();
  const approach = useScanApproach();
  const replay = isReplayingRecord();
  const locked = lockedByRun || replay;
  const shown = replay && approach?.input.calib !== undefined ? approach.input.calib : calib;
  const measured = approach?.input.best?.distance_m ?? null;
  const [a, setA] = useState<string | null>(null);
  const [b, setB] = useState<string | null>(null);
  const [actual, setActual] = useState('');
  const [bad, setBad] = useState<string | null>(null);
  const num = (text: string) => Number(text.trim().replace(',', '.'));
  const applyAB = () => {
    if (a === null && b === null) return;
    const ok = setScanDistanceCalib({ scale: a === null ? calib.scale : num(a), offsetM: b === null ? calib.offsetM : num(b) });
    setBad(ok ? null : t('sd.calib.bad', {
      amin: SCAN_CALIB_RANGE.scale.min, amax: SCAN_CALIB_RANGE.scale.max, bmin: SCAN_CALIB_RANGE.offsetM.min, bmax: SCAN_CALIB_RANGE.offsetM.max,
    }));
    if (ok) { setA(null); setB(null); }
  };
  const applyActual = () => {
    const ok = actual.trim() !== '' && calibrateScanFromActual(num(actual) / 100);
    setBad(ok ? null : t('sd.calib.badActual'));
    if (ok) setActual('');
  };
  const field = (value: string | null, fallback: number, set: (v: string) => void, step: number) => <input
    type="number" inputMode="decimal" step={step} disabled={locked} value={value ?? String(fallback)}
    onChange={(event) => { set(event.target.value); setBad(null); }} onBlur={applyAB}
    onKeyDown={(event) => { if (event.key === 'Enter') applyAB(); }}
  />;
  return <div className="scan-stop">
    <label title={replay ? t('sd.calib.replay') : locked ? t('sd.stop.locked') : t('sd.calib.title')}>
      <span>{t('sd.calib.label')}</span>
      {t('sd.calib.formulaA')} {field(a, shown.scale, setA, 0.01)} {t('sd.calib.formulaB')} {field(b, shown.offsetM, setB, 0.05)} m
      {!replay && scanCalibEdited() && <small>{t('sd.stop.edited')}</small>}
    </label>
    {!locked && measured !== null && <label title={t('sd.calib.actualTitle', { m: measured.toFixed(2) })}>
      <span>{t('sd.calib.actualLabel')}</span>
      <input type="number" inputMode="decimal" step={1} min={1} value={actual} placeholder="135"
        onChange={(event) => { setActual(event.target.value); setBad(null); }}
        onKeyDown={(event) => { if (event.key === 'Enter') applyActual(); }} /> cm
      <button type="button" onClick={applyActual}>{t('sd.calib.actualApply', { m: measured.toFixed(2) })}</button>
    </label>}
    {bad !== null && <p className="scan-facts__bad">{bad}</p>}
  </div>;
}

function Approach({ missionId }: { missionId: string }) {
  useLang();
  const approach = useScanApproach();
  const run = useScanRun();
  const field = <>
    <StopDistanceField missionId={missionId} locked={approach?.issued === true} />
    <DistanceCalibField locked={approach?.issued === true} />
  </>;
  if (approach === null) return <div>{field}<p className="scan-facts__wait">{t('sd.waitPlan')}</p></div>;
  const { plan } = approach;
  // 261202 — 거리를 못 믿어 섰으면 사람이 그 판정을 넘길 수 있다. 누르면 계획이 서고, 「이 경로로 이동」을 또 눌러야 나간다.
  if (!plan.ok) return <div>{field}<p className="scan-facts__bad">{t(plan.reason.key, plan.reason.vars)}</p>
    {canForceScanDistance(approach) && <button type="button" className="scan-approve" title={t('sd.forceDistance.title')}
      onClick={() => { forceScanDistance(); }}>{t('sd.forceDistance')}</button>}
  </div>;
  return <div>
    {field}
    <dl className="scan-facts">
      <dt>{t('sd.f.turn')}</dt><dd>{fmt(plan.turnDeg)}° ({t('sd.f.bearing')} {fmt(plan.bearingDeg)}° − {t('sd.f.drift')} {plan.driftDeg === null ? t('sd.f.noDrift') : `${fmt(plan.driftDeg)}°`})</dd>
      <dt>{t('sd.f.forward')}</dt><dd>{fmt(plan.issuedForwardM, 2)} m{plan.issuedForwardM !== plan.plannedForwardM && ` (${t('sd.f.planned')} ${fmt(plan.plannedForwardM, 2)} m)`}, vx {plan.forwardVx}</dd>
    </dl>
    {plan.notes.length > 0 && <ul>{plan.notes.map((note, i) => <li key={i}>{t(note.key, note.vars)}</li>)}</ul>}
    {/* 261124 — 한 각도에서만 보인 검출이면 그 각도의 상자 그림 · 잘라낸 그림을 보이고, 사람이 보고 눌러야 간다(요청 B) */}
    {plan.confirm === 'isolated' && run !== null && approach.input.best !== null && <div className="scan-confirm">
      <p className="scan-facts__bad">{t('sd.confirm.isolated', { deg: approach.input.best.rotation_deg })}</p>
      <img src={scanImageUrl(run, approach.input.best.rotation_deg, 'overlay')} alt={t('sd.angle.alt', { deg: approach.input.best.rotation_deg })} />
      <img src={scanImageUrl(run, approach.input.best.rotation_deg, 'crop')} alt={t('sd.cropAlt')} />
    </div>}
    {approach.waitingApproval && !approach.issued && <button type="button" className="scan-approve" onClick={() => { void issueScanApproach(); }}>
      {plan.confirm === 'isolated' ? t('sd.approveIsolated') : t('sd.approve')}
    </button>}
    {approach.issued && <p>{t('sd.issued')}</p>}
  </div>;
}

export function ScanDetectFacts({ taskId }: { taskId: string }) {
  useLang();
  const run = useScanRun();
  if (run === null) {
    // 판 전에도 정지 거리는 미리 바꿔 둘 수 있다 — 그 값으로 센다.
    if (taskId === 'T-B1' || taskId === 'T-B2') {
      return <section className="scan-detect">
        <h4>{t('sd.title')}</h4>
        <StopDistanceField missionId={currentMission().missionId} locked={false} />
        <p className="scan-facts__wait">{t('sd.notStarted')}</p>
      </section>;
    }
    return <p className="scan-facts__wait">{t('sd.notStarted')}</p>;
  }
  const failure = run.failure === null ? null : <p className="scan-facts__bad">{t('sd.failed', { stage: run.failure.stage, code: run.failure.code, detail: run.failure.detail })}</p>;
  const angle = ANGLE_TASK.exec(taskId);
  let body = null;
  if (taskId === 'T-A0') body = <Prepare run={run} />;
  else if (taskId === 'T-A3') body = <Sweep run={run} />;
  else if (angle !== null) body = <Angle run={run} index={Number(angle[1])} />;
  else if (taskId === 'T-A5' || taskId === 'T-A6') body = <Evidence run={run} />;
  else if (taskId === 'T-B1' || taskId === 'T-B2') body = <Approach missionId={run.missionId} />;
  if (body === null && failure === null) return null;
  return <section className="scan-detect">
    <h4>{t('sd.title')}</h4>
    {failure}
    {body}
  </section>;
}

// ── 팔레트 뷰 노드 (`detect-cam` · `detect-reason` — 새 흐름 편에서) ──────────────────

/** 크게 볼 각도: 고른 것 > 결과의 best > 마지막으로 수집한 각도. */
function focusAngle(run: ScanRunState, picked: number | null): ScanAngle | null {
  if (picked !== null && run.angles[picked] !== undefined) return run.angles[picked];
  const best = run.result?.best ?? null;
  if (best !== null) return run.angles.find((angle) => angle.deg === best.rotation_deg) ?? null;
  const seen = run.angles.filter((angle) => angle.captured !== null);
  return seen.length > 0 ? seen[seen.length - 1] : null;
}

/** 탐지 영상 노드 — 지금 보는(또는 찾은) 각도를 크게, 아래에 여덟 각도. 각도를 누르면 그 각도를 크게, 한 번 더 누르면 원래대로. */
export function ScanSweepNode({ zoom = false }: { zoom?: boolean }) {
  useLang();
  const run = useScanRun();
  const [picked, setPicked] = useState<number | null>(null);
  if (run === null) return <p className="scan-facts__wait">{t('sd.notStarted')}</p>;
  const focus = focusAngle(run, picked);
  return <div className={`scan-node${zoom ? ' scan-node--zoom' : ''}`}>
    {focus === null ? <p className="scan-facts__wait">{t('sd.angle.empty')}</p> : <Angle run={run} index={focus.index} />}
    <div className="scan-strip">
      {run.angles.map((angle) => {
        const view = angleImage(run, angle);
        return <button key={angle.index} type="button" className={`scan-strip__cell scan-angle--${view.tone}${focus?.index === angle.index ? ' is-focus' : ''}`}
          title={`${angle.deg}°, ${view.label}`} onClick={() => setPicked(picked === angle.index ? null : angle.index)}>
          {view.url !== null ? <img src={view.url} alt={t('sd.angle.alt', { deg: angle.deg })} /> : <span>{angle.deg}°</span>}
        </button>;
      })}
    </div>
    {run.failure !== null && <p className="scan-facts__bad">{t('sd.failed', { stage: run.failure.stage, code: run.failure.code, detail: run.failure.detail })}</p>}
  </div>;
}

/** 판단 근거 노드 — 위치 · 단서 표 · 대상 그림. */
export function ScanReasonNode({ zoom = false }: { zoom?: boolean }) {
  useLang();
  const run = useScanRun();
  if (run === null) return <p className="scan-facts__wait">{t('sd.notStarted')}</p>;
  return <div className={`scan-node${zoom ? ' scan-node--zoom' : ''}`}>
    {run.failure !== null && <p className="scan-facts__bad">{t('sd.failed', { stage: run.failure.stage, code: run.failure.code, detail: run.failure.detail })}</p>}
    <Evidence run={run} />
  </div>;
}
