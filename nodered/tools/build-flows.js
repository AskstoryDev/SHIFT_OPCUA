#!/usr/bin/env node
// flows.json 생성기 — 설비 레지스트리(config/devices.json) → node-red-contrib-modbus 플로우.
//
// 설비마다:  modbus-client(설정 노드, 설비 IP:502)  +  Modbus-Read(FC03, 프로파일 읽기 블록마다 1개, 모두 주기 POLL_MS)
//            +  Modbus-Flex-Write(FC06/FC16). 블록은 40000~40011 과 43000~ 두 구간 → [수집]이 설비별로 합친다.
// 공용:      [수집] Read 결과 → 설비 상태 / [쓰기 분배] OPC UA·HTTP 쓰기 → 해당 설비 Flex-Write / [쓰기 결과]
//            OPC UA Flex Server(주소공간은 nodered/lib/opcua-space.js) / HTTP /saehan/*
//
// 컨테이너는 시작할 때 이 스크립트로 flows 를 다시 만든다(FLOWS_GENERATE=1, 기본) → 설비 추가·IP 변경은 devices.json 만 고치고 재시작.
// 직접 실행:  node tools/build-flows.js [출력경로]      (기본 nodered/flows.json)
//
// 환경변수: TARGET_MODE(ip|port) SIM_HOST POLL_MS MODBUS_TIMEOUT_MS MODBUS_RECONNECT_MS MODBUS_QUEUE_DEPTH DEVICE_FILTER SCOPE
//           REGISTRY_PATH PROFILES_PATH
'use strict';
const fs = require('fs');
const path = require('path');
const map = require(path.join(__dirname, '..', '..', 'config', 'map'));

const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);
const TARGET_MODE = env('TARGET_MODE', 'ip');
const SIM_HOST = env('SIM_HOST', '127.0.0.1');
const POLL_MS = Number(env('POLL_MS', 1000));
const TIMEOUT_MS = Number(env('MODBUS_TIMEOUT_MS', 1000));
const RECONNECT_MS = Number(env('MODBUS_RECONNECT_MS', 2000));
const QUEUE_DEPTH = Number(env('MODBUS_QUEUE_DEPTH', 100));
if (!['ip', 'port'].includes(TARGET_MODE)) throw new Error('TARGET_MODE must be ip|port');

const { registry, profiles } = map.loadAll({ registryPath: env('REGISTRY_PATH'), profilesPath: env('PROFILES_PATH') });
const devices = map.selectDevices(registry, { filter: env('DEVICE_FILTER', ''), scope: env('SCOPE', '') });
if (!devices.length) throw new Error('no devices (DEVICE_FILTER / SCOPE?)');

const TAB_MB = 'saehan-tab-modbus';
const TAB_UA = 'saehan-tab-opcua';
const id = (s) => `saehan-${s}`.replace(/[^A-Za-z0-9_-]/g, '_');
const N = devices.length;
const ROW = 40;
const nodes = [];

// ── 공용 함수 노드 코드 ─────────────────────────────────────
const INGEST_INIT = `// 런타임 시작(설비 상태 테이블). Modbus 통신은 이 탭의 modbus 노드가 한다.
const S = global.get('saehan');
const r = S.start({ log: (m) => node.log(m) });
node.status({ fill: 'yellow', shape: 'ring', text: 'waiting ' + r.devices + '대' });
const timer = setInterval(() => {
    const s = S.summary();
    const fill = s.BAD === 0 && s.UNCERTAIN === 0 ? 'green' : s.GOOD > 0 ? 'yellow' : 'red';
    node.status({ fill, shape: 'dot', text: 'GOOD ' + s.GOOD + ' / UNC ' + s.UNCERTAIN + ' / BAD ' + s.BAD + ' (' + s.devices + '대)' });
}, 5000);
context.set('timer', timer);`;
const INGEST_FUNC = `// Modbus-Read 출력: msg.topic = "<설비>|<블록>", msg.payload = 레지스터 배열(실패 시 msg.error)
global.get('saehan').ingest(msg.topic, msg.payload, msg.error);
return null;`;
const INGEST_STOP = `clearInterval(context.get('timer'));
global.get('saehan').stop();`;

