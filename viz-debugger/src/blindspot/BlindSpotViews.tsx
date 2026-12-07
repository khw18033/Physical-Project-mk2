/**
 * src/blindspot/BlindSpotViews.tsx (261203 신설 — 사각지대 탐지 화면)
 *
 *   TwinMapNode      팔레트 뷰 노드 `twin-map` — 디지털 트윈 요약 미니맵(계획서 §6-1). 임무 내내 떠 있다
 *   BlindSpotFacts   노드 상세(T-D0 ~ T-D13) — 사유 · 수치를 사람 말로, 몇 노드에는 미니맵과 버튼
 *                    T-D12(감시)는 가 본 사각지대 목록 · 다음 재탐색까지 남은 시간 · 「순찰 끝내기」
 *
 *   ReplayBar        임무 이력 다시보기(261204) — 시간 막대 · 재생. 그 시각의 지도 · 로봇 위치 · 지나온 길을 그린다(`blindTrack.ts`)
 *   BackdropTools    실물 바탕(261207) — 켜기 · 진하기 · 판단 칸 · 어긋난 칸 표시 (`twinBackdrop.ts`). 시안 `사각지대탐지_시안_261207`
 *   MapConfirmPanel  맵 확정 · 거절(261207) — 러너의 확정 제안을 보이고 명령을 보낸다. 결과는 러너가 맵을 저장할 때 온다
 *
 * 다시보기 중에는 노드 상세도 막대 시각까지의 기록 열로 채우고, 사람이 누르는 버튼(막힘 선택 · 순찰 끝내기 · 스위치 · 시작 찍기)은 감춘다.
 *
 * 실행기 모듈(`physical/blindLink.ts`)을 끌어오지 않는다 — 사람이 누르는 것은 `blindStore.ts` 에 적고 실행기가 읽는다.
 * 화면 글자에는 가운뎃점과 줄표를 쓰지 않는다(11-30 문구 규칙 · 계획서 §6-2).
 */

import { useEffect, useMemo, useState } from 'react';
import { ko, t } from '../i18n/dict.ts';
import { useLang } from '../shared/language.ts';
import { traceEvents } from '../data/trace.ts';
import {
  chooseBlind, setAvoidMovers, setManualStart, setSoftOccupied, useAvoidMovers, useBlindRun, useBlindTasks, useManualStart, useSoftOccupied,
  type BlindRun, type BlindTaskNote,
} from './blindStore.ts';
import { runAt, setBlindReplayCursor, twinAt, useBlindReplay, useReplayingRecord, type BlindReplay } from './blindTrack.ts';
import { holdTwin, setTwinZone, useTwin } from './twinStore.ts';
import { twinSummary, type Say } from './twinSummary.ts';
import { TwinMiniMap, type MiniBackdrop } from './TwinMiniMap.tsx';
import {
  backdropImageUrl, holdBackdrop, rememberedBy, sendMapCmd, setBackdropSettings, useBackdrop, useBackdropSettings, useMapCmdSent,
  type Backdrop,
} from './twinBackdrop.ts';
import { backdropAt } from './blindTrack.ts';

const say = (s: Say) => t(s.key, s.vars);

