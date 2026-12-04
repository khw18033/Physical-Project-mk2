/**
 * src/blindspot/BlindSpotViews.tsx (261203 신설 — 사각지대 탐지 화면)
 *
 *   TwinMapNode      팔레트 뷰 노드 `twin-map` — 디지털 트윈 요약 미니맵(계획서 §6-1). 임무 내내 떠 있다
 *   BlindSpotFacts   노드 상세(T-D0 ~ T-D13) — 사유 · 수치를 사람 말로, 몇 노드에는 미니맵과 버튼
 *                    T-D12(감시)는 가 본 사각지대 목록 · 다음 재탐색까지 남은 시간 · 「순찰 끝내기」
 *
 * 실행기 모듈(`physical/blindLink.ts`)을 끌어오지 않는다 — 사람이 누르는 것은 `blindStore.ts` 에 적고 실행기가 읽는다.
 * 화면 글자에는 가운뎃점과 줄표를 쓰지 않는다(11-30 문구 규칙 · 계획서 §6-2).
 */

import { useEffect, useMemo, useState } from 'react';
import { ko, t } from '../i18n/dict.ts';
import { useLang } from '../shared/language.ts';
import { chooseBlind, setManualStart, setSoftOccupied, useBlindRun, useBlindTasks, useManualStart, useSoftOccupied } from './blindStore.ts';
import { holdTwin, setTwinZone, useTwin } from './twinStore.ts';
import { twinSummary, type Say } from './twinSummary.ts';
import { TwinMiniMap } from './TwinMiniMap.tsx';

const say = (s: Say) => t(s.key, s.vars);

/** 요약 미니맵 하나 — 보는 동안 트윈을 붙잡는다. */
function LiveMiniMap({ width, height, legend = true, pick = false }: { width: number; height: number; legend?: boolean; pick?: boolean }) {
  useLang();
  useEffect(() => holdTwin(), []);
  const twin = useTwin();
  const run = useBlindRun();
  const summary = useMemo(() => twinSummary(twin.latest, run, { error: twin.error, source: run?.source ?? null }), [twin, run]);
  return <>
    <TwinMiniMap summary={summary} width={width} height={height} legend={legend} pick={pick ? setManualStart : undefined} />
    <p className="twin-mini__ages">
      {t('bs.mm.ages', {
        coverage: summary.ages.coverage ?? '-', robot: summary.ages.robot ?? '-', people: summary.ages.people ?? '-',
      })}
    </p>
    {summary.warnings.map((w, k) => <p key={k} className="twin-mini__warn">{say(w)}</p>)}
  </>;
}

/** 「지도 장애물 덜 믿기」 스위치 — 다음 경로 계산부터 쓴다. */
function SoftMapToggle() {
  useLang();
  const on = useSoftOccupied();
  return <label className="blind-soft" title={t('bs.soft.hint')}>
    <input type="checkbox" checked={on} onChange={(event) => setSoftOccupied(event.target.checked)} />
    {' '}{t('bs.soft.label')}
    <small>{t('bs.soft.hint')}</small>
  </label>;
}

/** 팔레트 뷰 노드 `twin-map`. 접힘은 작게, 확대는 크게 + 구역 바꾸기. */
export function TwinMapNode({ zoom = false }: { zoom?: boolean }) {
  useLang();
  const twin = useTwin();
  const [zone, setZone] = useState(twin.zone);
  return <div className={`twin-map${zoom ? ' twin-map--zoom' : ''}`}>
    <LiveMiniMap width={zoom ? 760 : 300} height={zoom ? 680 : 300} legend={zoom} />
    {zoom && <form className="twin-map__zone" onSubmit={(event) => { event.preventDefault(); setTwinZone(zone.trim()); }}>
      <label>{t('bs.mm.zone')} <input value={zone} onChange={(event) => setZone(event.target.value)} size={10} /></label>
      <button type="submit">{t('bs.mm.zoneApply')}</button>
      <small>{t('bs.mm.zoneHint', { redis: twin.redis ?? '-' })}</small>
    </form>}
    {zoom && <SoftMapToggle />}
  </div>;
}

// ── 노드 상세 ────────────────────────────────────────────────────────────────

/** 값 하나를 사람 말로. `bs.` 로 시작하는 글자는 사전 키다. */
function valueText(value: unknown): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'boolean') return value ? t('bs.f.yes') : t('bs.f.no');
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    if (value.startsWith('bs.')) return t(value);
    // 실행기가 남긴 짧은 값(front · person · twin · unseen …)은 사람 말로.
    return ko[`bs.v.${value}`] !== undefined ? t(`bs.v.${value}`) : value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '-';
    if (value.every((v) => typeof v === 'number')) return `(${value.join(', ')})`;
    return value.map((v) => valueText(v)).join(', ');
  }
  return JSON.stringify(value);
}

