(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ChatsHubThreadTools = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function dayBoundsFromValue(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
    if (!match) return null;
    const start = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0);
    if (!Number.isFinite(start.valueOf())) return null;
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    return {
      startTs: Math.floor(start.getTime() / 1000),
      endTs: Math.floor(end.getTime() / 1000),
    };
  }

  function localDateInputValue(daysAgo = 0) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - daysAgo);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  function formatTranscriptTime(ts) {
    if (!ts || !Number.isFinite(Number(ts))) return '';
    const d = new Date(Number(ts) * 1000);
    if (!Number.isFinite(d.valueOf())) return '';
    return d.toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function formatSelectedTranscript(messages = []) {
    return messages.map((m) => {
      const time = formatTranscriptTime(m.timestamp);
      const who = m.fromMe ? '我' : (m.senderName || '成员');
      const head = time ? `[${time}] ${who}` : who;
      const body = m.body
        || (m.attachment?.name ? `[文件] ${m.attachment.name}` : '')
        || (m.filename ? `[文件] ${m.filename}` : '')
        || (m.type === 'image' ? '[图片]' : m.type === 'video' ? '[视频]' : m.type === 'audio' ? '[语音]' : '[消息]');
      const quoteLine = m.quote?.text ? `\n  > 引用 ${m.quote.sender || ''}：${m.quote.text}` : '';
      return `${head}：${body}${quoteLine}`;
    }).join('\n');
  }

  let datePopoverCleanup = null;

  function closeDatePopover() {
    if (datePopoverCleanup) { datePopoverCleanup(); datePopoverCleanup = null; }
    const pop = typeof document !== 'undefined' ? document.getElementById('threadDatePopover') : null;
    if (pop) pop.hidden = true;
  }

  function openDatePopover({ anchor, onSubmit }) {
    if (typeof document === 'undefined') return;
    closeDatePopover();
    const pop = document.getElementById('threadDatePopover');
    const input = document.getElementById('threadDateInput');
    const form = document.getElementById('threadDateForm');
    if (!pop || !input || !form) return;

    if (!input.value) input.value = localDateInputValue(0);
    pop.hidden = false;

    const rect = anchor?.getBoundingClientRect?.() || { right: 400, bottom: 80 };
    const popRect = pop.getBoundingClientRect?.() || { width: 256, height: 150 };
    const maxLeft = Math.max(8, (window.innerWidth || 900) - (popRect.width || 256) - 12);
    const left = Math.max(8, Math.min((rect.right || 400) - (popRect.width || 256), maxLeft));
    const top = Math.min((rect.bottom || 80) + 6, Math.max(8, (window.innerHeight || 700) - (popRect.height || 150) - 12));
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    const submitValue = (val) => {
      const bounds = dayBoundsFromValue(val);
      if (!bounds) return;
      closeDatePopover();
      onSubmit?.(bounds, val);
    };

    form.onsubmit = (e) => { e.preventDefault(); submitValue(input.value); };
    for (const btn of pop.querySelectorAll('[data-date-offset]')) {
      btn.onclick = () => {
        const val = localDateInputValue(Number(btn.dataset.dateOffset || 0));
        input.value = val;
        submitValue(val);
      };
    }

    const onDown = (e) => { if (!pop.contains(e.target) && e.target !== anchor && !anchor?.contains?.(e.target)) closeDatePopover(); };
    const onKey = (e) => { if (e.key === 'Escape') closeDatePopover(); };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    datePopoverCleanup = () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
    input.focus?.();
  }

  let msgMenuCleanup = null;

  function closeMessageContextMenu() {
    if (msgMenuCleanup) { msgMenuCleanup(); msgMenuCleanup = null; }
    const menu = typeof document !== 'undefined' ? document.getElementById('msgContextMenu') : null;
    if (menu) { menu.hidden = true; menu.replaceChildren(); }
  }

  const hasTranslatableText = (message) => {
    if (!message || message.type === 'revoked' || message.type === 'system') return false;
    return typeof message.body === 'string' && /[\u4e00-\u9fffA-Za-z]/.test(message.body);
  };

  function translationKey(context, messageId) {
    if (!context?.provider || !context?.chatId || !messageId) return '';
    return `${context.provider}:${context.chatId}:${messageId}`;
  }

  function createTranslationHub() {
    const pendingByKey = new Map();
    const resultsByKey = new Map();
    const registeredViews = new Set();
    const hydratedChats = new Set();
    let activeTask = null;
    let progressBound = false;
    let barDismissed = false;

    const getBridge = () => (typeof window !== 'undefined' ? window.bridge : null);
    const showNotice = (msg, kind = 'info') => {
      if (typeof window !== 'undefined' && typeof window.notifyApp === 'function') {
        window.notifyApp(msg, kind);
      }
    };
    const copyPlainText = async (text, okMessage = '已复制译文到剪贴板。') => {
      if (!text) return;
      if (typeof window !== 'undefined' && window.ChatsHubQuote?.copyQuoteText) {
        await window.ChatsHubQuote.copyQuoteText(text, (msg, kind) => showNotice(msg === '已复制引用内容。' ? okMessage : msg, kind));
        return;
      }
      const bridge = getBridge();
      if (bridge?.copyText) {
        await bridge.copyText(text);
        showNotice(okMessage);
      } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        showNotice(okMessage);
      }
    };

    const syncAllViews = () => {
      for (const view of registeredViews) view.syncTranslations?.();
      syncTranslateBar();
    };

    const handleProgress = (event) => {
      if (!event || !event.taskId) return;
      const prefix = `${event.provider || ''}:${event.chatId || ''}:`;
      if (event.type === 'start') {
        barDismissed = false;
        for (const [k, id] of pendingByKey.entries()) {
          if (id === event.taskId) pendingByKey.delete(k);
        }
        for (const id of event.messageIds || []) {
          pendingByKey.set(`${prefix}${id}`, event.taskId);
        }
        activeTask = {
          taskId: event.taskId,
          provider: event.provider,
          chatId: event.chatId,
          chatName: event.task?.chat?.name || '会话',
          modelName: event.modelName || 'AI 模型',
          completed: event.completed || 0,
          total: event.total || 0,
          status: 'running',
          results: [],
          stats: { zhToEn: 0, enToZh: 0, translated: 0 },
        };
        syncAllViews();
        return;
      }

      if (event.type === 'batch') {
        for (const item of event.results || []) {
          const key = `${prefix}${item.id}`;
          pendingByKey.delete(key);
          resultsByKey.set(key, {
            taskId: event.taskId,
            id: item.id,
            sender: item.sender,
            sourceText: item.sourceText,
            translatedText: item.translatedText,
            direction: item.direction,
            modelName: item.modelName || event.modelName || '',
            collapsed: false,
          });
        }
        if (!activeTask || activeTask.taskId !== event.taskId) {
          activeTask = {
            taskId: event.taskId,
            provider: event.provider,
            chatId: event.chatId,
            chatName: event.task?.chat?.name || '会话',
            modelName: event.modelName || 'AI 模型',
            completed: 0,
            total: event.total || 0,
            status: 'running',
            results: [],
            stats: event.task?.stats || { zhToEn: 0, enToZh: 0, translated: 0 },
          };
        }
        activeTask.completed = event.completed ?? activeTask.completed;
        activeTask.total = event.total ?? activeTask.total;
        activeTask.modelName = event.modelName || activeTask.modelName;
        if (event.task?.stats) activeTask.stats = event.task.stats;
        if (Array.isArray(event.task?.items)) activeTask.results = event.task.items;
        else if (Array.isArray(event.results)) activeTask.results = [...(activeTask.results || []), ...event.results];
        syncAllViews();
        return;
      }

      if (event.type === 'done' || event.type === 'canceled' || event.type === 'failed') {
        for (const [k, id] of pendingByKey.entries()) {
          if (id === event.taskId) pendingByKey.delete(k);
        }
        if (activeTask && activeTask.taskId === event.taskId) {
          activeTask.status = event.status || event.type;
          if (event.stats) activeTask.stats = event.stats;
          if (Array.isArray(event.task?.items)) activeTask.results = event.task.items;
          activeTask.error = event.error || '';
        }
        if (event.type === 'failed' && event.error) showNotice(event.error, 'error');
        syncAllViews();
      }
    };

    const ensureProgressBound = () => {
      if (progressBound) return;
      const bridge = getBridge();
      if (typeof bridge?.onTranslateProgress === 'function') {
        bridge.onTranslateProgress(handleProgress);
        progressBound = true;
      }
    };

    const syncTranslateBar = () => {
      if (typeof document === 'undefined') return;
      const bar = document.getElementById('threadTranslateBar');
      if (!bar) return;
      const textEl = document.getElementById('threadTranslateText');
      const stopBtn = document.getElementById('threadTranslateStop');
      const copyAllBtn = document.getElementById('threadTranslateCopyAll');
      const collapseAllBtn = document.getElementById('threadTranslateCollapseAll');
      const closeBtn = document.getElementById('threadTranslateClose');

      const hasActiveView = [...registeredViews].some((v) => v.isActiveView?.());
      if (!activeTask || barDismissed || !hasActiveView) {
        bar.hidden = true;
        bar.classList.remove('is-running');
        return;
      }

      bar.hidden = false;
      const isRunning = activeTask.status === 'running';
      bar.classList.toggle('is-running', isRunning);

      const translatedCount = activeTask.stats?.translated ?? activeTask.results?.length ?? activeTask.completed ?? 0;
      if (isRunning) {
        if (textEl) textEl.textContent = `正在中英互译（${activeTask.completed || 0} / ${activeTask.total || 0} 条 · ${activeTask.modelName || 'AI 模型'}）…`;
      } else if (activeTask.status === 'done') {
        const zhToEn = activeTask.stats?.zhToEn || 0;
        const enToZh = activeTask.stats?.enToZh || 0;
        if (textEl) textEl.textContent = `互译完成：共 ${translatedCount} 条（中→英 ${zhToEn} · En→中 ${enToZh}）`;
      } else if (activeTask.status === 'canceled') {
        if (textEl) textEl.textContent = translatedCount > 0 ? `已停止互译（保留 ${translatedCount} 条已完成译文）` : '已取消中英互译';
      } else {
        if (textEl) textEl.textContent = activeTask.error || '中英互译未完成';
      }

      if (stopBtn) {
        stopBtn.hidden = !isRunning;
        stopBtn.onclick = () => void getBridge()?.cancelTranslation?.(activeTask.taskId);
      }
      const hasResults = !isRunning && translatedCount > 0;
      if (copyAllBtn) {
        copyAllBtn.hidden = !hasResults;
        copyAllBtn.onclick = () => {
          const allText = (activeTask.results || []).map((r) => (activeTask.results.length > 1 ? `[${r.sender}] ${r.translatedText}` : r.translatedText)).join('\n\n');
          void copyPlainText(allText, `已复制 ${activeTask.results?.length || 0} 条译文到剪贴板。`);
        };
      }
      if (collapseAllBtn) {
        const contextKeyPrefix = `${activeTask.provider}:${activeTask.chatId}:`;
        const activeItems = [...resultsByKey.entries()].filter(([k]) => k.startsWith(contextKeyPrefix));
        collapseAllBtn.hidden = isRunning || activeItems.length === 0;
        const anyExpanded = activeItems.some(([, item]) => !item.collapsed);
        collapseAllBtn.textContent = anyExpanded ? '收起译文' : '展开译文';
        collapseAllBtn.onclick = () => {
          for (const [, item] of activeItems) item.collapsed = anyExpanded;
          syncAllViews();
        };
      }
      if (closeBtn) {
        closeBtn.hidden = isRunning;
        closeBtn.onclick = () => {
          barDismissed = true;
          syncTranslateBar();
        };
      }
    };

    const syncDomNode = (article, message, chatContext) => {
      if (!article || !message?.id) return;
      const bubble = article.querySelector?.('.message-bubble');
      if (!bubble) return;
      const existing = bubble.querySelector?.('.msg-translation-card');
      const key = translationKey(chatContext, message.id);
      if (!key) {
        existing?.remove?.();
        return;
      }

      const result = resultsByKey.get(key);
      if (result) {
        const card = existing || document.createElement('div');
        card.className = 'msg-translation-card';
        card.classList?.add('msg-translation-card');
        card.classList?.remove('is-loading');
        card.replaceChildren();

        const head = document.createElement('div');
        head.className = 'msg-translation-head';
        const badge = document.createElement('span');
        badge.className = 'msg-translation-dir';
        badge.textContent = result.direction === 'zh-to-en' ? '中 → 英' : 'En → 中';
        head.append(badge);
        if (result.modelName) {
          const modelTag = document.createElement('span');
          modelTag.className = 'msg-translation-model';
          modelTag.textContent = result.modelName;
          head.append(modelTag);
        }

        const actions = document.createElement('span');
        actions.className = 'msg-translation-actions';
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'msg-translation-action';
        copyBtn.textContent = '复制译文';
        copyBtn.onclick = (e) => {
          e.stopPropagation();
          void copyPlainText(result.translatedText, '已复制译文到剪贴板。');
        };
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'msg-translation-action';
        toggleBtn.textContent = result.collapsed ? '展开' : '收起';
        toggleBtn.onclick = (e) => {
          e.stopPropagation();
          result.collapsed = !result.collapsed;
          syncAllViews();
        };
        actions.append(copyBtn, toggleBtn);
        head.append(actions);

        const body = document.createElement('div');
        body.className = 'msg-translation-body';
        body.hidden = !!result.collapsed;
        body.textContent = result.translatedText;

        card.append(head, body);
        if (!existing) bubble.append(card);
        return;
      }

      if (pendingByKey.has(key)) {
        const card = existing || document.createElement('div');
        card.className = 'msg-translation-card is-loading';
        card.classList?.add('msg-translation-card', 'is-loading');
        card.replaceChildren();
        const head = document.createElement('div');
        head.className = 'msg-translation-head';
        const dot = document.createElement('span');
        dot.className = 'msg-translation-spinner';
        dot.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.className = 'msg-translation-status';
        label.textContent = '正在中英互译…';
        head.append(dot, label);
        const line1 = document.createElement('span');
        line1.className = 'msg-translation-shimmer';
        const line2 = document.createElement('span');
        line2.className = 'msg-translation-shimmer is-short';
        card.append(head, line1, line2);
        if (!existing) bubble.append(card);
        return;
      }

      existing?.remove?.();
    };

    const startTranslation = async ({ chatContext, messages, scopeType }) => {
      ensureProgressBound();
      if (!chatContext?.provider || !chatContext?.chatId) {
        showNotice('请先打开具体会话后再使用中英互译。', 'error');
        return;
      }
      if (activeTask?.status === 'running') {
        showNotice('已有中英互译任务正在运行，可先点击底部状态栏「停止」。', 'error');
        return;
      }
      const candidates = (Array.isArray(messages) ? messages : []).filter((m) => m && m.id);
      const translatable = candidates.filter((m) => hasTranslatableText(m));
      if (!translatable.length) {
        showNotice('选中的消息中没有可互译的中文或英文文本（已自动跳过图片、语音和系统提示）。', 'error');
        return;
      }

      const bridge = getBridge();
      if (typeof bridge?.translateMessages !== 'function') {
        showNotice('当前环境暂不支持中英互译。', 'error');
        return;
      }

      const operationId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `tr-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

      barDismissed = false;
      for (const m of translatable) {
        pendingByKey.set(translationKey(chatContext, m.id), operationId);
      }
      activeTask = {
        taskId: operationId,
        provider: chatContext.provider,
        chatId: chatContext.chatId,
        chatName: chatContext.chatName || '会话',
        modelName: 'AI 模型',
        completed: 0,
        total: translatable.length,
        status: 'running',
        results: [],
        stats: { zhToEn: 0, enToZh: 0, translated: 0 },
      };
      exitAllSelections();
      syncAllViews();

      const compactMessages = candidates.map((m) => ({
        id: m.id,
        senderName: m.senderName,
        fromMe: !!m.fromMe,
        timestamp: m.timestamp,
        type: m.type,
        body: m.body,
      }));

      const reply = await bridge.translateMessages({
        provider: chatContext.provider,
        chatId: chatContext.chatId,
        chatName: chatContext.chatName,
        isGroup: !!chatContext.isGroup,
        readyAt: chatContext.readyAt,
        ...(chatContext.fromContextDrawer ? { fromContextDrawer: true } : {}),
        scopeType,
        operationId,
        messages: compactMessages,
      }).catch((err) => ({ ok: false, error: err?.message || '中英互译请求失败。' }));

      if (!reply?.ok) {
        for (const [k, id] of pendingByKey.entries()) {
          if (id === operationId) pendingByKey.delete(k);
        }
        if (activeTask?.taskId === operationId) {
          activeTask = null;
        }
        syncAllViews();
        showNotice(reply?.error || '中英互译失败，请检查模型配置后重试。', 'error');
        return;
      }

      for (const [k, id] of pendingByKey.entries()) {
        if (id === operationId) pendingByKey.delete(k);
      }
      if (Array.isArray(reply.results)) {
        for (const item of reply.results) {
          const key = translationKey(chatContext, item.id);
          if (key && !resultsByKey.has(key)) {
            resultsByKey.set(key, {
              taskId: reply.taskId || operationId,
              id: item.id,
              sender: item.sender,
              sourceText: item.sourceText,
              translatedText: item.translatedText,
              direction: item.direction,
              modelName: item.modelName || reply.modelName || '',
              collapsed: false,
            });
          }
        }
      }
      if (activeTask && activeTask.taskId === operationId && activeTask.status === 'running') {
        activeTask.status = reply.status || 'done';
        if (reply.stats) activeTask.stats = reply.stats;
        if (Array.isArray(reply.results)) activeTask.results = reply.results;
      }
      syncAllViews();
    };

    const hydrateChat = async (chatContext, { force = false } = {}) => {
      ensureProgressBound();
      if (!chatContext?.provider || !chatContext?.chatId) return;
      const scope = `${chatContext.provider}:${chatContext.chatId}`;
      if (!force && hydratedChats.has(scope)) return;
      const bridge = getBridge();
      if (typeof bridge?.listTranslations !== 'function') return;
      hydratedChats.add(scope);
      const res = await bridge.listTranslations({ provider: chatContext.provider, chatId: chatContext.chatId }).catch(() => null);
      if (!res?.ok || !Array.isArray(res.items) || !res.items.length) return;
      let changed = false;
      for (const item of res.items) {
        const key = `${item.provider || chatContext.provider}:${item.chatId || chatContext.chatId}:${item.id}`;
        if (!key || pendingByKey.has(key) || resultsByKey.has(key)) continue;
        resultsByKey.set(key, {
          taskId: item.taskId || '',
          id: item.id,
          sender: item.sender || '',
          sourceText: item.sourceText || '',
          translatedText: item.translatedText,
          direction: item.direction || 'zh-to-en',
          modelName: item.modelName || '',
          collapsed: false,
        });
        changed = true;
      }
      if (changed) syncAllViews();
    };

    return {
      registerView(view) {
        ensureProgressBound();
        registeredViews.add(view);
      },
      syncDomNode,
      syncTranslateBar,
      startTranslation,
      hydrateChat,
      getActiveTask: () => activeTask,
      isBarDismissed: () => barDismissed,
      dismissBar: () => { barDismissed = true; syncTranslateBar(); },
      getChatResults: (chatContext) => {
        if (!chatContext?.provider || !chatContext?.chatId) return [];
        const prefix = `${chatContext.provider}:${chatContext.chatId}:`;
        return [...resultsByKey.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
      },
      toggleAllCollapsed: (chatContext, collapsed) => {
        if (!chatContext?.provider || !chatContext?.chatId) return;
        const prefix = `${chatContext.provider}:${chatContext.chatId}:`;
        for (const [k, v] of resultsByKey.entries()) {
          if (k.startsWith(prefix)) v.collapsed = !!collapsed;
        }
        syncAllViews();
      },
      copyPlainText,
      syncAllViews,
    };
  }

  const translationHub = createTranslationHub();

  function openMessageContextMenu(event, { message, onCopy, onTranslate, onTranslateVisible, onMultiSelect, onAskAi, onExport, onJumpQuote }) {
    if (typeof document === 'undefined' || !document.body || !message) return;
    closeMessageContextMenu();
    window.ChatsHubQuote?.closeQuoteContextMenu?.();

    let menu = document.getElementById('msgContextMenu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'msgContextMenu';
      menu.className = 'quote-context-menu';
      menu.setAttribute('role', 'menu');
      menu.hidden = true;
      document.body.appendChild(menu);
    }

    const SVG_NS = 'http://www.w3.org/2000/svg';
    const MENU_ICONS = {
      copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
      translate: '<path d="m5 8 6 6m-7 0 6-6 2-3M2 5h12M7 2h1"/><path d="m22 22-5-10-5 10m1.4-3h7.2"/>',
      translateAll: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7 9h10M7 13h6m-6 4h4"/>',
      select: '<rect x="3.5" y="3.5" width="17" height="17" rx="3.5"/><path d="m8.5 12 2.5 2.5 4.8-5"/>',
      ai: '<path d="m12 3 1.9 4.7L18.5 9.5l-4.6 1.8L12 16l-1.9-4.7L5.5 9.5l4.6-1.8Z"/><path d="M19 16v4m-2-2h4"/>',
      locate: '<circle cx="12" cy="12" r="7"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/><circle cx="12" cy="12" r="2"/>',
      exportOne: '<path d="M12 3v12m0 0-4-4m4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
    };

    const addItem = (label, iconKey, handler) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quote-context-item';
      btn.setAttribute('role', 'menuitem');
      const icon = document.createElement('span');
      icon.className = 'quote-context-icon';
      icon.setAttribute('aria-hidden', 'true');
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.innerHTML = MENU_ICONS[iconKey] || MENU_ICONS.copy;
      icon.appendChild(svg);
      const text = document.createElement('span');
      text.textContent = label;
      btn.append(icon, text);
      btn.onclick = (e) => {
        e.stopPropagation();
        closeMessageContextMenu();
        handler?.();
      };
      menu.appendChild(btn);
    };

    const copyContent = message.body || message.attachment?.name || message.filename || message.quote?.text || '';
    if (copyContent && typeof onCopy === 'function') addItem('复制消息内容', 'copy', () => onCopy(message));
    if (hasTranslatableText(message) && typeof onTranslate === 'function') addItem('中英互译此条', 'translate', () => onTranslate(message));
    if (typeof onTranslateVisible === 'function') addItem('互译当前已加载消息', 'translateAll', () => onTranslateVisible());
    if (typeof onMultiSelect === 'function') addItem('多选消息…', 'select', () => onMultiSelect(message));
    if (typeof onAskAi === 'function') addItem('AI 总结/提问此消息', 'ai', () => onAskAi(message));
    if (message.quote && typeof onJumpQuote === 'function') addItem('定位引用原消息', 'locate', () => onJumpQuote(message.quote));
    if (typeof onExport === 'function') addItem('导出此条消息', 'exportOne', () => onExport(message));

    if (!menu.children.length) return;
    menu.hidden = false;
    const x = Number(event?.clientX) || 0;
    const y = Number(event?.clientY) || 0;
    const rect = menu.getBoundingClientRect?.() || { width: 176, height: 148 };
    const maxX = Math.max(8, (window.innerWidth || 800) - (rect.width || 176) - 8);
    const maxY = Math.max(8, (window.innerHeight || 600) - (rect.height || 148) - 8);
    menu.style.left = `${Math.max(8, Math.min(x, maxX))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, maxY))}px`;

    const onDown = (e) => { if (!menu.contains(e.target)) closeMessageContextMenu(); };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); closeMessageContextMenu(); } };
    const onDismiss = () => closeMessageContextMenu();
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onDismiss, true);
    window.addEventListener('resize', onDismiss);
    window.addEventListener('blur', onDismiss);
    msgMenuCleanup = () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('resize', onDismiss);
      window.removeEventListener('blur', onDismiss);
    };
  }

  const selectionExitHooks = new Set();

  function exitAllSelections() {
    for (const fn of selectionExitHooks) {
      try { fn(); } catch { /* ignore */ }
    }
  }

  function createSelectionController({ getStream, getRowMessage, getChatContext, isActiveView, onCopy, onAskAi, onExport, onJumpQuote }) {
    let active = false;
    let selectedIds = new Map();
    let lastIndex = -1;

    const bar = () => typeof document !== 'undefined' ? document.getElementById('threadSelectBar') : null;
    const countEl = () => typeof document !== 'undefined' ? document.getElementById('threadSelectCount') : null;

    function getVisibleMessages() {
      const stream = getStream();
      if (!stream) return [];
      const rows = [];
      for (const node of [...(stream.children || [])]) {
        if (node.hidden || node.classList?.contains('wx-recall-notice') || node.classList?.contains('wx-system-notice')) continue;
        const msg = getRowMessage(node);
        if (msg?.id) rows.push(msg);
      }
      return rows;
    }

    function syncBar() {
      const b = bar();
      if (!b) return;
      const chatsActive = typeof document === 'undefined' || document.getElementById('page-chats')?.classList?.contains('active') !== false;
      const show = active && chatsActive && isActiveView();
      b.hidden = !show;
      if (!show) return;
      const count = selectedIds.size;
      if (countEl()) countEl().textContent = `已选 ${count} 条`;
      for (const id of ['threadSelectCopy', 'threadSelectTranslate', 'threadSelectAsk', 'threadSelectExport']) {
        const btn = document.getElementById(id);
        if (btn) btn.disabled = count === 0;
      }
      const allBtn = document.getElementById('threadSelectAll');
      const copyBtn = document.getElementById('threadSelectCopy');
      const transBtn = document.getElementById('threadSelectTranslate');
      const askBtn = document.getElementById('threadSelectAsk');
      const expBtn = document.getElementById('threadSelectExport');
      const cancelBtn = document.getElementById('threadSelectCancel');
      if (allBtn) allBtn.onclick = () => selectAllVisible();
      if (copyBtn) copyBtn.onclick = () => onCopy?.(orderedMessages());
      if (transBtn) transBtn.onclick = () => translationHub.startTranslation({
        chatContext: getChatContext?.(),
        messages: orderedMessages(),
        scopeType: 'selected',
      });
      if (askBtn) askBtn.onclick = () => onAskAi?.(orderedMessages());
      if (expBtn) expBtn.onclick = () => onExport?.(orderedMessages());
      if (cancelBtn) cancelBtn.onclick = () => setEnabled(false);
    }

    function orderedMessages() {
      return [...selectedIds.values()].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    }

    function syncTranslations() {
      const stream = getStream();
      const chatContext = getChatContext?.();
      if (!stream) return;
      if (chatContext?.provider && chatContext?.chatId) void translationHub.hydrateChat(chatContext);
      for (const node of [...(stream.children || [])]) {
        if (!node.dataset?.messageId || node.classList?.contains('wx-recall-notice') || node.classList?.contains('wx-system-notice')) continue;
        const msg = getRowMessage(node);
        if (msg?.id) translationHub.syncDomNode(node, msg, chatContext);
      }
    }

    function syncDomRows() {
      const stream = getStream();
      if (!stream) return;
      stream.classList?.toggle('is-selecting', active);
      for (const node of [...(stream.children || [])]) {
        const id = node.dataset?.messageId;
        if (!id) continue;
        node.classList?.toggle('is-selected', active && selectedIds.has(id));
      }
      syncTranslations();
      syncBar();
      translationHub.syncTranslateBar();
    }

    function setEnabled(next, initialMessage = null) {
      active = !!next;
      if (!active) { selectedIds.clear(); lastIndex = -1; }
      else if (initialMessage?.id) {
        selectedIds.clear();
        selectedIds.set(initialMessage.id, initialMessage);
      }
      syncDomRows();
    }

    function selectAllVisible() {
      const stream = getStream();
      if (!stream || !active) return;
      for (const node of [...(stream.children || [])]) {
        if (node.hidden || node.classList?.contains('wx-recall-notice') || node.classList?.contains('wx-system-notice')) continue;
        const msg = getRowMessage(node);
        if (msg?.id) selectedIds.set(msg.id, msg);
      }
      syncDomRows();
    }

    function bindStream() {
      const stream = getStream();
      if (!stream || stream.__selectBound) return;
      stream.__selectBound = true;
      stream.addEventListener('click', (e) => {
        if (!active) return;
        const article = e.target?.closest?.('article.msg[data-message-id]');
        if (!article || article.classList?.contains('wx-recall-notice') || article.classList?.contains('wx-system-notice')) return;
        e.preventDefault();
        e.stopPropagation();
        const rows = [...stream.querySelectorAll('article.msg[data-message-id]')].filter((n) => !n.hidden);
        const idx = rows.indexOf(article);
        const msg = getRowMessage(article);
        if (!msg?.id) return;
        if (e.shiftKey && lastIndex >= 0 && idx >= 0) {
          const [from, to] = idx >= lastIndex ? [lastIndex, idx] : [idx, lastIndex];
          for (let i = from; i <= to; i++) {
            const rowMsg = getRowMessage(rows[i]);
            if (rowMsg?.id) selectedIds.set(rowMsg.id, rowMsg);
          }
        } else {
          if (selectedIds.has(msg.id)) selectedIds.delete(msg.id);
          else selectedIds.set(msg.id, msg);
          lastIndex = idx;
        }
        syncDomRows();
      }, true);

      stream.addEventListener('contextmenu', (e) => {
        if (e.target?.closest?.('.msg-quote')) return;
        const article = e.target?.closest?.('article.msg[data-message-id]');
        if (!article || article.classList?.contains('wx-recall-notice') || article.classList?.contains('wx-system-notice')) return;
        const msg = getRowMessage(article);
        if (!msg?.id) return;
        e.preventDefault();
        e.stopPropagation();
        openMessageContextMenu(e, {
          message: msg,
          onCopy: (m) => onCopy?.([m]),
          onTranslate: (m) => void translationHub.startTranslation({
            chatContext: getChatContext?.(),
            messages: [m],
            scopeType: 'single',
          }),
          onTranslateVisible: getChatContext ? () => void translationHub.startTranslation({
            chatContext: getChatContext?.(),
            messages: getVisibleMessages(),
            scopeType: 'visible',
          }) : undefined,
          onMultiSelect: (m) => setEnabled(true, m),
          onAskAi: (m) => onAskAi?.([m]),
          onExport: (m) => onExport?.([m]),
          onJumpQuote: typeof onJumpQuote === 'function' ? (q) => onJumpQuote(q, msg) : undefined,
        });
      });
    }

    translationHub.registerView({
      syncTranslations,
      isActiveView,
      getChatContext,
    });
    selectionExitHooks.add(() => { if (active) setEnabled(false); translationHub.syncTranslateBar(); });

    return {
      isEnabled: () => active,
      setEnabled,
      toggle: () => setEnabled(!active),
      sync: () => { bindStream(); syncDomRows(); },
      orderedMessages,
    };
  }

  const locateFlashTimers = new WeakMap();

  function highlightLocatedRow(container, targetRow, { dateJump = false, flash = true } = {}) {
    if (!container || !targetRow) return;
    const prevTimer = locateFlashTimers.get(container);
    if (prevTimer) { clearTimeout(prevTimer); locateFlashTimers.delete(container); }
    for (const el of container.querySelectorAll?.('.is-locate-flash, .is-date-jump-target, .is-date-jump-day') || []) {
      el.classList.remove('is-locate-flash', 'is-date-jump-target', 'is-date-jump-day');
    }
    if (flash) {
      targetRow.classList?.remove('is-locate-flash');
      void targetRow.offsetWidth;
      targetRow.classList?.add('is-locate-flash');
    }
    let dayHeader = null;
    if (dateJump) {
      targetRow.classList?.add('is-date-jump-target');
      let prev = targetRow.previousElementSibling;
      while (prev) {
        if (prev.classList?.contains('message-day')) {
          prev.classList.add('is-date-jump-day');
          dayHeader = prev;
          break;
        }
        prev = prev.previousElementSibling;
      }
    }
    if (flash || dateJump) {
      const timer = setTimeout(() => {
        if (locateFlashTimers.get(container) === timer) locateFlashTimers.delete(container);
        targetRow.classList?.remove('is-locate-flash', 'wx-search-jump-target', 'message-search-hit', 'is-date-jump-target');
        dayHeader?.classList?.remove('is-date-jump-day');
      }, 1750);
      if (timer && typeof timer.unref === 'function') timer.unref();
      locateFlashTimers.set(container, timer);
    }
  }

  return {
    dayBoundsFromValue,
    localDateInputValue,
    formatSelectedTranscript,
    openDatePopover,
    closeDatePopover,
    openMessageContextMenu,
    closeMessageContextMenu,
    createSelectionController,
    exitAllSelections,
    highlightLocatedRow,
    syncTranslationBar: () => translationHub.syncTranslateBar(),
    registerTranslationView: (view) => translationHub.registerView(view),
    syncTranslationNode: (article, message, chatContext) => translationHub.syncDomNode(article, message, chatContext),
    startTranslation: (options) => translationHub.startTranslation(options),
    hydrateTranslations: (chatContext, opts) => translationHub.hydrateChat(chatContext, opts),
    getTranslationHub: () => translationHub,
  };
});
