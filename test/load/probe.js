// 부하 측정용 MQTT 소비자 — data 도착 수·지연·누락·품질을 1초 단위 JSON 줄로 stdout 에 쓴다(test/load/run.sh 가 실행).
// 환경변수: MQTT_URL(mqtt://emqx:1883) MQTT_BRIDGE_USER·MQTT_BRIDGE_PASSWORD(필수) MQTT_TOPIC_PREFIX(saehan/screw)
//           MQTT_BRIDGE_STATUS_TOPIC(saehan/bridge/status) PROBE_EXPECT(124) PROBE_POLL_MS(1000)
//           PROBE_CMD_EVERY_S(0 = 명령 안 보냄) PROBE_CMD_TAGS(R1,…,R10) PROBE_CMD_UNTIL(epoch ms — 이후로는 명령 안 보냄)
//           PROBE_CMD_KEY(DELAY_TIME — 브리지 CMD_ALLOWED_KEYS 중 하나) PROBE_CMD_VALUES(0,100 — 실제값, 한 바퀴마다 다음 값)
// 출력: {type:'sec'} 매초(받은 시각 기준 1초 버킷, 0건인 초도 낸다) · {type:'tick'} 설비 수가 모자란 주기 ·
//       {type:'bridge'|'status'|'cmd'|'mqtt'} 사건 · 종료(SIGTERM) 시 {type:'summary'}
//   sec.src  = 받은 시각 − sourceTs(PLC 읽기 → MQTT 수신, GOOD 만)   sec.tick = 받은 시각 − ts(주기 경계 → 수신)
//   sec.missed = 설비별 ts 건너뜀(설비×주기). 소비자 재접속 직후 첫 메시지의 건너뜀은 sec.missedRc 로 따로 센다
'use strict';
const mqtt = require('mqtt');

const env = process.env;
const URL_ = env.MQTT_URL || 'mqtt://emqx:1883';
const PREFIX = (env.MQTT_TOPIC_PREFIX || 'saehan/screw').replace(/\/+$/, '');
const BRIDGE_TOPIC = env.MQTT_BRIDGE_STATUS_TOPIC || 'saehan/bridge/status';
const EXPECT = Number(env.PROBE_EXPECT) || 124;
const POLL = Number(env.PROBE_POLL_MS) || 1000;
const CMD_EVERY = Number(env.PROBE_CMD_EVERY_S) || 0;
const CMD_TAGS = (env.PROBE_CMD_TAGS || 'R1,R2,R3,R4,R5,R6,R7,R8,R9,R10').split(',').filter(Boolean);
const CMD_UNTIL = Number(env.PROBE_CMD_UNTIL) || Infinity;
const CMD_KEY = env.PROBE_CMD_KEY || 'DELAY_TIME';
const CMD_VALUES = (env.PROBE_CMD_VALUES || '0,100').split(',').map((s) => s.trim()).filter(Boolean).map(Number);
if (CMD_EVERY > 0 && (!CMD_VALUES.length || CMD_VALUES.some((x) => !Number.isFinite(x)))) {
  console.error('PROBE_CMD_VALUES must be comma-separated numbers');
  process.exit(2);
}
if (!env.MQTT_BRIDGE_USER || !env.MQTT_BRIDGE_PASSWORD) {
  console.error('MQTT_BRIDGE_USER / MQTT_BRIDGE_PASSWORD required');
  process.exit(2);
}

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const lastTs = new Map(); // tag → 마지막으로 받은 ts(ms)
const ticks = new Map(); // ts → 그 주기에 받은 설비 수
const pending = new Map(); // requestId → { tag, t }
const total = { msgs: 0, retained: 0, missed: 0, missedReconnect: 0, regress: 0, nulls: 0, ticksComplete: 0, ticksIncomplete: 0, cmdSent: 0, cmdResults: 0 };
const newSec = (t) => ({ type: 'sec', t, n: 0, good: 0, unc: 0, bad: 0, src: [], tick: [], missed: 0, missedRc: 0, regress: 0, nulls: 0, status: 0 });
let afterReconnect = new Set(); // 재접속 뒤 아직 data 를 못 받은 설비
let everConnected = false;
let sec = newSec(Math.floor(Date.now() / 1000) * 1000);

// 끝난 1초 버킷을 내보내고(빈 초 포함), 5초 넘게 지난 주기의 설비 수를 마감한다
function roll(now) {
  const cur = Math.floor(now / 1000) * 1000;
  while (sec.t < cur) {
    out(sec);
    sec = newSec(sec.t + 1000);
  }
  for (const [ts, n] of ticks) {
    if (ts > now - 5000) continue;
    if (n === EXPECT) total.ticksComplete++;
    else {
      total.ticksIncomplete++;
      out({ type: 'tick', ts, n });
    }
    ticks.delete(ts);
  }
}

