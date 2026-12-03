// ─ 진입점: 설정·레지스트리 로드 → OPC UA 링크 + MQTT(EMQX) 연결 → 상태 HTTP(/healthz) ─────────────
'use strict';

const http = require('http');
const path = require('path');
const mqtt = require('mqtt');
const { loadConfig } = require('./config');
const { OpcuaLink, buildItems } = require('./opcua');
const { Bridge } = require('./bridge');
const { commandFields } = require('./commands');

const map = require(process.env.SAEHAN_MAP || path.join(__dirname, '..', '..', 'config', 'map.js'));
const version = require('../package.json').version;

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function main() {
  const cfg = loadConfig();
  const minLevel = LEVELS[cfg.logLevel];
  const log = (level, msg) => {
    if (LEVELS[level] < minLevel) return;
    (level === 'error' || level === 'warn' ? console.error : console.log)(`${new Date().toISOString()} ${level.padEnd(5)} ${msg}`);
  };

  const { registry, profiles } = map.loadAll({ registryPath: cfg.registryPath, profilesPath: cfg.profilesPath });
  const devices = map.selectDevices(registry, { filter: cfg.deviceFilter, scope: cfg.scope });
  if (!devices.length) throw new Error('no devices selected (DEVICE_FILTER / SCOPE)');
  const fields = commandFields(cfg.commands.allowedKeys, profiles); // RW 필드가 아니면 기동 실패

  const items = buildItems(devices, profiles, map, cfg.opcua);
  let bridge;
  const link = new OpcuaLink({
    cfg: cfg.opcua,
    items,
    log,
    onValue: (item, dv) => bridge.onValue(item, dv),
    onState: (state, reason) => bridge.onOpcuaState(state, reason),
    onTick: (at) => bridge.onTick(at),
  });
  bridge = new Bridge({ cfg, devices, fields, link, log, version });

  log('info', `[bridge] v${version} devices=${devices.length} items=${items.length} poll=${cfg.opcua.pollMs}ms data=${cfg.mqtt.dataOnChange ? 'on-change' : 'every-poll'} prefix=${cfg.mqtt.prefix} cmdKeys=${cfg.commands.allowedKeys.join(',')}`);

  const client = mqtt.connect(cfg.mqtt.url, {
    clientId: cfg.mqtt.clientId,
    username: cfg.mqtt.user,
    password: cfg.mqtt.password,
    clean: true,
    resubscribe: false, // connect 때마다 직접 구독
    reconnectPeriod: 2000,
    connectTimeout: 10_000,
    keepalive: 30,
    queueQoSZero: false,
    will: {
      topic: cfg.mqtt.bridgeTopic,
      payload: Buffer.from(JSON.stringify({ online: false, opcua: 'unknown', reason: 'bridge connection lost' })),
      qos: 1,
      retain: true,
    },
  });
  bridge.attachMqtt(client);
  bridge.start();
  link.start().catch((err) => {
    // 인증서 생성 실패 등 — 계속 떠 있어도 OPC UA 가 없으므로 종료해 재시작 정책에 맡긴다
    log('error', `[opcua] start failed: ${err.message}`);
    process.exit(1);
  });

  let server;
  if (cfg.statusPort) {
    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        const h = bridge.health();
        res.writeHead(h.ok ? 200 : 503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(h));
      }
      if (req.method === 'GET' && url.pathname === '/devices') {
        const now = Date.now();
        const body = [...bridge.caches.values()].map((c) => ({ ...c.statusPayload(now), quality: c.quality() }));
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(body));
      }
      res.writeHead(404).end();
    });
    server.listen(cfg.statusPort, () => log('info', `[http] status on :${cfg.statusPort} (/healthz, /devices)`));
  }

  let stopping = false;
  const shutdown = async (sig) => {
    if (stopping) return;
    stopping = true;
    log('info', `[bridge] ${sig} → stopping (draining commands up to ${cfg.commands.drainS}s)`);
    // 실행 중인 펄스의 false 되돌리기까지 끝낸 뒤 OPC UA 를 닫는다. compose stop_grace_period 는 이보다 길게
    const force = setTimeout(() => process.exit(1), (cfg.commands.drainS + 10) * 1000);
    try {
      await bridge.stop();
      await link.stop();
      await client.endAsync();
      if (server) server.close();
    } catch (err) {
      log('warn', `[bridge] stop: ${err.message}`);
    }
    clearTimeout(force);
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

try {
  main();
} catch (err) {
  console.error(`[bridge] start failed: ${err.message}`);
  process.exit(1);
}
