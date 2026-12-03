// 런타임 단위 테스트: Modbus-Read 블록 수집·병합 → 품질·실제값, OPC UA/HTTP 쓰기(실제값) → Flex-Write 요청 생성 → 결과 대기.
'use strict';
// R1·R61·H74·H1 = A-existing, H44 = A-new(맵 적용), R11 = B(맵 미적용, writable=false)
process.env.DEVICE_FILTER = '^(R1|R61|H74|H1|H44|R11)$';
const test = require('node:test');
const assert = require('node:assert/strict');
const map = require('../../config/map');
const S = require('../lib/runtime');

const zeros = (n) => new Array(n).fill(0);
// 블록 0 = HR 0~11, 블록 1 = HR 3000~(standard 51워드, former 66워드). set = { HR주소: 값 }
const block = (start, n, set = {}) => {
  const b = zeros(n);
  for (const [addr, v] of Object.entries(set)) {
    const i = Number(addr) - start;
    if (i >= 0 && i < n) b[i] = v;
  }
  return b;
};
const feed = (tag, set = {}, len = 51) => {
  S.ingest(`${tag}|0`, block(0, 12, set));
  S.ingest(`${tag}|1`, block(3000, len, set));
};
const okSink = () => S.setWriteSink((req) => setImmediate(() => S.writeDone(req.topic)));

test('two read blocks are merged into one snapshot; values are engineering, raw kept', () => {
  S.start({ log: () => {}, options: { pollMs: 1000, staleFactor: 3 } });
  assert.equal(S.summary().devices, 6);
  const d = S.getDevice('R1');
  assert.deepEqual(d.blocks.map((b) => [b.addr, b.len]), [[0, 12], [3000, 51]]);
  assert.equal(d.quality(), 'BAD', 'no data yet');

  const set = { 10: 70000 & 0xffff, 11: 1, 3010: 610, 3011: 6120, 3020: 1500, 3030: 12, 3032: 70000 & 0xffff, 3033: 1, 3041: 1, 3050: 123 };
  S.ingest('R1|1', block(3000, 51, set));
  assert.equal(d.values, null, 'waits for block 0 (40000~40011)');
  assert.equal(d.state, 'init');
  assert.equal(d.quality(), 'BAD');
  S.ingest('R1|0', block(0, 12, set));
  assert.equal(d.quality(), 'GOOD');
  assert.equal(d.state, 'online');
  assert.equal(d.values.GOOD_QTY, 70000, 'GOOD_QTY = HR 10~11 (LH)');
  assert.equal(d.values.CURRENT, 6.1, 'CURRENT 610 × 0.01');
  assert.equal(d.values.CURRENT_MAX, 61.2);
  assert.equal(d.raw.CURRENT_MAX, 6120, 'raw stays for writes');
  assert.equal(d.values.RPM, 1500);
  assert.equal(d.values.CAN_CUR_QTY, 12, 'current qty at D3030');
  assert.equal(d.values.CAN_SET_QTY, 70000, 'set qty at D3032');
  assert.equal(d.values.LOCAL_RUN_LAMP, 1);
  assert.equal(d.values.DELAY_TIME, 123);
  assert.equal(S.device('R1').values.CURRENT_MAX, 61.2, 'HTTP snapshot carries engineering values');
  assert.equal(S.device('R1').blocks.length, 2);

  feed('H74', { 3030: 3, 3032: 4, 3060: 5, 3062: 7 }, 66);
  const h74 = S.getDevice('H74').values;
  assert.deepEqual([h74.CAN_A_CUR_QTY, h74.CAN_A_SET_QTY, h74.CAN_B_CUR_QTY, h74.CAN_B_SET_QTY], [3, 4, 5, 7]);
  S.ingest('NOPE|0', zeros(12)); // 무시
  S.ingest('R1|7', zeros(12)); // 없는 블록 무시
  assert.equal(d.quality(), 'GOOD');
});

