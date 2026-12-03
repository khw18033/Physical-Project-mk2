// verify:dep-rules (260904 신설 — 마일스톤 분리 지시서 §5)
//
// **이 작업에서 가장 중요한 검사다.** 규칙이 사람이 손으로 만든 정답 DAG 를 복원하지
// 못하면 규칙이 틀린 것이고, 그때는 모델을 고칠 것이 아니라 규칙을 고쳐야 한다.
//
// 보는 것 넷.
//  1. **순환이 없다** — 대본 4편에서도, 무작위 노드 목록에서도. `solveDeps()` 의 모든
//     엣지는 목록에서 앞선 노드만 가리키므로 순환은 구조적으로 불가능하다. 그래도 잰다 —
//     "불가능하다"는 주장은 검사로만 유지된다.
//  2. **대본의 원래 `deps` 를 복원한다** — 아래 기준선(`BASELINE`)과 정확히 같아야 한다.
//  3. **못 복원한 자리는 목록으로 못박는다**(`KNOWN_GAPS`). 새로 생기면 회귀이고,
//     **없어져도 실패다** — 규칙을 고쳐 좋아졌으면 그 사실을 보고서에 적으라는 뜻이다.
//     억지로 맞추지 말고 못 맞춘 채로 보고하는 쪽이 낫다(지시서).
//  4. **계약** — `task.schema.json` 의 `node_kind` 가 **선택** 필드인가. 필수가 되면
//     노드 분화 이전 편과 기존 예시가 통째로 무효가 된다.
//
// 대조군 포함 — 규칙을 무력화한 사본이 반드시 실패로 잡히는지까지 본다.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeScratch } from './lib/scratch.mjs';

const vizRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(vizRoot, '..');
const solverPath = join(vizRoot, 'src', 'generate', 'solveDeps.ts');
const goldDir = join(repoRoot, 'gen-lab', 'goldset', 'missions');

const failures = [];
const controls = [];

const { solveDeps, hasCycle } = await import(pathToFileURL(solverPath).href);

const gold = readdirSync(goldDir)
  .filter((name) => name.endsWith('.json'))
  .map((name) => JSON.parse(readFileSync(join(goldDir, name), 'utf8')))
  .sort((a, b) => a.mission_id.localeCompare(b.mission_id));

/**
 * 복원 기준선. **지금 규칙이 실제로 내는 값**이고, 바뀌면(좋아져도) 이 검사가 실패한다.
 * 규칙을 손대면 이 표와 아래 KNOWN_GAPS 를 같이 고치고 보고서에 적는다.
 */
const BASELINE = {
  'MSN-260831-01': { tasks: 17, restored: 17 },
  'MSN-260831-03': { tasks: 16, restored: 16 },
  // 261203: 옛 2편(MSN-260831-02 · 13/18)을 지우고 사각지대 탐지 새 편으로 바꿨다. 처음 잰 값이다.
  'MSN-261203-01': { tasks: 14, restored: 9 },
};

/**
 * 복원하지 못한 자리와 **왜 못하는지.** 다섯 다 새 2편(MSN-261203-01 · 261203 에 옛 2편을 대신)이고 뿌리는 셋이다.
 *
 *  ① 마일스톤을 합쳐 한 블록 안에 뿌리가 둘이다 (T-D2, 그 여파로 T-D4 · T-D6)
 *     — 「준비, 사각지대 산출」(MS-A)은 사용자가 「준비」와 「사각지대 산출」을 합친 것이다(261203). 트윈 연결(T-D0)과
 *       시작 위치(T-D1)가 둘 다 sense 이고 사각지대 지도(T-D2)도 sense 라 규칙은 셋을 병렬로 둔다. 정답은 T-D2 가 앞의 둘을
 *       기다린다 — sense 끼리의 순서는 의미(「지도를 보려면 먼저 붙어야 한다」)라 구조로는 못 낸다.
 *     — 그 여파로 MS-A 의 끝 노드가 T-D0 · T-D1 · T-D3 셋이 되고, 다음 블록의 첫 노드(T-D4)와 돌발 감지(T-D6, sense 라 블록
 *       첫 노드에 매달림)가 셋 다에 매달린다.
 *  ② 우회 갈래는 직렬이 아니다 (T-D8)
 *     — 우회 이동(T-D8)은 재탐색(T-D7)만 기다린다. 규칙은 블록 안 act 를 앞 act(T-D5)에도 매단다. 「막히면 이 갈래로」는
 *       배타 분기인데 마일스톤 주석은 마일스톤 단위라 한 블록 안의 갈래를 못 적는다.
 *  ③ 갈래 뒤 합류 (T-D9)
 *     — 탐지(T-D9)는 이동(T-D5) 또는 우회 이동(T-D8) 뒤다. 규칙은 블록의 끝 노드 하나(T-D8)에만 매단다.
 */
