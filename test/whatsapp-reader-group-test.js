'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createWebGroupReader}=require('../src/whatsapp/reader-group');
const group='123@g.us';

test('Web Reader reads only the requested group roster, with contact names and no extraneous fields',async()=>{
  let seen;
  const client={
    async getChatById(id){seen=id;return {id:{_serialized:group},isGroup:true,participants:[
      {id:{_serialized:'2@lid'},name:'Second',isAdmin:true},{id:{_serialized:'1@c.us'}},{id:'1@c.us'},{id:'not a member'}]};},
    async getContacts(){return [{id:{_serialized:'1@c.us'},name:'First',number:'private'},{id:{_serialized:'9@c.us'},name:'Not a member'}];},
  };
  const read=createWebGroupReader({currentClient:()=>client});
  assert.deepEqual(await read(group),{ok:true,scope:'web_group_metadata',members:[{id:'1@c.us',name:'First'},{id:'2@lid',name:'Second'}]});
  assert.equal(seen,group);
  assert.deepEqual(await read('123@c.us'),{ok:false,error:'not_a_group'});
  assert.deepEqual(await read('456@g.us'),{ok:false,error:'chat_not_found'});
});

test('Web roster distinguishes unavailable, busy, and source switch',async()=>{
  let release;
  let client={getChatById:()=>new Promise(resolve=>{release=resolve;})};
  const read=createWebGroupReader({currentClient:()=>client});
  const first=read(group);
  assert.deepEqual(await read(group),{ok:false,error:'source_busy'});
  client={async getChatById(){return {id:{_serialized:group},isGroup:true};}};
  release({id:{_serialized:group},isGroup:true,participants:[{id:'1@c.us'}]});
  assert.deepEqual(await first,{ok:false,error:'source_changed'});
  assert.deepEqual(await read(group),{ok:false,error:'group_snapshot_unavailable'});
});
