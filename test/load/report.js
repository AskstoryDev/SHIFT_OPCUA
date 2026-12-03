// 부하 측정 결과 요약 — node test/load/report.js <결과 폴더>  → <결과 폴더>/summary.md 를 쓰고 화면에도 출력
// 입력: run.sh 가 만든 sample.jsonl · probe.jsonl · events.jsonl (· env.txt)
'use strict';
const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node test/load/report.js <loadtest dir>');
  process.exit(2);
}
const EXPECT = Number(process.env.PROBE_EXPECT) || 124;
const WARMUP_MS = 10000;
const readJsonl = (f) =>
  fs.existsSync(path.join(dir, f))
    ? fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).flatMap((l) => {
        try {
          return [JSON.parse(l)];
        } catch {
          return [];
        }
      })
    : [];

const samples = readJsonl('sample.jsonl');
const probe = readJsonl('probe.jsonl');
const events = readJsonl('events.jsonl');
const ev = (name) => events.find((e) => e.event === name)?.t;

// 최근순위(nearest-rank) 백분위
const pct = (arr, p) => {
  if (!arr.length) return null;
  const a = Float64Array.from(arr).sort();
  return a[Math.max(0, Math.ceil(p * a.length) - 1)];
};
const max = (arr) => (arr.length ? arr.reduce((m, x) => (x > m ? x : m), -Infinity) : null);
const min = (arr) => (arr.length ? arr.reduce((m, x) => (x < m ? x : m), Infinity) : null);
const mean = (arr) => (arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : null);
const fmt = (x, d = 0) => (x === null || x === undefined || Number.isNaN(x) || !Number.isFinite(Number(x)) ? '—' : Number(x).toFixed(d));
// 소비자 MQTT 사건을 짧게: 연속된 접속 실패(error + 뒤따르는 close)는 한 항목으로 묶는다
const MQ_LABEL = { connect: '접속', close: '끊김', subscribed: '구독', 'subscribe-denied': '구독 거부', 'subscribe-error': '구독 오류' };
function mqSummary(list, s) {
  const res = [];
  let fails = 0;
  let firstFail = 0;
  const flush = () => {
    if (fails) res.push(`${fmt((firstFail - s) / 1000, 1)}~ 접속 실패 ×${fails}`);
    fails = 0;
  };
  list.forEach((x, i) => {
    if (x.ev === 'error') {
      if (!fails) firstFail = x.t;
      fails++;
      return;
    }
    if (x.ev === 'close' && list[i - 1]?.ev === 'error') return;
    flush();
    res.push(`${fmt((x.t - s) / 1000, 1)} ${MQ_LABEL[x.ev] || x.ev}`);
  });
  flush();
  return res;
}
const stats = (arr, d = 0) => `${fmt(mean(arr), d)} / ${fmt(pct(arr, 0.95), d)} / ${fmt(max(arr), d)}`;
const lat = (arr) => `${fmt(pct(arr, 0.5))} / ${fmt(pct(arr, 0.95))} / ${fmt(pct(arr, 0.99))} / ${fmt(max(arr))}`;
// 최소제곱 기울기(단위/시간)
const slopePerHour = (pts) => {
  if (pts.length < 3) return null;
  const mx = mean(pts.map((p) => p[0]));
  const my = mean(pts.map((p) => p[1]));
  let num = 0;
  let den = 0;
  for (const [x, y] of pts) {
    num += (x - mx) * (y - my);
    den += (x - mx) ** 2;
  }
  return den ? (num / den) * 3600000 : null;
};

const lines = [];
const w = (s = '') => lines.push(s);

const bStart = ev('baseline-start');
const bEnd = ev('baseline-end');
if (!bStart || !bEnd) {
  console.error('events.jsonl 에 baseline-start / baseline-end 가 없다');
  process.exit(1);
}
const inBase = (t) => t >= bStart + WARMUP_MS && t < bEnd;
const summary = probe.find((r) => r.type === 'summary');
// 종료 때 내보낸 덜 찬 마지막 버킷은 뺀다
const allSecs = probe.filter((r) => r.type === 'sec' && !r.partial && (!summary || r.t + 1000 <= summary.t));

w(`# 1초 폴링 부하 측정 — ${path.basename(dir)}`);
w();
if (fs.existsSync(path.join(dir, 'env.txt'))) {
  w('```');
  w(fs.readFileSync(path.join(dir, 'env.txt'), 'utf8').trim());
  w('```');
  w();
}
w(`정상 부하 구간: ${new Date(bStart).toISOString()} ~ ${new Date(bEnd).toISOString()} (${fmt((bEnd - bStart) / 60000, 1)}분, 앞 ${WARMUP_MS / 1000}초 제외)`);
w();

