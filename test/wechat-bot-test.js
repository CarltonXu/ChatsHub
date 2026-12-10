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

test('bot uses the scanner identity, drops foreign and duplicate messages, and pushes only new authorized todos', async () => {
  let persisted, queued = [], calls = [], sent = [], cursor = 0, clock = Date.now();
  const dialogueInputs = [];
  let holdAnswer;
  const scope = { key: 'scope', name: '项目群', provider: 'wechat' };
  const catalog = [scope, ...Array.from({ length: 35 }, (_, index) => ({ ...scope, key: `scope-${index}` }))];
  const bot = createWechatBot({
    storage: { load: () => persisted, save: (value) => { persisted = value; }, forget: () => { persisted = null; } },
    transport: {
      start: async () => ({ qrcode: 'ticket', qrcode_img_content: 'qr-value' }),
      login: async () => ({ status: 'confirmed', ilink_bot_id: 'bot-a', ilink_user_id: 'owner', bot_token: 'fixture-token', baseurl: 'https://ilinkai.weixin.qq.com' }),
      poll: async (_account, _cursor, signal) => {
        while (!queued.length) await wait(10, undefined, { signal });
        return { msgs: queued.splice(0), get_updates_buf: String(++cursor) };
      },
      send: async (_account, recipient, context, text) => { sent.push({ recipient, context, text }); },
    },
    qrEncode: async () => 'data:image/png;base64,AAA=', now: () => clock, pushDelay: 10,
    candidates: async () => catalog, authorize: (proposal, settings) => proposal.allowed && settings.scopes.some((row) => row.key === scope.key),
    answer: async (question, settings, _memory, signal, dialogue) => {
      calls.push(question);
      if (holdAnswer) await holdAnswer;
      signal.throwIfAborted();
      if (settings.chat) { dialogueInputs.push(dialogue); return { text: '自由对话回复', conversational: true }; }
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
    assert.equal(bot.status().bound, true);
    assert.equal(bot.status().recipientReady, false);
    assert.equal((await bot.test()).ok, false);
    assert.equal(persisted.recipient.id, 'owner');
    assert.equal((await bot.configure({ history: true, scopes: [] })).ok, false);
    await bot.configure({ workbench: true, push: true, scopes: catalog.map((item) => item.key) });
    assert.equal(persisted.settings.scopes.length, catalog.length);
    assert.equal(JSON.stringify(bot.status()).includes(persisted.account.token), false);
    queued.push(message('foreign', 'stranger', '我的待办'), message('question', 'owner', '我的待办'), message('question', 'owner', '我的待办'));
    await until(() => sent.length === 1);
    assert.deepEqual(calls, ['我的待办']);
    assert.equal(sent[0].recipient, 'owner');
    const conversation = bot.conversation();
    assert.deepEqual(conversation.messages.map(({ direction, text }) => [direction, text]), [['in', '我的待办'], ['out', '授权回答']]);
    assert.doesNotMatch(JSON.stringify(conversation), /context-owner|stranger|绑定/);
    const logs = bot.logs();
    assert.ok(logs.entries.some((entry) => entry.source === 'connection' && /在线/.test(entry.message)));
    assert.ok(logs.entries.some((entry) => entry.source === 'access' && /扫码账号/.test(entry.message)));
    assert.ok(logs.entries.some((entry) => entry.source === 'message' && /微信平台接受/.test(entry.message)));
    for (const secret of [persisted.account.token, 'context-owner', '我的待办', '授权回答']) assert.ok(!JSON.stringify(logs.entries).includes(secret));
    assert.equal(logs.requests[0].question, '我的待办');
    assert.equal(logs.requests[0].reply, '授权回答');
    assert.equal(logs.requests[0].steps.at(-1).stage, 'delivery');
    assert.doesNotMatch(JSON.stringify(logs.requests), /context-owner|stranger/);
    const todo = { id: 'todo', allowed: true, kind: 'reminder_todo', confidence: 0.95, status: 'pending', title: '授权待办', summary: '不得发送原文' };
    bot.onInserted([todo], { diagnostic: true });
    bot.onInserted([todo, { ...todo, id: 'private', allowed: false }]);
    bot.onInserted([todo]);
    await until(() => sent.length === 2);
    assert.match(sent[1].text, /授权待办/);
    assert.doesNotMatch(sent[1].text, /不得发送原文/);
    assert.deepEqual(persisted.notified, ['todo']);
    assert.ok(bot.logs().entries.some((entry) => entry.source === 'push' && /手动诊断/.test(entry.message)));
    assert.ok(bot.logs().entries.some((entry) => entry.source === 'push' && /来源未授权/.test(entry.message)));
    const push = bot.logs().flows.find((flow) => flow.source === 'push' && flow.status === 'ok');
    assert.ok(push.steps.some((entry) => entry.stage === 'delivery' && entry.status === 'ok'));
    assert.ok(push.steps.some((entry) => entry.facts?.some(([label, value]) => label === '来源未授权或已断开' && value === '1 项')));
    assert.doesNotMatch(JSON.stringify(push), /授权待办|不得发送原文/);
    let finish;
    holdAnswer = new Promise((resolve) => { finish = resolve; });
    clock += 5000;
    queued.push(message('running', 'owner', '项目群昨天讨论什么'));
    await until(() => calls.length === 2);
    await bot.configure({ scopes: [] });
    finish();
    await wait(30);
    assert.equal(sent.length, 2);
    assert.deepEqual(bot.conversation().messages, []);
    assert.deepEqual(bot.logs().requests, []);
    holdAnswer = null;
    await bot.configure({ chat: true, scopes: [] });
    const chat = async (id, prompt, total) => {
      clock += 5000;
      queued.push(message(id, 'owner', prompt));
      await until(() => sent.length === total);
    };
    await chat('casual', '帮我想一个标题', 3);
    await chat('casual-next', '再短一点', 4);
    assert.deepEqual(dialogueInputs, [[], [{ role: 'user', text: '帮我想一个标题' }, { role: 'assistant', text: '自由对话回复' }]]);
    await bot.configure({ chat: true, scopes: [] });
    await chat('casual-reset', '你好', 5);
    assert.deepEqual(dialogueInputs.at(-1), []);
    assert.equal(bot.disconnect().connected, false);
    assert.equal(persisted, null);
  } finally { bot.stop(); }
});

test('a QR login without a verified scanner identity never adopts the first sender', async () => {
  let state, delivered = false, polled = false;
  const bot = createWechatBot({
    storage: { load: () => null, save: (value) => { state = value; } },
    transport: {
      start: async () => ({ qrcode: 'fixture', qrcode_img_content: 'fixture' }),
      login: async () => ({ status: 'confirmed', ilink_bot_id: 'bare-bot', bot_token: 'fixture-token' }),
      poll: async (_account, _cursor, signal) => {
        if (polled) return wait(10_000, undefined, { signal });
        polled = true;
        return { msgs: [{ message_id: 'stranger-msg', from_user_id: 'stranger', message_type: 1,
          context_token: 'foreign-context', item_list: [{ type: 1, text_item: { text: '帮助' } }] }] };
      },
      send: async () => { delivered = true; },
    },
    qrEncode: async () => 'data:image/png;base64,AAA=',
    answer: () => assert.fail('a stranger cannot reach the query handler'),
  });
  try {
    await bot.connect();
    await until(() => bot.status().phase === 'online');
    assert.equal(state.recipient, undefined);
    assert.equal(bot.status().bound, false);
    assert.equal((await bot.configure({ chat: true })).ok, false);
    assert.equal((await bot.test()).ok, false);
    assert.equal(delivered, false);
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

test('natural bot questions explain capabilities, search a topic, and resolve explicit chat names without trusting planner choice', async () => {
  const reads = [], modelInputs = [];
  const group = 'AGIOne-Overseas Project';
  const clock = new Date(2026, 11, 10, 12).getTime();
  const queries = createBotQueries({
    now: () => clock,
    sourceFor: (provider) => ({ account: provider, connection: `${provider}-connection`,
      list: async () => provider === 'wechat'
        ? [{ id: 'project', name: group }, { id: 'support', name: '支持工作' }, { id: 'private', name: '私密群' }]
        : [{ id: 'namesake', name: group }],
      read: async (id, { from }) => {
        reads.push(id);
        return { ok: true, messages: [{ timestamp: from + 10, body: id === 'support' ? '热线排队时间过长' : '交付排期已确认' }] };
      },
    }),
    modelFor: () => ({ primary: {} }),
    infer: async (_models, _instruction, data) => {
      modelInputs.push(data);
      return JSON.stringify(data.evidence ? { answer: data.evidence[0].text, refs: [1] } : { chat: 0, days: 2, keyword: '错误关键词' });
    },
  });
  const scopes = (await queries.candidates()).filter((row) => row.name !== '私密群');
  const settings = { history: true, workbench: true, scopes };
  const signal = new AbortController().signal;
  const ask = (question, permissions = settings) => queries.answer(question, permissions, null, signal);
  assert.match((await ask('你能做什么？', {})).text, /聊天历史问答未开启/);
  assert.equal(modelInputs.length, 0);
  assert.match((await ask('热线有什么问题')).text, /热线排队时间过长/);
  assert.deepEqual(reads.splice(0), ['project', 'support', 'namesake']);
  assert.equal(modelInputs.at(-1).evidence.length, 1);
  assert.doesNotMatch(JSON.stringify(modelInputs), /私密群/);
  assert.match((await ask(`${group} 微信群消息帮我汇总下。`)).text, /交付排期已确认/);
  assert.deepEqual(reads.splice(0), ['project']);
  assert.match((await ask(`${group} 消息帮我汇总下。`)).text, /多个已授权会话/);
  assert.match((await ask('私密群昨天讨论了什么')).text, /没有在当前可读的授权会话中匹配/);
  assert.deepEqual(reads, []);
});

test('free conversation never loads sources and still checks permissions for data requests', async () => {
  const seen = [];
  const queries = createBotQueries({
    sourceFor: () => assert.fail('ordinary chat must not open a data source'),
    listProposals: () => assert.fail('workbench not enabled'),
    modelFor: () => ({ primary: {} }),
    infer: async (_models, _instruction, input) => {
      seen.push(input);
      return JSON.stringify(input.question === '看看我的待办' ? { route: 'workbench' }
        : input.question === '查查项目群' ? { route: 'history' } : { route: 'chat', answer: '可以，试试「交付计划」。' });
    },
  });
  const signal = new AbortController().signal;
  const settings = { chat: true };
  const dialogue = [{ role: 'user', text: '给我一个标题' }];
  assert.deepEqual(await queries.answer('再短一点', settings, null, signal, dialogue), { text: '可以，试试「交付计划」。', conversational: true });
  assert.deepEqual(seen[0].dialogue, dialogue);
  assert.equal(seen[0].evidence, undefined);
  assert.match((await queries.answer('看看我的待办', settings, null, signal)).text, /尚未开启工作台查询/);
  assert.match((await queries.answer('查查项目群', settings, null, signal)).text, /尚未开启聊天历史问答/);
});

test('explicit todo requests bypass the model, page active items and report redacted authorization reasons', async () => {
  const offsets = [], reports = [];
  let readFailed = false;
  const sourceFor = () => ({ account: 'account', connection: 'current', list: async () => [{ id: 'allowed', name: '授权群' }] });
  const workItem = (id, chatId, connection, title) => ({ id, kind: 'reminder_todo', status: 'pending', title,
    evidence: [{ provider: 'wechat', chatId, connection }] });
  const queries = createBotQueries({ sourceFor,
    modelFor: () => assert.fail('explicit todo lookup must not consult the model'),
    listProposals: async ({ status, limit, offset }) => {
      assert.equal(status, 'active'); offsets.push(offset);
      if (readFailed) throw new Error('private error detail');
      return offset === 0 ? Array.from({ length: limit }, (_, index) => workItem(`hidden-${index}`, 'private', 'current', '私有标题'))
        : [workItem('stale', 'allowed', 'old', '旧连接标题'), workItem('visible', 'allowed', 'current', '应显示的待办')];
    },
  });
  const scopes = (await queries.candidates()).filter((scope) => scope.provider === 'wechat');
  const signal = new AbortController().signal;
  const ask = (question, settings = { workbench: true, chat: true, scopes }) => queries.answer(question, settings, null, signal, [], (entry) => reports.push(entry));
  for (const question of ['帮我查询下目前都有哪些代办任务', '我今天有哪些代办']) {
    const result = await ask(question);
    assert.match(result.text, /应显示的待办/);
    assert.doesNotMatch(result.text, /私有标题|旧连接标题/);
  }
  assert.deepEqual(offsets, [0, 120, 0, 120]);
  assert.ok(reports.some((entry) => /会话未获授权 120 项；来源连接已变化 1 项/.test(entry)));
  assert.doesNotMatch(reports.join('\n'), /私有标题|旧连接标题/);
  assert.match((await ask('我的待办', { workbench: true })).text, /还没有授权会话/);
  readFailed = true;
  const result = await ask('我的待办');
  assert.match(result.explanation, /读取本机工作台/);
  assert.doesNotMatch(result.text, /private error detail/);
});

test('model timeout is emitted as a failed routing step without raw error details', async () => {
  const reports = [];
  const queries = createBotQueries({ modelFor: () => ({ primary: {} }), infer: async () => { throw new Error('模型响应超时：private endpoint'); } });
  await assert.rejects(queries.answer('你好', { chat: true }, null, new AbortController().signal, [],
    (message, detail) => reports.push({ message, ...detail })), /超时/);
  assert.deepEqual(reports.map(({ stage, status }) => [stage, status]), [['route', 'running'], ['route', 'error']]);
  assert.equal(reports[1].message, '模型请求超时');
  assert.doesNotMatch(JSON.stringify(reports), /private endpoint/);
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
