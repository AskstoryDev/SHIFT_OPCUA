# 새한 SCREW공정 PLC — Modbus TCP 124대 → Node-RED(node-red-contrib-modbus) → OPC UA Server → MQTT(EMQX)

PLC 데이터를 MQTT 로 내보내는 구조의 테스트용 샘플 아키텍처다.
PLC 를 Modbus TCP 로 수집해 OPC UA Server 로 내보내는 **Node-RED**,
OPC UA 를 1초마다 읽어(Read 폴링) **MQTT 로 발행하고 MQTT 명령을 OPC UA 쓰기로 전달하는 opcua-client**(EMQX 브로커),
그리고 이것을 EC2 에서 검증하기 위한 **PLC 124대 시뮬레이터**로 구성된다.
PLC 주소 맵은 AI CONTROL MEMORY TABLE V3.0 을 따른다.

```
 ┌─ modbus-sim (컨테이너 1개) ────────────┐      ┌─ nodered (컨테이너 1개) ──────────────────────────────────────────────────┐
 │ R1  150.100.20.1:502   (A-existing)    │◀FC03─│ 설비마다 modbus-client + Modbus-Read 2개 + Modbus-Flex-Write (생성)       │──▶ OPC UA :4840
 │ H44 150.100.20.114:502 (A-new)         │─resp▶│  [수집] 블록 2개 → 설비 상태 / 품질   [쓰기 분배] → 해당 설비 Flex-Write  │    (opcua-client)
 │ … 124대, IP 별칭·독립 D 메모리         │◀FC06/16─ OPC UA·HTTP 설정값 쓰기(정책: 맵 적용 71대만)                           │──▶ HTTP /saehan/*
 └────────────────────────────────────────┘      └───────────────────────────────────────────────────────────────────────────┘
          설비 목록 config/devices.json · 맵 config/profiles.json (양쪽 공용, 플로우도 여기서 생성)

 OPC UA :4840 ◀─1초 Read(3,103 항목)·쓰기─ opcua-client ─MQTT─▶ EMQX :1883 ◀─MQTT─ AI·MES (client 계정)
                                       │                    saehan/screw/<TAG>/data · status (retain)
                                       │ /healthz :8081     saehan/screw/<TAG>/cmd → cmd/result
```

## 무엇이 들어 있나

| 경로 | 내용 |
|---|---|
| `config/devices.json` | **설비 레지스트리 124대** — 설비별 IP·범위(scope)·맵 적용 여부·쓰기 허용·RUN/STOP 인터페이스·프로파일 |
| `config/profiles.json` | AI CONTROL MEMORY TABLE V3.0 필드(D주소·비트·타입·R/RW·배율·단위)와 프로파일 3종(읽기 블록 포함) |
| `config/map.js` | 레지스트리·프로파일 로더/검증, 설비 선택(SCOPE·필터), 쓰기 정책, 블록 디코드, 실제값 변환, 엄격한 쓰기 인코드 |
| `modbus-sim/` | PLC 124대 Modbus TCP 서버(slave) — 운전 모델(전류/RPM·깡통·양품수량·DMP ERR·경고), 패널 신호·장애 주입 HTTP |
| `nodered/` | Node-RED 이미지: `tools/build-flows.js`(레지스트리 → contrib-modbus 플로우), `lib/runtime.js`(블록 병합·설비 상태·쓰기 분배), `lib/opcua-space.js`(OPC UA 주소공간) |
| `opcua-client/` | **OPC UA ↔ MQTT 브리지** — Node-RED OPC UA 1초 폴링 → MQTT 발행, MQTT 명령 → OPC UA 쓰기 → 결과 발행 ([README](opcua-client/README.md)) |
| `emqx/` | EMQX 5.8 설정 — 익명 금지(내장 DB 사용자 2개: bridge·client), 파일 ACL, TCP 1883 |
| `test/opcua-e2e.js` · `test/mqtt-e2e.js` | 종단 간 테스트 — OPC UA 클라이언트 · MQTT 소비자 |
| `test/load/` | 부하·장애 테스트 — `run.sh`(60분 부하 → 장애 5종) · `report.js`(결과 요약) |
| `docker-compose.yml` | 테스트 스택(EC2): 시뮬레이터 + Node-RED + EMQX + opcua-client |

### 설비 범위

| scope | 대수 | AI 메모리 테이블 | 쓰기(기본 정책) | 비고 |
|---|---|---|---|---|
| `A-existing` | 44 | **적용** | 설정값 | 원격 RUN 없음 13대(H1·H59·H64·H65·H70·H73~H79·H81), REMOTE STOP 이 비상정지 회로에 연결된 13대(H21~H26·H32~H36·H40·H41) |
| `A-new` | 27 | **적용** | 설정값 | 원격 RUN 없음 13대(H44~H50·H54~H58·H69), REMOTE STOP 이 비상정지 회로에 연결된 7대(H44~H50) |
| `B` | 53 | 미적용 | **차단**(읽기 전용) | 시뮬레이션용 자리표시 맵(`standard`) |

- 맵 적용 71대(A-existing + A-new)는 AI 가 설정값을 쓸 수 있고, B 53대는 읽기만 한다.
- 원격 RUN 유무와 비상정지 회로(`remoteRun`·`remoteStop`·`eStopWired`)는 설비 쪽 RUN/STOP 인터페이스 정보다.
  OPC UA 설비 폴더 설명에 표시되고(비상정지는 ⚠), 쓰기 권한과는 상관없다.
