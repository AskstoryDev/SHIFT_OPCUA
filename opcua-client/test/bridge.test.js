'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Bridge } = require('../src/bridge');
const { DeviceCache } = require('../src/state');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 조건이 맞을 때까지(최대 ms) 기다린다 — 고정 대기 대신(부하가 걸린 CI 에서도 흔들리지 않게)
const until = async (cond, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(2);
};
const NID = (tag, key) => `ns=1;s=SAEHAN.SCREW.${tag}.${key}`;

// 허용 키(commandFields 결과 모양). BIT1·BIT2 는 펄스·감시 시험용 RW BIT — 지금 맵에는 AI 가 쓰는 BIT 가 없다
const FIELDS = {
  CURRENT_MAX: { key: 'CURRENT_MAX', type: 'WORD', scale: 0.01, unit: 'A', dataType: 'Double' },
  RPM_MAX: { key: 'RPM_MAX', type: 'WORD', unit: 'rpm', dataType: 'UInt16' },
  CAN_SET_QTY: { key: 'CAN_SET_QTY', type: 'DWORD', unit: 'ea', dataType: 'UInt32' },
  DELAY_TIME: { key: 'DELAY_TIME', type: 'WORD', unit: 'ms', dataType: 'UInt16' },
  BIT1: { key: 'BIT1', type: 'BIT', dataType: 'Boolean' },
  BIT2: { key: 'BIT2', type: 'BIT', dataType: 'Boolean' },
};

// 가짜 OPC UA 링크 + 가짜 PLC(노드 값 저장) + 가짜 폴러(20ms 마다 _LastUpdate 와 비트 값을 브리지에 넣고 onTick)
// 서버 노드 DataType 은 FIELDS 와 같고, nodeTypes 로 노드별로 바꾸거나 Bad 상태(노드 없음 등)를 줄 수 있다
function setup({ results = {}, nodeTypes = {}, state = 'connected', commands = {}, stuck = new Set(), mqttCfg = {}, bridgeOpts = {} } = {}) {
  const writes = [];
  const bits = new Map();
  const link = {
    state,
    monitored: 10,
    typeReads: 0,
    async dataTypeOf(nodeId) {
      this.typeReads++;
      await sleep(1);
      if (this.state !== 'connected') return { status: 'BadNotConnected' };
      const t = nodeTypes[nodeId] || FIELDS[nodeId.split('.').pop()].dataType;
      return t.startsWith('Bad') ? { status: t } : { dataType: t };
    },
    async write(nodeId, dataType, value) {
      writes.push([nodeId, value, dataType]);
      await sleep(5);
      if (this.state !== 'connected') return 'BadNotConnected';
      const q = results[nodeId];
      const st = (Array.isArray(q) ? q.shift() : q) || 'Good';
      if (st === 'Good' || st === 'BadTimeout') if (!(value === false && stuck.has(nodeId))) bits.set(nodeId, value); // 시간 초과여도 실제로는 적용됐다고 가정
      return st;
    },
  };
  const mqtt = new EventEmitter();
  mqtt.connected = true;
  mqtt.sent = [];
  mqtt.subs = [];
  mqtt.unsubs = [];
  mqtt.publish = (topic, payload, opts, cb) => {
    mqtt.sent.push({ topic, payload: payload === '' ? '' : JSON.parse(payload), opts });
    if (cb) cb();
  };
  mqtt.subscribe = (t, o, cb) => {
    mqtt.subs.push(t);
    cb(null, [{ topic: t, qos: 1 }]);
  };
  mqtt.unsubscribe = (t) => mqtt.unsubs.push(t);
  // mqtt.js 5.15.2 처럼: end(force, cb) → 끊김(close) → cb, reconnect() → 다시 connect. outgoing = 미확인 QoS1
  // stream.destroy() → 끊김 → 자동 재연결(reconnectPeriod) — 보관한 미확인 QoS1 을 새 연결에서 다시 보내고 PUBACK 으로 비운다
  mqtt.outgoing = {};
  mqtt.disconnecting = false;
  mqtt.ends = [];
  mqtt.reconnects = 0;
  mqtt.destroys = 0;
  mqtt.stream = {
    destroy() {
      mqtt.destroys++;
      setImmediate(() => {
        mqtt.connected = false;
        mqtt.emit('close');
        setTimeout(() => {
          mqtt.connected = true;
          mqtt.outgoing = {};
          mqtt.emit('connect');
        }, 20);
      });
    },
  };
  mqtt.end = (force, cb) => {
    mqtt.ends.push(force);
    mqtt.disconnecting = true;
    setImmediate(() => {
      mqtt.connected = false;
      mqtt.emit('close');
      if (cb) cb();
    });
  };
  mqtt.reconnect = () => {
    mqtt.reconnects++;
    setImmediate(() => {
      mqtt.disconnecting = false;
      mqtt.connected = true;
      mqtt.emit('connect');
    });
  };
  const cfg = {
    mqtt: { prefix: 'saehan/screw', bridgeTopic: 'saehan/bridge/status', dataRetain: true, dataQos: 0, dataOnChange: false, url: 'mqtt://x', ...mqttCfg },
    opcua: { namespaceIndex: 1, root: 'SAEHAN', process: 'SCREW', writeTimeoutMs: 1000, pollMs: 10 },
    commands: { allowedKeys: Object.keys(FIELDS), maxAgeS: 10, maxSkewS: 5, dedupeS: 60, queuePerDevice: 4, verifyMs: 600, guardS: 60, drainS: 5, ...commands },
  };
  const devices = [{ tag: 'R1', name: 'r1', scope: 'A-existing' }, { tag: 'R2', name: 'r2', scope: 'A-new' }];
  const bridge = new Bridge({ cfg, devices, fields: FIELDS, link, log: () => {}, ...bridgeOpts });
  bridge.attachMqtt(mqtt);
  const poller = setInterval(() => {
    for (const tag of ['R1', 'R2']) {
      bridge.onValue({ tag, key: '_Quality' }, { value: 'GOOD', status: 'Good' });
      bridge.onValue({ tag, key: '_LastUpdate' }, { value: new Date(), status: 'Good' });
      for (const key of ['BIT1', 'BIT2']) bridge.onValue({ tag, key }, { value: Boolean(bits.get(NID(tag, key))), status: 'Good' });
    }
    if (!paused) bridge.onTick(Date.now());
  }, 20);
  poller.unref(); // 단언 실패로 done() 에 못 가도 프로세스가 멈추지 않게
  let paused = false; // true 면 값만 넣고 onTick 은 시험이 직접
  let n = 0;
  const cmd = (tag, body, retain = false) =>
    mqtt.emit(
      'message',
      `saehan/screw/${tag}/cmd`,
      Buffer.from(typeof body === 'string' ? body : JSON.stringify({ requestId: `t-${++n}`, ts: Date.now(), ...body })),
      { retain },
    );
  const results_ = () => mqtt.sent.filter((m) => m.topic.endsWith('/cmd/result')).map((m) => m.payload);
  const idle = async () => {
    for (let i = 0; i < 3; i++) for (const q of bridge.queues.values()) await q.tail;
  };
  const done = async () => {
    clearInterval(poller);
    await bridge.stop();
  };
  return { bridge, link, mqtt, writes, bits, cmd, results: results_, idle, done, pause: () => (paused = true) };
}

