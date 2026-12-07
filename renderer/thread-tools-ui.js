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

  function createSelectionController({ getStream, getRowMessage, isActiveView, onCopy, onAskAi, onExport }) {
    let active = false;
    let selectedIds = new Map();
    let lastIndex = -1;

    const bar = () => typeof document !== 'undefined' ? document.getElementById('threadSelectBar') : null;
    const countEl = () => typeof document !== 'undefined' ? document.getElementById('threadSelectCount') : null;

    function syncBar() {
      const b = bar();
      if (!b) return;
      const show = active && isActiveView();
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

    function setEnabled(next) {
      active = !!next;
      if (!active) { selectedIds.clear(); lastIndex = -1; }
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
    }

    return {
      isEnabled: () => active,
      setEnabled,
      toggle: () => setEnabled(!active),
      sync: () => { bindStream(); syncDomRows(); },
      orderedMessages,
    };
  }

  function openMediaDrawer({ title = '媒体与文件', fetchMedia, loadThumb, onLocate, onPreview }) {
    if (typeof document === 'undefined') return;
    const dialog = document.getElementById('threadMediaDialog');
    const grid = document.getElementById('threadMediaGrid');
    const note = document.getElementById('threadMediaNote');
    const moreBtn = document.getElementById('threadMediaMore');
    const heading = document.getElementById('threadMediaTitle');
    if (!dialog || !grid || !note || !moreBtn) return;

    if (heading) heading.textContent = `${title} · 媒体与文件`;
    let activeCat = 'all', nextCursor = null, runId = 0, loading = false;
    const loadedItems = [];

    const syncTabs = () => {
      for (const tab of dialog.querySelectorAll('[data-media-cat]')) {
        tab.setAttribute('aria-pressed', String(tab.dataset.mediaCat === activeCat));
      }
    };

    async function load(append = false) {
      if (loading) return;
      loading = true;
      const myRun = ++runId;
      if (!append) {
        nextCursor = null;
        loadedItems.length = 0;
        grid.replaceChildren();
        moreBtn.hidden = true;
      }
      note.textContent = '正在扫描会话中的图片、视频与文件…';
      moreBtn.disabled = true;
      try {
        const res = await fetchMedia({ category: activeCat, cursor: append ? nextCursor : null });
        if (myRun !== runId || !dialog.open) return;
        if (!res?.ok) {
          note.textContent = res?.error || '未能加载会话媒体记录。';
          return;
        }
        const batch = res.items || [];
        loadedItems.push(...batch);
        nextCursor = res.nextCursor ?? res.nextOffset ?? null;
        moreBtn.hidden = !res.hasMore;
        note.textContent = loadedItems.length
          ? `已加载 ${loadedItems.length} 项${res.hasMore ? '（可继续加载更早记录）' : ''}`
          : '当前筛选下暂未发现媒体或文件。';

        const frag = document.createDocumentFragment();
        for (const item of batch) {
          const card = document.createElement('div');
          card.className = `media-drawer-card is-${item.type || 'other'}`;
          const previewBox = document.createElement('button');
          previewBox.type = 'button';
          previewBox.className = 'media-drawer-thumb';
          previewBox.setAttribute('aria-label', '查看或定位');

          const isVisual = item.type === 'image' || item.type === 'video';
          const directUrl = item.mediaDataUrl || item.mediaUrl || '';
          const safeDirect = typeof directUrl === 'string' && /^(?:data:image\/|file:\/\/\/|chatshub-media:\/\/local\/)/i.test(directUrl);
          if (isVisual && safeDirect) {
            const img = document.createElement('img');
            img.src = directUrl;
            img.alt = item.type === 'video' ? '视频预览' : '图片预览';
            img.loading = 'lazy';
            previewBox.append(img);
          } else if (isVisual) {
            const ph = document.createElement('span');
            ph.className = 'media-drawer-glyph';
            ph.textContent = item.type === 'video' ? '▶' : '图';
            previewBox.append(ph);
            if (typeof loadThumb === 'function') {
              void Promise.resolve(loadThumb(item)).then((url) => {
                if (myRun !== runId || !dialog.open || !url) return;
                const img = document.createElement('img');
                img.src = url;
                img.alt = item.type === 'video' ? '视频预览' : '图片预览';
                img.loading = 'lazy';
                previewBox.replaceChildren(img);
                if (item.type === 'video') {
                  const badge = document.createElement('span');
                  badge.className = 'media-drawer-play';
                  badge.textContent = '▶';
                  previewBox.append(badge);
                }
              }).catch(() => {});
            }
          } else {
            const ext = /\.([a-z0-9]{1,8})$/i.exec(item.attachment?.name || item.filename || '')?.[1]?.toUpperCase();
            const badge = document.createElement('span');
            badge.className = 'media-drawer-doc-ext';
            badge.textContent = ext || (item.type === 'document' ? '文件' : '链接');
            previewBox.append(badge);
          }
          if (item.type === 'video' && safeDirect) {
            const badge = document.createElement('span');
            badge.className = 'media-drawer-play';
            badge.textContent = '▶';
            previewBox.append(badge);
          }

          const meta = document.createElement('div');
          meta.className = 'media-drawer-meta';
          const titleLine = document.createElement('strong');
          titleLine.textContent = item.attachment?.name || item.filename || item.rich?.title || item.body || ({ image: '图片', video: '视频', document: '文件' }[item.type] || '链接');
          titleLine.title = titleLine.textContent;
          const sub = document.createElement('small');
          const who = item.fromMe ? '我' : (item.senderName || '成员');
          const when = item.timestamp ? new Date(item.timestamp * 1000).toLocaleDateString('zh-CN') : '';
          sub.textContent = [who, when].filter(Boolean).join(' · ');

          const locate = document.createElement('button');
          locate.type = 'button';
          locate.className = 'quiet media-drawer-locate';
          locate.textContent = '定位原文';
          locate.onclick = () => { dialog.close(); onLocate?.(item); };

          previewBox.onclick = () => {
            if (item.type === 'image' && typeof onPreview === 'function') {
              onPreview(item, loadedItems);
            } else {
              dialog.close();
              onLocate?.(item);
            }
          };

          meta.append(titleLine, sub, locate);
          card.append(previewBox, meta);
          frag.append(card);
        }
        grid.append(frag);
      } finally {
        if (myRun === runId) { loading = false; moreBtn.disabled = false; }
      }
    }

    for (const tab of dialog.querySelectorAll('[data-media-cat]')) {
      tab.onclick = () => {
        if (tab.dataset.mediaCat === activeCat) return;
        activeCat = tab.dataset.mediaCat || 'all';
        syncTabs();
        void load(false);
      };
    }
    moreBtn.onclick = () => void load(true);
    const closeBtn = document.getElementById('threadMediaClose');
    if (closeBtn) closeBtn.onclick = () => dialog.close();

    syncTabs();
    if (!dialog.open) dialog.showModal();
    void load(false);
  }

  return {
    dayBoundsFromValue,
    localDateInputValue,
    formatSelectedTranscript,
    openDatePopover,
    closeDatePopover,
    createSelectionController,
    openMediaDrawer,
  };
});
