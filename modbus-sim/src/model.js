// ─ 설비 1대(=PLC 1대) 시뮬레이션 모델 — 프로파일(standard / no-dmp / former) 구동 ──────────
// D 메모리(=Holding Register 65,536워드)를 들고 tick()이 PLC 스캔처럼 신호를 해석하고 상태를 갱신한다.
//
// 읽기/쓰기(V3.0): AI 가 쓰는 것은 설정값(RW)뿐 — MAX/MIN 전류, MAX/MIN RPM, 깡통설정수량, DELAY TIME.
//   설정값은 시작할 때 기본값을 한 번 넣고 그 뒤로는 모델이 쓰지 않는다. 경고·채움완료는 매 스캔 이 레지스터의 현재값으로 판정한다.
//   · REMOTE_CONTROL_ON   원격 제어 가능 상태. 로컬/원격 선택 스위치를 흉내 — 기본 1, HTTP /panel?remote= 로 전환.
//                         0 이면 REMOTE ON/STOP 을 받지 않고 로컬 운전(LOCAL_AUTO).
//   · REMOTE_ON           리모트 컨트롤 시작 신호(PLC 쪽). 0→1 상승엣지(래치) → 원격 세션 시작, 설비RUN인터페이스로 운전.
//                         레지스트리 remoteRun=false(원격 RUN 없음) 설비는 무시. 시뮬에서는 HTTP /panel?cmd=on 이 켠다.
//   · REMOTE_STOP         리모트 컨트롤 종료 신호(PLC 쪽) → 세션 종료, 설비STOP인터페이스로 정지. 1인 동안 기동 금지(로컬 포함). /panel?cmd=stop.
//                         Modbus 로 D3001·D3002 를 직접 써도 같은 신호로 본다(AI 쓰기는 Node-RED 정책이 막는다).
//   · LOCAL RUN/STOP LAMP 운전 중 RUN 램프, 정지 중 STOP 램프.
//   · 현재전류(PLC 값 = A×100)·RPM 은 정격 부근 1차 지연+노이즈. 경고 = 현재값과 MAX/MIN 설정값 비교, 기동 후 WARN_MASK_S 동안 마스크.
//   · 깡통현재수량은 RPM 비례 증가(포머는 A·B 두 라인). 어느 라인이든 현재수량 ≥ 설정수량 → 완료신호 + 정지(FILL_DONE_STOP),
//     그 라인은 재기동 시 0부터. 설정수량 0 은 목표 없음.
//   · 양품수량(D10~11, 2WORD)은 깡통이 하나 찰 때마다 1 늘어나는 누적값. D0~D9 는 0.
//   · DELAY_TIME 은 저장만 한다(시뮬 동작에는 영향 없음).
//   · DMP_ERR(프로파일에 있을 때만): 운전 중 저확률 트립, DMP_ERR_S 동안 기동 불가 후 자동 해제.
//   · 이상 주입: 과전류/저전류/과속/저속 구간. 기본 설정값이면 해당 경고 비트가 실제로 켜진다.
//   · 상태 비트·전류·RPM·양품수량은 매 스캔 다시 쓴다 — 상위가 써도 다음 스캔에 복원.

'use strict';

const { fieldsOf } = require('../../config/map');

const DEFAULTS = {
  wordOrder: 'LH',
  localAuto: true,
  localRunS: [120, 600],
  localStopS: [30, 120],
  initialRunningRatio: 0.7,
  remoteAllowedDefault: true, // 시작 시 REMOTE_CONTROL_ON(원격 가능) 상태
  remoteTogglePerHour: 0, // 로컬/원격 선택 스위치 전환 빈도(설비 1대, 시간당)
  dmpErrPerHour: 0.2,
  dmpErrS: [30, 120],
  anomalyPerHour: 0.5,
  anomalyS: [20, 90],
  fillDoneStop: true,
  cmdAutoReset: false,
  warnMaskS: 5, // RPM τ=1.5s → 5초 후 정격의 96% (MIN RPM=90% 오경고 방지)
  seed: 'saehan-modbus-sim',
};