/** 판 시작부터 초 → `m:ss` · `h:mm:ss`. */
export function clockText(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

const SPEEDS = [1, 5, 20, 60] as const;
const PLAY_TICK_MS = 200;

/** 다시보기 시간 막대 — 막대 시각은 모든 지도 · 노드 상세가 함께 쓴다. */
function ReplayBar({ replay }: { replay: BlindReplay }) {
  useLang();
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<number>(SPEEDS[1]);
  useEffect(() => {
    if (!playing) return undefined;
    const id = setInterval(() => {
      const now = replay.cursorSec;
      if (now >= replay.endSec) { setPlaying(false); return; }
      setBlindReplayCursor(now + (speed * PLAY_TICK_MS) / 1000);
    }, PLAY_TICK_MS);
    return () => clearInterval(id);
  }, [playing, speed, replay]);
  return <div className="blind-replay">
    <button type="button" onClick={() => {
      if (!playing && replay.cursorSec >= replay.endSec) setBlindReplayCursor(0);
      setPlaying(!playing);
    }}>{playing ? t('bs.rp.pause') : t('bs.rp.play')}</button>
    <input type="range" min={0} max={replay.endSec} step={1} value={replay.cursorSec} aria-label={t('bs.rp.seek')}
      onChange={(event) => { setPlaying(false); setBlindReplayCursor(Number(event.target.value)); }} />
    <span className="blind-replay__at">{t('bs.rp.at', { now: clockText(replay.cursorSec), end: clockText(replay.endSec) })}</span>
    <label>{t('bs.rp.speed')} <select value={speed} onChange={(event) => setSpeed(Number(event.target.value))}>
      {SPEEDS.map((v) => <option key={v} value={v}>{t('bs.rp.x', { n: v })}</option>)}
    </select></label>
  </div>;
}

/** 요약 미니맵 하나. 실시간이면 보는 동안 트윈을 붙잡고, 다시보기면 기록의 그 시각을 그린다. */
function LiveMiniMap({ width, height, legend = true, pick = false }: { width: number; height: number; legend?: boolean; pick?: boolean }) {
  useLang();
  const replaying = useReplayingRecord();
  const replay = useBlindReplay();
  if (replay !== null) return <RecordedMiniMap replay={replay} width={width} height={height} legend={legend} />;
  if (replaying) return <p className="scan-facts__wait">{t('bs.rp.none')}</p>;
  return <RealtimeMiniMap width={width} height={height} legend={legend} pick={pick} />;
}

function RecordedMiniMap({ replay, width, height, legend }: { replay: BlindReplay; width: number; height: number; legend: boolean }) {
  useLang();
  // 막대는 1초 단위로 그린다 — 재생 중 0.2초마다 격자를 다시 풀지 않게.
  const sec = Math.floor(replay.cursorSec);
  const settings = useBackdropSettings();
  const bd = useMemo(() => (settings.show ? backdropAt(replay.track, sec) : null), [replay.track, sec, settings.show]);
  const summary = useMemo(() => {
    const run = runAt(replay.track, sec);
    return twinSummary(twinAt(replay.track, sec), run, { source: run?.source ?? null, backdrop: bd });
  }, [replay.track, sec, bd]);
  return <>
    <ReplayBar replay={replay} />
    <TwinMiniMap summary={summary} width={width} height={height} legend={legend} {...backdropProps(bd, settings)} />
    <p className="twin-mini__ages">{t('bs.rp.hint')}</p>
  </>;
}

/** 바탕 → 미니맵 인자. 그림을 못 만들면(검사) 바탕 없이. */
function backdropProps(bd: Backdrop | null, settings: { opacity: number; cells: boolean; ghost: boolean }): { backdrop: MiniBackdrop | null; backdropOpacity: number; cells: boolean; low: boolean } {
  const url = bd === null ? null : backdropImageUrl(bd);
  return {
    backdrop: bd === null || url === null ? null : { url, x0: bd.x0, y0: bd.y0, nx: bd.nx, ny: bd.ny, cell: bd.cell },
    backdropOpacity: settings.opacity, cells: settings.cells, low: settings.ghost,
  };
}

function RealtimeMiniMap({ width, height, legend, pick }: { width: number; height: number; legend: boolean; pick: boolean }) {
  useLang();
  const settings = useBackdropSettings();
  useEffect(() => (settings.show ? holdBackdrop() : holdTwin()), [settings.show]);
  const twin = useTwin();
  const run = useBlindRun();
  const got = useBackdrop();
  const bd = settings.show ? got.backdrop : null;
  const summary = useMemo(() => twinSummary(twin.latest, run, { error: twin.error, source: run?.source ?? null, backdrop: bd }), [twin, run, bd]);
  const props = useMemo(() => backdropProps(bd, settings), [bd, settings]);
  return <>
    <TwinMiniMap summary={summary} width={width} height={height} legend={legend} pick={pick ? setManualStart : undefined} {...props} />
    <p className="twin-mini__ages">
      {settings.show && (bd !== null
        ? `${t('bs.bd.age', { sec: bd.ageMs === null ? '-' : Math.round(bd.ageMs / 1000), points: bd.points.toLocaleString(), cm: Math.round(bd.cell * 100) })} `
        : `${got.error !== null ? t('bs.bd.err', { why: got.error === 'shape' ? t('bs.twin.shape') : got.error }) : got.none ? t('bs.bd.none') : t('bs.bd.wait')} `)}
      {t('bs.mm.ages', {
        coverage: summary.ages.coverage ?? '-', robot: summary.ages.robot ?? '-', people: summary.ages.people ?? '-',
      })}
    </p>
    {summary.warnings.map((w, k) => <p key={k} className="twin-mini__warn">{say(w)}</p>)}
    {settings.show && settings.cells && settings.ghost && summary.lowCells.length > 0 && <p className="twin-mini__warn twin-mini__low">{t('bs.bd.lowWarn', { n: summary.lowCells.length })}</p>}
  </>;
}

/** 실물 바탕 조작줄 (확대 화면). */
function BackdropTools() {
  useLang();
  const s = useBackdropSettings();
  return <div className="twin-map__tools">
    <label><input type="checkbox" checked={s.show} onChange={(e) => setBackdropSettings({ show: e.target.checked })} /> {t('bs.bd.show')}</label>
    <label className={s.show ? undefined : 'twin-map__off'}>{t('bs.bd.opacity')} <input type="range" min={0.2} max={1} step={0.05} value={s.opacity} disabled={!s.show}
      onChange={(e) => setBackdropSettings({ opacity: Number(e.target.value) })} /> {Math.round(s.opacity * 100)}%</label>
    <label><input type="checkbox" checked={s.cells} onChange={(e) => setBackdropSettings({ cells: e.target.checked })} /> {t('bs.bd.cells')}</label>
    <label className={s.show && s.cells ? undefined : 'twin-map__off'} title={t('bs.bd.lowHint')}><input type="checkbox" checked={s.ghost} disabled={!s.show || !s.cells}
      onChange={(e) => setBackdropSettings({ ghost: e.target.checked })} /> {t('bs.bd.low')}</label>
  </div>;
}

/** Redis 항목 id 비교 — 같은 Redis 시계라 보낸 명령과 결과를 견준다. */
function idAfter(a: string, b: string): boolean {
  const [am, as] = a.split('-').map((v) => BigInt(v));
  const [bm, bs] = b.split('-').map((v) => BigInt(v));
  return am === bm ? as > bs : am > bm;
}

const CONFIRM_ARM_MS = 5000;
const CMD_SLOW_S = 180;

/** 맵 확정 · 거절 (확대 화면). 러너는 맵을 저장할 때(기본 120 초) 명령을 읽는다. */
function MapConfirmPanel() {
  useLang();
  const twin = useTwin();
  const sent = useMapCmdSent();
  const [by, setBy] = useState(() => rememberedBy());
  const [note, setNote] = useState('');
  const [armed, setArmed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  useEffect(() => { if (!armed) return undefined; const id = setTimeout(() => setArmed(false), CONFIRM_ARM_MS); return () => clearTimeout(id); }, [armed]);
  const latest = twin.latest;
  const mapId = latest?.map?.msg.map_id ?? null;
  const proposal = latest?.proposal ?? null;
  const result = latest?.confirmed ?? null;
  // 제안은 지금 지도의 것이고, 그 뒤 확정 · 거절 결과가 없을 때만 「열린 제안」이다.
  const open = proposal !== null && (mapId === null || proposal.msg.map_id === mapId) && (result === null || idAfter(proposal.id, result.id)) ? proposal : null;
  const answered = sent !== null && sent.id !== null && result !== null && idAfter(result.id, sent.id) ? result : null;
  const waitS = sent === null ? 0 : Math.max(0, Math.round((now - sent.sentAtMs) / 1000));
  const resultText = (r: NonNullable<typeof result>) => (!r.msg.ok
    ? t('bs.mc.failed', { why: r.msg.error ?? '-' })
    : r.msg.cmd === 'confirm' ? t('bs.mc.confirmed', { version: r.msg.version ?? '-', by: r.msg.by ?? '-' }) : t('bs.mc.rejected', { by: r.msg.by ?? '-' }));
  const send = (cmd: 'confirm' | 'reject') => {
    const name = by.trim();
    if (name === '') return;
    void sendMapCmd({
      cmd, map_id: (open?.msg.map_id ?? mapId), by: name, note: note.trim(),
      ...(cmd === 'confirm' && open !== null && open.msg.work_saved_at_ms !== null ? { expect_work_saved_at_ms: open.msg.work_saved_at_ms } : {}),
    });
    setArmed(false);
  };
  const busy = sent !== null && (sent.sending || (sent.id !== null && answered === null && waitS < CMD_SLOW_S * 2));
  const pct = (v: number | null) => (v === null ? '-' : Math.round(v * 100));
  const m2 = (v: number | null) => (v === null ? '-' : v.toFixed(1));
  return <section className="twin-map__confirm">
    <h5>{t('bs.mc.title')} <small>{t('bs.mc.map', { id: mapId ?? '-' })}</small></h5>
    {open !== null ? <div className="twin-map__proposal">
      <p><b>{t('bs.mc.proposal', { score: pct(open.msg.score), sec: open.ageMs === null ? '-' : Math.round(open.ageMs / 1000) })}</b></p>
      {open.msg.plateau && <p className="scan-facts__bad">{t('bs.mc.plateau')}</p>}
      {open.msg.reason.length > 0 && <p>{t('bs.mc.reason', { text: open.msg.reason.join(', ') })}</p>}
      {open.msg.diff !== null && <p>{t('bs.mc.diff', {
        against: open.msg.diff.against ?? t('bs.mc.none'), known: m2(open.msg.diff.unknown_to_known_m2), occ: m2(open.msg.diff.free_to_occ_m2), free: m2(open.msg.diff.occ_to_free_m2),
      })}</p>}
    </div> : <p className="scan-facts__wait">{t('bs.mc.noProposal')}</p>}
    <div className="twin-map__confirm-form">
      <label>{t('bs.mc.by')} <input value={by} onChange={(e) => setBy(e.target.value)} size={10} maxLength={40} /></label>
      <label>{t('bs.mc.note')} <input value={note} onChange={(e) => setNote(e.target.value)} size={22} maxLength={300} /></label>
      <button type="button" disabled={by.trim() === '' || busy || mapId === null} onClick={() => (armed ? send('confirm') : setArmed(true))}>
        {armed ? t('bs.mc.confirmAgain') : open !== null ? t('bs.mc.confirm') : t('bs.mc.confirmNow')}
      </button>
      {open !== null && <button type="button" disabled={by.trim() === '' || busy} onClick={() => send('reject')}>{t('bs.mc.reject')}</button>}
    </div>
    {by.trim() === '' && <p className="scan-facts__wait">{t('bs.mc.needBy')}</p>}
    {sent !== null && <p className={sent.error !== null || answered?.msg.ok === false ? 'scan-facts__bad' : 'scan-facts__wait'}>
      {sent.sending ? t('bs.mc.sending')
        : sent.error !== null ? t('bs.mc.sendFail', { why: sent.error === 'noRedis' ? t('bs.twin.noRedis') : sent.error })
        : answered !== null ? resultText(answered)
        : waitS >= CMD_SLOW_S ? t('bs.mc.slow', { sec: waitS })
        : t('bs.mc.waiting', { sec: waitS })}
    </p>}
    {sent === null && result !== null && <p className="scan-facts__wait">{t('bs.mc.last', { text: resultText(result) })}</p>}
    <small>{t('bs.mc.hint')}</small>
  </section>;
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

/** 「이동 장애물 미리 피하기」 스위치(261207) — 다음 경로 계산부터 쓴다. */
function AvoidMoversToggle() {
  useLang();
  const on = useAvoidMovers();
  return <label className="blind-soft" title={t('bs.avoid.hint')}>
    <input type="checkbox" checked={on} onChange={(event) => setAvoidMovers(event.target.checked)} />
    {' '}{t('bs.avoid.label')}
    <small>{t('bs.avoid.hint')}</small>
  </label>;
}

/** 팔레트 뷰 노드 `twin-map`. 접힘은 작게, 확대는 크게 + 구역 바꾸기. */
export function TwinMapNode({ zoom = false }: { zoom?: boolean }) {
  useLang();
  const twin = useTwin();
  const replaying = useReplayingRecord();
  const [zone, setZone] = useState(twin.zone);
  return <div className={`twin-map${zoom ? ' twin-map--zoom' : ''}`}>
    {zoom && <BackdropTools />}
    <LiveMiniMap width={zoom ? 760 : 300} height={zoom ? 680 : 300} legend={zoom} />
    {zoom && !replaying && <form className="twin-map__zone" onSubmit={(event) => { event.preventDefault(); setTwinZone(zone.trim()); }}>
      <label>{t('bs.mm.zone')} <input value={zone} onChange={(event) => setZone(event.target.value)} size={10} /></label>
      <button type="submit">{t('bs.mm.zoneApply')}</button>
      <small>{t('bs.mm.zoneHint', { redis: twin.redis ?? '-' })}</small>
    </form>}
    {zoom && !replaying && <SoftMapToggle />}
    {zoom && !replaying && <AvoidMoversToggle />}
    {zoom && !replaying && <MapConfirmPanel />}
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
  // 문구 키와 값 — 실행기가 언어 없이 남긴 줄(예: 각도마다 머문 시간과 채움). 값이 `bs.` 키면 그것도 옮긴다.
  if (typeof value === 'object' && !Array.isArray(value) && typeof (value as { key?: unknown }).key === 'string') {
    const { key, vars } = value as { key: string; vars?: Record<string, unknown> };
    const said: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(vars ?? {})) said[k] = typeof v === 'string' && v.startsWith('bs.') ? t(v) : typeof v === 'number' ? v : String(v);
    return t(key, said);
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
function WatchPanel({ run, replaying }: { run: BlindRun | null; replaying: boolean }) {
  useLang();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  if (run === null) return null;
  const watching = run.phase === 'watch';
  return <div className="blind-facts__watch">
    <p className="scan-facts__wait">{t('bs.watch.cycle', { n: run.cycle })}{watching && !replaying ? ` ${run.nextDueS === null ? t('bs.watch.nothing') : t('bs.watch.next', { s: run.nextDueS })}` : ''}</p>
    {run.visits.length > 0 && <>
      <h5>{t('bs.watch.visits')}</h5>
      <ul>{run.visits.map((v) => {
        const ago = Math.max(0, Math.round((now - v.atMs) / 1000));
        return <li key={`${v.id}-${v.atMs}`}>{v.ok ? t('bs.watch.visit', { id: v.id, ago, filled: v.filled ?? '-' }) : t('bs.watch.visitFail', { id: v.id, ago })}</li>;
      })}</ul>
    </>}
    {watching && !replaying && <div className="blind-facts__ask"><button type="button" onClick={() => chooseBlind('finish')}>{t('bs.watch.finish')}</button></div>}
  </div>;
}

/** 다시보기 — 그 노드의 사건(기록 열, 막대 시각까지). */
function nodeEvents(taskId: string, untilSec: number): { atSec: number; note: BlindTaskNote }[] {
  const out: { atSec: number; note: BlindTaskNote }[] = [];
  for (const event of traceEvents()) {
    if (event.nodeId !== taskId || event.atSec > untilSec || event.producedBy !== 'backend') continue;
    const payload = (event as { payload?: unknown }).payload;
    out.push({
      atSec: event.atSec,
      note: { status: String(event.status ?? ''), attempt: (event as { attempt?: number }).attempt ?? 1, payload: payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : {} },
    });
  }
  return out;
}

/** 다시보기 — 노드가 돈 시각들. 누르면 막대가 그 시각으로 간다. */
function NodeTimes({ taskId }: { taskId: string }) {
  useLang();
  const all = nodeEvents(taskId, Infinity).filter((e) => e.note.status !== 'not_executed');
  if (all.length === 0) return null;
  const shown = all.slice(-20);
  return <div className="blind-replay__times">
    <h5>{t('bs.rp.times.title')}</h5>
    {shown.map((e, k) => <button key={k} type="button" onClick={() => setBlindReplayCursor(Math.ceil(e.atSec))}>
      {t('bs.rp.event', { at: clockText(e.atSec), status: t(`bs.rp.st.${e.note.status}`), n: e.note.attempt })}
    </button>)}
  </div>;
}

export function BlindSpotFacts({ taskId }: { taskId: string }) {
  useLang();
  const liveRun = useBlindRun();
  const liveTasks = useBlindTasks();
  const manual = useManualStart();
  const replaying = useReplayingRecord();
  const replay = useBlindReplay();
  if (!taskId.startsWith('T-D')) return null;
  // 다시보기면 막대 시각의 계획과 그때까지의 마지막 사건. 지도 기록이 없는 옛 판은 끝 모습(기록 열 전체)으로.
  const untilSec = replay === null ? Infinity : replay.cursorSec;
  const run = !replaying ? liveRun : replay === null ? null : runAt(replay.track, untilSec);
  const note = !replaying ? liveTasks[taskId] ?? null : nodeEvents(taskId, untilSec).at(-1)?.note ?? null;
  const rows = note === null ? [] : Object.entries(note.payload).filter(([key]) => key !== 'reason' && key !== 'mission');
  const reason = note?.payload.reason;
  const asking = !replaying && taskId === 'T-D7' && run?.phase === 'ask' && run.ask !== null;
  const picking = !replaying && taskId === 'T-D1' && run?.phase === 'pose';
  return <section className="scan-detect blind-facts">
    <h4>{t('bs.facts.title')}</h4>
    {run === null && !replaying && <p className="scan-facts__wait">{t('bs.facts.notStarted')}</p>}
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
    {taskId === 'T-D12' && <WatchPanel run={run} replaying={replaying} />}
    {SOFT_TASKS.has(taskId) && !replaying && <SoftMapToggle />}
    {SOFT_TASKS.has(taskId) && !replaying && <AvoidMoversToggle />}
    {replaying && <NodeTimes taskId={taskId} />}
    {picking && <p className="scan-facts__bad">{t('bs.facts.pickStart', { source: run?.source ?? '-' })}{manual === null ? '' : ` ${t('bs.facts.picked', { x: manual.x.toFixed(2), y: manual.y.toFixed(2), deg: manual.yawDeg })}`}</p>}
    {(MAP_TASKS.has(taskId) || picking) && <LiveMiniMap width={420} height={380} pick={picking} />}
  </section>;
}
