# 새한 SCREW공정 PLC — Modbus TCP 124대 → Node-RED(node-red-contrib-modbus) → OPC UA Server → MQTT(EMQX)

아키텍처 검토안 **TO-BE 2안**(신규 서버의 Node-RED 가 PLC 를 Modbus TCP 로 수집해 OPC UA Server 로 내보냄)의 구현,
OPC UA 를 1초마다 읽어(Read 폴링) **MQTT 로 발행하고 MQTT 명령을 OPC UA 쓰기로 전달하는 opcua-client**(EMQX 브로커),
그리고 이것을 EC2 에서 검증하기 위한 **PLC 124대 시뮬레이터**.

```
 ┌─ modbus-sim (컨테이너 1개) ─────────────┐      ┌─ nodered (컨테이너 1개) ───────────────────────────────────────┐
 │ R1  150.100.10.1:502  (CIMON, 기존44)  │◀FC03─│ 설비마다 modbus-client + Modbus-Read + Modbus-Flex-Write (생성)   │──▶ OPC UA :4840
 │ H44 150.100.10.?:502  (CIMON, 신규27)  │─resp▶│  [수집] → 설비 상태 / 품질   [쓰기 분배] → 해당 설비 Flex-Write      │    (신규 OPC UA Client)
 │ … 124대, 실제 IP 별칭·독립 D 메모리     │◀FC06/16─ OPC UA·HTTP 쓰기(정책: 맵 적용 설비만)                      │──▶ HTTP /saehan/*
 └────────────────────────────────────────┘      └──────────────────────────────────────────────────────────────────┘
          설비 목록 config/devices.json · 맵 config/profiles.json (양쪽 공용, 플로우도 여기서 생성)

 OPC UA :4840 ◀─1초 Read(2,979 항목)·쓰기─ opcua-client ─MQTT─▶ EMQX :1883 ◀─MQTT─ AI·MES (client 계정)
                                       │                    saehan/screw/<TAG>/data · status (retain)
                                       │ /healthz :8081     saehan/screw/<TAG>/cmd → cmd/result
```

## 무엇이 들어 있나

| 경로 | 내용 |
|---|---|
| `config/devices.json` | **설비 레지스트리 124대** — 1차 출처 `Architecture/새한_PLC연동대상_설비목록_124대_*_v4.xlsx`. 설비별 범위(scope)·AI 메모리 테이블 적용 여부·원격 RUN/STOP·프로파일 |
| `config/profiles.json` | AI CONTROL MEMORY TABLE 필드(D주소·비트·타입·RW)와 프로파일 3종 |
| `config/map.js` | 레지스트리·프로파일 로더/검증, 설비 선택(SCOPE·필터), 쓰기 정책, 블록 디코드, 엄격한 쓰기 인코드 |
| `tools/build_registry.py` | v4 목록 + AI MAP + 설비등록 → `devices.json` (표준 라이브러리만, 개인·재무 정보 미포함) |
| `modbus-sim/` | PLC 124대 Modbus TCP 서버(slave) — 원격 운전 시퀀스·전류/RPM·깡통·DMP ERR·경고, 장애 주입 HTTP |
| `nodered/` | Node-RED 이미지: `tools/build-flows.js`(레지스트리 → contrib-modbus 플로우), `lib/runtime.js`(설비 상태·쓰기 분배), `lib/opcua-space.js`(OPC UA 주소공간) |
| `opcua-client/` | **OPC UA ↔ MQTT 브리지** — Node-RED OPC UA 1초 폴링 → MQTT 발행, MQTT 명령 → OPC UA 쓰기 → 결과 발행 ([README](opcua-client/README.md)) |
| `emqx/` | EMQX 5.8 설정 — 익명 금지(내장 DB 사용자 2개: bridge·client), 파일 ACL, TCP 1883 |
| `test/opcua-e2e.js` · `test/mqtt-e2e.js` | 종단 간 검증 — OPC UA 클라이언트(22항목) · MQTT 소비자(38항목) |
| `docker-compose.yml` | **테스트(EC2)**: 시뮬레이터 + Node-RED + EMQX + opcua-client |
| `docker-compose.site.yml` | **현장**: Node-RED 만(실 PLC 폴링, 기본 SCOPE=A-new) |

### 설비 범위 (v4 목록 기준)

