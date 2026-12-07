/**
 * scripts/vision-stream-relay.mjs (261001 신설 — 객체 탐지 추론 스트림)
 *
 * **스트림 서버(`server_stream_multi_source.py`)를 브라우저가 읽을 수 있게 옮겨 주는 창구.** 개발 서버와 미리보기
 * 서버에 미들웨어로 붙는다(`vite.config.ts`) — 자율주행 AI 중계(`autodrive-ai-relay.mjs`)와 같은 자리다.
 *
 * ## 왜 필요한가 (261001 실측 · sysai-server2)
 *
 *   GET /health            application/json — **`Access-Control-Allow-Origin` 이 없다.** 브라우저 fetch 가 막힌다
 *   GET /vision?model=<m>  비전 오버레이 MJPEG. `<img>` 로는 그대로 뜬다 — **끝나지 않는 응답**이라 접힌 카드에
 *                          걸어 두면 카드 수만큼 연결이 열려 있다
 *   GET /stream            원본 MJPEG. 위와 같다
 *
 * 서버 코드는 고치지 않기로 했다(261001 지시). 그래서 둘을 옮긴다. **값은 손대지 않는다** — 받은 바이트 그대로다.
 *
 *   GET /vision-stream/health?base=<http://host:port>               → <base>/health 한 번
 *   GET /vision-stream/frame?base=<http://host:port>&model=<모델>   → <base>/vision?model=<모델> 의 **첫 JPEG 한 장**
 *   GET /vision-stream/frame?base=<http://host:port>                → <base>/stream 의 첫 JPEG 한 장 (원본)
 *
 * 포트가 곧 소스다(10001 cam360 · 10002 drone · 10003 robot1 · 10004 ep-001 — 261124 옛 robot2). 어느 포트인지는 화면(연결 관리)이
 * 정하므로 `base` 로 받는다. 이 창구가 **아무 데나 두드리는 통로**가 되지 않게 경로는 위 둘만 열고, `base` 는 경로 없는
 * http 주소만 받는다. 응답에 `X-Vision-Relay: 1` 을 붙인다 — 화면이 「중계가 없는 서버(정적 빌드)」와 「중계가 옮긴
 * 실패」를 가른다.
 *
 * Redis(6380)는 서버 안(127.0.0.1)에서만 듣는다(261001 실측 — 테일넷 주소로 거절). 그래서 검출 하나하나의 JSON 과
 * 원본 프레임 ID(`source_id`)는 여기서 못 받는다 — 화면이 「요약만」이라고 적는다.
 *
 * **261124 — 셋째 경로 `latest`.** 이제 Redis 가 테일넷 IP 에도 묶인다(data_stream 배포 가이드 9장). 객체 탐지 상태판이
 * 「지정 탐지가 무엇을 찾나」를 보려고 `vision_stream:<소스>:<모델>` 의 **마지막 한 건만** 읽는다(`vision-redis-latest.mjs`).
 *
 *   GET /vision-stream/latest?redis=<redis://host:port>&source=<소스>&model=<모델>   → 작은 요약 JSON
 *
 * `redis` 는 경로 없는 `redis://host:port` 만, 소스 · 모델은 이름표 모양만 받는다. 보내는 명령은 XREVRANGE 하나다.
 *
 * **261125 — 넷째 경로 `placement`.** 객체 탐지 상태판이 「모델이 어느 장치에서 도나」를 보려고 data_stream 오케스트레이터의
 * `orchestration_stream`(가장 최근 배치표) · `node_resource_stream`(노드 하드웨어 · 사용량)을 읽는다(`vision-redis-placement.mjs`).
 *
 *   GET /vision-stream/placement?redis=<redis://host:port>   → `{ plan, nodes }` 요약 JSON
 *
 * 키는 그 두 스트림으로 고정이라 쿼리로 받지 않는다.
 *
 * **261203 — 다섯째 경로 `twin`.** 사각지대 탐지 임무와 「트윈 요약 맵」 노드가 data_stream 디지털 트윈 러너의
 * `twin_stream:<구역>` 에서 kind 마다 최신 한 건을 받는다(`twin-redis-latest.mjs`). 런처는 구역을 `twin` 으로 띄운다.
 *
 *   GET /vision-stream/twin?redis=<redis://host:port>&zone=<구역>   → `{ map, coverage, labels, hud, robots, proposal, confirmed, … }` 요약 JSON
 *
 * **261207 — 여섯째 · 일곱째 경로.** 트윈 요약 맵의 실물 바탕과 맵 확정 명령.
 *
 *   GET  /vision-stream/twin-backdrop?redis=…&zone=…[&since=<id>]   → 위에서 본 5 cm 칸 그림(`twin-backdrop.mjs`). since 가 같으면 `{ same }`
 *   POST /vision-stream/twin-map-cmd?redis=…&zone=…  몸통 {cmd, map_id, by, note, expect_work_saved_at_ms}
 *        → `twin_map_cmd:<구역>` 에 XADD 한 번(`twin-map-cmd.mjs`). **이 창구에서 Redis 에 쓰는 유일한 경로다.** 다른 경로는 GET 만 받는다.
 */

