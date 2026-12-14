'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const MAX_EXPORT_TASKS = 80;
const statuses = new Set(['running', 'canceling', 'done', 'failed', 'canceled', 'interrupted']);
const fields = ['id', 'provider', 'taskKind', 'title', 'format', 'zip', 'clipboardOnly', 'filterSummary', 'includeEvidence', 'from', 'until', 'destination', 'status', 'stage', 'phase', 'detail', 'processed', 'total', 'percent', 'startedAt', 'updatedAt', 'finishedAt', 'count', 'included', 'missing', 'error', 'runStartedAt', 'durationMs', 'stagedBytes', 'archiveBytes', 'outputBytes', 'estimatedBytes', 'estimatePartial'];
function exportRetryOptions(input) {
  if (!input || input.loadAll === false || !/^[a-f0-9]{64}$/.test(input.accountKey || '') || !['wechat','whatsapp'].includes(input.provider) || !['json','md','csv','html'].includes(input.format) || typeof input.chatId !== 'string' || !input.chatId || input.chatId.length > 512) return undefined;
  const types = ['text','image','video','audio','document','other'];
  const from = input.from ?? 0, until = input.until ?? 0;
  if (![from,until].every((v)=>Number.isSafeInteger(v) && v >= 0 && v <= 2147483647) || (from && until && from >= until) || (input.types != null && (!Array.isArray(input.types) || input.types.length > 6 || input.types.some((v)=>!types.includes(v))))) return undefined;
  const short = (value) => typeof value === 'string' ? value.slice(0,200) : '';
  return { accountKey: input.accountKey, provider:input.provider, chatId:input.chatId, format:input.format,
    title:short(input.title), name:short(input.name), from, until, types:input.types, zip:input.zip===true, includeMedia:input.includeMedia===true };
}
function workbenchReplayOptions(input) {
  if (!input || typeof input !== 'object') return undefined;
  if (input.taskKind === 'briefing_markdown') {
    if (typeof input.briefingVersionId !== 'string' || !input.briefingVersionId) return undefined;
    return { taskKind: 'briefing_markdown', briefingVersionId: input.briefingVersionId.slice(0, 120) };
  }
  if (!['md', 'csv', 'json'].includes(input.format)) return undefined;
  const scope = ['filtered', 'all', 'ids'].includes(input.scope) ? input.scope : 'filtered';
  const rawFilters = input.filters && typeof input.filters === 'object' ? {
    tab: typeof input.filters.tab === 'string' ? input.filters.tab.slice(0, 32) : undefined,
    kind: typeof input.filters.kind === 'string' ? input.filters.kind.slice(0, 32) : undefined,
    source: typeof input.filters.source === 'string' ? input.filters.source.slice(0, 32) : undefined,
    q: typeof input.filters.q === 'string' ? input.filters.q.slice(0, 160) : undefined,
    sort: typeof input.filters.sort === 'string' ? input.filters.sort.slice(0, 32) : undefined,
  } : null;
  const cleanFilters = rawFilters ? Object.fromEntries(Object.entries(rawFilters).filter(([, v]) => v !== undefined)) : null;
  const ids = Array.isArray(input.ids) ? input.ids.filter((id) => typeof id === 'string' && id).slice(0, 200) : undefined;
  return {
    taskKind: 'workbench_ledger',
    format: input.format,
    includeEvidence: input.includeEvidence !== false,
    scope,
    ...(cleanFilters && Object.keys(cleanFilters).length ? { filters: cleanFilters } : {}),
    ...(ids?.length ? { ids } : {}),
  };
}
const metadata = (task) => ({
  ...Object.fromEntries(fields.filter((field) => ['string', 'boolean', 'number'].includes(typeof task[field])).map((field) => [field, task[field]])),
  ...(exportRetryOptions(task.retry) ? { retry: exportRetryOptions(task.retry) } : {}),
  ...(workbenchReplayOptions(task.replay) ? { replay: workbenchReplayOptions(task.replay) } : {}),
});
const valid = (task) => task && /^[a-f0-9-]{36}$/i.test(task.id || '') && statuses.has(task.status)
  && ((task.clipboardOnly === true && task.taskKind === 'workbench_ledger') || (typeof task.destination === 'string' && path.isAbsolute(task.destination)));

function readExportTasks(file) {
  let entry;
  try { entry = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (entry?.version !== 1 || !Array.isArray(entry.tasks)) throw new Error('invalid_export_history');
  return entry.tasks.filter(valid).slice(-MAX_EXPORT_TASKS).map((entry) => {
    const task = metadata(entry);
    if (task.status === 'running' || task.status === 'canceling') {
      const now = new Date().toISOString();
      Object.assign(task, { status: 'interrupted', stage: 'interrupted', phase: 'interrupted', detail: '应用退出时任务尚未完成，请重新导出。', updatedAt: now, finishedAt: now });
    }
    return task;
  });
}

function writeExportTasks(file, tasks) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const records = [...tasks].filter(valid).slice(-MAX_EXPORT_TASKS).map(metadata);
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, tasks: records }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* no temporary file */ }
  }
}

module.exports = { MAX_EXPORT_TASKS, readExportTasks, writeExportTasks, exportRetryOptions };
