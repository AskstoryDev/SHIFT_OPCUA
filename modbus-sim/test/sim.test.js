// 시뮬레이터 서버 테스트(포트 모드, 실제 TCP). node --test test/sim.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const ModbusRTU = require('modbus-serial');
const { createSimulator } = require('../src/sim');
const { loadAll } = require('../../config/map');

const BASE = 35000 + (process.pid % 400) * 8;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { registry: full, profiles } = loadAll();

function setup(tags, over = {}) {
  const devices = tags.map((t, i) => ({ ...full.devices.find((d) => d.tag === t), simPort: BASE + i }));
  const cfg = {
    bindMode: 'port', bindHost: '127.0.0.1', unitId: 255, tickMs: 20, idleTimeoutMs: 60000, logEveryS: 0, statusPort: 0, count: 0, deviceFilter: '',
    model: { wordOrder: 'LH', localAuto: false, dmpErrPerHour: 0, anomalyPerHour: 0, warnMaskS: 5, seed: 't', fillDoneStop: true, cmdAutoReset: false, localRunS: [60, 60], localStopS: [60, 60], initialRunningRatio: 0, dmpErrS: [30, 30], anomalyS: [20, 20] },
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
const req = (port, method, path) =>
  new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path, method }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(b) }));
    });
    r.on('error', reject);
    r.end();
  });

test('independent devices, block read sizes per profile, exceptions', async () => {
  const sim = setup(['R1', 'H74']);
  await sim.start();
  try {
    const c1 = await client(BASE);
    const c2 = await client(BASE + 1);
    assert.equal((await c1.readHoldingRegisters(3000, 51)).data.length, 51);
    assert.equal((await c2.readHoldingRegisters(3000, 66)).data.length, 66);
    // REMOTE ON(D3001) → 원격 세션 시작·운전 (REMOTE_CONTROL_ON 은 PLC 가 1 로 표시)
    assert.equal((await c1.readHoldingRegisters(3000, 1)).data[0], 1, 'remote allowed');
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
    // 블록 읽기(51워드)·쓰기 모두 '응답 없음'(타임아웃)이어야 한다 — 예외 응답이 오면 안 됨
    await assert.rejects(c.readHoldingRegisters(3000, 51), (e) => /timed out/i.test(e.message));
    await assert.rejects(c.readHoldingRegisters(3000, 1), (e) => /timed out/i.test(e.message));
    await assert.rejects(c.writeRegister(3001, 1), (e) => /timed out/i.test(e.message));
    await close(c);
    await req(sp, 'POST', '/fault?tag=R1&mode=ok');
    const c2 = await client(BASE);
    assert.equal((await c2.readHoldingRegisters(3000, 1)).data.length, 1);
    await close(c2);
    assert.equal((await req(sp, 'POST', '/fault?tag=NOPE&mode=down')).status, 400);
    // 현장 선택 스위치: 원격 불가로 바꾸면 REMOTE_CONTROL_ON=0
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
