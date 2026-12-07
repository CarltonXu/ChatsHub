'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {createHash}=require('node:crypto');
const {loadReaderSkill,renderReaderSkill,apiConnectionInfo}=require('../src/api/reader-skill');
const source=fs.readFileSync(require.resolve('../renderer/renderer.js'),'utf8');
const template=loadReaderSkill();

test('Reader connection uses the effective port and loopback family while Skill content remains independent',()=>{
  const cases=[['127.0.0.1','127.0.0.1:7443','http://127.0.0.1:7443'],
    ['0.0.0.0','0.0.0.0:7443','http://127.0.0.1:7443'],['192.0.2.10','192.0.2.10:7443','http://127.0.0.1:7443'],
    ['::','[::]:7443','http://[::1]:7443'],['::1','[::1]:7443','http://[::1]:7443'],['2001:db8::a','[2001:db8::a]:7443','http://127.0.0.1:7443']];
  for(const [host,listenAddress,baseUrl] of cases){
    assert.deepEqual(apiConnectionInfo(host,7443),{listenAddress,baseUrl});
    const result=renderReaderSkill(template,host,7443);
    assert.equal(result.baseUrl,baseUrl);
    assert.equal(result.manifest.version,'2.7.0');
    assert.ok(!result.markdown.includes(baseUrl));
    assert.doesNotMatch(result.markdown,/\/Users\/|\/Resources\/|:6132/);
    assert.equal(result.manifest.contentHash,createHash('sha256').update(result.markdown,'utf8').digest('hex'));
    assert.equal(result.directory,undefined);
  }
  assert.equal(renderReaderSkill(template,'127.0.0.1',7001).manifest.contentHash,renderReaderSkill(template,'127.0.0.1',7002).manifest.contentHash);
});

test('Agent preview follows listener changes, discards old responses, and installs through authenticated V2 HTTP',async()=>{
  const blocks=source.slice(source.indexOf('const AGENT_GUIDES'),source.indexOf('function fmtTime')) + source.slice(source.indexOf('function renderAgentGuide'),source.indexOf('async function copyAgentText'));
  const nodes=new Map(), pending=[];
  const $=(id)=>{if(!nodes.has(id))nodes.set(id,{dataset:{}});return nodes.get(id);};
  const window={chatshubApiBaseUrl:'http://127.0.0.1:7001',bridge:{getReaderSkill:()=>new Promise(r=>pending.push(r))}};
  const ctx=vm.createContext({$,window,latestStatus:null,document:{querySelectorAll:()=>[]}});
  vm.runInContext(blocks,ctx);
  vm.runInContext('renderAgentGuide()',ctx);
  assert.equal($('readerRoute').dataset.state,'idle');
  assert.equal($('readerRouteStatus').textContent,'正在检查本机 API');
  vm.runInContext('latestStatus={health:{ok:true}}',ctx);
  const first=vm.runInContext('initReaderSkill()',ctx);
  window.chatshubApiBaseUrl='http://[::1]:7443';
  const second=vm.runInContext('initReaderSkill()',ctx);
  pending[1]({ok:true,...renderReaderSkill(template,'::1',7443)});await second;
  pending[0]({ok:true,...renderReaderSkill(template,'127.0.0.1',7001)});await first;
  const guide=$('agentGuideText').textContent;
  assert.match(guide,/http:\/\/\[::1\]:7443\/api\/v2\/skill\/chatshub-reader/);
  assert.match(guide,/SHA-256/);
  assert.match(guide,/安装或更新.*chatshub-reader/);
  assert.doesNotMatch(guide,/7001|\/Users\/|\/Contents\/|\/api\/v1/);
  const config=vm.runInContext('readerConnectionPrompt(readerSkill,readerConnection(readerSkill))',ctx);
  assert.match(config,/不要安装、更新或修改 Skill 文件/);
  assert.match(config,/CHATSHUB_API_BASE_URL=http:\/\/\[::1\]:7443/);
  assert.doesNotMatch(config,/\/api\/v2\/skill\/|SHA-256|VPN/);
  assert.doesNotMatch($('readerSkillText').textContent,/:7443/);
  const curl=vm.runInContext('agentTestCommand(window.chatshubApiBaseUrl)',ctx);
  assert.match(curl, /--noproxy '\*' --globoff/);
  assert.match(curl,/\$CHATSHUB_API_TOKEN/);
  assert.match(curl,/\[::1\]:7443\/api\/v2\/status/);
  assert.equal($('btnCopyAgentGuide').disabled,false);
  assert.equal($('readerRoute').dataset.state,'local');
  assert.equal($('readerRouteStatus').textContent,'本机 API 可用');
  assert.equal($('readerVpnActions').hidden,true);
  assert.equal($('btnCopyVpnGuide').disabled,true);
  vm.runInContext("readerVpn={active:true,origin:'https://mac.example.ts.net'};readerSkill.listenAddress='0.0.0.0:7443';renderAgentGuide()",ctx);
  assert.equal($('btnCopyAgentGuide').disabled,false);
  assert.equal($('btnCopyVpnGuide').disabled,false);
  assert.equal($('readerRoute').dataset.state,'local');
  assert.match($('readerVpnStatus').textContent,/请从 Agent 所在设备验证/);
  assert.match($('agentGuideText').textContent,/CHATSHUB_API_BASE_URL=http:\/\/\[::1\]:7443/);
  assert.match($('agentGuideText').textContent,/所有 IPv4 网卡；这不是请求地址/);
  const remote=vm.runInContext("agentPrompt(readerSkill,AGENT_GUIDES.codex,readerConnection(readerSkill,'vpn'))",ctx);
  assert.match(remote,/CHATSHUB_API_BASE_URL=https:\/\/mac\.example\.ts\.net/);
  assert.match(remote,/https:\/\/mac\.example\.ts\.net\/api\/v2\/status/);
  vm.runInContext('latestStatus.health.ok=false;renderAgentGuide()',ctx);
  assert.equal($('readerRoute').dataset.state,'idle');
  assert.equal($('readerRouteStatus').textContent,'本机 API 未就绪');
  assert.equal($('btnCopyAgentGuide').disabled,true);
});

