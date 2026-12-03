// ─ 브리지: OPC UA 값 → MQTT 발행, MQTT 명령 → OPC UA 쓰기 → 결과 발행 ─────────────────
// link(OpcuaLink)와 mqtt 클라이언트를 주입받는다(단위 시험에서 가짜로 바꿔 끼울 수 있게).
//
// 쓰기 안전장치
//   · 명령은 requestId·ts 필수, 받을 때와 실행 직전 두 번 나이 확인(대기열에서 오래 기다린 지령은 쓰지 않음)
//   · 같은 설비는 도착 순서대로 하나씩, 같은 requestId 는 한 번만
//   · 값은 실제값. 서버 노드의 DataType 을 읽어 프로파일이 기대하는 타입(배율 필드 Double, WORD UInt16, DWORD UInt32,
//     BIT Boolean)과 같을 때만 그 타입으로 쓴다 — 다르면 Node-RED 와 브리지의 profiles.json 이 어긋난 것이라 쓰지 않는다
//   · 펄스(BIT 키만): true 의 결과가 '확실히 안 쓰임'이 아니면(Good·시간 초과 등) 반드시 false 로 되돌리고,
//           다음 폴링에서 0 인지 되읽어 확인(verified). 이후 CMD_GUARD_S 동안 그 비트가 1 로 읽히면 다시 false
//   · 종료 시 새 명령은 BadShutdown, 실행 중인 명령(펄스 되돌리기 포함)은 끝날 때까지 기다린다
//
// 발행: OPC UA 폴링 주기(OPCUA_POLL_MS, 기본 1초)마다 읽기 반영 직후 — 알려진 전 설비 data(값이 그대로여도, ts = 주기 경계)
//       + 바뀐 status. MQTT_DATA_ON_CHANGE 면 data 는 바뀐 설비만. OPC UA 끊김·무소식으로 바뀐 status 는 바로
'use strict';

const { DeviceCache } = require('./state');
const { topics } = require('./topics');
const { parseCommand, resultPayload } = require('./commands');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PULSE_RESET_TRIES = 3;
const REPUBLISH_DELAY_MS = 1000; // MQTT 재연결 직후 mqtt.js 가 미확인 메시지를 재전송한 뒤에 전체 재발행
const GUARD_TICK_MS = 1000;
const VERIFY_POLL_MS = 100;

// 명령 구독 거부 복구. EMQX 5.8 은 기동 직후 ACL(파일)을 읽기 전 약 1초 동안 접속을 받아 그 연결의 구독·발행을 거부하고(no_match),
// 거부 결과를 연결별 인가 캐시에 1분 둔다 — 같은 연결에서 다시 구독해도 1분간 거부된다(실측 2026-11-10). 연결은 끊기지 않으므로
// 그냥 두면 다음 재연결까지 명령을 못 받는다. 그래서 거부되면 잠시 뒤 새로 연결해 다시 인가받는다(2·4·8초, SUB_RECONNECT_TRIES 번).
// 그래도 거부면 ACL 설정 문제로 보고 같은 연결에서 SUB_RETRY_MAX_MS(캐시 1분보다 길게)마다 다시 구독한다. 거부 중에는 /healthz ok=false
const SUB_RETRY_MS = 2000;
const SUB_RECONNECT_TRIES = 3;
const SUB_RETRY_MAX_MS = 65_000;
const RECONNECT_DRAIN_MS = 5000; // 정상 DISCONNECT 전에 미확인 QoS1 이 빠지길 기다리는 최대 시간
const RECONNECT_DRAIN_POLL_MS = 200;
const AUTH_RECONNECT_WAIT_MS = 3000; // 종료(stop) 때 진행 중인 재연결을 기다리는 최대 시간 — 새 연결로 offline 을 내려고


// PLC 까지 가지 않았음이 확실한 결과 — 이때만 펄스 되돌리기를 생략한다
const NOT_APPLIED = new Set([
  'BadNotConnected', // 브리지가 보내지 않음
  'BadNotWritable',
  'BadUserAccessDenied',
  'BadInvalidState', // 서버가 상태를 보고 미리 거절
  'BadOutOfRange',
  'BadTypeMismatch',
  'BadTooManyOperations',
  'BadNodeIdUnknown',
  'BadWriteNotSupported',
]);

