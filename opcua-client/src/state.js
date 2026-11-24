// ─ 설비별 캐시: OPC UA 값 변경을 모아 MQTT 메시지(설비당 1건)로 만든다 ─────────────────
'use strict';

const STATUS_KEYS = { _Online: 'online', _Quality: 'quality', _LastUpdate: 'lastUpdate', _Error: 'error' };

function jsValue(v) {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'bigint') return Number(v);
  if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' && typeof v[1] === 'number') return v[0] * 2 ** 32 + v[1]; // (U)Int64
  return v === undefined ? null : v;
}

class DeviceCache {
  constructor(device) {
    this.device = device;
    this.tag = device.tag;
    this.values = {};
    this.codes = {}; // 필드별 StatusCode 이름
    this.sourceTs = 0;
    this.status = { online: false, quality: 'BAD', lastUpdate: null, error: 'no data yet' };
    this.dirtyData = false;
    this.dirtyStatus = false;
    this.known = false; // OPC UA 값을 한 번이라도 받았거나 끊김을 확인했을 때만 status 발행(기동 직후 거짓 BAD 방지)
    this.hasData = false; // 필드 값을 한 번이라도 받았을 때만 data 발행 — 빈 values 로 잔류된 마지막 값을 덮지 않게
  }

  // key: 필드 이름 또는 상태 변수(_Online …), dv: { value, statusCode(이름), sourceTimestamp }
  update(key, { value, status, sourceTimestamp }) {
    this.known = true;
    const bad = typeof status === 'string' && status.startsWith('Bad');
    if (STATUS_KEYS[key]) {
      // 상태 변수를 못 읽음(서버에 그 설비가 없음 BadNodeIdUnknown 등) — null 로 덮지 않고 BAD + 사유로.
      // 사유는 변수와 무관하게(같은 상태가 매 주기 다시 발행되지 않게)
      if (bad) return this.setLinkProblem('BAD', status === 'BadNodeIdUnknown' ? 'not on OPC UA server (BadNodeIdUnknown)' : `opcua ${status}`);
      const k = STATUS_KEYS[key];
      const v = key === '_Error' ? value || null : jsValue(value);
      if (this.status[k] !== v) {
        const before = this.quality();
        this.status[k] = v;
        // lastUpdate 는 매 폴링마다 바뀌므로 값만 갱신(발행은 online/quality/error 가 바뀔 때만)
        if (key !== '_LastUpdate') this.dirtyStatus = true;
        if (this.quality() !== before) this.dirtyData = true;
      }
      return;
    }
    const v = jsValue(value);
    if (bad && v === null) {
      // 값 없는 Bad(Node-RED 재시작 직후 BadWaitingForInitialData, 없는 노드 등): 품질만 BAD 로, 마지막 값은 그대로 둔다
      // (빈 값으로 잔류된 마지막 값을 덮지 않게 — 아직 값을 받은 적이 없으면 data 를 내지 않는다)
      if (this.codes[key] !== status) {
        this.codes[key] = status;
        this.dirtyData = true;
      }
      return;
    }
    this.hasData = true;
    if (this.values[key] !== v || this.codes[key] !== status) {
      this.values[key] = v;
      this.codes[key] = status;
      this.dirtyData = true;
    }
    const ts = sourceTimestamp instanceof Date ? sourceTimestamp.getTime() : 0;
    if (ts > this.sourceTs) this.sourceTs = ts;
  }

  // 마지막 정상 폴링 시각(ms) — 쓰기 뒤 되읽기 확인에 쓴다
  lastPollMs() {
    const t = this.status.lastUpdate ? Date.parse(this.status.lastUpdate) : NaN;
    return Number.isNaN(t) ? 0 : t;
  }

  // 브리지 쪽에서 본 연결 문제를 상태에 반영(데이터는 마지막 값 유지). 실제로 바뀐 것이 있을 때만 다시 발행
  setLinkProblem(quality, reason) {
    this.known = true;
    const before = this.quality();
    const next = { ...this.status, quality, error: reason };
    if (quality === 'BAD') next.online = false;
    if (next.online !== this.status.online || next.quality !== this.status.quality || next.error !== this.status.error) {
      this.status = next;
      this.dirtyStatus = true;
    }
    if (this.quality() !== before) this.dirtyData = true; // 잔류 data 의 quality 도 함께
  }

  // OPC UA 세션 끊김 → BAD
  markDisconnected(reason) {
    this.setLinkProblem('BAD', reason);
  }

  // OPC UA 가 조용함(알림·keepalive 없음) → UNCERTAIN. 이미 BAD 인 설비는 그대로
  markStale(reason) {
    if (this.status.quality === 'BAD') return;
    this.setLinkProblem('UNCERTAIN', reason);
  }

  quality() {
    const bad = Object.values(this.codes).some((c) => typeof c === 'string' && c.startsWith('Bad'));
    if (bad) return 'BAD';
    return this.status.quality || 'BAD';
  }

  // sourceTs = 이 값들이 맞는 마지막 PLC(Modbus) 읽기 시각 — 필드 sourceTimestamp 와 _LastUpdate 중 늦은 쪽
  // (필드 시각이 없거나 서버가 값이 바뀔 때만 시각을 바꾸는 경우에도 '값은 그대로지만 방금 읽음'을 구분하게)
  dataPayload(now) {
    const src = Math.max(this.sourceTs, this.lastPollMs());
    return {
      tag: this.tag,
      name: this.device.name,
      scope: this.device.scope,
      ts: new Date(now).toISOString(),
      sourceTs: src ? new Date(src).toISOString() : null,
      quality: this.quality(),
      values: this.values,
    };
  }

  statusPayload(now) {
    return { tag: this.tag, ...this.status, ts: new Date(now).toISOString() };
  }
}

module.exports = { DeviceCache, STATUS_KEYS, jsValue };
