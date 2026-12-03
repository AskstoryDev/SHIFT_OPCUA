// ─ MQTT 명령 해석(순수 함수) ─────────────────────────────────────────────
// 토픽   <prefix>/<TAG>/cmd
// 본문   {"key":"CURRENT_MAX","value":61.2,"requestId":"ai-0001","ts":"2026-11-30T10:00:00Z"}
//        key        CMD_ALLOWED_KEYS 중 하나 — 프로파일에서 RW 인 설정값(MAX/MIN 전류·RPM, 깡통설정수량, DELAY_TIME)
//        value      실제값. 배율 있는 필드(CURRENT_MAX/MIN, ×0.01 A)는 소수 2자리까지(61.2, "61.20"),
//                   나머지 WORD/DWORD 는 0 이상 정수(1500, "1500"). BIT 키는 true/false, 1/0, "1"/"0", "true"/"false"
//        requestId  (필수) 1~64자 — 결과 매칭·중복 제거. 같은 ID 의 재전송(QoS 1 DUP 등)은 다시 쓰지 않는다
//        ts         (필수) ISO 문자열 또는 epoch ms. CMD_MAX_AGE_S 보다 오래되면(대기열에서 기다린 시간 포함) 실행하지 않는다
//        pulseMs    (선택, BIT 키에 value=true 일 때만) true 를 쓰고 pulseMs 뒤 false 로 되돌린다
// 무시   잔류(retained) 명령 — 재연결·재구독 때 오래된 지령이 다시 실행되는 것을 막는다(브리지가 브로커에서 지운다)
// 거부   위 조건 위반 → cmd/result 로 사유를 돌려준다
'use strict';

const { topics, tagFromCmdTopic } = require('./topics');

const PULSE_MIN_MS = 100;
const PULSE_MAX_MS = 10000;
const REQUEST_ID = /^[\x21-\x7e]{1,64}$/; // 공백·제어문자 없는 ASCII 1~64자
const RAW_MAX = { WORD: 0xffff, DWORD: 0xffffffff };
const INT_TEXT = /^\s*\d+\s*$/; // config/map.js parseWriteValue 와 같은 규칙
const DEC_TEXT = /^\s*\d+(\.\d+)?\s*$/;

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

// 필드 → OPC UA DataType 이름(Node-RED 주소공간과 같은 규칙). 배율이 있으면 실제값(소수)이라 Double
function opcuaType(f) {
  if (f.type === 'BIT') return 'Boolean';
  if (f.scale != null) return 'Double';
  return f.type === 'DWORD' ? 'UInt32' : 'UInt16';
}

// 배율 → 실제값 소수 자릿수(0.01 → 2, 배율 없음 → 0)
const decimalsOf = (f) => (f.scale == null ? 0 : Math.max(0, Math.round(-Math.log10(f.scale))));

// 명령 값 → OPC UA 에 쓸 값. 반환: { value } | { status, error }
//   BIT → boolean, 배율 없는 WORD/DWORD → 정수, 배율 있는 필드 → 실제값(Double, 소수 자릿수 정규화 — "61.20" → 61.2)
//   원시값(PLC 에 들어갈 값)이 WORD 0~65535, DWORD 0~4294967295 안이어야 한다
function parseValue(f, v) {
  const fail = (status, error) => ({ status, error: `${f.key}: ${error}` });
  const shown = typeof v === 'number' ? String(v) : JSON.stringify(v);
  if (f.type === 'BIT') {
    const b = toBool(v);
    return b === undefined ? fail('BadTypeMismatch', `value must be true/false (1/0), got ${shown}`) : { value: b };
  }
  const dec = decimalsOf(f);
  let n;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && (f.scale == null ? INT_TEXT : DEC_TEXT).test(v)) n = Number(v);
  else return fail('BadTypeMismatch', `value must be ${f.scale == null ? 'an integer' : `a number with at most ${dec} decimal place(s)`}, got ${shown}`);
  if (!Number.isFinite(n)) return fail('BadTypeMismatch', `value must be a finite number, got ${shown}`);
  const max = RAW_MAX[f.type];
  const range = f.scale == null ? `0..${max}` : `0..${Number((max * f.scale).toFixed(dec))}`;
  if (n < 0) return fail('BadOutOfRange', `value ${n} out of range ${range}`);
  let raw;
  if (f.scale == null) {
    if (!Number.isInteger(n)) return fail('BadTypeMismatch', `value ${n} is not an integer`);
    raw = n;
  } else {
    // 10^dec 를 곱해 원시값을 구한다(0.01 로 나누는 것보다 부동소수 오차가 작다 — map.js 와 같은 방식)
    const x = dec > 0 ? n * 10 ** dec : n / f.scale;
    raw = Math.round(x);
    if (Math.abs(x - raw) > 1e-6) return fail('BadOutOfRange', dec > 0 || f.scale === 1 ? `value ${n} allows at most ${dec} decimal place(s)` : `value ${n} must be a multiple of ${f.scale}`);
  }
  if (raw > max) return fail('BadOutOfRange', `value ${n} out of range ${range}`);
  if (raw === 0) return { value: 0 }; // -0 → 0
  return { value: f.scale == null ? raw : Number((raw * f.scale).toFixed(dec)) };
}