test('one failing block degrades the device; recovery needs that block again', () => {
  const logs = [];
  S.start({ log: (m) => logs.push(m), options: { pollMs: 1000, staleFactor: 3 } });
  feed('R1', { 3020: 1500 });
  const d = S.getDevice('R1');
  assert.equal(d.quality(), 'GOOD');
  S.ingest('R1|0', '', new Error('Modbus exception 2: Illegal data address'));
  assert.equal(d.quality(), 'BAD', 'block 0 failed');
  assert.equal(d.state, 'offline');
  assert.match(d.lastError, /^HR 0~11: Modbus exception 2/);
  S.ingest('R1|1', block(3000, 51, { 3020: 1600 }));
  assert.equal(d.quality(), 'BAD', 'block 1 ok does not hide block 0 failure');
  assert.equal(d.values.RPM, 1600, 'latest data still decoded');
  S.ingest('R1|0', zeros(10)); // 길이 불일치도 실패
  assert.equal(d.quality(), 'BAD');
  assert.match(d.lastError, /bad payload \(10\)/);
  S.ingest('R1|0', zeros(12));
  assert.equal(d.quality(), 'GOOD');
  assert.equal(d.lastError, null);
  assert.ok(logs.some((m) => /HR 0~11 recovered/.test(m)));
  S.ingest('R1|1', '', new Error('Timed out'));
  S.ingest('R1|0', '', new Error('Timed out'));
  assert.equal(d.quality(), 'BAD');
  assert.equal(S.device('R1').blocks.filter((b) => b.error).length, 2);
  assert.equal(S.summary().readErrors, 4);
});

test('staleness per block: the oldest block sets quality and sourceTimestamp', () => {
  S.start({ log: () => {}, options: { pollMs: 1000, staleFactor: 3 } });
  const d = S.getDevice('R1');
  const t0 = 1_800_000_000_000;
  d.ingest(0, zeros(12), null, t0);
  d.ingest(1, zeros(51), null, t0 + 500);
  assert.equal(d.lastGood, t0, 'oldest block');
  assert.equal(d.snapshot(t0 + 600).lastGood, new Date(t0).toISOString());
  // 블록 1 은 계속 들어오고 블록 0 이 멈춤
  for (let t = t0 + 1500; t <= t0 + 5500; t += 1000) d.ingest(1, zeros(51), null, t);
  assert.equal(d.lastGood, t0, 'still the stalled block');
  assert.equal(d.quality(t0 + 2900), 'GOOD');
  assert.equal(d.quality(t0 + 3500), 'UNCERTAIN', 'block 0 older than 3 polls');
  assert.equal(d.quality(t0 + 12500), 'BAD', 'block 0 older than 12 polls');
  d.ingest(0, zeros(12), null, t0 + 6000);
  assert.equal(d.lastGood, t0 + 5500, 'now block 1 is the older one');
  assert.equal(d.quality(t0 + 6100), 'GOOD');
});

test('writes take engineering values: CURRENT_MAX 61.2 → FC06 6120, DWORD FC16, completion, errors and timeout', async () => {
  S.start({ log: () => {}, options: { pollMs: 1000, writeTimeoutMs: 300 } });
  const sent = [];
  S.setWriteSink((req) => sent.push(req));
  await assert.rejects(S.write('R1', 'CURRENT_MAX', 61.2), (e) => e.code === 'offline', 'no data yet');
  feed('R1', { 3011: 6500 });
  await assert.rejects(S.write('R1', 'RPM', 1), (e) => e.code === 'read-only');
  await assert.rejects(S.write('R61', 'DMP_ERR', 1), (e) => e.code === 'unknown-field');
  await assert.rejects(S.write('ZZ', 'CURRENT_MAX', 1), (e) => e.code === 'unknown-device');

  const p1 = S.write('R1', 'CURRENT_MAX', 61.2);
  assert.deepEqual(sent[0].payload, { fc: 6, unitid: 0, address: 3011, quantity: 1, value: 6120 });
  assert.match(sent[0].topic, /^w:\d+$/);
  assert.equal(S.writeDone(sent[0].topic), true);
  await p1;
  const d = S.getDevice('R1');
  assert.equal(d.values.CURRENT_MAX, 61.2, 'cache updated after write (engineering)');
  assert.equal(d.raw.CURRENT_MAX, 6120);

  const p2 = S.write('R1', 'CURRENT_MIN', '5.05');
  assert.deepEqual(sent[1].payload, { fc: 6, unitid: 0, address: 3012, quantity: 1, value: 505 });
  S.writeDone(sent[1].topic, new Error('Modbus exception 2'));
  await assert.rejects(p2, (e) => e.code === 'comm');

  const p3 = S.write('R1', 'CAN_SET_QTY', 70000);
  assert.deepEqual(sent[2].payload, { fc: 16, unitid: 0, address: 3032, quantity: 2, value: [70000 & 0xffff, 1] });
  S.writeDone(sent[2].topic);
  await p3;
  assert.equal(d.values.CAN_SET_QTY, 70000);

  const p4 = S.write('R1', 'RPM_MAX', 1700);
  assert.deepEqual(sent[3].payload, { fc: 6, unitid: 0, address: 3021, quantity: 1, value: 1700 });
  await assert.rejects(p4, (e) => e.code === 'timeout', 'no Flex-Write result → timeout');
  assert.equal(S.summary().pendingWrites, 0);
  assert.equal(S.writeDone('w:999999'), false, 'unknown id ignored');

  feed('H74', {}, 66);
  const p5 = S.write('H74', 'CAN_B_SET_QTY', 300);
  assert.deepEqual(sent[4].payload, { fc: 16, unitid: 1, address: 3062, quantity: 2, value: [300, 0] });
  S.writeDone(sent[4].topic);
  await p5;
  const p6 = S.write('R1', 'DELAY_TIME', 123);
  assert.deepEqual(sent[5].payload, { fc: 6, unitid: 0, address: 3050, quantity: 1, value: 123 });
  S.writeDone(sent[5].topic);
  await p6;
});