const tagIndex = Object.fromEntries(devices.map((d, i) => [d.tag, i]));
const DISPATCH_INIT = `// OPC UA·HTTP 쓰기 요청을 해당 설비의 Modbus-Flex-Write 로 보낸다(출력 i = 설비 i)
const idx = ${JSON.stringify(tagIndex)};
const n = ${N};
global.get('saehan').setWriteSink((req) => {
    const out = new Array(n).fill(null);
    out[idx[req.tag]] = { topic: req.topic, payload: req.payload };
    node.send(out);
});`;
const DISPATCH_STOP = `global.get('saehan').setWriteSink(null);`;
const DISPATCH_FUNC = `// 입력 msg 로도 쓸 수 있다: msg.payload = { tag: 'R1', key: 'CURRENT_MAX', value: 61.2 }  (값은 실제값)
const { tag, key, value } = msg.payload || {};
global.get('saehan').write(tag, key, value).then(
    () => node.log('write ' + tag + '.' + key + '=' + value + ' ok'),
    (err) => node.warn('write ' + tag + '.' + key + '=' + value + ' failed: ' + err.message)
);
return null;`;
const WRITE_RESULT_FUNC = `// Modbus-Flex-Write 출력(성공/실패 msg.error) 또는 catch(노드 오류) → 대기 중인 쓰기에 결과 전달
global.get('saehan').writeDone(msg.topic, msg.error);
return null;`;

const ADDRESS_SPACE = `function constructAlarmAddressSpace(server, addressSpace, eventObjects, done) {
  // SAEHAN 주소공간은 nodered/lib/opcua-space.js (호스트 코드)에서 config/devices.json 으로 만든다.
  // 여기(vm2 샌드박스)서는 호출만 한다 — 노드 구조·NodeId 규칙은 그 파일과 README 참조.
  const S = sandboxGlobalContext.get('saehan');
  const r = S.buildAddressSpace(opcua, addressSpace);
  node.log('SAEHAN address space: ' + r.devices + ' devices, ' + r.variables + ' variables');
  done();
}`;
const STATUS_FUNC = `const S = global.get('saehan');
msg.payload = {
    summary: S.summary(),
    devices: S.devices().map((d) => ({ tag: d.tag, name: d.name, target: d.target, profile: d.profile, quality: d.quality, state: d.state, lastGood: d.lastGood, lastError: d.lastError })),
};
return msg;`;
const DEVICE_FUNC = `const d = global.get('saehan').device(msg.req.params.tag);
msg.statusCode = d ? 200 : 404;
msg.payload = d || { error: 'unknown device ' + msg.req.params.tag };
return msg;`;
const WRITE_HTTP_FUNC = `// POST /saehan/write  {"tag":"R1","key":"CURRENT_MAX","value":61.2}  → Modbus 쓰기 완료 후 응답
// value 는 실제값(CURRENT_MAX 61.2 A → PLC 6120). 쓸 수 있는 것은 RW 설정값뿐
const S = global.get('saehan');
const { tag, key, value } = msg.payload || {};
const codes = { offline: 503, comm: 503, timeout: 504, 'queue-full': 429, 'read-only': 400, 'not-permitted': 403, 'bad-value': 400, 'unknown-field': 400, 'unknown-device': 404 };
S.write(tag, key, value).then(
    () => { msg.statusCode = 200; msg.payload = { ok: true, tag, key, value }; node.send(msg); },
    (err) => { msg.statusCode = codes[err.code] || 500; msg.payload = { ok: false, code: err.code, error: err.message }; node.send(msg); }
);
return null;`;
const fn = (nid, z, name, func, x, y, wires, extra = {}) => ({
  id: nid, type: 'function', z, name, func, outputs: 1, timeout: 0, noerr: 0, initialize: '', finalize: '', libs: [], x, y, wires, ...extra,
});

// ── 탭 1: Modbus ───────────────────────────────────────────
nodes.push({
  id: TAB_MB,
  type: 'tab',
  label: `SAEHAN Modbus TCP (${N}대 · 생성)`,
  disabled: false,
  info: `config/devices.json 에서 생성(nodered/tools/build-flows.js). 설비마다 modbus-client + 읽기 블록별 Modbus-Read + Modbus-Flex-Write.\n` +
    `에디터에서 고친 내용은 컨테이너 재시작 시 다시 생성되며 덮어써진다(FLOWS_GENERATE=0 이면 유지). 설비 추가·IP 변경은 devices.json 에서.`,
  env: [],
});
nodes.push({
  id: id('comment-mb'), type: 'comment', z: TAB_MB,
  name: `설비 ${N}대 · FC03 블록별 ${POLL_MS}ms · ${TARGET_MODE === 'ip' ? '설비 IP:502' : SIM_HOST + ':simPort'} · timeout ${TIMEOUT_MS}ms`,
  info: '', x: 260, y: 30, wires: [],
});

