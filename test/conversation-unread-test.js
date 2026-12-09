'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createConversationUnread, unreadSnapshot, coversUnreadSnapshot, atUnreadEdge, createConversationSourceNotices } = require('../renderer/conversation-unread');
const row = (count, time = 100, id = 'chat', lastMessageId = '') => ({ id, unreadCount:count, lastMessageTime:time, lastMessageId });
const storage = () => {
  const data = new Map();
  return () => ({ getItem:(key) => data.get(key), setItem:(key,value) => data.set(key,value) });
};

test('native totals become local unread increments and survive refresh/restart without crossing accounts', () => {
  const disk = storage();
  const a = createConversationUnread(disk), scope = 'wechat:alice';
  const initial = row(105);
  assert.equal(a.count(scope,initial),105);
  assert.equal(a.read(scope,unreadSnapshot(initial),initial),true);
  assert.equal(a.count(scope,initial),0);
  const b = createConversationUnread(disk);
  const twoMore = row(107,102);
  b.observe(scope,[twoMore]);
  assert.equal(b.count(scope,twoMore),2);
  assert.equal(b.count('wechat:bob',twoMore),107);
  assert.equal(b.count('whatsapp:alice',twoMore),107);
  assert.equal(b.count(scope,row(undefined)),0);
});

test('native counter resets are observed and outdated pages cannot clear a new badge', () => {
  const meter = createConversationUnread(storage());
  const scope = 'wechat:one';
  const first = row(12,100), newer = row(13,101);
  assert.equal(meter.read(scope,unreadSnapshot(first),newer),false);
  assert.equal(meter.read(scope,unreadSnapshot(first),first),true);
  meter.observe(scope,[row(0,90)]); // Older cache must not resurrect an old total.
  assert.equal(meter.count(scope,first),0);
  meter.observe(scope,[row(0,100)]);
  assert.equal(meter.count(scope,row(1,101)),1);
  assert.equal(meter.read(scope,unreadSnapshot(newer),newer),true);
  meter.observe(scope,[row(2,110)]); // Native read/reset plus a new arrival.
  assert.equal(meter.count(scope,row(2,110)),2);
  assert.equal(meter.read(scope,unreadSnapshot(row(2,110)),row(2,110)),true);
  meter.observe(scope,[row(1,110)]); // Partial read without a newer message.
  assert.equal(meter.count(scope,row(1,110)),0);
  assert.equal(meter.count(scope,row(2,111)),1);
});

test('only a focused latest-message view with coverage can acknowledge unread messages', () => {
  const visible = { visible:true, focused:true, blocked:false, historical:false, filtered:false, height:300, below:4 };
  assert.equal(atUnreadEdge(visible),true);
  for (const patch of [{visible:false},{focused:false},{blocked:true},{historical:true},{filtered:'query'},{height:0},{below:33}])
    assert.equal(atUnreadEdge({ ...visible,...patch }),false);
  assert.equal(coversUnreadSnapshot(unreadSnapshot(row(3)),[]),false);
  assert.equal(coversUnreadSnapshot(unreadSnapshot(row(3)),[{timestamp:99}]),false);
  assert.equal(coversUnreadSnapshot(unreadSnapshot(row(3)),[{timestamp:100}]),true);
  const exact = unreadSnapshot(row(3,100,'chat','latest'));
  assert.equal(coversUnreadSnapshot(exact,[{id:'other',timestamp:100}]),false);
  assert.equal(coversUnreadSnapshot(exact,[{id:'latest',timestamp:100}]),true);
});

test('unread reconciliation accepts a proven WeChat server identity and handles local clear plus a same-count arrival', () => {
  const meter = createConversationUnread(storage());
  const scope = 'wechat:test';
  const before = { ...row(108, 100), lastMessageKey: 'one', lastMessageIdentity: 'local', lastMessageServerIdentity: 'server' };
  const sample = unreadSnapshot(before);
  assert.equal(coversUnreadSnapshot(sample, [{ timestamp: 100, recallIdentity: { server: 'server' } }]), true);
  assert.equal(coversUnreadSnapshot(sample, [{ timestamp: 100, recallIdentity: { server: 'other' } }]), false);
  assert.equal(coversUnreadSnapshot(sample, [{ timestamp: 101 }]), true);
  meter.readAll(scope, [before]);
  assert.equal(meter.count(scope, before), 0);
  assert.equal(meter.count('whatsapp:test', before), 108);
  const next = { ...before, lastMessageKey: 'two' };
  assert.equal(meter.count(scope, next), 1);
  assert.equal(meter.read(scope, unreadSnapshot(next), next), true);
  assert.equal(meter.count(scope, next), 0);
});

test('source notices ignore initial history and own messages, then rearm after switching', () => {
  const notices = createConversationSourceNotices();
  notices.observe('wechat', [row(3)]);
  assert.equal(notices.has('wechat'), false);
  notices.observe('wechat', [row(0, 101)]);
  assert.equal(notices.has('wechat'), false);
  notices.observe('wechat', [row(1, 102)]);
  assert.equal(notices.has('wechat'), true);
  notices.select('wechat');
  assert.equal(notices.has('wechat'), false);
  notices.observe('wechat', [row(2, 103)]);
  assert.equal(notices.has('wechat'), false);
  notices.observe('whatsapp', [row(0, 100, 'chat', 'first')]);
  notices.observe('whatsapp', [{ ...row(0, 101, 'chat', 'sent'), lastMessage: { fromMe: true } }]);
  assert.equal(notices.has('whatsapp'), false);
  notices.observe('whatsapp', [{ ...row(0, 101, 'chat', 'received'), lastMessage: { fromMe: false } }]);
  assert.equal(notices.has('whatsapp'), true);
  notices.select('whatsapp');
  assert.equal(notices.has('whatsapp'), false);
  notices.observe('wechat', [row(2, 103)]);
  assert.equal(notices.has('wechat'), false);
  notices.observe('wechat', [row(3, 104)]);
  assert.equal(notices.has('wechat'), true);
  notices.reset('wechat');
  notices.observe('wechat', [row(12, 200)]);
  assert.equal(notices.has('wechat'), false);
});
