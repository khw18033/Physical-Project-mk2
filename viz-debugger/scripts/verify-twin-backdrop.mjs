// verify:twin-backdrop (261207 신설 — 사각지대 탐지 실물 바탕 · 맵 확정 명령)
//
// **Data_stream 점 지도를 위에서 본 칸 그림으로 줄여 요약 맵 밑에 깔고, 맵 확정 · 거절을 twin_map_cmd 로 보내는가.**
//
// 막으려는 실패:
//  1. float16 점을 잘못 풀어 그림이 어긋난다 · 천장이 바닥을 덮는다(가장 높은 점 고르기에 천장 자르기가 없다).
//  2. 바탕을 매번 통째로 보낸다(같은 snapshot 이면 `same` 만) · snapshot 이 없는 스트림을 묻는 때마다 200 건씩 넘긴다.
//  3. 어긋난 칸(트윈은 장애물, 점은 바닥 가까이)을 못 잡는다 · 진짜 가구를 어긋났다고 한다.
//  4. 명령 창구가 GET 으로도 쓴다 · 다른 경로가 POST 를 받는다 · 모양 검사 없이 XADD 한다 · 몸통 상한이 없다.
//  5. map_proposal · map_confirmed 가 요약 창구에서 빠진다.
//  6. 임무 이력에 싣는 바탕이 커서 progress.json 이 부푼다 · 다시보기에서 그 시각의 바탕을 못 고른다.

import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const load = (...p) => import(pathToFileURL(join(root, ...p)).href);

const { MockStream, startRedisMock, sceneMessages, mockScene, driftScene, DRIFT_ZONE } = await load('scripts', 'twin-stream-mock.mjs');
const bk = await load('scripts', 'twin-backdrop.mjs');
const { readTwin, readTwinBackdrop, slimTwinMessage, BACKDROP_RESCAN_MS } = await load('scripts', 'twin-redis-latest.mjs');
const { validateMapCmd, mapCmdKey, mapCmdCommand, sendMapCmd } = await load('scripts', 'twin-map-cmd.mjs');
const { visionRelayTarget, handleVisionStream } = await load('scripts', 'vision-stream-relay.mjs');
const { twinSummary } = await load('src', 'blindspot', 'twinSummary.ts');
const tb = await load('src', 'blindspot', 'twinBackdrop.ts');
const { backdropAt } = await load('src', 'blindspot', 'blindTrack.ts');

const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

// ── 1. 점 풀기 · 칸 그림 ───────────────────────────────────────────────
{
  for (const v of [0, 0.5, -0.25, 0.123, 0.999, -0.7]) {
    const back = bk.halfToFloat(bk.floatToHalf(v));
    check(Math.abs(back - v) < 1e-3, `float16 왕복이 틀렸다: ${v} → ${back}`);
  }
  check(bk.byteHeight(bk.heightByte(0.8)) === 0.8 && bk.byteHeight(0) === null, '높이 바이트 왕복이 틀렸다');
  const pts = [
    [0.02, 0.02, 0.0, 200, 0, 0], // 바닥(빨강)
    [0.03, 0.03, 0.8, 0, 200, 0], // 같은 칸 책상(초록) — 이게 남아야
    [0.03, 0.04, 2.6, 0, 0, 200], // 천장 — 잘려야
    [1.27, -0.33, 0.1, 9, 9, 9],
  ];
  const r = bk.rasterizeSnapshot({ map_id: 'm1', ts_ms: 5, geometry: { blocks_added: bk.encodeBlocks(pts) } });
  check(r !== null && r.points === 3 && r.mapId === 'm1', `칸 그림 점 수 · 지도 이름이 틀렸다: ${JSON.stringify(r && { points: r.points, mapId: r.mapId })}`);
  const bytes = Buffer.from(r.data, 'base64');
  const at = (x, y) => { const ix = Math.floor((x - r.x0) / r.cell + 1e-9), iy = Math.floor((y - r.y0) / r.cell + 1e-9); return [...bytes.subarray((iy * r.nx + ix) * 4, (iy * r.nx + ix) * 4 + 4)]; };
  const c0 = at(0.02, 0.02);
  check(c0[1] === 200 && c0[2] === 0 && Math.abs(bk.byteHeight(c0[3]) - 0.8) < 0.01, `같은 칸에서 가장 높은 점(천장 아래)을 안 골랐다: ${c0}`);
  check(bytes.length === r.nx * r.ny * 4 && r.nx === Math.floor((1.27 - r.x0) / 0.05) + 1, `칸 그림 크기가 틀렸다: ${r.nx}×${r.ny}`);
  check(bk.rasterizeSnapshot({ geometry: { blocks_added: [] } }) === null && bk.rasterizeSnapshot({}) === null, '점 없는 snapshot 에 그림을 만든다');
}

