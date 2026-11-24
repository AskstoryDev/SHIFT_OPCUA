// ─ 설비 1대(=PLC 1대) 시뮬레이션 모델 — 프로파일(standard / no-dmp / former) 구동 ──────────
// D 메모리(=Holding Register 65,536워드)를 들고 tick()이 PLC 스캔처럼 지령을 해석하고 상태를 갱신한다.
//
// 읽기/쓰기와 시퀀스(고객 확인 2026-10-20, README '동작'): AI 가 쓰는 것은 REMOTE_ON / REMOTE_STOP 뿐, 나머지는 PLC 소유(읽기).
//   · REMOTE_CONTROL_ON (PLC → 읽기)  원격 제어 가능 상태. 현장 선택(로컬/원격)을 흉내 — 기본 1, HTTP /panel 로 전환.
//                                      0 이면 AI 의 REMOTE ON/STOP 을 받지 않고 로컬 운전(LOCAL_AUTO).
//   · REMOTE_ON         (AI → 쓰기)  리모트 컨트롤 시작 신호. 0→1 상승엣지(쓰기 시점 래치) → 원격 세션 시작,
//                                      설비RUN인터페이스로 즉시 운전. 레지스트리 remoteRun=false(원격 RUN 없음) 설비는 무시.
//   · REMOTE_STOP       (AI → 쓰기)  리모트 컨트롤 종료 신호 → 세션 종료, 설비STOP인터페이스로 정지. 1인 동안 기동 금지.
//   · REMOTE_ON_DELAY   (PLC → 읽기)  원격 세션 경과 시간(0.1초 단위, ***.*초). 세션 종료 후엔 마지막 값 유지, 새 시작 시 0.
//   · LOCAL RUN/STOP LAMP (PLC → 읽기) 운전 중 RUN 램프, 정지 중 STOP 램프.
//   · 깡통설정·현재수량 (PLC → 읽기)  설정수량은 PLC/HMI 값, 현재수량은 RPM 비례 증가. 포머는 A·B 두 라인.
//                                      어느 라인이든 설정수량 도달 → 완료신호 + 정지(FILL_DONE_STOP), 그 라인은 재기동 시 0부터.
//   · 전류/RPM·MAX/MIN·경고·DMP_ERR (PLC → 읽기). 전류/RPM 은 정격 부근 1차 지연+노이즈, 기동 후 WARN_MASK_S 경고 마스크.
//   · DMP_ERR(프로파일에 있을 때만): 운전 중 저확률 트립, DMP_ERR_S 동안 기동 불가 후 자동 해제.
//   · 이상 주입: 과전류/저전류/과속/저속 구간으로 경고 비트를 실제로 띄운다.
//   · PLC 소유(R) 영역은 매 스캔 덮어쓴다 — 상위가 써도 다음 스캔에 복원.

'use strict';

const { fieldsOf } = require('../../config/map');

const DEFAULTS = {
  wordOrder: 'LH',
  localAuto: true,
  localRunS: [120, 600],
  localStopS: [30, 120],
  initialRunningRatio: 0.7,
  remoteAllowedDefault: true, // 시작 시 REMOTE_CONTROL_ON(원격 가능) 상태
  remoteTogglePerHour: 0, // 현장 선택 스위치 로컬↔원격 전환 빈도(설비 1대, 시간당)
  dmpErrPerHour: 0.2,
  dmpErrS: [30, 120],
  anomalyPerHour: 0.5,
  anomalyS: [20, 90],
  fillDoneStop: true,
  cmdAutoReset: false,
  warnMaskS: 5, // RPM τ=1.5s → 5초 후 정격의 96% (MIN RPM=90% 오경고 방지)
  seed: 'saehan-modbus-sim',
};