| scope | 대수 | AI 메모리 테이블 | 쓰기(기본 정책) | 비고 |
|---|---|---|---|---|
| `A-existing` 기존 44대 | 44 | **적용** (D3000~) | REMOTE ON/STOP | 지금 Kepware 가 수집 중. 원격 RUN 없음 13대(REMOTE_ON 차단), REMOTE STOP 이 비상정지 회로 13대(⚠) |
| `A-new` 신규 27대 | 27 | 미적용 — 테크윈 D3000 적용 필요 | **차단** | 2안에서 Node-RED 가 수집할 대상. 맵 적용 후 `devices.json` 의 mapStatus 를 applied 로 |
| `B` 53대 | 53 | 미적용 — 상태 주소 확인 필요 | **차단** | APS·지능화 경영용 설비 상태(읽기 전용). 실제 주소 확정 전까지 시뮬레이션용 자리표시 맵 |

프로파일(AI MAP 기준): `standard` 115 · `no-dmp` 5(R61, R63~R66: DMP ERR 없음) · `former` 4(H74·H75·H77·H80 포머: 깡통 A·B, DMP ERR 없음).
A-new·B 에 붙은 `standard` 는 맵 확보 전 **시뮬레이션용 자리표시**다 — 현장에서 이 설비들을 D3000 맵으로 읽은 값은 의미가 없다.

## 읽기/쓰기 구분과 원격 제어 시퀀스 (고객 확인 2026-10-20)

| 필드 | D 주소 | 쓰는 쪽 | 의미 |
|---|---|---|---|
| REMOTE CONTROL ON | D3000.0 | **PLC → 읽기** | 원격 제어 가능 상태. 0 이면 AI 의 REMOTE ON 을 받지 않는다(Node-RED 도 `BadInvalidState`/409 로 미리 거절) |
| REMOTE ON | D3001.0 | **AI → 쓰기** | 리모트 컨트롤 **시작** 신호 → PLC 가 설비RUN인터페이스로 운전 |
| REMOTE STOP | D3002.0 | **AI → 쓰기** | 리모트 컨트롤 **종료** 신호 → 설비STOP인터페이스로 정지 |
| REMOTE ON DELAY TIME | D3050 | **PLC → 읽기** | REMOTE ON 이후 경과 시간(0.1초, ***.*초) |
| LOCAL RUN / STOP LAMP, 깡통설정·현재수량(포머 A·B), 현재전류·RPM, MAX/MIN 전류·RPM, 경고 4종, 채움완료, DMP ERR | | **PLC → 읽기** | |
| 설비RUN / STOP 인터페이스 | RUN S/W · STOP S/W · 비상 S/W · PLC) OIL MC OFF · PLC) STOP M501 등 | 물리 배선(PLC 가 구동) | Modbus 주소 없음 — REMOTE ON/STOP 을 받은 PLC 가 이 배선으로 설비를 돌리고 세운다 |

**AI 가 쓰는 것은 REMOTE ON / REMOTE STOP 두 개뿐**이고 나머지는 모두 읽기다.

```
PLC: REMOTE_CONTROL_ON=1(원격 가능)
AI : REMOTE_ON ↑(시작) ──▶ PLC: 설비RUN 인터페이스로 운전, RUN 램프, REMOTE_ON_DELAY 경과시간 증가
AI : REMOTE_STOP ↑(종료) ─▶ PLC: 설비STOP 인터페이스로 정지, STOP 램프, 경과시간 멈춤(다음 시작 시 0)
```

실제로 쓸 수 있는 설비(기본 `WRITE_POLICY=registry`, AI 메모리 테이블 적용 44대만):

| 대수 | 조건 | 쓰기 가능 |
|---|---|---|
| 31 | 기존 44 · 원격 RUN 있음(RUN S/W 26, PLC) RUN 4, H80) | REMOTE_ON, REMOTE_STOP |
| 13 | 기존 44 · 원격 RUN 없음(H1·H59·H64·H65·H70·H73·H74·H75·H76·H77·H78·H79·H81) | REMOTE_STOP 만 (REMOTE_ON 차단) |
| 80 | 신규 27 · B 53 | 없음(전부 읽기) |

## Modbus 구현 — node-red-contrib-modbus (생성형 플로우)

컨테이너가 시작할 때 `nodered/tools/build-flows.js` 가 `devices.json` 으로 플로우를 만든다(`FLOWS_GENERATE=1`, 기본).

- 탭 **SAEHAN Modbus TCP (124대 · 생성)** — 설비마다
  - `modbus-client` (TCP, 설비 IP:502, timeout `MODBUS_TIMEOUT_MS`, 재연결 `MODBUS_RECONNECT_MS`)
  - `Modbus-Read` (FC03 HoldingRegister, D3000 × 51워드 / 포머 66워드, 주기 `POLL_MS`, topic `<설비>|0`, 실패 시 빈 메시지+`msg.error`)
  - `Modbus-Flex-Write` (FC06/FC16, topic `w:<요청ID>` 로 결과 매칭)
  - 공용: **수집 → 설비 상태**(모든 Read 출력), **쓰기 분배 (124 출력)**(출력 i = 설비 i 의 Flex-Write), **쓰기 결과**, 오류 catch
