'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const {createHash}=require('node:crypto');
const {createUpdateDownloader}=require('../src/shared/update-download');

const content=Buffer.from('fake DMG');
const checksum=createHash('sha256').update(content).digest('hex');
const filename='chatshub-2.1.0-arm64.dmg';
const base='https://github.com/CarltonXu/ChatsHub/releases/download/v2.1.0';
const update={version:'2.1.0',filename,size:content.length,checksumUrl:`${base}/SHA256SUMS.txt`,downloadUrl:`${base}/${filename}`};
async function tmp(t){
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-update-test-'));
  t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  return temp;
}

test('downloads once, verifies the digest and stages the package without opening it',async t=>{
  const events=[],staged=[],calls=[],temp=await tmp(t);
  const helper=createUpdateDownloader({temp,emit:s=>events.push(s),prepare:async(file,version)=>{
    staged.push({version,content:await fs.readFile(file)});
  },fetcher:async url=>{
    calls.push(url);
    if(url===update.checksumUrl)return new Response(`${checksum}  ${filename}\n`);
    if(url===update.downloadUrl)return Response.redirect('https://release-assets.githubusercontent.com/example');
    return new Response(content);
  }});
  const [first,second]=await Promise.all([helper.start(update),helper.start(update)]);
  assert.equal(first.status,'ready');assert.equal(second.status,'ready');
  assert.equal(calls.length,3);
  assert.deepEqual(events.map(r=>r.status),['downloading','downloading','verifying','preparing','ready']);
  assert.deepEqual(staged,[{version:update.version,content}]);
  assert.deepEqual(await fs.readdir(temp),[]);
});

test('rejects checksum mismatch and unsafe redirects, removing incomplete files',async t=>{
  const temp=await tmp(t);
  let redirect=false;
  const helper=createUpdateDownloader({temp,prepare:()=>assert.fail('invalid update must not stage'),
    fetcher:async url=>{
      if(url===update.checksumUrl)return new Response(`${'f'.repeat(64)} *${filename}\n`);
      assert.equal(url,update.downloadUrl);
      return redirect?Response.redirect('https://untrusted.test/download'):new Response(content);
    }});
  assert.equal((await helper.start(update)).error,'checksum');
  assert.deepEqual(await fs.readdir(temp),[]);
  redirect=true;
  assert.equal((await helper.start(update)).error,'network');
  assert.deepEqual(await fs.readdir(temp),[]);
});

test('an automatic update appears in the sidebar; a ready update restarts only on confirmation',async()=>{
  const nodes=new Map(), opened=[];
  const $=name=>{
    if(!nodes.has(name))nodes.set(name,{setAttribute(){},showModal(){this.open=true;},close(){this.open=false;}});
    return nodes.get(name);
  };
  let notify, publish, resolveDownload, restartBusy=true;
  const feed={current:'2.0.42',status:'available',update:{...update,notes:'<img src=x> 改进'},download:{status:'idle'}};
  const bridge={
    checkAppUpdate:async()=>feed,
    getAppUpdateState:async()=>({current:'2.0.42',status:'idle'}),
    onAppUpdateState:cb=>{publish=cb;},
    restartAppUpdate:async version=>{opened.push(version);return restartBusy?{ok:false,error:'busy'}:{ok:true};},
    onAppUpdateDownload:cb=>{notify=cb;},
    downloadAppUpdate:()=>new Promise(resolve=>{resolveDownload=resolve;}),
    openAppUpdate:async kind=>{opened.push(kind);return true;},
  };
  const code=await fs.readFile(path.join(__dirname,'../renderer/release-updates.js'),'utf8');
  vm.runInNewContext(`${code}\nbindAppUpdates()`,{window:{bridge},$,setTimeout(){},setInterval(){},notifyApp(){}});
  await new Promise(setImmediate);
  assert.equal($('appUpdateNav').hidden,true);
  publish(feed);
  assert.equal($('appUpdateNav').hidden,false);
  assert.equal(resolveDownload,undefined,'background discovery never starts downloading');
  await $('appUpdateCheck').onclick();
  assert.equal($('appUpdateDialog').open,true);
  assert.equal(resolveDownload,undefined,'manual discovery opens consent but must not download');
  assert.equal($('appUpdateNotes').textContent,'<img src=x> 改进');
  const working=$('appUpdateDownload').onclick();
  notify({status:'downloading',version:update.version,received:4,total:8});
  $('appUpdateLater').onclick();
  assert.equal($('appUpdateDialog').open,false);
  $('appUpdateNav').onclick();
  assert.equal($('appUpdateProgress').value,50);
  resolveDownload({status:'ready',version:update.version,received:8,total:8});
  await working;
  assert.equal($('appUpdateDownload').textContent,'重启并更新');
  await $('appUpdateDownload').onclick();
  assert.match($('appUpdateProgressText').textContent,/还有任务在运行/);
  restartBusy=false;
  await $('appUpdateDownload').onclick();
  assert.deepEqual(opened,[update.version,update.version]);
  assert.equal($('appUpdateDownload').disabled,true);
  assert.equal($('appUpdateDialog').open,true);
});
