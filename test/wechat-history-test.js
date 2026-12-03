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

  const typedRows = [
    { id: 'f1', type: 'document', timestamp: 100, senderId: 'u1', senderName: '刘训', body: '方案.docx', attachment: { name: '方案.docx', size: 102400 } },
    { id: 'm1', type: 'image', timestamp: 99, senderId: 'u2', senderName: '张三', hasMedia: true, body: '' },
    { id: 'l1', type: 'structured', timestamp: 98, senderId: 'u1', senderName: '刘训', rich: { kind: 'share', label: '链接', title: '文档站点', url: 'https://docs.example.test' }, body: '文档站点' },
    { id: 'l2', type: 'chat', timestamp: 97, senderId: 'u2', senderName: '张三', body: '请看 https://status.example.test/run' },
    { id: 'mu1', type: 'structured', timestamp: 96, senderId: 'u1', senderName: '刘训', rich: { kind: 'music', label: '音乐', title: '晴天', publisher: 'QQ音乐' }, body: '晴天' },
    { id: 'mp1', type: 'structured', timestamp: 95, senderId: 'u2', senderName: '张三', rich: { kind: 'miniProgram', label: '小程序', title: '日程助手', publisher: '日程' }, body: '日程助手' },
    { id: 'ch1', type: 'structured', timestamp: 94, senderId: 'u1', senderName: '刘训', rich: { kind: 'channel', label: '视频号', title: '发布会回放', publisher: '云团队' }, body: '发布会回放' },
  ];
  const runFilter = async (filters, input = '') => (await searchWechatWorkspace({
    chats: [{ id: 'g@chatroom', name: '攻坚组', isGroup: true }],
    input,
    filters,
    account: false,
    async *readPages() { yield typedRows; },
  }).next()).value.hits.map((h) => h.message.id);
  assert.deepEqual(await runFilter({ category: 'files' }), ['f1']);
  assert.deepEqual(await runFilter({ category: 'media' }), ['m1']);
  assert.deepEqual(await runFilter({ category: 'links' }), ['l1', 'l2']);
  assert.deepEqual(await runFilter({ category: 'music' }), ['mu1']);
  assert.deepEqual(await runFilter({ category: 'miniPrograms' }), ['mp1']);
  assert.deepEqual(await runFilter({ category: 'channels' }), ['ch1']);
  assert.deepEqual(await runFilter({ category: 'all', memberId: 'u1' }), ['f1', 'l1', 'mu1', 'ch1']);
  assert.deepEqual(await runFilter({ category: 'files', memberId: 'u1' }), ['f1']);
  console.log('WeChat history passed: deep pages, summary bounds, time filtering, partial and canceled reads.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
