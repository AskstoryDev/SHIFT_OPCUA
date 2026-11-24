# 새한 PLC 124대 Modbus TCP 시뮬레이터. 빌드 컨텍스트 = source/ 루트.
#   docker build -f modbus-sim/Dockerfile -t saehan-modbus-sim .
# 로컬에 node:22-alpine 이 없으면 --build-arg NODE_IMAGE=node:20-alpine
ARG NODE_IMAGE=node:22-alpine
FROM ${NODE_IMAGE}
WORKDIR /app
COPY config ./config
COPY modbus-sim/package.json modbus-sim/package-lock.json ./modbus-sim/
# serialport(시리얼 RTU용 optional 네이티브)는 불필요 → 제외
RUN cd modbus-sim && npm ci --omit=dev --omit=optional --no-audit --no-fund && npm cache clean --force
COPY modbus-sim/src ./modbus-sim/src
COPY modbus-sim/test/selftest.js ./modbus-sim/test/selftest.js
WORKDIR /app/modbus-sim
ENV NODE_ENV=production \
    REGISTRY_PATH=/app/config/devices.json \
    PROFILES_PATH=/app/config/profiles.json
# BIND_MODE=ip + ADD_IP_ALIASES=1 은 IP 별칭 추가에 root + NET_ADMIN 이 필요하다.
# root 로 시작해 바인드 후 DROP_PRIVS=node 로 권한을 내린다(docker-compose.yml).
EXPOSE 502 8080
CMD ["node", "src/server.js"]