import { KEY_PART, readLatest } from './vision-redis-latest.mjs';
import { readPlacement } from './vision-redis-placement.mjs';
import { readTwin, readTwinBackdrop } from './twin-redis-latest.mjs';
import { mapCmdKey, sendMapCmd, validateMapCmd } from './twin-map-cmd.mjs';

import { firstJpeg } from './autodrive-ai-relay.mjs';

export const VISION_RELAY_URL = '/vision-stream';
const KINDS = ['health', 'frame', 'latest', 'placement', 'twin', 'twin-backdrop', 'twin-map-cmd'];
/** 명령 몸통 상한 — 명령은 짧은 JSON 하나다. */
const MAX_CMD_BODY = 4096;

const MODEL = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_FRAME_READ = 8 * 1024 * 1024;
const HEALTH_TIMEOUT_MS = 3000;
const FRAME_TIMEOUT_MS = 5000;

/**
 * 요청 주소 → 옮길 곳. 형식이 안 맞으면 `{ error }`, 이 창구의 경로가 아니면 null. **순수 함수**라 검사가 그대로 부른다.
 * @param {string} url  `req.url` (쿼리 포함)
 */
export function visionRelayTarget(url) {
  const [path, query = ''] = String(url).split('?');
  if (!path.startsWith(`${VISION_RELAY_URL}/`)) return null;
  const kind = path.slice(VISION_RELAY_URL.length + 1);
  if (!KINDS.includes(kind)) return { error: `열린 경로는 ${KINDS.join(', ')} 뿐입니다` };
  const params = new URLSearchParams(query);
  if (kind === 'latest') return redisTarget(params);
  if (kind === 'twin' || kind === 'twin-backdrop' || kind === 'twin-map-cmd') {
    const got = redisAddress(params);
    if ('error' in got) return got;
    const zone = params.get('zone') ?? 'twin';
    if (!KEY_PART.test(zone)) return { error: '구역 이름 형식이 아닙니다' };
    if (kind === 'twin-map-cmd') return { kind, ...got, key: mapCmdKey(zone) };
    const since = params.get('since');
    if (kind === 'twin-backdrop' && since !== null && !/^\d{1,20}-\d{1,20}$/.test(since)) return { error: 'since 형식이 아닙니다' };
    return { kind, ...got, key: `twin_stream:${zone}`, ...(kind === 'twin-backdrop' ? { since } : {}) };
  }
  if (kind === 'placement') {
    const got = redisAddress(params);
    return 'error' in got ? got : { kind, ...got };
  }
  let base;
  try { base = new URL(params.get('base') ?? ''); } catch { return { error: 'base 가 주소가 아닙니다' }; }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') return { error: 'base 는 http(s) 만 받습니다' };
  if (base.username !== '' || base.password !== '' || (base.pathname !== '/' && base.pathname !== '') || base.search !== '' || base.hash !== '') {
    return { error: 'base 는 경로/쿼리 없는 주소(http://host:port)여야 합니다' };
  }
  const origin = base.origin;
  if (kind === 'health') return { kind, upstream: `${origin}/health` };
  const model = params.get('model');
  if (model === null || model === '') return { kind, model: null, upstream: `${origin}/stream` };
  if (!MODEL.test(model)) return { error: '모델 이름 형식이 아닙니다' };
  return { kind, model, upstream: `${origin}/vision?model=${encodeURIComponent(model)}` };
}

