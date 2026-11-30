'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {createHash}=require('node:crypto');
const {loadReaderSkill,renderReaderSkill,apiConnectionInfo}=require('../src/api/reader-skill');
const source=fs.readFileSync(require.resolve('../renderer/renderer.js'),'utf8');
const template=loadReaderSkill();

test('Reader content uses the configured local port and canonical loopback family; no bundle location is returned',()=>{
  const cases=[['127.0.0.1','127.0.0.1:7443','http://127.0.0.1:7443'],
    ['0.0.0.0','0.0.0.0:7443','http://127.0.0.1:7443'],['192.0.2.10','192.0.2.10:7443','http://127.0.0.1:7443'],
    ['::','[::]:7443','http://[::1]:7443'],['::1','[::1]:7443','http://[::1]:7443'],['2001:db8::a','[2001:db8::a]:7443','http://127.0.0.1:7443']];
  for(const [host,listenAddress,baseUrl] of cases){
    assert.deepEqual(apiConnectionInfo(host,7443),{listenAddress,baseUrl});
    const result=renderReaderSkill(template,host,7443);
    assert.equal(result.baseUrl,baseUrl);
    assert.equal(result.manifest.version,'2.0.1');
    assert.ok(result.markdown.includes(`默认本机地址：\`${baseUrl}\``));
    assert.doesNotMatch(result.markdown,/\/Users\/|\/Resources\/|:6132/);
    assert.equal(result.manifest.contentHash,createHash('sha256').update(result.markdown,'utf8').digest('hex'));
    assert.equal(result.directory,undefined);
  }
  assert.notEqual(renderReaderSkill(template,'127.0.0.1',7001).manifest.contentHash,renderReaderSkill(template,'127.0.0.1',7002).manifest.contentHash);
});

test('Agent preview follows listener changes, discards old responses, and installs through authenticated V2 HTTP',async()=>{
  const blocks=source.slice(source.indexOf('const AGENT_GUIDES'),source.indexOf('function fmtTime')) + source.slice(source.indexOf('function renderAgentGuide'),source.indexOf('async function copyAgentText'));
  const nodes=new Map(), pending=[];
  const $=(id)=>{if(!nodes.has(id))nodes.set(id,{});return nodes.get(id);};
  const window={chatshubApiBaseUrl:'http://127.0.0.1:7001',bridge:{getReaderSkill:()=>new Promise(r=>pending.push(r))}};
  const ctx=vm.createContext({$,window,latestStatus:{health:{ok:true}},document:{querySelectorAll:()=>[]}});
  vm.runInContext(blocks,ctx);
  const first=vm.runInContext('initReaderSkill()',ctx);
  window.chatshubApiBaseUrl='http://[::1]:7443';
  const second=vm.runInContext('initReaderSkill()',ctx);
  pending[1]({ok:true,...renderReaderSkill(template,'::1',7443)});await second;
  pending[0]({ok:true,...renderReaderSkill(template,'127.0.0.1',7001)});await first;
  const guide=$('agentGuideText').textContent;
  assert.match(guide,/http:\/\/\[::1\]:7443\/api\/v2\/skill\/chatshub-reader/);
  assert.match(guide,/SHA-256/);
  assert.doesNotMatch(guide,/7001|\/Users\/|\/Contents\/|\/api\/v1/);
  assert.match($('readerSkillText').textContent,/http:\/\/\[::1\]:7443/);
  const curl=vm.runInContext('agentTestCommand(window.chatshubApiBaseUrl)',ctx);
  assert.match(curl, /--noproxy '\*' --globoff/);
  assert.match(curl,/\$CHATSHUB_API_TOKEN/);
  assert.match(curl,/\[::1\]:7443\/api\/v2\/status/);
  assert.equal($('btnCopyAgentGuide').disabled,false);
});
