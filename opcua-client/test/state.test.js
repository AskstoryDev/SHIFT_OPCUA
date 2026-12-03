'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DeviceCache } = require('../src/state');

const dev = { tag: 'R1', name: '스크류 1', scope: 'A-existing' };

test('cache marks dirty only on change and builds payloads', () => {
  const c = new DeviceCache(dev);
  assert.equal(c.known, false);
  const ts = new Date('2026-10-21T10:00:00Z');
  c.update('RPM', { value: 100, status: 'Good', sourceTimestamp: ts });
  c.update('LOCAL_RUN_LAMP', { value: true, status: 'Good', sourceTimestamp: ts });
  assert.equal(c.dirtyData, true);
  c.dirtyData = false;
  c.update('RPM', { value: 100, status: 'Good', sourceTimestamp: ts });
  assert.equal(c.dirtyData, false);
  c.update('RPM', { value: 100, status: 'UncertainLastUsableValue', sourceTimestamp: ts });
  assert.equal(c.dirtyData, true);

  c.update('_Online', { value: true, status: 'Good' });
  c.update('_Quality', { value: 'GOOD', status: 'Good' });
  c.update('_Error', { value: '', status: 'Good' });
  c.update('_LastUpdate', { value: ts, status: 'Good' });
  assert.deepEqual(c.status, { online: true, quality: 'GOOD', lastUpdate: ts.toISOString(), error: null });
  assert.equal(c.lastPollMs(), ts.getTime());
  c.dirtyStatus = false;
  c.update('_LastUpdate', { value: new Date(ts.getTime() + 1000), status: 'Good' });
  assert.equal(c.dirtyStatus, false); // 매 폴링 갱신만으로는 status 를 다시 발행하지 않는다
  const d = c.dataPayload(ts.getTime());
  assert.equal(d.tag, 'R1');
  assert.equal(d.quality, 'GOOD');
  assert.deepEqual(d.values, { RPM: 100, LOCAL_RUN_LAMP: true });
  // 값은 그대로여도 방금 읽었으면 sourceTs 는 마지막 폴링 시각(필드 sourceTimestamp 는 값이 바뀔 때만 온다)
  assert.equal(d.sourceTs, new Date(ts.getTime() + 1000).toISOString());
  const fresh = new DeviceCache(dev);
  fresh.update('RPM', { value: 1, status: 'Good', sourceTimestamp: ts });
  assert.equal(fresh.dataPayload(0).sourceTs, ts.toISOString()); // _LastUpdate 를 아직 못 받았으면 필드 시각
  assert.equal(new DeviceCache(dev).dataPayload(0).sourceTs, null);
});

test('values go out as read from OPC UA: Double engineering values keep their decimals, UInt32 counters stay numbers', () => {
  const c = new DeviceCache(dev);
  c.update('CURRENT', { value: 61.2, status: 'Good' }); // Node-RED 가 배율을 적용한 실제값(PLC 6120)
  c.update('CURRENT_MAX', { value: 65, status: 'Good' });
  c.update('GOOD_QTY', { value: 4294967295, status: 'Good' });
  c.update('LOCAL_RUN_LAMP', { value: false, status: 'Good' });
  assert.deepEqual(c.dataPayload(0).values, { CURRENT: 61.2, CURRENT_MAX: 65, GOOD_QTY: 4294967295, LOCAL_RUN_LAMP: false });
  assert.equal(JSON.stringify(c.dataPayload(0).values), '{"CURRENT":61.2,"CURRENT_MAX":65,"GOOD_QTY":4294967295,"LOCAL_RUN_LAMP":false}');
});

test('Bad field status → BAD; disconnect → BAD once (no republish churn); stale → UNCERTAIN', () => {
  const c = new DeviceCache(dev);
  c.update('_Quality', { value: 'GOOD', status: 'Good' });
  c.update('RPM', { value: 0, status: 'BadCommunicationError' });
  assert.equal(c.quality(), 'BAD');
  c.update('RPM', { value: 0, status: 'Good' });
  assert.equal(c.quality(), 'GOOD');
  c.dirtyData = c.dirtyStatus = false;
  c.markStale('opcua stalled');
  assert.equal(c.quality(), 'UNCERTAIN');
  assert.equal(c.dirtyData && c.dirtyStatus, true);
  c.dirtyData = c.dirtyStatus = false;
  c.markDisconnected('opcua disconnected');
  assert.equal(c.quality(), 'BAD');
  assert.equal(c.status.online, false);
  assert.equal(c.dirtyData && c.dirtyStatus, true);
  c.dirtyData = c.dirtyStatus = false;
  c.markDisconnected('opcua disconnected'); // 같은 사유 반복
  assert.equal(c.dirtyData || c.dirtyStatus, false);
  c.markStale('opcua stalled'); // BAD 는 UNCERTAIN 으로 올리지 않는다
  assert.equal(c.quality(), 'BAD');
  c.update('_Quality', { value: 'GOOD', status: 'Good' }); // 다시 읽기로 복구
  assert.equal(c.quality(), 'GOOD');
  assert.equal(c.dirtyData && c.dirtyStatus, true);
});

test('Bad without a value keeps the last value (quality BAD); never-read device has no data; Bad status var → BAD, not null', () => {
  const c = new DeviceCache(dev);
  c.update('_Quality', { value: 'GOOD', status: 'Good' });
  c.update('RPM', { value: null, status: 'BadWaitingForInitialData' }); // Node-RED 재시작 직후(값 없는 Null)
  assert.equal(c.hasData, false); // 값을 받은 적이 없으면 data 를 내지 않는다
  c.update('RPM', { value: 120, status: 'Good' });
  assert.equal(c.hasData, true);
  c.dirtyData = false;
  c.update('RPM', { value: null, status: 'BadWaitingForInitialData' });
  assert.equal(c.values.RPM, 120); // 빈 값으로 덮지 않는다
  assert.equal(c.quality(), 'BAD');
  assert.equal(c.dirtyData, true);
  c.update('RPM', { value: 121, status: 'Good' });
  assert.equal(c.quality(), 'GOOD');

  const m = new DeviceCache(dev); // 서버에 없는 설비
  for (const k of ['_Online', '_Quality', '_Error', '_LastUpdate']) m.update(k, { value: null, status: 'BadNodeIdUnknown' });
  m.update('RPM', { value: null, status: 'BadNodeIdUnknown' });
  assert.equal(m.status.quality, 'BAD');
  assert.equal(m.status.online, false);
  assert.match(m.status.error, /BadNodeIdUnknown/);
  assert.equal(m.hasData, false);
});

test('a device missing on the server does not republish the same status every poll', () => {
  const m = new DeviceCache(dev);
  const poll = () => {
    for (const k of ['_Online', '_Quality', '_LastUpdate', '_Error']) m.update(k, { value: null, status: 'BadNodeIdUnknown' });
    m.update('RPM', { value: null, status: 'BadNodeIdUnknown' });
  };
  poll();
  assert.equal(m.dirtyStatus, true);
  m.dirtyStatus = m.dirtyData = false;
  poll();
  assert.equal(m.dirtyStatus || m.dirtyData, false);
  assert.equal(m.status.error, 'not on OPC UA server (BadNodeIdUnknown)');
});

