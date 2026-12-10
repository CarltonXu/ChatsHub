'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');
const { createWechatBot } = require('../src/assistant/wechat-bot');
const { createBotQueries } = require('../src/assistant/wechat-bot-queries');
const { createWechatBotTransport } = require('../src/assistant/wechat-bot-transport');

async function until(predicate) {
  for (let attempt = 0; attempt < 150; attempt++) { if (predicate()) return; await wait(10); }
  assert.fail('condition not reached');
}

test('bot connects, pairs explicitly, drops foreign and duplicate messages, and pushes only new authorized todos', async () => {
  let persisted, queued = [], calls = [], sent = [], cursor = 0, clock = Date.now();
  let holdAnswer;
  const scope = { key: 'scope', name: '项目群', provider: 'wechat' };
  const bot = createWechatBot({
    storage: { load: () => persisted, save: (value) => { persisted = value; }, forget: () => { persisted = null; } },
    transport: {
      start: async () => ({ qrcode: 'ticket', qrcode_img_content: 'qr-value' }),
      login: async () => ({ status: 'confirmed', ilink_bot_id: 'bot-a', bot_token: 'fixture-token', baseurl: 'https://ilinkai.weixin.qq.com' }),
      poll: async (_account, _cursor, signal) => {
        while (!queued.length) await wait(10, undefined, { signal });
        return { msgs: queued.splice(0), get_updates_buf: String(++cursor) };
      },
      send: async (_account, recipient, context, text) => { sent.push({ recipient, context, text }); },
    },
    qrEncode: async () => 'data:image/png;base64,AAA=', now: () => clock, pushDelay: 10,
    candidates: async () => [scope], authorize: (proposal, settings) => proposal.allowed && settings.scopes.some((row) => row.key === scope.key),
    answer: async (question, _settings, _memory, signal) => {
      calls.push(question);
      if (holdAnswer) await holdAnswer;
      signal.throwIfAborted();
      return { text: '授权回答' };
    },
  });
  const message = (id, sender, text, extra = {}) => ({ message_id: id, from_user_id: sender, to_user_id: 'bot-a',
    context_token: `context-${sender}`, message_type: 1, create_time_ms: clock, item_list: [{ type: 1, text_item: { text } }], ...extra });
  try {
    assert.equal((await bot.connect()).ok, true);
    await until(() => persisted?.account);
    queued.push(message('unbound', 'stranger', '我的待办'));
    await until(() => bot.status().phase === 'online');
    const { code } = bot.startPairing().pairing;
    assert.equal(bot.confirmPairing().ok, false);
    queued.push(message('group', 'stranger', `绑定 ${code}`, { group_id: 'group-a' }), message('bind', 'owner', `绑定 ${code}`));
    await until(() => bot.status().pairing?.pending);
    assert.equal(bot.confirmPairing().bound, true);
    assert.equal(persisted.recipient.id, 'owner');
    assert.equal((await bot.configure({ history: true, scopes: [] })).ok, false);
    await bot.configure({ workbench: true, push: true, scopes: [scope.key] });
    assert.equal(JSON.stringify(bot.status()).includes(persisted.account.token), false);
    queued.push(message('foreign', 'stranger', '我的待办'), message('question', 'owner', '我的待办'), message('question', 'owner', '我的待办'));
    await until(() => sent.length === 1);
    assert.deepEqual(calls, ['我的待办']);
    assert.equal(sent[0].recipient, 'owner');
    const todo = { id: 'todo', allowed: true, kind: 'reminder_todo', confidence: 0.95, status: 'pending', title: '授权待办', summary: '不得发送原文' };
    bot.onInserted([todo, { ...todo, id: 'private', allowed: false }]);
    bot.onInserted([todo]);
    await until(() => sent.length === 2);
    assert.match(sent[1].text, /授权待办/);
    assert.doesNotMatch(sent[1].text, /不得发送原文/);
    assert.deepEqual(persisted.notified, ['todo']);
    let finish;
    holdAnswer = new Promise((resolve) => { finish = resolve; });
    clock += 5000;
    queued.push(message('running', 'owner', '项目群昨天讨论什么'));
    await until(() => calls.length === 2);
    await bot.configure({ scopes: [] });
    finish();
    await wait(30);
    assert.equal(sent.length, 2);
    assert.equal(bot.disconnect().connected, false);
    assert.equal(persisted, null);
  } finally { bot.stop(); }
});

