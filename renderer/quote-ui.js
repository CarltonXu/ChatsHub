(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ChatsHubQuote = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const TYPE_LABELS = {
    image: '图片',
    video: '视频',
    sticker: '表情',
    document: '文件',
    audio: '语音',
    location: '位置',
    contact: '名片',
    link: '链接',
  };

  function isSafeMediaUrl(url) {
    return typeof url === 'string' && /^(?:data:image\/(?:jpeg|png|gif|webp|avif);base64,[A-Za-z0-9+/=\r\n]+|file:\/\/\/.+|chatshub-media:\/\/local\/[a-f0-9]{48})$/i.test(url);
  }

  function formatDuration(ms) {
    const sec = Math.max(1, Math.round(Number(ms) / 1000));
    if (!Number.isFinite(sec) || sec <= 0) return '';
    if (sec < 60) return `${sec}"`;
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  }

  function mediaPlaceholderSvg(type) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    if (type === 'video') {
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.setAttribute('x', '3'); rect.setAttribute('y', '5'); rect.setAttribute('width', '18'); rect.setAttribute('height', '14'); rect.setAttribute('rx', '3');
      const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
      poly.setAttribute('points', '10 9 16 12 10 15');
      poly.setAttribute('fill', 'currentColor');
      poly.setAttribute('stroke', 'none');
      svg.append(rect, poly);
    } else {
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.setAttribute('x', '3'); rect.setAttribute('y', '4'); rect.setAttribute('width', '18'); rect.setAttribute('height', '16'); rect.setAttribute('rx', '3');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'm6 16 4-4 3 3 3-3 3 4');
      svg.append(rect, path);
    }
    return svg;
  }

  function fileExtensionLabel(filename) {
    const match = /\.([a-z0-9]{1,8})$/i.exec(String(filename || ''));
    if (!match) return '文件';
    return match[1].slice(0, 4).toUpperCase();
  }

  let activeMenu = null;
  let menuCleanup = null;
  let activeHover = null;
  let activeHoverBlock = null;
  let hoverCleanup = null;

  function closeQuoteHoverPreview() {
    if (hoverCleanup) { hoverCleanup(); hoverCleanup = null; }
    activeHoverBlock = null;
    if (activeHover) {
      activeHover.hidden = true;
      activeHover.replaceChildren();
    }
  }

  function formatHoverTime(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '';
    try {
      const d = new Date(n * 1000);
      return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    } catch { return ''; }
  }

  function openQuoteHoverPreview(block, quote, formatText) {
    if (typeof document === 'undefined' || !document.body || !block?.isConnected) return;
    if (activeMenu && !activeMenu.hidden) return;
    closeQuoteHoverPreview();
    let card = document.getElementById('quoteHoverPreview');
    if (!card) {
      card = document.createElement('div');
      card.id = 'quoteHoverPreview';
      card.className = 'quote-hover-preview';
      card.setAttribute('role', 'region');
      card.setAttribute('aria-label', '引用完整预览');
      card.hidden = true;
      document.body.appendChild(card);
    }
    activeHover = card;
    activeHoverBlock = block;
    card.replaceChildren();

    const head = document.createElement('div');
    head.className = 'quote-hover-head';
    const sender = document.createElement('strong');
    sender.textContent = quote?.sender || '引用消息';
    head.appendChild(sender);
    const qType = quote?.type || 'text';
    if (TYPE_LABELS[qType]) {
      const tag = document.createElement('span');
      tag.className = 'msg-quote-tag';
      const dur = (qType === 'audio' || qType === 'video') && quote?.durationMs ? ` ${formatDuration(quote.durationMs)}` : '';
      tag.textContent = `${TYPE_LABELS[qType]}${dur}`;
      head.appendChild(tag);
    }
    const when = formatHoverTime(quote?.targetTimestamp);
    if (when) {
      const time = document.createElement('time');
      time.textContent = when;
      head.appendChild(time);
    }
    card.appendChild(head);

    if (isSafeMediaUrl(quote?.mediaUrl)) {
      const mediaWrap = document.createElement('div');
      mediaWrap.className = 'quote-hover-media';
      const img = document.createElement('img');
      img.src = quote.mediaUrl;
      img.alt = TYPE_LABELS[qType] || '引用预览';
      img.onerror = () => mediaWrap.remove();
      mediaWrap.appendChild(img);
      if (qType === 'video') {
        const play = document.createElement('span');
        play.className = 'msg-quote-play';
        play.textContent = '▶';
        mediaWrap.appendChild(play);
      }
      card.appendChild(mediaWrap);
    } else if (qType === 'document') {
      const fileRow = document.createElement('div');
      fileRow.className = 'quote-hover-file';
      const badge = document.createElement('span');
      badge.className = 'msg-quote-file-badge';
      badge.textContent = fileExtensionLabel(quote?.filename || quote?.text);
      const name = document.createElement('span');
      name.textContent = formatText(quote?.filename || quote?.text || '文件附件');
      fileRow.append(badge, name);
      card.appendChild(fileRow);
    }

    const bodyText = quote?.text || (qType === 'document' ? quote?.filename : '') || '';
    if (bodyText && !(qType === 'document' && bodyText === quote?.filename)) {
      const body = document.createElement('div');
      body.className = 'quote-hover-body';
      body.textContent = formatText(bodyText);
      card.appendChild(body);
    }

    const foot = document.createElement('div');
    foot.className = 'quote-hover-foot';
    foot.textContent = '右键点击引用「Find in Chat」可定位原消息';
    card.appendChild(foot);

    card.hidden = false;
    const anchor = block.getBoundingClientRect?.();
    if (anchor) {
      const box = card.getBoundingClientRect?.() || { width: 280, height: 140 };
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const w = box.width || 280;
      const h = box.height || 140;
      const rightX = (anchor.right ?? (anchor.left + (anchor.width || 180))) + 10;
      const left = rightX + w <= vw - 10 ? rightX : Math.max(10, anchor.left - w - 10);
      const top = Math.max(10, Math.min(anchor.top - 4, vh - h - 10));
      card.style.left = `${left}px`;
      card.style.top = `${top}px`;
    }

    const onPointerDown = (e) => {
      if (!card.contains(e.target) && !block.contains(e.target)) closeQuoteHoverPreview();
    };
    const onKeyDown = (e) => { if (e.key === 'Escape') closeQuoteHoverPreview(); };
    const onDismiss = () => closeQuoteHoverPreview();
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onDismiss, true);
    window.addEventListener('resize', onDismiss);
    hoverCleanup = () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('resize', onDismiss);
    };
  }

  function closeQuoteContextMenu() {
    closeQuoteHoverPreview();
    if (menuCleanup) { menuCleanup(); menuCleanup = null; }
    if (activeMenu) {
      activeMenu.hidden = true;
      activeMenu.replaceChildren();
    }
  }

  function openQuoteContextMenu(event, { quote, block, onJump, onPreview, onCopy }) {
    if (typeof document === 'undefined' || !document.body) return;
    closeQuoteContextMenu();

    let menu = document.getElementById('quoteContextMenu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'quoteContextMenu';
      menu.className = 'quote-context-menu';
      menu.setAttribute('role', 'menu');
      menu.hidden = true;
      document.body.appendChild(menu);
    }
    activeMenu = menu;

    const SVG_NS = 'http://www.w3.org/2000/svg';
    const MENU_ICONS = {
      locate: '<circle cx="12" cy="12" r="7"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/><circle cx="12" cy="12" r="2"/>',
      view: '<path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
      copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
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
        closeQuoteContextMenu();
        handler?.();
      };
      menu.appendChild(btn);
    };

    addItem('Find in Chat · 定位原消息', 'locate', () => onJump?.(quote, block));

    const qType = quote?.type || 'text';
    if (['image', 'video', 'sticker'].includes(qType) && typeof onPreview === 'function') {
      const previewLabel = qType === 'video' ? '预览引用视频' : qType === 'sticker' ? '查看引用表情' : '查看引用图片';
      addItem(previewLabel, 'view', () => onPreview(quote, block));
    }

    const copyText = quote?.filename || quote?.text || '';
    if (copyText && typeof onCopy === 'function') {
      addItem('复制引用内容', 'copy', () => onCopy(copyText, quote));
    }

    menu.hidden = false;
    const x = Number(event?.clientX) || 0;
    const y = Number(event?.clientY) || 0;
    const rect = menu.getBoundingClientRect?.() || { width: 176, height: 110 };
    const maxX = Math.max(8, (window.innerWidth || 800) - (rect.width || 176) - 8);
    const maxY = Math.max(8, (window.innerHeight || 600) - (rect.height || 110) - 8);
    menu.style.left = `${Math.max(8, Math.min(x, maxX))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, maxY))}px`;

    const onPointerDown = (e) => { if (!menu.contains(e.target)) closeQuoteContextMenu(); };
    const onKeyDown = (e) => { if (e.key === 'Escape') { e.preventDefault(); closeQuoteContextMenu(); block?.focus?.(); } };
    const onDismiss = () => closeQuoteContextMenu();

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onDismiss, true);
    window.addEventListener('resize', onDismiss);
    window.addEventListener('blur', onDismiss);
    menuCleanup = () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('resize', onDismiss);
      window.removeEventListener('blur', onDismiss);
    };
  }

  function renderQuoteBlock(quote, options = {}) {
    const baseClass = options.baseClass || 'wx-quote';
    const formatText = typeof options.formatText === 'function' ? options.formatText : (v) => String(v || '');
    const qType = quote?.type || 'text';
    const block = document.createElement('blockquote');
    block.className = `${baseClass} msg-quote is-${qType}`;
    block.tabIndex = 0;
    block.setAttribute('role', 'button');
    block.setAttribute('aria-label', '引用消息，点击查看完整内容，右键 Find in Chat 定位原消息');
    if (quote?.targetId) block.dataset.quoteTargetId = quote.targetId;
    if (quote?.targetServerId) block.dataset.quoteServerId = quote.targetServerId;
    if (quote?.targetTimestamp) block.dataset.quoteTimestamp = String(quote.targetTimestamp);
    if (quote?.stanzaId) block.dataset.quoteStanzaId = quote.stanzaId;
    block.dataset.quoteType = qType;

    const main = document.createElement('div');
    main.className = 'msg-quote-main';
    const head = document.createElement('div');
    head.className = 'msg-quote-head';

    const author = document.createElement('strong');
    author.textContent = quote?.sender || '引用';
    head.appendChild(author);

    const tagLabel = TYPE_LABELS[qType];
    if (tagLabel) {
      const badge = document.createElement('span');
      badge.className = 'msg-quote-tag';
      const dur = (qType === 'audio' || qType === 'video') && quote?.durationMs ? ` ${formatDuration(quote.durationMs)}` : '';
      badge.textContent = `${tagLabel}${dur}`;
      head.appendChild(badge);
    }

    const hint = document.createElement('span');
    hint.className = 'msg-quote-hint';
    hint.setAttribute('aria-hidden', 'true');
    hint.textContent = '定位原文 ↗';
    head.appendChild(hint);

    const content = document.createElement('span');
    content.className = 'msg-quote-text';
    const paintText = (q) => {
      const raw = q?.filename || q?.text || '';
      const defaultPlaceholder = qType === 'image' ? '图片消息'
        : qType === 'video' ? '视频消息'
        : qType === 'sticker' ? '表情消息'
        : qType === 'audio' ? '语音消息'
        : qType === 'document' ? '文件附件'
        : '引用原文不可用';
      const suppressBracket = ['image','video','sticker','audio'].includes(qType) && /^\[(?:图片|视频|表情|语音)\]$/.test(raw);
      content.textContent = formatText(suppressBracket || !raw ? defaultPlaceholder : raw);
    };
    paintText(quote);
    main.append(head, content);
    block.appendChild(main);

    let thumbSlot = null;
    const paintThumb = (url) => {
      if (!thumbSlot) return;
      thumbSlot.replaceChildren();
      if (isSafeMediaUrl(url)) {
        quote.mediaUrl = url;
        const img = document.createElement('img');
        img.className = 'msg-quote-thumb-img';
        img.alt = qType === 'video' ? '引用视频预览' : qType === 'sticker' ? '引用表情' : '引用图片';
        img.loading = 'lazy';
        img.src = url;
        img.onerror = () => {
          thumbSlot.replaceChildren(mediaPlaceholderSvg(qType));
          if (qType === 'video') appendPlayOverlay(thumbSlot);
        };
        thumbSlot.classList.add('has-image');
        thumbSlot.appendChild(img);
        if (qType === 'video') appendPlayOverlay(thumbSlot);
      } else {
        thumbSlot.classList.remove('has-image');
        thumbSlot.appendChild(mediaPlaceholderSvg(qType));
        if (qType === 'video') appendPlayOverlay(thumbSlot);
      }
    };

    function appendPlayOverlay(slot) {
      const play = document.createElement('span');
      play.className = 'msg-quote-play';
      play.setAttribute('aria-hidden', 'true');
      play.textContent = '▶';
      slot.appendChild(play);
    }

    if (['image', 'video', 'sticker'].includes(qType)) {
      thumbSlot = document.createElement('span');
      thumbSlot.className = `msg-quote-thumb is-${qType}`;
      paintThumb(quote?.mediaUrl);
      block.appendChild(thumbSlot);
    } else if (qType === 'document') {
      const fileBadge = document.createElement('span');
      fileBadge.className = 'msg-quote-file-badge';
      fileBadge.textContent = fileExtensionLabel(quote?.filename || quote?.text);
      block.appendChild(fileBadge);
    }

    const updateQuote = (next = {}) => {
      Object.assign(quote, next);
      if (quote.targetId) block.dataset.quoteTargetId = quote.targetId;
      if (quote.targetTimestamp) block.dataset.quoteTimestamp = String(quote.targetTimestamp);
      paintText(quote);
      if (next.mediaUrl) paintThumb(next.mediaUrl);
    };

    const togglePreview = () => {
      if (activeHover && !activeHover.hidden && activeHoverBlock === block) {
        closeQuoteHoverPreview();
        return;
      }
      openQuoteHoverPreview(block, quote, formatText);
    };
    block.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePreview();
    });
    block.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        togglePreview();
      }
    });
    block.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeQuoteHoverPreview();
      openQuoteContextMenu(e, {
        quote,
        block,
        onJump: options.onJump,
        onPreview: options.onPreview,
        onCopy: options.onCopy,
      });
    });

    if (typeof options.onHydrate === 'function') {
      options.onHydrate({ quote, block, setThumb: paintThumb, updateQuote });
    }

    return block;
  }

  function copyQuoteText(text, notify) {
    if (!text) return Promise.resolve(false);
    const done = () => { notify?.('已复制引用内容。'); return true; };
    const fail = () => { notify?.('无法复制引用内容。', 'error'); return false; };
    if (typeof window !== 'undefined' && window.bridge?.copyText) {
      return Promise.resolve(window.bridge.copyText(text)).then(done, fail);
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      return Promise.resolve(navigator.clipboard.writeText(text)).then(done, fail);
    }
    return Promise.resolve(false);
  }

  return {
    TYPE_LABELS,
    isSafeMediaUrl,
    copyQuoteText,
    renderQuoteBlock,
    openQuoteContextMenu,
    closeQuoteContextMenu,
  };
});
