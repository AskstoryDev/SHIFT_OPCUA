# modbus-sim — 새한 PLC 124대 Modbus TCP 시뮬레이터

`config/devices.json`의 설비를 각각 Modbus TCP 서버(slave)로 띄운다. 설비마다 독립 리스너·독립 D 메모리(65,536워드)·운전 모델.
D 디바이스만 Holding Register(FC03/06/16)로 노출, 그 외 FC 는 예외 01, 65,535 초과 주소는 예외 02(맵 밖 D 주소는 0).

## 배치

| `BIND_MODE` | 주소 | 용도 |
|---|---|---|
| `ip` (기본) | 각 설비의 실제 IP:502. `ADD_IP_ALIASES=1`이면 시작 시 `ip addr add`(cap_add NET_ADMIN, root) 후 `DROP_PRIVS=node`로 권한 반납 | docker-compose.yml(EC2 테스트) — Node-RED 설정이 현장과 동일 |
| `port` | `BIND_HOST`:simPort(15001~15124) | 로컬 개발·단위 테스트 |

## 동작 (읽기/쓰기 구분은 고객 확인 2026-10-20 — AI 가 쓰는 것은 REMOTE ON/STOP 뿐, 세부 시퀀스는 가정)

1. **REMOTE CONTROL ON**(PLC 소유): 원격 제어 가능 상태. 현장 선택 스위치를 흉내 — 기본 1(`REMOTE_ALLOWED_DEFAULT`), `POST /panel` 로 전환,
   `REMOTE_TOGGLE_PER_HOUR` 로 무작위 전환. 0 이면 REMOTE ON/STOP 을 받지 않고 로컬 운전(`LOCAL_AUTO`: 운전/정지 자동 반복).
2. **REMOTE ON**(AI): 0→1 상승엣지(쓰기 시점 래치) → 원격 세션 시작, 설비RUN인터페이스로 즉시 운전.
   레지스트리 `remoteRun=false`(원격 RUN 없음 13대) 설비는 무시(정지만 가능). DMP ERR 중에도 무시.
3. **REMOTE STOP**(AI): 원격 세션 종료 + 설비STOP인터페이스로 정지. 1인 동안 REMOTE ON 무시.
4. **REMOTE ON DELAY TIME**(PLC 소유): 원격 세션 경과 시간(0.1초 단위). 종료 후 마지막 값 유지, 새 세션 시작 시 0.
5. **LOCAL RUN/STOP LAMP**(PLC 소유): 운전 중 RUN 램프, 정지 중 STOP 램프.
6. 전류/RPM 은 설비별 정격(8~20A, 1,400~1,780rpm) 부근 1차 지연+노이즈. 기동 후 `WARN_MASK_S`(5초) 경고 마스크. MAX/MIN 은 PLC 소유 한계값.
7. 깡통설정수량·현재수량(PLC 소유): 설정수량은 PLC/HMI 값, 현재수량은 RPM 비례 증가(포머는 A·B 두 라인). 어느 라인이든 설정수량 도달 → 완료신호 + 정지(원격 세션은 유지),
   그 라인은 다음 기동 시 0부터.
8. DMP ERR(standard 만): 운전 중 저확률 트립, `DMP_ERR_S` 동안 기동 불가 후 자동 해제.
9. 이상 주입(`ANOMALY_PER_HOUR`): 과전류·저전류·과속·저속 구간 → 경고 비트가 실제로 켜진다.
10. PLC 소유 영역은 매 스캔(100ms) 덮어쓴다 — 상위가 써도 복원.

## 상태·장애 주입 HTTP (`STATUS_PORT`, compose 에서 127.0.0.1:18080)

- `GET /healthz`, `GET /devices`, `GET /devices/R1`
- `POST /fault?tag=R1&mode=down|hung|ok` — down: 리스너 닫고 소켓 끊기(PLC 전원 차단), hung: 접속은 되나 모든 요청 무응답(타임아웃), ok: 복구
- `POST /panel?tag=R1&remote=0|1` — 현장 선택 스위치: REMOTE CONTROL ON(원격 가능) 끄기/켜기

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
| `CMD_AUTO_RESET` / `FILL_DONE_STOP` / `WARN_MASK_S` | 0 / 1 / 5 | |
| `DMP_ERR_PER_HOUR` / `DMP_ERR_S` / `ANOMALY_PER_HOUR` / `ANOMALY_S` | 0.2 / 30-120 / 0.5 / 20-90 | |
| `SEED` | saehan-modbus-sim | 설비별 정격 난수(같은 설비 = 항상 같은 성격) |

## 확인

```bash
npm test
docker exec saehan-modbus-sim node test/selftest.js                 # 124대 각 IP:502 읽기
docker exec saehan-modbus-sim sh -c 'DEVICE=R1 CONTROL=1 node test/selftest.js'
```
