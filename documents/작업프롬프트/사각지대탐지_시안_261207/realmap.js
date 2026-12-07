// 사각지대 탐지 시안 (261207) — 방법 B: 트윈 요약 맵 밑에 Data_stream 실물 점 지도(위에서 본 그림)를 깐 모습.
// 실제 구현이 아니라 시안용 손그림이다. 점 지도는 가짜로 만든다(결정적 난수).
// 지도 좌표: 원점 = 360 카메라 바로 아래 바닥, x = 360 정면(화면 위), y = 왼쪽(화면 왼쪽). m.

const NS = 'http://www.w3.org/2000/svg';
function el(tag, attrs, text) {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (text != null) e.textContent = text;
  return e;
}

// ── 가짜 장면 (12-03 시안과 같은 방) ─────────────────────────────
const ROOM = { x: [-0.5, 6.5], y: [-3.0, 3.0] };
const FURN = [                                    // 실물: 위에서 본 가구 (점 지도 색)
  { x: [2.0, 3.0], y: [0.5, 2.0], top: [150, 108, 70], name: '책상' },
  { x: [4.75, 5.25], y: [-3.0, -1.75], top: [88, 92, 100], name: '선반' },
  { x: [6.0, 6.5], y: [-0.5, 1.0], top: [120, 136, 152], name: '캐비닛' },
  { x: [1.1, 1.5], y: [1.0, 1.4], top: [60, 60, 66], name: '의자' },
  { x: [3.3, 3.7], y: [-2.4, -2.0], top: [60, 60, 66], name: '의자' },
];
const OCC = [                                     // 트윈 칸: coverage.occupied (진짜 가구)
  { x: [2.0, 3.0], y: [0.5, 2.0] }, { x: [4.75, 5.25], y: [-3.0, -1.75] }, { x: [6.0, 6.5], y: [-0.5, 1.0] },
];
const GHOST = [                                   // 트윈 칸은 장애물인데 실물은 빈 바닥 (먼 바닥이 떠 보임)
  { x: [5.0, 6.0], y: [1.5, 3.0] }, { x: [5.5, 6.5], y: [-1.5, -0.5] },
];
const BLIND = [
  { id: 'A', x: [3.0, 4.5], y: [0.75, 2.25], target: true },
  { id: 'B', x: [5.25, 6.5], y: [-3.0, -2.25] },
];
const CAMS = [
  { name: '360', x: 0, y: 0, pano: true },
  { name: 'camera-02', x: 6.2, y: 2.7, yaw: -135, fov: 87, range: 3.2 },
];
const START = [0.8, -1.5];
const PATH = [[0.8, -1.5], [2.5, -0.6], [4.2, -0.3], [4.9, 0.4]];
const VIEWPT = [4.9, 0.4];

const C = {
  roomLine: '#7d8796', occ: '#4b5563', blind: '#9a6bd8', target: '#7b3fc4', path: '#2d6fd6',
  ghost: '#e07a1f', robot: '#17693b', cam: '#1f2f3f',
};

function lerp(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; }
function along(path, d) {
  for (let i = 1; i < path.length; i++) {
    const L = Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
    if (d <= L) return { p: lerp(path[i - 1], path[i], d / L), yaw: Math.atan2(path[i][1] - path[i - 1][1], path[i][0] - path[i - 1][0]) * 180 / Math.PI, i };
    d -= L;
  }
  return { p: path[path.length - 1], yaw: 0, i: path.length - 1 };
}

// 결정적 난수
let seed = 7;
function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }

const inside = (r, x, y) => x >= r.x[0] && x <= r.x[1] && y >= r.y[0] && y <= r.y[1];

/** 360 에서 본 가림 그림자 — 가구 뒤 쐐기에는 바닥 점이 없다. */
function shadowed(x, y) {
  for (const f of FURN) {
    if (inside(f, x, y)) continue;
    // 원점 → (x,y) 선분이 가구 상자를 지나면 가림
    const steps = 24;
    for (let k = 1; k < steps; k++) {
      const t = k / steps;
      if (inside(f, x * t, y * t)) return true;
    }
  }
  return false;
}

