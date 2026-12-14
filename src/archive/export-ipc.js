'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { archiveFileStem } = require('../shared/workspace-tools');
const { describeMediaReason, exportOptions, planExport, saveConversationExport, imageFromData, webMediaAsset } = require('./conversation-archive');
const { saveStreamConversationArchive } = require('./stream-conversation-archive');
const { MAX_EXPORT_TASKS, readExportTasks, writeExportTasks, exportRetryOptions } = require('./export-task-history');

function exportTaskView(task) {
  return {
    id: task.id, provider: task.provider, taskKind: task.taskKind || 'chat_archive', chatId: task.chatId, title: task.title || '会话档案',
    format: task.format, zip: task.zip === true, clipboardOnly: task.clipboardOnly === true, destination: task.destination || null,
    filterSummary: task.filterSummary || '', includeEvidence: task.includeEvidence !== false,
    range: Number.isSafeInteger(task.from) && Number.isSafeInteger(task.until) ? { from: task.from, until: task.until } : task.retry ? { from: task.retry.from, until: task.retry.until } : null,
    status: task.status, stage: task.stage || 'reading', phase: task.phase || 'reading', detail: task.detail || '',
    done: task.processed || 0, processed: task.processed || 0, total: task.total || 0, percent: task.percent || 0,
    startedAt: task.startedAt, updatedAt: task.updatedAt, finishedAt: task.finishedAt || null,
    count: task.count || 0, included: task.included || 0, missing: task.missing || 0,
    error: task.error || null, canRetry: !!task.retry, canRerun: !!task.replay, hasContentCopy: !!(task.replay || (task.provider === 'workbench' && task.destination)),
    indeterminate: task.indeterminate === true, written: task.written || 0,
    runStartedAt: task.runStartedAt || null, durationMs: task.durationMs ?? null,
    phasePercent: task.phasePercent ?? null, remainingMs: task.remainingMs ?? null,
    stagedBytes: task.stagedBytes ?? null, archiveBytes: task.archiveBytes ?? null, outputBytes: task.outputBytes ?? null,
    estimatedBytes: task.estimatedBytes ?? null, estimatePartial: task.estimatePartial === true,
  };
}

