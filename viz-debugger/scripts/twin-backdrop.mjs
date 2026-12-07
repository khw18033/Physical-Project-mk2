/**
 * scripts/twin-backdrop.mjs (261207 신설 — 트윈 요약 맵의 실물 바탕)
 *
 * **data_stream 트윈 지도의 snapshot 점을 위에서 본 칸 그림으로 줄인다.** 순수 함수라 검사(`verify:twin-backdrop`)가 그대로 부른다.
 *
 * 점 모양은 data_stream `core.py` 와 같다: `geometry.blocks_added[]` 의 `points_b64` = float16 xyz(블록 원점 기준, 블록 = 1 m),
 * `colors_b64` = uint8 rgb, 지도 좌표 = key × 1 m + 상대 좌표(`core.decode_blocks`). 지도 틀은 z 위, 바닥 z = 0.
 *
 * 칸마다 **가장 높은 점**(천장 · 조명을 빼려고 `zMax` 2.0 m 아래만)의 색과 높이를 남긴다 — 위에서 내려다본 모습이다.
 * 높이는 칸 하나에 한 바이트: 0 = 점 없음, 그 밖 = 1 + round((z + 0.1) × 100) (−0.1 ~ 2.44 m, 1 cm 단위).
 * 결과 `data` 는 칸마다 RGBH 네 바이트를 base64 로. 칸 순서는 coverage 와 같은 행 우선 `iy * nx + ix`.
 *
 * 2.0 m 는 data_stream `coverage.py` 의 장애물 띠 위 끝과 같다(그 위는 천장이라 통행과 무관하다).
 */

export const BACKDROP_CELL_M = 0.05;
export const BACKDROP_Z_MAX = 2.0;
export const BACKDROP_Z_MIN = -0.3;
/** 원점에서 이보다 먼 점은 버린다 — 잘못된 점 하나가 수 km 격자를 만들지 않게(data_stream `occupancy.MAX_CELLS` 와 같은 뜻). */
export const BACKDROP_REACH_M = 15;
const BLOCK_M = 1.0;

/** float16 비트 → 수. */
export function halfToFloat(h) {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const f = h & 0x3ff;
  if (e === 0) return s * 2 ** -14 * (f / 1024);
  if (e === 31) return f ? NaN : s * Infinity;
  return s * 2 ** (e - 15) * (1 + f / 1024);
}

/** 수 → float16 비트 (가짜 트윈 · 검사용). 반올림은 가장 가까운 쪽. */
export function floatToHalf(v) {
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  f32[0] = v;
  const x = u32[0];
  const sign = (x >> 16) & 0x8000;
  let exp = ((x >> 23) & 0xff) - 127 + 15;
  let mant = x & 0x7fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant |= 0x800000;
    const shift = 14 - exp;
    let h = mant >> shift;
    if ((mant >> (shift - 1)) & 1) h += 1;
    return sign | h;
  }
  if (exp >= 31) return sign | 0x7c00;
  let h = sign | (exp << 10) | (mant >> 13);
  if (mant & 0x1000) h += 1;
  return h;
}

/** 높이(m) ↔ 바이트. */
export const heightByte = (z) => Math.max(1, Math.min(255, 1 + Math.round((z + 0.1) * 100)));
export const byteHeight = (b) => (b === 0 ? null : (b - 1) / 100 - 0.1);

/** snapshot 메시지의 블록 → `[{ xyz: Float32Array, rgb: Uint8Array, n }]`. 모양이 아닌 블록은 건너뛴다. */
export function decodeBlocks(msg) {
  const out = [];
  const blocks = msg?.geometry?.blocks_added;
  if (!Array.isArray(blocks)) return out;
  for (const b of blocks) {
    if (b === null || typeof b !== 'object' || !Array.isArray(b.key) || b.key.length !== 3 || typeof b.points_b64 !== 'string' || typeof b.colors_b64 !== 'string') continue;
    const pts = Buffer.from(b.points_b64, 'base64');
    const rgb = Buffer.from(b.colors_b64, 'base64');
    const n = Math.floor(pts.length / 6);
    if (n === 0 || rgb.length < n * 3) continue;
    const xyz = new Float32Array(n * 3);
    for (let i = 0; i < n * 3; i += 1) xyz[i] = halfToFloat(pts.readUInt16LE(i * 2)) + Number(b.key[i % 3]) * BLOCK_M;
    out.push({ xyz, rgb: new Uint8Array(rgb.buffer, rgb.byteOffset, n * 3), n });
  }
  return out;
}