/** 위에서 본 실물 점 지도(5 cm 칸 색)를 캔버스에 그린다. */
function realLayer(P, s, w, h) {
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const g = cv.getContext('2d');
  const cell = 0.05;
  for (let x = ROOM.x[0]; x < ROOM.x[1]; x += cell) {
    for (let y = ROOM.y[0]; y < ROOM.y[1]; y += cell) {
      const cx = x + cell / 2, cy = y + cell / 2;
      const d = Math.hypot(cx, cy);
      let col = null;
      const f = FURN.find((q) => inside(q, cx, cy));
      const wall = cx > ROOM.x[1] - 0.12 || cy < ROOM.y[0] + 0.12 || cy > ROOM.y[1] - 0.12 || cx < ROOM.x[0] + 0.08;
      if (f) {
        const n = 0.85 + rnd() * 0.3;
        col = f.top.map((v) => Math.min(255, v * n));
      } else if (wall) {
        if (rnd() < 0.8) { const v = 150 + rnd() * 40; col = [v, v, v + 6]; }
      } else {
        // 바닥: 멀수록 성기고, 가림 그림자는 비고, 아주 멀면 얼룩(깊이 잡음)
        const keep = Math.max(0.15, 1 - d / 9);
        if (!shadowed(cx, cy) && rnd() < keep) {
          const v = 205 + rnd() * 25 - d * 3;
          col = [v, v - 8, v - 22];
          if (d > 5.6 && rnd() < 0.35) col = [v - 40, v - 46, v - 52];   // 먼 바닥 얼룩
        }
      }
      if (col === null) continue;
      const [px, py] = P(cx + cell / 2, cy + cell / 2);
      g.fillStyle = `rgb(${col.map((v) => Math.round(Math.max(0, v))).join(',')})`;
      g.fillRect(px, py, cell * s + 0.6, cell * s + 0.6);
    }
  }
  return cv.toDataURL();
}

/**
 * 트윈 요약 맵 하나. opts:
 *  real: 실물 바탕 켬, realOpacity: 0~1, cells: 판단 칸(장애물 · 사각지대) 그리기, ghost: 어긋남 표시, small: 접힘 카드
 */
