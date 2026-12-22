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
  let holdAnswer, sendError;
  const scope = { key: 'scope', name: '项目群', provider: 'wechat' };
  const catalog = [scope, ...Array.from({ length: 35 }, (_, index) => ({ ...scope, key: `scope-${index}` }))];
  const bot = createWechatBot({
    storage: { load: () => persisted, save: (value) => { persisted = value; }, forget: () => { persisted = null; } },
    transport: {
      start: async () => ({ qrcode: 'ticket', qrcode_img_content: 'qr-value' }),
      login: async () => ({ status: 'confirmed', ilink_bot_id: 'bot-a', ilink_user_id: 'owner', bot_token: 'fixture-token', baseurl: 'https://ilinkai.weixin.qq.com' }),
      poll: async (_account, _cursor, signal) => {
        if (!cursor) return { msgs: [], get_updates_buf: String(++cursor) };
        while (!queued.length) await wait(10, undefined, { signal });
        return { msgs: queued.splice(0), get_updates_buf: String(++cursor) };
      },
      send: async (_account, recipient, context, text) => { if (sendError) throw sendError; sent.push({ recipient, context, text }); },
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
    assert.deepEqual(persisted.settings, { push: true, chat: true, workbench: true, workbenchWrite: true, history: true, allowCloud: true, scopeMode: 'all', scopes: [] });
    assert.equal((await bot.configure({ scopeMode: 'selected', history: true, scopes: [] })).ok, false);
    await bot.configure({ chat: false, history: false, workbench: true, push: true, scopeMode: 'selected', scopes: catalog.map((item) => item.key) });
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
    assert.equal(persisted.settings.workbench, true);
    assert.equal(persisted.settings.push, true);
    finish();
    await wait(30);
    assert.equal(sent.length, 2);
    assert.equal(bot.logs().requests.at(-1).status, 'blocked');
    assert.ok(bot.conversation().messages.length >= 2);
    assert.ok(bot.logs().requests.length >= 2);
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
    const unchanged = bot.conversation();
    await bot.configure({ chat: true, scopes: [] });
    assert.deepEqual(bot.conversation(), unchanged);
    assert.equal((await bot.configure({ chat: 'false' })).ok, false);
    assert.equal(persisted.settings.chat, true);
    await chat('casual-continued', '你好', 5);
    assert.equal(dialogueInputs.at(-1).length, 4);
    await bot.configure({ allowCloud: false });
    await chat('casual-reset', '重新开始', 6);
    assert.deepEqual(dialogueInputs.at(-1), []);
    holdAnswer = new Promise((resolve) => { finish = resolve; });
    clock += 5000;
    queued.push(message('context-original', 'owner', '你好', { context_token: ' original-context ' }));
    await until(() => calls.at(-1) === '你好');
    queued.push(message('context-newest', 'owner', '另一条消息', { context_token: 'new-context' }));
    await until(() => persisted.recipient.context === 'new-context');
    finish();
    await until(() => sent.length === 7);
    assert.equal(sent.at(-1).context, ' original-context ');
    sendError = new Error('bot_ack_missing');
    clock += 5000;
    queued.push(message('unknown-delivery', 'owner', '帮我取个标题'));
    await until(() => bot.logs().requests.at(-1).status === 'unknown');
    const unconfirmed = bot.logs().requests.at(-1);
    assert.equal(unconfirmed.reply, '自由对话回复');
    assert.match(unconfirmed.steps.at(-1).message, /未返回明确的发送回执/);
    assert.equal(bot.conversation().messages.at(-1).delivery, 'unknown');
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
    list: async () => [{ id: 'allowed', name: '项目群', lastMessageTime: now / 1000 }, { id: 'private', name: '私密群' }],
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
  const [scope, inactive] = await queries.candidates();
  assert.equal(scope.lastMessageTime, now / 1000);
  assert.equal(inactive.lastMessageTime, null);
  const settings = { history: true, scopes: [scope] };
  const signal = new AbortController().signal;
  const result = await queries.answer('项目群讨论了什么？', settings, null, signal);
  assert.match(result.text, /周五交付/);
  assert.equal(inference.length, 1, 'named summary needs no model routing or planning');
  assert.equal(inference[0].evidence.length, 1);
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
  const questions = ['帮我查询下目前都有哪些代办任务', '我今天有哪些代办', '今天有啥任务呀', '今天的任务'];
  for (const question of questions) {
    const result = await ask(question);
    assert.match(result.text, /应显示的待办/);
    assert.match(result.text, /旧连接标题/);
    assert.doesNotMatch(result.text, /私有标题/);
  }
  assert.deepEqual(offsets, questions.flatMap(() => [0, 120]));
  assert.ok(reports.some((entry) => /会话未获授权 120 项/.test(entry)));
  assert.doesNotMatch(reports.join('\n'), /来源连接已变化/);
  assert.doesNotMatch(reports.join('\n'), /私有标题|旧连接标题/);
  assert.match((await ask('我的待办', { workbench: true })).text, /还没有授权会话/);
  readFailed = true;
  const result = await ask('我的待办');
  assert.match(result.explanation, /读取本机工作台/);
  assert.doesNotMatch(result.text, /private error detail/);
});

test('follow-up writes require a unique local match, permission, a current source and explicit confirmation', async () => {
  let clock = 1000, excluded = false, account = 'owner', connection = 'old', writes = 0;
  const rows = [{ id: 'imss', kind: 'reminder_todo', status: 'pending', updatedAt: 100, title: 'IMSS 希望拉会讨论 DeepSeek 模型问题',
    evidence: [{ provider: 'wechat', chatId: 'allowed', connection, sourceId: 'stable-owner' }] }];
  const queries = createBotQueries({ now: () => clock, isExcluded: () => excluded,
    sourceFor: (provider) => provider === 'wechat' ? { account, connection, list: async () => [{ id: 'allowed', name: '项目群' }] } : null,
    sourceIdForConnection: () => `stable-${account}`,
    listProposals: async () => rows, getProposal: async (id) => rows.find((row) => row.id === id),
    startFollowing: async (proposal, guard) => {
      if (!guard()) return false;
      writes++;
      rows[rows.indexOf(proposal)] = { ...proposal, status: 'progressing', updatedAt: proposal.updatedAt + 1 };
      return true;
    }, modelFor: () => assert.fail('no model call for a recognized local action'),
  });
  const settings = { chat: true, workbench: true, workbenchWrite: true, scopes: await queries.candidates() };
  const ask = (question, memory, permissions = settings) => queries.answer(question, permissions, memory, new AbortController().signal);
  const command = '把我把imss的这个放到代办跟进中';
  assert.match((await ask(command, null, { ...settings, workbenchWrite: false })).text, /未修改/);
  assert.match((await ask('把 IMSS 标记为完成')).text, /未执行/);
  const list = await ask('我的待办');
  assert.match(list.text, /1\. IMSS/);
  connection = 'reconnected';
  const preview = await ask('把第 1 项移到跟进中', list.memory);
  assert.match(preview.text, /从待确认移到跟进中/);
  assert.equal(preview.current(), true);
  const confirm = `确认跟进 ${preview.memory.code}`;
  assert.match((await ask('确认跟进', preview.memory)).text, /没有匹配/);
  assert.match((await ask('取消', preview.memory)).text, /已取消/);
  excluded = true;
  assert.match((await ask(confirm, preview.memory)).text, /未修改/);
  excluded = false;
  account = 'other';
  assert.match((await ask(confirm, preview.memory)).text, /未修改/);
  account = 'owner';
  assert.match((await ask(confirm, preview.memory, { ...settings, workbenchWrite: false })).text, /未修改/);
  clock += 120_000;
  assert.match((await ask(confirm, preview.memory)).text, /没有匹配/);
  rows.push({ ...rows[0], id: 'imss-second', title: 'IMSS 另一个事项' });
  assert.match((await ask(command)).text, /多条待办匹配/);
  rows.pop();
  const named = await ask(command);
  assert.match(named.text, /IMSS 希望拉会/);
  assert.equal(writes, 0);
  rows[0] = { ...rows[0], updatedAt: 101 };
  assert.match((await ask(`确认跟进 ${named.memory.code}`, named.memory)).text, /已变化/);
  const fresh = await ask(command);
  assert.match((await ask(`确认跟进 ${fresh.memory.code}`, fresh.memory)).text, /已将.*移到跟进中/);
  assert.equal(rows[0].status, 'progressing');
  assert.match((await ask(`确认跟进 ${fresh.memory.code}`, fresh.memory)).text, /未修改/);
  assert.equal(writes, 1);
});

test('group summary asks for the missing chat, then carries scope across a bare name and date follow-up', async () => {
  const reads = [], modelCalls = [];
  let connection = 'active';
  const clock = new Date(2026, 11, 10, 17, 45).getTime();
  const queries = createBotQueries({
    now: () => clock,
    sourceFor: (provider) => provider === 'wechat' ? { account: 'account', connection,
      list: async () => [{ id: 'authorized@chatroom', name: '金融军团', isGroup: true }, { id: 'private@chatroom', name: '私密群' }],
      read: async (id, range) => {
        reads.push({ id, ...range });
        return { ok: true, messages: [{ timestamp: range.from + 60, body: '回归验收安排在周五' }] };
      },
    } : null,
    modelFor: () => ({ primary: {} }),
    infer: async (_models, _instruction, data) => {
      modelCalls.push(data);
      assert.ok(data.evidence, 'only the evidence-based summary calls the model');
      return JSON.stringify({ answer: '回归验收安排在周五。', refs: [1] });
    },
  });
  const [scope] = await queries.candidates();
  const settings = { chat: true, history: true, scopes: [scope] };
  const signal = new AbortController().signal;
  const ask = (question, memory, permissions = settings) => queries.answer(question, permissions, memory, signal);
  const clarification = await ask('帮我汇总群消息');
  assert.match(clarification.text, /直接回复群名/);
  assert.equal(clarification.memory.awaiting, 'summaryChat');
  assert.equal(modelCalls.length, 0);
  const wrong = await ask('私密群', clarification.memory);
  assert.match(wrong.text, /没有匹配到可读取的已授权会话/);
  assert.equal(reads.length, 0);
  const summary = await ask('金融军团', wrong.memory);
  assert.match(summary.text, /回归验收安排在周五/);
  const today = await ask('就今天的', summary.memory);
  assert.match(today.text, /金融军团/);
  const repeated = await ask('今天群里在聊什么，帮我汇总下', today.memory);
  assert.match(repeated.text, /回归验收安排在周五/);
  assert.deepEqual(reads.map((item) => item.id), Array(3).fill('authorized@chatroom'));
  assert.equal(reads[1].from, Math.floor(new Date(2026, 11, 10).getTime() / 1000));
  assert.match((await ask('帮我汇总群消息', null, { ...settings, history: false })).text, /尚未开启聊天历史问答/);
  connection = 'new-connection';
  assert.match((await ask('就今天的', repeated.memory)).text, /不再获准|断开/);
  assert.equal(reads.length, 3);
});

test('query agent paginates authorized groups, validates evidence, and filters its last digest for todos', async () => {
  const clock = new Date(2026, 11, 10, 17).getTime(), reads = [], calls = [];
  let connection = 'original', excluded = false;
  const queries = createBotQueries({ now: () => clock,
    sourceFor: (provider) => provider === 'wechat' ? { account: 'account', connection,
      list: async () => [{ id: 'one@chatroom', name: '交付群' }, { id: 'two@chatroom', name: '支持群' },
        { id: 'private@chatroom', name: '未授权群' }, { id: 'friend', name: '联系人' }],
      read: async (id, { from, until }, offset) => {
        reads.push({ id, from, until, offset });
        const body = id === 'two@chatroom' ? '已完成值班替换' : offset ? '明天安排复验' : '报价已确认';
        return { ok: true, nextOffset: id === 'one@chatroom' && offset === 0 ? 100 : null,
          partial: id === 'two@chatroom', messages: [
            { id: `${id}-${offset}`, timestamp: from + 120 + offset, type: 'chat', body },
            { id: 'outside', timestamp: from - 1, type: 'chat', body: '不在窗口' },
          ] };
      },
    } : null,
    isExcluded: (_provider, id) => excluded && id === 'one@chatroom',
    modelFor: () => ({ primary: {} }),
    infer: async (_models, _instruction, data) => {
      calls.push(data);
      if (!data.evidence) return JSON.stringify({ route: 'group_digest', days: 2, provider: 'wechat' });
      const ref = (body) => data.evidence.find((entry) => entry.text === body).ref;
      return JSON.stringify({ items: [
        { kind: 'todo', text: '明天安排复验', refs: [ref('明天安排复验')] },
        { kind: 'decision', text: '报价已确认', refs: [ref('报价已确认')] },
        { kind: 'todo', text: '错误跨群引用', refs: [ref('报价已确认'), ref('已完成值班替换')] },
        { kind: 'todo', text: '不存在的引用', refs: [999] },
      ] });
    },
  });
  const scopes = (await queries.candidates()).filter((row) => row.name !== '未授权群');
  const settings = { history: true, chat: true, scopes };
  const signal = new AbortController().signal;
  const question = '帮我查下今天所有群消息的汇总信息。';
  const answer = await queries.answer(question, settings, null, signal);
  assert.match(answer.text, /明天安排复验（交付群）/);
  assert.match(answer.text, /查到 2\/2 个授权群/);
  assert.match(answer.text, /部分覆盖：1 个已读群未完整读取/);
  assert.doesNotMatch(answer.text, /错误跨群引用|不存在的引用|未授权群/);
  assert.deepEqual(reads.map(({ id, offset }) => [id, offset]), [['one@chatroom', 0], ['two@chatroom', 0], ['one@chatroom', 100]]);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(calls), /不在窗口|未授权群|联系人/);
  assert.equal(reads[0].from, Math.floor(new Date(2026, 11, 10).getTime() / 1000));
  const followUp = await queries.answer('只看有待办的', settings, answer.memory, signal);
  assert.match(followUp.text, /明天安排复验/);
  assert.doesNotMatch(followUp.text, /报价已确认/);
  assert.equal(reads.length, 3);
  assert.equal(calls.length, 1);
  const planned = await queries.answer('把几个小组的进度串一下', settings, null, signal);
  assert.match(planned.text, /授权群聊汇总/);
  assert.equal(reads[3].from, Math.floor(new Date(2026, 11, 9).getTime() / 1000));
  excluded = true;
  assert.equal(answer.current(), false);
  assert.equal((await queries.answer('只看有待办的', settings, answer.memory, signal)).blocked, true);
  excluded = false; connection = 'new';
  assert.equal((await queries.answer('只看有待办的', settings, answer.memory, signal)).blocked, true);
  assert.equal((await queries.answer(question, { ...settings, history: false }, null, signal)).blocked, true);
  assert.equal(reads.length, 6);
});