- 설비 IP 는 150.100.20.x 대역을 쓴다. 마지막 자리는 AI CONTROL MEMORY TABLE 의 150.100.10.x 와 같다.

프로파일: `standard` 115 · `no-dmp` 5(R61, R63~R66: DMP ERR 없음) · `former` 4(H74·H75·H77·H80 포머: 깡통 A·B, DMP ERR 없음).

## 주소 규칙과 읽기 블록

- 맵의 D 번호는 Holding Register 4xxxx 번지에서 앞의 4 를 뗀 값이다. D3000 = 43000번지, D10 = 40010번지.
- 시작어드레스 0 기준이라 Modbus 요청 주소도 D 번호 그대로다(D3000 → HR 3000). 읽기 FC03, 쓰기 FC06(1WORD)·FC16(2WORD).
- 2WORD 는 하위 워드가 낮은 주소다(D3030 하위, D3031 상위).
- Modbus 국번(Unit ID)은 CIMON 0, LS·M2I 1 이다(`devices.json` 의 `unitId`).
- 설비마다 아래 두 구간을 같은 주기(`POLL_MS`, 1초)로 각각 요청하고, 응답을 한 스냅샷으로 합친다.
  FC03 한 번은 연속 125워드까지라 약 3,000워드 떨어진 두 구간을 한 요청으로 묶을 수 없다. 연결은 설비당 TCP 하나 그대로다.

| 블록 | 번지 | Modbus 읽기 | 내용 |
|---|---|---|---|
| 0 | 40000~40011 | HR 0 × 12워드 | 양품수량 40010~40011(2WORD). 40000~40009 는 읽기만 하고 내보내지 않는다 |
| 1 | 43000~43050 (포머 43000~43065) | HR 3000 × 51워드 (포머 66워드) | 나머지 맵 필드 전부 |

품질은 두 블록 중 나쁜 쪽을 따른다(한 블록만 실패해도 BAD). SourceTimestamp 는 두 블록의 마지막 읽기 성공 시각 중 오래된 쪽이다.

## 읽기/쓰기 구분

| 필드 | 키 | D 주소 | 쓰는 쪽 |
|---|---|---|---|
| MAX/MIN 전류 | `CURRENT_MAX` · `CURRENT_MIN` | D3011 · D3012 | **AI → 쓰기** |
| MAX/MIN RPM | `RPM_MAX` · `RPM_MIN` | D3021 · D3022 | **AI → 쓰기** |
| 깡통설정수량 | `CAN_SET_QTY` (포머 `CAN_A_SET_QTY` · `CAN_B_SET_QTY`) | D3032 (포머 B D3062), 2WORD | **AI → 쓰기** |
| DELAY TIME | `DELAY_TIME` | D3050 (ms) | **AI → 쓰기** |
| REMOTE CONTROL ON · REMOTE ON · REMOTE STOP | `REMOTE_CONTROL_ON` · `REMOTE_ON` · `REMOTE_STOP` | D3000.0 · D3001.0 · D3002.0 | PLC → 읽기 |
| 현재전류 · 현재RPM | `CURRENT` · `RPM` | D3010 · D3020 | PLC → 읽기 |
| MAX/MIN 전류경고 · MAX/MIN RPM경고 | `CURRENT_MAX_WARN` · `CURRENT_MIN_WARN` · `RPM_MAX_WARN` · `RPM_MIN_WARN` | D3015.0 · D3016.0 · D3025.0 · D3026.0 | PLC → 읽기 |
| 깡통현재수량 · 깡통채움완료신호 | `CAN_CUR_QTY` · `CAN_FILL_DONE` (포머 `CAN_A_*` · `CAN_B_*`) | D3030(2WORD) · D3035.0 (포머 B D3060 · D3065.0) | PLC → 읽기 |
| DMP ERR · LOCAL RUN LAMP · LOCAL STOP LAMP | `DMP_ERR` · `LOCAL_RUN_LAMP` · `LOCAL_STOP_LAMP` | D3040.0 · D3041.0 · D3042.0 | PLC → 읽기 |
| 양품수량 | `GOOD_QTY` | D10 (40010, 2WORD) | PLC → 읽기 |

**AI 가 쓰는 것은 설정값 6종**(MAX/MIN 전류, MAX/MIN RPM, 깡통설정수량, DELAY TIME. 포머는 깡통설정수량이 A·B 로 나뉘어 7개)이고,
REMOTE ON/STOP 을 포함한 나머지는 PLC 가 쓰고 AI 는 읽기만 한다.

REMOTE CONTROL ON·REMOTE ON·REMOTE STOP 은 PLC(HMI) 쪽 신호다. REMOTE CONTROL ON 은 원격 제어 가능 상태를 나타낸다.
REMOTE ON(리모트 컨트롤 시작)이 켜지면 PLC 가 설비RUN인터페이스로 설비를 돌리고, REMOTE STOP(종료)이 켜지면 설비STOP인터페이스로 세운다.
설비RUN/STOP 인터페이스에는 Modbus 주소가 없다. 시뮬레이터에서는 `POST /panel?tag=R1&cmd=on|stop` 으로 이 신호를 넣는다([modbus-sim/README.md](modbus-sim/README.md)).