function drawRealMap(host, { w = 760, h = 680, real = true, realOpacity = 0.85, cells = true, ghost = true, small = false, legend = true } = {}) {
  seed = 7;
  const pad = 14, top = small ? 8 : 12, bottom = legend ? 54 : 10;
  const s = Math.min((w - 2 * pad) / (ROOM.y[1] - ROOM.y[0] + 0.4), (h - top - bottom) / (ROOM.x[1] - ROOM.x[0] + 0.4));
  const cx = w / 2, x0 = top + (ROOM.x[1] + 0.2) * s;
  const P = (x, y) => [cx - y * s, x0 - x * s];
  const svg = el('svg', { width: w, height: h, viewBox: `0 0 ${w} ${h}`, 'font-family': 'Malgun Gothic, sans-serif' });
  const defs = el('defs', {});
  const uid = Math.random().toString(36).slice(2, 7);
  const hatch = (id, col, op) => {
    const p = el('pattern', { id, width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
    p.appendChild(el('rect', { width: 6, height: 6, fill: col, 'fill-opacity': op }));
    p.appendChild(el('line', { x1: 0, y1: 0, x2: 0, y2: 6, stroke: col, 'stroke-width': 2.2, 'stroke-opacity': 0.8 }));
    return p;
  };
  defs.appendChild(hatch('hb' + uid, C.blind, 0.18));
  defs.appendChild(hatch('ht' + uid, C.target, 0.22));
  defs.appendChild(hatch('hg' + uid, C.ghost, 0.10));
  const mk = el('marker', { id: 'ar' + uid, viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' });
  mk.appendChild(el('path', { d: 'M0,0 L10,5 L0,10 z', fill: C.cam }));
  defs.appendChild(mk);
  svg.appendChild(defs);
  svg.appendChild(el('rect', { x: 0, y: 0, width: w, height: h, rx: 8, fill: '#fff' }));

  const rect = (r, attrs) => {
    const [ax, ay] = P(r.x[1], r.y[1]), [bx, by] = P(r.x[0], r.y[0]);
    return el('rect', Object.assign({ x: ax, y: ay, width: bx - ax, height: by - ay }, attrs));
  };
  svg.appendChild(rect(ROOM, { fill: '#f7f8fa' }));
  // 실물 바탕
  if (real) svg.appendChild(el('image', { href: realLayer(P, s, w, h), x: 0, y: 0, width: w, height: h, opacity: realOpacity }));
  svg.appendChild(rect(ROOM, { fill: 'none', stroke: C.roomLine, 'stroke-width': 1.5 }));
  if (!real) {
    for (let x = ROOM.x[0]; x <= ROOM.x[1] + 1e-9; x += 0.25) { const [a1, b1] = P(x, ROOM.y[0]), [a2, b2] = P(x, ROOM.y[1]); svg.appendChild(el('line', { x1: a1, y1: b1, x2: a2, y2: b2, stroke: '#eef1f5' })); }
    for (let y = ROOM.y[0]; y <= ROOM.y[1] + 1e-9; y += 0.25) { const [a1, b1] = P(ROOM.x[0], y), [a2, b2] = P(ROOM.x[1], y); svg.appendChild(el('line', { x1: a1, y1: b1, x2: a2, y2: b2, stroke: '#eef1f5' })); }
  }
  // 카메라 시야 (옅게)
  const cam2 = CAMS[1];
  svg.appendChild(fan(P, cam2.x, cam2.y, cam2.yaw, cam2.fov, cam2.range, C.cam, real ? 0.05 : 0.06));

  // 판단 칸: 실물 바탕 위에서는 테두리 위주로 옅게
  if (cells) {
    for (const o of OCC) svg.appendChild(rect(o, real ? { fill: C.occ, 'fill-opacity': 0.18, stroke: C.occ, 'stroke-width': 1.6, 'stroke-dasharray': '5 3' } : { fill: C.occ, 'fill-opacity': 0.85, rx: 2 }));
    for (const gq of GHOST) svg.appendChild(rect(gq, real && ghost ? { fill: `url(#hg${uid})`, stroke: C.ghost, 'stroke-width': 2, 'stroke-dasharray': '6 3' } : { fill: C.occ, 'fill-opacity': real ? 0.18 : 0.85, stroke: real ? C.occ : 'none', 'stroke-dasharray': '5 3' }));
    for (const b of BLIND) {
      svg.appendChild(rect(b, { fill: `url(#${b.target ? 'ht' : 'hb'}${uid})`, stroke: b.target ? C.target : C.blind, 'stroke-width': b.target ? 2.2 : 1.4, 'stroke-opacity': 0.95 }));
      if (b.target) {
        const [fx, fy] = P(b.x[1] + 0.05, b.y[0] + 0.2);
        svg.appendChild(el('line', { x1: fx, y1: fy, x2: fx, y2: fy - 22, stroke: C.target, 'stroke-width': 2 }));
        svg.appendChild(el('path', { d: `M${fx},${fy - 22} l14,5 l-14,5 z`, fill: C.target }));
        if (!small) svg.appendChild(halo(el('text', { x: fx - 4, y: fy - 26, 'text-anchor': 'end', 'font-size': 12.5, 'font-weight': 700, fill: C.target }, `목적지: 사각지대 ${b.id}`)));
      } else if (!small) {
        const [tx, ty] = P(b.x[1], (b.y[0] + b.y[1]) / 2);
        svg.appendChild(halo(el('text', { x: tx, y: ty - 6, 'text-anchor': 'middle', 'font-size': 11, 'font-weight': 700, fill: C.blind }, `사각지대 ${b.id}`)));
      }
    }
    if (real && ghost && !small) {
      const [gx, gy] = P(5.45, 2.2);
      svg.appendChild(halo(el('text', { x: gx, y: gy - 8, 'text-anchor': 'middle', 'font-size': 11, 'font-weight': 700, fill: '#9a3412' }, '실물은 빈 바닥')));
      svg.appendChild(halo(el('text', { x: gx, y: gy + 7, 'text-anchor': 'middle', 'font-size': 10.5, fill: '#9a3412' }, '트윈 칸은 장애물')));
    }
  }

  // 가구 이름 (실물 바탕일 때)
  if (real && !small) {
    for (const f of FURN) {
      const [tx, ty] = P((f.x[0] + f.x[1]) / 2, (f.y[0] + f.y[1]) / 2);
      svg.appendChild(el('text', { x: tx, y: ty + 4, 'text-anchor': 'middle', 'font-size': f.name === '의자' ? 9.5 : 10.5, fill: '#fff', 'font-weight': 700 }, f.name));
    }
  }

  // 경로 · 지나온 길
  const at = along(PATH, 1.25);
  const line = (pts, attrs) => el('polyline', Object.assign({ points: pts.map((q) => P(q[0], q[1]).join(',')).join(' '), fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, attrs));
  svg.appendChild(line([...PATH.slice(0, at.i), at.p], { stroke: '#fff', 'stroke-width': 6, 'stroke-opacity': 0.8 }));
  svg.appendChild(line([...PATH.slice(0, at.i), at.p], { stroke: C.robot, 'stroke-width': 3, 'stroke-dasharray': '2 4' }));
  svg.appendChild(line([at.p, ...PATH.slice(at.i)], { stroke: '#fff', 'stroke-width': 6, 'stroke-opacity': 0.8 }));
  svg.appendChild(line([at.p, ...PATH.slice(at.i)], { stroke: C.path, 'stroke-width': 3.2 }));
  // 관측 지점
  const [vx, vy] = P(VIEWPT[0], VIEWPT[1]);
  svg.appendChild(el('circle', { cx: vx, cy: vy, r: 6, fill: '#fff', stroke: C.target, 'stroke-width': 2 }));
  const [lx, ly] = P(4.3, 1.0);
  svg.appendChild(el('line', { x1: vx, y1: vy, x2: lx, y2: ly, stroke: C.target, 'stroke-width': 1.6, 'marker-end': `url(#ar${uid})` }));
  if (!small) svg.appendChild(halo(el('text', { x: vx + 9, y: vy + 4, 'font-size': 11, fill: C.target, 'font-weight': 700 }, '관측 지점')));
  // 카메라
  for (const c of CAMS) {
    const [px, py] = P(c.x, c.y);
    if (c.pano) {
      svg.appendChild(el('circle', { cx: px, cy: py, r: 8, fill: '#fff', stroke: C.cam, 'stroke-width': 2 }));
      svg.appendChild(el('circle', { cx: px, cy: py, r: 3, fill: C.cam }));
      svg.appendChild(el('line', { x1: px, y1: py - 9, x2: px, y2: py - 30, stroke: C.cam, 'stroke-width': 1.4, 'marker-end': `url(#ar${uid})` }));
      if (!small) svg.appendChild(halo(el('text', { x: px + 12, y: py + 14, 'font-size': 11.5, 'font-weight': 700, fill: C.cam }, '원점 (360)')));
    } else {
      svg.appendChild(tri(P, c.x, c.y, c.yaw, 9, C.cam));
      if (!small) svg.appendChild(halo(el('text', { x: px - 12, y: py + 4, 'font-size': 11, fill: C.cam, 'text-anchor': 'end', 'font-weight': 700 }, c.name)));
    }
  }
  // 로봇
  const [sx, sy] = P(START[0], START[1]);
  svg.appendChild(el('circle', { cx: sx, cy: sy, r: 4, fill: '#fff', stroke: C.robot, 'stroke-width': 1.5 }));
  if (!small) svg.appendChild(halo(el('text', { x: sx + 7, y: sy + 14, 'font-size': 10.5, fill: C.robot }, '출발')));
  svg.appendChild(fan(P, at.p[0], at.p[1], at.yaw, 120, 1.0, C.robot, 0.14));
  svg.appendChild(tri(P, at.p[0], at.p[1], at.yaw, 11, C.robot));
  const [rx, ry] = P(at.p[0], at.p[1]);
  svg.appendChild(halo(el('text', { x: rx + 14, y: ry + 16, 'font-size': small ? 10.5 : 12, 'font-weight': 700, fill: C.robot }, 'robot1')));

  // 축척
  const by = h - bottom + 2;
  if (!small) {
    svg.appendChild(el('line', { x1: w - pad - s, y1: by - 10, x2: w - pad, y2: by - 10, stroke: '#3a4150', 'stroke-width': 2 }));
    svg.appendChild(el('text', { x: w - pad - s / 2, y: by - 14, 'text-anchor': 'middle', 'font-size': 10, fill: '#3a4150' }, '1 m'));
  }
  // 범례
  if (legend) {
    const items = [
      ['real', '실물 점 지도'], ['occ', '장애물 칸'], ['ghost', '어긋남'], ['blind', '사각지대'], ['target', '목적지'],
      ['path', '계획 경로'], ['robot', '지나온 길'],
    ];
    let lx2 = pad, ly2 = h - 30;
    for (const [k, label] of items) {
      const wdt = 26 + label.length * 12.5;
      if (lx2 + wdt > w - pad) { lx2 = pad; ly2 += 17; }
      if (k === 'path' || k === 'robot') svg.appendChild(el('line', { x1: lx2, y1: ly2 - 4, x2: lx2 + 12, y2: ly2 - 4, stroke: C[k], 'stroke-width': 3, 'stroke-dasharray': k === 'robot' ? '2 3' : '' }));
      else if (k === 'real') {
        for (let q = 0; q < 9; q++) svg.appendChild(el('rect', { x: lx2 + (q % 3) * 4, y: ly2 - 10 + Math.floor(q / 3) * 4, width: 4, height: 4, fill: ['#d6cbb6', '#c9bea8', '#96714b'][q % 3] }));
      } else svg.appendChild(el('rect', { x: lx2, y: ly2 - 10, width: 12, height: 12, rx: 2, fill: k === 'occ' ? C.occ : `url(#${k === 'target' ? 'ht' : k === 'ghost' ? 'hg' : 'hb'}${uid})`, 'fill-opacity': k === 'occ' ? 0.25 : 1, stroke: C[k], 'stroke-dasharray': k === 'occ' || k === 'ghost' ? '3 2' : '' }));
      svg.appendChild(el('text', { x: lx2 + 16, y: ly2, 'font-size': 11, fill: '#3a4150' }, label));
      lx2 += wdt;
    }
  }
  host.appendChild(svg);
}

/** 실물 바탕 위에서도 읽히게 글자에 흰 테두리. */
function halo(t) {
  t.setAttribute('paint-order', 'stroke');
  t.setAttribute('stroke', '#fff');
  t.setAttribute('stroke-width', '3.2');
  t.setAttribute('stroke-linejoin', 'round');
  return t;
}

function tri(P, x, y, yawDeg, r, col) {
  const a = yawDeg * Math.PI / 180;
  const pts = [[0, 1.3], [-0.75, -0.8], [0.75, -0.8]].map(([u, v]) => {
    const dx = Math.cos(a) * v - Math.sin(a) * u, dy = Math.sin(a) * v + Math.cos(a) * u;
    const [px, py] = P(x, y);
    return [px - dy * r, py - dx * r];
  });
  return el('polygon', { points: pts.map((p) => p.join(',')).join(' '), fill: col, stroke: '#fff', 'stroke-width': 1.5 });
}

function fan(P, x, y, yawDeg, fovDeg, range, col, op) {
  const pts = [P(x, y)];
  for (let k = 0; k <= 16; k++) {
    const a = (yawDeg - fovDeg / 2 + fovDeg * k / 16) * Math.PI / 180;
    pts.push(P(x + Math.cos(a) * range, y + Math.sin(a) * range));
  }
  return el('polygon', { points: pts.map((p) => p.join(',')).join(' '), fill: col, 'fill-opacity': op, stroke: col, 'stroke-opacity': op * 3 });
}