class Bridge {
  // fields = commandFields() 결과(허용 키 → { type, scale?, dataType })
  constructor({ cfg, devices, fields, link, log, now = Date.now, version = '', subRetryMs = SUB_RETRY_MS, subRetryMaxMs = SUB_RETRY_MAX_MS, reconnectDrainMs = RECONNECT_DRAIN_MS, authReconnectWaitMs = AUTH_RECONNECT_WAIT_MS }) {
    this.cfg = cfg;
    this.fields = fields;
    this.link = link;
    this.log = log;
    this.now = now;
    this.version = version;
    this.subRetryMs = subRetryMs;
    this.subRetryMaxMs = subRetryMaxMs;
    this.reconnectDrainMs = reconnectDrainMs;
    this.authReconnectWaitMs = authReconnectWaitMs;
    this.t = topics(cfg.mqtt.prefix);
    this.caches = new Map(devices.map((d) => [d.tag, new DeviceCache(d)]));
    this.tags = new Set(this.caches.keys());
    this.queues = new Map(); // tag → { depth, tail }
    this.seen = new Map(); // `${tag}|${requestId}` → { exp, result }
    this.guards = new Map(); // `${tag}|${key}` → { requestId, since, until, resets } 펄스 뒤 비트 감시
    this.mqtt = null;
    this.mqttGen = 0; // connect 마다 +1 — 이전 연결의 늦은 구독 응답·타이머를 버린다
    this.cmdSub = 'off'; // 명령 구독: off(연결 없음) · subscribing · subscribed · refused
    this.subRefusals = 0; // 연속 거부 횟수(구독되면 0)
    this.subTimer = null; // 거부 뒤 재연결·재구독 예약
    this.authReconnecting = false; // 인가를 새로 받으려고 다시 연결하는 중(reconnectForAuth → 다음 connect)
    this.counters = {
      published: 0,
      commands: 0,
      rejected: 0,
      ignored: 0,
      duplicates: 0,
      retainedCleared: 0,
      expired: 0,
      verifyFailed: 0,
      guardResets: 0,
      subscribeRefused: 0,
      authReconnects: 0,
    };
    this.lastFlush = 0;
    this.republishTimer = null;
    this.lastTickAt = 0; // 마지막 폴링 주기 경계(ms)
    this.sentMonitored = null; // 마지막으로 발행한 브리지 상태의 monitored
    this.stopping = false; // 새 명령 거절, 실행 중 명령은 마무리
    this.stopped = false;
  }

  nodeIdOf(tag, key) {
    const o = this.cfg.opcua;
    return `ns=${o.namespaceIndex};s=${o.root}.${o.process}.${tag}.${key}`;
  }

  // ── OPC UA 쪽 콜백 ──
  onValue(item, dv) {
    const c = this.caches.get(item.tag);
    if (!c) return;
    c.update(item.key, dv); // 발행은 이 폴링의 onTick 에서
  }

  // connecting(기동·재시도 중)은 설비 상태를 건드리지 않는다. 끊김 → 전 설비 BAD, 무소식(stalled) → UNCERTAIN
  onOpcuaState(state, reason) {
    if (this.stopped) return;
    const why = `opcua ${state}${reason ? ': ' + reason : ''}`;
    if (state === 'disconnected') for (const c of this.caches.values()) c.markDisconnected(why);
    if (state === 'stalled') for (const c of this.caches.values()) c.markStale(why);
    if (state === 'disconnected' || state === 'stalled') this.flushStatus();
    this.publishBridgeStatus();
  }

  // ── MQTT 쪽 ──
  attachMqtt(client) {
    this.mqtt = client;
    client.on('connect', () => this.onMqttConnect());
    client.on('message', (topic, payload, packet) => this.onMessage(topic, payload, packet));
    client.on('reconnect', () => this.log('debug', '[mqtt] reconnecting'));
    client.on('offline', () => this.log('warn', '[mqtt] offline'));
    client.on('close', () => (this.cmdSub = 'off'));
    client.on('error', (err) => this.log('warn', `[mqtt] ${err.message}`));
  }