### 값과 단위

- 전류 3종(`CURRENT`·`CURRENT_MAX`·`CURRENT_MIN`)은 PLC 값 × 0.01 = A, 소수 2자리다(PLC 610 = 6.10A).
  OPC UA·HTTP·MQTT 는 이 실제값을 내고(OPC UA Double), 쓰기도 A 로 받는다(61.2 → PLC 6120). 소수 3자리부터는 거부한다.
- 나머지는 PLC 값 그대로인 정수다: RPM(rpm), 깡통수량·양품수량(개), DELAY TIME(ms). BIT 는 true/false(HTTP 는 0/1).
- 배율·단위는 `config/profiles.json` 의 `scale`·`unit` 에 있다.

### 쓸 수 있는 설비

기본 `WRITE_POLICY=registry` 에서:

| 대수 | 조건 | 쓰기 가능 |
|---|---|---|
| 67 | `A-existing` 40(포머 제외) · `A-new` 27 | CURRENT_MAX, CURRENT_MIN, RPM_MAX, RPM_MIN, CAN_SET_QTY, DELAY_TIME |
| 4 | `A-existing` 포머(H74·H75·H77·H80) | CURRENT_MAX, CURRENT_MIN, RPM_MAX, RPM_MIN, CAN_A_SET_QTY, CAN_B_SET_QTY, DELAY_TIME |
| 53 | `B` | 없음(전부 읽기) |

쓰기 가능한 OPC UA 변수는 모두 430개(67×6 + 4×7)다. 원격 RUN 이 없는 설비도 설정값은 쓸 수 있다.

## Modbus 구현 — node-red-contrib-modbus (생성형 플로우)

컨테이너가 시작할 때 `nodered/tools/build-flows.js` 가 `devices.json` 으로 플로우를 만든다(`FLOWS_GENERATE=1`, 기본).

- 탭 **SAEHAN Modbus TCP (124대 · 생성)** — 설비마다
  - `modbus-client` (TCP, 설비 IP:502, timeout `MODBUS_TIMEOUT_MS`, 재연결 `MODBUS_RECONNECT_MS`)
  - `Modbus-Read` 2개 (FC03 HoldingRegister, 블록마다 하나: HR 0 × 12워드 · HR 3000 × 51워드(포머 66워드), 둘 다 주기 `POLL_MS`,
    topic `<설비>|0`·`<설비>|1`, 실패 시 빈 메시지+`msg.error`)
  - `Modbus-Flex-Write` (FC06/FC16, topic `w:<요청ID>` 로 결과 매칭)
  - 공용: **수집 → 설비 상태**(모든 Read 출력, 설비별로 블록을 합침), **쓰기 분배 (124 출력)**(출력 i = 설비 i 의 Flex-Write), **쓰기 결과**, 오류 catch
- 탭 **SAEHAN OPC UA · API** — iiot-opcua Flex Server, HTTP `/saehan/*`
- 124대면 노드 516개(modbus-client 124 · Modbus-Read 248 · Modbus-Flex-Write 124 · 공용 20)이고, Modbus 읽기는 초당 248회다.
- 설비 추가·IP 변경 = `devices.json` 수정 후 재시작. 에디터에서 고친 플로우를 유지하려면 `FLOWS_GENERATE=0`.
- `SCOPE` / `DEVICE_FILTER` 로 생성 대상을 줄일 수 있다.

## OPC UA

| 항목 | 값 |
|---|---|
| 엔드포인트 | `opc.tcp://<host>:4840` (보안 None·익명 — iiot-opcua 4.1.2 의 한계, 아래 '운영 전 할 일') |
| 구조 | `Objects/SAEHAN/SCREW/<설비태그>/<필드>` + `<설비>/_Online·_Quality·_LastUpdate·_Error·_IP·_Name·_Scope·_MapStatus`, `SCREW/_Summary/Devices·Good·Uncertain·Bad` |
| NodeId | `ns=1;s=SAEHAN.SCREW.<TAG>.<FIELD>` 예) `ns=1;s=SAEHAN.SCREW.R1.CURRENT_MAX`, `ns=1;s=SAEHAN.SCREW.H74.CAN_B_CUR_QTY` |
| 타입 | 전류 3종 → Double(A 실제값), BIT → Boolean, 1WORD → UInt16, 2WORD → UInt32 |
| 품질 | 정상 Good · 3주기 넘게 새 값 없음 UncertainLastUsableValue · 통신 실패 또는 12주기 무소식 BadCommunicationError(마지막 값 유지) · 첫 읽기 전 BadWaitingForInitialData. 블록 하나라도 실패하거나 오래되면 그 상태. SourceTimestamp = 두 블록의 마지막 읽기 성공 시각 중 오래된 쪽 |
| 쓰기 | 설정값(RW) 중 쓰기 정책이 허용한 노드만 CurrentWrite(그 외 전부 BadNotWritable — REMOTE ON/STOP 포함). 값은 실제값이고 Variant 타입은 노드 DataType 과 같아야 한다(CURRENT_MAX·CURRENT_MIN Double, RPM_MAX·RPM_MIN·DELAY_TIME UInt16, 깡통설정수량 UInt32). Flex-Write 완료 후 결과 반환 — 오프라인 BadNoCommunication, 음수·범위 밖·소수 자릿수 초과 BadOutOfRange, 다른 DataType·배열 값 BadTypeMismatch, 시간 초과 BadTimeout |
| 변수 수 | 124대 3,603개 = 필드 2,607 + 설비 상태 992(124 × 8) + `_Summary` 4. Node-RED 로그에는 `_Summary` 를 뺀 3,599 가 찍힌다 |