test('connect: subscribes, then republishes known devices after the in-flight resend window', async () => {
  const t = setup();
  await sleep(50); // 폴러가 R1·R2 값을 넣는다
  t.mqtt.sent.length = 0;
  t.mqtt.emit('connect');
  assert.deepEqual(t.mqtt.subs, ['saehan/screw/+/cmd']);
  t.bridge.caches.forEach((c) => (c.dirtyData = c.dirtyStatus = false));
  await sleep(1100);
  const topics = t.mqtt.sent.map((m) => m.topic);
  assert.ok(topics.includes('saehan/bridge/status'));
  assert.ok(topics.includes('saehan/screw/R1/data') && topics.includes('saehan/screw/R2/status'));
  assert.equal(t.mqtt.sent.find((m) => m.topic === 'saehan/screw/R1/status').opts.retain, true);
  await t.done();
});

// mqtt.js 5: SUBACK 거부는 err.packet(SUBACK) 이 붙은 오류로 온다
const refusal = () => Object.assign(new Error('Subscribe error: Not authorized'), { packet: { cmd: 'suback', granted: [128] } });
// 구독 응답을 순서대로 정한다: 'refuse' | 'ok' | 'hold'(콜백을 잡아 둠). 다 쓰면 마지막 것을 반복
function answer(t, answers) {
  t.held = [];
  t.mqtt.subscribe = (topic, o, cb) => {
    t.mqtt.subs.push(topic);
    const a = answers.length > 1 ? answers.shift() : answers[0];
    if (a === 'refuse') cb(refusal());
    else if (a === 'ok') cb(null, [{ topic, qos: 1 }]);
    else t.held.push(cb);
  };
}