- 탭 **SAEHAN OPC UA · API** — iiot-opcua Flex Server, HTTP `/saehan/*`
- 설비 추가·IP 변경 = `devices.json` 수정 후 재시작. 에디터에서 고친 플로우를 유지하려면 `FLOWS_GENERATE=0`.
- `SCOPE` / `DEVICE_FILTER` 로 생성 대상을 줄일 수 있다(현장 기본 `A-new` → 27대).

## OPC UA

| 항목 | 값 |
|---|---|
| 엔드포인트 | `opc.tcp://<host>:4840` (보안 None·익명 — iiot-opcua 4.1.2 의 한계, 아래 '운영 전 할 일') |
| 구조 | `Objects/SAEHAN/SCREW/<설비태그>/<필드>` + `<설비>/_Online·_Quality·_LastUpdate·_Error·_IP·_Name·_Scope·_MapStatus`, `SCREW/_Summary/Devices·Good·Uncertain·Bad` |
| NodeId | `ns=1;s=SAEHAN.SCREW.<TAG>.<FIELD>` 예) `ns=1;s=SAEHAN.SCREW.R1.REMOTE_ON`, `ns=1;s=SAEHAN.SCREW.H74.CAN_B_CUR_QTY` |
| 타입 | BIT → Boolean, 1WORD → UInt16, 2WORD → UInt32 (원시값, 단위·배율 미적용) |
| 품질 | 정상 Good · 3주기 넘게 새 값 없음 UncertainLastUsableValue · 통신 실패 또는 12주기 무소식 BadCommunicationError(마지막 값 유지) · 첫 읽기 전 BadWaitingForInitialData. SourceTimestamp = 마지막 읽기 성공 시각 |
| 쓰기 | REMOTE_ON / REMOTE_STOP 중 쓰기 정책이 허용한 노드만 CurrentWrite(그 외 전부 BadNotWritable). Flex-Write 완료 후 결과 반환 — 오프라인 BadNoCommunication, 범위 밖 BadOutOfRange, 배열 값 BadTypeMismatch, 원격 불가 상태의 REMOTE ON BadInvalidState, 시간 초과 BadTimeout |

쓰기 정책 `WRITE_POLICY`: `registry`(기본 — mapStatus=applied 설비만, remoteRun=false 설비의 REMOTE_ON 차단) · `all`(시험용) · `none`.
BIT 쓰기는 마지막으로 읽은 워드에서 해당 비트만 바꿔 FC06 으로 쓴다. 2WORD 는 FC16(하위 워드 먼저). 값은 정수·10진 문자열·(BIT 만) boolean 만 받는다.

## HTTP (Node-RED, 1880)

- `GET /saehan/status` — 요약 + 설비별 품질/상태/마지막 오류
- `GET /saehan/devices/R1` — 설비 1대 상세(현재값 포함)
- `POST /saehan/write` (Content-Type: application/json) `{"tag":"R1","key":"REMOTE_ON","value":1}` — 완료 후 응답.
  200 / 400(값·필드·읽기 전용) / 403(쓰기 정책) / 404(설비) / 409(원격 불가 상태의 REMOTE ON) / 429 / 503(오프라인) / 504(시간 초과). 교차 출처 브라우저 요청은 403.

## MQTT (EMQX + opcua-client)

| 토픽 (`MQTT_TOPIC_PREFIX`=saehan/screw) | 방향 | |
|---|---|---|
| `saehan/screw/<TAG>/data` | 브리지 → 소비자 (retain) | 설비 스냅숏 `{tag,name,scope,ts,sourceTs,quality,values{…}}` — **1초마다**(OPC UA 1초 폴링 직후, 값이 그대로여도, `ts` = 매 정초, PLC 읽기 시각 = `sourceTs`). `MQTT_DATA_ON_CHANGE=true` 면 바뀐 설비만 |
| `saehan/screw/<TAG>/status` | 브리지 → 소비자 (retain) | `{online,quality,lastUpdate,error}` — 상태가 바뀔 때 |
| `saehan/screw/<TAG>/cmd` | 소비자 → 브리지 (QoS 1, retain 금지) | `{"key":"REMOTE_ON","value":true,"requestId":"…","ts":"…","pulseMs":1000}` — requestId·ts 필수 |
| `saehan/screw/<TAG>/cmd/result` | 브리지 → 소비자 | `{requestId,tag,key,ok,status,…}` — status 는 OPC UA StatusCode(Good, BadInvalidState, BadNotWritable …) |
| `saehan/bridge/status` | 브리지 → 소비자 (retain, LWT) | `{online,opcua,devices,monitored,pollMs}` — **offline 이면 retain 된 data/status 는 갱신되지 않는 값** |