쓰기 정책 `WRITE_POLICY`: `registry`(기본 — `writable=true` 설비(맵 적용 71대)의 설정값만) · `all`(시험용 — 124대 설정값 전부, 748 변수) · `none`(쓰기 없음).
REMOTE ON/STOP 같은 R 필드는 어느 정책에서도 읽기 전용이다.
값 검사는 OPC UA·HTTP 가 같다: 전류는 소수 2자리까지, 나머지는 정수만 받고 음수·범위 초과는 거부한다(HTTP 는 10진 문자열도 받는다).
1WORD 는 FC06, 2WORD 는 FC16(하위 워드 먼저)으로 쓴다.

## HTTP (Node-RED, 1880)

- `GET /saehan/status` — 요약 + 설비별 품질/상태/마지막 오류
- `GET /saehan/devices/R1` — 설비 1대 상세(현재값은 실제값, BIT 는 0/1. 블록별 마지막 읽기 시각·오류 포함)
- `POST /saehan/write` (Content-Type: application/json) `{"tag":"R1","key":"CURRENT_MAX","value":61.2}` — 값은 실제값(61.2A → PLC 6120), Modbus 쓰기 완료 후 응답.
  200 / 400(값·필드·읽기 전용) / 403(쓰기 정책) / 404(설비) / 429 / 503(오프라인) / 504(시간 초과). 교차 출처 브라우저 요청은 403.

## MQTT (EMQX + opcua-client)

| 토픽 (`MQTT_TOPIC_PREFIX`=saehan/screw) | 방향 | |
|---|---|---|
| `saehan/screw/<TAG>/data` | 브리지 → 소비자 (retain) | 설비 스냅숏 `{tag,name,scope,ts,sourceTs,quality,values{…}}` — `values` 는 실제값(전류 A 소수, 나머지 정수, BIT true/false). **1초마다**(OPC UA 1초 폴링 직후, 값이 그대로여도, `ts` = 매 정초, PLC 읽기 시각 = `sourceTs`). `MQTT_DATA_ON_CHANGE=true` 면 바뀐 설비만 |
| `saehan/screw/<TAG>/status` | 브리지 → 소비자 (retain) | `{online,quality,lastUpdate,error}` — 상태가 바뀔 때 |
| `saehan/screw/<TAG>/cmd` | 소비자 → 브리지 (QoS 1, retain 금지) | `{"key":"CURRENT_MAX","value":61.2,"requestId":"…","ts":"…"}` — requestId·ts 필수, value 는 실제값 |
| `saehan/screw/<TAG>/cmd/result` | 브리지 → 소비자 | `{requestId,tag,key,ok,status,…}` — status 는 OPC UA StatusCode(Good, BadNotWritable, BadOutOfRange, BadTypeMismatch …) |
| `saehan/bridge/status` | 브리지 → 소비자 (retain, LWT) | `{online,opcua,devices,monitored,pollMs}` — **offline 이면 retain 된 data/status 는 갱신되지 않는 값** |

- MQTT 로 쓸 수 있는 키는 `CMD_ALLOWED_KEYS`(기본: CURRENT_MAX, CURRENT_MIN, RPM_MAX, RPM_MIN, CAN_SET_QTY, CAN_A_SET_QTY, CAN_B_SET_QTY, DELAY_TIME)뿐이다.
  프로파일에서 RW 인 필드만 넣을 수 있고(기동 시 검사), REMOTE_ON 같은 읽기 전용 키는 `BadNotWritable`. 설비별 허용(맵 적용 여부)은 OPC UA 서버가 판단해 결과로 돌려준다.
