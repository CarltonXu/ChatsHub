'use strict';
const fs=require('node:fs/promises');
const {createConnection}=require('node:net');
const {StringDecoder}=require('node:string_decoder');
const {createWechatReader}=require('./wechat-reader');

function parseMonitorEvent(raw) {
  let event;
  try{event=JSON.parse(raw);}catch{return null;}
  if(!event||typeof event!=='object'||Array.isArray(event))return null;
  const session=typeof event.session_id==='string'?event.session_id.trim():'';
  if(event.version===2&&event.kind==='message_change'&&/^[\w@.-]{1,128}$/u.test(session))return {chatId:session};
  const basename=value=>typeof value==='string'?value.trim().toLowerCase().split(/[/\\]/).at(-1).replace(/-(?:wal|shm)$/,''):'';
  const db=basename(event.db), table=basename(event.table);
  if(!db&&!table)return {};
  if([db,table].some(name=>/^(?:(?:biz_)?message|msg|session)(?:_|\.|$)/.test(name)))return {};
  return null;
}

// Supports split UTF-8, newline/NUL frames and immediately adjacent objects.
function monitorDecoder(emit) {
  const decoder=new StringDecoder('utf8');
  let frame='',depth=0,quoted=false,escaped=false;
  return bytes=>{
    for(const char of decoder.write(bytes)){
      if(!depth){if(char!=='{')continue;depth=1;frame='{';quoted=escaped=false;continue;}
      frame+=char;
      if(frame.length>65536){depth=0;frame='';continue;}
      if(quoted){if(escaped)escaped=false;else if(char==='\\')escaped=true;else if(char==='"')quoted=false;}
      else if(char==='"')quoted=true;
      else if(char==='{')depth++;
      else if(char==='}'&&!--depth){const event=parseMonitorEvent(frame);frame='';if(event)emit(event);}
      else if(char==='\0'){depth=0;frame='';}
    }
  };
}

async function verifySocket(file) {
  if(typeof file!=='string'||!file.startsWith('/')||file.includes('\0')||Buffer.byteLength(file)>103)throw new Error('monitor_socket');
  const state=await fs.lstat(file);
  if(!state.isSocket()||(typeof process.getuid==='function'&&state.uid!==process.getuid()))throw new Error('monitor_socket');
}

// Separate worker: socket startup/reconnect never occupies the interactive DB reader.
function startWechatMonitor(options,notify,{makeReader=createWechatReader,connect=createConnection,verify=verifySocket,retryMs=3000}={}){
  let worker,socket,timer,closed=false,online=false,job=null;
  function retry(delay=retryMs){
    online=false;
    if(!closed&&!timer){timer=setTimeout(()=>{timer=null;void launch();},delay);timer.unref?.();}
  }
  async function boot(){
    const reader=worker=makeReader(options);
    try{
      const result=await reader.query('monitor-start');
      await verify(result.socket);
      if(closed)return;
      const transport=socket=connect(result.socket);
      transport.on('connect',()=>{if(!closed&&socket===transport)online=true;});
      transport.on('data',monitorDecoder(event=>{if(!closed&&socket===transport)notify(event);}));
      transport.on('error',()=>transport.destroy());
      transport.once('close',()=>{
        if(socket!==transport)return;
        socket=null;online=false;
        if(!closed&&worker===reader){worker=null;void reader.stop().finally(retry);}
      });
      transport.unref?.();
    }catch{
      if(worker===reader){worker=null;await reader.stop();}
      retry(Math.max(15000,retryMs));
    }
  }
  function launch(){if(!closed&&!job)job=boot().finally(()=>{job=null;});return job;}
  void launch();
  return {isOnline:()=>online,stop:async()=>{
    closed=true;online=false;clearTimeout(timer);
    const transport=socket;socket=null;transport?.destroy();
    await worker?.stop();await job;
  }};
}
module.exports={startWechatMonitor,parseMonitorEvent,monitorDecoder};