// 반환: { action: 'ignore', reason, tag? }
//     | { action: 'reject', tag, key, requestId, status, error }
//     | { action: 'write', tag, key, value, requestId, tsMs, pulseMs? }
// fields = commandFields() 결과(허용 키 → 필드 정보)
function parseCommand({ prefix, topic, payload, retain, now, tags, fields, maxAgeS, maxSkewS = 5 }) {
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
  const f = key !== undefined && Object.hasOwn(fields, key) ? fields[key] : undefined;
  if (!f) return { action: 'reject', ...base, status: 'BadNotWritable', error: `key must be one of ${Object.keys(fields).join(', ')}` };
  const pv = parseValue(f, msg.value);
  if (pv.error) return { action: 'reject', ...base, status: pv.status, error: pv.error };
  const value = pv.value;
  if (msg.ts === undefined) return { action: 'reject', ...base, status: 'BadInvalidTimestamp', error: 'ts (ISO time or epoch ms) is required' };
  const tsMs = toMs(msg.ts);
  if (tsMs === undefined) return { action: 'reject', ...base, status: 'BadInvalidTimestamp', error: 'ts must be ISO time or epoch ms' };
  if (now - tsMs > maxAgeS * 1000) return { action: 'reject', ...base, status: 'BadRequestTimeout', error: `command older than ${maxAgeS}s` };
  if (tsMs - now > maxSkewS * 1000) return { action: 'reject', ...base, status: 'BadInvalidTimestamp', error: `ts is more than ${maxSkewS}s in the future — check clocks (NTP)` };
  let pulseMs;
  if (msg.pulseMs !== undefined) {
    if (f.type !== 'BIT') return { action: 'reject', ...base, status: 'BadInvalidArgument', error: `pulseMs is only for BIT (true/false) keys — ${key} is ${f.type}` };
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

// 허용 키 검사(기동 시) → { KEY: { key, type, scale?, unit?, dataType } }. 프로파일에서 RW 인 필드만 허용
function commandFields(allowedKeys, profiles) {
  if (!allowedKeys.length) throw new Error('CMD_ALLOWED_KEYS is empty');
  const out = {};
  for (const k of allowedKeys) {
    const f = Object.hasOwn(profiles.fields, k) ? profiles.fields[k] : undefined;
    if (!f) throw new Error(`CMD_ALLOWED_KEYS: unknown field ${k}`);
    if (f.access !== 'RW') throw new Error(`CMD_ALLOWED_KEYS: ${k} is read-only (access ${f.access})`);
    if (!['BIT', 'WORD', 'DWORD'].includes(f.type)) throw new Error(`CMD_ALLOWED_KEYS: ${k} has unknown type ${f.type}`);
    out[k] = { key: k, type: f.type, dataType: opcuaType(f) };
    if (f.scale != null) out[k].scale = f.scale;
    if (f.unit) out[k].unit = f.unit;
  }
  return out;
}

module.exports = {
  parseCommand,
  parseValue,
  resultPayload,
  commandFields,
  opcuaType,
  toBool,
  cmdTopicFilter: (prefix) => topics(prefix).cmdFilter,
  tagFromCmdTopic,
  PULSE_MIN_MS,
  PULSE_MAX_MS,
};
