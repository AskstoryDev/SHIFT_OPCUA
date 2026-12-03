# opcua-client — OPC UA ↔ MQTT 브리지 (EMQX)

Node-RED OPC UA 서버(iiot Flex Server)를 **OPC UA 클라이언트로 1초마다 읽어(Read 폴링)** 설비 데이터를 **MQTT(EMQX)로 발행**하고,
MQTT 로 들어온 **명령을 OPC UA 쓰기**로 바꿔 Node-RED → Modbus → PLC 로 보낸 뒤 결과를 MQTT 로 돌려준다.

```
 PLC ◀─Modbus─▶ Node-RED(OPC UA 서버 :4840) ◀─OPC UA 1초 Read/쓰기─▶ opcua-client ◀─MQTT─▶ EMQX :1883 ◀─MQTT─▶ AI·MES(client)
                                                                    │ /healthz :8081
```

- 읽기 대상은 `config/devices.json` + `profiles.json`(Node-RED 와 같은 파일)과 `SCOPE`/`DEVICE_FILTER` 로 만든다 — 124대 = 3,103 항목(설비마다 필드 20~23개 + 상태 변수 4개).
- **폴링**: `OPCUA_POLL_MS`(기본 1초) 경계(매 정초)마다 3,103개를 Read 로 한 번에 읽고(1,000개씩 동시에), 읽은 직후 전 설비 data 를 발행한다.
  구독과 달리 값이 그대로여도 매 주기 읽고 보낸다. 그 주기의 발행은 경계 + 0.8초(주기보다 짧게) 안에 나간다 — 읽기가 늦으면
  그 주기는 마지막 값으로 내고, 늦게 끝난 결과는 다음 주기에 반영한다(버리지 않음). 앞 읽기가 안 끝났으면 새 읽기를 시작하지 않으므로
  순서가 뒤집히지 않고 멈춘 서버에 요청이 쌓이지도 않는다. `ts` 는 항상 증가한다.
- 요청은 설비 단위로 1,000개 안팎씩 나눈다(한 설비의 값이 서로 다른 Modbus 읽기에서 섞이지 않게).
- 값이 없는 Bad(Node-RED 재시작 직후 `BadWaitingForInitialData`, 서버에 없는 변수 `BadNodeIdUnknown`)는 품질만 BAD 로 하고 마지막 값을 유지한다.
  값을 한 번도 받지 못한 설비는 data 를 내지 않는다(status 로 BAD·사유).
- 쓰기 권한(맵 적용 71대의 RW 설정값만, B 53대는 읽기 전용)은 **OPC UA 서버(Node-RED)가 최종 결정**하고, 브리지는 그 결과(StatusCode)를 그대로 돌려준다.
  브리지는 그 앞에서 허용 키·값(형식·소수 자릿수·범위)·노드 DataType·나이·중복만 거른다.

## 토픽

`MQTT_TOPIC_PREFIX` 기본 `saehan/screw`.

| 토픽 | 방향 | QoS · retain | 내용 |
|---|---|---|---|
| `<prefix>/<TAG>/data` | 브리지 → | 0 · retain | 설비 스냅숏, **매 폴링 직후**(기본 1초) — 값이 그대로여도. `MQTT_DATA_ON_CHANGE=true` 면 바뀐 설비만 |
| `<prefix>/<TAG>/status` | 브리지 → | 1 · retain | 통신 상태, online/quality/error 가 바뀔 때 |
| `<prefix>/<TAG>/cmd` | → 브리지 | 1 · **retain 금지** | 쓰기 명령 |
| `<prefix>/<TAG>/cmd/result` | 브리지 → | 1 | 명령 결과 |
| `saehan/bridge/status` | 브리지 → | 1 · retain | 브리지 상태. 비정상 종료 시 LWT `{"online":false}` |

