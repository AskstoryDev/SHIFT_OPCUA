# 새한 Node-RED: node-red-contrib-modbus(설비별 Modbus TCP 노드) + iiot-opcua Flex Server. 빌드 컨텍스트 = source/ 루트.
#   docker build -f nodered/Dockerfile -t saehan-nodered .
# 4.1.13-22: Node 22 — node-red-contrib-modbus 5.46+ 는 Node ≥22 필요(5.45.2 이하는 알려진 정지 버그), Node 20 은 EOL.
ARG NODE_RED_IMAGE=nodered/node-red:4.1.13-22
FROM ${NODE_RED_IMAGE}

# 팔레트(버전 고정):
#  - node-red-contrib-modbus 5.60.2 — 의존성 @openp4nr/modbus-serial 을 dl.cloudsmith.io 에서 받는다(빌드 시 인터넷 필요).
#    폐쇄망 현장 서버는 EC2 등에서 빌드한 이미지를 docker save/load 로 옮긴다.
#  - node-red-contrib-iiot-opcua 4.1.2 — 기존 프로젝트와 같은 OPC UA 서버
RUN npm install --omit=dev --no-audit --no-fund node-red-contrib-modbus@5.60.2 node-red-contrib-iiot-opcua@4.1.2 \
 && npm cache clean --force

WORKDIR /usr/src/node-red/saehan
COPY --chown=node-red:node-red config ./config
COPY --chown=node-red:node-red nodered/lib ./nodered/lib
COPY --chown=node-red:node-red nodered/tools ./nodered/tools
COPY --chown=node-red:node-red nodered/settings.js nodered/flows.json nodered/docker-entrypoint.sh ./nodered/
# 종단 간 검증 스크립트(이미지 안의 node-opcua·mqtt 로 실행: README 'E2E') — 이 컨테이너는 plcnet·appnet 둘 다에 있다
COPY --chown=node-red:node-red test/opcua-e2e.js test/mqtt-e2e.js ./test/

WORKDIR /usr/src/node-red
# OPC UA PKI 디렉터리를 node-red 소유로 미리 만들어 둔다 — named volume 이 이 소유권을 이어받는다
# (없으면 볼륨이 root 소유로 생겨 인증서를 못 만들고 재시작 루프)
RUN mkdir -p /usr/src/node-red/.config/node-opcua-default-nodejs
ENV SAEHAN_HOME=/usr/src/node-red/saehan \
    OPCUA_PORT=4840 \
    OPCUA_ALT_HOSTNAME= \
    TARGET_MODE=ip \
    POLL_MS=1000
ENV FLOWS_GENERATE=1 \
    MODBUS_TIMEOUT_MS=1000 \
    MODBUS_RECONNECT_MS=2000
EXPOSE 1880 4840
ENTRYPOINT ["sh", "/usr/src/node-red/saehan/nodered/docker-entrypoint.sh"]