test('command subscription refused (EMQX ACL not loaded yet) → clean reconnect for a fresh authorization → subscribed', async () => {
  const t = setup({ bridgeOpts: { subRetryMs: 30 } });
  answer(t, ['refuse', 'ok']);
  t.mqtt.emit('connect');
  assert.equal(t.bridge.cmdSub, 'refused');
  assert.equal(t.bridge.counters.subscribeRefused, 1);
  const h = t.bridge.health();
  assert.equal(h.ok, false); // 데이터는 나가도 명령을 못 받으므로
  assert.equal(h.cmdSub, 'refused');
  await sleep(10);
  assert.equal(t.mqtt.ends.length, 0); // 바로 끊지 않고 잠시 뒤(ACL 로드 시간)
  await until(() => t.bridge.cmdSub === 'subscribed');
  assert.deepEqual(t.mqtt.ends, [false]); // 정상 DISCONNECT(force=false) — LWT 없음
  assert.equal(t.mqtt.destroys, 0);
  assert.equal(t.mqtt.reconnects, 1);
  assert.equal(t.bridge.counters.authReconnects, 1);
  assert.equal(t.mqtt.subs.length, 2);
  assert.equal(t.bridge.cmdSub, 'subscribed');
  assert.equal(t.bridge.subRefusals, 0);
  assert.equal(t.bridge.health().ok, true);
  await t.done();
});

test('refused again after the reconnects → keeps retrying on the same connection; recovers when the ACL allows it', async () => {
  const t = setup({ bridgeOpts: { subRetryMs: 10, subRetryMaxMs: 40 } });
  answer(t, ['refuse']);
  t.mqtt.emit('connect');
  await until(() => t.mqtt.subs.length >= 6); // 10·20·40ms 뒤 재연결 3번(구독 4번) → 그 뒤로는 같은 연결에서 40ms 마다
  assert.equal(t.mqtt.reconnects, 3);
  assert.equal(t.mqtt.ends.length, 3);
  assert.ok(t.mqtt.subs.length >= 6, `subs ${t.mqtt.subs.length}`);
  assert.equal(t.bridge.cmdSub, 'refused');
  assert.equal(t.bridge.health().ok, false);
  answer(t, ['ok']); // ACL 을 고쳤다
  await until(() => t.bridge.cmdSub === 'subscribed');
  assert.equal(t.bridge.cmdSub, 'subscribed');
  assert.equal(t.mqtt.reconnects, 3);
  assert.equal(t.bridge.health().ok, true);
  await t.done();
});

test('subscribe ended without SUBACK (connection closed) is not a refusal; a late answer from an old connection is ignored', async () => {
  const t = setup({ bridgeOpts: { subRetryMs: 10 } });
  answer(t, ['hold']);
  t.mqtt.emit('connect');
  const [first] = t.held;
  first(new Error('Connection closed')); // mqtt.js 는 'close' 보다 먼저 미응답 구독 콜백을 이 오류로 부른다
  assert.equal(t.bridge.cmdSub, 'off');
  assert.equal(t.bridge.counters.subscribeRefused, 0);
  t.mqtt.emit('connect');
  const second = t.held[1];
  first(refusal()); // 이전 연결의 늦은 응답
  assert.equal(t.bridge.cmdSub, 'subscribing');
  assert.equal(t.bridge.counters.subscribeRefused, 0);
  second(null, [{ topic: 'saehan/screw/+/cmd', qos: 1 }]);
  assert.equal(t.bridge.cmdSub, 'subscribed');
  await sleep(40);
  assert.equal(t.mqtt.reconnects, 0);
  await t.done();
});

test('reconnect waits for unacknowledged QoS1 before a clean DISCONNECT; past the drain limit it only closes the socket (mqtt.js resends them)', async () => {
  const t = setup({ bridgeOpts: { subRetryMs: 10, reconnectDrainMs: 300 } });
  answer(t, ['refuse', 'ok']);
  t.mqtt.outgoing = { 7: {} };
  t.mqtt.emit('connect');
  await sleep(100);
  assert.equal(t.mqtt.ends.length, 0); // 미확인 QoS1 이 빠지길 기다린다
  t.mqtt.outgoing = {}; // PUBACK 도착
  await until(() => t.bridge.cmdSub === 'subscribed');
  assert.deepEqual(t.mqtt.ends, [false]);
  assert.equal(t.mqtt.destroys, 0);

  answer(t, ['refuse', 'ok']);
  t.mqtt.outgoing = { 8: {} }; // 끝내 PUBACK 이 없다
  t.mqtt.emit('connect');
  await until(() => t.mqtt.destroys === 1 && t.bridge.cmdSub === 'subscribed');
  assert.equal(t.mqtt.destroys, 1); // end(true)+reconnect() 가 아니라 소켓만 닫는다 → 자동 재연결이 보관분을 다시 보낸다
  assert.deepEqual(t.mqtt.ends, [false]);
  assert.deepEqual(t.mqtt.outgoing, {}); // 남은 미확인 메시지 없음 — 다음 정상 종료가 막히지 않는다
  assert.equal(t.bridge.counters.authReconnects, 2);

  answer(t, ['refuse', 'ok']); // 그다음 거부는 다시 정상 DISCONNECT 로
  t.mqtt.emit('connect');
  await until(() => t.mqtt.ends.length === 2 && t.bridge.cmdSub === 'subscribed');
  assert.deepEqual(t.mqtt.ends, [false, false]);
  await t.done();
});

