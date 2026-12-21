'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {Worker}=require('node:worker_threads');
const RATE=24000, MAX_MS=180000, MAX_BYTES=1024**2;
const samePath=(a,b)=>Boolean(a&&b)&&(process.platform==='win32'?path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase():a===b);
function voiceDuration(content){
  const tag=/<voicemsg\b[^>]*>/i.exec(content.slice(0,8192))?.[0]||'';
  const n=Number(/\bvoicelength\s*=\s*["'](\d{1,7})["']/i.exec(tag)?.[1]);
  return n>0&&n<=MAX_MS?n:0;
}
function voiceRecord(row,chatId,timestamp){
  const pick=(names)=>names.map((n)=>row[n]).find(v=>v!=null);
  const raw=pick(['chatsHubExactServerId','server_id','serverId','svr_id','msg_svr_id','WCDB_CT_server_id']);
  const text=typeof raw==='string'||Number.isSafeInteger(raw)?String(raw):'';
  let server='0';
  if(/^-?[1-9]\d{0,18}$/.test(text)) { const n=BigInt(text);if(BigInt.asIntN(64,n)===n)server=text; }
  const local=Number(pick(['local_id','localId','id','WCDB_CT_local_id']));
  return {chatId,timestamp,server,local:Number.isInteger(local)&&local>0&&local<=2147483647?local:0};
}
function isVoiceReference(value){
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  if(typeof value.chatId!=='string'||!value.chatId||value.chatId.length>512)return false;
  if(!Number.isSafeInteger(value.timestamp)||value.timestamp<=0||value.timestamp>2147483647)return false;
  if(typeof value.server!=='string'||!/^(?:0|-?[1-9]\d{0,18})$/.test(value.server))return false;
  const n=BigInt(value.server);if(BigInt.asIntN(64,n)!==n)return false;
  if(!Number.isInteger(value.local)||value.local<0||value.local>2147483647)return false;
  return value.local>0||value.server!=='0';
}
async function readVoice(root, r, query){
  if(!r.timestamp||r.timestamp>2147483647||(!r.local&&r.server==='0'))throw new Error('voice_reference_missing');
  const parse=(rows)=>Array.isArray(rows)&&rows.length===1&&typeof rows[0]?.hex==='string'&&rows[0].hex.length<=MAX_BYTES*2&&/^(?:[a-f\d]{2})+$/i.test(rows[0].hex)?Buffer.from(rows[0].hex,'hex'):null;
  const attempt=async(action,extra)=>{
    try{return parse(await query(action,r.chatId,r.timestamp,r.local,extra));}
    catch(e){if(e.message!=='db_read_failed')throw e;return null;}
  };
  const dir=path.join(root,'db_storage','message');
  const hasDir=samePath(await fs.realpath(dir).catch(()=>null),dir);
  let shards=[];
  if(hasDir){
    const entries=await fs.readdir(dir,{withFileTypes:true}).catch(()=>[]);
    const isBiz=String(r.chatId||'').startsWith('gh_');
    const all=entries
      .filter(x=>x.isFile()&&/^(?:biz_)?media(?:_\d+)?\.db$/i.test(x.name))
      .map(x=>x.name)
      .sort((a,b)=>{
        const aBiz=a.toLowerCase().startsWith('biz_')?0:1;
        const bBiz=b.toLowerCase().startsWith('biz_')?0:1;
        if(isBiz&&aBiz!==bBiz)return aBiz-bBiz;
        if(!isBiz&&aBiz!==bBiz)return bBiz-aBiz;
        return a.localeCompare(b,undefined,{numeric:true});
      })
      .slice(0,32);
    for(const shard of all){
      const file=path.join(dir,shard);
      if(samePath(await fs.realpath(file).catch(()=>null),file))shards.push(file);
    }
  }
  if(shards.length){
    // Strictly chat-scoped lookups across shards prevent wcdb_get_voice_data's
    // unscoped local_id / LIMIT 1 fallback from returning another chat's voice.
    if(r.server!=='0'){
      for(const file of shards){
        const value=await attempt('voice-shard',`${r.server}:${file}`);
        if(value)return value;
      }
    }
    if(r.local>0){
      for(const file of shards){
        const value=await attempt('voice-shard',`0:${file}`);
        if(value)return value;
      }
      for(const file of shards){
        const value=await attempt('voice-shard-window',`0:${file}`);
        if(value)return value;
      }
    }
    throw new Error('voice_missing');
  }
  const primary=await attempt('voice',r.server);if(primary)return primary;
  throw new Error('voice_missing');
}
function pcmWave(pcm){
  if(!pcm?.length || pcm.length%2 || pcm.length>RATE*2*MAX_MS/1000)throw new Error('voice_format');
  const h=Buffer.alloc(44);h.write('RIFF');h.writeUInt32LE(pcm.length+36,4);h.write('WAVEfmt ',8);h.writeUInt32LE(16,16);
  h.writeUInt16LE(1,20);h.writeUInt16LE(1,22);h.writeUInt32LE(RATE,24);h.writeUInt32LE(RATE*2,28);h.writeUInt16LE(2,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(pcm.length,40);
  return Buffer.concat([h,pcm]);
}
async function decodeVoice(bytes){
  const {decode}=require('../../vendor/silk-wasm');
  const start=bytes[0]===2?1:0;
  if(bytes.length>MAX_BYTES || bytes.toString('ascii',start,start+9)!=='#!SILK_V3')throw new Error('voice_format');
  let at=start+9,frames=0;
  while(at+2<=bytes.length){const n=bytes.readUInt16LE(at);at+=2;if(n===65535&&at===bytes.length)break;
    if(!n||at+n>bytes.length||++frames>MAX_MS/20)throw new Error('voice_format');at+=n;}
  if(at!==bytes.length||!frames)throw new Error('voice_format');
  const {data}=await decode(bytes,RATE);
  return {wav:pcmWave(data),durationMs:Math.round(data.length*1000/(RATE*2))};
}
function decodeVoiceInWorker(bytes){
  const file=path.join(__dirname,'wechat-voice-worker.js').replace(`${path.sep}app.asar${path.sep}`,`${path.sep}app.asar.unpacked${path.sep}`);
  return new Promise((resolve,reject)=>{
    const worker=new Worker(file,{workerData:bytes});
    const timer=setTimeout(()=>{void worker.terminate();reject(new Error('voice_decode_timeout'));},10000);
    worker.once('message',r=>{clearTimeout(timer);if(r.wav)resolve({wav:Buffer.from(r.wav),durationMs:r.durationMs});else reject(new Error(r.code));});
    worker.once('error',()=>{clearTimeout(timer);reject(new Error('voice_decode_failed'));});
    worker.once('exit',()=>{clearTimeout(timer);reject(new Error('voice_decode_failed'));});
  });
}
module.exports={voiceDuration,voiceRecord,isVoiceReference,readVoice,decodeVoice,decodeVoiceInWorker};
