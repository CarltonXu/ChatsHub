(function () {
  'use strict';

  const byId = (id) => typeof document !== 'undefined' ? document.getElementById(id) : null;
  let initialized = false;
  let latestState = null;
  let candidateChats = [];
  let browseAll = false;
  let candidateKind = '';
  let candidatePage = 0;
  let candidateRequest;
  let candidatesLoaded = false;
  let candidateError = false;
  let blacklistSaving = false;
  const selected = new Map();
  const PAGE_SIZE = 30;

  const normalizeSearch = (text) => String(text || '').normalize('NFKC').toLocaleLowerCase();
  const fuzzyMatch = (query, name) => query.split(/\s+/).every((token) => {
    let offset = 0;
    if (name.includes(token)) return true;
    if (token.length < 2) return false;
    for (const char of token) {
      const index = name.indexOf(char, offset);
      if (index === -1) return false;
      offset = index + char.length;
    }
    return true;
  });

  const CONNECTOR_LABELS = {
    calendar: 'Apple 日历',
    reminders: 'Apple 提醒事项',
    notes: 'Apple 备忘录',
    markdown: 'Markdown / Obsidian 目录',
  };

  function setFeedback(message) {
    const feedback = byId('blacklistFeedback');
    if (feedback) feedback.textContent = message;
  }

  async function updateBlacklist(patch, label) {
    if (blacklistSaving) return;
    blacklistSaving = true;
    setFeedback('正在保存…');
    renderBlacklist();
    try {
      const res = await window.bridge?.connectorsUpdate?.(patch);
      if (!res?.ok) throw new Error('无法保存会话排除设置');
      const keys = new Set((res.blacklist || []).map((item) => item.key));
      if (patch.blacklistAdd?.some((item) => !keys.has(`${item.provider}:${item.chatId}`))) {
        setFeedback('部分会话未加入，请检查是否达到 200 个会话的上限。');
      } else setFeedback(label);
      renderState(res);
    } catch {
      setFeedback('无法保存会话排除设置，请重试。');
    } finally {
      blacklistSaving = false;
      renderBlacklist();
    }
  }

  function excludeChats(chats) {
    const blacklistAdd = chats.map(({ provider, chatId, chatName }) => ({ provider, chatId, chatName }));
    return updateBlacklist({ blacklistAdd }, chats.length === 1 ? `已排除「${chats[0].chatName}」。` : `已排除 ${chats.length} 个会话。`);
  }

  function renderSelectionCount(total, pages, blockedCount) {
    const count = byId('blacklistResultCount');
    if (count) count.textContent = [`${total} 个可排除会话`, pages > 1 ? `第 ${candidatePage + 1}/${pages} 页` : '',
      selected.size ? `已勾选 ${selected.size} 个` : '', blockedCount >= 200 ? '已达 200 个上限' : ''].filter(Boolean).join(' · ');
    const add = byId('blacklistAddSelected');
    if (add) {
      add.hidden = !selected.size;
      add.textContent = `排除所选 (${selected.size})`;
      add.disabled = blacklistSaving || !selected.size || blockedCount + selected.size > 200;
    }
    if (byId('blacklistPrev')) byId('blacklistPrev').disabled = candidatePage === 0;
    if (byId('blacklistNext')) byId('blacklistNext').disabled = candidatePage + 1 >= pages;
    if (byId('blacklistPagination')) byId('blacklistPagination').hidden = pages <= 1;
  }

  function renderBlacklist() {
    const chipsEl = byId('blacklistChips');
    const candEl = byId('blacklistCandidates');
    const searchVal = normalizeSearch(byId('blacklistSearchInput')?.value).trim();
    const list = latestState?.blacklist || [];
    const blockedKeys = new Set(list.map((b) => b.key));
    for (const key of blockedKeys) selected.delete(key);
    const savedTitle = byId('blacklistSavedTitle');
    if (savedTitle) savedTitle.textContent = list.length ? `已排除 ${list.length} 个会话` : '已排除';

    if (chipsEl) {
      if (!list.length) {
        const empty = document.createElement('span');
        empty.className = 'hint';
        empty.textContent = '还没有排除任何会话。';
        chipsEl.replaceChildren(empty);
      } else {
        const frag = document.createDocumentFragment();
        for (const item of list) {
          const chip = document.createElement('span');
          chip.className = 'blacklist-chip';
          const pTag = document.createElement('span');
          pTag.className = `platform-pill is-${item.provider === 'wechat' ? 'wx' : 'wa'}`;
          pTag.textContent = item.provider === 'wechat' ? '微信' : 'WhatsApp';
          const text = document.createElement('span');
          text.textContent = item.chatName;
          const rm = document.createElement('button');
          rm.type = 'button';
          rm.className = 'quiet';
          rm.textContent = '移除';
          rm.disabled = blacklistSaving;
          rm.setAttribute('aria-label', `不再排除「${item.chatName}」`);
          rm.onclick = () => updateBlacklist({ blacklistRemoveKey: item.key }, `已移除「${item.chatName}」的排除设置。`);
          chip.append(pTag, text, rm);
          frag.append(chip);
        }
        chipsEl.replaceChildren(frag);
      }
    }

    renderCandidates(searchVal, blockedKeys, list.length, candEl);
  }

  function renderCandidates(searchVal = normalizeSearch(byId('blacklistSearchInput')?.value).trim(),
    blockedKeys = new Set((latestState?.blacklist || []).map((item) => item.key)), blockedCount = blockedKeys.size,
    candEl = byId('blacklistCandidates')) {
    const visible = !!(searchVal || browseAll || candidateKind);
    const picker = byId('blacklistPickerPanel');
    if (picker) picker.hidden = !visible;
    const toggle = byId('blacklistDropdownToggle');
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(visible));
      toggle.textContent = browseAll ? '结束浏览' : '浏览全部';
    }
    if (candEl && visible) {
      const provider = byId('blacklistProvider')?.value;
      const sortByActivity = byId('blacklistSort')?.value === 'latest';
      const filtered = candidateChats
        .filter((c) => !blockedKeys.has(c.key) && (!provider || c.provider === provider)
          && (!candidateKind || c.kind === candidateKind)
          && (!searchVal || fuzzyMatch(searchVal, c.searchText)))
        .sort((left, right) => (sortByActivity ? (right.lastMessageTime || 0) - (left.lastMessageTime || 0) : 0)
          || left.chatName.localeCompare(right.chatName, 'zh-CN'));
      const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
      candidatePage = Math.max(0, Math.min(candidatePage, pages - 1));
      renderSelectionCount(filtered.length, pages, blockedCount);

      if (!filtered.length) {
        const emptyOpt = document.createElement('div');
        emptyOpt.className = 'blacklist-results-empty';
        emptyOpt.textContent = candidateRequest ? '正在读取会话…' : candidateError ? '无法读取会话，请刷新重试。'
          : candidateChats.length ? '没有匹配的可排除会话，试试缩短搜索词或切换筛选。' : '暂无可用会话，请连接微信或 WhatsApp 后刷新。';
        candEl.replaceChildren(emptyOpt);
        return;
      }

      const frag = document.createDocumentFragment();
      for (const c of filtered.slice(candidatePage * PAGE_SIZE, (candidatePage + 1) * PAGE_SIZE)) {
        const row = document.createElement('div');
        row.className = 'blacklist-option';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = selected.has(c.key);
        box.disabled = blacklistSaving || (!box.checked && blockedCount >= 200);
        box.setAttribute('aria-label', `勾选「${c.chatName}」以批量排除`);
        box.onchange = () => {
          if (!box.checked) selected.delete(c.key);
          else if (selected.size + blockedCount < 200) selected.set(c.key, c);
          else box.checked = false;
          renderSelectionCount(filtered.length, pages, blockedCount);
        };

        const left = document.createElement('div');
        left.className = 'blacklist-option-left';
        const pTag = document.createElement('span');
        pTag.className = `platform-pill is-${c.provider === 'wechat' ? 'wx' : 'wa'}`;
        pTag.textContent = c.provider === 'wechat' ? '微信' : 'WhatsApp';
        const name = document.createElement('strong');
        name.textContent = c.chatName;
        const kind = document.createElement('small');
        kind.className = 'hint';
        kind.textContent = conversationGroups(c.provider)[c.kind];
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'quiet blacklist-row-action';
        add.textContent = '排除';
        add.disabled = blacklistSaving || blockedCount >= 200;
        add.setAttribute('aria-label', `排除「${c.chatName}」`);
        add.onclick = () => excludeChats([c]);
        left.append(pTag, name, kind);
        row.append(box, left, add);
        frag.append(row);
      }
      candEl.replaceChildren(frag);
    }
  }

  function renderState(state) {
    if (!state?.ok) return;
    latestState = state;
    const chkAutopilot = byId('chkAssistantAutopilot');
    if (chkAutopilot) chkAutopilot.checked = state.autopilot !== false;
    const initialDays = byId('assistantInitialScanDays');
    if (initialDays && document.activeElement !== initialDays) initialDays.value = String(state.initialScanDays || 3);
    const crossChat = byId('chkAssistantCloudCrossChat');
    if (crossChat) crossChat.checked = state.crossChatCloudAllowed === true;
    const promptInput = byId('customPromptInput');
    if (promptInput && document.activeElement !== promptInput && state.customPrompt) {
      promptInput.value = state.customPrompt;
    }

    const summaryEl = byId('integrationsSummary');
    const authCount = Object.values(state.connectors || {}).filter((c) => c.enabled && c.authorized).length;
    const blCount = (state.blacklist || []).length;
    if (summaryEl) {
      summaryEl.textContent = `${state.autopilot ? '后台实时监听分析已开启' : '后台分析已暂停'} · 已排除 ${blCount} 个黑名单会话 · 已授权 ${authCount} 项外部应用联动。`;
    }

    renderBlacklist();

    for (const [id, conn] of Object.entries(state.connectors || {})) {
      const card = document.querySelector(`[data-connector-card="${id}"]`);
      if (!card) continue;
      const badge = card.querySelector('[data-connector-badge]');
      const meta = card.querySelector('[data-connector-meta]');
      const modeSel = card.querySelector('[data-connector-mode]');
      const targetEl = card.querySelector('[data-connector-target]');
      const authBtn = card.querySelector('[data-connector-auth]');
      const privacyBtn = card.querySelector('[data-connector-privacy]');
      const enabledChk = card.querySelector('[data-connector-enabled]');

      if (badge) {
        if (!conn.supported) { badge.textContent = '仅 macOS'; badge.dataset.state = 'unsupported'; }
        else if (conn.authorized && conn.enabled) { badge.textContent = '已授权并启用'; badge.dataset.state = 'ready'; }
        else if (conn.authorized) { badge.textContent = '已授权（未启用）'; badge.dataset.state = 'paused'; }
        else { badge.textContent = '未授权'; badge.dataset.state = 'idle'; }
      }
      if (enabledChk) {
        enabledChk.checked = !!conn.enabled;
        enabledChk.disabled = !conn.supported || !conn.authorized;
      }
      if (modeSel) {
        modeSel.value = conn.mode || 'approval';
        modeSel.disabled = !conn.supported;
      }
      if (targetEl) {
        if (targetEl.tagName === 'SELECT') {
          if (conn.targetName && ![...targetEl.options].some((o) => o.value === conn.targetName)) {
            targetEl.append(new Option(conn.targetName, conn.targetName));
          }
          if (conn.targetName) targetEl.value = conn.targetName;
          targetEl.disabled = !conn.supported || !conn.authorized;
        } else {
          targetEl.textContent = conn.targetName || '尚未选择本地目录';
        }
      }
      if (authBtn) {
        authBtn.disabled = !conn.supported;
        authBtn.textContent = id === 'markdown'
          ? (conn.targetName ? '更换目录' : '选择目录并授权')
          : (conn.authorized ? '重新检查授权' : '一键授权并连接');
      }
      if (meta) {
        meta.textContent = conn.lastError || (conn.authorized ? `当前目标：${conn.targetName || '系统默认'}` : (conn.supported ? `点击授权以允许 ChatsHub 写入${CONNECTOR_LABELS[id]}` : '当前系统平台不支持此原生应用'));
      }
      if (privacyBtn) {
        privacyBtn.hidden = !(conn.supported && id !== 'markdown' && !conn.authorized && conn.lastError);
      }
    }

    window.syncAssistantConnectorSummary?.(state);
  }

  async function loadCandidates() {
    if (!window.bridge?.connectorsBlacklistCandidates) return;
    if (candidateRequest) return candidateRequest;
    candidateError = false;
    candidateRequest = window.bridge.connectorsBlacklistCandidates().then((res) => {
      if (!res?.ok || !Array.isArray(res.chats)) throw new Error('无法读取会话');
      const rows = new Map();
      for (const chat of res.chats) {
        const key = `${chat.provider}:${chat.chatId}`;
        rows.set(key, { ...chat, key, kind: conversationKind({ id: chat.chatId, isGroup: chat.isGroup }, chat.provider),
          searchText: normalizeSearch(`${chat.chatName} ${chat.chatId}`) });
      }
      candidateChats = [...rows.values()];
      candidatesLoaded = true;
      for (const key of selected.keys()) if (!rows.has(key)) selected.delete(key);
    }).catch(() => { candidateError = true; }).finally(() => { candidateRequest = null; renderCandidates(); });
    renderCandidates();
    return candidateRequest;
  }

  async function loadConnectors() {
    if (!window.bridge?.connectorsStatus) return null;
    const state = await window.bridge.connectorsStatus().catch(() => null);
    if (state?.ok) renderState(state);
    return state;
  }

  function bindHandlers() {
    if (initialized) return;
    initialized = true;
    const panel = document.querySelector('[data-settings-panel="integrations"]');
    if (!panel) return;

    const chkAutopilot = byId('chkAssistantAutopilot');
    if (chkAutopilot) {
      chkAutopilot.onchange = async () => {
        const res = await window.bridge?.connectorsUpdate?.({ autopilot: chkAutopilot.checked });
        if (res?.ok) renderState(res);
      };
    }
    const crossChat = byId('chkAssistantCloudCrossChat');
    if (crossChat) crossChat.onchange = async () => {
      const result = await window.bridge?.connectorsUpdate?.({ crossChatCloudAllowed: crossChat.checked }).catch(() => null);
      renderState(result?.ok ? result : latestState);
    };
    const initialDays = byId('assistantInitialScanDays');
    if (initialDays) initialDays.onchange = async () => {
      const initialScanDays = Number(initialDays.value);
      if (!Number.isInteger(initialScanDays) || initialScanDays < 1 || initialScanDays > 30) {
        initialDays.value = String(latestState?.initialScanDays || 3);
        return;
      }
      const result = await window.bridge?.connectorsUpdate?.({ initialScanDays }).catch(() => null);
      if (!result?.ok) initialDays.value = String(latestState?.initialScanDays || 3);
      renderState(result?.ok ? result : latestState);
    };

    for (const btn of panel.querySelectorAll('[data-prompt-preset]')) {
      btn.onclick = () => {
        if (byId('customPromptInput')) byId('customPromptInput').value = btn.dataset.promptPreset || '';
        if (byId('customPromptNote')) byId('customPromptNote').textContent = '已填入模板，点击「保存提示词规则」后生效。';
      };
    }
    if (byId('btnResetDefaultPrompt')) {
      byId('btnResetDefaultPrompt').onclick = () => {
        const def = latestState?.defaultCustomPrompt || '';
        if (byId('customPromptInput') && def) byId('customPromptInput').value = def;
        if (byId('customPromptNote')) byId('customPromptNote').textContent = '已恢复默认规则，点击「保存提示词规则」后生效。';
      };
    }
    if (byId('btnSaveCustomPrompt')) {
      byId('btnSaveCustomPrompt').onclick = async () => {
        const val = byId('customPromptInput')?.value || '';
        const res = await window.bridge?.connectorsUpdate?.({ customPrompt: val });
        if (res?.ok) {
          renderState(res);
          if (byId('customPromptNote')) byId('customPromptNote').textContent = '已保存，新规则将在后台下次增量分析生效。';
        }
      };
    }

    const searchInput = byId('blacklistSearchInput');
    const toggleBtn = byId('blacklistDropdownToggle');
    const refreshResults = () => {
      candidatePage = 0;
      if (!candidatesLoaded && (browseAll || candidateKind || searchInput?.value.trim())) void loadCandidates();
      else renderCandidates();
    };
    if (searchInput) {
      searchInput.oninput = () => {
        browseAll = false;
        refreshResults();
      };
    }
    if (toggleBtn) {
      toggleBtn.onclick = () => {
        browseAll = !browseAll;
        if (browseAll) {
          if (searchInput) searchInput.value = '';
          candidateKind = '';
          if (byId('blacklistProvider')) byId('blacklistProvider').value = '';
          for (const button of shortcuts) button.setAttribute('aria-pressed', 'false');
        }
        refreshResults();
      };
    }
    const shortcuts = panel.querySelectorAll('[data-blacklist-kind]');
    for (const button of shortcuts) button.onclick = () => {
      const kind = button.dataset.blacklistKind;
      candidateKind = candidateKind === kind ? '' : kind;
      if (candidateKind) browseAll = false;
      for (const option of shortcuts) option.setAttribute('aria-pressed', String(option.dataset.blacklistKind === candidateKind));
      refreshResults();
    };
    if (byId('btnRefreshBlacklistChats')) {
      byId('btnRefreshBlacklistChats').onclick = async () => {
        await loadCandidates();
      };
    }
    for (const id of ['blacklistProvider', 'blacklistSort']) {
      const field = byId(id);
      if (field) field.onchange = refreshResults;
    }
    if (byId('blacklistPrev')) byId('blacklistPrev').onclick = () => { candidatePage--; renderCandidates(); byId('blacklistCandidates').scrollTop = 0; };
    if (byId('blacklistNext')) byId('blacklistNext').onclick = () => { candidatePage++; renderCandidates(); byId('blacklistCandidates').scrollTop = 0; };
    const add = byId('blacklistAddSelected');
    if (add) add.onclick = () => { if (!add.disabled && selected.size) return excludeChats([...selected.values()]); };

    for (const card of panel.querySelectorAll('[data-connector-card]')) {
      const id = card.dataset.connectorCard;
      const authBtn = card.querySelector('[data-connector-auth]');
      const enabledChk = card.querySelector('[data-connector-enabled]');
      const modeSel = card.querySelector('[data-connector-mode]');
      const targetEl = card.querySelector('[data-connector-target]');
      const privacyBtn = card.querySelector('[data-connector-privacy]');
      const meta = card.querySelector('[data-connector-meta]');

      if (authBtn) {
        authBtn.onclick = async () => {
          authBtn.disabled = true;
          try {
            const res = id === 'markdown'
              ? await window.bridge?.connectorsChooseMarkdownDir?.()
              : await window.bridge?.connectorsAuthorize?.(id);
            if (res?.canceled) return;
            if (!res?.ok) {
              if (meta) meta.textContent = res?.error || '授权失败。';
              if (privacyBtn) privacyBtn.hidden = !res?.needsSystemPrivacy;
              return;
            }
            if (targetEl?.tagName === 'SELECT' && Array.isArray(res.targets) && res.targets.length) {
              const prev = res.connectors?.[id]?.targetName || targetEl.value;
              targetEl.replaceChildren(...res.targets.map((name) => new Option(name, name)));
              if (prev && res.targets.includes(prev)) targetEl.value = prev;
            }
            renderState(res);
            if (typeof notifyApp === 'function') notifyApp(`${CONNECTOR_LABELS[id]}已授权连接。`);
          } finally {
            authBtn.disabled = false;
          }
        };
      }
      if (enabledChk) enabledChk.onchange = async () => { const res = await window.bridge?.connectorsUpdate?.({ connector: id, enabled: enabledChk.checked }); if (res?.ok) renderState(res); };
      if (modeSel) modeSel.onchange = async () => { const res = await window.bridge?.connectorsUpdate?.({ connector: id, mode: modeSel.value }); if (res?.ok) renderState(res); };
      if (targetEl?.tagName === 'SELECT') targetEl.onchange = async () => { const res = await window.bridge?.connectorsUpdate?.({ connector: id, targetName: targetEl.value }); if (res?.ok) renderState(res); };
      if (privacyBtn) privacyBtn.onclick = () => void window.bridge?.openPrivacyAutomation?.();
    }
  }

  window.refreshIntegrationsSettings = function refreshIntegrationsSettings() {
    bindHandlers();
    return loadConnectors();
  };

  window.openIntegrationsSettings = function openIntegrationsSettings() {
    if (typeof switchPage === 'function') switchPage('settings');
    document.querySelector('[data-setting="integrations"]')?.click();
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', () => {
      bindHandlers();
      void loadConnectors();
    });
  }
})();