test('refusal count starts over after a connection the bridge did not drop itself (e.g. EMQX restarted again)', async () => {
  const t = setup({ bridgeOpts: { subRetryMs: 10, subRetryMaxMs: 60_000 } });
  answer(t, ['refuse']);
  t.mqtt.emit('connect');
  await until(() => t.mqtt.subs.length >= 4); // 재연결 3번 뒤 같은 연결 재구독(60초) 단계
  await sleep(20);
  assert.equal(t.mqtt.reconnects, 3);
  t.mqtt.connected = false; // 브로커 재시작 → 자동 재연결
  t.mqtt.emit('close');
  t.mqtt.connected = true;
  t.mqtt.emit('connect');
  await until(() => t.mqtt.reconnects === 4); // 60초를 기다리지 않고 다시 새 연결로
  assert.equal(t.mqtt.reconnects, 4);
  await t.done();
});

test('stop() during an auth reconnect waits for the new connection and publishes offline on it', async () => {
  const t = setup({ bridgeOpts: { subRetryMs: 10 } });
  answer(t, ['refuse', 'ok']);
  const reconnect = t.mqtt.reconnect;
  t.mqtt.reconnect = () => setTimeout(reconnect, 80); // 새 연결이 조금 늦다
  t.mqtt.emit('connect');
  await until(() => t.mqtt.ends.length === 1 && !t.mqtt.connected); // 정상 종료는 끝났고 새 연결은 아직
  t.mqtt.sent.length = 0;
  await t.bridge.stop();
  assert.equal(t.mqtt.reconnects, 1);
  const last = t.mqtt.sent.filter((m) => m.topic === 'saehan/bridge/status').pop();
  assert.equal(last && last.payload.online, false);
  assert.equal(t.mqtt.subs.length, 1); // 종료 중의 새 연결에서는 명령을 구독하지 않는다
  await t.done();
});

test('while the client is disconnecting nothing is published; stop() cancels a pending reconnect', async () => {
  const t = setup({ bridgeOpts: { subRetryMs: 50 } });
  t.pause();
  await sleep(60);
  t.mqtt.disconnecting = true;
  t.mqtt.sent.length = 0;
  assert.equal(t.bridge.onTick(1_000_000), 0);
  assert.equal(t.bridge.publish('saehan/screw/R1/data', {}, {}), false);
  assert.equal(t.mqtt.sent.length, 0);
  t.mqtt.disconnecting = false;
  answer(t, ['refuse']);
  t.mqtt.emit('connect');
  await t.bridge.stop();
  await sleep(100);
  assert.equal(t.mqtt.ends.length, 0);
  assert.equal(t.mqtt.reconnects, 0);
  await t.done();
});

test('OPC UA unreachable at start: status BAD is published, but no empty data replaces the retained values', async () => {
  const t = setup();
  t.pause();
  const b = new Bridge({ cfg: t.bridge.cfg, devices: [{ tag: 'R9', name: 'x', scope: 'B' }], fields: FIELDS, link: t.link, log: () => {} });
  b.attachMqtt(t.mqtt);
  t.mqtt.sent.length = 0;
  b.onOpcuaState('disconnected', 'connect failed');
  b.onTick(1_000_000);
  const r9 = t.mqtt.sent.filter((m) => m.topic.includes('/R9/'));
  assert.deepEqual(r9.map((m) => m.topic), ['saehan/screw/R9/status']);
  assert.equal(r9[0].payload.quality, 'BAD');
  b.onValue({ tag: 'R9', key: 'RPM' }, { value: 1, status: 'Good' }); // 값을 받은 뒤부터 data
  b.onTick(1_001_000);
  assert.ok(t.mqtt.sent.some((m) => m.topic === 'saehan/screw/R9/data' && m.payload.values.RPM === 1));
  await b.stop();
  await t.done();
});

test('nothing is published for devices before OPC UA delivered values', async () => {
  const t = setup();
  t.bridge.link.state = 'connecting';
  const b = new Bridge({ cfg: t.bridge.cfg, devices: [{ tag: 'R9', name: 'x', scope: 'B' }], fields: FIELDS, link: t.link, log: () => {} });
  b.attachMqtt(t.mqtt);
  t.mqtt.sent.length = 0;
  t.mqtt.emit('connect');
  await sleep(1100);
  b.onTick(Date.now());
  assert.equal(t.mqtt.sent.filter((m) => m.topic.includes('/R9/')).length, 0);
  await b.stop();
  await t.done();
});

