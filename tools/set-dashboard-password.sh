#!/bin/sh
# EMQX 대시보드 비밀번호를 .env 에 저장 — 대시보드에서 바꾼 비밀번호가 EMQX 재시작·인증서 갱신 뒤에도 유지되게.
# (EMQX 데이터는 tmpfs 라 기동할 때마다 컨테이너 환경변수 EMQX_DASHBOARD__DEFAULT_PASSWORD 로 admin 이 다시 만들어진다)
#
# 서버에서 직접, 터미널로 실행한다 — 비밀번호는 화면에 보이지 않고 명령줄·채팅·로그를 거치지 않는다:
#   ssh -t -i <키> ec2-user@<서버> '~/saehan/tools/set-dashboard-password.sh'
#
# 입력한 비밀번호로 실행 중인 대시보드에 로그인해 보고, 맞을 때만 .env 를 바꾼 뒤 EMQX 컨테이너를 새 값으로 다시 만든다(몇 초 끊김).
# 실행 중 컨테이너는 만들어질 때 받은 환경변수를 계속 쓰므로(docker restart·서버 재부팅·인증서 갱신 포함) .env 만 고치면 재시작 때 되돌아간다.
# 환경변수: ENV_FILE(기본 ../.env) DASHBOARD_URL(기본 https://127.0.0.1:18083, 안 되면 http) DASHBOARD_USER(기본 admin)
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
ENV_FILE="${ENV_FILE:-$ROOT/.env}"
USER_NAME="${DASHBOARD_USER:-admin}"
KEY=EMQX_DASHBOARD__DEFAULT_PASSWORD # compose 가 .env 의 EMQX_DASHBOARD_PASSWORD 를 이 이름으로 넘긴다
[ -f "$ENV_FILE" ] || { echo "not found: $ENV_FILE" >&2; exit 1; }

ask() { # 화면에 표시하지 않고 한 줄 읽기
  printf '%s' "$1" >&2
  if [ -t 0 ]; then stty -echo; trap 'stty echo' EXIT INT TERM; fi
  IFS= read -r v || v=''
  if [ -t 0 ]; then stty echo; trap - EXIT INT TERM; echo >&2; fi
  printf '%s' "$v"
}
P1=$(ask "현재 대시보드 비밀번호($USER_NAME): ")
P2=$(ask "한 번 더: ")
[ "$P1" = "$P2" ] || { echo "두 입력이 다릅니다 — 바꾸지 않았습니다" >&2; exit 1; }
[ "${#P1}" -ge 8 ] || { echo "8자 이상이어야 합니다" >&2; exit 1; }
case "$P1" in *"'"*|*'\'*) echo "작은따옴표(')·역슬래시(\\)가 들어간 비밀번호는 .env 에 안전하게 넣을 수 없습니다" >&2; exit 1 ;; esac

# 실행 중인 대시보드에서 그 비밀번호가 맞는지 확인(본문은 표준입력으로 — 명령줄에 남지 않게). HTTP 코드를 낸다(접속 실패 000)
login() {
  printf '%s' "$P1" | python3 -c 'import json,sys; print(json.dumps({"username":sys.argv[1],"password":sys.stdin.read()}))' "$USER_NAME" |
    curl -sk -o /dev/null -w '%{http_code}' --max-time 5 -H 'content-type: application/json' --data-binary @- "$1/api/v5/login" || true
}
login_any() {
  code=000
  for url in ${DASHBOARD_URL:-https://127.0.0.1:18083 http://127.0.0.1:18083}; do
    code=$(login "$url")
    [ "$code" = 000 ] || break
  done
  echo "$code"
}
CODE=$(login_any)
case "$CODE" in
  200) ;;
  401) echo "실행 중인 대시보드의 비밀번호와 다릅니다 — .env 를 바꾸지 않았습니다" >&2; exit 1 ;;
  *) echo "대시보드에 접속하지 못했습니다(HTTP $CODE) — .env 를 바꾸지 않았습니다" >&2; exit 1 ;;
esac

# .env 의 한 줄만 원자적으로 교체(작은따옴표로 감싸 compose 가 $·# 등을 해석하지 않게), 권한 600 유지
TMP=$(mktemp "$ENV_FILE.XXXXXX")
NEWPW="$P1" awk '
  BEGIN { v = ENVIRON["NEWPW"]; q = sprintf("%c", 39); done = 0 }
  /^EMQX_DASHBOARD_PASSWORD=/ { print "EMQX_DASHBOARD_PASSWORD=" q v q; done = 1; next }
  { print }
  END { if (!done) print "EMQX_DASHBOARD_PASSWORD=" q v q }
' "$ENV_FILE" > "$TMP"
chmod 600 "$TMP"
mv -f "$TMP" "$ENV_FILE"

# compose 가 컨테이너에 넘길 값이 입력과 같은지 해시로 비교(값 자체는 출력하지 않음). config 출력은 $ 를 $$ 로 보여 주므로 되돌려 비교
WANT=$(printf '%s' "$P1" | python3 -c 'import hashlib,sys; print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())')
GOT=$(cd "$ROOT" && docker compose --env-file "$ENV_FILE" config --format json 2>/dev/null |
  K="$KEY" python3 -c 'import hashlib,json,os,sys; v=(json.load(sys.stdin)["services"]["emqx"]["environment"].get(os.environ["K"]) or "").replace("$$","$"); print(hashlib.sha256(v.encode()).hexdigest())' || true)
[ "$WANT" = "$GOT" ] || { echo "compose 확인: 불일치 — .env 의 EMQX_DASHBOARD_PASSWORD 줄을 확인하세요" >&2; exit 1; }
echo "compose 확인: .env 값이 입력과 일치"

# 새 값으로 EMQX 컨테이너를 다시 만든다. 대시보드 비밀번호는 이미 이 값이라 동작은 그대로이고, MQTT 가 몇 초 끊긴 뒤 자동 재접속한다.
# --no-deps: .env 를 env_file 로 받는 nodered 까지 다시 만들지 않게
echo "EMQX 를 새 값으로 다시 만드는 중(몇 초 끊김)"
(cd "$ROOT" && docker compose up -d --no-deps emqx >/dev/null 2>&1) || { echo "'docker compose up -d --no-deps emqx' 실패 — 서버에서 직접 실행하세요" >&2; exit 1; }
GOT=$(cd "$ROOT" && docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(docker compose ps -q emqx)" 2>/dev/null |
  K="$KEY" python3 -c 'import hashlib,os,sys; k=os.environ["K"]+"="; v=next((l.rstrip("\n")[len(k):] for l in sys.stdin if l.startswith(k)), ""); print(hashlib.sha256(v.encode()).hexdigest())' || true)
[ "$WANT" = "$GOT" ] || { echo "컨테이너 확인: 새 값이 반영되지 않았습니다 — 'docker compose up -d --no-deps emqx' 를 직접 실행하세요" >&2; exit 1; }
# 다시 만든 EMQX 가 새 값으로 admin 을 만들었는지 실제 로그인으로 확인(기동까지 최대 60초)
i=0
until [ "$(login_any)" = 200 ]; do
  i=$((i + 1))
  [ "$i" -lt 30 ] || { echo "다시 만든 EMQX 대시보드에 새 비밀번호로 로그인되지 않습니다 — 'docker logs saehan-emqx' 를 확인하세요" >&2; exit 1; }
  sleep 2
done
echo "다시 만든 EMQX 대시보드에 새 비밀번호로 로그인 확인"
echo "저장했습니다 — 이후 EMQX 재시작·재생성·인증서 갱신·서버 재부팅 뒤에도 이 비밀번호가 유지됩니다"
