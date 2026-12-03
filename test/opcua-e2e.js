// 종단 간(E2E) 검증: 실제 OPC UA 클라이언트로 Node-RED OPC UA 서버를 확인한다.
//   cd test && npm install && node opcua-e2e.js
// 환경변수: OPCUA_URL(기본 opc.tcp://127.0.0.1:4840) SIM_URL(기본 http://127.0.0.1:18080, 비우면 시뮬레이터 연동 시험 생략)
//           E2E_DEVICE(기본 R1) E2E_FAULT_DEVICE(기본 R2) E2E_PANEL_DEVICE(기본 R3)
//           E2E_B_DEVICE(기본: 주소공간의 첫 B 설비) E2E_ANEW_DEVICE(기본 H44) NODE_OPCUA(node-opcua 경로 지정 시)
// 전제: WRITE_POLICY=registry(기본) — A 71대의 설정값(RW)만 쓰기, B 53대와 나머지 태그는 읽기 전용
// 순서: browse → 전 장비 GOOD 대기 → 전 태그 일괄 읽기(타입·품질) → 구독 → 설정값 쓰기·되읽기 → 거부 사례·쓰기 정책
//       → 원격 운전 시퀀스(REMOTE ON/STOP 은 PLC 쪽 신호라 시뮬 /panel 로 준다) → 설정값 원복 → 장애·복구
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const opcua = require(process.env.NODE_OPCUA || 'node-opcua');
const map = require(path.join(__dirname, '..', 'config', 'map.js'));
const OPCUA_URL = process.env.OPCUA_URL || 'opc.tcp://127.0.0.1:4840';
const SIM_URL = process.env.SIM_URL === undefined ? 'http://127.0.0.1:18080' : process.env.SIM_URL;
const DEV = process.env.E2E_DEVICE || 'R1';
const FAULT_DEV = process.env.E2E_FAULT_DEVICE || 'R2';
const PANEL_DEV = process.env.E2E_PANEL_DEVICE || 'R3';
const ROOT = 'SAEHAN.SCREW';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// 필드 → OPC UA 타입: 배율 있는 필드(전류) Double, BIT Boolean, WORD UInt16, DWORD UInt32
const { registry, profiles } = map.loadAll();
const regByTag = new Map(registry.devices.map((d) => [d.tag, d]));
const typeName = (f) => (f.scale != null ? 'Double' : { BIT: 'Boolean', WORD: 'UInt16', DWORD: 'UInt32' }[f.type]);
const fieldOf = (tag, key) => {
  const d = regByTag.get(tag);
  return d && map.fieldsOf(d, profiles).find((f) => f.key === key);
};