test('setting writes: engineering value written with the node DataType (Double · UInt16 · UInt32); result carries the value', async () => {
  const t = setup();
  t.cmd('R1', { key: 'CURRENT_MAX', value: '61.20', requestId: 'cur' });
  t.cmd('R1', { key: 'RPM_MAX', value: 1500, requestId: 'rpm' });
  t.cmd('R1', { key: 'CAN_SET_QTY', value: 70000, requestId: 'qty' });
  t.cmd('R2', { key: 'DELAY_TIME', value: '123', requestId: 'delay' });
  t.cmd('R2', { key: 'CURRENT_MAX', value: 0, requestId: 'zero' });
  await t.idle();
  assert.deepEqual(Object.fromEntries(t.writes.map(([n, v, dt]) => [n.split('.').slice(-2).join('.'), [v, dt]])), {
    'R1.CURRENT_MAX': [61.2, 'Double'],
    'R1.RPM_MAX': [1500, 'UInt16'],
    'R1.CAN_SET_QTY': [70000, 'UInt32'],
    'R2.DELAY_TIME': [123, 'UInt16'],
    'R2.CURRENT_MAX': [0, 'Double'],
  });
  assert.equal(t.writes.length, 5);
  const r = Object.fromEntries(t.results().map((x) => [x.requestId, x]));
  assert.deepEqual(Object.fromEntries(Object.values(r).map((x) => [x.requestId, [x.ok, x.status, x.value]])), {
    cur: [true, 'Good', 61.2],
    rpm: [true, 'Good', 1500],
    qty: [true, 'Good', 70000],
    delay: [true, 'Good', 123],
    zero: [true, 'Good', 0],
  });
  assert.equal(r.cur.writes, undefined); // 레벨 쓰기 — 펄스 기록·감시 없음
  assert.equal(t.bridge.guards.size, 0);
  await t.done();
});

test('invalid values and read-only keys are rejected before anything is read or written', async () => {
  const t = setup();
  t.cmd('R1', { key: 'CURRENT_MAX', value: 61.234, requestId: 'decimals' });
  t.cmd('R1', { key: 'RPM_MAX', value: -1, requestId: 'negative' });
  t.cmd('R1', { key: 'RPM_MAX', value: 1500.5, requestId: 'fraction' });
  t.cmd('R1', { key: 'DELAY_TIME', value: 'abc', requestId: 'text' });
  t.cmd('R1', { key: 'CAN_SET_QTY', value: true, requestId: 'bool' });
  t.cmd('R1', { key: 'REMOTE_ON', value: true, requestId: 'remote' });
  t.cmd('R1', { key: 'CURRENT_MAX', value: 61.2, pulseMs: 500, requestId: 'pulse' });
  await t.idle();
  assert.equal(t.writes.length, 0);
  assert.equal(t.link.typeReads, 0);
  const r = Object.fromEntries(t.results().map((x) => [x.requestId, [x.ok, x.status]]));
  assert.deepEqual(r, {
    decimals: [false, 'BadOutOfRange'],
    negative: [false, 'BadOutOfRange'],
    fraction: [false, 'BadTypeMismatch'],
    text: [false, 'BadTypeMismatch'],
    bool: [false, 'BadTypeMismatch'],
    remote: [false, 'BadNotWritable'],
    pulse: [false, 'BadInvalidArgument'],
  });
  assert.equal(t.bridge.counters.rejected, 7);
  await t.done();
});

test('node DataType differs from the profile (raw UInt16 on the server) → BadTypeMismatch; key not on the device → BadNodeIdUnknown; nothing written', async () => {
  const t = setup({ nodeTypes: { [NID('R1', 'CURRENT_MAX')]: 'UInt16', [NID('R2', 'CAN_SET_QTY')]: 'BadNodeIdUnknown' } });
  t.cmd('R1', { key: 'CURRENT_MAX', value: 61, requestId: 'type' });
  t.cmd('R2', { key: 'CAN_SET_QTY', value: 100, requestId: 'missing' });
  await t.idle();
  assert.equal(t.writes.length, 0);
  const r = Object.fromEntries(t.results().map((x) => [x.requestId, x]));
  assert.equal(r.type.status, 'BadTypeMismatch');
  assert.match(r.type.error, /UInt16, profile expects Double — not written/);
  assert.equal(r.missing.status, 'BadNodeIdUnknown');
  assert.match(r.missing.error, /CAN_SET_QTY is not on R2/);
  await t.done();
});

