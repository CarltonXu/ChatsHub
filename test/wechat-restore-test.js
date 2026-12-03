'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { registerWechat } = require('../src/wechat/wechat-ipc');
const { createSourceRegistry } = require('../src/api/source-registry');
const { openWechatCredentials } = require('../src/wechat/wechat-credentials');

async function main() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-restore-'));
  try {
    await fs.writeFile(path.join(directory,'wechat-reader'),'',{mode:0o700});
    const key = 'a4'.repeat(32), filename = path.join(directory,'saved.json');
    const storage = { isEncryptionAvailable:()=>true, encryptString:()=>Buffer.from('fixture'), decryptString:()=>key };
    const credentials = openWechatCredentials(filename,storage);
    let searchesClosed=0;
    const source = { ready:()=>true, stop:async()=>{}, conversations:async()=>({ok:true,chats:[{id:'room',name:'单聊'}]}), messages:async(id)=>({ok:true,messages:[{id,body:'测试消息'}]}),
      async *workspaceSearch(q,{chatId}){
        try{yield {ok:true,hasMore:true,hits:[{q,chatId}]};yield {ok:true,hasMore:false,hits:[]};}
        finally{searchesClosed++;}
      },messageWindow:async(chatId,timestamp,id)=>({ok:true,chatId,timestamp,targetId:id}) };
    const attach = (openSource, account = credentials) => {
      const calls = new Map(), updates = [], registry = createSourceRegistry();
      const frame = {}, webContents = { mainFrame: frame }, event = { sender: webContents, senderFrame: frame };
      const app = registerWechat({ipcMain:{handle:(key,fn)=>calls.set(key,fn)},dialog:{showMessageBox:async()=>({response:1})},window:()=>({webContents}),registry,credentials:account,
        resources:directory,openSource,onStatus:(status)=>updates.push(status)});
      return {app,updates,registry, invoke:(name,...args)=>calls.get(`bridge:wx-${name}`)(event,...args)};
    };
    const skipped=attach(()=>assert.fail('unsaved account must not be opened'));
    await skipped.app.restore();
    assert.equal(skipped.updates.length,0);
    credentials.remember(directory,key);
    const ready=attach(async(args)=>{ assert.deepEqual(args,{directory,key,resources:directory,direct:true}); return source; });
    await ready.app.restore();
    assert.deepEqual(ready.updates.map(({restoreState})=>restoreState),['connecting','restored']);
    const current = await ready.invoke('status');
    assert.equal(current.connected,true);
    assert.deepEqual(ready.registry.list(),[]);
    assert.doesNotMatch(JSON.stringify(ready.updates),new RegExp(key));
    assert.equal((await ready.invoke('chats',current.connectionId)).chats[0].id,'room');
    assert.equal((await ready.invoke('messages','room',0,current.connectionId)).messages[0].body,'测试消息');
    const input={scope:'conversation',id:'room',q:'关键词',requestId:'search-a',connectionId:current.connectionId};
    assert.equal((await ready.invoke('search',input)).hasMore,true);
    assert.equal((await ready.invoke('search',{...input,requestId:'stale',continue:true})).ok,false);
    assert.equal((await ready.invoke('search',{...input,continue:true})).hasMore,false);
    await new Promise(setImmediate);assert.equal(searchesClosed,1);
    const msg='a'.repeat(32);
    assert.equal((await ready.invoke('message-window',{connectionId:current.connectionId,id:msg,chatId:'room',timestamp:5})).targetId,msg);
    assert.equal((await ready.invoke('message-window',{connectionId:'wrong',id:msg,chatId:'room',timestamp:5})).code,'source_changed');
    assert.equal((await ready.invoke('chats','wrong')).code,'source_changed');
    assert.equal((await ready.invoke('messages','room',0,'wrong')).code,'source_changed');
    assert.equal((await ready.invoke('share',true,'wrong')).ok,false);
    assert.equal((await ready.invoke('share',true,current.connectionId)).shared,true);
    const [allowed] = ready.registry.list();
    assert.equal((await ready.registry.read(allowed.id,'messages','room')).ok,true);
    assert.equal((await ready.invoke('share',false,current.connectionId)).shared,false);
    assert.deepEqual(ready.registry.list(),[]);
    await assert.rejects(ready.registry.read(allowed.id,'messages','room'), {status:404});
    assert.equal((await ready.invoke('messages','room',0,current.connectionId)).ok,true);
    await ready.invoke('disconnect');
    await ready.app.restore();
    assert.equal((await ready.invoke('status')).connected,false,'do not reconnect again in the same launch');
    assert.equal(credentials.saved(),true);
    let accessAllowed=false;
    const denied=attach(async()=>{if(accessAllowed)return source;throw Object.assign(new Error('private path'),{code:'EACCES'});});
    await denied.app.restore();
    assert.equal(denied.updates.at(-1).restoreState,'failed');
    assert.equal(denied.updates.at(-1).permissionDenied,true);
    assert.match(denied.updates.at(-1).restoreError,/隐私设置/);
    assert.doesNotMatch(JSON.stringify(denied.updates),/private path/);
    assert.equal(credentials.saved(),true);
    accessAllowed=true;
    const recovered=await denied.invoke('recheck-access');
    assert.equal(recovered.ok,true);assert.equal(recovered.permissionDenied,false);assert.equal(recovered.connected,true);assert.equal(credentials.saved(),true);
    await denied.invoke('forget');
    assert.equal(credentials.saved(),false);
  } finally { await fs.rm(directory,{recursive:true,force:true}); }
  console.log('WeChat startup: saved-only restore, status transitions, no implicit API sharing, stale request rejection and actionable failure.');
}
main().catch((err)=>{console.error(err);process.exitCode=1;});
