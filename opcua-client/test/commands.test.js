'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { parseCommand, parseValue, commandFields, tagFromCmdTopic } = require('../src/commands');
const { DEFAULT_CMD_KEYS } = require('../src/config');
const map = require(path.join(__dirname, '..', '..', 'config', 'map.js'));

// 실제 profiles.json 과 같은 모양의 필드 + 시험용 RW BIT(PULSE_BIT — 지금 맵에는 AI 가 쓰는 BIT 가 없다)
const profiles = {
  fields: {
    REMOTE_ON: { d: 3001, bit: 0, type: 'BIT', access: 'R' },
    CURRENT: { d: 3010, type: 'WORD', access: 'R', scale: 0.01, unit: 'A' },
    CURRENT_MAX: { d: 3011, type: 'WORD', access: 'RW', scale: 0.01, unit: 'A' },
    RPM_MAX: { d: 3021, type: 'WORD', access: 'RW', unit: 'rpm' },
    CAN_SET_QTY: { d: 3032, type: 'DWORD', access: 'RW', unit: 'ea' },
    DELAY_TIME: { d: 3050, type: 'WORD', access: 'RW', unit: 'ms' },
    PULSE_BIT: { d: 3090, bit: 0, type: 'BIT', access: 'RW' },
  },
};
const fields = commandFields(['CURRENT_MAX', 'RPM_MAX', 'CAN_SET_QTY', 'DELAY_TIME', 'PULSE_BIT'], profiles);

const NOW = Date.parse('2026-11-30T10:00:00Z');
const base = {
  prefix: 'saehan/screw',
  retain: false,
  now: NOW,
  tags: new Set(['R1', 'H1']),
  fields,
  maxAgeS: 10,
  maxSkewS: 5,
};
const p = (payload, extra = {}) =>
  parseCommand({ ...base, topic: 'saehan/screw/R1/cmd', payload: Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)), ...extra });
const ok = (o) => ({ requestId: 'r1', ts: NOW - 1000, ...o });
const val = (key, value) => p(ok({ key, value }));

test('topic → tag', () => {
  assert.equal(tagFromCmdTopic('saehan/screw', 'saehan/screw/R1/cmd'), 'R1');
  assert.equal(tagFromCmdTopic('saehan/screw', 'saehan/screw/R1/cmd/result'), null);
  assert.equal(tagFromCmdTopic('saehan/screw', 'saehan/screw/a/b/cmd'), null);
  assert.equal(tagFromCmdTopic('saehan/screw', 'other/R1/cmd'), null);
});

test('setting values in engineering units: decimals for scaled fields, integers otherwise', () => {
  assert.deepEqual(val('CURRENT_MAX', 61.2), { action: 'write', tag: 'R1', key: 'CURRENT_MAX', value: 61.2, requestId: 'r1', tsMs: NOW - 1000 });
  for (const [v, want] of [['61.20', 61.2], [' 61.2 ', 61.2], [61, 61], ['61', 61], [6.1, 6.1], [0.01, 0.01], [0, 0], [655.35, 655.35], [61.2000000001, 61.2]]) {
    assert.equal(val('CURRENT_MAX', v).value, want, `CURRENT_MAX ${JSON.stringify(v)}`);
  }
  for (const [v, want] of [[1500, 1500], ['1500', 1500], [0, 0], [65535, 65535]]) assert.equal(val('RPM_MAX', v).value, want);
  for (const [v, want] of [[70000, 70000], ['70000', 70000], [4294967295, 4294967295]]) assert.equal(val('CAN_SET_QTY', v).value, want);
  assert.equal(val('DELAY_TIME', 123).value, 123);
  assert.equal(p(ok({ key: 'RPM_MAX', value: 1500, ts: new Date(NOW).toISOString() })).action, 'write');
  assert.equal(p(ok({ key: 'RPM_MAX', value: 1500, ts: NOW + 3000 })).tsMs, NOW); // 약간 미래(시계 차) → 지금으로
});

