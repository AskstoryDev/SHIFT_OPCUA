// ─ OPC UA 연결: Node-RED OPC UA 서버(iiot Flex Server)를 고정 주기 Read 로 폴링 + 쓰기 ─────────────
// NodeId  ns=<OPCUA_NAMESPACE_INDEX>;s=<ROOT>.<PROCESS>.<TAG>.<FIELD|_Online|_Quality|_LastUpdate|_Error>
// 폴링    OPCUA_POLL_MS(기본 1초) 경계마다 설비 필드 + 상태 변수 4개 전부를 Read(설비 단위로 1000개 안팎씩 나눠 동시에) → 반영 → onTick(경계 시각).
//         값이 그대로여도 매 주기 읽는다(구독처럼 바뀐 것만 오지 않음) — 한 번의 Read 결과라 설비 값이 같은 시점
// 복구    node-opcua 자동 재연결(세션 복원). 성공한 읽기 없이 OPCUA_STALL_S → stalled(설비 UNCERTAIN, 쓰기 거절),
//         OPCUA_WATCHDOG_S → 클라이언트를 버리고 처음부터 다시 연결
// 쓰기    노드의 DataType 속성을 처음 쓸 때 읽어 두고(연결이 끊기거나 바뀌면 다시 읽음) 그 타입의 Variant 로 쓴다
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const opcua = require('node-opcua');
const { Poller, withTimeout } = require('./poller');

const STATUS_VARS = ['_Online', '_Quality', '_LastUpdate', '_Error'];
const READ_CHUNK = 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 읽기 대상 목록: [{ tag, key, nodeId }]
function buildItems(devices, profiles, map, { namespaceIndex, root, process: proc }) {
  const items = [];
  for (const dev of devices) {
    const base = `ns=${namespaceIndex};s=${root}.${proc}.${dev.tag}`;
    for (const f of map.fieldsOf(dev, profiles)) items.push({ tag: dev.tag, key: f.key, nodeId: `${base}.${f.key}` });
    for (const k of STATUS_VARS) items.push({ tag: dev.tag, key: k, nodeId: `${base}.${k}` });
  }
  return items;
}

// node-opcua 2.81(서버)과 같은 OpenSSL 3 문제를 피하려고 클라이언트 인증서도 미리 만든다(SAN 이 같으면 유지)
function ensureCertificate(cfg, log) {
  const cert = path.join(cfg.pkiDir, 'own/certs/certificate.pem');
  const key = path.join(cfg.pkiDir, 'own/private/private_key.pem');
  const gen = process.env.GEN_CERT_SCRIPT || path.join(__dirname, '..', '..', 'nodered', 'tools', 'gen-opcua-cert.sh');
  if (fs.existsSync(gen)) {
    const out = execFileSync('sh', [gen, cfg.pkiDir, cfg.applicationUri, require('os').hostname(), 'localhost'], { stdio: 'pipe' });
    log('debug', String(out).trim());
  }
  if (!fs.existsSync(cert) || !fs.existsSync(key)) throw new Error(`client certificate missing in ${cfg.pkiDir} (gen-opcua-cert.sh not found)`);
  return { cert, key };
}

class OpcuaLink {
  // onValue(item, { value, status, sourceTimestamp }) — 읽은 값마다, onTick(at) — 매 주기 반영 뒤(읽기 실패·건너뜀이어도)
  // onState('connected'|'stalled'|'disconnected'|'connecting', reason)
  constructor({ cfg, items, log, onValue, onState, onTick = () => {} }) {
    this.cfg = cfg;
    this.items = items;
    this.log = log;
    this.onValue = onValue;
    this.onState = onState;
    this.state = 'disconnected';
    this.client = null;
    this.session = null;
    this.lastActivity = 0;
    this.monitored = 0; // 마지막 읽기에서 서버에 있는 변수 수(BadNodeIdUnknown 제외)
    this.stopped = false;
    this.restarting = null;
    this.inConnectLoop = false;
    this.stateSince = Date.now();
    this.counters = { reconnects: 0, restarts: 0, writes: 0, writeErrors: 0 };
    this.ages = new Array(512).fill(NaN);
    this.ageIdx = 0;
    this.failStreak = 0;
    this.missingLogged = false;
    this.types = new Map(); // nodeId → DataType 이름(쓰기용). 연결이 끊기거나 바뀌면 비운다
    // 요청 본문은 한 번만 만든다(매 초 3,103개). 한 설비가 두 요청에 나뉘면 그 사이 Modbus 읽기가 끼어 서로 다른 시점의 값이
    // 섞일 수 있으므로 설비 단위로 자른다(각 Read 는 서버에서 한 번에 처리된다)
    this.chunks = [];
    let part = [];
    for (let i = 0; i < items.length; ) {
      let j = i;
      while (j < items.length && items[j].tag === items[i].tag) j++;
      if (part.length && part.length + (j - i) > READ_CHUNK) {
        this.chunks.push(part);
        part = [];
      }
      part.push(...items.slice(i, j));
      i = j;
    }
    if (part.length) this.chunks.push(part);
    this.chunks = this.chunks.map((p) => ({ items: p, nodes: p.map((it) => ({ nodeId: it.nodeId, attributeId: opcua.AttributeIds.Value })) }));
    this.poller = new Poller({
      periodMs: cfg.pollMs,
      canRead: () => (this.state === 'connected' || this.state === 'stalled') && Boolean(this.session),
      read: () => this.readAll(),
      onResult: (r) => this.apply(r),
      onError: (err) => this.pollFailed(err),
      onTick,
    });
  }

