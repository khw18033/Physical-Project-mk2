// verify:twin-map (261203 신설 — 사각지대 탐지 · 디지털 트윈 창구와 요약 미니맵)
//
// **창구가 twin_stream 에서 kind 마다 최신을 고르고 무거운 지도 점은 버리는가. 요약 미니맵 모양이 맞는가. 편 등록 · 문구 규칙.**
//
// 막으려는 실패:
//  1. 창구가 snapshot 의 점(수백 KB)을 브라우저로 넘긴다 · 1 초마다 스트림 전체를 다시 읽는다.
//  2. 지도가 새로 시작됐는데(map_id 바뀜) 옛 지도의 사각지대 · 로봇 위치를 그대로 쓴다.
//  3. 창구가 XREVRANGE 말고 다른 명령을 보낸다 · 구역 이름 검사 없이 키를 만든다.
//  4. 요약 미니맵 — 원점(360) · 다른 카메라 방향 · 로봇 · 사각지대 칸 · 빈 상태 사유가 틀린다.
//  5. 새 편과 옛 사각지대 편이 같은 문장에 둘 다 맞아 모호 거부된다.
//  6. 화면 문구에 가운뎃점(·)이나 줄표(—)가 들어간다 (11-30 문구 규칙).
//  7. 이동 장애물(261207): 창구가 장면 물체(objects)를 버린다 · 배경 물체까지 넘긴다 · 움직임 층 점을 넘긴다 ·
//     지도가 바뀌었는데 옛 물체를 쓴다 · 맵이 이 로봇 자신을 이동 장애물로 그린다 · 머문 물체를 안 그린다.

import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const load = (...p) => import(pathToFileURL(join(root, ...p)).href);

const { MockStream, startRedisMock, sceneMessages, mockScene } = await load('scripts', 'twin-stream-mock.mjs');
const { readTwin, nextId, prevId, compareId, slimTwinMessage } = await load('scripts', 'twin-redis-latest.mjs');
const { objectsMessage, cartAt } = await load('scripts', 'twin-stream-mock.mjs');
const { visionRelayTarget, handleVisionStream } = await load('scripts', 'vision-stream-relay.mjs');
const { twinSummary } = await load('src', 'blindspot', 'twinSummary.ts');
const { ko, en } = await load('src', 'i18n', 'dict.ts');

const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