// ── 정상 부하: MQTT 소비자 ──
const secs = allSecs.filter((r) => inBase(r.t));
const src = secs.flatMap((r) => r.src);
const tick = secs.flatMap((r) => r.tick);
const sum = (k) => secs.reduce((s, r) => s + (r[k] || 0), 0);
const ticksBad = probe.filter((r) => r.type === 'tick' && inBase(r.ts));
const reconnects = probe.filter((r) => r.type === 'mqtt' && r.ev === 'connect' && inBase(r.t)).length;
const bridgeChanges = probe.filter((r) => r.type === 'bridge' && !r.retain && inBase(r.t));
const REF = pct(secs.map((r) => r.good), 0.5) ?? EXPECT; // 정상 부하의 초당 GOOD 중앙값
w('## 정상 부하 — MQTT 소비자');
w();
w('| 항목 | 값 |');
w('|---|---|');
w(`| 측정 초 | ${secs.length} |`);
w(`| data 건/초 평균 · 최소 · 최대 | ${fmt(mean(secs.map((r) => r.n)), 2)} · ${fmt(min(secs.map((r) => r.n)))} · ${fmt(max(secs.map((r) => r.n)))} |`);
w(`| ${EXPECT}건이 아닌 초 · 0건인 초 | ${secs.filter((r) => r.n !== EXPECT).length} · ${secs.filter((r) => r.n === 0).length} |`);
w(`| 일부만 받은 주기(ts, 0건 주기 제외) | ${ticksBad.length} |`);
const missed = sum('missed');
w(`| 빠진 설비×주기 합계 (주기 환산) · ts 역행 · 빈 값 | ${missed} (${fmt(missed / EXPECT, 1)}) · ${sum('regress')} · ${sum('nulls')} |`);
w(`| 품질 GOOD · UNCERTAIN · BAD (건) | ${sum('good')} · ${sum('unc')} · ${sum('bad')} |`);
w(`| PLC 읽기 → MQTT 수신 (ms, p50 / p95 / p99 / max) | ${lat(src)} |`);
w(`| 주기 경계 → MQTT 수신 (ms, p50 / p95 / p99 / max) | ${lat(tick)} |`);
w(`| 소비자 재접속 · 재접속 직후 빠진 설비×주기 · 브리지 상태 변화 | ${reconnects} · ${sum('missedRc')} · ${bridgeChanges.length ? bridgeChanges.map((b) => `${new Date(b.t).toISOString()} ${b.online ? b.opcua : 'offline'}`).join(', ') : 0} |`);
w();

