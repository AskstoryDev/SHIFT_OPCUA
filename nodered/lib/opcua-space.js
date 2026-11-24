// ─ OPC UA 주소공간: 레지스트리 → Objects/SAEHAN/SCREW/<설비>/<태그> ─────────────────────
// iiot-opcua Flex Server 의 주소공간 스크립트(vm2 샌드박스)는 한 줄 shim 만 두고, 실제 노드 생성은 여기서
// 호스트 코드로 한다 → 읽기마다 vm2 프록시를 거치지 않고, 이 파일은 Node-RED 없이도 테스트 가능.
//
// NodeId  ns=1;s=SAEHAN.SCREW.<TAG>.<FIELD>   (Kepware 의 Channel.Device.Tag 와 같은 점 구분 규칙)
// 타입    BIT→Boolean, WORD→UInt16, DWORD→UInt32 (원시값, 스케일 미적용 — 현장 단위 확인 후 결정)
// 품질    폴링 GOOD → Good / 오래됨 → UncertainLastUsableValue / 통신 끊김 → BadCommunicationError(마지막 값)
//         첫 읽기 전 → BadWaitingForInitialData. sourceTimestamp = 마지막 Modbus 읽기 성공 시각
// 쓰기    프로파일 RW 이고 쓰기 정책(WRITE_POLICY, 기본 registry)이 허용한 태그만 CurrentWrite. Flex-Write 완료 후 결과 반환
//         (오프라인 BadNoCommunication, 범위 밖 BadOutOfRange, 배열 Variant BadTypeMismatch,
//          REMOTE_CONTROL_ON=0 인데 REMOTE_ON → BadInvalidState)
//         registry 정책: AI 메모리 테이블 미적용 설비(신규 27·B 53)는 전부 읽기 전용, 원격 RUN 없는 설비는 REMOTE_ON 읽기 전용
// 상태    <TAG>._Online / _Quality / _LastUpdate / _Error / _IP / _Name / _Scope / _MapStatus, 그리고 SCREW._Summary.*
'use strict';

const TYPE = { BIT: 'Boolean', WORD: 'UInt16', DWORD: 'UInt32' };