// ── 1. 창구 읽기 ────────────────────────────────────────────────────────
const stream = new MockStream();
const key = 'twin_stream:twin';
const log = [];
const server = await startRedisMock({ port: 0, streams: new Map([[key, stream]]), log });
const port = server.address().port;
let base = 1_800_000_000_000;
let view1;
try {
  // 20 초어치 — 러너처럼 1 초마다 hud · labels · robot_pose · zones, 2 초마다 snapshot, 10 초마다 coverage
  for (let t = 0; t < 20; t += 1) {
    const { all, coverage } = sceneMessages({ t, seq: t, person: 'stand' });
    for (const msg of all) if (msg.kind !== 'snapshot' || t % 2 === 0) stream.add(msg, base + t * 1000);
    if (t % 10 === 0) stream.add(coverage, base + t * 1000 + 500);
  }
  const cache = new Map();
  view1 = await readTwin({ host: '127.0.0.1', port, key, cache });
  const json = JSON.stringify(view1);
  check(view1.map !== null && view1.coverage !== null && view1.labels !== null && view1.robots.robot1, `처음 읽기에서 지도 · coverage · labels · 로봇 중 빠진 것이 있다: ${Object.keys(view1).filter((k) => view1[k] === null)}`);
  check(!json.includes('points_b64') && json.length < 120_000, `창구가 지도 점을 넘긴다 (${json.length} 바이트)`);
  check(view1.map?.msg.sources.length === 2 && view1.map.msg.sources[0].source === 'cam360', '지도의 고정 카메라 자세(sources)가 안 남았다');
  check(view1.coverage?.ageMs === 8_500, `coverage 나이가 스트림 시계로 안 잰다: ${view1.coverage?.ageMs}`);
  check(log.every((args) => args[0] === 'XREVRANGE'), `XREVRANGE 말고 다른 명령을 보냈다: ${[...new Set(log.map((a) => a[0]))]}`);
  const firstCalls = log.length;
  check(firstCalls <= 3, `처음 읽기가 너무 많이 넘긴다: ${firstCalls}번`);

  // 새 것이 없으면 한 번만 묻고 같은 값
  const view2 = await readTwin({ host: '127.0.0.1', port, key, cache });
  check(log.length === firstCalls + 1 && log.at(-1)[3] === nextId(view1.topId), `두 번째 읽기가 새 것만 묻지 않는다: ${JSON.stringify(log.at(-1))}`);
  check(view2.coverage?.id === view1.coverage?.id, '새 것이 없는데 coverage 가 바뀌었다');

  // 로봇 위치 하나 더 → 그것만 받는다
  const { all } = sceneMessages({ t: 21, robotPose: { x: 1.5, y: -1.0, yawDeg: 10 } });
  stream.add(all.find((m) => m.kind === 'robot_pose'), base + 21_000);
  const view3 = await readTwin({ host: '127.0.0.1', port, key, cache });
  check(view3.robots.robot1?.msg.xyz[0] === 1.5, `새 로봇 위치를 못 받았다: ${JSON.stringify(view3.robots.robot1?.msg.xyz)}`);

  // 지도가 새로 시작됨 → 옛 coverage · 로봇 위치 버림
  const fresh = sceneMessages({ t: 22, mapId: 'twin-mock0002' }).all.find((m) => m.kind === 'snapshot');
  stream.add(fresh, base + 22_000);
  const view4 = await readTwin({ host: '127.0.0.1', port, key, cache });
  check(view4.map?.msg.map_id === 'twin-mock0002', '새 지도 id 를 못 받았다');
  check(view4.coverage === null && Object.keys(view4.robots).length === 0, '지도가 바뀌었는데 옛 coverage · 로봇 위치를 그대로 쓴다');
  check(view1.objects !== null && view1.objects !== undefined, '창구가 장면 물체(objects)를 안 넘긴다');
  check(view4.objects === null, '지도가 바뀌었는데 옛 장면 물체를 그대로 쓴다');
} finally {
  server.close();
}
check(compareId(nextId('5-3'), '5-3') > 0 && prevId('5-0') === '4-18446744073709551615' && prevId('0-0') === null, 'id 앞뒤 계산이 틀렸다');

// ── 2. 창구 경로 ────────────────────────────────────────────────────────
{
  const ok = visionRelayTarget('/vision-stream/twin?redis=redis%3A%2F%2F127.0.0.1%3A6380&zone=twin');
  check(ok?.kind === 'twin' && ok.key === 'twin_stream:twin' && ok.port === 6380, `twin 경로를 못 푼다: ${JSON.stringify(ok)}`);
  check(visionRelayTarget('/vision-stream/twin?redis=redis%3A%2F%2F127.0.0.1%3A6380')?.key === 'twin_stream:twin', '구역을 안 주면 twin 이 아니다');
  check('error' in (visionRelayTarget('/vision-stream/twin?redis=redis%3A%2F%2Fh%3A1&zone=a%3Ab') ?? {}), '구역 이름에 콜론을 받는다(다른 키를 읽을 수 있다)');
  check('error' in (visionRelayTarget('/vision-stream/twin?redis=http%3A%2F%2Fh%3A1') ?? {}), 'redis:// 가 아닌 주소를 받는다');
  let body = null;
  const res = { statusCode: 0, setHeader() {}, end(b) { body = String(b); } };
  await handleVisionStream({ url: '/vision-stream/twin?redis=redis%3A%2F%2F127.0.0.1%3A6380&zone=twin', method: 'GET' }, res, () => {}, undefined, undefined, undefined, async ({ key: k }) => ({ key: k, fake: true }));
  check(res.statusCode === 200 && JSON.parse(body).fake === true, `창구가 twin 읽기를 안 부른다: ${res.statusCode} ${body}`);
}

