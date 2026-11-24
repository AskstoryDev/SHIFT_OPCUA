// 종단 간(E2E) 검증 — MQTT 소비자 입장: EMQX ↔ opcua-client ↔ Node-RED OPC UA ↔ 시뮬레이터
//   cd test && npm install && MQTT_CLIENT_PASSWORD=… node mqtt-e2e.js
// 환경변수: MQTT_URL(기본 mqtt://127.0.0.1:1883) MQTT_CLIENT_USER(기본 client) MQTT_CLIENT_PASSWORD(필수)
//           MQTT_TOPIC_PREFIX(기본 saehan/screw) MQTT_BRIDGE_STATUS_TOPIC(기본 saehan/bridge/status)
//           SIM_URL(기본 http://127.0.0.1:18080, 비우면 not-ready·장애 시험 생략) E2E_DEVICE(R1) E2E_FAULT_DEVICE(R2)
//           E2E_PANEL_DEVICE(R3) E2E_EXPECT_DEVICES(기본: 레지스트리 + SCOPE/DEVICE_FILTER 로 계산)  MQTT(mqtt 패키지 경로)
//           OPCUA_POLL_MS(기본 1000 — 브리지와 같게) MQTT_DATA_ON_CHANGE(true 면 매 주기 발행 시험 생략)
// 순서: 인증·ACL → 전 설비 retained data/status 수신 → 원격 제어(REMOTE ON 펄스 → 운전 → REMOTE STOP) → 거부 사례 → 장애·복구
'use strict';
const http = require('http');
const path = require('path');
const crypto = require('crypto');

const mqtt = require(process.env.MQTT || 'mqtt');
const URL_ = process.env.MQTT_URL || 'mqtt://127.0.0.1:1883';
const USER = process.env.MQTT_CLIENT_USER || 'client';
const PASS = process.env.MQTT_CLIENT_PASSWORD;
const PREFIX = process.env.MQTT_TOPIC_PREFIX || 'saehan/screw';
const BRIDGE_TOPIC = process.env.MQTT_BRIDGE_STATUS_TOPIC || 'saehan/bridge/status';
const SIM_URL = process.env.SIM_URL === undefined ? 'http://127.0.0.1:18080' : process.env.SIM_URL;
const DEV = process.env.E2E_DEVICE || 'R1';
const FAULT_DEV = process.env.E2E_FAULT_DEVICE || 'R2';
const PANEL_DEV = process.env.E2E_PANEL_DEVICE || 'R3';
const PERIOD = /^(1|true|yes|on)$/i.test(process.env.MQTT_DATA_ON_CHANGE || '') ? 0 : Number(process.env.OPCUA_POLL_MS) || 1000;
if (!PASS) {
  console.error('MQTT_CLIENT_PASSWORD is required');
  process.exit(2);
}

