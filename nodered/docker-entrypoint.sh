#!/bin/sh
# Node-RED 컨테이너 진입점: OPC UA 인증서 준비 → 기본 이미지 entrypoint 로 Node-RED 실행(새한 settings.js)
set -eu

SAEHAN_HOME="${SAEHAN_HOME:-/usr/src/node-red/saehan}"
PKI="${OPCUA_PKI_DIR:-$HOME/.config/node-opcua-default-nodejs/PKI}"
HOST="$(hostname)"
# iiot-opcua Flex Server 의 applicationUri 규칙: urn:<호스트>:NodeRED-IIoT-Flex-Server-<포트>
URI="urn:${HOST}:NodeRED-IIoT-Flex-Server-${OPCUA_PORT:-4840}"

# shellcheck disable=SC2086
sh "$SAEHAN_HOME/nodered/tools/gen-opcua-cert.sh" "$PKI" "$URI" "$HOST" localhost 127.0.0.1 ${OPCUA_ALT_HOSTNAME:-}

# 플로우: config/devices.json 으로 매번 다시 생성(설비 추가·IP 변경 = devices.json 수정 후 재시작).
# 에디터에서 고친 플로우를 유지하려면 FLOWS_GENERATE=0 (첫 기동만 이미지의 flows.json 복사).
FLOW_OUT="${FLOW_FILE:-/data/flows.json}"
# (기본 이미지의 /data/flows.json 은 root 소유라 덮어쓸 수 없다 → 임시 파일로 만든 뒤 mv 로 교체)
if [ "${FLOWS_GENERATE:-1}" = "1" ]; then
  node "$SAEHAN_HOME/nodered/tools/build-flows.js" "$FLOW_OUT.tmp"
  mv -f "$FLOW_OUT.tmp" "$FLOW_OUT"
elif ! grep -q 'saehan-' "$FLOW_OUT" 2>/dev/null; then
  cp "$SAEHAN_HOME/nodered/flows.json" "$FLOW_OUT.tmp"
  mv -f "$FLOW_OUT.tmp" "$FLOW_OUT"
fi
# 기본 이미지의 ENV FLOWS=flows.json 이 settings.flowFile 보다 우선하므로 여기서 지정
export FLOWS="$FLOW_OUT"
exec /usr/src/node-red/entrypoint.sh --settings "$SAEHAN_HOME/nodered/settings.js" "$@"
