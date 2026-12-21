'use strict';

const LIMIT = 3000;
const RETENTION_DAYS = 35;
const ERROR_CODES = new Set(['TIMEOUT', 'NETWORK', 'CANCELLED', 'INVALID_RESPONSE', 'MODEL_ERROR']);

function errorCode(error) {
  const status = Number(error?.status);
  if (Number.isInteger(status) && status >= 400 && status <= 599) return `HTTP_${status}`;
  const message = String(error?.message || error || '');
  const http = message.match(/\bHTTP[_\s:]*(\d{3})\b/i);
  if (http && Number(http[1]) >= 400 && Number(http[1]) <= 599) return `HTTP_${http[1]}`;
  if (/超时|timeout|timed out/i.test(message)) return 'TIMEOUT';
  if (/取消|abort|cancel/i.test(message)) return 'CANCELLED';
  if (/连接|网络|network|fetch failed|ECONN/i.test(message)) return 'NETWORK';
  if (/JSON|可用文本|响应格式/i.test(message)) return 'INVALID_RESPONSE';
  return 'MODEL_ERROR';
}

const numeric = (value) => Number.isFinite(Number(value)) ? Math.max(0, Math.round(Number(value))) : 0;
const label = (value, size = 100) => String(value || '').slice(0, size);
const sum = (rows, field) => rows.reduce((total, row) => total + (typeof field === 'function' ? field(row) : row[field] || 0), 0);
const quantile = (rows, fraction) => {
  if (!rows.length) return null;
  const values = rows.map((row) => row.durationMs).sort((left, right) => left - right);
  return values[Math.max(0, Math.ceil(values.length * fraction) - 1)];
};

function cleanAttempt(event) {
  const code = label(event.errorCode || errorCode(event.error), 32);
  return {
    index: numeric(event.attemptIndex),
    modelId: label(event.modelId), modelName: label(event.modelName), modelType: label(event.modelType, 24),
    role: event.role === 'backup' ? 'backup' : 'primary',
    at: numeric(event.at), durationMs: numeric(event.durationMs),
    inputTokens: numeric(event.inputTokens), outputTokens: numeric(event.outputTokens),
    ok: event.ok === true,
    errorCode: event.ok === true ? '' : (/^HTTP_[45]\d\d$/.test(code) || ERROR_CODES.has(code) ? code : 'MODEL_ERROR'),
  };
}

function cleanRequest(request) {
  return {
    id: label(request.id), scene: label(request.scene, 24), startedAt: numeric(request.startedAt),
    completedAt: numeric(request.completedAt), durationMs: numeric(request.durationMs),
    status: ['success', 'failed', 'cancelled'].includes(request.status) ? request.status : 'interrupted',
    circuitSkippedPrimary: request.circuitSkippedPrimary === true,
    attempts: (Array.isArray(request.attempts) ? request.attempts : []).slice(0, 8).map(cleanAttempt),
  };
}

function recordRequest(state, event) {
  const id = label(event.requestId);
  if (!id) return;
  state.requestLog ||= [];
  let request = state.requestLog.find((entry) => entry.id === id);
  if (!request) {
    request = { id, scene: label(event.scene, 24), startedAt: numeric(event.requestStartedAt || event.at || Date.now()),
      completedAt: 0, durationMs: 0, status: 'pending', circuitSkippedPrimary: false, attempts: [] };
    state.requestLog.push(request);
  }
  if (event.type === 'request_end') {
    request.completedAt = numeric(event.at || Date.now());
    request.durationMs = numeric(event.durationMs);
    request.status = ['success', 'failed', 'cancelled'].includes(event.status) ? event.status : 'failed';
    request.circuitSkippedPrimary = event.circuitSkippedPrimary === true;
  } else if (event.type !== 'request_start' && request.attempts.length < 8) {
    const attempt = cleanAttempt(event);
    if (!request.attempts.some((entry) => entry.index === attempt.index)) request.attempts.push(attempt);
  }
  const cutoff = Date.now() - RETENTION_DAYS * 86400_000;
  state.requestLog = state.requestLog.filter((entry) => entry.startedAt >= cutoff)
    .sort((left, right) => right.startedAt - left.startedAt).slice(0, LIMIT);
}

