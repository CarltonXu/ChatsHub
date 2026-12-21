'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAiTelemetry } = require('../src/summary/ai-telemetry');
const { LIMIT, errorCode } = require('../src/summary/ai-request-telemetry');
const { askModelWithFallback, setTelemetryRecorder, resetCircuitBreaker } = require('../src/summary/summary-models');

function record(telemetry, id, { at = Date.now() - 100, scene = 'assistant', status = 'success', duration = 3000, backup = false, primaryOk = !backup } = {}) {
  telemetry.recordCall({ type: 'request_start', requestId: id, requestStartedAt: at, scene, at });
  const primary = { requestId: id, requestStartedAt: at, scene, modelId: 'primary', modelName: 'Primary', modelType: 'compatible',
    role: 'primary', attemptIndex: 1, at, durationMs: 1000, inputTokens: 100, outputTokens: primaryOk ? 20 : 0, ok: primaryOk, errorCode: primaryOk ? '' : 'HTTP_429' };
  telemetry.recordCall(primary);
  if (backup) telemetry.recordCall({ ...primary, modelId: 'backup', modelName: 'Backup', role: 'backup', at: at + 1100,
    attemptIndex: 2, durationMs: 1500, inputTokens: 100, outputTokens: status === 'success' ? 30 : 0,
    ok: status === 'success', errorCode: status === 'success' ? '' : 'TIMEOUT', failedOver: true });
  telemetry.recordCall({ type: 'request_end', requestId: id, scene, requestStartedAt: at, at: at + duration, durationMs: duration, status });
}

test('request telemetry distinguishes requests, attempts, recovery, cancellation and exact totals', () => {
  const telemetry = createAiTelemetry();
  record(telemetry, 'direct');
  record(telemetry, 'recovered', { backup: true });
  record(telemetry, 'failed', { backup: true, status: 'failed', duration: 13000 });
  record(telemetry, 'cancelled', { status: 'cancelled', primaryOk: false });
  const result = telemetry.summary({ range: '7d' });
  assert.equal(result.totalRequests, 4);
  assert.equal(result.totalCalls, 6);
  assert.equal(result.completedRequests, 3);
  assert.equal(result.rescuedRequests, 1);
  assert.equal(result.failedRequests, 1);
  assert.equal(result.switchedRequests, 2);
  assert.equal(result.successRate, 66.67);
  assert.equal(result.p50DurationMs, 3000);
  assert.equal(result.p95DurationMs, 13000);
  assert.equal(result.inputTokens, 600);
  assert.equal(result.outputTokens, 50);
  assert.equal(result.requests.find((entry) => entry.id === 'recovered').waitMs, 500);
  assert.equal(result.series.reduce((total, entry) => total + entry.requests, 0), 4);
  assert.equal(result.series.reduce((total, entry) => total + entry.calls, 0), 6);
  assert.equal(result.byModel.reduce((total, entry) => total + entry.tokens, 0), 650);
  assert.equal(result.byScene.reduce((total, entry) => total + entry.tokens, 0), 650);
  assert.equal(result.histogram.reduce((total, entry) => total + entry.count, 0), 3);
  assert.equal(result.outcomes.reduce((total, entry) => total + entry.calls, 0), 4);
});

test('calendar ranges, hourly bins, model-chain filters and empty samples use one population', () => {
  const telemetry = createAiTelemetry();
  const now = new Date();
  now.setHours(23, 59, 59, 999);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const weekStart = new Date(today);
  weekStart.setDate(weekStart.getDate() - 6);
  record(telemetry, 'boundary', { at: weekStart.getTime() + 100, scene: 'summary', duration: 15000 });
  record(telemetry, 'last', { at: today.getTime() + 100, backup: true, duration: 2500 });
  record(telemetry, 'outside', { at: weekStart.getTime() - 1000, duration: 22000 });
  const week = telemetry.summary({ range: '7d' }, now.getTime());
  assert.equal(week.totalRequests, 2);
  assert.equal(week.series[0].requests, 1);
  assert.equal(week.p95DurationMs, 15000);
  const daily = telemetry.summary({ range: 'today' }, now.getTime());
  assert.equal(daily.totalRequests, 1);
  assert.equal(daily.series.length, 24);
  assert.equal(daily.series[0].calls, 2);
  assert.equal(daily.series[1].p50DurationMs, null);
  const backup = telemetry.summary({ range: '7d', modelId: 'backup' }, now.getTime());
  assert.equal(backup.totalRequests, 1);
  assert.equal(backup.totalCalls, 2);
  assert.equal(backup.byModel.length, 2);
  const summaryOnly = telemetry.summary({ range: '7d', scene: 'summary' }, now.getTime());
  assert.equal(summaryOnly.p50DurationMs, 15000);
  const empty = telemetry.summary({ range: 'today', modelId: 'nonexistent' }, now.getTime());
  assert.equal(empty.successRate, null);
  assert.equal(empty.p95DurationMs, null);
  const all = telemetry.summary({ range: 'all' }, now.getTime());
  assert.equal(all.series.reduce((total, entry) => total + entry.requests, 0), all.totalRequests);
});

