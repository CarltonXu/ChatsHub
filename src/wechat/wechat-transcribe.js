'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const run=promisify(execFile);
async function transcribeWechatVoice(resources,wav){
  if(process.platform!=='darwin')throw new Error('voice_transcribe_unavailable');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-speech-'));
  try{
    const file=path.join(dir,'audio.wav');await fs.writeFile(file,wav,{mode:0o600,flag:'wx'});
    let output;
    try{output=await run(path.join(resources,'wechat-speech'),[file],{timeout:70000,maxBuffer:20000});}
    catch(e){throw new Error(e.killed?'voice_transcribe_timeout':e.code===3?'voice_transcribe_permission':e.code===4||e.code==='ENOENT'?'voice_transcribe_unavailable':'voice_transcribe_failed');}
    const text=output.stdout.trim();if(!text)throw new Error('voice_transcribe_failed');return text;
  }finally{await fs.rm(dir,{recursive:true,force:true}).catch(()=>{});}
}
module.exports={transcribeWechatVoice};
