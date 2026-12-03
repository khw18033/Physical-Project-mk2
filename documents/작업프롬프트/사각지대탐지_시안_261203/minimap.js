// 사각지대 탐지 시안 (261203) — 요약 미니맵 `twin-map` 과 임무 노드 배치 그림. 실제 구현이 아니라 시안용 손그림이다.
// 지도 좌표: 원점 = 360 카메라 바로 아래 바닥, x = 360 정면(화면 위), y = 왼쪽(화면 왼쪽). m.

const NS = 'http://www.w3.org/2000/svg';
function el(tag, attrs, text) {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (text != null) e.textContent = text;
  return e;
}

// ── 가짜 트윈 장면 ─────────────────────────────────────────────
const ROOM = { x: [-0.5, 6.5], y: [-3.0, 3.0] };
const OBST = [                                   // coverage.occupied 칸 (가구)
  { x: [2.0, 3.0], y: [0.5, 2.0], name: '책상' },
  { x: [4.75, 5.25], y: [-3.0, -1.75], name: '선반' },
  { x: [6.0, 6.5], y: [-0.5, 1.0], name: '캐비닛' },
];
const BLIND = [                                  // 사각지대 묶음
  { id: 'A', x: [3.0, 4.5], y: [0.75, 2.25], target: true },
  { id: 'B', x: [5.25, 6.5], y: [-3.0, -2.25] },
];
const CAMS = [
  { name: '360 (원점)', x: 0, y: 0, pano: true },
  { name: 'realsense', x: 6.2, y: 2.7, yaw: -135, fov: 87, range: 3.2 },
];
const START = [0.8, -1.5];
const PATH1 = [[0.8, -1.5], [2.5, -0.6], [4.2, -0.3], [4.9, 0.4]];
const STOP = [2.2, -0.7];
const PATH2 = [[2.2, -0.7], [2.9, -1.4], [4.0, -1.4], [4.9, 0.4]];
const PERSON = [3.0, -0.4];
const VIEWPT = [4.9, 0.4];

function lerp(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; }
function along(path, d) {                        // 꺾은선 앞에서 d m 지점과 진행 방향
  for (let i = 1; i < path.length; i++) {
    const L = Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
    if (d <= L) return { p: lerp(path[i - 1], path[i], d / L), yaw: Math.atan2(path[i][1] - path[i - 1][1], path[i][0] - path[i - 1][0]) * 180 / Math.PI, i };
    d -= L;
  }
  const n = path.length;
  return { p: path[n - 1], yaw: 0, i: n - 1 };
}

const C = {
  room: '#fbfcfd', roomLine: '#aeb8c4', occ: '#7b8794', grid: '#eef1f5',
  blind: '#9a6bd8', target: '#7b3fc4', path: '#2d6fd6', old: '#9aa6b4', detour: '#e07a1f',
  person: '#d93636', robot: '#17693b', cam: '#33475b',
};

