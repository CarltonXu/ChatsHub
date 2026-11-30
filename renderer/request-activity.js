'use strict';

// Each request owns only its result region, never the surrounding controls.
(() => {
  const labels = new Map(Object.entries({
    'api-audit': '正在读取审计记录',
    'wx-chats': '正在读取微信会话', 'get-chats': '正在读取 WhatsApp 会话',
    'wx-messages': '正在读取微信消息', 'get-messages': '正在读取 WhatsApp 消息',
    'cached-thread': '正在读取本机缓存', 'message-context': '正在定位原文',
    'wx-search': '正在搜索微信历史', 'workspace-search': '正在搜索消息',
    'storage-list': '正在加载文件列表', 'storage-stats': '正在读取存储用量',
    'storage-lens': '正在读取空间详情', 'storage-lens-dimension': '正在统计空间分布', 'storage-preview': '正在读取文件预览',
    'storage-similar': '正在本机比对图片',
    'storage-ai': '正在分析文件',
    'summary-tasks': '正在读取摘要任务', 'export-tasks': '正在读取导出任务', 'api-sources': '正在检查 API 来源',
    'test-api': '正在等待 API 响应', 'api-lookup': '正在查找会话', 'get-logs': '正在读取日志',
    'summary-models': '正在读取模型配置',
  }));
  const resultIds = new Map(Object.entries({
    'api-audit': 'apiAuditResults',
    'wx-chats': 'wxChats', 'get-chats': 'chatList', 'wx-messages': 'wxMessages',
    'get-messages': 'messageList', 'cached-thread': 'messageList', 'message-context': 'messageList',
    'storage-stats': 'storageOverviewData', 'storage-lens': 'storageLensDetail',
    'storage-lens-dimension': 'storageBars', 'storage-preview': 'storagePreview',
    'storage-similar': 'storageFaceWall', 'storage-ai': 'storageAdviceResults',
    'api-sources': 'apiSourceList', 'get-logs': 'logView',
    'summary-models': 'summaryModelList',
    'wx-search': 'wxSearchResults', 'workspace-search': 'workspaceResults', 'test-api': 'apiConsoleResult',
    'api-lookup': 'apiConsoleLookup',
  }));
  const pending = new Map(), scopes = new WeakMap();
  const showDelay = 180, minVisible = 260;

  function getTarget(kind) {
    const visible = (id) => {
      const node = document.getElementById(id);
      const region = node?.closest('.request-region');
      return region?.getClientRects().length ? node : null;
    };
    if (kind === 'storage-list') return visible('storageRows') || visible('storageLensDetail') || visible('storageRefCards');
    if (kind === 'summary-tasks' || kind === 'export-tasks') {
      const active = document.getElementById('taskCenter')?.dataset.taskType;
      return (kind === 'summary-tasks' ? 'summary' : 'export') === active ? visible('taskList') : null;
    }
    const id = resultIds.get(kind);
    return id ? visible(id) : null;
  }

  function createScope(scope) {
    // The feedback is a sibling of the results, so replacing or scrolling the
    // results never removes it or scrolls it out of a bounded result pane.
    const feedback = document.getElementById('requestActivityTemplate').content.firstElementChild.cloneNode(true);
    const label = feedback.querySelector('.request-feedback-label');
    scope.append(feedback);
    const state = { feedback, label, target: null, jobs: new Map(), show: null, hide: null, shownAt: 0 };
    scopes.set(scope, state);
    return state;
  }

  function paint(state) {
    if (!state.jobs.size) return;
    const kinds = [...new Set(state.jobs.values())];
    const text = kinds.length === 1 ? `${labels.get(kinds[0]) || '正在处理请求'}…` : '正在处理多项请求…';
    if (state.label.textContent !== text) state.label.textContent = text;
  }

  function finish(id, dismiss = false) {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    const { state } = job;
    state.jobs.delete(id);
    if (state.jobs.size) { if (!dismiss && !state.feedback.hidden) paint(state); return; }
    if (state.ownsBusy) state.target.removeAttribute('aria-busy');
    clearTimeout(state.show); state.show = null;
    if (state.feedback.hidden) return;
    const hide = () => {
      state.hide = null;
      state.feedback.hidden = true;
      state.label.textContent = '';
    };
    if (dismiss) hide();
    else state.hide = setTimeout(hide, Math.max(0, minVisible - (performance.now() - state.shownAt)));
  }

  function activity({ id, kind, pending: started }) {
    if (started) {
      const target = getTarget(kind);
      if (!target) return; // No visible result region: existing inline feedback stays in place.
      const scope = target.closest('.request-region');
      const state = scopes.get(scope) || createScope(scope);
      state.target = target;
      pending.set(id, { state, dialog: scope.closest('dialog') });
      if (!state.jobs.size) {
        state.ownsBusy = !target.hasAttribute('aria-busy');
        if (state.ownsBusy) target.setAttribute('aria-busy', 'true');
      }
      state.jobs.set(id, kind);
      clearTimeout(state.hide); state.hide = null;
      if (!state.feedback.hidden) paint(state);
      else if (state.show === null) state.show = setTimeout(() => {
        state.show = null;
        if (!state.jobs.size) return;
        state.shownAt = performance.now();
        paint(state);
        state.feedback.hidden = false;
      }, showDelay);
      return;
    }
    finish(id);
  }

  document.addEventListener('close', ({ target }) => {
    if (!target.matches?.('dialog') || target.open) return;
    for (const [id, job] of pending) if (job.dialog === target) finish(id, true);
    for (const region of target.querySelectorAll('.request-region')) {
      const state = scopes.get(region);
      if (!state) continue;
      clearTimeout(state.hide); state.hide = null;
      state.feedback.hidden = true;
      state.label.textContent = '';
    }
  }, true);
  window.bridge.onRequestActivity?.(activity);
})();
