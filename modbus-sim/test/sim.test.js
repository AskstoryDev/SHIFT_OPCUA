// 시뮬레이터 서버 테스트(포트 모드, 실제 TCP). node --test test/sim.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const ModbusRTU = require('modbus-serial');
const { createSimulator, monoNow } = require('../src/sim');
const { loadAll, fieldsOf, blocksOf, decodeBlocks, encodeWrite } = require('../../config/map');

const BASE = 35000 + (process.pid % 400) * 8;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { registry: full, profiles } = loadAll();

function setup(tags, over = {}, modelOver = {}) {
  const devices = tags.map((t, i) => ({ ...full.devices.find((d) => d.tag === t), simPort: BASE + i }));
  const cfg = {
    bindMode: 'port', bindHost: '127.0.0.1', unitId: 255, tickMs: 20, idleTimeoutMs: 60000, logEveryS: 0, statusPort: 0, count: 0, deviceFilter: '',
    model: { wordOrder: 'LH', localAuto: false, dmpErrPerHour: 0, anomalyPerHour: 0, warnMaskS: 5, seed: 't', fillDoneStop: true, cmdAutoReset: false, localRunS: [60, 60], localStopS: [60, 60], initialRunningRatio: 0, dmpErrS: [30, 30], anomalyS: [20, 20], ...modelOver },
    ...over,
  };
  return createSimulator(cfg, { registry: { ...full, devices }, profiles, log: () => {} });
}
async function client(port, timeout = 800) {
  const c = new ModbusRTU();
  await c.connectTCP('127.0.0.1', { port, timeout });
  c.setID(1);
  c.setTimeout(timeout);
  return c;
}
const close = (c) => new Promise((r) => c.close(() => r()));
// agent:false — 테스트마다 같은 포트에 새 서버를 띄우므로 keep-alive 소켓을 재사용하지 않는다
const req = (port, method, path) =>
  new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path, method, agent: false }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(b) }));
    });
    r.on('error', reject);
    r.end();
  });
// 설비 1대의 두 블록(HR 0~11, 3000~)을 읽어 원시값으로 디코딩 — Node-RED 와 같은 경로
async function readAll(c, tag) {
  const d = full.devices.find((x) => x.tag === tag);
  const blocks = [];
  for (const b of blocksOf(d, profiles)) blocks.push({ addr: b.addr, data: (await c.readHoldingRegisters(b.addr, b.len)).data });
  return decodeBlocks(fieldsOf(d, profiles), blocks, profiles.wordOrder);
}
async function writeSetting(c, tag, key, eng) {
  const d = full.devices.find((x) => x.tag === tag);
  const f = fieldsOf(d, profiles).find((x) => x.key === key);
  const w = encodeWrite(f, eng, { wordOrder: profiles.wordOrder });
  if (w.fc === 6) await c.writeRegister(w.addr, w.values[0]);
  else await c.writeRegisters(w.addr, w.values);
  return w;
}

test('independent devices, two read blocks per profile (HR 0..11 + 3000..), exceptions', async () => {
  const sim = setup(['R1', 'H74']);
  await sim.start();
  try {
    const c1 = await client(BASE);
    const c2 = await client(BASE + 1);
    for (const [c, len] of [[c1, 51], [c2, 66]]) {
      const lo = (await c.readHoldingRegisters(0, 12)).data;
      assert.equal(lo.length, 12);
      assert.deepEqual(lo.slice(0, 10), new Array(10).fill(0), 'D0~D9 = 0');
      assert.equal((await c.readHoldingRegisters(3000, len)).data.length, len);
    }
    const v = await readAll(c1, 'R1');
    assert.equal(v.GOOD_QTY, sim.devices[0].model.get('GOOD_QTY'), 'GOOD_QTY from HR 10~11');
    assert.equal(Object.keys(v).length, fieldsOf(sim.devices[0].reg, profiles).length);
    assert.equal(v.REMOTE_CONTROL_ON, 1, 'remote allowed');
    // 쓰기 정책은 Node-RED 몫 — 프로토콜 수준에서는 D3001 쓰기도 신호로 받는다
    await c1.writeRegister(3001, 1);
    await sleep(300);
    assert.equal(sim.devices[0].model.running, true, 'R1 runs');
    assert.equal(sim.devices[1].model.running, false, 'H74 untouched');
    await assert.rejects(c1.readHoldingRegisters(65535, 2), (e) => e.modbusCode === 2);
    await assert.rejects(c1.readCoils(0, 1), (e) => e.modbusCode === 1);
    await Promise.all([close(c1), close(c2)]);
  } finally {
    await sim.close();
  }
});