/** 미니맵 하나를 그린다. mode: 'normal' | 'detour' */
function drawMiniMap(host, { mode = 'normal', w = 380, h = 420, legend = true, ages = true, small = false } = {}) {
  const pad = 14, top = ages ? 30 : 10, bottom = legend ? (small ? 46 : 54) : 12;
  const s = Math.min((w - 2 * pad) / (ROOM.y[1] - ROOM.y[0] + 0.4), (h - top - bottom) / (ROOM.x[1] - ROOM.x[0] + 0.4));
  const cx = w / 2, x0 = top + (ROOM.x[1] + 0.2) * s;
  const P = (x, y) => [cx - y * s, x0 - x * s];
  const svg = el('svg', { width: w, height: h, viewBox: `0 0 ${w} ${h}`, 'font-family': 'Malgun Gothic, sans-serif' });
  const defs = el('defs', {});
  const hatch = (id, col) => {
    const p = el('pattern', { id, width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
    p.appendChild(el('rect', { width: 6, height: 6, fill: col, 'fill-opacity': 0.12 }));
    p.appendChild(el('line', { x1: 0, y1: 0, x2: 0, y2: 6, stroke: col, 'stroke-width': 2.2, 'stroke-opacity': 0.75 }));
    return p;
  };
  const uid = Math.random().toString(36).slice(2, 7);
  defs.appendChild(hatch('hb' + uid, C.blind));
  defs.appendChild(hatch('ht' + uid, C.target));
  const mk = el('marker', { id: 'ar' + uid, viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' });
  mk.appendChild(el('path', { d: 'M0,0 L10,5 L0,10 z', fill: C.cam }));
  defs.appendChild(mk);
  svg.appendChild(defs);
  svg.appendChild(el('rect', { x: 0, y: 0, width: w, height: h, rx: 8, fill: '#fff' }));

  const rect = (r, attrs) => {
    const [ax, ay] = P(r.x[1], r.y[1]), [bx, by] = P(r.x[0], r.y[0]);
    return el('rect', Object.assign({ x: ax, y: ay, width: bx - ax, height: by - ay }, attrs));
  };
  // 방 · 칸 격자
  svg.appendChild(rect(ROOM, { fill: C.room, stroke: C.roomLine, 'stroke-width': 1.5 }));
  for (let x = ROOM.x[0]; x <= ROOM.x[1] + 1e-9; x += 0.25) {
    const [a1, b1] = P(x, ROOM.y[0]), [a2, b2] = P(x, ROOM.y[1]);
    svg.appendChild(el('line', { x1: a1, y1: b1, x2: a2, y2: b2, stroke: C.grid, 'stroke-width': 1 }));
  }
  for (let y = ROOM.y[0]; y <= ROOM.y[1] + 1e-9; y += 0.25) {
    const [a1, b1] = P(ROOM.x[0], y), [a2, b2] = P(ROOM.x[1], y);
    svg.appendChild(el('line', { x1: a1, y1: b1, x2: a2, y2: b2, stroke: C.grid, 'stroke-width': 1 }));
  }
  // 시야 (옅게, 방 안만)
  const clip = el('clipPath', { id: 'cr' + uid });
  clip.appendChild(rect(ROOM, {}));
  defs.appendChild(clip);
  const fov = el('g', { 'clip-path': `url(#cr${uid})` });
  svg.appendChild(fov);
  for (const c of CAMS) {
    const [px, py] = P(c.x, c.y);
    if (!c.pano) fov.appendChild(fan(P, s, c.x, c.y, c.yaw, c.fov, c.range, C.cam, 0.06));
  }
  // 장애물 · 사각지대
  for (const o of OBST) {
    svg.appendChild(rect(o, { fill: C.occ, 'fill-opacity': 0.85, rx: 2 }));
    if (!small) { const [tx, ty] = P((o.x[0] + o.x[1]) / 2, (o.y[0] + o.y[1]) / 2); svg.appendChild(el('text', { x: tx, y: ty + 4, 'text-anchor': 'middle', 'font-size': 10.5, fill: '#fff' }, o.name)); }
  }
  for (const b of BLIND) {
    svg.appendChild(rect(b, { fill: `url(#${b.target ? 'ht' : 'hb'}${uid})`, stroke: b.target ? C.target : C.blind, 'stroke-width': b.target ? 2 : 1, 'stroke-opacity': b.target ? 0.9 : 0.5 }));
    const [tx, ty] = P(b.x[1], (b.y[0] + b.y[1]) / 2);
    if (b.target) {
      const [fx, fy] = P(b.x[1] + 0.05, b.y[0] + 0.2);
      svg.appendChild(el('line', { x1: fx, y1: fy, x2: fx, y2: fy - 22, stroke: C.target, 'stroke-width': 2 }));
      svg.appendChild(el('path', { d: `M${fx},${fy - 22} l14,5 l-14,5 z`, fill: C.target }));
      svg.appendChild(el('text', { x: fx - 4, y: fy - 26, 'text-anchor': 'end', 'font-size': small ? 10.5 : 12, 'font-weight': 700, fill: C.target }, `목적지 · 사각지대 ${b.id}`));
    } else if (!small) {
      svg.appendChild(el('text', { x: tx, y: ty - 6, 'text-anchor': 'middle', 'font-size': 10.5, fill: C.blind }, `사각지대 ${b.id}`));
    }
  }
  // 경로
  const line = (pts, attrs) => el('polyline', Object.assign({ points: pts.map(q => P(q[0], q[1]).join(',')).join(' '), fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, attrs));
  let robot;
  if (mode === 'normal') {
    const at = along(PATH1, 1.2);
    robot = at;
    svg.appendChild(line([...PATH1.slice(0, at.i), at.p], { stroke: C.path, 'stroke-width': 3, 'stroke-opacity': 0.3 }));
    svg.appendChild(line([at.p, ...PATH1.slice(at.i)], { stroke: C.path, 'stroke-width': 3 }));
  } else {
    const at = along(PATH2, 1.3);
    robot = at;
    // 사람 · 일시 막힘 원
    const [qx, qy] = P(PERSON[0], PERSON[1]);
    svg.appendChild(el('circle', { cx: qx, cy: qy, r: 0.6 * s, fill: C.person, 'fill-opacity': 0.13, stroke: C.person, 'stroke-opacity': 0.55, 'stroke-dasharray': '4 3' }));
    const i1 = along(PATH1, 1.63).i;
    svg.appendChild(line([STOP, ...PATH1.slice(i1)], { stroke: C.old, 'stroke-width': 2.5, 'stroke-dasharray': '6 5' }));
    svg.appendChild(line([...PATH1.slice(0, i1), STOP], { stroke: C.path, 'stroke-width': 3, 'stroke-opacity': 0.3 }));
    svg.appendChild(line([...PATH2.slice(0, at.i), at.p], { stroke: C.detour, 'stroke-width': 3, 'stroke-opacity': 0.35 }));
    svg.appendChild(line([at.p, ...PATH2.slice(at.i)], { stroke: C.detour, 'stroke-width': 3.2 }));
    const [sx2, sy2] = P(STOP[0], STOP[1]);
    svg.appendChild(el('text', { x: sx2 + 8, y: sy2 + 16, 'font-size': small ? 10 : 11, fill: '#9a3412', 'font-weight': 700 }, '■ 정지 · 재탐색'));
    svg.appendChild(el('circle', { cx: qx, cy: qy, r: 6, fill: C.person }));
    svg.appendChild(el('text', { x: qx - 10, y: qy - 8, 'text-anchor': 'end', 'font-size': small ? 10.5 : 11.5, fill: C.person, 'font-weight': 700 }, '사람'));
    if (!small) svg.appendChild(el('text', { x: P(3.4, -1.75)[0], y: P(3.4, -1.75)[1], 'font-size': 11, fill: C.detour, 'font-weight': 700 }, '우회 경로'));
  }
  // 관측 지점
  const [vx, vy] = P(VIEWPT[0], VIEWPT[1]);
  svg.appendChild(el('circle', { cx: vx, cy: vy, r: 6, fill: '#fff', stroke: C.target, 'stroke-width': 2 }));
  const [lx, ly] = P(4.3, 1.0);
  svg.appendChild(el('line', { x1: vx, y1: vy, x2: lx, y2: ly, stroke: C.target, 'stroke-width': 1.5, 'marker-end': `url(#ar${uid})` }));
  if (!small) svg.appendChild(el('text', { x: vx + 9, y: vy + 4, 'font-size': 10.5, fill: C.target }, '관측 지점'));
  // 카메라
  for (const c of CAMS) {
    const [px, py] = P(c.x, c.y);
    if (c.pano) {
      svg.appendChild(el('circle', { cx: px, cy: py, r: 8, fill: '#fff', stroke: C.cam, 'stroke-width': 2 }));
      svg.appendChild(el('circle', { cx: px, cy: py, r: 3, fill: C.cam }));
      svg.appendChild(el('line', { x1: px, y1: py - 9, x2: px, y2: py - 30, stroke: C.cam, 'stroke-width': 1.4, 'marker-end': `url(#ar${uid})` }));
      svg.appendChild(el('line', { x1: px - 9, y1: py, x2: px - 30, y2: py, stroke: C.cam, 'stroke-width': 1.4, 'marker-end': `url(#ar${uid})` }));
      svg.appendChild(el('text', { x: px + 2, y: py - 33, 'font-size': 9.5, fill: C.cam }, 'x 앞'));
      svg.appendChild(el('text', { x: px - 34, y: py - 5, 'font-size': 9.5, fill: C.cam, 'text-anchor': 'end' }, 'y'));
      svg.appendChild(el('text', { x: px + 12, y: py + 14, 'font-size': small ? 10.5 : 11.5, 'font-weight': 700, fill: C.cam }, '원점 · 360'));
    } else {
      svg.appendChild(tri(P, c.x, c.y, c.yaw, 9, C.cam));
      const [tx, ty] = P(c.x, c.y);
      svg.appendChild(el('text', { x: tx - 12, y: ty + 4, 'font-size': small ? 10 : 11, fill: C.cam, 'text-anchor': 'end' }, c.name));
    }
  }
  // 로봇
  const [sx, sy] = P(START[0], START[1]);
  svg.appendChild(el('circle', { cx: sx, cy: sy, r: 4, fill: 'none', stroke: C.robot, 'stroke-width': 1.5 }));
  if (!small) svg.appendChild(el('text', { x: sx + 7, y: sy + 14, 'font-size': 10, fill: C.robot }, '출발'));
  svg.appendChild(fan(P, s, robot.p[0], robot.p[1], robot.yaw, 120, 1.0, C.robot, 0.10));
  svg.appendChild(tri(P, robot.p[0], robot.p[1], robot.yaw, 11, C.robot));
  const [rx, ry] = P(robot.p[0], robot.p[1]);
  svg.appendChild(el('text', { x: rx + 14, y: ry + 16, 'font-size': small ? 10.5 : 11.5, 'font-weight': 700, fill: C.robot }, 'go1-001'));
  // 축척
  const by = h - bottom + 2;
  if (!small) {
    svg.appendChild(el('line', { x1: w - pad - s, y1: by - 10, x2: w - pad, y2: by - 10, stroke: '#3a4150', 'stroke-width': 2 }));
    svg.appendChild(el('text', { x: w - pad - s / 2, y: by - 14, 'text-anchor': 'middle', 'font-size': 10, fill: '#3a4150' }, '1 m'));
  }
  // 나이
  if (ages) {
    const txt = mode === 'normal' ? '사각지대 6 s 전 · 로봇 1 s 전 (매칭) · 카메라 2 s 전' : '사각지대 4 s 전 · 로봇 1 s 전 (주행 기록) · 사람 2 s 전';
    svg.appendChild(el('text', { x: pad, y: 19, 'font-size': 11, fill: '#657286' }, txt));
  }
  // 범례
  if (legend) {
    const items = [
      ['cam', '카메라'], ['robot', '로봇'], ['occ', '장애물'], ['blind', '사각지대'], ['target', '목적지'],
      ['path', '경로'], ...(mode === 'detour' ? [['old', '버린 경로'], ['detour', '우회'], ['person', '사람 · 막힘']] : []),
    ];
    let lx2 = pad, ly2 = h - (small ? 26 : 30);
    for (const [k, label] of items) {
      const col = C[k];
      const wdt = 26 + label.length * (small ? 11 : 12.5);
      if (lx2 + wdt > w - pad) { lx2 = pad; ly2 += 17; }
      if (k === 'path' || k === 'old' || k === 'detour') svg.appendChild(el('line', { x1: lx2, y1: ly2 - 4, x2: lx2 + 12, y2: ly2 - 4, stroke: col, 'stroke-width': 3, 'stroke-dasharray': k === 'old' ? '4 3' : '' }));
      else svg.appendChild(el('rect', { x: lx2, y: ly2 - 10, width: 12, height: 12, rx: 2, fill: k === 'blind' || k === 'target' ? `url(#${k === 'target' ? 'ht' : 'hb'}${uid})` : col, stroke: col, 'fill-opacity': k === 'occ' ? 0.85 : 1 }));
      svg.appendChild(el('text', { x: lx2 + 16, y: ly2, 'font-size': small ? 10 : 11, fill: '#3a4150' }, label));
      lx2 += wdt;
    }
  }
  host.appendChild(svg);
}

function tri(P, x, y, yawDeg, r, col) {
  const a = yawDeg * Math.PI / 180;
  const pts = [[0, 1.3], [-0.75, -0.8], [0.75, -0.8]].map(([u, v]) => {
    // u: 왼쪽, v: 앞 (지도 단위가 아니라 화면 픽셀 r 배)
    const dx = Math.cos(a) * v - Math.sin(a) * u, dy = Math.sin(a) * v + Math.cos(a) * u;
    const [px, py] = P(x, y);
    return [px - dy * r, py - dx * r];
  });
  return el('polygon', { points: pts.map(p => p.join(',')).join(' '), fill: col, stroke: '#fff', 'stroke-width': 1.5 });
}

function fan(P, s, x, y, yawDeg, fovDeg, range, col, op) {
  const pts = [P(x, y)];
  for (let k = 0; k <= 16; k++) {
    const a = (yawDeg - fovDeg / 2 + fovDeg * k / 16) * Math.PI / 180;
    pts.push(P(x + Math.cos(a) * range, y + Math.sin(a) * range));
  }
  return el('polygon', { points: pts.map(p => p.join(',')).join(' '), fill: col, 'fill-opacity': op, stroke: col, 'stroke-opacity': op * 3 });
}

// ── 임무 노드 배치 ─────────────────────────────────────────────
const ST = {
  done: { b: '#55b77a', f: '#edf9f1', icon: '✓', label: '완료' },
  running: { b: '#4c8fe8', f: '#e9f2ff', icon: '▶', label: '진행 중' },
  pending: { b: '#cbd3dc', f: '#f7f8fa', icon: '/', label: '대기' },
  failed: { b: '#e15a5a', f: '#fff0f0', icon: '×', label: '돌발' },
  skipped: { b: '#d4ad44', f: '#fff9e9', icon: '↷', label: '중단', dash: '6 4' },
  not_executed: { b: '#9ba7b5', f: '#f1f3f6', icon: '-', label: '실행 안 됨', dash: '6 4' },
  rerunning: { b: '#ed8c42', f: '#fff4ea', icon: '↻', label: '다시 실행' },
};

function drawGraph(host, mode) {
  const W = 176, H = 82, GX = 202, X0 = 24;
  const col = i => X0 + i * GX;
  const yTop = 92, yMain = 140, yLow = 300;
  const N = {
    'T-D0': [col(0), 70, '트윈 연결 확인', 'done', 'twin_stream:zoneA\nmap_id zoneA-1a2b'],
    'T-D1': [col(0), 200, '시작 위치', 'done', 'go1-001 (0.8, −1.5) 30°\n위치 근거: 매칭'],
    'T-D2': [col(1), yMain, '사각지대 지도', 'done', '묶음 2개 · 3.2 m²\n요약 맵 ▸'],
    'T-D3': [col(2), yMain, '목표 · 관측 지점', 'done', '사각지대 A 2.3 m²\n관측 (4.9, 0.4)'],
    'T-D4': [col(3), yMain, '경로 산출 (A*)', 'done', '4.6 m · 걸음 12'],
    'T-D5': [col(4), yMain, '이동', mode === 'normal' ? 'running' : 'skipped', mode === 'normal' ? '1.2 / 4.6 m' : '막힘으로 중단\n1.6 / 4.6 m'],
    'T-D6': [col(5), yLow, '돌발 감지', mode === 'normal' ? 'not_executed' : 'failed', mode === 'normal' ? '돌발 없음' : '사람 0.85 m 앞\n근거: 앞 카메라'],
    'T-D7': [col(6), yLow, '경로 재탐색', mode === 'normal' ? 'not_executed' : 'done', mode === 'normal' ? '' : '3 s 기다려도 막힘\n우회 4.1 m (원래 3.0 m)'],
    'T-D8': [col(7), yLow, '우회 이동', mode === 'normal' ? 'not_executed' : 'running', mode === 'normal' ? '' : '1.3 / 4.1 m'],
    'T-D9': [col(8), yMain, '사각지대 바라보기 · 탐지', 'pending', ''],
    'T-D10': [col(9), yMain, '채워짐 확인', 'pending', 'coverage 칸 70 % ↑'],
    'T-D11': [col(10), yMain, '보고', 'pending', ''],
  };
  const totalW = col(10) + W + X0, totalH = 480;
  const svg = el('svg', { width: totalW, height: totalH, viewBox: `0 0 ${totalW} ${totalH}`, 'font-family': 'Malgun Gothic, sans-serif' });
  const defs = el('defs', {});
  for (const [id, c] of [['ge', '#8392a3'], ['gd', '#e07a1f'], ['gr', '#9ba7b5']]) {
    const m = el('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto' });
    m.appendChild(el('path', { d: 'M0,0 L10,5 L0,10 z', fill: c }));
    defs.appendChild(m);
  }
  svg.appendChild(defs);
  // 이정표 띠
  const MS = [['MS-A 준비', 0, 0], ['MS-B 사각지대 산출', 1, 2], ['MS-C 이동 · 돌발 대응', 3, 7], ['MS-D 탐지 · 확인', 8, 10]];
  MS.forEach(([t, a, b], k) => {
    const x = col(a) - 10, wd = col(b) + W + 10 - x;
    svg.appendChild(el('rect', { x, y: 12, width: wd, height: totalH - 24, rx: 10, fill: k % 2 ? '#f6f8fb' : '#fbfcfd', stroke: '#e3e7ed' }));
    svg.appendChild(el('text', { x: x + 12, y: 34, 'font-size': 13, 'font-weight': 700, fill: '#4a5668' }, t));
  });
  const R = id => ({ x: N[id][0], y: N[id][1] });
  const edge = (a, b, opt = {}) => {
    const A = R(a), B = R(b);
    let x1 = A.x + W, y1 = A.y + H / 2, x2 = B.x, y2 = B.y + H / 2;
    if (opt.down) { x1 = A.x + W / 2; y1 = A.y + H; }
    const d = opt.down ? `M${x1},${y1} C${x1},${y1 + 80} ${x2 - 60},${y2} ${x2},${y2}` : `M${x1},${y1} C${x1 + Math.min(50, (x2 - x1) / 2)},${y1} ${x2 - Math.min(50, (x2 - x1) / 2)},${y2} ${x2},${y2}`;
    svg.appendChild(el('path', { d, fill: 'none', stroke: opt.c || '#8392a3', 'stroke-width': opt.wd || 2, 'stroke-dasharray': opt.dash || '', 'marker-end': `url(#${opt.m || 'ge'})` }));
    if (opt.label) svg.appendChild(el('text', { x: opt.lx, y: opt.ly, 'font-size': 12, 'font-weight': 700, fill: opt.c }, opt.label));
  };
  const lit = mode === 'detour';
  edge('T-D0', 'T-D2'); edge('T-D1', 'T-D2'); edge('T-D2', 'T-D3'); edge('T-D3', 'T-D4'); edge('T-D4', 'T-D5');
  edge('T-D5', 'T-D9', lit ? { c: '#c3cad4', dash: '5 5', m: 'gr' } : {});
  edge('T-D5', 'T-D6', lit ? { down: true, c: '#e07a1f', wd: 2.6, m: 'gd', label: '막힘!', lx: col(4) + W / 2 + 8, ly: yMain + H + 40 }
    : { down: true, c: '#b8c1cd', dash: '5 5', m: 'gr' });
  edge('T-D6', 'T-D7', lit ? { c: '#e07a1f', wd: 2.6, m: 'gd' } : { c: '#b8c1cd', dash: '5 5', m: 'gr' });
  edge('T-D7', 'T-D8', lit ? { c: '#e07a1f', wd: 2.6, m: 'gd' } : { c: '#b8c1cd', dash: '5 5', m: 'gr' });
  edge('T-D8', 'T-D9', lit ? { c: '#e07a1f', wd: 2.6, m: 'gd' } : { c: '#b8c1cd', dash: '5 5', m: 'gr' });
  edge('T-D9', 'T-D10'); edge('T-D10', 'T-D11');
  // refEdge: 다시 막힘 (늘 점선, 배치에 영향 없음)
  const a = R('T-D8'), b = R('T-D6');
  svg.appendChild(el('path', { d: `M${a.x + W / 2},${a.y + H} C${a.x + W / 2},${a.y + H + 55} ${b.x + W / 2},${b.y + H + 55} ${b.x + W / 2},${b.y + H + 4}`, fill: 'none', stroke: '#8392a3', 'stroke-width': 1.6, 'stroke-dasharray': '4 4', 'marker-end': 'url(#ge)' }));
  svg.appendChild(el('text', { x: (a.x + b.x) / 2 + W / 2, y: a.y + H + 64, 'text-anchor': 'middle', 'font-size': 12, fill: '#5d6b7a' }, '↺ 다시 막힘 (attempt N)'));
  // 노드
  for (const id in N) {
    const [x, y, title, st, det] = N[id];
    const S = ST[st];
    const g = el('g', {});
    if (st === 'not_executed') g.setAttribute('opacity', 0.75);
    g.appendChild(el('rect', { x, y, width: W, height: H, rx: 8, fill: S.f, stroke: S.b, 'stroke-width': 2, 'stroke-dasharray': S.dash || '' }));
    g.appendChild(el('text', { x: x + 10, y: y + 19, 'font-size': 11, fill: '#657286' }, id));
    g.appendChild(el('text', { x: x + W - 10, y: y + 19, 'font-size': 11, 'text-anchor': 'end', fill: S.b, 'font-weight': 700 }, `${S.icon} ${S.label}`));
    g.appendChild(el('text', { x: x + 10, y: y + 39, 'font-size': title.length > 10 ? 12.5 : 14, 'font-weight': 700, fill: '#17202b' }, title));
    (det || '').split('\n').forEach((ln, k) => g.appendChild(el('text', { x: x + 10, y: y + 57 + k * 15, 'font-size': 11.5, fill: '#3a4150' }, ln)));
    svg.appendChild(g);
  }
  host.appendChild(svg);
}
