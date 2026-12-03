// ─ 레지스트리의 N대 설비 = N개 Modbus TCP 서버(slave) + 공용 스캔 루프 ─────────────────────
// 설비마다 독립 리스너(레지스트리 IP:502 또는 포트)와 독립 D 메모리. 스캔은 단조 시계 기반 setInterval 하나.
'use strict';

const http = require('http');
const { execFileSync } = require('child_process');
const { performance } = require('perf_hooks');
const ModbusRTU = require('modbus-serial');
const { EquipmentModel } = require('./model');
const { blocksOf } = require('../../config/map');

// 벽시계가 아닌 단조 시계(NTP 보정·시계 점프에 영향 없음)
const monoNow = () => performance.timeOrigin + performance.now();
const PANEL_PULSE_MS = 2000; // POST /panel?cmd= 기본 펄스 폭

function modbusError(code, msg) {
  const e = new Error(msg);
  e.modbusErrorCode = code;
  return e;
}

// D(=Holding Register)만 노출. 나머지 FC는 예외 01.
// 콜백형 벡터(인자 3·4개) — 'hung' 장애 중엔 콜백을 부르지 않아 요청이 실제로 응답 없이 매달린다
// (값/Promise 를 돌려주는 방식은 다중 레지스터 읽기에서 라이브러리가 즉시 예외 04 로 답해 버린다).
function makeVector(device) {
  const check = (addr, len) => {
    if (len < 1 || len > 125) throw modbusError(0x03, `illegal quantity ${len}`);
    if (addr + len > 65536) throw modbusError(0x02, `illegal address ${addr}+${len}`);
  };
  const unsupported = () => {
    throw modbusError(0x01, 'only holding registers (D) are mapped');
  };
  const m = () => device.model;
  const run = (cb, fn) => {
    if (device.fault === 'hung') return; // 무응답
    let out;
    try {
      out = fn();
    } catch (err) {
      return cb(err);
    }
    return cb(null, out);
  };
  return {
    getHoldingRegister: (addr, unitID, cb) => run(cb, () => (check(addr, 1), m().mem[addr])),
    getMultipleHoldingRegisters: (addr, len, unitID, cb) =>
      run(cb, () => {
        check(addr, len);
        return Array.from(m().mem.subarray(addr, addr + len));
      }),
    setRegister: (addr, value, unitID, cb) =>
      run(cb, () => {
        check(addr, 1);
        m().writeRegister(addr, value);
      }),
    setRegisterArray: (addr, values, unitID, cb) =>
      run(cb, () => {
        if (values.length > 123) throw modbusError(0x03, `illegal quantity ${values.length}`);
        check(addr, values.length);
        values.forEach((v, i) => m().writeRegister(addr + i, v));
      }),
    getInputRegister: unsupported,
    getMultipleInputRegisters: unsupported,
    getCoil: unsupported,
    getDiscreteInput: unsupported,
    setCoil: unsupported,
  };
}

function selectDevices(cfg, registry) {
  let list = registry.devices;
  if (cfg.deviceFilter) {
    const re = new RegExp(cfg.deviceFilter);
    list = list.filter((d) => re.test(d.tag));
  }
  if (cfg.count) list = list.slice(0, cfg.count);
  if (!list.length) throw new Error('no devices selected (DEVICE_FILTER / SIM_COUNT)');
  return list.map((d) => ({
    reg: d,
    tag: d.tag,
    host: cfg.bindMode === 'ip' ? d.ip : cfg.bindHost,
    port: cfg.bindMode === 'ip' ? d.port || 502 : d.simPort,
  }));
}

// BIND_MODE=ip + ADD_IP_ALIASES: 컨테이너 인터페이스에 설비 IP들을 별칭으로 붙인다(NET_ADMIN 필요).
function addAliases(devices, cfg, log) {
  let added = 0;
  for (const d of devices) {
    try {
      execFileSync('ip', ['addr', 'add', `${d.host}/${cfg.aliasPrefix}`, 'dev', cfg.aliasIface], { stdio: 'pipe' });
      added++;
    } catch (err) {
      const msg = String(err.stderr || err.message);
      if (!/exists/i.test(msg)) throw new Error(`ip addr add ${d.host} failed: ${msg.trim()} (cap_add NET_ADMIN? root?)`);
    }
  }
  log(`[sim] ${added} IP alias(es) added on ${cfg.aliasIface} (/${cfg.aliasPrefix})`);
}