function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function mulberry32(a) {
  return function rand() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

class EquipmentModel {
  constructor({ device, profiles, options = {}, now = 0 }) {
    this.device = device;
    this.tag = device.tag;
    this.opt = { ...DEFAULTS, ...options };
    this.fields = Object.fromEntries(fieldsOf(device, profiles).map((f) => [f.key, f]));
    for (const f of Object.values(this.fields)) {
      if (f.addr < 0 || f.addr + 1 > 0xffff) throw new Error(`${this.tag}: ${f.key} address ${f.addr} out of range`);
    }
    this.mem = new Uint16Array(65536);
    // PLC 소유(R) 비트 워드별 정의 비트 마스크 — 스캔마다 정의되지 않은 비트(상위가 써 넣은 값)는 지우고 정의된 비트는 보존
    this.rBitMask = new Map();
    for (const f of Object.values(this.fields)) {
      if (f.type === 'BIT' && f.access === 'R') this.rBitMask.set(f.addr, (this.rBitMask.get(f.addr) || 0) | (1 << f.bit));
    }
    this.rand = mulberry32(hashSeed(`${this.opt.seed}:${device.tag}`));
    const r = this.rand;

    this.lines = this.has('CAN_A_SET_QTY')
      ? [
          { set: 'CAN_A_SET_QTY', cur: 'CAN_A_CUR_QTY', done: 'CAN_A_FILL_DONE', acc: 0 },
          { set: 'CAN_B_SET_QTY', cur: 'CAN_B_CUR_QTY', done: 'CAN_B_FILL_DONE', acc: 0 },
        ]
      : this.has('CAN_SET_QTY')
        ? [{ set: 'CAN_SET_QTY', cur: 'CAN_CUR_QTY', done: 'CAN_FILL_DONE', acc: 0 }]
        : [];

    this.p = {
      nominalCurrent: 8 + r() * 12, // A
      nominalRpm: 1400 + Math.round(r() * 380),
      cansPerMin: 20 + r() * 40,
      phase: r() * Math.PI * 2,
    };

    // PLC/HMI 가 가진 한계값(읽기)과 초기 깡통 설정
    this.set('CURRENT_MAX', Math.round(this.p.nominalCurrent * 1.25 * 10));
    this.set('CURRENT_MIN', Math.round(this.p.nominalCurrent * 0.6 * 10));
    this.set('RPM_MAX', Math.round(this.p.nominalRpm * 1.08));
    this.set('RPM_MIN', Math.round(this.p.nominalRpm * 0.9));
    for (const l of this.lines) {
      const target = 200 + Math.floor(r() * 800);
      this.set(l.set, target);
      this.set(l.cur, Math.floor(r() * target * 0.5));
    }

    this.remoteAllowed = Boolean(this.opt.remoteAllowedDefault);
    this.session = null; // { since } 원격 세션(REMOTE ON ~ REMOTE STOP)
    this.elapsed = 0; // 0.1초 단위
    this.running = this.opt.localAuto ? r() < this.opt.initialRunningRatio : false;
    this.runningSince = this.running ? now - this.opt.warnMaskS * 1000 - 1 : null;
    this.s = { current: this.running ? this.p.nominalCurrent : 0, rpm: this.running ? this.p.nominalRpm : 0 };
    this.out = { current: 0, rpm: 0 };
    this.dmpErrUntil = 0;
    this.anomaly = null;
    this.lastStopReason = this.running ? null : 'init';
    this.prevRemoteOn = 0;
    this.latch = { onRise: false, stopSeen: false };
    this.stats = { starts: 0, stops: 0, trips: 0, writes: 0, sessions: 0 };
    const span = this.running ? this.opt.localRunS : this.opt.localStopS;
    this.nextLocalToggleAt = now + this.randIn(span) * 1000 * r();
    this.lastTick = now;
    this.writeStatus(now);
  }

  has(key) {
    return Boolean(this.fields[key]);
  }
  randIn([lo, hi]) {
    return lo + this.rand() * (hi - lo);
  }

  get(key) {
    const f = this.fields[key];
    if (!f) return 0;
    if (f.type === 'BIT') return (this.mem[f.addr] >> f.bit) & 1;
    if (f.type === 'DWORD') {
      const [lo, hi] = this.opt.wordOrder === 'HL' ? [this.mem[f.addr + 1], this.mem[f.addr]] : [this.mem[f.addr], this.mem[f.addr + 1]];
      return hi * 0x10000 + lo;
    }
    return this.mem[f.addr];
  }
  set(key, value) {
    const f = this.fields[key];
    if (!f) return;
    if (f.type === 'BIT') {
      const m = 1 << f.bit;
      if (f.access === 'R') {
        const others = (this.rBitMask.get(f.addr) || m) & ~m;
        this.mem[f.addr] = (this.mem[f.addr] & others) | (value ? m : 0);
      } else this.mem[f.addr] = value ? this.mem[f.addr] | m : this.mem[f.addr] & ~m;
    } else if (f.type === 'DWORD') {
      const v = clamp(Math.round(value), 0, 0xffffffff);
      const lo = v % 0x10000;
      const hi = Math.floor(v / 0x10000);
      this.mem[f.addr] = this.opt.wordOrder === 'HL' ? hi : lo;
      this.mem[f.addr + 1] = this.opt.wordOrder === 'HL' ? lo : hi;
    } else {
      this.mem[f.addr] = clamp(Math.round(value), 0, 0xffff);
    }
  }

  // 상위(Modbus master) 쓰기. 지령 비트 상승엣지는 여기서 래치.
  writeRegister(addr, value) {
    const v = value & 0xffff;
    const old = this.mem[addr];
    this.mem[addr] = v;
    this.stats.writes++;
    const on = this.fields.REMOTE_ON;
    const stop = this.fields.REMOTE_STOP;
    if (on && addr === on.addr && !((old >> on.bit) & 1) && (v >> on.bit) & 1) this.latch.onRise = true;
    if (stop && addr === stop.addr && (v >> stop.bit) & 1) this.latch.stopSeen = true;
  }

  // 현장 선택 스위치(로컬/원격) — 시뮬 HTTP /panel 또는 무작위 전환
  setRemoteAllowed(allowed, now) {
    this.remoteAllowed = Boolean(allowed);
    if (!this.remoteAllowed && this.session) this.endSession(now); // 로컬로 바뀌면 원격 세션 종료(운전 상태는 유지)
  }

  endSession(now) {
    if (!this.session) return;
    this.elapsed = Math.min(0xffff, Math.floor((now - this.session.since) / 100));
    this.session = null;
  }

  start(now, reason) {
    for (const l of this.lines) {
      const target = this.get(l.set);
      if (target > 0 && this.get(l.cur) >= target) {
        this.set(l.cur, 0); // 완료 라인 → 새 배치
        l.acc = 0;
      }
    }
    this.running = true;
    this.runningSince = now;
    this.lastStartReason = reason;
    this.stats.starts++;
    this.nextLocalToggleAt = now + this.randIn(this.opt.localRunS) * 1000;
  }

  stop(now, reason) {
    this.running = false;
    this.runningSince = null;
    this.lastStopReason = reason;
    this.stats.stops++;
    this.anomaly = null;
    this.nextLocalToggleAt = now + this.randIn(this.opt.localStopS) * 1000;
  }

  tick(now) {
    const o = this.opt;
    const r = this.rand;
    const dt = clamp((now - this.lastTick) / 1000, 0, 5);
    this.lastTick = now;

    if (o.remoteTogglePerHour > 0 && r() < (o.remoteTogglePerHour * dt) / 3600) this.setRemoteAllowed(!this.remoteAllowed, now);

    const onLevel = this.get('REMOTE_ON');
    const stopLevel = this.get('REMOTE_STOP');
    const onRise = this.latch.onRise || (onLevel === 1 && this.prevRemoteOn === 0);
    const stopCmd = this.latch.stopSeen || stopLevel === 1;
    this.latch.onRise = false;
    this.latch.stopSeen = false;
    this.prevRemoteOn = onLevel;

    if (this.dmpErrUntil && now >= this.dmpErrUntil) this.dmpErrUntil = 0;
    let dmpErr = this.dmpErrUntil > 0;

    if (this.remoteAllowed) {
      if (stopCmd) {
        // 리모트 컨트롤 종료 → 설비STOP인터페이스로 정지
        this.endSession(now);
        if (this.running) this.stop(now, 'remote-stop');
      } else if (onRise && this.device.remoteRun !== false && !dmpErr) {
        // 리모트 컨트롤 시작 → 새 세션(경과시간 0부터), 설비RUN인터페이스로 운전
        this.session = { since: now };
        this.elapsed = 0;
        this.stats.sessions++;
        if (!this.running) this.start(now, 'remote');
      }
    }
    if (!this.session && o.localAuto && now >= this.nextLocalToggleAt) {
      if (this.running) this.stop(now, 'local');
      else if (!dmpErr) this.start(now, 'local');
      else this.nextLocalToggleAt = now + 5000;
    }
    // 지령 자동 리셋: PLC가 스캔마다 지령 비트를 0으로 되돌림
    if (o.cmdAutoReset) {
      if (onLevel) this.set('REMOTE_ON', 0);
      if (stopLevel) this.set('REMOTE_STOP', 0);
      this.prevRemoteOn = 0;
    }

    if (this.has('DMP_ERR') && this.running && !dmpErr && o.dmpErrPerHour > 0 && r() < (o.dmpErrPerHour * dt) / 3600) {
      this.dmpErrUntil = now + this.randIn(o.dmpErrS) * 1000;
      dmpErr = true;
      this.stats.trips++;
      this.stop(now, 'dmp-err');
    }

    if (this.running && !this.anomaly && o.anomalyPerHour > 0 && r() < (o.anomalyPerHour * dt) / 3600) {
      const kinds = ['overcurrent', 'undercurrent', 'overspeed', 'underspeed'];
      this.anomaly = { kind: kinds[Math.floor(r() * kinds.length)], until: now + this.randIn(o.anomalyS) * 1000 };
    }
    if (this.anomaly && now >= this.anomaly.until) this.anomaly = null;

    const p = this.p;
    const kind = this.anomaly && this.anomaly.kind;
    let tgtI = 0;
    let tgtRpm = 0;
    if (this.running) {
      tgtRpm = p.nominalRpm * (kind === 'overspeed' ? 1.15 : kind === 'underspeed' ? 0.8 : 1);
      tgtI =
        p.nominalCurrent *
        (kind === 'overcurrent' ? 1.45 : kind === 'undercurrent' ? 0.4 : 1) *
        (0.98 + 0.02 * Math.sin(now / 7000 + p.phase));
    }
    this.s.current += (tgtI - this.s.current) * (1 - Math.exp(-dt / 0.8));
    this.s.rpm += (tgtRpm - this.s.rpm) * (1 - Math.exp(-dt / 1.5));
    if (!this.running && this.s.current < 0.05) this.s.current = 0;
    if (!this.running && this.s.rpm < 1) this.s.rpm = 0;

    if (this.running && this.lines.length) {
      const per = ((p.cansPerMin / 60) * (this.s.rpm / p.nominalRpm) * dt) / this.lines.length;
      for (const l of this.lines) {
        l.acc += per;
        const whole = Math.floor(l.acc);
        if (whole > 0) {
          l.acc -= whole;
          this.set(l.cur, this.get(l.cur) + whole);
        }
      }
      if (o.fillDoneStop && this.lines.some((l) => this.get(l.set) > 0 && this.get(l.cur) >= this.get(l.set))) {
        this.stop(now, 'fill-done'); // 원격 세션은 유지 — AI 가 새 REMOTE ON 으로 다음 배치 시작
      }
    }

    this.writeStatus(now);
  }

  writeStatus(now) {
    const r = this.rand;
    const running = this.running;
    const I = running ? this.s.current * (1 + (r() - 0.5) * 0.02) : this.s.current;
    const rpm = running ? this.s.rpm + (r() - 0.5) * 4 : this.s.rpm;
    this.out.current = Math.max(0, Math.round(I * 10));
    this.out.rpm = Math.max(0, Math.round(rpm));
    this.set('CURRENT', this.out.current);
    this.set('RPM', this.out.rpm);

    const settled = running && now - this.runningSince >= this.opt.warnMaskS * 1000;
    this.set('CURRENT_MAX_WARN', settled && this.out.current > this.get('CURRENT_MAX'));
    this.set('CURRENT_MIN_WARN', settled && this.out.current < this.get('CURRENT_MIN'));
    this.set('RPM_MAX_WARN', settled && this.out.rpm > this.get('RPM_MAX'));
    this.set('RPM_MIN_WARN', settled && this.out.rpm < this.get('RPM_MIN'));
    for (const l of this.lines) this.set(l.done, this.get(l.set) > 0 && this.get(l.cur) >= this.get(l.set));
    this.set('DMP_ERR', this.dmpErrUntil > 0);
    this.set('REMOTE_CONTROL_ON', this.remoteAllowed);
    if (this.session) this.elapsed = Math.min(0xffff, Math.floor((now - this.session.since) / 100));
    this.set('REMOTE_ON_DELAY', this.elapsed);
    this.set('LOCAL_RUN_LAMP', running);
    this.set('LOCAL_STOP_LAMP', !running);
  }

  snapshot() {
    return {
      tag: this.tag,
      profile: this.device.profile,
      remoteAllowed: this.remoteAllowed,
      remoteSession: Boolean(this.session),
      remoteElapsedS: this.elapsed / 10,
      running: this.running,
      current: this.out.current / 10,
      rpm: this.out.rpm,
      lamps: { run: this.get('LOCAL_RUN_LAMP'), stop: this.get('LOCAL_STOP_LAMP') },
      cans: this.lines.map((l) => `${this.get(l.cur)}/${this.get(l.set)}${this.get(l.done) ? ' done' : ''}`),
      dmpErr: this.get('DMP_ERR') === 1,
      warn: ['CURRENT_MAX_WARN', 'CURRENT_MIN_WARN', 'RPM_MAX_WARN', 'RPM_MIN_WARN'].filter((k) => this.get(k)),
      anomaly: this.anomaly ? this.anomaly.kind : null,
      lastStopReason: this.lastStopReason,
      stats: { ...this.stats },
    };
  }
}

module.exports = { EquipmentModel, DEFAULTS };