test('values that cannot be represented are rejected with a reason', () => {
  const rej = (key, value) => {
    const r = val(key, value);
    assert.equal(r.action, 'reject', `${key} ${JSON.stringify(value)}`);
    return r;
  };
  let r = rej('CURRENT_MAX', 61.234);
  assert.equal(r.status, 'BadOutOfRange');
  assert.equal(r.error, 'CURRENT_MAX: value 61.234 allows at most 2 decimal place(s)');
  assert.equal(rej('CURRENT_MAX', '61.234').status, 'BadOutOfRange');
  assert.equal(rej('CURRENT_MAX', -1).status, 'BadOutOfRange');
  assert.equal(rej('CURRENT_MAX', 655.36).status, 'BadOutOfRange'); // 원시값 65536 > WORD
  assert.match(rej('CURRENT_MAX', 655.36).error, /0\.\.655\.35/);
  r = rej('RPM_MAX', 1500.5);
  assert.equal(r.status, 'BadTypeMismatch');
  assert.match(r.error, /not an integer/);
  assert.equal(rej('RPM_MAX', '1500.0').status, 'BadTypeMismatch'); // 정수 필드에 소수 문자열
  assert.equal(rej('RPM_MAX', 65536).status, 'BadOutOfRange');
  assert.equal(rej('RPM_MAX', -1).status, 'BadOutOfRange');
  assert.equal(rej('CAN_SET_QTY', 4294967296).status, 'BadOutOfRange');
  for (const v of ['abc', '', '-1', '1e2', '0x10', '61,2', true, false, null, [1], { v: 1 }, undefined]) {
    assert.equal(rej('DELAY_TIME', v).status, 'BadTypeMismatch', JSON.stringify(v));
    assert.equal(rej('CURRENT_MAX', v).status, 'BadTypeMismatch', JSON.stringify(v));
  }
  assert.match(rej('CURRENT_MAX', 'abc').error, /at most 2 decimal place/);
  // JSON 에는 NaN·Infinity 가 없지만 직접 부를 때도 거른다
  for (const v of [NaN, Infinity]) assert.equal(parseValue(fields.CURRENT_MAX, v).status, 'BadTypeMismatch');
  assert.deepEqual(parseValue(fields.RPM_MAX, -0), { value: 0 });
});

test('read-only and unknown keys are not writable', () => {
  for (const key of ['REMOTE_ON', 'REMOTE_STOP', 'CURRENT', 'GOOD_QTY', 'constructor', '__proto__', 'toString']) {
    const r = val(key, 1);
    assert.equal(r.status, 'BadNotWritable', key);
    assert.match(r.error, /key must be one of CURRENT_MAX, RPM_MAX/);
  }
  assert.equal(p(ok({ value: 1 })).status, 'BadNotWritable');
});

test('BIT keys: true/false (1/0); pulseMs only on BIT keys with value=true', () => {
  for (const [v, want] of [[true, true], [1, true], ['1', true], ['true', true], [false, false], [0, false], ['0', false], ['false', false]]) {
    assert.equal(val('PULSE_BIT', v).value, want);
  }
  for (const v of [2, null, 'yes', [1], 0.5]) assert.equal(val('PULSE_BIT', v).status, 'BadTypeMismatch');
  assert.equal(p(ok({ key: 'PULSE_BIT', value: true, pulseMs: 500 })).pulseMs, 500);
  const r = p(ok({ key: 'CURRENT_MAX', value: 61.2, pulseMs: 500 }));
  assert.equal(r.status, 'BadInvalidArgument');
  assert.match(r.error, /only for BIT/);
  assert.equal(p(ok({ key: 'RPM_MAX', value: 1, pulseMs: 500 })).status, 'BadInvalidArgument');
  assert.equal(p(ok({ key: 'PULSE_BIT', value: true, pulseMs: 50 })).status, 'BadOutOfRange');
  assert.equal(p(ok({ key: 'PULSE_BIT', value: true, pulseMs: 1500.5 })).status, 'BadOutOfRange');
  assert.equal(p(ok({ key: 'PULSE_BIT', value: false, pulseMs: 500 })).status, 'BadInvalidArgument');
});

test('ignored: retained and empty (empty first, so retained deletions never loop)', () => {
  assert.equal(p(ok({ key: 'RPM_MAX', value: 1500 }), { retain: true }).reason, 'retained command');
  assert.equal(p('').reason, 'empty payload');
  assert.equal(p('', { retain: true }).reason, 'empty payload');
  assert.equal(parseCommand({ ...base, topic: 'saehan/screw/R1/data', payload: Buffer.from('{}') }).action, 'ignore');
});

test('requestId and ts are required', () => {
  const r = p({ key: 'RPM_MAX', value: 1500, ts: NOW });
  assert.equal(r.status, 'BadInvalidArgument');
  assert.equal(r.requestId, null);
  assert.equal(p({ key: 'RPM_MAX', value: 1500, ts: NOW, requestId: 'x'.repeat(65) }).status, 'BadInvalidArgument');
  assert.equal(p({ key: 'RPM_MAX', value: 1500, ts: NOW, requestId: 'has space' }).status, 'BadInvalidArgument');
  assert.equal(p({ key: 'RPM_MAX', value: 1500, ts: NOW, requestId: 7 }).status, 'BadInvalidArgument');
  const t = p({ key: 'RPM_MAX', value: 1500, requestId: 'r2' });
  assert.equal(t.status, 'BadInvalidTimestamp');
  assert.equal(t.requestId, 'r2');
});

