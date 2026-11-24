// 런타임 단위 테스트: Modbus-Read 결과 수집 → 품질, OPC UA/HTTP 쓰기 → Flex-Write 요청 생성 → 결과 대기.
'use strict';
process.env.DEVICE_FILTER = '^(R1|R61|H74|H1|H44)$';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../lib/runtime');

const zeros = (n) => new Array(n).fill(0);
const block = (n, set = {}) => {
  const b = zeros(n);
  for (const [addr, v] of Object.entries(set)) b[Number(addr) - 3000] = v;
  return b;
};

test('ingest → GOOD values, error → BAD, staleness → UNCERTAIN → BAD', () => {
  S.start({ log: () => {}, options: { pollMs: 1000, staleFactor: 3 } });
  assert.equal(S.summary().devices, 5);
  assert.equal(S.getDevice('R1').quality(), 'BAD', 'no data yet');
  S.ingest('R1|0', block(51, { 3041: 1, 3020: 1500, 3030: 70000 & 0xffff, 3031: 1 }));
  const d = S.getDevice('R1');
  assert.equal(d.quality(), 'GOOD');
  assert.equal(d.values.LOCAL_RUN_LAMP, 1);
  assert.equal(d.values.RPM, 1500);
  assert.equal(d.values.CAN_SET_QTY, 70000);
  const t = d.lastGood;
  assert.equal(d.quality(t + 3500), 'UNCERTAIN');
  assert.equal(d.quality(t + 12500), 'BAD');
  S.ingest('R1|0', '', new Error('Timed out'));
  assert.equal(d.quality(), 'BAD');
  assert.equal(d.lastError, 'Timed out');
  S.ingest('R1|0', zeros(10)); // 길이 불일치
  assert.equal(d.quality(), 'BAD');
  S.ingest('H74|0', block(66, { 3060: 5, 3062: 7 }));
  assert.equal(S.getDevice('H74').values.CAN_B_SET_QTY, 5);
  assert.equal(S.getDevice('H74').values.CAN_B_CUR_QTY, 7);
  S.ingest('NOPE|0', zeros(51)); // 무시
});

test('writes: validation, offline, FC06 bit payload, completion, errors and timeout', async () => {
  S.start({ log: () => {}, options: { pollMs: 1000, writeTimeoutMs: 300 } });
  const sent = [];
  S.setWriteSink((req) => sent.push(req));
  await assert.rejects(S.write('R1', 'REMOTE_ON', 1), (e) => e.code === 'offline');
  S.ingest('R1|0', block(51, { 3000: 1, 3001: 0x0100 })); // 원격 가능 + 같은 워드의 다른 비트가 켜져 있다고 가정
  await assert.rejects(S.write('R1', 'RPM', 1), (e) => e.code === 'read-only');
  await assert.rejects(S.write('R1', 'REMOTE_ON', 2), (e) => e.code === 'bad-value');
  await assert.rejects(S.write('R61', 'DMP_ERR', 1), (e) => e.code === 'unknown-field');
  await assert.rejects(S.write('ZZ', 'REMOTE_ON', 1), (e) => e.code === 'unknown-device');

  const p1 = S.write('R1', 'REMOTE_ON', 1);
  assert.deepEqual(sent[0].payload, { fc: 6, unitid: 1, address: 3001, quantity: 1, value: 0x0101 }, 'bit0 set, bit8 kept');
  assert.match(sent[0].topic, /^w:\d+$/);
  assert.equal(S.writeDone(sent[0].topic), true);
  await p1;
  assert.equal(S.getDevice('R1').values.REMOTE_ON, 1, 'cache updated after write');

  const p2 = S.write('R1', 'REMOTE_STOP', 1);
  assert.deepEqual(sent[1].payload, { fc: 6, unitid: 1, address: 3002, quantity: 1, value: 1 });
  S.writeDone(sent[1].topic, new Error('Modbus exception 2'));
  await assert.rejects(p2, (e) => e.code === 'comm');

  const p3 = S.write('R1', 'REMOTE_STOP', 0);
  await assert.rejects(p3, (e) => e.code === 'timeout', 'no Flex-Write result → timeout');
  assert.equal(S.summary().pendingWrites, 0);
  assert.equal(S.writeDone('w:999999'), false, 'unknown id ignored');
});

test('no write sink → offline; stop() rejects pending writes', async () => {
  S.start({ log: () => {}, options: { writeTimeoutMs: 5000 } });
  S.setWriteSink(null);
  S.ingest('R1|0', block(51, { 3000: 1 }));
  await assert.rejects(S.write('R1', 'REMOTE_ON', 1), (e) => e.code === 'offline');
  S.setWriteSink(() => {});
  const p = S.write('R1', 'REMOTE_ON', 1);
  S.stop();
  await assert.rejects(p, (e) => e.code === 'offline');
});

