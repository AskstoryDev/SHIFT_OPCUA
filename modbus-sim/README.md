# modbus-sim — 새한 PLC 124대 Modbus TCP 시뮬레이터

`config/devices.json`의 설비를 각각 Modbus TCP 서버(slave)로 띄운다. 설비마다 독립 리스너·독립 D 메모리(65,536워드)·운전 모델.
D 디바이스만 Holding Register(FC03/06/16)로 노출, 그 외 FC 는 예외 01, 65,535 초과 주소는 예외 02(맵 밖 D 주소는 0).

## 배치

| `BIND_MODE` | 주소 | 용도 |
|---|---|---|
| `ip` (기본) | 레지스트리의 설비 IP:502. `ADD_IP_ALIASES=1`이면 시작 시 `ip addr add`(cap_add NET_ADMIN, root) 후 `DROP_PRIVS=node`로 권한 반납 | docker-compose.yml(EC2 테스트) — Node-RED `TARGET_MODE=ip` |
| `port` | `BIND_HOST`:simPort(15001~15124) | 로컬 개발·단위 테스트 |

## 레지스터 (AI CONTROL MEMORY TABLE V3.0, `config/profiles.json`)

D 번호 = HR 주소(시작어드레스 0). D3000 = 43000번지, D10 = 40010번지. Node-RED 는 HR 0~11 과 3000~3050(포머 3000~3065) 두 블록을 읽는다.

| 구분 | 레지스터 | 시뮬레이터 동작 |
|---|---|---|
| 설정값(RW, AI 가 씀) | MAX/MIN 전류 D3011·3012, MAX/MIN RPM D3021·3022, 깡통설정수량 D3032(포머 B D3062), DELAY TIME D3050 | 시작할 때 기본값을 한 번 넣고 이후로는 쓰지 않는다. 상위가 쓴 값을 그대로 둔다 |
| 신호(R, PLC 쪽) | REMOTE CONTROL ON D3000, REMOTE ON D3001, REMOTE STOP D3002 | 아래 '동작'. HTTP `/panel` 로 넣는다 |
| 상태(R) | 현재전류 D3010, 현재RPM D3020, 경고 D3015·3016·3025·3026, 깡통현재수량 D3030(포머 B D3060), 완료신호 D3035(B D3065), DMP ERR D3040, 램프 D3041·3042, 양품수량 D10~11 | 매 스캔(100ms) 계산해 쓴다 |

전류는 PLC 값 = A×100(610 = 6.10A). 2WORD 는 하위 워드가 낮은 주소(`WORD_ORDER=LH`). D0~D9 는 0.

## 동작

1. **REMOTE CONTROL ON**: 원격 제어 가능 상태. 로컬/원격 선택 스위치를 흉내 — 기본 1(`REMOTE_ALLOWED_DEFAULT`), `POST /panel?remote=` 로 전환,
   `REMOTE_TOGGLE_PER_HOUR` 로 무작위 전환. 0 이면 REMOTE ON/STOP 을 받지 않고 로컬 운전(`LOCAL_AUTO`: 운전/정지 자동 반복).
2. **REMOTE ON**(PLC 쪽 신호, AI 는 읽기만): 0→1 상승엣지 → 원격 세션 시작, 설비RUN인터페이스로 즉시 운전.
   레지스트리 `remoteRun=false`(원격 RUN 없음) 설비는 무시(정지만 가능). DMP ERR 중에도 무시.
3. **REMOTE STOP**(PLC 쪽 신호): 원격 세션 종료 + 설비STOP인터페이스로 정지. 1인 동안 REMOTE ON 무시, 로컬 기동도 미룬다.
   신호는 `POST /panel?cmd=on|stop` 으로 넣는다. Modbus 로 D3001·D3002 를 직접 써도 같은 신호로 본다(AI 쓰기는 Node-RED 정책이 막는다).
4. **LOCAL RUN/STOP LAMP**: 운전 중 RUN 램프, 정지 중 STOP 램프.
5. 전류/RPM 은 설비별 정격(20~45A, 1,400~1,780rpm) 부근 1차 지연+노이즈. 정지 중 0.
6. 경고 = 현재전류·RPM 을 레지스터에 들어 있는 MAX/MIN 설정값과 비교. 운전 중에만, 기동 후 `WARN_MASK_S`(5초) 동안 마스크.
   기본 설정값은 정격의 MAX 125%·MIN 60%(전류), MAX 108%·MIN 90%(RPM).
