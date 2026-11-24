#!/usr/bin/env python3
"""설비 레지스트리(config/devices.json) 생성 — 표준 라이브러리만 사용.

입력(읽기 전용, PLC 폴더 기준):
  Architecture/새한_PLC연동대상_설비목록_124대_*_v*.xlsx  ← 1차 출처: 연동 대상 124대(범위·구분·AI 메모리 테이블 적용 여부·원격 RUN/STOP·비고)
  Address Map/새한AI_MAP_*.xlsx                         ← 기존 44대의 맵 변형(standard / DMP ERR 없음 / 포머 A·B)
  Factory/설비등록_*.xlsx                                ← 교차 확인(IP·E-Net)

devices.json 필드:
  scope      A-existing(기존 44, 메모리 테이블 적용) | A-new(신규 27, 테크윈 D3000 적용 필요) | B(53, 설비 상태 읽기 전용·주소 확인 필요)
  mapStatus  applied | pending | unknown      → writable = (mapStatus == applied). 그 외는 읽기 전용(쓰기 차단)
  remoteRun  true | false | null(미확인)     → false 면 REMOTE_ON 쓰기 차단(원격 운전 불가 설비)
  eStopWired true 면 REMOTE STOP 이 비상정지 회로에 연결된 것으로 표기(안전 확인 필요)
  profile    AI MAP 기준. 맵이 아직 없는 설비(A-new, B)는 'standard' 를 시뮬레이션용 자리표시로 쓴다.
담당자·자산코드·취득금액 등 개인/재무 정보와 원본 파일명은 옮기지 않는다.

사용: python3 tools/build_registry.py [--check]
"""
import glob
import html
import json
import os
import re
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.dirname(HERE)
PLC = os.path.dirname(SRC)
OUT = os.path.join(SRC, "config", "devices.json")
SIM_PORT_BASE = 15001
IP_RE = re.compile(r"150\.100\.10\.(\d+)")


def read_sheet(path, name=None, index=1):
    z = zipfile.ZipFile(path)
    ss = []
    if "xl/sharedStrings.xml" in z.namelist():
        x = z.read("xl/sharedStrings.xml").decode()
        for si in re.findall(r"<si>(.*?)</si>", x, re.S):
            ss.append(html.unescape("".join(re.findall(r"<t[^>]*>(.*?)</t>", si, re.S))))
    if name:
        names = re.findall(r'<sheet [^>]*name="([^"]+)"', z.read("xl/workbook.xml").decode())
        index = names.index(name) + 1
    x = z.read(f"xl/worksheets/sheet{index}.xml").decode()
    rows = []
    for rn, body in re.findall(r'<row[^>]*r="(\d+)"[^>]*>(.*?)</row>', x, re.S):
        cells = {}
        for attrs, inner in re.findall(r"<c ([^>]*?)(?:/>|>(.*?)</c>)", body, re.S):
            ref = re.search(r'r="([A-Z]+)\d+"', attrs).group(1)
            t = re.search(r't="(\w+)"', attrs)
            v = re.search(r"<v>(.*?)</v>", inner or "", re.S)
            isv = re.search(r"<is>.*?<t[^>]*>(.*?)</t>", inner or "", re.S)
            if t and t.group(1) == "s" and v:
                val = ss[int(v.group(1))]
            elif isv:
                val = html.unescape(isv.group(1))
            elif v:
                val = v.group(1)
            else:
                val = None
            if val not in (None, ""):
                cells[ref] = val.replace("\xa0", " ").replace("\n", " ").strip()
        rows.append((int(rn), cells))
    return rows


def one(pattern):
    hits = sorted(glob.glob(os.path.join(PLC, pattern)))
    if not hits:
        sys.exit(f"input not found: {pattern}")
    return hits[-1]


def ai_map_profiles(path, warnings):
    ai = {}
    last = None
    for rn, c in read_sheet(path):
        a = c.get("A", "")
        if re.fullmatch(r"[A-Z]+\d+", a) and IP_RE.fullmatch(c.get("B", "")):
            former = c.get("R", "").startswith("A=")
            profile = "former" if former else ("no-dmp" if c.get("U", "").upper() == "X" else "standard")
            ai[a] = {"ip": c["B"], "profile": profile, "delay": c.get("X", "")}
            last = a
            if not former and c.get("R") != "D3030":
                warnings.append(f"AI MAP row {rn} {a}: unexpected can address {c.get('R')}")
        elif last and ai[last]["profile"] == "former" and c.get("R", "").startswith("B="):
            ai[last]["canB"] = c.get("S", "")[2:]
            if c.get("X"):
                ai[last]["delay"] = ai[last]["delay"] or c["X"]
    return ai