test('no write sink → offline; stop() rejects pending writes', async () => {
  S.start({ log: () => {}, options: { writeTimeoutMs: 5000 } });
  S.setWriteSink(null);
  feed('R1');
  await assert.rejects(S.write('R1', 'RPM_MAX', 1500), (e) => e.code === 'offline');
  S.setWriteSink(() => {});
  const p = S.write('R1', 'RPM_MAX', 1500);
  S.stop();
  await assert.rejects(p, (e) => e.code === 'offline');
});

test('REMOTE ON / REMOTE STOP and other PLC data are read-only, even with WRITE_POLICY=all', async () => {
  S.start({ log: () => {}, options: { writeTimeoutMs: 300, writePolicy: 'all' } });
  okSink();
  feed('R1', { 3000: 1 });
  const ro = ['REMOTE_CONTROL_ON', 'REMOTE_ON', 'REMOTE_STOP', 'CURRENT', 'RPM', 'CAN_CUR_QTY', 'CAN_FILL_DONE', 'CURRENT_MAX_WARN', 'DMP_ERR', 'LOCAL_RUN_LAMP', 'LOCAL_STOP_LAMP', 'GOOD_QTY'];
  for (const k of ro) await assert.rejects(S.write('R1', k, 1), (e) => e.code === 'read-only', k);
  await assert.rejects(S.write('R1', 'REMOTE_ON_DELAY', 1), (e) => e.code === 'unknown-field', 'renamed to DELAY_TIME');
  const rw = (tag) => S.getDevice(tag).fields.filter((f) => f.writable).map((f) => f.key);
  assert.deepEqual(rw('R1'), ['CURRENT_MAX', 'CURRENT_MIN', 'RPM_MAX', 'RPM_MIN', 'CAN_SET_QTY', 'DELAY_TIME']);
  assert.deepEqual(rw('H74'), ['CURRENT_MAX', 'CURRENT_MIN', 'RPM_MAX', 'RPM_MIN', 'CAN_A_SET_QTY', 'CAN_B_SET_QTY', 'DELAY_TIME']);
  assert.deepEqual(rw('R61'), rw('R1'));
});

test('write policy (registry): B read-only, A-new and A-existing write settings', async () => {
  S.start({ log: () => {}, options: { writeTimeoutMs: 300 } });
  const sent = [];
  S.setWriteSink((req) => {
    sent.push(req);
    setImmediate(() => S.writeDone(req.topic));
  });
  for (const t of ['R11', 'H44', 'H1']) feed(t);
  await assert.rejects(S.write('R11', 'CURRENT_MAX', 50), (e) => e.code === 'not-permitted' && /unknown/.test(e.message) && /registry/.test(e.message));
  assert.equal(S.getDevice('R11').fields.some((f) => f.writable), false);
  await S.write('H44', 'CURRENT_MAX', 50); // A-new 은 이제 맵 적용
  await S.write('H1', 'RPM_MIN', 1200); // 원격 RUN 없는 설비도 설정값 쓰기는 된다
  assert.deepEqual(sent.map((r) => [r.tag, r.payload.address, r.payload.value]), [['H44', 3011, 5000], ['H1', 3022, 1200]]);
});