function listen(device, cfg, log) {
  return new Promise((resolve, reject) => {
    const server = new ModbusRTU.ServerTCP(makeVector(device), {
      host: device.host,
      port: device.port,
      unitID: cfg.unitId,
      debug: false,
    });
    device.server = server;
    const onFail = (err) => {
      device.server = null; // 실패한 서버 객체를 남기지 않는다(그래야 다음 'ok' 에서 다시 시도)
      try {
        server._server.close();
      } catch {
        /* not listening */
      }
      reject(new Error(`${device.tag} ${device.host}:${device.port} listen failed: ${err.message}`));
    };
    server.once('serverError', onFail);
    server.once('initialized', () => {
      server.removeListener('serverError', onFail);
      server.on('serverError', (err) => log(`[${device.tag}] server error: ${err.message}`));
      // 끊긴 상위(전원 차단 등)의 반쯤 열린 소켓 정리
      server._server.on('connection', (sock) => {
        sock.setKeepAlive(true, 30000);
        sock.setTimeout(cfg.idleTimeoutMs, () => sock.destroy());
      });
      resolve();
    });
    server.on('socketError', (err) => {
      device.socketErrors++;
      if (device.socketErrors <= 3) log(`[${device.tag}] socket error: ${err.message}`);
    });
    // 방어용: 라이브러리가 'error'를 emit 하는 경로가 생겨도 프로세스가 죽지 않게
    server.on('error', (err) => log(`[${device.tag}] error: ${err.message || err}`));
  });
}

function closeServer(device) {
  return new Promise((resolve) => {
    const s = device.server;
    device.server = null;
    if (!s) return resolve();
    try {
      s.close(() => resolve());
    } catch {
      resolve();
    }
    setTimeout(resolve, 1000).unref();
  });
}

