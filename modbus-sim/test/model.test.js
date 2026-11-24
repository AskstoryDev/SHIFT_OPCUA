// 설비 모델 단위 테스트(네트워크 없음, 가상 시계). node --test test/model.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EquipmentModel } = require('../src/model');
const { loadAll } = require('../../config/map');

const { registry, profiles } = loadAll();
const dev = (tag) => registry.devices.find((d) => d.tag === tag);
const T0 = 1_000_000;
const QUIET = { localAuto: false, dmpErrPerHour: 0, anomalyPerHour: 0 };
const mk = (tag = 'R1', opts = {}) => new EquipmentModel({ device: dev(tag), profiles, options: { ...QUIET, ...opts }, now: T0 });
function run(m, from, ms, step = 100) {
  for (let t = from; t < from + ms; t += step) m.tick(t + step);
  return from + ms;
}
const W = (m, key, v) => m.writeRegister(m.fields[key].addr, v);

test('registry: 124 devices, profiles and scopes', () => {
  assert.equal(registry.devices.length, 124);
  const by = (k) => {
    const o = {};
    for (const d of registry.devices) o[d[k]] = (o[d[k]] || 0) + 1;
    return o;
  };
  assert.deepEqual(by('profile'), { standard: 115, 'no-dmp': 5, former: 4 });
  assert.deepEqual(by('scope'), { 'A-existing': 44, 'A-new': 27, B: 53 });
  assert.equal(registry.devices.filter((d) => d.writable).length, 44);
});

test('initial state: remote allowed, stopped, lamps show the PLC state, sane limits', () => {
  const m = mk();
  assert.equal(m.running, false);
  assert.equal(m.get('REMOTE_CONTROL_ON'), 1, 'PLC shows remote allowed');
  assert.equal(m.get('LOCAL_RUN_LAMP'), 0);
  assert.equal(m.get('LOCAL_STOP_LAMP'), 1);
  assert.ok(m.get('CURRENT_MAX') > m.get('CURRENT_MIN'));
  assert.ok(m.get('RPM_MAX') > m.get('RPM_MIN'));
  assert.equal(m.get('REMOTE_ON_DELAY'), 0);
});

test('REMOTE ON starts a remote session and runs at once; elapsed time counts in 0.1 s; REMOTE STOP ends it', () => {
  const m = mk();
  let t = run(m, T0, 100);
  W(m, 'REMOTE_ON', 1);
  t = run(m, t, 100);
  assert.equal(m.running, true, 'runs right away via RUN interface');
  assert.ok(m.session);
  t = run(m, t, 2500);
  const el = m.get('REMOTE_ON_DELAY');
  assert.ok(el >= 24 && el <= 26, `elapsed ~25 (2.5 s), got ${el}`);
  W(m, 'REMOTE_STOP', 1);
  t = run(m, t, 100);
  assert.equal(m.running, false);
  assert.equal(m.lastStopReason, 'remote-stop');
  assert.equal(m.session, null);
  const frozen = m.get('REMOTE_ON_DELAY');
  t = run(m, t, 1000);
  assert.equal(m.get('REMOTE_ON_DELAY'), frozen, 'elapsed frozen after the session ends');
  W(m, 'REMOTE_STOP', 0);
  W(m, 'REMOTE_ON', 0);
  W(m, 'REMOTE_ON', 1);
  t = run(m, t, 300);
  assert.equal(m.running, true);
  assert.ok(m.get('REMOTE_ON_DELAY') <= 3, 'new session restarts elapsed from 0');
});

