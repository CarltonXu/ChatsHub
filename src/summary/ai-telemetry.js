'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const SCENE_LABELS = {
  assistant: '智能工作台',
  summary: '会话摘要',
  translation: '中英互译',
  storage: '空间智能',
  bot: '机器人问答',
  search: '全局搜索扩展',
  general: '其他调用',
};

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
    recentEvents: [],
    updatedAt: 0,
  };
}

function createAiTelemetry(filePath) {
  let state = emptyState();
  let saveTimer = null;
  let flushPromise = Promise.resolve();

  if (filePath && fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        state = {
          ...emptyState(),
          ...parsed,
          byScene: parsed.byScene && typeof parsed.byScene === 'object' ? parsed.byScene : {},
          byModel: parsed.byModel && typeof parsed.byModel === 'object' ? parsed.byModel : {},
          recentEvents: Array.isArray(parsed.recentEvents) ? parsed.recentEvents.slice(0, 30) : [],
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

  function recordCall({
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
  } = {}) {
    const cleanScene = SCENE_LABELS[scene] ? scene : 'general';
    const dur = Math.max(0, Math.round(Number(durationMs) || 0));
    const inTok = Math.max(0, Math.round(Number(inputTokens) || 0));
    const outTok = Math.max(0, Math.round(Number(outputTokens) || 0));

    state.totalCalls += 1;
    if (ok) state.successCalls += 1;
    else state.failedCalls += 1;
    if (failedOver) state.failoverCount += 1;
    state.estimatedInputTokens += inTok;
    state.estimatedOutputTokens += outTok;
    state.totalDurationMs += dur;
    state.updatedAt = Date.now();

    const sc = state.byScene[cleanScene] || { label: SCENE_LABELS[cleanScene], calls: 0, failovers: 0, errors: 0, tokens: 0 };
    sc.calls += 1;
    if (failedOver) sc.failovers += 1;
    if (!ok) sc.errors += 1;
    sc.tokens += inTok + outTok;
    state.byScene[cleanScene] = sc;

    const mKey = String(modelId || modelName || 'unknown').slice(0, 80);
    const md = state.byModel[mKey] || {
      id: mKey,
      name: String(modelName || mKey).slice(0, 80),
      type: String(modelType || '').slice(0, 24),
      calls: 0,
      errors: 0,
      failoverHits: 0,
      tokens: 0,
      totalDurationMs: 0,
    };
    if (modelName) md.name = String(modelName).slice(0, 80);
    md.calls += 1;
    if (!ok) md.errors += 1;
    if (failedOver) md.failoverHits += 1;
    md.tokens += inTok + outTok;
    md.totalDurationMs += dur;
    state.byModel[mKey] = md;

    state.recentEvents.unshift({
      at: state.updatedAt,
      scene: cleanScene,
      sceneLabel: SCENE_LABELS[cleanScene],
      modelName: md.name,
      ok: !!ok,
      failedOver: !!failedOver,
      fromModelName: failedOver ? String(fromModelName || '').slice(0, 60) : '',
      durationMs: dur,
      tokens: inTok + outTok,
      error: ok ? '' : String(error || '调用失败').slice(0, 140),
    });
    if (state.recentEvents.length > 30) state.recentEvents = state.recentEvents.slice(0, 30);

    scheduleSave();
  }

  function summary() {
    const avgDurationMs = state.totalCalls ? Math.round(state.totalDurationMs / state.totalCalls) : 0;
    return {
      ok: true,
      totalCalls: state.totalCalls,
      successCalls: state.successCalls,
      failedCalls: state.failedCalls,
      failoverCount: state.failoverCount,
      estimatedInputTokens: state.estimatedInputTokens,
      estimatedOutputTokens: state.estimatedOutputTokens,
      estimatedTotalTokens: state.estimatedInputTokens + state.estimatedOutputTokens,
      avgDurationMs,
      byScene: Object.entries(state.byScene).map(([key, row]) => ({ key, ...row })).sort((a, b) => b.calls - a.calls),
      byModel: Object.values(state.byModel).map((m) => ({
        ...m,
        avgDurationMs: m.calls ? Math.round(m.totalDurationMs / m.calls) : 0,
      })).sort((a, b) => b.calls - a.calls),
      recentEvents: state.recentEvents.slice(0, 15),
      updatedAt: state.updatedAt,
    };
  }

  async function reset() {
    state = emptyState();
    await flushPromise;
    await writeNow().catch(() => {});
    return summary();
  }

  return { recordCall, summary, reset, estimateTokens, flush: () => flushPromise.then(() => writeNow()).catch(() => {}) };
}

module.exports = {
  SCENE_LABELS,
  estimateTokens,
  createAiTelemetry,
};
