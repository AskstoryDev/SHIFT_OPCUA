// OPC UA 주소공간 테스트: node-opcua 서버(iiot-opcua 와 같은 2.81 계열)에 buildAddressSpace 를 올리고
// 실제 OPC UA 클라이언트로 browse/read/write → Modbus 시뮬레이터까지 왕복 확인.
// 플로우의 Modbus-Read / Modbus-Flex-Write 역할은 여기서 modbus-serial 로 흉내 낸다(같은 runtime API 사용).
// node-opcua 는 이 패키지 의존성이 아니다: NODE_OPCUA=<node-opcua 패키지 경로> (없으면 skip)
'use strict';
process.env.DEVICE_FILTER = '^(R1|R61|H74)$';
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

test('OPC UA: browse, typed reads with quality, write-through to Modbus', { skip: !opcua && 'NODE_OPCUA not set' }, async () => {
  const { registry: full, profiles } = map.loadAll();
  const devices = ['R1', 'R61', 'H74'].map((t, i) => ({ ...full.devices.find((d) => d.tag === t), simPort: PORT_BASE + i }));
  const registry = { ...full, devices };
  const sim = createSimulator(
    {
      bindMode: 'port', bindHost: '127.0.0.1', unitId: 255, tickMs: 20, idleTimeoutMs: 60000, logEveryS: 0, statusPort: 0, count: 0, deviceFilter: '',
      model: { wordOrder: 'LH', localAuto: false, dmpErrPerHour: 0, anomalyPerHour: 0, warnMaskS: 5, seed: 't', fillDoneStop: true, cmdAutoReset: false, localRunS: [60, 60], localStopS: [60, 60], initialRunningRatio: 0, dmpErrS: [30, 30], anomalyS: [20, 20] },
    },
    { registry, profiles, log: () => {} },
  );
  await sim.start();

  // --- Modbus-Read / Flex-Write 대역 ---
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
    while (polling) {
      try {
        clients[d.tag] = clients[d.tag] || (await connect(d));
        const b = map.blocksOf(d, profiles)[0];
        const r = await clients[d.tag].readHoldingRegisters(b.addr, b.len);
        S.ingest(`${d.tag}|0`, r.data);
      } catch (err) {
        S.ingest(`${d.tag}|0`, '', err);
        try { clients[d.tag] && clients[d.tag].close(() => {}); } catch { /* */ }
        clients[d.tag] = null;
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
  assert.equal(built.devices, 3);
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
  try {
    await client.connect(`opc.tcp://127.0.0.1:${OPC_PORT}`);
    const session = await client.createSession();
    for (let i = 0; i < 40 && S.summary().GOOD < 3; i++) await sleep(50);

    const names = (await session.browse(nid('R1'))).references.map((r) => r.browseName.name);
    assert.ok(names.includes('REMOTE_ON') && names.includes('DMP_ERR') && names.includes('_Online'));
    assert.ok(!(await session.browse(nid('R61'))).references.some((r) => r.browseName.name === 'DMP_ERR'));

    const [lamp, rpm, qty, online] = await session.read([
      { nodeId: nid('R1.REMOTE_CONTROL_ON'), attributeId: opcua.AttributeIds.Value },
      { nodeId: nid('R1.RPM_MAX'), attributeId: opcua.AttributeIds.Value },
      { nodeId: nid('H74.CAN_B_SET_QTY'), attributeId: opcua.AttributeIds.Value },
      { nodeId: nid('R1._Online'), attributeId: opcua.AttributeIds.Value },
    ]);
    assert.equal(lamp.statusCode.name, 'Good');
    assert.equal(lamp.value.dataType, opcua.DataType.Boolean);
    assert.equal(lamp.value.value, true);
    assert.equal(rpm.value.dataType, opcua.DataType.UInt16);
    assert.ok(rpm.value.value > 1000);
    assert.equal(qty.value.dataType, opcua.DataType.UInt32);
    assert.equal(online.value.value, true);
    assert.ok(lamp.sourceTimestamp instanceof Date);

    const w = async (s, dataType, value) =>
      (await session.write({ nodeId: nid(s), attributeId: opcua.AttributeIds.Value, value: { value: { dataType, value } } })).name;
    assert.equal(await w('R1.REMOTE_CONTROL_ON', opcua.DataType.Boolean, true), 'BadNotWritable', 'PLC-owned');
    assert.equal(await w('R1.REMOTE_ON', opcua.DataType.Boolean, true), 'Good');
    let running = false;
    for (let i = 0; i < 40 && !running; i++) {
      await sleep(50);
      running = sim.devices.find((d) => d.tag === 'R1').model.running;
    }
    assert.ok(running, 'OPC UA write started the simulated PLC');
    assert.equal(await w('H74.CAN_B_SET_QTY', opcua.DataType.UInt32, 70000), 'BadNotWritable', 'can set qty is read data');
    assert.equal(await w('R1.RPM', opcua.DataType.UInt16, 1), 'BadNotWritable');
    // 배열 Variant 는 스칼라 노드에 쓸 수 없다(예전엔 0 으로 바뀌어 PLC 에 쓰였음)
    const arr = await session.write({ nodeId: nid('R1.REMOTE_STOP'), attributeId: opcua.AttributeIds.Value, value: { value: { dataType: opcua.DataType.Boolean, arrayType: opcua.VariantArrayType.Array, value: [] } } });
    assert.equal(arr.name, 'BadTypeMismatch');
    assert.equal(await w('R1.LOCAL_RUN_LAMP', opcua.DataType.Boolean, false), 'BadNotWritable', 'lamps are read data');
    assert.equal(await w('R1.REMOTE_ON_DELAY', opcua.DataType.UInt16, 1), 'BadNotWritable', 'elapsed time is PLC-owned');
    // 원격 RUN 없는 포머(H74)의 REMOTE_ON 은 읽기 전용 노드
    assert.equal(await w('H74.REMOTE_ON', opcua.DataType.Boolean, true), 'BadNotWritable');

    await sim.setFault('R61', 'down');
    for (let i = 0; i < 60 && S.getDevice('R61').quality() !== 'BAD'; i++) await sleep(50);
    const bad = await session.read({ nodeId: nid('R61.RPM'), attributeId: opcua.AttributeIds.Value });
    assert.equal(bad.statusCode.name, 'BadCommunicationError');
    assert.equal(await w('R61.REMOTE_ON', opcua.DataType.Boolean, true), 'BadNoCommunication');
    assert.equal((await session.read({ nodeId: nid('_Summary.Bad'), attributeId: opcua.AttributeIds.Value })).value.value, 1);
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
