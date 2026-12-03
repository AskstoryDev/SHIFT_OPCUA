// ─ 환경변수 → 설정 (검증 포함) ─────────────────────────────────────────────
'use strict';

const os = require('os');
const crypto = require('crypto');

const TOPIC = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/; // EMQX 진입점과 같은 문자 집합, 와일드카드·빈 단계 금지
const DEFAULT_CMD_KEYS = 'CURRENT_MAX,CURRENT_MIN,RPM_MAX,RPM_MIN,CAN_SET_QTY,CAN_A_SET_QTY,CAN_B_SET_QTY,DELAY_TIME';

function raw(name) {
  const v = process.env[name];
  return v === undefined || String(v).trim() === '' ? undefined : String(v).trim();
}
function num(name, def, min, max) {
  const r = raw(name);
  if (r === undefined) return def;
  const v = Number(r);
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${name}=${r} must be an integer ${min}..${max}`);
  return v;
}
function bool(name, def) {
  const r = raw(name);
  if (r === undefined) return def;
  if (['1', 'true', 'yes', 'on'].includes(r.toLowerCase())) return true;
  if (['0', 'false', 'no', 'off'].includes(r.toLowerCase())) return false;
  throw new Error(`${name}=${r} must be a boolean`);
}
function oneOf(name, def, values) {
  const r = raw(name);
  if (r === undefined) return def;
  if (!values.includes(r)) throw new Error(`${name}=${r} must be one of ${values.join('|')}`);
  return r;
}
function required(name) {
  const r = raw(name);
  if (r === undefined) throw new Error(`${name} is required`);
  return r;
}

function topic(name, def) {
  const v = (raw(name) || def).replace(/\/+$/, '');
  if (!TOPIC.test(v)) throw new Error(`${name}=${v} must be letters, digits, _ - separated by /`);
  return v;
}

function loadConfig() {
  const host = os.hostname();
  const pollMs = num('OPCUA_POLL_MS', 1000, 250, 60000);
  const stallS = num('OPCUA_STALL_S', Math.max(3, Math.ceil((3 * pollMs) / 1000)), 1, 600);
  const watchdogS = num('OPCUA_WATCHDOG_S', Math.max(30, stallS + Math.ceil((10 * pollMs) / 1000)), 5, 3600);
  const cfg = {
    registryPath: raw('REGISTRY_PATH'),
    profilesPath: raw('PROFILES_PATH'),
    scope: raw('SCOPE') || '',
    deviceFilter: raw('DEVICE_FILTER') || '',
    opcua: {
      endpoint: raw('OPCUA_ENDPOINT') || 'opc.tcp://nodered:4840',
      securityMode: oneOf('OPCUA_SECURITY_MODE', 'None', ['None', 'Sign', 'SignAndEncrypt']),
      securityPolicy: oneOf('OPCUA_SECURITY_POLICY', 'None', ['None', 'Basic256Sha256', 'Aes128_Sha256_RsaOaep', 'Aes256_Sha256_RsaPss']),
      user: raw('OPCUA_USER') || '',
      password: raw('OPCUA_PASSWORD') || '',
      namespaceIndex: num('OPCUA_NAMESPACE_INDEX', 1, 0, 65535),
      root: raw('OPCUA_ROOT') || 'SAEHAN',
      process: raw('OPCUA_PROCESS') || 'SCREW',
      pollMs, // 이 주기 경계마다 전 변수 Read → 바로 MQTT 발행
      stallS, // 성공한 읽기 없이 이만큼 → 설비 UNCERTAIN, 쓰기 거절(기본: 폴링 3번, 최소 3초)
      watchdogS, // → 클라이언트 재생성(기본: 30초 또는 무응답 판정 + 폴링 10번)
      writeTimeoutMs: num('OPCUA_WRITE_TIMEOUT_MS', 10000, 1000, 60000), // Node-RED 의 MODBUS_WRITE_TIMEOUT_MS(5s)보다 길게
      pkiDir: raw('OPCUA_PKI_DIR') || '/app/pki',
      applicationUri: raw('OPCUA_APPLICATION_URI') || `urn:${host}:saehan-opcua-client`,
      trustServer: bool('OPCUA_TRUST_SERVER', true), // 서버 인증서 자동 신뢰(시험용). 운영은 PKI trusted 폴더에 넣고 false
    },
    mqtt: {
      url: raw('MQTT_URL') || 'mqtt://emqx:1883',
      user: required('MQTT_BRIDGE_USER'),
      password: required('MQTT_BRIDGE_PASSWORD'),
      // 고정 ID 면 client 계정으로 같은 ID 접속 시 브리지가 밀려난다 → 무작위 꼬리(세션은 clean 이라 고정할 이유 없음)
      clientId: `${raw('MQTT_CLIENT_ID') || 'saehan-opcua-client'}-${crypto.randomBytes(4).toString('hex')}`,
      prefix: topic('MQTT_TOPIC_PREFIX', 'saehan/screw'),
      bridgeTopic: topic('MQTT_BRIDGE_STATUS_TOPIC', 'saehan/bridge/status'),
      dataRetain: bool('MQTT_DATA_RETAIN', true),
      dataQos: num('MQTT_DATA_QOS', 0, 0, 1),
      // data 는 매 폴링 뒤 전 설비(값이 그대로여도). true 면 값·품질이 바뀐 설비만
      dataOnChange: bool('MQTT_DATA_ON_CHANGE', false),
    },
    commands: {
      // AI 가 쓰는 설정값(프로파일 RW 필드만 — 기동 시 검사). 그 설비 프로파일에 없는 키는 서버가 BadNodeIdUnknown
      allowedKeys: (raw('CMD_ALLOWED_KEYS') || DEFAULT_CMD_KEYS).split(',').map((s) => s.trim()).filter(Boolean),
      maxAgeS: num('CMD_MAX_AGE_S', 10, 1, 3600), // ts 기준 유효시간(받을 때·실행 직전 모두 확인)
      maxSkewS: num('CMD_MAX_CLOCK_SKEW_S', 5, 0, 60), // ts 가 이만큼보다 미래면 거부
      dedupeS: num('CMD_DEDUPE_S', 60, 1, 3600),
      queuePerDevice: num('CMD_QUEUE_PER_DEVICE', 4, 1, 100),
      // 펄스 뒤 되읽기 확인 대기(0=안 함) — 되돌린 뒤 Modbus 읽기 두 주기를 OPC UA 로 봐야 하므로 폴링 주기에 맞춰 늘린다
      verifyMs: num('CMD_VERIFY_MS', Math.max(5000, 4 * pollMs), 0, 300000),
      guardS: num('CMD_GUARD_S', 60, 0, 3600), // 펄스 뒤 비트 감시 시간(0=안 함)
      drainS: num('SHUTDOWN_DRAIN_S', 25, 0, 120), // 종료 시 실행 중 명령을 기다리는 최대 시간
    },
    statusPort: num('STATUS_PORT', 8081, 0, 65535),
    logLevel: oneOf('LOG_LEVEL', 'info', ['debug', 'info', 'warn', 'error']),
  };
  const o = cfg.opcua;
  const k = cfg.commands;
  if (o.stallS >= o.watchdogS) throw new Error(`OPCUA_STALL_S=${o.stallS} must be less than OPCUA_WATCHDOG_S=${o.watchdogS}`);
  // 한두 번 늦은 읽기로 UNCERTAIN 이 깜빡이지 않게 — 무응답 판정은 폴링 3번 이상
  if (o.stallS * 1000 < o.pollMs * 3) throw new Error(`OPCUA_STALL_S=${o.stallS} must be >= ${Math.ceil((3 * o.pollMs) / 1000)} for OPCUA_POLL_MS=${o.pollMs}`);
  // 중복 제거 기간이 명령 유효시간보다 짧으면 늦게 온 재전송이 '처음 보는 명령'으로 실행될 수 있다
  if (k.dedupeS <= k.maxAgeS + k.maxSkewS) throw new Error('CMD_DEDUPE_S must be greater than CMD_MAX_AGE_S + CMD_MAX_CLOCK_SKEW_S');
  return cfg;
}

module.exports = { loadConfig, DEFAULT_CMD_KEYS };
