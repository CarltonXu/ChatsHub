(function () {
  'use strict';

  const byId = (id) => typeof document !== 'undefined' ? document.getElementById(id) : null;
  let contextData = null;
  let currentScope = 'global';
  let asking = false;
  let initialized = false;

  function detectActiveChatContext() {
    const wxVisible = byId('wxWorkspace') && !byId('wxWorkspace').hidden;
    if (wxVisible && typeof window.__wxActiveChat === 'function') {
      const wxInfo = window.__wxActiveChat();
      if (wxInfo?.chat?.id && wxInfo?.connectionId) {
        return { provider: 'wechat', readyAt: wxInfo.connectionId, chat: wxInfo.chat };
      }
    }
    if (!wxVisible && typeof currentChat !== 'undefined' && currentChat?.id && typeof latestStatus !== 'undefined' && latestStatus?.state === 'ready') {
      return { provider: 'whatsapp', readyAt: latestStatus.readyAt, chat: currentChat };
    }
    return null;
  }

  async function refreshModels(preferred) {
    const sel = byId('aiAskModel');
    if (!sel || !window.bridge?.summaryModels) return;
    const prevVal = preferred || sel.value;
    sel.replaceChildren(new Option('正在读取可用模型…', ''));
    try {
      const r = await window.bridge.summaryModels();
      const modelsLoaded = (r?.models || []).filter((m) => m.tested);
      sel.replaceChildren(new Option(modelsLoaded.length ? '请选择模型' : '尚未配置可用模型（请先到设置配置）', ''));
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

  function syncScopeUi() {
    const page = byId('page-assistant');
    if (!page) return;
    const hasSelected = !!(contextData?.messages?.length);
    const hasChat = !!(contextData?.chat?.id);
    if (currentScope === 'selected' && !hasSelected) currentScope = hasChat ? 'chat' : 'global';
    if (currentScope === 'chat' && !hasChat) currentScope = 'global';

    for (const btn of page.querySelectorAll('[data-ai-scope]')) {
      const s = btn.dataset.aiScope;
      btn.hidden = (s === 'selected' && !hasSelected) || (s === 'chat' && !hasChat);
      btn.setAttribute('aria-pressed', String(s === currentScope));
    }
    const resetBtn = byId('aiAskResetContext');
    if (resetBtn) resetBtn.hidden = currentScope === 'global';

    const label = byId('aiAskScopeNote');
    if (label) {
      if (currentScope === 'selected' && hasSelected) {
        label.textContent = `当前分析范围：${contextData.scopeLabel || `已选 ${contextData.messages.length} 条消息`}`;
      } else if (currentScope === 'chat' && hasChat) {
        label.textContent = `当前分析范围：会话「${contextData.chat.name || contextData.chat.id}」`;
      } else {
        label.textContent = '当前分析范围：跨微信与 WhatsApp 全部已索引历史消息';
      }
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
    } catch { /* toast below */ }
    if (typeof notifyApp === 'function') notifyApp('该条引用对应会话已不在当前活跃连接中，请刷新来源后重试。');
  }

  function renderResult(res) {
    const box = byId('aiAskResult');
    if (!box) return;
    box.replaceChildren();
    box.hidden = false;

    const meta = document.createElement('p');
    meta.className = 'hint ai-ask-meta';
    meta.textContent = `依据 ${res.evidenceCount || 0} 条真实聊天记录生成 · 点击引用标签可直达原文`;

    const ans = document.createElement('div');
    ans.className = 'ai-ask-answer';
    ans.textContent = res.answer || '';
    box.append(meta, ans);

    if (Array.isArray(res.citations) && res.citations.length) {
      const list = document.createElement('ul');
      list.className = 'ai-ask-citations';
      for (const c of res.citations) {
        const li = document.createElement('li');
        const claim = document.createElement('p');
        claim.className = 'ai-ask-claim';
        claim.textContent = c.claim;
        const refsRow = document.createElement('div');
        refsRow.className = 'ai-ask-refs';
        for (const ref of c.refs) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'quiet ai-ask-ref-chip';
          const dt = ref.timestamp ? new Date(ref.timestamp * 1000).toLocaleDateString('zh-CN') : '';
          btn.textContent = `[${ref.ref}] ${ref.chatName} · ${ref.sender}${dt ? ` (${dt})` : ''}`;
          btn.title = ref.text || '';
          btn.onclick = () => void navigateToCitation(ref);
          refsRow.append(btn);
        }
        li.append(claim, refsRow);
        list.append(li);
      }
      box.append(list);
    }
  }

  async function askSubmit() {
    if (asking || !window.bridge?.aiAskPrepare || !window.bridge?.aiAskRun) return;
    const question = byId('aiAskQuestion')?.value?.trim();
    const modelId = byId('aiAskModel')?.value;
    const status = byId('aiAskStatus');
    if (!question || !modelId) return;

    asking = true;
    syncSubmitState();
    if (status) status.textContent = '正在检索关联聊天证据…';
    try {
      const prep = await window.bridge.aiAskPrepare({
        scope: currentScope,
        question,
        modelId,
        provider: contextData?.provider,
        chatId: contextData?.chat?.id,
        chatName: contextData?.chat?.name,
        messages: currentScope === 'selected' ? contextData?.messages : undefined,
      });
      if (!prep?.ok) {
        if (status) status.textContent = prep?.error || '未能收集回答所需的聊天上下文。';
        return;
      }
      if (status) status.textContent = `已召回 ${prep.scope.count} 条记录（涉及 ${prep.scope.chats} 个会话），正在请求 ${prep.modelName} 分析…`;
      const run = await window.bridge.aiAskRun({ askId: prep.askId });
      if (!run?.ok) {
        if (status) status.textContent = run?.error || '模型未能生成回答。';
        return;
      }
      if (run.canceled) {
        if (status) status.textContent = '已取消本次发送。';
        return;
      }
      if (status) status.textContent = '回答已生成，请核对下方原文引用：';
      renderResult(run);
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
    for (const btn of page.querySelectorAll('[data-ai-scope]')) {
      btn.onclick = () => { currentScope = btn.dataset.aiScope || 'global'; syncScopeUi(); };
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
    for (const btn of page.querySelectorAll('[data-copy-agent-prompt]')) {
      btn.onclick = () => {
        const prompt = btn.dataset.copyAgentPrompt || '';
        void window.ChatsHubQuote?.copyQuoteText(prompt, (msg, kind) => {
          if (typeof notifyApp === 'function') notifyApp(msg === '已复制引用内容。' ? '已复制 Agent 指令，可直接发给 Claude / Gemini / OpenClaw。' : msg, kind);
        });
      };
    }
    if (byId('aiAskResetContext')) {
      byId('aiAskResetContext').onclick = () => {
        contextData = null;
        currentScope = 'global';
        syncScopeUi();
      };
    }
    if (byId('btnOpenAgentSync')) {
      byId('btnOpenAgentSync').onclick = () => { if (typeof switchPage === 'function') switchPage('api'); };
    }
    if (byId('aiAskQuestion')) byId('aiAskQuestion').oninput = syncSubmitState;
    if (byId('aiAskModel')) byId('aiAskModel').onchange = syncSubmitState;
    if (byId('aiAskForm')) byId('aiAskForm').onsubmit = (e) => { e.preventDefault(); void askSubmit(); };
    if (byId('aiAskOpenModels')) {
      byId('aiAskOpenModels').onclick = () => window.openSummaryModelSettings?.();
    }
  }

  window.openAiAssistantDialog = function openAiAssistantDialog(options = {}) {
    bindHandlers();
    const detected = !options.chat ? detectActiveChatContext() : null;
    contextData = {
      provider: options.provider || detected?.provider || null,
      readyAt: options.readyAt || detected?.readyAt || null,
      chat: options.chat || detected?.chat || null,
      messages: Array.isArray(options.messages) ? options.messages : null,
      scopeLabel: options.scopeLabel || null,
    };
    if (options.messages?.length) currentScope = 'selected';
    else if (options.defaultScope && ['selected', 'chat', 'global'].includes(options.defaultScope)) currentScope = options.defaultScope;
    else if (contextData.chat?.id) currentScope = 'chat';
    else currentScope = 'global';

    const status = byId('aiAskStatus');
    const box = byId('aiAskResult');
    if (status) status.textContent = '';
    if (box) { box.hidden = true; box.replaceChildren(); }
    if (options.question && byId('aiAskQuestion')) byId('aiAskQuestion').value = options.question;

    syncScopeUi();
    void refreshModels(byId('aiAskModel')?.value);
    if (typeof switchPage === 'function') switchPage('assistant');
    if (options.refreshRadar) void window.refreshRadarPane?.();
    byId('aiAskQuestion')?.focus();
  };

  window.refreshAssistantPage = function refreshAssistantPage() {
    bindHandlers();
    if (!contextData?.messages?.length) {
      const detected = detectActiveChatContext();
      if (detected) {
        contextData = { ...detected, messages: null, scopeLabel: null };
      }
      if (!contextData?.chat?.id) currentScope = 'global';
    }
    syncScopeUi();
    void refreshModels(byId('aiAskModel')?.value);
    void window.refreshRadarPane?.();
  };

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
      const active = document.activeElement?.tagName;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(active)) return;
      e.preventDefault();
      window.openAiAssistantDialog({ refreshRadar: true });
    }
  });
})();
