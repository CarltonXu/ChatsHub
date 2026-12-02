'use strict';
const assert = require('node:assert/strict');
const { searchWechatWorkspace, readWechatSummaryHistory } = require('../src/wechat/wechat-history');

async function main() {
  const rows = Array.from({ length: 1600 }, (_, i) => ({ id: `msg${i}`, timestamp: 10000 - i,
    body: i === 230 || i === 1590 ? '目标原文' : '普通消息', senderName: i === 300 ? '目标发言人' : '甲' }));
  const read = async (id, size, offset) => {
    assert.equal(id, 'demo');
    return { ok: true, messages: rows.slice(offset, offset + size).reverse(), nextOffset: offset + size < rows.length ? offset + size : null };
  };
  const progress = [];
  const summary = await readWechatSummaryHistory(read, 'demo', { from: 9770, until: 9772 }, 3000, (n) => progress.push(n));
  assert.deepEqual(summary.messages.map((m) => m.id), ['msg229', 'msg230']);
  assert.equal(summary.reason, '');
  assert.equal(progress.at(-1), 2);
  const partial = await readWechatSummaryHistory(read, 'demo', { all: true }, 300, () => {});
  assert.equal(partial.messages.length, 300);
  assert.match(partial.reason, /上限/);

  const abort=new AbortController();
  const canceled=searchWechatWorkspace({chats:[{id:'demo'}],input:'目标',signal:abort.signal,async *readPages(){abort.abort();yield rows;}});
  await assert.rejects(canceled.next(),{name:'AbortError'});
  const interrupted=searchWechatWorkspace({chats:[{id:'demo'},{id:'bad'}],input:'目标',async *readPages(id){
    if(id==='bad')throw new Error('fixture');
    yield rows.slice(0,320);
  }});
  const issue=(await interrupted.next()).value;
  assert.deepEqual(issue.hits.map(h=>h.message.id),['msg230','msg300']);
  assert.equal(issue.coverage.failedConversations,1);
  assert.equal(issue.coverage.scanned,320);

  const fixtureChats=Array.from({length:50},(_,i)=>({id:String(i),name:i===48?'目标联系人':`会话${i}`}));
  let visited=0;const updates=[];
  const full=searchWechatWorkspace({chats:fixtureChats,input:'目标',pageSize:1,progress:p=>updates.push(p),async *readPages(id){
    visited++;
    for(let j=0;j<3;j++)yield Array.from({length:64},(_,i)=>({id:`${j}-${i}`,body:id==='49'&&j===2&&i===63?'x'.repeat(620)+'目标原文':'普通',timestamp:10000-i}));
  }});
  const person=(await full.next()).value;
  assert.deepEqual(person.hits.map(h=>h.kind),['conversation']);assert.equal(person.hits[0].conversation.id,'48');
  const message=(await full.next()).value;
  assert.equal(message.hits[0].conversation.id,'49');assert.match(message.hits[0].message.body,/目标原文/);
  const end=(await full.next()).value;
  assert.equal(end.hasMore,false);assert.equal(end.coverage.scanned,50*3*64);
  assert.equal(end.coverage.finishedConversations,50);assert.equal(visited,50);
  assert.ok(updates.some(p=>p.preview.some(h=>h.kind==='message')));
  const deep=searchWechatWorkspace({chats:[fixtureChats[0]],input:'目标',account:false,async *readPages(){
    for(let j=0;j<35;j++)yield Array.from({length:64},(_,i)=>({id:`${j}-${i}`,senderName:j===34&&i===63?'目标成员':'甲'}));
  }});
  const deepPage=(await deep.next()).value;
  assert.equal(deepPage.hasMore,false);assert.equal(deepPage.coverage.scanned,2240);
  assert.equal(deepPage.hits[0].message.senderName,'目标成员');
  console.log('WeChat history passed: deep pages, summary bounds, time filtering, partial and canceled reads.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
