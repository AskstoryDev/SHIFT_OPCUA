// 설비 모델 단위 테스트(네트워크 없음, 가상 시계). node --test test/model.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EquipmentModel } = require('../src/model');
const { loadAll, encodeWrite } = require('../../config/map');

const { registry, profiles } = loadAll();
const dev = (tag) => registry.devices.find((d) => d.tag === tag);
const T0 = 1_000_000;
const QUIET = { localAuto: false, dmpErrPerHour: 0, anomalyPerHour: 0 };
const mk = (tag = 'R1', opts = {}) => new EquipmentModel({ device: dev(tag), profiles, options: { ...QUIET, ...opts }, now: T0 });
function run(m, from, ms, step = 100) {
  for (let t = from; t < from + ms; t += step) m.tick(t + step);
  return from + ms;
}
// 원시 Modbus 워드 쓰기(프로토콜 수준 — 쓰기 정책은 Node-RED 몫)
const W = (m, key, v) => m.writeRegister(m.fields[key].addr, v);
// 설정값 쓰기: Node-RED 와 같은 encodeWrite(실제값 → FC06/FC16 워드)
function setting(m, key, eng) {
  const req = encodeWrite(m.fields[key], eng, { wordOrder: m.opt.wordOrder });
  req.values.forEach((v, i) => m.writeRegister(req.addr + i, v));
  return req;
}
const SETTINGS = { standard: ['CURRENT_MAX', 'CURRENT_MIN', 'RPM_MAX', 'RPM_MIN', 'CAN_SET_QTY', 'DELAY_TIME'] };
SETTINGS.former = ['CURRENT_MAX', 'CURRENT_MIN', 'RPM_MAX', 'RPM_MIN', 'CAN_A_SET_QTY', 'CAN_B_SET_QTY', 'DELAY_TIME'];
const WARNS = ['CURRENT_MAX_WARN', 'CURRENT_MIN_WARN', 'RPM_MAX_WARN', 'RPM_MIN_WARN'];

test('registry: 124 devices, profiles and scopes; A (71) writable, B read-only', () => {
  assert.equal(registry.devices.length, 124);
  const by = (k) => {
    const o = {};
    for (const d of registry.devices) o[d[k]] = (o[d[k]] || 0) + 1;
    return o;
  };
  assert.deepEqual(by('profile'), { standard: 115, 'no-dmp': 5, former: 4 });
  assert.deepEqual(by('scope'), { 'A-existing': 44, 'A-new': 27, B: 53 });
  assert.equal(registry.devices.filter((d) => d.writable).length, 71);
  assert.ok(registry.devices.every((d) => (d.writable === true) === d.scope.startsWith('A-')));
});

test('model RW fields are exactly the setting set', () => {
  for (const tag of ['R1', 'R61', 'H74']) {
    const m = mk(tag);
    const rw = Object.values(m.fields).filter((f) => f.access === 'RW').map((f) => f.key);
    const want = m.device.profile === 'former' ? SETTINGS.former : SETTINGS.standard;
    assert.deepEqual(rw.sort(), [...want].sort(), tag);
  }
});

test('initial state: remote allowed, stopped, lamps, default settings, HR 0..11', () => {
  const m = mk();
  assert.equal(m.running, false);
  assert.equal(m.get('REMOTE_CONTROL_ON'), 1, 'PLC shows remote allowed');
  assert.equal(m.get('LOCAL_RUN_LAMP'), 0);
  assert.equal(m.get('LOCAL_STOP_LAMP'), 1);
  assert.equal(m.get('CURRENT'), 0);
  // 전류 설정은 A×100: 정격 20~45A → MAX 25~56.25A, MIN 12~27A
  assert.ok(m.get('CURRENT_MAX') >= 2500 && m.get('CURRENT_MAX') <= 5625, `CURRENT_MAX ${m.get('CURRENT_MAX')}`);
  assert.ok(m.get('CURRENT_MIN') >= 1200 && m.get('CURRENT_MIN') < m.get('CURRENT_MAX'));
  assert.ok(m.get('RPM_MAX') > m.get('RPM_MIN') && m.get('RPM_MIN') > 1000);
  assert.equal(m.get('DELAY_TIME'), 0);
  assert.equal(m.fields.GOOD_QTY.addr, 10);
  assert.deepEqual(Array.from(m.mem.subarray(0, 10)), new Array(10).fill(0), 'D0~D9 = 0');
  assert.equal(m.mem[10] + m.mem[11] * 65536, m.good, 'GOOD_QTY at D10~11, low word first');
});

