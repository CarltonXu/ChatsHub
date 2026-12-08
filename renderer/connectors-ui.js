(function () {
  'use strict';

  const byId = (id) => typeof document !== 'undefined' ? document.getElementById(id) : null;
  let initialized = false;
  let latestState = null;
  let candidateChats = [];
  let dropdownOpen = false;
  let candidatePage = 0;
  let candidateRequest;
  let blacklistSaving = false;
  const selected = new Map();
  const PAGE_SIZE = 50;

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

  function setDropdownOpen(next) {
    dropdownOpen = !!next;
    const candEl = byId('blacklistPickerPanel');
    const toggleBtn = byId('blacklistDropdownToggle');
    if (candEl) candEl.hidden = !dropdownOpen;
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', String(dropdownOpen));
      toggleBtn.textContent = dropdownOpen ? '收起列表 ▴' : '选择会话 ▾';
    }
    if (dropdownOpen) renderBlacklist();
  }

  function renderSelectionCount(total, pages, blockedCount) {
    const count = byId('blacklistResultCount');
    if (count) count.textContent = `匹配 ${total} 项 · 第 ${candidatePage + 1}/${pages} 页 · 待加入 ${selected.size} 项（剩余 ${Math.max(0, 200 - blockedCount)} 个名额）`;
    const add = byId('blacklistAddSelected');
    if (add) {
      add.textContent = selected.size ? `加入所选 (${selected.size})` : '加入所选';
      add.disabled = blacklistSaving || !selected.size || blockedCount + selected.size > 200;
    }
    if (byId('blacklistPrev')) byId('blacklistPrev').disabled = candidatePage === 0;
    if (byId('blacklistNext')) byId('blacklistNext').disabled = candidatePage + 1 >= pages;
  }

  function renderBlacklist() {
    const chipsEl = byId('blacklistChips');
    const candEl = byId('blacklistCandidates');
    const searchVal = normalizeSearch(byId('blacklistSearchInput')?.value).trim();
    const list = latestState?.blacklist || [];
    const blockedKeys = new Set(list.map((b) => b.key));

    if (chipsEl) {
      if (!list.length) {
        const empty = document.createElement('span');
        empty.className = 'hint';
        empty.textContent = '暂无排除会话。可在下方筛选并批量加入。';
        chipsEl.replaceChildren(empty);
      } else {
        const frag = document.createDocumentFragment();
        for (const item of list) {
          const chip = document.createElement('span');
          chip.className = 'blacklist-chip';
          const pTag = document.createElement('span');
          pTag.className = `platform-pill is-${item.provider === 'wechat' ? 'wx' : 'wa'}`;
          pTag.textContent = item.provider === 'wechat' ? '微信' : 'WA';
          const text = document.createElement('span');
          text.textContent = item.chatName;
          const rm = document.createElement('button');
          rm.type = 'button';
          rm.className = 'quiet';
          rm.textContent = '×';
          rm.title = '移出黑名单';
          rm.onclick = async () => {
            const res = await window.bridge?.connectorsUpdate?.({ blacklistRemoveKey: item.key });
            if (res?.ok) renderState(res);
          };
          chip.append(pTag, text, rm);
          frag.append(chip);
        }
        chipsEl.replaceChildren(frag);
      }
    }

    if (candEl && dropdownOpen) {
      for (const key of blockedKeys) selected.delete(key);
      const provider = byId('blacklistProvider')?.value;
      const kind = byId('blacklistKind')?.value;
      const days = Number(byId('blacklistActivity')?.value || 0);
      const cutoff = days ? Date.now() / 1000 - days * 86400 : 0;
      const sortByName = byId('blacklistSort')?.value === 'name';
      const filtered = candidateChats
        .filter((c) => !blockedKeys.has(c.key) && (!provider || c.provider === provider)
          && (!kind || c.kind === kind) && (!cutoff || c.lastMessageTime >= cutoff)
          && (!searchVal || fuzzyMatch(searchVal, c.searchText)))
        .sort((left, right) => (sortByName ? 0 : (right.lastMessageTime || 0) - (left.lastMessageTime || 0))
          || left.chatName.localeCompare(right.chatName, 'zh-CN'));
      const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
      candidatePage = Math.max(0, Math.min(candidatePage, pages - 1));
      renderSelectionCount(filtered.length, pages, list.length);

      if (!filtered.length) {
        const emptyOpt = document.createElement('div');
        emptyOpt.className = 'blacklist-dropdown-empty';
        emptyOpt.textContent = candidateChats.length ? '没有匹配的群聊或联系人' : '暂未获取到已连接的微信/WhatsApp 会话，请先连接数据源或点右上角刷新';
        candEl.replaceChildren(emptyOpt);
        return;
      }

      const frag = document.createDocumentFragment();
      for (const c of filtered.slice(candidatePage * PAGE_SIZE, (candidatePage + 1) * PAGE_SIZE)) {
        const row = document.createElement('label');
        row.className = 'blacklist-option';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = selected.has(c.key);
        box.onchange = () => {
          if (!box.checked) selected.delete(c.key);
          else if (selected.size + list.length < 200) selected.set(c.key, c);
          else box.checked = false;
          renderSelectionCount(filtered.length, pages, list.length);
        };

        const left = document.createElement('div');
        left.className = 'blacklist-option-left';
        const pTag = document.createElement('span');
        pTag.className = `platform-pill is-${c.provider === 'wechat' ? 'wx' : 'wa'}`;
        pTag.textContent = c.provider === 'wechat' ? '微信' : 'WA';
        const name = document.createElement('strong');
        name.textContent = c.chatName;
        const kind = document.createElement('small');
        kind.className = 'hint';
        const label = conversationGroups(c.provider)[c.kind];
        kind.textContent = `${label} · ${c.lastMessageTime ? new Date(c.lastMessageTime * 1000).toLocaleDateString('zh-CN') : '无活跃记录'}`;
        left.append(pTag, name, kind);
        row.append(box, left);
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
    candidateRequest = window.bridge.connectorsBlacklistCandidates().then((res) => {
      if (!res?.ok || !Array.isArray(res.chats)) return;
      const rows = new Map();
      for (const chat of res.chats) {
        const key = `${chat.provider}:${chat.chatId}`;
        rows.set(key, { ...chat, key, kind: conversationKind({ id: chat.chatId, isGroup: chat.isGroup }, chat.provider),
          searchText: normalizeSearch(`${chat.chatName} ${chat.chatId}`) });
      }
      candidateChats = [...rows.values()];
      for (const key of selected.keys()) if (!rows.has(key)) selected.delete(key);
      renderBlacklist();
    }).catch(() => {}).finally(() => { candidateRequest = null; });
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

    for (const btn of panel.querySelectorAll('[data-prompt-preset]')) {
      btn.onclick = () => {
        if (byId('customPromptInput')) byId('customPromptInput').value = btn.dataset.promptPreset || '';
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
    const wrapEl = byId('blacklistPickerWrap');
    if (searchInput) {
      searchInput.onfocus = () => {
        if (!candidateChats.length) void loadCandidates();
        setDropdownOpen(true);
      };
      searchInput.oninput = () => {
        candidatePage = 0;
        setDropdownOpen(true);
      };
    }
    if (toggleBtn) {
      toggleBtn.onclick = () => {
        if (!dropdownOpen && !candidateChats.length) void loadCandidates();
        setDropdownOpen(!dropdownOpen);
      };
    }
    document.addEventListener('pointerdown', (e) => {
      if (dropdownOpen && wrapEl && !wrapEl.contains(e.target)) setDropdownOpen(false);
    });
    if (byId('btnRefreshBlacklistChats')) {
      byId('btnRefreshBlacklistChats').onclick = async () => {
        await loadCandidates();
        setDropdownOpen(true);
      };
    }
    for (const id of ['blacklistProvider', 'blacklistKind', 'blacklistActivity', 'blacklistSort']) {
      const field = byId(id);
      if (field) field.onchange = () => { candidatePage = 0; renderBlacklist(); };
    }
    if (byId('blacklistPrev')) byId('blacklistPrev').onclick = () => { candidatePage--; renderBlacklist(); };
    if (byId('blacklistNext')) byId('blacklistNext').onclick = () => { candidatePage++; renderBlacklist(); };
    const add = byId('blacklistAddSelected');
    if (add) add.onclick = async () => {
      if (blacklistSaving || !selected.size) return;
      blacklistSaving = true;
      add.disabled = true;
      try {
        const blacklistAdd = [...selected.values()].map(({ provider, chatId, chatName }) => ({ provider, chatId, chatName }));
        const res = await window.bridge?.connectorsUpdate?.({ blacklistAdd });
        if (!res?.ok) throw new Error('无法保存黑名单，请重试。');
        for (const item of res.blacklist || []) selected.delete(item.key);
        renderState(res);
      } catch (error) {
        if (typeof notifyApp === 'function') notifyApp(error.message || '无法保存黑名单，请重试。');
      } finally {
        blacklistSaving = false;
        renderBlacklist();
      }
    };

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