/** 노드 상세에 미니맵을 넣는 노드. */
const MAP_TASKS = new Set(['T-D1', 'T-D2', 'T-D3', 'T-D4', 'T-D5', 'T-D7', 'T-D8', 'T-D12']);
/** 「지도 장애물 덜 믿기」 스위치를 보이는 노드 — 경로를 세우는 자리. */
const SOFT_TASKS = new Set(['T-D2', 'T-D3', 'T-D4', 'T-D7']);

/** 감시 노드 — 가 본 사각지대와 다음 재탐색. 끝없는 임무라 여기서 사람이 끝낸다. */
function WatchPanel() {
  useLang();
  const run = useBlindRun();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  if (run === null) return null;
  const watching = run.phase === 'watch';
  return <div className="blind-facts__watch">
    <p className="scan-facts__wait">{t('bs.watch.cycle', { n: run.cycle })}{watching ? ` ${run.nextDueS === null ? t('bs.watch.nothing') : t('bs.watch.next', { s: run.nextDueS })}` : ''}</p>
    {run.visits.length > 0 && <>
      <h5>{t('bs.watch.visits')}</h5>
      <ul>{run.visits.map((v) => {
        const ago = Math.max(0, Math.round((now - v.atMs) / 1000));
        return <li key={`${v.id}-${v.atMs}`}>{v.ok ? t('bs.watch.visit', { id: v.id, ago, filled: v.filled ?? '-' }) : t('bs.watch.visitFail', { id: v.id, ago })}</li>;
      })}</ul>
    </>}
    {watching && <div className="blind-facts__ask"><button type="button" onClick={() => chooseBlind('finish')}>{t('bs.watch.finish')}</button></div>}
  </div>;
}

export function BlindSpotFacts({ taskId }: { taskId: string }) {
  useLang();
  const run = useBlindRun();
  const tasks = useBlindTasks();
  const manual = useManualStart();
  if (!taskId.startsWith('T-D')) return null;
  const note = tasks[taskId] ?? null;
  const rows = note === null ? [] : Object.entries(note.payload).filter(([key]) => key !== 'reason' && key !== 'mission');
  const reason = note?.payload.reason;
  const asking = taskId === 'T-D7' && run?.phase === 'ask' && run.ask !== null;
  const picking = taskId === 'T-D1' && run?.phase === 'pose';
  return <section className="scan-detect blind-facts">
    <h4>{t('bs.facts.title')}</h4>
    {run === null && <p className="scan-facts__wait">{t('bs.facts.notStarted')}</p>}
    {note !== null && note.attempt > 1 && <p className="scan-facts__wait">{t('bs.facts.attempt', { n: note.attempt })}</p>}
    {typeof reason === 'string' && <p className={note?.status === 'failed' ? 'scan-facts__bad' : 'scan-facts__wait'}>{valueText(reason)}</p>}
    {rows.length > 0 && <dl className="scan-facts">
      {rows.map(([key, value]) => <div key={key} style={{ display: 'contents' }}><dt>{t(`bs.f.${key}`)}</dt><dd>{valueText(value)}</dd></div>)}
    </dl>}
    {run?.note && (taskId === 'T-D5' || taskId === 'T-D6' || taskId === 'T-D7' || taskId === 'T-D8') && <p className="scan-facts__wait">{say(run.note)}</p>}
    {asking && run?.ask && <div className="blind-facts__ask">
      <p className="scan-facts__bad">{say(run.ask)}</p>
      <button type="button" onClick={() => chooseBlind('retry')}>{t('bs.ask.retry')}</button>
      <button type="button" onClick={() => chooseBlind('next')}>{t('bs.ask.next')}</button>
      <button type="button" onClick={() => chooseBlind('abort')}>{t('bs.ask.abort')}</button>
    </div>}
    {taskId === 'T-D12' && <WatchPanel />}
    {SOFT_TASKS.has(taskId) && <SoftMapToggle />}
    {picking && <p className="scan-facts__bad">{t('bs.facts.pickStart', { source: run?.source ?? '-' })}{manual === null ? '' : ` ${t('bs.facts.picked', { x: manual.x.toFixed(2), y: manual.y.toFixed(2), deg: manual.yawDeg })}`}</p>}
    {(MAP_TASKS.has(taskId) || picking) && <LiveMiniMap width={420} height={380} pick={picking} />}
  </section>;
}