test('REMOTE ON (PLC signal via panel) starts a remote session and runs; REMOTE STOP ends it', () => {
  const m = mk();
  let t = run(m, T0, 100);
  m.panelCommand('on', t);
  assert.equal(m.get('REMOTE_ON'), 1);
  t = run(m, t, 100);
  assert.equal(m.running, true, 'runs right away via RUN interface');
  assert.ok(m.session);
  assert.equal(m.lastStartReason, 'remote');
  t = run(m, t, 1000);
  assert.equal(m.get('REMOTE_ON'), 1, 'level kept until the next command (no ms, no auto reset)');
  m.panelCommand('stop', t);
  assert.deepEqual([m.get('REMOTE_ON'), m.get('REMOTE_STOP')], [0, 1]);
  t = run(m, t, 100);
  assert.equal(m.running, false);
  assert.equal(m.lastStopReason, 'remote-stop');
  assert.equal(m.session, null);
  m.panelCommand('on', t);
  assert.deepEqual([m.get('REMOTE_ON'), m.get('REMOTE_STOP')], [1, 0], 'on clears STOP');
  run(m, t, 100);
  assert.equal(m.running, true);
  assert.equal(m.stats.sessions, 2);
});

test('panel pulse: the bit drops after ms; a repeated on is a new start signal', () => {
  const m = mk('R1', { fillDoneStop: true });
  let t = run(m, T0, 100);
  m.panelCommand('on', t, 500);
  t = run(m, t, 400);
  assert.equal(m.get('REMOTE_ON'), 1, 'still high inside the pulse');
  t = run(m, t, 200);
  assert.equal(m.get('REMOTE_ON'), 0, 'dropped after 500 ms');
  assert.equal(m.running, true, 'running continues after the pulse');
  // fill-done 정지 후 같은 신호를 다시 보내면 새 배치로 기동
  m.set('CAN_CUR_QTY', 5);
  setting(m, 'CAN_SET_QTY', 5);
  t = run(m, t, 100);
  assert.equal(m.lastStopReason, 'fill-done');
  m.panelCommand('on', t);
  m.panelCommand('on', t); // 이미 1 이어도 새 신호
  t = run(m, t, 100);
  assert.equal(m.running, true);
  assert.ok(m.get('CAN_CUR_QTY') <= 1, 'new batch');
  assert.throws(() => m.panelCommand('run', t), /on\|stop/);
});

test('raw Modbus writes to REMOTE ON/STOP still act as the signal (pulses shorter than a scan are latched)', () => {
  const m = mk();
  let t = run(m, T0, 100);
  W(m, 'REMOTE_ON', 1);
  W(m, 'REMOTE_ON', 0);
  t = run(m, t, 200);
  assert.equal(m.running, true);
  W(m, 'REMOTE_STOP', 1);
  W(m, 'REMOTE_STOP', 0);
  run(m, t, 100);
  assert.equal(m.running, false);
});

test('REMOTE STOP held blocks REMOTE ON and local starts', () => {
  const m = mk();
  m.panelCommand('stop', T0);
  W(m, 'REMOTE_ON', 1);
  run(m, T0, 500);
  assert.equal(m.running, false);
  const l = mk('R1', { localAuto: true, initialRunningRatio: 0, localRunS: [1, 1], localStopS: [1, 1] });
  l.panelCommand('stop', T0, 5000);
  let t = T0;
  let starts = 0;
  for (let i = 0; i < 45; i++) {
    t = run(l, t, 100);
    if (l.running) starts++;
  }
  assert.equal(starts, 0, 'no local start (not even for one scan) while STOP is high');
  t = run(l, t, 7000);
  assert.equal(l.get('REMOTE_STOP'), 0);
  assert.ok(l.stats.starts > 0, 'local starts resume once STOP drops');
});

