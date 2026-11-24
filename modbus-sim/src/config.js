// ─ 환경변수 → 설정 (검증 포함) ─────────────────────────────────────────────
// 배치
//   BIND_MODE=ip   (기본) 설비마다 레지스트리의 실제 IP:502 에 바인드 → Node-RED가 현장과 같은 주소로 폴링.
//                  ADD_IP_ALIASES=1 이면 시작 시 컨테이너 인터페이스에 IP 별칭 추가(cap_add NET_ADMIN, root).
//   BIND_MODE=port 0.0.0.0:simPort(15001~) — 별칭 없이 단순하게(로컬 개발용)
'use strict';

function raw(name) {
  const v = process.env[name];
  return v === undefined || String(v).trim() === '' ? undefined : String(v).trim();
}
function num(name, def, { min = -Infinity, max = Infinity, integer = true } = {}) {
  const r = raw(name);
  if (r === undefined) return def;
  const v = Number(r);
  if (!Number.isFinite(v) || (integer && !Number.isInteger(v)) || v < min || v > max) {
    throw new Error(`${name}=${r} must be ${integer ? 'an integer' : 'a number'} in ${min}..${max}`);
  }
  return v;
}
function bool(name, def) {
  const r = raw(name);
  if (r === undefined) return def;
  const s = r.toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  throw new Error(`${name}=${r} must be a boolean (1/0/true/false)`);
}
function range(name, def) {
  const r = raw(name);
  if (r === undefined) return def;
  const m = r.match(/^(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?$/);
  if (!m) throw new Error(`${name}=${r} must be "N" or "MIN-MAX"`);
  const lo = Number(m[1]);
  const hi = m[2] === undefined ? lo : Number(m[2]);
  if (hi < lo) throw new Error(`${name}=${r}: MAX < MIN`);
  return [lo, hi];
}
function oneOf(name, def, values) {
  const r = raw(name);
  if (r === undefined) return def;
  if (!values.includes(r)) throw new Error(`${name}=${r} must be one of ${values.join('|')}`);
  return r;
}

function loadConfig() {
  return {
    registryPath: raw('REGISTRY_PATH'),
    profilesPath: raw('PROFILES_PATH'),
    bindMode: oneOf('BIND_MODE', 'ip', ['ip', 'port']),
    bindHost: raw('BIND_HOST') || '0.0.0.0',
    addAliases: bool('ADD_IP_ALIASES', false),
    aliasIface: raw('IP_ALIAS_IFACE') || 'eth0',
    aliasPrefix: num('IP_ALIAS_PREFIX', 24, { min: 8, max: 32 }),
    dropPrivs: raw('DROP_PRIVS') || '', // 예: node — 바인드 후 root 권한 반납
    deviceFilter: raw('DEVICE_FILTER') || '', // 정규식, 예: ^H(7[4-9]|80)$
    count: num('SIM_COUNT', 0, { min: 0, max: 1000 }), // 0 = 레지스트리 전체
    unitId: num('MODBUS_UNIT_ID', 255, { min: 1, max: 255 }), // 255 = 모든 unit id 응답
    tickMs: num('TICK_MS', 100, { min: 10, max: 5000 }),
    idleTimeoutMs: num('IDLE_TIMEOUT_S', 300, { min: 10, max: 86400 }) * 1000,
    logEveryS: num('LOG_EVERY_S', 60, { min: 0, max: 86400 }),
    statusPort: num('STATUS_PORT', 0, { min: 0, max: 65535 }),
    model: {
      wordOrder: oneOf('WORD_ORDER', 'LH', ['LH', 'HL']),
      localAuto: bool('LOCAL_AUTO', true),
      localRunS: range('LOCAL_RUN_S', [120, 600]),
      localStopS: range('LOCAL_STOP_S', [30, 120]),
      initialRunningRatio: num('INITIAL_RUNNING_RATIO', 0.7, { min: 0, max: 1, integer: false }),
      dmpErrPerHour: num('DMP_ERR_PER_HOUR', 0.2, { min: 0, integer: false }),
      dmpErrS: range('DMP_ERR_S', [30, 120]),
      anomalyPerHour: num('ANOMALY_PER_HOUR', 0.5, { min: 0, integer: false }),
      anomalyS: range('ANOMALY_S', [20, 90]),
      fillDoneStop: bool('FILL_DONE_STOP', true),
      cmdAutoReset: bool('CMD_AUTO_RESET', false),
      remoteAllowedDefault: bool('REMOTE_ALLOWED_DEFAULT', true),
      remoteTogglePerHour: num('REMOTE_TOGGLE_PER_HOUR', 0, { min: 0, integer: false }),
      warnMaskS: num('WARN_MASK_S', 5, { min: 0, max: 3600, integer: false }),
      seed: raw('SEED') || 'saehan-modbus-sim',
    },
  };
}

module.exports = { loadConfig };