- MQTT 로 쓸 수 있는 키는 `CMD_ALLOWED_KEYS`(REMOTE_ON, REMOTE_STOP)뿐이고, 설비별 허용(맵 적용·원격 RUN·원격 가능 상태)은 OPC UA 서버가 판단해 결과로 돌려준다.
- 오래된 명령(`ts` 10초 초과 — 대기열에서 기다린 시간 포함)·retain 명령·중복 requestId 는 실행하지 않는다. 같은 설비 명령은 순서대로 하나씩.
- REMOTE ON/STOP 은 `pulseMs`(true → 대기 → false) 사용 권장 — PLC 가 지령 비트를 자동으로 되돌리는지 현장 확인 전까지.
  브리지는 결과를 알 수 없는 true(시간 초과 등)도 false 로 되돌리고, 되돌린 뒤의 PLC 읽기에서 0 인지 되읽어(`verified`) 60초 동안 1 로 돌아오면 다시 되돌린다.
- 종료 시 실행 중인 명령은 끝까지 마무리하고, OPC UA 읽기가 3초 동안 성공하지 못하면 설비를 UNCERTAIN 으로 내리고 쓰기를 거절한다.
- 계정: `bridge`(opcua-client 전용) · `client`(AI·MES: data/status/result 구독, cmd 발행만). 익명·`#`·`$SYS` 구독·데이터 위조 발행은 거부.
- 지연(EC2 실측, 1초 폴링): Modbus 읽기 → MQTT 수신 p50 0.47~0.82초 · p95 0.63~1.24초(Node-RED 읽기 주기와 매 정초의 위상에 따라), 매 정초 → 수신 p50 약 80ms. 자세한 내용·설정은 [opcua-client/README.md](opcua-client/README.md).

## EC2 테스트 환경

권장: **Ubuntu 24.04 arm64(Graviton) t4g.medium** 이상, 보안그룹 인바운드는 SSH(내 IP)만.

```bash
# 내 PC
chmod 400 sh-modbus-opcua.pem
rsync -av -e "ssh -i sh-modbus-opcua.pem" --exclude node_modules --exclude .env --exclude tls ./ ubuntu@<EC2>:~/saehan/   # .env·tls(인증서)는 서버 것을 보존
ssh -i sh-modbus-opcua.pem -L 1880:127.0.0.1:1880 -L 4840:127.0.0.1:4840 -L 1883:127.0.0.1:1883 -L 18083:127.0.0.1:18083 ubuntu@<EC2>

# EC2 (Docker Engine + compose/buildx 플러그인 설치)
curl -fsSL https://get.docker.com | sudo sh && sudo usermod -aG docker $USER && newgrp docker
cd ~/saehan && cp .env.example .env
# .env 필수: MQTT_BRIDGE_PASSWORD · MQTT_CLIENT_PASSWORD · EMQX_NODE_COOKIE · EMQX_DASHBOARD_PASSWORD (예: openssl rand -base64 24 | tr -d '/+=')
docker compose up -d --build          # 이미지 빌드: npm 레지스트리 + dl.cloudsmith.io(contrib-modbus 의존성) + Alpine apk 접근 필요
docker compose ps                     # 4개 모두 healthy
docker compose logs -f nodered        # "[flows] … 124 devices", "SAEHAN address space: 124 devices, 3475 variables"
docker compose logs -f opcua-client   # "[opcua] … polling 2979 variables every 1000ms", "[mqtt] connected" (서버에 있는 변수 수 = /healthz monitored)
curl -s localhost:1880/saehan/status | head -c 300
curl -s localhost:18081/healthz       # {"ok":true,…,"good":124,…}
# 종단 간 검증(이미지 안의 node-opcua·mqtt 사용 — nodered 컨테이너는 PLC망·앱망 둘 다에 있다)
docker compose exec nodered sh -c 'cd /usr/src/node-red/saehan/test && OPCUA_URL=opc.tcp://127.0.0.1:4840 SIM_URL=http://150.100.10.250:8080 node opcua-e2e.js'   # 22/22
docker compose exec nodered sh -c 'cd /usr/src/node-red/saehan/test && MQTT_URL=mqtt://emqx:1883 SIM_URL=http://150.100.10.250:8080 node mqtt-e2e.js'         # 38/38
```

