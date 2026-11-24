'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Poller, nextBoundary, readTimeoutFor } = require('../src/poller');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flush = () => new Promise((r) => setImmediate(r)); // 대기 중인 프로미스 처리를 끝까지

test('nextBoundary: next period edge; early wake never repeats an edge; late wake or clock jump realigns', () => {
  assert.equal(nextBoundary(10_003, 1000), 11_000);
  assert.equal(nextBoundary(10_000, 1000), 11_000);
  assert.equal(nextBoundary(10_999, 1000, 11_000), 12_000); // 경계 1ms 전에 깨서 11_000 을 냈다 → 다음은 12_000
  assert.equal(nextBoundary(13_400, 1000, 11_000), 14_000); // 늦게 깨면 지나간 경계는 건너뛴다
  assert.equal(nextBoundary(5_000, 1000, 11_000), 6_000); // 시계가 6초 뒤로 → 다시 맞춘다(멈춰 있지 않게)
  assert.equal(readTimeoutFor(1000), 800);
  assert.equal(readTimeoutFor(250), 188);
  assert.equal(readTimeoutFor(60_000), 10_000);
});

// 시계(now)·읽기 완료·제한시간을 모두 시험이 정한다 — 운영체제 스케줄링에 흔들리지 않게 tick() 을 직접 부른다
function make({ canRead = () => true, onResult } = {}) {
  const log = [];
  const reads = [];
  const timeouts = [];
  const clock = { t: 0 };
  const p = new Poller({
    periodMs: 100,
    readTimeoutMs: 40,
    now: () => clock.t,
    timeout: (pr, ms) =>
      new Promise((resolve, reject) => {
        pr.then(resolve, reject);
        timeouts.push({ ms, fire: () => reject(Object.assign(new Error('poll read timed out'), { timeout: true })) });
      }),
    canRead,
    read: () => new Promise((resolve, reject) => reads.push({ resolve, reject })),
    onResult: onResult || ((r) => log.push(`result ${r}`)),
    onError: (e) => log.push(`error ${e.message}`),
    onTick: (at) => log.push(`tick ${at}`),
  });
  p.stopped = false; // 타이머 없이 tick() 만
  return { p, log, reads, timeouts, clock };
}

test('read inside the budget: result applied, then the tick; budget measured from the boundary', async () => {
  const { p, log, reads, timeouts, clock } = make();
  clock.t = 1010; // 경계 1000 에 10ms 늦게 → 예산 30ms
  const t = p.tick(1000);
  await flush();
  assert.equal(timeouts[0].ms, 30);
  reads[0].resolve('a');
  await t;
  assert.deepEqual(log, ['result a', 'tick 1000']);
  assert.equal(p.counters.polls, 1);
});

test('slow read: tick goes out at the deadline, late result applied when it arrives (next tick), no overlapping read', async () => {
  const { p, log, reads, timeouts, clock } = make();
  clock.t = 1000;
  const t1 = p.tick(1000);
  await flush();
  timeouts[0].fire(); // 이 주기의 기한 — 마지막 값으로 낸다
  await t1;
  assert.deepEqual(log, ['tick 1000']);
  clock.t = 1100;
  await p.tick(1100); // 앞 읽기가 아직 → 새 읽기 없이 주기만
  assert.equal(reads.length, 1);
  assert.equal(p.counters.pollSkipped, 1);
  reads[0].resolve('late'); // 늦게 끝난 읽기는 가장 새 값 — 반영해 다음 주기에
  await flush();
  assert.deepEqual(log, ['tick 1000', 'tick 1100', 'result late']);
  assert.equal(p.counters.pollLate, 1);
  clock.t = 1200;
  const t3 = p.tick(1200);
  await flush();
  assert.equal(reads.length, 2); // 끝났으니 다시 읽는다
  reads[1].resolve('b');
  await t3;
  assert.deepEqual(log, ['tick 1000', 'tick 1100', 'result late', 'result b', 'tick 1200']);
});

test('a tick that finishes after a later tick was emitted is not emitted (order kept); its values go out next', async () => {
  const { p, log, reads, clock } = make();
  clock.t = 1000;
  const a = p.tick(1000); // 읽는 중
  await flush();
  clock.t = 1100;
  await p.tick(1100); // 앞 주기가 아직 → 먼저 나감
  reads[0].resolve('a'); // 기한 안에 끝났지만 뒤 주기가 이미 나갔다
  await a;
  assert.deepEqual(log, ['tick 1100', 'result a']);
});