test('write policy (registry): map not applied → not-permitted, no remote RUN → REMOTE_ON blocked, STOP allowed', async () => {
  S.start({ log: () => {}, options: { writeTimeoutMs: 300 } });
  const sent = [];
  S.setWriteSink((req) => {
    sent.push(req);
    setImmediate(() => S.writeDone(req.topic));
  });
  for (const t of ['H1', 'H44']) S.ingest(`${t}|0`, zeros(51));
  await assert.rejects(S.write('H44', 'REMOTE_STOP', 1), (e) => e.code === 'not-permitted' && /pending/.test(e.message));
  await assert.rejects(S.write('H1', 'REMOTE_ON', 1), (e) => e.code === 'not-permitted' && /remote RUN/.test(e.message));
  await S.write('H1', 'REMOTE_STOP', 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.address, 3002);
});

test('write policy all: lets test env write everywhere; none: read-only', async () => {
  S.start({ log: () => {}, options: { writePolicy: 'all', writeTimeoutMs: 300 } });
  S.setWriteSink((req) => setImmediate(() => S.writeDone(req.topic)));
  S.ingest('H44|0', block(51, { 3000: 1 }));
  await S.write('H44', 'REMOTE_ON', 1);
  S.start({ log: () => {}, options: { writePolicy: 'none' } });
  S.ingest('R1|0', zeros(51));
  await assert.rejects(S.write('R1', 'REMOTE_STOP', 1), (e) => e.code === 'not-permitted');
});

test('strict values: null / empty / arrays / hex / exponent / non-0/1 are rejected', async () => {
  S.start({ log: () => {}, options: { writeTimeoutMs: 300 } });
  S.setWriteSink((req) => setImmediate(() => S.writeDone(req.topic)));
  S.ingest('R1|0', block(51, { 3000: 1 }));
  for (const v of [null, undefined, '', ' ', [], [1], '0x1', '1e0', 1.5, 2, -1, NaN, {}]) {
    await assert.rejects(S.write('R1', 'REMOTE_ON', v), (e) => e.code === 'bad-value', `value ${JSON.stringify(v)}`);
  }
  await S.write('R1', 'REMOTE_ON', '1');
  await S.write('R1', 'REMOTE_STOP', true);
  assert.equal(S.getDevice('R1').values.REMOTE_ON, 1);
  assert.equal(S.getDevice('R1').values.REMOTE_STOP, 1);
});

test('DWORD encoding (FC16, LH/HL) stays correct for future RW fields', () => {
  const map = require('../../config/map');
  const f = { key: 'X', type: 'DWORD', access: 'RW', addr: 3030 };
  assert.deepEqual(map.encodeWrite(f, 70000), { fc: 16, addr: 3030, values: [70000 & 0xffff, 1] });
  assert.deepEqual(map.encodeWrite(f, 70000, { wordOrder: 'HL' }).values, [1, 70000 & 0xffff]);
  assert.throws(() => map.encodeWrite(f, 2 ** 32));
});

test('read/write split (customer model): only REMOTE ON / REMOTE STOP are writable', async () => {
  S.start({ log: () => {}, options: { writeTimeoutMs: 300, writePolicy: 'all' } });
  S.setWriteSink((req) => setImmediate(() => S.writeDone(req.topic)));
  S.ingest('R1|0', block(51, { 3000: 1 }));
  const ro = ['REMOTE_CONTROL_ON', 'REMOTE_ON_DELAY', 'LOCAL_RUN_LAMP', 'LOCAL_STOP_LAMP', 'CAN_SET_QTY', 'CAN_CUR_QTY', 'CURRENT_MAX', 'RPM_MIN', 'RPM', 'DMP_ERR'];
  for (const k of ro) await assert.rejects(S.write('R1', k, 1), (e) => e.code === 'read-only', `${k} even with WRITE_POLICY=all`);
  const rw = S.getDevice('R1').fields.filter((f) => f.writable).map((f) => f.key);
  assert.deepEqual(rw, ['REMOTE_ON', 'REMOTE_STOP']);
  await S.write('R1', 'REMOTE_ON', 1);
  await S.write('R1', 'REMOTE_STOP', 1);
});

test('REMOTE ON is refused while the PLC shows REMOTE CONTROL ON = 0 (STOP still allowed)', async () => {
  S.start({ log: () => {}, options: { writeTimeoutMs: 300 } });
  S.setWriteSink((req) => setImmediate(() => S.writeDone(req.topic)));
  S.ingest('R1|0', block(51, { 3000: 0 }));
  await assert.rejects(S.write('R1', 'REMOTE_ON', 1), (e) => e.code === 'not-ready');
  await S.write('R1', 'REMOTE_ON', 0);
  await S.write('R1', 'REMOTE_STOP', 1);
});