  onMqttConnect() {
    this.log('info', `[mqtt] connected ${this.cfg.mqtt.url}`);
    this.mqttGen++;
    clearTimeout(this.subTimer);
    this.subTimer = null;
    // 브리지가 인가를 새로 받으려고 다시 붙은 것이 아니면(브로커 재시작·망 끊김 등) 새 상황으로 보고 거부 횟수를 처음부터 센다
    if (!this.authReconnecting) this.subRefusals = 0;
    this.authReconnecting = false;
    if (!this.stopping) this.subscribeCmd();
    // 브로커가 재시작되면 잔류 메시지가 사라지므로(EMQX retainer=RAM) 연결될 때마다 status 를 전부 다시 발행(data 는 다음 주기에 전부).
    // mqtt.js 가 끊기기 전 미확인 메시지를 먼저 재전송하므로, 옛 값이 새 값을 덮지 않게 잠시 뒤에
    clearTimeout(this.republishTimer);
    this.republishTimer = setTimeout(() => {
      this.republishTimer = null;
      for (const c of this.caches.values()) {
        if (!c.known) continue;
        c.dirtyData = true;
        c.dirtyStatus = true;
      }
      this.publishBridgeStatus();
      this.flushStatus();
    }, REPUBLISH_DELAY_MS);
  }

  // 명령 토픽 구독. 거부(SUBACK 실패)면 위 SUB_* 설명대로 재연결·재구독을 예약한다
  subscribeCmd() {
    const client = this.mqtt;
    const gen = this.mqttGen;
    const filter = this.t.cmdFilter;
    this.cmdSub = 'subscribing';
    client.subscribe(filter, { qos: 1 }, (err, granted) => {
      if (gen !== this.mqttGen || this.stopping) return; // 이전 연결의 늦은 응답 · 종료 중
      // mqtt.js 5: SUBACK 거부는 err.packet(SUBACK)이 붙은 오류. 패킷 없는 오류는 연결이 끊겨 응답을 못 받은 것 — 다음 connect 에서 다시 구독
      const refused = err ? Boolean(err.packet && err.packet.granted) : !granted || granted.some((g) => g.qos > 2);
      if (err && !refused) {
        this.cmdSub = 'off';
        this.log('debug', `[mqtt] subscribe ${filter} not completed: ${err.message}`);
        return;
      }
      if (!refused) {
        if (this.subRefusals) this.log('info', `[mqtt] subscribed ${filter} after ${this.subRefusals} refusal(s)`);
        this.cmdSub = 'subscribed';
        this.subRefusals = 0;
        return;
      }
      this.cmdSub = 'refused';
      this.counters.subscribeRefused++;
      const n = ++this.subRefusals;
      const reconnect = n <= SUB_RECONNECT_TRIES;
      const delay = reconnect ? this.subRetryMs * 2 ** (n - 1) : this.subRetryMaxMs;
      const why = err ? err.message : `granted ${JSON.stringify(granted)}`;
      this.log(
        'error',
        `[mqtt] subscribe ${filter} refused (${why}) — commands are not received; ` +
          (reconnect
            ? `reconnecting in ${delay / 1000}s for a fresh authorization (${n}/${SUB_RECONNECT_TRIES}; EMQX may not have loaded its ACL yet)`
            : `retrying in ${Math.round(delay / 1000)}s on this connection — check the EMQX ACL`),
      );
      clearTimeout(this.subTimer);
      this.subTimer = setTimeout(() => {
        this.subTimer = null;
        if (gen !== this.mqttGen || this.stopping || !client.connected) return; // 그 사이 끊겼으면 다음 connect 가 다시 구독
        if (reconnect) this.reconnectForAuth(gen);
        else this.subscribeCmd();
      }, delay);
    });
  }

  // 새 연결로 다시 붙는다(연결별 인가 캐시를 비우려고). 정상 DISCONNECT 라 LWT(브리지 offline)는 나가지 않는다.
  // mqtt.js end() 는 미확인 QoS1 이 남아 있으면 비워질 때까지 기다리고, 그 사이 연결이 죽으면 끝나지 않는다 → 비었을 때만 정상 종료.
  // RECONNECT_DRAIN_MS 안에 안 비면 소켓만 닫고 mqtt.js 자동 재연결(reconnectPeriod)에 맡긴다 — 미확인 QoS1 을 보관했다가 새 연결에서
  // 다시 보낸다(이때는 브로커가 LWT 를 낼 수 있음). end(true)+reconnect() 는 저장소를 새로 만들어 그 메시지를 잃고 outgoing 에 영영 남긴다
  reconnectForAuth(gen, waited = 0) {
    const client = this.mqtt;
    if (gen !== this.mqttGen || this.stopping || !client.connected) return;
    const unacked = Object.keys(client.outgoing || {}).length;
    if (unacked && waited < this.reconnectDrainMs) {
      this.subTimer = setTimeout(() => {
        this.subTimer = null;
        this.reconnectForAuth(gen, waited + RECONNECT_DRAIN_POLL_MS);
      }, RECONNECT_DRAIN_POLL_MS);
      return;
    }
    this.counters.authReconnects++;
    this.authReconnecting = true;
    if (unacked) {
      this.log('warn', `[mqtt] reconnecting for a fresh authorization (forced: ${unacked} unacknowledged — the broker may publish the LWT)`);
      client.stream.destroy();
      return;
    }
    this.log('warn', '[mqtt] reconnecting for a fresh authorization');
    client.end(false, () => client.reconnect()); // 종료(stop) 중이어도 다시 붙는다 — stop() 이 새 연결로 offline 을 낸다
  }

