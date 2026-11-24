#!/bin/sh
# MQTT 계정(client·bridge) 비밀번호를 .env 에 저장 — 대시보드(Access Control → Authentication)에서 바꾼 비밀번호가
# EMQX 재시작·재생성·인증서 갱신 뒤에도 유지되게. (EMQX 는 기동할 때마다 컨테이너 환경변수 값으로 내장 DB 사용자를 다시 만든다)
#
# 서버에서 직접, 터미널로 실행한다 — 비밀번호는 화면에 보이지 않고 명령줄·채팅·로그를 거치지 않는다:
#   ssh -t -i <키> ec2-user@<서버> '~/saehan/tools/set-mqtt-password.sh client'
#   ssh -t -i <키> ec2-user@<서버> '~/saehan/tools/set-mqtt-password.sh bridge'   (브리지 계정 — opcua-client 도 다시 만든다)
#
# 입력한 비밀번호로 브로커에 실제 MQTT 로그인을 해 보고, 맞을 때만 .env 를 바꾼 뒤 EMQX 컨테이너를 새 값으로 다시 만든다(몇 초 끊김).
# 실행 중 컨테이너는 만들어질 때 받은 환경변수를 계속 쓰므로(docker restart·서버 재부팅·인증서 갱신 포함) .env 만 고치면 재시작 때 되돌아간다.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
ENV_FILE="${ENV_FILE:-$ROOT/.env}"
WHO="${1:-client}"
case "$WHO" in
  client) KEY=MQTT_CLIENT_PASSWORD; USER_KEY=MQTT_CLIENT_USER; DEF_USER=client ;;
  bridge) KEY=MQTT_BRIDGE_PASSWORD; USER_KEY=MQTT_BRIDGE_USER; DEF_USER=bridge ;;
  *) echo "usage: $0 [client|bridge]" >&2; exit 2 ;;
esac
[ -f "$ENV_FILE" ] || { echo "not found: $ENV_FILE" >&2; exit 1; }
USER_NAME=$(sed -n "s/^$USER_KEY=//p" "$ENV_FILE" | tail -1 | sed "s/^'//; s/'\$//")
USER_NAME="${USER_NAME:-$DEF_USER}"

ask() { # 화면에 표시하지 않고 한 줄 읽기
  printf '%s' "$1" >&2
  if [ -t 0 ]; then stty -echo; trap 'stty echo' EXIT INT TERM; fi
  IFS= read -r v || v=''
  if [ -t 0 ]; then stty echo; trap - EXIT INT TERM; echo >&2; fi
  printf '%s' "$v"
}
P1=$(ask "현재 MQTT 비밀번호($USER_NAME): ")
P2=$(ask "한 번 더: ")
[ "$P1" = "$P2" ] || { echo "두 입력이 다릅니다 — 바꾸지 않았습니다" >&2; exit 1; }
[ "${#P1}" -ge 8 ] || { echo "8자 이상이어야 합니다" >&2; exit 1; }
# , " 공백 은 EMQX 사용자 부트스트랩(CSV)이 처리하지 못하고(공백 하나로 *모든* 사용자가 안 만들어진다 — 실측),
# ' \ 는 .env 따옴표 처리가 감당하지 못한다
TAB=$(printf '\t')
case "$P1" in *,*|*'"'*|*"'"*|*'\'*|*' '*|*"$TAB"*) echo "쉼표(,)·큰따옴표(\")·작은따옴표(')·역슬래시(\\)·공백이 들어간 비밀번호는 저장할 수 없습니다 — 대시보드에서 다시 바꿔 주세요" >&2; exit 1 ;; esac

# 실제 MQTT 로그인 — 브리지 컨테이너(같은 Docker 망, mqtt 모듈 있음)에서 emqx:1883 으로. 비밀번호는 표준입력으로
login_check() {
  printf '%s' "$P1" | (cd "$ROOT" && docker compose exec -T opcua-client node -e '
const mqtt = require("mqtt");
let p = "";
process.stdin.on("data", (d) => (p += d)).on("end", () =>
  mqtt.connectAsync("mqtt://emqx:1883", { username: process.argv[1], password: p, reconnectPeriod: 0, connectTimeout: 5000, clientId: "pwcheck-" + Date.now() })
    .then((c) => { c.end(true); console.log("OK"); }, (e) => console.log(/Bad username|Not authorized/i.test(e.message) ? "AUTH" : "ERR " + e.message)));
' "$USER_NAME") 2>/dev/null | tail -1 || true
}
RESULT=$(login_check)
case "$RESULT" in
  OK) ;;
  AUTH) echo "브로커의 현재 비밀번호와 다릅니다 — .env 를 바꾸지 않았습니다" >&2; exit 1 ;;
  *) echo "브로커 확인 실패($RESULT) — .env 를 바꾸지 않았습니다" >&2; exit 1 ;;