/** `redis` 쿼리 → `{ host, port }`. 형식이 안 맞으면 `{ error }`. */
function redisAddress(params) {
  let redis;
  try { redis = new URL(params.get('redis') ?? ''); } catch { return { error: 'redis 가 주소가 아닙니다' }; }
  if (redis.protocol !== 'redis:') return { error: 'redis 는 redis://host:port 만 받습니다' };
  if (redis.username !== '' || redis.password !== '' || (redis.pathname !== '/' && redis.pathname !== '') || redis.search !== '' || redis.hash !== '' || redis.hostname === '') {
    return { error: 'redis 는 경로/계정 없는 redis://host:port 여야 합니다' };
  }
  const port = redis.port === '' ? 6379 : Number(redis.port);
  return { host: redis.hostname.replace(/^[|]$/g, ''), port };
}

/** `latest` 의 Redis 주소 · 키. 형식이 안 맞으면 `{ error }`. */
function redisTarget(params) {
  const address = redisAddress(params);
  if ('error' in address) return address;
  const source = params.get('source') ?? '';
  const model = params.get('model') ?? '';
  if (!KEY_PART.test(source) || !KEY_PART.test(model)) return { error: '소스, 모델 이름 형식이 아닙니다' };
  return { kind: 'latest', ...address, key: `vision_stream:${source}:${model}` };
}

function send(res, status, body, type) {
  res.statusCode = status;
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Vision-Relay', '1');
  res.end(body);
}

function fail(res, status, message) {
  send(res, status, JSON.stringify({ error: message }), 'application/json; charset=utf-8');
}

async function relayHealth(res, upstream, fetcher) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), HEALTH_TIMEOUT_MS);
  try {
    const response = await fetcher(upstream, { signal: abort.signal });
    const body = Buffer.from(await response.arrayBuffer());
    send(res, response.status, body, response.headers.get('content-type') ?? 'application/json');
  } catch (error) {
    fail(res, 502, `스트림 서버에 닿지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function relayFrame(res, upstream, fetcher) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), FRAME_TIMEOUT_MS);
  try {
    const response = await fetcher(upstream, { signal: abort.signal });
    if (!response.ok || response.body === null) {
      // 서버는 결과가 없는 모델에 404 와 JSON 사유를 준다 — 그 사유를 그대로 옮긴다.
      let said = '';
      try { said = (await response.text()).slice(0, 300); } catch { said = ''; }
      fail(res, 502, `스트림 서버가 ${response.status} 로 답했습니다${said === '' ? '' : ` - ${said}`}`);
      return;
    }
    const boundary = /boundary=([^;]+)/i.exec(response.headers.get('content-type') ?? '')?.[1]?.trim().replace(/^"|"$/g, '') ?? null;
    const reader = response.body.getReader();
    let bytes = Buffer.alloc(0);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes = Buffer.concat([bytes, Buffer.from(value)]);
      const jpeg = firstJpeg(bytes, boundary);
      if (jpeg !== null) {
        send(res, 200, Buffer.from(jpeg), 'image/jpeg');
        return;
      }
      if (bytes.length > MAX_FRAME_READ) break;
    }
    fail(res, 502, '스트림에서 JPEG 한 장을 못 찾았습니다');
  } catch (error) {
    // 서버는 모델 이름을 주면 결과가 없어도 200 으로 열어 두고 기다린다(261001 실측) — 그래서 시간 초과가 「결과 없음」이다.
    fail(res, 504, abort.signal.aborted
      ? `${FRAME_TIMEOUT_MS / 1000}초 안에 한 장이 안 왔습니다. 그 모델(또는 원본)에 아직 결과가 없을 수 있습니다`
      : `영상을 못 받았습니다: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
    // **끝나지 않는 응답이다** — 한 장을 받았으면 반드시 끊는다.
    abort.abort();
  }
}