- 터널을 연 PC 에서 에디터 http://localhost:1880, OPC UA 클라이언트(UaExpert 등) `opc.tcp://localhost:4840`,
  MQTT 클라이언트(MQTTX 등) `mqtt://localhost:1883`(client 계정), EMQX 대시보드 http://localhost:18083 (admin / `EMQX_DASHBOARD_PASSWORD`).
  외부 소비자가 터널 없이 붙어야 하면 평문 1883 을 열지 말고 아래 'MQTT 외부 접속 (TLS 8883)' 으로.
  인증서/엔드포인트 호스트명은 `.env` 의 `OPCUA_ALT_HOSTNAME`(예: `localhost` 또는 EC2 프라이빗 DNS)을 첫 기동 전에 맞춘다(바뀌면 인증서 자동 재생성).
- Amazon Linux 2023 은 `dnf install docker` 에 compose·buildx 플러그인이 없어 GitHub 릴리스에서 `/usr/local/lib/docker/cli-plugins/` 로 직접 설치해야 한다
  (`docker-compose-linux-x86_64` → `docker-compose`, `buildx-<버전>.linux-amd64` → `docker-buildx`, chmod 755). 사용자는 `ec2-user`.
- 루트 디스크 8 GB 기본값이면 빌드 후 약 3.5 GB 사용 — 여유를 위해 20 GB 이상 권장.
- 인스턴스 역할은 최소(SSM 정도)만, IMDSv2 hop limit 1 권장(브리지 컨테이너의 인스턴스 자격증명 접근 차단).
- 자원(로컬 실측, 124대·1초): Node-RED ≈ CPU 5~7% / 256 MiB, opcua-client ≈ 1% / 58 MiB, EMQX ≈ 1% / 245 MiB, 시뮬레이터 ≈ 1~3% / 34 MiB.
  t4g.medium(4 GiB)로 충분하다.

## MQTT 외부 접속 (TLS 8883)

외부 소비자(AI·MES)는 **`mqtts://<도메인>:8883`** 으로 접속한다. 1883(평문)은 서버 안·SSH 터널 전용으로 남기고, 계정·ACL 은 같다.
인증서는 Let's Encrypt(DNS-01, Route 53)로 받고 하루 두 번 갱신을 확인한다(만료 30일 전부터 갱신 → EMQX 재시작, 브리지·소비자는 몇 초 안에 재연결).

**AWS 콘솔(한 번)**
1. EC2 IAM 역할 — `_acme-challenge.<도메인>` TXT 레코드만 바꿀 수 있게 제한:
   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       { "Effect": "Allow", "Action": ["route53:ListHostedZones", "route53:GetChange"], "Resource": "*" },
       { "Effect": "Allow", "Action": "route53:ChangeResourceRecordSets", "Resource": "arn:aws:route53:::hostedzone/*",
         "Condition": { "ForAllValues:StringEquals": {
           "route53:ChangeResourceRecordSetsNormalizedRecordNames": ["_acme-challenge.<도메인>"],
           "route53:ChangeResourceRecordSetsRecordTypes": ["TXT"] } } }
     ]
   }
   ```
2. 보안그룹 인바운드 TCP 8883(허용할 소비자 IP, 또는 0.0.0.0/0).

**EC2**
```bash
cd ~/saehan && grep -q '^MQTTS_BIND=' .env || echo 'MQTTS_BIND=0.0.0.0' >> .env   # 8883 을 외부에 바인드
grep -q '^DASHBOARD_BIND=' .env || echo 'DASHBOARD_BIND=0.0.0.0' >> .env              # (선택) 대시보드 HTTPS 18083 외부 바인드 — 보안그룹은 관리자 IP 만
docker compose up -d emqx                                 # 포트·인증서 마운트 반영
sudo tools/mqtt-tls.sh <도메인>                            # 발급(Let's Encrypt 약관 동의, 이메일 없이) → ./tls 설치 → EMQX 재시작
sudo tools/mqtt-tls.sh <도메인> --install-timer            # systemd 타이머: 하루 두 번 갱신 확인
docker compose logs emqx | grep -E "\[tls\]|ssl:default"  # "[tls] MQTT over TLS enabled on 8883", "Listener ssl:default on 0.0.0.0:8883 started"
```

**클라이언트** — 서버 인증서가 공인 CA(ISRG Root X1) 체인이라 CA 파일은 필요 없다. TLS 1.2/1.3 만 허용.
MQTTX: Host `mqtts://<도메인>`, Port 8883, SSL/TLS 켬(CA signed server), 사용자 `client`.

- `./tls`(인증서·개인키, emqx 사용자만 읽기)는 서버에서 만들어지며 `.gitignore`·`.dockerignore`·rsync 에서 제외한다.
- 8883 을 0.0.0.0/0 으로 열면 `client` 계정이 곧 REMOTE ON/STOP 권한이다 — 비밀번호를 소비자별로 나누거나 IP 를 제한할 것.
  EMQX 에는 접속률 제한(100/s)과 접속·끊김 반복 차단(1분에 15회 → 5분)을 걸어 두었다.
