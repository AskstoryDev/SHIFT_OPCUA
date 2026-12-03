// ─ Node-RED ↔ node-red-contrib-modbus ↔ OPC UA 접착층 (settings.js 의 functionGlobalContext.saehan) ──────
// Modbus 통신 자체는 플로우의 node-red-contrib-modbus 노드가 한다(설비마다 modbus-client + Modbus-Read + Modbus-Flex-Write,
// tools/build-flows.js 가 레지스트리로 생성). 이 모듈은 그 결과를 설비별 상태로 모으고(OPC UA·HTTP 가 읽음),
// OPC UA/HTTP 쓰기를 해당 설비의 Flex-Write 노드로 보낸 뒤 결과를 기다려 돌려준다.
//
//   Modbus-Read(topic "<TAG>|<블록>") ──▶ [수집] ingest()          → DeviceState.values / quality
//   OPC UA·HTTP write() ──▶ writeSink ──▶ [쓰기 분배] ──▶ Modbus-Flex-Write(topic "w:<id>") ──▶ [쓰기 결과] writeDone()
//
// 블록: 프로파일의 읽기 구간(40000~40011, 43000~)마다 Modbus-Read 가 하나씩 같은 주기로 읽는다. 블록마다 마지막 데이터와
//   마지막 성공 시각을 두고, 모든 블록이 한 번씩 들어온 뒤부터 합쳐서 해석한다. 품질·타임스탬프는 가장 오래된 블록 기준.
// 값:   raw = PLC 원시값(비트 read-modify-write 와 내부 판단용), values = 실제값(map.toEng, OPC UA·HTTP 로 나가는 값).
//   쓰기 값도 실제값으로 받는다(CURRENT_MAX 61.2 → PLC 6120).
'use strict';

const path = require('path');
const map = require(path.join(__dirname, '..', '..', 'config', 'map'));
const { buildAddressSpace: build } = require('./opcua-space');

class WriteError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // offline | comm | timeout | queue-full | read-only | not-permitted | bad-value | unknown-field | unknown-device
  }
}