test('history uses only permitted sources, validates evidence and scopes follow-ups', async () => {
  const now = new Date(2026, 11, 10, 14).getTime(), reads = [], inference = [];
  let plan = { chat: 1, days: 2, keyword: '', followUp: false };
  let connection = 'conn-a';
  const getSource = (provider) => provider === 'wechat' ? { account: 'account-a', connection,
    list: async () => [{ id: 'allowed', name: '项目群' }, { id: 'private', name: '私密群' }],
    read: async (id, range) => {
      reads.push({ id, range });
      return { ok: true, messages: [{ timestamp: range.from + 10, body: '周五交付' }, { timestamp: range.from - 1, body: '窗外消息' }] };
    },
  } : null;
  const queries = createBotQueries({ sourceFor: getSource, listProposals: async () => [], now: () => now,
    modelFor: () => ({ primary: {} }), infer: async (_models, _instruction, data) => {
      inference.push(data);
      return JSON.stringify(data.evidence ? { answer: '周五交付', refs: [1, 900] } : plan);
    },
  });
  const [scope] = await queries.candidates();
  const settings = { history: true, scopes: [scope] };
  const signal = new AbortController().signal;
  const result = await queries.answer('项目群讨论了什么？', settings, null, signal);
  assert.match(result.text, /周五交付/);
  assert.equal(inference[0].chats.length, 1);
  assert.equal(inference[1].evidence.length, 1);
  assert.equal(reads[0].id, 'allowed');
  plan = { chat: 1, days: 7, followUp: true };
  await queries.answer('那什么时候交付？', settings, result.memory, signal);
  assert.deepEqual(reads[0].range, reads[1].range);
  await queries.answer('私密群讨论了什么？', settings, null, signal);
  assert.equal(reads.length, 2);
  assert.equal(queries.authorize({ evidence: [{ provider: 'wechat', connection, chatId: 'allowed' }, { provider: 'wechat', connection, chatId: 'private' }] }, settings), false);
  connection = 'conn-b';
  assert.equal(result.current(), false);
});

test('bot transport never redirects or sends tokens to a foreign origin', async () => {
  const seen = [];
  const transport = createWechatBotTransport({ fetcher: async (url, options) => { seen.push({ url, options }); return new Response('{"ret":0}'); } });
  await assert.rejects(transport.poll({ appId: 'app', origin: 'https://unexpected.test', token: 'fixture' }, ''), /bot_host_unsupported/);
  assert.equal(seen.length, 0);
  await transport.start();
  await transport.login('ticket');
  for (const request of seen) {
    assert.equal(request.options.headers['iLink-App-Id'], 'bot');
    assert.equal(request.options.headers.Authorization, undefined);
    assert.equal(request.options.headers.AuthorizationType, undefined);
  }
  assert.deepEqual(JSON.parse(seen[0].options.body), { local_token_list: [] });
  assert.match(seen[1].url, /get_qrcode_status\?qrcode=ticket$/);
  seen.length = 0;
  await transport.send({ appId: 'assigned-app', token: 'fixture' }, 'owner', 'context', 'hello');
  assert.equal(seen[0].options.redirect, 'error');
  assert.equal(seen[0].options.headers['iLink-App-Id'], 'assigned-app');
  assert.equal(JSON.parse(seen[0].options.body).msg.to_user_id, 'owner');
});