const map = require(path.join(__dirname, '..', 'config', 'map.js'));
const { registry } = map.loadAll();
const selected = map.selectDevices(registry, { filter: process.env.DEVICE_FILTER || '', scope: process.env.SCOPE || '' });
const EXPECT = Number(process.env.E2E_EXPECT_DEVICES) || selected.length;
const has = (t) => selected.some((d) => d.tag === t);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
async function until(fn, ms = 15000, every = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(every);
  }
  return false;
}
function post(url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', timeout: 3000 }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}
const conn = (opts) => mqtt.connectAsync(URL_, { reconnectPeriod: 0, connectTimeout: 5000, clean: true, ...opts });

(async () => {
  // ── 인증 ──
  try {
    (await conn({})).end(true);
    step('anonymous connect rejected', false);
  } catch {
    step('anonymous connect rejected', true);
  }
  try {
    (await conn({ username: USER, password: PASS + 'x' })).end(true);
    step('wrong password rejected', false);
  } catch {
    step('wrong password rejected', true);
  }

  const c = await conn({ username: USER, password: PASS, clientId: `saehan-e2e-${process.pid}` });
  step('client connect', true, URL_);
  const data = new Map();
  const status = new Map();
  const resultsById = new Map();
  let bridge = null;
  let spoofSeen = false;
  const live = new Map(); // tag → 실시간(비 retain) data 의 [{ts, sourceTs}]
  c.on('message', (topic, payload, packet) => {
    const text = payload.toString();
    if (topic === BRIDGE_TOPIC) return void (bridge = JSON.parse(text));
    if (text === 'spoof') return void (spoofSeen = true);
    const [, tag, kind, sub] = topic.slice(PREFIX.length).split('/');
    if (!text) return;
    const msg = JSON.parse(text);
    if (kind === 'data') {
      data.set(tag, msg);
      if (!packet.retain) (live.get(tag) || live.set(tag, []).get(tag)).push({ ts: Date.parse(msg.ts), sourceTs: Date.parse(msg.sourceTs), quality: msg.quality });
    }
    else if (kind === 'status') status.set(tag, msg);
    else if (kind === 'cmd' && sub === 'result') resultsById.set(msg.requestId === null ? `null-${resultsById.size}` : msg.requestId, msg);
  });

  // ── ACL ──
  for (const t of ['#', `${PREFIX}/+/cmd`, '$SYS/#']) {
    let denied = false;
    try {
      const g = await c.subscribeAsync(t, { qos: 0 });
      denied = g.every((x) => x.qos === 128);
    } catch {
      denied = true;
    }
    step(`ACL: subscribe ${t} denied`, denied);
  }
  await c.subscribeAsync([`${PREFIX}/+/data`, `${PREFIX}/+/status`, `${PREFIX}/+/cmd/result`, BRIDGE_TOPIC], { qos: 1 });

  // ── 데이터 ──
  step('bridge status online + OPC UA connected', await until(() => bridge && bridge.online && bridge.opcua === 'connected', 10000), JSON.stringify(bridge));
  step(`retained data for all ${EXPECT} devices`, await until(() => data.size >= EXPECT, 15000), `${data.size}`);
  step(`status for all ${EXPECT} devices`, await until(() => status.size >= EXPECT, 15000), `${status.size}`);
  const allGood = await until(() => [...status.values()].filter((s) => s.quality === 'GOOD').length >= EXPECT, 30000);
  step('all devices GOOD', allGood, `${[...status.values()].filter((s) => s.quality === 'GOOD').length}/${EXPECT}`);
  const d0 = data.get(DEV);
  step(
    `${DEV} data payload shape`,
    Boolean(d0 && d0.tag === DEV && d0.values && typeof d0.values.REMOTE_CONTROL_ON === 'boolean' && typeof d0.values.RPM === 'number' && d0.quality),
    d0 ? Object.keys(d0.values).length + ' fields' : 'none',
  );

  if (PERIOD > 0) {
    // 매 폴링 발행: 설비마다 주기당 1건, ts 는 주기 경계, 같은 경계에 전 설비, sourceTs 는 매 폴링 갱신(값이 그대로여도)
    live.clear();
    await sleep(PERIOD * 3.5);
    const d = live.get(DEV) || [];
    const edges = d.every((x) => x.ts % PERIOD === 0) && d.slice(1).every((x, i) => x.ts - d[i].ts === PERIOD);
    step(`${DEV} data every ${PERIOD}ms on period edges`, d.length >= 3 && edges, d.map((x) => new Date(x.ts).toISOString().slice(17, 23)).join(' '));
    const perTick = new Map();
    for (const [tag, xs] of live) for (const x of xs) perTick.set(x.ts, (perTick.get(x.ts) || 0) + 1);
    const full = Math.max(0, ...perTick.values());
    step(`all ${EXPECT} devices share one ts per period`, full >= EXPECT, `${full} devices on one tick, ${perTick.size} ticks`);
    // GOOD 이면 Node-RED 가 3주기(3초) 안에 읽은 값 — 그 판정과 같은 Read 에서 온 sourceTs 도 그 안이어야 한다
    const good = [...live.values()].flat().filter((x) => x.quality === 'GOOD');
    const lag = Math.max(...good.map((x) => x.ts - x.sourceTs));
    step('sourceTs of GOOD samples ≤ 3.5s behind ts', good.length > 0 && lag <= 3500, `max ${lag}ms over ${good.length}`);
  }

  await c.publishAsync(`${PREFIX}/${DEV}/data`, 'spoof', { qos: 1 }).catch(() => {});

  // ── 명령 ──
  const cmd = async (tag, body, { wait = 15000 } = {}) => {
    const requestId = body.requestId || crypto.randomUUID();
    await c.publishAsync(`${PREFIX}/${tag}/cmd`, JSON.stringify({ ts: new Date().toISOString(), ...body, requestId }), { qos: 1 });
    await until(() => resultsById.has(requestId), wait, 100);
    return resultsById.get(requestId) || { status: 'NO_RESULT' };
  };
  const v = (k, tag = DEV) => data.get(tag) && data.get(tag).values[k];

  if (has(DEV)) {
    step(`${DEV} REMOTE CONTROL ON (원격 가능)`, await until(() => v('REMOTE_CONTROL_ON') === true, 10000));
    // 기준 상태: 정지(로컬 자동운전 중일 수 있음) + 이전 세션의 경과시간(고정값) 기록
    const r0 = await cmd(DEV, { key: 'REMOTE_STOP', value: true, pulseMs: 500 });
    step(`${DEV} baseline: REMOTE STOP pulse → stopped`, r0.ok && (await until(() => v('RPM') === 0 && v('LOCAL_STOP_LAMP') === true, 15000)), `${r0.status}, RPM=${v('RPM')}`);
    await sleep(1500);
    const e0 = v('REMOTE_ON_DELAY');
    const r1 = await cmd(DEV, { key: 'REMOTE_ON', value: true, pulseMs: 500 });
    step(`${DEV} REMOTE ON pulse → Good, reset read back as 0`, r1.ok && r1.writes && r1.writes.length === 2 && r1.verified === true, `${r1.status} verified=${r1.verified} ${JSON.stringify(r1.writes)}`);
    // 새 세션이면 경과시간이 0 부터 다시 센다 → 이전 고정값(e0)에서 바뀌어야 한다
    step(`${DEV} new remote session (elapsed restarts, was ${e0 / 10}s)`, await until(() => v('REMOTE_ON_DELAY') !== e0, 10000), `${v('REMOTE_ON_DELAY') / 10}s`);
    step(
      `${DEV} running: elapsed ≥ 1s, RPM > 0, RUN lamp on`,
      await until(() => v('REMOTE_ON_DELAY') >= 10 && v('RPM') > 0 && v('LOCAL_RUN_LAMP') === true && v('LOCAL_STOP_LAMP') === false, 15000),
      `elapsed=${v('REMOTE_ON_DELAY') / 10}s RPM=${v('RPM')}`,
    );
    const eRun = v('REMOTE_ON_DELAY');
    const r2 = await cmd(DEV, { key: 'REMOTE_STOP', value: true, pulseMs: 500 });
    step(`${DEV} REMOTE STOP pulse → Good, verified`, r2.ok && r2.verified === true, `${r2.status} verified=${r2.verified}`);
    step(`${DEV} STOP lamp on, RPM 0`, await until(() => v('LOCAL_STOP_LAMP') === true && v('RPM') === 0, 15000), `RPM=${v('RPM')}`);
    await sleep(1500);
    const e1 = v('REMOTE_ON_DELAY');
    const k0 = (live.get(DEV) || []).length;
    await sleep(2500);
    step(`${DEV} elapsed frozen after STOP`, v('REMOTE_ON_DELAY') === e1 && e1 >= eRun, `${eRun / 10}s → ${e1 / 10}s`);
    if (PERIOD > 0 && PERIOD <= 1000) {
      const k = (live.get(DEV) || []).length - k0;
      step(`${DEV} data keeps coming while stopped (unchanged values)`, k >= 2, `${k} messages in 2.5s`);
    }

    // 거부 사례
    const bad1 = await cmd(DEV, { key: 'CAN_SET_QTY', value: 1 });
    step('key outside allowlist → BadNotWritable (bridge)', bad1.status === 'BadNotWritable', bad1.error);
    const bad2 = await cmd(DEV, { key: 'REMOTE_ON', value: 5 });
    step('bad value → BadTypeMismatch (bridge)', bad2.status === 'BadTypeMismatch');
    const bad3 = await cmd(DEV, { key: 'REMOTE_STOP', value: false, ts: new Date(Date.now() - 60000).toISOString() });
    step('stale command → BadRequestTimeout (bridge)', bad3.status === 'BadRequestTimeout');
    const bad4 = await cmd('ZZ999', { key: 'REMOTE_STOP', value: false });
    step('unknown device → BadNodeIdUnknown (bridge)', bad4.status === 'BadNodeIdUnknown');
    // requestId·ts 없는 명령은 쓰지 않는다(재전송 중복·지연 실행 방지)
    const noTs = crypto.randomUUID();
    await c.publishAsync(`${PREFIX}/${DEV}/cmd`, JSON.stringify({ key: 'REMOTE_STOP', value: false, requestId: noTs }), { qos: 1 });
    await until(() => resultsById.has(noTs), 5000, 100);
    step('missing ts → BadInvalidTimestamp (bridge)', (resultsById.get(noTs) || {}).status === 'BadInvalidTimestamp');
    const before = resultsById.size;
    await c.publishAsync(`${PREFIX}/${DEV}/cmd`, JSON.stringify({ key: 'REMOTE_STOP', value: false, ts: new Date().toISOString() }), { qos: 1 });
    await sleep(1000);
    const noId = [...resultsById.values()].find((r) => r.requestId === null && r.status === 'BadInvalidArgument');
    step('missing requestId → BadInvalidArgument (bridge)', Boolean(noId) && resultsById.size >= before);

    // 중복 requestId: 한 번만 쓰고 결과를 다시 보낸다
    const dupId = crypto.randomUUID();
    const d1 = await cmd(DEV, { key: 'REMOTE_STOP', value: false, requestId: dupId });
    resultsById.delete(dupId);
    const d2 = await cmd(DEV, { key: 'REMOTE_STOP', value: false, requestId: dupId });
    step('duplicate requestId → same result re-sent', d1.ok && d2.ok && d1.ts === d2.ts);

    // 잔류 명령은 ACL 이 막는다(브로커가 버림 → 결과 없음). 무해한 REMOTE_STOP=false 로 확인
    const retId = crypto.randomUUID();
    await c.publishAsync(`${PREFIX}/${DEV}/cmd`, JSON.stringify({ key: 'REMOTE_STOP', value: false, requestId: retId }), { qos: 1, retain: true }).catch(() => {});
    await sleep(2000);
    step('retained command dropped by ACL (not executed)', !resultsById.has(retId));
  }
  step('client cannot spoof device data', !spoofSeen && (!data.get(DEV) || data.get(DEV).tag === DEV));

  if (has('H1')) {
    const r = await cmd('H1', { key: 'REMOTE_ON', value: true });
    step('H1 REMOTE_ON (no remote RUN) → BadNotWritable (server)', r.status === 'BadNotWritable', r.status);
  }
  if (has('H44')) {
    const r = await cmd('H44', { key: 'REMOTE_STOP', value: true });
    step('H44 (map not applied) → BadNotWritable (server)', r.status === 'BadNotWritable', r.status);
  }

  // ── 시뮬레이터 연동: 원격 불가 상태, 통신 장애 ──
  if (SIM_URL && has(PANEL_DEV)) {
    await post(`${SIM_URL}/panel?tag=${PANEL_DEV}&remote=0`);
    await until(() => v('REMOTE_CONTROL_ON', PANEL_DEV) === false, 10000);
    const r = await cmd(PANEL_DEV, { key: 'REMOTE_ON', value: true });
    step(`${PANEL_DEV} REMOTE_ON while REMOTE CONTROL OFF → BadInvalidState`, r.status === 'BadInvalidState', r.status);
    await post(`${SIM_URL}/panel?tag=${PANEL_DEV}&remote=1`);
  }
  if (SIM_URL && has(FAULT_DEV)) {
    await post(`${SIM_URL}/fault?tag=${FAULT_DEV}&mode=down`);
    const t0 = Date.now();
    const down = await until(() => status.get(FAULT_DEV) && status.get(FAULT_DEV).quality === 'BAD', 20000);
    step(`${FAULT_DEV} fault → status BAD`, down, `${((Date.now() - t0) / 1000).toFixed(1)}s, ${status.get(FAULT_DEV) && status.get(FAULT_DEV).error}`);
    const r = await cmd(FAULT_DEV, { key: 'REMOTE_STOP', value: false });
    step(`${FAULT_DEV} command while offline → BadNoCommunication`, r.status === 'BadNoCommunication', r.status);
    await post(`${SIM_URL}/fault?tag=${FAULT_DEV}&mode=ok`);
    const t1 = Date.now();
    const up = await until(() => status.get(FAULT_DEV) && status.get(FAULT_DEV).quality === 'GOOD', 30000);
    step(`${FAULT_DEV} recovery → status GOOD`, up, `${((Date.now() - t1) / 1000).toFixed(1)}s`);
  }

  await c.endAsync();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error('E2E error:', err);
  process.exit(1);
});