```jsonc
// saehan/screw/H74/data
{"tag":"H74","name":"header M/C 74호기","scope":"A-existing","ts":"2026-11-30T02:27:05.000Z","sourceTs":"2026-11-30T02:27:04.698Z",
 "quality":"GOOD","values":{"REMOTE_CONTROL_ON":true,"REMOTE_ON":false,"REMOTE_STOP":false,"CURRENT":18.1,"CURRENT_MAX":65,"CURRENT_MIN":5,
 "RPM":1532,"RPM_MAX":1800,"RPM_MIN":300,"CAN_A_CUR_QTY":184,"CAN_A_SET_QTY":406,"LOCAL_RUN_LAMP":true,"LOCAL_STOP_LAMP":false,
 "DELAY_TIME":0,"GOOD_QTY":5120, …}}
// saehan/screw/R1/status   (lastUpdate = 이 상태가 발행될 때의 마지막 정상 읽기 시각)
{"tag":"R1","online":true,"quality":"GOOD","lastUpdate":"2026-10-21T02:25:28.299Z","error":null,"ts":"…"}
// saehan/bridge/status
{"online":true,"opcua":"connected","devices":124,"monitored":3103,"pollMs":1000,"version":"1.0.0","ts":"…"}
```

- `values` 는 OPC UA 에서 읽은 실제값이다. BIT → true/false, 배율 필드(CURRENT·CURRENT_MAX·CURRENT_MIN) → A 단위 소수(PLC 6120 → 61.2),
  나머지 1WORD·2WORD → 정수(RPM 은 rpm, 수량·GOOD_QTY 는 개, DELAY_TIME 은 ms). JSON 숫자라 61.20 은 `61.2`, 65.00 은 `65` 로 나온다.
  단위는 `config/profiles.json` 의 `unit`. `sourceTs` = PLC 값을 마지막으로 읽은 시각(값이 그대로여도 매 폴링 갱신).
- `ts` = 폴링 주기 경계(매 정초 `…:05.000Z`). 같은 `ts` = 그 순간 OPC UA 서버에서 한 번에 읽은 124대 값.
  설비별 PLC 읽기 시각은 `sourceTs` — Node-RED 가 설비마다 1초 주기로 따로 읽으므로 설비 사이에 최대 약 1초 차이가 있고,
  같은 `sourceTs` 가 두 주기 연속 올 수 있다(= 같은 PLC 샘플을 다시 보낸 것). 시계열로 쓸 때는 `sourceTs` 기준으로 중복을 거를 것.
- 필드 값을 받기 전 설비(기동 직후 OPC UA 에 못 붙은 경우 등)와 MQTT 가 끊긴 동안의 주기는 data 를 내지 않는다(밀린 주기를 몰아 보내지 않음).
  `ts - sourceTs` 가 몇 초 이상이면 오래된 값이다 — Node-RED 는 3초까지 GOOD 으로 두고, 브리지 쪽 읽기가 막히면 무응답 판정(3초)까지
  마지막 값을 GOOD 으로 내므로 GOOD 이어도 최대 약 7초 묵은 값일 수 있다. 실시간 판단에는 `ts - sourceTs` 도 함께 볼 것.
  반대로 `ts`(경계)와 실제 읽기(경계 + 수십 ms) 사이에 PLC 를 읽은 설비는 `sourceTs` 가 `ts` 보다 조금 늦을 수 있다.
- `quality`: GOOD / UNCERTAIN(3주기 새 값 없음) / BAD(통신 실패·OPC UA 끊김). 필드 하나라도 Bad 면 BAD.
- **브리지가 offline 이면 retain 으로 남은 data/status 는 갱신되지 않는 값**이다 — 소비자는 `saehan/bridge/status` 를 함께 볼 것.
  `opcua` 값: `connecting` · `connected` · `stalled`(무소식, 설비 UNCERTAIN) · `disconnected`(설비 BAD) · `stopped`.

## 명령

AI 가 쓰는 것은 **설정값**(MAX/MIN 전류, MAX/MIN RPM, 깡통설정수량, DELAY TIME)뿐이다. REMOTE ON/STOP 을 비롯한 나머지 필드는 PLC 쪽 값이라 읽기만 한다.

```jsonc
// saehan/screw/R1/cmd
{"key":"CURRENT_MAX","value":61.2,"requestId":"ai-20261130-0001","ts":"2026-11-30T10:00:00Z"}
// saehan/screw/R1/cmd/result
{"requestId":"ai-20261130-0001","tag":"R1","key":"CURRENT_MAX","ok":true,"status":"Good","ts":"…","value":61.2}
```