- 값은 브리지가 먼저 거른다: 소수 자릿수 초과·음수·범위 초과는 `BadOutOfRange`, 정수 키에 소수나 숫자가 아닌 값은 `BadTypeMismatch`(쓰지 않음). 판정 규칙은 Node-RED 와 같다.
- 브리지는 쓰기 전에 노드 DataType 을 읽어(연결마다 노드별 한 번) 그 타입으로 쓴다. 프로파일에서 나온 타입과 다르면 `BadTypeMismatch` 로 거부한다.
- 설정값은 쓴 값이 그대로 남는다(레벨 쓰기). 반영 여부는 다음 주기 data 로 확인한다.
- `pulseMs`(true → 대기 → false)는 BIT 키 전용이다. V3.0 맵에는 AI 가 쓰는 BIT 가 없어 지금은 쓰이지 않고, 설정값 키에 주면 `BadInvalidArgument`.
- 오래된 명령(`ts` 10초 초과 — 대기열에서 기다린 시간 포함)·retain 명령·중복 requestId 는 실행하지 않는다. 같은 설비 명령은 순서대로 하나씩.
- 종료 시 실행 중인 명령은 끝까지 마무리하고, OPC UA 읽기가 3초 동안 성공하지 못하면 설비를 UNCERTAIN 으로 내리고 쓰기를 거절한다.
- 계정: `bridge`(opcua-client 전용) · `client`(AI·MES: data/status/result 구독, cmd 발행만). 익명·`#`·`$SYS` 구독·데이터 위조 발행은 거부.
- 지연(EC2 실측 2026-11-30, 1초 폴링, V3.0 맵, 60분): Modbus 읽기 → MQTT 수신 p50 0.47초 · p95 0.95초 · 최대 3.5초(Node-RED 읽기 주기와 매 정초가 어긋나 생기는 0~1초 대기 포함. 최대 3.5초는 EC2 CPU steal 이 오른 순간), 매 정초 → 수신 p50 약 0.11초. 자세한 내용·설정은 [opcua-client/README.md](opcua-client/README.md).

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
docker compose logs -f nodered        # "[flows] … 124 devices", "SAEHAN address space: 124 devices, 3599 variables"
docker compose logs -f opcua-client   # "[opcua] … polling 3103 variables every 1000ms", "[mqtt] connected" (서버에 있는 변수 수 = /healthz monitored)
curl -s localhost:1880/saehan/status | head -c 300
curl -s localhost:18081/healthz       # {"ok":true,…,"good":124,…}
# 기능 확인은 아래 '종단 간 테스트'
```

- 터널을 연 PC 에서 에디터 http://localhost:1880, OPC UA 클라이언트(UaExpert 등) `opc.tcp://localhost:4840`,
  MQTT 클라이언트(MQTTX 등) `mqtt://localhost:1883`(client 계정), EMQX 대시보드 http://localhost:18083 (admin / `EMQX_DASHBOARD_PASSWORD`).
  외부 소비자가 터널 없이 붙어야 하면 평문 1883 을 열지 말고 아래 'MQTT 외부 접속 (TLS 8883)' 으로.
  인증서/엔드포인트 호스트명은 `.env` 의 `OPCUA_ALT_HOSTNAME`(예: `localhost` 또는 EC2 프라이빗 DNS)을 첫 기동 전에 맞춘다(바뀌면 인증서 자동 재생성).
- Amazon Linux 2023 은 `dnf install docker` 에 compose·buildx 플러그인이 없어 GitHub 릴리스에서 `/usr/local/lib/docker/cli-plugins/` 로 직접 설치해야 한다
  (`docker-compose-linux-x86_64` → `docker-compose`, `buildx-<버전>.linux-amd64` → `docker-buildx`, chmod 755). 사용자는 `ec2-user`.
- 루트 디스크 8 GB 기본값이면 빌드 후 약 3.5 GB 사용 — 여유를 위해 20 GB 이상 권장.
- 인스턴스 역할은 최소(SSM 정도)만, IMDSv2 hop limit 1 권장(브리지 컨테이너의 인스턴스 자격증명 접근 차단).
- 자원(EC2 t3.medium 실측 2026-11-30, V3.0 맵, 124대·1초 폴링, 60분): CPU 는 vCPU 1개 대비 평균 / 최대, 메모리는 60분 뒤 값: Node-RED 26.5% / 35.9% · 245 MiB, opcua-client 4.8% / 9.1% · 76 MiB, EMQX 8.4% / 35.4% · 232 MiB, 시뮬레이터 4.8% / 6.4% · 26 MiB.
  네 컨테이너를 합하면 서버 전체(2 vCPU)의 평균 22% · 최대 41%이고, 가용 메모리는 약 2.5 GiB 남았다. 측정 도구를 포함한 호스트 평균 23.5% 는 t3 기준 성능(vCPU 당 20%)을 조금 넘는다.
  V3.0 맵에서는 설비당 Modbus 읽기가 2개라, 읽기가 1개였던 V2.0 맵 측정(11-10)보다 Node-RED CPU 가 18.3% → 26.5% 로 늘었다.
- 시뮬레이터는 150.100.20.250, Node-RED 는 150.100.20.251 이다(PLC망). `docker-compose.yml` 은 150.100.20.0/24 를 Docker 네트워크로 만든다 — 이 대역으로 라우팅되는 호스트에서 띄우면 그 대역의 실제 주소가 가려진다.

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
- 8883 을 0.0.0.0/0 으로 열면 `client` 계정이 곧 설정값(MAX/MIN 전류·RPM, 깡통설정수량, DELAY TIME) 쓰기 권한이다 — 비밀번호를 소비자별로 나누거나 IP 를 제한할 것.
  EMQX 에는 접속률 제한(100/s)과 접속·끊김 반복 차단(1분에 15회 → 5분)을 걸어 두었다.
- 인증서가 없으면 8883 은 꺼진 채로 EMQX 가 정상 기동한다.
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

## 설정 (환경변수, Node-RED)