  get pollStats() {
    return { pollMs: this.cfg.pollMs, readTimeoutMs: this.poller.readTimeoutMs, lastReadMs: this.poller.lastReadMs, ...this.poller.counters };
  }

  dataAge() {
    const a = this.ages.filter((x) => !Number.isNaN(x)).sort((x, y) => x - y);
    if (!a.length) return null;
    return { p50: a[a.length >> 1], p95: a[Math.floor(a.length * 0.95)], max: a[a.length - 1] };
  }

  setState(state, reason) {
    if (this.state === state) return;
    this.state = state;
    this.stateSince = Date.now();
    this.log(state === 'connected' ? 'info' : 'warn', `[opcua] ${state}${reason ? ' — ' + reason : ''}`);
    this.onState(state, reason);
  }

  async start() {
    this.stopped = false;
    const { cert, key } = ensureCertificate(this.cfg, this.log); // 실패하면 예외 → 프로세스 종료(server.js)
    this.certFiles = { cert, key };
    this.watchdog = setInterval(() => this.checkWatchdog(), 1000);
    this.watchdog.unref();
    this.poller.start(); // 연결 전에도 주기는 돈다(읽기는 연결된 뒤부터)
    await this.connectLoop();
  }

  async connectLoop() {
    this.inConnectLoop = true;
    let delay = 1000;
    try {
      while (!this.stopped) {
        try {
          await this.connectOnce();
          return;
        } catch (err) {
          if (this.stopped) return;
          this.log('warn', `[opcua] connect failed: ${err.message} — retry in ${delay / 1000}s`);
          await this.teardown();
          this.setState('disconnected', 'connect failed'); // 사유 문구를 고정 — 재시도마다 설비 상태를 다시 발행하지 않게
          await sleep(delay);
          delay = Math.min(delay * 2, 15000);
        }
      }
    } finally {
      this.inConnectLoop = false;
    }
  }

