// ─ MQTT 토픽 규칙 (EMQX ACL emqx/acl.conf.tmpl 과 같아야 한다) ─────────────────────
//   <prefix>/<TAG>/data          설비 스냅숏(잔류, 변경 시)        bridge → 소비자
//   <prefix>/<TAG>/status        통신 상태(잔류, 변경 시)          bridge → 소비자
//   <prefix>/<TAG>/cmd           쓰기 명령(QoS 1, 잔류 금지)       소비자 → bridge
//   <prefix>/<TAG>/cmd/result    명령 결과(QoS 1)                 bridge → 소비자
//   <bridgeTopic>                브리지 자체 상태(잔류, LWT=offline)
'use strict';

const topics = (prefix) => ({
  data: (tag) => `${prefix}/${tag}/data`,
  status: (tag) => `${prefix}/${tag}/status`,
  cmd: (tag) => `${prefix}/${tag}/cmd`,
  result: (tag) => `${prefix}/${tag}/cmd/result`,
  cmdFilter: `${prefix}/+/cmd`,
});

function tagFromCmdTopic(prefix, topic) {
  const head = `${prefix}/`;
  if (!topic.startsWith(head) || !topic.endsWith('/cmd')) return null;
  const tag = topic.slice(head.length, -'/cmd'.length);
  return tag && !tag.includes('/') && !tag.includes('+') && !tag.includes('#') ? tag : null;
}

module.exports = { topics, tagFromCmdTopic };