// ── 3. 요약 미니맵 ──────────────────────────────────────────────────────
{
  const s = twinSummary(view1, null, { source: 'robot1' });
  const origin = s.cameras.find((c) => c.origin);
  check(origin?.name === 'cam360' && Math.abs(origin.x) < 1e-9 && Math.abs(origin.y) < 1e-9 && origin.pano, `원점(360)이 (0, 0) 의 cam360 이 아니다: ${JSON.stringify(origin)}`);
  const rs = s.cameras.find((c) => c.name === 'realsense');
  check(rs && Math.abs(rs.x - 6.2) < 1e-6 && Math.abs(((rs.yawDeg ?? 0) + 135 + 540) % 360 - 180) < 0.5, `realsense 자리 · 방향이 틀렸다: ${JSON.stringify(rs)}`);
  check(rs && rs.fovDeg !== null && Math.abs(rs.fovDeg - 87) < 0.5, `realsense 화각을 K 로 못 셌다: ${rs?.fovDeg}`);
  const robot = s.robots.find((r) => r.name === 'robot1');
  check(robot?.mine && Math.abs(robot.x - mockScene().start.x) < 1e-6, `로봇이 출발 자리가 아니다: ${JSON.stringify(robot)}`);
  check(s.cells.filter((c) => c.kind === 'occ').length > 0 && s.cells.filter((c) => c.kind === 'blind').length === 51, `장애물 · 사각지대 칸이 틀렸다: blind ${s.cells.filter((c) => c.kind === 'blind').length}`);
  check(s.blindLabels.map((l) => l.id).join(',') === 'A,B', `사각지대 이름표가 A, B 가 아니다: ${s.blindLabels.map((l) => l.id)}`);
  check(s.people.length === 1, `사람이 하나가 아니다: ${s.people.length}`);
  check(s.warnings.length === 0, `정상인데 경고가 뜬다: ${JSON.stringify(s.warnings)}`);
  check(s.bounds.xMax >= 6.2 && s.bounds.yMax >= 2.7, '범위가 카메라를 다 안 넣는다');
  // 목적지 · 경로 층
  const run = { path: [{ x: 0.8, y: -1.5 }, { x: 3.1, y: -0.1 }], dropped: [[{ x: 0.8, y: -1.5 }, { x: 3, y: 0 }]], discs: [{ x: 3, y: -0.4, r: 0.6, untilMs: 0, cause: 'person', label: null }], view: { at: { x: 3.1, y: -0.1 }, faceYawDeg: 69, visible: 1, costM: 2 }, target: { id: 'A', center: { x: 3.75, y: 1.5 }, areaM2: 2.25, cellsAt: [{ x: 3.125, y: 0.875 }] }, clusters: [], pose: null, source: 'robot1', trail: [] };
  const withPlan = twinSummary(view1, run, { source: 'robot1' });
  check(withPlan.plan?.detour === true && withPlan.plan.target?.id === 'A' && withPlan.cells.some((c) => c.kind === 'target'), '목적지 · 우회 층이 안 선다');
  // 빈 상태
  const keys = (sum) => sum.warnings.map((w) => w.key).join(',');
  check(keys(twinSummary(null, null)) === 'bs.mm.noStream', `트윈이 없을 때 사유가 틀렸다: ${keys(twinSummary(null, null))}`);
  check(keys(twinSummary(null, null, { error: 'ECONNREFUSED' })) === 'bs.mm.relayErr', '창구 오류 사유가 틀렸다');
  check(keys(twinSummary({ ...view1, coverage: null }, null)).includes('bs.mm.noCoverage'), 'coverage 없음 사유가 없다');
  check(keys(twinSummary({ ...view1, robots: {} }, null)).includes('bs.mm.noRobot'), '로봇 없음 사유가 없다');
  check(keys(twinSummary({ ...view1, quietMs: 20_000 }, null)).includes('bs.mm.quiet'), '러너가 멎었을 때 사유가 없다');
  check(s.movers.length === 0, `이동 장애물이 없는데 맵에 그린다(로봇 자신?): ${JSON.stringify(s.movers)}`);
}