| 필드 | |
|---|---|
| `key` | `CMD_ALLOWED_KEYS`(기본은 아래 표의 8개). 프로파일에서 RW 인 필드만 넣을 수 있다 — 기동 시 검사 |
| `value` | 실제값(data 의 `values` 와 같은 단위). 숫자 또는 숫자 문자열 — 아래 표 |
| `requestId` | **필수**, 공백 없는 ASCII 1~64자. 결과 매칭·중복 제거 — `CMD_DEDUPE_S`(60초) 동안 같은 ID 는 다시 쓰지 않고 이전 결과를 재전송(QoS 1 재전송·소비자 재시도 대비). 명령마다 새 ID 를 쓸 것 |
| `ts` | **필수**, ISO 또는 epoch ms. `CMD_MAX_AGE_S`(10초)보다 오래되면 거부 — 받을 때와 **실행 직전**(대기열에서 기다린 시간 포함) 두 번 확인. `CMD_MAX_CLOCK_SKEW_S`(5초)보다 미래면 거부 → 소비자·서버 시계를 NTP 로 맞출 것 |
| `pulseMs` | (선택) BIT 키 전용 — 아래 '펄스'. 설정값 키에 주면 `BadInvalidArgument` |

| 키 | OPC UA 타입 | value | 예 |
|---|---|---|---|
| `CURRENT_MAX` · `CURRENT_MIN` | Double | A, 소수 2자리까지, 0~655.35 | `61.2`, `"61.20"` → PLC 6120 |
| `RPM_MAX` · `RPM_MIN` | UInt16 | rpm, 정수 0~65535 | `1500`, `"1500"` |
| `CAN_SET_QTY` (포머는 `CAN_A_SET_QTY` · `CAN_B_SET_QTY`) | UInt32 | 개, 정수 0~4294967295 | `70000` |
| `DELAY_TIME` | UInt16 | ms, 정수 0~65535 | `123` |

- 소수 자릿수 초과(`61.234`)·음수·범위 초과는 `BadOutOfRange`, 정수 키에 소수(`1500.5`, `"1500.0"`)나 숫자가 아닌 값(`"abc"`, `true`, `null`)은 `BadTypeMismatch` 로 거부하고 쓰지 않는다.
  판정 규칙은 Node-RED 쪽(`config/map.js` parseWriteValue)과 같다.
- 브리지는 쓰기 전에 서버 노드의 DataType 을 읽어(연결마다 노드별 한 번) 위 표의 타입과 같을 때만 그 타입으로 쓴다.
  다르면 Node-RED 와 브리지의 `profiles.json` 이 어긋난 것이라 `BadTypeMismatch` 로 거부한다(쓰지 않음).
- 그 설비 프로파일에 없는 키(포머에 `CAN_SET_QTY`, 포머가 아닌 설비에 `CAN_A_SET_QTY`)는 `BadNodeIdUnknown`(쓰지 않음).
- 설정값은 쓴 값이 그대로 남는다(레벨 쓰기). 반영 여부는 다음 주기 data 의 값으로 확인한다.

같은 설비의 명령은 도착 순서대로 하나씩 처리하고, 설비당 대기 `CMD_QUEUE_PER_DEVICE`(4)를 넘으면 거부한다.

**펄스** (`pulseMs`, 100~10000, BIT 키에 value=true 일 때만) — true 를 쓰고 pulseMs 뒤 false 로 되돌린다. 비트가 1 로 남는 일을 막는 것이 목표다.
V3.0 맵에는 AI 가 쓰는 BIT 가 없어 지금은 쓰이지 않는다(RW BIT 를 허용 키에 넣을 때를 위해 남겨 둠).
1. true 쓰기. 결과가 '확실히 PLC 에 가지 않음'(BadNotConnected·BadNotWritable·BadUserAccessDenied·BadOutOfRange·BadTypeMismatch·BadTooManyOperations 등)이면 여기서 끝.
   **시간 초과·통신 오류처럼 결과를 알 수 없으면 늦게 적용될 수 있으므로 되돌리기를 진행**한다(`ok:false`, `error` 에 'outcome unknown').
2. pulseMs 대기 후 false 쓰기(실패 시 1초 간격 3회).
3. 되읽기 확인(`CMD_VERIFY_MS`, 기본 5초 또는 폴링 4번): 되돌린 뒤 **두 번째로 끝난 Node-RED 의 PLC 읽기**(첫 번째는 쓰기 전에 읽은 블록을 포함할 수 있음)에서 비트가 0 인지 본다 → `verified: true`. 그 시간 안에 읽기가 없으면 `verified: null`. 1 이면 한 번 더 false 를 쓰고, 그래도 1 이면 `ok:false, status:"BadUnexpectedError", verified:false`.
   새 폴링을 못 받으면(오프라인 등) `verified: null`.