| 변수 | 기본 | |
|---|---|---|
| `SCOPE` / `DEVICE_FILTER` | 전체(124대) / — | 대상 설비(범위·태그 정규식). 예: `SCOPE=A`(71대), `A-new`(27), `B`(53) |
| `WRITE_POLICY` | registry | registry(맵 적용 71대의 설정값만) / all / none |
| `TARGET_MODE` / `SIM_HOST` | ip / — | port 모드는 `SIM_HOST`:simPort(시뮬 포트 모드용) |
| `POLL_MS` · `MODBUS_TIMEOUT_MS` · `MODBUS_RECONNECT_MS` · `MODBUS_QUEUE_DEPTH` | 1000 · 1000 · 2000 · 100 | contrib-modbus 노드 설정(`POLL_MS` 는 두 블록 공통) |
| `MODBUS_WRITE_TIMEOUT_MS` · `MODBUS_MAX_PENDING_WRITES` · `STALE_FACTOR` | 5000 · 20 · 3 | 쓰기 결과 대기 · 설비당 대기 쓰기 · 품질 판정 |
| `WORD_ORDER` | LH | 2WORD 워드 순서(LH = 하위 워드가 낮은 주소) |
| `FLOWS_GENERATE` | 1 | 0 이면 에디터 수정 플로우 유지 |
| `OPCUA_PORT` · `OPCUA_ALT_HOSTNAME` · `OPCUA_MIN_SAMPLING_MS` · `OPCUA_ROOT` · `OPCUA_PROCESS` | 4840 · — · 500 · SAEHAN · SCREW | |
| `NODE_RED_ADMIN_USER` · `NODE_RED_ADMIN_PASSWORD_HASH` · `NODE_RED_CREDENTIAL_SECRET` · `ALLOW_NO_AUTH` | admin · — · — · (테스트 compose 1) | |
| `UI_HOST` · `PORT` · `ALLOWED_ORIGINS` · `LOG_LEVEL` | 0.0.0.0 · 1880 · — · info | |

시뮬레이터 변수는 [modbus-sim/README.md](modbus-sim/README.md), opcua-client 변수는 [opcua-client/README.md](opcua-client/README.md).
EMQX·MQTT 는 `.env.example` 의 `MQTT_*`·`EMQX_*`·`CMD_*`. 브리지 `CMD_ALLOWED_KEYS` 기본값은 설정값 8종
`CURRENT_MAX,CURRENT_MIN,RPM_MAX,RPM_MIN,CAN_SET_QTY,CAN_A_SET_QTY,CAN_B_SET_QTY,DELAY_TIME` 이다(compose·`.env.example` 도 같다).

## 개발

```bash
node nodered/tools/build-flows.js            # flows.json 재생성(이미지 기본값용 — 컨테이너는 시작 시 다시 생성)
```

## 테스트

### 단위 테스트

저장소 루트에서 위에서부터 차례로 실행한다(nodered 테스트가 modbus-sim 의 `node_modules` 를 쓴다). 내 PC 에서도 돈다(Node 22.13 이상).

```bash
(cd modbus-sim && npm install && npm test)     # 32개 — 운전 모델·설정값 유지·양품수량·패널 신호·Modbus 서버(두 블록)
(cd nodered && npm test)                       # 12개 — 블록 병합·품질·실제값 쓰기·쓰기 정책·OPC UA 왕복(NODE_OPCUA=<node-opcua 경로> 가 없으면 이 1개는 건너뜀)
(cd opcua-client && npm install && npm test)   # 54개 — 명령 해석(실제값·소수 자릿수·범위)·폴러·상태·브리지(DataType 확인 뒤 쓰기, 명령 구독 거부 → 재연결 포함)
```

### 종단 간 테스트

4개 컨테이너가 healthy 인 서버의 `~/saehan` 에서 실행한다.
`opcua-e2e.js`·`mqtt-e2e.js` 는 nodered 컨테이너 안에서 돌린다 — 스크립트와 node-opcua·mqtt 가 이미지에 들어 있고, PLC망·앱망에 모두 붙어 있다.

```bash
docker exec saehan-modbus-sim node test/selftest.js    # 시뮬레이터 124대 각 IP:502 두 블록 읽기
docker compose exec nodered sh -c 'cd /usr/src/node-red/saehan/test && OPCUA_URL=opc.tcp://127.0.0.1:4840 SIM_URL=http://150.100.20.250:8080 node opcua-e2e.js'   # 31항목
docker compose exec nodered sh -c 'cd /usr/src/node-red/saehan/test && MQTT_URL=mqtt://emqx:1883 SIM_URL=http://150.100.20.250:8080 node mqtt-e2e.js'         # 44항목
```

- `opcua-e2e.js`: OPC UA 읽기(필드별 타입·전류 소수 2자리·GOOD_QTY)·구독, 설정값 쓰기·되읽기(CURRENT_MAX 61.2 → PLC 6120, RPM_MAX, CAN_SET_QTY 70000, DELAY_TIME),
  읽기 전용 거절(REMOTE ON/STOP 포함)·잘못된 값 거절(소수 자릿수·범위·타입·배열), 쓰기 정책(B 거절, A-new H44 허용),
  시뮬 패널로 준 원격 운전(REMOTE ON → 운전·RUN 램프·GOOD_QTY 증가·전류 경고 → REMOTE STOP → 정지), 장애 → BAD → 복구.
- `mqtt-e2e.js`: 인증·ACL, retain data/status(실제값), 설정값 명령, 명령 거부(브리지: 허용 목록 밖 키·잘못된 값·설정값에 pulseMs·오래된 명령·모르는 설비·requestId/ts 누락),
  중복 requestId, 쓰기 정책(B 는 OPC UA 서버가 거절, A-new H44 허용), data 로 본 원격 운전(REMOTE ON/STOP·GOOD_QTY 증가), 장애 → BAD → 복구.
  `client` 계정 비밀번호는 nodered 컨테이너가 `.env` 에서 받은 `MQTT_CLIENT_PASSWORD` 를 쓴다.