test('GOOD_QTY grows over Modbus while running and stays put while stopped', async () => {
  const sim = setup(['R1']);
  await sim.start();
  try {
    const m = sim.devices[0].model;
    m.p.cansPerMin = 1200;
    const c = await client(BASE);
    await writeSetting(c, 'R1', 'CAN_SET_QTY', 100000);
    m.panelCommand('on', monoNow());
    const g0 = (await readAll(c, 'R1')).GOOD_QTY;
    await sleep(1500);
    const v = await readAll(c, 'R1');
    assert.ok(v.GOOD_QTY > g0, `GOOD_QTY ${g0} → ${v.GOOD_QTY}`);
    assert.equal(v.LOCAL_RUN_LAMP, 1);
    m.panelCommand('stop', monoNow());
    await sleep(200);
    const g1 = (await readAll(c, 'R1')).GOOD_QTY;
    await sleep(500);
    assert.equal((await readAll(c, 'R1')).GOOD_QTY, g1);
    await close(c);
  } finally {
    await sim.close();
  }
});

test('settings written with FC06/FC16 stay as written; HTTP shows the raw values', async () => {
  const sp = BASE + 7;
  const sim = setup(['R1'], { statusPort: sp });
  await sim.start();
  try {
    const c = await client(BASE);
    assert.deepEqual(await writeSetting(c, 'R1', 'CURRENT_MAX', 61.2), { fc: 6, addr: 3011, values: [6120] });
    await writeSetting(c, 'R1', 'CURRENT_MIN', '6.10');
    await writeSetting(c, 'R1', 'RPM_MAX', 1500);
    await writeSetting(c, 'R1', 'RPM_MIN', 1234);
    assert.deepEqual(await writeSetting(c, 'R1', 'CAN_SET_QTY', 70000), { fc: 16, addr: 3032, values: [4464, 1] });
    await writeSetting(c, 'R1', 'DELAY_TIME', 123);
    assert.equal((await req(sp, 'POST', '/panel?tag=R1&cmd=on')).status, 200);
    await sleep(500);
    const v = await readAll(c, 'R1');
    const want = { CURRENT_MAX: 6120, CURRENT_MIN: 610, RPM_MAX: 1500, RPM_MIN: 1234, CAN_SET_QTY: 70000, DELAY_TIME: 123 };
    for (const [k, raw] of Object.entries(want)) assert.equal(v[k], raw, k);
    assert.equal(v.LOCAL_RUN_LAMP, 1);
    const regs = (await req(sp, 'GET', '/devices/R1')).body.regs;
    for (const [k, raw] of Object.entries(want)) assert.equal(regs[k], raw, `HTTP regs.${k}`);
    await close(c);
  } finally {
    await sim.close();
  }
});

test('HTTP /panel cmd=on|stop drives REMOTE ON/STOP (PLC side); ms pulses; bad requests → 400', async () => {
  const sp = BASE + 7;
  const sim = setup(['R1', 'H1'], { statusPort: sp });
  await sim.start();
  try {
    const c = await client(BASE);
    const on = await req(sp, 'POST', '/panel?tag=R1&cmd=on');
    assert.equal(on.status, 200);
    assert.deepEqual([on.body.REMOTE_ON, on.body.REMOTE_STOP, on.body.remoteRun, on.body.holdMs], [1, 0, true, 2000], 'default 2 s pulse');
    await sleep(200);
    let v = await readAll(c, 'R1');
    assert.deepEqual([v.REMOTE_ON, v.REMOTE_STOP, v.LOCAL_RUN_LAMP], [1, 0, 1], 'ON high, running');
    assert.equal(sim.devices[0].model.running, true);
    // ms=0: 다음 명령까지 유지
    await req(sp, 'POST', '/panel?tag=R1&cmd=stop&ms=0');
    await sleep(200);
    v = await readAll(c, 'R1');
    assert.deepEqual([v.REMOTE_ON, v.REMOTE_STOP, v.LOCAL_STOP_LAMP], [0, 1, 1], 'STOP high, stopped');
    assert.equal(sim.devices[0].model.lastStopReason, 'remote-stop');
    // ms 펄스: 비트가 내려가도 운전은 계속
    await req(sp, 'POST', '/panel?tag=R1&cmd=on&ms=300');
    await sleep(100);
    assert.equal((await readAll(c, 'R1')).REMOTE_ON, 1);
    await sleep(500);
    v = await readAll(c, 'R1');
    assert.deepEqual([v.REMOTE_ON, v.REMOTE_STOP, v.LOCAL_RUN_LAMP], [0, 0, 1]);
    // 기본 펄스(2초) 끝 → STOP 비트가 내려가도 정지 상태 유지
    await req(sp, 'POST', '/panel?tag=R1&cmd=stop');
    await sleep(1500);
    assert.equal((await readAll(c, 'R1')).REMOTE_STOP, 1, 'still high at 1.5 s');
    await sleep(800);
    v = await readAll(c, 'R1');
    assert.deepEqual([v.REMOTE_ON, v.REMOTE_STOP, v.LOCAL_STOP_LAMP], [0, 0, 1], 'dropped after 2 s, still stopped');
    // 원격 RUN 이 없는 설비는 ON 을 무시
    const h = await req(sp, 'POST', '/panel?tag=H1&cmd=on');
    assert.equal(h.body.remoteRun, false);
    await sleep(200);
    assert.equal(sim.devices[1].model.running, false);
    for (const q of ['tag=R1&cmd=run', 'cmd=on', 'tag=NOPE&cmd=on', 'tag=R1&cmd=on&remote=1', 'tag=R1&cmd=on&ms=abc', 'tag=R1&remote=1&ms=10', 'tag=R1']) {
      assert.equal((await req(sp, 'POST', `/panel?${q}`)).status, 400, q);
    }
    await close(c);
  } finally {
    await sim.close();
  }
});

