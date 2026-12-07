(function () {
  'use strict';

  const byId = (id) => typeof document !== 'undefined' ? document.getElementById(id) : null;
  let initialized = false;
  let latestState = null;
  let candidateChats = [];
  let dropdownOpen = false;

  const CONNECTOR_LABELS = {
    calendar: 'Apple 日历',
    reminders: 'Apple 提醒事项',
    notes: 'Apple 备忘录',
    markdown: 'Markdown / Obsidian 目录',
  };

  function setDropdownOpen(next) {
    dropdownOpen = !!next;
    const candEl = byId('blacklistCandidates');
    const toggleBtn = byId('blacklistDropdownToggle');
    if (candEl) candEl.hidden = !dropdownOpen;
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', String(dropdownOpen));
      toggleBtn.textContent = dropdownOpen ? '收起列表 ▴' : '选择会话 ▾';
    }
  }

  function renderBlacklist() {
    const chipsEl = byId('blacklistChips');
    const candEl = byId('blacklistCandidates');
    const searchVal = (byId('blacklistSearchInput')?.value || '').trim().toLowerCase();
    const list = latestState?.blacklist || [];
    const blockedKeys = new Set(list.map((b) => b.key));

    if (chipsEl) {
      if (!list.length) {
        const empty = document.createElement('span');
        empty.className = 'hint';
        empty.textContent = '暂无排除会话；可通过下方搜索下拉框快速选择微信/WhatsApp 群聊或联系人加入。';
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

    if (candEl) {
      const filtered = candidateChats
        .filter((c) => !searchVal || String(c.chatName || '').toLowerCase().includes(searchVal))
        .slice(0, 60);

      if (!filtered.length) {
        const emptyOpt = document.createElement('div');
        emptyOpt.className = 'blacklist-dropdown-empty';
        emptyOpt.textContent = candidateChats.length ? '没有匹配的群聊或联系人' : '暂未获取到已连接的微信/WhatsApp 会话，请先连接数据源或点右上角刷新';
        candEl.replaceChildren(emptyOpt);
        return;
      }

      const frag = document.createDocumentFragment();
      for (const c of filtered) {
        const key = `${c.provider}:${c.chatId}`;
        const blocked = blockedKeys.has(key);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.role = 'option';
        btn.className = `quiet blacklist-option${blocked ? ' is-blocked' : ''}`;
        btn.setAttribute('aria-selected', String(blocked));

        const left = document.createElement('div');
        left.className = 'blacklist-option-left';
        const pTag = document.createElement('span');
        pTag.className = `platform-pill is-${c.provider === 'wechat' ? 'wx' : 'wa'}`;
        pTag.textContent = c.provider === 'wechat' ? '微信' : 'WA';
        const name = document.createElement('strong');
        name.textContent = c.chatName;
        const kind = document.createElement('small');
        kind.className = 'hint';
        kind.textContent = c.isGroup ? '群聊' : '联系人';
        left.append(pTag, name, kind);

        const action = document.createElement('span');
        action.className = 'blacklist-option-state';
        action.textContent = blocked ? '✓ 已在黑名单（点击移除）' : '+ 加入黑名单';

        btn.append(left, action);
        btn.onclick = async () => {
          const patch = blocked
            ? { blacklistRemoveKey: key }
            : { blacklistAdd: { provider: c.provider, chatId: c.chatId, chatName: c.chatName } };
          const res = await window.bridge?.connectorsUpdate?.(patch);
          if (res?.ok) {
            renderState(res);
            if (typeof notifyApp === 'function') {
              notifyApp(blocked ? `已将「${c.chatName}」移出黑名单。` : `已将「${c.chatName}」加入黑名单。`);
            }
          }
        };
        frag.append(btn);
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
    const res = await window.bridge.connectorsBlacklistCandidates().catch(() => null);
    if (res?.ok && Array.isArray(res.chats)) {
      candidateChats = res.chats;
      renderBlacklist();
    }
  }

  async function loadConnectors() {
    if (!window.bridge?.connectorsStatus) return null;
    const [state] = await Promise.all([
      window.bridge.connectorsStatus().catch(() => null),
      loadCandidates(),
    ]);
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
        setDropdownOpen(true);
        renderBlacklist();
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
