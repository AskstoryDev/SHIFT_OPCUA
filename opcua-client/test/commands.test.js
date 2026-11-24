'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCommand, checkAllowedKeys, tagFromCmdTopic } = require('../src/commands');

const NOW = Date.parse('2026-10-21T10:00:00Z');
const base = {
  prefix: 'saehan/screw',
  retain: false,
  now: NOW,
  tags: new Set(['R1', 'H1']),
  allowedKeys: ['REMOTE_ON', 'REMOTE_STOP'],
  maxAgeS: 10,
  maxSkewS: 5,
};
const p = (payload, extra = {}) =>
  parseCommand({ ...base, topic: 'saehan/screw/R1/cmd', payload: Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)), ...extra });
const ok = (o) => ({ requestId: 'r1', ts: NOW - 1000, ...o });

test('topic → tag', () => {
  assert.equal(tagFromCmdTopic('saehan/screw', 'saehan/screw/R1/cmd'), 'R1');
  assert.equal(tagFromCmdTopic('saehan/screw', 'saehan/screw/R1/cmd/result'), null);
  assert.equal(tagFromCmdTopic('saehan/screw', 'saehan/screw/a/b/cmd'), null);
  assert.equal(tagFromCmdTopic('saehan/screw', 'other/R1/cmd'), null);
});

test('valid commands', () => {
  assert.deepEqual(p(ok({ key: 'REMOTE_ON', value: true })), { action: 'write', tag: 'R1', key: 'REMOTE_ON', value: true, requestId: 'r1', tsMs: NOW - 1000 });
  for (const [v, want] of [[1, true], ['1', true], ['true', true], [false, false], [0, false], ['0', false]]) {
    assert.equal(p(ok({ key: 'REMOTE_STOP', value: v })).value, want);
  }
  assert.equal(p(ok({ key: 'REMOTE_ON', value: true, ts: new Date(NOW).toISOString() })).action, 'write');
  assert.equal(p(ok({ key: 'REMOTE_ON', value: true, ts: NOW + 3000 })).tsMs, NOW); // 약간 미래(시계 차) → 지금으로
  assert.equal(p(ok({ key: 'REMOTE_ON', value: true, pulseMs: 500 })).pulseMs, 500);
});

test('ignored: retained and empty (empty first, so retained deletions never loop)', () => {
  assert.equal(p(ok({ key: 'REMOTE_ON', value: true }), { retain: true }).reason, 'retained command');
  assert.equal(p('').reason, 'empty payload');
  assert.equal(p('', { retain: true }).reason, 'empty payload');
  assert.equal(parseCommand({ ...base, topic: 'saehan/screw/R1/data', payload: Buffer.from('{}') }).action, 'ignore');
});

test('requestId and ts are required', () => {
  const r = p({ key: 'REMOTE_ON', value: true, ts: NOW });
  assert.equal(r.status, 'BadInvalidArgument');
  assert.equal(r.requestId, null);
  assert.equal(p({ key: 'REMOTE_ON', value: true, ts: NOW, requestId: 'x'.repeat(65) }).status, 'BadInvalidArgument');
  assert.equal(p({ key: 'REMOTE_ON', value: true, ts: NOW, requestId: 'has space' }).status, 'BadInvalidArgument');
  assert.equal(p({ key: 'REMOTE_ON', value: true, ts: NOW, requestId: 7 }).status, 'BadInvalidArgument');
  const t = p({ key: 'REMOTE_ON', value: true, requestId: 'r2' });
  assert.equal(t.status, 'BadInvalidTimestamp');
  assert.equal(t.requestId, 'r2');
});

test('rejected with status', () => {
  const r = (payload, extra) => p(payload, extra).status;
  assert.equal(r('not json'), 'BadDecodingError');
  assert.equal(r('[1]'), 'BadDecodingError');
  assert.equal(r(ok({ key: 'REMOTE_ON', value: true }), { topic: 'saehan/screw/ZZ9/cmd' }), 'BadNodeIdUnknown');
  assert.equal(r(ok({ key: 'CAN_SET_QTY', value: 1 })), 'BadNotWritable');
  assert.equal(r(ok({ value: 1 })), 'BadNotWritable');
  for (const v of [2, null, 'yes', [1]]) assert.equal(r(ok({ key: 'REMOTE_ON', value: v })), 'BadTypeMismatch');
  assert.equal(r(ok({ key: 'REMOTE_ON', value: true, ts: NOW - 11000 })), 'BadRequestTimeout');
  assert.equal(r(ok({ key: 'REMOTE_ON', value: true, ts: NOW + 6000 })), 'BadInvalidTimestamp');
  assert.equal(r(ok({ key: 'REMOTE_ON', value: true, ts: 'yesterday' })), 'BadInvalidTimestamp');
  assert.equal(r(ok({ key: 'REMOTE_ON', value: true, pulseMs: 50 })), 'BadOutOfRange');
  assert.equal(r(ok({ key: 'REMOTE_ON', value: true, pulseMs: 1500.5 })), 'BadOutOfRange');
  assert.equal(r(ok({ key: 'REMOTE_ON', value: false, pulseMs: 500 })), 'BadInvalidArgument');
});

test('allowed keys must be RW BIT fields', () => {
  const profiles = { fields: { REMOTE_ON: { type: 'BIT', access: 'RW' }, CURRENT: { type: 'WORD', access: 'R' }, LAMP: { type: 'BIT', access: 'R' } } };
  assert.doesNotThrow(() => checkAllowedKeys(['REMOTE_ON'], profiles));
  assert.throws(() => checkAllowedKeys(['CURRENT'], profiles), /not a writable BIT/);
  assert.throws(() => checkAllowedKeys(['LAMP'], profiles), /not a writable BIT/);
  assert.throws(() => checkAllowedKeys(['NOPE'], profiles), /unknown field/);
  assert.throws(() => checkAllowedKeys([], profiles), /empty/);
});
