'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {monitorDecoder,parseMonitorEvent,startWechatMonitor}=require('../src/wechat/wechat-monitor');
test('native v2 routes the session; v1 and session-only events fall back to general refresh',()=>{
  assert.deepEqual(parseMonitorEvent('{"version":2,"kind":"message_change","session_id":"abc@chatroom"}'),{chatId:'abc@chatroom'});
  assert.deepEqual(parseMonitorEvent('{"db":"/local/message_0.db-wal","session_id":"untrusted"}'),{});
  assert.deepEqual(parseMonitorEvent('{"db":"session.db"}'),{});
  assert.equal(parseMonitorEvent('{"table":"Contact"}'),null);
  const events=[],feed=monitorDecoder(e=>events.push(e));
  const bytes=Buffer.from('{"db":"/微信/message_0.db","extra":"}{"}\0{"version":2,"kind":"message_change","session_id":"abc@chatroom"}{"table":"Contact"}\n');
  for(const byte of bytes)feed(Buffer.from([byte]));
  assert.deepEqual(events,[{},{chatId:'abc@chatroom'}]);
});
test('native monitor connects, forwards sanitized changes and closes its worker on disconnect',async()=>{
  const events=[];let socket,stops=0;
  const monitor=startWechatMonitor({},event=>events.push(event),{
    makeReader:()=>({query:async name=>{assert.equal(name,'monitor-start');return {socket:'/tmp/fixture.sock'};},stop:async()=>{stops++;}}),
    verify:async()=>{},connect:()=>{socket=new EventEmitter();socket.destroy=()=>socket.emit('close');return socket;},
  });
  await new Promise(setImmediate);socket.emit('connect');assert.equal(monitor.isOnline(),true);
  socket.emit('data',Buffer.from('{"version":2,"kind":"message_change","session_id":"target","db":"/must-not-leave-main"}'));
  assert.deepEqual(events,[{chatId:'target'}]);
  await monitor.stop();assert.equal(stops,1);assert.equal(monitor.isOnline(),false);
  socket.emit('data',Buffer.from('{"db":"session.db"}'));assert.equal(events.length,1);
});
