// 종단 간(E2E) 검증: 실제 OPC UA 클라이언트로 Node-RED OPC UA 서버를 확인한다.
//   cd test && npm install && node opcua-e2e.js
// 환경변수: OPCUA_URL(기본 opc.tcp://127.0.0.1:4840) SIM_URL(기본 http://127.0.0.1:18080, 비우면 장애 테스트 생략)
//           E2E_DEVICE(기본 R1) E2E_FAULT_DEVICE(기본 R2) NODE_OPCUA(node-opcua 경로 지정 시)
// 순서: browse → 전 장비 GOOD 대기 → 전 태그 일괄 읽기(타입·품질) → 구독 → 원격 제어 시퀀스·쓰기 권한 → 장애·복구
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const opcua = require(process.env.NODE_OPCUA || 'node-opcua');
const OPCUA_URL = process.env.OPCUA_URL || 'opc.tcp://127.0.0.1:4840';
const SIM_URL = process.env.SIM_URL === undefined ? 'http://127.0.0.1:18080' : process.env.SIM_URL;
const DEV = process.env.E2E_DEVICE || 'R1';
const FAULT_DEV = process.env.E2E_FAULT_DEVICE || 'R2';
const ROOT = 'SAEHAN.SCREW';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

function post(url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', timeout: 3000 }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}

(async () => {
  // 클라이언트 인증서: 구버전 node-opcua(2.81) 자동 생성이 OpenSSL 3 에서 실패하므로 미리 만든다
  const pki = fs.mkdtempSync(path.join(os.tmpdir(), 'saehan-e2e-'));
  const gen = path.join(__dirname, '..', 'nodered', 'tools', 'gen-opcua-cert.sh');
  execFileSync('sh', [gen, pki, 'urn:saehan:e2e-client', 'localhost'], { stdio: 'pipe' });
  const client = opcua.OPCUAClient.create({
    applicationName: 'saehan-e2e',
    applicationUri: 'urn:saehan:e2e-client',
    endpointMustExist: false,
    securityMode: opcua.MessageSecurityMode.None,
    securityPolicy: opcua.SecurityPolicy.None,
    certificateFile: path.join(pki, 'own/certs/certificate.pem'),
    privateKeyFile: path.join(pki, 'own/private/private_key.pem'),
    clientCertificateManager: new opcua.OPCUACertificateManager({ rootFolder: pki, automaticallyAcceptUnknownCertificate: true }),
    connectionStrategy: { maxRetry: 3, initialDelay: 1000 },
  });
  let session;
  try {
    await client.connect(OPCUA_URL);
    session = await client.createSession();
    step('connect + session', true, OPCUA_URL);

    const ns = (await session.readNamespaceArray()).findIndex((u) => /NodeRED|urn:/.test(u) && !/opcfoundation/.test(u));
    const nid = (s) => `ns=${ns};s=${ROOT}.${s}`;
    const tree = await session.browse(nid('').slice(0, -1));
    const devices = tree.references.map((r) => r.browseName.name).filter((n) => !n.startsWith('_'));
    step('browse devices', devices.length > 0, `${devices.length} devices (ns=${ns})`);

    // 전 장비 GOOD 대기
    const total = devices.length;
    let good = 0;
    for (let i = 0; i < 60; i++) {
      good = (await session.read({ nodeId: nid('_Summary.Good'), attributeId: opcua.AttributeIds.Value })).value.value;
      if (good === total) break;
      await sleep(1000);
    }
    step('all devices GOOD', good === total, `${good}/${total}`);

    // 전 태그 일괄 읽기
    const vars = [];
    for (const d of devices) {
      const b = await session.browse(nid(d));
      for (const r of b.references) if (r.nodeClass === opcua.NodeClass.Variable) vars.push({ d, name: r.browseName.name, nodeId: r.nodeId });
    }
    const t0 = Date.now();
    const values = await session.read(vars.map((v) => ({ nodeId: v.nodeId, attributeId: opcua.AttributeIds.Value })));
    const ms = Date.now() - t0;
    const notGood = values.filter((v) => v.statusCode.name !== 'Good');
    step('bulk read all tags', notGood.length === 0, `${vars.length} variables in ${ms} ms, non-Good ${notGood.length}`);
    const lamp = values[vars.findIndex((v) => v.d === DEV && v.name === 'LOCAL_RUN_LAMP')];
    step('typed values', lamp && lamp.value.dataType === opcua.DataType.Boolean, `${DEV}.LOCAL_RUN_LAMP=${lamp && lamp.value.value}`);

    // 구독: 10대 RPM
    const sub = await session.createSubscription2({ requestedPublishingInterval: 1000, requestedLifetimeCount: 600, requestedMaxKeepAliveCount: 10, publishingEnabled: true });
    let notes = 0;
    for (const d of devices.slice(0, 10)) {
      const mi = await sub.monitor({ nodeId: nid(`${d}.RPM`), attributeId: opcua.AttributeIds.Value }, { samplingInterval: 500, queueSize: 5, discardOldest: true }, opcua.TimestampsToReturn.Both);
      mi.on('changed', () => notes++);
    }
    await sleep(5000);
    step('subscription notifications', notes >= 10, `${notes} notifications in 5 s`);

    // 원격 제어 시퀀스(쓰기 → Flex-Write → 시뮬 PLC → 다시 읽기)
    //   AI 가 쓰는 것은 REMOTE ON / REMOTE STOP 뿐 — 나머지는 PLC 소유 읽기
    //   REMOTE_CONTROL_ON(원격 가능) 확인 → REMOTE ON(시작) → 운전·경과시간·RUN 램프 → REMOTE STOP(종료) → STOP 램프
    const w = async (tag, type, value, dev = DEV) =>
      (await session.write({ nodeId: nid(`${dev}.${tag}`), attributeId: opcua.AttributeIds.Value, value: { value: { dataType: type, value } } })).name;
    const rd = async (tag, dev = DEV) => (await session.read({ nodeId: nid(`${dev}.${tag}`), attributeId: opcua.AttributeIds.Value })).value.value;
    const until = async (fn, sec = 10) => {
      for (let i = 0; i < sec * 4; i++) {
        if (await fn()) return true;
        await sleep(250);
      }
      return false;
    };
    const B = opcua.DataType.Boolean;
    const U16 = opcua.DataType.UInt16;
    step(`${DEV} REMOTE_CONTROL_ON (PLC, 원격 가능)`, (await rd('REMOTE_CONTROL_ON')) === true);
    const codes = [await w('REMOTE_STOP', B, false), await w('REMOTE_ON', B, true), await w('REMOTE_ON', B, false)];
    step('REMOTE ON pulse written', codes.every((c) => c === 'Good'), codes.join(','));
    step(`${DEV} runs after REMOTE ON (RPM > 0)`, await until(async () => (await rd('RPM')) > 0));
    step(`${DEV} elapsed time counts (REMOTE_ON_DELAY)`, await until(async () => (await rd('REMOTE_ON_DELAY')) >= 10));
    step(`${DEV} RUN lamp on while running (PLC)`, await until(async () => (await rd('LOCAL_RUN_LAMP')) === true && (await rd('LOCAL_STOP_LAMP')) === false));
    step('REMOTE STOP written', (await w('REMOTE_STOP', B, true)) === 'Good');
    await sleep(1500);
    const e1 = await rd('REMOTE_ON_DELAY');
    await sleep(1500);
    step(`${DEV} elapsed stops after REMOTE STOP`, (await rd('REMOTE_ON_DELAY')) === e1, `${e1 / 10}s`);
    step(`${DEV} STOP lamp on after REMOTE STOP (PLC)`, await until(async () => (await rd('LOCAL_STOP_LAMP')) === true));
    await w('REMOTE_STOP', B, false);
    const U32 = opcua.DataType.UInt32;
    const ro = [
      await w('REMOTE_CONTROL_ON', B, false), await w('REMOTE_ON_DELAY', U16, 1), await w('LOCAL_RUN_LAMP', B, true),
      await w('CAN_SET_QTY', U32, 500), await w('CURRENT_MAX', U16, 1), await w('RPM', U16, 1), await w('CAN_CUR_QTY', U32, 0),
    ];
    step('read data rejects writes (all but REMOTE ON/STOP)', ro.every((c) => c === 'BadNotWritable'), ro.join(','));
    // 쓰기 정책(registry): 맵 미적용 설비(신규·B)와 원격 RUN 없는 설비의 REMOTE_ON 은 읽기 전용
    if (devices.includes('H44')) step('write blocked: H44 (map pending)', (await w('REMOTE_STOP', B, true, 'H44')) === 'BadNotWritable');
    if (devices.includes('H1')) step('write blocked: H1 REMOTE_ON (no remote RUN)', (await w('REMOTE_ON', B, true, 'H1')) === 'BadNotWritable');
    const arr = (await session.write({ nodeId: nid(`${DEV}.REMOTE_STOP`), attributeId: opcua.AttributeIds.Value, value: { value: { dataType: B, arrayType: opcua.VariantArrayType.Array, value: [] } } })).name;
    step('array value rejected', arr === 'BadTypeMismatch', arr);
    // 원격 불가(PLC 가 REMOTE_CONTROL_ON=0) 상태에서 REMOTE ON → BadInvalidState
    if (SIM_URL) {
      const PD = process.env.E2E_PANEL_DEVICE || 'R3';
      await post(`${SIM_URL}/panel?tag=${PD}&remote=0`);
      await until(async () => (await rd('REMOTE_CONTROL_ON', PD)) === false, 6);
      const nr = await w('REMOTE_ON', B, true, PD);
      step(`${PD} REMOTE ON refused while REMOTE_CONTROL_ON=0`, nr === 'BadInvalidState', nr);
      await post(`${SIM_URL}/panel?tag=${PD}&remote=1`);
    }

    // 장애 주입(시뮬 HTTP) → Bad 품질 → 복구
    if (SIM_URL) {
      await post(`${SIM_URL}/fault?tag=${FAULT_DEV}&mode=down`);
      let st = '';
      for (let i = 0; i < 40; i++) {
        st = (await session.read({ nodeId: nid(`${FAULT_DEV}.RPM`), attributeId: opcua.AttributeIds.Value })).statusCode.name;
        if (st === 'BadCommunicationError') break;
        await sleep(500);
      }
      step(`${FAULT_DEV} down → BadCommunicationError`, st === 'BadCommunicationError', st);
      const wr = (await session.write({ nodeId: nid(`${FAULT_DEV}.REMOTE_ON`), attributeId: opcua.AttributeIds.Value, value: { value: { dataType: B, value: true } } })).name;
      step('write to offline device rejected', wr === 'BadNoCommunication', wr);
      await post(`${SIM_URL}/fault?tag=${FAULT_DEV}&mode=ok`);
      for (let i = 0; i < 80; i++) {
        st = (await session.read({ nodeId: nid(`${FAULT_DEV}.RPM`), attributeId: opcua.AttributeIds.Value })).statusCode.name;
        if (st === 'Good') break;
        await sleep(500);
      }
      step(`${FAULT_DEV} recovers → Good`, st === 'Good', st);
    }
    await sub.terminate();
  } catch (err) {
    step('unexpected error', false, err.message);
  } finally {
    if (session) await session.close().catch(() => {});
    await client.disconnect().catch(() => {});
    fs.rmSync(pki, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${failed ? 'E2E FAILED' : 'E2E OK'} — ${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
