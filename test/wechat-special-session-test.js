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
      gh_news: ['公众号', 'official_accounts'],
      gh_latepost: ['晚点LatePost', 'official_accounts'],
      'service-display': ['服务号', 'service_accounts'],
      'collapsed-display': ['折叠的群聊', 'minimized_groups'],
      'notification-display': ['服务通知', 'service_notifications'],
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
