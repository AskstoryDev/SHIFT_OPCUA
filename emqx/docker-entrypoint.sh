#!/bin/sh
# EMQX 진입점: 환경변수로 MQTT 사용자(내장 DB 부트스트랩)·ACL 을 만든 뒤 기본 이미지 진입점으로 EMQX 실행.
#   MQTT_BRIDGE_USER / MQTT_BRIDGE_PASSWORD   opcua-client(브리지) 계정
#   MQTT_CLIENT_USER / MQTT_CLIENT_PASSWORD   외부 소비자(AI·MES) 계정
#   MQTT_TOPIC_PREFIX(기본 saehan/screw) · MQTT_BRIDGE_STATUS_TOPIC(기본 saehan/bridge/status) — opcua-client 와 같게
#   EMQX_DASHBOARD__DEFAULT_PASSWORD          대시보드 admin 비밀번호
#   EMQX_NODE__COOKIE                         Erlang 노드 쿠키(임의의 긴 문자열)
# 부트스트랩·대시보드 비밀번호는 내장 DB 가 비어 있을 때만 들어간다 — compose 가 /opt/emqx/data 를 tmpfs 로 두므로
# 기동할 때마다 .env 값이 그대로 반영된다(retained 도 RAM 이라 잃는 것이 없고, 브리지가 재연결 때 다시 발행).
set -eu

: "${MQTT_BRIDGE_USER:?MQTT_BRIDGE_USER required}"
: "${MQTT_BRIDGE_PASSWORD:?MQTT_BRIDGE_PASSWORD required}"
: "${MQTT_CLIENT_USER:?MQTT_CLIENT_USER required}"
: "${MQTT_CLIENT_PASSWORD:?MQTT_CLIENT_PASSWORD required}"
: "${EMQX_NODE__COOKIE:?EMQX_NODE__COOKIE required}"
: "${EMQX_DASHBOARD__DEFAULT_PASSWORD:?EMQX_DASHBOARD__DEFAULT_PASSWORD required}"
[ "$MQTT_BRIDGE_USER" != "$MQTT_CLIENT_USER" ] || { echo "MQTT_BRIDGE_USER and MQTT_CLIENT_USER must differ" >&2; exit 1; }
case "$MQTT_BRIDGE_USER$MQTT_CLIENT_USER" in *[!A-Za-z0-9_.-]*) echo "MQTT user names: letters, digits, _ . - only" >&2; exit 1 ;; esac
# , " 공백은 부트스트랩 CSV 를 깨뜨린다 — 공백 하나면 EMQX 가 사용자를 하나도 만들지 않아 브리지까지 접속 불가(실측). 기동 전에 막는다
TAB=$(printf '\t')
case "$MQTT_BRIDGE_PASSWORD$MQTT_CLIENT_PASSWORD" in *,*|*\"*|*' '*|*"$TAB"*) echo "MQTT passwords must not contain , \" or whitespace" >&2; exit 1 ;; esac
case "${MQTT_TOPIC_PREFIX:-}${MQTT_BRIDGE_STATUS_TOPIC:-}" in *[!A-Za-z0-9_/-]*) echo "MQTT topics: letters, digits, _ - / only" >&2; exit 1 ;; esac

ETC=/opt/emqx/etc
PREFIX="${MQTT_TOPIC_PREFIX:-saehan/screw}"
BRIDGE_TOPIC="${MQTT_BRIDGE_STATUS_TOPIC:-saehan/bridge/status}"
# 끝의 / 제거(opcua-client 와 같게), 빈 단계(//)·앞의 / 금지
while [ "${PREFIX%/}" != "$PREFIX" ]; do PREFIX="${PREFIX%/}"; done
while [ "${BRIDGE_TOPIC%/}" != "$BRIDGE_TOPIC" ]; do BRIDGE_TOPIC="${BRIDGE_TOPIC%/}"; done
case "$PREFIX $BRIDGE_TOPIC" in /*|*" /"*|*//*|" "*|*" ") echo "MQTT topics must not be empty, start with / or contain //" >&2; exit 1 ;; esac

umask 077
{
  echo "user_id,password,is_superuser"
  echo "$MQTT_BRIDGE_USER,$MQTT_BRIDGE_PASSWORD,false"
  echo "$MQTT_CLIENT_USER,$MQTT_CLIENT_PASSWORD,false"
} > "$ETC/auth-built-in-db-bootstrap.csv"

sed -e "s|__BRIDGE__|$MQTT_BRIDGE_USER|g" -e "s|__CLIENT__|$MQTT_CLIENT_USER|g" \
    -e "s|__PREFIX__|$PREFIX|g" -e "s|__BRIDGE_TOPIC__|$BRIDGE_TOPIC|g" \
    /opt/emqx/saehan/acl.conf.tmpl > "$ETC/acl.conf"
cp /opt/emqx/saehan/emqx.conf "$ETC/emqx.conf"

# MQTT over TLS(8883) + 대시보드 HTTPS(18083): /opt/emqx/tls 에 인증서가 있을 때만 켠다(tools/mqtt-tls.sh 가 설치).
# 없거나 못 읽으면 경고만 하고 TLS 없이 기동(대시보드는 HTTP) — 내부 1883(브리지)은 영향 없음
TLS=/opt/emqx/tls
if [ -s "$TLS/fullchain.pem" ] && [ -s "$TLS/privkey.pem" ]; then
  if [ -r "$TLS/privkey.pem" ] && [ -r "$TLS/fullchain.pem" ]; then
    cat >> "$ETC/emqx.conf" <<CONF

## (docker-entrypoint.sh 가 추가) MQTT over TLS — 사용자/비밀번호·ACL 은 1883 과 같다
listeners.ssl.default {
  enable = true
  bind = "0.0.0.0:8883"
  max_connections = 10000
  max_conn_rate = "100/s"
  ssl_options {
    certfile = "$TLS/fullchain.pem"
    keyfile = "$TLS/privkey.pem"
    versions = ["tlsv1.3", "tlsv1.2"]
    verify = verify_none
    handshake_timeout = 10s
  }
}

## 대시보드도 같은 인증서로 HTTPS(18083) — 인증서가 있으면 HTTP 는 끈다(관리자 비밀번호가 평문으로 다니지 않게)
dashboard.listeners.http.bind = 0
dashboard.listeners.https {
  bind = 18083
  ssl_options {
    certfile = "$TLS/fullchain.pem"
    keyfile = "$TLS/privkey.pem"
    versions = ["tlsv1.3", "tlsv1.2"]
  }
}
CONF
    echo "[tls] MQTT over TLS enabled on 8883, dashboard HTTPS on 18083"
  else
    echo "[tls] WARNING: certificate in $TLS is not readable by uid $(id -u) — 8883 disabled" >&2
  fi
else
  echo "[tls] no certificate in $TLS — 8883 disabled"
fi

exec /usr/bin/docker-entrypoint.sh "$@"
