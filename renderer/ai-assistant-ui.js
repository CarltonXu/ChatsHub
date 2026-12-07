(function () {
  'use strict';

  const byId = (id) => typeof document !== 'undefined' ? document.getElementById(id) : null;
  let activeTab = 'pending';
  let selectedProposalId = '';
  let updating = false;
  let initialized = false;
  let latestState = null;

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

  function filteredProposals() {
    const all = latestState?.proposals || [];
    return all.filter((p) => {
      if (activeTab === 'pending') return p.status === 'pending';
      if (activeTab === 'progressing') return p.status === 'progressing' || p.status === 'approved' || p.status === 'auto_executed';
      return p.status === 'auto_resolved' || p.status === 'dismissed';
    });
  }

  function renderTriageList() {
    const listEl = byId('assistantProposalsList');
    const summaryEl = byId('proposalsSummary');
    if (!listEl) return;

    const c = latestState?.counts || { pending: 0, progressing: 0, done: 0, openLoops: 0, conflicts: 0 };
    if (summaryEl) {
      summaryEl.textContent = `待确认 ${c.pending} · 跟进/同步 ${c.progressing} · 已完结/忽略 ${c.done}`;
    }

    const page = byId('page-assistant');
    if (page) {
      const labels = {
        pending: `待确认 (${c.pending})`,
        progressing: `跟进中 (${c.progressing})`,
        done: `已完结 (${c.done})`,
      };
      for (const btn of page.querySelectorAll('[data-proposal-tab]')) {
        const key = btn.dataset.proposalTab;
        if (labels[key]) btn.textContent = labels[key];
      }
    }

    const rows = filteredProposals();
    if (!rows.some((r) => r.id === selectedProposalId)) {
      selectedProposalId = rows[0]?.id || '';
    }

    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'proposal-empty';
      const title = document.createElement('strong');
      title.textContent = activeTab === 'pending' ? '当前没有待拍板的事件或待办' : '此分类下暂无记录';
      const desc = document.createElement('p');
      desc.className = 'hint';
      desc.textContent = '后台会持续监听微信与 WhatsApp 新消息，只保留经 AI 研判确有价值的事件并持续更新进度。';
      empty.append(title, desc);
      listEl.replaceChildren(empty);
      renderInspector();
      return;
    }

    const frag = document.createDocumentFragment();
    for (const prop of rows) {
      const meta = KIND_META[prop.kind] || { label: prop.kind, tone: '' };
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `quiet triage-card status-${prop.status}${prop.id === selectedProposalId ? ' is-selected' : ''}`;
      btn.onclick = () => {
        selectedProposalId = prop.id;
        renderTriageList();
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
      const lastTs = prop.evidence?.at(-1)?.timestamp || Math.floor((prop.updatedAt || Date.now()) / 1000);
      timeTag.textContent = formatShortTime(lastTs);
      top.append(timeTag);

      const title = document.createElement('strong');
      title.className = 'triage-card-title';
      title.textContent = prop.title;

      const sub = document.createElement('p');
      sub.className = 'triage-card-sub';
      sub.textContent = prop.payload?.resolutionNote || prop.summary || prop.payload?.analysisReason || '';

      btn.append(top, title, sub);
      frag.append(btn);
    }
    listEl.replaceChildren(frag);
    renderInspector();
  }

  function renderInspector() {
    const emptyState = byId('assistantEmptyInspector');
    const matterPane = byId('assistantMatterInspector');
    const rows = filteredProposals();
    const prop = rows.find((p) => p.id === selectedProposalId) || null;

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

    if (titleInput) titleInput.value = prop.payload?.title || prop.title || '';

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
      if (reason) reasonText.textContent = `认定依据：${reason}`;
    }
    if (summaryText) summaryText.textContent = prop.summary || '';

    const timeline = [...(prop.evidence || [])].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    if (timelineCount) timelineCount.textContent = `共 ${timeline.length} 条关联消息`;
    if (timelineEl) {
      const frag = document.createDocumentFragment();
      for (const ev of timeline) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = `quiet timeline-node is-${ev.provider === 'wechat' ? 'wx' : 'wa'}`;
        const metaLine = document.createElement('div');
        metaLine.className = 'timeline-node-meta';
        const srcBadge = document.createElement('span');
        srcBadge.className = `platform-pill is-${ev.provider === 'wechat' ? 'wx' : 'wa'}`;
        srcBadge.textContent = ev.provider === 'wechat' ? '微信' : 'WA';
        const chatLabel = document.createElement('strong');
        chatLabel.textContent = `${ev.chatName || ''} · ${ev.sender || ''}`;
        const tsEl = document.createElement('time');
        tsEl.textContent = formatShortTime(ev.timestamp);
        metaLine.append(srcBadge, chatLabel, tsEl);

        const bodyEl = document.createElement('p');
        bodyEl.textContent = ev.text || '';
        row.append(metaLine, bodyEl);
        row.onclick = () => void navigateToCitation(ev);
        frag.append(row);
      }
      timelineEl.replaceChildren(frag);
    }

    if (updateBtn) {
      updateBtn.disabled = updating;
      updateBtn.onclick = async () => {
        if (updating) return;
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
          if (typeof notifyApp === 'function') notifyApp('已根据最新信息与跨源上下文更新事件。');
          await loadAssistantState();
        } finally {
          updating = false;
          updateBtn.disabled = false;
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
        const syncApproveLabel = () => {
          const chosen = targetSelect?.value || preferredConnectorForProposal(prop, latestState?.connectors);
          const ok = !!latestState?.connectors?.connectors?.[chosen]?.authorized;
          approveBtn.textContent = ok ? `✓ 批准写入 ${CONNECTOR_NAMES[chosen]}` : `去授权 ${CONNECTOR_NAMES[chosen]}`;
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
              ...(Number.isFinite(ms) ? (chosen === 'calendar' ? { startIso: new Date(ms).toISOString(), endIso: new Date(ms + 3600_000).toISOString() } : { dueIso: new Date(ms).toISOString() }) : {}),
            };
            const res = await window.bridge?.assistantApprove?.(prop.id, overrides);
            if (!res?.ok) {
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

      if (prop.status !== 'auto_resolved' && prop.status !== 'dismissed') {
        const doneBtn = document.createElement('button');
        doneBtn.type = 'button';
        doneBtn.className = 'quiet';
        doneBtn.textContent = '标记完成';
        doneBtn.onclick = async () => {
          await window.bridge?.assistantResolve?.(prop.id);
          await loadAssistantState();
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
    const liveBadge = byId('assistantLiveBadge');
    if (liveBadge) {
      liveBadge.innerHTML = connState?.autopilot
        ? '<span class="live-pulse" aria-hidden="true"></span>后台实时监控中'
        : '后台监控已暂停';
      liveBadge.classList.toggle('is-paused', !connState?.autopilot);
    }
    if (!bar || !connState) return;
    const enabled = Object.entries(connState.connectors || {})
      .filter(([, v]) => v.enabled && v.authorized)
      .map(([k]) => CONNECTOR_NAMES[k]);
    const blCount = (connState.blacklist || []).length;
    bar.textContent = `已排除 ${blCount} 个黑名单会话 · ${enabled.length ? `已接入：${enabled.join('、')}` : '暂未授权外部应用，可在右上角设置接入日历/提醒事项'}`;
  };

  async function loadAssistantState() {
    if (!window.bridge?.assistantState) return null;
    const st = await window.bridge.assistantState().catch(() => null);
    if (!st?.ok) return null;
    latestState = st;
    window.syncAssistantConnectorSummary?.(st.connectors);
    renderTriageList();
    return st;
  }

  function bindHandlers() {
    if (initialized) return;
    initialized = true;
    const page = byId('page-assistant');
    if (!page) return;

    for (const btn of page.querySelectorAll('[data-proposal-tab]')) {
      btn.onclick = () => {
        activeTab = btn.dataset.proposalTab || 'pending';
        for (const b of page.querySelectorAll('[data-proposal-tab]')) {
          b.setAttribute('aria-pressed', String(b === btn));
        }
        renderTriageList();
      };
    }

    if (byId('btnOpenIntegrations')) byId('btnOpenIntegrations').onclick = () => window.openIntegrationsSettings?.();
    if (byId('btnOpenAgentSync')) byId('btnOpenAgentSync').onclick = () => { if (typeof switchPage === 'function') switchPage('api'); };

    window.bridge?.onAssistantUpdated?.(() => {
      if (byId('page-assistant')?.classList?.contains('active')) void loadAssistantState();
    });
  }

  window.openAiAssistantDialog = function openAiAssistantDialog() {
    bindHandlers();
    if (typeof switchPage === 'function') switchPage('assistant');
    void loadAssistantState();
  };

  window.refreshAssistantPage = function refreshAssistantPage() {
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