7. 깡통현재수량은 RPM 비례 증가(포머는 A·B 두 라인). 어느 라인이든 현재수량 ≥ 설정수량 → 완료신호 + 정지(원격 세션은 유지),
   그 라인은 다음 기동 시 0부터. 설정수량 0 은 목표 없음.
8. 양품수량(D10~11): 깡통이 하나 찰 때마다 1 늘어나는 누적값(설비마다 시작값이 다르다). 정지 중에는 그대로.
9. DELAY TIME: 저장만 한다(시뮬 동작에는 영향 없음).
10. DMP ERR(standard 만): 운전 중 저확률 트립, `DMP_ERR_S` 동안 기동 불가 후 자동 해제.
11. 이상 주입(`ANOMALY_PER_HOUR`): 과전류·저전류·과속·저속 구간. 기본 설정값이면 해당 경고 비트가 실제로 켜진다.
12. 상태 비트·전류·RPM·양품수량은 매 스캔 다시 쓴다 — 상위가 써도 복원.

## 상태·장애 주입 HTTP (`STATUS_PORT`, compose 에서 127.0.0.1:18080)

- `GET /healthz`, `GET /devices`, `GET /devices/R1` — `regs` 에 필드별 PLC 값(원시값, 예: CURRENT_MAX 6120)
- `POST /fault?tag=R1&mode=down|hung|ok` — down: 리스너 닫고 소켓 끊기(PLC 전원 차단), hung: 접속은 되나 모든 요청 무응답(타임아웃), ok: 복구
- `POST /panel?tag=R1&remote=0|1` — 로컬/원격 선택 스위치: REMOTE CONTROL ON(원격 가능) 끄기/켜기
- `POST /panel?tag=R1&cmd=on|stop[&ms=N]` — PLC 쪽 REMOTE ON/STOP 신호 펄스. 반대쪽 비트는 내리고 이쪽 비트를 올린다(이미 1 이어도 새 신호).
  펄스 폭 기본 2,000ms(1초 폴링에 한 번 이상 보인다), `ms=0` 이면 다음 명령까지 유지. `CMD_AUTO_RESET=1` 이면 다음 스캔에 내려간다

## 환경변수

| 변수 | 기본 | |
|---|---|---|
| `BIND_MODE` / `BIND_HOST` | ip / 0.0.0.0 | |
| `ADD_IP_ALIASES` / `IP_ALIAS_IFACE` / `IP_ALIAS_PREFIX` / `DROP_PRIVS` | 0 / eth0 / 24 / — | 별칭 추가 후 DROP_PRIVS 사용자로 권한 반납(보조 그룹 포함) |
| `DEVICE_FILTER` / `SIM_COUNT` | — / 0(전체) | 태그 정규식 / 앞에서 N대 |
| `MODBUS_UNIT_ID` | 255 | 255 = 모든 unit id 응답 |
| `TICK_MS` / `IDLE_TIMEOUT_S` / `LOG_EVERY_S` / `STATUS_PORT` | 100 / 300 / 60 / 0 | |
| `WORD_ORDER` | LH | 2WORD 워드 순서 |
| `LOCAL_AUTO` / `LOCAL_RUN_S` / `LOCAL_STOP_S` / `INITIAL_RUNNING_RATIO` | 1 / 120-600 / 30-120 / 0.7 | |
| `REMOTE_ALLOWED_DEFAULT` / `REMOTE_TOGGLE_PER_HOUR` | 1 / 0 | 시작 시 원격 가능 상태 / 로컬↔원격 무작위 전환 빈도 |
| `CMD_AUTO_RESET` / `FILL_DONE_STOP` / `WARN_MASK_S` | 0 / 1 / 5 | REMOTE ON/STOP 비트를 다음 스캔에 0 으로 / 완료 시 정지 / 경고 마스크(초) |
| `DMP_ERR_PER_HOUR` / `DMP_ERR_S` / `ANOMALY_PER_HOUR` / `ANOMALY_S` | 0.2 / 30-120 / 0.5 / 20-90 | |
| `SEED` | saehan-modbus-sim | 설비별 정격 난수(같은 설비 = 항상 같은 성격) |

## 확인

```bash
npm test
docker exec saehan-modbus-sim node test/selftest.js                 # 124대 각 IP:502 두 블록 읽기
docker exec saehan-modbus-sim sh -c 'DEVICE=R1 CONTROL=1 node test/selftest.js'   # 설정값 쓰기·되읽기(끝나면 복원) + /panel 원격 시퀀스
```
