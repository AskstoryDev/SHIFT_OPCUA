#!/bin/sh
# MQTT over TLS(8883) 인증서 — Let's Encrypt DNS-01(Route 53)로 발급·갱신하고 ./tls 에 설치한 뒤 EMQX 에 반영한다.
#
#   sudo tools/mqtt-tls.sh <도메인>                   처음 실행: 발급 / 이후: 만료 30일 전부터 갱신. 바뀌었을 때만 설치·EMQX 재시작
#   sudo tools/mqtt-tls.sh <도메인> --install-timer   위 작업을 하루 두 번 실행하는 systemd 타이머 설치
#
# 필요
#   · EC2 IAM 역할: route53:ListHostedZones, route53:GetChange, route53:ChangeResourceRecordSets
#     (_acme-challenge.<도메인> TXT 로 제한 — README 'MQTT 외부 접속(TLS)')
#   · Docker. 발급은 certbot 공식 이미지로 한다(호스트에 certbot 을 설치하지 않음). --network host 로 IMDSv2(hop 1)의 역할 자격증명 사용
#   · 처음 발급 시 Let's Encrypt Subscriber Agreement 에 동의(--agree-tos), 이메일 없이 등록
set -eu

DOMAIN="${1:?usage: sudo $0 <domain> [--install-timer]}"
case "$DOMAIN" in *[!A-Za-z0-9.-]*|.*|*..*) echo "invalid domain: $DOMAIN" >&2; exit 2 ;; esac
[ "$(id -u)" = 0 ] || { echo "run with sudo (writes /etc/letsencrypt and ./tls)" >&2; exit 1; }
ROOT=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=certbot/dns-route53:v5.8.0
LE=/etc/letsencrypt
EMQX_UID=1000 # emqx/emqx 이미지의 emqx 사용자

if [ "${2:-}" = "--install-timer" ]; then
  cat > /etc/systemd/system/saehan-mqtt-tls.service <<UNIT
[Unit]
Description=Saehan MQTT TLS certificate renew/install
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
ExecStart=$ROOT/tools/mqtt-tls.sh $DOMAIN
UNIT
  cat > /etc/systemd/system/saehan-mqtt-tls.timer <<UNIT
[Unit]
Description=Saehan MQTT TLS certificate renew (twice daily)

[Timer]
OnCalendar=*-*-* 03,15:00:00
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
UNIT
  systemctl daemon-reload
  systemctl enable --now saehan-mqtt-tls.timer
  systemctl list-timers saehan-mqtt-tls.timer --no-pager
  exit 0
fi

mkdir -p "$LE" /var/lib/letsencrypt
certbot() { docker run --rm --network host -v "$LE:$LE" -v /var/lib/letsencrypt:/var/lib/letsencrypt "$IMAGE" "$@"; }
if [ -f "$LE/renewal/$DOMAIN.conf" ]; then
  certbot renew --non-interactive --quiet
else
  certbot certonly --dns-route53 -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email
fi

SRC="$LE/live/$DOMAIN"
DST="$ROOT/tls"
install -d -m 750 -o "$EMQX_UID" -g "$EMQX_UID" "$DST"
NEW=$(sha256sum "$SRC/fullchain.pem" | cut -d' ' -f1)
OLD=$(sha256sum "$DST/fullchain.pem" 2>/dev/null | cut -d' ' -f1 || true)
if [ "$NEW" = "$OLD" ] && [ -s "$DST/privkey.pem" ]; then
  echo "[tls] certificate unchanged ($(openssl x509 -in "$DST/fullchain.pem" -noout -enddate))"
  exit 0
fi
# 링크가 아닌 실제 파일로, EMQX 사용자만 개인키를 읽게
install -m 644 -o "$EMQX_UID" -g "$EMQX_UID" "$SRC/fullchain.pem" "$DST/fullchain.pem.new"
install -m 600 -o "$EMQX_UID" -g "$EMQX_UID" "$SRC/privkey.pem" "$DST/privkey.pem.new"
mv -f "$DST/fullchain.pem.new" "$DST/fullchain.pem"
mv -f "$DST/privkey.pem.new" "$DST/privkey.pem"
echo "[tls] installed: $(openssl x509 -in "$DST/fullchain.pem" -noout -subject -enddate | tr '\n' ' ')"

# 진입점이 기동 때 TLS 설정을 만들므로 재시작으로 반영(브리지는 몇 초 안에 재연결·전체 재발행)
if docker ps --format '{{.Names}}' | grep -qx saehan-emqx; then
  docker restart saehan-emqx >/dev/null
  echo "[tls] EMQX restarted — 8883 uses the new certificate"
fi