  // 핸들러는 모두 '지금 쓰는' client/session 인지 확인한다 — 버린 세션의 늦은 이벤트(예: 닫기 실패 뒤
  // session_closed)가 새 연결 상태를 뒤집지 않게
  async connectOnce() {
    const c = this.cfg;
    this.setState('connecting');
    const client = opcua.OPCUAClient.create({
      applicationName: 'saehan-opcua-client',
      applicationUri: c.applicationUri,
      securityMode: opcua.MessageSecurityMode[c.securityMode],
      securityPolicy: opcua.SecurityPolicy[c.securityPolicy],
      endpointMustExist: false,
      keepSessionAlive: true,
      requestedSessionTimeout: 60_000,
      // 연결된 뒤 끊기면 node-opcua 가 무한 재시도(세션 복원). 최초 연결은 아래 20초 제한 + connectLoop 재시도
      connectionStrategy: { maxRetry: -1, initialDelay: 1000, maxDelay: 10_000 },
      certificateFile: this.certFiles.cert,
      privateKeyFile: this.certFiles.key,
      clientCertificateManager: new opcua.OPCUACertificateManager({
        rootFolder: c.pkiDir,
        automaticallyAcceptUnknownCertificate: c.trustServer,
      }),
    });
    this.client = client;
    const current = () => this.client === client && !this.stopped;
    client.on('connection_lost', () => {
      if (!current()) return;
      this.counters.reconnects++;
      this.types.clear(); // 서버가 재시작되면 주소공간이 바뀌었을 수 있다
      this.setState('disconnected', 'connection lost');
    });
    client.on('connection_reestablished', () => {
      if (!current()) return;
      this.log('info', '[opcua] connection re-established — polling resumes');
      this.types.clear();
      this.lastActivity = Date.now();
      this.setState('connected');
    });
    client.on('backoff', (n, d) => current() && this.log('debug', `[opcua] backoff #${n} ${d}ms`));

    await withTimeout(client.connect(c.endpoint), 20_000, 'connect');
    const identity = c.user
      ? { type: opcua.UserTokenType.UserName, userName: c.user, password: c.password }
      : { type: opcua.UserTokenType.Anonymous };
    const session = await withTimeout(client.createSession(identity), 15_000, 'createSession');
    if (!current()) throw new Error('superseded');
    this.session = session;
    session.on('session_closed', () => {
      if (this.session !== session || this.stopped) return;
      this.setState('disconnected', 'session closed');
    });
    session.on('keepalive_failure', () => this.session === session && this.log('warn', '[opcua] session keepalive failure'));

    this.lastActivity = Date.now();
    this.log('info', `[opcua] ${c.endpoint} — polling ${this.items.length} variables every ${c.pollMs}ms`);
    this.setState('connected'); // 다음 주기 경계부터 읽는다
  }

  async readAll() {
    const session = this.session;
    const parts = await Promise.all(this.chunks.map((ch) => session.read(ch.nodes)));
    return { session, parts };
  }

  // 한 번의 폴링 결과 반영 — 그 사이 세션이 바뀌었으면 버린다
  apply({ session, parts }) {
    if (this.session !== session || this.stopped) return;
    const now = Date.now();
    let present = 0;
    const missing = [];
    parts.forEach((dvs, i) => {
      const items = this.chunks[i].items;
      dvs.forEach((dv, j) => {
        const item = items[j];
        if (dv.statusCode && dv.statusCode.name === 'BadNodeIdUnknown') missing.push(item.nodeId);
        else present++;
        // 데이터 나이(읽은 시각 − PLC 값 시각) 표본: /healthz 의 dataAgeMs
        const src = dv.sourceTimestamp;
        if (src instanceof Date && item.key[0] !== '_' && (j & 15) === 0) this.ages[this.ageIdx++ % this.ages.length] = now - src.getTime();
        this.onValue(item, {
          value: dv.value ? dv.value.value : null,
          status: dv.statusCode ? dv.statusCode.name : 'Good',
          sourceTimestamp: dv.sourceTimestamp || null,
        });
      });
    });
    this.monitored = present;
    if (missing.length && !this.missingLogged) {
      this.missingLogged = true;
      this.log('warn', `[opcua] ${missing.length} variables not on server (wrong namespace/root or device not on server?) e.g. ${missing.slice(0, 3).join(', ')}`);
    }
    if (this.failStreak) this.log('info', `[opcua] poll recovered after ${this.failStreak} failed reads`);
    this.failStreak = 0;
    this.activity();
  }

  pollFailed(err) {
    this.failStreak++;
    // 처음, 그리고 30번마다만 기록(매 초 같은 오류로 로그가 넘치지 않게)
    if (this.failStreak === 1 || this.failStreak % 30 === 0) this.log('warn', `[opcua] poll read failed (${this.failStreak}x): ${err.message}`);
    // 세션이 서버에서 사라졌는데 연결은 살아 있으면 node-opcua 재연결이 일어나지 않는다 → 3번 연속이면 바로 새로 연결(감시견 30초를 기다리지 않음)
    if (this.failStreak >= 3 && /BadSession/.test(err.message)) this.restart(`session invalid (${err.message})`);
  }

  // 성공한 읽기 — 무소식(stalled) 상태였다면 복귀
  activity() {
    this.lastActivity = Date.now();
    if (this.state === 'stalled') this.setState('connected', 'data resumed');
  }

