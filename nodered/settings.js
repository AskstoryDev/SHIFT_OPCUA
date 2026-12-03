// 새한 Node-RED 설정 — 컨테이너 환경변수로만 조정한다(docker-compose.yml / .env).
//   SAEHAN_HOME                 이미지 안 소스 위치(기본 /usr/src/node-red/saehan)
//   NODE_RED_CREDENTIAL_SECRET  자격증명 암호화 키
//   NODE_RED_ADMIN_USER / NODE_RED_ADMIN_PASSWORD_HASH
//       에디터·관리 API·/saehan/* HTTP 인증. 해시가 없으면 기동을 거부한다(ALLOW_NO_AUTH=1 은 127.0.0.1 바인드 테스트 전용).
//       해시 생성: docker run --rm -it --entrypoint node nodered/node-red:4.1.13-22 node_modules/node-red/red.js admin hash-pw
//       .env 에는 작은따옴표로 감싸서 넣는다(Compose 가 $ 를 변수로 해석).
//   UI_HOST                     리슨 주소(기본 0.0.0.0 — 컨테이너 안. 외부 노출은 compose ports/방화벽으로 제한)
//   ALLOWED_ORIGINS             /saehan/* 에 브라우저 교차 출처 요청을 허용할 Origin 목록(쉼표). 기본 없음
//   LOG_LEVEL                   info(기본) | debug | warn
// Modbus 노드는 nodered/tools/build-flows.js, 상태·블록 병합·쓰기 정책은 nodered/lib/runtime.js, OPC UA 변수는 nodered/lib/opcua-space.js 참조.
'use strict';

const path = require('path');

const SAEHAN_HOME = process.env.SAEHAN_HOME || '/usr/src/node-red/saehan';
const adminUser = process.env.NODE_RED_ADMIN_USER || 'admin';
const adminHash = process.env.NODE_RED_ADMIN_PASSWORD_HASH || '';
const allowNoAuth = process.env.ALLOW_NO_AUTH === '1';
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);

if (!adminHash && !allowNoAuth) {
  throw new Error('NODE_RED_ADMIN_PASSWORD_HASH is required (ALLOW_NO_AUTH=1 only for a loopback-bound test stack)');
}
if (adminHash && !/^\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}$/.test(adminHash)) {
  throw new Error("NODE_RED_ADMIN_PASSWORD_HASH is not a bcrypt hash — quote it in .env ('$2b$08$...')");
}

module.exports = {
  flowFile: process.env.FLOW_FILE || '/data/flows.json', // docker-entrypoint.sh 가 레지스트리로 생성
  flowFilePretty: true,
  credentialSecret: process.env.NODE_RED_CREDENTIAL_SECRET || false,
  uiHost: process.env.UI_HOST || '0.0.0.0',
  uiPort: Number(process.env.PORT || 1880),

  adminAuth: adminHash ? { type: 'credentials', users: [{ username: adminUser, password: adminHash, permissions: '*' }] } : undefined,
  httpNodeAuth: adminHash ? { user: adminUser, pass: adminHash } : undefined,
  // /saehan/* : 교차 출처 브라우저 요청 차단(CSRF), 쓰기는 JSON 본문만
  httpNodeMiddleware: (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.includes(origin)) return res.status(403).json({ error: 'cross-origin request rejected' });
    if (req.method === 'POST' && !req.is('application/json')) return res.status(415).json({ error: 'Content-Type must be application/json' });
    next();
  },

  // 설비 상태·쓰기 분배·OPC UA 주소공간 라이브러리. function 노드/Flex Server 스크립트에서 global.get('saehan')
  functionGlobalContext: {
    saehan: require(path.join(SAEHAN_HOME, 'nodered', 'lib', 'runtime.js')),
  },
  functionExternalModules: false,
  externalModules: { autoInstall: false, palette: { allowInstall: false }, modules: { allowInstall: false } },
  nodesExcludes: ['90-exec.js'], // 에디터 접근 = 셸 실행이 되지 않도록 exec 노드 제외

  logging: { console: { level: process.env.LOG_LEVEL || 'info', metrics: false, audit: false } },
  editorTheme: { projects: { enabled: false }, tours: false },
  diagnostics: { enabled: false },
  runtimeState: { enabled: false },
  exportGlobalContextKeys: false,
};
