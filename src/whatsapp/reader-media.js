'use strict';
const fs=require('node:fs/promises');
const {constants}=require('node:fs');
const {spawn}=require('node:child_process');
const {imageMime,MAX_IMAGE}=require('../api/reader-evidence');
const {transcribeWechatVoice}=require('../wechat/wechat-transcribe');
const MAX_AUDIO=8*1024*1024, MAX_WAV=12*1024*1024;
const failure=code=>new Error(code);
function decodeWebAsset(asset,max,error){
  if(!asset)return null;
  const value=asset.data;
  if(typeof value!=='string'||!value.length)throw failure(error);
  if(value.length>Math.ceil(max/3)*4)throw failure(error);
  if(!/^[A-Za-z0-9+/]+={0,2}$/.test(value))throw failure(error);
  const bytes=Buffer.from(value,'base64');
  if(!bytes.length||bytes.length>max)throw failure(error);
  return bytes;
}
async function readLocalAsset(file,max,error){
  if(!file)return null;
  const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(err=>{
    if(['ENOENT','EACCES','EPERM','ELOOP'].includes(err.code))return null;
    throw err;
  });
  if(!handle)return null;
  try{
    const stat=await handle.stat();
    if(!stat.isFile()||!stat.size)return null;
    if(stat.size>max)throw failure(error);
    const bytes=Buffer.alloc(stat.size);let read=0;
    while(read<bytes.length){const part=await handle.read(bytes,read,bytes.length-read,read);if(!part.bytesRead)return null;read+=part.bytesRead;}
    return bytes;
  }finally{await handle.close();}
}
function imageAsset(bytes){
  if(!bytes)return null;
  if(bytes.length>MAX_IMAGE)throw failure('image_too_large');
  const mime=imageMime(bytes);
  if(!mime)throw failure('image_format');
  return {url:`data:${mime};base64,${bytes.toString('base64')}`};
}
function audioFormat(bytes){
  if(bytes.length<12)return null;
  if(bytes.toString('ascii',0,4)==='OggS')return 'ogg';
  if(bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WAVE')return 'wav';
  if(bytes.toString('ascii',4,8)==='ftyp')return 'mov';
  if(bytes.toString('ascii',0,3)==='ID3'||bytes[0]===255&&(bytes[1]&0xe0)===0xe0)return 'mp3';
  return null;
}
async function decodeVoice(bytes){
  if(!bytes)throw failure('voice_missing');
  if(bytes.length>MAX_AUDIO)throw failure('voice_too_large');
  const format=audioFormat(bytes);
  if(!format)throw failure('voice_format');
  // macOS Speech can read WAVE and system-supported MPEG audio containers.
  if(format!=='ogg')return {bytes,extension:{wav:'wav',mov:'m4a',mp3:'mp3'}[format]};
  let ffmpeg;
  for(const file of ['/opt/homebrew/bin/ffmpeg','/usr/local/bin/ffmpeg','/usr/bin/ffmpeg']){
    try{await fs.access(file,constants.X_OK);ffmpeg=file;break;}catch{}
  }
  if(!ffmpeg)throw failure('voice_decoder_unavailable');
  const wav=await new Promise((resolve,reject)=>{
    const child=spawn(ffmpeg,['-nostdin','-hide_banner','-loglevel','error','-protocol_whitelist','pipe','-threads','1','-f','ogg','-i','pipe:0','-map','0:a:0','-vn','-sn','-dn','-ac','1','-ar','16000','-c:a','pcm_s16le','-f','wav','pipe:1'],{stdio:['pipe','pipe','ignore']});
    const chunks=[];let total=0,reason;
    const timer=setTimeout(()=>{reason='voice_decode_timeout';child.kill('SIGKILL');},12000);timer.unref?.();
    child.stdout.on('data',chunk=>{total+=chunk.length;if(total>MAX_WAV){reason='voice_too_large';child.kill('SIGKILL');}else chunks.push(chunk);});
    child.stdin.on('error',()=>{});
    child.on('error',()=>{clearTimeout(timer);reject(failure('voice_decoder_unavailable'));});
    child.on('close',code=>{clearTimeout(timer);if(reason||code||total<=44)reject(failure(reason||'voice_decode_failed'));else resolve(Buffer.concat(chunks,total));});
    child.stdin.end(bytes);
  });
  return {bytes:wav,extension:'wav'};
}
function createVoiceReader({resources,available=()=>true,load,decode=decodeVoice,transcribe=transcribeWechatVoice}){
  return async(id,chatId)=>{
    if(!resources||!available())throw failure('voice_transcribe_unavailable');
    const source=await load(id,chatId);
    const {bytes,extension}=await decode(source);
    return {text:await transcribe(resources,bytes,{extension})};
  };
}
module.exports={MAX_AUDIO,decodeWebAsset,readLocalAsset,imageAsset,audioFormat,decodeVoice,createVoiceReader};