- 둘 다 `SIM_URL`(시뮬레이터 HTTP)로 R1 을 패널 신호로 돌렸다 세우고, R3 을 원격 불가로, R2 를 장애 상태로 만들었다가 되돌린다.
  바꾼 설정값은 끝에서 원래 값으로 돌려 놓는다(opcua-e2e 는 도중에 실패해도). `SIM_URL` 을 비우면 시뮬레이터 연동 항목은 건너뛴다(opcua-e2e 는 17항목).
  테스트가 도중에 실패하면 그 상태가 남을 수 있다 — `curl -X POST 'localhost:18080/fault?tag=R2&mode=ok'`, `curl -X POST 'localhost:18080/panel?tag=R3&remote=1'` 로 되돌린다.

### 부하·장애 테스트

`docker-compose.yml` 스택이 떠 있는 리눅스 서버(EC2)의 `~/saehan` 에서 실행한다. GNU `date`·`free`·`/proc` 를 쓰므로 리눅스 전용이다(컨테이너 자원 수치는 cgroup v2 필요).

```bash
nohup test/load/run.sh >/dev/null 2>&1 &              # 정상 부하 60분 → 장애 5종(약 10분) → 마무리 2분(합계 약 72분). SSH 가 끊겨도 계속 돈다
BASELINE_S=60 FAULTS=0 TAIL_S=10 test/load/run.sh     # 1분짜리 동작 확인
node test/load/report.js loadtest/<시각>               # 요약 → loadtest/<시각>/summary.md
# 서버에 node 가 없으면 브리지 이미지로 실행
docker run --rm -v "$PWD:/w" -w /w --entrypoint node saehan-opcua-client:latest test/load/report.js loadtest/<시각>
```

- 결과는 `loadtest/<시각>/`(UTC) 에 쌓인다(`.gitignore` 로 제외).
  `env.txt`(환경) · `sample.jsonl`(5초마다 CPU·메모리·healthz) · `probe.jsonl`(1초마다 도착 수·지연·누락) · `events.jsonl`(구간·장애 시각).
- 측정용 MQTT 소비자 `probe.js` 는 브리지 이미지로 띄운 별도 컨테이너(`saehan-load-probe`)에서 돈다. `bridge` 계정으로 붙고, 비밀번호는 브리지 컨테이너의 환경변수에서 가져온다.
  정상 부하 중에는 R1~R10 에 설정값 명령(기본 DELAY_TIME 0 ↔ 100)을 돌아가며 보낸다.
- 장애 5종(`faults.sh`, 단계 사이 90초): PLC 10대 정지 30초 → PLC 10대 무응답 30초 → PLC망 단절 45초 → Node-RED 일시정지 10초 → Node-RED 재시작.
  범위는 Modbus TCP → Node-RED → opcua-client 경로이고, MQTT 장애는 넣지 않는다.
- 중간에 멈춰도(Ctrl+C, `kill`) 시뮬레이터 장애를 풀고 Node-RED 를 원래대로 돌려 놓은 뒤 끝난다.
- 주요 변수: `BASELINE_S`(3600) · `FAULTS`(1) · `TAIL_S`(120) · `PROBE_CMD_EVERY_S`(30, 정상 부하 중 명령 주기) ·
  `PROBE_CMD_KEY`·`PROBE_CMD_VALUES`(DELAY_TIME · 0,100 — 명령으로 쓸 설정값과 값) · `SETTLE_S`(90).

## 검증 결과

- **2026-11-30 V3.0 맵, EC2 시험 서버(t3.medium · x86_64)**: 의존성 이미지는 그대로 두고 소스·설정만 덮어 올렸다. Node-RED 노드 516개(Modbus-Read 248)·주소공간 124대 3,599 변수, 브리지 Read 3,103개.
  `selftest` 124/124 · `opcua-e2e.js` **31/31**(3,599 변수 일괄 읽기 389~437 ms) · `mqtt-e2e.js` **44/44**(R2 장애 → BAD 1.0초 → GOOD 2.8초). 부하 시험 전·후 두 번 모두 통과했다.
  부하 60분: 설비×주기 445,284건 전부 GOOD, 빠진 설비×주기·ts 역행·빈 값 0. PLC 읽기 → MQTT 수신 p50 472 · p95 948 · 최대 3,478 ms.
  브리지 Read 는 5초 표본으로 p50 80 · p95 134 · 최대 313 ms 였지만, 주기 3,590회 중 3회는 허용 800 ms 를 넘겨 다음 주기에 반영됐고(늦은 폴링) 1회는 건너뛰었다.
  설정값 명령(30초마다 DELAY_TIME) 119/119 Good, p50 9 ms. CPU 는 측정 대상 4개 합이 서버 전체의 평균 22% · 최대 41%, Node-RED 는 vCPU 1개의 27%(V2.0 맵에서는 18%).
  PLC 읽기 → 수신 지연이 2초를 넘었거나 주기 발행이 늦은 일이 7번 있었고(최대 1.9~3.5초), 모두 EC2 의 CPU steal 이 오른 때였다. 늦은·건너뛴 폴링도 그중 두 번(05:30 · 06:00 UTC)에 생겼다.
  7번 중 5번은 주기 발행이 최대 1.4초 늦어져 늦은 주기가 다음 주기와 같은 초에 도착했다. 그래서 124건이 아닌 초가 10초 있었지만 빠진 설비×주기는 없다.
  steal 은 두 측정 모두 매분 시작 무렵에만 올랐고, 이번에는 그 크기도 더 컸다(그 10초 동안 평균 11-10 5.3% · 11-30 8.2%). V2.0 맵 측정(11-10)에서는 이 지연이 2초를 넘은 적이 없었다.
  장애 5종(Modbus TCP → opcua-client): 감지 1.7~4.1초, 해소 후 복구 1.0~3.2초(Node-RED 재시작은 OPC UA 서버 준비 후 4.0초), PLC 10대 장애 때 나머지 114대는 영향 없음.