// ── 정상 부하: 명령 ──
const cmds = probe.filter((r) => r.type === 'cmd' && r.t >= bStart && r.t < bEnd + 15000 && !String(r.requestId).includes('#'));
if (cmds.length) {
  const by = {};
  for (const c of cmds) by[c.status] = (by[c.status] || 0) + 1;
  const ms = cmds.map((c) => c.ms);
  // 키가 없는 결과는 키를 기록하기 전 probe(REMOTE_STOP 펄스) — 그때만 펄스 되읽기(verified)가 있다
  const keys = [...new Set(cmds.map((c) => c.key || 'REMOTE_STOP 펄스'))];
  const verified = cmds.filter((c) => c.verified !== undefined && c.verified !== null);
  w(`## 정상 부하 — 명령(${keys.join(', ')})`);
  w();
  w(`보낸 명령 ${summary?.cmdSent ?? '—'} · 결과 ${cmds.length} · ok ${cmds.filter((c) => c.ok).length}${verified.length ? ` · verified=true ${verified.filter((c) => c.verified === true).length}` : ''}`);
  w(`status: ${Object.entries(by).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  w(`명령 → 결과 수신(${verified.length ? '펄스·되읽기 확인 포함' : 'OPC UA 쓰기 → Modbus 쓰기 완료'}) ms p50 / p95 / max: ${fmt(pct(ms, 0.5))} / ${fmt(pct(ms, 0.95))} / ${fmt(max(ms))}`);
  w();
}

// ── 정상 부하: 자원 ──
// CPU 는 바로 앞 표본과의 간격이 4~6초이고 앞 표본에도 그 컨테이너 값이 있을 때만 쓴다(재시작·표본 누락 구간 제외)
const cpuOf = (n, i) => {
  const s = samples[i];
  const p = samples[i - 1];
  if (!p || !s.c?.[n] || s.c[n].cpu === undefined || s.c[n].cpu === null) return null;
  if (!p.c?.[n]?.running || p.c[n].mem === null || p.c[n].mem === undefined || p.c[n].id !== s.c[n].id) return null;
  const dt = s.t - p.t;
  return dt >= 4000 && dt <= 6000 ? s.c[n].cpu : null;
};
const baseIdx = samples.map((s, i) => i).filter((i) => inBase(samples[i].t));
const sb = baseIdx.map((i) => samples[i]);
w('## 정상 부하 — 자원 (5초 표본)');
w();
w('| 대상 | CPU % 평균 / p95 / 최대 | 메모리 MiB 처음 → 끝 (최대) | 메모리 기울기 MiB/h | 재시작 의심 |');
w('|---|---|---|---|---|');
const used = sb.filter((s) => s.host.busy !== undefined).map((s) => s.host.busy - (s.host.steal ?? 0));
const steal = sb.map((s) => s.host.steal).filter((x) => x !== undefined);
const avail = sb.map((s) => s.host.memAvail);
w(`| 호스트 전체 사용(steal 제외, vCPU 전체 대비, 측정 도구 포함) | ${stats(used, 1)} | 가용 ${fmt(avail[0])} → ${fmt(avail[avail.length - 1])} (최소 ${fmt(min(avail))}) / 전체 ${fmt(sb[0]?.host.memTotal)} | — | — |`);
w(`| 호스트 steal % | ${stats(steal, 2)} | | | |`);
const names = [...new Set(sb.flatMap((s) => Object.keys(s.c || {})))];
const stackCpu = [];
for (const n of names) {
  const cpu = baseIdx.map((i) => cpuOf(n, i)).filter((x) => x !== null);
  const restarts = baseIdx.filter((i) => i > 0 && samples[i].c?.[n] && (samples[i].c[n].running === false || cpuOf(n, i) === null)).length;
  const mem = sb.map((s) => [s.t, s.c?.[n]?.mem]).filter((p) => p[1] !== undefined && p[1] !== null);
  const m = mem.map((p) => p[1]);
  w(`| ${n} (vCPU 1개 대비) | ${stats(cpu, 1)} | ${fmt(m[0])} → ${fmt(m[m.length - 1])} (${fmt(max(m))}) | ${fmt(slopePerHour(mem), 1)} | ${restarts} |`);
  if (n !== 'saehan-load-probe') stackCpu.push(cpu);
}
// 측정 대상 4개 컨테이너 합(측정 도구 제외), 같은 표본끼리 더한다
const stackSum = baseIdx
  .map((i) => names.filter((n) => n !== 'saehan-load-probe').map((n) => cpuOf(n, i)))
  .filter((v) => v.every((x) => x !== null))
  .map((v) => v.reduce((a, b) => a + b, 0) / 2); // 2 vCPU 전체 대비 %
w(`| 측정 대상 4개 합(측정 도구 제외, vCPU 전체 대비) | ${stats(stackSum, 1)} | | | |`);
w();

// ── 정상 부하: 브리지 /healthz ──
const hzAll = sb.map((s) => s.hz);
const hz = hzAll.filter((h) => h && h.poll);
const hzErr = hzAll.filter((h) => !h || h.error || h.httpStatus);
if (hz.length) {
  const first = hz[0];
  const last = hz[hz.length - 1];
  const d = (k) => (last.poll[k] ?? 0) - (first.poll[k] ?? 0);
  const rd = hz.map((h) => h.poll.lastReadMs).filter(Number.isFinite);
  w('## 정상 부하 — 브리지 폴링');
  w();
  w(`Read 시간(lastReadMs, 5초 표본) ms p50 / p95 / max: ${fmt(pct(rd, 0.5))} / ${fmt(pct(rd, 0.95))} / ${fmt(max(rd))} (허용 ${first.poll.readTimeoutMs} ms)`);
  w(`구간 동안 polls +${d('polls')} · pollLate +${d('pollLate')} · pollErrors +${d('pollErrors')} · pollSkipped +${d('pollSkipped')}`);
  w(`good 최소 ${hzErr.length ? '0(healthz 실패 표본 있음)' : fmt(min(hz.map((h) => h.good)))} · dataAgeMs p50 범위 ${fmt(min(hz.map((h) => h.dataAgeMs?.p50).filter(Number.isFinite)))}~${fmt(max(hz.map((h) => h.dataAgeMs?.p50).filter(Number.isFinite)))} · reconnects +${(last.counters?.reconnects ?? 0) - (first.counters?.reconnects ?? 0)} · healthz 실패(503 포함) ${hzErr.length}/${hzAll.length} 표본`);
  w();
}

// ── 장애 시나리오 ──
// 정상 초 = 받은 건이 있고 UNCERTAIN·BAD 가 없음. 감지 = start 뒤(end+30초 안) 처음 0건이거나 UNCERTAIN·BAD 가 나온 초.
// 복구 = 감지 뒤·end 뒤 처음으로 정상 초가 5초 연속이고 그 5초 GOOD 합이 정상 부하의 5초치(±반 주기)인 초. 시작 직전 5초가 정상이 아니면 측정 불가.
const okSec = (r) => r.n > 0 && r.unc + r.bad === 0;
const faults = events.filter((e) => e.event.endsWith('-start') && e.event !== 'baseline-start');
if (faults.length) {
  const bridge = probe.filter((r) => r.type === 'bridge' && !r.retain);
  const mq = probe.filter((r) => r.type === 'mqtt');
  w('## 장애 시나리오');
  w();
  w(`정상 부하의 초당 GOOD 중앙값 ${REF}. 감지는 start 기준, 복구는 end 기준(초 단위 버킷이라 ±1초). '표시 간격' 은 start·end 표시 사이 시간이며 재시작류는 docker 명령이 끝난 시간이다.`);
  w();
  w(`| 장애 | 표시 간격 s | 감지 s (≤) | 복구 s (end 기준) | 영향 s (감지→복구) | 품질 저하 초 · 0건 초 | 빠진 설비×주기 | 브리지 상태 변화 (start 기준 s) | 소비자 연결 |`);
  w('|---|---|---|---|---|---|---|---|---|');
  for (const f of faults) {
    const name = f.event.replace(/-start$/, '');
    const s = f.t;
    const e = ev(`${name}-end`) ?? s;
    const next = events.find((x) => x.t > e && (x.event.endsWith('-start') || x.event === 'end'))?.t ?? e + 90000;
    const s0 = Math.floor(s / 1000) * 1000;
    const pre = allSecs.filter((r) => r.t >= s0 - 5000 && r.t < s0);
    const healthy = pre.length >= 5 && pre.every(okSec) && pre.reduce((a, r) => a + r.good, 0) >= 5 * REF - EXPECT / 2;
    const win = allSecs.filter((r) => r.t >= s0 && r.t < next);
    const br = bridge.filter((b) => b.t >= s && b.t < next).map((b) => `${fmt((b.t - s) / 1000, 1)} ${b.online ? b.opcua : 'offline'}`);
    const m = mqSummary(mq.filter((x) => x.t >= s && x.t < next), s);
    if (!healthy) {
      w(`| ${name} | ${fmt((e - s) / 1000, 1)} | 시작 시 정상 아님 — 측정 불가 | | | | | ${br.join(', ') || '—'} | ${m.join(', ') || '—'} |`);
      continue;
    }
    const det = win.find((r) => r.t < e + 30000 && (r.n === 0 || r.unc + r.bad > 0));
    let rec = null;
    if (det) {
      for (let i = 0; i < win.length; i++) {
        if (win[i].t < Math.max(e, det.t + 1000)) continue;
        const w5 = win.slice(i, i + 5);
        if (w5.length === 5 && w5.every(okSec) && w5.reduce((a, r) => a + r.good, 0) >= 5 * REF - EXPECT / 2) {
          rec = win[i];
          break;
        }
      }
    }
    const until = rec ? rec.t : next;
    const degraded = win.filter((r) => r.t < until && !okSec(r)).length;
    const zero = win.filter((r) => r.t < until && r.n === 0).length;
    const lost = win.reduce((a, r) => a + (r.missed || 0) + (r.missedRc || 0), 0);
    w(
      `| ${name} | ${fmt((e - s) / 1000, 1)} | ${det ? fmt(Math.max(0, det.t + 1000 - s) / 1000, 1) : '영향 없음'} | ${det ? (rec ? fmt((rec.t - e) / 1000, 1) : '미복구') : '—'} | ${det && rec ? fmt((rec.t - det.t) / 1000, 0) : '—'} | ${degraded} · ${zero} | ${lost} | ${br.join(', ') || '—'} | ${m.join(', ') || '—'} |`,
    );
  }
  w();
  w(`부분 장애(PLC 10대)는 해당 설비 data 가 UNCERTAIN·BAD 로 계속 오므로 0건 초가 없다. 망 단절·Node-RED 정지·재시작은 경로 전체가 끊기므로 ${EXPECT}대 모두 영향을 받는다.`);
  w();
}

if (summary) {
  w('## 전체 실행 합계 (장애 구간·재접속 포함 — 정상 부하 지표 아님)');
  w();
  w('```');
  w(JSON.stringify(summary));
  w('```');
}

const text = lines.join('\n') + '\n';
fs.writeFileSync(path.join(dir, 'summary.md'), text);
process.stdout.write(text);