test('clock stepped back: publishing continues (ts follows the clock), budget never exceeds the read timeout', async () => {
  const { p, log, reads, timeouts, clock } = make();
  clock.t = 5000;
  const t1 = p.tick(5000);
  await flush();
  reads[0].resolve('x');
  await t1;
  clock.t = 1000; // 시계 4초 뒤로
  const t2 = p.tick(1000);
  await flush();
  reads[1].resolve('y');
  await t2;
  clock.t = 900;
  const t3 = p.tick(5100); // 예정 경계가 미래로 남은 주기 — 예산은 읽기 제한시간까지만
  await flush();
  assert.equal(timeouts[2].ms, 40);
  reads[2].resolve('z');
  await t3;
  assert.deepEqual(log, ['result x', 'tick 5000', 'result y', 'tick 1000', 'result z', 'tick 5100']);
});

test('woke after the budget: no read that period (tick only); failures are reported and still tick', async () => {
  const { p, log, reads, clock } = make();
  clock.t = 1050; // 예산(경계+40) 지남
  await p.tick(1000);
  assert.equal(reads.length, 0);
  assert.deepEqual(log, ['tick 1000']);
  clock.t = 1100;
  const t = p.tick(1100);
  await flush();
  reads[0].reject(new Error('BadSessionIdInvalid'));
  await t;
  assert.deepEqual(log, ['tick 1000', 'error BadSessionIdInvalid', 'tick 1100']);
  assert.equal(p.counters.pollErrors, 1);
});

test('reset() drops a read that never settles (new connection reads at once); its late result is ignored and not counted', async () => {
  const { p, log, reads, timeouts, clock } = make();
  clock.t = 1000;
  const t1 = p.tick(1000); // 끝나지 않는 읽기
  await flush();
  timeouts[0].fire();
  await t1;
  clock.t = 1100;
  await p.tick(1100);
  assert.equal(reads.length, 1); // 진행 중이라 건너뜀
  p.reset(); // 연결을 버림(teardown)
  clock.t = 1200;
  const t = p.tick(1200);
  await flush();
  assert.equal(reads.length, 2);
  reads[0].resolve('stale'); // 버린 연결의 결과 — 무시
  reads[1].resolve('fresh');
  await t;
  await flush();
  assert.deepEqual(log, ['tick 1000', 'tick 1100', 'result fresh', 'tick 1200']);
  assert.deepEqual([p.counters.polls, p.counters.pollLate], [1, 0]);
});

test('an exception while applying a late result is reported, not an unhandled rejection', async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  const { p, log, reads, timeouts, clock } = make({
    onResult: () => {
      throw new TypeError('bad response');
    },
  });
  clock.t = 1000;
  const t = p.tick(1000);
  await flush();
  timeouts[0].fire();
  await t;
  reads[0].resolve('late');
  await flush();
  await flush();
  process.off('unhandledRejection', onUnhandled);
  assert.deepEqual(unhandled, []);
  assert.deepEqual(log, ['tick 1000', 'error bad response']);
});

test('cannot read (not connected) → tick only', async () => {
  const { p, log, reads, clock } = make({ canRead: () => false });
  clock.t = 1000;
  await p.tick(1000);
  assert.equal(reads.length, 0);
  assert.deepEqual(log, ['tick 1000']);
});

test('real timers: ticks on period edges, strictly increasing, stop() ends them', async () => {
  const log = [];
  const p = new Poller({
    periodMs: 100,
    canRead: () => true,
    read: () => sleep(5).then(() => 'x'),
    onResult: () => {},
    onError: () => {},
    onTick: (at) => log.push(at),
  });
  p.start();
  await sleep(560);
  p.stop();
  assert.ok(log.length >= 3, `ticks ${log.length}`);
  assert.ok(log.every((x) => x % 100 === 0));
  for (let i = 1; i < log.length; i++) assert.ok(log[i] > log[i - 1]); // 부하로 주기를 건너뛸 수는 있어도 거꾸로는 안 간다
  const n = log.length;
  await sleep(250);
  assert.equal(log.length, n); // stop 뒤 타이머 없음
});