async function relayLatest(res, target, reader) {
  try {
    const got = await reader({ host: target.host, port: target.port, key: target.key });
    send(res, 200, JSON.stringify(got), 'application/json; charset=utf-8');
  } catch (error) {
    fail(res, 502, `Redis 를 못 읽었습니다: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function relayPlacement(res, target, placementReader) {
  try {
    const got = await placementReader({ host: target.host, port: target.port });
    send(res, 200, JSON.stringify(got), 'application/json; charset=utf-8');
  } catch (error) {
    fail(res, 502, `Redis 를 못 읽었습니다: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function relayTwin(res, target, twinReader) {
  try {
    const got = await twinReader({ host: target.host, port: target.port, key: target.key });
    send(res, 200, JSON.stringify(got), 'application/json; charset=utf-8');
  } catch (error) {
    fail(res, 502, `Redis 를 못 읽었습니다: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function relayBackdrop(res, target, backdropReader) {
  try {
    const got = await backdropReader({ host: target.host, port: target.port, key: target.key, since: target.since ?? null });
    send(res, 200, JSON.stringify(got), 'application/json; charset=utf-8');
  } catch (error) {
    fail(res, 502, `Redis 를 못 읽었습니다: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 몸통을 읽는다 — 상한을 넘으면 null. 검사는 `req.body`(글)를 줄 수 있다. */
function readBody(req) {
  if (typeof req.body === 'string') return Promise.resolve(req.body.length > MAX_CMD_BODY ? null : req.body);
  return new Promise((resolve) => {
    let size = 0;
    const parts = [];
    req.on('data', (chunk) => { size += chunk.length; if (size <= MAX_CMD_BODY) parts.push(chunk); });
    req.on('end', () => resolve(size > MAX_CMD_BODY ? null : Buffer.concat(parts).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

async function relayMapCmd(req, res, target, cmdSender) {
  const raw = await readBody(req);
  if (raw === null) { fail(res, 413, '명령이 너무 깁니다'); return; }
  let body;
  try { body = JSON.parse(raw); } catch { fail(res, 400, '명령이 JSON 이 아닙니다'); return; }
  const got = validateMapCmd(body);
  if ('error' in got) { fail(res, 400, got.error); return; }
  try {
    const id = await cmdSender({ host: target.host, port: target.port, key: target.key, cmd: got.cmd });
    send(res, 200, JSON.stringify({ ok: true, id, key: target.key, cmd: got.cmd }), 'application/json; charset=utf-8');
  } catch (error) {
    fail(res, 502, `Redis 에 명령을 못 넣었습니다: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * 미들웨어 본체. `fetcher` · `reader` · `placementReader` · `twinReader` 는 검사가 갈아 끼운다.
 * 261207 — 뒤의 `extra` 로 바탕 읽기(`backdropReader`) · 명령 보내기(`cmdSender`)도 갈아 끼운다.
 */
export function handleVisionStream(req, res, next, fetcher = globalThis.fetch, reader = readLatest, placementReader = readPlacement, twinReader = readTwin,
  { backdropReader = readTwinBackdrop, cmdSender = sendMapCmd } = {}) {
  const target = visionRelayTarget(req.url ?? '');
  if (target === null) return next();
  const method = req.method ?? 'GET';
  if ('error' in target) { fail(res, 400, target.error); return undefined; }
  if (target.kind === 'twin-map-cmd') {
    if (method !== 'POST') { fail(res, 405, '맵 확정 명령은 POST 만 받습니다'); return undefined; }
    return relayMapCmd(req, res, target, cmdSender);
  }
  if (method !== 'GET') { fail(res, 405, 'GET 만 받습니다'); return undefined; }
  if (target.kind === 'twin-backdrop') return relayBackdrop(res, target, backdropReader);
  if (target.kind === 'latest') return relayLatest(res, target, reader);
  if (target.kind === 'placement') return relayPlacement(res, target, placementReader);
  if (target.kind === 'twin') return relayTwin(res, target, twinReader);
  return target.kind === 'health'
    ? relayHealth(res, target.upstream, fetcher)
    : relayFrame(res, target.upstream, fetcher);
}

export function visionStreamRelay() {
  // 아무것도 돌려주지 않는다 — 이유는 `autodrive-ai-relay.mjs` 의 같은 자리에 적어 두었다.
  const use = (server) => { server.middlewares.use((req, res, next) => { void handleVisionStream(req, res, next); }); };
  return {
    name: 'vision-stream-relay',
    configureServer: use,
    configurePreviewServer: use,
  };
}
