/**
 * src/scenarios/manifest.ts
 *
 * 대본 라이브러리의 **목록 원천.** 파일 이름이 여기 한 곳에만 있다.
 *
 * 데이터 적재 경로는 환경마다 다를 수밖에 없다 — 브라우저는 번들 import(`library.ts`),
 * 게이트웨이는 readFileSync(`gateway/script-engine.ts`), 검증도 readFileSync. 적재가
 * 세 곳이어도 **무엇을 적재하는지는 이 목록 하나**라서, 대본을 더할 때 한쪽만 늘어
 * 조용히 갈라지는 일을 막는다. `library.ts` 가 기동 시 목록과 실제 import 를 대조한다.
 */

/**
 * registry 세계 대본. `scenarios/<id>.json`.
 * `MSN-260915-01`(문 앞까지 자율주행)은 유니티가 로봇을 몰고 pi1 이 중계한다 — `driver: 'relay'`.
 * `MSN-260927-01`(장치 두 대를 @까지 이동)은 장비를 정하지 않고 자리 둘만 둔다 — 사람이 카드를 끌어 앉힌다.
 * `MSN-261027-01`(박스 앞까지 이동)은 문 찾기 흐름 그대로 대상만 박스다 — 2D 맵 없이 탐지 결과만으로 경로를 낸다.
 * `MSN-261123-01~03`(문 · 박스 · @ — data_stream)은 `turn 45°` 여러 번 + data_stream 스캔 창구로 찾는 새 흐름이다.
 * 옛 편(260909-01 · 261027-01 · 260929-01)과 문장이 같아서, 탐지 방식 설정에 맞는 쪽만 매칭에 선다(`detectSource.ts`).
 */
export const SCRIPT_IDS = ['MSN-260831-01', 'MSN-260831-02', 'MSN-260831-03', 'MSN-260909-01', 'MSN-260915-01', 'MSN-260927-01', 'MSN-260929-01', 'MSN-260929-02', 'MSN-261027-01', 'MSN-261123-01', 'MSN-261123-02', 'MSN-261123-03', 'MSN-261203-01'] as const;

/**
 * 옛 편 — HCI 전달본·논문용이라 파일은 한 글자도 고치지 않는다(verify:scenario).
 * 매칭 규칙은 사이드카 `scenarios/<id>.match.json` 에 있다.
 */
export const LEGACY_ID = 'MSN-260826-01' as const;