4. 감시(`CMD_GUARD_S`, 기본 60초): 그 뒤에도 비트가 1 로 읽히면(늦게 도착한 true 재전송 등) 브리지가 false 를 다시 쓰고 `requestId` 가 `<원래ID>#guard1` 인 결과를 발행한다.
   같은 키에 펄스 없는 쓰기(레벨 제어)를 보내면 감시는 끝난다.

| status | 누가 | 뜻 |
|---|---|---|
| `Good` | 서버 | PLC 쓰기 완료 |
| `BadNotWritable` | 서버/브리지 | 쓰기 정책상 불가(B 53대 등 writable=false 설비) 또는 허용 목록 밖의 키(REMOTE_ON 같은 읽기 전용 필드 포함) |
| `BadNoCommunication` · `BadTimeout` | 서버 | 설비 오프라인 · Modbus 쓰기 시간 초과 |
| `BadNotConnected` · `BadCommunicationError` | 브리지 | OPC UA 서버와 연결 끊김 · 쓰기 요청 실패 |
| `BadTypeMismatch` | 브리지/서버 | value 형식(숫자 아님, 정수 키에 소수) · 노드 DataType 이 프로파일과 다름 |
| `BadOutOfRange` | 브리지/서버 | 음수 · 범위 초과 · 소수 자릿수 초과 · pulseMs 범위 |
| `BadDecodingError` | 브리지 | JSON 형식 |
| `BadInvalidArgument` | 브리지 | requestId 없음/형식 오류(결과의 requestId 는 null) · 설정값 키에 pulseMs · pulseMs 와 value=false |
| `BadInvalidTimestamp` · `BadRequestTimeout` | 브리지 | ts 없음/형식 오류/미래 · 오래된 명령 또는 **대기 중 만료**(쓰지 않음) |
| `BadNodeIdUnknown` · `BadTooManyOperations` · `BadShutdown` | 브리지 | 모르는 설비 또는 그 설비에 없는 키 · 대기열 초과 · 브리지 종료 중 |
| `BadUnexpectedError` | 브리지 | 펄스 되돌린 뒤에도 비트가 1 로 읽힘 — PLC 점검 필요 |

결과를 알 수 없는 쓰기(`BadTimeout`·`BadCommunicationError`·`BadNoCommunication`)는 `error` 에 'outcome unknown' 이 붙는다 — 값이 늦게 적용됐을 수 있으니 data 의 값으로 확인할 것.

**retain 명령**은 실행하지 않는다: EMQX ACL 이 client 의 retain 발행을 막고, 그래도 들어온 잔류 명령(브리지 재구독 때 수신)은 무시하고 브로커에서 지운다.

## EMQX 계정·권한 (`emqx/`)

| 사용자 | 구독 | 발행 |
|---|---|---|
| `MQTT_BRIDGE_USER`(bridge) | `<prefix>/#`, 브리지 상태 | `<prefix>/#`, 브리지 상태 |
| `MQTT_CLIENT_USER`(client, AI·MES) | `+/data`, `+/status`, `+/cmd/result`, 브리지 상태 | `+/cmd` (retain=false 만) |

