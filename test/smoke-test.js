/**
 * smoke-test.js — Express 服务部分的冒烟测试（不启动 WhatsApp 客户端）。
 *
 *   WA_SKIP_INIT=1 node test/smoke-test.js
 *
 * 检查 V2 认证、服务与 Skill 元数据，以及 V1 已下线。
 */
'use strict';

const { startService } = require('../src/whatsapp/wa-service');

const PORT = parseInt(process.env.SMOKE_PORT || '6139', 10);
const TOKEN = 'smoke-test-token';

async function main() {
  process.env.WA_SKIP_INIT = '1';
  const svc = await startService({
    port: PORT,
    token: TOKEN,
    userDataPath: '/tmp/chatshub-smoke',
    log: () => {},
  });

  let failures = 0;
  const check = (name, cond, extra) => {
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
    if (!cond) failures += 1;
  };

  try {
    const health = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json();
    check('/health 返回 ok:true', health.ok === true && health.service === 'chatshub', JSON.stringify(health));
    const base = `http://127.0.0.1:${PORT}`;
    const headers = { Authorization: `Bearer ${TOKEN}` };
    const skill = await (await fetch(`${base}/api/v2/skill/chatshub-reader`, { headers })).json();
    const v2 = await (await fetch(`${base}/api/v2/status`, { headers })).json();
    const hash = require('node:crypto').createHash('sha256').update(skill.markdown || '', 'utf8').digest('hex');
    check('服务、V2 status 和 Skill 元数据使用当前端口，正文不绑定地址', health.baseUrl === base && v2.baseUrl === base && skill.baseUrl === base && !skill.markdown?.includes(base));
    check('公开清单与受鉴权的 Skill 具有同一 SHA-256', skill.contentHash === hash && health.skill?.contentHash === hash && v2.skill?.contentHash === hash);


    const noAuth = await fetch(`${base}/api/v2/status`);
    check('/api/v2/status 无 Token 返回 401', noAuth.status === 401, `status=${noAuth.status}`);
    check('V2 status 带 Token 返回成功', v2.ok === true && v2.apiVersion === 2, JSON.stringify(v2));
    const legacy=await fetch(`${base}/api/v1/status`, {headers});
    check('旧版接口返回 404',legacy.status===404,`status=${legacy.status}`);
    const wrongToken = await fetch(`${base}/api/v2/status`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    check('/api/v2/status 错误 Token 返回 401', wrongToken.status === 401, `status=${wrongToken.status}`);
  } finally {
    await svc.stop();
  }

  if (failures > 0) {
    console.error(`冒烟测试失败：${failures} 项未通过`);
    process.exit(1);
  }
  console.log('冒烟测试全部通过');
}

main().catch((e) => {
  console.error('冒烟测试异常：', e);
  process.exit(1);
});