  waitForConnect(ms) {
    return new Promise((resolve) => {
      const onConnect = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.mqtt.removeListener('connect', onConnect);
        resolve(false);
      }, ms);
      this.mqtt.once('connect', onConnect);
    });
  }

  // 연결돼 있고 끊는 중(end — 재연결을 위해 끊는 중 포함)이 아님. 끊는 중에 publish 하면 mqtt.js 가 'client disconnecting' 오류를 낸다
  mqttReady() {
    return Boolean(this.mqtt && this.mqtt.connected && !this.mqtt.disconnecting);
  }

  publish(topic, obj, opts) {
    if (!this.mqttReady()) return false;
    this.mqtt.publish(topic, typeof obj === 'string' ? obj : JSON.stringify(obj), opts);
    this.counters.published++;
    return true;
  }

  bridgeStatus() {
    return {
      online: true,
      opcua: this.link.state,
      devices: this.caches.size,
      monitored: this.link.monitored || 0,
      pollMs: this.cfg.opcua.pollMs,
      version: this.version,
      ts: new Date(this.now()).toISOString(),
    };
  }

  publishBridgeStatus() {
    if (this.stopped) return; // 종료 뒤에는 stop() 의 offline 이 마지막
    const s = this.bridgeStatus();
    if (this.publish(this.cfg.mqtt.bridgeTopic, s, { qos: 1, retain: true })) this.sentMonitored = s.monitored;
  }

  // 매 폴링 주기(읽기 반영 뒤 — 읽기 실패·건너뜀이어도): 바뀐 status, 그리고 알려진 전 설비의 data(ts = 주기 경계, 같은 ts = 같은 시각의 샘플).
  // MQTT_DATA_ON_CHANGE 면 data 는 바뀐 설비만. MQTT 가 끊긴 동안의 주기는 건너뛴다(밀린 주기를 몰아 보내지 않음, 바뀐 status 는 남겨 둠)
  onTick(at) {
    this.lastTickAt = at;
    if (this.stopped || !this.mqttReady()) return 0;
    const m = this.cfg.mqtt;
    // 연결 직후 발행한 브리지 상태는 첫 읽기 전이라 monitored 가 0 — 읽은 변수 수가 바뀌면 다시
    if ((this.link.monitored || 0) !== this.sentMonitored) this.publishBridgeStatus();
    let n = this.flushStatus(at);
    for (const c of this.caches.values()) {
      // 필드 값을 받기 전 설비는 내지 않는다 — 기동 직후 OPC UA 에 못 붙어 BAD 로 표시만 된 설비가 빈 values 로
      // 잔류된 마지막 값(브리지 재시작 전 발행분)을 매 주기 덮지 않게. 그 상태는 status 토픽으로 나간다
      if (!c.hasData) continue;
      if (m.dataOnChange && !c.dirtyData) continue;
      c.dirtyData = false;
      this.publish(this.t.data(c.tag), c.dataPayload(at), { qos: m.dataQos, retain: m.dataRetain });
      n++;
    }
    this.lastFlush = this.now();
    return n;
  }

  // 바뀐 status(online/quality/error)만 — 드물고 중요하므로 주기를 기다리지 않을 때도 쓴다. MQTT 가 끊겨 있으면 남겨 두었다가 연결 뒤에
  flushStatus(now = this.now()) {
    if (this.stopped || !this.mqttReady()) return 0;
    let n = 0;
    for (const c of this.caches.values()) {
      if (!c.dirtyStatus) continue;
      c.dirtyStatus = false;
      this.publish(this.t.status(c.tag), c.statusPayload(now), { qos: 1, retain: true });
      n++;
    }
    return n;
  }

  onMessage(topic, payload, packet) {
    const now = this.now();
    const cc = this.cfg.commands;
    const cmd = parseCommand({
      prefix: this.cfg.mqtt.prefix,
      topic,
      payload,
      retain: Boolean(packet && packet.retain),
      now,
      tags: this.tags,
      fields: this.fields,
      maxAgeS: cc.maxAgeS,
      maxSkewS: cc.maxSkewS,
    });
    if (cmd.action === 'ignore') {
      this.counters.ignored++;
      if (cmd.reason === 'retained command') {
        // 잔류 명령은 실행하지 않고 브로커에서 지운다(빈 잔류 메시지 = 삭제)
        this.log('warn', `[cmd] retained command on ${topic} ignored and cleared`);
        this.publish(topic, '', { qos: 1, retain: true });
        this.counters.retainedCleared++;
      }
      return;
    }
    if (cmd.action === 'write' && this.stopping) {
      this.counters.rejected++;
      this.publishResult({ ...cmd, ok: false, status: 'BadShutdown', error: 'bridge is shutting down — not written' });
      return;
    }
    if (cmd.action === 'reject') {
      this.counters.rejected++;
      this.log('warn', `[cmd] ${cmd.tag} ${cmd.key ?? '?'} rejected: ${cmd.status} ${cmd.error}`);
      this.publishResult({ ...cmd, ok: false });
      return;
    }
    const k = `${cmd.tag}|${cmd.requestId}`;
    const prev = this.seen.get(k);
    if (prev) {
      this.counters.duplicates++;
      this.log('info', `[cmd] duplicate ${k} ${prev.result ? '→ previous result re-sent' : '(in progress)'}`);
      if (prev.result) this.publish(this.t.result(cmd.tag), prev.result, { qos: 1 });
      return;
    }
    this.seen.set(k, { exp: now + cc.dedupeS * 1000, result: null });
    this.enqueue({ ...cmd, deadline: cmd.tsMs + cc.maxAgeS * 1000 }, k);
  }

  // 설비별 순차 실행(같은 설비의 쓰기 순서 보장), 대기열 초과는 거부
  enqueue(cmd, k) {
    let q = this.queues.get(cmd.tag);
    if (!q) this.queues.set(cmd.tag, (q = { depth: 0, tail: Promise.resolve() }));
    if (q.depth >= this.cfg.commands.queuePerDevice) {
      this.counters.rejected++;
      this.finish(k, { ...cmd, ok: false, status: 'BadTooManyOperations', error: 'device command queue full — not written' });
      return;
    }
    q.depth++;
    this.counters.commands++;
    q.tail = q.tail
      .then(() => this.execute(cmd))
      .then((res) => this.finish(k, res))
      .catch((err) => this.finish(k, { ...cmd, ok: false, status: 'BadInternalError', error: err.message }))
      .finally(() => q.depth--);
  }

  async execute(cmd) {
    const cc = this.cfg.commands;
    if (cmd.deadline !== undefined && this.now() > cmd.deadline) {
      this.counters.expired++;
      return { ...cmd, ok: false, status: 'BadRequestTimeout', error: `expired while queued (older than ${cc.maxAgeS}s) — not written` };
    }
    const gk = `${cmd.tag}|${cmd.key}`;
    const nodeId = this.nodeIdOf(cmd.tag, cmd.key);
    const to = this.cfg.opcua.writeTimeoutMs;
    const type = this.fields[cmd.key].dataType;

    // 노드의 실제 DataType(링크가 연결마다 처음 쓸 때 읽어 둔다). 못 읽었거나 기대와 다르면 아무것도 쓰지 않는다
    const node = await this.link.dataTypeOf(nodeId, to);
    if (node.status) {
      const why = node.status === 'BadNodeIdUnknown' ? `${cmd.key} is not on ${cmd.tag} (no such OPC UA node)` : `node DataType not read (${node.status})`;
      return { ...cmd, ok: false, status: node.status, error: `${why} — not written` };
    }
    if (node.dataType !== type) {
      this.log('error', `[cmd] ${nodeId} is ${node.dataType} on the server, profile expects ${type} — check that Node-RED and the bridge use the same profiles.json`);
      return { ...cmd, ok: false, status: 'BadTypeMismatch', error: `OPC UA node is ${node.dataType}, profile expects ${type} — not written` };
    }

    if (!cmd.pulseMs) {
      if (!cmd.internal) this.guards.delete(gk); // 소비자가 레벨로 직접 다루기 시작 → 펄스 감시 해제
      const st = await this.link.write(nodeId, type, cmd.value, to);
      const res = { ...cmd, ok: st === 'Good', status: st };
      if (st !== 'Good' && !NOT_APPLIED.has(st)) res.error = 'outcome unknown — the value may still be applied';
      return res;
    }

    const first = await this.link.write(nodeId, type, true, to);
    const writes = [{ value: true, status: first }];
    if (NOT_APPLIED.has(first)) return { ...cmd, ok: false, status: first, writes };
    if (first === 'Good') await sleep(cmd.pulseMs);
    // true 가 Good 이 아니어도(시간 초과·통신 오류) 늦게 적용될 수 있으므로 반드시 false 로 되돌린다
    let reset = await this.resetBit(nodeId, writes, PULSE_RESET_TRIES);
    let tReset = this.now();
    let verified;
    if (reset === 'Good' && cc.verifyMs > 0) {
      verified = await this.verifyFalse(cmd.tag, cmd.key, tReset);
      if (verified === false) {
        reset = await this.resetBit(nodeId, writes, 1);
        tReset = this.now();
        verified = reset === 'Good' ? await this.verifyFalse(cmd.tag, cmd.key, tReset) : false;
      }
      if (verified === false) this.counters.verifyFailed++;
    }
    if (cc.guardS > 0) this.guards.set(gk, { requestId: cmd.requestId, since: tReset, until: tReset + cc.guardS * 1000, resets: 0 });

    if (first !== 'Good') {
      return { ...cmd, ok: false, status: first, writes, verified, error: `true write outcome unknown (${first}); reset to false: ${reset}` };
    }
    if (reset !== 'Good') {
      this.log('error', `[cmd] ${cmd.tag} ${cmd.key} pulse reset failed (${reset}) — bit may remain 1`);
      return { ...cmd, ok: false, status: reset, writes, verified, error: 'pulse reset to false failed — bit may remain 1' };
    }
    if (verified === false) {
      this.log('error', `[cmd] ${cmd.tag} ${cmd.key} still reads 1 after reset — check PLC`);
      return { ...cmd, ok: false, status: 'BadUnexpectedError', writes, verified, error: 'bit read back as 1 after reset — check PLC' };
    }
    return { ...cmd, ok: true, status: 'Good', writes, verified }; // verified=null: 확인할 새 폴링을 받지 못함
  }

  async resetBit(nodeId, writes, tries) {
    let st = 'BadUnexpectedError';
    for (let i = 0; i < tries; i++) {
      if (i) await sleep(1000);
      st = await this.link.write(nodeId, 'Boolean', false, this.cfg.opcua.writeTimeoutMs);
      writes.push({ value: false, status: st });
      if (st === 'Good') break;
    }
    return st;
  }

  // 되돌린 뒤의 PLC 읽기에서 비트를 확인한다. true: 0 확인 · false: 여전히 1 · null: 시간 안에 확인할 읽기 없음(오프라인 등)
  // 되돌린 뒤 처음 끝난 Modbus 읽기 주기(l1)는 쓰기 전에 읽은 블록을 포함할 수 있다 → 그 다음 주기(l1 보다 늦게 끝남 = 쓰기 뒤에 시작)로 판단.
  // _LastUpdate 는 Node-RED 의 Modbus 읽기 완료 시각이라 OPC UA 폴링 주기와 Node-RED 폴링 주기가 달라도 맞다
  async verifyFalse(tag, key, after) {
    const c = this.caches.get(tag);
    const end = this.now() + this.cfg.commands.verifyMs;
    let l1 = 0;
    while (this.now() < end) {
      const lp = c.lastPollMs();
      if (lp > after && c.quality() !== 'BAD') {
        if (!l1) l1 = lp;
        else if (lp > l1) return c.values[key] !== true;
      }
      await sleep(VERIFY_POLL_MS);
    }
    return null;
  }

  // 펄스 뒤 CMD_GUARD_S 동안: 그 비트가 새 폴링에서 1 로 읽히면(늦게 도착한 true 재전송 등) false 를 다시 쓴다
  guardTick() {
    if (this.stopping || this.link.state !== 'connected') return;
    const now = this.now();
    for (const [gk, g] of this.guards) {
      if (now > g.until) {
        this.guards.delete(gk);
        continue;
      }
      const [tag, key] = gk.split('|');
      const c = this.caches.get(tag);
      const q = this.queues.get(tag);
      if (!c || (q && q.depth > 0) || g.resets >= PULSE_RESET_TRIES) continue;
      if (c.values[key] !== true || c.quality() !== 'GOOD' || c.lastPollMs() <= g.since) continue;
      g.resets++;
      this.counters.guardResets++;
      this.log('error', `[guard] ${tag} ${key} reads 1 after pulse ${g.requestId} — writing false (${g.resets}/${PULSE_RESET_TRIES})`);
      this.enqueue({ tag, key, value: false, requestId: `${g.requestId}#guard${g.resets}`, internal: true }, null);
    }
  }

  finish(k, res) {
    const payload = this.publishResult(res);
    const s = k && this.seen.get(k);
    if (s) s.result = payload;
    this.log(res.ok ? 'info' : 'warn', `[cmd] ${res.tag} ${res.key}=${res.value}${res.pulseMs ? ` pulse ${res.pulseMs}ms` : ''} (${res.requestId}) → ${res.status}`);
  }

  publishResult(res) {
    const payload = resultPayload(res, this.now());
    this.publish(this.t.result(res.tag), payload, { qos: 1 });
    return payload;
  }

  sweep() {
    const now = this.now();
    for (const [k, v] of this.seen) if (v.result && v.exp < now) this.seen.delete(k);
  }

  start() {
    this.guardTimer = setInterval(() => this.guardTick(), GUARD_TICK_MS);
    this.sweepTimer = setInterval(() => this.sweep(), 30_000);
    this.sweepTimer.unref();
  }

  // 정상 종료: 새 명령 거절 → 실행 중 명령(펄스 되돌리기 포함) 마무리 → 브리지 offline 발행(비정상 종료는 LWT)
  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    clearTimeout(this.subTimer);
    this.subTimer = null;
    if (this.mqttReady()) this.mqtt.unsubscribe(this.t.cmdFilter);
    const tails = [...this.queues.values()].map((q) => q.tail);
    let timer;
    const drained = await Promise.race([
      Promise.all(tails).then(() => true),
      new Promise((r) => (timer = setTimeout(() => r(false), this.cfg.commands.drainS * 1000))),
    ]);
    clearTimeout(timer);
    if (!drained) this.log('error', '[bridge] stop: commands still running after drain timeout');
    this.stopped = true;
    clearTimeout(this.republishTimer);
    clearInterval(this.guardTimer);
    clearInterval(this.sweepTimer);
    // 인가를 새로 받으려고 다시 연결하는 중이면 새 연결을 잠시 기다린다 — 그대로 끝내면 offline 도 LWT 도 나가지 않아 잔류 상태가 online 으로 남는다
    if (this.mqtt && this.authReconnecting && !this.mqttReady()) await this.waitForConnect(this.authReconnectWaitMs);
    if (this.mqttReady()) {
      await new Promise((resolve) =>
        this.mqtt.publish(this.cfg.mqtt.bridgeTopic, JSON.stringify({ ...this.bridgeStatus(), online: false, opcua: 'stopped' }), { qos: 1, retain: true }, () => resolve()),
      );
    }
  }

  health() {
    const mqttUp = Boolean(this.mqtt && this.mqtt.connected);
    let good = 0;
    for (const c of this.caches.values()) if (c.quality() === 'GOOD') good++;
    return {
      // 명령 구독이 거부된 동안도 not ok — 데이터는 나가도 명령을 못 받는다
      ok: mqttUp && this.link.state === 'connected' && !this.stopping && this.cmdSub !== 'refused',
      mqtt: mqttUp ? 'connected' : 'disconnected',
      cmdSub: this.cmdSub,
      opcua: this.link.state,
      devices: this.caches.size,
      good,
      monitored: this.link.monitored || 0,
      guards: this.guards.size,
      data: this.cfg.mqtt.dataOnChange ? 'changed devices per poll' : 'all devices per poll',
      lastTick: this.lastTickAt ? new Date(this.lastTickAt).toISOString() : null,
      lastFlush: this.lastFlush ? new Date(this.lastFlush).toISOString() : null,
      poll: this.link.pollStats || null,
      dataAgeMs: this.link.dataAge ? this.link.dataAge() : null,
      counters: { ...this.counters, ...(this.link.counters || {}) },
    };
  }
}

module.exports = { Bridge, NOT_APPLIED };