const KNOWN_GAPS = [
  { mission: 'MSN-261203-01', task: 'T-D2', rule: [], gold: ['T-D0', 'T-D1'], why: '① 합친 마일스톤 안의 sense 셋 — 순서가 의미라 구조로 못 낸다' },
  { mission: 'MSN-261203-01', task: 'T-D4', rule: ['T-D0', 'T-D1', 'T-D3'], gold: ['T-D3'], why: '① 의 여파 — MS-A 끝 노드가 셋이 됐다' },
  { mission: 'MSN-261203-01', task: 'T-D6', rule: ['T-D0', 'T-D1', 'T-D3'], gold: ['T-D5'], why: '① 의 여파 + sense 는 블록 첫 노드처럼 앞 블록에 매달린다' },
  { mission: 'MSN-261203-01', task: 'T-D8', rule: ['T-D5', 'T-D7'], gold: ['T-D7'], why: '② 한 블록 안의 우회 갈래 — 마일스톤 주석으로 못 적는다' },
  { mission: 'MSN-261203-01', task: 'T-D9', rule: ['T-D8'], gold: ['T-D5', 'T-D8'], why: '③ 갈래 뒤 합류 — 규칙은 블록 끝 노드 하나에만 매단다' },
];

const nodesOf = (mission) => mission.tasks.map((task) => ({
  id: task.task_id,
  title: task.title,
  nodeKind: task.node_kind,
  target: task.target,
  milestoneId: task.milestone_id,
}));

/** 검사 본문. 대조군도 **같은 함수**를 돌린다 — 다른 잣대를 대면 대조가 아니다. */
function reconstruct(solve) {
  const rows = [];
  for (const mission of gold) {
    if (!mission.shape.labeled) continue; // 라벨이 없는 편은 규칙을 적용할 수 없다 (아래에서 따로 본다)
    const result = solve(nodesOf(mission));
    const gaps = [];
    let restored = 0;
    for (const task of mission.tasks) {
      const got = result.deps[task.task_id] ?? [];
      if (got.join(',') === [...task.deps].join(',')) restored += 1;
      else gaps.push({ mission: mission.mission_id, task: task.task_id, rule: got, gold: [...task.deps] });
    }
    rows.push({
      mission: mission.mission_id,
      tasks: mission.tasks.length,
      restored,
      gaps,
      cycle: hasCycle(result.deps),
      byRule: result.byRule,
      reduced: result.reduced,
      joins: Object.values(result.deps).filter((deps) => deps.length > 1).length,
      goldJoins: mission.tasks.filter((task) => task.deps.length > 1).length,
    });
  }
  return rows;
}

const rows = reconstruct(solveDeps);

// ── 1. 순환 ──────────────────────────────────────────────────────────────────
for (const row of rows) {
  if (row.cycle) failures.push(`${row.mission}: solveDeps 결과에 순환이 있다 — 모든 엣지는 앞선 노드만 가리켜야 한다`);
}