/**
 * snapshot → 위에서 본 칸 그림. 점이 하나도 없으면 null.
 * @returns {{ mapId: string|null, tsMs: number|null, cell: number, x0: number, y0: number, nx: number, ny: number, points: number, data: string } | null}
 */
export function rasterizeSnapshot(msg, { cell = BACKDROP_CELL_M, zMax = BACKDROP_Z_MAX, zMin = BACKDROP_Z_MIN, reach = BACKDROP_REACH_M } = {}) {
  const blocks = decodeBlocks(msg);
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity, used = 0;
  const keep = (x, y, z) => Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && z <= zMax && z >= zMin && Math.abs(x) <= reach && Math.abs(y) <= reach;
  for (const b of blocks) {
    for (let i = 0; i < b.n; i += 1) {
      const x = b.xyz[i * 3], y = b.xyz[i * 3 + 1], z = b.xyz[i * 3 + 2];
      if (!keep(x, y, z)) continue;
      used += 1;
      if (x < xMin) xMin = x; if (x > xMax) xMax = x;
      if (y < yMin) yMin = y; if (y > yMax) yMax = y;
    }
  }
  if (used === 0) return null;
  const x0 = Math.floor(xMin / cell) * cell;
  const y0 = Math.floor(yMin / cell) * cell;
  const nx = Math.floor((xMax - x0) / cell) + 1;
  const ny = Math.floor((yMax - y0) / cell) + 1;
  const top = new Float32Array(nx * ny).fill(-Infinity);
  const out = Buffer.alloc(nx * ny * 4);
  for (const b of blocks) {
    for (let i = 0; i < b.n; i += 1) {
      const x = b.xyz[i * 3], y = b.xyz[i * 3 + 1], z = b.xyz[i * 3 + 2];
      if (!keep(x, y, z)) continue;
      const ix = Math.min(nx - 1, Math.floor((x - x0) / cell));
      const iy = Math.min(ny - 1, Math.floor((y - y0) / cell));
      const k = iy * nx + ix;
      if (z <= top[k]) continue;
      top[k] = z;
      out[k * 4] = b.rgb[i * 3];
      out[k * 4 + 1] = b.rgb[i * 3 + 1];
      out[k * 4 + 2] = b.rgb[i * 3 + 2];
      out[k * 4 + 3] = heightByte(z);
    }
  }
  const round = (v) => Math.round(v * 1000) / 1000;
  return {
    mapId: typeof msg.map_id === 'string' ? msg.map_id : null,
    tsMs: typeof msg.ts_ms === 'number' ? msg.ts_ms : null,
    cell, x0: round(x0), y0: round(y0), nx, ny, points: used, data: out.toString('base64'),
  };
}

/** 블록 하나 만들기 (가짜 트윈 · 검사용) — 점 `[[x, y, z, r, g, b], …]` 를 1 m 블록으로 묶는다. */
export function encodeBlocks(points, src = 'cam360') {
  const groups = new Map();
  for (const p of points) {
    const key = [Math.floor(p[0]), Math.floor(p[1]), Math.floor(p[2])];
    const k = key.join(',');
    if (!groups.has(k)) groups.set(k, { key, pts: [] });
    groups.get(k).pts.push(p);
  }
  return [...groups.values()].map(({ key, pts }) => {
    const xyz = Buffer.alloc(pts.length * 6);
    const rgb = Buffer.alloc(pts.length * 3);
    pts.forEach((p, i) => {
      for (let a = 0; a < 3; a += 1) xyz.writeUInt16LE(floatToHalf(p[a] - key[a]), (i * 3 + a) * 2);
      rgb[i * 3] = p[3]; rgb[i * 3 + 1] = p[4]; rgb[i * 3 + 2] = p[5];
    });
    return { key, n: pts.length, points_b64: xyz.toString('base64'), colors_b64: rgb.toString('base64'), src };
  });
}