test('remote not allowed (REMOTE_CONTROL_ON=0): signals ignored; switching to local ends the session', () => {
  const m = mk();
  m.setRemoteAllowed(false);
  m.panelCommand('on', T0);
  let t = run(m, T0, 500);
  assert.equal(m.running, false, 'REMOTE ON ignored');
  assert.equal(m.get('REMOTE_CONTROL_ON'), 0);
  m.setRemoteAllowed(true);
  m.panelCommand('on', t);
  t = run(m, t, 300);
  assert.ok(m.session && m.running);
  m.setRemoteAllowed(false);
  t = run(m, t, 200);
  assert.equal(m.session, null, 'session ends when switched to local');
  assert.equal(m.running, true, 'equipment keeps its state under local control');
});

test('REMOTE_CONTROL_ON is PLC-owned: a master write is restored on the next scan', () => {
  const m = mk();
  m.writeRegister(m.fields.REMOTE_CONTROL_ON.addr, 0xff00);
  run(m, T0, 100);
  assert.equal(m.mem[m.fields.REMOTE_CONTROL_ON.addr], 1, 'only the defined bit, set by the PLC');
});

test('lamps are PLC-owned: they follow running and a master write is restored', () => {
  const m = mk();
  m.panelCommand('on', T0);
  let t = run(m, T0, 300);
  assert.deepEqual([m.get('LOCAL_RUN_LAMP'), m.get('LOCAL_STOP_LAMP')], [1, 0]);
  W(m, 'LOCAL_RUN_LAMP', 0);
  t = run(m, t, 100);
  assert.equal(m.get('LOCAL_RUN_LAMP'), 1, 'restored next scan');
  m.panelCommand('stop', t);
  run(m, t, 300);
  assert.deepEqual([m.get('LOCAL_RUN_LAMP'), m.get('LOCAL_STOP_LAMP')], [0, 1]);
});

test('remoteRun=false equipment ignores REMOTE ON but still stops on REMOTE STOP', () => {
  for (const tag of ['H1', 'H44']) {
    assert.equal(dev(tag).remoteRun, false);
    const m = mk(tag, { localAuto: true, initialRunningRatio: 1 });
    assert.equal(m.running, true);
    m.panelCommand('stop', T0);
    const t = run(m, T0, 200);
    assert.equal(m.running, false, `${tag}: remote STOP works`);
    m.panelCommand('on', t);
    run(m, t, 500);
    assert.equal(m.running, false, `${tag}: remote ON ignored`);
    assert.equal(m.session, null);
  }
});

test('local auto mode toggles run/stop on its own, but not during a remote session', () => {
  const m = mk('R1', { localAuto: true, initialRunningRatio: 0, localRunS: [1, 1], localStopS: [1, 1] });
  let starts = 0;
  let t = T0;
  let prev = m.running;
  for (let i = 0; i < 100; i++) {
    t = run(m, t, 100);
    if (m.running && !prev) starts++;
    prev = m.running;
  }
  assert.ok(starts >= 3, `expected several local starts, got ${starts}`);
  m.panelCommand('on', t);
  t = run(m, t, 200);
  assert.ok(m.session && m.running);
  run(m, t, 5000);
  assert.equal(m.running, true, 'local auto does not stop a remote session');
});

test('current is A×100 (2 decimals) and realistic while running', () => {
  const m = mk('R1', { fillDoneStop: false });
  m.panelCommand('on', T0);
  run(m, T0, 10000);
  const i = m.get('CURRENT');
  assert.ok(i >= 1500 && i <= 6000, `CURRENT raw ${i}`);
  assert.ok(Math.abs(i / 100 - m.p.nominalCurrent) < m.p.nominalCurrent * 0.05, `${i / 100} A vs nominal ${m.p.nominalCurrent}`);
  assert.equal(m.snapshot().current, i / 100);
  m.panelCommand('stop', T0 + 10000);
  run(m, T0 + 10000, 15000);
  assert.equal(m.get('CURRENT'), 0, '0 when stopped');
});

test('no false warnings: every device over 10 min of running at default settings', () => {
  for (const d of registry.devices) {
    const m = mk(d.tag, { fillDoneStop: false });
    m.start(T0, 'test');
    let t = T0;
    for (let i = 0; i < 6000; i++) {
      t = run(m, t, 100);
      for (const k of WARNS) {
        if (m.get(k)) assert.fail(`${d.tag} ${k} at ${(t - T0) / 1000}s`);
      }
    }
  }
});

