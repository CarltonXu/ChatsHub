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

  function openMessageContextMenu(event, { message, onCopy, onMultiSelect, onAskAi, onExport, onJumpQuote }) {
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

    const addItem = (label, glyph, handler) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quote-context-item';
      btn.setAttribute('role', 'menuitem');
      const icon = document.createElement('span');
      icon.className = 'quote-context-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = glyph;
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
    if (copyContent && typeof onCopy === 'function') addItem('复制消息内容', '⎘', () => onCopy(message));
    if (typeof onMultiSelect === 'function') addItem('多选消息…', '☑', () => onMultiSelect(message));
    if (typeof onAskAi === 'function') addItem('AI 总结/提问此消息', '✦', () => onAskAi(message));
    if (message.quote && typeof onJumpQuote === 'function') addItem('定位引用原消息', '⌖', () => onJumpQuote(message.quote));
    if (typeof onExport === 'function') addItem('导出此条消息', '⤓', () => onExport(message));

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

  function createSelectionController({ getStream, getRowMessage, isActiveView, onCopy, onAskAi, onExport, onJumpQuote }) {
    let active = false;
    let selectedIds = new Map();
    let lastIndex = -1;

    const bar = () => typeof document !== 'undefined' ? document.getElementById('threadSelectBar') : null;
    const countEl = () => typeof document !== 'undefined' ? document.getElementById('threadSelectCount') : null;

    function syncBar() {
      const b = bar();
      if (!b) return;
      const chatsActive = typeof document === 'undefined' || document.getElementById('page-chats')?.classList?.contains('active') !== false;
      const show = active && chatsActive && isActiveView();
      b.hidden = !show;
      if (!show) return;
      const count = selectedIds.size;
      if (countEl()) countEl().textContent = `已选 ${count} 条`;
      for (const id of ['threadSelectCopy', 'threadSelectAsk', 'threadSelectExport']) {
        const btn = document.getElementById(id);
        if (btn) btn.disabled = count === 0;
      }
      const allBtn = document.getElementById('threadSelectAll');
      const copyBtn = document.getElementById('threadSelectCopy');
      const askBtn = document.getElementById('threadSelectAsk');
      const expBtn = document.getElementById('threadSelectExport');
      const cancelBtn = document.getElementById('threadSelectCancel');
      if (allBtn) allBtn.onclick = () => selectAllVisible();
      if (copyBtn) copyBtn.onclick = () => onCopy?.(orderedMessages());
      if (askBtn) askBtn.onclick = () => onAskAi?.(orderedMessages());
      if (expBtn) expBtn.onclick = () => onExport?.(orderedMessages());
      if (cancelBtn) cancelBtn.onclick = () => setEnabled(false);
    }

    function orderedMessages() {
      return [...selectedIds.values()].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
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
      syncBar();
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
          onMultiSelect: (m) => setEnabled(true, m),
          onAskAi: (m) => onAskAi?.([m]),
          onExport: (m) => onExport?.([m]),
          onJumpQuote: typeof onJumpQuote === 'function' ? (q) => onJumpQuote(q, msg) : undefined,
        });
      });
    }

    selectionExitHooks.add(() => { if (active) setEnabled(false); });

    return {
      isEnabled: () => active,
      setEnabled,
      toggle: () => setEnabled(!active),
      sync: () => { bindStream(); syncDomRows(); },
      orderedMessages,
    };
  }

  function highlightLocatedRow(container, targetRow, { dateJump = false } = {}) {
    if (!container || !targetRow) return;
    for (const el of container.querySelectorAll?.('.is-date-jump-target, .is-date-jump-day') || []) {
      el.classList.remove('is-date-jump-target', 'is-date-jump-day');
    }
    if (!dateJump) return;
    targetRow.classList?.add('is-date-jump-target');
    let prev = targetRow.previousElementSibling;
    while (prev) {
      if (prev.classList?.contains('message-day')) {
        prev.classList.add('is-date-jump-day');
        break;
      }
      prev = prev.previousElementSibling;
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
  };
});