- 인증서가 없으면 8883 은 꺼진 채로 EMQX 가 정상 기동한다(로컬·현장 compose 그대로 사용 가능).
- 인증서가 있으면 **대시보드도 같은 인증서로 HTTPS**(`https://<도메인>:18083`)가 되고 HTTP 는 꺼진다. 외부에서 열려면 `DASHBOARD_BIND=0.0.0.0` +
  보안그룹 18083 을 관리자 IP 로만(대시보드 = 계정·ACL·클라이언트 강제 종료 권한). 인증서 갱신 때 함께 반영된다.
- 대시보드에서 admin 비밀번호를 바꾸면 EMQX 재시작(데이터 tmpfs) 때 컨테이너 환경변수 값으로 돌아간다 → 바꾼 뒤 서버에서
  `ssh -t … '~/saehan/tools/set-dashboard-password.sh'` 를 실행(입력은 화면에 안 보이고, 실행 중 대시보드로 로그인해 맞을 때만 `.env` 에 저장 →
  EMQX 컨테이너를 새 값으로 다시 만들고(몇 초 끊김) 다시 로그인해 확인).
- MQTT 계정(client·bridge) 비밀번호를 대시보드(Access Control → Authentication)에서 바꿨을 때도 같다 →
  `ssh -t … '~/saehan/tools/set-mqtt-password.sh client'`(브리지는 `bridge` — opcua-client 도 다시 만든다). 실제 MQTT 로그인이 될 때만 저장.
- `.env` 만 고치고 끝내면 안 된다: `docker restart`·서버 재부팅·인증서 갱신은 컨테이너가 **만들어질 때** 받은 값을 그대로 쓴다.
  `.env` 를 직접 고쳤다면 `docker compose up -d --no-deps emqx`(브리지 값이면 `emqx opcua-client`)로 다시 만들어야 반영된다.
  **MQTT 비밀번호에는 쉼표·큰따옴표·공백 금지** — EMQX 가 기동 때 사용자를 CSV 로 만드는데, 공백 하나면 *모든* 사용자가 안 만들어져
  브리지까지 접속이 끊긴다(실측). 진입점은 이런 값이면 기동을 거부하고, 저장 스크립트도 거부한다.

## 현장 배포

1. EC2(또는 같은 아키텍처의 빌드 서버)에서 이미지 빌드 → `docker save saehan-nodered:latest | gzip > saehan-nodered.tgz` → 현장 서버로 옮겨 `docker load`.
   현장 서버가 x86_64 면 `docker buildx build --platform linux/amd64 -f nodered/Dockerfile -t saehan-nodered:latest .`
2. `.env` 에 `NODE_RED_ADMIN_PASSWORD_HASH`(작은따옴표), `NODE_RED_CREDENTIAL_SECRET` — 해시 없으면 기동 거부.
3. `docker compose -f docker-compose.site.yml up -d` (기본 `SCOPE=A-new` 27대). 처음엔 `DEVICE_FILTER` 로 제조사별 1~2대만 켜서 Kepware 와 동시 접속이 문제없는지 확인.
4. MQTT(EMQX·opcua-client)는 아직 테스트 compose 에만 있다 — 현장 서버에 둘지(같은 서버/클라우드) 정해지면 `docker-compose.site.yml` 에 추가한다.
5. 호스트 방화벽으로 1880·4840 을 허용 IP 만. **`docker-compose.yml`(시뮬 포함)은 공장망 서버에서 띄우지 말 것** — 150.100.10.0/24 를 가상 네트워크로 만들어 실 PLC 주소를 가린다.

## 설정 (환경변수, Node-RED)

| 변수 | 기본 | |
|---|---|---|
| `SCOPE` / `DEVICE_FILTER` | 테스트: 전체 · 현장: `A-new` / — | 대상 설비(범위·태그 정규식) |
| `WRITE_POLICY` | registry | registry / all / none |
| `TARGET_MODE` / `SIM_HOST` | ip / — | port 모드는 `SIM_HOST`:simPort(시뮬 포트 모드용) |
| `POLL_MS` · `MODBUS_TIMEOUT_MS` · `MODBUS_RECONNECT_MS` · `MODBUS_QUEUE_DEPTH` | 1000 · 1000 · 2000 · 100 | contrib-modbus 노드 설정 |
| `MODBUS_WRITE_TIMEOUT_MS` · `STALE_FACTOR` | 5000 · 3 | 쓰기 결과 대기 · 품질 판정 |
| `FLOWS_GENERATE` | 1 | 0 이면 에디터 수정 플로우 유지 |
| `OPCUA_PORT` · `OPCUA_ALT_HOSTNAME` · `OPCUA_MIN_SAMPLING_MS` · `OPCUA_ROOT` · `OPCUA_PROCESS` | 4840 · — · 500 · SAEHAN · SCREW | |
| `NODE_RED_ADMIN_USER` · `NODE_RED_ADMIN_PASSWORD_HASH` · `NODE_RED_CREDENTIAL_SECRET` · `ALLOW_NO_AUTH` | admin · — · — · (테스트 compose 1) | |
| `UI_HOST` · `PORT` · `ALLOWED_ORIGINS` · `LOG_LEVEL` | 0.0.0.0 · 1880 · — · info | |

