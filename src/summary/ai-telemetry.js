'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const requestTelemetry = require('./ai-request-telemetry');

const SCENE_LABELS = {
  assistant: '智能工作台',
  summary: '会话摘要',
  translation: '中英互译',
  storage: '空间智能',
  bot: '机器人问答',
  general: '其他调用',
};

function localDateKey(ms = Date.now()) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function localHourKey(ms = Date.now()) {
  const d = new Date(ms);
  return `${localDateKey(ms)}T${String(d.getHours()).padStart(2, '0')}`;
}

function percentile(sorted = [], p = 0.5) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Math.round(sorted[idx] || 0);
}

function estimateTokens(value) {
  const str = typeof value === 'string' ? value : JSON.stringify(value || '');
  if (!str) return 0;
  let cjk = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 0x2e80) cjk++;
  }
  const nonCjk = str.length - cjk;
  return Math.max(1, Math.round(cjk * 0.65 + nonCjk * 0.28));
}

function emptyState() {
  return {
    totalCalls: 0,
    successCalls: 0,
    failedCalls: 0,
    failoverCount: 0,
    estimatedInputTokens: 0,
    estimatedOutputTokens: 0,
    totalDurationMs: 0,
    byScene: {},
    byModel: {},
    dailyBuckets: {},
    hourlyBuckets: {},
    latencySamples: [],
    recentEvents: [],
    updatedAt: 0,
    requestLog: [],
    trackedCalls: 0,
  };
}

function mergeCounter(target, key, { label, name, type, ok, failedOver, tokens, durationMs }) {
  const cur = target[key] || {
    ...(label ? { label } : {}),
    ...(name ? { id: key, name, type: type || '' } : {}),
    calls: 0,
    errors: 0,
    failovers: 0,
    failoverHits: 0,
    tokens: 0,
    totalDurationMs: 0,
  };
  if (name) cur.name = name;
  if (type && !cur.type) cur.type = type;
  cur.calls += 1;
  if (!ok) cur.errors += 1;
  if (failedOver) {
    cur.failovers += 1;
    cur.failoverHits += 1;
  }
  cur.tokens += tokens;
  cur.totalDurationMs += durationMs;
  target[key] = cur;
}

function pruneBuckets(map, maxKeys) {
  const keys = Object.keys(map).sort();
  if (keys.length <= maxKeys) return map;
  const trimmed = {};
  for (const k of keys.slice(keys.length - maxKeys)) trimmed[k] = map[k];
  return trimmed;
}