test('cross-group query stops on revocation while pages are in flight', async () => {
  const { createQueryAgent } = require('../src/assistant/query-agent');
  let resolveRead, calls = 0;
  const controller = new AbortController();
  const row = { key: 'scope', provider: 'wechat', id: 'group', account: 'account', connection: 'original', kind: 'group' };
  const agent = createQueryAgent({ stillCurrent: () => true, sourceFor: () => ({ account: row.account, connection: row.connection,
    read: () => new Promise((resolve) => { resolveRead = resolve; }),
  }) });
  const pending = agent.summarizeGroups({ rows: [row], scope: new Set([row.key]), range: { from: 1000, until: 2000 },
    modelStep: () => { calls++; }, report: () => {}, signal: controller.signal });
  await until(() => !!resolveRead);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  resolveRead({ ok: true, messages: [{ timestamp: 1500, body: '撤销后返回的旧记录' }], nextOffset: null });
  assert.equal(calls, 0);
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

test('bot transport requires an explicit acknowledgment for sends', async () => {
  let body = '{}';
  const transport = createWechatBotTransport({ fetcher: async () => new Response(body) });
  const send = () => transport.send({ token: 'fixture' }, 'owner', 'context', 'hello');
  await assert.rejects(send(), /bot_ack_missing/);
  body = '{"ret":0,"errcode":-5}';
  await assert.rejects(send(), /bot_rejected/);
  body = '{"message_id":9223372036854775807}';
  await send();
  body = '{"ret":0}';
  await send();
});

test('new connection starts with default-on permissions, and explicitly disabled permissions emit setup guidance while configure preserves logs', async () => {
  let persisted, queued = [], sent = [], cursor = 0, clock = Date.now(), answerCalls = 0;
  const bot = createWechatBot({
    storage: { load: () => persisted, save: (value) => { persisted = value; }, forget: () => { persisted = null; } },
    transport: {
      start: async () => ({ qrcode: 'ticket', qrcode_img_content: 'qr' }),
      login: async () => ({ status: 'confirmed', ilink_bot_id: 'bot-a', ilink_user_id: 'owner', bot_token: 'tok', baseurl: 'https://ilinkai.weixin.qq.com' }),
      poll: async (_account, _cursor, signal) => {
        if (!cursor) return { msgs: [], get_updates_buf: String(++cursor) };
        while (!queued.length) await wait(10, undefined, { signal });
        return { msgs: queued.splice(0), get_updates_buf: String(++cursor) };
      },
      send: async (_account, recipient, context, text) => { sent.push({ recipient, context, text }); },
    },
    qrEncode: async () => 'data:image/png;base64,AAA=',
    now: () => clock,
    candidates: async () => [],
    authorize: () => true,
    answer: async (question) => {
      answerCalls++;
      return { text: `回复:${question}`, conversational: true };
    },
  });
  try {
    await bot.connect();
    await until(() => bot.status().phase === 'online');
    assert.equal(persisted.settings.push, true);
    assert.equal(persisted.settings.workbench, true);
    assert.equal(persisted.settings.history, true);
    assert.equal(persisted.settings.chat, true);
    assert.equal(persisted.settings.scopeMode, 'all');
    queued.push({
      message_id: 'hello-default', from_user_id: 'owner', to_user_id: 'bot-a',
      context_token: 'ctx-1', message_type: 1, create_time_ms: clock,
      item_list: [{ type: 1, text_item: { text: '你好' } }],
    });
    await until(() => sent.length === 1);
    assert.equal(answerCalls, 1);
    assert.equal(sent[0].text, '回复:你好');

    await bot.configure({ push: false, chat: false, workbench: false, workbenchWrite: false, history: false, scopeMode: 'all', scopes: [] });
    clock += 5000;
    queued.push({
      message_id: 'hello-disabled', from_user_id: 'owner', to_user_id: 'bot-a',
      context_token: 'ctx-2', message_type: 1, create_time_ms: clock,
      item_list: [{ type: 1, text_item: { text: '你好' } }],
    });
    await until(() => sent.length === 2);
    assert.equal(answerCalls, 1);
    assert.match(sent[1].text, /尚未开启机器人回复与查询权限/);
    assert.equal(bot.conversation().messages.length, 4);
    assert.equal(bot.logs().requests.length, 2);
    await bot.configure({ workbench: true, scopeMode: 'all', scopes: [] });
    assert.equal(persisted.settings.scopeMode, 'all');
    assert.equal(bot.conversation().messages.length, 4);
    assert.equal(bot.logs().requests.length, 2);
  } finally { bot.stop(); }
});

test('scopeMode=all allows non-excluded connected chats for workbench, push, and history without manual scope whitelisting', async () => {
  let excluded = new Set(['secret']);
  const queries = createBotQueries({
    isExcluded: (_provider, id) => excluded.has(id),
    sourceFor: (provider) => provider === 'wechat' ? {
      account: 'acc-1',
      connection: 'conn-1',
      list: async () => [{ id: 'work', name: '项目群' }, { id: 'secret', name: '私密群' }],
      read: async (id, { from }) => ({ ok: true, messages: [{ timestamp: from + 10, body: `${id} 进展正常` }] }),
    } : null,
    listProposals: async () => [
      { id: 't-work', kind: 'reminder_todo', status: 'pending', title: '项目待办', evidence: [{ provider: 'wechat', chatId: 'work', connection: 'conn-1' }] },
      { id: 't-secret', kind: 'reminder_todo', status: 'pending', title: '私密待办', evidence: [{ provider: 'wechat', chatId: 'secret', connection: 'conn-1' }] },
    ],
    modelFor: () => ({ primary: {} }),
    infer: async (_models, _instruction, data) => JSON.stringify(data.evidence ? { answer: data.evidence[0].text, refs: [1] } : { chat: 0, days: 1 }),
  });
  const settings = { workbench: true, push: true, history: true, scopeMode: 'all', scopes: [] };
  const signal = new AbortController().signal;
  assert.equal(queries.authorize({ evidence: [{ provider: 'wechat', chatId: 'work', connection: 'conn-1' }] }, settings), true);
  assert.equal(queries.authorize({ evidence: [{ provider: 'wechat', chatId: 'secret', connection: 'conn-1' }] }, settings), false);
  const todoRes = await queries.answer('我的待办', settings, null, signal);
  assert.match(todoRes.text, /项目待办/);
  assert.doesNotMatch(todoRes.text, /私密待办/);
  const historyRes = await queries.answer('项目群讨论了什么？', settings, null, signal);
  assert.match(historyRes.text, /work 进展正常/);
  const blockedRes = await queries.answer('私密群昨天讨论了什么', settings, null, signal);
  assert.match(blockedRes.text, /没有在当前可读的授权会话中匹配/);
});

test('assistant hub supports calendar/todo creation, detail drill-down, completion via voice confirmation, subscriptions, brief, and FTS search', async () => {
  let excluded = new Set(['secret']);
  const clock = new Date(2026, 11, 14, 10, 0).getTime();
  const storeRows = [
    {
      id: 'todo-existing',
      kind: 'reminder_todo',
      status: 'pending',
      title: '给张总发合同',
      summary: '请在今天确认客户合同报价单并回传。',
      payload: { dueIso: new Date(2026, 11, 14, 17, 0).toISOString() },
      evidence: [{ id: 'ev-1', provider: 'wechat', chatId: 'work', chatName: '商务群', sender: '张总', timestamp: Math.floor(clock / 1000) - 600, text: '麻烦今天把正式合同发过来核对', connection: 'conn-1' }],
      updatedAt: 100,
    },
  ];
  const subs = [];
  const ftsHits = [
    { provider: 'wechat', chat: 'work', ts: Math.floor(clock / 1000) - 40 * 86400, body: '测试环境账号：admin / pass1234' },
    { provider: 'wechat', chat: 'secret', ts: Math.floor(clock / 1000) - 40 * 86400, body: '私密密钥禁止泄露' },
  ];
  const queries = createBotQueries({
    now: () => clock,
    isExcluded: (_provider, id) => excluded.has(id),
    sourceFor: (provider) => provider === 'wechat' ? {
      account: 'acc-1',
      connection: 'conn-1',
      list: async () => [{ id: 'work', name: '商务群' }, { id: 'secret', name: '私密群' }],
      read: async () => ({ ok: true, messages: [{ timestamp: Math.floor(clock / 1000) - 120, body: '今天合同审批顺利完成' }] }),
    } : null,
    listProposals: async () => storeRows,
    getProposal: async (id) => storeRows.find((r) => r.id === id) || null,
    createProposal: async (item) => {
      const created = { ...item, id: `created-${storeRows.length + 1}`, updatedAt: clock + storeRows.length };
      storeRows.push(created);
      return created;
    },
    updateTodoStatus: async (proposal, nextStatus, resolutionNote, canUpdate) => {
      if (!canUpdate()) return false;
      const idx = storeRows.findIndex((r) => r.id === proposal.id);
      storeRows[idx] = { ...storeRows[idx], status: nextStatus, payload: { ...storeRows[idx].payload, resolutionNote }, updatedAt: storeRows[idx].updatedAt + 1 };
      return true;
    },
    searchAcross: async ({ q }) => ({ enabled: true, hits: ftsHits.filter((h) => h.body.includes(q)) }),
    listSubscriptions: async () => subs,
    upsertSubscription: async (sub) => {
      const rec = { id: `sub-${subs.length + 1}`, hitCount: 0, ...sub };
      subs.push(rec);
      return rec;
    },
    deleteSubscription: async (id) => {
      const idx = subs.findIndex((s) => s.id === id);
      if (idx >= 0) subs.splice(idx, 1);
      return idx >= 0;
    },
    modelFor: () => ({ primary: {} }),
    infer: async (_models, _instruction, data) => {
      if (data.evidence) return JSON.stringify({ answer: data.evidence[0].text, refs: [1] });
      if (data.capabilities) return JSON.stringify({ route: 'history' });
      return JSON.stringify({ chat: 0, days: 3, keyword: '测试环境' });
    },
  });
  const settings = { chat: true, push: true, workbench: true, workbenchWrite: true, history: true, scopeMode: 'all', scopes: [] };
  const signal = new AbortController().signal;

  // 1) Create calendar event & query it back
  const calCreated = await queries.answer('定个日程：明天下午三点半开项目评审会', settings, null, signal, [], undefined, { viaVoice: true });
  assert.match(calCreated.text, /已加入 ChatsHub 日程/);
  assert.match(calCreated.text, /项目评审会/);
  const calList = await queries.answer('明天有什么日程', settings, null, signal);
  assert.match(calList.text, /项目评审会/);

  // 2) Create todo & inspect detail
  const todoCreated = await queries.answer('提醒我周五提交季度对账单', settings, null, signal, [], undefined, { viaVoice: true });
  assert.match(todoCreated.text, /已加入 ChatsHub 待办/);
  const todos = await queries.answer('我的待办', settings, null, signal);
  assert.match(todos.text, /给张总发合同/);
  const detail = await queries.answer('第 1 项详情', settings, todos.memory, signal);
  assert.match(detail.text, /正式合同发过来核对/);

  // 3) Complete todo using voice bare confirmation (no hex code required for voice)
  const askComplete = await queries.answer('完成第 1 项', settings, todos.memory, signal, [], undefined, { viaVoice: true });
  assert.match(askComplete.text, /标记为已完成/);
  const doneConfirm = await queries.answer('确认', settings, askComplete.memory, signal, [], undefined, { viaVoice: true });
  assert.match(doneConfirm.text, /已完成「给张总发合同」/);
  assert.equal(storeRows[0].status, 'auto_resolved');

  // 4) Platform subscriptions add/list/remove
  const addKw = await queries.answer('订阅 报价', settings, null, signal);
  assert.match(addKw.text, /已订阅关键词「报价」/);
  const addChat = await queries.answer('订阅 商务群消息', settings, null, signal);
  assert.match(addChat.text, /已订阅会话「商务群」/);
  const subList = await queries.answer('我的订阅', settings, null, signal);
  assert.match(subList.text, /关键词：「报价」/);
  assert.match(subList.text, /关注会话：商务群/);
  const delSub = await queries.answer('取消第 1 个订阅', settings, subList.memory, signal);
  assert.match(delSub.text, /已取消订阅/);
  assert.equal(subs.length, 1);

  // 5) On-demand daily brief
  const brief = await queries.answer('今日简报', settings, null, signal);
  assert.match(brief.text, /【ChatsHub 今日简报】/);
  assert.match(brief.text, /未完成待办/);

  // 6) Full-text index fallback for old history, respecting blacklist
  const oldSearch = await queries.answer('上个月谁发过测试环境账号？', settings, null, signal);
  assert.match(oldSearch.text, /admin \/ pass1234/);
  assert.doesNotMatch(oldSearch.text, /私密密钥/);
  assert.match(oldSearch.text, /本机全文索引/);
});

test('wechat bot processes voice_item text, decrypts CDN voice media for transcription, sends non-text fallback, and pushes subscription alerts', async () => {
  const { createCipheriv, randomBytes } = require('node:crypto');
  const rawKey = randomBytes(16);
  const cipher = createCipheriv('aes-128-ecb', rawKey, null);
  const plainSilk = Buffer.from('#!SILK_V3_FIXTURE_AUDIO');
  const encryptedAudio = Buffer.concat([cipher.update(plainSilk), cipher.final()]);

  let persisted, queued = [], sent = [], cursor = 0, clock = Date.now();
  const seenVoiceFlag = [], downloadedUrls = [];
  const bot = createWechatBot({
    storage: { load: () => persisted, save: (value) => { persisted = value; }, forget: () => { persisted = null; } },
    transport: {
      start: async () => ({ qrcode: 'ticket', qrcode_img_content: 'qr' }),
      login: async () => ({ status: 'confirmed', ilink_bot_id: 'bot-v', ilink_user_id: 'owner', bot_token: 'tok', baseurl: 'https://ilinkai.weixin.qq.com' }),
      poll: async (_account, _cursor, signal) => {
        if (!cursor) return { msgs: [], get_updates_buf: String(++cursor) };
        while (!queued.length) await wait(10, undefined, { signal });
        return { msgs: queued.splice(0), get_updates_buf: String(++cursor) };
      },
      downloadMedia: async (media) => {
        downloadedUrls.push(media.encrypt_query_param);
        const { decryptBotMedia } = require('../src/assistant/wechat-bot-transport');
        return decryptBotMedia(encryptedAudio, media.aes_key);
      },
      send: async (_account, recipient, context, text) => { sent.push({ recipient, context, text }); },
    },
    transcribeVoice: async (bytes) => (bytes.equals(plainSilk) ? '帮我查看今日简报' : ''),
    qrEncode: async () => 'data:image/png;base64,AAA=',
    now: () => clock,
    pushDelay: 10,
    candidates: async () => [],
    authorize: (_item, _settings) => true,
    answer: async (question, _settings, _mem, _sig, _dlg, _rep, meta) => {
      seenVoiceFlag.push(meta?.viaVoice);
      return { text: `语音识别结果:${question}` };
    },
  });
  try {
    await bot.connect();
    await until(() => bot.status().phase === 'online');

    // 1) Pre-transcribed WeChat iLink voice_item.text
    queued.push({
      message_id: 'v-1', from_user_id: 'owner', to_user_id: 'bot-v', context_token: 'ctx-1', message_type: 1,
      item_list: [{ type: 3, voice_item: { text: '我的待办' } }],
    });
    await until(() => sent.length === 1);
    assert.equal(seenVoiceFlag[0], true);
    assert.equal(sent[0].text, '语音识别结果:我的待办');
    assert.equal(bot.conversation().messages[0].kind, 'voice');

    // 2) Encrypted CDN voice media without voice_item.text
    clock += 5000;
    queued.push({
      message_id: 'v-2', from_user_id: 'owner', to_user_id: 'bot-v', context_token: 'ctx-2', message_type: 1,
      item_list: [{ type: 3, voice_item: { media: { encrypt_query_param: 'enc-voice-1', aes_key: rawKey.toString('base64') } } }],
    });
    await until(() => sent.length === 2);
    assert.deepEqual(downloadedUrls, ['enc-voice-1']);
    assert.equal(seenVoiceFlag[1], true);
    assert.equal(sent[1].text, '语音识别结果:帮我查看今日简报');

    // 3) Unsupported image/file returns friendly non-silent guidance
    clock += 5000;
    queued.push({
      message_id: 'img-1', from_user_id: 'owner', to_user_id: 'bot-v', context_token: 'ctx-3', message_type: 1,
      item_list: [{ type: 2, image_item: {} }],
    });
    await until(() => sent.length === 3);
    assert.match(sent[2].text, /非文字消息/);

    // 4) Platform subscription hit alert delivery
    bot.onSubscriptionHits([{
      subscriptionId: 'sub-1', kind: 'keyword', keyword: '合同',
      provider: 'wechat', connection: 'conn-1', chatId: 'work', chatName: '商务群',
      sender: '张总', messageId: 'm-99', text: '最新合同报价已发请确认',
    }]);
    await until(() => sent.length === 4);
    assert.match(sent[3].text, /订阅命中 1 条/);
    assert.match(sent[3].text, /关键词「合同」/);
    assert.match(sent[3].text, /商务群 · 张总/);
  } finally { bot.stop(); }
});

test('bot agent executes multi-step query-analyze-todo workflows and persists multi-turn context across bot restarts', async () => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const { openAssistantStore } = require('../src/assistant/assistant-store');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-bot-agent-'));
  const store = await openAssistantStore(path.join(tmpDir, 'assistant.sqlite'));
  try {
    const nowMs = new Date(2026, 11, 21, 15, 0).getTime();
    const proposals = [{
      id: 'todo-existing',
      kind: 'reminder_todo',
      status: 'pending',
      confidence: 0.9,
      title: '核对服务器续费',
      summary: '本周五前确认云厂商续费账单',
      payload: { dueIso: new Date(nowMs + 86400_000).toISOString() },
      evidence: [{ id: 'ev-1', provider: 'wechat', connection: 'conn-x', chatId: 'ops@chatroom', chatName: '运维告警群', sender: '运维', timestamp: Math.floor(nowMs / 1000) - 600, text: '服务器续费账单已出' }],
      createdAt: nowMs - 1000,
      updatedAt: nowMs - 1000,
    }];
    const createdItems = [];
    const updatedStatuses = [];
    let stepCalls = [];

    const queries = createBotQueries({
      now: () => nowMs,
      sourceFor: (provider) => provider === 'wechat' ? {
        account: 'acc-x',
        connection: 'conn-x',
        list: async () => [{ id: 'ops@chatroom', name: '运维告警群', isGroup: true, lastMessageTime: Math.floor(nowMs / 1000) }],
        read: async (id, range) => ({
          ok: true,
          messages: id === 'ops@chatroom'
            ? [{ id: 'msg-alert-1', timestamp: range.from + 60, senderName: '张工', body: 'Redis 连接池告警，需要今天安排重启扩容。' }]
            : [],
        }),
      } : null,
      listProposals: async () => [...proposals, ...createdItems],
      getProposal: async (id) => [...proposals, ...createdItems].find((p) => p.id === id) || null,
      createProposal: async (item) => {
        const created = { ...item, id: `created-${createdItems.length + 1}`, createdAt: nowMs, updatedAt: nowMs };
        createdItems.push(created);
        return created;
      },
      startFollowing: async (p) => { updatedStatuses.push({ id: p.id, status: 'progressing' }); p.status = 'progressing'; return true; },
      updateTodoStatus: async (p, status, note) => { updatedStatuses.push({ id: p.id, status, note }); p.status = status; return true; },
      searchAcross: async ({ q }) => ({
        enabled: true,
        hits: q.includes('告警') ? [{ provider: 'wechat', chat: 'ops@chatroom', id: 'msg-alert-1', senderName: '张工', ts: Math.floor(nowMs / 1000) - 120, body: 'Redis 连接池告警，需要今天安排重启扩容。' }] : [],
      }),
      modelFor: () => ({ primary: { id: 'm1', name: 'AgentModel' } }),
      infer: async (_models, _instruction, payload) => {
        stepCalls.push(payload);
        // Multi-step ReAct execution for complex compound prompt
        if (payload.question.includes('Redis') && payload.observations.length === 0) {
          return JSON.stringify({
            thought: '先搜告警消息并查看工作台现有待办',
            calls: [
              { tool: 'search_messages', args: { q: '告警', provider: 'wechat' } },
              { tool: 'list_todos', args: { status: 'active' } },
            ],
          });
        }
        if (payload.question.includes('Redis') && payload.observations.length === 1) {
          return JSON.stringify({
            thought: '没有 Redis 扩容待办，创建新待办并把服务器续费移到跟进中',
            calls: [
              { tool: 'create_todo_or_schedule', args: { kind: 'reminder_todo', title: '处理 Redis 连接池告警扩容', timeText: '今天下午5点' } },
              { tool: 'update_todo_status', args: { id: 'todo-existing', action: 'follow' } },
            ],
          });
        }
        if (payload.question.includes('Redis') && payload.observations.length === 2) {
          return JSON.stringify({
            answer: '已为你核查「运维告警群」的 Redis 连接池告警并完成工作台操作：新建待办「处理 Redis 连接池告警扩容」，同时将「核对服务器续费」移入跟进中。',
            working: { topic: 'Redis 告警与服务器续费', todoIds: ['created-1', 'todo-existing'] },
          });
        }
        // Subsequent turn verifying persistent dialogue & working context
        if (payload.question.includes('刚才') && payload.dialogue.length >= 2) {
          return JSON.stringify({
            answer: `延续刚才关于 ${payload.dialogue[0].text.slice(0, 10)} 的处理，工作台已有 ${createdItems.length} 条新建待办。`,
          });
        }
        return JSON.stringify({ answer: '收到。' });
      },
    });

    const settings = { chat: true, workbench: true, workbenchWrite: true, history: true, push: true, scopeMode: 'all', scopes: [] };
    const sig = new AbortController().signal;

    // Step 1: Natural compound workflow (no rigid regex restrictions)
    const res1 = await queries.answer('帮我看看刚才有没有 Redis 告警，顺便把待办核对一下，缺的帮我建一条并跟进服务器续费', settings, null, sig);
    assert.match(res1.text, /已为你核查「运维告警群」/);
    assert.equal(createdItems.length, 1);
    assert.equal(createdItems[0].title, '处理 Redis 连接池告警扩容');
    assert.deepEqual(updatedStatuses, [{ id: 'todo-existing', status: 'progressing' }]);

    // Step 2: Permission enforcement check when workbenchWrite is false
    const readOnlyRes = await queries.answer('帮我新建个待办叫测试权限', { ...settings, workbenchWrite: false }, null, sig);
    assert.doesNotMatch(readOnlyRes.text, /created-2/);

    // Step 3: Persistent bot_dialogue across separate WeChatBot instances + chunked long reply splitting
    const historyStore = {
      load: (limit) => store.listBotTurns('wechat', limit),
      append: async (userTurn, botTurn) => {
        const at = Date.now();
        await store.appendBotTurn({ channel: 'wechat', role: 'user', text: userTurn.text, at });
        await store.appendBotTurn({ channel: 'wechat', role: 'assistant', text: botTurn.text, meta: botTurn.meta || null, at: at + 1 });
      },
      clear: () => store.clearBotTurns('wechat'),
    };
    let persisted, cursor = 0, sent = [], queued = [], observedDialogue = null, clock = nowMs;
    const bots = [];
    const makeBot = () => {
      let initialPoll = true;
      const bot = createWechatBot({
        storage: { load: () => persisted, save: (v) => { persisted = v; }, forget: () => { persisted = null; } },
        historyStore,
        now: () => clock,
        transport: {
          start: async () => ({ qrcode: 't', qrcode_img_content: 'q' }),
          login: async () => ({ status: 'confirmed', ilink_bot_id: 'b1', ilink_user_id: 'u1', bot_token: 'tok', baseurl: 'https://ilinkai.weixin.qq.com' }),
          poll: async (_a, _c, signal) => {
            if (initialPoll) { initialPoll = false; return { msgs: [], get_updates_buf: String(++cursor) }; }
            while (!queued.length) await wait(10, undefined, { signal });
            return { msgs: queued.splice(0), get_updates_buf: String(++cursor) };
          },
          send: async (_a, _r, _c, txt) => { sent.push(txt); },
        },
        qrEncode: async () => 'data:image/png;base64,AA==',
        candidates: async () => [],
        authorize: () => true,
        modelFor: queries.modelFor,
        answer: async (q, s, mem, sgl, dlg, rep, meta) => {
          observedDialogue = dlg;
          if (q === '长回复测试') {
            return { text: `${'第一段分析总结内容。'.repeat(120)}\n\n${'第二段行动清单建议。'.repeat(60)}`, trackContext: true };
          }
          return queries.answer(q, s, mem, sgl, dlg, rep, meta);
        },
      });
      bots.push(bot);
      return bot;
    };

    try {
      const bot1 = makeBot();
      await bot1.connect();
      await until(() => bot1.status().phase === 'online');
      queued.push({ message_id: 'ag-1', from_user_id: 'u1', to_user_id: 'b1', context_token: 'c1', message_type: 1, item_list: [{ type: 1, text_item: { text: '查一下刚才说的 Redis 告警情况' } }] });
      await until(() => sent.length === 1);
      assert.match(sent[0], /Redis 连接池告警/);
      bot1.stop();

      // Simulate app restart with fresh bot instance reading persisted SQLite historyStore
      clock += 5000;
      const bot2 = makeBot();
      bot2.listen();
      await until(() => bot2.status().phase === 'online');
      queued.push({ message_id: 'ag-2', from_user_id: 'u1', to_user_id: 'b1', context_token: 'c2', message_type: 1, item_list: [{ type: 1, text_item: { text: '刚才创建的待办确认下' } }] });
      await until(() => sent.length === 2);
      assert.ok(Array.isArray(observedDialogue) && observedDialogue.length >= 2, 'restarted bot hydrates prior conversation context from SQLite');
      assert.match(sent[1], /延续刚才关于/);

      // Long reply (>1700 chars) splits cleanly into multiple consecutive messages
      clock += 5000;
      queued.push({ message_id: 'ag-3', from_user_id: 'u1', to_user_id: 'b1', context_token: 'c3', message_type: 1, item_list: [{ type: 1, text_item: { text: '长回复测试' } }] });
      await until(() => sent.length >= 4);
      assert.ok(sent.slice(2).every((chunk) => chunk.length <= 1650));

      // Reset command clears persistent SQLite context
      clock += 5000;
      queued.push({ message_id: 'ag-4', from_user_id: 'u1', to_user_id: 'b1', context_token: 'c4', message_type: 1, item_list: [{ type: 1, text_item: { text: '新开话题' } }] });
      await until(() => sent.length >= 5);
      assert.equal((await store.listBotTurns('wechat', 10)).length, 0);
    } finally {
      for (const bot of bots) bot.stop();
    }
  } finally {
    await store.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('bot agent synthesizes after max tool steps, handles yesterday day bounds & JSON repair, and bot drives iLink typing indicator', async () => {
  const nowMs = new Date(2026, 11, 22, 14, 0).getTime();
  const yestMorningSec = Math.floor(new Date(2026, 11, 21, 10, 30).getTime() / 1000);
  const todaySec = Math.floor(new Date(2026, 11, 22, 9, 0).getTime() / 1000);
  let callsSeen = 0;

  const queries = createBotQueries({
    now: () => nowMs,
    sourceFor: (provider) => provider === 'wechat' ? {
      account: 'acc-team',
      connection: 'conn-team',
      list: async () => [{ id: 'deliv@chatroom', name: '交付团队群', isGroup: true, lastMessageTime: todaySec }],
      read: async (id) => ({
        ok: true,
        messages: id === 'deliv@chatroom' ? [
          { id: 'm-y1', timestamp: yestMorningSec, senderName: '李工', body: '昨天完成交付客户 A 联调与验收。' },
          { id: 'm-t1', timestamp: todaySec, senderName: '李工', body: '今天开始准备客户 B 部署。' },
        ] : [],
      }),
    } : null,
    listProposals: async () => [],
    getProposal: async () => null,
    searchAcross: async () => ({ enabled: false, hits: [] }),
    modelFor: () => ({ primary: { id: 'm1', name: 'AgentModel' } }),
    infer: async (_models, instruction, payload) => {
      callsSeen++;
      // Simulate model exhausting all 6 tool steps before forced synthesis pass
      if (!payload.forceFinalAnswer && payload.observations.length === 0) {
        return JSON.stringify({ calls: [{ tool: 'read_messages', args: { chatId: 'deliv@chatroom', day: 'yesterday' } }] });
      }
      if (!payload.forceFinalAnswer && payload.observations.length < 6) {
        return JSON.stringify({ calls: [{ tool: 'search_messages', args: { q: '交付团队 项目跟踪', day: 'yesterday' } }] });
      }
      // First forced-final attempt emits malformed fenced partial JSON to verify automatic format repair
      if (payload.forceFinalAnswer && !instruction.includes('合法 JSON')) {
        return '{ "answer": truncated';
      }
      const yesterdayMsgs = payload.observations[0].results[0].result.messages;
      assert.equal(yesterdayMsgs.length, 1);
      assert.match(yesterdayMsgs[0].text, /昨天完成交付客户/);
      return JSON.stringify({ summary: '昨天交付团队汇总：李工完成了客户 A 联调与验收，无遗留阻塞。' });
    },
  });

  const sig = new AbortController().signal;
  const settings = { chat: true, workbench: true, workbenchWrite: true, history: true, push: true, scopeMode: 'all', scopes: [] };
  const digest = await queries.answer('帮我查一下昨天交付团队的所有成员的工作汇总及项目跟踪', settings, null, sig);
  assert.match(digest.text, /昨天交付团队汇总：李工完成了客户 A 联调与验收/);
  assert.equal(callsSeen, 8);

  // Verify transport getConfig & sendTyping endpoints + bot typing lifecycle (status 1 -> status 2)
  const requests = [];
  const transport = createWechatBotTransport({
    fetcher: async (url, init) => {
      requests.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      return {
        ok: true,
        status: 200,
        body: [Buffer.from(JSON.stringify(url.includes('getconfig') ? { ret: 0, typing_ticket: 'tkt-1' } : { ret: 0 }))],
      };
    },
  });
  const account = { id: 'b1', token: 'tok', origin: 'https://ilinkai.weixin.qq.com' };
  const ticket = await transport.getConfig(account, 'u1', 'ctx-9');
  assert.equal(ticket, 'tkt-1');
  await transport.sendTyping(account, 'u1', ticket, 1);
  await transport.sendTyping(account, 'u1', ticket, 2);
  assert.equal(requests[0].body.ilink_user_id, 'u1');
  assert.equal(requests[0].body.context_token, 'ctx-9');
  assert.deepEqual(requests.slice(1).map((r) => [r.url.split('/').pop(), r.body.status, r.body.typing_ticket]), [
    ['sendtyping', 1, 'tkt-1'],
    ['sendtyping', 2, 'tkt-1'],
  ]);

  let persisted, cursor = 0, queued = [], sent = [], typingEvents = [];
  const bot = createWechatBot({
    storage: { load: () => persisted, save: (v) => { persisted = v; }, forget: () => { persisted = null; } },
    transport: {
      start: async () => ({ qrcode: 't', qrcode_img_content: 'q' }),
      login: async () => ({ status: 'confirmed', ilink_bot_id: 'b1', ilink_user_id: 'u1', bot_token: 'tok', baseurl: 'https://ilinkai.weixin.qq.com' }),
      poll: async (_a, _c, signal) => {
        if (!cursor) return { msgs: [], get_updates_buf: String(++cursor) };
        while (!queued.length) await wait(10, undefined, { signal });
        return { msgs: queued.splice(0), get_updates_buf: String(++cursor) };
      },
      getConfig: async (_a, userId, ctx) => { typingEvents.push(['getConfig', userId, ctx]); return 'ticket-abc'; },
      sendTyping: async (_a, userId, tkt, status) => { typingEvents.push(['sendTyping', userId, tkt, status]); },
      send: async (_a, _r, _c, txt) => { sent.push(txt); },
    },
    qrEncode: async () => 'data:image/png;base64,AA==',
    candidates: async () => [],
    authorize: () => true,
    modelFor: queries.modelFor,
    answer: async () => { await wait(30); return { text: '处理完成。', conversational: true }; },
  });
  try {
    await bot.connect();
    await until(() => bot.status().phase === 'online');
    queued.push({ message_id: 'typ-1', from_user_id: 'u1', to_user_id: 'b1', context_token: 'ctx-typ', message_type: 1, item_list: [{ type: 1, text_item: { text: '查一下进度' } }] });
    await until(() => sent.length === 1);
    await until(() => typingEvents.some((ev) => ev[0] === 'sendTyping' && ev[3] === 2));
    assert.deepEqual(typingEvents, [
      ['getConfig', 'u1', 'ctx-typ'],
      ['sendTyping', 'u1', 'ticket-abc', 1],
      ['sendTyping', 'u1', 'ticket-abc', 2],
    ]);
  } finally {
    bot.stop();
  }
});