// ── 6. 이동 장애물 (261207) ──────────────────────────────────────────────
{
  const start = mockScene().start;
  const raw = objectsMessage({ t: 0, mover: 'cart', robotPose: start });
  const slim = slimTwinMessage(raw);
  const states = (slim?.objects ?? []).map((o) => o.state).sort().join(',');
  check(states === 'mobile,mobile,stay', `물체 상태를 못 옮겼다(배경은 버리고 이동 물체 둘 · 머묾 하나): ${states}`);
  check(!JSON.stringify(slim).includes('points_b64') && !('changes' in (slim ?? {})), '창구가 움직임 층 점이나 사건을 넘긴다');
  const self = slim?.objects.find((o) => o.cls === 'robot1');
  check(self?.robot === 'robot1', `근거 「로봇 위치 (robot1)」에서 로봇 이름을 못 뽑았다: ${JSON.stringify(self)}`);
  check(slimTwinMessage({ kind: 'objects', objects: [{ state: '이동 물체' }, { state: '이동 중', xy: 'x' }] }).objects.length === 0, '자리가 없는 물체를 넘긴다');
  // 추적 궤적은 최근 12 점만
  const lab = slimTwinMessage({ kind: 'labels', labels: [], tracks: [{ name: 'cart', source: 'cam360', track_id: 3, xyz: [1, 1, 0], trail: Array.from({ length: 30 }, (_, k) => [k / 10, 1, 0]) }], views: [] });
  check(lab.tracks[0].trail.length === 12 && lab.tracks[0].trail.at(-1)[0] === 2.9, `추적 궤적을 최근 것으로 줄이지 않았다: ${lab.tracks[0].trail.length}`);

  const item = (msg, ageMs = 0) => ({ id: '1-0', atMs: 0, ageMs, msg });
  const live = { ...view1, objects: item(slim), labels: item({ ...view1.labels.msg, labels: [], tracks: [{ ...lab.tracks[0], xyz: [5.0, -2.0, 0] }] }) };
  const sum = twinSummary(live, null, { source: 'robot1' });
  const kinds = sum.movers.map((m) => m.kind).sort().join(',');
  check(kinds === 'mobile,stay,track', `맵의 이동 장애물이 틀렸다(수레 · 머문 상자 · 추적 하나, 로봇 자신은 빼야): ${kinds}`);
  const cart = sum.movers.find((m) => m.kind === 'mobile');
  const c0 = cartAt(0);
  check(cart && Math.hypot(cart.x - c0.x, cart.y - c0.y) < 1e-6 && Math.abs(cart.r - Math.sqrt(0.36 / Math.PI)) < 1e-6, `수레 자리 · 크기가 틀렸다: ${JSON.stringify(cart)}`);
  check(sum.movers.find((m) => m.kind === 'track')?.trail.length === 12, '추적 물체 궤적을 안 그린다');
  // 대조군: 로봇 이름을 모르면(다른 로봇) 그 물체도 이동 장애물이다 — 위에서 빠진 것이 정말 「자기 자신」 규칙 때문인지
  const other = twinSummary({ ...live, robots: {} }, null, { source: 'robot1' });
  check(other.movers.length === 4, `대조군: 이 로봇이 없을 때 robot1 물체도 그려야 한다: ${other.movers.length}`);
  // 오래된 물체(8 초 넘게)는 안 그린다
  check(twinSummary({ ...live, objects: item(slim, 9_000) }, null, { source: 'robot1' }).movers.every((m) => m.kind === 'track'), '9초 묵은 장면 물체를 그린다');
}