test('write policy all: lets test env write everywhere; none: read-only', async () => {
  S.start({ log: () => {}, options: { writePolicy: 'all', writeTimeoutMs: 300 } });
  okSink();
  feed('R11');
  await S.write('R11', 'CURRENT_MAX', 50);
  S.start({ log: () => {}, options: { writePolicy: 'none' } });
  feed('R1');
  await assert.rejects(S.write('R1', 'CURRENT_MAX', 50), (e) => e.code === 'not-permitted' && /WRITE_POLICY=none/.test(e.message));
});

test('strict values: wrong type, too many decimals, negative and out of range are rejected', async () => {
  S.start({ log: () => {}, options: { writeTimeoutMs: 300 } });
  okSink();
  feed('R1');
  const bad = async (key, v) => assert.rejects(S.write('R1', key, v), (e) => e.code === 'bad-value', `${key} ${JSON.stringify(v)}`);
  for (const v of [null, undefined, '', ' ', [], [1], '0x1', '1e1', '-1', -1, NaN, Infinity, {}, true, 61.234, '61.234', 655.36]) await bad('CURRENT_MAX', v);
  await assert.rejects(S.write('R1', 'CURRENT_MAX', 61.234), (e) => /at most 2 decimal/.test(e.message));
  for (const v of [1.5, '1.5', -1, 65536, true]) await bad('RPM_MAX', v);
  for (const v of [2 ** 32, 0.5, -1]) await bad('CAN_SET_QTY', v);
  await S.write('R1', 'CURRENT_MAX', '61.20');
  await S.write('R1', 'CURRENT_MIN', 0);
  await S.write('R1', 'CURRENT_MAX', 655.35);
  await S.write('R1', 'RPM_MAX', '1800');
  const d = S.getDevice('R1');
  assert.deepEqual([d.values.CURRENT_MAX, d.raw.CURRENT_MAX, d.values.RPM_MAX], [655.35, 65535, 1800]);
});

test('BIT write path (generic): read-modify-write keeps other bits of the word', async () => {
  // 지금 맵에는 쓰기 BIT 가 없다 — 프로파일에 생겨도 같은 워드의 다른 비트를 지우지 않는지 확인
  const profiles = {
    wordOrder: 'LH',
    fields: { FLAG: { label: 'flag', d: 3001, bit: 0, type: 'BIT', access: 'RW' }, CUR: { label: 'cur', d: 3010, type: 'WORD', access: 'R', scale: 0.01 } },
    profiles: { t: { fields: ['FLAG', 'CUR'], blocks: [{ d: 3000, len: 11 }] } },
  };
  const sent = [];
  const rt = { log: () => {}, dispatchWrite: (state, f, req) => (sent.push(req), Promise.resolve()) };
  const d = new S.DeviceState({ tag: 'T1', ip: '127.0.0.1', profile: 't' }, profiles, { writePolicy: 'registry', pollMs: 1000, staleFactor: 3, wordOrder: 'LH', maxPendingWrites: 5 }, rt);
  d.ingest(0, block(3000, 11, { 3001: 0x0100, 3010: 1234 }), null, Date.now());
  assert.equal(d.values.CUR, 12.34);
  await d.write('FLAG', true);
  assert.deepEqual(sent[0], { fc: 6, addr: 3001, values: [0x0101] }, 'bit0 set, bit8 kept');
  assert.equal(d.values.FLAG, 1);
  await assert.rejects(d.write('FLAG', 2), (e) => e.code === 'bad-value');
});

test('DWORD encoding (FC16, LH/HL)', () => {
  const f = { key: 'X', type: 'DWORD', access: 'RW', addr: 3032 };
  assert.deepEqual(map.encodeWrite(f, 70000), { fc: 16, addr: 3032, values: [70000 & 0xffff, 1] });
  assert.deepEqual(map.encodeWrite(f, 70000, { wordOrder: 'HL' }).values, [1, 70000 & 0xffff]);
  assert.throws(() => map.encodeWrite(f, 2 ** 32));
});
