// 종단 간(E2E) 검증 — MQTT 소비자 입장: EMQX ↔ opcua-client ↔ Node-RED OPC UA ↔ 시뮬레이터
//   cd test && npm install && MQTT_CLIENT_PASSWORD=… node mqtt-e2e.js
// 환경변수: MQTT_URL(기본 mqtt://127.0.0.1:1883) MQTT_CLIENT_USER(기본 client) MQTT_CLIENT_PASSWORD(필수)
//           MQTT_TOPIC_PREFIX(기본 saehan/screw) MQTT_BRIDGE_STATUS_TOPIC(기본 saehan/bridge/status)
//           SIM_URL(기본 http://127.0.0.1:18080, 비우면 원격 운전·장애 시험 생략) E2E_DEVICE(R1) E2E_FAULT_DEVICE(R2)
//           E2E_PANEL_DEVICE(R3) E2E_B_DEVICE(기본: 대상 중 첫 B 설비) E2E_ANEW_DEVICE(H44)
//           E2E_EXPECT_DEVICES(기본: 레지스트리 + SCOPE/DEVICE_FILTER 로 계산)  MQTT(mqtt 패키지 경로)
//           OPCUA_POLL_MS(기본 1000 — 브리지와 같게) MQTT_DATA_ON_CHANGE(true 면 매 주기 발행 시험 생략)
// 전제: 브리지 CMD_ALLOWED_KEYS 기본값(설정값 8종), Node-RED WRITE_POLICY=registry
// 순서: 인증·ACL → 전 설비 retained data/status 수신 → 설정값 명령(실제값) → 거부 사례 → 쓰기 정책
//       → 원격 운전 시퀀스(시뮬 /panel 이 PLC 쪽 REMOTE ON/STOP 을 줌) → 설정값 원복 → 장애·복구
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
const B_DEV = process.env.E2E_B_DEVICE || (selected.find((d) => d.scope === 'B') || {}).tag;
const ANEW_DEV = process.env.E2E_ANEW_DEVICE || 'H44';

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
const decimals2 = (x) => typeof x === 'number' && Math.abs(x * 100 - Math.round(x * 100)) < 1e-6;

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
  const v0 = (d0 && d0.values) || {};
  step(
    `${DEV} data payload shape (engineering values)`,
    Boolean(d0 && d0.tag === DEV && d0.quality && typeof v0.REMOTE_CONTROL_ON === 'boolean' && typeof v0.RPM === 'number' && decimals2(v0.CURRENT) && decimals2(v0.CURRENT_MAX) && Number.isInteger(v0.GOOD_QTY)),
    d0 ? `${Object.keys(v0).length} fields, CURRENT=${v0.CURRENT} CURRENT_MAX=${v0.CURRENT_MAX} GOOD_QTY=${v0.GOOD_QTY}` : 'none',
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
    // GOOD 이면 Node-RED 가 3주기(3초) 안에 두 블록을 모두 읽은 값 — sourceTs(가장 오래된 블록 읽기 시각)도 그 안이어야 한다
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
  const restores = []; // 시험 전 설정값 [{ tag, key, value }] — 끝에서 되돌린다
  // 설정값 명령 → 결과 Good → data 에 그 값이 실려 온다(실제값 그대로)
  const setting = async (tag, key, value, expect = value) => {
    if (!restores.some((x) => x.tag === tag && x.key === key)) restores.push({ tag, key, value: v(key, tag) });
    const r = await cmd(tag, { key, value });
    const seen = r.ok === true && r.status === 'Good' && (await until(() => v(key, tag) === expect, 10000));
    return { ok: seen, detail: `${r.status}${r.error ? ' ' + r.error : ''}, data ${key}=${v(key, tag)}` };
  };

  if (has(DEV)) {
    // ── 설정값 쓰기(실제값) — AI 가 쓰는 것은 MAX/MIN 전류·RPM, 깡통설정수량, DELAY TIME 뿐 ──
    let s = await setting(DEV, 'CURRENT_MAX', 61.2);
    step(`${DEV} CURRENT_MAX ← 61.2 A → Good, data 61.2`, s.ok, s.detail);
    s = await setting(DEV, 'RPM_MAX', 1999);
    step(`${DEV} RPM_MAX ← 1999 → Good, data 1999`, s.ok, s.detail);
    s = await setting(DEV, 'CAN_SET_QTY', 70000);
    step(`${DEV} CAN_SET_QTY ← 70000 (DWORD) → Good, data 70000`, s.ok, s.detail);
    s = await setting(DEV, 'DELAY_TIME', '250', 250);
    step(`${DEV} DELAY_TIME ← "250" (numeric string) → Good, data 250`, s.ok, s.detail);

    // ── 거부 사례(브리지) ──
    const notAllowed = [await cmd(DEV, { key: 'REMOTE_ON', value: true }), await cmd(DEV, { key: 'REMOTE_STOP', value: true, pulseMs: 500 }), await cmd(DEV, { key: 'GOOD_QTY', value: 0 })];
    step('REMOTE_ON / REMOTE_STOP / GOOD_QTY not in allowlist → BadNotWritable (bridge)', notAllowed.every((r) => r.status === 'BadNotWritable'), notAllowed.map((r) => r.status).join(','));
    const badValues = [
      ['CURRENT_MAX 61.234', await cmd(DEV, { key: 'CURRENT_MAX', value: 61.234 }), 'BadOutOfRange'],
      ['RPM_MAX 1500.5', await cmd(DEV, { key: 'RPM_MAX', value: 1500.5 }), 'BadTypeMismatch'],
      ['DELAY_TIME -1', await cmd(DEV, { key: 'DELAY_TIME', value: -1 }), 'BadOutOfRange'],
      ['DELAY_TIME 65536', await cmd(DEV, { key: 'DELAY_TIME', value: 65536 }), 'BadOutOfRange'],
      ['CURRENT_MAX "abc"', await cmd(DEV, { key: 'CURRENT_MAX', value: 'abc' }), 'BadTypeMismatch'],
      ['DELAY_TIME true', await cmd(DEV, { key: 'DELAY_TIME', value: true }), 'BadTypeMismatch'],
    ];
    step('invalid values rejected (decimals, integer, range, type)', badValues.every(([, r, want]) => r.status === want && r.ok === false), badValues.map(([n, r]) => `${n}:${r.status}`).join(', '));
    const pulse = await cmd(DEV, { key: 'DELAY_TIME', value: 100, pulseMs: 500 });
    step('pulseMs on a non-BIT key → BadInvalidArgument (bridge)', pulse.status === 'BadInvalidArgument', `${pulse.status} ${pulse.error || ''}`);
    step(`${DEV} settings unchanged after rejected commands`, v('CURRENT_MAX') === 61.2 && v('RPM_MAX') === 1999 && v('DELAY_TIME') === 250);
    const bad3 = await cmd(DEV, { key: 'DELAY_TIME', value: 250, ts: new Date(Date.now() - 60000).toISOString() });
    step('stale command → BadRequestTimeout (bridge)', bad3.status === 'BadRequestTimeout');
    const bad4 = await cmd('ZZ999', { key: 'DELAY_TIME', value: 250 });
    step('unknown device → BadNodeIdUnknown (bridge)', bad4.status === 'BadNodeIdUnknown');
    // requestId·ts 없는 명령은 쓰지 않는다(재전송 중복·지연 실행 방지)
    const noTs = crypto.randomUUID();
    await c.publishAsync(`${PREFIX}/${DEV}/cmd`, JSON.stringify({ key: 'DELAY_TIME', value: 250, requestId: noTs }), { qos: 1 });
    await until(() => resultsById.has(noTs), 5000, 100);
    step('missing ts → BadInvalidTimestamp (bridge)', (resultsById.get(noTs) || {}).status === 'BadInvalidTimestamp');
    const before = resultsById.size;
    await c.publishAsync(`${PREFIX}/${DEV}/cmd`, JSON.stringify({ key: 'DELAY_TIME', value: 250, ts: new Date().toISOString() }), { qos: 1 });
    await sleep(1000);
    const noId = [...resultsById.values()].find((r) => r.requestId === null && r.status === 'BadInvalidArgument');
    step('missing requestId → BadInvalidArgument (bridge)', Boolean(noId) && resultsById.size >= before);

    // 중복 requestId: 한 번만 쓰고 결과를 다시 보낸다(지금 값과 같은 250 이라 무해)
    const dupId = crypto.randomUUID();
    const d1 = await cmd(DEV, { key: 'DELAY_TIME', value: 250, requestId: dupId });
    resultsById.delete(dupId);
    const d2 = await cmd(DEV, { key: 'DELAY_TIME', value: 250, requestId: dupId });
    step('duplicate requestId → same result re-sent', d1.ok && d2.ok && d1.ts === d2.ts);

    // 잔류 명령은 ACL 이 막는다(브로커가 버림 → 결과 없음)
    const retId = crypto.randomUUID();
    await c.publishAsync(`${PREFIX}/${DEV}/cmd`, JSON.stringify({ key: 'DELAY_TIME', value: 250, requestId: retId }), { qos: 1, retain: true }).catch(() => {});
    await sleep(2000);
    step('retained command dropped by ACL (not executed)', !resultsById.has(retId));
  }
  step('client cannot spoof device data', !spoofSeen && (!data.get(DEV) || data.get(DEV).tag === DEV));

  // ── 쓰기 정책(Node-RED WRITE_POLICY=registry): B 는 읽기 전용, A-new(맵 적용)는 설정값 쓰기 가능 ──
  if (B_DEV && has(B_DEV)) {
    const r = await cmd(B_DEV, { key: 'DELAY_TIME', value: v('DELAY_TIME', B_DEV) ?? 0 });
    step(`${B_DEV} (B) setting write → BadNotWritable (server)`, r.status === 'BadNotWritable', r.status);
  }
  if (has(ANEW_DEV)) {
    const s = await setting(ANEW_DEV, 'DELAY_TIME', 321);
    step(`${ANEW_DEV} (A-new) DELAY_TIME ← 321 → Good, data 321`, s.ok, s.detail);
  }

  // ── 원격 운전 시퀀스 — REMOTE ON/STOP 은 PLC(HMI) 쪽 신호. 시뮬 /panel?cmd=on|stop 이 그 비트를 2초 펄스로 준다
  //    (시뮬 CMD_AUTO_RESET=0 기본값 전제 — 켜면 비트가 다음 스캔에 내려가 data 에 안 실린다) ──
  if (SIM_URL && has(DEV)) {
    const panel = (q) => post(`${SIM_URL}/panel?tag=${DEV}&${q}`).catch((e) => e.message);
    step(`${DEV} REMOTE CONTROL ON (원격 가능)`, await until(() => v('REMOTE_CONTROL_ON') === true, 10000));
    let p = await panel('cmd=stop');
    step(`${DEV} baseline: panel REMOTE STOP → stopped`, p === 200 && (await until(() => v('RPM') === 0 && v('LOCAL_STOP_LAMP') === true, 20000)), `HTTP ${p}, RPM=${v('RPM')}`);
    await sleep(1500); // PLC 스캔이 STOP 을 본 뒤에 ON — 같은 스캔에 둘 다 들어오면 STOP 이 이긴다
    const q0 = v('GOOD_QTY');
    p = await panel('cmd=on');
    step(`${DEV} REMOTE_ON pulse in data (PLC signal, read-only for AI)`, p === 200 && (await until(() => v('REMOTE_ON') === true, 5000)), `HTTP ${p}`);
    step(
      `${DEV} panel REMOTE ON → running: RPM > 0, CURRENT > 0, RUN lamp on`,
      p === 200 && (await until(() => v('RPM') > 0 && v('CURRENT') > 0 && v('LOCAL_RUN_LAMP') === true && v('LOCAL_STOP_LAMP') === false, 15000)),
      `HTTP ${p}, RPM=${v('RPM')} CURRENT=${v('CURRENT')}`,
    );
    step(`${DEV} GOOD_QTY increases while running`, await until(() => v('GOOD_QTY') > q0, 20000), `${q0} → ${v('GOOD_QTY')}`);
    p = await panel('cmd=stop');
    step(`${DEV} REMOTE_STOP pulse in data, REMOTE_ON cleared`, p === 200 && (await until(() => v('REMOTE_STOP') === true && v('REMOTE_ON') === false, 5000)), `HTTP ${p}`);
    step(`${DEV} panel REMOTE STOP → STOP lamp on, RPM 0`, p === 200 && (await until(() => v('LOCAL_STOP_LAMP') === true && v('RPM') === 0, 20000)), `HTTP ${p}, RPM=${v('RPM')}`);
    if (PERIOD > 0 && PERIOD <= 1000) {
      const k0 = (live.get(DEV) || []).length;
      await sleep(2500);
      const k = (live.get(DEV) || []).length - k0;
      step(`${DEV} data keeps coming while stopped (unchanged values)`, k >= 2, `${k} messages in 2.5s`);
    }
  }

  // ── 설정값 원복 ──
  if (restores.length) {
    const back = [];
    while (restores.length) {
      const x = restores.pop();
      const r = x.value === undefined || x.value === null ? { status: 'no original value' } : await cmd(x.tag, { key: x.key, value: x.value });
      back.push(`${x.tag}.${x.key}=${x.value}:${r.status}`);
    }
    step('settings restored', back.every((b) => b.endsWith(':Good')), back.join(', '));
  }

  // ── 시뮬레이터 연동: 로컬/원격 선택 스위치, 통신 장애 ──
  if (SIM_URL && has(PANEL_DEV)) {
    await post(`${SIM_URL}/panel?tag=${PANEL_DEV}&remote=0`);
    const off = await until(() => v('REMOTE_CONTROL_ON', PANEL_DEV) === false, 10000);
    await post(`${SIM_URL}/panel?tag=${PANEL_DEV}&remote=1`);
    const on = await until(() => v('REMOTE_CONTROL_ON', PANEL_DEV) === true, 10000);
    step(`${PANEL_DEV} REMOTE_CONTROL_ON follows panel (0 → false, 1 → true)`, off && on);
  }
  if (SIM_URL && has(FAULT_DEV)) {
    const dt = v('DELAY_TIME', FAULT_DEV) ?? 0; // 오프라인 쓰기 시험에 지금 값을 그대로 쓴다(혹시 쓰여도 무해)
    await post(`${SIM_URL}/fault?tag=${FAULT_DEV}&mode=down`);
    const t0 = Date.now();
    const down = await until(() => status.get(FAULT_DEV) && status.get(FAULT_DEV).quality === 'BAD', 20000);
    step(`${FAULT_DEV} fault → status BAD`, down, `${((Date.now() - t0) / 1000).toFixed(1)}s, ${status.get(FAULT_DEV) && status.get(FAULT_DEV).error}`);
    const r = await cmd(FAULT_DEV, { key: 'DELAY_TIME', value: dt });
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