test('server refusal passes through (read-only device); uncertain outcome is flagged', async () => {
  const t = setup({ results: { [NID('R2', 'CURRENT_MAX')]: 'BadNotWritable', [NID('R2', 'RPM_MAX')]: 'BadTimeout' } });
  t.cmd('R1', { key: 'RPM_MAX', value: 1500, requestId: 'a' });
  t.cmd('R2', { key: 'CURRENT_MAX', value: 61.2, requestId: 'b' });
  t.cmd('R2', { key: 'RPM_MAX', value: 1500, requestId: 'c' });
  await t.idle();
  const r = Object.fromEntries(t.results().map((x) => [x.requestId, x]));
  assert.equal(r.a.ok, true);
  assert.equal(r.b.status, 'BadNotWritable');
  assert.equal(r.b.error, undefined);
  assert.equal(r.c.status, 'BadTimeout');
  assert.match(r.c.error, /outcome unknown/);
  await t.done();
});

test('pulse (BIT keys): true → false, read back as 0 → verified', async () => {
  const t = setup();
  await sleep(40);
  t.cmd('R1', { key: 'BIT1', value: true, pulseMs: 100, requestId: 'p' });
  await t.idle();
  assert.deepEqual(t.writes.map((w) => w[1]), [true, false]);
  assert.deepEqual(t.writes.map((w) => w[2]), ['Boolean', 'Boolean']);
  const [r] = t.results();
  assert.equal(r.ok, true);
  assert.equal(r.verified, true);
  assert.equal(r.writes.length, 2);
  assert.equal(t.bridge.guards.size, 1);
  await t.done();
});

test('pulse: uncertain true (timeout) is still reset to false; definite refusal is not', async () => {
  const t = setup({ results: { [NID('R1', 'BIT1')]: ['BadTimeout'], [NID('R2', 'BIT1')]: ['BadNotWritable'] } });
  await sleep(40);
  t.cmd('R1', { key: 'BIT1', value: true, pulseMs: 100, requestId: 'u' });
  t.cmd('R2', { key: 'BIT1', value: true, pulseMs: 100, requestId: 'd' });
  await t.idle();
  const r = Object.fromEntries(t.results().map((x) => [x.requestId, x]));
  assert.deepEqual(r.u.writes.map((w) => w.value), [true, false]);
  assert.equal(r.u.ok, false);
  assert.equal(r.u.status, 'BadTimeout');
  assert.match(r.u.error, /outcome unknown/);
  assert.equal(t.bits.get(NID('R1', 'BIT1')), false);
  assert.deepEqual(r.d.writes.map((w) => w.value), [true]);
  assert.equal(r.d.status, 'BadNotWritable');
  await t.done();
});

test('pulse: failed reset is retried', async () => {
  const t = setup({ results: { [NID('R1', 'BIT2')]: ['Good', 'BadCommunicationError', 'Good'] } });
  await sleep(40);
  t.cmd('R1', { key: 'BIT2', value: true, pulseMs: 100 });
  await t.idle();
  assert.deepEqual(t.writes.map((w) => w[1]), [true, false, false]);
  assert.equal(t.results()[0].ok, true);
  await t.done();
});

test('pulse: bit still reads 1 after reset → one more reset, then reported (verified=false)', async () => {
  const t = setup({ stuck: new Set([NID('R1', 'BIT1')]) });
  await sleep(40);
  t.cmd('R1', { key: 'BIT1', value: true, pulseMs: 100 });
  await t.idle();
  const [r] = t.results();
  assert.deepEqual(r.writes.map((w) => w.value), [true, false, false]);
  assert.equal(r.ok, false);
  assert.equal(r.verified, false);
  assert.equal(r.status, 'BadUnexpectedError');
  assert.equal(t.bridge.counters.verifyFailed, 1);
  await t.done();
});

test('guard: bit found at 1 after the pulse (late replay) is reset; a level write ends the guard', async () => {
  const t = setup();
  await sleep(40);
  t.cmd('R1', { key: 'BIT1', value: true, pulseMs: 100, requestId: 'g' });
  await t.idle();
  t.bits.set(NID('R1', 'BIT1'), true); // 늦게 도착한 true
  await sleep(60); // 새 폴링이 1 을 알린다
  t.bridge.guardTick();
  await t.idle();
  const guardRes = t.results().find((r) => r.requestId === 'g#guard1');
  assert.ok(guardRes && guardRes.ok && guardRes.value === false);
  assert.equal(t.bits.get(NID('R1', 'BIT1')), false);
  assert.equal(t.bridge.counters.guardResets, 1);

  t.cmd('R1', { key: 'BIT1', value: true, requestId: 'level' }); // 소비자가 레벨로 1 유지
  await t.idle();
  await sleep(60);
  t.bridge.guardTick();
  await t.idle();
  assert.equal(t.bits.get(NID('R1', 'BIT1')), true);
  assert.equal(t.bridge.guards.size, 0);
  await t.done();
});

test('retained command is not executed and is cleared', async () => {
  const t = setup();
  t.cmd('R1', { key: 'CURRENT_MAX', value: 61.2 }, true);
  await t.idle();
  assert.equal(t.writes.length, 0);
  const clear = t.mqtt.sent.find((m) => m.topic === 'saehan/screw/R1/cmd');
  assert.equal(clear.payload, '');
  assert.equal(clear.opts.retain, true);
  await t.done();
});

