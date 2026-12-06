'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const { createHash,createCipheriv }=require('node:crypto');
const { registerWechat }=require('../src/wechat/wechat-ipc');
const { createWechatSource }=require('../src/wechat/wechat-source');
const { createSourceRegistry }=require('../src/api/source-registry');
const { openWechatCredentials }=require('../src/wechat/wechat-credentials');
const { openWechatMediaCredentials }=require('../src/wechat/wechat-media-credentials');
const { imageLocator }=require('../src/wechat/wechat-image');

async function main() {
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-settings-'));
  try {
    const root=await fs.realpath(temp), dir=path.join(root,'fixture'), session=path.join(dir,'db_storage','session','session.db');
    await fs.mkdir(path.dirname(session),{recursive:true}); await fs.writeFile(session,'fixture');
    await fs.writeFile(path.join(root,'wechat-reader'),'',{mode:0o700});
    const dbKey='a1'.repeat(32), candidate={aes:'1234567890123456',xor:'64'};
    const ts=1760000000, date=new Date(ts*1000), month=`${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}`;
    const team='team@chatroom', plain='plain', missing='missing', blank='blank';
    const filename='12ab34cd', ordinary='c'.repeat(32), absent='d'.repeat(32);
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ4sAAAAASUVORK5CYII=','base64');
    const dataUrl=`data:image/png;base64,${png.toString('base64')}`;
    const cipher=createCipheriv('aes-128-ecb',Buffer.from(candidate.aes),null), header=Buffer.alloc(15);
    Buffer.from('070856320807','hex').copy(header);
    header.writeUInt32LE(18,6); header.writeUInt32LE(6,10);
    const crypt=Buffer.concat([header,cipher.update(png.subarray(0,18)),cipher.final(),png.subarray(18,-6),Buffer.from(png.subarray(-6).map((v)=>v^64))]);
    const saveImage=async(chat,name,bytes)=>{
      const folder=path.join(dir,'msg','attach',createHash('md5').update(chat).digest('hex'),month,'Img');
      await fs.mkdir(folder,{recursive:true}); await fs.writeFile(path.join(folder,name+'.dat'),bytes);
    };
    await saveImage(team,filename,crypt); await saveImage(plain,ordinary,png);
    const row=(fields)=>({local_type:3,create_time:ts,local_id:1,...fields});
    const reader=async(_r,_db,key,action,id)=>{
      assert.equal(key,dbKey);
      if (action==='sessions') return [team,plain,missing,blank].map((username)=>({username}));
      if (action==='messages') return {
        [team]:[row({packed_info_data:`${filename}_h_M.dat`})], [plain]:[row({message_content:`<img cdnthumbmd5="${ordinary}"/>`})],
        [missing]:[row({message_content:`<img md5="${absent}"/>`})], [blank]:[],
      }[id] || [];
      return {};
    };
    assert.deepEqual(imageLocator(row({message_content:`<img cdnthumbmd5="${ordinary}"/>`}),ts,plain).identities,[ordinary]);
    assert.deepEqual(imageLocator(row({datName:`foo/${filename}.t.dat`}),ts,team).identities,[filename]);
    const storage={isEncryptionAvailable:()=>true,encryptString:(s)=>Buffer.from(s),decryptString:(b)=>b.toString()};
    const credentials=openWechatCredentials(path.join(root,'test-config.json'),storage);
    const media=openWechatMediaCredentials(path.join(root,'keys'),storage);
    credentials.remember(dir,dbKey);
    const create=()=>{
      const handlers=new Map(),registry=createSourceRegistry();
      const frame={}, webContents={mainFrame:frame}, event={sender:webContents,senderFrame:frame};
      const app=registerWechat({ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},resources:root,credentials,mediaCredentials:media,registry,
        validateMediaSample:(url)=>url===dataUrl,openSource:async(opts)=>{
          if(opts.key!==dbKey) throw new Error('db_open_failed');
          return createWechatSource({...opts,reader});
        }, dialog:{},window:()=>({webContents})});
      return { app,registry,call:(name,...args)=>handlers.get('bridge:wx-'+name)(event,...args) };
    };
    const {app,call,registry}=create(); await app.restore();
    try {
      const before=await call('account-status'), connectionId=before.connectionId;
      assert.equal(before.directory,dir); assert.equal(before.account,'fixture');
      assert.equal((await call('account-health')).total,4);
      assert.equal((await call('media-chats',connectionId)).chats.length,4);
      const test=(chatId,keys={})=>call('image-test',{connectionId,chatId,...keys});
      assert.equal((await test(blank)).code,'image_no_message');
      assert.equal((await test(missing)).code,'image_missing');
      assert.equal((await test(team)).code,'image_key_required');
      assert.equal((await test(team,{...candidate,xor:'22'})).code,'image_key_invalid');
      const readable=await test(plain);
      assert.equal(readable.url,dataUrl); assert.equal(readable.encrypted,false); assert.equal(readable.token,undefined);
      assert.equal((await test(plain,candidate)).code,'image_plain_sample');
      const result=await test(team,candidate);
      assert.equal(result.url,dataUrl); assert.equal(result.encrypted,true); assert.equal(result.via,'attachment');
      assert.doesNotMatch(JSON.stringify(result),new RegExp(candidate.aes)); assert.equal(media.saved(dir),false);
      const save=(chatId,token,sessionId=connectionId)=>call('image-save',{connectionId:sessionId,chatId,token});
      assert.equal((await save(plain,result.token)).ok,false); assert.equal((await save(team,result.token,'other')).ok,false);
      assert.equal((await save(team,result.token)).ok,true); assert.equal((await save(team,result.token)).ok,false);
      assert.equal(media.saved(dir),true); assert.equal((await test(team)).encrypted,true);
      const rejectedKey = 'b1'.repeat(32);
      const rejected = await call('db-key',{action:'test',key:rejectedKey});
      assert.equal(rejected.ok,false);
      assert.equal(rejected.code,'db_open_failed');
      assert.match(rejected.error,/db_open_failed/);
      assert.ok(!JSON.stringify(rejected).includes(rejectedKey));
      const verified=await call('db-key',{action:'test',key:dbKey});
      assert.equal(verified.ok,true); assert.doesNotMatch(JSON.stringify(verified),new RegExp(dbKey));
      assert.equal((await call('account-status')).connectionId,connectionId,'test must not switch the live source');
      assert.equal((await call('db-key',{action:'save',token:verified.token})).ok,true);
      assert.notEqual((await call('account-status')).connectionId,connectionId);
      assert.deepEqual(registry.list(),[]);
      assert.equal((await call('account-autoconnect',false)).autoConnect,false);
    } finally { await app.stop(); }
    const next=create(); await next.app.restore(); assert.equal((await next.call('account-status')).connected,false);
    await next.app.stop();
  } finally { await fs.rm(temp,{recursive:true,force:true}); }
  console.log('WeChat settings: message-scoped media proof, safe save, database validation, restore toggle and no implicit sharing.');
}
main().catch((e)=>{console.error(e);process.exitCode=1;});