esac

# .env 의 한 줄만 원자적으로 교체(작은따옴표로 감싸 compose 가 $·# 등을 해석하지 않게), 권한 600 유지
TMP=$(mktemp "$ENV_FILE.XXXXXX")
NEWPW="$P1" K="$KEY" awk '
  BEGIN { v = ENVIRON["NEWPW"]; k = ENVIRON["K"]; q = sprintf("%c", 39); done = 0 }
  index($0, k "=") == 1 { print k "=" q v q; done = 1; next }
  { print }
  END { if (!done) print k "=" q v q }
' "$ENV_FILE" > "$TMP"
chmod 600 "$TMP"
mv -f "$TMP" "$ENV_FILE"

# compose 가 EMQX(그리고 bridge 면 opcua-client)에 넘길 값이 입력과 같은지 해시로 비교. config 출력의 $$ 는 $ 로 되돌린다
SVCS=emqx; [ "$WHO" = bridge ] && SVCS="emqx opcua-client"
WANT=$(printf '%s' "$P1" | python3 -c 'import hashlib,sys; print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())')
for svc in $SVCS; do
  GOT=$(cd "$ROOT" && docker compose --env-file "$ENV_FILE" config --format json 2>/dev/null |
    S="$svc" K="$KEY" python3 -c 'import hashlib,json,os,sys; v=(json.load(sys.stdin)["services"][os.environ["S"]]["environment"].get(os.environ["K"]) or "").replace("$$","$"); print(hashlib.sha256(v.encode()).hexdigest())' || true)
  [ "$WANT" = "$GOT" ] || { echo "compose 확인($svc): 불일치 — .env 의 $KEY 줄을 확인하세요" >&2; exit 1; }
done
echo "compose 확인: .env 값이 입력과 일치"

# 새 값으로 컨테이너를 다시 만든다. 브로커의 비밀번호는 이미 이 값이라 동작은 그대로이고, 몇 초 끊긴 뒤 클라이언트·브리지가 자동 재접속한다.
# --no-deps: .env 를 env_file 로 받는 nodered 까지 다시 만들지 않게(OPC UA 서버 재기동 방지)
echo "새 값으로 다시 만드는 중: $SVCS (몇 초 끊김)"
(cd "$ROOT" && docker compose up -d --no-deps $SVCS >/dev/null 2>&1) || { echo "'docker compose up -d --no-deps $SVCS' 실패 — 서버에서 직접 실행하세요" >&2; exit 1; }
for svc in $SVCS; do
  GOT=$(cd "$ROOT" && docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(docker compose ps -q "$svc")" 2>/dev/null |
    K="$KEY" python3 -c 'import hashlib,os,sys; k=os.environ["K"]+"="; v=next((l.rstrip("\n")[len(k):] for l in sys.stdin if l.startswith(k)), ""); print(hashlib.sha256(v.encode()).hexdigest())' || true)
  [ "$WANT" = "$GOT" ] || { echo "컨테이너 확인($svc): 새 값이 반영되지 않았습니다 — 'docker compose up -d --no-deps $svc' 를 직접 실행하세요" >&2; exit 1; }
done
# 다시 만든 EMQX 가 새 값으로 사용자를 만들었는지 실제 로그인으로 확인(기동까지 최대 60초)
i=0
until [ "$(login_check)" = OK ]; do
  i=$((i + 1))
  [ "$i" -lt 30 ] || { echo "다시 만든 EMQX 에 새 비밀번호로 로그인되지 않습니다 — 'docker logs saehan-emqx' 를 확인하세요" >&2; exit 1; }
  sleep 2
done
echo "다시 만든 EMQX 에 새 비밀번호로 로그인 확인"
echo "저장했습니다 — 이후 EMQX 재시작·재생성·인증서 갱신·서버 재부팅 뒤에도 $USER_NAME 비밀번호가 유지됩니다"
[ "$WHO" = client ] && echo "(참고: nodered 컨테이너 안에서 mqtt-e2e.js 를 돌릴 땐 'docker compose up -d nodered' 뒤에 새 값이 반영됩니다)"
exit 0
