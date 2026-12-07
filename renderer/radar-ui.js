(function () {
  'use strict';

  const byId = (id) => typeof document !== 'undefined' ? document.getElementById(id) : null;
  let activeDays = 3;
  let activeCategory = 'all';
  let latestItems = [];
  let scanning = false;

  async function jumpToRadarItem(item) {
    const dialog = byId('radarDialog');
    try {
      if (item.provider === 'wechat') {
        const ok = await window.openIndexedWechat?.({
          provider: 'wechat',
          chat: item.chatId,
          id: item.id,
          ts: item.timestamp,
          name: item.chatName,
          connection: item.connection,
        });
        if (ok) { dialog?.close(); return; }
      } else if (item.provider === 'whatsapp') {
        if (typeof latestStatus !== 'undefined' && latestStatus?.readyAt === item.connection) {
          dialog?.close();
          if (typeof selectConversationSource === 'function') selectConversationSource('whatsapp');
          if (typeof switchPage === 'function') switchPage('chats');
          if (typeof openChat === 'function') openChat({ id: item.chatId, name: item.chatName, isGroup: !!item.isGroup }, item.id);
          return;
        }
      }
    } catch { /* toast below */ }
    if (typeof notifyApp === 'function') notifyApp('该消息所在连接已切换，请刷新后重试。');
  }

  function renderItems() {
    const list = byId('radarList');
    const summary = byId('radarSummary');
    if (!list) return;
    const filtered = activeCategory === 'all' ? latestItems : latestItems.filter((it) => it.category === activeCategory);
    if (summary) {
      const m = latestItems.filter((i) => i.category === 'mentions').length;
      const t = latestItems.filter((i) => i.category === 'todos').length;
      const d = latestItems.filter((i) => i.category === 'documents').length;
      summary.textContent = `最近 ${activeDays} 天扫出 ${latestItems.length} 条重要动态（@我 ${m} · 待办 ${t} · 文件 ${d}）`;
    }
    const aiBtn = byId('radarAskAi');
    if (aiBtn) aiBtn.disabled = filtered.length === 0;

    if (!filtered.length) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = '当前筛选条件与时间范围内暂无待跟进动态。';
      list.replaceChildren(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of filtered) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quiet radar-item';
      const head = document.createElement('div');
      head.className = 'radar-item-head';
      const tag = document.createElement('span');
      tag.className = `radar-tag is-${item.category}`;
      tag.textContent = item.tag;
      const src = document.createElement('span');
      src.className = 'radar-source';
      src.textContent = item.provider === 'wechat' ? '微信' : 'WhatsApp';
      const chat = document.createElement('strong');
      chat.textContent = item.chatName;
      const time = document.createElement('time');
      time.textContent = item.timestamp ? new Date(item.timestamp * 1000).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '';
      head.append(tag, src, chat, time);

      const body = document.createElement('p');
      body.className = 'radar-item-body';
      body.textContent = `${item.senderName}：${item.body}`;

      const note = document.createElement('small');
      note.className = 'hint';
      note.textContent = item.reason;

      btn.append(head, body, note);
      btn.onclick = () => void jumpToRadarItem(item);
      frag.append(btn);
    }
    list.replaceChildren(frag);
  }

  async function scan() {
    if (scanning || !window.bridge?.radarScan) return;
    scanning = true;
    const dialog = byId('radarDialog');
    const summary = byId('radarSummary');
    if (summary) summary.textContent = '正在扫描微信与 WhatsApp 最近消息动态…';
    if (byId('radarRefresh')) byId('radarRefresh').disabled = true;
    try {
      const res = await window.bridge.radarScan({ days: activeDays });
      if (!dialog?.open) return;
      if (!res?.ok) {
        if (summary) summary.textContent = res?.error || '未能完成雷达扫描。';
        return;
      }
      latestItems = res.items || [];
      renderItems();
    } finally {
      scanning = false;
      if (byId('radarRefresh')) byId('radarRefresh').disabled = false;
    }
  }

  window.openRadarDialog = function openRadarDialog() {
    const dialog = byId('radarDialog');
    if (!dialog) return;
    const syncButtons = () => {
      for (const b of dialog.querySelectorAll('[data-radar-days]')) b.setAttribute('aria-pressed', String(Number(b.dataset.radarDays) === activeDays));
      for (const b of dialog.querySelectorAll('[data-radar-cat]')) b.setAttribute('aria-pressed', String(b.dataset.radarCat === activeCategory));
    };
    for (const b of dialog.querySelectorAll('[data-radar-days]')) {
      b.onclick = () => { activeDays = Number(b.dataset.radarDays || 3); syncButtons(); void scan(); };
    }
    for (const b of dialog.querySelectorAll('[data-radar-cat]')) {
      b.onclick = () => { activeCategory = b.dataset.radarCat || 'all'; syncButtons(); renderItems(); };
    }
    if (byId('radarRefresh')) byId('radarRefresh').onclick = () => void scan();
    if (byId('radarClose')) byId('radarClose').onclick = () => dialog.close();
    if (byId('radarAskAi')) {
      byId('radarAskAi').onclick = () => {
        const filtered = activeCategory === 'all' ? latestItems : latestItems.filter((it) => it.category === activeCategory);
        if (!filtered.length) return;
        dialog.close();
        window.openAiAssistantDialog?.({
          provider: filtered[0].provider,
          chat: { id: 'radar', name: `近 ${activeDays} 天雷达简报` },
          messages: filtered.slice(0, 60).map((it) => ({
            id: `${it.provider}:${it.chatId}:${it.id}`,
            senderName: `[${it.chatName}] ${it.senderName}`,
            timestamp: it.timestamp,
            body: `[${it.tag}] ${it.body}`,
          })),
          scopeLabel: `跨平台雷达简报（${filtered.length} 条动态）`,
          question: '请根据这些跨会话动态，按优先级帮我整理一份今日行动清单（包含：谁在找我、需要确认的待办及对应群名）。',
        });
      };
    }
    syncButtons();
    if (!dialog.open) dialog.showModal();
    void scan();
  };

  for (const id of ['btnRadarBrief', 'wxRadarBrief']) {
    const btn = byId(id);
    if (btn) btn.onclick = () => window.openRadarDialog();
  }
})();