test('anomaly raises the matching warning at default settings', () => {
  const want = { overcurrent: 'CURRENT_MAX_WARN', undercurrent: 'CURRENT_MIN_WARN', overspeed: 'RPM_MAX_WARN', underspeed: 'RPM_MIN_WARN' };
  const seen = new Set();
  for (const tag of ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'H1', 'H74']) {
    const m = mk(tag, { anomalyPerHour: 1e9, anomalyS: [60, 60], fillDoneStop: false });
    m.start(T0, 'test');
    run(m, T0, 12000);
    assert.equal(m.get(want[m.anomaly.kind]), 1, `${tag} ${m.anomaly.kind} → ${want[m.anomaly.kind]}`);
    seen.add(m.anomaly.kind);
  }
  assert.ok(seen.size >= 3, `several anomaly kinds covered: ${[...seen]}`);
});

test('warnings follow the MAX/MIN settings written from outside', () => {
  const m = mk('R1', { fillDoneStop: false });
  m.panelCommand('on', T0);
  let t = run(m, T0, 1000);
  // 경고 마스크(5초) 안에서는 설정을 좁혀도 경고 없음
  const I = m.get('CURRENT') / 100;
  setting(m, 'CURRENT_MAX', 1);
  t = run(m, t, 100);
  assert.equal(m.get('CURRENT_MAX_WARN'), 0, 'masked right after start');
  t = run(m, t, 6000);
  assert.equal(m.get('CURRENT_MAX_WARN'), 1, 'CURRENT > CURRENT_MAX');
  setting(m, 'CURRENT_MAX', '655.35');
  t = run(m, t, 100);
  assert.equal(m.get('CURRENT_MAX_WARN'), 0, 'cleared once the limit is raised');
  setting(m, 'CURRENT_MIN', 600);
  t = run(m, t, 100);
  assert.equal(m.get('CURRENT_MIN_WARN'), 1, `CURRENT ${I} A < CURRENT_MIN 600 A`);
  setting(m, 'CURRENT_MIN', 0);
  setting(m, 'RPM_MAX', 100);
  setting(m, 'RPM_MIN', 0);
  t = run(m, t, 100);
  assert.deepEqual(WARNS.map((k) => m.get(k)), [0, 0, 1, 0], 'RPM > RPM_MAX');
  setting(m, 'RPM_MAX', 65535);
  setting(m, 'RPM_MIN', 65535);
  t = run(m, t, 100);
  assert.deepEqual(WARNS.map((k) => m.get(k)), [0, 0, 0, 1], 'RPM < RPM_MIN');
  // 정지 중에는 설정과 상관없이 경고 없음
  m.panelCommand('stop', t);
  run(m, t, 100);
  assert.deepEqual(WARNS.map((k) => m.get(k)), [0, 0, 0, 0]);
});

test('settings written from outside are never overwritten by the model', () => {
  for (const tag of ['R1', 'R61', 'H74']) {
    const m = mk(tag, { localAuto: true, localRunS: [2, 2], localStopS: [1, 1], anomalyPerHour: 3600, anomalyS: [1, 3], dmpErrPerHour: 600, dmpErrS: [1, 2] });
    const want = { CURRENT_MAX: 61.2, CURRENT_MIN: 6.1, RPM_MAX: 1500, RPM_MIN: 1234, DELAY_TIME: 123 };
    for (const key of m.device.profile === 'former' ? ['CAN_A_SET_QTY', 'CAN_B_SET_QTY'] : ['CAN_SET_QTY']) want[key] = 70000;
    for (const [k, v] of Object.entries(want)) setting(m, k, v);
    const raw = Object.fromEntries(Object.keys(want).map((k) => [k, m.get(k)]));
    assert.equal(raw.CURRENT_MAX, 6120);
    assert.equal(raw.CURRENT_MIN, 610);
    let t = T0;
    for (let i = 0; i < 20; i++) {
      m.panelCommand(i % 2 ? 'stop' : 'on', t, 300);
      t = run(m, t, 3000);
    }
    assert.ok(m.stats.starts >= 5 && m.stats.stops >= 5, `${tag} exercised: ${JSON.stringify(m.stats)}`);
    for (const [k, v] of Object.entries(raw)) assert.equal(m.get(k), v, `${tag} ${k}`);
  }
});

