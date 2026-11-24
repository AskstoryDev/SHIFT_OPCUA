#!/usr/bin/env python3
"""부하 측정 표본기(시험 서버 호스트에서 실행): SAMPLE_S(5)초마다 호스트 CPU·메모리, 컨테이너별 CPU·메모리(cgroup v2),
브리지 /healthz 를 JSON 한 줄로 stdout 에 쓴다. test/load/run.sh 가 실행한다.
  host.busy / host.steal = 전체 vCPU 대비 %   c.<이름>.cpu = vCPU 1개 대비 %(docker stats 와 같은 기준)   c.<이름>.mem = MiB(파일 캐시 제외)
"""
import json
import os
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request

NAMES = os.environ.get('SAMPLE_CONTAINERS', 'saehan-nodered saehan-opcua-client saehan-emqx saehan-modbus-sim saehan-load-probe').split()
PERIOD = float(os.environ.get('SAMPLE_S', '5'))
HEALTHZ = os.environ.get('HEALTHZ_URL', 'http://127.0.0.1:18081/healthz')


def host_cpu():
    with open('/proc/stat') as f:
        v = [int(x) for x in f.readline().split()[1:9]]  # user nice system idle iowait irq softirq steal
    return sum(v), v[3] + v[4], v[7]


def meminfo():
    m = {}
    with open('/proc/meminfo') as f:
        for line in f:
            k, v = line.split(':', 1)
            m[k] = int(v.split()[0])
    return m['MemTotal'] // 1024, m['MemAvailable'] // 1024


def containers():
    """이름 → (id, running). 재시작해도 id 는 같고, 다시 만들면 바뀐다."""
    try:
        r = subprocess.run(['docker', 'inspect', '-f', '{{.Name}} {{.Id}} {{.State.Running}}', *NAMES],
                           capture_output=True, text=True, timeout=10)
    except Exception:
        return {}
    out = {}
    for line in r.stdout.splitlines():
        name, cid, running = line.split()
        out[name.lstrip('/')] = (cid, running == 'true')
    return out


def cgroup_dir(cid):
    for p in (f'/sys/fs/cgroup/system.slice/docker-{cid}.scope', f'/sys/fs/cgroup/docker/{cid}'):
        if os.path.isdir(p):
            return p
    return None


def cg_stats(d):
    usage = mem = None
    try:
        with open(d + '/cpu.stat') as f:
            for line in f:
                k, v = line.split()
                if k == 'usage_usec':
                    usage = int(v)
        with open(d + '/memory.current') as f:
            cur = int(f.read())
        inactive = 0
        with open(d + '/memory.stat') as f:
            for line in f:
                k, v = line.split()
                if k == 'inactive_file':
                    inactive = int(v)
        mem = (cur - inactive) / 1048576
    except Exception:
        pass
    return usage, mem


def healthz():
    try:
        with urllib.request.urlopen(HEALTHZ, timeout=2) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:  # 503 = 브리지가 정상 아님 — 본문(상태)은 그대로 남긴다
        try:
            return {**json.loads(e.read() or b'{}'), 'httpStatus': e.code}
        except Exception:
            return {'error': f'HTTP {e.code}', 'httpStatus': e.code}
    except Exception as e:
        return {'error': str(e)[:120]}


def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    prev_host = None
    prev_c = {}
    nxt = time.time()
    while True:
        t = time.time()
        total, idle, steal = host_cpu()
        mem_total, mem_avail = meminfo()
        rec = {'t': int(t * 1000), 'host': {'memTotal': mem_total, 'memAvail': mem_avail}, 'c': {}}
        with open('/proc/loadavg') as f:
            rec['host']['load1'] = float(f.read().split()[0])
        if prev_host:
            dt_total = total - prev_host[0]
            if dt_total > 0:
                rec['host']['busy'] = round(100 * (dt_total - (idle - prev_host[1])) / dt_total, 2)
                rec['host']['steal'] = round(100 * (steal - prev_host[2]) / dt_total, 2)
        prev_host = (total, idle, steal)
        for name, (cid, running) in containers().items():
            c = {'running': running, 'id': cid[:12]}
            d = cgroup_dir(cid) if running else None
            if d:
                usage, mem = cg_stats(d)
                t_read = time.monotonic()
                c['mem'] = round(mem, 1) if mem is not None else None
                p = prev_c.get(name)
                if usage is not None and p and p[0] == cid and usage >= p[1] and t_read > p[2]:
                    c['cpu'] = round(100 * (usage - p[1]) / ((t_read - p[2]) * 1e6), 2)
                if usage is not None:
                    prev_c[name] = (cid, usage, t_read)
            rec['c'][name] = c
        rec['hz'] = healthz()
        print(json.dumps(rec, separators=(',', ':')), flush=True)
        nxt += PERIOD
        time.sleep(max(0.0, nxt - time.time()))


if __name__ == '__main__':
    main()
