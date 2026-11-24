# 새한 OPC UA 클라이언트 서버(OPC UA ↔ MQTT 브리지). 빌드 컨텍스트 = source/ 루트.
#   docker build -f opcua-client/Dockerfile -t saehan-opcua-client .
ARG NODE_IMAGE=node:22-alpine
FROM ${NODE_IMAGE}
# openssl: 클라이언트 인증서 생성(nodered/tools/gen-opcua-cert.sh)
RUN apk add --no-cache openssl
WORKDIR /app
COPY config ./config
COPY nodered/tools/gen-opcua-cert.sh ./tools/gen-opcua-cert.sh
COPY opcua-client/package*.json ./opcua-client/
# package-lock.json 으로 전이 의존성까지 고정(node-opcua 2.186.17 · mqtt 5.15.2, 설치 스크립트 없음)
RUN cd opcua-client && npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY opcua-client/src ./opcua-client/src
RUN mkdir -p /app/pki && chown node:node /app/pki
WORKDIR /app/opcua-client
ENV NODE_ENV=production \
    REGISTRY_PATH=/app/config/devices.json \
    PROFILES_PATH=/app/config/profiles.json \
    GEN_CERT_SCRIPT=/app/tools/gen-opcua-cert.sh \
    OPCUA_PKI_DIR=/app/pki \
    STATUS_PORT=8081
USER node
EXPOSE 8081
CMD ["node", "src/server.js"]
