(function () {
  'use strict';

  const byId = (id) => typeof document !== 'undefined' ? document.getElementById(id) : null;
  let activeTab = 'pending';
  let selectedProposalId = '';
  let inspectorMode = 'matter'; // 'matter' | 'global_qa'
  let asking = false;
  let runningCycle = false;
  let refining = false;
  let initialized = false;
  let latestState = null;
  let selectedDayKey = '';

  const KIND_META = {
    open_loop: { label: '未闭环承诺', tone: 'is-open-loop', defaultConnector: 'reminders' },
    conflict_alert: { label: '跨群冲突预警', tone: 'is-conflict', defaultConnector: 'notes' },
    calendar_event: { label: '日程提案', tone: 'is-calendar', defaultConnector: 'calendar' },
    reminder_todo: { label: '待办提醒', tone: 'is-todo', defaultConnector: 'reminders' },
    reply_draft: { label: '代查历史 · 拟稿', tone: 'is-draft', defaultConnector: 'reminders' },
    meeting_briefing: { label: '会前简报', tone: 'is-meeting', defaultConnector: 'notes' },
    note_digest: { label: '资料归档', tone: 'is-note', defaultConnector: 'notes' },
  };

  const CONNECTOR_NAMES = {
    calendar: 'Apple 日历',
    reminders: 'Apple 提醒事项',
    notes: 'Apple 备忘录',
    markdown: 'Markdown 目录',
  };

  function statusLabel(status) {
    if (status === 'auto_executed') return '已自动直写';
    if (status === 'approved') return '已批准写入';
    if (status === 'auto_resolved') return '已自动闭环';
    if (status === 'undone') return '已撤回';
    return '需拍板';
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

  async function refreshModels(preferred) {
    const sel = byId('aiAskModel');
    if (!sel || !window.bridge?.summaryModels) return;
    const prevVal = preferred || sel.value;
    sel.replaceChildren(new Option('正在读取可用模型…', ''));
    try {
      const r = await window.bridge.summaryModels();
      const modelsLoaded = (r?.models || []).filter((m) => m.tested);
      sel.replaceChildren(new Option(modelsLoaded.length ? '请选择模型' : '尚未配置可用模型（规则引擎已就绪）', ''));
      for (const m of modelsLoaded) {
        sel.append(new Option(m.id === r.defaultId ? `默认：${m.name}` : m.name, m.id));
      }
      if (modelsLoaded.some((m) => m.id === prevVal)) sel.value = prevVal;
      else if (r?.defaultId && modelsLoaded.some((m) => m.id === r.defaultId)) sel.value = r.defaultId;
      else if (modelsLoaded[0]) sel.value = modelsLoaded[0].id;
    } catch {
      sel.replaceChildren(new Option('读取模型配置失败', ''));
    }
    syncSubmitState();
  }

  function syncSubmitState() {
    const submit = byId('aiAskSubmit');
    const q = byId('aiAskQuestion');
    const modelSel = byId('aiAskModel');
    if (!submit) return;
    submit.disabled = asking || !q?.value?.trim() || !modelSel?.value;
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
    if (typeof notifyApp === 'function') notifyApp('该条引用对应会话已不在当前活跃连接中，请刷新来源后重试。');
  }

  function preferredConnectorForProposal(prop, connectorsState) {
    const conn = connectorsState?.connectors || {};
    const wanted = prop?.payload?.targetConnector || KIND_META[prop?.kind]?.defaultConnector || 'reminders';
    if (conn[wanted]?.authorized && conn[wanted]?.enabled) return wanted;
    const enabledFirst = ['calendar', 'reminders', 'notes', 'markdown'].find((id) => conn[id]?.authorized && conn[id]?.enabled);
    return enabledFirst || wanted;
  }

  function filteredProposals() {
    const all = latestState?.proposals || [];
    return all.filter((p) => {
      if (activeTab === 'pending') return p.status === 'pending' || p.status === 'undone';
      if (activeTab === 'executed') return ['approved', 'auto_executed', 'auto_resolved'].includes(p.status);
      return p.status !== 'dismissed';
    });
  }

  function renderNarrativeStrip() {
    const sel = byId('assistantBriefingSelect');
    const textEl = byId('assistantNarrativeText');
    const badgeEl = byId('assistantProgressBadge');
    const saveBtn = byId('assistantBriefingSave');
    const briefings = latestState?.briefings || [];

    if (sel) {
      const prev = selectedDayKey || sel.value;
      sel.replaceChildren();
      if (!briefings.length) {
        sel.append(new Option('今日', ''));
        sel.disabled = true;
      } else {
        sel.disabled = false;
        for (const b of briefings) sel.append(new Option(b.dayKey, b.dayKey));
        selectedDayKey = briefings.some((b) => b.dayKey === prev) ? prev : briefings[0].dayKey;
        sel.value = selectedDayKey;
      }
    }

    const activeBriefing = briefings.find((b) => b.dayKey === selectedDayKey) || briefings[0] || null;
    if (saveBtn) saveBtn.disabled = !activeBriefing;

    if (textEl) {
      textEl.textContent = activeBriefing?.digestMarkdown
        ? activeBriefing.digestMarkdown.replace(/\*\*/g, '').replace(/^#+\s*/gm, '').replace(/\n+/g, ' ')
        : '点击「立即梳理待办」或等待后台增量思考后，此处将浓缩展示跨微信与 WhatsApp 的核心待办局势。';
    }

    const counts = latestState?.counts || { pending: 0, executed: 0, resolved: 0, conflicts: 0 };
    const total = counts.pending + counts.executed;
    if (badgeEl) {
      badgeEl.textContent = total
        ? `已清空 ${counts.executed} / ${total}${counts.conflicts ? ` · 冲突 ${counts.conflicts}` : ''}`
        : '暂无待办';
    }
  }

  function renderTriageList() {
    const listEl = byId('assistantProposalsList');
    const radarSub = byId('assistantRadarSubpane');
    const summaryEl = byId('proposalsSummary');
    if (!listEl) return;

    const showRadar = activeTab === 'radar';
    listEl.hidden = showRadar;
    if (radarSub) radarSub.hidden = !showRadar;
    if (showRadar) {
      void window.refreshRadarPane?.();
      return;
    }

    const counts = latestState?.counts || { pending: 0, executed: 0, openLoops: 0, conflicts: 0 };
    if (summaryEl) {
      summaryEl.textContent = `需处理 ${counts.pending} 项（未闭环 ${counts.openLoops} · 冲突 ${counts.conflicts}）· 已闭环/写入 ${counts.executed} 项`;
    }

    const rows = filteredProposals();
    if (!rows.some((r) => r.id === selectedProposalId)) {
      selectedProposalId = rows[0]?.id || '';
    }

    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'proposal-empty';
      const title = document.createElement('strong');
      title.textContent = activeTab === 'pending' ? '太棒了，当前待办已全部清零' : '暂无已闭环或写入记录';
      const desc = document.createElement('p');
      desc.className = 'hint';
      desc.textContent = activeTab === 'pending'
        ? '后续有新的 @我、承诺逾期或跨群排期冲突时，会自动聚合到这里。'
        : '当你批准待办或系统检测到你在原会话已发送回复后，记录都会保存在这里。';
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
      btn.className = `quiet triage-row status-${prop.status}${prop.id === selectedProposalId ? ' is-selected' : ''}`;
      btn.onclick = () => {
        selectedProposalId = prop.id;
        inspectorMode = 'matter';
        renderTriageList();
        renderInspector();
      };

      const top = document.createElement('div');
      top.className = 'triage-row-top';
      const badge = document.createElement('span');
      badge.className = `proposal-kind ${meta.tone}`;
      badge.textContent = meta.label;
      const title = document.createElement('strong');
      title.className = 'triage-row-title';
      title.textContent = prop.title;
      const tag = document.createElement('span');
      tag.className = 'triage-row-badge';
      tag.textContent = prop.payload?.startIso
        ? formatShortTime(prop.payload.startIso)
        : statusLabel(prop.status);
      top.append(badge, title, tag);

      const sub = document.createElement('div');
      sub.className = 'triage-row-sub';
      const srcChat = prop.evidence?.[0]?.chatName || '跨平台';
      const evCount = prop.evidence?.length ? `${prop.evidence.length} 条原话` : '';
      const preview = prop.payload?.resolutionNote || prop.summary || '';
      sub.textContent = `${srcChat}${evCount ? ` (${evCount})` : ''} · ${preview}`;

      btn.append(top, sub);
      frag.append(btn);
    }
    listEl.replaceChildren(frag);
    renderInspector();
  }

  function renderInspector() {
    const matterPane = byId('assistantMatterInspector');
    const qaPane = byId('assistantGlobalQaPane');
    const backBtn = byId('inspectorBackToMatter');
    const toggleBtn = byId('assistantToggleGlobalQa');
    const rows = filteredProposals();
    const prop = rows.find((p) => p.id === selectedProposalId) || null;

    const showMatter = inspectorMode === 'matter' && !!prop;
    if (matterPane) matterPane.hidden = !showMatter;
    if (qaPane) qaPane.hidden = showMatter;
    if (backBtn) backBtn.hidden = !prop;
    if (toggleBtn) toggleBtn.setAttribute('aria-pressed', String(!showMatter));

    if (!showMatter) {
      renderQaList();
      return;
    }

    const meta = KIND_META[prop.kind] || { label: prop.kind, tone: '' };
    const kindBadge = byId('inspectorKindBadge');
    const statusTag = byId('inspectorStatusTag');
    if (kindBadge) { kindBadge.className = `proposal-kind ${meta.tone}`; kindBadge.textContent = meta.label; }
    if (statusTag) statusTag.textContent = statusLabel(prop.status);

    const titleInput = byId('inspectorTitleInput');
    const timeWrap = byId('inspectorTimeWrap');
    const timeInput = byId('inspectorTimeInput');
    const targetSelect = byId('inspectorTargetSelect');
    const resNotice = byId('inspectorResolutionNotice');
    const conflictBox = byId('inspectorConflictBox');
    const summaryText = byId('inspectorSummaryText');
    const timeline = byId('inspectorEvidenceList');
    const draftInput = byId('inspectorDraftInput');
    const footer = byId('inspectorFooterActions');

    if (titleInput) {
      titleInput.value = prop.payload?.title || prop.title || '';
      titleInput.onblur = async () => {
        const val = titleInput.value.trim();
        if (val && val !== (prop.payload?.title || prop.title)) {
          await window.bridge?.assistantUpdateProposal?.(prop.id, { title: val });
          await loadAssistantState();
        }
      };
    }

    const rawIso = prop.payload?.startIso || prop.payload?.dueIso || '';
    if (timeWrap && timeInput) {
      const showTime = prop.kind === 'calendar_event' || prop.kind === 'reminder_todo' || prop.kind === 'open_loop';
      timeWrap.hidden = !showTime;
      if (showTime) {
        timeInput.value = toDatetimeLocalValue(rawIso);
        timeInput.onchange = async () => {
          const ms = Date.parse(timeInput.value);
          if (!Number.isFinite(ms)) return;
          const iso = new Date(ms).toISOString();
          const patch = prop.kind === 'calendar_event'
            ? { startIso: iso, endIso: new Date(ms + 3600_000).toISOString() }
            : { dueIso: iso };
          await window.bridge?.assistantUpdateProposal?.(prop.id, patch);
          await loadAssistantState();
        };
      }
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
      resNotice.hidden = prop.status !== 'auto_resolved';
      if (prop.status === 'auto_resolved') {
        resNotice.textContent = `✓ ${prop.payload?.resolutionNote || '检测到你在原会话已发送确认或文件，已自动闭环。'}`;
      }
    }

    if (conflictBox) {
      const hasConflict = !!(prop.payload?.conflictA && prop.payload?.conflictB);
      conflictBox.hidden = !hasConflict;
      if (hasConflict) {
        conflictBox.textContent = `对比冲突：① ${prop.payload.conflictA}  ↔  ② ${prop.payload.conflictB}`;
      }
    }

    if (summaryText) summaryText.textContent = prop.summary || '';

    if (timeline) {
      const frag = document.createDocumentFragment();
      for (const ev of prop.evidence || []) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'quiet timeline-quote-btn';
        const head = document.createElement('div');
        head.className = 'timeline-quote-head';
        const src = ev.provider === 'wechat' ? '微信' : 'WhatsApp';
        head.textContent = `${src} · ${ev.chatName || ''} · ${ev.sender || ''}${ev.timestamp ? ` (${formatShortTime(ev.timestamp)})` : ''}`;
        const body = document.createElement('p');
        body.textContent = ev.text || '';
        row.append(head, body);
        row.onclick = () => void navigateToCitation(ev);
        frag.append(row);
      }
      timeline.replaceChildren(frag);
    }

    if (draftInput) {
      draftInput.value = prop.payload?.draftReply || '';
      draftInput.onblur = async () => {
        if (draftInput.value !== (prop.payload?.draftReply || '')) {
          await window.bridge?.assistantUpdateProposal?.(prop.id, { draftReply: draftInput.value });
        }
      };
    }

    if (footer) {
      footer.replaceChildren();
      if (prop.status === 'pending' || prop.status === 'undone') {
        const approveBtn = document.createElement('button');
        approveBtn.type = 'button';
        approveBtn.className = 'primary';
        const getChosenTarget = () => targetSelect?.value || preferredConnectorForProposal(prop, latestState?.connectors);
        const updateBtnLabel = () => {
          const t = getChosenTarget();
          const ok = !!latestState?.connectors?.connectors?.[t]?.authorized;
          approveBtn.textContent = ok ? `✓ 批准并写入 ${CONNECTOR_NAMES[t]}` : `前往授权 ${CONNECTOR_NAMES[t]}`;
        };
        updateBtnLabel();
        if (targetSelect) targetSelect.onchange = updateBtnLabel;

        approveBtn.onclick = async () => {
          const chosen = getChosenTarget();
          if (!latestState?.connectors?.connectors?.[chosen]?.authorized) {
            window.openIntegrationsSettings?.();
            return;
          }
          approveBtn.disabled = true;
          try {
            const overrides = {
              connector: chosen,
              title: titleInput?.value?.trim() || prop.title,
              draftReply: draftInput?.value ?? prop.payload?.draftReply,
            };
            if (timeInput && !timeWrap?.hidden && timeInput.value) {
              const ms = Date.parse(timeInput.value);
              if (Number.isFinite(ms)) {
                if (chosen === 'calendar') {
                  overrides.startIso = new Date(ms).toISOString();
                  overrides.endIso = new Date(ms + 3600_000).toISOString();
                } else {
                  overrides.dueIso = new Date(ms).toISOString();
                }
              }
            }
            const res = await window.bridge?.assistantApprove?.(prop.id, overrides);
            if (!res?.ok) {
              if (typeof notifyApp === 'function') notifyApp(res?.error || '写入失败。', 'error');
              return;
            }
            if (typeof notifyApp === 'function') notifyApp(`已写入 ${CONNECTOR_NAMES[chosen]}。`);
            // Inbox-Zero advance: pick next pending item cleanly
            const nextPending = (latestState?.proposals || []).find((x) => x.status === 'pending' && x.id !== prop.id);
            selectedProposalId = nextPending?.id || '';
            await loadAssistantState();
          } finally {
            approveBtn.disabled = false;
          }
        };

        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'quiet';
        dismissBtn.textContent = '忽略此项';
        dismissBtn.onclick = async () => {
          dismissBtn.disabled = true;
          const nextPending = (latestState?.proposals || []).find((x) => x.status === 'pending' && x.id !== prop.id);
          selectedProposalId = nextPending?.id || '';
          await window.bridge?.assistantDismiss?.(prop.id);
          await loadAssistantState();
        };
        footer.append(approveBtn, dismissBtn);
      } else if (prop.status === 'approved' || prop.status === 'auto_executed') {
        const info = document.createElement('span');
        info.className = 'hint';
        info.textContent = `已写入 ${CONNECTOR_NAMES[prop.externalRef?.connector] || '外部应用'}${prop.externalRef?.targetName ? `（${prop.externalRef.targetName}）` : ''}`;
        const undoBtn = document.createElement('button');
        undoBtn.type = 'button';
        undoBtn.className = 'quiet';
        undoBtn.textContent = '↩ 撤回并从外部移除';
        undoBtn.onclick = async () => {
          undoBtn.disabled = true;
          const res = await window.bridge?.assistantUndo?.(prop.id);
          if (res?.ok && typeof notifyApp === 'function') notifyApp('已撤回并同步清理外部记录。');
          await loadAssistantState();
        };
        footer.append(info, undoBtn);
      } else if (prop.status === 'auto_resolved') {
        const reopenBtn = document.createElement('button');
        reopenBtn.type = 'button';
        reopenBtn.className = 'quiet';
        reopenBtn.textContent = '↻ 重新标为待办';
        reopenBtn.onclick = async () => {
          await window.bridge?.assistantUpdateProposal?.(prop.id, { status: 'pending' });
          await loadAssistantState();
        };
        footer.append(reopenBtn);
      }
    }
  }

  function renderQaList() {
    const qaList = byId('assistantQaList');
    if (!qaList) return;
    const briefings = latestState?.briefings || [];
    const qaItems = briefings.flatMap((b) => (b.qaHistory || []).map((q) => ({ ...q, dayKey: b.dayKey }))).slice(0, 20);
    if (!qaItems.length) {
      qaList.replaceChildren();
      return;
    }
    const frag = document.createDocumentFragment();
    for (const item of qaItems) {
      const box = document.createElement('article');
      box.className = 'qa-history-card';
      const qHead = document.createElement('div');
      qHead.className = 'qa-history-head';
      const qStrong = document.createElement('strong');
      qStrong.textContent = item.question;
      const qMeta = document.createElement('small');
      qMeta.className = 'hint';
      qMeta.textContent = `${item.modelName || 'AI'} · 依据 ${item.evidenceCount || 0} 条`;
      qHead.append(qStrong, qMeta);

      const ans = document.createElement('div');
      ans.className = 'ai-ask-answer';
      ans.textContent = item.answer;
      box.append(qHead, ans);

      if (Array.isArray(item.citations) && item.citations.length) {
        const ul = document.createElement('ul');
        ul.className = 'ai-ask-citations';
        for (const c of item.citations) {
          const li = document.createElement('li');
          const claim = document.createElement('p');
          claim.className = 'ai-ask-claim';
          claim.textContent = c.claim;
          li.append(claim);
          const refsRow = document.createElement('div');
          refsRow.className = 'ai-ask-refs';
          for (const ref of c.refs || []) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'quiet ai-ask-ref-chip';
            btn.textContent = `[${ref.ref}] ${ref.chatName} · ${ref.sender}`;
            btn.title = ref.text || '';
            btn.onclick = () => void navigateToCitation(ref);
            refsRow.append(btn);
          }
          li.append(refsRow);
          ul.append(li);
        }
        box.append(ul);
      }
      frag.append(box);
    }
    qaList.replaceChildren(frag);
  }

  function syncTabButtons() {
    const page = byId('page-assistant');
    if (!page) return;
    for (const btn of page.querySelectorAll('[data-proposal-tab]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.proposalTab === activeTab));
    }
  }

  window.syncAssistantConnectorSummary = function syncAssistantConnectorSummary(connState) {
    const bar = byId('assistantConnectorBar');
    if (!bar || !connState) return;
    const enabled = Object.entries(connState.connectors || {})
      .filter(([, v]) => v.enabled && v.authorized)
      .map(([k]) => CONNECTOR_NAMES[k]);
    bar.textContent = enabled.length
      ? `主动幕僚${connState.autopilot ? '运行中' : '已暂停'} · 已接入：${enabled.join('、')} · 自动聚合事件并跟踪闭环`
      : `主动幕僚${connState.autopilot ? '已就绪' : '已暂停'} · 前往「外部联动」授权日历/提醒/备忘录即可一键落地`;
  };

  async function loadAssistantState() {
    if (!window.bridge?.assistantState) return null;
    const st = await window.bridge.assistantState().catch(() => null);
    if (!st?.ok) return null;
    latestState = st;
    window.syncAssistantConnectorSummary?.(st.connectors);
    renderNarrativeStrip();
    renderTriageList();
    return st;
  }

  async function runCycleNow() {
    if (runningCycle || !window.bridge?.assistantRun) return;
    runningCycle = true;
    const btn = byId('assistantRunNow');
    const summaryEl = byId('proposalsSummary');
    if (btn) { btn.disabled = true; btn.textContent = '正在分析梳理…'; }
    if (summaryEl) summaryEl.textContent = '正在聚类跨平台对话、排查未闭环承诺与近期日程…';
    try {
      const res = await window.bridge.assistantRun({ days: 3, force: true });
      if (res?.ok && typeof notifyApp === 'function') {
        const parts = [`新增 ${res.insertedCount || 0} 项`];
        if (res.autoResolvedCount) parts.push(`自动闭环 ${res.autoResolvedCount} 项`);
        if (res.autoExecutedCount) parts.push(`自动写入 ${res.autoExecutedCount} 项`);
        notifyApp(`梳理完成：${parts.join('，')}。`);
      }
      await loadAssistantState();
    } finally {
      runningCycle = false;
      if (btn) { btn.disabled = false; btn.textContent = '立即梳理待办'; }
    }
  }

  async function refineActiveProposal(instructionText) {
    const inst = String(instructionText || byId('inspectorRefineInput')?.value || '').trim();
    if (refining || !selectedProposalId || !inst || !window.bridge?.assistantRefineProposal) return;
    refining = true;
    const btn = byId('inspectorRefineBtn');
    if (btn) { btn.disabled = true; btn.textContent = '改写中…'; }
    try {
      const res = await window.bridge.assistantRefineProposal(selectedProposalId, {
        instruction: inst,
        modelId: byId('aiAskModel')?.value || undefined,
      });
      if (!res?.ok) {
        if (typeof notifyApp === 'function') notifyApp(res?.error || 'AI 改写失败，请检查模型设置。', 'error');
        return;
      }
      if (byId('inspectorRefineInput')) byId('inspectorRefineInput').value = '';
      if (typeof notifyApp === 'function') notifyApp('已按你的要求更新事件草稿。');
      await loadAssistantState();
    } finally {
      refining = false;
      if (btn) { btn.disabled = false; btn.textContent = 'AI 改写'; }
    }
  }

  async function askSubmit() {
    if (asking || !window.bridge?.assistantAsk) return;
    const qInput = byId('aiAskQuestion');
    const question = qInput?.value?.trim();
    const modelId = byId('aiAskModel')?.value;
    const status = byId('aiAskStatus');
    if (!question || !modelId) return;

    asking = true;
    syncSubmitState();
    if (status) status.textContent = '正在检索跨平台聊天证据并生成回答…';
    try {
      const res = await window.bridge.assistantAsk({ question, modelId });
      if (!res?.ok) {
        if (status) status.textContent = res?.error || '生成失败。';
        return;
      }
      if (status) status.textContent = '已保存到下方持久追问历史。';
      if (qInput) qInput.value = '';
      await loadAssistantState();
    } catch (e) {
      if (status) status.textContent = e?.message || 'AI 问答请求失败。';
    } finally {
      asking = false;
      syncSubmitState();
    }
  }

  function bindHandlers() {
    if (initialized) return;
    initialized = true;
    const page = byId('page-assistant');
    if (!page) return;

    for (const btn of page.querySelectorAll('[data-proposal-tab]')) {
      btn.onclick = () => {
        activeTab = btn.dataset.proposalTab || 'pending';
        if (activeTab === 'radar') inspectorMode = 'global_qa';
        else inspectorMode = 'matter';
        syncTabButtons();
        renderTriageList();
      };
    }
    for (const btn of page.querySelectorAll('[data-ai-preset-q]')) {
      btn.onclick = () => {
        if (byId('aiAskQuestion')) {
          byId('aiAskQuestion').value = btn.dataset.aiPresetQ || '';
          syncSubmitState();
          byId('aiAskQuestion').focus();
        }
      };
    }
    for (const btn of page.querySelectorAll('[data-refine-inst]')) {
      btn.onclick = () => void refineActiveProposal(btn.dataset.refineInst || '');
    }

    if (byId('btnOpenIntegrations')) byId('btnOpenIntegrations').onclick = () => window.openIntegrationsSettings?.();
    if (byId('btnOpenAgentSync')) byId('btnOpenAgentSync').onclick = () => { if (typeof switchPage === 'function') switchPage('api'); };
    if (byId('assistantRunNow')) byId('assistantRunNow').onclick = () => void runCycleNow();
    if (byId('assistantToggleGlobalQa')) {
      byId('assistantToggleGlobalQa').onclick = () => {
        inspectorMode = inspectorMode === 'global_qa' && selectedProposalId ? 'matter' : 'global_qa';
        renderInspector();
        if (inspectorMode === 'global_qa') byId('aiAskQuestion')?.focus();
      };
    }
    if (byId('inspectorSwitchQa')) {
      byId('inspectorSwitchQa').onclick = () => {
        inspectorMode = 'global_qa';
        renderInspector();
        byId('aiAskQuestion')?.focus();
      };
    }
    if (byId('inspectorBackToMatter')) {
      byId('inspectorBackToMatter').onclick = () => {
        inspectorMode = 'matter';
        renderInspector();
      };
    }
    if (byId('inspectorRefineBtn')) byId('inspectorRefineBtn').onclick = () => void refineActiveProposal();
    if (byId('inspectorCopyDraft')) {
      byId('inspectorCopyDraft').onclick = () => {
        const text = byId('inspectorDraftInput')?.value || '';
        if (!text.trim()) return;
        void window.ChatsHubQuote?.copyQuoteText?.(text, (msg, kind) => {
          if (typeof notifyApp === 'function') notifyApp(msg === '已复制引用内容。' ? '已复制回复草稿。' : msg, kind);
        });
      };
    }
    if (byId('assistantBriefingSelect')) {
      byId('assistantBriefingSelect').onchange = () => {
        selectedDayKey = byId('assistantBriefingSelect').value;
        renderNarrativeStrip();
        renderQaList();
      };
    }
    if (byId('assistantBriefingSave')) {
      byId('assistantBriefingSave').onclick = async () => {
        const res = await window.bridge?.assistantSaveBriefing?.(selectedDayKey, 'notes');
        if (!res?.ok) {
          if (typeof notifyApp === 'function') notifyApp(res?.error || '写入备忘录失败，请先在「外部联动」完成授权。', 'error');
          return;
        }
        if (typeof notifyApp === 'function') notifyApp('已将今日局势简报存入苹果备忘录。');
      };
    }
    if (byId('aiAskQuestion')) byId('aiAskQuestion').oninput = syncSubmitState;
    if (byId('aiAskModel')) byId('aiAskModel').onchange = syncSubmitState;
    if (byId('aiAskForm')) byId('aiAskForm').onsubmit = (e) => { e.preventDefault(); void askSubmit(); };
    if (byId('aiAskOpenModels')) byId('aiAskOpenModels').onclick = () => window.openSummaryModelSettings?.();

    window.bridge?.onAssistantUpdated?.(() => {
      if (byId('page-assistant')?.classList?.contains('active')) void loadAssistantState();
    });
    syncTabButtons();
  }

  window.openAiAssistantDialog = function openAiAssistantDialog(options = {}) {
    bindHandlers();
    inspectorMode = options.question ? 'global_qa' : 'matter';
    if (options.question && byId('aiAskQuestion')) byId('aiAskQuestion').value = options.question;
    syncSubmitState();
    if (typeof switchPage === 'function') switchPage('assistant');
    void refreshModels(byId('aiAskModel')?.value);
    void loadAssistantState();
  };

  window.refreshAssistantPage = function refreshAssistantPage() {
    bindHandlers();
    void refreshModels(byId('aiAskModel')?.value);
    void loadAssistantState();
  };

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
      const active = document.activeElement?.tagName;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(active)) return;
      e.preventDefault();
      window.openAiAssistantDialog({ question: '' });
      inspectorMode = 'global_qa';
      renderInspector();
      byId('aiAskQuestion')?.focus();
    }
  });
})();