test('GOOD_QTY (D10~11, 2WORD) grows with each can, crosses the word boundary, is PLC-owned', () => {
  const m = mk('R1', { fillDoneStop: false });
  m.good = 0xffff - 2;
  m.p.cansPerMin = 600;
  m.panelCommand('on', T0);
  let t = run(m, T0, 100);
  const g0 = m.get('GOOD_QTY');
  const c0 = m.get('CAN_CUR_QTY');
  t = run(m, t, 10000);
  const made = m.get('CAN_CUR_QTY') - c0;
  assert.ok(made > 20, `cans made ${made}`);
  assert.equal(m.get('GOOD_QTY') - g0, made, 'one good piece per can');
  assert.ok(m.get('GOOD_QTY') > 0xffff);
  assert.equal(m.mem[11], 1, 'high word');
  assert.equal(m.mem[10] + m.mem[11] * 65536, m.get('GOOD_QTY'));
  m.panelCommand('stop', t);
  t = run(m, t, 5000);
  const g1 = m.get('GOOD_QTY');
  t = run(m, t, 5000);
  assert.equal(m.get('GOOD_QTY'), g1, 'no growth while stopped');
  m.writeRegister(10, 0);
  m.writeRegister(11, 0);
  run(m, t, 100);
  assert.equal(m.get('GOOD_QTY'), g1, 'restored next scan');
});

test('GOOD_QTY on a former counts both lines', () => {
  const m = mk('H74', { fillDoneStop: false });
  m.p.cansPerMin = 600;
  m.start(T0, 'local');
  const g0 = m.get('GOOD_QTY');
  const a0 = m.get('CAN_A_CUR_QTY');
  const b0 = m.get('CAN_B_CUR_QTY');
  run(m, T0, 10000);
  const made = m.get('CAN_A_CUR_QTY') - a0 + (m.get('CAN_B_CUR_QTY') - b0);
  assert.ok(m.get('CAN_A_CUR_QTY') > a0 && m.get('CAN_B_CUR_QTY') > b0);
  assert.equal(m.get('GOOD_QTY') - g0, made);
});

test('DELAY_TIME is stored only', () => {
  const m = mk();
  const req = setting(m, 'DELAY_TIME', 123);
  assert.deepEqual(req, { fc: 6, addr: 3050, values: [123] });
  m.panelCommand('on', T0);
  run(m, T0, 3000);
  assert.equal(m.get('DELAY_TIME'), 123);
  assert.equal(m.running, true, 'no effect on the run sequence');
});

test('DMP_ERR only on profiles that have it; it blocks a remote start', () => {
  const s = mk('R1', { dmpErrPerHour: 1e9, dmpErrS: [2, 2] });
  const n = mk('R61', { dmpErrPerHour: 1e9, dmpErrS: [2, 2] });
  for (const m of [s, n]) {
    m.panelCommand('on', T0);
    run(m, T0, 300);
  }
  assert.equal(s.get('DMP_ERR'), 1);
  assert.equal(s.running, false);
  assert.equal(n.has('DMP_ERR'), false);
  assert.equal(n.running, true, 'no-dmp device never trips');
  assert.equal(n.mem[3040], 0, 'D3040 untouched on no-dmp');
});

test('fill-done: CAN_CUR_QTY (D3030) >= CAN_SET_QTY (D3032) → done (D3035) + stop, session kept; next REMOTE ON starts a new batch', () => {
  const m = mk();
  assert.deepEqual([m.fields.CAN_CUR_QTY.addr, m.fields.CAN_SET_QTY.addr, m.fields.CAN_FILL_DONE.addr], [3030, 3032, 3035]);
  assert.deepEqual(setting(m, 'CAN_SET_QTY', 3), { fc: 16, addr: 3032, values: [3, 0] });
  m.set('CAN_CUR_QTY', 0);
  m.panelCommand('on', T0, 200);
  let t = T0;
  for (let i = 0; i < 3000 && m.get('CAN_FILL_DONE') === 0; i++) t = run(m, t, 100);
  assert.equal(m.get('CAN_FILL_DONE'), 1);
  assert.equal(m.mem[3035], 1);
  assert.equal(m.mem[3030], 3);
  assert.equal(m.running, false);
  assert.equal(m.lastStopReason, 'fill-done');
  assert.ok(m.session, 'session kept');
  assert.equal(m.get('CAN_SET_QTY'), 3, 'setting untouched');
  // 설정수량을 올리면 완료신호가 내려간다(재기동 없이도)
  setting(m, 'CAN_SET_QTY', 10);
  t = run(m, t, 100);
  assert.equal(m.get('CAN_FILL_DONE'), 0);
  setting(m, 'CAN_SET_QTY', 3);
  m.panelCommand('on', t);
  run(m, t, 200);
  assert.equal(m.running, true);
  assert.ok(m.get('CAN_CUR_QTY') <= 1, 'new batch');
});

