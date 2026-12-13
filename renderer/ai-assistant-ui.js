(function () {
  'use strict';

  const byId = (id) => typeof document !== 'undefined' ? document.getElementById(id) : null;
  let activeTab = 'pending';
  let dateFilter = 'all';
  let customDate = '';
  let searchQuery = '';
  let sourceFilter = 'all';
  let kindFilter = 'all';
  let selectedProposalId = '';
  let renderedProposalId = '';
  let updating = false;
  let initialized = false;
  let latestState = null;
  let stateRequest = 0;
  let proposalOffset = 0;
  let resultIds = null;
  let chooseResultTab = false;
  let filterTimer;
  let reloadTimer = null;
  let selectedCard = null;
  const collapsedDayGroups = new Set();
  const seenThrough = new Map();
  const expandedSegmentsByProp = new Map();

  function resolveTimelineAvatar(ev) {
    const sender = ev.fromMe ? '我' : (ev.sender || '成员');
    let url = null;
    if (ev.fromMe) {
      if (ev.provider === 'wechat' && typeof window.wechatSidebarAccount === 'function') {
        url = window.wechatSidebarAccount()?.profile?.avatarUrl || null;
      }
    } else if (ev.chatId && !/@(?:chatroom|g\.us)$/.test(ev.chatId)) {
      const lookup = ev.provider === 'wechat' ? window.lookupWxChatAvatar : window.lookupWaChatAvatar;
      const found = typeof lookup === 'function' ? lookup(ev.chatId) : null;
      url = Array.isArray(found) ? null : found;
    }
    return { sender, url };
  }

  function renderTimelineAvatar(el, sender, url, key) {
    if (typeof window.setAvatar === 'function' && el.classList) {
      window.setAvatar(el, sender, url || null, false, key || sender);
      return;
    }
    if (url) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = url;
      el.append(img);
      return;
    }
    el.textContent = Array.from(String(sender || '成').trim())[0] || '成';
  }

  function formatTimelineStamp(ts) {
    if (!ts) return '';
    const d = new Date(ts * 1000);
    if (!Number.isFinite(d.valueOf())) return '';
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function formatTimelineDayLabel(dayKey) {
    if (!dayKey) return '';
    const todayKey = toLocalDayKey(Date.now());
    const yesterdayKey = toLocalDayKey(Date.now() - 86400_000);
    if (dayKey === todayKey) return '今天';
    if (dayKey === yesterdayKey) return '昨天';
    return dayKey.slice(5);
  }

  function toLocalDayKey(ms) {
    const d = new Date(ms);
    if (!Number.isFinite(d.valueOf())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function eventTimestampMs(prop) {
    const lastEv = prop?.evidence?.length
      ? Math.max(...prop.evidence.map((e) => Number(e.timestamp || 0)))
      : 0;
    return (lastEv > 0 ? lastEv * 1000 : 0) || Number(prop?.updatedAt || prop?.createdAt || Date.now());
  }

  function formatDayGroupTitle(dayKey, count) {
    if (!dayKey) return `未知日期 (${count})`;
    const todayKey = toLocalDayKey(Date.now());
    const yestKey = toLocalDayKey(Date.now() - 86400_000);
    const [y, m, d] = dayKey.split('-').map(Number);
    const dt = new Date(y, (m || 1) - 1, d || 1);
    const wd = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][dt.getDay()] || '';
    if (dayKey === todayKey) return `今天 · ${m}月${d}日 (${count})`;
    if (dayKey === yestKey) return `昨天 · ${m}月${d}日 (${count})`;
    return `${m}月${d}日 ${wd} (${count})`;
  }

  const KIND_META = {
    open_loop: { label: '未闭环承诺', tone: 'is-open-loop', defaultConnector: 'reminders' },
    conflict_alert: { label: '跨源冲突预警', tone: 'is-conflict', defaultConnector: 'notes' },
    calendar_event: { label: '日程事件', tone: 'is-calendar', defaultConnector: 'calendar' },
    reminder_todo: { label: '待办跟进', tone: 'is-todo', defaultConnector: 'reminders' },
    meeting_briefing: { label: '会前准备', tone: 'is-meeting', defaultConnector: 'notes' },
    note_digest: { label: '资料沉淀', tone: 'is-note', defaultConnector: 'notes' },
  };

  const CONNECTOR_NAMES = {
    calendar: 'Apple 日历',
    reminders: 'Apple 提醒事项',
    notes: 'Apple 备忘录',
    markdown: 'Markdown 目录',
  };

  function statusLabel(status) {
    return {
      pending: '待确认',
      progressing: '推进中',
      approved: '已写入本地应用',
      auto_executed: '已自动直写',
      auto_resolved: '已自动完结',
      dismissed: '已忽略',
    }[status] || '待确认';
  }

  function toDatetimeLocalValue(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (!Number.isFinite(d.valueOf())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function formatShortTime(tsOrIso) {
    if (!tsOrIso) return '';
    const d = typeof tsOrIso === 'number' ? new Date(tsOrIso * 1000) : new Date(tsOrIso);
    if (!Number.isFinite(d.valueOf())) return '';
    return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function uniquePlatforms(evidence = []) {
    const set = new Set();
    for (const ev of evidence) {
      if (ev.provider === 'wechat') set.add('微信');
      else if (ev.provider === 'whatsapp') set.add('WhatsApp');
    }
    return [...set];
  }

  async function navigateToCitation(ref) {
    try {
      if (ref.planId && window.bridge?.backupOpen) {
        const res = await window.bridge.backupOpen({ id: ref.planId, chat: ref.chatId, messageId: ref.id });
        if (res?.ok) return;
      }
      if (ref.provider === 'wechat') {
        const ok = await window.openIndexedWechat?.({
          provider: 'wechat',
          chat: ref.chatId,
          id: ref.id,
          ts: ref.timestamp,
          name: ref.chatName,
          connection: ref.connection,
        });
        if (ok) return;
      } else if (ref.provider === 'whatsapp') {
        if (typeof latestStatus !== 'undefined' && latestStatus?.readyAt === ref.connection) {
          if (typeof selectConversationSource === 'function') selectConversationSource('whatsapp');
          if (typeof switchPage === 'function') switchPage('chats');
          if (typeof openChat === 'function') openChat({ id: ref.chatId, name: ref.chatName, isGroup: String(ref.chatId).endsWith('@g.us') }, ref.id);
          return;
        }
      }
    } catch { /* notify below */ }
    if (typeof notifyApp === 'function') notifyApp('该条记录所在来源连接已变化，请刷新来源后重试。');
  }

  function preferredConnectorForProposal(prop, connectorsState) {
    const conn = connectorsState?.connectors || {};
    const wanted = prop?.payload?.targetConnector || KIND_META[prop?.kind]?.defaultConnector || 'reminders';
    if (conn[wanted]?.authorized && conn[wanted]?.enabled) return wanted;
    return ['calendar', 'reminders', 'notes', 'markdown'].find((id) => conn[id]?.authorized && conn[id]?.enabled) || wanted;
  }

  function tabProposals(tab = activeTab) {
    const all = latestState?.proposals || [];
    return all.filter((p) => {
      if (tab === 'pending') return p.status === 'pending';
      if (tab === 'progressing') return p.status === 'progressing' || p.status === 'approved' || p.status === 'auto_executed';
      return p.status === 'auto_resolved' || p.status === 'dismissed';
    });
  }

  function matchesDateCriteria(prop) {
    if (dateFilter === 'all' && !customDate) return true;
    const ms = eventTimestampMs(prop);
    const evDay = toLocalDayKey(ms);
    const schedDay = toLocalDayKey(Date.parse(prop.payload?.startIso || prop.payload?.dueIso || ''));
    if (dateFilter === 'custom' && customDate) {
      return evDay === customDate || schedDay === customDate;
    }
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayMs = todayStart.getTime();
    if (dateFilter === 'today') {
      const todayKey = toLocalDayKey(todayMs);
      return evDay === todayKey || schedDay === todayKey;
    }
    if (dateFilter === 'yesterday') {
      const yKey = toLocalDayKey(todayMs - 86400_000);
      return evDay === yKey || schedDay === yKey;
    }
    if (dateFilter === '3d') return ms >= todayMs - 2 * 86400_000;
    if (dateFilter === '7d') return ms >= todayMs - 6 * 86400_000;
    return true;
  }

  function filteredProposals(tab = activeTab) {
    if (latestState?.filteredCounts) return tabProposals(tab);
    const q = searchQuery.trim().toLowerCase();
    return tabProposals(tab)
      .filter((p) => {
        if (!matchesDateCriteria(p)) return false;
        if (sourceFilter !== 'all') {
          const hasSrc = (p.evidence || []).some((e) => e.provider === sourceFilter);
          if (!hasSrc) return false;
        }
        if (kindFilter !== 'all' && p.kind !== kindFilter) return false;
        if (q) {
          const hay = [
            p.title,
            p.summary,
            p.payload?.analysisReason,
            p.payload?.resolutionNote,
            ...(p.evidence || []).map((e) => `${e.chatName || ''} ${e.sender || ''} ${e.text || ''}`),
          ].join(' ').toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => eventTimestampMs(b) - eventTimestampMs(a));
  }

  function hasActiveSecondaryFilter() {
    return dateFilter !== 'all' || !!customDate || !!searchQuery.trim() || sourceFilter !== 'all' || kindFilter !== 'all';
  }

  function workspaceFilters() {
    const filters = { tab: activeTab, source: sourceFilter, kind: kindFilter, query: searchQuery.trim(), resultIds };
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    if (dateFilter === 'custom' && customDate) {
      filters.from = new Date(`${customDate}T00:00:00`).getTime();
    } else if (dateFilter === 'today' || dateFilter === 'yesterday') {
      if (dateFilter === 'yesterday') midnight.setDate(midnight.getDate() - 1);
      filters.from = midnight.getTime();
    }
    if (Number.isFinite(filters.from)) {
      const end = new Date(filters.from);
      end.setDate(end.getDate() + 1);
      filters.until = end.getTime();
      filters.includeScheduled = true;
    } else if (dateFilter === '3d' || dateFilter === '7d') {
      midnight.setDate(midnight.getDate() - (dateFilter === '3d' ? 2 : 6));
      filters.from = midnight.getTime();
    }
    return filters;
  }

  function selectProposalTab(tab) {
    activeTab = tab;
    for (const button of byId('page-assistant')?.querySelectorAll('[data-proposal-tab]') || []) {
      button.setAttribute('aria-pressed', String(button.dataset.proposalTab === activeTab));
    }
  }

  function refreshProposalFilters(delay = 0) {
    if (filterTimer) clearTimeout(filterTimer);
    if (!latestState?.filteredCounts) renderTriageList();
    if (delay && typeof setTimeout === 'function') filterTimer = setTimeout(() => { filterTimer = null; void loadAssistantState({ offset: 0 }); }, delay);
    else void loadAssistantState({ offset: 0 });
  }

  function resetSecondaryFilters() {
    dateFilter = 'all';
    customDate = '';
    searchQuery = '';
    sourceFilter = 'all';
    kindFilter = 'all';
    const page = byId('page-assistant');
    if (page) {
      for (const b of page.querySelectorAll('[data-date-filter]')) {
        b.setAttribute('aria-pressed', String(b.dataset.dateFilter === 'all'));
      }
    }
    if (byId('assistantDatePicker')) byId('assistantDatePicker').value = '';
    if (byId('assistantSearchInput')) byId('assistantSearchInput').value = '';
    if (byId('assistantSourceFilter')) byId('assistantSourceFilter').value = 'all';
    if (byId('assistantKindFilter')) byId('assistantKindFilter').value = 'all';
  }

  function renderAssistantNavCount() {
    const badge = byId('assistantNavCount');
    if (!badge) return;
    const count = latestState?.counts?.progressing ?? tabProposals('progressing').length;
    badge.hidden = !count;
    badge.textContent = count > 99 ? '99+' : String(count);
    const button = badge.parentElement;
    const label = count ? `智能 · 跟进/同步 ${count} 项` : '智能';
    button?.setAttribute('aria-label', label);
    if (button) button.title = label;
  }

  function renderCardBadges(prop, newBadge, updateBadge) {
    const locallySeen = seenThrough.get(prop.id);
    const unread = Math.max(0, (prop.messageUpdateCount || 0) - Math.max(prop.seenUpdateCount || 0, locallySeen?.count || 0));
    newBadge.hidden = !prop.isNew || !!locallySeen;
    updateBadge.hidden = !unread;
    updateBadge.textContent = String(unread);
    updateBadge.setAttribute('aria-label', `${unread} 条未读更新`);
    updateBadge.title = `${unread} 条未读更新`;
  }

  async function markCardSeen(prop, refreshBadges) {
    if (!window.bridge?.assistantMarkSeen) return;
    const count = prop.messageUpdateCount || 0;
    const previous = seenThrough.get(prop.id);
    if (previous && previous.count >= count) return;
    if (!prop.isNew && count <= (prop.seenUpdateCount || 0)) return;
    const receipt = { count };
    seenThrough.set(prop.id, receipt);
    refreshBadges();
    const result = await window.bridge.assistantMarkSeen(prop.id, count).catch(() => null);
    if (result?.ok || seenThrough.get(prop.id) !== receipt) return;
    seenThrough.delete(prop.id);
    refreshBadges();
    void loadAssistantState();
    if (typeof notifyApp === 'function') notifyApp('未能保存已读状态，请重试。', 'error');
  }

  function captureWorkbenchScroll(listEl) {
    const shell = byId('assistantWorkspaceScroll');
    const shellTop = shell?.scrollTop;
    const listTop = listEl.scrollTop;
    return (top = listTop) => {
      if (shell) shell.scrollTop = shellTop;
      listEl.scrollTop = top;
    };
  }

  function renderTriageList({ preserveScroll = false } = {}) {
    const listEl = byId('assistantProposalsList');
    const summaryEl = byId('proposalsSummary');
    if (!listEl) return;
    const restoreScroll = captureWorkbenchScroll(listEl);
    const activeElement = document.activeElement;
    const focused = activeElement?.dataset;
    const listBounds = preserveScroll && focused?.triageProposal ? listEl.getBoundingClientRect?.() : null;
    const originalBounds = listBounds && activeElement.getBoundingClientRect();
    const anchorTop = originalBounds && originalBounds.bottom > listBounds.top && originalBounds.top < listBounds.bottom
      ? originalBounds.top - listBounds.top : null;
    let focusTarget = null;
    selectedCard = null;

    const rowsByTab = Object.fromEntries(['pending', 'progressing', 'done'].map((tab) => [tab, filteredProposals(tab)]));
    const c = latestState?.filteredCounts || Object.fromEntries(Object.entries(rowsByTab).map(([tab, rows]) => [tab, rows.length]));
    if (summaryEl) {
      summaryEl.textContent = `待确认 ${c.pending} · 跟进/同步 ${c.progressing} · 已完结/忽略 ${c.done}`;
    }

    const page = byId('page-assistant');
    if (page) {
      const labels = {
        pending: `待确认 (${c.pending})`,
        progressing: `跟进/同步 (${c.progressing})`,
        done: `已完结 (${c.done})`,
      };
      for (const btn of page.querySelectorAll('[data-proposal-tab]')) {
        const key = btn.dataset.proposalTab;
        if (labels[key]) btn.textContent = labels[key];
      }
    }

    const rows = rowsByTab[activeTab];
    if (!rows.some((r) => r.id === selectedProposalId)) {
      selectedProposalId = rows[0]?.id || '';
    }

    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'proposal-empty';
      const title = document.createElement('strong');
      const filteredOut = hasActiveSecondaryFilter() && tabProposals().length > 0;
      title.textContent = filteredOut
        ? '当前筛选条件下暂无匹配事件'
        : (activeTab === 'pending' ? '当前没有待拍板的事件或待办' : '此分类下暂无记录');
      const desc = document.createElement('p');
      desc.className = 'hint';
      desc.textContent = filteredOut
        ? '可切换上方日期范围、来源或清空搜索词查看其他日期的事件。'
        : '后台会持续监听微信与 WhatsApp 新消息，只保留经 AI 研判确有价值的事件并持续更新进度。';
      empty.append(title, desc);
      if (filteredOut) {
        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'quiet';
        resetBtn.textContent = '重置筛选条件';
        resetBtn.onclick = () => {
          resetSecondaryFilters();
          refreshProposalFilters();
        };
        empty.append(resetBtn);
      }
      listEl.replaceChildren(empty);
      renderInspector();
      restoreScroll(0);
      return;
    }

    // Group chronologically by local calendar date
    const groups = [];
    const byDay = new Map();
    for (const prop of rows) {
      const dk = toLocalDayKey(eventTimestampMs(prop));
      if (!byDay.has(dk)) {
        const g = { dayKey: dk, items: [] };
        byDay.set(dk, g);
        groups.push(g);
      }
      byDay.get(dk).items.push(prop);
    }

    const frag = document.createDocumentFragment();
    for (const [index, group] of groups.entries()) {
      const groupKey = `${activeTab}:${group.dayKey}`;
      const body = document.createElement('div');
      body.className = 'triage-day-group-body';
      body.id = `triage-day-${group.dayKey}`;
      body.hidden = collapsedDayGroups.has(groupKey);
      const dayHead = document.createElement('button');
      dayHead.type = 'button';
      dayHead.className = 'triage-day-group-head';
      dayHead.dataset.triageDay = groupKey;
      dayHead.style.setProperty('--triage-day-index', String(index));
      dayHead.textContent = formatDayGroupTitle(group.dayKey, group.items.length);
      dayHead.setAttribute('aria-controls', body.id);
      dayHead.setAttribute('aria-expanded', String(!body.hidden));
      dayHead.onclick = () => {
        const collapse = !body.hidden;
        if (!collapse) body.hidden = false;
        const stickyTop = dayHead.offsetTop;
        const pinnedOffset = stickyTop - listEl.scrollTop;
        const naturalTop = body.offsetTop - dayHead.offsetHeight;
        if (collapse) collapsedDayGroups.add(groupKey);
        else collapsedDayGroups.delete(groupKey);
        body.hidden = collapse;
        dayHead.setAttribute('aria-expanded', String(!collapse));
        if (naturalTop < stickyTop) listEl.scrollTop = naturalTop - pinnedOffset;
      };
      if (focused?.triageDay === groupKey) focusTarget = dayHead;
      frag.append(dayHead, body);

      for (const prop of group.items) {
        const meta = KIND_META[prop.kind] || { label: prop.kind, tone: '' };
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `quiet triage-card status-${prop.status}${prop.id === selectedProposalId ? ' is-selected' : ''}`;
        btn.dataset.triageProposal = prop.id;
        btn.setAttribute('aria-pressed', String(prop.id === selectedProposalId));
        if (prop.id === selectedProposalId) selectedCard = btn;
        if (focused?.triageProposal === prop.id) focusTarget = btn;
        btn.onclick = () => {
          const restoreSelectionScroll = captureWorkbenchScroll(listEl);
          selectedCard?.classList.toggle('is-selected', false);
          selectedCard?.setAttribute('aria-pressed', 'false');
          selectedProposalId = prop.id;
          selectedCard = btn;
          btn.classList.toggle('is-selected', true);
          btn.setAttribute('aria-pressed', 'true');
          void markCardSeen(prop, refreshBadges);
          renderInspector();
          restoreSelectionScroll();
        };

        const top = document.createElement('div');
        top.className = 'triage-card-head';
        const badge = document.createElement('span');
        badge.className = `proposal-kind ${meta.tone}`;
        badge.textContent = meta.label;
        top.append(badge);

        for (const pName of uniquePlatforms(prop.evidence)) {
          const pTag = document.createElement('span');
          pTag.className = `platform-pill is-${pName === '微信' ? 'wx' : 'wa'}`;
          pTag.textContent = pName;
          top.append(pTag);
        }

        const timeTag = document.createElement('time');
        timeTag.textContent = formatShortTime(Math.floor(eventTimestampMs(prop) / 1000));
        top.append(timeTag);

        const badges = document.createElement('span');
        badges.className = 'triage-card-badges';
        const newBadge = document.createElement('span');
        newBadge.className = 'triage-new-badge';
        newBadge.textContent = 'New';
        newBadge.setAttribute('aria-label', '新建条目');
        const updateBadge = document.createElement('span');
        updateBadge.className = 'triage-update-badge';
        const refreshBadges = () => renderCardBadges(prop, newBadge, updateBadge);
        refreshBadges();
        badges.append(newBadge, updateBadge);
        top.append(badges);

        const title = document.createElement('strong');
        title.className = 'triage-card-title';
        title.textContent = prop.title;

        const sub = document.createElement('p');
        sub.className = 'triage-card-sub';
        sub.textContent = prop.payload?.resolutionNote || prop.summary || prop.payload?.analysisReason || '';

        btn.append(top, title, sub);
        body.append(btn);
      }
    }
    listEl.replaceChildren(frag);
    renderInspector();
    focusTarget?.focus({ preventScroll: true });
    restoreScroll(preserveScroll ? undefined : 0);
    if (anchorTop !== null && focusTarget) {
      listEl.scrollTop += focusTarget.getBoundingClientRect().top - listEl.getBoundingClientRect().top - anchorTop;
    }
  }

  function renderInspector() {
    const emptyState = byId('assistantEmptyInspector');
    const matterPane = byId('assistantMatterInspector');
    const rows = filteredProposals();
    const prop = rows.find((p) => p.id === selectedProposalId) || null;
    if (renderedProposalId !== (prop?.id || '')) {
      renderedProposalId = prop?.id || '';
      const inspectorScroll = byId('assistantInspectorScroll');
      if (inspectorScroll) inspectorScroll.scrollTop = 0;
    }

    if (emptyState) emptyState.hidden = !!prop;
    if (matterPane) matterPane.hidden = !prop;
    if (!prop) return;

    const meta = KIND_META[prop.kind] || { label: prop.kind, tone: '' };
    if (byId('inspectorKindBadge')) {
      byId('inspectorKindBadge').className = `proposal-kind ${meta.tone}`;
      byId('inspectorKindBadge').textContent = meta.label;
    }
    if (byId('inspectorConfidenceTag')) {
      byId('inspectorConfidenceTag').textContent = `研判置信 ${Math.round((prop.confidence || 0.8) * 100)}%`;
    }
    if (byId('inspectorStatusTag')) {
      byId('inspectorStatusTag').textContent = statusLabel(prop.status);
    }
    const idTag = byId('inspectorProposalId');
    if (idTag) {
      idTag.hidden = !prop.displayId;
      idTag.textContent = prop.displayId ? `ID ${prop.displayId}` : '';
    }
    if (byId('inspectorSourcesTags')) {
      const container = byId('inspectorSourcesTags');
      container.replaceChildren();
      for (const pName of uniquePlatforms(prop.evidence)) {
        const sp = document.createElement('span');
        sp.className = `platform-pill is-${pName === '微信' ? 'wx' : 'wa'}`;
        sp.textContent = pName;
        container.append(sp);
      }
    }

    const titleInput = byId('inspectorTitleInput');
    const timeWrap = byId('inspectorTimeWrap');
    const timeInput = byId('inspectorTimeInput');
    const targetSelect = byId('inspectorTargetSelect');
    const resNotice = byId('inspectorResolutionNotice');
    const conflictBox = byId('inspectorConflictBox');
    const reasonText = byId('inspectorReasonText');
    const summaryText = byId('inspectorSummaryText');
    const timelineEl = byId('inspectorEvidenceList');
    const timelineCount = byId('inspectorTimelineCount');
    const directiveInput = byId('inspectorDirectiveInput');
    const updateBtn = byId('inspectorUpdateBtn');
    const footer = byId('inspectorFooterActions');
    const analysisLocked = ['auto_resolved', 'dismissed'].includes(prop.status);

    if (titleInput) titleInput.value = prop.title || prop.payload?.title || '';

    const rawIso = prop.payload?.startIso || prop.payload?.dueIso || '';
    if (timeWrap && timeInput) {
      const showTime = ['calendar_event', 'reminder_todo', 'open_loop'].includes(prop.kind);
      timeWrap.hidden = !showTime;
      if (showTime) timeInput.value = toDatetimeLocalValue(rawIso);
    }

    if (targetSelect) {
      targetSelect.replaceChildren();
      for (const id of ['calendar', 'reminders', 'notes', 'markdown']) {
        const auth = latestState?.connectors?.connectors?.[id]?.authorized;
        targetSelect.append(new Option(`${CONNECTOR_NAMES[id]}${auth ? '' : '（未授权）'}`, id));
      }
      targetSelect.value = preferredConnectorForProposal(prop, latestState?.connectors);
    }

    if (resNotice) {
      const note = prop.payload?.resolutionNote || '';
      resNotice.hidden = !note;
      if (note) resNotice.textContent = `${prop.status === 'auto_resolved' ? '✓ 进展完结备注' : '↻ 最新动态备注'}：${note}`;
    }

    if (conflictBox) {
      const hasConflict = !!(prop.payload?.conflictA && prop.payload?.conflictB);
      conflictBox.hidden = !hasConflict;
      if (hasConflict) conflictBox.textContent = `跨源信息冲突：① ${prop.payload.conflictA}  ↔  ② ${prop.payload.conflictB}`;
    }

    if (reasonText) {
      const reason = prop.payload?.analysisReason || '';
      reasonText.hidden = !reason;
      if (reason) reasonText.textContent = `研判依据：${reason}`;
    }
    if (summaryText) summaryText.textContent = prop.summary || '';

    const timeline = [...(prop.evidence || [])].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const uniqueChats = new Set(timeline.map((ev) => `${ev.provider || 'wechat'}:${ev.chatId || ''}`));
    if (timelineCount) {
      timelineCount.textContent = uniqueChats.size > 1
        ? `共 ${timeline.length} 条 · ${uniqueChats.size} 个会话`
        : `共 ${timeline.length} 条对话`;
    }

    const collapsible = timeline.length > 4;
    if (!expandedSegmentsByProp.has(prop.id)) {
      expandedSegmentsByProp.set(prop.id, new Set());
    }
    const openSet = expandedSegmentsByProp.get(prop.id);
    const expandedAll = !collapsible || openSet.has('all');

    const toggleAllBtn = byId('btnToggleTimelineAll');
    if (toggleAllBtn) {
      toggleAllBtn.hidden = !collapsible;
      toggleAllBtn.textContent = expandedAll ? '收起早期记录' : `展开全部 (${timeline.length})`;
      toggleAllBtn.onclick = () => {
        if (expandedAll) openSet.delete('all');
        else openSet.add('all');
        renderInspector();
      };
    }

    if (timelineEl) {
      const frag = document.createDocumentFragment();
      const hiddenStart = 1;
      const hiddenEnd = Math.max(hiddenStart, timeline.length - 3);
      const hiddenCount = !expandedAll ? Math.max(0, hiddenEnd - hiddenStart) : 0;
      let prevDay = '';
      let foldInserted = false;

      for (const [index, ev] of timeline.entries()) {
        if (!expandedAll && index >= hiddenStart && index < hiddenEnd) {
          if (!foldInserted) {
            foldInserted = true;
            const foldRow = document.createElement('div');
            foldRow.className = 'timeline-fold-row';
            const foldBtn = document.createElement('button');
            foldBtn.type = 'button';
            foldBtn.className = 'quiet timeline-fold-btn';
            foldBtn.textContent = `展开中间 ${hiddenCount} 条跟进记录 ▾`;
            foldBtn.onclick = () => {
              openSet.add('all');
              renderInspector();
            };
            foldRow.append(foldBtn);
            frag.append(foldRow);
          }
          continue;
        }

        const dayKey = ev.timestamp ? toLocalDayKey(ev.timestamp * 1000) : '';
        if (dayKey && dayKey !== prevDay) {
          prevDay = dayKey;
          const dayChip = document.createElement('div');
          dayChip.className = 'timeline-day-chip';
          dayChip.textContent = formatTimelineDayLabel(dayKey);
          frag.append(dayChip);
        }

        const isOrigin = index === 0;
        const isResolvedEnd = index === timeline.length - 1 && prop.status === 'auto_resolved' && !ev.localOnly;
        const isCross = ev.localOnly === true;
        const role = isOrigin ? 'origin' : isResolvedEnd ? 'resolved' : isCross ? 'cross' : 'progress';
        const roleLabel = isOrigin ? '起点' : isResolvedEnd ? '完结依据' : isCross ? '跨群参考' : '';

        const nodeEl = document.createElement('article');
        nodeEl.className = `timeline-node is-${role}${ev.fromMe ? ' is-me' : ''}`;

        const marker = document.createElement('span');
        marker.className = `timeline-marker is-${role}`;
        marker.setAttribute('aria-hidden', 'true');
        if (isResolvedEnd) marker.textContent = '✓';

        const card = document.createElement('div');
        card.className = 'timeline-card';

        const metaLine = document.createElement('div');
        metaLine.className = 'timeline-node-meta';

        const { sender, url } = resolveTimelineAvatar(ev);
        const avatarEl = document.createElement('span');
        avatarEl.className = 'timeline-avatar';
        avatarEl.setAttribute('aria-hidden', 'true');
        renderTimelineAvatar(avatarEl, sender, url, `${ev.provider}:${ev.chatId}:${sender}`);

        const senderEl = document.createElement('strong');
        senderEl.className = 'timeline-sender';
        senderEl.textContent = sender;

        const sourceEl = document.createElement('span');
        sourceEl.className = `timeline-chat-pill is-${ev.provider === 'wechat' ? 'wx' : 'wa'}`;
        sourceEl.textContent = `${ev.provider === 'wechat' ? '微信' : 'WA'} · ${ev.chatName || ev.chatId || '会话'}`;

        metaLine.append(avatarEl, senderEl, sourceEl);

        if (roleLabel) {
          const roleBadge = document.createElement('span');
          roleBadge.className = `timeline-role-badge is-${role}`;
          roleBadge.textContent = roleLabel;
          metaLine.append(roleBadge);
        }

        const tsEl = document.createElement('time');
        tsEl.textContent = formatTimelineStamp(ev.timestamp);
        metaLine.append(tsEl);

        if (timeline.length > 1) {
          const actionsWrap = document.createElement('span');
          actionsWrap.className = 'timeline-node-actions';

          const splitBtn = document.createElement('button');
          splitBtn.type = 'button';
          splitBtn.className = 'quiet timeline-node-action';
          splitBtn.textContent = '独立';
          splitBtn.title = '将该条消息从本事件移出，并单独生成一条独立待办';
          splitBtn.onclick = async (e) => {
            e.stopPropagation();
            const res = await window.bridge?.assistantDetachEvidence?.(prop.id, {
              itemId: ev.id,
              provider: ev.provider,
              chatId: ev.chatId,
              splitToNew: true,
            });
            if (!res?.ok) {
              if (typeof notifyApp === 'function') notifyApp(res?.error || '拆分失败。', 'error');
              return;
            }
            if (typeof notifyApp === 'function') notifyApp('已拆出为独立事件。');
            await loadAssistantState();
          };

          const detachBtn = document.createElement('button');
          detachBtn.type = 'button';
          detachBtn.className = 'quiet timeline-node-action';
          detachBtn.textContent = '移出';
          detachBtn.title = '将不相关的消息从当前事件时间线移除';
          detachBtn.onclick = async (e) => {
            e.stopPropagation();
            const res = await window.bridge?.assistantDetachEvidence?.(prop.id, {
              itemId: ev.id,
              provider: ev.provider,
              chatId: ev.chatId,
              splitToNew: false,
            });
            if (!res?.ok) {
              if (typeof notifyApp === 'function') notifyApp(res?.error || '移出失败。', 'error');
              return;
            }
            if (typeof notifyApp === 'function') notifyApp('已从该事件时间线移出。');
            await loadAssistantState();
          };

          actionsWrap.append(splitBtn, detachBtn);
          metaLine.append(actionsWrap);
        }

        const bodyWrap = document.createElement('div');
        bodyWrap.className = 'timeline-node-body';
        bodyWrap.setAttribute('role', 'button');
        bodyWrap.tabIndex = 0;
        bodyWrap.title = '点击定位到原聊天消息';
        const bodyEl = document.createElement('p');
        bodyEl.textContent = ev.text || '';
        bodyWrap.append(bodyEl);
        bodyWrap.onclick = () => void navigateToCitation(ev);
        bodyWrap.onkeydown = (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            void navigateToCitation(ev);
          }
        };

        card.append(metaLine, bodyWrap);
        nodeEl.append(marker, card);
        frag.append(nodeEl);
      }
      timelineEl.replaceChildren(frag);
    }

    if (updateBtn) {
      updateBtn.disabled = updating || analysisLocked;
      updateBtn.title = analysisLocked ? '已完结或忽略的事项不再重新研判' : '';
      updateBtn.onclick = async () => {
        if (updating || analysisLocked) return;
        updating = true;
        updateBtn.disabled = true;
        updateBtn.textContent = '更新分析中…';
        try {
          const ms = timeInput && !timeWrap?.hidden && timeInput.value ? Date.parse(timeInput.value) : NaN;
          const res = await window.bridge?.assistantReanalyze?.(prop.id, {
            title: titleInput?.value?.trim(),
            instruction: directiveInput?.value?.trim() || '',
            ...(Number.isFinite(ms) ? (prop.kind === 'calendar_event' ? { startIso: new Date(ms).toISOString() } : { dueIso: new Date(ms).toISOString() }) : {}),
          });
          if (!res?.ok) {
            if (typeof notifyApp === 'function') notifyApp(res?.error || '更新失败。', 'error');
            return;
          }
          if (directiveInput) directiveInput.value = '';
          if (typeof notifyApp === 'function') notifyApp('已更新事件分析，原始时间线保持不变。');
          await loadAssistantState();
        } finally {
          updating = false;
          const current = latestState?.proposals?.find((item) => item.id === selectedProposalId);
          updateBtn.disabled = ['auto_resolved', 'dismissed'].includes(current?.status);
          updateBtn.textContent = '更新事件';
        }
      };
    }

    if (footer) {
      footer.replaceChildren();
      const leftGroup = document.createElement('div');
      leftGroup.className = 'inspector-footer-group';
      const rightGroup = document.createElement('div');
      rightGroup.className = 'inspector-footer-group';

      if (prop.status === 'pending' || prop.status === 'progressing') {
        const approveBtn = document.createElement('button');
        approveBtn.type = 'button';
        approveBtn.className = 'primary';
        let needsDeliveryCheck = false;
        const syncApproveLabel = () => {
          const chosen = targetSelect?.value || preferredConnectorForProposal(prop, latestState?.connectors);
          const ok = !!latestState?.connectors?.connectors?.[chosen]?.authorized;
          approveBtn.textContent = !ok ? `去授权 ${CONNECTOR_NAMES[chosen]}` : needsDeliveryCheck ? '核对外部记录后重试' : `✓ 批准写入 ${CONNECTOR_NAMES[chosen]}`;
        };
        syncApproveLabel();
        if (targetSelect) targetSelect.onchange = syncApproveLabel;

        approveBtn.onclick = async () => {
          const chosen = targetSelect?.value || preferredConnectorForProposal(prop, latestState?.connectors);
          if (!latestState?.connectors?.connectors?.[chosen]?.authorized) {
            window.openIntegrationsSettings?.();
            return;
          }
          approveBtn.disabled = true;
          try {
            const ms = timeInput && !timeWrap?.hidden && timeInput.value ? Date.parse(timeInput.value) : NaN;
            const overrides = {
              connector: chosen,
              title: titleInput?.value?.trim() || prop.title,
              ...(needsDeliveryCheck ? { resetUncertainDelivery: true } : {}),
              ...(Number.isFinite(ms) ? (chosen === 'calendar' ? { startIso: new Date(ms).toISOString(), endIso: new Date(ms + 3600_000).toISOString() } : { dueIso: new Date(ms).toISOString() }) : {}),
            };
            const res = await window.bridge?.assistantApprove?.(prop.id, overrides);
            if (!res?.ok) {
              if (res?.cancelled) return;
              if (res?.needsDeliveryCheck) { needsDeliveryCheck = true; syncApproveLabel(); }
              if (typeof notifyApp === 'function') notifyApp(res?.error || '写入失败。', 'error');
              return;
            }
            if (typeof notifyApp === 'function') notifyApp(`已写入 ${CONNECTOR_NAMES[chosen]}。`);
            await loadAssistantState();
          } finally {
            approveBtn.disabled = false;
          }
        };
        leftGroup.append(approveBtn);
      } else if (prop.status === 'approved' || prop.status === 'auto_executed') {
        const undoBtn = document.createElement('button');
        undoBtn.type = 'button';
        undoBtn.className = 'quiet';
        undoBtn.textContent = `↩ 从${CONNECTOR_NAMES[prop.externalRef?.connector] || '外部应用'}撤回`;
        undoBtn.onclick = async () => {
          undoBtn.disabled = true;
          await window.bridge?.assistantUndo?.(prop.id);
          await loadAssistantState();
        };
        leftGroup.append(undoBtn);
      }

      const awaitingCompletionSync = prop.status === 'auto_resolved' && prop.externalRef && prop.payload?.completionSyncPending;
      if ((prop.status !== 'auto_resolved' && prop.status !== 'dismissed') || awaitingCompletionSync) {
        const doneBtn = document.createElement('button');
        doneBtn.type = 'button';
        doneBtn.className = 'quiet';
        doneBtn.textContent = awaitingCompletionSync ? '重试外部完成同步' : '标记完成';
        doneBtn.onclick = async () => {
          doneBtn.disabled = true;
          try {
            const result = await window.bridge?.assistantResolve?.(prop.id);
            if (!result?.ok || result.proposal?.payload?.completionSyncPending) {
              const message = result?.error || '待办已完成，但外部应用尚未同步。请检查授权或原条目后重试。';
              if (typeof notifyApp === 'function') notifyApp(message);
            }
            await loadAssistantState();
          } finally { doneBtn.disabled = false; }
        };
        leftGroup.append(doneBtn);
      }

      if (prop.status !== 'dismissed') {
        const ignoreBtn = document.createElement('button');
        ignoreBtn.type = 'button';
        ignoreBtn.className = 'quiet';
        ignoreBtn.textContent = '忽略';
        ignoreBtn.onclick = async () => {
          await window.bridge?.assistantDismiss?.(prop.id, { blacklistChat: false });
          await loadAssistantState();
        };
        rightGroup.append(ignoreBtn);
      }

      const blockBtn = document.createElement('button');
      blockBtn.type = 'button';
      blockBtn.className = 'quiet';
      blockBtn.textContent = '拉黑该群';
      blockBtn.title = '将该事件涉及的会话加入黑名单，以后不再分析';
      blockBtn.onclick = async () => {
        const res = await window.bridge?.assistantDismiss?.(prop.id, { blacklistChat: true });
        if (res?.connectors) window.refreshIntegrationsSettings?.();
        if (typeof notifyApp === 'function') notifyApp('已将相关会话加入黑名单并清理同类待办。');
        await loadAssistantState();
      };

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger quiet';
      delBtn.textContent = '删除';
      delBtn.onclick = async () => {
        await window.bridge?.assistantDelete?.(prop.id);
        await loadAssistantState();
      };
      rightGroup.append(blockBtn, delBtn);

      footer.append(leftGroup, rightGroup);
    }
  }

  window.syncAssistantConnectorSummary = function syncAssistantConnectorSummary(connState) {
    const bar = byId('assistantConnectorBar');
    if (!bar || !connState) return;
    const enabled = Object.entries(connState.connectors || {})
      .filter(([, v]) => v.enabled && v.authorized)
      .map(([k]) => CONNECTOR_NAMES[k]);
    const blCount = (connState.blacklist || []).length;
    bar.textContent = `已排除 ${blCount} 个黑名单会话 · ${enabled.length ? `已接入：${enabled.join('、')}` : '暂未授权外部应用，可在右上角设置接入日历/提醒事项'}`;
  };

  let latestTraceState = null;
  let shadowTickTimer = null;
  const expandedTraceIds = new Set();
  function renderStageMessages(stage) {
    const list = document.createElement('div');
    list.className = 'shadow-sublist';
    const labels = { blocked: '拦截', deferred: '待处理', error: '失败', filtered: '过滤', hit: '命中', merged: '已追加', created: '已建卡', synced: '已联动', recovered: '补读', retry: '待重试', context: '待补证' };
    for (const item of stage.messages) {
      const row = document.createElement('div');
      const negative = ['filtered', 'blocked', 'error'].includes(item.outcome);
      row.className = `shadow-subitem${negative ? ' is-dropped' : ''}`;
      const source = [item.provider === 'wechat' ? '微信' : 'WhatsApp', item.chatName, item.sender].filter(Boolean).join(' · ');
      row.textContent = `${labels[item.outcome] || item.outcome} [${source}]${item.text ? `「${item.text}」` : ''} → ${item.reason}`;
      list.append(row);
    }
    if (stage.omittedMessages) {
      const more = document.createElement('span');
      more.className = 'hint';
      more.textContent = `另有 ${stage.omittedMessages} 条同阶段记录未展开`;
      list.append(more);
    }
    return list;
  }

  function triggerLabel(trigger) {
    return {
      'live:wechat': '微信实时变更',
      'live:whatsapp': 'WhatsApp 实时变更',
      'live:both': '微信 · WhatsApp 实时变更',
      startup: '启动首扫',
      interval: '定时扫描',
      manual: '手动诊断',
      bootstrap: '首次扫描',
      continuation: '继续扫描',
      conversation_backfill: '指定会话补扫',
      prompt_update: '规则更新触发',
    }[trigger] || trigger || '后台任务';
  }

  function traceStatusLabel(status) {
    return {
      running: '执行中',
      ok: '已完成',
      skipped: '已跳过',
      degraded: '降级完成',
      error: '失败',
    }[status] || '已完成';
  }

  function ensureShadowTicker() {
    const active = !!(latestTraceState?.runningTrace || latestTraceState?.pendingTrigger);
    if (!active) {
      if (shadowTickTimer) {
        clearInterval(shadowTickTimer);
        shadowTickTimer = null;
      }
      return;
    }
    if (!shadowTickTimer) {
      shadowTickTimer = setInterval(() => {
        if (!latestTraceState?.runningTrace && !latestTraceState?.pendingTrigger) {
          clearInterval(shadowTickTimer);
          shadowTickTimer = null;
          return;
        }
        renderShadowStatusBadge(latestTraceState);
        const drawer = byId('assistantShadowDrawer');
        if (drawer && !drawer.hidden) {
          for (const el of drawer.querySelectorAll('[data-live-start]')) {
            const start = Number(el.dataset.liveStart || 0);
            if (start) el.textContent = `用时 ${((Date.now() - start) / 1000).toFixed(1)}s`;
          }
          for (const el of drawer.querySelectorAll('[data-live-countdown]')) {
            const fire = Number(el.dataset.liveCountdown || 0);
            if (fire) el.textContent = `预计 ${Math.max(0, Math.round((fire - Date.now()) / 1000))}s 后执行`;
          }
        }
      }, 250);
    }
  }

  function renderShadowStatusBadge(traceState) {
    const badge = byId('assistantLiveBadge');
    const txt = byId('assistantLiveBadgeText');
    if (!badge || !txt || !traceState) return;
    const drawer = byId('assistantShadowDrawer');
    const arrow = drawer && !drawer.hidden ? '▴' : '▾';
    badge.classList.remove('is-paused', 'is-running', 'is-error', 'is-pending');

    if (traceState.runningTrace) {
      const rt = traceState.runningTrace;
      const pct = Number(rt.progressPct || 15);
      const elapsed = ((Date.now() - Number(rt.startedAt || Date.now())) / 1000).toFixed(1);
      const cur = rt.stages?.find((s) => s.state === 'running');
      badge.classList.add('is-running');
      txt.textContent = `执行中 ${pct}% · ${cur?.name || '分析'} (${elapsed}s) · 影子 ${arrow}`;
    } else if (traceState.pendingTrigger) {
      badge.classList.add('is-pending');
      const sec = Math.max(1, Math.round((traceState.pendingTrigger.fireAt - Date.now()) / 1000));
      txt.textContent = traceState.pendingTrigger.waiting ? `等待本轮结束 · 影子 ${arrow}` : `待执行 (${sec}s 后启动) · 影子 ${arrow}`;
    } else if (traceState.lastError) {
      badge.classList.add('is-error');
      txt.textContent = `⚠ 上轮异常/降级 · 影子 ${arrow}`;
    } else if (!traceState.autopilot) {
      badge.classList.add('is-paused');
      txt.textContent = `监控已暂停 · 影子 ${arrow}`;
    } else if (traceState.lastCycleAt) {
      const t = new Date(traceState.lastCycleAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      txt.textContent = `监控中 · 最近 ${t} · 影子 ${arrow}`;
    } else {
      txt.textContent = `后台监控中 · 运行影子 ${arrow}`;
    }
    ensureShadowTicker();
  }

  function setShadowDrawerOpen(open) {
    const drawer = byId('assistantShadowDrawer');
    if (drawer) drawer.hidden = !open;
    byId('assistantLiveBadge')?.setAttribute('aria-expanded', String(open));
  }

  function renderShadowDrawer() {
    const traceState = latestTraceState;
    renderShadowStatusBadge(traceState);
    const drawer = byId('assistantShadowDrawer');
    const hbRow = byId('shadowHeartbeatRow');
    const listEl = byId('assistantTraceList');
    if (!drawer || drawer.hidden || !traceState) return;

    if (hbRow) {
      const wx = traceState.heartbeats?.wechat || {};
      const wa = traceState.heartbeats?.whatsapp || {};
      const fmtT = (ms) => ms ? new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '无';
      const wmText = traceState.watermarkTs ? new Date(traceState.watermarkTs * 1000).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '无';
      const idleTxt = traceState.lastSkipNote ? ` ｜ ${traceState.lastSkipNote}` : '';
      hbRow.textContent = `微信[${wx.connected ? '在线' : '离线'} · 事件:${fmtT(wx.lastEventAt)}] ｜ WhatsApp[${wa.connected ? '在线' : '离线'} · 事件:${fmtT(wa.lastEventAt)}] ｜ 水位:${wmText}${idleTxt}`;
    }

    if (!listEl) return;
    const frag = document.createDocumentFragment();

    if (traceState.pendingTrigger) {
      const pRow = document.createElement('div');
      pRow.className = 'shadow-task-row is-pending';
      const top = document.createElement('div');
      top.className = 'shadow-task-summary-line';
      const stBadge = document.createElement('span');
      stBadge.className = 'shadow-trace-status is-pending';
      stBadge.textContent = '排队中';
      const title = document.createElement('strong');
      title.textContent = `${triggerLabel(traceState.pendingTrigger.trigger)}${traceState.pendingTrigger.chatName ? ` · ${traceState.pendingTrigger.chatName}` : ''}`;
      const cd = document.createElement('span');
      cd.className = 'shadow-task-elapsed';
      if (!traceState.pendingTrigger.waiting) cd.dataset.liveCountdown = String(traceState.pendingTrigger.fireAt || 0);
      const queued = traceState.pendingTrigger.queuedCount;
      cd.textContent = traceState.pendingTrigger.waiting ? `等待本轮结束${queued ? ` · ${queued} 个会话` : ''}`
        : `预计 ${Math.max(0, Math.round((traceState.pendingTrigger.fireAt - Date.now()) / 1000))}s 后执行`;
      top.append(stBadge, title, cd);
      pRow.append(top);
      frag.append(pRow);
    }

    const runs = [
      ...(traceState.runningTrace ? [traceState.runningTrace] : []),
      ...(traceState.traces || []),
    ]
      .filter((run) => run.status !== 'skipped')
      .sort((a, b) => Number(b?.startedAt || 0) - Number(a?.startedAt || 0))
      .slice(0, 12);

    if (!runs.length && !traceState.pendingTrigger) {
      const emp = document.createElement('p');
      emp.className = 'hint';
      emp.textContent = '暂无入选处理中的任务，收到新有效消息后将实时显示进度；也可点击右上角「立即触发诊断扫描」测试。';
      frag.append(emp);
    }

    for (const run of runs) {
      if (run.trigger === 'manual' && run.status === 'running') expandedTraceIds.add(run.id);
      const isActive = run.status === 'running' || run.status === 'error' || run.status === 'degraded';
      const isExpanded = isActive || expandedTraceIds.has(run.id);

      const rowCard = document.createElement('div');
      rowCard.className = `shadow-task-row is-${run.status || 'ok'}${isExpanded ? ' is-open' : ''}`;

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'quiet shadow-task-summary-line';
      toggleBtn.setAttribute('aria-expanded', String(isExpanded));
      toggleBtn.onclick = () => {
        if (expandedTraceIds.has(run.id)) expandedTraceIds.delete(run.id);
        else expandedTraceIds.add(run.id);
        renderShadowDrawer();
      };

      const statusBadge = document.createElement('span');
      statusBadge.className = `shadow-trace-status is-${run.status || 'ok'}`;
      statusBadge.textContent = traceStatusLabel(run.status);

      const startStr = new Date(run.startedAt || Date.now()).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
      const title = document.createElement('strong');
      title.textContent = `${startStr} · ${triggerLabel(run.trigger)}`;

      const curStage = run.stages?.find((s) => s.state === 'running') || run.stages?.[Math.min(5, Number(run.currentStepIndex || 0))] || null;
      const stepHint = document.createElement('span');
      stepHint.className = 'shadow-task-brief';
      stepHint.textContent = run.status === 'running'
        ? `${curStage?.key || 'S1'} ${curStage?.name || ''} · ${run.summaryText || ''}`
        : (run.summaryText || '');

      const pct = Number(run.progressPct ?? (run.status === 'running' ? 20 : 100));
      const meterWrap = document.createElement('span');
      meterWrap.className = 'shadow-task-meter';
      const barTrack = document.createElement('span');
      barTrack.className = 'shadow-meter-track';
      const barFill = document.createElement('span');
      barFill.className = 'shadow-meter-fill';
      barFill.style.width = `${Math.max(5, Math.min(100, pct))}%`;
      barTrack.append(barFill);
      const pctText = document.createElement('span');
      pctText.className = 'shadow-meter-pct';
      pctText.textContent = `${pct}%`;
      meterWrap.append(barTrack, pctText);

      const elapsedEl = document.createElement('span');
      elapsedEl.className = 'shadow-task-elapsed';
      if (run.status === 'running') {
        elapsedEl.dataset.liveStart = String(run.startedAt || Date.now());
        elapsedEl.textContent = `用时 ${((Date.now() - Number(run.startedAt || Date.now())) / 1000).toFixed(1)}s`;
      } else {
        const dur = run.finishedAt && run.startedAt ? ((run.finishedAt - run.startedAt) / 1000).toFixed(1) : '0.0';
        elapsedEl.textContent = `用时 ${dur}s`;
      }

      const chev = document.createElement('span');
      chev.className = 'shadow-task-chev';
      chev.textContent = isExpanded ? '▴' : '▾';

      toggleBtn.append(statusBadge, title, stepHint, meterWrap, elapsedEl, chev);
      if (run.status !== 'running' && run.resultIds?.length) {
        const header = document.createElement('div');
        header.className = 'shadow-task-result-header';
        const resultsButton = document.createElement('button');
        resultsButton.type = 'button';
        resultsButton.className = 'quiet shadow-task-result-button';
        resultsButton.textContent = `查看本轮结果（${run.resultIds.length}）`;
        resultsButton.onclick = async () => {
          resultIds = run.resultIds;
          chooseResultTab = true;
          proposalOffset = 0;
          const proposalsList = byId('assistantProposalsList');
          if (proposalsList) proposalsList.scrollTop = 0;
          selectedProposalId = '';
          resetSecondaryFilters();
          selectProposalTab('pending');
          setShadowDrawerOpen(false);
          renderShadowStatusBadge(latestTraceState);
          byId('proposalsTitle')?.focus();
          await loadAssistantState({ open: true });
        };
        header.append(toggleBtn, resultsButton);
        rowCard.append(header);
      } else rowCard.append(toggleBtn);

      if (run.counts) {
        const countsLine = document.createElement('p');
        countsLine.className = 'shadow-task-counts';
        const { read, submitted, inserted, updated } = run.counts;
        countsLine.textContent = `已读入 ${read} 条 · 送 AI ${submitted} 条 · 新建 ${inserted} 项 · 更新 ${updated} 项`;
        countsLine.title = '已读入含上下文和续读缓存；送 AI 只计参与单会话初审的新增消息，同一条重试或复核不重复计数。';
        rowCard.append(countsLine);
      }

      if (isExpanded) {
        const body = document.createElement('div');
        body.className = 'shadow-task-detail';

        // Compact 6-stage horizontal stepper
        const stepper = document.createElement('div');
        stepper.className = 'shadow-stepper';
        for (const st of run.stages || []) {
          const pill = document.createElement('span');
          pill.className = `shadow-step-pill is-${st.state || 'pending'}`;
          pill.textContent = `${st.key} ${st.name}`;
          pill.title = st.detail || '';
          stepper.append(pill);
        }
        body.append(stepper);

        const stageLines = document.createElement('div');
        stageLines.className = 'shadow-stages';
        for (const st of run.stages || []) {
          if (st.state === 'pending') continue;
          const sRow = document.createElement('div');
          sRow.className = `shadow-stage is-${st.state || 'pending'}`;
          const kBadge = document.createElement('span');
          kBadge.className = 'shadow-stage-key';
          kBadge.textContent = `${st.key} ${st.name}`;
          const sBody = document.createElement('div');
          sBody.className = 'shadow-stage-body';
          const det = document.createElement('p');
          det.textContent = st.detail || '';
          sBody.append(det);

          if (Array.isArray(st.messages) && st.messages.length) sBody.append(renderStageMessages(st));

          if (!st.messages && Array.isArray(st.hits) && st.hits.length) {
            const hl = document.createElement('div');
            hl.className = 'shadow-sublist';
            for (const hit of st.hits) {
              const l = document.createElement('div');
              l.className = 'shadow-subitem';
              l.textContent = `[${hit.provider === 'wechat' ? '微信' : 'WA'} · ${hit.chatName}] ${hit.tag} · ${hit.sender}：${hit.text}`;
              hl.append(l);
            }
            sBody.append(hl);
          }

          if (!st.messages && Array.isArray(st.dropped) && st.dropped.length) {
            const dl = document.createElement('div');
            dl.className = 'shadow-sublist';
            for (const dr of st.dropped) {
              const l = document.createElement('div');
              l.className = 'shadow-subitem is-dropped';
              l.textContent = `已丢弃 [${dr.chatName || ''} · ${dr.sender || ''}] “${dr.snippet || ''}” → ${dr.reason || ''}`;
              dl.append(l);
            }
            sBody.append(dl);
          }

          sRow.append(kBadge, sBody);
          stageLines.append(sRow);
        }
        body.append(stageLines);
        rowCard.append(body);
      }

      frag.append(rowCard);
    }

    listEl.replaceChildren(frag);
  }

  async function loadAssistantState({ open = false, offset = proposalOffset } = {}) {
    if (!window.bridge?.assistantState) return null;
    const request = ++stateRequest;
    const st = await window.bridge.assistantState({ offset, filters: workspaceFilters() }).catch(() => null);
    if (request !== stateRequest) return null;
    const note = byId('assistantProposalLoadNote');
    if (note) {
      note.hidden = !!st?.ok;
      note.textContent = st?.ok ? '' : '事项列表刷新失败，已保留上次结果。切回工作台重试。';
    }
    if (!st?.ok) return null;
    if (chooseResultTab) {
      chooseResultTab = false;
      const first = !st.proposals?.length && ['pending', 'progressing', 'done'].find((tab) => st.filteredCounts?.[tab]);
      if (first && first !== activeTab) {
        selectProposalTab(first);
        return loadAssistantState({ open, offset: 0 });
      }
    }
    latestState = st;
    const resultsFilter = byId('assistantRunResultFilter');
    if (resultsFilter) resultsFilter.hidden = !resultIds;
    const { offset: start = 0, limit = 150, total = 0 } = st.proposalPage || {};
    const resetScroll = start !== proposalOffset;
    proposalOffset = start;
    const pagination = byId('assistantProposalPagination');
    if (pagination) {
      pagination.hidden = total <= limit;
      byId('assistantProposalPageInfo').textContent = `${Math.floor(start / limit) + 1} / ${Math.max(1, Math.ceil(total / limit))} 页 · ${total} 项`;
      byId('assistantProposalsPrevious').disabled = start === 0;
      byId('assistantProposalsNext').disabled = start + limit >= total;
    }
    for (const prop of st.proposals || []) {
      const receipt = seenThrough.get(prop.id);
      if (receipt && !prop.isNew && prop.seenUpdateCount >= receipt.count) seenThrough.delete(prop.id);
    }
    renderAssistantNavCount();
    if (st.traceState) latestTraceState = st.traceState;
    window.syncAssistantConnectorSummary?.(st.connectors);
    if (open || byId('page-assistant')?.classList.contains('active')) {
      renderTriageList({ preserveScroll: !resetScroll });
      renderShadowDrawer();
    }
    return st;
  }

  function bindHandlers() {
    if (initialized) return;
    initialized = true;
    for (const [id, direction] of [['assistantProposalsPrevious', -1], ['assistantProposalsNext', 1]]) {
      const button = byId(id);
      if (button) button.onclick = () => void loadAssistantState({ open: true, offset: proposalOffset + direction * (latestState?.proposalPage?.limit || 150) });
    }
    const page = byId('page-assistant');
    if (!page) return;
    const exitResults = byId('assistantExitRunResults');
    if (exitResults) exitResults.onclick = () => { resultIds = null; chooseResultTab = false; refreshProposalFilters(); };
    const listEl = byId('assistantProposalsList');
    if (listEl && typeof ResizeObserver === 'function') {
      new ResizeObserver(([entry]) => {
        const maxIndex = Math.max(0, Math.floor(entry.contentRect.height / 3 / 30) - 1);
        listEl.style.setProperty('--triage-stack-max', String(maxIndex));
      }).observe(listEl);
    }

    for (const btn of page.querySelectorAll('[data-proposal-tab]')) {
      btn.onclick = () => {
        chooseResultTab = false;
        selectProposalTab(btn.dataset.proposalTab || 'pending');
        refreshProposalFilters();
      };
    }

    for (const btn of page.querySelectorAll('[data-date-filter]')) {
      btn.onclick = () => {
        dateFilter = btn.dataset.dateFilter || 'all';
        customDate = '';
        if (byId('assistantDatePicker')) byId('assistantDatePicker').value = '';
        for (const b of page.querySelectorAll('[data-date-filter]')) {
          b.setAttribute('aria-pressed', String(b === btn));
        }
        refreshProposalFilters();
      };
    }

    const datePicker = byId('assistantDatePicker');
    if (datePicker) {
      datePicker.onchange = () => {
        customDate = datePicker.value || '';
        dateFilter = customDate ? 'custom' : 'all';
        for (const b of page.querySelectorAll('[data-date-filter]')) {
          b.setAttribute('aria-pressed', String(!customDate && b.dataset.dateFilter === 'all'));
        }
        refreshProposalFilters();
      };
    }

    const searchInput = byId('assistantSearchInput');
    if (searchInput) {
      searchInput.oninput = () => {
        searchQuery = searchInput.value || '';
        refreshProposalFilters(180);
      };
    }

    const sourceSel = byId('assistantSourceFilter');
    if (sourceSel) {
      sourceSel.onchange = () => {
        sourceFilter = sourceSel.value || 'all';
        refreshProposalFilters();
      };
    }

    const kindSel = byId('assistantKindFilter');
    if (kindSel) {
      kindSel.onchange = () => {
        kindFilter = kindSel.value || 'all';
        refreshProposalFilters();
      };
    }

    if (byId('btnOpenIntegrations')) byId('btnOpenIntegrations').onclick = () => window.openIntegrationsSettings?.();
    if (byId('btnOpenAgentSync')) byId('btnOpenAgentSync').onclick = () => { if (typeof switchPage === 'function') switchPage('api', { accessTab: 'reader' }); };

    const toggleShadowDrawer = async (forceOpen = null) => {
      const drawer = byId('assistantShadowDrawer');
      if (!drawer) return;
      const open = forceOpen === null ? drawer.hidden : !!forceOpen;
      setShadowDrawerOpen(open);
      if (open && window.bridge?.assistantTrace) {
        const ts = await window.bridge.assistantTrace().catch(() => null);
        if (ts?.ok) latestTraceState = ts;
      }
      renderShadowDrawer();
    };

    if (byId('assistantLiveBadge')) {
      byId('assistantLiveBadge').onclick = () => void toggleShadowDrawer();
    }
    if (byId('btnShadowClose')) {
      byId('btnShadowClose').onclick = () => void toggleShadowDrawer(false);
    }
    if (byId('btnShadowRunNow')) {
      byId('btnShadowRunNow').onclick = async () => {
        const btn = byId('btnShadowRunNow');
        if (!btn) return;
        btn.disabled = true;
        btn.textContent = '诊断扫描中…';
        try {
          await toggleShadowDrawer(true);
          const res = await window.bridge?.assistantRun?.({ days: 3, force: true, trigger: 'manual' });
          if (res?.trace?.trigger === 'manual') expandedTraceIds.add(res.trace.id);
          if (res?.traceState) latestTraceState = res.traceState;
          if (!res?.ok && typeof notifyApp === 'function') {
            notifyApp(res?.error || '扫描失败，请查看影子详情。', 'error');
          }
          await loadAssistantState();
        } finally {
          btn.disabled = false;
          btn.textContent = '立即触发诊断扫描';
        }
      };
    }

    const backfillForm = byId('assistantBackfillForm');
    const backfillToggle = byId('btnShadowBackfill');
    if (backfillToggle && backfillForm) {
      const select = byId('assistantBackfillChat');
      const fromInput = byId('assistantBackfillFrom');
      const untilInput = byId('assistantBackfillUntil');
      const submit = byId('assistantBackfillSubmit');
      const note = byId('assistantBackfillNote');
      let available = [];
      const localValue = (time) => new Date(time - new Date(time).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
      backfillToggle.onclick = async () => {
        backfillForm.hidden = !backfillForm.hidden;
        backfillToggle.setAttribute('aria-expanded', String(!backfillForm.hidden));
        if (backfillForm.hidden) return;
        if (!fromInput.value) fromInput.value = localValue(Date.now() - 86_400_000);
        if (!untilInput.value) untilInput.value = localValue(Date.now());
        if (available.length) return;
        submit.disabled = true;
        note.textContent = '正在读取会话列表…';
        const result = await window.bridge?.connectorsBlacklistCandidates?.().catch(() => null);
        available = Array.isArray(result?.chats) ? result.chats : [];
        const options = available.map((item, index) => new Option(`${item.provider === 'wechat' ? '微信' : 'WhatsApp'} · ${item.chatName}`, String(index)));
        select.replaceChildren(new Option('请选择会话', ''), ...options);
        submit.disabled = !options.length;
        note.textContent = options.length ? '单次最多 7 天，仅更新工作台，不改增量水位。' : '没有可补扫的会话，请先连接数据源。';
      };
      backfillForm.onsubmit = async (event) => {
        event.preventDefault();
        const selected = select.value === '' ? null : available[Number(select.value)];
        if (!selected || submit.disabled) return;
        const from = Math.floor(Date.parse(fromInput.value) / 1000), until = Math.floor(Date.parse(untilInput.value) / 1000);
        if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until || until - from > 7 * 86400 || until * 1000 > Date.now()) {
          note.textContent = '请选择有效的历史时间范围，单次不超过 7 天。';
          return;
        }
        submit.disabled = true;
        note.textContent = '正在补扫指定会话…';
        try {
          const result = await window.bridge?.assistantRun?.({ backfill: { provider: selected.provider, chatId: selected.chatId, from, until } }).catch(() => null);
          note.textContent = result?.ok ? (result.trace?.summaryText || '补扫完成。') : (result?.error || '补扫未完成，请重试。');
          await loadAssistantState();
        } finally { submit.disabled = false; }
      };
    }

    const scheduleAssistantReload = () => {
      if (typeof setTimeout !== 'function') {
        void loadAssistantState();
        return;
      }
      if (reloadTimer) return;
      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        void loadAssistantState();
      }, 120);
      reloadTimer.unref?.();
    };

    window.bridge?.onAssistantUpdated?.((ev) => {
      if (ev?.type === 'trace-progress') {
        latestTraceState = { ...(latestTraceState || {}), runningTrace: ev.runningTrace ?? null, pendingTrigger: ev.pendingTrigger ?? null };
        if (byId('page-assistant')?.classList?.contains('active')) renderShadowDrawer();
        return;
      }
      if (ev?.traceState) {
        latestTraceState = ev.traceState;
        if (byId('page-assistant')?.classList?.contains('active')) renderShadowDrawer();
      }
      if (ev?.type !== 'trace-updated') {
        scheduleAssistantReload();
      }
    });
  }

  window.openAiAssistantDialog = function openAiAssistantDialog() {
    if (typeof switchPage === 'function') switchPage('assistant');
    else window.refreshAssistantPage();
  };

  window.refreshAssistantPage = function refreshAssistantPage() {
    bindHandlers();
    void loadAssistantState({ open: true });
  };

  window.initAssistantWorkspace = function initAssistantWorkspace() {
    bindHandlers();
    void loadAssistantState();
  };

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
      const active = document.activeElement?.tagName;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(active)) return;
      e.preventDefault();
      window.openAiAssistantDialog();
    }
  });
})();
