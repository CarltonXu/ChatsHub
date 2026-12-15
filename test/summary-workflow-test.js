'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openModelStore, askModel, askModelWithFallback, resetCircuitBreaker, modelConfig, connectionRoute, modelList, testConnection } = require('../src/summary/summary-models');
const {createSummaryHistory,summaryScopeKey}=require('../src/summary/summary-history');
const { prepareEvidence, runBatches, registerSummary } = require('../src/summary/summary-workflow');

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-model-'));
  const originalFetch = global.fetch;
  try {
    const file = path.join(tmp, 'models.json');
    // Simulate safeStorage semantics. The production adapter uses macOS secure storage.
    const storage = { isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from([...s].reverse().join('')), decryptString: (b) => [...b.toString()].reverse().join('') };
    const store = openModelStore(file, storage);
    const fields = { name: 'Test provider', type: 'compatible', base: 'https://fixture.test/v1/', model: 'test-model', key: 'sk-fake-validation-key' };
    assert.equal(modelConfig({ ...fields, base: 'http://127.0.0.1:3000/v1/' }).base, 'http://127.0.0.1:3000/v1');
    assert.equal(modelConfig({ ...fields, base: 'http://relay.local:8080/proxy/v1/chat/completions' }).base, 'http://relay.local:8080/proxy/v1');
    assert.throws(() => modelConfig({ ...fields, base: 'ftp://fixture.test/v1' }), /HTTP 或 HTTPS/);
    assert.throws(() => modelConfig({ ...fields, base: 'https://x:y@fixture.test' }), /凭据/);
    const stored = store.put(store.draft(fields));
    assert.ok(!stored.tested && stored.hasKey);
    assert.deepEqual(Object.keys(stored).sort(), ['base','hasKey','id','model','name','protocol','remote','tested','type'].sort());
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /sk-fake-validation-key/);
    assert.equal(store.draft({ ...fields, id: stored.id, base: 'https://other.test', key: '' }).secret, '');
    assert.equal(modelConfig({ ...fields, base: 'https://fixture.test/v1/chat/completions/' }).base, 'https://fixture.test/v1');
    assert.equal(modelConfig({ ...fields, base: 'https://fixture.test/v1/responses' }).protocol, 'openai/responses');
    assert.equal(modelConfig({ ...fields, base: 'https://fixture.test/api/v1', protocol: 'responses' }).protocol, 'openai/responses');
    assert.equal(connectionRoute({ ...fields, protocol: 'chat' }).protocol, 'openai/chat_completions');
    assert.equal(connectionRoute({ ...fields, protocol: 'responses' }).protocol, 'openai/responses');
    assert.equal(connectionRoute({ ...fields, protocol: 'openai/chat_completions' }).endpoint, '/chat/completions');
    assert.equal(connectionRoute({ ...fields, protocol: 'openai/responses' }).endpoint, '/responses');
    const official = { ...fields, type: 'openai' };
    assert.equal(modelConfig(official).protocol, 'openai/responses');
    assert.equal(modelConfig({ ...official, protocol: 'openai/chat_completions' }).protocol, 'openai/chat_completions');
    assert.equal(connectionRoute({ ...official, base: 'https://api.openai.com/v1', protocol: 'openai/chat_completions' }).endpoint, '/chat/completions');
    assert.equal(modelConfig({ ...fields, base: 'https://fixture.test/v1/chat/completions', protocol: 'openai/responses' }).protocol, 'openai/chat_completions');
    const reply = '{"conclusions":[{"text":"确认周五开会","refs":[1]}],"todos":[]}';
    const anthropic = modelConfig({ ...fields, base: 'https://fixture.test/relay/v1/messages/' });
    assert.deepEqual(connectionRoute(anthropic), { base: 'https://fixture.test/relay/v1', protocol: 'anthropic/messages', endpoint: '/messages' });
    assert.equal(modelConfig({ ...official, protocol: 'anthropic/messages' }).protocol, 'openai/chat_completions');
    const anthropicFetch = async (url, options) => {
      assert.equal(options.headers['x-api-key'], 'fixture');
      assert.equal(options.headers['anthropic-version'], '2023-06-01');
      assert.equal(options.headers.Authorization, undefined);
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'claude-fixture' }] });
      assert.equal(url, 'https://fixture.test/relay/v1/messages');
      const body = JSON.parse(options.body);
      assert.match(body.system, /test/);
      assert.deepEqual(body.messages, [{ role: 'user', content: '[]' }]);
      assert.ok(body.max_tokens > 0);
      assert.equal(body.reasoning_effort, undefined);
      if (!body.stream) return Response.json({ content: [{ type: 'thinking', thinking: 'not returned' }, { type: 'text', text: reply }] });
      const frame = (delta) => `event: content_block_delta\ndata: ${JSON.stringify({ delta })}\n\n`;
      return new Response(frame({ type: 'thinking_delta', thinking: 'not returned' }) + frame({ type: 'text_delta', text: reply }),
        { headers: { 'content-type': 'text/event-stream' } });
    };
    assert.deepEqual(await modelList(anthropic, 'fixture', anthropicFetch), ['claude-fixture']);
    for (const stream of [false, true]) assert.equal(await askModel(anthropic, 'fixture', 'test', [], {
      fetcher: anthropicFetch, stream, reasoningEffort: 'low',
    }), reply);
    const endpointRecord = { ...fields, base: 'https://fixture.test/v1/responses' };
    assert.equal(await askModel(endpointRecord, 'fixture', 'test', [], { fetcher: async (url, options) => {
      assert.equal(url, 'https://fixture.test/v1/responses');
      assert.ok(Array.isArray(JSON.parse(options.body).input));
      assert.equal(JSON.parse(options.body).messages, undefined);
      return new Response(JSON.stringify({ output_text: reply }));
    } }), reply);
    assert.deepEqual(await modelList(endpointRecord, '', async (url) => {
      assert.equal(url, 'https://fixture.test/v1/models');
      return new Response('{"data":[{"id":"test-model"}]}');
    }), ['test-model']);
    let attempts = 0;
    const rejectSystem = async (url, options) => {
      attempts++;
      assert.equal(url, 'https://fixture.test/v1/chat/completions');
      const { messages } = JSON.parse(options.body);
      if (messages[0].role === 'system') return new Response(JSON.stringify({ error: { message: 'System role is not supported' } }), { status: 400 });
      assert.equal(messages.length, 1);
      return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }));
    };
    await assert.rejects(askModel(fields, '', 'test', [], { fetcher: rejectSystem }), /system.*HTTP 400/);
    assert.equal(attempts, 1, 'Do not retry user data on role errors');
    assert.deepEqual(await testConnection(fields, '', { fetcher: rejectSystem }), { userOnly: true });
    assert.equal(attempts, 3);
    await assert.rejects(askModel(endpointRecord, 'secret', 'test', [], { fetcher: async () =>
      new Response(JSON.stringify({ error: { code: 'model_not_found', message: 'secret sensitive input echoed back' } }), { status: 400 }) }),
      (e) => /未找到该模型.*HTTP 400，\/responses/.test(e.message) && !/secret|sensitive/.test(e.message));
    const refs = Array.from({ length: 200 }, (_, i) => ({ id: `source-${i}`, timestamp: 1000 + i, body: '合成对话', senderName: 'Test' }));
    const split = prepareEvidence([...refs, { id: 'too-large', timestamp: 2222, body: '字'.repeat(5000) }]);
    assert.equal(split.evidence.length, 200);
    assert.equal(split.omitted, 1);
    assert.equal(split.chunks.length, 2);
    const summary = (ref) => JSON.stringify({ conclusions: [{ text: '测试摘要', refs: [ref] }], todos: [] });
    const aggregated = await runBatches(split, async (instruction, data) => summary(instruction.startsWith('把') ? data[0].conclusions[0].refs[0] : data[0].ref), () => {});
    assert.equal(aggregated.conclusions[0].refs[0], 'source-0');
    await assert.rejects(runBatches(split, async () => summary(999), () => {}), /第 1\/2 批/);
    const calls = [];
    global.fetch = async (url, options) => {
      calls.push(url);
      assert.equal(options.redirect, 'error');
      const payload = JSON.parse(options.body);
      assert.doesNotMatch(options.body, /source-\d+/);
      const input = JSON.parse((payload.messages || payload.input)[1].content);
      const items = input[0].conclusions;
      const result = summary(items ? items[0].refs[0] : input[0].ref);
      return new Response(JSON.stringify(url.endsWith('/responses') ? { output: [{ type: 'message', content: [{ type: 'output_text', text: result }] }] }
        : { choices: [{ message: { content: result } }] }));
    };
    assert.equal(await askModel({ ...fields, type: 'openai', base: 'https://api.openai.com/v1' }, 'fixture', 'Test', [{ ref: 1, text: '合成' }]), summary(1));
    const handlers = new Map(), service = { readSummaryHistory: async (_id, r, _cap, progress) => { assert.ok(r.all); progress(refs.length); return { messages: refs, boundary: 'Fixture' }; } };
    const wx = { readSummaryHistory: async (_id, _range, _cap, progress) => {
      progress(1);
      return { messages: [{ ...refs[0], body: '合成微信对话' }], boundary: 'WeChat Fixture' };
    } };
    let approve = false, readyAt = 'session-one', wxReady = 'wx-one', wxAccount='wx-fixture';
    const historyFile=path.join(tmp,'summary.bin'), history=createSummaryHistory(historyFile,storage);
    const frame = {}, webContents = { mainFrame: frame }, event = { sender: webContents, senderFrame: frame };
    const workflow = registerSummary({ ipcMain: { handle: (name, cb) => handlers.set(name, cb) }, window: () => ({ webContents }), store, history,
      currentSource: (provider) => provider === 'wechat' ? { service: wx, readyAt: wxReady, account:wxAccount, mode:'local' } : { service, readyAt, account: 'test' },
      confirm: async () => approve, notify: () => {} });
    const invoke = (name, input) => handlers.get(`bridge:${name}`)(event, input);
    const tested = await invoke('summary-model-test', { ...fields, id: stored.id, key: '' });
    assert.ok(tested.ok && tested.record.tested);
    assert.equal(tested.defaultId, stored.id);
    const input = { chatId: 'fixture@g.us', readyAt, all: true, operationId: 'test-task', modelId: stored.id };
    const preview = await invoke('summary-prepare', input);
    assert.equal(preview.scope.count, 200);
    assert.equal(preview.target, 'https://fixture.test/v1');
    const pendingTasks=await invoke('summary-tasks');
    assert.equal(pendingTasks.tasks[0].status,'prepared');
    assert.equal((await invoke('summary-prepare',{...input,operationId:'must-not-cancel'})).ok,false);
    const already = calls.length;
    assert.ok((await invoke('summary-run', input.operationId)).canceled);
    assert.equal(calls.length, already);
    approve = true; readyAt = 'session-two';
    assert.equal((await invoke('summary-run', input.operationId)).ok, false);
    assert.equal(calls.length, already);
    const next = { ...input, readyAt, operationId: 'next-task' };
    assert.ok((await invoke('summary-prepare', next)).ok);
    const result = await invoke('summary-run', next.operationId);
    assert.ok(result.ok && result.conclusions.length);
    assert.equal(result.scope.count, 200);
    const match = result.conclusions[0].refs[0];
    assert.ok(workflow.context(result.refId, next.chatId, match).messages.some((m) => m.id === match));
    readyAt = 'session-three';
    assert.equal(workflow.context(result.refId, next.chatId, match), null);
    const wxInput = { ...input, provider: 'wechat', operationId: 'wx-task', readyAt: wxReady };
    assert.equal((await invoke('summary-prepare', wxInput)).scope.count, 1);
    const wxResult = await invoke('summary-run', wxInput.operationId);
    assert.equal(wxResult.ok, true);
    const wxMatch = wxResult.conclusions[0].refs[0];
    assert.equal(workflow.context(wxResult.refId, wxInput.chatId, wxMatch), null, 'even identical IDs cannot cross providers');
    assert.equal(workflow.context(wxResult.refId, wxInput.chatId, wxMatch, 'wechat').messages[0].body, '合成微信对话');
    wxReady = 'wx-two';
    assert.equal(workflow.context(wxResult.refId, wxInput.chatId, wxMatch, 'wechat'), null);
    const owned={provider:'wechat',chatId:wxInput.chatId,readyAt:wxReady};
    const reopened=await invoke('summary-history',owned);
    assert.equal(reopened.records.length,1);
    assert.equal(reopened.records[0].id,wxInput.operationId);
    assert.equal(reopened.records[0].result.refId,null,'evidence does not persist across connections');
    assert.equal((await invoke('summary-task-target',wxInput.operationId)).readyAt,wxReady);
    assert.equal((await invoke('summary-history',{...owned,chatId:'another-chat'})).records.length,0);
    assert.doesNotMatch(fs.readFileSync(historyFile,'utf8'),/合成微信对话|测试摘要|fixture@g.us/);
    const historyReopen=createSummaryHistory(historyFile,storage);
    const key=summaryScopeKey({service:wx,provider:'wechat',mode:'local',account:wxAccount});
    const onDisk=await historyReopen.list([key],owned.chatId);
    assert.equal(onDisk[0].result.conclusions[0].text,'测试摘要');
    assert.equal(onDisk[0].result.refId,undefined);
    assert.equal(fs.statSync(historyFile).mode & 0o777,0o600);
    wxAccount='another-account';
    assert.equal((await invoke('summary-history',owned)).records.length,0);
    assert.equal((await invoke('summary-task-target',wxInput.operationId)).ok,false);
    workflow.invalidate();

    // SSE streaming + reasoningEffort auto-fallback + timeout retry verification
    const ssePayloads = [];
    const sseOut = await askModel(endpointRecord, 'fixture', 'test', [{ ref: 1, text: 'hello' }], {
      stream: true,
      reasoningEffort: 'low',
      fetcher: async (_url, options) => {
        const body = JSON.parse(options.body);
        ssePayloads.push(body);
        if (ssePayloads.length === 1) {
          return new Response(JSON.stringify({ error: { param: 'reasoning', message: 'Unsupported parameter: reasoning' } }), { status: 400 });
        }
        const streamBody = [
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"{\\"events\\":"}\n\n',
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"[]}"}\n\n',
          'event: response.completed\ndata: {"type":"response.completed","response":{"output_text":"{\\"events\\":[]}"}}\n\n',
        ].join('');
        return new Response(streamBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      },
    });
    assert.equal(sseOut, '{"events":[]}');
    assert.deepEqual(ssePayloads[0].reasoning, { effort: 'low' });
    assert.equal(ssePayloads[1].reasoning, undefined, 'retries automatically without unsupported reasoning param');

    let timeoutTries = 0;
    const retriedOut = await askModel(fields, 'fixture', 'test', [{ ref: 1, text: 'hi' }], {
      stream: true,
      retryOnTimeout: 1,
      fetcher: async () => {
        timeoutTries++;
        if (timeoutTries === 1) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
        const chatSse = 'data: {"choices":[{"delta":{"content":"{\\"events\\":"}}]}\n\ndata: {"choices":[{"delta":{"content":"[]}"}}]}\n\ndata: [DONE]\n\n';
        return new Response(chatSse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      },
    });
    assert.equal(retriedOut, '{"events":[]}');
    assert.equal(timeoutTries, 2);

    // Failover, circuit breaker, store scene routing & IPC handlers
    resetCircuitBreaker();
    const failoverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-failover-'));
    try {
      const fStore = openModelStore(path.join(failoverDir, 'models.json'), storage);
      const pRec = fStore.put({ ...fStore.draft({ name: 'Main OpenAI', type: 'openai', model: 'gpt-5', key: 'sk-main' }), tested: true });
      const bRec = fStore.put({ ...fStore.draft({ name: 'Backup Relay', type: 'compatible', base: 'https://backup.test/v1', model: 'gpt-fallback', key: 'sk-bak' }), tested: true });
      assert.throws(() => fStore.setFallback(pRec.id), /不能与默认主模型相同/);
      fStore.setFallback(bRec.id);
      fStore.setPolicy({ assistantModelId: pRec.id, summaryModelId: bRec.id, autoFailover: true, lowReasoning: false });
      const listState = fStore.list();
      assert.equal(listState.defaultId, pRec.id);
      assert.equal(listState.fallbackId, bRec.id);
      assert.deepEqual(listState.routing, { assistantModelId: pRec.id, summaryModelId: bRec.id });
      assert.deepEqual(listState.policy, { autoFailover: true, lowReasoning: false, allowVoiceCloudFallback: false });
      assert.equal(fStore.resolveScene('assistant').primary.id, pRec.id);
      assert.equal(fStore.resolveScene('assistant').backup.id, bRec.id);
      assert.equal(fStore.resolveScene('summary').primary.id, bRec.id);
      assert.equal(fStore.resolveScene('summary').backup, null, 'same backup and summary primary should not duplicate');
      // Promoting backup swaps primary/backup cleanly
      fStore.setDefault(bRec.id);
      assert.equal(fStore.list().defaultId, bRec.id);
      assert.equal(fStore.list().fallbackId, pRec.id);

      const primaryFull = fStore.get(pRec.id);
      const backupFull = fStore.get(bRec.id);
      const hitUrls = [];
      let failoverNotice = null;
      const modelAttempts = [];
      const foFetch = async (url) => {
        hitUrls.push(url);
        if (url.includes('backup.test')) {
          return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":"from-backup"}' } }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 });
      };
      const fo1 = await askModelWithFallback({
        primary: primaryFull,
        backup: backupFull,
        getKey: (r) => fStore.credentials(r),
        instruction: 'test',
        data: [],
        options: { fetcher: foFetch, instructionOnly: true, timeoutMs: 35000 },
        onFailover: ({ to }) => { failoverNotice = to.id; },
        onModelAttempt: (event) => modelAttempts.push(event),
      });
      assert.equal(fo1.failedOver, true);
      assert.equal(fo1.usedRecord.id, backupFull.id);
      assert.equal(failoverNotice, backupFull.id);
      assert.deepEqual(modelAttempts.map(({ role, status }) => [role, status]), [['primary', 'running'], ['primary', 'error'], ['backup', 'running'], ['backup', 'ok']]);
      assert.equal(modelAttempts[1].model, primaryFull.model);
      assert.equal(modelAttempts[3].model, backupFull.model);
      assert.ok(modelAttempts[3].duration >= 0);
      assert.equal(modelAttempts[3].timeoutMs, 35000);
      // 2nd failure opens the circuit breaker; 3rd skips primary directly
      await askModelWithFallback({ primary: primaryFull, backup: backupFull, getKey: (r) => fStore.credentials(r), instruction: 'test', data: [], options: { fetcher: foFetch, instructionOnly: true } });
      hitUrls.length = 0;
      const fo3 = await askModelWithFallback({ primary: primaryFull, backup: backupFull, getKey: (r) => fStore.credentials(r), instruction: 'test', data: [], options: { fetcher: foFetch, instructionOnly: true } });
      assert.equal(fo3.circuitSkippedPrimary, true);
      assert.deepEqual(hitUrls, ['https://backup.test/v1/chat/completions']);
      // Privacy guard: local primary never leaks to remote backup when allowRemoteFailover=false
      const localOllama = { id: 'ol-1', name: 'Ollama', type: 'ollama', base: 'http://127.0.0.1:11434', model: 'qwen', tested: true };
      await assert.rejects(
        askModelWithFallback({ primary: localOllama, backup: backupFull, instruction: 't', data: [], allowRemoteFailover: false, options: { fetcher: foFetch } }),
        /服务限流|HTTP 429/,
      );
      resetCircuitBreaker();
    } finally {
      fs.rmSync(failoverDir, { recursive: true, force: true });
    }

    // IPC handlers: summary-model-fallback, summary-model-policy, summary-model-test-id
    const secondSaved = await invoke('summary-model-save', { ...fields, name: 'Second', key: 'sk-second' });
    assert.ok(secondSaved.ok);
    const testedById = await invoke('summary-model-test-id', secondSaved.record.id);
    assert.ok(testedById.ok && testedById.record.tested);
    const fbSet = await invoke('summary-model-fallback', secondSaved.record.id);
    assert.equal(fbSet.fallbackId, secondSaved.record.id);
    const polSet = await invoke('summary-model-policy', { assistantModelId: secondSaved.record.id, autoFailover: true, lowReasoning: true });
    assert.equal(polSet.routing.assistantModelId, secondSaved.record.id);

    // Local Agent CLI configuration, execution, sandbox cwd, and HTTP relay workflow
    const { parseCliArgs, buildInvocation, parseAgentResponse, discoverAgents, resolveExecutable } = require('../src/summary/agent-cli');
    assert.deepEqual(parseCliArgs('--flag "hello world" -m {{model}}'), ['--flag', 'hello world', '-m', '{{model}}']);
    assert.throws(() => parseCliArgs('--broken "unclosed'), /引号未闭合/);
    assert.throws(() => modelConfig({ name: 'Bad Custom', type: 'agent', agentKind: 'custom', agentCommand: '' }), /自定义 Agent CLI/);

    const codexCfg = modelConfig({ name: 'Local Codex', type: 'agent', agentKind: 'codex', model: '' });
    assert.equal(codexCfg.model, 'default');
    assert.equal(codexCfg.base, 'agent://codex');
    assert.equal(codexCfg.protocol, 'agent/codex');

    const codexInv = buildInvocation({ agentKind: 'codex', model: 'gpt-5.3-codex' }, '/tmp/out.txt', '/usr/local/bin/codex');
    assert.deepEqual(codexInv.args, ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '--color', 'never', '-o', '/tmp/out.txt', '-m', 'gpt-5.3-codex', '-']);
    const claudeInv = buildInvocation({ agentKind: 'claude', model: 'sonnet' }, '/tmp/out.txt', '/opt/homebrew/bin/claude');
    assert.deepEqual(claudeInv.args, ['-p', '--output-format', 'json', '--tools', '', '--no-session-persistence', '--permission-mode', 'dontAsk', '--strict-mcp-config', '--model', 'sonnet']);
    assert.equal(parseAgentResponse('claude', JSON.stringify({ type: 'result', is_error: false, result: '```json\n{"conclusions":[],"todos":[]}\n```' }), ''), '```json\n{"conclusions":[],"todos":[]}\n```');
    assert.throws(() => parseAgentResponse('claude', JSON.stringify({ is_error: true, errors: ['unknown option --test', 'private-failure-detail'] }), ''),
      (error) => /启动参数/.test(error.message) && !error.message.includes('private-failure-detail'));
    await assert.rejects(askModel(codexCfg, '', 'test', [], {
      agentResolver: () => ({ file: process.execPath }),
      agentRunner: async () => ({ code: 0, stdout: '', stderr: 'stream disconnected: private-failure-detail' }),
    }), (error) => /未返回结果.*无法连接/.test(error.message) && !error.message.includes('private-failure-detail'));

    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-bin-'));
    try {
      if (process.platform !== 'win32') {
        const bin = path.join(agentDir, '.nvm', 'versions', 'node', 'v20.20.2', 'bin');
        const inheritedBin = path.join(agentDir, 'inherited-bin');
        fs.mkdirSync(bin, { recursive: true });
        fs.mkdirSync(inheritedBin);
        fs.symlinkSync(process.execPath, path.join(bin, 'node'));
        fs.writeFileSync(path.join(inheritedBin, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
        const codex = path.join(bin, 'codex');
        fs.writeFileSync(codex, `#!/usr/bin/env node\nprocess.stdin.resume();\nprocess.stdin.on('end', () => console.log(${JSON.stringify(reply)}));\n`, { mode: 0o700 });
        const agentResolver = (command) => resolveExecutable(command, { env: { PATH: `${inheritedBin}:/usr/bin:/bin` }, home: agentDir });
        for (const agentCommand of ['', codex]) {
          assert.deepEqual(await testConnection({ ...codexCfg, agentCommand }, '', { agentResolver }), { userOnly: false });
        }
      }
      const cliScript = path.join(agentDir, 'fake-agent.js');
      const cwdLog = path.join(agentDir, 'observed-cwd.txt');
      fs.writeFileSync(cliScript, [
        'const fs = require("node:fs");',
        'let input = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (d) => { input += d; });',
        'process.stdin.on("end", () => {',
        `  fs.writeFileSync(${JSON.stringify(cwdLog)}, process.cwd());`,
        '  process.stdout.write(JSON.stringify({ conclusions: [{ text: "来自本机 Agent 的结论", refs: [1] }], todos: [] }));',
        '});',
      ].join('\n'));
      const customAgent = store.put(store.draft({
        name: 'Custom Node CLI',
        type: 'agent',
        agentKind: 'custom',
        agentCommand: process.execPath,
        agentArgs: `${JSON.stringify(cliScript)} -m {{model}}`,
        model: 'custom-v1',
      }));
      const fullAgent = store.get(customAgent.id);
      assert.equal(customAgent.remote, true);
      assert.equal(customAgent.agentKind, 'custom');
      const testedAgent = await testConnection(fullAgent, '');
      assert.deepEqual(testedAgent, { userOnly: false });
      const recordedCwd = fs.readFileSync(cwdLog, 'utf8');
      assert.notEqual(recordedCwd, process.cwd());
      assert.match(path.basename(recordedCwd), /^chatshub-agent-/);

      // Failover from HTTP relay error into verified Agent CLI
      const httpRelay = { id: 'http-relay-1', name: 'HTTP Relay', type: 'compatible', base: 'http://127.0.0.1:3000/v1', model: 'gpt-4o', tested: true };
      const foAgent = await askModelWithFallback({
        primary: httpRelay,
        backup: { ...fullAgent, tested: true },
        instruction: 'test',
        data: [{ ref: 1, text: 'synthetic' }],
        options: { fetcher: async () => new Response('', { status: 503 }) },
      });
      assert.equal(foAgent.failedOver, true);
      assert.equal(foAgent.usedRecord.id, fullAgent.id);
      assert.match(foAgent.text, /来自本机 Agent 的结论/);
      resetCircuitBreaker();
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }

    const detected = await invoke('summary-model-agents');
    assert.ok(detected.ok && Array.isArray(detected.agents));
    assert.deepEqual(detected.agents.map((a) => a.kind), discoverAgents().map((a) => a.kind));

    console.log('Summary workflow passed: secure store contract, adapters, batching, confirmation, expired source, evidence.');
  } finally { global.fetch = originalFetch; fs.rmSync(tmp, { recursive: true, force: true }); }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