익명 접속 금지, 규칙 밖은 전부 거부(`#`·`$SYS/#` 구독, client 의 data 위조 발행 포함). 사용자는 기동 때 `.env` 로 다시 만든다(EMQX 데이터는 tmpfs).
1883(평문)은 서버 안·SSH 터널 전용이고, 외부 접속은 TLS 8883(Let's Encrypt, `tools/mqtt-tls.sh`) — 상위 README 'MQTT 외부 접속 (TLS 8883)'.

## 동작·복구

| 상황 | 동작 (EC2 실측, 1초 폴링) |
|---|---|
| 지연 | Modbus 읽기 → MQTT 수신 p50 **0.47초** · p95 0.95초 · 최대 3.5초(2026-11-30, V3.0 맵, 60분). Node-RED 와 브리지의 1초 폴링이 서로 어긋나 생기는 0~1초 대기가 들어 있고, 최대 3.5초는 EC2 CPU steal 이 오른 순간에 나왔다. 매 정초 → 수신 p50 약 0.11초 · p95 0.20초. 3,103개 Read 는 5초 표본으로 p50 80 ms · p95 134 ms · 최대 313 ms 였고, 60분 중 3회는 0.8초를 넘겨 다음 주기에 반영됐다 |
| Node-RED 재시작/중지 | 1초 안에 전 설비 status BAD(`opcua disconnected`), data 는 매초 BAD·마지막 값으로 계속(재기동 직후 값 없는 Bad 도 마지막 값 유지 — 실측 빈 값 0건). 재기동 후 자동 재연결 → 다음 주기부터 GOOD(실측 2026-11-30, V3.0 맵: 재시작 명령 후 7.0초에 OPC UA 주소공간 준비, 10.5초에 브리지 재연결, 11.0초 시점의 주기부터 전 설비 GOOD) |
| EMQX 재시작 | 자동 재연결 후 전 설비 status 를 다시 retain 발행, data 는 다음 주기에(retain 은 RAM). EMQX 5.8 은 기동 직후 ACL 을 읽기 전 약 1초 동안 접속을 받아 그 연결의 구독·발행을 거부하고, 그 결과를 연결별로 1분 캐시한다(실측: 같은 연결에서 매초 다시 구독해도 60초 동안 거부, 발행도 거부). 브리지는 명령 구독이 거부되면 2초 뒤 정상 종료(DISCONNECT — LWT 없음)하고 새로 연결해 다시 인가받는다(2·4·8초 간격 3번, 응답 대기 QoS1 이 5초 안에 안 빠지면 소켓만 닫고 자동 재연결 — 이때는 LWT 가 나갈 수 있음). 그래도 거부면 ACL 설정 문제로 보고 같은 연결에서 65초마다 다시 구독한다(브로커 재시작 등으로 새로 붙으면 처음부터 다시). 거부된 동안 `/healthz` 는 503(`cmdSub:"refused"`) |
| 브리지 비정상 종료 | LWT 로 `saehan/bridge/status` = `{"online":false}` (≈1초) |
| 브리지 정상 종료·재시작 | 새 명령 구독 해제·거절(`BadShutdown`) → 실행 중 명령(펄스 되돌리기·확인 포함)을 `SHUTDOWN_DRAIN_S`(25초)까지 마무리 → `online:false, opcua:"stopped"`. 실측: 3초 펄스 도중 `docker stop` → 4.7초 뒤 되돌리기·확인까지 끝나고 종료. 재기동 후 OPC UA 값을 받은 설비부터 발행(거짓 BAD 없음) |
| OPC UA 무응답(서버 멈춤·반쯤 끊긴 TCP) | 성공한 읽기 없이 `OPCUA_STALL_S`(3초) → `opcua:"stalled"`, 전 설비 UNCERTAIN, 쓰기 거절(BadNotConnected). 다음 성공한 읽기로 복귀. `OPCUA_WATCHDOG_S`(30초) → 클라이언트 재생성. 세션이 서버에서 사라진 경우(BadSession…) 3번 연속이면 바로 재생성. 실측: Node-RED 10초 일시정지 → 2.6초에 stalled, 재개 1.0초 뒤 전 설비 GOOD(2026-11-30, V3.0 맵. data 는 매초 계속). 그 사이 명령은 BadNotConnected(2026-10-26 실측) |
| (재)연결 직후 | 매 주기 전체를 읽으므로 별도 다시 읽기가 없다 — 끊긴 동안 BAD 로 둔 상태는 첫 성공한 읽기로 돌아온다 |

`GET :8081/healthz` — 200/503, `{ok, mqtt, cmdSub, opcua, devices, good, monitored, data, lastTick, poll{pollMs,readTimeoutMs,lastReadMs,polls,pollLate,pollErrors,pollSkipped}, dataAgeMs{p50,p95,max}, counters{…}}`. `ok` = MQTT·OPC UA 연결됨 + 명령 구독이 거부되지 않음. `cmdSub` = 명령 구독 상태(`subscribed` · `subscribing` · `refused` · `off`), `counters.subscribeRefused` · `authReconnects` = 구독 거부 횟수 · 그 때문에 다시 연결한 횟수. `GET :8081/devices` — 설비별 상태.

## 설정 (환경변수)

| 변수 | 기본 | |
|---|---|---|
| `OPCUA_ENDPOINT` | opc.tcp://nodered:4840 | compose 는 `opc.tcp://saehan-opcua:4840`(서버 인증서 호스트명) |
| `OPCUA_SECURITY_MODE` · `OPCUA_SECURITY_POLICY` · `OPCUA_USER` · `OPCUA_PASSWORD` | None · None · — · — | 서버(iiot 4.1.2)가 None 만 지원. 서버 교체 후 SignAndEncrypt + 사용자로 |
| `OPCUA_POLL_MS` | 1000 | 읽기·발행 주기(250~60000). 발행 기한은 경계 + 주기보다 짧게 자동(1초 → 0.8초, 최대 10초) |
| `OPCUA_STALL_S` · `OPCUA_WATCHDOG_S` · `OPCUA_WRITE_TIMEOUT_MS` | 폴링 3번(최소 3) · 30(또는 STALL + 폴링 10번) · 10000 | 성공한 읽기 없음 → UNCERTAIN(폴링 3번 이상이어야 함) · 클라이언트 재생성 · 쓰기 응답 대기. 비우면 주기에 맞춰 계산 |
| `OPCUA_NAMESPACE_INDEX` · `OPCUA_ROOT` · `OPCUA_PROCESS` | 1 · SAEHAN · SCREW | Node-RED 주소공간과 같게 |
| `OPCUA_PKI_DIR` · `OPCUA_APPLICATION_URI` · `OPCUA_TRUST_SERVER` | /app/pki · urn:<host>:saehan-opcua-client · true | 클라이언트 인증서는 기동 시 `gen-opcua-cert.sh` 로 생성 |
| `MQTT_URL` · `MQTT_BRIDGE_USER` · `MQTT_BRIDGE_PASSWORD` · `MQTT_CLIENT_ID` | mqtt://emqx:1883 · (필수) · (필수) · saehan-opcua-client | 클라이언트 ID 에는 무작위 꼬리가 붙는다(같은 ID 로 브리지를 밀어내지 못하게) |
| `MQTT_TOPIC_PREFIX` · `MQTT_BRIDGE_STATUS_TOPIC` | saehan/screw · saehan/bridge/status | EMQX 쪽과 같게 |
| `MQTT_DATA_ON_CHANGE` · `MQTT_DATA_QOS` · `MQTT_DATA_RETAIN` | false · 0 · true | true 면 매 폴링 뒤 값·품질이 바뀐 설비만 data 발행 |
| `CMD_ALLOWED_KEYS` | CURRENT_MAX,CURRENT_MIN,RPM_MAX,RPM_MIN,CAN_SET_QTY,CAN_A_SET_QTY,CAN_B_SET_QTY,DELAY_TIME | 프로파일 RW 필드만(기동 시 검사) |
| `CMD_MAX_AGE_S` · `CMD_MAX_CLOCK_SKEW_S` · `CMD_DEDUPE_S` · `CMD_QUEUE_PER_DEVICE` | 10 · 5 · 60 · 4 | DEDUPE 는 MAX_AGE + SKEW 보다 커야 한다(기동 시 검사) |
| `CMD_VERIFY_MS` · `CMD_GUARD_S` · `SHUTDOWN_DRAIN_S` | 5000(또는 폴링 4번) · 60 · 25 | 펄스(BIT 키) 되읽기 확인 · 펄스 뒤 비트 감시 · 종료 시 마무리 대기(0 = 끔). compose `stop_grace_period` 40s |
| `SCOPE` · `DEVICE_FILTER` | — | Node-RED 와 같게 |
| `STATUS_PORT` · `LOG_LEVEL` | 8081 · info | |

## 개발·테스트

```bash
cd opcua-client && npm install && npm test        # 단위 54개(명령 해석: 실제값·소수 자릿수·범위·타입, map.js 와 같은 판정, 캐시: 값 없는 Bad·없는 노드, 폴러: 주기 경계·늦게 깸·늦은 읽기·순서·시계 역행·실패·연결 교체, 브리지: 노드 DataType 확인 뒤 설정값 쓰기, 펄스 되돌리기·확인·감시, 만료, 중복, 순서, retain, 종료 마무리, 끊김·무응답, 매 주기 발행, 명령 구독 거부 → 재연결·재구독·종료 중 재연결)
```

종단 간 테스트는 [루트 README](../README.md)의 '테스트'.
