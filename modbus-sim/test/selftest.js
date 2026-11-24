// 시뮬레이터 자가검증: 실제 Modbus TCP 클라이언트로 레지스트리 장비를 읽고(FC03 블록) 디코딩.
//   node test/selftest.js                       # 전 장비 1회씩 읽기 (BIND_MODE=ip 이면 각 IP:502)
//   TARGET_MODE=port HOST=127.0.0.1 node test/selftest.js   # 포트 모드(simPort)
//   DEVICE=R1 CONTROL=1 node test/selftest.js   # 한 대 상세 출력 + 원격 기동/정지 시퀀스
'use strict';
const ModbusRTU = require('modbus-serial');
const { loadAll, fieldsOf, blocksOf, decodeBlocks } = require('../../config/map');

const { registry, profiles } = loadAll({ registryPath: process.env.REGISTRY_PATH, profilesPath: process.env.PROFILES_PATH });
const MODE = process.env.TARGET_MODE || process.env.BIND_MODE || 'ip';
const HOST = process.env.HOST || '127.0.0.1';
const ONE = process.env.DEVICE;
const CONTROL = process.env.CONTROL === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const target = (d) => (MODE === 'port' ? { host: HOST, port: d.simPort } : { host: d.ip, port: d.port || 502 });

async function open(d) {
  const c = new ModbusRTU();
  const t = target(d);
  await c.connectTCP(t.host, { port: t.port, timeout: 2000 });
  c.setID(d.unitId || 1);
  c.setTimeout(2000);
  return c;
}
async function read(c, d) {
  const fields = fieldsOf(d, profiles);
  const data = [];
  for (const b of blocksOf(d, profiles)) data.push({ addr: b.addr, data: (await c.readHoldingRegisters(b.addr, b.len)).data });
  return decodeBlocks(fields, data);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function control(c, d) {
  // 시퀀스: REMOTE_CONTROL_ON(PLC, 원격 가능) 확인 → REMOTE ON(시작) → 운전·경과시간·RUN 램프 → REMOTE STOP(종료) → STOP 램프
  const F = Object.fromEntries(fieldsOf(d, profiles).map((f) => [f.key, f]));
  const w = (k, v) => c.writeRegister(F[k].addr, v); // 이 맵의 BIT 워드는 bit0 만 쓰이므로 워드 단위 0/1
  let v = await read(c, d);
  assert(v.REMOTE_CONTROL_ON === 1, 'PLC must show REMOTE CONTROL ON (remote allowed)');
  await w('REMOTE_STOP', 0);
  await w('REMOTE_ON', 0);
  await w('REMOTE_ON', 1); // 시작 신호(펄스)
  await w('REMOTE_ON', 0);
  await sleep(2500);
  v = await read(c, d);
  assert(v.RPM > 0 && v.CURRENT > 0, 'must run after REMOTE ON (RUN interface)');
  assert(v.REMOTE_ON_DELAY >= 15, `elapsed time must count (got ${v.REMOTE_ON_DELAY})`);
  assert(v.LOCAL_RUN_LAMP === 1 && v.LOCAL_STOP_LAMP === 0, 'RUN lamp must be on while running');
  console.log(`  운전 확인: 전류 ${v.CURRENT / 10}A, RPM ${v.RPM}, 경과 ${v.REMOTE_ON_DELAY / 10}s`);
  await w('REMOTE_STOP', 1); // 종료 신호
  await sleep(300);
  const e1 = (await read(c, d)).REMOTE_ON_DELAY;
  await sleep(700);
  const e2 = (await read(c, d)).REMOTE_ON_DELAY;
  assert(e1 === e2, 'elapsed must stop after REMOTE STOP');
  v = await read(c, d);
  assert(v.LOCAL_RUN_LAMP === 0 && v.LOCAL_STOP_LAMP === 1, 'STOP lamp must be on after REMOTE STOP');
  await w('REMOTE_STOP', 0);
  console.log(`CONTROL OK — ${d.tag}: REMOTE ON → 운전·경과시간·RUN 램프 → REMOTE STOP → 정지·STOP 램프`);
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