test('rejected with status', () => {
  const r = (payload, extra) => p(payload, extra).status;
  assert.equal(r('not json'), 'BadDecodingError');
  assert.equal(r('[1]'), 'BadDecodingError');
  assert.equal(r(ok({ key: 'RPM_MAX', value: 1500 }), { topic: 'saehan/screw/ZZ9/cmd' }), 'BadNodeIdUnknown');
  assert.equal(r(ok({ key: 'RPM_MAX', value: 1500, ts: NOW - 11000 })), 'BadRequestTimeout');
  assert.equal(r(ok({ key: 'RPM_MAX', value: 1500, ts: NOW + 6000 })), 'BadInvalidTimestamp');
  assert.equal(r(ok({ key: 'RPM_MAX', value: 1500, ts: 'yesterday' })), 'BadInvalidTimestamp');
});

test('commandFields: RW fields only, with the OPC UA DataType Node-RED uses', () => {
  assert.deepEqual(fields.CURRENT_MAX, { key: 'CURRENT_MAX', type: 'WORD', dataType: 'Double', scale: 0.01, unit: 'A' });
  assert.equal(fields.RPM_MAX.dataType, 'UInt16');
  assert.equal(fields.CAN_SET_QTY.dataType, 'UInt32');
  assert.equal(fields.PULSE_BIT.dataType, 'Boolean');
  assert.throws(() => commandFields(['CURRENT'], profiles), /CURRENT is read-only/);
  assert.throws(() => commandFields(['REMOTE_ON'], profiles), /REMOTE_ON is read-only/);
  assert.throws(() => commandFields(['NOPE'], profiles), /unknown field/);
  assert.throws(() => commandFields(['constructor'], profiles), /unknown field/);
  assert.throws(() => commandFields([], profiles), /empty/);
});

test('default CMD_ALLOWED_KEYS fit the real profiles.json; REMOTE ON/STOP are refused there', () => {
  const real = map.loadAll().profiles;
  const keys = DEFAULT_CMD_KEYS.split(',');
  const f = commandFields(keys, real);
  assert.deepEqual(Object.keys(f), ['CURRENT_MAX', 'CURRENT_MIN', 'RPM_MAX', 'RPM_MIN', 'CAN_SET_QTY', 'CAN_A_SET_QTY', 'CAN_B_SET_QTY', 'DELAY_TIME']);
  assert.deepEqual(Object.fromEntries(Object.values(f).map((x) => [x.key, x.dataType])), {
    CURRENT_MAX: 'Double',
    CURRENT_MIN: 'Double',
    RPM_MAX: 'UInt16',
    RPM_MIN: 'UInt16',
    CAN_SET_QTY: 'UInt32',
    CAN_A_SET_QTY: 'UInt32',
    CAN_B_SET_QTY: 'UInt32',
    DELAY_TIME: 'UInt16',
  });
  // 지금 맵의 RW 필드 = 기본 허용 키
  assert.deepEqual(Object.keys(real.fields).filter((k) => real.fields[k].access === 'RW').sort(), [...keys].sort());
  assert.throws(() => commandFields(['REMOTE_ON'], real), /read-only/);
  assert.throws(() => commandFields(['REMOTE_STOP'], real), /read-only/);
});

test('accepts exactly what config/map.js accepts, and Node-RED gets the same PLC value', () => {
  const real = map.loadAll().profiles;
  const cases = [61.2, '61.20', 61.234, '61.234', 0, 0.01, 655.35, 655.36, -1, '-1', 'abc', '', 1500.5, '1500', 70000, 4294967295, 4294967296, true, null, ' 12 ', '1e2', 1e-7];
  for (const key of ['CURRENT_MAX', 'RPM_MAX', 'CAN_SET_QTY', 'DELAY_TIME']) {
    const f = { key, ...real.fields[key], addr: real.fields[key].d };
    const spec = commandFields([key], real)[key];
    for (const v of cases) {
      const ours = parseValue(spec, v);
      let theirs;
      try {
        theirs = map.encodeWrite(f, v);
      } catch {
        theirs = null;
      }
      assert.equal(Boolean(ours.error), theirs === null, `${key} ${JSON.stringify(v)}: bridge ${JSON.stringify(ours)} vs map ${JSON.stringify(theirs)}`);
      if (theirs) assert.deepEqual(map.encodeWrite(f, ours.value), theirs, `${key} ${JSON.stringify(v)}`); // 브리지가 보낸 OPC UA 값 → 같은 Modbus 쓰기
    }
  }
  // CURRENT_MAX 원시값 0..65535 전부: 실제값 → 브리지 → map.js 가 같은 원시값으로
  const f = { key: 'CURRENT_MAX', ...real.fields.CURRENT_MAX, addr: 3011 };
  const spec = commandFields(['CURRENT_MAX'], real).CURRENT_MAX;
  for (let raw = 0; raw <= 0xffff; raw++) {
    const eng = map.toEng(f, raw);
    const a = parseValue(spec, eng);
    const b = parseValue(spec, eng.toFixed(2));
    if (a.value !== eng || b.value !== eng || map.parseWriteValue(f, a.value) !== raw) assert.fail(`raw ${raw}: ${JSON.stringify([a, b])}`);
  }
});
