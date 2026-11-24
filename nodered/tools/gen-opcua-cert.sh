#!/bin/sh
# OPC UA 애플리케이션 인증서(자체서명) 생성 — 이미 있으면 아무것도 하지 않는다.
#
# 왜 필요한가: iiot-opcua 4.1.2 가 쓰는 node-opcua 2.81(node-opcua-pki 2.x)은 인증서를 자동 생성할 때
# OpenSSL 3 에서 'authorityKeyIdentifier = keyid,issuer' 오류로 실패한다(Node-RED Alpine 이미지·macOS
# Homebrew 모두 OpenSSL 3). 인증서가 없으면 OPC UA 서버가 기동하지 않으므로 미리 만들어 둔다.
# (기존 Pipeline 프로젝트의 fix-certificate.sh 와 같은 문제 — 여기서는 컨테이너 시작 시 자동)
#
# 사용: gen-opcua-cert.sh <PKI 루트> <applicationUri> [DNS또는IP ...]
#   예) gen-opcua-cert.sh ~/.config/node-opcua-default-nodejs/PKI urn:saehan-opcua:NodeRED-IIoT-Flex-Server-4840 saehan-opcua localhost 127.0.0.1
set -eu

PKI="$1"
URI="$2"
shift 2

# 같은 SAN(URI·호스트)으로 이미 만든 인증서가 있으면 유지. 호스트명/OPCUA_ALT_HOSTNAME 이 바뀌면 다시 만든다
# (클라이언트가 이 서버 인증서를 신뢰 목록에 넣어 두었다면 재생성 후 다시 신뢰시켜야 한다).
SAN="$URI $*"
if [ -s "$PKI/own/certs/certificate.pem" ] && [ -s "$PKI/own/private/private_key.pem" ]; then
  if [ ! -f "$PKI/own/san.txt" ] || [ "$(cat "$PKI/own/san.txt")" = "$SAN" ]; then
    [ -f "$PKI/own/san.txt" ] || printf '%s' "$SAN" > "$PKI/own/san.txt"
    echo "[cert] existing certificate kept: $PKI/own/certs/certificate.pem"
    exit 0
  fi
  echo "[cert] SAN changed ($(cat "$PKI/own/san.txt") → $SAN) — regenerating"
  mv -f "$PKI/own/certs/certificate.pem" "$PKI/own/certs/certificate.pem.old"
fi

mkdir -p "$PKI/own/certs" "$PKI/own/private" "$PKI/trusted/certs" "$PKI/trusted/crl" \
         "$PKI/issuers/certs" "$PKI/issuers/crl" "$PKI/rejected"
CONF="$(mktemp)"
{
  echo "[req]"
  echo "distinguished_name = dn"
  echo "x509_extensions = v3"
  echo "prompt = no"
  echo "[dn]"
  echo "O = SAEHAN"
  echo "CN = SaehanOPCUA@$(hostname)"
  echo "[v3]"
  echo "basicConstraints = critical, CA:FALSE"
  echo "keyUsage = critical, digitalSignature, nonRepudiation, keyEncipherment, dataEncipherment"
  echo "extendedKeyUsage = serverAuth, clientAuth"
  echo "subjectKeyIdentifier = hash"
  echo "subjectAltName = @alt"
  echo "[alt]"
  echo "URI.1 = $URI"
  n=1
  for h in "$@"; do
    case "$h" in
      *[!0-9.]*) echo "DNS.$n = $h" ;;
      *) echo "IP.$n = $h" ;;
    esac
    n=$((n + 1))
  done
} > "$CONF"

openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1825 \
  -keyout "$PKI/own/private/private_key.pem" \
  -out "$PKI/own/certs/certificate.pem" \
  -config "$CONF" 2>/dev/null
rm -f "$CONF"
printf '%s' "$SAN" > "$PKI/own/san.txt"
echo "[cert] created $PKI/own/certs/certificate.pem ($URI, 5y)"