// ── 4. 편 등록 · 매칭 ───────────────────────────────────────────────────
{
  const { SCRIPT_LIBRARY, blindSpotFlow, opensRobotGate, scanFlow } = await load('src', 'scenarios', 'library.ts');
  const { matchLibrary } = await load('src', 'scenarios', 'matcher.ts');
  check(blindSpotFlow('MSN-261203-01') && opensRobotGate('MSN-261203-01') && !scanFlow('MSN-261203-01'), '새 편의 흐름 판정이 틀렸다(관문은 열고 문 찾기 준비는 안 돈다)');
  const hit = (text, lang = 'ko') => { const m = matchLibrary(text, SCRIPT_LIBRARY, lang, 'datastream'); return m.kind === 'matched' ? m.entry.missionId : m.kind; };
  // 옛 재생 편(MSN-260831-02)은 261203 에 지웠다 — 고정 카메라 사각지대 문장은 모두 이 편이다.
  for (const text of ['고정 카메라의 사각지대를 탐지해줘', '사각지대로 가서 확인해줘', '사각지대로 이동해', '고정 카메라 사각지대로 이동해', '503호 내에서 고정 카메라의 사각지대를 탐지해줘.', '사각지대 순찰해줘']) {
    check(hit(text) === 'MSN-261203-01', `「${text}」가 ${hit(text)}`);
  }
  for (const text of ['Detect the blind spots of the fixed cameras', 'Go and check the blind spot']) {
    check(hit(text, 'en') === 'MSN-261203-01', `영어 「${text}」가 ${hit(text, 'en')}`);
  }
}

// ── 5. 문구 규칙 ────────────────────────────────────────────────────────
{
  const { readFileSync } = await import('node:fs');
  const bad = (v) => typeof v === 'string' && (v.includes('·') || v.includes('—'));
  for (const [name, dict] of [['ko', ko], ['en', en]]) {
    for (const [k, v] of Object.entries(dict)) {
      if ((k.startsWith('bs.') || k.startsWith('viewnode.twinMap')) && bad(v)) failures.push(`${name} ${k} 에 가운뎃점이나 줄표: ${v}`);
    }
    const missing = Object.keys(ko).filter((k) => k.startsWith('bs.') && !(k in dict));
    if (missing.length) failures.push(`${name} 사전에 빠진 키: ${missing.join(', ')}`);
  }
  const script = JSON.parse(readFileSync(join(root, 'scenarios', 'MSN-261203-01.json'), 'utf8'));
  const shown = [script.title, script.utterance.text, ...script.milestones.map((m) => m.title), ...script.tasks.map((t) => t.title), ...(script.refEdges ?? []).map((e) => e.label)];
  for (const v of shown) if (bad(v)) failures.push(`새 편 화면 문구에 가운뎃점이나 줄표: ${v}`);
  const side = JSON.parse(readFileSync(join(root, 'scenarios', 'MSN-261203-01.en.json'), 'utf8'));
  for (const v of shown) if (side.phrases[v] === undefined) failures.push(`영문판에 없는 문구: ${v}`);
  for (const v of Object.values(side.phrases)) if (bad(v)) failures.push(`영문판 문구에 가운뎃점이나 줄표: ${v}`);
  // 사전 키 — 코드가 쓰는 bs.* 가 사전에 다 있다
  const { readdirSync } = await import('node:fs');
  const files = [...readdirSync(join(root, 'src', 'blindspot')).map((f) => join(root, 'src', 'blindspot', f)), join(root, 'src', 'physical', 'blindRun.ts'), join(root, 'src', 'physical', 'blindLink.ts')];
  for (const f of files) {
    for (const m of readFileSync(f, 'utf8').matchAll(/'(bs\.[A-Za-z0-9_.]+)'/g)) if (!(m[1] in ko)) failures.push(`${f.split(/[\\/]/).pop()} 가 쓰는 ${m[1]} 가 사전에 없다`);
  }
}

if (failures.length > 0) {
  console.error(`❌ verify:twin-map 실패 ${failures.length}건`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('✅ verify:twin-map — 창구(최신 고르기 · 점 버리기 · 새 것만 · 지도 바뀜) · 경로 · 요약 미니맵 · 빈 상태 · 편 매칭 · 문구 규칙 · 이동 장애물');