test('VPN settings are collapsed and do not gate the default install path',()=>{
  const html=fs.readFileSync(require.resolve('../renderer/index.html'),'utf8');
  assert.doesNotMatch(html,/\bid="readerConnectionMode"/);
  assert.match(html,/<details id="apiServiceDetails" class="api-service-details">[\s\S]*?<details class="reader-preview reader-remote" id="readerVpnPanel">/);
  assert.ok(html.indexOf('id="btnCopyAgentGuide"')<html.indexOf('id="readerVpnPanel"'));
  assert.match(html,/<div class="guide-actions" id="readerVpnActions" hidden>/);
  assert.doesNotMatch(html,/V2 直连范围|V2 本机访问/);
});

test('the Reader diagram shows multiple clients, both directions and example-only data processing',()=>{
  const html=fs.readFileSync(require.resolve('../renderer/index.html'),'utf8');
  const figure=html.match(/<figure class="api-reader-route"[\s\S]*?<\/figure>/)[0];
  assert.match(figure,/Codex[\s\S]*Claude Code[\s\S]*Gemini[\s\S]*其他 Agent/);
  const geminiPrompt=vm.runInContext("agentPrompt({manifest:{name:'chatshub-reader',version:'2.6.0',contentHash:'hash'},baseUrl:'http://127.0.0.1:7001'},AGENT_GUIDES.gemini,{base:'http://127.0.0.1:7001',remote:false})",(()=>{const $=(id)=>{if(!nodes.has(id))nodes.set(id,{dataset:{}});return nodes.get(id);};const nodes=new Map();const ctx=vm.createContext({$,window:{bridge:{}},latestStatus:null,document:{querySelectorAll:()=>[]}});vm.runInContext(source.slice(source.indexOf('const AGENT_GUIDES'),source.indexOf('function fmtTime')),ctx);return ctx;})());
  assert.match(geminiPrompt,/\.gemini\/skills/);
  assert.match(figure,/发送查询[\s\S]*返回结果[\s\S]*ChatsHub Reader[\s\S]*校验访问权限 · 筛选数据[\s\S]*只读查询[\s\S]*返回数据[\s\S]*仅限已授权来源/);
  assert.match(figure,/结果仅返回发起查询的 Agent[\s\S]*非实时流量/);
  assert.equal((figure.match(/class="reader-node\b/g)||[]).length,3);
  assert.equal((figure.match(/class="reader-packet"/g)||[]).length,4);
  assert.equal((figure.match(/class="reader-packet reader-packet-tail"/g)||[]).length,4);
  assert.doesNotMatch(html.slice(html.indexOf('<!-- API -->'),html.indexOf('id="page-logs"')),/\bVPN\b/);
});

test('Reader connections show only usable address candidates, never a wildcard or offline URL',()=>{
  const ctx=vm.createContext({});
  vm.runInContext(source.slice(source.indexOf('function readerAddresses'),source.indexOf('function readerConfigText')),ctx);
  const view=vm.runInContext('readerAddresses',ctx);
  const status={health:{ok:true},listenPort:7443,apiBaseUrl:'http://127.0.0.1:7443'};
  assert.equal(view({...status,health:{ok:false}}).local,'');
  for(const listenHost of ['127.0.0.1','::1','0.0.0.0','::','fe80::1234']){
    assert.equal(view({...status,listenHost}).direct,'');
  }
  const wildcard=view({...status,listenHost:'0.0.0.0'});
  assert.equal(wildcard.local,status.apiBaseUrl);
  assert.match(wildcard.note,/所有 IPv4 网卡.*7443/);
  assert.equal(view({...status,listenHost:'192.0.2.10'}).direct,'http://192.0.2.10:7443');
  assert.equal(view({...status,listenHost:'fd00::10'}).direct,'http://[fd00::10]:7443');
  assert.match(template.markdown,/不能拿它替换远程地址/);
});