function env(name, def) {
  const v = process.env[name];
  return v === undefined || v === '' ? def : v;
}
function envInt(name, def, min, max) {
  const v = Number(env(name, def));
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${name}=${process.env[name]} must be an integer ${min}..${max}`);
  return v;
}
function envOptions() {
  const writePolicy = env('WRITE_POLICY', 'registry');
  if (!['registry', 'all', 'none'].includes(writePolicy)) throw new Error('WRITE_POLICY must be registry|all|none');
  const wordOrder = env('WORD_ORDER', 'LH');
  if (!['LH', 'HL'].includes(wordOrder)) throw new Error('WORD_ORDER must be LH|HL');
  return {
    writePolicy,
    pollMs: envInt('POLL_MS', 1000, 100, 60000),
    staleFactor: envInt('STALE_FACTOR', 3, 2, 100),
    writeTimeoutMs: envInt('MODBUS_WRITE_TIMEOUT_MS', 5000, 500, 60000),
    maxPendingWrites: envInt('MODBUS_MAX_PENDING_WRITES', 20, 1, 1000),
    wordOrder,
  };
}

// 설비 1대의 최신 상태(OPC UA 변수 getter·HTTP 가 읽는다)
class DeviceState {
  constructor(device, profiles, opts, rt) {
    this.device = device;
    this.tag = device.tag;
    this.opts = opts;
    this.rt = rt;
    this.fields = map.fieldsOf(device, profiles, { policy: opts.writePolicy });
    this.fieldByKey = Object.fromEntries(this.fields.map((f) => [f.key, f]));
    // 블록별 마지막 데이터·성공 시각·오류. ok=false 는 마지막 읽기가 실패한 블록
    this.blocks = map.blocksOf(device, profiles).map((b) => ({ ...b, data: null, lastGood: 0, ok: true, error: null }));
    this.raw = null; // PLC 원시값
    this.values = null; // 실제값
    this.lastGood = 0; // 가장 오래된 블록의 마지막 성공 시각(= sourceTimestamp)
    this.lastMsg = 0;
    this.lastError = null;
    this.state = 'init'; // init | online | offline
    this.pending = 0;
    this.stats = { reads: 0, readErrors: 0, writes: 0, writeErrors: 0 };
  }

  // Modbus-Read 결과 1건(블록 1개). error 가 있으면(emptyMsgOnFail) 통신 실패.
  ingest(blockIndex, payload, error, now) {
    this.lastMsg = now;
    const b = this.blocks[blockIndex];
    if (!b) return;
    if (error || !Array.isArray(payload) || payload.length !== b.len) {
      this.stats.readErrors++;
      const msg = `HR ${b.addr}~${b.addr + b.len - 1}: ${error ? error.message || String(error) : `bad payload (${Array.isArray(payload) ? payload.length : typeof payload})`}`;
      if (b.ok || b.error !== msg) this.rt.log(`[modbus] ${this.tag} ${this.device.ip} ${msg}`);
      b.ok = false;
      b.error = msg;
    } else {
      this.stats.reads++;
      b.data = payload;
      b.lastGood = now;
      if (!b.ok) this.rt.log(`[modbus] ${this.tag} HR ${b.addr}~${b.addr + b.len - 1} recovered`);
      b.ok = true;
      b.error = null;
      if (this.blocks.every((x) => x.data)) this.decode();
    }
    const failed = this.blocks.find((x) => !x.ok);
    this.lastError = failed ? failed.error : null;
    this.state = failed ? 'offline' : this.raw ? 'online' : 'init';
    this.lastGood = this.blocks.every((x) => x.lastGood) ? Math.min(...this.blocks.map((x) => x.lastGood)) : 0;
  }

  // 모든 블록의 최신 데이터를 합쳐 원시값·실제값 갱신
  decode() {
    this.raw = map.decodeBlocks(this.fields, this.blocks, this.opts.wordOrder);
    this.values = Object.fromEntries(this.fields.map((f) => [f.key, map.toEng(f, this.raw[f.key])]));
  }

  word(addr) {
    for (const b of this.blocks) if (b.data && addr >= b.addr && addr < b.addr + b.len) return b.data[addr - b.addr];
    return undefined;
  }

  // 모든 블록에 같은 규칙: GOOD = 전 블록 최근 읽기 성공 / UNCERTAIN = 어느 블록이든 3주기 넘게 새 값 없음
  // BAD = 어느 블록이든 마지막 읽기 실패 또는 12주기 넘게 무소식, 아직 한 번도 못 읽은 블록이 있음
  quality(now = Date.now()) {
    if (!this.lastGood || this.state !== 'online') return 'BAD';
    const age = now - this.lastGood;
    const stale = this.opts.pollMs * this.opts.staleFactor;
    if (age > stale * 4) return 'BAD';
    return age > stale ? 'UNCERTAIN' : 'GOOD';
  }

  // value = 실제값(배율 필드는 61.2 처럼 소수, 그 외 정수). 원시값 변환·범위 검사는 map.encodeWrite
  write(key, value) {
    const f = this.fieldByKey[key];
    if (!f) return Promise.reject(new WriteError('unknown-field', `${this.tag}: no field ${key} in profile ${this.device.profile}`));
    if (f.access !== 'RW') return Promise.reject(new WriteError('read-only', `${this.tag}.${key} is read-only`));
    if (!f.writable) {
      const why = this.opts.writePolicy === 'none' ? 'all writes off' : `AI 메모리 테이블 ${this.device.mapStatus || '-'}`;
      return Promise.reject(new WriteError('not-permitted', `${this.tag}.${key} write not permitted (${why}, WRITE_POLICY=${this.opts.writePolicy})`));
    }
    let req;
    try {
      // BIT 는 마지막으로 읽은 워드에서 해당 비트만 바꿔 FC06 (지금 맵에는 쓰기 BIT 가 없다)
      req = map.encodeWrite(f, value, { currentWord: this.word(f.addr) || 0, wordOrder: this.opts.wordOrder });
    } catch (err) {
      return Promise.reject(new WriteError('bad-value', err.message));
    }
    if (this.quality() === 'BAD') return Promise.reject(new WriteError('offline', `${this.tag} is offline`));
    if (this.pending >= this.opts.maxPendingWrites) return Promise.reject(new WriteError('queue-full', `${this.tag} write queue full`));
    return this.rt.dispatchWrite(this, f, req).then(
      () => {
        this.stats.writes++;
        // 다음 읽기 전에 같은 워드에 또 쓰더라도 방금 쓴 값을 기준으로 하도록 캐시 갱신
        req.values.forEach((v, i) => {
          for (const b of this.blocks) {
            const a = req.addr + i;
            if (b.data && a >= b.addr && a < b.addr + b.len) b.data[a - b.addr] = v;
          }
        });
        if (this.raw) this.decode();
      },
      (err) => {
        this.stats.writeErrors++;
        throw err;
      },
    );
  }

  snapshot(now = Date.now()) {
    return {
      tag: this.tag,
      name: this.device.name,
      vendor: this.device.vendor,
      profile: this.device.profile,
      target: `${this.device.ip}:${this.device.port || 502}`,
      state: this.state,
      quality: this.quality(now),
      lastGood: this.lastGood ? new Date(this.lastGood).toISOString() : null,
      lastError: this.lastError,
      values: this.values,
      blocks: this.blocks.map((b) => ({
        addr: b.addr,
        len: b.len,
        lastGood: b.lastGood ? new Date(b.lastGood).toISOString() : null,
        error: b.ok ? null : b.error,
      })),
      stats: { ...this.stats },
    };
  }
}

// ── 모듈 단일 인스턴스 ─────────────────────────────────────────
let config = null;
let devices = new Map();
let opts = null;
let writeSink = null;
let seq = 0;
const pending = new Map(); // id → { resolve, reject, timer, state }
let log = console.log;

function getConfig() {
  if (!config) {
    const loaded = map.loadAll({ registryPath: env('REGISTRY_PATH', undefined), profilesPath: env('PROFILES_PATH', undefined) });
    config = { ...loaded, map };
    const devices = map.selectDevices(loaded.registry, { filter: env('DEVICE_FILTER', ''), scope: env('SCOPE', '') });
    if (!devices.length) throw new Error('no devices selected (DEVICE_FILTER / SCOPE)');
    config.registry = { ...loaded.registry, devices };
  }
  return config;
}

const rt = {
  log: (m) => log(m),
  dispatchWrite(state, field, req) {
    if (!writeSink) return Promise.reject(new WriteError('offline', 'write path not running'));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        state.pending--;
        reject(new WriteError('timeout', `${state.tag}.${field.key} write timed out`));
      }, opts.writeTimeoutMs);
      pending.set(id, { resolve, reject, timer, state });
      state.pending++;
      const payload = {
        fc: req.fc,
        unitid: state.device.unitId ?? 1,
        address: req.addr,
        quantity: req.values.length,
        value: req.fc === 6 ? req.values[0] : req.values,
      };
      try {
        writeSink({ id, tag: state.tag, topic: `w:${id}`, payload });
      } catch (err) {
        writeDone(`w:${id}`, err);
      }
    });
  },
};

function start({ log: logger = console.log, options = {} } = {}) {
  stop();
  log = logger;
  opts = { ...envOptions(), ...options };
  const { registry, profiles } = getConfig();
  devices = new Map(registry.devices.map((d) => [d.tag, new DeviceState(d, profiles, opts, rt)]));
  return { devices: devices.size };
}

// 대기 중인 쓰기만 정리한다. writeSink 는 [쓰기 분배] 노드가 자기 On Stop 에서 해제(노드 시작 순서와 무관하게)
function stop() {
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    p.state.pending--;
    p.reject(new WriteError('offline', 'runtime stopped'));
    pending.delete(id);
  }
}

// Modbus-Read 출력: msg.topic = "<TAG>|<블록>", msg.payload = 레지스터 배열, 실패 시 msg.error
function ingest(topic, payload, error) {
  const [tag, bi] = String(topic).split('|');
  const s = devices.get(tag);
  if (s) s.ingest(Number(bi) || 0, payload, error, Date.now());
}

// Modbus-Flex-Write 출력/에러: msg.topic = "w:<id>"
function writeDone(topic, error) {
  const id = Number(String(topic).replace(/^w:/, ''));
  const p = pending.get(id);
  if (!p) return false;
  pending.delete(id);
  clearTimeout(p.timer);
  p.state.pending--;
  if (error) {
    const m = error.message || String(error);
    p.reject(new WriteError(/timed? ?out/i.test(m) ? 'timeout' : 'comm', `${p.state.tag}: ${m}`));
  } else p.resolve();
  return true;
}

function getDevice(tag) {
  return devices.get(tag);
}

function summary() {
  const now = Date.now();
  const s = { devices: devices.size, GOOD: 0, UNCERTAIN: 0, BAD: 0, reads: 0, readErrors: 0, writes: 0, writeErrors: 0, pendingWrites: pending.size };
  for (const d of devices.values()) {
    s[d.quality(now)]++;
    s.reads += d.stats.reads;
    s.readErrors += d.stats.readErrors;
    s.writes += d.stats.writes;
    s.writeErrors += d.stats.writeErrors;
  }
  return s;
}

function buildAddressSpace(opcua, addressSpace) {
  return build({
    opcua,
    addressSpace,
    config: getConfig(),
    getDevice,
    rootName: env('OPCUA_ROOT', 'SAEHAN'),
    processName: env('OPCUA_PROCESS', 'SCREW'),
    samplingMs: envInt('OPCUA_MIN_SAMPLING_MS', 500, 50, 60000),
    writePolicy: (opts || envOptions()).writePolicy,
  });
}

module.exports = {
  start,
  stop,
  ingest,
  writeDone,
  setWriteSink: (fn) => {
    writeSink = fn;
  },
  getConfig,
  getDevice,
  buildAddressSpace,
  summary,
  devices: () => [...devices.values()].map((d) => d.snapshot()),
  device: (tag) => {
    const d = devices.get(tag);
    return d ? d.snapshot() : null;
  },
  write: (tag, key, value) => {
    const d = devices.get(tag);
    return d ? d.write(key, value) : Promise.reject(new WriteError('unknown-device', `unknown device ${tag}`));
  },
  WriteError,
  DeviceState,
};
