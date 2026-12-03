// 시뮬레이터 자가검증: 실제 Modbus TCP 클라이언트로 레지스트리 장비를 읽고(FC03 두 블록: HR 0~11, 3000~) 디코딩.
//   node test/selftest.js                       # 전 장비 1회씩 읽기 (BIND_MODE=ip 이면 각 IP:502)
//   TARGET_MODE=port HOST=127.0.0.1 node test/selftest.js   # 포트 모드(simPort)
//   DEVICE=R1 CONTROL=1 node test/selftest.js   # 한 대 상세 출력 + 설정값 쓰기·되읽기 + 원격 기동/정지 시퀀스
//     설정값은 시험 후 원래 값으로 되돌린다. 원격 시퀀스는 시뮬 HTTP(SIM_URL, 기본 127.0.0.1:STATUS_PORT)의 /panel 로 PLC 쪽 신호를 넣는다.
'use strict';
const ModbusRTU = require('modbus-serial');
const { loadAll, fieldsOf, blocksOf, decodeBlocks, encodeWrite, toEng } = require('../../config/map');

const { registry, profiles } = loadAll({ registryPath: process.env.REGISTRY_PATH, profilesPath: process.env.PROFILES_PATH });
const MODE = process.env.TARGET_MODE || process.env.BIND_MODE || 'ip';
const HOST = process.env.HOST || '127.0.0.1';
const ONE = process.env.DEVICE;
const CONTROL = process.env.CONTROL === '1';
const WORD_ORDER = process.env.WORD_ORDER || profiles.wordOrder || 'LH';
const SIM_URL = process.env.SIM_URL ?? `http://127.0.0.1:${process.env.STATUS_PORT || 8080}`;
// 시뮬이 CMD_AUTO_RESET=1 이면 신호 비트가 다음 스캔에 내려가 펄스 동안의 비트 확인은 건너뛴다(docker exec 는 컨테이너 환경변수를 물려받는다)
const AUTO_RESET = ['1', 'true', 'yes', 'on'].includes(String(process.env.CMD_AUTO_RESET || '').toLowerCase());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const target = (d) => (MODE === 'port' ? { host: HOST, port: d.simPort } : { host: d.ip, port: d.port || 502 });

