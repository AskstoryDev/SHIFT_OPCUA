#!/usr/bin/env bash
# 장애 시나리오 — ⚠ 시뮬레이터 스택(docker-compose.yml) 시험 서버 전용. 실제 PLC 가 붙은 서버에서 실행하지 말 것.
#   범위: Modbus TCP → Node-RED(OPC UA 서버) → opcua-client 경로. MQTT(EMQX 접속·발행·구독) 장애는 넣지 않는다.
#   PLC 일부 정지·무응답 → PLC 망 단절 → Node-RED 일시정지·재시작 (약 10분)
# 각 단계의 시작·끝을 $1(events.jsonl)에 남긴다. test/load/run.sh 가 실행한다. 단계 사이는 SETTLE_S(90)초 대기.
set -uo pipefail
EV=${1:?usage: faults.sh events.jsonl}
SIM=${SIM_URL:-http://127.0.0.1:18080}
NR_IP=${NODERED_PLC_IP:-150.100.10.251} # Node-RED 의 PLC 망 주소(docker-compose.yml plcnet)
SETTLE=${SETTLE_S:-90}
DOWN_TAGS=${DOWN_TAGS:-R11 R12 R13 R14 R15 H2 H3 H4 H5 H6}
HUNG_TAGS=${HUNG_TAGS:-R16 R17 R18 R19 R21 H7 H8 H9 H10 H11}

HEALTHZ=${HEALTHZ_URL:-http://127.0.0.1:18081/healthz}
EXPECT=${PROBE_EXPECT:-124}
DONE=0

# sleep 을 백그라운드 + wait 로 — 중단 신호를 받으면 바로 정리한다(포그라운드 sleep 이면 끝날 때까지 미뤄진다)
nap() { sleep "$1" & wait $!; }
mark() { printf '{"t":%s,"event":"%s"}\n' "$(date +%s%3N)" "$1" >>"$EV"; }
# 실패는 events.jsonl 에 남긴다(run.sh 는 출력을 버리므로)
fault() { curl -fsS -m 5 -X POST "$SIM/fault?tag=$1&mode=$2" >/dev/null || mark "error-fault-$1-$2"; }
blackhole() { docker exec -u 0 saehan-modbus-sim ip route "$1" blackhole "$NR_IP/32" || mark "error-blackhole-$1"; }
# 다음 단계 전에 브리지가 전 설비 GOOD 인지 확인(최대 SETTLE 초 더 기다림) — 아니면 표시만 하고 진행
healthy() {
  local i
  for ((i = 0; i < SETTLE; i += 5)); do
    curl -fsS -m 2 "$HEALTHZ" 2>/dev/null | grep -q "\"good\":$EXPECT," && return 0
    nap 5
  done
  mark "$1-unhealthy-at-start"
}

cleanup() {
  [ "$DONE" = 1 ] || mark faults-aborted
  docker exec -u 0 saehan-modbus-sim ip route del blackhole "$NR_IP/32" 2>/dev/null
  for t in $DOWN_TAGS $HUNG_TAGS; do curl -fsS -m 5 -X POST "$SIM/fault?tag=$t&mode=ok" >/dev/null 2>&1; done
  docker unpause saehan-nodered >/dev/null 2>&1
  docker start saehan-nodered >/dev/null 2>&1
}
trap cleanup EXIT
trap 'exit 130' TERM INT

# 1) PLC 10대 정지(전원 차단과 같음) 30초
healthy plc-down
mark plc-down-start
for t in $DOWN_TAGS; do fault "$t" down; done
nap 30
for t in $DOWN_TAGS; do fault "$t" ok; done
mark plc-down-end
nap "$SETTLE"

# 2) PLC 10대 무응답(접속은 되나 응답 없음) 30초
healthy plc-hung
mark plc-hung-start
for t in $HUNG_TAGS; do fault "$t" hung; done
nap 30
for t in $HUNG_TAGS; do fault "$t" ok; done
mark plc-hung-end
nap "$SETTLE"

# 3) PLC 망 단절 45초 — 시뮬레이터 쪽에서 Node-RED 로 가는 응답을 버린다(RST 없음, 케이블 단절과 같음)
healthy plc-partition
mark plc-partition-start
blackhole add
nap 45
blackhole del
mark plc-partition-end
nap "$SETTLE"

# 4) Node-RED(OPC UA 서버) 일시정지 10초 — 프로세스가 멈춘 상태
healthy nodered-pause
mark nodered-pause-start
docker pause saehan-nodered >/dev/null
nap 10
docker unpause saehan-nodered >/dev/null
mark nodered-pause-end
nap "$SETTLE"

# 5) Node-RED 재시작
healthy nodered-restart
mark nodered-restart-start
docker restart saehan-nodered >/dev/null
mark nodered-restart-end
nap "$SETTLE"

DONE=1