function buildAddressSpace({ opcua, addressSpace, config, getDevice, rootName = 'SAEHAN', processName = 'SCREW', samplingMs = 500, writePolicy = 'registry' }) {
  const { DataType, DataValue, Variant, StatusCodes, VariantArrayType } = opcua;
  const ns = addressSpace.getOwnNamespace();
  const { registry, profiles } = config;
  const { fieldsOf } = config.map;
  const RO = 'CurrentRead';
  const RW = 'CurrentRead | CurrentWrite';

  const root = ns.addFolder(addressSpace.rootFolder.objects, { nodeId: `s=${rootName}`, browseName: rootName });
  const proc = ns.addFolder(root, { nodeId: `s=${rootName}.${processName}`, browseName: processName });
  const base = `${rootName}.${processName}`;
  let variables = 0;

  const statusOf = (p, now) => {
    if (!p || !p.lastGood) return StatusCodes.BadWaitingForInitialData;
    const q = p.quality(now);
    return q === 'GOOD' ? StatusCodes.Good : q === 'UNCERTAIN' ? StatusCodes.UncertainLastUsableValue : StatusCodes.BadCommunicationError;
  };
  const dv = (dataType, value, statusCode, sourceTimestamp) =>
    new DataValue({
      value: value === undefined || value === null ? new Variant({ dataType: DataType.Null }) : new Variant({ dataType, value }),
      statusCode,
      sourceTimestamp,
      serverTimestamp: new Date(),
    });
  const writeStatus = (err) => {
    switch (err && err.code) {
      case 'offline':
      case 'comm':
        return StatusCodes.BadNoCommunication;
      case 'timeout':
        return StatusCodes.BadTimeout;
      case 'read-only':
        return StatusCodes.BadNotWritable;
      case 'not-permitted':
        return StatusCodes.BadUserAccessDenied;
      case 'not-ready':
        return StatusCodes.BadInvalidState;
      case 'bad-value':
        return StatusCodes.BadOutOfRange;
      case 'queue-full':
        return StatusCodes.BadTooManyOperations;
      default:
        return StatusCodes.BadInternalError;
    }
  };

  for (const dev of registry.devices) {
    const folder = ns.addObject({
      organizedBy: proc,
      nodeId: `s=${base}.${dev.tag}`,
      browseName: dev.tag,
      description:
        `${dev.name} (${dev.vendor} ${dev.ip}, ${dev.scope || '-'}, map ${dev.mapStatus || '-'}, profile ${dev.profile})` +
        (dev.remoteRun === false ? ' · 원격 RUN 없음' : '') +
        (dev.eStopWired ? ' · ⚠ REMOTE STOP=비상정지 회로' : ''),
    });
    const id = (k) => `s=${base}.${dev.tag}.${k}`;

    for (const f of fieldsOf(dev, profiles, { policy: writePolicy })) {
      const dataType = DataType[TYPE[f.type]];
      const value = {
        timestamped_get: () => {
          const p = getDevice(dev.tag);
          const now = Date.now();
          const raw = p && p.values ? p.values[f.key] : undefined;
          const v = raw === undefined ? undefined : f.type === 'BIT' ? raw === 1 : raw;
          return dv(dataType, v, statusOf(p, now), p && p.lastGood ? new Date(p.lastGood) : null);
        },
      };
      if (f.writable) {
        value.set = (variant, callback) => {
          // 스칼라만 허용(배열 Variant 가 0 으로 바뀌어 PLC 에 쓰이는 것을 막는다)
          if (variant.arrayType !== undefined && variant.arrayType !== VariantArrayType.Scalar) return callback(null, StatusCodes.BadTypeMismatch);
          const p = getDevice(dev.tag);
          if (!p) return callback(null, StatusCodes.BadNoCommunication);
          p.write(f.key, variant.value).then(
            () => callback(null, StatusCodes.Good),
            (err) => callback(null, writeStatus(err)),
          );
        };
      }
      ns.addVariable({
        componentOf: folder,
        nodeId: id(f.key),
        browseName: f.key,
        displayName: f.key,
        description: `${f.label} (D${f.d}${f.type === 'BIT' ? '.' + f.bit : ''}${f.type === 'DWORD' ? '~D' + (f.d + 1) : ''})`,
        dataType: TYPE[f.type],
        accessLevel: f.writable ? RW : RO,
        userAccessLevel: f.writable ? RW : RO,
        minimumSamplingInterval: samplingMs,
        value,
      });
      variables++;
    }

    const status = [
      ['_Online', 'Boolean', (p) => Boolean(p && p.state === 'online')],
      ['_Quality', 'String', (p) => (p ? p.quality() : 'BAD')],
      ['_LastUpdate', 'DateTime', (p) => (p && p.lastGood ? new Date(p.lastGood) : null)],
      ['_Error', 'String', (p) => (p && p.lastError) || ''],
      ['_IP', 'String', () => dev.ip],
      ['_Name', 'String', () => dev.name],
      ['_Scope', 'String', () => dev.scope || ''],
      ['_MapStatus', 'String', () => dev.mapStatus || ''],
    ];
    for (const [key, type, fn] of status) {
      ns.addVariable({
        componentOf: folder,
        nodeId: id(key),
        browseName: key,
        dataType: type,
        accessLevel: RO,
        userAccessLevel: RO,
        minimumSamplingInterval: samplingMs,
        value: { timestamped_get: () => dv(DataType[type], fn(getDevice(dev.tag)), StatusCodes.Good, new Date()) },
      });
      variables++;
    }
  }

  const summaryFolder = ns.addObject({ organizedBy: proc, nodeId: `s=${base}._Summary`, browseName: '_Summary' });
  const count = (q) => registry.devices.filter((d) => {
    const p = getDevice(d.tag);
    return p ? p.quality() === q : q === 'BAD';
  }).length;
  for (const [key, fn] of [
    ['Devices', () => registry.devices.length],
    ['Good', () => count('GOOD')],
    ['Uncertain', () => count('UNCERTAIN')],
    ['Bad', () => count('BAD')],
  ]) {
    ns.addVariable({
      componentOf: summaryFolder,
      nodeId: `s=${base}._Summary.${key}`,
      browseName: key,
      dataType: 'UInt32',
      accessLevel: RO,
      userAccessLevel: RO,
      minimumSamplingInterval: 1000,
      value: { timestamped_get: () => dv(DataType.UInt32, fn(), StatusCodes.Good, new Date()) },
    });
  }
  return { devices: registry.devices.length, variables };
}

module.exports = { buildAddressSpace, TYPE };