  // 1초마다: 성공한 읽기 없이 OPCUA_STALL_S → stalled(설비 UNCERTAIN, 쓰기 거절), OPCUA_WATCHDOG_S → 클라이언트 재생성,
  // node-opcua 자체 재연결이 2×WATCHDOG 동안 안 되면 → 재생성
  checkWatchdog() {
    if (this.stopped || this.restarting || this.inConnectLoop) return;
    const now = Date.now();
    if (this.state === 'disconnected' && this.client && now - this.stateSince > this.cfg.watchdogS * 2000) {
      this.restart(`not reconnected for ${Math.round((now - this.stateSince) / 1000)}s`);
      return;
    }
    if ((this.state !== 'connected' && this.state !== 'stalled') || !this.lastActivity) return;
    const idle = now - this.lastActivity;
    if (idle > this.cfg.watchdogS * 1000) this.restart(`no successful read for ${Math.round(idle / 1000)}s`);
    else if (this.state === 'connected' && idle > this.cfg.stallS * 1000) this.setState('stalled', `no successful read for ${Math.round(idle / 1000)}s`);
  }

  restart(reason) {
    if (this.restarting || this.stopped) return;
    this.log('warn', `[opcua] restarting client — ${reason}`);
    this.counters.restarts++;
    this.restarting = (async () => {
      await this.teardown();
      this.setState('disconnected', 'client restart');
      await this.connectLoop();
    })().finally(() => (this.restarting = null));
  }

  async teardown() {
    const client = this.client;
    const session = this.session;
    // 먼저 참조를 끊어 이후의 이벤트(닫기 실패 뒤 session_closed 등)는 모두 무시되게
    this.client = null;
    this.session = null;
    this.monitored = 0;
    this.types.clear();
    this.poller.reset(); // 끝나지 않은 읽기가 남아 있어도 새 연결에서 바로 읽게
    this.lastActivity = 0;
    if (session) await withTimeout(session.close(true), 5000, 'session.close').catch(() => {});
    if (client) await withTimeout(client.disconnect(), 5000, 'disconnect').catch(() => {});
  }

  async stop() {
    this.stopped = true;
    this.poller.stop();
    clearInterval(this.watchdog);
    await this.teardown();
    this.setState('disconnected', 'stopped');
  }

  // 노드의 DataType 이름(Boolean·UInt16·UInt32·Double …). 반환: { dataType } | { status } — status 면 아무것도 쓰지 않은 것
  async dataTypeOf(nodeId, timeoutMs) {
    if (this.state !== 'connected' || !this.session) return { status: 'BadNotConnected' };
    const hit = this.types.get(nodeId);
    if (hit) return { dataType: hit };
    const session = this.session;
    try {
      const dv = await withTimeout(session.read({ nodeId, attributeId: opcua.AttributeIds.DataType }), timeoutMs, 'read DataType');
      const sc = dv.statusCode ? dv.statusCode.name : 'Good';
      if (sc !== 'Good') return { status: sc };
      const id = dv.value && dv.value.value; // DataType 노드 NodeId — 기본 타입은 ns=0;i=<DataType 번호>
      const name = id && id.namespace === 0 && typeof id.value === 'number' ? opcua.DataType[id.value] : undefined;
      if (!name) {
        this.log('warn', `[opcua] ${nodeId} DataType ${id ? id.toString() : '?'} is not a built-in type`);
        return { status: 'BadTypeMismatch' };
      }
      if (this.session === session) this.types.set(nodeId, name);
      return { dataType: name };
    } catch (err) {
      this.log('warn', `[opcua] read DataType ${nodeId} failed: ${err.message}`);
      return { status: err.timeout ? 'BadTimeout' : 'BadCommunicationError' };
    }
  }

  // 값 쓰기(dataType = dataTypeOf 로 확인한 타입 이름). 반환: StatusCode 이름(Good, BadNotWritable …)
  async write(nodeId, dataType, value, timeoutMs) {
    if (this.state !== 'connected' || !this.session) return 'BadNotConnected';
    const dt = opcua.DataType[dataType];
    if (typeof dt !== 'number') return 'BadTypeMismatch';
    this.counters.writes++;
    try {
      const sc = await withTimeout(
        this.session.write({
          nodeId,
          attributeId: opcua.AttributeIds.Value,
          value: { value: { dataType: dt, value } },
        }),
        timeoutMs,
        'write',
      );
      return sc.name;
    } catch (err) {
      this.counters.writeErrors++;
      this.log('warn', `[opcua] write ${nodeId} failed: ${err.message}`);
      return err.timeout ? 'BadTimeout' : 'BadCommunicationError';
    }
  }
}

module.exports = { OpcuaLink, buildItems, STATUS_VARS, withTimeout };
