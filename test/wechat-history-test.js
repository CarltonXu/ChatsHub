'use strict';
const assert = require('node:assert/strict');
const { searchWechatHistory, searchWechatAccount, searchWechatWorkspace, readWechatSummaryHistory } = require('../src/wechat/wechat-history');

async function main() {
  const rows = Array.from({ length: 1600 }, (_, i) => ({ id: `msg${i}`, timestamp: 10000 - i,
    body: i === 230 || i === 1590 ? '目标原文' : '普通消息', senderName: i === 300 ? '目标发言人' : '甲' }));
  const read = async (id, size, offset) => {
    assert.equal(id, 'demo');
    return { ok: true, messages: rows.slice(offset, offset + size).reverse(), nextOffset: offset + size < rows.length ? offset + size : null };
  };
  const result = await searchWechatHistory(read, 'demo', '目标');
  assert.deepEqual(result.messages.map((m) => m.id), ['msg230', 'msg300']);
  assert.equal(result.coverage.scanned, 1500);
  assert.equal(result.coverage.first, 8501);
  assert.equal(result.coverage.last, 10000);
  assert.equal(result.coverage.exhausted, false);
  assert.ok(result.coverage.reason.includes('上限'));
  await assert.rejects(searchWechatHistory(read, 'demo', ' '), /搜索词/);

  const progress = [];
  const summary = await readWechatSummaryHistory(read, 'demo', { from: 9770, until: 9772 }, 3000, (n) => progress.push(n));
  assert.deepEqual(summary.messages.map((m) => m.id), ['msg229', 'msg230']);
  assert.equal(summary.reason, '');
  assert.equal(progress.at(-1), 2);
  const partial = await readWechatSummaryHistory(read, 'demo', { all: true }, 300, () => {});
  assert.equal(partial.messages.length, 300);
  assert.match(partial.reason, /上限/);

  const abort = new AbortController();
  let queries = 0;
  await assert.rejects(searchWechatHistory(async (...args) => { queries++; const value = await read(...args); abort.abort(); return value; }, 'demo', '目标', abort.signal), /取消/);
  assert.equal(queries, 1);
  const interrupted = await searchWechatHistory(async (...args) => {
    if (args[2] >= 300) throw new Error('fixture');
    return read(...args);
  }, 'demo', '目标');
  assert.equal(interrupted.coverage.scanned, 300);
  assert.match(interrupted.coverage.reason, /部分/);
  assert.deepEqual(interrupted.messages.map((m) => m.id), ['msg230']);
  const accountList = async (limit, offset) => {
    assert.equal(limit, 30);
    assert.equal(offset, 0);
    return { ok: true, total: 4, chats: [{ id: 'one', name: '同名群' }, { id: 'two', name: '同名群' }, { id: 'bad', name: '无法读取' }], nextOffset: 3 };
  };
  const calls = [], accountProgress = [];
  const accountRead = async (id, size, offset) => {
    calls.push([id, offset]);
    if (id === 'bad') throw new Error('fixture bad chat');
    if (id === 'one') return { ok: true, messages: rows.slice(offset, offset + size), nextOffset: offset + size < 400 ? offset + size : null };
    return { ok: true, messages: [{ id: 'msg230', timestamp: 12000, body: '目标，同 ID，不同会话' }], nextOffset: null };
  };
  const across = await searchWechatAccount(accountList, accountRead, '目标', undefined, (p) => accountProgress.push(p));
  assert.deepEqual(calls.slice(0, 4), [['one', 0], ['two', 0], ['bad', 0], ['one', 150]], 'round-robin checks other conversations before deeper pages');
  assert.deepEqual(across.hits.map((x) => x.conversation.id), ['two', 'one', 'one']);
  assert.equal(across.hits[0].message.id, across.hits[1].message.id);
  assert.equal(across.coverage.checkedConversations, 2);
  assert.equal(across.coverage.totalConversations, 4);
  assert.equal(across.coverage.failedConversations, 1);
  assert.equal(across.coverage.exhausted, false);
  assert.match(across.coverage.reason, /未能完整读取/);
  assert.deepEqual(accountProgress.at(-1), { checked: 2, scanned: 451 });
  const complete = await searchWechatAccount(async () => ({ ok: true, chats: [{ id: 'two' }], total: 1 }), accountRead, 'not-found');
  assert.equal(complete.coverage.exhausted, true);
  assert.equal(complete.coverage.matches, 0);
  const capped = await searchWechatAccount(async () => ({ ok: true, chats: [{ id: 'long' }], total: 1 }), async (_id, size, offset) => ({
    ok: true, messages: Array.from({ length: size }, (_, j) => ({ id: `msg${offset+j}`, body: '目标', timestamp: 9999 - offset - j })), nextOffset: offset + size,
  }), '目标');
  assert.equal(capped.coverage.scanned, 4500);
  assert.equal(capped.hits.length, 100);
  assert.match(capped.coverage.reason, /上限/);
  const controller = new AbortController();
  await assert.rejects(searchWechatAccount(accountList, accountRead, '目标', controller.signal, () => controller.abort()), /取消/);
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
  console.log('WeChat history passed: previous pages, limits, time filtering, partial and canceled reads.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