// ── 2. 창구 읽기 · 어긋난 칸 ────────────────────────────────────────────
const stream = new MockStream();
const key = 'twin_stream:twin';
const log = [];
const added = [];
const server = await startRedisMock({ port: 0, streams: new Map([[key, stream]]), log, onAdd: (k, data, id) => added.push({ k, data, id }) });
const port = server.address().port;
const empty = new MockStream();
const emptyServer = await startRedisMock({ port: 0, streams: new Map([[key, empty]]), log: [] });
let firstRaster;
try {
  const base = 1_800_000_000_000;
  const scene = driftScene();
  for (let t = 0; t < 6; t += 1) {
    const { all, coverage } = sceneMessages({ scene, t, seq: t });
    for (const msg of all) if (msg.kind !== 'snapshot' || t % 2 === 0) stream.add(msg, base + t * 1000);
    if (t === 0) stream.add(coverage, base + 500);
  }
  stream.add({ schema: 'twin/1', kind: 'map_proposal', zone: 'twin', map_id: 'twin-mock0001', ts_ms: base, work_saved_at_ms: base, score: 0.62, plateau: true,
    reason: ['완성도 62%'], metrics: { score: 0.62, missing: ['사각지대 38%'], huge: 'x'.repeat(5000) }, diff: { against: null, unknown_to_known_m2: 1.5, known_to_unknown_m2: 0, free_to_occ_m2: 0.25, occ_to_free_m2: 0.5 } }, base + 5600);

  const view = await readTwin({ host: '127.0.0.1', port, key });
  check(view.proposal?.msg.score === 0.62 && view.proposal.msg.plateau === true && view.proposal.msg.diff?.free_to_occ_m2 === 0.25, `요약 창구가 맵 확정 제안을 안 넘긴다: ${JSON.stringify(view.proposal)}`);
  check(!JSON.stringify(view).includes('xxxxx'), '요약 창구가 제안의 큰 값을 그대로 넘긴다');
  check(view.confirmed === null, '확정 결과가 없는데 있다고 한다');

  log.length = 0;
  const got = await readTwinBackdrop({ host: '127.0.0.1', port, key });
  firstRaster = got;
  check(typeof got.id === 'string' && got.nx > 0 && got.mapId === 'twin-mock0001' && got.points > 5000, `바탕 그림을 못 받았다: ${JSON.stringify({ ...got, data: undefined })}`);
  check(got.id === '1800000004000-0' || got.id.startsWith('1800000004000'), `가장 새 snapshot 이 아니다: ${got.id}`);
  check(log.length === 0, `요약 읽기가 이미 본 snapshot 을 다시 넘겨 읽는다: ${log.length}번`);
  check(got.ageMs === 1600, `바탕 나이가 스트림 시계로 안 잰다: ${got.ageMs}`);
  const same = await readTwinBackdrop({ host: '127.0.0.1', port, key, since: got.id });
  check(same.same === true && same.data === undefined, '같은 snapshot 인데 그림을 다시 보낸다');
  check(JSON.stringify(got).length < 400_000, `바탕 그림이 너무 크다: ${JSON.stringify(got).length}`);

  // snapshot 없는 스트림 — 한 번 넘기고 10 초 안에는 다시 안 넘긴다
  const eport = emptyServer.address().port;
  let calls = 0;
  const range = async () => { calls += 1; return []; };
  const none = await readTwinBackdrop({ host: '127.0.0.1', port: eport, key, range, nowMs: () => 1000 });
  await readTwinBackdrop({ host: '127.0.0.1', port: eport, key, range, nowMs: () => 1000 + BACKDROP_RESCAN_MS - 1 });
  check(none.id === null && calls === 1, `snapshot 없는 스트림을 너무 자주 넘긴다: ${calls}번`);
  await readTwinBackdrop({ host: '127.0.0.1', port: eport, key, range, nowMs: () => 1000 + BACKDROP_RESCAN_MS });
  check(calls === 2, '10 초 지나도 다시 찾지 않는다');

  // 어긋난 칸 — drift 자리만, 가구는 아님
  const bd = tb.decodeBackdrop(got, 0);
  check(bd !== null && bd.bytes.length === bd.nx * bd.ny * 4, '화면이 바탕을 못 푼다');
  const s = twinSummary(view, null, { source: 'robot1', backdrop: bd });
  const inDrift = (c) => c.x >= DRIFT_ZONE.x[0] - 1e-6 && c.x < DRIFT_ZONE.x[1] && c.y >= DRIFT_ZONE.y[0] - 1e-6 && c.y < DRIFT_ZONE.y[1];
  check(s.lowCells.length > 0 && s.lowCells.every(inDrift), `어긋난 칸이 떠 보이는 바닥 자리만이 아니다: ${s.lowCells.length}개, 밖 ${s.lowCells.filter((c) => !inDrift(c)).length}개`);
  const cov = view.coverage.msg;
  const driftCells = cov.occupied.filter((o, i) => o && inDrift({ x: cov.x0 + (i % cov.nx) * cov.cell_m, y: cov.y0 + Math.floor(i / cov.nx) * cov.cell_m })).length;
  check(s.lowCells.length === driftCells, `떠 보이는 바닥 장애물 칸 ${driftCells}개 중 ${s.lowCells.length}개만 잡았다`);
  const other = twinSummary(view, null, { source: 'robot1', backdrop: { ...bd, mapId: 'other' } });
  check(other.lowCells.length === 0, '다른 지도의 바탕으로 어긋난 칸을 센다');
  const plain = tb.decodeBackdrop({ id: '1-0', ...bk.rasterizeSnapshot(sceneMessages({ scene: mockScene() }).all.find((m) => m.kind === 'snapshot')) }, 0);
  const plainCov = sceneMessages({ scene: mockScene() }).coverage;
  check(tb.lowObstacleCells({ ...plainCov, occupied: plainCov.occupied }, plain).length === 0, '가구 칸을 어긋났다고 한다');
  check(twinSummary(view, null, { source: 'robot1' }).lowCells.length === 0, '바탕 없이 어긋난 칸을 센다');

  // ── 3. 맵 확정 명령 ──────────────────────────────────────────────────
  check(validateMapCmd({ cmd: 'confirm', by: ' kim ', map_id: 'twin-mock0001', expect_work_saved_at_ms: 12 }).cmd?.by === 'kim', '바른 확정 명령을 거절한다');
  const bad = [
    [{ cmd: 'delete', by: 'kim' }, '모르는 cmd'], [{ cmd: 'confirm' }, 'by 없음'], [{ cmd: 'confirm', by: 'a'.repeat(41) }, '긴 by'],
    [{ cmd: 'confirm', by: 'k\nim' }, '줄바꿈 by'], [{ cmd: 'confirm', by: 'k', map_id: 'a b' }, '공백 map_id'],
    [{ cmd: 'confirm', by: 'k', expect_work_saved_at_ms: '12' }, '글 expect'], [{ cmd: 'reject', by: 'k', expect_work_saved_at_ms: 12 }, '거절에 expect'],
    [{ cmd: 'confirm', by: 'k', note: 'n'.repeat(301) }, '긴 메모'], [[1], '배열'], [null, 'null'],
  ];
  for (const [b, why] of bad) check('error' in validateMapCmd(b), `잘못된 명령(${why})을 받는다`);
  check(mapCmdKey('twin') === 'twin_map_cmd:twin' && mapCmdKey('a:b') === null, '명령 키가 구역 이름 검사를 안 한다');
  const cmdArgs = mapCmdCommand('twin_map_cmd:twin', { cmd: 'reject', by: 'k' });
  check(cmdArgs.slice(0, 6).join(' ') === 'XADD twin_map_cmd:twin MAXLEN ~ 100 *' && cmdArgs[6] === 'data', `XADD 모양이 틀렸다: ${cmdArgs.join(' ')}`);

  log.length = 0;
  const id = await sendMapCmd({ host: '127.0.0.1', port, key: 'twin_map_cmd:twin', cmd: { cmd: 'confirm', map_id: 'twin-mock0001', by: 'kim', note: '' } });
  check(typeof id === 'string' && /^\d+-\d+$/.test(id), `XADD 답 id 를 못 받았다: ${id}`);
  check(log.length === 1 && log[0][0] === 'XADD' && added[0]?.k === 'twin_map_cmd:twin' && added[0].data.by === 'kim', `명령이 Redis 에 안 들어갔다: ${JSON.stringify(log)}`);

  // 창구 경로
  const rd = 'redis=redis%3A%2F%2F127.0.0.1%3A6380&zone=twin';
  check(visionRelayTarget(`/vision-stream/twin-backdrop?${rd}&since=17-0`)?.since === '17-0', 'since 를 안 넘긴다');
  check('error' in visionRelayTarget(`/vision-stream/twin-backdrop?${rd}&since=abc`), 'since 형식 검사가 없다');
  check(visionRelayTarget(`/vision-stream/twin-map-cmd?${rd}`)?.key === 'twin_map_cmd:twin', '명령 키가 틀렸다');
  check('error' in visionRelayTarget('/vision-stream/twin-map-cmd?redis=redis%3A%2F%2Fh%3A1&zone=a%3Ab'), '명령 구역 이름에 콜론을 받는다');
  const call = async (url, method, body, extra) => {
    let out = null;
    const res = { statusCode: 0, setHeader() {}, end(b) { out = String(b); } };
    await handleVisionStream({ url, method, body }, res, () => {}, undefined, undefined, undefined, async () => ({ fake: true }), extra);
    return { status: res.statusCode, body: out };
  };
  const sentCmds = [];
  const extra = { backdropReader: async (a) => ({ fake: 'bd', since: a.since }), cmdSender: async (a) => { sentCmds.push(a); return '9-0'; } };
  const r1 = await call(`/vision-stream/twin-backdrop?${rd}&since=3-1`, 'GET', undefined, extra);
  check(r1.status === 200 && JSON.parse(r1.body).since === '3-1', `바탕 경로가 읽기를 안 부른다: ${r1.status} ${r1.body}`);
  check((await call(`/vision-stream/twin-map-cmd?${rd}`, 'GET', undefined, extra)).status === 405, '명령 경로가 GET 을 받는다');
  check((await call(`/vision-stream/twin-backdrop?${rd}`, 'POST', '{}', extra)).status === 405, '바탕 경로가 POST 를 받는다');
  check((await call(`/vision-stream/twin?${rd}`, 'POST', '{}', extra)).status === 405, '요약 경로가 POST 를 받는다');
  check((await call(`/vision-stream/twin-map-cmd?${rd}`, 'POST', 'not json', extra)).status === 400, 'JSON 아닌 명령을 받는다');
  check((await call(`/vision-stream/twin-map-cmd?${rd}`, 'POST', JSON.stringify({ cmd: 'confirm' }), extra)).status === 400, 'by 없는 확정을 받는다');
  check((await call(`/vision-stream/twin-map-cmd?${rd}`, 'POST', 'x'.repeat(5000), extra)).status === 413, '몸통 상한이 없다');
  check(sentCmds.length === 0, `잘못된 명령인데 Redis 에 보냈다: ${sentCmds.length}건`);
  const ok = await call(`/vision-stream/twin-map-cmd?${rd}`, 'POST', JSON.stringify({ cmd: 'reject', by: 'kim', map_id: 'twin-mock0001', junk: 1 }), extra);
  check(ok.status === 200 && JSON.parse(ok.body).id === '9-0' && sentCmds[0]?.key === 'twin_map_cmd:twin' && !('junk' in sentCmds[0].cmd), `바른 명령이 안 가거나 모르는 칸까지 넣는다: ${ok.status} ${JSON.stringify(sentCmds)}`);

  // 결과 메시지 요약
  const conf = slimTwinMessage({ kind: 'map_confirmed', ts_ms: 9, ok: true, cmd: 'confirm', map_id: 'm', version: 'v0003', by: 'kim', error: null, extra: 'x'.repeat(999) });
  check(conf?.kind === 'map_confirmed' && conf.version === 'v0003' && !('extra' in conf), `확정 결과 요약이 틀렸다: ${JSON.stringify(conf)}`);
} finally {
  server.close();
  emptyServer.close();
}

