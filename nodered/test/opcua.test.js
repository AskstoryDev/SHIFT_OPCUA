// OPC UA 주소공간 테스트: node-opcua 서버(iiot-opcua 와 같은 2.x 계열)에 buildAddressSpace 를 올리고
// 실제 OPC UA 클라이언트로 browse/read/write → Modbus 시뮬레이터까지 왕복 확인.
// 플로우의 Modbus-Read(블록마다 1개) / Modbus-Flex-Write 역할은 여기서 modbus-serial 로 흉내 낸다(같은 runtime API 사용).
// node-opcua 는 이 패키지 의존성이 아니다: NODE_OPCUA=<node-opcua 패키지 경로> (없으면 skip)
'use strict';
// R1·R61(no-dmp)·H74(former) = A-existing, H44 = A-new, R11 = B(읽기 전용)
process.env.DEVICE_FILTER = '^(R1|R61|H74|H44|R11)$';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const SIM = path.join(__dirname, '..', '..', 'modbus-sim');
const ModbusRTU = require(path.join(SIM, 'node_modules', 'modbus-serial'));
const map = require('../../config/map');
const S = require('../lib/runtime');
const { createSimulator } = require(path.join(SIM, 'src', 'sim'));

let opcua = null;
try {
  opcua = require(process.env.NODE_OPCUA || 'node-opcua');
} catch {
  opcua = null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT_BASE = 33000 + (process.pid % 400) * 8;
const OPC_PORT = 34840 + (process.pid % 100);
const TAGS = ['R1', 'R61', 'H74', 'H44', 'R11'];

test('OPC UA: browse, typed engineering reads with quality, setting writes through to Modbus', { skip: !opcua && 'NODE_OPCUA not set' }, async () => {
  const { registry: full, profiles } = map.loadAll();
  const devices = TAGS.map((t, i) => ({ ...full.devices.find((d) => d.tag === t), simPort: PORT_BASE + i }));
  const registry = { ...full, devices };
  const sim = createSimulator(
    {
      bindMode: 'port', bindHost: '127.0.0.1', unitId: 255, tickMs: 20, idleTimeoutMs: 60000, logEveryS: 0, statusPort: 0, count: 0, deviceFilter: '',
      model: { wordOrder: 'LH', localAuto: false, dmpErrPerHour: 0, anomalyPerHour: 0, warnMaskS: 5, seed: 't', fillDoneStop: true, cmdAutoReset: false, localRunS: [60, 60], localStopS: [60, 60], initialRunningRatio: 0, dmpErrS: [30, 30], anomalyS: [20, 20] },
    },
    { registry, profiles, log: () => {} },
  );
  await sim.start();
  const mem = (tag) => sim.devices.find((d) => d.tag === tag).model.mem;

  // --- Modbus-Read(블록별) / Flex-Write 대역 ---
  S.start({ log: () => {}, options: { pollMs: 200, writeTimeoutMs: 2000 } });
  const clients = {};
  const connect = async (d) => {
    const c = new ModbusRTU();
    await c.connectTCP('127.0.0.1', { port: d.simPort, timeout: 300 });
    c.setID(1);
    c.setTimeout(300);
    return c;
  };
  let polling = true;
  const pollLoop = async (d) => {
    const blocks = map.blocksOf(d, profiles);
    while (polling) {
      for (let bi = 0; bi < blocks.length && polling; bi++) {
        try {
          clients[d.tag] = clients[d.tag] || (await connect(d));
          const r = await clients[d.tag].readHoldingRegisters(blocks[bi].addr, blocks[bi].len);
          S.ingest(`${d.tag}|${bi}`, r.data);
        } catch (err) {
          S.ingest(`${d.tag}|${bi}`, '', err);
          try { clients[d.tag] && clients[d.tag].close(() => {}); } catch { /* */ }
          clients[d.tag] = null;
        }
      }
      await sleep(200);
    }
  };
  devices.forEach((d) => pollLoop(d));
  S.setWriteSink(async (req) => {
    try {
      const c = clients[req.tag];
      if (req.payload.fc === 6) await c.writeRegister(req.payload.address, req.payload.value);
      else await c.writeRegisters(req.payload.address, req.payload.value);
      S.writeDone(req.topic);
    } catch (err) {
      S.writeDone(req.topic, err);
    }
  });

  const pki = fs.mkdtempSync(path.join(os.tmpdir(), 'saehan-pki-'));
  const gen = path.join(__dirname, '..', 'tools', 'gen-opcua-cert.sh');
  execFileSync('sh', [gen, path.join(pki, 'server'), 'urn:test:server', 'localhost', '127.0.0.1'], { stdio: 'pipe' });
  execFileSync('sh', [gen, path.join(pki, 'client'), 'urn:test:client', 'localhost'], { stdio: 'pipe' });
  fs.copyFileSync(path.join(pki, 'client/own/certs/certificate.pem'), path.join(pki, 'client/own/certs/client_certificate.pem'));
  const server = new opcua.OPCUAServer({
    port: OPC_PORT,
    allowAnonymous: true,
    serverInfo: { applicationUri: 'urn:test:server' },
    securityModes: [opcua.MessageSecurityMode.None],
    securityPolicies: [opcua.SecurityPolicy.None],
    serverCertificateManager: new opcua.OPCUACertificateManager({ rootFolder: path.join(pki, 'server'), automaticallyAcceptUnknownCertificate: true }),
  });
  await server.initialize();
  const built = S.buildAddressSpace(opcua, server.engine.addressSpace);
  assert.equal(built.devices, TAGS.length);
  await server.start();
  const client = opcua.OPCUAClient.create({
    applicationUri: 'urn:test:client',
    endpointMustExist: false,
    securityMode: opcua.MessageSecurityMode.None,
    securityPolicy: opcua.SecurityPolicy.None,
    clientCertificateManager: new opcua.OPCUACertificateManager({ rootFolder: path.join(pki, 'client'), automaticallyAcceptUnknownCertificate: true }),
  });
  const ns = server.engine.addressSpace.getOwnNamespace().index;
  const nid = (s) => `ns=${ns};s=SAEHAN.SCREW.${s}`;
  const { DataType, AttributeIds } = opcua;
  try {
    await client.connect(`opc.tcp://127.0.0.1:${OPC_PORT}`);
    const session = await client.createSession();
    for (let i = 0; i < 60 && S.summary().GOOD < TAGS.length; i++) await sleep(50);
    assert.equal(S.summary().GOOD, TAGS.length, 'both blocks read on every device');

    const names = (await session.browse(nid('R1'))).references.map((r) => r.browseName.name);
    for (const k of ['REMOTE_ON', 'DMP_ERR', 'CURRENT_MAX', 'GOOD_QTY', 'DELAY_TIME', '_Online']) assert.ok(names.includes(k), k);
    assert.ok(!names.includes('REMOTE_ON_DELAY'));
    assert.ok(!(await session.browse(nid('R61'))).references.some((r) => r.browseName.name === 'DMP_ERR'));

    const read = async (s, attributeId = AttributeIds.Value) => session.read({ nodeId: nid(s), attributeId });
    const [ctl, cur, cmax, rpmMax, qtyB, good, online] = await session.read(
      ['R1.REMOTE_CONTROL_ON', 'R1.CURRENT', 'R1.CURRENT_MAX', 'R1.RPM_MAX', 'H74.CAN_B_SET_QTY', 'R1.GOOD_QTY', 'R1._Online'].map((s) => ({ nodeId: nid(s), attributeId: AttributeIds.Value })),
    );
    assert.equal(ctl.statusCode.name, 'Good');
    assert.equal(ctl.value.dataType, DataType.Boolean);
    assert.equal(ctl.value.value, true);
    assert.equal(cur.value.dataType, DataType.Double, 'scaled → Double');
    assert.equal(cmax.value.dataType, DataType.Double);
    const fCmax = profiles.fields.CURRENT_MAX;
    assert.equal(cmax.value.value, map.toEng(fCmax, mem('R1')[3011]), 'engineering value = PLC × 0.01');
    assert.equal(rpmMax.value.dataType, DataType.UInt16);
    assert.ok(rpmMax.value.value > 1000);
    assert.equal(qtyB.value.dataType, DataType.UInt32);
    assert.equal(qtyB.value.value, mem('H74')[3062] + mem('H74')[3063] * 0x10000, 'former B set qty at D3062');
    assert.equal(good.value.dataType, DataType.UInt32, 'GOOD_QTY from the 40000 block');
    assert.equal(good.value.value, mem('R1')[10] + mem('R1')[11] * 0x10000);
    assert.equal(online.value.value, true);
    assert.ok(ctl.sourceTimestamp instanceof Date);
    const age = Date.now() - ctl.sourceTimestamp.getTime();
    assert.ok(age >= 0 && age < 1000, `sourceTimestamp = last block read (${age} ms ago)`); // 가장 오래된 블록 기준은 runtime.test.js
    // 브리지가 DataType 속성으로 쓰기 Variant 타입을 정한다
    assert.equal((await read('R1.CURRENT_MAX', AttributeIds.DataType)).value.value.value, DataType.Double);
    assert.equal((await read('R1.CAN_SET_QTY', AttributeIds.DataType)).value.value.value, DataType.UInt32);

    const w = async (s, dataType, value) =>
      (await session.write({ nodeId: nid(s), attributeId: AttributeIds.Value, value: { value: { dataType, value } } })).name;

    // 설정값 쓰기(실제값) → Modbus
    assert.equal(await w('R1.CURRENT_MAX', DataType.Double, 61.2), 'Good');
    assert.equal(mem('R1')[3011], 6120, 'PLC got 6120');
    assert.equal((await read('R1.CURRENT_MAX')).value.value, 61.2);
    assert.equal(await w('R1.CURRENT_MIN', DataType.Double, 5.5), 'Good');
    assert.equal(mem('R1')[3012], 550);
    assert.equal(await w('R1.RPM_MAX', DataType.UInt16, 1700), 'Good');
    assert.equal(mem('R1')[3021], 1700);
    assert.equal(await w('R1.CAN_SET_QTY', DataType.UInt32, 70000), 'Good');
    assert.deepEqual([mem('R1')[3032], mem('R1')[3033]], [70000 & 0xffff, 1]);
    assert.equal(await w('H74.CAN_B_SET_QTY', DataType.UInt32, 300), 'Good');
    assert.deepEqual([mem('H74')[3062], mem('H74')[3063]], [300, 0]);
    assert.equal(await w('R1.DELAY_TIME', DataType.UInt16, 123), 'Good');
    assert.equal(mem('R1')[3050], 123);
    await sleep(500); // 다음 폴링 후에도 PLC 값 그대로
    assert.equal((await read('R1.CURRENT_MAX')).value.value, 61.2);
    assert.equal((await read('R1.DELAY_TIME')).value.value, 123);

    // 잘못된 값·타입
    assert.equal(await w('R1.CURRENT_MAX', DataType.Double, 61.234), 'BadOutOfRange', 'too many decimals');
    assert.equal(await w('R1.CURRENT_MAX', DataType.Double, -1), 'BadOutOfRange');
    assert.equal(await w('R1.CURRENT_MAX', DataType.Double, 655.36), 'BadOutOfRange');
    assert.equal(await w('R1.CURRENT_MAX', DataType.Double, NaN), 'BadOutOfRange');
    assert.equal(await w('R1.CURRENT_MAX', DataType.Float, 61.2), 'BadTypeMismatch');
    assert.equal(await w('R1.CURRENT_MAX', DataType.UInt16, 6120), 'BadTypeMismatch');
    assert.equal(await w('R1.RPM_MAX', DataType.Double, 1700), 'BadTypeMismatch');
    assert.equal(mem('R1')[3011], 6120, 'rejected writes never reached the PLC');
    // 배열 Variant 는 스칼라 노드에 쓸 수 없다(예전엔 0 으로 바뀌어 PLC 에 쓰였음)
    const arr = await session.write({ nodeId: nid('R1.DELAY_TIME'), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.UInt16, arrayType: opcua.VariantArrayType.Array, value: [] } } });
    assert.equal(arr.name, 'BadTypeMismatch');

    // PLC 데이터는 읽기 전용 — REMOTE ON/STOP 포함
    assert.equal(await w('R1.REMOTE_ON', DataType.Boolean, true), 'BadNotWritable', 'REMOTE ON is a PLC signal');
    assert.equal(await w('R1.REMOTE_STOP', DataType.Boolean, true), 'BadNotWritable');
    assert.equal(await w('R1.REMOTE_CONTROL_ON', DataType.Boolean, true), 'BadNotWritable');
    assert.equal(await w('R1.RPM', DataType.UInt16, 1), 'BadNotWritable');
    assert.equal(await w('R1.CURRENT', DataType.Double, 1), 'BadNotWritable');
    assert.equal(await w('R1.GOOD_QTY', DataType.UInt32, 1), 'BadNotWritable');
    assert.equal(await w('R1.LOCAL_RUN_LAMP', DataType.Boolean, false), 'BadNotWritable');
    assert.equal(mem('R1')[3001], 0);

    // 쓰기 정책(registry): B 는 읽기 전용, A-new 는 설정값 쓰기 가능
    assert.equal(await w('R11.CURRENT_MAX', DataType.Double, 50), 'BadNotWritable', 'B map not applied');
    assert.equal(await w('H44.CURRENT_MAX', DataType.Double, 50), 'Good', 'A-new map applied');
    assert.equal(mem('H44')[3011], 5000);

    // PLC 쪽 REMOTE ON(시뮬레이터 패널 대신 Modbus 로 D3001 을 직접 세움) → 운전이 OPC UA 에 보인다
    await clients.R1.writeRegister(3001, 1);
    let running = false;
    for (let i = 0; i < 40 && !running; i++) {
      await sleep(50);
      running = sim.devices.find((d) => d.tag === 'R1').model.running;
    }
    assert.ok(running, 'PLC-side REMOTE ON started the simulated PLC');
    let lamp = false;
    for (let i = 0; i < 40 && !lamp; i++) {
      await sleep(50);
      lamp = (await read('R1.LOCAL_RUN_LAMP')).value.value === true;
    }
    assert.ok(lamp, 'LOCAL_RUN_LAMP seen via OPC UA');
    let current = 0;
    for (let i = 0; i < 40 && !(current > 0); i++) {
      await sleep(50);
      current = (await read('R1.CURRENT')).value.value;
    }
    assert.ok(current > 0, 'current while running');
    assert.ok(Math.abs(current * 100 - Math.round(current * 100)) < 1e-6, 'at most 2 decimals');

    // 장애 → BAD, 쓰기 BadNoCommunication
    await sim.setFault('R61', 'down');
    for (let i = 0; i < 60 && S.getDevice('R61').quality() !== 'BAD'; i++) await sleep(50);
    const bad = await read('R61.RPM');
    assert.equal(bad.statusCode.name, 'BadCommunicationError');
    assert.equal(await w('R61.CURRENT_MAX', DataType.Double, 50), 'BadNoCommunication');
    assert.equal((await read('_Summary.Bad')).value.value, 1);
    await sim.setFault('R61', 'ok');
    for (let i = 0; i < 60 && S.getDevice('R61').quality() !== 'GOOD'; i++) await sleep(50);
    assert.equal((await read('R61.RPM')).statusCode.name, 'Good', 'recovered');
    await session.close();
  } finally {
    polling = false;
    await client.disconnect();
    await server.shutdown(0);
    S.stop();
    Object.values(clients).forEach((c) => { try { c && c.close(() => {}); } catch { /* */ } });
    await sim.close();
    fs.rmSync(pki, { recursive: true, force: true });
  }
});
