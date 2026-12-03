#!/usr/bin/env bash
# 1초 폴링 부하 측정 — 시험 서버(docker-compose.yml 스택이 떠 있는 호스트)의 ~/saehan 에서 실행.
#   nohup test/load/run.sh >/dev/null 2>&1 &        # SSH 가 끊겨도 계속 돈다. 결과: loadtest/<UTC 시각>/
#   BASELINE_S=60 FAULTS=0 TAIL_S=10 test/load/run.sh   # 1분 확인
# 순서: 정상 부하 BASELINE_S(3600)초(설정값 쓰기 명령 PROBE_CMD_EVERY_S(30)초마다, 기본 R1~R10 DELAY_TIME 0↔100)
#       → 장애 시나리오(FAULTS=1, faults.sh, 약 10분) → 마무리 TAIL_S(120)초 — 합계 약 72분
# 결과 파일: env.txt(환경) sample.jsonl(자원·healthz, 5초) probe.jsonl(MQTT 소비자, 1초) events.jsonl(구간·장애 표시)
# 분석: node test/load/report.js <결과 폴더>  → <결과 폴더>/summary.md
#   서버에 node 가 없으면 브리지 이미지로: docker run --rm -v "$PWD:/w" -w /w --entrypoint node saehan-opcua-client:latest test/load/report.js <결과 폴더>
set -euo pipefail
cd "$(dirname "$0")/../.."
BASELINE_S=${BASELINE_S:-3600}
FAULTS=${FAULTS:-1}
TAIL_S=${TAIL_S:-120}
CMD_EVERY_S=${PROBE_CMD_EVERY_S:-30}
OUT=${OUT:-loadtest/$(date -u +%Y%m%dT%H%M%SZ)}
IMAGE=${PROBE_IMAGE:-saehan-opcua-client:latest}
mkdir -p "$OUT"
EV="$OUT/events.jsonl"
mark() { printf '{"t":%s,"event":"%s"}\n' "$(date +%s%3N)" "$1" >>"$EV"; }

SPID=
LPID=
FPID=
cleanup() {
  # 장애 시나리오가 돌고 있으면 먼저 멈춘다(faults.sh 의 정리가 PLC·컨테이너를 원래대로 돌린다)
  if [ -n "$FPID" ]; then kill "$FPID" 2>/dev/null || true; wait "$FPID" 2>/dev/null || true; fi
  docker stop -t 10 saehan-load-probe >/dev/null 2>&1 || true
  if [ -n "$LPID" ]; then wait "$LPID" 2>/dev/null || true; fi # 마지막 줄(summary)까지 받은 뒤 지운다
  docker rm -f saehan-load-probe >/dev/null 2>&1 || true
  if [ -n "$SPID" ]; then kill "$SPID" 2>/dev/null || true; fi
  mark end
}
trap cleanup EXIT

# 환경 기록(비밀값 제외 — 허용한 변수 이름만)
{
  echo "date: $(date -u +%FT%TZ)"
  uname -srm
  echo "nproc: $(nproc)"
  free -m
  df -h / | tail -1
  docker version --format 'docker {{.Server.Version}}'
  docker ps --format '{{.Names}} {{.Image}} {{.Status}}'
  for c in saehan-nodered saehan-opcua-client saehan-emqx saehan-modbus-sim; do
    echo "$c image $(docker inspect -f '{{.Image}}' "$c" | cut -c8-19) created $(docker inspect -f '{{.Created}}' "$c")"
  done
  docker exec saehan-opcua-client env | grep -E '^(OPCUA_POLL_MS|OPCUA_STALL_S|OPCUA_WATCHDOG_S|MQTT_DATA_ON_CHANGE|MQTT_DATA_QOS|SCOPE|DEVICE_FILTER|CMD_[A-Z_]+)=' || true
  echo "nodered tcp_syn_retries: $(docker exec saehan-nodered cat /proc/sys/net/ipv4/tcp_syn_retries)"
  docker logs saehan-opcua-client 2>&1 | grep -E '\[bridge\] v' | tail -1 || true
} >"$OUT/env.txt" 2>&1

python3 test/load/sample.py >"$OUT/sample.jsonl" 2>"$OUT/sample.err" &
SPID=$!

# 소비자: 브리지 이미지(mqtt 패키지 포함)를 별도 컨테이너로 — 브리지 컨테이너의 자원 수치에 섞이지 않게.
# 계정은 브리지 컨테이너의 환경변수에서 600 권한 임시 파일로 넘기고 바로 지운다(화면·로그에 남지 않음).
docker rm -f saehan-load-probe >/dev/null 2>&1 || true
CRED=$(umask 077 && mktemp)
docker exec saehan-opcua-client env | grep -E '^MQTT_(BRIDGE_USER|BRIDGE_PASSWORD|TOPIC_PREFIX|BRIDGE_STATUS_TOPIC)=' >"$CRED"
mark baseline-start
docker run -d --name saehan-load-probe --network saehan-appnet --env-file "$CRED" \
  -e NODE_PATH=/app/opcua-client/node_modules -e MQTT_URL=mqtt://emqx:1883 \
  -e PROBE_CMD_EVERY_S="$CMD_EVERY_S" -e PROBE_CMD_UNTIL="$(($(date +%s%3N) + BASELINE_S * 1000))" \
  -e PROBE_CMD_KEY -e PROBE_CMD_VALUES -e PROBE_CMD_TAGS \
  -v "$PWD/test/load:/load:ro" --entrypoint node "$IMAGE" /load/probe.js >/dev/null
rm -f "$CRED"
docker logs -f saehan-load-probe >"$OUT/probe.jsonl" 2>"$OUT/probe.err" &
LPID=$!

sleep "$BASELINE_S"
mark baseline-end
if [ "$FAULTS" = 1 ]; then
  bash test/load/faults.sh "$EV" &
  FPID=$!
  wait "$FPID" || true
  FPID=
fi
sleep "$TAIL_S"