function dashboard(state, query, nowMs, sceneLabels) {
  const range = ['today', '7d', '30d', 'all'].includes(query.range) ? query.range : '7d';
  const midnight = new Date(nowMs);
  midnight.setHours(0, 0, 0, 0);
  const start = new Date(midnight);
  start.setDate(start.getDate() - (range === '30d' ? 29 : range === '7d' ? 6 : 0));
  const oldestDay = new Date(midnight);
  oldestDay.setDate(oldestDay.getDate() - 34);
  const minimum = range === 'all' ? oldestDay.getTime() : start.getTime();
  const retained = (state.requestLog || []).filter((request) => request.startedAt >= minimum && request.startedAt <= nowMs);
  const requests = retained.filter((request) => (!query.scene || request.scene === query.scene)
    && (!query.modelId || request.attempts.some((attempt) => attempt.modelId === query.modelId)))
    .map((request) => {
      const terminal = ['success', 'failed', 'cancelled'].includes(request.status);
      const switched = request.attempts.some((attempt) => attempt.role === 'backup');
      return { ...request, sceneLabel: sceneLabels[request.scene] || sceneLabels.general,
        outcome: request.status === 'success' ? (switched ? 'rescued' : 'direct') : terminal ? request.status : request.status === 'pending' ? 'pending' : 'interrupted',
        inputTokens: sum(request.attempts, 'inputTokens'), outputTokens: sum(request.attempts, 'outputTokens'),
        waitMs: terminal ? Math.max(0, request.durationMs - sum(request.attempts, 'durationMs')) : null };
    });
  const completed = requests.filter((request) => ['direct', 'rescued', 'failed'].includes(request.outcome));
  const attempts = requests.flatMap((request) => request.attempts);
  const rescued = completed.filter((request) => request.outcome === 'rescued').length;
  const failed = completed.filter((request) => request.outcome === 'failed').length;
  const switched = completed.filter((request) => request.attempts.some((attempt) => attempt.role === 'backup'));
  const group = (keyFor, entries, valueFor) => {
    const grouped = new Map();
    for (const entry of entries) {
      const key = keyFor(entry);
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(entry);
    }
    return [...grouped].map(([key, members]) => valueFor(key, members));
  };
  const models = group((attempt) => attempt.modelId, attempts, (id, members) => ({
    id, name: members[0].modelName || id, calls: members.length,
    inputTokens: sum(members, 'inputTokens'), outputTokens: sum(members, 'outputTokens'),
    tokens: sum(members, (attempt) => attempt.inputTokens + attempt.outputTokens),
    errors: members.filter((attempt) => !attempt.ok && attempt.errorCode !== 'CANCELLED').length,
    cancelledCalls: members.filter((attempt) => attempt.errorCode === 'CANCELLED').length, p95DurationMs: quantile(members, .95),
  }));
  const byScene = group((request) => request.scene, requests, (key, members) => ({ key, label: sceneLabels[key] || sceneLabels.general,
    calls: members.length, tokens: sum(members, (request) => request.inputTokens + request.outputTokens) }));
  const byModelType = group((attempt) => attempt.modelType === 'ollama' || attempt.modelType === 'local' ? 'local' : 'cloud', attempts, (key, members) => ({
    key,
    label: key === 'local' ? '本地模型' : '云端 API',
    calls: members.length,
    tokens: sum(members, (attempt) => attempt.inputTokens + attempt.outputTokens),
    errors: members.filter((attempt) => !attempt.ok && attempt.errorCode !== 'CANCELLED').length,
    p95DurationMs: quantile(members, .95),
  }));
  const byRole = group((attempt) => attempt.role === 'backup' ? 'backup' : 'primary', attempts, (key, members) => ({
    key,
    label: key === 'backup' ? '备用模型' : '主力模型',
    calls: members.length,
    tokens: sum(members, (attempt) => attempt.inputTokens + attempt.outputTokens),
    errors: members.filter((attempt) => !attempt.ok && attempt.errorCode !== 'CANCELLED').length,
  }));
  const outcomes = group((request) => request.outcome, requests, (key, members) => ({ key, calls: members.length,
    tokens: sum(members, (request) => request.inputTokens + request.outputTokens) }));
  const series = [];
  const cursor = new Date(range === 'all' ? Math.max(midnight.getTime() - 34 * 86400_000, minimum) : start.getTime());
  cursor.setHours(0, 0, 0, 0);
  const pointCount = range === 'today' ? 24 : range === 'all' ? 35 : range === '30d' ? 30 : 7;
  for (let index = 0; index < pointCount; index++) {
    const from = cursor.getTime();
    const pointLabel = range === 'today' ? `${String(cursor.getHours()).padStart(2, '0')}:00` : `${cursor.getMonth() + 1}/${cursor.getDate()}`;
    if (range === 'today') cursor.setHours(cursor.getHours() + 1);
    else cursor.setDate(cursor.getDate() + 1);
    const members = requests.filter((request) => request.startedAt >= from && request.startedAt < cursor.getTime());
    const finished = members.filter((request) => ['direct', 'rescued', 'failed'].includes(request.outcome));
    series.push({ label: pointLabel, requests: members.length, calls: sum(members, (request) => request.attempts.length),
      inputTokens: sum(members, 'inputTokens'), outputTokens: sum(members, 'outputTokens'),
      failovers: members.filter((request) => request.outcome === 'rescued').length,
      failures: members.filter((request) => request.outcome === 'failed').length,
      p50DurationMs: quantile(finished, .5), p95DurationMs: quantile(finished, .95) });
  }
  const hourly = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    label: `${String(hour).padStart(2, '0')}h`,
    requests: 0,
    calls: 0,
    failovers: 0,
    failures: 0,
  }));
  for (const request of requests) {
    const h = new Date(request.startedAt).getHours();
    if (!Number.isInteger(h) || h < 0 || h > 23) continue;
    hourly[h].requests += 1;
    hourly[h].calls += request.attempts.length;
    if (request.outcome === 'rescued') hourly[h].failovers += 1;
    if (request.outcome === 'failed') hourly[h].failures += 1;
  }
  const histogram = [0, 1000, 3000, 5000, 10000].map((minimumMs, index, boundaries) => ({
    label: ['<1s', '1–3s', '3–5s', '5–10s', '≥10s'][index],
    count: completed.filter((request) => request.durationMs >= minimumMs && request.durationMs < (boundaries[index + 1] || Infinity)).length,
  }));
  const failedAttemptTokens = sum(attempts.filter((attempt) => !attempt.ok), (attempt) => attempt.inputTokens + attempt.outputTokens);
  return {
    ok: true, range, requests, series, hourly, byScene, byModel: models, byModelType, byRole, outcomes, histogram,
    errors: group((attempt) => attempt.errorCode, attempts.filter((attempt) => !attempt.ok && attempt.errorCode !== 'CANCELLED'), (code, members) => ({ code, count: members.length })),
    totalRequests: requests.length, totalCalls: attempts.length, completedRequests: completed.length,
    directRequests: completed.filter((request) => request.outcome === 'direct').length,
    circuitSkippedRequests: requests.filter((request) => request.circuitSkippedPrimary).length,
    failedAttemptTokens,
    failedRequests: failed, rescuedRequests: rescued, switchedRequests: switched.length,
    successRate: completed.length ? Math.round((completed.length - failed) / completed.length * 10000) / 100 : null,
    p50DurationMs: quantile(completed, .5), p95DurationMs: quantile(completed, .95),
    inputTokens: sum(attempts, 'inputTokens'), outputTokens: sum(attempts, 'outputTokens'),
    avgRecoveryMs: switched.length ? Math.round(sum(switched, (request) => Math.max(0, request.durationMs
      - (request.attempts[0]?.role === 'primary' ? request.attempts[0].durationMs : 0))) / switched.length) : null,
    sceneOptions: [...new Set(retained.map((request) => request.scene))].map((key) => ({ key, label: sceneLabels[key] || sceneLabels.general })),
    modelOptions: group((attempt) => attempt.modelId, retained.flatMap((request) => request.attempts), (id, members) => ({ id, name: members[0].modelName || id })),
    retentionLimit: LIMIT, retentionDays: RETENTION_DAYS, retainedRequests: state.requestLog?.length || 0,
    legacyCalls: Math.max(0, state.totalCalls - (state.trackedCalls || 0)), updatedAt: state.updatedAt,
  };
}

module.exports = { errorCode, cleanRequest, recordRequest, dashboard, LIMIT };
