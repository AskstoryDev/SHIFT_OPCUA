// ─ 새한 SCREW공정 PLC Modbus TCP 시뮬레이터 — 진입점 ─────────────────────────
// config/devices.json 의 설비(기본 124대)를 각각 Modbus TCP 서버(slave)로 띄운다.
// 맵·프로파일은 config/profiles.json, 환경변수는 src/config.js, 동작 가정은 README.md.
'use strict';

const { loadAll } = require('../../config/map');
const { loadConfig } = require('./config');
const { createSimulator } = require('./sim');

const cfg = loadConfig();
const { registry, profiles } = loadAll({ registryPath: cfg.registryPath, profilesPath: cfg.profilesPath });
const sim = createSimulator(cfg, { registry, profiles });

sim
  .start()
  .then(() => {
    const first = sim.devices[0];
    const last = sim.devices[sim.devices.length - 1];
    const byProfile = {};
    for (const d of sim.devices) byProfile[d.reg.profile] = (byProfile[d.reg.profile] || 0) + 1;
    console.log(
      `[sim] ${sim.devices.length}대 listening (${cfg.bindMode}) ${first.tag}@${first.host}:${first.port} … ${last.tag}@${last.host}:${last.port}` +
        ` profiles ${JSON.stringify(byProfile)} unitId=${cfg.unitId === 255 ? 'any' : cfg.unitId}` +
        (cfg.statusPort ? ` status :${cfg.statusPort}` : ''),
    );
    if (cfg.dropPrivs && typeof process.getuid === 'function' && process.getuid() === 0) {
      process.initgroups(cfg.dropPrivs, cfg.dropPrivs); // root 의 보조 그룹(0,6,10…)을 남기지 않는다
      process.setgid(cfg.dropPrivs);
      process.setuid(cfg.dropPrivs);
      console.log(`[sim] privileges dropped to ${cfg.dropPrivs}`);
    }
  })
  .catch((err) => {
    console.error('[sim] start failed:', err.message);
    process.exit(1);
  });

function shutdown(sig) {
  console.log(`[sim] ${sig} → 종료`);
  sim.close().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
