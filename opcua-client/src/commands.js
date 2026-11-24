// ─ MQTT 명령 해석(순수 함수) ─────────────────────────────────────────────
// 토픽   <prefix>/<TAG>/cmd
// 본문   {"key":"REMOTE_ON","value":true,"requestId":"ai-0001","ts":"2026-10-21T10:00:00Z","pulseMs":1000}
//        key        CMD_ALLOWED_KEYS 중 하나
//        value      true/false, 1/0, "1"/"0", "true"/"false"
//        requestId  (필수) 1~64자 — 결과 매칭·중복 제거. 같은 ID 의 재전송(QoS 1 DUP 등)은 다시 쓰지 않는다
//        ts         (필수) ISO 문자열 또는 epoch ms. CMD_MAX_AGE_S 보다 오래되면(대기열에서 기다린 시간 포함) 실행하지 않는다
//        pulseMs    (선택, value=true 일 때만) true 를 쓰고 pulseMs 뒤 false 로 되돌린다 — 시작/종료 신호를 펄스로 줄 때
// 무시   잔류(retained) 명령 — 재연결·재구독 때 오래된 지령이 다시 실행되는 것을 막는다(브리지가 브로커에서 지운다)
// 거부   위 조건 위반 → cmd/result 로 사유를 돌려준다
'use strict';

const { topics, tagFromCmdTopic } = require('./topics');

const PULSE_MIN_MS = 100;
const PULSE_MAX_MS = 10000;
const REQUEST_ID = /^[\x21-\x7e]{1,64}$/; // 공백·제어문자 없는 ASCII 1~64자

function toBool(v) {
  if (v === true || v === 1 || v === '1' || v === 'true') return true;
  if (v === false || v === 0 || v === '0' || v === 'false') return false;
  return undefined;
}

function toMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts === 'string' && ts.trim()) {
    const t = Date.parse(ts);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

// 반환: { action: 'ignore', reason, tag? }
//     | { action: 'reject', tag, key, requestId, status, error }
//     | { action: 'write', tag, key, value, requestId, tsMs, pulseMs? }
function parseCommand({ prefix, topic, payload, retain, now, tags, allowedKeys, maxAgeS, maxSkewS = 5 }) {
  const tag = tagFromCmdTopic(prefix, topic);
  if (!tag) return { action: 'ignore', reason: 'not a command topic' };
  const text = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload);
  if (text === '') return { action: 'ignore', reason: 'empty payload', tag }; // 잔류 삭제 메시지 포함
  if (retain) return { action: 'ignore', reason: 'retained command', tag };
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return { action: 'reject', tag, requestId: null, status: 'BadDecodingError', error: 'payload is not JSON' };
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { action: 'reject', tag, requestId: null, status: 'BadDecodingError', error: 'payload must be a JSON object' };
  }
  const key = typeof msg.key === 'string' ? msg.key : undefined;
  const validId = typeof msg.requestId === 'string' && REQUEST_ID.test(msg.requestId);
  const base = { tag, key, requestId: validId ? msg.requestId : null };
  if (!validId) return { action: 'reject', ...base, status: 'BadInvalidArgument', error: 'requestId (1-64 printable ASCII chars) is required' };
  if (!tags.has(tag)) return { action: 'reject', ...base, status: 'BadNodeIdUnknown', error: `unknown device ${tag}` };
  if (!key || !allowedKeys.includes(key)) {
    return { action: 'reject', ...base, status: 'BadNotWritable', error: `key must be one of ${allowedKeys.join(', ')}` };
  }
  const value = toBool(msg.value);
  if (value === undefined) return { action: 'reject', ...base, status: 'BadTypeMismatch', error: 'value must be true/false (1/0)' };
  if (msg.ts === undefined) return { action: 'reject', ...base, status: 'BadInvalidTimestamp', error: 'ts (ISO time or epoch ms) is required' };
  const tsMs = toMs(msg.ts);
  if (tsMs === undefined) return { action: 'reject', ...base, status: 'BadInvalidTimestamp', error: 'ts must be ISO time or epoch ms' };
  if (now - tsMs > maxAgeS * 1000) return { action: 'reject', ...base, status: 'BadRequestTimeout', error: `command older than ${maxAgeS}s` };
  if (tsMs - now > maxSkewS * 1000) return { action: 'reject', ...base, status: 'BadInvalidTimestamp', error: `ts is more than ${maxSkewS}s in the future — check clocks (NTP)` };
  let pulseMs;
  if (msg.pulseMs !== undefined) {
    if (!Number.isInteger(msg.pulseMs) || msg.pulseMs < PULSE_MIN_MS || msg.pulseMs > PULSE_MAX_MS) {
      return { action: 'reject', ...base, status: 'BadOutOfRange', error: `pulseMs must be an integer ${PULSE_MIN_MS}..${PULSE_MAX_MS}` };
    }
    if (value !== true) return { action: 'reject', ...base, status: 'BadInvalidArgument', error: 'pulseMs needs value=true' };
    pulseMs = msg.pulseMs;
  }
  return { action: 'write', tag, key, value, requestId: msg.requestId, tsMs: Math.min(tsMs, now), ...(pulseMs ? { pulseMs } : {}) };
}

function resultPayload({ tag, key, value, requestId, ok, status, error, writes, verified }, now) {
  const out = { requestId, tag, key, ok, status, ts: new Date(now).toISOString() };
  if (value !== undefined) out.value = value;
  if (writes) out.writes = writes;
  if (verified !== undefined) out.verified = verified;
  if (error) out.error = error;
  return out;
}

// 허용 키는 프로파일에서 RW 인 BIT 필드여야 한다(값은 true/false 로만 받는다)
function checkAllowedKeys(allowedKeys, profiles) {
  if (!allowedKeys.length) throw new Error('CMD_ALLOWED_KEYS is empty');
  for (const k of allowedKeys) {
    const f = profiles.fields[k];
    if (!f) throw new Error(`CMD_ALLOWED_KEYS: unknown field ${k}`);
    if (f.type !== 'BIT' || f.access !== 'RW') throw new Error(`CMD_ALLOWED_KEYS: ${k} is not a writable BIT field`);
  }
}

module.exports = {
  parseCommand,
  resultPayload,
  checkAllowedKeys,
  toBool,
  cmdTopicFilter: (prefix) => topics(prefix).cmdFilter,
  tagFromCmdTopic,
  PULSE_MIN_MS,
  PULSE_MAX_MS,
};