// 무작위 목록에서도. 종류·대상·마일스톤을 뒤섞어 던진다 — 모델이 낼 수 있는 아무 목록이나.
{
  const kinds = ['sense', 'decide', 'act', 'verify', 'report'];
  const targets = ['robot-01', 'camera-02', 'sensor-01', null];
  let seed = 20260904;
  const next = (limit) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % limit; };
  for (let round = 0; round < 300; round += 1) {
    const count = 1 + next(24);
    const milestoneCount = 1 + next(5);
    const nodes = [];
    for (let index = 0; index < count; index += 1) {
      nodes.push({
        id: `N-${index}`,
        title: `n${index}`,
        nodeKind: kinds[next(kinds.length)],
        target: targets[next(targets.length)],
        // 마일스톤이 **떨어져 다시 나오는** 경우까지 포함한다 (2편의 재탐색 루프 모양).
        milestoneId: `MS-${next(milestoneCount)}`,
      });
    }
    const result = solveDeps(nodes);
    if (hasCycle(result.deps)) { failures.push(`무작위 목록(round ${round})에서 순환이 나왔다 — 노드 ${count}개`); break; }
    // 엣지는 언제나 **앞**을 가리켜야 한다. 이것이 순환 불가능의 근거다.
    const order = new Map(nodes.map((node, index) => [node.id, index]));
    for (const [id, deps] of Object.entries(result.deps)) {
      for (const dep of deps) {
        if ((order.get(dep) ?? -1) >= (order.get(id) ?? -1)) {
          failures.push(`무작위 목록(round ${round}): ${id} 가 뒤(또는 자기)를 가리킨다 — ${dep}`);
        }
      }
    }
    if (failures.length > 0) break;
  }
}

// ── 2·3. 복원과 못 복원한 자리 ───────────────────────────────────────────────
for (const row of rows) {
  const expected = BASELINE[row.mission];
  if (expected === undefined) { failures.push(`${row.mission}: 기준선이 없다 — BASELINE 에 추가하고 보고서에 적어라`); continue; }
  if (row.tasks !== expected.tasks) failures.push(`${row.mission}: 태스크 ${row.tasks}개 — 기준선은 ${expected.tasks}개다`);
  if (row.restored !== expected.restored) {
    failures.push(
      `${row.mission}: ${row.restored}/${row.tasks} 복원 — 기준선은 ${expected.restored}/${expected.tasks} 다. ` +
      (row.restored > expected.restored
        ? '좋아졌다면 BASELINE·KNOWN_GAPS 를 고치고 보고서에 무엇을 바꿨는지 적어라'
        : '규칙이 나빠졌다'),
    );
  }
}

{
  const actual = rows.flatMap((row) => row.gaps);
  const key = (gap) => `${gap.mission}/${gap.task}:${gap.rule.join('+')}→${gap.gold.join('+')}`;
  const actualKeys = new Set(actual.map(key));
  const knownKeys = new Set(KNOWN_GAPS.map(key));
  for (const gap of actual) {
    if (!knownKeys.has(key(gap))) failures.push(`새로 복원 못 한 자리: ${key(gap)} — 규칙이 나빠졌거나 대본이 바뀌었다`);
  }
  for (const gap of KNOWN_GAPS) {
    if (!actualKeys.has(key(gap))) failures.push(`KNOWN_GAPS 에 적힌 ${key(gap)} 가 이제 복원된다 — 목록을 줄이고 보고서에 적어라`);
  }
}

// 합류가 살아 있는가. 이것이 「병렬은 제약이 없어서 남는 것」이라는 규칙의 요지다.
{
  const one = rows.find((row) => row.mission === 'MSN-260831-01');
  if (one !== undefined && one.joins < one.goldJoins) {
    failures.push(`MSN-260831-01: 합류가 ${one.joins}개 — 정답은 ${one.goldJoins}개다. 규칙이 일렬로 무너졌다`);
  }
}

// ── 라벨이 없는 편 — 적용할 수 없다는 것을 확인한다 (실패가 아니다) ──────────
const unlabeled = gold.filter((mission) => !mission.shape.labeled).map((mission) => mission.mission_id);

// ── 4. 계약 — node_kind 는 선택 필드다 ───────────────────────────────────────
{
  const schema = JSON.parse(readFileSync(join(repoRoot, 'contracts', 'task.schema.json'), 'utf8'));
  const field = schema.properties?.node_kind;
  if (field === undefined) failures.push('task.schema.json 에 node_kind 가 없다 — 생성 결과를 계약으로 검증할 수 없다');
  else {
    const want = ['sense', 'decide', 'act', 'verify', 'report'];
    if (JSON.stringify(field.enum) !== JSON.stringify(want)) failures.push(`node_kind 의 허용 목록이 노드 문법 5종이 아니다 — ${JSON.stringify(field.enum)}`);
    if ((schema.required ?? []).includes('node_kind')) {
      failures.push('node_kind 가 필수 필드다 — 노드 분화 이전 편(MSN-260826-01)과 기존 예시가 통째로 무효가 된다');
    }
  }
}