test('HTTP /panel with CMD_AUTO_RESET: the bit is cleared on the next scan, the sequence still runs', async () => {
  const sp = BASE + 7;
  const sim = setup(['R1'], { statusPort: sp }, { cmdAutoReset: true });
  await sim.start();
  try {
    const c = await client(BASE);
    await req(sp, 'POST', '/panel?tag=R1&cmd=on');
    await sleep(200);
    let v = await readAll(c, 'R1');
    assert.deepEqual([v.REMOTE_ON, v.LOCAL_RUN_LAMP], [0, 1]);
    await req(sp, 'POST', '/panel?tag=R1&cmd=stop');
    await sleep(200);
    v = await readAll(c, 'R1');
    assert.deepEqual([v.REMOTE_STOP, v.LOCAL_STOP_LAMP], [0, 1]);
    await close(c);
  } finally {
    await sim.close();
  }
});

test('fault injection over HTTP: down → refused, hung → timeout, ok → back', async () => {
  const sp = BASE + 7;
  const sim = setup(['R1'], { statusPort: sp });
  await sim.start();
  try {
    assert.equal((await req(sp, 'GET', '/healthz')).body.devices, 1);
    assert.equal((await req(sp, 'POST', '/fault?tag=R1&mode=down')).status, 200);
    await assert.rejects(client(BASE));
    await req(sp, 'POST', '/fault?tag=R1&mode=hung');
    const c = await client(BASE, 300);
    // 블록 읽기(12·51워드)·쓰기 모두 '응답 없음'(타임아웃)이어야 한다 — 예외 응답이 오면 안 됨
    await assert.rejects(c.readHoldingRegisters(0, 12), (e) => /timed out/i.test(e.message));
    await assert.rejects(c.readHoldingRegisters(3000, 51), (e) => /timed out/i.test(e.message));
    await assert.rejects(c.writeRegister(3011, 6120), (e) => /timed out/i.test(e.message));
    await close(c);
    await req(sp, 'POST', '/fault?tag=R1&mode=ok');
    const c2 = await client(BASE);
    assert.equal((await c2.readHoldingRegisters(3000, 1)).data.length, 1);
    await close(c2);
    assert.equal((await req(sp, 'POST', '/fault?tag=NOPE&mode=down')).status, 400);
    // 로컬/원격 선택 스위치: 원격 불가로 바꾸면 REMOTE_CONTROL_ON=0
    assert.equal((await req(sp, 'POST', '/panel?tag=R1&remote=0')).body.remoteAllowed, false);
    await sleep(100);
    const c3 = await client(BASE);
    assert.equal((await c3.readHoldingRegisters(3000, 1)).data[0], 0);
    await close(c3);
    await req(sp, 'POST', '/panel?tag=R1&remote=1');
    assert.equal((await req(sp, 'GET', '/devices/R1')).body.tag, 'R1');
  } finally {
    await sim.close();
  }
});