시뮬레이터 변수는 [modbus-sim/README.md](modbus-sim/README.md), opcua-client 변수는 [opcua-client/README.md](opcua-client/README.md).
EMQX·MQTT 는 `.env.example` 의 `MQTT_*`·`EMQX_*`·`CMD_*`.

## 검증 결과 (로컬 Docker, arm64, Node-RED 4.1.13 / Node 22 / contrib-modbus 5.60.2 / iiot-opcua 4.1.2)

- `modbus-sim` `npm test` 19/19 · `nodered` `npm test` 10/10(런타임·읽기/쓰기 구분·쓰기 정책·엄격한 값 검증·node-opcua 2.81 서버/클라이언트 왕복)
- Docker 스택 + `test/opcua-e2e.js` **22/22**: 124대 GOOD, 3,475 변수 일괄 읽기 92 ms, 구독,
  원격 제어 시퀀스(원격 가능 확인 → REMOTE ON → 운전·경과시간·RUN 램프 → REMOTE STOP → 경과시간 정지·STOP 램프),
  REMOTE ON/STOP 외 쓰기 거절(7종), 쓰기 정책(신규 설비·원격 RUN 없는 설비 차단), 배열 값 거부, 원격 불가 상태 REMOTE ON 거절, 장애 → Bad → 복구
- 장애: 무응답 PLC → `Timed out` 으로 3초 안에 BAD, 복구 후 3초 안에 GOOD, 연결 수 124 유지(누수 없음)
- `opcua-client` `npm test` 24/24 · Docker 스택(EMQX 5.8.0 + opcua-client) + `test/mqtt-e2e.js` **34/34**: 익명·틀린 비밀번호 거부, ACL(`#`·cmd 구독·`$SYS` 거부, 데이터 위조 차단, retain 명령 차단),
  124대 retain data/status, MQTT 로 원격 제어 시퀀스(REMOTE STOP 기준 → REMOTE ON 펄스 → 새 세션·운전·RUN 램프 → REMOTE STOP 펄스 → 경과시간 정지),
  펄스 되읽기 확인(verified), 브리지 거부(허용 목록 밖 키·잘못된 값·오래된 명령·모르는 설비·requestId/ts 누락), 중복 requestId, 서버 거부(H1 원격 RUN 없음·H44 맵 미적용 BadNotWritable, 원격 불가 BadInvalidState, 오프라인 BadNoCommunication), 장애 → BAD → 복구
- **EC2 t3.medium(Amazon Linux 2023, x86_64) 실측 2026-10-26**: 이미지 빌드 73초, 4개 컨테이너 healthy, `opcua-e2e.js` 22/22 · `mqtt-e2e.js` 34/34
  (node-opcua 2.186.17 · Node 22), Modbus 읽기 → MQTT 지연 p50 0.58초, 호스트 CPU 평균 17.5%(0.35 vCPU — t3.medium 기준치 20% 안), 메모리 0.9 GB, 디스크 3.5 GB
- **OPC UA 1초 Read 폴링 전환 후 EC2 실측 2026-10-26**: `npm test` 38/38 · `opcua-e2e.js` 22/22 · `mqtt-e2e.js` **38/38**(매 정초 발행, 124대 같은 ts, 정지 중에도 발행 추가).
  2,979 변수 Read 67~110ms(발행 기한 경계 + 0.8초), 초당 data 정확히 124건 — Node-RED 8초 일시정지 중에도(2.6초에 stalled·전 설비 UNCERTAIN, 그 사이 명령 BadNotConnected, 재개 0.6초 뒤 복귀)
  Node-RED 재시작 중에도(1초 안에 전 설비 BAD 로 계속 발행, 마지막 값 유지 — 빈 값 0건, 기동 끝나고 GOOD) 끊김·ts 역행 없음
- (구독 방식 때) 복구: Node-RED 재시작/25초 중지 → 1~2초 안에 전 설비 BAD, 재기동 후 3~5초에 자동 복구 · Node-RED 20초 일시정지 → 11초에 UNCERTAIN·쓰기 거절, 재개 1초 안에 복구 ·
  EMQX 재시작 → 4초 재연결·retain 재발행 · 브리지 kill → LWT offline 1초 · 펄스 도중 정상 종료 → 되돌리기·확인까지 마친 뒤 종료 · 정상 재시작에 거짓 BAD 없음