// ── 5. 되돌아감과 배타 분기를 **규칙이 만든다** (260908 · 2단계) ─────────────
//
// 1단계는 「마일스톤 단위로 **적을 수 있는가**」를 봤다(아래 표현 적합성). 여기는
// 「**규칙이 그것을 만드는가**」다 — 사람이 마일스톤에 한 줄 적으면 `solveDeps` 가 대본의
// 태스크 엣지를 내야 한다.
//
// ## 주석을 손으로 적는다 — 대본에서 뽑지 않는다
//
// 대본의 `refEdges` 에서 마일스톤 주석을 역산해 넣으면 **정답에서 입력을 만드는 것**이라
// 이 검사가 아무것도 확인하지 않게 된다. 그래서 「사람이 적었다면 이렇게 적었을 것」을
// 여기 손으로 두고, 규칙이 그것을 펴서 **대본의 원래 엣지**를 내는지 본다.
//
// 이 주석이 정답셋으로 옮겨 갈지는 **생성이 실제로 그것을 만들기 시작하는 3단계**에서
// 정한다 (`extract-goldset.mjs` 가 지금은 일부러 안 뽑는다).
const PLAN_ANNOTATIONS = {
  // 새 2편(261203)의 재탐색 — MS-D 의 판정이 fail 이면 MS-A 로 되돌아간다.
  // (판정은 T-D13 이고 기준이 「경과 ≤ 600초」라 초과가 곧 fail 이다. 옛 2편 MS-F → MS-C 를 옮긴 것.)
  'MSN-261203-01': [{ id: 'MS-D', repeatOf: { to: 'MS-A', when: 'fail' } }],
};

{
  for (const mission of gold) {
    if (!mission.shape.labeled) continue;
    const annotations = PLAN_ANNOTATIONS[mission.mission_id];
    if (annotations === undefined) {
      // 주석이 없으면 **아무것도 안 바뀌어야 한다.** 선택 인자의 뜻이 그것이다.
      const withEmpty = solveDeps(nodesOf(mission), []);
      const plain = solveDeps(nodesOf(mission));
      if (JSON.stringify(withEmpty.deps) !== JSON.stringify(plain.deps)) {
        failures.push(`${mission.mission_id}: 빈 주석을 넘겼는데 deps 가 달라졌다 — 선택 인자가 아니다`);
      }
      if ((withEmpty.refEdges ?? []).length > 0) {
        failures.push(`${mission.mission_id}: 주석이 없는데 되돌아가는 엣지를 만들었다 — 지어내기다 (§5)`);
      }
      continue;
    }
    const result = solveDeps(nodesOf(mission), annotations);
    // 되돌아가는 것은 **`deps` 에 없어야 한다** — layout 의 depths() 가 무한 재귀한다.
    if (hasCycle(result.deps)) failures.push(`${mission.mission_id}: 주석을 넘겼더니 deps 에 순환이 생겼다 — refEdges 와 deps 를 섞었다`);
    const script = JSON.parse(readFileSync(join(vizRoot, 'scenarios', `${mission.mission_id}.json`), 'utf8'));
    // 한 마일스톤 안에서 되돌아가는 엣지(새 2편 「다시 막힘」 T-D8 → T-D6)는 마일스톤 주석이 낼 몫이 아니다(extract-goldset 과 같은 규칙).
    const msOf = new Map(script.tasks.map((task) => [task.id, task.milestone]));
    const want = (script.refEdges ?? []).filter((edge) => msOf.get(edge.from) !== msOf.get(edge.to)).map((edge) => `${edge.from}→${edge.to}`).sort();
    const got = (result.refEdges ?? []).map((edge) => `${edge.from}→${edge.to}`).sort();
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      failures.push(
        `${mission.mission_id}: 규칙이 낸 되돌아감이 [${got.join(', ') || '없음'}] 인데 대본은 [${want.join(', ')}] 다 `
        + '— 마일스톤 주석을 태스크 엣지로 펴지 못했다',
      );
    } else {
      console.log(`   ${mission.mission_id} 되돌아감 — 규칙이 마일스톤 주석에서 ${got.join(', ')} 를 냈다 · 대본과 같다`);
    }
    // 되돌아감을 만들어도 **복원은 흔들리지 않아야 한다** — deps 에 손대지 않았다는 뜻이다.
    const plain = solveDeps(nodesOf(mission));
    if (JSON.stringify(result.deps) !== JSON.stringify(plain.deps)) {
      failures.push(`${mission.mission_id}: 되돌아감 주석이 deps 를 바꿨다 — 그리기 전용이어야 한다`);
    }
  }
}