function registerExportIpc({ ipcMain, dialog, shell, window, historyPath, getSource, getAccountId, stickers, logLine, push, onTaskCountChange, onRerunExternalExport, onCopyExternalExport }) {
  const exportTasks = new Map();
  let exportJob = null;

  const persistExportTasks = () => {
    try { writeExportTasks(historyPath, exportTasks.values()); return true; }
    catch { logLine('[export] 无法保存本机导出任务记录'); return false; }
  };

  try {
    for (const task of readExportTasks(historyPath)) exportTasks.set(task.id, task);
    if ([...exportTasks.values()].some((task) => task.status === 'interrupted')) persistExportTasks();
  } catch { logLine('[export] 无法读取本机导出任务记录'); }

  const publishExportTask = (task, event = {}) => {
    const phase = event.phase || ({ messages: 'reading', parse: 'parsing', media: 'media', document: 'writing', compress: 'compressing', complete: 'completed' }[event.stage] || event.stage);
    task.stage = event.stage || phase;
    task.phase = phase;
    task.processed = Number.isFinite(event.processed) ? event.processed : (event.done || 0);
    task.total = Number.isFinite(event.total) ? event.total : (event.total || 0);
    task.indeterminate = event.indeterminate === true;
    if (Number.isSafeInteger(event.written)) task.written = event.written;
    if (Number.isFinite(event.percent)) task.percent = Math.max(0, Math.min(100, event.percent));
    task.detail = event.detail || task.detail;
    task.phasePercent = event.phasePercent ?? null; task.remainingMs = event.remainingMs ?? null;
    for (const key of ['stagedBytes', 'archiveBytes', 'outputBytes', 'estimatedBytes', 'estimatePartial']) {
      if (Object.hasOwn(event, key)) task[key] = event[key];
    }
    task.updatedAt = new Date().toISOString();
    push('bridge:export-progress', { id: task.id, runStartedAt: task.runStartedAt, zip: task.zip, ...event });
  };

  function exportAccountKey(provider, current) {
    const id = getAccountId(provider, current);
    return id ? crypto.createHash('sha256').update(JSON.stringify([provider, current.mode || '', id])).digest('hex') : null;
  }

  async function exportThread(input) {
    if (exportJob) return { ok: false, error: '已有导出正在运行。' };
    if (!input || !['wechat', 'whatsapp'].includes(input.provider) || typeof input.chatId !== 'string' || !input.chatId || input.chatId.length > 512 || !/^[a-f0-9-]{36}$/i.test(input.jobId || '')) {
      return { ok: false, error: '导出参数有误，请重新打开会话。' };
    }
    const wx = input.provider === 'wechat';
    const snapshot = getSource(input.provider);
    const current = () => {
      const now = getSource(input.provider, true);
      return !!now.service && now.service === snapshot.service && now.readyAt === snapshot.readyAt && now.mode === snapshot.mode;
    };
    if (!input.readyAt || snapshot.readyAt !== input.readyAt || !current()) return { ok: false, error: '来源已切换，请重新选择会话。' };
    if (![input.from ?? 0, input.until ?? 0].every((v) => Number.isSafeInteger(v) && v >= 0 && v <= 2147483647) || (input.from && input.until && input.from >= input.until)) {
      return { ok: false, error: '导出日期范围无效。' };
    }
    let options;
    try { options = exportOptions(input, wx ? '微信本机' : snapshot.mode === 'desktop' ? 'WhatsApp Desktop' : 'WhatsApp Web'); }
    catch { return { ok: false, error: '导出格式或筛选条件无效。' }; }

    const controller = new AbortController();
    const task = {
      retry: exportRetryOptions({ ...input, accountKey: exportAccountKey(input.provider, snapshot) }),
      id: input.jobId, provider: input.provider, chatId: input.chatId, title: input.title,
      format: options.format, zip: options.zip, status: 'choosing',
      from: input.from ?? 0, until: input.until ?? 0,
      stage: 'prepare', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    exportTasks.set(task.id, task);
    let finishJob;
    const finished = new Promise((resolve) => { finishJob = resolve; });
    exportJob = { id: input.jobId, controller, task, finished };
    const progress = (event) => publishExportTask(task, event);
    try {
      const requestedExt = options.zip ? 'zip' : options.format;
      const choice = await dialog.showSaveDialog(window(), {
        title: '选择会话档案保存位置',
        defaultPath: `${archiveFileStem(input.name)}.${requestedExt}`,
        filters: [{ name: requestedExt.toUpperCase(), extensions: [requestedExt] }],
      });
      if (choice.canceled || !choice.filePath || controller.signal.aborted) {
        task.status = 'canceled'; task.finishedAt = new Date().toISOString(); task.detail = '未选择保存位置';
        return { canceled: true };
      }
      task.status = 'running'; task.destination = choice.filePath; task.runStartedAt = new Date().toISOString();
      onTaskCountChange();
      while (exportTasks.size > MAX_EXPORT_TASKS) exportTasks.delete(exportTasks.keys().next().value);
      persistExportTasks();
      let result;
      if (wx && input.loadAll !== false) {
        const scan = snapshot.service.openExport(input.chatId, { ...options, signal: controller.signal });
        try {
          result = await saveStreamConversationArchive(options, choice.filePath, {
            pages: scan.pages, avatarsFor: options.format === 'html' ? scan.avatarsFor : undefined,
            resolveAsset: (row) => scan.media(row, stickers), checkCoverage: (stats) => scan.checkCoverage(stats),
            isCurrent: current, signal: controller.signal, progress,
          });
          const readerMetrics = await scan.metrics();
          logLine(`[export] 微信导出耗时与内存：${JSON.stringify({ ...result.metrics, ...readerMetrics })}`, { detail: true });
        } finally { await scan.close(); }
      } else {
        let exportInput = input, coverage = { complete: false, reason: '仅导出当前窗口已加载的消息。' };
        if (input.loadAll !== false) {
          progress({ stage: 'messages', phase: 'reading', processed: 0, total: 0, percent: 0, detail: '正在读取消息' });
          const readResult = typeof snapshot.service.readMessagesForExport === 'function'
            ? await snapshot.service.readMessagesForExport(input.chatId, { from: input.from || 0, until: input.until || 0 })
            : await snapshot.service.readMessages(input.chatId, 'all');
          if (controller.signal.aborted) throw Object.assign(new Error('export_canceled'), { code: 'export_canceled' });
          if (!readResult?.ok) throw Object.assign(new Error(readResult?.error || '无法读取全部消息'), { code: readResult?.code || 'read_failed' });
          const messages = readResult.messages || [];
          const fromReached = input.from && messages.some((row) => row.timestamp > 0 && row.timestamp <= input.from);
          const complete = !!fromReached || (snapshot.mode === 'desktop' && readResult.complete === true);
          coverage = { complete, reason: complete ? '' : snapshot.mode === 'desktop' ? '未读到请求范围的起点，可能缺少更早记录。' : '仅覆盖 WhatsApp Web 当前可读取的记录，无法确认手机上的完整历史。' };
          progress({ stage: 'messages', phase: 'reading', processed: messages.length, total: messages.length, percent: 10, detail: `已读取 ${messages.length.toLocaleString('zh-CN')} 条消息` });
          progress({ stage: 'messages', phase: 'reading', processed: messages.length, total: messages.length, percent: 10, detail: `读取完成，共 ${messages.length.toLocaleString('zh-CN')} 条消息` });
          progress({ stage: 'parse', phase: 'parsing', processed: 0, total: messages.length, percent: 12, detail: '正在解析消息内容' });
          exportInput = { ...input, messages, scope: input.from || input.until ? 'selected_time_range' : 'all_available_messages' };
        }
        const plan = planExport({ ...exportInput, scope: exportInput.scope || 'loaded_messages', coverage }, wx ? '微信本机' : snapshot.mode === 'desktop' ? 'WhatsApp Desktop' : 'WhatsApp Web');
        progress({ stage: 'parse', phase: 'parsing', processed: plan.rows.length, total: plan.rows.length, percent: 15,
          detail: input.from || input.until ? `时间范围筛选完成，导出 ${plan.rows.length.toLocaleString('zh-CN')} 条` : `消息解析完成，共 ${plan.rows.length.toLocaleString('zh-CN')} 条` });
        result = await saveConversationExport(plan, choice.filePath, {
          isCurrent: current, signal: controller.signal, progress,
          resolveAsset: async (row) => {
            if (!row.sourceMessageId) return null;
            if (wx && row.category === 'document') return snapshot.service.document(row.sourceMessageId, input.chatId);
            if (wx && row.type === 'sticker') return imageFromData(await stickers.resolve(snapshot.service.mediaAccount(), snapshot.service.sticker(row.sourceMessageId, input.chatId)));
            if (wx && row.category === 'video') {
              const v = await snapshot.service.video(row.sourceMessageId, input.chatId);
              return { file: v.file, ext: 'mp4', mime: 'video/mp4' };
            }
            if (!wx && snapshot.mode !== 'desktop') {
              const media = await snapshot.service.exportWebMedia(input.chatId, row.sourceMessageId, row.category);
              return media ? webMediaAsset(row.category, media) : null;
            }
            if (row.category !== 'image') return null;
            if (!wx && snapshot.mode === 'desktop') {
              const file = await snapshot.service.exportDesktopImage(input.chatId, row.sourceMessageId);
              return file ? { file } : null;
            }
            const url = await snapshot.service.image(row.sourceMessageId, input.chatId);
            return imageFromData(url);
          },
        });
      }
      const receipt = result.coverage.complete ? '导出完成' : '已保存 · 仅覆盖部分或无法确认完整范围';
      result.mediaFailureSummary = Object.entries(result.mediaFailures || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([reason, n]) => `${describeMediaReason(reason)} ${n.toLocaleString('zh-CN')} 个`).join('；');
      result.outputBytes ??= (await fs.promises.stat(choice.filePath).catch(() => null))?.size ?? null;
      result.durationMs = Math.max(0, Date.now() - Date.parse(task.runStartedAt));
      task.durationMs = result.durationMs;
      progress({ stage: 'complete', phase: 'completed', processed: result.count, total: result.count, percent: 100, detail: receipt, outputBytes: result.outputBytes, durationMs: result.durationMs });
      logLine(`[export] ${receipt}：${result.count.toLocaleString('zh-CN')} 条消息${input.includeMedia ? `，附件 ${result.included} 个已包含、${result.missing} 个未包含` : ''}；用时 ${Math.round(result.durationMs / 1000)} 秒。`);
      task.status = 'done'; task.finishedAt = new Date().toISOString(); task.count = result.count; task.included = result.included; task.missing = result.missing; task.percent = 100;
      task.detail = `${receipt}${input.includeMedia ? ` · ${result.included} 个附件已包含、${result.missing} 个未包含${result.mediaFailureSummary ? `（${result.mediaFailureSummary}）` : ''}` : ''}`;
      return result;
    } catch (error) {
      if (controller.signal.aborted || error.code === 'export_canceled') {
        progress({ stage: 'cancelled', phase: 'cancelled', processed: task.processed || 0, total: task.total || 0, percent: task.percent || 5, detail: '任务已取消' });
        logLine('[export] 导出已取消，未保存档案。');
        task.status = 'canceled'; task.finishedAt = new Date().toISOString(); task.detail = '任务已取消';
        return { canceled: true };
      }
      const errors = {
        empty_export: '选定范围内没有可导出的消息。',
        ENOSPC: '目标磁盘空间不足，未替换原档案。请释放空间或换一个位置。',
        EDQUOT: '目标磁盘的空间配额不足，未替换原档案。',
        export_sort_failed: '未能在目标磁盘整理消息顺序，未替换原档案。请检查保存位置和可用空间后重试。',
        db_read_failed: '本机消息读取失败，未生成档案。请检查微信连接后重试。',
        reader_timeout: '读取本机消息超时，未生成档案。请按原设置重试。',
        text_limit: '消息文本过大，暂时无法生成单个档案。',
        read_limit: '微信历史超过单次读取上限，未写入不完整档案。',
        source_changed: '来源已切换，未写入档案。',
      };
      const message = errors[error.code] || error.message || '导出失败';
      progress({ stage: 'failed', phase: 'failed', processed: task.processed || 0, total: task.total || 0, percent: 100, error: message, detail: message });
      logLine(`[export] 导出失败：${message}`);
      task.status = 'failed'; task.finishedAt = new Date().toISOString(); task.error = message; task.detail = task.error;
      return { ok: false, error: message };
    } finally {
      exportJob = null;
      onTaskCountChange();
      if (task.runStartedAt && task.durationMs == null) task.durationMs = Math.max(0, Date.now() - Date.parse(task.runStartedAt));
      if (task.destination) {
        task.updatedAt = new Date().toISOString();
        if (!persistExportTasks()) push('bridge:export-progress', { id: task.id, historySaveFailed: true });
      } else exportTasks.delete(task.id);
      finishJob();
    }
  }

  const isAllowed = (event) => {
    const win = window?.();
    return !!win && !win.isDestroyed?.() && event?.sender === win.webContents && !!event?.senderFrame && event.senderFrame === win.webContents.mainFrame;
  };
  const handle = (channel, fn) => ipcMain.handle(channel, (event, ...args) => (isAllowed(event) ? fn(event, ...args) : { ok: false, error: '此操作不可用。' }));

  handle('bridge:export-thread', (_event, input) => exportThread(input));
  handle('bridge:retry-export-task', (_event, id) => {
    const task = exportTasks.get(id);
    if (!['failed', 'interrupted'].includes(task?.status) || !task.retry) return { ok: false, error: '该任务没有可重用的导出设置。' };
    const snapshot = getSource(task.provider, true);
    if (!snapshot.service || !snapshot.readyAt || exportAccountKey(task.provider, snapshot) !== task.retry.accountKey) {
      return { ok: false, error: '请先连接当时导出的同一数据源和账号。' };
    }
    return exportThread({ ...task.retry, readyAt: snapshot.readyAt, jobId: crypto.randomUUID(), loadAll: true });
  });
  handle('bridge:export-tasks', () => ({ ok: true, tasks: [...exportTasks.values()].map(exportTaskView).reverse() }));
  handle('bridge:show-export-task', (_event, id) => {
    const task = exportTasks.get(id);
    if (task?.status !== 'done' || !task.destination) return { ok: false, error: '该任务还没有生成文件。' };
    if (!fs.existsSync(task.destination)) return { ok: false, error: '档案文件已移动或删除。' };
    shell.showItemInFolder(task.destination);
    return { ok: true };
  });
  handle('bridge:open-export-task', async (_event, id) => {
    const task = exportTasks.get(id);
    if (task?.status !== 'done' || !task.destination) return { ok: false, error: '该任务还没有生成文件。' };
    if (!fs.existsSync(task.destination)) return { ok: false, error: '档案文件已移动或删除。' };
    const error = await shell.openPath(task.destination);
    return error ? { ok: false, error } : { ok: true };
  });
  handle('bridge:remove-export-task', (_event, id) => {
    const task = exportTasks.get(id);
    if (!task || exportJob?.id === id) return { ok: false, error: '运行中的任务不能移除，请先取消。' };
    exportTasks.delete(id);
    if (!persistExportTasks()) {
      exportTasks.set(id, task);
      return { ok: false, error: '无法保存任务记录，请重试。' };
    }
    return { ok: true };
  });
  handle('bridge:cancel-export', (_event, id) => {
    if (!exportJob || !id || exportJob.id !== id) return { ok: false, error: '没有正在运行的导出任务。' };
    exportJob.task.status = 'canceling';
    exportJob.task.detail = '正在取消任务';
    exportJob.controller.abort();
    return { ok: true };
  });
  handle('bridge:rerun-export-task', async (_event, id) => {
    const task = exportTasks.get(id);
    if (!task?.replay || typeof onRerunExternalExport !== 'function') return { ok: false, error: '该记录不支持按原条件重新导出。' };
    return onRerunExternalExport(exportTaskView(task), task.replay);
  });
  handle('bridge:copy-export-task', async (_event, id) => {
    const task = exportTasks.get(id);
    if (!task || typeof onCopyExternalExport !== 'function') return { ok: false, error: '该导出记录没有可复制的文本内容。' };
    return onCopyExternalExport(exportTaskView(task), task.replay || null);
  });

  function recordExternalExportTask(entry = {}) {
    const id = /^[a-f0-9-]{36}$/i.test(entry.id || '') ? entry.id : crypto.randomUUID();
    const now = new Date().toISOString();
    const task = {
      id,
      provider: entry.provider || 'workbench',
      taskKind: entry.taskKind || 'workbench_ledger',
      title: String(entry.title || '工作台台账').slice(0, 160),
      format: String(entry.format || 'md').slice(0, 16),
      zip: false,
      clipboardOnly: entry.clipboardOnly === true,
      destination: entry.clipboardOnly ? null : entry.destination || null,
      filterSummary: String(entry.filterSummary || '').slice(0, 200),
      includeEvidence: entry.includeEvidence !== false,
      status: statusesCheck(entry.status),
      stage: entry.status === 'failed' ? 'failed' : 'complete',
      phase: entry.status === 'failed' ? 'failed' : 'completed',
      detail: String(entry.detail || '').slice(0, 400),
      processed: Number(entry.count || 0),
      total: Number(entry.count || 0),
      percent: 100,
      count: Number(entry.count || 0),
      included: 0,
      missing: 0,
      error: entry.error ? String(entry.error).slice(0, 400) : null,
      startedAt: entry.startedAt || now,
      updatedAt: now,
      finishedAt: entry.finishedAt || now,
      durationMs: Number.isFinite(entry.durationMs) ? Math.max(0, entry.durationMs) : 0,
      outputBytes: Number.isFinite(entry.outputBytes) ? entry.outputBytes : null,
      replay: entry.replay,
    };
    if (exportTasks.has(id)) exportTasks.delete(id);
    exportTasks.set(id, task);
    while (exportTasks.size > MAX_EXPORT_TASKS) exportTasks.delete(exportTasks.keys().next().value);
    persistExportTasks();
    push('bridge:export-progress', { id, stage: task.stage, phase: task.phase, external: true });
    return exportTaskView(task);
  }

  function statusesCheck(status) {
    return ['done', 'failed', 'canceled', 'interrupted'].includes(status) ? status : 'done';
  }

  return {
    isBusy: () => !!exportJob,
    isActive: () => !!exportJob && exportJob.task.status !== 'choosing',
    recordExternalExportTask,
    async stop() {
      const job = exportJob;
      if (job && job.task.status !== 'choosing') {
        job.controller.abort();
        await job.finished;
      }
    },
  };
}

module.exports = { registerExportIpc };