const ingestId = id('ingest');
const dispatchId = id('dispatch');
const resultId = id('write-result');
const readIds = [];
const writeIds = [];
devices.forEach((d, i) => {
  const y = 80 + i * ROW;
  const cli = id(`cli-${d.tag}`);
  const host = TARGET_MODE === 'ip' ? d.ip : SIM_HOST;
  const port = TARGET_MODE === 'ip' ? d.port || 502 : d.simPort;
  nodes.push({
    id: cli, type: 'modbus-client', name: `${d.tag} ${host}:${port}`, clienttype: 'tcp', bufferCommands: true,
    stateLogEnabled: false, queueLogEnabled: false, failureLogEnabled: false,
    tcpHost: host, tcpPort: String(port), tcpType: 'DEFAULT',
    serialPort: '/dev/ttyUSB', serialType: 'RTU-BUFFERD', serialBaudrate: '9600', serialDatabits: '8', serialStopbits: '1',
    serialParity: 'none', serialConnectionDelay: '100', serialAsciiResponseStartDelimiter: '0x3A',
    unit_id: String(d.unitId ?? 1), commandDelay: '1', clientTimeout: String(TIMEOUT_MS),
    reconnectOnTimeout: true, reconnectTimeout: String(RECONNECT_MS), parallelUnitIdsAllowed: true, maxQueueDepth: String(QUEUE_DEPTH),
    showErrors: false, showWarnings: false, showLogs: false,
  });
  // 읽기 블록마다 Modbus-Read 1개(topic "<TAG>|<블록 순번>"), 모두 같은 주기. 이름의 D 구간은 프로파일 기준
  const pBlocks = profiles.profiles[d.profile].blocks;
  map.blocksOf(d, profiles).forEach((b, bi) => {
    const rid = id(`rd-${d.tag}-${bi}`);
    readIds.push(rid);
    const range = `D${pBlocks[bi].d}~${pBlocks[bi].d + b.len - 1}`;
    nodes.push({
      id: rid, type: 'modbus-read', z: TAB_MB, name: `${`${d.tag} ${d.name}`.slice(0, 24)} ${range}${d.writable === false ? ' (읽기)' : ''}`, topic: `${d.tag}|${bi}`,
      showStatusActivities: false, logIOActivities: false, showErrors: false, showWarnings: false,
      unitid: '', dataType: 'HoldingRegister', adr: String(b.addr), quantity: String(b.len),
      rate: String(POLL_MS), rateUnit: 'ms', delayOnStart: false, enableDeformedMessages: false, startDelayTime: '',
      server: cli, useIOFile: false, ioFile: '', useIOForPayload: false, emptyMsgOnFail: true,
      x: 220 + bi * 340, y, wires: [[ingestId], []],
    });
  });
  const wid = id(`wr-${d.tag}`);
  writeIds.push(wid);
  nodes.push({
    id: wid, type: 'modbus-flex-write', z: TAB_MB, name: `${d.tag} 쓰기`,
    showStatusActivities: false, showErrors: false, showWarnings: false,
    server: cli, emptyMsgOnFail: true, keepMsgProperties: true, delayOnStart: false, startDelayTime: '',
    x: 1300, y, wires: [[resultId], []],
  });
});
const midY = 80 + Math.floor(N / 2) * ROW;
nodes.push(
  fn(ingestId, TAB_MB, '수집 → 설비 상태', INGEST_FUNC, 860, 80, [], { initialize: INGEST_INIT, finalize: INGEST_STOP }),
  fn(dispatchId, TAB_MB, `쓰기 분배 (${N} 출력)`, DISPATCH_FUNC, 1060, midY, devices.map((_, i) => [writeIds[i]]), {
    outputs: N, initialize: DISPATCH_INIT, finalize: DISPATCH_STOP,
  }),
  fn(resultId, TAB_MB, '쓰기 결과', WRITE_RESULT_FUNC, 1540, midY, []),
  { id: id('catch-write'), type: 'catch', z: TAB_MB, name: '쓰기 노드 오류', scope: writeIds, uncaught: false, x: 1350, y: 40, wires: [[resultId]] },
  { id: id('catch-mb'), type: 'catch', z: TAB_MB, name: '기타 오류', scope: null, uncaught: true, x: 860, y: 30, wires: [[id('debug-mb')]] },
  { id: id('debug-mb'), type: 'debug', z: TAB_MB, name: '오류 로그', active: true, tosidebar: true, console: true, tostatus: false,
    complete: 'true', targetType: 'full', statusVal: '', statusType: 'auto', x: 1060, y: 30, wires: [] },
);