// ── 6. 배타 분기 — 갈래가 서로 안 매달리고 뒤가 합류한다 ─────────────────────
//
// 정답셋에 배타 분기가 **한 건도 없다**(1단계에서 확인 — 갈라지는 자리 셋은 전부 병렬).
// 그래서 대본으로는 못 재고, 손으로 만든 최소 목록으로 규칙 자체를 본다.
//
//   MS-A(판정) → MS-B(pass 갈래) · MS-C(fail 갈래) → MS-D(합류)
{
  const nodes = [
    { id: 'A1', title: '관측', nodeKind: 'sense', target: 'robot-01', milestoneId: 'MS-A' },
    { id: 'A2', title: '판정', nodeKind: 'decide', target: 'robot-01', milestoneId: 'MS-A' },
    { id: 'B1', title: '보고', nodeKind: 'report', target: 'robot-01', milestoneId: 'MS-B' },
    { id: 'C1', title: '되돌아가기', nodeKind: 'act', target: 'robot-01', milestoneId: 'MS-C' },
    { id: 'D1', title: '종료', nodeKind: 'report', target: null, milestoneId: 'MS-D' },
  ];
  const plan = [
    { id: 'MS-B', branch: { from: 'MS-A', when: 'pass' } },
    { id: 'MS-C', branch: { from: 'MS-A', when: 'fail' } },
  ];
  const result = solveDeps(nodes, plan);
  const deps = result.deps;
  // 갈래 둘 다 판정에 매달린다.
  if (!deps.B1?.includes('A2')) failures.push(`배타 분기: pass 갈래가 판정에 안 매달렸다 — B1 deps=${JSON.stringify(deps.B1)}`);
  if (!deps.C1?.includes('A2')) failures.push(`배타 분기: fail 갈래가 판정에 안 매달렸다 — C1 deps=${JSON.stringify(deps.C1)}`);
  // **갈래끼리는 안 매달린다.** 여기가 10단계 §7 이 찾은 실패 자리다.
  if (deps.C1?.includes('B1')) failures.push('배타 분기: 두 갈래가 순차로 꿰였다 — 「둘 중 하나」가 「둘 다 차례로」가 된다');
  // 뒤는 갈래 **전부**에 매달린다 (합류).
  if (!deps.D1?.includes('B1') || !deps.D1?.includes('C1')) {
    failures.push(`합류: 분기 뒤가 갈래 전부에 안 매달렸다 — D1 deps=${JSON.stringify(deps.D1)}`);
  }
  if (hasCycle(deps)) failures.push('배타 분기 결과에 순환이 있다');

  // 앞을 안 가리키는 주석은 **무시하고 세어 둔다.** 모델이 뒤나 없는 마일스톤을 가리킬 수
  // 있고, 그대로 매달면 순환이 생긴다.
  const bogus = solveDeps(nodes, [{ id: 'MS-B', branch: { from: 'MS-Z', when: 'pass' } }]);
  if (hasCycle(bogus.deps)) failures.push('없는 마일스톤을 가리킨 주석에서 순환이 나왔다');
  if ((bogus.ignoredPlan ?? 0) === 0) failures.push('없는 마일스톤을 가리킨 주석을 무시했다는 기록이 없다 — 조용히 버리면 왜 안 갈렸는지 모른다');
}

