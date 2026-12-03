/**
 * src/blindspot/TwinMiniMap.tsx (261203 신설 — 요약 미니맵 그림 · 계획서 §6-1)
 *
 * `twinSummary()` 결과만 그린다. **360 카메라 정면(지도 +x)을 늘 위로** 둔다 — 원점이 화면에서 움직이지 않는다.
 * 뷰 노드 `twin-map` 과 노드 상세(T-D1 · T-D2 · T-D3 · T-D4 · T-D7 · T-D8)가 같이 쓴다.
 * 화면 글자에는 가운뎃점과 줄표를 쓰지 않는다(11-30 문구 규칙).
 */

import { useState } from 'react';
import { t } from '../i18n/dict.ts';
import { useLang } from '../shared/language.ts';
import { fromScreen, toScreen, yawTo, type P2 } from './frame.ts';
import type { TwinSummary } from './twinSummary.ts';

const C = {
  room: '#fbfcfd', roomLine: '#aeb8c4', floor: '#eef3f8', occ: '#7b8794', blind: '#9a6bd8', target: '#7b3fc4',
  path: '#2d6fd6', old: '#9aa6b4', detour: '#e07a1f', person: '#d93636', robot: '#17693b', other: '#5d6b7a', cam: '#33475b',
};

function fanPoints(at: { sx: number; sy: number }, yawDeg: number, fovDeg: number, rangePx: number): string {
  const pts = [`${at.sx},${at.sy}`];
  for (let k = 0; k <= 12; k += 1) {
    const a = ((yawDeg - fovDeg / 2 + (fovDeg * k) / 12) * Math.PI) / 180;
    // 지도 (cos, sin) → 화면 (−sin, −cos)
    pts.push(`${at.sx - Math.sin(a) * rangePx},${at.sy - Math.cos(a) * rangePx}`);
  }
  return pts.join(' ');
}

function arrow(at: { sx: number; sy: number }, yawDeg: number, r: number): string {
  const a = (yawDeg * Math.PI) / 180;
  const f = { x: -Math.sin(a), y: -Math.cos(a) };          // 앞(화면)
  const l = { x: -Math.cos(a), y: Math.sin(a) };           // 왼쪽(화면)
  const tip = `${at.sx + f.x * r * 1.3},${at.sy + f.y * r * 1.3}`;
  const b1 = `${at.sx - f.x * r * 0.8 + l.x * r * 0.75},${at.sy - f.y * r * 0.8 + l.y * r * 0.75}`;
  const b2 = `${at.sx - f.x * r * 0.8 - l.x * r * 0.75},${at.sy - f.y * r * 0.8 - l.y * r * 0.75}`;
  return `${tip} ${b1} ${b2}`;
}

export type MiniPick = (pose: P2 & { yawDeg: number }) => void;

/**
 * `pick` 을 주면 시작 위치 찍기 — 첫 클릭이 자리, 둘째 클릭이 바라보는 쪽이다(위치 특정이 안 될 때 · 계획서 §8 질문 5).
 */
