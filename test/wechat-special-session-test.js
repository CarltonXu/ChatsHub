'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createWechatSource } = require('../src/wechat/wechat-source');
const { countConversations, conversationKind } = require('../renderer/conversation-list');

test('WeChat special sessions keep stable labels, categorize out of contacts, and retry macOS service aliases', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-special-wechat-'));
  const account = path.join(root, 'fixture_account_ab12');
  const db = path.join(account, 'db_storage', 'session', 'session.db');
  const calls = [];
  const sessions = [
    { username: 'gh_news', nickname: 'Official Accounts' },
    { username: 'gh_latepost', nickname: '' },
    { username: 'service-display', nickname: 'Services Accounts' },
    { username: 'collapsed-display', nickname: 'Minimized Groups' },
    { username: 'notification-display', nickname: 'Service Notifications' },
    { username: 'weixin', nickname: '微信团队' },
    { username: 'filehelper', nickname: '文件传输助手' },
    { username: 'wxid_friend', nickname: '服务号对接同事' },
    { username: 'team@chatroom', nickname: '折叠的群聊讨论' },
  ];
  try {
    await fs.mkdir(path.dirname(db), { recursive: true });
    await fs.writeFile(db, 'fixture');
    const source = await createWechatSource({ directory: account, direct: true, key: 'a'.repeat(64), reader: async (_r, _db, _key, action, id) => {
      calls.push([action, id]);
      if (action === 'sessions') return sessions;
      if (action === 'names') return { gh_latepost: '晚点LatePost' };
      if (action === 'group-names' || action === 'avatars') return {};
      if (action === 'messages' && id === 'service-display') throw new Error('db_read_failed');
      if (action === 'messages' && id === 'brandsession') return [
        { local_id: 8, server_id: '888', create_time: 20, local_type: 1, sender_username: 'service', message_content: '服务通知内容' },
        { local_id: 9, server_id: '889', create_time: 22, local_type: 34, sender_username: 'service', message_content: '<voicemsg voicelength="2000" />' },
      ];
      if (action === 'messages' && id === 'notification-display') return [];
      if (action === 'messages' && id === 'notification_messages') return [{ local_id: 9, create_time: 21, local_type: 1, sender_username: 'system', message_content: '系统通知内容' }];
      if (action === 'voice' && id === 'service-display') throw new Error('db_read_failed');
      if (action === 'voice' && id === 'brandsession') return [{ hex: '02232153494c4b' }];
      return [];
    } });
    const conversations = await source.conversations('all', 0, { includeAvatars: true });
    assert.deepEqual(Object.fromEntries(conversations.chats.map((chat) => [chat.id, [chat.name, chat.sessionKind || '']])), {
      gh_news: ['Official Accounts', 'official_accounts'],
      gh_latepost: ['晚点LatePost', 'official_accounts'],
      'service-display': ['Services Accounts', 'service_accounts'],
      'collapsed-display': ['Minimized Groups', 'minimized_groups'],
      'notification-display': ['Service Notifications', 'service_notifications'],
      weixin: ['微信团队', ''],
      filehelper: ['文件传输助手', ''],
      wxid_friend: ['服务号对接同事', ''],
      'team@chatroom': ['折叠的群聊讨论', ''],
    });
    assert.deepEqual(conversations.categoryCounts, { group: 1, contact: 1, channel: 3, other: 4 });
    assert.deepEqual(countConversations(conversations.chats, 'wechat'), { group: 1, contact: 1, channel: 3, other: 4 });
    assert.equal(conversationKind({ id: '@placeholder_foldgroup' }, 'wechat'), 'other');
    const service = await source.messages('service-display', 20);
    assert.equal(service.messages[0].body, '服务通知内容');
    const voiceMsg = service.messages[1];
    assert.deepEqual(await source.voice(voiceMsg.id, 'service-display', voiceMsg.timestamp, voiceMsg.voiceRef), Buffer.from('02232153494c4b', 'hex'));
    const notification = await source.messages('notification-display', 20);
    assert.equal(notification.messages[0].body, '系统通知内容');
    assert.ok(calls.some(([action, id]) => action === 'messages' && id === 'brandsession'));
    assert.ok(calls.some(([action, id]) => action === 'messages' && id === 'notification_messages'));
    await source.stop();
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('WeChat macOS folder sessions clean XML previews, normalize hydrated names, aggregate child DBs, and build folder avatars', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-special-folder-'));
  const account = path.join(root, 'fixture_account_ab12');
  const sessionDb = path.join(account, 'db_storage', 'session', 'session.db');
  const contactDb = path.join(account, 'db_storage', 'contact', 'contact.db');
  const bizMsgDb = path.join(account, 'db_storage', 'message', 'biz_message_0.db');
  const pngHex = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('test')]).toString('hex');
  try {
    await fs.mkdir(path.dirname(sessionDb), { recursive: true });
    await fs.mkdir(path.dirname(contactDb), { recursive: true });
    await fs.mkdir(path.dirname(bizMsgDb), { recursive: true });
    await fs.writeFile(sessionDb, 'fixture');
    await fs.writeFile(contactDb, 'fixture');
    await fs.writeFile(bizMsgDb, 'fixture');
    const sessions = [
      { username: '@placeholder_official', nick_name: '', summary: 'gh_tech:\n<msg><appmsg><title>早报：AI 新进展</title></appmsg></msg>', last_timestamp: 50 },
      { username: '@placeholder_service', nick_name: '', summary: '<msg><appmsg><title>快递已签收</title></appmsg></msg>', last_timestamp: 40 },
      { username: '@placeholder_foldgroup', nick_name: 'Minimized Groups', summary: 'wxid_1:\n群内讨论纪要', last_timestamp: 30 },
      { username: 'hidden_room@chatroom', nick_name: '隐藏群', is_hidden: 1, summary: '讨论', last_timestamp: 20 },
    ];
    const source = await createWechatSource({
      directory: account,
      direct: true,
      key: 'b'.repeat(64),
      reader: async (_r, _db, _key, action, id) => {
        if (action === 'sessions') return sessions;
        if (action === 'names') return { '@placeholder_official': 'Official Accounts', '@placeholder_service': 'Services Accounts', 'hidden_room@chatroom': '隐藏群' };
        if (action === 'folder-gh-contacts') return [{ username: 'gh_tech', nick_name: '科技前沿', verify_flag: 0 }, { username: 'gh_svc', nick_name: '快递助手', verify_flag: 24 }];
        if (action === 'folder-message-names') return [{ user_name: 'gh_tech' }, { user_name: 'gh_svc' }];
        if (action === 'avatars') return { gh_tech: pngHex, 'hidden_room@chatroom': pngHex };
        if (action === 'group-names') return {};
        if (action === 'messages' && id === 'gh_tech') return [{ local_id: 1, server_id: '1001', create_time: 50, local_type: 1, message_content: '公众号头条文章' }];
        if (action === 'messages' && id === 'gh_svc') return [{ local_id: 2, server_id: '1002', create_time: 40, local_type: 1, message_content: '您的包裹已送达' }];
        if (action === 'messages' && id === 'hidden_room@chatroom') return [{ local_id: 3, server_id: '1003', create_time: 30, local_type: 34, sender_username: 'wxid_1', message_content: '<voicemsg voicelength="1500" />' }];
        if (action === 'voice' && id === 'hidden_room@chatroom') return [{ hex: '02232153494c4b' }];
        return [];
      },
    });
    const list = await source.conversations('all', 0, { includeAvatars: true });
    const official = list.chats.find((c) => c.id === '@placeholder_official');
    const service = list.chats.find((c) => c.id === '@placeholder_service');
    const fold = list.chats.find((c) => c.id === '@placeholder_foldgroup');
    assert.equal(official.name, 'Official Accounts');
    assert.equal(official.sessionKind, 'official_accounts');
    assert.equal(official.preview, '早报：AI 新进展');
    assert.equal(service.name, 'Service Accounts');
    assert.equal(service.preview, '快递已签收');
    assert.equal(fold.name, 'Minimized Groups');
    assert.equal(fold.preview, '群内讨论纪要');

    const officialMsgs = await source.messages('@placeholder_official', 20);
    assert.equal(officialMsgs.messages.length, 0, 'Official Accounts feed does not invent unrelated gh_* chat rows');
    const serviceMsgs = await source.messages('@placeholder_service', 20);
    assert.equal(serviceMsgs.messages.length, 0, 'Service Accounts feed keeps separate from Official Accounts');
    const foldMsgs = await source.messages('@placeholder_foldgroup', 20);
    assert.equal(foldMsgs.messages[0].type, 'audio');
    assert.match(foldMsgs.messages[0].senderName, /^\[隐藏群\]/);
    assert.deepEqual(await source.voice(foldMsgs.messages[0].id, '@placeholder_foldgroup', foldMsgs.messages[0].timestamp), Buffer.from('02232153494c4b', 'hex'));

    const avatars = await source.chatAvatars(['@placeholder_official', '@placeholder_foldgroup']);
    assert.ok(avatars['@placeholder_foldgroup']?.[0]?.startsWith('data:image/png;base64,'));

    // Keep Official Accounts and Service Accounts strictly separate; consolidate duplicate Service Accounts sessions,
    // and aggregate explicit parent-linked child sessions without polluting with Official Accounts feeds.
    const svcSessions = [
      ...sessions,
      { username: 'brandsession', nickname: 'Service Accounts', last_timestamp: 200, summary: '新快递推送' },
      { username: 'brandservicesessionholder', nickname: 'Services Accounts', last_timestamp: 150, summary: '旧通知' },
      { username: 'gh_newsvc', nickname: '新服务号', last_timestamp: 200, parent_session_id: 'brandsession' },
    ];
    let serviceChildSent = false, subQueried = false;
    const staleSource = await createWechatSource({
      directory: account,
      direct: true,
      key: 'c'.repeat(64),
      reader: async (_r, _db, _key, action, id) => {
        if (action === 'sessions') return svcSessions;
        if (action === 'names') return { brandsession: 'Service Accounts', brandservicesessionholder: 'Services Accounts', gh_newsvc: '新服务号' };
        if (action === 'folder-gh-contacts') return [{ username: 'gh_sub', nick_name: '订阅号消息', verify_flag: 8 }];
        if (action === 'folder-message-names') return [{ user_name: 'gh_sub' }, { user_name: 'gh_newsvc' }];
        if (action === 'avatars' || action === 'group-names') return {};
        if (action === 'messages' && id === 'brandsession') return [{ local_id: 10, server_id: '1010', create_time: 100, local_type: 1, message_content: '早期旧消息' }];
        if (action === 'messages' && id === 'gh_sub') {
          subQueried = true;
          return [{ local_id: 15, server_id: '1015', create_time: 210, local_type: 1, message_content: '订阅号不应混入' }];
        }
        if (action === 'messages' && id === 'gh_newsvc') {
          serviceChildSent = true;
          return [{ local_id: 20, server_id: '2020', create_time: 200, local_type: 1, message_content: '最新服务号条目' }];
        }
        return [];
      },
    });
    const staleList = await staleSource.conversations('all', 0);
    assert.equal(staleList.chats.filter((c) => c.sessionKind === 'service_accounts').length, 1, 'duplicate service_accounts sessions collapse to one entry');
    const updatedService = await staleSource.messages('brandsession', 20, 0, { interactive: true });
    assert.equal(serviceChildSent, true);
    assert.equal(subQueried, false, 'subscription accounts must not pollute Service Accounts');
    assert.deepEqual(updatedService.messages.map((m) => m.body), ['早期旧消息', '最新服务号条目']);

    // Rapid interactive switching cancels queued superseded reads cleanly.
    const slow = staleSource.messages('gh_newsvc', 20, 0, { interactive: true });
    const latest = staleSource.messages('@placeholder_official', 20, 0, { interactive: true });
    await assert.rejects(slow, /source_changed/);
    assert.equal((await latest).ok, true);
    await staleSource.stop();
    await source.stop();
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
