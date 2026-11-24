// ─ 레지스트리·프로파일 공용 헬퍼 (시뮬레이터 / Node-RED / OPC UA 주소공간 / 플로우 생성기 공용) ──────────
// 의존성 없음. devices.json + profiles.json 을 읽어 설비별 필드·블록·쓰기 권한·인코딩을 제공한다.
'use strict';

const fs = require('fs');
const path = require('path');

const TYPES = ['BIT', 'WORD', 'DWORD'];
const ACCESS = ['R', 'RW'];
const SCOPES = ['A-existing', 'A-new', 'B'];
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

function loadJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

// 기본 경로: 이 파일과 같은 폴더(config/)
function loadAll({ registryPath, profilesPath } = {}) {
  const registry = loadJson(registryPath || path.join(__dirname, 'devices.json'));
  const profiles = loadJson(profilesPath || path.join(__dirname, 'profiles.json'));
  validate(registry, profiles);
  return { registry, profiles };
}

const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

function validate(registry, profiles) {
  if (profiles.wordOrder && !['LH', 'HL'].includes(profiles.wordOrder)) throw new Error(`profiles.wordOrder ${profiles.wordOrder}`);
  for (const [key, f] of Object.entries(profiles.fields)) {
    if (!TYPES.includes(f.type)) throw new Error(`field ${key}: type ${f.type}`);
    if (!ACCESS.includes(f.access)) throw new Error(`field ${key}: access ${f.access}`);
    if (!isInt(f.d, 0, 65535 - (f.type === 'DWORD' ? 1 : 0))) throw new Error(`field ${key}: d ${f.d}`);
    if (f.type === 'BIT' && !isInt(f.bit, 0, 15)) throw new Error(`field ${key}: bit ${f.bit}`);
  }
  for (const [name, p] of Object.entries(profiles.profiles)) {
    const used = new Map();
    for (const key of p.fields) {
      const f = profiles.fields[key];
      if (!f) throw new Error(`profile ${name}: unknown field ${key}`);
      const words = f.type === 'DWORD' ? [f.d, f.d + 1] : [f.d];
      for (const w of words) {
        const prev = used.get(w);
        // 같은 워드의 서로 다른 '상태(R)' 비트만 허용. 쓰기(RW) 비트가 워드를 공유하면 read-modify-write 경쟁이 생기므로 금지
        const okShare = prev && f.type === 'BIT' && prev.type === 'BIT' && prev.bit !== f.bit && f.access === 'R' && prev.access === 'R';
        if (prev && !okShare) throw new Error(`profile ${name}: ${key} overlaps ${prev.key} at D${w}`);
        used.set(w, { key, type: f.type, bit: f.bit, access: f.access });
      }
      const inBlock = p.blocks.some((b) => f.d >= b.d && f.d + (f.type === 'DWORD' ? 1 : 0) < b.d + b.len);
      if (!inBlock) throw new Error(`profile ${name}: ${key} (D${f.d}) outside read blocks`);
    }
    for (const b of p.blocks) if (!isInt(b.len, 1, 125)) throw new Error(`profile ${name}: block length ${b.len}`);
  }
  const tags = new Set();
  const endpoints = new Set();
  const simPorts = new Set();
  for (const d of registry.devices) {
    const where = `device ${d.tag}`;
    if (!d.tag || tags.has(d.tag)) throw new Error(`${where}: missing or duplicate tag`);
    tags.add(d.tag);
    if (!profiles.profiles[d.profile]) throw new Error(`${where}: unknown profile ${d.profile}`);
    if (!IPV4.test(d.ip || '')) throw new Error(`${where}: bad ip ${d.ip}`);
    const port = d.port ?? 502;
    if (!isInt(port, 1, 65535)) throw new Error(`${where}: bad port ${d.port}`);
    if (!isInt(d.unitId ?? 1, 0, 255)) throw new Error(`${where}: bad unitId ${d.unitId}`);
    if (d.addressOffset !== undefined && !isInt(d.addressOffset, -65535, 65535)) throw new Error(`${where}: bad addressOffset`);
    if (d.scope !== undefined && !SCOPES.includes(d.scope)) throw new Error(`${where}: bad scope ${d.scope}`);
    if (d.simPort !== undefined && (!isInt(d.simPort, 1, 65535) || simPorts.has(d.simPort))) throw new Error(`${where}: bad/duplicate simPort`);
    simPorts.add(d.simPort);
    if (endpoints.has(`${d.ip}:${port}`)) throw new Error(`${where}: duplicate endpoint ${d.ip}:${port}`);
    endpoints.add(`${d.ip}:${port}`);
    for (const b of profiles.profiles[d.profile].blocks) {
      const a = b.d + (d.addressOffset || 0);
      if (a < 0 || a + b.len > 65536) throw new Error(`${where}: block outside 0..65535 with addressOffset`);
    }
  }
}