test('legacy aggregates stay separate and reload never persists raw payloads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatshub-request-telemetry-'));
  const file = path.join(dir, 'telemetry.json');
  try {
    const telemetry = createAiTelemetry(file);
    telemetry.recordCall({ scene: 'summary', modelName: 'Old', ok: true });
    record(telemetry, 'new', { backup: true });
    telemetry.recordCall({ type: 'request_start', requestId: 'unfinished', scene: 'summary', at: Date.now(),
      requestBody: 'private prompt', apiKey: 'private key' });
    await telemetry.flush();
    const serialized = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(serialized, /private prompt|private key|requestBody|apiKey/);
    const loaded = createAiTelemetry(file);
    const result = loaded.summary({ range: 'today' });
    assert.equal(result.legacyCalls, 1);
    assert.equal(result.historical.totalCalls, 3);
    assert.equal(result.totalRequests, 2);
    assert.equal(result.totalCalls, 2);
    assert.equal(result.requests.find((request) => request.id === 'unfinished').outcome, 'interrupted');
    await telemetry.reset();
    await loaded.reset();
    assert.equal(loaded.summary({ range: 'all' }).totalRequests, 0);
    assert.equal(loaded.summary().totalCalls, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('request retention is bounded and stale entries cannot distort current charts', () => {
  const telemetry = createAiTelemetry();
  for (let index = 0; index < LIMIT + 2; index++) {
    telemetry.recordCall({ type: 'request_start', requestId: `request-${index}`, at: Date.now() + index, scene: 'summary' });
  }
  const future = Date.now() + LIMIT + 500;
  assert.equal(telemetry.summary({ range: 'all' }, future).retainedRequests, LIMIT);
  telemetry.recordCall({ type: 'request_start', requestId: 'expired', at: Date.now() - 40 * 86400_000 });
  assert.equal(telemetry.summary({ range: 'all' }, future).requests.some((entry) => entry.id === 'expired'), false);
});

test('actual model dispatch emits linked success, failure, cancellation and circuit-skip metadata without prompt contents', async () => {
  resetCircuitBreaker();
  const telemetry = createAiTelemetry();
  const captured = [];
  setTelemetryRecorder((event) => { captured.push(event); telemetry.recordCall(event); });
  const primary = { id: 'primary', name: 'Primary', type: 'compatible', tested: true, model: 'main', protocol: 'openai/chat_completions', base: 'https://primary.example/v1' };
  const backup = { ...primary, id: 'backup', name: 'Backup', base: 'https://backup.example/v1' };
  const fetcher = async (url) => String(url).includes('primary') ? new Response('private-error-body', { status: 503 })
    : new Response(JSON.stringify({ choices: [{ message: { content: 'private-response-content' } }] }), { headers: { 'content-type': 'application/json' } });
  try {
    for (let index = 0; index < 4; index++) await askModelWithFallback({ primary, backup, instruction: 'private-prompt', data: 'private-chat', options: { fetcher, stream: false, instructionOnly: true } });
    const result = telemetry.summary({ range: 'today' });
    assert.equal(result.totalRequests, 4);
    assert.equal(result.rescuedRequests, 4);
    assert.ok(result.requests.some((request) => request.circuitSkippedPrimary));
    assert.ok(result.requests.every((request) => request.attempts.some((attempt) => attempt.role === 'backup')));
    const first = captured.find((event) => event.errorCode);
    assert.equal(first.errorCode, 'HTTP_503');
    assert.doesNotMatch(JSON.stringify(captured), /private-prompt|private-chat|private-error-body|private-response-content/);
    resetCircuitBreaker();
    await assert.rejects(askModelWithFallback({ primary, instruction: 'test', options: { fetcher, instructionOnly: true } }));
    assert.equal(telemetry.summary({ range: 'today' }).failedRequests, 1);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(askModelWithFallback({ primary, options: { signal: controller.signal, instructionOnly: true, fetcher: async () => { throw new Error('aborted'); } } }));
    assert.ok(telemetry.summary({ range: 'today' }).outcomes.some((outcome) => outcome.key === 'cancelled'));
  } finally { setTelemetryRecorder(null); resetCircuitBreaker(); }
});

test('telemetry errors classify safe structured codes instead of storing provider or prompt text', () => {
  assert.equal(errorCode({ status: 429, message: 'private content' }), 'HTTP_429');
  assert.equal(errorCode(new Error('模型响应超时')), 'TIMEOUT');
  assert.equal(errorCode(new Error('private content')), 'MODEL_ERROR');
  assert.equal(errorCode(new Error('操作已取消')), 'CANCELLED');
});

test('legacy hourly trend uses the same natural day as its overview totals', () => {
  const telemetry = createAiTelemetry();
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  const today = new Date(now);
  today.setHours(1, 0, 0, 0);
  telemetry.recordCall({ at: today.getTime(), inputTokens: 20, outputTokens: 5, ok: true });
  telemetry.recordCall({ at: today.getTime() - 86400_000, inputTokens: 200, outputTokens: 50, ok: true });
  const result = telemetry.summary({ range: 'today' }, now.getTime());
  assert.equal(result.historical.totalCalls, 1);
  assert.equal(result.historical.series.reduce((total, point) => total + point.calls, 0), 1);
  assert.equal(result.historical.series[1].inputTokens, 20);
});

test('clearing telemetry during an active request does not recreate a partial chain after it finishes', async () => {
  const telemetry = createAiTelemetry();
  const request = { requestId: 'inflight', requestStartedAt: Date.now(), scene: 'summary' };
  telemetry.recordCall({ ...request, type: 'request_start' });
  await telemetry.reset();
  telemetry.recordCall({ ...request, modelId: 'primary', attemptIndex: 1, ok: true, inputTokens: 100, outputTokens: 20 });
  telemetry.recordCall({ ...request, type: 'request_end', status: 'success', durationMs: 1000 });
  assert.equal(telemetry.summary({ range: 'all' }).totalRequests, 0);
  assert.equal(telemetry.summary().totalCalls, 0);
  record(telemetry, 'fresh');
  assert.equal(telemetry.summary({ range: 'all' }).totalRequests, 1);
});

test('telemetry aggregates modelType (local vs cloud), attempt roles, 24h hourly slots, circuit skips and retry tokens', () => {
  const telemetry = createAiTelemetry();
  const base = new Date();
  base.setHours(9, 15, 0, 0);
  const t1 = base.getTime();
  const t2 = base.getTime() + 3600_000;
  telemetry.recordCall({ type: 'request_start', requestId: 'loc-1', requestStartedAt: t1, scene: 'summary', at: t1 });
  telemetry.recordCall({ requestId: 'loc-1', requestStartedAt: t1, scene: 'summary', modelId: 'ollama-qwen', modelName: 'Qwen Local', modelType: 'ollama', role: 'primary', attemptIndex: 1, at: t1, durationMs: 800, inputTokens: 200, outputTokens: 50, ok: true });
  telemetry.recordCall({ type: 'request_end', requestId: 'loc-1', requestStartedAt: t1, scene: 'summary', at: t1 + 800, durationMs: 800, status: 'success' });

  telemetry.recordCall({ type: 'request_start', requestId: 'cld-1', requestStartedAt: t2, scene: 'assistant', at: t2 });
  telemetry.recordCall({ requestId: 'cld-1', requestStartedAt: t2, scene: 'assistant', modelId: 'p-1', modelName: 'Primary', modelType: 'compatible', role: 'primary', attemptIndex: 1, at: t2, durationMs: 600, inputTokens: 300, outputTokens: 0, ok: false, errorCode: 'HTTP_503' });
  telemetry.recordCall({ requestId: 'cld-1', requestStartedAt: t2, scene: 'assistant', modelId: 'b-1', modelName: 'Backup', modelType: 'openai', role: 'backup', attemptIndex: 2, at: t2 + 700, durationMs: 900, inputTokens: 300, outputTokens: 80, ok: true, failedOver: true, circuitSkippedPrimary: true });
  telemetry.recordCall({ type: 'request_end', requestId: 'cld-1', requestStartedAt: t2, scene: 'assistant', at: t2 + 1600, durationMs: 1600, status: 'success', circuitSkippedPrimary: true });

  const result = telemetry.summary({ range: 'today' }, t2 + 10_000);
  assert.equal(result.directRequests, 1);
  assert.equal(result.rescuedRequests, 1);
  assert.equal(result.circuitSkippedRequests, 1);
  assert.equal(result.failedAttemptTokens, 300);
  assert.deepEqual(Object.fromEntries(result.byModelType.map((entry) => [entry.key, entry.calls])), { local: 1, cloud: 2 });
  assert.deepEqual(Object.fromEntries(result.byRole.map((entry) => [entry.key, entry.calls])), { primary: 2, backup: 1 });
  assert.equal(result.hourly.length, 24);
  assert.equal(result.hourly[9].requests, 1);
  assert.equal(result.hourly[10].failovers, 1);
  assert.ok(result.series.some((point) => point.failovers === 1));
});
