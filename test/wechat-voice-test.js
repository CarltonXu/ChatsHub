'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {encode}=require('../vendor/silk-wasm');
const {parseReaderJSON}=require('../src/wechat/wechat-reader');
const {voiceDuration,voiceRecord,isVoiceReference,readVoice,decodeVoiceInWorker}=require('../src/wechat/wechat-voice');
const {createWechatSource}=require('../src/wechat/wechat-source');
const {registerWechat}=require('../src/wechat/wechat-ipc');
test('WeChat duration metadata and full signed voice identifiers',()=>{
  assert.equal(voiceDuration('<msg><voicemsg voicelength="2000" /></msg>'),2000);
  assert.equal(voiceDuration('<voicemsg voicelength="999999"/>'),0);
  assert.deepEqual(voiceRecord({server_id:'9223372036854775807',local_id:5},'room',30),{chatId:'room',timestamp:30,server:'9223372036854775807',local:5});
  assert.deepEqual(voiceRecord({server_id:9007199254740992,chatsHubExactServerId:'9007199254740993',local_id:5},'room',30),{chatId:'room',timestamp:30,server:'9007199254740993',local:5});
  assert.equal(voiceRecord({server_id:9007199254740992},'room',30).server,'0');
  assert.equal(isVoiceReference({chatId:'room',timestamp:30,server:'9223372036854775807',local:0}),true);
  assert.equal(isVoiceReference({chatId:'room',timestamp:30,server:'0',local:5}),true);
  assert.equal(isVoiceReference({chatId:'room',timestamp:30,server:'0',local:0}),false);
  assert.equal(isVoiceReference({chatId:'',timestamp:30,server:'1',local:1}),false);
  assert.equal(isVoiceReference({chatId:'room',timestamp:0,server:'1',local:1}),false);
  assert.equal(isVoiceReference(['room']),false);
});
test('WeChat Silk decodes to Chromium-compatible mono PCM WAV in an isolated worker',async()=>{
  const pcm=Buffer.alloc(24000*2/5);
  for(let i=0;i<pcm.length/2;i++)pcm.writeInt16LE(Math.round(5000*Math.sin(2*Math.PI*i*440/24000)),i*2);
  const {data}=await encode(pcm,24000);const r=await decodeVoiceInWorker(Buffer.from(data));
  assert.equal(r.durationMs,200);assert.equal(r.wav.toString('ascii',0,4),'RIFF');assert.equal(r.wav.readUInt32LE(24),24000);
  assert.ok(r.wav.subarray(44).some(n=>n!==0));
  await assert.rejects(decodeVoiceInWorker(Buffer.from('not audio')),{message:'voice_format'});
});
test('voice sharded lookup stays on the account path and uses the exact message',async(t)=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-voice-')));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir=path.join(root,'db_storage','message');await fs.mkdir(dir,{recursive:true});await fs.writeFile(path.join(dir,'media_1.db'),'fixture');
  const outside=path.join(root,'outside.db');await fs.writeFile(outside,'fixture');await fs.symlink(outside,path.join(dir,'media_0.db'));
  const calls=[];
  const r=await readVoice(root,{chatId:'room',timestamp:12,local:3,server:'45'},async(...args)=>{calls.push(args);if(args[0]==='voice')return [{hex:'ffff'}];return [{hex:'0102'}];});
  assert.deepEqual(r,Buffer.from([1,2]));
  assert.deepEqual(calls,[['voice-shard','room',12,3,`45:${path.join(dir,'media_1.db')}`]]);

  await fs.writeFile(path.join(dir,'biz_media_0.db'),'fixture');
  const fallbackCalls=[];
  const r2=await readVoice(root,{chatId:'gh_news',timestamp:100,local:7,server:'55'},async(...args)=>{
    fallbackCalls.push(args);
    if(args[0]==='voice-shard-window'&&args[4]===`0:${path.join(dir,'biz_media_0.db')}`)return [{hex:'0203'}];
    return [];
  });
  assert.deepEqual(r2,Buffer.from([2,3]));
  assert.equal(fallbackCalls[0][0],'voice-shard');
  assert.equal(fallbackCalls[0][4],`55:${path.join(dir,'biz_media_0.db')}`);
  assert.ok(!fallbackCalls.some(([action])=>action==='voice'));

  const neg=parseReaderJSON('[{"server_id":-9223372036854775807,"local_id":2}]');
  assert.equal(neg[0].chatsHubExactServerId,'-9223372036854775807');
});
test('voiceRef bypasses the current-page cache and timestamp re-read in source and IPC',async(t)=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-voice-ref-')));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const db=path.join(root,'account_ab12','db_storage','session','session.db');
  await fs.mkdir(path.dirname(db),{recursive:true});await fs.writeFile(db,'fixture');
  const pcm=Buffer.alloc(24000*2/5);const {data}=await encode(pcm,24000);const silkHex=Buffer.from(data).toString('hex');
  const calls=[];
  const source=await createWechatSource({directory:path.join(root,'account_ab12'),direct:true,key:'a'.repeat(64),reader:async(_r,_db,_key,action,id,limit,offset,_acc,extra)=>{
    calls.push([action,id,limit,offset,extra]);
    if(action==='sessions')return [{username:'chat_a'}];
    if(action==='voice'&&id==='chat_a'&&extra==='9223372036854775807')return [{hex:silkHex}];
    return [];
  }});
  t.after(()=>source.stop());
  const voiceRef={chatId:'chat_a',timestamp:42,server:'9223372036854775807',local:9};
  const bytes=await source.voice('a'.repeat(32),'chat_a',42,voiceRef);
  assert.deepEqual(bytes,Buffer.from(data));
  assert.ok(!calls.some(([action])=>action==='messages'||action==='messages-range'),'voiceRef skips fuzzy timestamp message query');
  await assert.rejects(source.voice('b'.repeat(32),'chat_a',42,{...voiceRef,chatId:'other'}),{message:'voice_reference_missing'});

  const mainFrame={}, webContents={mainFrame}, win={webContents,isDestroyed:()=>false};
  const event={sender:webContents,senderFrame:mainFrame};
  const voiceCalls=[];
  const ipc2Handlers=new Map();
  const fakeSource={
    ready:()=>true,mediaAccount:()=>path.join(root,'account_ab12'),hasImageKeys:()=>false,imageVerified:()=>false,
    stop:async()=>{},voice:async(...args)=>{voiceCalls.push(args);return Buffer.from(data);},
  };
  const ipc2=registerWechat({
    ipcMain:{handle:(name,fn)=>ipc2Handlers.set(name,fn)},
    window:()=>win,
    resources:root,
    registry:{register:()=>()=>{}},
    openSource:async()=>fakeSource,
    credentials:{available:()=>true,saved:()=>true,autoConnect:()=>true,read:()=>({directory:path.join(root,'account_ab12'),key:'a'.repeat(64)})},
  });
  t.after(()=>ipc2.stop());
  await fs.writeFile(path.join(root,'wechat-reader'),'fixture');await fs.chmod(path.join(root,'wechat-reader'),0o755);
  const reconnected=await ipc2Handlers.get('bridge:wx-reconnect')(event);
  assert.equal(reconnected.ok,true);
  const invalid=await ipc2Handlers.get('bridge:wx-voice')(event,{id:'a'.repeat(32),chatId:'chat_a',connectionId:reconnected.connectionId,action:'play',timestamp:42,voiceRef:{...voiceRef,chatId:'other'}});
  assert.equal(invalid.ok,false);
  const played=await ipc2Handlers.get('bridge:wx-voice')(event,{id:'a'.repeat(32),chatId:'chat_a',connectionId:reconnected.connectionId,action:'play',timestamp:42,voiceRef});
  assert.equal(played.ok,true);assert.match(played.url,/^data:audio\/wav;base64,/);
  assert.deepEqual(voiceCalls,[['a'.repeat(32),'chat_a',42,voiceRef]]);
});