// 대상 설비 선택: filter = 태그 정규식, scope = 'A-existing,A-new' 또는 'A'(접두) 등 쉼표 목록
function selectDevices(registry, { filter = '', scope = '' } = {}) {
  let list = registry.devices;
  if (scope) {
    const want = scope.split(',').map((s) => s.trim()).filter(Boolean);
    list = list.filter((d) => want.some((s) => d.scope === s || (d.scope || '').startsWith(`${s}-`)));
  }
  if (filter) {
    const re = new RegExp(filter);
    list = list.filter((d) => re.test(d.tag));
  }
  return list;
}

// 쓰기 권한(정책): registry = 레지스트리 기준(맵 미적용 설비·원격 운전 불가 설비의 REMOTE_ON 차단) | all = 프로파일 RW 전부 | none = 전부 읽기
function effectiveAccess(device, field, policy = 'registry') {
  if (field.access !== 'RW' || policy === 'none') return 'R';
  if (policy === 'all') return 'RW';
  if (device.writable === false) return 'R';
  if (field.key === 'REMOTE_ON' && device.remoteRun === false) return 'R';
  return 'RW';
}

// 설비 1대의 필드 목록 [{key, label, d, bit, type, access, addr, writable}]
function fieldsOf(device, profiles, { policy = 'registry' } = {}) {
  const offset = device.addressOffset || 0;
  return profiles.profiles[device.profile].fields.map((key) => {
    const f = profiles.fields[key];
    const field = { key, ...f, addr: f.d + offset };
    field.writable = effectiveAccess(device, field, policy) === 'RW';
    return field;
  });
}

function blocksOf(device, profiles) {
  const offset = device.addressOffset || 0;
  return profiles.profiles[device.profile].blocks.map((b) => ({ addr: b.d + offset, len: b.len }));
}

// HR 주소→값 조회 함수(word(addr))로 필드값 디코딩. BIT→0/1, WORD→0..65535, DWORD→0..2^32-1
function decodeField(f, word, wordOrder = 'LH') {
  if (f.type === 'BIT') return (word(f.addr) >> f.bit) & 1;
  if (f.type === 'DWORD') {
    const a = word(f.addr);
    const b = word(f.addr + 1);
    const [lo, hi] = wordOrder === 'HL' ? [b, a] : [a, b];
    return hi * 0x10000 + lo;
  }
  return word(f.addr);
}

// 블록 읽기 결과들 [{addr, data:[...]}] → {KEY: value}
function decodeBlocks(fields, blocks, wordOrder = 'LH') {
  const word = (addr) => {
    for (const b of blocks) if (b.data && addr >= b.addr && addr < b.addr + b.data.length) return b.data[addr - b.addr];
    throw new Error(`address ${addr} not in read blocks`);
  };
  const out = {};
  for (const f of fields) out[f.key] = decodeField(f, word, wordOrder);
  return out;
}

// 쓰기 값 엄격 해석: 정수(number) · 10진 숫자 문자열 · BIT 에 한해 boolean. null/''/배열/'0x10'/'1e2' 등은 거부.
function parseWriteValue(f, value) {
  if (typeof value === 'boolean') {
    if (f.type !== 'BIT') throw new Error(`${f.key}: boolean only allowed for BIT fields`);
    return value ? 1 : 0;
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new Error(`${f.key}: value ${value} is not an integer`);
    return value;
  }
  if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) return Number(value);
  throw new Error(`${f.key}: invalid value ${JSON.stringify(value)}`);
}

// 쓰기 → Modbus 요청. BIT 는 현재 워드(currentWord)에서 해당 비트만 바꿔 FC06, WORD 는 FC06, DWORD 는 FC16 2워드.
function encodeWrite(f, value, { currentWord = 0, wordOrder = 'LH' } = {}) {
  if (f.access !== 'RW') throw new Error(`${f.key} is read-only`);
  const v = parseWriteValue(f, value);
  if (f.type === 'BIT') {
    if (v !== 0 && v !== 1) throw new Error(`${f.key}: BIT value must be 0/1`);
    const m = 1 << f.bit;
    return { fc: 6, addr: f.addr, values: [v ? currentWord | m : currentWord & ~m & 0xffff] };
  }
  if (f.type === 'WORD') {
    if (v < 0 || v > 0xffff) throw new Error(`${f.key}: WORD value out of range`);
    return { fc: 6, addr: f.addr, values: [v] };
  }
  if (v < 0 || v > 0xffffffff) throw new Error(`${f.key}: DWORD value out of range`);
  const lo = v % 0x10000;
  const hi = Math.floor(v / 0x10000);
  return { fc: 16, addr: f.addr, values: wordOrder === 'HL' ? [hi, lo] : [lo, hi] };
}

module.exports = {
  loadAll,
  validate,
  selectDevices,
  effectiveAccess,
  fieldsOf,
  blocksOf,
  decodeField,
  decodeBlocks,
  parseWriteValue,
  encodeWrite,
};