async function open(d) {
  const c = new ModbusRTU();
  const t = target(d);
  await c.connectTCP(t.host, { port: t.port, timeout: 2000 });
  c.setID(d.unitId ?? 1);
  c.setTimeout(2000);
  return c;
}
async function read(c, d) {
  const fields = fieldsOf(d, profiles);
  const data = [];
  for (const b of blocksOf(d, profiles)) data.push({ addr: b.addr, data: (await c.readHoldingRegisters(b.addr, b.len)).data });
  return decodeBlocks(fields, data, WORD_ORDER);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
async function panel(tag, query) {
  const res = await fetch(`${SIM_URL}/panel?tag=${encodeURIComponent(tag)}&${query}`, { method: 'POST' });
  assert(res.ok, `POST /panel ${query} → HTTP ${res.status}`);
  return res.json();
}

async function control(c, d) {
  const F = Object.fromEntries(fieldsOf(d, profiles).map((f) => [f.key, f]));
  const write = async (key, eng) => {
    const w = encodeWrite(F[key], eng, { wordOrder: WORD_ORDER });
    if (w.fc === 6) await c.writeRegister(w.addr, w.values[0]);
    else await c.writeRegisters(w.addr, w.values);
  };
  let v = await read(c, d);
  assert(v.REMOTE_CONTROL_ON === 1, 'PLC must show REMOTE CONTROL ON (remote allowed)');

  // 1) 설정값(RW) 쓰기 → 되읽기(원시값) → 원래 값 복원
  const qty = F.CAN_SET_QTY ? 'CAN_SET_QTY' : 'CAN_A_SET_QTY';
  const tests = [
    ['CURRENT_MAX', 61.2, 6120],
    ['RPM_MAX', 1500, 1500],
    [qty, 70000, 70000],
    ['DELAY_TIME', 123, 123],
  ];
  const saved = Object.fromEntries(tests.map(([k]) => [k, toEng(F[k], v[k])]));
  try {
    for (const [k, eng] of tests) await write(k, eng);
    await sleep(300); // 몇 스캔 지나도 그대로여야 한다
    v = await read(c, d);
    for (const [k, eng, raw] of tests) assert(v[k] === raw, `${k}: wrote ${eng}, read ${v[k]} (want ${raw})`);
    console.log(`  설정 확인: ${tests.map(([k, eng]) => `${k}=${eng}`).join(', ')}`);
  } finally {
    for (const [k] of tests) await write(k, saved[k]);
  }

  // 2) 원격 시퀀스: PLC 쪽 REMOTE ON → 운전·RUN 램프·양품수량 → REMOTE STOP → 정지·STOP 램프
  if (!SIM_URL) return console.log(`CONTROL OK — ${d.tag}: 설정값 쓰기·되읽기 (SIM_URL 비어 원격 시퀀스 생략)`);
  const g0 = v.GOOD_QTY;
  const on = await panel(d.tag, 'cmd=on'); // 기본 2초 펄스
  await sleep(300);
  assert(AUTO_RESET || (await read(c, d)).REMOTE_ON === 1, 'REMOTE ON must read 1 during the pulse');
  await sleep(2200);
  v = await read(c, d);
  assert(v.REMOTE_ON === 0, 'REMOTE ON must drop after the pulse');
  if (on.remoteRun) {
    assert(v.RPM > 0 && v.CURRENT > 0, 'must run after REMOTE ON (RUN interface)');
    assert(v.LOCAL_RUN_LAMP === 1 && v.LOCAL_STOP_LAMP === 0, 'RUN lamp must be on while running');
    assert(v.GOOD_QTY >= g0, `GOOD_QTY must not go back (${g0} → ${v.GOOD_QTY})`);
    console.log(`  운전 확인: 전류 ${toEng(F.CURRENT, v.CURRENT)}A, RPM ${v.RPM}, 양품수량 ${g0} → ${v.GOOD_QTY}`);
  } else console.log(`  ${d.tag} 은 원격 RUN 없음(remoteRun=false) — 정지만 확인`);
  await panel(d.tag, 'cmd=stop');
  await sleep(300);
  v = await read(c, d);
  assert(v.REMOTE_ON === 0 && (AUTO_RESET || v.REMOTE_STOP === 1), 'REMOTE STOP must read 1 (ON 0) during the pulse');
  assert(v.LOCAL_RUN_LAMP === 0 && v.LOCAL_STOP_LAMP === 1, 'STOP lamp must be on after REMOTE STOP');
  await sleep(2000);
  assert((await read(c, d)).REMOTE_STOP === 0, 'REMOTE STOP must drop after the pulse');
  const seq = on.remoteRun ? 'REMOTE ON → 운전·RUN 램프 → REMOTE STOP' : 'REMOTE STOP';
  console.log(`CONTROL OK — ${d.tag}: 설정값 쓰기·되읽기, ${seq} → 정지·STOP 램프`);
}

(async () => {
  const list = ONE ? registry.devices.filter((d) => d.tag === ONE) : registry.devices;
  assert(list.length, `no device ${ONE}`);
  if (ONE) {
    const d = list[0];
    const c = await open(d);
    console.log(`${d.tag} ${d.name} (${d.profile}) @ ${JSON.stringify(target(d))}`);
    console.log(JSON.stringify(await read(c, d), null, 1));
    if (CONTROL) await control(c, d);
    c.close(() => process.exit(0));
    return;
  }
  let ok = 0;
  let running = 0;
  const failed = [];
  for (const d of list) {
    try {
      const c = await open(d);
      const v = await read(c, d);
      if (v.LOCAL_RUN_LAMP) running++;
      ok++;
      c.close(() => {});
    } catch (err) {
      failed.push(`${d.tag}: ${err.message}`);
    }
  }
  console.log(`SELFTEST ${failed.length ? 'FAIL' : 'OK'} — ${ok}/${list.length} 읽기 성공 (${MODE}), 운전 중 ${running}`);
  failed.slice(0, 10).forEach((f) => console.log('  ', f));
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('SELFTEST FAIL:', e.message);
  process.exit(1);
});