test('former: A and B lines both fill; any full line stops; restart resets only full lines', () => {
  const m = mk('H74'); // 포머는 원격 RUN 없음 → 로컬 기동으로 시험
  assert.equal(m.lines.length, 2);
  assert.deepEqual(
    ['CAN_A_CUR_QTY', 'CAN_A_SET_QTY', 'CAN_A_FILL_DONE', 'CAN_B_CUR_QTY', 'CAN_B_SET_QTY', 'CAN_B_FILL_DONE'].map((k) => m.fields[k].addr),
    [3030, 3032, 3035, 3060, 3062, 3065],
  );
  setting(m, 'CAN_A_SET_QTY', 3);
  m.set('CAN_A_CUR_QTY', 0);
  setting(m, 'CAN_B_SET_QTY', 1000);
  m.set('CAN_B_CUR_QTY', 0);
  m.start(T0, 'local');
  let t = T0;
  for (let i = 0; i < 3000 && m.get('CAN_A_FILL_DONE') === 0; i++) t = run(m, t, 100);
  assert.equal(m.get('CAN_A_FILL_DONE'), 1);
  assert.equal(m.running, false);
  assert.ok(m.get('CAN_B_CUR_QTY') > 0, 'B filled too');
  const b = m.get('CAN_B_CUR_QTY');
  m.start(t, 'local');
  run(m, t, 200);
  assert.ok(m.get('CAN_A_CUR_QTY') <= 1, 'A restarted');
  assert.ok(m.get('CAN_B_CUR_QTY') >= b, 'B kept');
  assert.equal(m.mem[3060] + m.mem[3061] * 65536, m.get('CAN_B_CUR_QTY'), 'B current at D3060~3061');
  assert.equal(m.mem[3062] + m.mem[3063] * 65536, 1000, 'B setting at D3062~3063');
});

test('DWORD word order LH (default) and HL', () => {
  const lh = mk();
  assert.deepEqual(setting(lh, 'CAN_SET_QTY', 70000).values, [70000 & 0xffff, 1]);
  assert.deepEqual([lh.mem[3032], lh.mem[3033]], [70000 & 0xffff, 1]);
  assert.equal(lh.get('CAN_SET_QTY'), 70000);
  const hl = mk('R1', { wordOrder: 'HL' });
  setting(hl, 'CAN_SET_QTY', 70000);
  assert.deepEqual([hl.mem[3032], hl.mem[3033]], [1, 70000 & 0xffff]);
  assert.equal(hl.get('CAN_SET_QTY'), 70000);
  hl.good = 70000;
  hl.tick(T0 + 100);
  assert.deepEqual([hl.mem[10], hl.mem[11]], [1, 70000 & 0xffff], 'GOOD_QTY follows the word order too');
});

test('CMD_AUTO_RESET: the PLC clears the signal bits on the next scan', () => {
  const m = mk('R1', { cmdAutoReset: true });
  m.panelCommand('on', T0);
  let t = run(m, T0, 300);
  assert.equal(m.running, true);
  assert.equal(m.get('REMOTE_ON'), 0);
  m.panelCommand('stop', t);
  t = run(m, t, 200);
  assert.equal(m.running, false);
  assert.equal(m.get('REMOTE_STOP'), 0);
  W(m, 'REMOTE_ON', 1); // 자동 리셋 뒤 1 쓰기는 새 엣지
  run(m, t, 300);
  assert.equal(m.running, true);
});

test('snapshot exposes raw PLC values per field', () => {
  const m = mk();
  setting(m, 'CURRENT_MAX', 61.2);
  const s = m.snapshot();
  assert.equal(s.regs.CURRENT_MAX, 6120);
  assert.equal(s.regs.GOOD_QTY, s.goodQty);
  assert.deepEqual(Object.keys(s.regs).sort(), Object.keys(m.fields).sort());
});