export function TwinMiniMap({ summary, width, height, legend = true, pick }: {
  summary: TwinSummary; width: number; height: number; legend?: boolean; pick?: MiniPick;
}) {
  useLang();
  const [pickAt, setPickAt] = useState<P2 | null>(null);
  const b = summary.bounds;
  const pad = 10;
  const spanX = Math.max(1, b.xMax - b.xMin);
  const spanY = Math.max(1, b.yMax - b.yMin);
  const scale = Math.min((width - 2 * pad) / spanY, (height - 2 * pad) / spanX);
  const yMid = (b.yMin + b.yMax) / 2;
  const view = { scale, cx: width / 2 + yMid * scale, xMax: b.xMax, top: pad + ((height - 2 * pad) - spanX * scale) / 2 };
  const S = (p: P2) => toScreen(p, view);
  const cellPx = summary.cell * scale;
  const poly = (pts: readonly P2[]) => pts.map((p) => { const s = S(p); return `${s.sx},${s.sy}`; }).join(' ');
  const small = width < 420;
  const fs = small ? 10 : 12;

  const onClick = (event: React.MouseEvent<SVGSVGElement>) => {
    if (pick === undefined) return;
    const rect = (event.currentTarget as SVGSVGElement).getBoundingClientRect();
    const p = fromScreen((event.clientX - rect.left) * (width / rect.width), (event.clientY - rect.top) * (height / rect.height), view);
    if (pickAt === null) { setPickAt(p); return; }
    pick({ x: pickAt.x, y: pickAt.y, yawDeg: Number(yawTo(pickAt, p).toFixed(1)) });
    setPickAt(null);
  };

  const plan = summary.plan;
  const unitLen = Math.min(scale, width / 4);
  return <div className="twin-mini">
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={t('bs.mm.aria')}
      onClick={onClick} style={pick === undefined ? undefined : { cursor: 'crosshair' }}>
      <rect x={0} y={0} width={width} height={height} rx={6} fill="#fff" />
      {summary.roomOutline.length > 2 && <polygon points={poly(summary.roomOutline)} fill={C.room} stroke={C.roomLine} strokeWidth={1.5} />}
      {summary.cells.map((c, k) => {
        const s = S({ x: c.x + summary.cell / 2, y: c.y + summary.cell / 2 });
        const fill = c.kind === 'occ' ? C.occ : c.kind === 'floor' ? C.floor : c.kind === 'target' ? C.target : C.blind;
        const op = c.kind === 'occ' ? 0.85 : c.kind === 'floor' ? 1 : c.kind === 'target' ? 0.45 : 0.25;
        return <rect key={k} x={s.sx} y={s.sy} width={cellPx} height={cellPx} fill={fill} fillOpacity={op} />;
      })}
      {/* 시야 */}
      {summary.cameras.filter((c) => !c.pano && c.yawDeg !== null).map((c) => (
        <polygon key={`fov-${c.name}`} points={fanPoints(S(c), c.yawDeg as number, c.fovDeg ?? 87, 3 * scale)} fill={C.cam} fillOpacity={0.05} stroke={C.cam} strokeOpacity={0.15} />
      ))}
      {summary.robots.map((r) => (
        <polygon key={`rfov-${r.name}`} points={fanPoints(S(r), r.yawDeg, Math.min(r.fovDeg, 170), 1.0 * scale)} fill={r.mine ? C.robot : C.other} fillOpacity={0.1} />
      ))}
      {/* 사각지대 이름 */}
      {summary.blindLabels.map((l) => {
        const s = S(l);
        return <text key={`bl-${l.id}`} x={s.sx} y={s.sy + 4} textAnchor="middle" fontSize={fs} fontWeight={l.target ? 700 : 400} fill={l.target ? C.target : C.blind}>
          {l.target ? t('bs.mm.target', { id: l.id }) : l.id}
        </text>;
      })}
      {/* 경로 */}
      {plan?.dropped.map((d, k) => <polyline key={`dr-${k}`} points={poly(d)} fill="none" stroke={C.old} strokeWidth={2.5} strokeDasharray="6 5" />)}
      {plan && plan.path.length > 1 && <polyline points={poly(plan.path)} fill="none" stroke={plan.detour ? C.detour : C.path} strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" />}
      {plan?.discs.map((d, k) => { const s = S(d); return <circle key={`dc-${k}`} cx={s.sx} cy={s.sy} r={d.r * scale} fill={C.person} fillOpacity={0.13} stroke={C.person} strokeOpacity={0.55} strokeDasharray="4 3" />; })}
      {plan?.view && (() => {
        const s = S(plan.view);
        const tip = S({ x: plan.view.x + Math.cos((plan.view.faceYawDeg * Math.PI) / 180) * 0.5, y: plan.view.y + Math.sin((plan.view.faceYawDeg * Math.PI) / 180) * 0.5 });
        return <g><circle cx={s.sx} cy={s.sy} r={6} fill="#fff" stroke={C.target} strokeWidth={2} /><line x1={s.sx} y1={s.sy} x2={tip.sx} y2={tip.sy} stroke={C.target} strokeWidth={1.5} /></g>;
      })()}
      {/* 사람 */}
      {summary.people.map((p, k) => { const s = S(p); return <circle key={`pp-${k}`} cx={s.sx} cy={s.sy} r={6} fill={C.person} />; })}
      {/* 카메라 */}
      {summary.cameras.map((c) => {
        const s = S(c);
        return <g key={`cam-${c.name}`}>
          {c.origin || c.pano
            ? <><circle cx={s.sx} cy={s.sy} r={7} fill="#fff" stroke={C.cam} strokeWidth={2} /><circle cx={s.sx} cy={s.sy} r={2.5} fill={C.cam} /></>
            : <polygon points={arrow(s, c.yawDeg ?? 0, 7)} fill={C.cam} stroke="#fff" strokeWidth={1.2} />}
          <text x={s.sx + 10} y={s.sy + 14} fontSize={fs} fontWeight={c.origin ? 700 : 400} fill={C.cam}>
            {c.origin ? t('bs.mm.origin', { name: c.name }) : c.name}
          </text>
        </g>;
      })}
      {/* 로봇 */}
      {summary.robots.map((r) => {
        const s = S(r);
        return <g key={`rb-${r.name}`}>
          {r.trail.length > 1 && <polyline points={poly(r.trail)} fill="none" stroke={r.mine ? C.robot : C.other} strokeOpacity={0.4} strokeWidth={1.5} />}
          <polygon points={arrow(s, r.yawDeg, 9)} fill={r.mine ? C.robot : C.other} stroke="#fff" strokeWidth={1.5} />
          <text x={s.sx + 12} y={s.sy + 14} fontSize={fs} fontWeight={700} fill={r.mine ? C.robot : C.other}>{r.name}</text>
        </g>;
      })}
      {pickAt && (() => { const s = S(pickAt); return <circle cx={s.sx} cy={s.sy} r={7} fill="none" stroke={C.robot} strokeWidth={2} strokeDasharray="3 2" />; })()}
      {/* 축척 1 m */}
      <line x1={width - pad - unitLen} y1={height - 8} x2={width - pad} y2={height - 8} stroke="#3a4150" strokeWidth={2} />
      <text x={width - pad - unitLen / 2} y={height - 12} textAnchor="middle" fontSize={10} fill="#3a4150">{unitLen === scale ? '1 m' : `${(unitLen / scale).toFixed(1)} m`}</text>
    </svg>
    {legend && <p className="twin-mini__legend">
      <i style={{ background: C.cam }} />{t('bs.mm.l.camera')}
      <i style={{ background: C.robot }} />{t('bs.mm.l.robot')}
      <i style={{ background: C.occ }} />{t('bs.mm.l.obstacle')}
      <i style={{ background: C.blind, opacity: 0.5 }} />{t('bs.mm.l.blind')}
      <i style={{ background: C.target, opacity: 0.7 }} />{t('bs.mm.l.target')}
      <i className="twin-mini__line" style={{ background: C.path }} />{t('bs.mm.l.path')}
      {plan?.detour && <><i className="twin-mini__line" style={{ background: C.old }} />{t('bs.mm.l.dropped')}<i className="twin-mini__line" style={{ background: C.detour }} />{t('bs.mm.l.detour')}</>}
      <i style={{ background: C.person }} />{t('bs.mm.l.person')}
    </p>}
    {pick !== undefined && <p className="twin-mini__hint">{pickAt === null ? t('bs.mm.pickWhere') : t('bs.mm.pickFacing')}</p>}
  </div>;
}
