'use strict';
const assert = require('node:assert/strict');
const { listModels, generateSummary, summaryInput, decodeSummary } = require('../src/summary/conversation-summary');

async function run() {
  const message = { id: 'message-1', timestamp: 101, senderName: '测试成员', body: '合成消息：确认周五交付', mediaDataUrl: 'private', type: 'chat' };
  const input = { from: 100, until: 110, model: 'local:latest', messages: [message] };
  assert.deepEqual(summaryInput(input).ids, [message.id]);
  assert.throws(() => summaryInput({ ...input, messages: [{ ...message, timestamp: 110 }] }), /所选范围/);
  assert.throws(() => summaryInput({ ...input, messages: [message, message] }), /所选范围/);
  assert.throws(() => summaryInput({ ...input, messages: [{ ...message, body: '中'.repeat(5000) }] }), /太长/);
  assert.throws(() => decodeSummary('{"conclusions":[{"text":"bad","refs":[999]}],"todos":[]}', [message.id]), /有效原文/);
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push(url);
    assert.equal(new URL(url).origin, 'http://127.0.0.1:11434');
    assert.equal(options.redirect, 'error');
    if (url.endsWith('/tags')) return { ok: true, json: async () => ({ models: [
      { name: 'local:latest', size: 100, details: { format: 'gguf' } },
      { name: 'remote:latest', size: 100, details: { format: 'gguf' }, remote_host: 'https://example.test' },
      { name: 'local:cloud', size: 100, details: { format: 'gguf' } },
      { name: 'unknown:latest', size: 100 },
    ] }) };
    assert.doesNotMatch(options.body, /message-1|private|mediaDataUrl/);
    const request = JSON.parse(options.body);
    assert.equal(request.model, input.model);
    assert.ok(JSON.parse(request.messages[1].content)[0].text.includes('合成消息'));
    return { ok: true, json: async () => ({ message: { content: JSON.stringify({ conclusions: [{ text: '周五交付', refs: [1, 1000, 1] }], todos: [] }) } }) };
  };
  assert.deepEqual(await listModels(fetcher), [input.model]);
  assert.deepEqual(await generateSummary(input, fetcher), { conclusions: [{ text: '周五交付', refs: [message.id] }], todos: [] });
  await assert.rejects(generateSummary({ ...input, model: 'remote:latest' }, fetcher), /本地模型/);
  await assert.rejects(generateSummary(input, fetcher, () => false), /未提交摘要/);
  assert.equal(calls.filter((path) => path.endsWith('/chat')).length, 1);
  console.log('Summary tests passed: scope, local model policy, evidence IDs, stale source');
}
run().catch((e) => { console.error(e); process.exitCode = 1; });