- **2026-11-30 V3.0 맵, 로컬**: 단위 테스트 `modbus-sim` 32/32 · `nodered` 12/12(node-opcua 2.156 으로 OPC UA 왕복 포함 — 두 블록 읽기, Double·UInt16·UInt32 쓰기, BadNotWritable·BadOutOfRange·BadTypeMismatch, 장애 → 복구) · `opcua-client` 54/54.
  시뮬레이터 단독 확인(R1·R61·H80, 포트 모드) 27/27 — 두 블록 읽기, GOOD_QTY 증가, `/panel cmd=on` 으로 운전, FC06 으로 쓴 CURRENT_MAX 6120 이 5초 동안 그대로, 전류 실제값(3522 → 35.22A).
  플로우 생성 124대 → 노드 516개(Modbus-Read 248), OPC UA 주소공간 3,603 변수(node-opcua 2.81).
  e2e 스크립트는 Docker 없이 꾸린 임시 로컬 구성(시뮬레이터 15대 + `runtime.js`·`opcua-space.js` + opcua-client, EMQX 대신 ACL 규칙을 흉내 낸 테스트용 브로커)에서 `opcua-e2e.js` 31/31 · `mqtt-e2e.js` 44/44.

이전 기록 — V2.0 맵(설비당 읽기 블록 1개, AI 가 쓰는 것은 REMOTE ON/STOP). EC2 라고 적지 않은 것은 로컬 Docker(arm64, Node-RED 4.1.13 / Node 22 / contrib-modbus 5.60.2 / iiot-opcua 4.1.2) 결과다.

- **EC2 t3.medium 실측 2026-11-10 (V2.0 맵, 60분 부하 + 장애 8종 — 아래 감지·복구는 Modbus 경로 5종 기준. MQTT 쪽 3종은 뒤에 시험 범위에서 뺐다)**: 설비×주기 445,160건 전부 GOOD, PLC 읽기 → MQTT 수신 p50 430 · p95 898 · 최대 1,882 ms, 브리지 Read(2,979개, 5초 표본) 최대 387 ms · 늦은 폴링 0,
  Node-RED 는 vCPU 1개의 18.3%, REMOTE_STOP 펄스 119/119 되읽기 확인, 장애 감지 2.1~4.6초 · 복구 0.6~4.6초(Node-RED 재시작은 OPC UA 서버 준비 후 2.9초).
- `modbus-sim` `npm test` 19/19 · `nodered` `npm test` 10/10(런타임·읽기/쓰기 구분·쓰기 정책·엄격한 값 검증·node-opcua 2.81 서버/클라이언트 왕복)
- Docker 스택 + `test/opcua-e2e.js` **22/22**: 124대 GOOD, 3,475 변수 일괄 읽기 92 ms, 구독,
  원격 제어 시퀀스(원격 가능 확인 → REMOTE ON → 운전·경과시간·RUN 램프 → REMOTE STOP → 경과시간 정지·STOP 램프),
  REMOTE ON/STOP 외 쓰기 거절(7종), 쓰기 정책(맵 미적용 설비·원격 RUN 없는 설비 차단), 배열 값 거부, 원격 불가 상태 REMOTE ON 거절, 장애 → Bad → 복구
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

## 운영 전 할 일 (보안)

- iiot-opcua 4.1.2 는 보안 정책 None 이 고정이고 사용자 목록이 비면 아무 계정이나 통과하며, node-opcua 2.81·vm2 에 보안 권고가 있다.
  → 4840 은 루프백/터널 또는 방화벽 허용 IP 로만. 정식 운영은 `lib/opcua-space.js` 를 최신 node-opcua(≥2.170) 단독 서버에 올려 SignAndEncrypt + 사용자 인증으로 교체 권장.
- 에디터 접근 = PLC 쓰기 권한. 관리자 해시 필수(없으면 기동 거부 — 테스트 compose 는 `ALLOW_NO_AUTH=1` + 루프백 바인드), exec 노드 제외, 교차 출처 요청 차단을 이미 적용.
- MQTT `client` 계정 = 맵 적용 71대의 설정값 쓰기 권한. 비밀번호를 소비자별로 나누려면 `emqx/acl.conf.tmpl`·`docker-entrypoint.sh` 에 사용자를 추가.
  1883 은 평문 — 서버 안·터널 전용, 외부는 TLS 8883. EMQX 대시보드(18083)는 기본 로컬 전용, 외부 공개 시 HTTPS + 관리자 IP 제한.
- Node-RED 는 `env_file: .env` 로 `.env` 전체(MQTT 비밀번호 포함)를 환경변수로 받는다 — 에디터 관리자만 접근하도록 유지.