function onData(tag, msg, now) {
  sec.n++;
  total.msgs++;
  const q = msg.quality;
  if (q === 'GOOD') sec.good++;
  else if (q === 'UNCERTAIN') sec.unc++;
  else sec.bad++;
  const ts = Date.parse(msg.ts);
  const src = Date.parse(msg.sourceTs);
  if (q === 'GOOD' && Number.isFinite(src)) sec.src.push(now - src);
  if (Number.isFinite(ts)) {
    sec.tick.push(now - ts);
    const prev = lastTs.get(tag);
    if (prev !== undefined) {
      if (ts <= prev) {
        sec.regress++;
        total.regress++;
      } else if (ts - prev > POLL * 1.5) {
        const m = Math.round((ts - prev) / POLL) - 1;
        if (afterReconnect.has(tag)) {
          sec.missedRc += m;
          total.missedReconnect += m;
        } else {
          sec.missed += m;
          total.missed += m;
        }
      }
    }
    lastTs.set(tag, prev === undefined ? ts : Math.max(prev, ts));
    afterReconnect.delete(tag);
    ticks.set(ts, (ticks.get(ts) || 0) + 1);
  }
  const v = msg.values;
  if (!v || typeof v !== 'object' || !Object.keys(v).length || Object.values(v).some((x) => x === null || x === undefined)) {
    sec.nulls++;
    total.nulls++;
  }
}

const client = mqtt.connect(URL_, {
  username: env.MQTT_BRIDGE_USER,
  password: env.MQTT_BRIDGE_PASSWORD,
  clientId: `saehan-load-probe-${process.pid}-${Date.now() % 100000}`,
  clean: true,
  keepalive: 30,
  reconnectPeriod: 1000,
  connectTimeout: 5000,
  // 재구독은 직접 한다 — mqtt.js 기본 재구독이 거부되면 뒤이은 subscribe() 가 '이미 구독 중'으로 조용히 끝난다(실측)
  resubscribe: false,
});
const SUBS = { [`${PREFIX}/+/data`]: { qos: 0 }, [`${PREFIX}/+/status`]: { qos: 1 }, [`${PREFIX}/+/cmd/result`]: { qos: 1 }, [BRIDGE_TOPIC]: { qos: 1 } };
let subTimer = null;
// EMQX 는 기동 직후 ACL 을 읽기 전에 접속을 받아 구독을 거부할 수 있다(SUBACK 실패, 접속은 유지) — 2초 뒤 다시 구독
function subscribeAll() {
  client.subscribe(SUBS, (err) => {
    if (!err) return out({ type: 'mqtt', t: Date.now(), ev: 'subscribed' });
    out({ type: 'mqtt', t: Date.now(), ev: 'subscribe-denied', error: String(err.message || err) });
    clearTimeout(subTimer);
    subTimer = setTimeout(() => client.connected && subscribeAll(), 2000);
  });
}
client.on('connect', () => {
  out({ type: 'mqtt', t: Date.now(), ev: 'connect' });
  if (everConnected) afterReconnect = new Set(lastTs.keys());
  everConnected = true;
  clearTimeout(subTimer);
  subscribeAll();
});
client.on('close', () => out({ type: 'mqtt', t: Date.now(), ev: 'close' }));
client.on('error', (err) => out({ type: 'mqtt', t: Date.now(), ev: 'error', error: String(err.message || err) }));

client.on('message', (topic, buf, packet) => {
  const now = Date.now();
  roll(now);
  let msg;
  try {
    msg = JSON.parse(buf.toString());
  } catch {
    return;
  }
  if (topic === BRIDGE_TOPIC) {
    out({ type: 'bridge', t: now, retain: packet.retain, online: msg.online, opcua: msg.opcua });
    return;
  }
  const parts = topic.slice(PREFIX.length + 1).split('/');
  const tag = parts[0];
  const kind = parts.slice(1).join('/');
  if (kind === 'data') {
    if (packet.retain) total.retained++;
    else onData(tag, msg, now);
  } else if (kind === 'status') {
    if (packet.retain) return;
    sec.status++;
    out({ type: 'status', t: now, tag, online: msg.online, quality: msg.quality, error: msg.error });
  } else if (kind === 'cmd/result') {
    const id = String(msg.requestId || '');
    const base = id.split('#')[0];
    const p = pending.get(base);
    if (!p) return;
    total.cmdResults++;
    out({ type: 'cmd', t: now, tag, key: msg.key ?? p.key, value: msg.value ?? p.value, requestId: id, ok: msg.ok, status: msg.status, verified: msg.verified, error: msg.error, ms: now - p.t });
    if (id === base) pending.delete(base);
  }
});

// 가벼운 명령 부하(측정 구간에만): 설정값(PROBE_CMD_KEY) 쓰기를 PROBE_CMD_TAGS 에 돌아가며 보낸다.
// 한 바퀴 돌 때마다 PROBE_CMD_VALUES 의 다음 값으로 바꿔 같은 값만 되풀이해 쓰지 않는다
let seq = 0;
if (CMD_EVERY > 0) {
  setInterval(() => {
    const now = Date.now();
    if (now >= CMD_UNTIL || !client.connected) return;
    const tag = CMD_TAGS[seq % CMD_TAGS.length];
    const value = CMD_VALUES[Math.floor(seq / CMD_TAGS.length) % CMD_VALUES.length];
    const requestId = `load-${process.pid}-${++seq}`;
    pending.set(requestId, { tag, key: CMD_KEY, value, t: now });
    total.cmdSent++;
    client.publish(
      `${PREFIX}/${tag}/cmd`,
      JSON.stringify({ key: CMD_KEY, value, requestId, ts: new Date(now).toISOString() }),
      { qos: 1, retain: false },
    );
  }, CMD_EVERY * 1000);
}

setInterval(() => roll(Date.now()), 250);

function stop() {
  const now = Date.now();
  roll(now);
  out({ ...sec, partial: true });
  for (const [, n] of ticks) n === EXPECT ? total.ticksComplete++ : total.ticksIncomplete++;
  out({ type: 'summary', t: now, ...total, pendingCmds: pending.size });
  client.end(false, () => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