// 시작 시 설정값 기본: 정격 대비 배율. 이상 주입 배율(과전류 1.45·저전류 0.4·과속 1.15·저속 0.8)이 이 범위를 넘는다
const LIMITS = { currentMax: 1.25, currentMin: 0.6, rpmMax: 1.08, rpmMin: 0.9 };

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
      nominalCurrent: 20 + r() * 25, // A (20~45A)
      nominalRpm: 1400 + Math.round(r() * 380),
      cansPerMin: 20 + r() * 40,
      phase: r() * Math.PI * 2,
    };

    // 설정값(RW) 기본 — 여기서 한 번만 쓴다. 전류는 PLC 값 = A×100
    this.set('CURRENT_MAX', Math.round(this.p.nominalCurrent * LIMITS.currentMax * 100));
    this.set('CURRENT_MIN', Math.round(this.p.nominalCurrent * LIMITS.currentMin * 100));
    this.set('RPM_MAX', Math.round(this.p.nominalRpm * LIMITS.rpmMax));
    this.set('RPM_MIN', Math.round(this.p.nominalRpm * LIMITS.rpmMin));
    this.set('DELAY_TIME', 0);
    for (const l of this.lines) {
      const target = 200 + Math.floor(r() * 800);
      this.set(l.set, target);
      this.set(l.cur, Math.floor(r() * target * 0.5));
    }

    this.remoteAllowed = Boolean(this.opt.remoteAllowedDefault);
    this.session = null; // { since } 원격 세션(REMOTE ON ~ REMOTE STOP)
    this.running = this.opt.localAuto ? r() < this.opt.initialRunningRatio : false;
    this.runningSince = this.running ? now - this.opt.warnMaskS * 1000 - 1 : null;
    this.s = { current: this.running ? this.p.nominalCurrent : 0, rpm: this.running ? this.p.nominalRpm : 0 };
    this.out = { current: 0, rpm: 0 };
    this.dmpErrUntil = 0;
    this.anomaly = null;
    this.lastStopReason = this.running ? null : 'init';
    this.prevRemoteOn = 0;
    this.latch = { onRise: false, stopSeen: false };
    this.release = new Map(); // /panel 펄스: 신호 키 → 내릴 시각
    this.stats = { starts: 0, stops: 0, trips: 0, writes: 0, sessions: 0 };
    const span = this.running ? this.opt.localRunS : this.opt.localStopS;
    this.nextLocalToggleAt = now + this.randIn(span) * 1000 * r();
    this.good = Math.floor(r() * 100000); // 양품수량 시작값(설비마다 다르게, 일부는 2WORD 상위 워드까지)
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

  // 상위(Modbus master) 쓰기. 어느 D 주소든 저장한다. REMOTE ON/STOP 워드가 바뀌면 신호로 래치.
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

  // PLC 쪽 REMOTE ON/STOP 신호 — 시뮬 HTTP /panel?cmd=on|stop (HTTP 기본 2초 펄스).
  // 반대쪽 비트는 내리고 이쪽 비트를 올린다. 이미 1 이어도 새 신호(0→1)로 본다.
  // holdMs > 0 이면 그 시간 뒤 비트를 내리고(펄스), 0 이면 다음 명령까지 유지. CMD_AUTO_RESET 이면 다음 스캔에 내려간다.
  panelCommand(cmd, now, holdMs = 0) {
    if (cmd !== 'on' && cmd !== 'stop') throw new Error(`cmd must be on|stop`);
    const [key, other] = cmd === 'on' ? ['REMOTE_ON', 'REMOTE_STOP'] : ['REMOTE_STOP', 'REMOTE_ON'];
    this.set(other, 0);
    this.set(key, 1);
    this.release.delete(other);
    if (holdMs > 0) this.release.set(key, now + holdMs);
    else this.release.delete(key);
    if (cmd === 'on') this.latch.onRise = true;
    else this.latch.stopSeen = true;
  }

  // 로컬/원격 선택 스위치 — 시뮬 HTTP /panel?remote= 또는 무작위 전환
  setRemoteAllowed(allowed) {
    this.remoteAllowed = Boolean(allowed);
    if (!this.remoteAllowed) this.session = null; // 로컬로 바뀌면 원격 세션 종료(운전 상태는 유지)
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

    if (o.remoteTogglePerHour > 0 && r() < (o.remoteTogglePerHour * dt) / 3600) this.setRemoteAllowed(!this.remoteAllowed);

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
        this.session = null;
        if (this.running) this.stop(now, 'remote-stop');
      } else if (onRise && this.device.remoteRun !== false && !dmpErr) {
        // 리모트 컨트롤 시작 → 새 세션, 설비RUN인터페이스로 운전
        this.session = { since: now };
        this.stats.sessions++;
        if (!this.running) this.start(now, 'remote');
      }
    }
    if (!this.session && o.localAuto && now >= this.nextLocalToggleAt) {
      if (this.running) this.stop(now, 'local');
      else if (!dmpErr && !(this.remoteAllowed && stopCmd)) this.start(now, 'local');
      else this.nextLocalToggleAt = now + 5000; // DMP ERR 중이거나 REMOTE STOP 이 1 인 동안은 로컬 기동도 미룬다
    }
    // 신호 자동 리셋: PLC가 스캔마다 신호 비트를 0으로 되돌림
    if (o.cmdAutoReset) {
      if (onLevel) this.set('REMOTE_ON', 0);
      if (stopLevel) this.set('REMOTE_STOP', 0);
      this.prevRemoteOn = 0;
    }
    // /panel 펄스 끝 → 비트 내림
    for (const [key, until] of this.release) {
      if (now >= until) {
        this.set(key, 0);
        this.release.delete(key);
      }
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
    if (!this.running && this.s.current < 0.005) this.s.current = 0;
    if (!this.running && this.s.rpm < 1) this.s.rpm = 0;

    if (this.running && this.lines.length) {
      const per = ((p.cansPerMin / 60) * (this.s.rpm / p.nominalRpm) * dt) / this.lines.length;
      for (const l of this.lines) {
        l.acc += per;
        const whole = Math.floor(l.acc);
        if (whole > 0) {
          l.acc -= whole;
          this.set(l.cur, this.get(l.cur) + whole);
          this.good = (this.good + whole) % 0x100000000;
        }
      }
      if (o.fillDoneStop && this.lines.some((l) => this.get(l.set) > 0 && this.get(l.cur) >= this.get(l.set))) {
        this.stop(now, 'fill-done'); // 원격 세션은 유지 — 다음 REMOTE ON 으로 다음 배치 시작
      }
    }

    this.writeStatus(now);
  }

  writeStatus(now) {
    const r = this.rand;
    const running = this.running;
    const I = running ? this.s.current * (1 + (r() - 0.5) * 0.02) : this.s.current;
    const rpm = running ? this.s.rpm + (r() - 0.5) * 4 : this.s.rpm;
    this.out.current = Math.max(0, Math.round(I * 100)); // A×100
    this.out.rpm = Math.max(0, Math.round(rpm));
    this.set('CURRENT', this.out.current);
    this.set('RPM', this.out.rpm);

    // 경고: 상위가 쓴 MAX/MIN 의 현재값 기준
    const settled = running && now - this.runningSince >= this.opt.warnMaskS * 1000;
    this.set('CURRENT_MAX_WARN', settled && this.out.current > this.get('CURRENT_MAX'));
    this.set('CURRENT_MIN_WARN', settled && this.out.current < this.get('CURRENT_MIN'));
    this.set('RPM_MAX_WARN', settled && this.out.rpm > this.get('RPM_MAX'));
    this.set('RPM_MIN_WARN', settled && this.out.rpm < this.get('RPM_MIN'));
    for (const l of this.lines) this.set(l.done, this.get(l.set) > 0 && this.get(l.cur) >= this.get(l.set));
    this.set('DMP_ERR', this.dmpErrUntil > 0);
    this.set('REMOTE_CONTROL_ON', this.remoteAllowed);
    this.set('LOCAL_RUN_LAMP', running);
    this.set('LOCAL_STOP_LAMP', !running);
    this.set('GOOD_QTY', this.good);
  }

  snapshot() {
    return {
      tag: this.tag,
      profile: this.device.profile,
      remoteAllowed: this.remoteAllowed,
      remoteSession: Boolean(this.session),
      running: this.running,
      current: this.out.current / 100,
      rpm: this.out.rpm,
      lamps: { run: this.get('LOCAL_RUN_LAMP'), stop: this.get('LOCAL_STOP_LAMP') },
      cans: this.lines.map((l) => `${this.get(l.cur)}/${this.get(l.set)}${this.get(l.done) ? ' done' : ''}`),
      goodQty: this.get('GOOD_QTY'),
      dmpErr: this.get('DMP_ERR') === 1,
      warn: ['CURRENT_MAX_WARN', 'CURRENT_MIN_WARN', 'RPM_MAX_WARN', 'RPM_MIN_WARN'].filter((k) => this.get(k)),
      anomaly: this.anomaly ? this.anomaly.kind : null,
      lastStopReason: this.lastStopReason,
      stats: { ...this.stats },
      regs: Object.fromEntries(Object.keys(this.fields).map((k) => [k, this.get(k)])), // 필드별 PLC 값(원시값, 배율 미적용)
    };
  }
}

module.exports = { EquipmentModel, DEFAULTS, LIMITS };
