// ─ 고정 주기 폴러: 벽시계 주기 경계마다 읽기 → 반영 → onTick(경계 시각) ─────────────────────────
// · 경계에 맞춘다(1초면 매 정초) — onTick 의 at 이 같으면 같은 주기의 발행. 주기는 일어난 순서대로만 낸다(늦게 깨도 뒤집히지 않음).
//   시스템 시계가 뒤로 가면(NTP 보정 등) at 도 그만큼 뒤로 가지만 발행은 멈추지 않는다
// · 그 주기의 onTick 은 '경계 + 읽기 제한시간(주기보다 짧게)' 안에 나간다 — 늦은 읽기를 기다리느라 주기를 놓치지 않게
// · 늦게 끝난 읽기도 버리지 않고 반영한다(다음 주기에 발행). 앞 읽기가 끝나기 전엔 새 읽기를 시작하지 않으므로
//   늦은 결과가 더 새 결과를 덮는 일은 없다 — 멈춘 서버에 요청이 쌓이지도 않는다
// · 읽기를 못 해도(연결 없음·실패·건너뜀) onTick 은 매 주기 부른다 — 소비자는 품질·sourceTs 로 판단
'use strict';

function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, reject) => {
      t = setTimeout(() => reject(Object.assign(new Error(`${what} timed out after ${ms}ms`), { timeout: true })), ms);
    }),
  ]);
}

// 다음 주기 경계. 타이머가 경계보다 조금 일찍 깨도 같은 경계를 두 번 내지 않고, 시계가 한 주기 이상 뒤로 가면 다시 맞춘다
function nextBoundary(now, period, last = 0) {
  const next = (Math.floor(now / period) + 1) * period;
  return next <= last && last - now < period ? last + period : next;
}

// 경계부터 잰 읽기 제한시간 — 주기보다 짧게(최대 10초)
function readTimeoutFor(periodMs) {
  return Math.round(Math.max(50, Math.min(periodMs - Math.min(200, periodMs / 4), 10_000)));
}

class Poller {
  // canRead() → 지금 읽어도 되나, read() → Promise<결과>, onResult(결과), onError(err), onTick(at)
  // timeout(promise, ms) — 시험에서 바꿔 끼울 수 있게(기본: 실제 타이머)
  constructor({ periodMs, readTimeoutMs = readTimeoutFor(periodMs), now = Date.now, timeout = (p, ms) => withTimeout(p, ms, 'poll read'), canRead, read, onResult, onError, onTick }) {
    Object.assign(this, { periodMs, readTimeoutMs, now, timeout, canRead, read, onResult, onError, onTick });
    this.timer = null;
    this.inflight = null;
    this.gen = 0; // reset() 이 올린다 — 버린 연결의 늦은 결과를 무시
    this.lastTickAt = 0;
    this.tickSeq = 0; // 타이머가 깬 순서
    this.lastEmittedSeq = 0;
    this.stopped = true;
    this.counters = { polls: 0, pollLate: 0, pollErrors: 0, pollSkipped: 0 };
    this.lastReadMs = null;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
  }

  // 연결을 버릴 때 — 끝나지 않는 읽기가 있어도 새 연결에서 바로 읽기 시작
  reset() {
    this.gen++;
    this.inflight = null;
  }

  schedule() {
    if (this.stopped) return;
    const p = this.periodMs;
    const now = this.now();
    const next = nextBoundary(now, p, this.lastTickAt);
    this.timer = setTimeout(() => {
      this.timer = null;
      const t = this.now();
      const cur = Math.floor(t / p) * p;
      // 늦게 깨면(이벤트 루프 지연) 지나간 경계가 아니라 가장 최근 경계로. 시계가 뒤로 가서 예정 경계가 한 주기 넘게 남았으면 지금 기준으로
      const at = next - t > p ? cur : Math.max(next, cur);
      this.lastTickAt = at;
      const seq = ++this.tickSeq;
      this.schedule();
      this.tick(at, seq);
    }, next - now);
  }

  async tick(at, seq = ++this.tickSeq) {
    // 경계 기준 — 늦게 깨도 다음 경계 전에 이 주기를 끝낸다(시계가 뒤로 가도 읽기 제한시간보다 길게 기다리지 않음)
    const budget = Math.min(this.readTimeoutMs, at + this.readTimeoutMs - this.now());
    if (this.inflight || budget <= 0) {
      this.counters.pollSkipped++;
    } else if (this.canRead()) {
      const gen = this.gen;
      const t0 = this.now();
      const p = Promise.resolve().then(() => this.read());
      this.inflight = p;
      let late = false;
      const settle = () => {
        if (this.inflight === p) this.inflight = null;
      };
      const current = () => !this.stopped && gen === this.gen; // 버린 연결·종료 뒤의 결과는 반영도 집계도 하지 않는다
      const failed = (err) => {
        this.counters.pollErrors++;
        try {
          this.onError(err);
        } catch {
          // 기록 실패로 폴링이 멈추지 않게
        }
      };
      const applied = (res, counter) => {
        this.counters[counter]++;
        this.lastReadMs = this.now() - t0;
        try {
          this.onResult(res);
        } catch (err) {
          failed(err); // 반영 중 예외도 실패로 — 처리되지 않은 거부로 프로세스가 죽지 않게
        }
      };
      p.then(
        (res) => {
          settle();
          // 제한시간 뒤에 끝난 읽기 — 그사이 새 읽기는 시작되지 않았으므로 가장 새 값이다. 다음 주기에 발행
          if (late && current()) applied(res, 'pollLate');
        },
        (err) => {
          settle();
          if (late && current()) failed(err);
        },
      );
      try {
        const res = await this.timeout(p, budget);
        if (current()) applied(res, 'polls');
      } catch (err) {
        if (err.timeout) late = true; // 결과는 위에서 도착할 때 반영
        else if (current()) failed(err);
      }
    }
    if (this.stopped || seq <= this.lastEmittedSeq) return; // 일어난 순서대로만(앞 주기보다 늦게 끝난 주기는 내지 않음 — 값은 다음 주기에)
    this.lastEmittedSeq = seq;
    this.onTick(at);
  }
}

module.exports = { Poller, nextBoundary, readTimeoutFor, withTimeout };