function createSimulator(cfg, { registry, profiles, log = console.log }) {
  const now = monoNow();
  const devices = selectDevices(cfg, registry).map((d) => ({
    ...d,
    model: new EquipmentModel({ device: d.reg, profiles, options: cfg.model, now }),
    server: null,
    fault: null,
    socketErrors: 0,
  }));
  const byTag = new Map(devices.map((d) => [d.tag, d]));
  const timers = [];
  let httpServer = null;

  const connections = (d) => (d.server && d.server.socks ? d.server.socks.size : 0);

  function summary() {
    const s = { devices: devices.length, running: 0, remoteAllowed: 0, remoteSession: 0, dmpErr: 0, warn: 0, fillDone: 0, faults: 0, connections: 0 };
    for (const d of devices) {
      const m = d.model;
      if (m.running) s.running++;
      if (m.remoteAllowed) s.remoteAllowed++;
      if (m.session) s.remoteSession++;
      if (m.get('DMP_ERR')) s.dmpErr++;
      if (['CURRENT_MAX_WARN', 'CURRENT_MIN_WARN', 'RPM_MAX_WARN', 'RPM_MIN_WARN'].some((k) => m.get(k))) s.warn++;
      if (m.lines.some((l) => m.get(l.done))) s.fillDone++;
      if (d.fault) s.faults++;
      s.connections += connections(d);
    }
    return s;
  }

  // 장애 주입: down(리스너 닫고 소켓 끊기) / hung(접속은 되나 무응답) / ok(복구)
  async function setFault(tag, mode) {
    const d = byTag.get(tag);
    if (!d) throw new Error(`unknown device ${tag}`);
    if (!['down', 'hung', 'ok'].includes(mode)) throw new Error(`mode must be down|hung|ok`);
    if (mode === 'down') {
      d.fault = 'down';
      await closeServer(d);
    } else if (mode === 'hung') {
      if (!d.server) await listen(d, cfg, log);
      d.fault = 'hung';
    } else {
      if (!d.server) await listen(d, cfg, log); // 실패하면 fault 상태를 그대로 두고 오류를 돌려준다
      d.fault = null;
    }
    log(`[sim] fault ${tag} → ${mode}`);
    return { tag, fault: d.fault };
  }

  function handleHttp(req, res) {
    const url = new URL(req.url, 'http://x');
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/healthz') return send(200, { ok: true, ...summary() });
    if (url.pathname === '/devices') {
      return send(
        200,
        devices.map((d) => ({ host: d.host, port: d.port, fault: d.fault, connections: connections(d), ...d.model.snapshot() })),
      );
    }
    const m = url.pathname.match(/^\/devices\/([^/]+)$/);
    if (m) {
      const d = byTag.get(decodeURIComponent(m[1]));
      if (!d) return send(404, { error: 'unknown device' });
      return send(200, { host: d.host, port: d.port, fault: d.fault, ...d.model.snapshot() });
    }
    if (url.pathname === '/panel' && req.method === 'POST') {
      // 설비 패널 흉내. remote=0|1: 로컬/원격 선택 스위치(REMOTE_CONTROL_ON)
      //               cmd=on|stop: PLC 쪽 REMOTE ON/STOP 신호 펄스. 폭 ms(기본 2초 — 1초 폴링에 한 번 이상 보이게), ms=0 이면 다음 명령까지 유지
      const q = url.searchParams;
      const d = byTag.get(q.get('tag') || '');
      const remote = q.get('remote');
      const cmd = q.get('cmd');
      const ms = q.get('ms');
      const usage = { error: 'POST /panel?tag=<TAG>&remote=0|1 or POST /panel?tag=<TAG>&cmd=on|stop[&ms=<pulse ms>]' };
      if (!d) return send(400, usage);
      if (remote !== null && cmd === null && ms === null && ['0', '1'].includes(remote)) {
        d.model.setRemoteAllowed(remote === '1');
        log(`[sim] panel ${d.tag} remote → ${remote}`);
        return send(200, { tag: d.tag, remoteAllowed: d.model.remoteAllowed });
      }
      if (cmd !== null && remote === null && ['on', 'stop'].includes(cmd) && (ms === null || /^\d{1,6}$/.test(ms))) {
        const holdMs = ms === null ? PANEL_PULSE_MS : Number(ms);
        d.model.panelCommand(cmd, monoNow(), holdMs);
        log(`[sim] panel ${d.tag} cmd ${cmd}${holdMs ? ` (${holdMs}ms)` : ''}`);
        const m = d.model;
        return send(200, { tag: d.tag, cmd, holdMs, REMOTE_ON: m.get('REMOTE_ON'), REMOTE_STOP: m.get('REMOTE_STOP'), remoteAllowed: m.remoteAllowed, remoteRun: d.reg.remoteRun !== false });
      }
      return send(400, usage);
    }
    if (url.pathname === '/fault' && req.method === 'POST') {
      return setFault(url.searchParams.get('tag'), url.searchParams.get('mode'))
        .then((r) => send(200, r))
        .catch((e) => send(400, { error: e.message }));
    }
    return send(404, {
      error: 'not found',
      paths: ['/healthz', '/devices', '/devices/:tag', 'POST /fault?tag=&mode=down|hung|ok', 'POST /panel?tag=&remote=0|1', 'POST /panel?tag=&cmd=on|stop[&ms=]'],
    });
  }

  async function start() {
    if (cfg.bindMode === 'ip' && cfg.addAliases) addAliases(devices, cfg, log);
    await Promise.all(devices.map((d) => listen(d, cfg, log)));
    timers.push(
      setInterval(() => {
        const t = monoNow();
        for (const d of devices) d.model.tick(t);
      }, cfg.tickMs),
    );
    if (cfg.logEveryS > 0) timers.push(setInterval(() => log(`[sim] ${JSON.stringify(summary())}`), cfg.logEveryS * 1000));
    if (cfg.statusPort) {
      httpServer = http.createServer(handleHttp);
      await new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(cfg.statusPort, '0.0.0.0', resolve);
      });
    }
  }

  async function close() {
    timers.forEach(clearInterval);
    timers.length = 0;
    await Promise.all(devices.map(closeServer));
    if (httpServer) await new Promise((resolve) => httpServer.close(() => resolve()));
  }

  return { devices, start, close, summary, setFault };
}

module.exports = { createSimulator, makeVector, selectDevices, monoNow, blocksOf };
