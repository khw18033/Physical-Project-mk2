/**
 * scripts/twin-map-cmd.mjs (261207 신설 — 트윈 맵 확정 · 거절 명령)
 *
 * **data_stream 트윈 러너에 「맵 확정」 · 「확정 제안 거절」 명령을 넣는다.** 가시화 창구가 Redis 에 **쓰는** 유일한 자리다.
 * 쓰는 곳은 스트림 `twin_map_cmd:<구역>` 하나, 명령은 `XADD` 하나다. 다른 키 · 다른 명령은 만들 수 없다.
 *
 * 규약은 data_stream `ds_resources/twin/mapconfirm.py` 에 적힌 그대로다:
 *   XADD twin_map_cmd:<zone> * data <JSON {"cmd": "confirm"|"reject", "map_id", "by", "note", "expect_work_saved_at_ms"}>
 * 러너는 맵을 저장할 때(기본 120 초마다) 이 스트림을 읽어 처리하고, 결과를 `twin_stream:<zone>` 에 kind `map_confirmed`
 * {ok, cmd, map_id, version, by, error} 로 낸다. 그래서 답은 바로 오지 않는다(최대 저장 주기만큼).
 *
 * - `confirm`: work(자동 갱신 판)를 versions/vNNNN 으로 복사한다. `expect_work_saved_at_ms` 를 주면 제안 뒤 지도가
 *   바뀐 경우 러너가 거절한다(본 것과 다른 판을 확정하지 않게). 제안이 없어도 지금 판을 확정할 수 있다.
 * - `reject`: 열린 제안을 거절한다. 다음 제안은 러너가 최소 간격 뒤에 다시 낸다.
 * - `by`(누가)는 꼭 있어야 한다 — 러너의 확정 기록(`confirm.jsonl`)에 남는다.
 *
 * 스트림 길이는 `MAXLEN ~ 100` 으로 묶는다(명령은 드물다). 순수 함수(`validateMapCmd` · `mapCmdCommand`)는 검사가 그대로 부른다.
 */

import net from 'node:net';
import { KEY_PART, encodeCommand, parseResp } from './vision-redis-latest.mjs';

export const MAP_CMD_MAXLEN = 100;
const MAP_ID = /^[A-Za-z0-9_.-]{1,80}$/;
const BY_MAX = 40;
const NOTE_MAX = 300;

/**
 * 화면이 보낸 몸통 → 러너에 넣을 명령. 모양이 아니면 `{ error }`.
 * @param {unknown} body
 */
export function validateMapCmd(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { error: '명령 모양이 아닙니다' };
  const b = /** @type {Record<string, unknown>} */ (body);
  if (b.cmd !== 'confirm' && b.cmd !== 'reject') return { error: 'cmd 는 confirm, reject 둘뿐입니다' };
  const by = typeof b.by === 'string' ? b.by.trim() : '';
  if (by === '' || by.length > BY_MAX || /[\u0000-\u001f]/.test(by)) return { error: `누가 했는지(by)를 1 ~ ${BY_MAX}자로 적어야 합니다` };
  const note = b.note === undefined || b.note === null ? '' : typeof b.note === 'string' ? b.note.trim() : null;
  if (note === null || note.length > NOTE_MAX || /[\u0000]/.test(note)) return { error: `메모는 ${NOTE_MAX}자까지입니다` };
  const mapId = b.map_id === undefined || b.map_id === null || b.map_id === '' ? null : b.map_id;
  if (mapId !== null && (typeof mapId !== 'string' || !MAP_ID.test(mapId))) return { error: '맵 이름 형식이 아닙니다' };
  const expect = b.expect_work_saved_at_ms === undefined || b.expect_work_saved_at_ms === null ? null : b.expect_work_saved_at_ms;
  if (expect !== null && !(typeof expect === 'number' && Number.isInteger(expect) && expect > 0)) return { error: '제안 시각 형식이 아닙니다' };
  if (b.cmd === 'reject' && expect !== null) return { error: '거절에는 제안 시각을 넣지 않습니다' };
  const cmd = { cmd: b.cmd, map_id: mapId, by, note };
  if (expect !== null) cmd.expect_work_saved_at_ms = expect;
  return { cmd };
}

/** 구역 → 명령 스트림 키. 구역 이름이 아니면 null. */
export function mapCmdKey(zone) {
  return typeof zone === 'string' && KEY_PART.test(zone) ? `twin_map_cmd:${zone}` : null;
}

/** 보낼 Redis 명령(인자 배열). */
export function mapCmdCommand(key, cmd) {
  return ['XADD', key, 'MAXLEN', '~', String(MAP_CMD_MAXLEN), '*', 'data', JSON.stringify(cmd)];
}

/** `XADD` 한 번 → 새 항목 id. `connect` 는 검사가 갈아 끼운다. */
export function sendMapCmd({ host, port, key, cmd, timeoutMs = 4000, connect = net.connect }) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    let buf = Buffer.alloc(0);
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`${timeoutMs / 1000}초 안에 Redis 가 답하지 않았습니다`)), timeoutMs);
    socket.on('connect', () => socket.write(encodeCommand(mapCmdCommand(key, cmd))));
    socket.on('error', (error) => finish(error));
    socket.on('close', () => finish(new Error('Redis 가 답 없이 닫았습니다')));
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let got;
      try { got = parseResp(buf); } catch (error) { finish(error); return; }
      if (got === null) return;
      const [value] = got;
      if (value !== null && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value) && 'error' in value) { finish(new Error(`Redis: ${value.error}`)); return; }
      finish(null, Buffer.isBuffer(value) ? value.toString('utf8') : String(value));
    });
  });
}