// ── 4. 임무 이력에 싣기 · 다시보기 ──────────────────────────────────────
{
  const bd = tb.decodeBackdrop(firstRaster, 0);
  const coarse = tb.coarsenBackdrop(bd, 2);
  check(coarse.nx === Math.ceil(bd.nx / 2) && coarse.cell === bd.cell * 2, '성기게 한 크기가 틀렸다');
  check(coarse.data.length < firstRaster.data.length / 3, `성기게 해도 크다: ${coarse.data.length} / ${firstRaster.data.length}`);
  // 성기게 해도 가장 높은 점이 남는다
  const one = { cell: 0.05, x0: 0, y0: 0, nx: 2, ny: 1, bytes: new Uint8Array([1, 1, 1, 20, 2, 2, 2, 90]) };
  const c1 = Buffer.from(tb.coarsenBackdrop(one, 2).data, 'base64');
  check(c1[0] === 2 && c1[3] === 90, `성기게 할 때 높은 점을 안 남긴다: ${[...c1]}`);
  const rec = { t: 10, mapId: 'twin-mock0001', ...coarse };
  const track = { v: 1, missionId: 'm', runKey: 'r', pose: [], coverage: [], people: [], cams: [], plan: [], backdrops: [rec, { ...rec, t: 700 }] };
  check(backdropAt(track, 5) === null, '기록 전 시각에 바탕이 있다');
  const a = backdropAt(track, 300);
  check(a !== null && a.nx === coarse.nx && backdropAt(track, 301) === a, '그 시각의 바탕을 못 고르거나 매번 다시 푼다');
  check(backdropAt(track, 800) !== a, '나중 바탕으로 안 넘어간다');
  check(backdropAt({ ...track, backdrops: undefined }, 100) === null, '바탕 없는 옛 기록에서 터진다');
  console.log(`  바탕 한 장: 창구 ${Math.round(firstRaster.data.length / 1024)} KB, 기록 ${Math.round(coarse.data.length / 1024)} KB (${coarse.nx}×${coarse.ny}, ${Math.round(coarse.cell * 100)} cm)`);
}

if (failures.length > 0) {
  console.error(`❌ verify:twin-backdrop 실패 ${failures.length}건`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('✅ verify:twin-backdrop — 점 풀기 · 칸 그림 · 같은 것 안 보냄 · 빈 스트림 아낌 · 어긋난 칸 · 명령 검사 · POST 만 · XADD · 이력 싣기 · 다시보기');