test('duplicate requestId is written once; result re-sent', async () => {
  const t = setup();
  t.cmd('R1', { key: 'CURRENT_MAX', value: 61.2, requestId: 'dup' });
  t.cmd('R1', { key: 'CURRENT_MAX', value: 61.2, requestId: 'dup' });
  await t.idle();
  t.cmd('R1', { key: 'CURRENT_MAX', value: 61.2, requestId: 'dup' });
  assert.equal(t.writes.length, 1);
  assert.deepEqual(t.results().map((r) => [r.ok, r.value]), [[true, 61.2], [true, 61.2]]);
  await t.done();
});

test('missing requestId / ts → rejected, nothing written', async () => {
  const t = setup();
  t.mqtt.emit('message', 'saehan/screw/R1/cmd', Buffer.from(JSON.stringify({ key: 'DELAY_TIME', value: 100, ts: Date.now() })), {});
  t.mqtt.emit('message', 'saehan/screw/R1/cmd', Buffer.from(JSON.stringify({ key: 'DELAY_TIME', value: 100, requestId: 'x' })), {});
  await t.idle();
  assert.equal(t.writes.length, 0);
  assert.deepEqual(t.results().map((r) => r.status), ['BadInvalidArgument', 'BadInvalidTimestamp']);
  await t.done();
});

test('per-device order, queue limit, and expiry while queued', async () => {
  const t = setup({ commands: { queuePerDevice: 3 } });
  await sleep(40);
  t.cmd('R1', { key: 'BIT2', value: true, pulseMs: 300, requestId: 'first' });
  t.cmd('R1', { key: 'DELAY_TIME', value: 200, ts: Date.now() - 9800, requestId: 'old' }); // 0.2초 뒤 만료
  t.cmd('R1', { key: 'RPM_MAX', value: 1500, requestId: 'third' });
  t.cmd('R1', { key: 'RPM_MAX', value: 1600, requestId: 'fourth' });
  await t.idle();
  const r = Object.fromEntries(t.results().map((x) => [x.requestId, x]));
  assert.equal(r.fourth.status, 'BadTooManyOperations');
  assert.equal(r.old.status, 'BadRequestTimeout');
  assert.match(r.old.error, /expired while queued/);
  assert.deepEqual(t.writes.map((w) => w[0].split('.').pop() + '=' + w[1]), ['BIT2=true', 'BIT2=false', 'RPM_MAX=1500']);
  assert.equal(t.bridge.counters.expired, 1);
  await t.done();
});

test('OPC UA down → BadNotConnected and devices BAD; stalled → UNCERTAIN', async () => {
  const t = setup();
  await sleep(40);
  t.link.state = 'stalled';
  t.bridge.onOpcuaState('stalled', 'quiet');
  assert.equal(t.bridge.caches.get('R1').quality(), 'UNCERTAIN');
  t.link.state = 'disconnected';
  t.bridge.onOpcuaState('disconnected', 'lost');
  assert.equal(t.bridge.caches.get('R1').status.quality, 'BAD');
  t.cmd('R2', { key: 'BIT1', value: true, pulseMs: 100, requestId: 'pulse' });
  t.cmd('R2', { key: 'CURRENT_MAX', value: 61.2, requestId: 'set' });
  await t.idle();
  const r = Object.fromEntries(t.results().map((x) => [x.requestId, x]));
  assert.equal(r.pulse.status, 'BadNotConnected');
  assert.equal(r.pulse.writes, undefined); // 보내지 않았으므로 되돌리기도 없음
  assert.equal(r.set.status, 'BadNotConnected');
  assert.match(r.set.error, /not written/);
  assert.equal(t.writes.length, 0);
  await t.done();
});

test('stop: new commands → BadShutdown, running pulse finishes its reset, offline is the last bridge status', async () => {
  const t = setup();
  await sleep(40);
  t.cmd('R1', { key: 'BIT1', value: true, pulseMs: 300, requestId: 'inflight' });
  await sleep(50);
  const stopping = t.bridge.stop();
  t.cmd('R2', { key: 'CURRENT_MAX', value: 61.2, requestId: 'late' });
  t.bridge.onOpcuaState('disconnected', 'stopped'); // link.stop() 이 drain 뒤에 불러도 무시돼야
  await stopping;
  const r = Object.fromEntries(t.results().map((x) => [x.requestId, x]));
  assert.equal(r.late.status, 'BadShutdown');
  assert.deepEqual(r.inflight.writes.map((w) => w.value), [true, false]);
  assert.deepEqual(t.mqtt.unsubs, ['saehan/screw/+/cmd']);
  const last = t.mqtt.sent.filter((m) => m.topic === 'saehan/bridge/status').pop();
  assert.equal(last.payload.online, false);
  await t.done();
});

