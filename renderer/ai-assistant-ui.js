(function () {
  'use strict';

  const byId = (id) => typeof document !== 'undefined' ? document.getElementById(id) : null;
  let activeTab = 'pending';
  let asking = false;
  let runningCycle = false;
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

  function formatIsoShort(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (!Number.isFinite(d.valueOf())) return '';
    return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function renderEvidenceChips(evidence = []) {
    if (!evidence.length) return null;
    const row = document.createElement('div');
    row.className = 'ai-ask-refs';
    for (const ref of evidence.slice(0, 5)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quiet ai-ask-ref-chip';
      const dt = ref.timestamp ? new Date(ref.timestamp * 1000).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : '';
      const src = ref.provider === 'wechat' ? '微信' : ref.provider === 'whatsapp' ? 'WA' : '会话';
      btn.textContent = `${src} · ${ref.chatName || '群聊'} · ${ref.sender || ''}${dt ? ` (${dt})` : ''}`;
      btn.title = ref.text || '';
      btn.onclick = () => void navigateToCitation(ref);
      row.append(btn);
    }
    return row;
  }

  function renderProposalFeed() {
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

    const all = latestState?.proposals || [];
    const counts = latestState?.counts || { pending: 0, executed: 0, openLoops: 0, conflicts: 0 };
    if (summaryEl) {
      summaryEl.textContent = `待确认 ${counts.pending} 项（未闭环 ${counts.openLoops} · 冲突 ${counts.conflicts}）· 已落地执行 ${counts.executed} 项`;
    }

    const filtered = all.filter((p) => {
      if (activeTab === 'pending') return p.status === 'pending';
      if (activeTab === 'executed') return p.status === 'approved' || p.status === 'auto_executed';
      return p.status !== 'dismissed';
    });

    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'proposal-empty';
      const title = document.createElement('strong');
      title.textContent = activeTab === 'pending' ? '当前没有待批准的行动提案' : '暂无已落地记录';
      const desc = document.createElement('p');
      desc.className = 'hint';
      desc.textContent = activeTab === 'pending'
        ? '后台自主思考会自动捕获新日程、未闭环承诺与跨群冲突；也可点击右上角「立即深度思考」马上扫描一次。'
        : '当你批准提案或开启「高置信度自动直写」后，每条已写入外部应用的动作和撤回入口都会展示在这里。';
      empty.append(title, desc);
      listEl.replaceChildren(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const prop of filtered) {
      const card = document.createElement('article');
      card.className = `proposal-card status-${prop.status}`;

      const head = document.createElement('div');
      head.className = 'proposal-head';
      const metaInfo = KIND_META[prop.kind] || { label: prop.kind, tone: '' };
      const kindBadge = document.createElement('span');
      kindBadge.className = `proposal-kind ${metaInfo.tone}`;
      kindBadge.textContent = metaInfo.label;

      const confBadge = document.createElement('span');
      confBadge.className = 'proposal-confidence';
      confBadge.textContent = `置信 ${Math.round((prop.confidence || 0.75) * 100)}%`;

      const statusBadge = document.createElement('span');
      statusBadge.className = 'proposal-status-tag';
      statusBadge.textContent = prop.status === 'auto_executed'
        ? '已自动直写'
        : prop.status === 'approved'
          ? '已批准写入'
          : prop.status === 'undone'
            ? '已撤回'
            : '待确认';

      head.append(kindBadge, confBadge, statusBadge);
      card.append(head);

      const h4 = document.createElement('h4');
      h4.className = 'proposal-title';
      h4.textContent = prop.title;
      card.append(h4);

      if (prop.summary) {
        const sum = document.createElement('p');
        sum.className = 'proposal-summary';
        sum.textContent = prop.summary;
        card.append(sum);
      }

      if (prop.payload?.startIso || prop.payload?.dueIso) {
        const schedule = document.createElement('div');
        schedule.className = 'proposal-schedule';
        schedule.textContent = prop.payload.startIso
          ? `📅 拟定时间：${formatIsoShort(prop.payload.startIso)}${prop.payload.endIso ? ` – ${formatIsoShort(prop.payload.endIso)}` : ''}`
          : `⏰ 建议截止：${formatIsoShort(prop.payload.dueIso)}`;
        card.append(schedule);
      }

      if (prop.payload?.conflictA && prop.payload?.conflictB) {
        const conflictBox = document.createElement('div');
        conflictBox.className = 'proposal-conflict-box';
        conflictBox.textContent = `对比冲突：① ${prop.payload.conflictA}  ↔  ② ${prop.payload.conflictB}`;
        card.append(conflictBox);
      }

      if (prop.payload?.draftReply) {
        const draftBox = document.createElement('div');
        draftBox.className = 'proposal-draft-box';
        const label = document.createElement('strong');
        label.textContent = '已为你拟好回复草稿：';
        const txt = document.createElement('p');
        txt.textContent = prop.payload.draftReply;
        const copyDraftBtn = document.createElement('button');
        copyDraftBtn.type = 'button';
        copyDraftBtn.className = 'quiet';
        copyDraftBtn.textContent = '复制回复草稿';
        copyDraftBtn.onclick = () => {
          void window.ChatsHubQuote?.copyQuoteText?.(prop.payload.draftReply, (msg, kind) => {
            if (typeof notifyApp === 'function') notifyApp(msg === '已复制引用内容。' ? '已复制回复草稿，可切回原对话粘贴。' : msg, kind);
          });
        };
        draftBox.append(label, txt, copyDraftBtn);
        card.append(draftBox);
      }

      const evRow = renderEvidenceChips(prop.evidence);
      if (evRow) card.append(evRow);

      const actions = document.createElement('div');
      actions.className = 'proposal-actions';
      if (prop.status === 'pending' || prop.status === 'undone') {
        const targetConnector = preferredConnectorForProposal(prop, latestState?.connectors);
        const connReady = !!latestState?.connectors?.connectors?.[targetConnector]?.authorized;

        const targetSel = document.createElement('select');
        targetSel.className = 'proposal-target-select';
        targetSel.setAttribute('aria-label', '目标应用');
        for (const id of ['calendar', 'reminders', 'notes', 'markdown']) {
          const opt = new Option(
            `${CONNECTOR_NAMES[id]}${latestState?.connectors?.connectors?.[id]?.authorized ? '' : ' (未授权)'}`,
            id,
          );
          targetSel.append(opt);
        }
        targetSel.value = targetConnector;

        const approveBtn = document.createElement('button');
        approveBtn.type = 'button';
        approveBtn.className = 'primary';
        approveBtn.textContent = connReady ? `✓ 批准并写入` : `前往授权并写入`;
        approveBtn.onclick = async () => {
          const chosen = targetSel.value;
          const isAuth = !!latestState?.connectors?.connectors?.[chosen]?.authorized;
          if (!isAuth) {
            window.openIntegrationsSettings?.();
            return;
          }
          approveBtn.disabled = true;
          try {
            const res = await window.bridge?.assistantApprove?.(prop.id, { connector: chosen });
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

        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'quiet';
        dismissBtn.textContent = '忽略';
        dismissBtn.onclick = async () => {
          dismissBtn.disabled = true;
          await window.bridge?.assistantDismiss?.(prop.id);
          await loadAssistantState();
        };
        actions.append(targetSel, approveBtn, dismissBtn);
      } else if (prop.status === 'approved' || prop.status === 'auto_executed') {
        const refLabel = document.createElement('span');
        refLabel.className = 'hint';
        const connLabel = CONNECTOR_NAMES[prop.externalRef?.connector] || '外部应用';
        refLabel.textContent = `已写入 ${connLabel}${prop.externalRef?.targetName ? `（${prop.externalRef.targetName}）` : ''}`;

        const undoBtn = document.createElement('button');
        undoBtn.type = 'button';
        undoBtn.className = 'quiet';
        undoBtn.textContent = '↩ 撤回并删除';
        undoBtn.onclick = async () => {
          undoBtn.disabled = true;
          try {
            const res = await window.bridge?.assistantUndo?.(prop.id);
            if (!res?.ok) {
              if (typeof notifyApp === 'function') notifyApp(res?.error || '撤回失败。', 'error');
              return;
            }
            if (typeof notifyApp === 'function') notifyApp('已撤回并尝试从外部应用移除。');
            await loadAssistantState();
          } finally {
            undoBtn.disabled = false;
          }
        };
        actions.append(refLabel, undoBtn);
      }
      card.append(actions);
      frag.append(card);
    }
    listEl.replaceChildren(frag);
  }

  function renderBriefingAndQa() {
    const sel = byId('assistantBriefingSelect');
    const card = byId('assistantBriefingCard');
    const qaList = byId('assistantQaList');
    const saveBtn = byId('assistantBriefingSave');
    const briefings = latestState?.briefings || [];

    if (sel) {
      const prev = selectedDayKey || sel.value;
      sel.replaceChildren();
      if (!briefings.length) {
        sel.append(new Option('暂无历史简报', ''));
        sel.disabled = true;
      } else {
        sel.disabled = false;
        for (const b of briefings) {
          sel.append(new Option(b.dayKey, b.dayKey));
        }
        selectedDayKey = briefings.some((b) => b.dayKey === prev) ? prev : briefings[0].dayKey;
        sel.value = selectedDayKey;
      }
    }

    const activeBriefing = briefings.find((b) => b.dayKey === selectedDayKey) || briefings[0] || null;
    if (saveBtn) saveBtn.disabled = !activeBriefing;

    if (card) {
      if (!activeBriefing || !activeBriefing.digestMarkdown) {
        const p = document.createElement('p');
        p.className = 'hint';
        p.textContent = '点击「立即深度思考」或等待后台自动完成增量分析后，此处将显示今日跨平台简报。';
        card.replaceChildren(p);
      } else {
        const frag = document.createDocumentFragment();
        const title = document.createElement('strong');
        title.className = 'briefing-title';
        title.textContent = activeBriefing.title;
        frag.append(title);

        if (Array.isArray(activeBriefing.highlights) && activeBriefing.highlights.length) {
          const ul = document.createElement('ul');
          ul.className = 'briefing-highlights';
          for (const h of activeBriefing.highlights) {
            const li = document.createElement('li');
            li.textContent = h;
            ul.append(li);
          }
          frag.append(ul);
        }

        const body = document.createElement('pre');
        body.className = 'briefing-markdown';
        body.textContent = activeBriefing.digestMarkdown;
        frag.append(body);
        card.replaceChildren(frag);
      }
    }

    if (qaList) {
      const qaItems = briefings.flatMap((b) => (b.qaHistory || []).map((q) => ({ ...q, dayKey: b.dayKey }))).slice(0, 20);
      if (!qaItems.length) {
        qaList.replaceChildren();
      } else {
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
          qMeta.textContent = `${item.modelName || 'AI'} · 依据 ${item.evidenceCount || 0} 条记录`;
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
              const refs = renderEvidenceChips(c.refs || []);
              if (refs) li.append(refs);
              ul.append(li);
            }
            box.append(ul);
          }
          frag.append(box);
        }
        qaList.replaceChildren(frag);
      }
    }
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
      ? `自主后台思考${connState.autopilot ? '运行中' : '已暂停'} · 已接入：${enabled.join('、')} · 所有简报与问答持久化保留。`
      : `自主后台思考${connState.autopilot ? '已就绪' : '已暂停'} · 前往「设置 → 外部联动」授权日历/提醒事项/备忘录即可一键自动落地。`;
  };

  async function loadAssistantState() {
    if (!window.bridge?.assistantState) return null;
    const st = await window.bridge.assistantState().catch(() => null);
    if (!st?.ok) return null;
    latestState = st;
    window.syncAssistantConnectorSummary?.(st.connectors);
    renderProposalFeed();
    renderBriefingAndQa();
    return st;
  }

  async function runCycleNow() {
    if (runningCycle || !window.bridge?.assistantRun) return;
    runningCycle = true;
    const btn = byId('assistantRunNow');
    const summaryEl = byId('proposalsSummary');
    if (btn) { btn.disabled = true; btn.textContent = '正在深度思考…'; }
    if (summaryEl) summaryEl.textContent = '正在分析跨平台消息、未闭环承诺与近期日程…';
    try {
      const res = await window.bridge.assistantRun({ days: 3, force: true });
      if (res?.ok && typeof notifyApp === 'function') {
        notifyApp(`思考完成：新增 ${res.insertedCount || 0} 条提案${res.autoExecutedCount ? `（其中 ${res.autoExecutedCount} 项已按策略自动执行）` : ''}。`);
      }
      await loadAssistantState();
    } finally {
      runningCycle = false;
      if (btn) { btn.disabled = false; btn.textContent = '立即深度思考'; }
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
        syncTabButtons();
        renderProposalFeed();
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

    if (byId('btnOpenIntegrations')) {
      byId('btnOpenIntegrations').onclick = () => window.openIntegrationsSettings?.();
    }
    if (byId('btnOpenAgentSync')) {
      byId('btnOpenAgentSync').onclick = () => { if (typeof switchPage === 'function') switchPage('api'); };
    }
    if (byId('assistantRunNow')) {
      byId('assistantRunNow').onclick = () => void runCycleNow();
    }
    if (byId('assistantBriefingSelect')) {
      byId('assistantBriefingSelect').onchange = () => {
        selectedDayKey = byId('assistantBriefingSelect').value;
        renderBriefingAndQa();
      };
    }
    if (byId('assistantBriefingSave')) {
      byId('assistantBriefingSave').onclick = async () => {
        const res = await window.bridge?.assistantSaveBriefing?.(selectedDayKey, 'notes');
        if (!res?.ok) {
          if (typeof notifyApp === 'function') notifyApp(res?.error || '写入备忘录失败，请先在「设置 → 外部联动」完成授权。', 'error');
          return;
        }
        if (typeof notifyApp === 'function') notifyApp('已将今日跨平台简报写入苹果备忘录。');
      };
    }
    if (byId('aiAskQuestion')) byId('aiAskQuestion').oninput = syncSubmitState;
    if (byId('aiAskModel')) byId('aiAskModel').onchange = syncSubmitState;
    if (byId('aiAskForm')) byId('aiAskForm').onsubmit = (e) => { e.preventDefault(); void askSubmit(); };
    if (byId('aiAskOpenModels')) {
      byId('aiAskOpenModels').onclick = () => window.openSummaryModelSettings?.();
    }

    window.bridge?.onAssistantUpdated?.(() => {
      const assistantActive = byId('page-assistant')?.classList?.contains('active');
      if (assistantActive) void loadAssistantState();
    });
    syncTabButtons();
  }

  window.openAiAssistantDialog = function openAiAssistantDialog(options = {}) {
    bindHandlers();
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
      window.openAiAssistantDialog({});
    }
  });
})();