// ── 탭 2: OPC UA · HTTP ─────────────────────────────────────
nodes.push(
  { id: TAB_UA, type: 'tab', label: 'SAEHAN OPC UA · API', disabled: false, info: 'OPC UA Server(주소공간: nodered/lib/opcua-space.js)와 상태/쓰기 HTTP.', env: [] },
  { id: id('comment-ua'), type: 'comment', z: TAB_UA, name: 'OPC UA ns=1;s=SAEHAN.SCREW.<TAG>.<FIELD> · HTTP GET /saehan/status · GET /saehan/devices/:tag · POST /saehan/write',
    info: '', x: 360, y: 30, wires: [] },
  {
    id: id('opcua'), type: 'OPCUA-IIoT-Flex-Server', z: TAB_UA,
    port: '${OPCUA_PORT}', endpoint: '', acceptExternalCommands: true,
    maxAllowedSessionNumber: '20', maxConnectionsPerEndpoint: '20', maxAllowedSubscriptionNumber: '100',
    alternateHostname: '${OPCUA_ALT_HOSTNAME}', name: 'SAEHAN OPC UA Server',
    showStatusActivities: false, showErrors: true, allowAnonymous: true, individualCerts: false, isAuditing: false,
    serverDiscovery: false, xmlsets: [], // 'users' 는 넣지 않는다 — Node-RED 4 에디터에서 내부 예약 속성이라 노드가 사라진다 publicCertificateFile: '', privateCertificateFile: '',
    registerServerMethod: 1, discoveryServerEndpointUrl: '', capabilitiesForMDNS: '',
    maxNodesPerRead: 10000, maxNodesPerBrowse: 10000, delayToClose: 1000, addressSpaceScript: ADDRESS_SPACE,
    x: 200, y: 90, wires: [[]],
  },
  { id: id('http-status'), type: 'http in', z: TAB_UA, name: '', url: '/saehan/status', method: 'get', upload: false, swaggerDoc: '', x: 160, y: 160, wires: [[id('status-fn')]] },
  fn(id('status-fn'), TAB_UA, '상태 요약', STATUS_FUNC, 380, 160, [[id('http-res')]]),
  { id: id('http-device'), type: 'http in', z: TAB_UA, name: '', url: '/saehan/devices/:tag', method: 'get', upload: false, swaggerDoc: '', x: 170, y: 210, wires: [[id('device-fn')]] },
  fn(id('device-fn'), TAB_UA, '설비 상세', DEVICE_FUNC, 380, 210, [[id('http-res')]]),
  { id: id('http-write'), type: 'http in', z: TAB_UA, name: '', url: '/saehan/write', method: 'post', upload: false, swaggerDoc: '', x: 160, y: 260, wires: [[id('write-http-fn')]] },
  fn(id('write-http-fn'), TAB_UA, 'Modbus 쓰기', WRITE_HTTP_FUNC, 380, 260, [[id('http-res')]]),
  { id: id('http-res'), type: 'http response', z: TAB_UA, name: '', statusCode: '', headers: { 'content-type': 'application/json; charset=utf-8' }, x: 600, y: 210, wires: [] },
  { id: id('catch-ua'), type: 'catch', z: TAB_UA, name: '오류', scope: null, uncaught: false, x: 140, y: 320, wires: [[id('debug-ua')]] },
  { id: id('debug-ua'), type: 'debug', z: TAB_UA, name: '오류 로그', active: true, tosidebar: true, console: true, tostatus: false,
    complete: 'true', targetType: 'full', statusVal: '', statusType: 'auto', x: 330, y: 320, wires: [] },
);

// id 중복 검사 — 중복이면 에디터가 노드 하나를 버린다(런타임은 돌아서 놓치기 쉽다)
const seen = new Set();
for (const n of nodes) {
  if (seen.has(n.id)) throw new Error(`duplicate node id ${n.id}`);
  seen.add(n.id);
}
const ids = seen;
for (const n of nodes) {
  for (const w of (n.wires || []).flat()) if (!ids.has(w)) throw new Error(`${n.id} wired to missing ${w}`);
  if (n.server && !ids.has(n.server)) throw new Error(`${n.id} uses missing client ${n.server}`);
  if (n.z && !ids.has(n.z)) throw new Error(`${n.id} on missing tab ${n.z}`);
}

const out = process.argv[2] || path.join(__dirname, '..', 'flows.json');
fs.writeFileSync(out, JSON.stringify(nodes, null, 1) + '\n');
const count = (t) => nodes.filter((n) => n.type === t).length;
console.log(
  `[flows] ${out}: ${N} devices (${TARGET_MODE}) → modbus-client ${count('modbus-client')}, Modbus-Read ${count('modbus-read')}, ` +
    `Flex-Write ${count('modbus-flex-write')}, total ${nodes.length} nodes`,
);