function createAiTelemetry(filePath) {
  let state = emptyState();
  let saveTimer = null;
  let flushPromise = Promise.resolve();
  const clearedRequests = new Set();

  if (filePath && fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        state = {
          ...emptyState(),
          ...parsed,
          byScene: parsed.byScene && typeof parsed.byScene === 'object' ? parsed.byScene : {},
          byModel: parsed.byModel && typeof parsed.byModel === 'object' ? parsed.byModel : {},
          dailyBuckets: parsed.dailyBuckets && typeof parsed.dailyBuckets === 'object' ? parsed.dailyBuckets : {},
          hourlyBuckets: parsed.hourlyBuckets && typeof parsed.hourlyBuckets === 'object' ? parsed.hourlyBuckets : {},
          latencySamples: Array.isArray(parsed.latencySamples) ? parsed.latencySamples.slice(-200) : [],
          recentEvents: Array.isArray(parsed.recentEvents) ? parsed.recentEvents.slice(0, 80) : [],
          requestLog: Array.isArray(parsed.requestLog) ? parsed.requestLog.slice(0, requestTelemetry.LIMIT).map(requestTelemetry.cleanRequest) : [],
        };
      }
    } catch {
      state = emptyState();
    }
  }

  async function writeNow() {
    if (!filePath) return;
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${randomUUID()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    await fsp.rename(tmp, filePath);
  }

  function scheduleSave() {
    if (!filePath) return;
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flushPromise = flushPromise.then(() => writeNow()).catch(() => {});
    }, 300);
    saveTimer.unref?.();
  }

  function recordCall(event = {}) {
    if (event.requestId && clearedRequests.has(event.requestId)) {
      if (event.type === 'request_end') clearedRequests.delete(event.requestId);
      return;
    }
    if (event.requestId) {
      requestTelemetry.recordRequest(state, event);
      if (event.type === 'request_end' || event.type === 'request_start') {
        state.updatedAt = Date.now();
        scheduleSave();
        return;
      }
      state.trackedCalls = (state.trackedCalls || 0) + 1;
    }
    const {
    scene = 'general',
    modelId = '',
    modelName = '',
    modelType = '',
    ok = true,
    durationMs = 0,
    inputTokens = 0,
    outputTokens = 0,
    failedOver = false,
    fromModelName = '',
    error = '',
    at = Date.now(),
    } = event;
    const cleanScene = SCENE_LABELS[scene] ? scene : 'general';
    const dur = Math.max(0, Math.round(Number(durationMs) || 0));
    const inTok = Math.max(0, Math.round(Number(inputTokens) || 0));
    const outTok = Math.max(0, Math.round(Number(outputTokens) || 0));
    const totalTok = inTok + outTok;
    const ts = Number.isFinite(Number(at)) && Number(at) > 0 ? Number(at) : Date.now();
    const mKey = String(modelId || modelName || 'unknown').slice(0, 80);
    const mName = String(modelName || mKey).slice(0, 80);
    const mType = String(modelType || '').slice(0, 24);

    state.totalCalls += 1;
    if (ok) state.successCalls += 1;
    else state.failedCalls += 1;
    if (failedOver) state.failoverCount += 1;
    state.estimatedInputTokens += inTok;
    state.estimatedOutputTokens += outTok;
    state.totalDurationMs += dur;
    state.updatedAt = ts;

    state.latencySamples.push(dur);
    if (state.latencySamples.length > 200) state.latencySamples = state.latencySamples.slice(-200);

    mergeCounter(state.byScene, cleanScene, { label: SCENE_LABELS[cleanScene], ok, failedOver, tokens: totalTok, durationMs: dur });
    mergeCounter(state.byModel, mKey, { name: mName, type: mType, ok, failedOver, tokens: totalTok, durationMs: dur });

    const dayKey = localDateKey(ts);
    const dayBucket = state.dailyBuckets[dayKey] || {
      date: dayKey, calls: 0, successCalls: 0, failedCalls: 0, failovers: 0,
      inputTokens: 0, outputTokens: 0, totalDurationMs: 0, byScene: {}, byModel: {},
    };
    dayBucket.calls += 1;
    if (ok) dayBucket.successCalls += 1;
    else dayBucket.failedCalls += 1;
    if (failedOver) dayBucket.failovers += 1;
    dayBucket.inputTokens += inTok;
    dayBucket.outputTokens += outTok;
    dayBucket.totalDurationMs += dur;
    dayBucket.byScene ||= {};
    dayBucket.byModel ||= {};
    mergeCounter(dayBucket.byScene, cleanScene, { label: SCENE_LABELS[cleanScene], ok, failedOver, tokens: totalTok, durationMs: dur });
    mergeCounter(dayBucket.byModel, mKey, { name: mName, type: mType, ok, failedOver, tokens: totalTok, durationMs: dur });
    state.dailyBuckets[dayKey] = dayBucket;
    state.dailyBuckets = pruneBuckets(state.dailyBuckets, 35);

    const hrKey = localHourKey(ts);
    const hrBucket = state.hourlyBuckets[hrKey] || {
      hour: hrKey, calls: 0, successCalls: 0, failedCalls: 0, failovers: 0,
      inputTokens: 0, outputTokens: 0, totalDurationMs: 0,
    };
    hrBucket.calls += 1;
    if (ok) hrBucket.successCalls += 1;
    else hrBucket.failedCalls += 1;
    if (failedOver) hrBucket.failovers += 1;
    hrBucket.inputTokens += inTok;
    hrBucket.outputTokens += outTok;
    hrBucket.totalDurationMs += dur;
    state.hourlyBuckets[hrKey] = hrBucket;
    state.hourlyBuckets = pruneBuckets(state.hourlyBuckets, 48);

    state.recentEvents.unshift({
      at: ts,
      scene: cleanScene,
      sceneLabel: SCENE_LABELS[cleanScene],
      modelName: mName,
      ok: !!ok,
      failedOver: !!failedOver,
      fromModelName: failedOver ? String(fromModelName || '').slice(0, 60) : '',
      durationMs: dur,
      tokens: totalTok,
      inputTokens: inTok,
      outputTokens: outTok,
      error: ok ? '' : String(error || '调用失败').slice(0, 140),
    });
    if (state.recentEvents.length > 80) state.recentEvents = state.recentEvents.slice(0, 80);

    scheduleSave();
  }

  function buildDailySeries(days, nowMs) {
    const series = [];
    for (let i = days - 1; i >= 0; i--) {
      const key = localDateKey(nowMs - i * 86400_000);
      const b = state.dailyBuckets[key];
      const calls = b?.calls || 0;
      series.push({
        key,
        label: key.slice(5),
        calls,
        successCalls: b?.successCalls || 0,
        failedCalls: b?.failedCalls || 0,
        failovers: b?.failovers || 0,
        inputTokens: b?.inputTokens || 0,
        outputTokens: b?.outputTokens || 0,
        tokens: (b?.inputTokens || 0) + (b?.outputTokens || 0),
        avgDurationMs: calls ? Math.round((b.totalDurationMs || 0) / calls) : 0,
      });
    }
    return series;
  }

  function buildHourlySeries(hours, nowMs) {
    const series = [];
    const dayStart = new Date(nowMs);
    dayStart.setHours(0, 0, 0, 0);
    for (let index = 0; index < hours; index++) {
      const point = new Date(dayStart);
      point.setHours(index);
      const key = localHourKey(point.getTime());
      const b = state.hourlyBuckets[key];
      const calls = b?.calls || 0;
      series.push({
        key,
        label: `${key.slice(11)}:00`,
        calls,
        successCalls: b?.successCalls || 0,
        failedCalls: b?.failedCalls || 0,
        failovers: b?.failovers || 0,
        inputTokens: b?.inputTokens || 0,
        outputTokens: b?.outputTokens || 0,
        tokens: (b?.inputTokens || 0) + (b?.outputTokens || 0),
        avgDurationMs: calls ? Math.round((b.totalDurationMs || 0) / calls) : 0,
      });
    }
    return series;
  }

  function aggregateBuckets(buckets = []) {
    const sceneMap = {};
    const modelMap = {};
    let calls = 0, successCalls = 0, failedCalls = 0, failovers = 0, inTok = 0, outTok = 0, dur = 0;
    for (const b of buckets) {
      if (!b) continue;
      calls += b.calls || 0;
      successCalls += b.successCalls || 0;
      failedCalls += b.failedCalls || 0;
      failovers += b.failovers || 0;
      inTok += b.inputTokens || 0;
      outTok += b.outputTokens || 0;
      dur += b.totalDurationMs || 0;
      for (const [sk, sv] of Object.entries(b.byScene || {})) {
        const cur = sceneMap[sk] || { label: sv.label || SCENE_LABELS[sk] || sk, calls: 0, errors: 0, failovers: 0, tokens: 0, totalDurationMs: 0 };
        cur.calls += sv.calls || 0;
        cur.errors += sv.errors || 0;
        cur.failovers += sv.failovers || 0;
        cur.tokens += sv.tokens || 0;
        cur.totalDurationMs += sv.totalDurationMs || 0;
        sceneMap[sk] = cur;
      }
      for (const [mk, mv] of Object.entries(b.byModel || {})) {
        const cur = modelMap[mk] || { id: mk, name: mv.name || mk, type: mv.type || '', calls: 0, errors: 0, failovers: 0, failoverHits: 0, tokens: 0, totalDurationMs: 0 };
        if (mv.name) cur.name = mv.name;
        cur.calls += mv.calls || 0;
        cur.errors += mv.errors || 0;
        cur.failovers += mv.failovers || mv.failoverHits || 0;
        cur.failoverHits += mv.failoverHits || mv.failovers || 0;
        cur.tokens += mv.tokens || 0;
        cur.totalDurationMs += mv.totalDurationMs || 0;
        modelMap[mk] = cur;
      }
    }
    return { calls, successCalls, failedCalls, failovers, inTok, outTok, dur, sceneMap, modelMap };
  }

  function summary(range = 'all', nowMs = Date.now()) {
    if (range && typeof range === 'object') {
      const result = requestTelemetry.dashboard(state, range, nowMs, SCENE_LABELS);
      if (result.legacyCalls) result.historical = summary(result.range, nowMs);
      return result;
    }
    const safeRange = ['today', '7d', '30d', 'all'].includes(range) ? range : 'all';
    const sortedLat = [...state.latencySamples].sort((a, b) => a - b);
    let totalCalls = state.totalCalls;
    let successCalls = state.successCalls;
    let failedCalls = state.failedCalls;
    let failoverCount = state.failoverCount;
    let estimatedInputTokens = state.estimatedInputTokens;
    let estimatedOutputTokens = state.estimatedOutputTokens;
    let totalDurationMs = state.totalDurationMs;
    let sceneSource = state.byScene;
    let modelSource = state.byModel;
    let series;
    let minEventAt = 0;

    if (safeRange === 'today') {
      const todayKey = localDateKey(nowMs);
      const agg = aggregateBuckets(state.dailyBuckets[todayKey] ? [state.dailyBuckets[todayKey]] : []);
      totalCalls = agg.calls;
      successCalls = agg.successCalls;
      failedCalls = agg.failedCalls;
      failoverCount = agg.failovers;
      estimatedInputTokens = agg.inTok;
      estimatedOutputTokens = agg.outTok;
      totalDurationMs = agg.dur;
      sceneSource = agg.sceneMap;
      modelSource = agg.modelMap;
      series = buildHourlySeries(24, nowMs);
      const startDay = new Date(nowMs);
      startDay.setHours(0, 0, 0, 0);
      minEventAt = startDay.getTime();
    } else if (safeRange === '7d' || safeRange === '30d') {
      const days = safeRange === '7d' ? 7 : 30;
      const picked = [];
      for (let i = days - 1; i >= 0; i--) picked.push(state.dailyBuckets[localDateKey(nowMs - i * 86400_000)]);
      const agg = aggregateBuckets(picked);
      totalCalls = agg.calls;
      successCalls = agg.successCalls;
      failedCalls = agg.failedCalls;
      failoverCount = agg.failovers;
      estimatedInputTokens = agg.inTok;
      estimatedOutputTokens = agg.outTok;
      totalDurationMs = agg.dur;
      sceneSource = agg.sceneMap;
      modelSource = agg.modelMap;
      series = buildDailySeries(days, nowMs);
      minEventAt = nowMs - (days - 1) * 86400_000;
    } else {
      series = buildDailySeries(14, nowMs);
    }

    const avgDurationMs = totalCalls ? Math.round(totalDurationMs / totalCalls) : 0;
    const successRate = totalCalls ? Math.round((successCalls / totalCalls) * 1000) / 10 : 100;
    const failoverRate = totalCalls ? Math.round((failoverCount / totalCalls) * 1000) / 10 : 0;
    const events = (minEventAt ? state.recentEvents.filter((e) => Number(e.at || 0) >= minEventAt) : state.recentEvents).slice(0, 30);

    return {
      ok: true,
      range: safeRange,
      totalCalls,
      successCalls,
      failedCalls,
      successRate,
      failoverCount,
      failoverRate,
      estimatedInputTokens,
      estimatedOutputTokens,
      estimatedTotalTokens: estimatedInputTokens + estimatedOutputTokens,
      avgDurationMs,
      p50DurationMs: percentile(sortedLat, 0.5),
      p95DurationMs: percentile(sortedLat, 0.95),
      byScene: Object.entries(sceneSource).map(([key, row]) => ({
        key,
        ...row,
        avgDurationMs: row.calls ? Math.round((row.totalDurationMs || 0) / row.calls) : 0,
      })).sort((a, b) => b.calls - a.calls),
      byModel: Object.values(modelSource).map((m) => ({
        ...m,
        avgDurationMs: m.calls ? Math.round((m.totalDurationMs || 0) / m.calls) : 0,
        successRate: m.calls ? Math.round(((m.calls - (m.errors || 0)) / m.calls) * 1000) / 10 : 100,
      })).sort((a, b) => b.calls - a.calls),
      series,
      recentEvents: events,
      updatedAt: state.updatedAt,
    };
  }

  async function reset() {
    clearTimeout(saveTimer);
    saveTimer = null;
    for (const request of state.requestLog || []) if (request.status === 'pending') clearedRequests.add(request.id);
    state = emptyState();
    await flushPromise;
    await writeNow();
    return summary('all');
  }

  return { recordCall, summary, reset, estimateTokens, flush: () => flushPromise.then(() => writeNow()).catch(() => {}) };
}

module.exports = {
  SCENE_LABELS,
  estimateTokens,
  createAiTelemetry,
};