test('every poll: all known devices (unchanged values too) with ts = tick; changed status on the same tick', async () => {
  const t = setup();
  t.pause();
  t.bridge.caches.set('R9', new DeviceCache({ tag: 'R9', name: 'r9', scope: 'B' })); // OPC UA 값을 못 받은 설비
  await sleep(60);
  t.bridge.onTick(999_000); // 첫 읽기로 바뀐 status(BAD → GOOD)를 내보내 둔다
  t.mqtt.sent.length = 0;
  t.bridge.onValue({ tag: 'R1', key: 'RPM' }, { value: 9, status: 'Good' });
  t.bridge.onValue({ tag: 'R2', key: '_Error' }, { value: 'Timed out', status: 'Good' });
  await sleep(50);
  assert.equal(t.mqtt.sent.length, 0); // 값을 넣는 것만으로는 내지 않는다 — 주기(onTick)에
  t.bridge.onTick(1_000_000);
  t.bridge.onTick(1_001_000);
  const data = t.mqtt.sent.filter((m) => m.topic.endsWith('/data'));
  assert.deepEqual(data.map((m) => m.topic), ['saehan/screw/R1/data', 'saehan/screw/R2/data', 'saehan/screw/R1/data', 'saehan/screw/R2/data']);
  assert.deepEqual(data.map((m) => m.payload.ts), [1_000_000, 1_000_000, 1_001_000, 1_001_000].map((x) => new Date(x).toISOString()));
  assert.equal(data[2].payload.values.RPM, 9); // 두 번째 주기: 값이 그대로여도 다시
  assert.equal(data[0].opts.retain, true);
  const st = t.mqtt.sent.filter((m) => m.topic.endsWith('/status'));
  assert.equal(st.length, 1); // status 는 바뀐 설비만, 한 번
  assert.equal(st[0].payload.error, 'Timed out');
  assert.equal(st[0].payload.ts, new Date(1_000_000).toISOString());
  assert.ok(!t.mqtt.sent.some((m) => m.topic.includes('/R9/')));
  assert.equal(t.bridge.health().data, 'all devices per poll');
  t.mqtt.sent.length = 0;
  t.link.monitored = 11; // 첫 읽기로 읽은 변수 수가 바뀌면 브리지 상태를 다시(retain)
  t.bridge.onTick(1_002_000);
  t.bridge.onTick(1_003_000);
  assert.deepEqual(t.mqtt.sent.filter((m) => m.topic === 'saehan/bridge/status').map((m) => m.payload.monitored), [11]);
  await t.done();
  assert.equal(t.bridge.onTick(1_004_000), 0); // 종료 뒤에는 내지 않는다
});

test('MQTT_DATA_ON_CHANGE: only devices whose values or quality changed since the last tick', async () => {
  const t = setup({ mqttCfg: { dataOnChange: true } });
  t.pause();
  await sleep(60);
  t.bridge.onTick(1_000_000); // 처음엔 전부(dirty)
  t.mqtt.sent.length = 0;
  t.bridge.onValue({ tag: 'R2', key: 'RPM' }, { value: 5, status: 'Good' });
  t.bridge.onTick(1_001_000);
  t.bridge.onTick(1_002_000);
  assert.deepEqual(t.mqtt.sent.filter((m) => m.topic.endsWith('/data')).map((m) => [m.topic, m.payload.ts]), [['saehan/screw/R2/data', new Date(1_001_000).toISOString()]]);
  await t.done();
});

test('MQTT offline: ticks are skipped (no backlog later); changed status is kept for after reconnect; link problems go out at once', async () => {
  const t = setup();
  t.pause();
  await sleep(60);
  t.mqtt.connected = false;
  t.bridge.onValue({ tag: 'R1', key: '_Error' }, { value: 'Timed out', status: 'Good' });
  assert.equal(t.bridge.onTick(1_000_000), 0);
  t.mqtt.connected = true;
  t.mqtt.sent.length = 0;
  t.bridge.onTick(1_001_000);
  assert.equal(t.mqtt.sent.filter((m) => m.topic.endsWith('/data')).length, 2); // 밀린 주기 없이 이번 주기 한 번
  assert.ok(t.mqtt.sent.some((m) => m.topic === 'saehan/screw/R1/status' && m.payload.error === 'Timed out'));
  t.mqtt.sent.length = 0;
  t.bridge.onOpcuaState('stalled', 'no successful read for 3s'); // 주기를 기다리지 않고 바로
  assert.equal(t.mqtt.sent.filter((m) => m.topic.endsWith('/status') && m.payload.quality === 'UNCERTAIN').length, 2);
  await t.done();
});
