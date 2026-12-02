'use strict';
const http=require('node:http');
const {isIP}=require('node:net');
const express=require('express');
const {mountSourceRoutes}=require('./source-registry');
const {createAuditMiddleware}=require('./api-audit');
const READER_GATEWAY_PORT=16132;

function vpnOrigin(value){
  if(typeof value!=='string'||value.length>256)return null;
  const match=/^https:\/\/([a-z0-9.-]+)(?::([0-9]{1,5}))?\/?$/i.exec(value.trim());
  if(!match||!match[1].split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))||!match[1].includes('.'))return null;
  try{
    const url=new URL(value.trim());
    if(isIP(url.hostname)||url.hostname.endsWith('.localhost'))return null;
    return url.origin;
  }catch{return null;}
}

async function startReaderGateway({origin,port=READER_GATEWAY_PORT,token,registry,reader,version,audit,auditCapture}){
  const baseUrl=vpnOrigin(origin);
  if(!baseUrl||!reader)throw new Error('Reader 私有代理配置无效。');
  const app=express();
  app.disable('x-powered-by');
  app.set('case sensitive routing',true);
  if(audit)app.use(createAuditMiddleware(audit,registry,{capture:auditCapture,secret:typeof token==='function'?token:()=>token,proxy:true}));
  app.get('/health',(_req,res)=>res.set('Cache-Control','no-store').json({
    ok:true,readerReady:registry.list().some(source=>source.ready),service:'chatshub',apiVersion:2,version,skill:reader.manifest,baseUrl,
  }));
  mountSourceRoutes(app,{token,registry,reader:{...reader,baseUrl},version,baseUrl,
    jsonParser:express.json({limit:'16kb'}),access:'vpn_proxy_read_only'});
  app.use((_req,res)=>res.status(404).json({ok:false,error:'not_found'}));
  const server=http.createServer(app);
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(port,'127.0.0.1',()=>{server.removeListener('error',reject);resolve();});
  });
  return {origin:baseUrl,port:server.address().port,close:()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections?.();})};
}
module.exports={vpnOrigin,startReaderGateway,READER_GATEWAY_PORT};