function request(method, url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, timeout: 3000 }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}
const post = (url) => request('POST', url);
// 시뮬레이터가 들고 있는 PLC 값(원시값, 배율 미적용) — GET /devices/:tag 의 regs
const simReg = async (tag, key) => {
  const r = await request('GET', `${SIM_URL}/devices/${encodeURIComponent(tag)}`);
  if (r.status !== 200) throw new Error(`sim HTTP ${r.status}`);
  return (JSON.parse(r.body).regs || {})[key];
};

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
  let nid;
  const restores = []; // 시험 전 설정값 [{ tag, key, value }] — 끝에서(실패해도) 되돌린다
  // 필드 자신의 타입으로 쓰기 / 타입을 지정해 쓰기 → StatusCode 이름
  const wt = async (tag, key, type, value) =>
    (await session.write({ nodeId: nid(`${tag}.${key}`), attributeId: opcua.AttributeIds.Value, value: { value: { dataType: opcua.DataType[type], value } } })).name;
  const ws = (tag, key, value) => wt(tag, key, typeName(fieldOf(tag, key)), value);
  const restoreAll = async () => {
    const codes = [];
    while (restores.length) {
      const r = restores.pop();
      codes.push(`${r.tag}.${r.key}=${r.value}:${await ws(r.tag, r.key, r.value).catch((e) => e.message)}`);
    }
    return codes;
  };
  try {
    await client.connect(OPCUA_URL);
    session = await client.createSession();
    step('connect + session', true, OPCUA_URL);

    const ns = (await session.readNamespaceArray()).findIndex((u) => /NodeRED|urn:/.test(u) && !/opcfoundation/.test(u));
    nid = (s) => `ns=${ns};s=${ROOT}.${s}`;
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

    // 전 태그 일괄 읽기 — 블록 두 개(40000~40011, 43000~)를 합친 값이 모두 Good 이고 타입이 맞아야 한다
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
    const wrongType = [];
    let fields = 0;
    vars.forEach((v, i) => {
      if (v.name.startsWith('_')) return;
      fields++;
      const f = fieldOf(v.d, v.name);
      const got = opcua.DataType[values[i].value.dataType];
      if (!f || got !== typeName(f)) wrongType.push(`${v.d}.${v.name}=${got}`);
    });
    step('typed values (scaled→Double, BIT→Boolean, WORD→UInt16, DWORD→UInt32)', fields > 0 && wrongType.length === 0, wrongType.length ? wrongType.slice(0, 5).join(', ') : `${fields} fields`);
    const at = (d, name) => {
      const i = vars.findIndex((v) => v.d === d && v.name === name);
      return i < 0 ? undefined : values[i].value.value;
    };
    const cur = at(DEV, 'CURRENT');
    const gq = at(DEV, 'GOOD_QTY');
    step(
      `${DEV} engineering values (CURRENT A ≤ 2 decimals, GOOD_QTY @40010)`,
      typeof cur === 'number' && Math.abs(cur * 100 - Math.round(cur * 100)) < 1e-6 && Number.isInteger(gq) && gq >= 0,
      `CURRENT=${cur} GOOD_QTY=${gq}`,
    );

    // 구독: 10대 RPM
    const sub = await session.createSubscription2({ requestedPublishingInterval: 1000, requestedLifetimeCount: 600, requestedMaxKeepAliveCount: 10, publishingEnabled: true });
    let notes = 0;
    for (const d of devices.slice(0, 10)) {
      const mi = await sub.monitor({ nodeId: nid(`${d}.RPM`), attributeId: opcua.AttributeIds.Value }, { samplingInterval: 500, queueSize: 5, discardOldest: true }, opcua.TimestampsToReturn.Both);
      mi.on('changed', () => notes++);
    }
    await sleep(5000);
    step('subscription notifications', notes >= 10, `${notes} notifications in 5 s`);

    const rdv = async (key, dev = DEV) => (await session.read({ nodeId: nid(`${dev}.${key}`), attributeId: opcua.AttributeIds.Value })).value;
    const rd = async (key, dev = DEV) => (await rdv(key, dev)).value;
    const until = async (fn, sec = 10) => {
      for (let i = 0; i < sec * 4; i++) {
        if (await fn()) return true;
        await sleep(250);
      }
      return false;
    };
    // 설정값 쓰기(실제값) → Flex-Write → 시뮬 PLC → 다시 읽기. 쓰기 전 값은 restores 에 남겨 끝에서 되돌린다
    const setAndReadBack = async (dev, key, value) => {
      if (!restores.some((r) => r.tag === dev && r.key === key)) restores.push({ tag: dev, key, value: await rd(key, dev) });
      const code = await ws(dev, key, value);
      let back;
      const ok = code === 'Good' && (await until(async () => {
        back = await rdv(key, dev);
        return back.value === value && opcua.DataType[back.dataType] === typeName(fieldOf(dev, key));
      }, 6));
      return { ok, detail: `${code}, read ${back ? `${back.value} (${opcua.DataType[back.dataType]})` : '—'}` };
    };

    // ── 설정값 쓰기 (AI 가 쓰는 RW: MAX/MIN 전류·RPM, 깡통설정수량, DELAY TIME) ──
    let r = await setAndReadBack(DEV, 'CURRENT_MAX', 61.2);
    step(`${DEV} CURRENT_MAX ← 61.2 A (Double) → read back 61.2`, r.ok, r.detail);
    if (SIM_URL) {
      // PLC 쪽 값은 A × 100 (D3011 = 6120)
      const raw = await simReg(DEV, 'CURRENT_MAX').catch((e) => e.message);
      step(`${DEV} CURRENT_MAX in PLC = 6120 (D3011, sim)`, raw === 6120, String(raw));
    }
    r = await setAndReadBack(DEV, 'RPM_MAX', 1999);
    step(`${DEV} RPM_MAX ← 1999 (UInt16) → read back`, r.ok, r.detail);
    r = await setAndReadBack(DEV, 'CAN_SET_QTY', 70000);
    step(`${DEV} CAN_SET_QTY ← 70000 (UInt32, 2 words) → read back`, r.ok, r.detail);
    r = await setAndReadBack(DEV, 'DELAY_TIME', 123);
    step(`${DEV} DELAY_TIME ← 123 ms (UInt16) → read back`, r.ok, r.detail);

    // ── 거부 사례 ──
    const ro = [];
    for (const [key, value] of [['REMOTE_ON', true], ['REMOTE_STOP', true], ['REMOTE_CONTROL_ON', false], ['LOCAL_RUN_LAMP', true], ['CURRENT', 1.5], ['RPM', 1], ['CAN_CUR_QTY', 0], ['GOOD_QTY', 0]]) {
      ro.push(`${key}:${await ws(DEV, key, value)}`);
    }
    step('read-only tags reject writes (REMOTE ON/STOP included)', ro.every((c) => c.endsWith(':BadNotWritable')), ro.join(', '));
    const bad = [
      ['CURRENT_MAX 61.234', await wt(DEV, 'CURRENT_MAX', 'Double', 61.234), 'BadOutOfRange'],
      ['CURRENT_MAX -1', await wt(DEV, 'CURRENT_MAX', 'Double', -1), 'BadOutOfRange'],
      ['CURRENT_MAX 655.36', await wt(DEV, 'CURRENT_MAX', 'Double', 655.36), 'BadOutOfRange'],
      ['CURRENT_MAX as String', await wt(DEV, 'CURRENT_MAX', 'String', '61.2'), 'BadTypeMismatch'],
      ['RPM_MAX as Double', await wt(DEV, 'RPM_MAX', 'Double', 1500.5), 'BadTypeMismatch'],
    ];
    const arr = (await session.write({ nodeId: nid(`${DEV}.DELAY_TIME`), attributeId: opcua.AttributeIds.Value, value: { value: { dataType: opcua.DataType.UInt16, arrayType: opcua.VariantArrayType.Array, value: [] } } })).name;
    bad.push(['DELAY_TIME array', arr, 'BadTypeMismatch']);
    step('invalid setting values rejected (decimals, range, type, array)', bad.every(([, got, want]) => got === want), bad.map(([n, got]) => `${n}:${got}`).join(', '));
    step(`${DEV} settings unchanged after rejected writes`, (await rd('CURRENT_MAX')) === 61.2 && (await rd('RPM_MAX')) === 1999 && (await rd('DELAY_TIME')) === 123);

    // 쓰기 정책(registry): B 는 읽기 전용, A-new(맵 적용)는 설정값 쓰기 가능
    const BDEV = process.env.E2E_B_DEVICE || devices.find((t) => (regByTag.get(t) || {}).scope === 'B');
    if (BDEV && devices.includes(BDEV)) {
      const c = await ws(BDEV, 'DELAY_TIME', 0);
      step(`write blocked: ${BDEV} (B, read-only)`, c === 'BadNotWritable', c);
    }
    const ADEV = process.env.E2E_ANEW_DEVICE || 'H44';
    if (devices.includes(ADEV)) {
      r = await setAndReadBack(ADEV, 'DELAY_TIME', 321);
      step(`write allowed: ${ADEV} (${(regByTag.get(ADEV) || {}).scope}) DELAY_TIME ← 321`, r.ok, r.detail);
    }

    // ── 원격 운전 시퀀스 — REMOTE ON/STOP 은 PLC(HMI) 쪽 신호. 시뮬 /panel?cmd=on|stop 이 그 비트를 2초 펄스로 준다
    //    (시뮬 CMD_AUTO_RESET=0 기본값 전제 — 켜면 비트가 다음 스캔에 내려가 OPC UA 로 안 보인다) ──
    if (SIM_URL) {
      const panel = (tag, q) => post(`${SIM_URL}/panel?tag=${tag}&${q}`).then((x) => x.status, (e) => e.message);
      step(`${DEV} REMOTE_CONTROL_ON (PLC, 원격 가능)`, (await rd('REMOTE_CONTROL_ON')) === true);
      let p = await panel(DEV, 'cmd=stop');
      step(`${DEV} baseline: panel REMOTE STOP → stopped (RPM 0, STOP lamp)`, p === 200 && (await until(async () => (await rd('RPM')) === 0 && (await rd('LOCAL_STOP_LAMP')) === true, 20)), `HTTP ${p}, RPM=${await rd('RPM')}`);
      await sleep(1500); // PLC 스캔이 STOP 을 본 뒤에 ON — 같은 스캔에 둘 다 들어오면 STOP 이 이긴다
      const q0 = await rd('GOOD_QTY');
      p = await panel(DEV, 'cmd=on');
      step(`${DEV} REMOTE_ON pulse visible (PLC signal, read-only for AI)`, p === 200 && (await until(async () => (await rd('REMOTE_ON')) === true, 4)), `HTTP ${p}`);
      step(
        `${DEV} panel REMOTE ON → runs (RPM > 0, RUN lamp on)`,
        p === 200 && (await until(async () => (await rd('RPM')) > 0 && (await rd('LOCAL_RUN_LAMP')) === true && (await rd('LOCAL_STOP_LAMP')) === false, 15)),
        `HTTP ${p}, RPM=${await rd('RPM')} CURRENT=${await rd('CURRENT')}`,
      );
      step(`${DEV} GOOD_QTY increases while running`, await until(async () => (await rd('GOOD_QTY')) > q0, 20), `${q0} → ${await rd('GOOD_QTY')}`);
      // PLC 가 AI 설정값으로 경고를 판정: MAX전류를 현재전류 아래로 내리면 CURRENT_MAX_WARN, 되돌리면 해제
      const cw = await ws(DEV, 'CURRENT_MAX', 0.01);
      step(`${DEV} CURRENT_MAX ← 0.01 A → CURRENT_MAX_WARN (PLC)`, cw === 'Good' && (await until(async () => (await rd('CURRENT_MAX_WARN')) === true, 15)), cw);
      const cr = await ws(DEV, 'CURRENT_MAX', 61.2);
      step(`${DEV} CURRENT_MAX ← 61.2 A → warning clears`, cr === 'Good' && (await until(async () => (await rd('CURRENT_MAX_WARN')) === false, 10)), cr);
      p = await panel(DEV, 'cmd=stop');
      step(`${DEV} REMOTE_STOP pulse visible, REMOTE_ON cleared`, p === 200 && (await until(async () => (await rd('REMOTE_STOP')) === true && (await rd('REMOTE_ON')) === false, 4)), `HTTP ${p}`);
      step(`${DEV} panel REMOTE STOP → STOP lamp on, RPM 0`, p === 200 && (await until(async () => (await rd('LOCAL_STOP_LAMP')) === true && (await rd('RPM')) === 0, 20)), `HTTP ${p}, RPM=${await rd('RPM')}`);
    } else console.log('SKIP  remote run sequence, PLC raw value and fault steps — SIM_URL is empty');

    const back = await restoreAll();
    step('settings restored', back.every((c) => c.endsWith(':Good')), back.join(', '));

    // 로컬/원격 선택 스위치(시뮬 /panel remote=0|1) → REMOTE_CONTROL_ON 이 따라온다
    if (SIM_URL && devices.includes(PANEL_DEV)) {
      await post(`${SIM_URL}/panel?tag=${PANEL_DEV}&remote=0`);
      const off = await until(async () => (await rd('REMOTE_CONTROL_ON', PANEL_DEV)) === false, 6);
      await post(`${SIM_URL}/panel?tag=${PANEL_DEV}&remote=1`);
      const on = await until(async () => (await rd('REMOTE_CONTROL_ON', PANEL_DEV)) === true, 6);
      step(`${PANEL_DEV} REMOTE_CONTROL_ON follows panel (0 → false, 1 → true)`, off && on);
    }

    // 장애 주입(시뮬 HTTP) → Bad 품질 → 복구
    if (SIM_URL && devices.includes(FAULT_DEV)) {
      const dt = await rd('DELAY_TIME', FAULT_DEV); // 오프라인 쓰기 시험에 지금 값을 그대로 쓴다(혹시 쓰여도 무해)
      await post(`${SIM_URL}/fault?tag=${FAULT_DEV}&mode=down`);
      let st = '';
      for (let i = 0; i < 40; i++) {
        st = (await session.read({ nodeId: nid(`${FAULT_DEV}.RPM`), attributeId: opcua.AttributeIds.Value })).statusCode.name;
        if (st === 'BadCommunicationError') break;
        await sleep(500);
      }
      step(`${FAULT_DEV} down → BadCommunicationError`, st === 'BadCommunicationError', st);
      const wr = await ws(FAULT_DEV, 'DELAY_TIME', dt);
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
    if (session && restores.length) console.log(`restore after error: ${(await restoreAll().catch((e) => [e.message])).join(', ')}`);
    if (session) await session.close().catch(() => {});
    await client.disconnect().catch(() => {});
    fs.rmSync(pki, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${failed ? 'E2E FAILED' : 'E2E OK'} — ${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