// ── 대조군 — 분기·되돌아감을 무력화한 사본 (260908) ──────────────────────────
//
// **위 대조군 루프로는 이 둘이 안 잡힌다.** 그쪽은 주석 없이 복원 수만 보는데, 분기와
// 되돌아감은 주석을 넘겨야 도는 규칙이라 복원 수가 한 글자도 안 바뀐다. 무력화한 축을
// 그 축의 방법으로 봐야 대조가 성립한다.
{
  const scratch = makeScratch(join(vizRoot, 'src', 'generate'), '.verify-plan-');
  try {
    // **사본은 한 칸 깊은 곳에 산다** — 원본의 `../x` 는 사본에서 한 칸 더 올라가야 한다.
    // 전에는 `../model/types.ts` 한 줄만 손으로 올렸는데, 260919 에 `../i18n/dict.ts` 가
    // 새로 생기면서 그 자리가 깨졌다. 한 줄씩 적지 말고 **전부** 올린다
    // (`verify-voice-audit` 의 `reroot()` 와 같은 수습이다).
    const source = readFileSync(solverPath, 'utf8').replace(/from '\.\.\//g, "from '../../");
    const branchNodes = [
      { id: 'A1', title: '관측', nodeKind: 'sense', target: 'robot-01', milestoneId: 'MS-A' },
      { id: 'A2', title: '판정', nodeKind: 'decide', target: 'robot-01', milestoneId: 'MS-A' },
      { id: 'B1', title: '보고', nodeKind: 'report', target: 'robot-01', milestoneId: 'MS-B' },
      { id: 'C1', title: '되돌아가기', nodeKind: 'act', target: 'robot-01', milestoneId: 'MS-C' },
    ];
    const branchPlan = [
      { id: 'MS-B', branch: { from: 'MS-A', when: 'pass' } },
      { id: 'MS-C', branch: { from: 'MS-A', when: 'fail' } },
    ];
    const two = gold.find((mission) => mission.mission_id === 'MSN-261203-01');
    const mutants = [
      {
        name: '갈래를 직렬로 되돌린 사본',
        from: '    if (own?.branch !== undefined) {',
        to: '    if (false && own?.branch !== undefined) {',
        // 무력화하면 갈래끼리 다시 꿰인다 — 10단계 §7 이 찾은 그 모양으로 돌아간다.
        broken: (module) => module.solveDeps(branchNodes, branchPlan).deps.C1?.includes('B1') === true,
      },
      {
        name: '되돌아감을 안 내는 사본',
        from: '    refEdges.push({',
        to: '    if (0 as number) refEdges.push({',
        broken: (module) => module.solveDeps(nodesOf(two), PLAN_ANNOTATIONS['MSN-261203-01']).refEdges.length === 0,
      },
    ];
    for (const [index, mutant] of mutants.entries()) {
      if (!source.includes(mutant.from)) {
        failures.push(`대조군을 만들지 못했다 — 자리(${mutant.name})가 원본에서 사라졌다`);
        continue;
      }
      // **사본마다 다른 이름을 쓴다** — Node 는 모듈을 URL 로 캐시하므로 이름이 같으면
      // 두 번째가 첫 번째의 결과를 돌려준다 (11단계에 실제로 그렇게 됐다).
      const path = scratch.file(`solveDeps-plan-${index}.ts`);
      writeFileSync(path, source.replace(mutant.from, mutant.to), 'utf8');
      const copy = await import(pathToFileURL(path).href);
      if (!mutant.broken(copy)) failures.push(`대조군을 검출하지 못했다: ${mutant.name} — 이 검사는 무의미하다`);
      else controls.push(mutant.name);
    }
  } finally {
    scratch.cleanup();
  }
}

// ── 대조군 — 규칙을 무력화한 사본이 반드시 잡혀야 한다 ───────────────────────
{
  const scratch = makeScratch(join(vizRoot, 'src', 'generate'), '.verify-dep-');
  try {
    // 위 §대조군과 같은 이유로 **전부** 올린다 (한 줄씩 적으면 import 가 늘 때마다 깨진다).
    const source = readFileSync(solverPath, 'utf8').replace(/from '\.\.\//g, "from '../../");
    const mutants = [
      ['마일스톤 경계를 없앤 사본', source.replace('    if (order === 0) continue;', '    if (order >= 0) continue;')],
      ['sense 도 직전에 매다는 사본', source.replace('  sense: [],', "  sense: ['act', 'sense', 'decide', 'verify', 'report'],")],
      ['전이 축약을 없앤 사본', source.replace('      const viaOther = own.some((other) => other !== dep && ancestorsOf(other).has(dep));', '      const viaOther = false;')],
      ['경계를 「첫 노드만」으로 좁힌 사본', source.replace('      if (inBlock) continue;', '      if (inBlock || index !== block.indices[0]) continue;')],
    ];
    for (const [label, code] of mutants) {
      if (code === source) { failures.push(`대조군을 만들지 못했다 — ${label} (원본이 바뀌었나?)`); continue; }
      const path = scratch.file(`solveDeps-${controls.length}.ts`);
      writeFileSync(path, code, 'utf8');
      const mutant = await import(pathToFileURL(path).href);
      let detected;
      try {
        const mutantRows = reconstruct(mutant.solveDeps);
        // 「복원 수가 기준선과 다르다」로 잡는다 — 순환만 보면 대부분의 무력화를 놓친다.
        detected = mutantRows.some((row) => row.restored !== BASELINE[row.mission]?.restored || row.cycle);
      } catch { detected = true; }
      if (!detected) failures.push(`대조군 실패: ${label}이 통과했다 — 이 검사는 무의미하다`);
      else controls.push(label);
    }
  } finally {
    // 일부 개발 환경은 파일 삭제가 막혀 EPERM 이 난다 — 검사는 이미 끝났으므로 죽지 않는다.
    scratch.cleanup();
  }
}

// ── 출력 ─────────────────────────────────────────────────────────────────────

for (const row of rows) {
  console.log(
    `   ${row.mission} — ${row.restored}/${row.tasks} 복원 · 합류 ${row.joins}(정답 ${row.goldJoins}) · ` +
    `규칙별 선행 ${row.byRule.upstream} · 자원 ${row.byRule.resource} · 경계 ${row.byRule['milestone-boundary']} · 축약 ${row.reduced}`,
  );
  for (const gap of row.gaps) {
    const known = KNOWN_GAPS.find((item) => item.mission === gap.mission && item.task === gap.task);
    console.log(`       ${gap.task}: 규칙 [${gap.rule.join(', ')}] · 정답 [${gap.gold.join(', ')}]${known ? ` — ${known.why}` : ' — 목록에 없다'}`);
  }
}
if (unlabeled.length > 0) {
  console.log(`   적용 불가 — ${unlabeled.join(', ')} (노드 분화 이전 편이라 node_kind 라벨이 없다. 지어내지 않는다)`);
}

// ── 되돌아가는 것을 **마일스톤 단위로 적을 수 있는가** (260908 · 분기와 되풀이 1단계) ──
//
// 계약에 `repeat_of` 를 열기 전에 답해야 하는 물음이 하나 있었다: **마일스톤 단위 표현이
// 사람이 손으로 적은 태스크 단위 엣지를 왜곡 없이 담는가.** 담지 못하면 그 계약은 표현이
// 아니라 근사이고, 그 위에서 잰 숫자는 무엇을 잰 것인지 말할 수 없다.
//
// 여기서 확인하는 것은 규칙이 아니라 **표현의 적합성**이다 — `solveDeps` 를 안 부른다.
// 규칙이 이것을 실제로 만들어 내는지는 2단계의 몫이고, 그때 이 자리가 그 정답이 된다.
//
// **정답셋이 아니라 대본을 읽는다.** `extract-goldset.mjs` 는 `refEdges` 를 일부러 안
// 뽑고 그 사유를 파일에 적어 두었다 — 「사람이 대본에 적은 것이고 생성 대상이 아니다(§5)」.
// 그 사유가 바로 이 작업이 고쳐 쓰는 결정이므로, 뽑을지 말지는 **생성이 실제로 그것을
// 만들기 시작하는 3단계**에서 정한다. 여기서는 원본을 본다.
{
  const scriptDir = join(vizRoot, 'scenarios');
  // 정답셋 편의 대본(261203 에 옛 2편 MSN-260831-02 을 새 편 MSN-261203-01 로 바꿨다).
  const scripts = gold
    .map((mission) => join(scriptDir, `${mission.mission_id}.json`))
    .filter((path) => existsSync(path))
    .map((path) => JSON.parse(readFileSync(path, 'utf8')));
  const withLoops = scripts.filter((mission) => (mission.refEdges ?? []).length > 0);
  if (withLoops.length === 0) {
    failures.push('되돌아가는 엣지를 가진 대본이 하나도 없다 — 표현 적합성을 확인할 원본이 사라졌다');
  }
  for (const mission of withLoops) {
    const tasksOf = (milestoneId) => mission.tasks.filter((task) => task.milestone === milestoneId).map((task) => task.id);
    for (const edge of mission.refEdges) {
      const fromMilestone = mission.tasks.find((task) => task.id === edge.from)?.milestone;
      const toMilestone = mission.tasks.find((task) => task.id === edge.to)?.milestone;
      if (fromMilestone === undefined || toMilestone === undefined) {
        failures.push(`${mission.missionId}: refEdge ${edge.from}→${edge.to} 의 태스크가 어느 마일스톤 것인지 모른다`);
        continue;
      }
      // 한 마일스톤 안의 되돌아감(「다시 막힘」)은 마일스톤 단위 표현의 몫이 아니다 — 대본의 그림용 엣지로 남는다.
      if (fromMilestone === toMilestone) {
        console.log(`   ${mission.missionId} 마일스톤 안 되돌아감 ${edge.from}→${edge.to} (${fromMilestone}) — 마일스톤 단위로 안 올린다`);
        continue;
      }
      // 마일스톤 단위로 적은 것을 태스크로 펴는 규칙: **끝 노드 → 첫 노드.**
      const expanded = { from: tasksOf(fromMilestone).slice(-1)[0], to: tasksOf(toMilestone)[0] };
      if (expanded.from !== edge.from || expanded.to !== edge.to) {
        failures.push(
          `${mission.missionId}: 마일스톤 단위(${fromMilestone}→${toMilestone})를 펴면 ${expanded.from}→${expanded.to} 인데 `
          + `대본은 ${edge.from}→${edge.to} 다 — 마일스톤 단위 표현이 이 되돌아감을 담지 못한다`,
        );
      } else {
        console.log(`   ${mission.missionId} 되돌아감 — 마일스톤 ${fromMilestone}→${toMilestone} 를 펴면 ${edge.from}→${edge.to} · 대본과 같다`);
      }
    }
  }
}

if (failures.length) {
  console.error(`❌ verify:dep-rules\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
const total = rows.reduce((sum, row) => sum + row.tasks, 0);
const restored = rows.reduce((sum, row) => sum + row.restored, 0);
console.log(`✅ 순환 없음 — 대본 ${rows.length}편 + 무작위 목록 300건, 모든 엣지가 앞을 가리킨다`);
console.log(`✅ 복원 ${restored}/${total} — 기준선과 일치 · 못 복원한 ${KNOWN_GAPS.length}자리는 사유와 함께 못박혀 있다`);
console.log('✅ 합류가 살아 있다 (MSN-260831-01) — 병렬은 만들어지는 것이 아니라 제약이 없어서 남는다');
console.log('✅ 계약 — task.schema.json 의 node_kind 는 노드 문법 5종의 **선택** 필드다');
console.log('✅ 되돌아감을 마일스톤 단위로 적을 수 있다 — 펴면(끝 노드→첫 노드) 대본이 손으로 적은 엣지와 글자까지 같다');
console.log('✅ 규칙이 그것을 실제로 만든다 — 마일스톤 주석 한 줄에서 대본의 태스크 엣지가 나오고, deps 는 한 글자도 안 바뀐다');
console.log('✅ 배타 분기 — 갈래 둘이 판정에 나란히 매달리고 서로에게는 안 매달린다 · 뒤가 갈래 전부에 합류한다');
console.log('✅ 주석이 없으면 아무것도 안 바뀐다 · 앞을 안 가리키는 주석은 무시하고 센다 (지어내지 않는다 · 순환도 안 생긴다)');
console.log(`✅ 대조군 ${controls.length}건 검출 — ${controls.join(' · ')}`);
