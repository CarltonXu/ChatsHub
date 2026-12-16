'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {encode}=require('../vendor/silk-wasm');
const {voiceDuration,voiceRecord,readVoice,decodeVoiceInWorker}=require('../src/wechat/wechat-voice');
test('WeChat duration metadata and full signed voice identifiers',()=>{
  assert.equal(voiceDuration('<msg><voicemsg voicelength="2000" /></msg>'),2000);
  assert.equal(voiceDuration('<voicemsg voicelength="999999"/>'),0);
  assert.deepEqual(voiceRecord({server_id:'9223372036854775807',local_id:5},'room',30),{chatId:'room',timestamp:30,server:'9223372036854775807',local:5});
  assert.deepEqual(voiceRecord({server_id:9007199254740992,chatsHubExactServerId:'9007199254740993',local_id:5},'room',30),{chatId:'room',timestamp:30,server:'9007199254740993',local:5});
  assert.equal(voiceRecord({server_id:9007199254740992},'room',30).server,'0');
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
  const r=await readVoice(root,{chatId:'room',timestamp:12,local:3,server:'45'},async(...args)=>{calls.push(args);if(args[0]==='voice')throw new Error('db_read_failed');return [{hex:'0102'}];});
  assert.deepEqual(r,Buffer.from([1,2]));
  assert.deepEqual(calls,[['voice','room',12,3,'45'],['voice-shard','room',12,3,`45:${path.join(dir,'media_1.db')}`]]);
});
