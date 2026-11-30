'use strict';
const assert = require('node:assert/strict');
const {test} = require('node:test');
const vm = require('node:vm');
const {classifyWebRoute,installWebLoginGate} = require('../src/whatsapp/web-login-gate');
const {probeWebPage,safePageProbe,webPhase,diagnosticsLine} = require('../src/whatsapp/web-connection-diagnostics');

const official = 'https://web.whatsapp.com';
test('defer private injection on official /login and never inject into other origins', async () => {
  const calls=[]; let url=`${official}/login/`; let active=true;
  const client={pupPage:{url:()=>url, async waitForFunction(){calls.push('wait');}},async inject(){calls.push('inject');}};
  installWebLoginGate(client,{active:()=>active,onLogin:()=>calls.push('login'),onHandoff:()=>calls.push('handoff'),onFailure:()=>calls.push('failed')});
  await client.inject();
  assert.deepEqual(calls,['login']);
  url='https://web.whatsapp.com.example.test/'; await client.inject();
  assert.deepEqual(calls,['login']);
  url=official+'/';
  await Promise.all([client.inject(),client.inject()]);
  assert.deepEqual(calls,['login','handoff','wait','inject']);
  await client.inject();
  assert.deepEqual(calls,['login','handoff','wait','inject','wait','inject'],'a later document can reinject normally');
  active=false; await client.inject(); assert.equal(calls.length,6);
  assert.equal(classifyWebRoute(`${official}/login?next=1`),'login');
  assert.equal(classifyWebRoute('about:blank'),'other');
});
test('post-login injection failure is surfaced without letting a navigation hook reject', async () => {
  let url=`${official}/login`; const error=new Error('fixture'); const seen=[];
  const client={pupPage:{url:()=>url}, async inject(){throw error;}};
  installWebLoginGate(client,{active:()=>true,onLogin(){},onHandoff(){},onFailure:(error)=>seen.push(error)});
  await client.inject(); url=official+'/'; await client.inject();
  assert.deepEqual(seen,[error]);
  const first={pupPage:{url:()=>url},async inject(){throw error;}};
  installWebLoginGate(first,{active:()=>true,onLogin(){},onHandoff(){},onFailure(){}});
  await assert.rejects(first.inject(),error,'ordinary initial startup still propagates to browser fallback');
});
test('diagnostics observe QR presence without loading modules and do not claim readiness', () => {
  const raw=vm.runInNewContext(`(${probeWebPage.toString()})()`,{document:{readyState:'complete',querySelector:()=>({})},location:{pathname:'/login/'},window:{Debug:{VERSION:'2.3000.123'},require(){throw Error('must not invoke');}}});
  const info={browserStarted:true,httpStatus:200,officialLogin:true,needsPairing:false,...safePageProbe(raw)};
  assert.equal(webPhase(info),'browser-login');
  assert.match(diagnosticsLine(info),/网页二维码 已检测到 · 请在浏览器扫码/);
  assert.equal(webPhase({...info,officialLogin:false,browserHandoff:true}),'browser-handoff');
  assert.equal(webPhase({...info,officialLogin:false,browserHandoff:true,authorized:true}),'sync');
  assert.equal(webPhase({...info,officialLogin:false,browserHandoff:false,ready:true}),'ready');
});