test('pulses shorter than a scan are latched (ON and STOP)', () => {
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

test('REMOTE STOP held blocks REMOTE ON', () => {
  const m = mk();
  W(m, 'REMOTE_STOP', 1);
  W(m, 'REMOTE_ON', 1);
  run(m, T0, 500);
  assert.equal(m.running, false);
});

test('remote not allowed (REMOTE_CONTROL_ON=0 by PLC): commands ignored; switching to local ends the session', () => {
  const m = mk();
  m.setRemoteAllowed(false, T0);
  W(m, 'REMOTE_ON', 1);
  let t = run(m, T0, 500);
  assert.equal(m.running, false, 'REMOTE ON ignored');
  assert.equal(m.get('REMOTE_CONTROL_ON'), 0);
  m.setRemoteAllowed(true, t);
  W(m, 'REMOTE_ON', 0);
  W(m, 'REMOTE_ON', 1);
  t = run(m, t, 300);
  assert.ok(m.session && m.running);
  m.setRemoteAllowed(false, t);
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
  W(m, 'REMOTE_ON', 1);
  let t = run(m, T0, 300);
  assert.deepEqual([m.get('LOCAL_RUN_LAMP'), m.get('LOCAL_STOP_LAMP')], [1, 0]);
  W(m, 'LOCAL_RUN_LAMP', 0);
  t = run(m, t, 100);
  assert.equal(m.get('LOCAL_RUN_LAMP'), 1, 'restored next scan');
  W(m, 'REMOTE_STOP', 1);
  run(m, t, 300);
  assert.deepEqual([m.get('LOCAL_RUN_LAMP'), m.get('LOCAL_STOP_LAMP')], [0, 1]);
});

test('remoteRun=false equipment ignores REMOTE ON but still stops on REMOTE STOP', () => {
  assert.equal(dev('H1').remoteRun, false);
  const m = mk('H1', { localAuto: true, initialRunningRatio: 1 });
  assert.equal(m.running, true);
  W(m, 'REMOTE_STOP', 1);
  let t = run(m, T0, 200);
  assert.equal(m.running, false, 'remote STOP works');
  W(m, 'REMOTE_STOP', 0);
  W(m, 'REMOTE_ON', 1);
  run(m, t, 500);
  assert.equal(m.running, false, 'remote ON ignored');
  assert.equal(m.session, null);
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
  W(m, 'REMOTE_ON', 0);
  W(m, 'REMOTE_ON', 1);
  t = run(m, t, 200);
  assert.ok(m.session && m.running);
  run(m, t, 5000);
  assert.equal(m.running, true, 'local auto does not stop a remote session');
});

test('no false warnings: every device over 10 min of running at default thresholds', () => {
  for (const d of registry.devices) {
    const m = mk(d.tag, { fillDoneStop: false });
    m.start(T0, 'test');
    let t = T0;
    for (let i = 0; i < 6000; i++) {
      t = run(m, t, 100);
      for (const k of ['CURRENT_MAX_WARN', 'CURRENT_MIN_WARN', 'RPM_MAX_WARN', 'RPM_MIN_WARN']) {
        if (m.get(k)) assert.fail(`${d.tag} ${k} at ${(t - T0) / 1000}s`);
      }
    }
  }
});

test('anomaly raises the matching warning', () => {
  const m = mk('R1', { anomalyPerHour: 1e9, anomalyS: [60, 60], fillDoneStop: false });
  W(m, 'REMOTE_ON', 1);
  run(m, T0, 12000);
  const want = { overcurrent: 'CURRENT_MAX_WARN', undercurrent: 'CURRENT_MIN_WARN', overspeed: 'RPM_MAX_WARN', underspeed: 'RPM_MIN_WARN' }[m.anomaly.kind];
  assert.equal(m.get(want), 1, `${m.anomaly.kind} → ${want}`);
});

test('DMP_ERR only on profiles that have it; it blocks a remote start', () => {
  const s = mk('R1', { dmpErrPerHour: 1e9, dmpErrS: [2, 2] });
  const n = mk('R61', { dmpErrPerHour: 1e9, dmpErrS: [2, 2] });
  for (const m of [s, n]) {
    W(m, 'REMOTE_ON', 1);
    run(m, T0, 300);
  }
  assert.equal(s.get('DMP_ERR'), 1);
  assert.equal(s.running, false);
  assert.equal(n.has('DMP_ERR'), false);
  assert.equal(n.running, true, 'no-dmp device never trips');
  assert.equal(n.mem[3040], 0, 'D3040 untouched on no-dmp');
});

test('fill-done stops the equipment but keeps the remote session; next REMOTE ON starts a new batch', () => {
  const m = mk();
  m.set('CAN_SET_QTY', 3);
  m.set('CAN_CUR_QTY', 0);
  W(m, 'REMOTE_ON', 1);
  let t = T0;
  for (let i = 0; i < 3000 && m.get('CAN_FILL_DONE') === 0; i++) t = run(m, t, 100);
  assert.equal(m.get('CAN_FILL_DONE'), 1);
  assert.equal(m.running, false);
  assert.equal(m.lastStopReason, 'fill-done');
  W(m, 'REMOTE_ON', 0);
  W(m, 'REMOTE_ON', 1);
  run(m, t, 200);
  assert.equal(m.running, true);
  assert.ok(m.get('CAN_CUR_QTY') <= 1, 'new batch');
});

test('former: A and B lines both fill; any full line stops; restart resets only full lines', () => {
  const m = mk('H74'); // 포머는 원격 RUN 없음 → 로컬 기동으로 시험
  assert.equal(m.lines.length, 2);
  m.set('CAN_A_SET_QTY', 3);
  m.set('CAN_A_CUR_QTY', 0);
  m.set('CAN_B_SET_QTY', 1000);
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
  assert.equal(m.mem[3062] + m.mem[3063] * 65536, m.get('CAN_B_CUR_QTY'), 'B current at D3062~3063');
});

test('DWORD word order LH (default) and HL', () => {
  const lh = mk();
  lh.set('CAN_SET_QTY', 70000);
  assert.deepEqual([lh.mem[3030], lh.mem[3031]], [70000 & 0xffff, 1]);
  const hl = mk('R1', { wordOrder: 'HL' });
  hl.set('CAN_SET_QTY', 70000);
  assert.deepEqual([hl.mem[3030], hl.mem[3031]], [1, 70000 & 0xffff]);
  assert.equal(hl.get('CAN_SET_QTY'), 70000);
});

test('CMD_AUTO_RESET clears command bits', () => {
  const m = mk('R1', { cmdAutoReset: true });
  W(m, 'REMOTE_ON', 1);
  let t = run(m, T0, 300);
  assert.equal(m.running, true);
  assert.equal(m.get('REMOTE_ON'), 0);
  W(m, 'REMOTE_STOP', 1);
  t = run(m, t, 200);
  assert.equal(m.running, false);
  assert.equal(m.get('REMOTE_STOP'), 0);
  W(m, 'REMOTE_ON', 1); // a plain write of 1 is a new edge after auto-reset
  run(m, t, 300);
  assert.equal(m.running, true);
});