def main():
    v4_path = one("Architecture/새한_PLC연동대상_설비목록_124대_*.xlsx")
    map_path = one("Address Map/새한AI_MAP_*.xlsx")
    reg_path = one("Factory/설비등록_*.xlsx")
    warnings = []
    ai = ai_map_profiles(map_path, warnings)

    # 설비등록: 교차 확인용
    reg_rows = read_sheet(reg_path)
    col = {v: k for k, v in reg_rows[1][1].items()}
    reg = {}
    for _, c in reg_rows[2:]:
        no = c.get(col["설비No"])
        if no:
            reg[no] = {"ip": c.get(col["IP"], ""), "vendor": (c.get(col["E-Net"]) or "").upper()}

    rows = read_sheet(v4_path, name="연동대상_124대")
    hdr = {v: k for k, v in rows[0][1].items()}
    need = ["설비No", "설비명", "공정", "기종(E-Net)", "IP", "구분", "AI 메모리 테이블", "감시 상태(8/25)", "원격 RUN", "원격 STOP", "비고"]
    missing = [h for h in need if h not in hdr]
    if missing:
        sys.exit(f"v4 list: missing columns {missing}")
    g = lambda c, h: c.get(hdr[h], "")

    devices = []
    for rn, c in rows[1:]:
        no = g(c, "설비No")
        if not no:
            continue
        tag = no.replace("-", "").replace(" ", "")
        ip = g(c, "IP")
        if not IP_RE.fullmatch(ip):
            warnings.append(f"v4 row {rn} {no}: IP '{ip}' — skipped")
            continue
        vendor = g(c, "기종(E-Net)").upper()
        group = g(c, "구분")
        scope = "A-existing" if "기존" in group else "A-new" if "신규" in group else "B"
        mt = g(c, "AI 메모리 테이블")
        map_status = "applied" if mt.startswith("적용") else "pending" if "테크윈" in mt else "unknown"
        run = g(c, "원격 RUN")
        remote_run = None if run in ("", "—", "-") else not run.startswith("없음")
        stop = g(c, "원격 STOP")
        m = ai.get(tag)
        if (scope == "A-existing") != bool(m):
            warnings.append(f"{tag}: scope {scope} but AI MAP {'has' if m else 'lacks'} it")
        if m and m["ip"] != ip:
            warnings.append(f"{tag}: IP v4 {ip} vs AI MAP {m['ip']}")
        r = reg.get(no)
        if not r:
            warnings.append(f"{tag}: not in 설비등록")
        elif r["ip"] != ip or r["vendor"] != vendor:
            warnings.append(f"{tag}: 설비등록 {r['ip']}/{r['vendor']} vs v4 {ip}/{vendor}")
        if m and m["profile"] != "former" and not m.get("delay"):
            warnings.append(f"{tag}: AI MAP has no REMOTE ON DELAY (D3050) address — profile assumes D3050")
        d = {
            "tag": tag,
            "equipmentNo": no,
            "name": g(c, "설비명"),
            "process": g(c, "공정"),
            "vendor": vendor,
            "ip": ip,
            "port": 502,
            "unitId": 1,
            "scope": scope,
            "mapStatus": map_status,
            "writable": map_status == "applied",
            "profile": m["profile"] if m else "standard",
            "remoteRun": remote_run,
            "remoteStop": None if stop in ("", "—", "-") else stop,
            "eStopWired": "비상" in stop,
            "monitor": None if g(c, "감시 상태(8/25)") in ("", "—") else g(c, "감시 상태(8/25)"),
        }
        if g(c, "비고"):
            d["notes"] = g(c, "비고")
        devices.append(d)
    for tag, m in ai.items():
        if m["profile"] == "former" and m.get("canB") == "D3065":
            warnings.append(f"AI MAP {tag}: can B 현재수량 D3065 overlaps 완료신호 D3065.0 — profile assumes D3062, 확인 필요")
            break

    devices.sort(key=lambda d: tuple(int(p) for p in d["ip"].split(".")))
    seen = set()
    for i, d in enumerate(devices):
        if d["ip"] in seen:
            warnings.append(f"duplicate IP {d['ip']} ({d['tag']})")
        seen.add(d["ip"])
        if int(d["ip"].split(".")[-1]) >= 240:
            warnings.append(f"{d['tag']} IP {d['ip']} collides with the test docker network reserve (.240~.254)")
        d["simPort"] = SIM_PORT_BASE + i

    count = lambda k: {v: sum(1 for d in devices if d[k] == v) for v in sorted({str(d[k]) for d in devices}, key=str) if True}
    by = lambda k: {str(v): sum(1 for d in devices if d[k] == v) for v in sorted({d[k] for d in devices}, key=lambda x: str(x))}
    doc = {
        "site": "SAEHAN",
        "process": "SCREW",
        "sources": ["PLC연동대상 설비목록 124대 v4 (2026-10-13)", "AI CONTROL MEMORY TABLE (2026-08-25)", "설비등록 회신 (2026-08-13)"],
        "count": len(devices),
        "notes": [
            "scope: A-existing 기존 44(AI 메모리 테이블 적용) / A-new 신규 27(테크윈 D3000 적용 필요) / B 53(설비 상태 읽기 전용, 주소 확인 필요)",
            "writable=false 인 설비는 Node-RED 가 쓰기를 거부한다(WRITE_POLICY=registry). remoteRun=false 면 REMOTE_ON 쓰기 거부",
            "A-new·B 의 profile 'standard' 는 맵 확보 전 시뮬레이션용 자리표시 — 실제 주소는 현장 확정 후 반영",
            "simPort = 시뮬레이터 포트 모드(TARGET_MODE=port)용",
        ],
        "devices": devices,
    }
    summary = f"{len(devices)} devices, scope {by('scope')}, mapStatus {by('mapStatus')}, profile {by('profile')}, remoteRun {by('remoteRun')}, eStopWired {by('eStopWired')}"

    if "--check" in sys.argv:
        current = json.load(open(OUT, encoding="utf-8"))
        same = current.get("devices") == devices
        print(("UP-TO-DATE " if same else "STALE ") + summary)
        sys.exit(0 if same else 1)
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=1)
        f.write("\n")
    print(f"wrote {OUT}: {summary}")
    for w in warnings:
        print("WARN", w)


if __name__ == "__main__":
    main()
