'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {searchWebHistory}=require('../src/whatsapp/reader-web-history');
const {createVoiceReader,decodeWebAsset,imageAsset,audioFormat}=require('../src/whatsapp/reader-media');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64');

test('Web search works without cache and skips out-of-scope and out-of-range rows across pages',async()=>{
  const calls=[];
  const row=(id,from,timestamp)=>({id:{_serialized:id},from,timestamp});
  const client={async searchMessages(q,opts){calls.push([q,opts]);return opts.page===0?[row('new','42@g.us',900),row('foreign','22@g.us',120)]:[row('old','42@g.us',130)];}};
  const search=searchWebHistory({client,current:()=>client,q:'部署',chatId:'42@g.us',range:{from:100,until:200},pageSize:2,
    normalize:r=>({message:{id:r.id._serialized}})});
  const first=(await search.next()).value;assert.equal(first.hits.length,0);assert.equal(first.hasMore,true);
  const last=(await search.next()).value;assert.equal(last.hasMore,false);assert.equal(last.coverage.sourcePartial,true);assert.equal(last.hits[0].message.id,'old');
  assert.deepEqual(calls.map(([,o])=>[o.page,o.chatId]),[[0,'42@g.us'],[1,'42@g.us']]);
});

test('Reader media sniffs image bytes and voice uses the same bounded local transcription path',async()=>{
  assert.match(imageAsset(decodeWebAsset({data:png.toString('base64')},128,'image_too_large')).url,/^data:image\/png;base64,/);
  assert.throws(()=>imageAsset(Buffer.from('<svg/>')),{message:'image_format'});
  assert.throws(()=>decodeWebAsset({data:png.toString('base64')},8,'image_too_large'),{message:'image_too_large'});
  const bytes=Buffer.from('RIFF1234WAVE');assert.equal(audioFormat(bytes),'wav');
  const reader=createVoiceReader({resources:'fixture',load:async(id,chat)=>{assert.equal(id,'voice-1');assert.equal(chat,'chat-1');return bytes;},
    transcribe:async(resources,input,{extension})=>{assert.equal(resources,'fixture');assert.deepEqual(input,bytes);assert.equal(extension,'wav');return '测试文字';}});
  assert.deepEqual(await reader('voice-1','chat-1'),{text:'测试文字'});
});