- 이전(직접 구현 폴러) 단계 실측: 3,227 변수 8분 전체 구독 + 장애 주입 24회 무손실, 재배포·재시작 2~4초 복구

## 확인 필요 (현장)

1. **D → Modbus 주소** — `HR 3000 = D3000`(0-based, 1-based 표기 403001) 가정. CIMON/LS/M2I 각 Modbus 슬레이브 매핑(특히 LS XGT 기본 %MW)과 기존 Kepware 태그 주소로 확인, 다르면 설비별 `addressOffset`.
2. **포머 B라인 현재수량** — 시트 `D3065`(2WORD)가 완료신호 `D3065.0` 과 겹쳐 **D3062 로 가정**(`profiles.json` CAN_B_CUR_QTY). 현재 원격제어 샘플이 도는 포머는 H77 뿐이고 H74·H75·H80 은 공통적용 예정(AI MAP 범례).
3. **경고 4종(D3015.0/3016.0/3025.0/3026.0)** — 시트 타입 행은 1WORD 인데 주소는 비트 표기 → bit0 으로 처리.
4. **R59·H73 의 REMOTE ON DELAY(경과시간)** — AI MAP 에 D3050 칸이 비어 있음(맵은 D3050 가정).
5. **REMOTE STOP 이 비상정지 회로인 13대**(H21~H26, H32~H36, H40, H41) — 원격 STOP 의 안전 영향 확인. OPC UA 설명에 ⚠ 표기.
6. **원격 시퀀스 세부** — 읽기/쓰기 구분은 확인됨. 남은 가정: REMOTE ON/STOP 이 펄스(상승엣지)인지 레벨인지, 지령 비트를 누가 0 으로 되돌리는지
   (상위 vs PLC 자동 리셋 — 시뮬 `CMD_AUTO_RESET`. MQTT 는 `pulseMs` 로 상위가 되돌림), 펄스 최소 폭(PLC 스캔·Modbus 폴링 고려, 지금 시험은 500ms),
   REMOTE STOP 이 원격 종료와 함께 설비를 정지시키는지, 채움완료 정지 후 재시작 방식, H80 원격 RUN('PLC)' 표기).
7. **2WORD 워드 순서**(LH 가정) · **현재전류 단위/배율**(OPC UA 는 원시값).
8. **PLC 동시 접속 수** — Kepware 와 Node-RED 가 같은 PLC 에 붙을 때 각 PLC 의 Modbus TCP 세션 허용 수.
9. **B 53대 상태 주소**, **신규 27대 메모리 테이블 적용 범위**(4자 미팅 안건) — 확정되면 `profiles.json`·`devices.json` 갱신.

## 운영 전 할 일 (보안)

- iiot-opcua 4.1.2 는 보안 정책 None 이 고정이고 사용자 목록이 비면 아무 계정이나 통과하며, node-opcua 2.81·vm2 에 보안 권고가 있다.
  → 4840 은 루프백/터널 또는 방화벽 허용 IP 로만. 정식 운영은 `lib/opcua-space.js` 를 최신 node-opcua(≥2.170) 단독 서버에 올려 SignAndEncrypt + 사용자 인증으로 교체 권장.
- 에디터 접근 = PLC 쓰기 권한. 관리자 해시 필수(현장은 미설정 시 기동 거부), exec 노드 제외, 교차 출처 요청 차단을 이미 적용.
- MQTT `client` 계정 = REMOTE ON/STOP 쓰기 권한. 비밀번호를 소비자별로 나누려면 `emqx/acl.conf.tmpl`·`docker-entrypoint.sh` 에 사용자를 추가.
  1883 은 평문 — 서버 안·터널 전용, 외부는 TLS 8883. EMQX 대시보드(18083)는 기본 로컬 전용, 외부 공개 시 HTTPS + 관리자 IP 제한.
- Node-RED 는 `env_file: .env` 로 `.env` 전체(MQTT 비밀번호 포함)를 환경변수로 받는다 — 에디터 관리자만 접근하도록 유지.

## 개발

```bash
cd modbus-sim && npm install && npm test
cd nodered && npm test                       # OPC UA 테스트는 NODE_OPCUA=<node-opcua 경로> 필요(없으면 skip)
cd opcua-client && npm install && npm test
node nodered/tools/build-flows.js            # flows.json 재생성(이미지 기본값용 — 컨테이너는 시작 시 다시 생성)
python3 tools/build_registry.py [--check]    # v4 목록·AI MAP·설비등록 → devices.json
```
