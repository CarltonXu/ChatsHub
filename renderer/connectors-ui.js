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
    ics: '标准 .ics 日历文件',
    webhook: 'Webhook 机器人联动',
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
        setFeedback('部分会话未加入，请检查是否达到 9999 个会话的上限。');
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
      selected.size ? `已勾选 ${selected.size} 个` : '', blockedCount >= 9999 ? '已达 9999 个上限' : ''].filter(Boolean).join(' · ');
    const add = byId('blacklistAddSelected');
    if (add) {
      add.hidden = !selected.size;
      add.textContent = `排除所选 (${selected.size})`;
      add.disabled = blacklistSaving || !selected.size || blockedCount + selected.size > 9999;
    }
    if (byId('blacklistPrev')) byId('blacklistPrev').disabled = candidatePage === 0;
    if (byId('blacklistNext')) byId('blacklistNext').disabled = candidatePage + 1 >= pages;
    if (byId('blacklistPagination')) byId('blacklistPagination').hidden = pages <= 1;
  }

  function renderChatChipList(container, list, { emptyText, actionText, ariaPrefix, disabled = false, onRemove }) {
    if (!container) return;
    if (!list.length) {
      const empty = document.createElement('span');
      empty.className = 'hint';
      empty.textContent = emptyText;
      container.replaceChildren(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const item of list) {
      const chip = document.createElement('span');
      chip.className = 'blacklist-chip';
      const pTag = document.createElement('span');
      pTag.className = `platform-pill is-${item.provider === 'wechat' ? 'wx' : item.provider === 'mail' ? 'mail' : 'wa'}`;
      pTag.textContent = item.provider === 'wechat' ? '微信' : item.provider === 'mail' ? '邮件' : 'WhatsApp';
      const label = document.createElement('span');
      label.textContent = item.chatName || item.chatId;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'quiet';
      rm.textContent = actionText;
      rm.disabled = disabled;
      rm.setAttribute('aria-label', `${ariaPrefix}「${item.chatName || item.chatId}」`);
      rm.onclick = () => onRemove?.(item);
      chip.append(pTag, label, rm);
      frag.append(chip);
    }
    container.replaceChildren(frag);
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

    renderChatChipList(chipsEl, list, {
      emptyText: '还没有排除任何会话。',
      actionText: '移除',
      ariaPrefix: '不再排除',
      disabled: blacklistSaving,
      onRemove: (item) => updateBlacklist({ blacklistRemoveKey: item.key }, `已移除「${item.chatName}」的排除设置。`),
    });

    renderCandidates(searchVal, blockedKeys, list.length, candEl);
  }

  function renderMissedReplyLists(radar = {}) {
    const mode = radar.mode || 'precision';
    const wlPanel = byId('missedReplyWhitelistPanel');
    if (wlPanel) wlPanel.hidden = mode !== 'whitelist';
    const whitelist = Array.isArray(radar.whitelistChats) ? radar.whitelistChats : [];
    renderChatChipList(byId('missedReplyWhitelistChips'), whitelist, {
      emptyText: '尚未添加白名单会话，请下方搜索或点击「选择会话」添加。',
      actionText: '移除',
      ariaPrefix: '移出白名单',
      onRemove: async (item) => {
        const res = await window.bridge?.connectorsUpdate?.({ missedReplyRadar: { whitelistRemoveKey: item.key } }).catch(() => null);
        if (res?.ok) renderState(res);
      },
    });
    const muted = Array.isArray(radar.mutedChats) ? radar.mutedChats : [];
    const mutedWrap = byId('missedReplyMutedWrap');
    if (mutedWrap) mutedWrap.hidden = !muted.length;
    const mutedTitle = byId('missedReplyMutedTitle');
    if (mutedTitle) mutedTitle.textContent = muted.length ? `已静默防漏提醒的会话（${muted.length}）` : '已静默防漏提醒的会话';
    renderChatChipList(byId('missedReplyMutedChips'), muted, {
      emptyText: '暂无静默会话。',
      actionText: '恢复提醒',
      ariaPrefix: '恢复防漏提醒',
      onRemove: async (item) => {
        const res = await window.bridge?.connectorsUpdate?.({ missedReplyRadar: { muteRemoveKey: item.key } }).catch(() => null);
        if (res?.ok) renderState(res);
      },
    });
    renderWhitelistPicker(whitelist);
  }

  let wlBrowse = false;
  function renderWhitelistPicker(whitelist = latestState?.missedReplyRadar?.whitelistChats || []) {
    const candEl = byId('missedReplyWhitelistCandidates');
    if (!candEl) return;
    const q = normalizeSearch(byId('missedReplyWhitelistSearch')?.value).trim();
    const visible = !!(q || wlBrowse);
    candEl.hidden = !visible;
    if (!visible) return;
    const existingKeys = new Set(whitelist.map((x) => x.key));
    const matches = candidateChats
      .filter((c) => !existingKeys.has(c.key) && (!q || fuzzyMatch(q, c.searchText)))
      .slice(0, 12);
    if (!matches.length) {
      const empty = document.createElement('div');
      empty.className = 'blacklist-results-empty';
      empty.textContent = candidateRequest ? '正在读取会话…' : '未找到可添加的匹配会话。';
      candEl.replaceChildren(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const c of matches) {
      const row = document.createElement('div');
      row.className = 'blacklist-option';
      const left = document.createElement('div');
      left.className = 'blacklist-option-left';
      const pTag = document.createElement('span');
      pTag.className = `platform-pill is-${c.provider === 'wechat' ? 'wx' : 'wa'}`;
      pTag.textContent = c.provider === 'wechat' ? '微信' : 'WhatsApp';
      const name = document.createElement('strong');
      name.textContent = c.chatName;
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'quiet blacklist-row-action';
      add.textContent = '加入白名单';
      add.onclick = async () => {
        const res = await window.bridge?.connectorsUpdate?.({
          missedReplyRadar: { whitelistAdd: { provider: c.provider, chatId: c.chatId, chatName: c.chatName } },
        }).catch(() => null);
        if (res?.ok) renderState(res);
      };
      left.append(pTag, name);
      row.append(left, add);
      frag.append(row);
    }
    candEl.replaceChildren(frag);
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
        box.disabled = blacklistSaving || (!box.checked && blockedCount >= 9999);
        box.setAttribute('aria-label', `勾选「${c.chatName}」以批量排除`);
        box.onchange = () => {
          if (!box.checked) selected.delete(c.key);
          else if (selected.size + blockedCount < 9999) selected.set(c.key, c);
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
        add.disabled = blacklistSaving || blockedCount >= 9999;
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
    const chkDesktopNotify = byId('chkAssistantDesktopNotify');
    if (chkDesktopNotify) chkDesktopNotify.checked = state.desktopNotify === true;
    const initialDays = byId('assistantInitialScanDays');
    if (initialDays && document.activeElement !== initialDays) initialDays.value = String(state.initialScanDays || 3);
    const crossChat = byId('chkAssistantCloudCrossChat');
    if (crossChat) crossChat.checked = state.crossChatCloudAllowed === true;

    const radar = state.missedReplyRadar || {};
    if (byId('chkMissedReplyEnabled')) byId('chkMissedReplyEnabled').checked = radar.enabled !== false;
    if (byId('missedReplyMode')) byId('missedReplyMode').value = radar.mode || 'precision';
    if (byId('missedReplyThresholdHours')) byId('missedReplyThresholdHours').value = String(radar.thresholdHours || 2);
    if (byId('missedReplyMaxAgeHours')) byId('missedReplyMaxAgeHours').value = String(radar.maxAgeHours || 24);
    if (byId('chkMissedReplyPriorInteraction')) byId('chkMissedReplyPriorInteraction').checked = radar.requirePriorInteraction !== false;
    if (byId('chkMissedReplyAiVerify')) byId('chkMissedReplyAiVerify').checked = radar.aiVerify !== false;
    if (byId('chkMissedReplyGroups')) byId('chkMissedReplyGroups').checked = radar.includeGroupsMentioned !== false;
    if (byId('chkMissedReplyAutoSync')) byId('chkMissedReplyAutoSync').checked = radar.autoSyncExternal === true;
    renderMissedReplyLists(radar);

    const bs = state.briefingSchedule || {};
    if (byId('chkBriefingMorningEnabled')) byId('chkBriefingMorningEnabled').checked = bs.morningEnabled === true;
    if (byId('briefingMorningTime') && document.activeElement !== byId('briefingMorningTime')) byId('briefingMorningTime').value = bs.morningTime || '09:00';
    if (byId('chkBriefingEveningEnabled')) byId('chkBriefingEveningEnabled').checked = bs.eveningEnabled === true;
    if (byId('briefingEveningTime') && document.activeElement !== byId('briefingEveningTime')) byId('briefingEveningTime').value = bs.eveningTime || '18:30';
    if (byId('chkBriefingDesktop')) byId('chkBriefingDesktop').checked = bs.channels?.desktop !== false;
    if (byId('chkBriefingWechatBot')) byId('chkBriefingWechatBot').checked = bs.channels?.wechatBot !== false;
    if (byId('chkBriefingWebhook')) byId('chkBriefingWebhook').checked = bs.channels?.webhook === true;
    if (byId('briefingWebhookPanel')) byId('briefingWebhookPanel').hidden = bs.channels?.webhook !== true;
    if (byId('briefingWebhookUrl') && document.activeElement !== byId('briefingWebhookUrl')) byId('briefingWebhookUrl').value = bs.webhookUrl || '';
    if (byId('briefingWebhookFormat')) byId('briefingWebhookFormat').value = bs.webhookFormat || 'auto';
    if (byId('briefingWebhookSecret') && document.activeElement !== byId('briefingWebhookSecret')) {
      byId('briefingWebhookSecret').placeholder = bs.hasWebhookSecret ? '已保存加签 Secret（留空不修改）' : '钉钉/飞书加签 Secret（留空不改）';
    }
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
      if (id === 'webhook') {
        const urlInput = byId('connectorWebhookUrl');
        const fmtSel = byId('connectorWebhookFormat');
        if (urlInput && document.activeElement !== urlInput && conn.targetName) urlInput.value = conn.targetName;
        if (fmtSel && conn.format) fmtSel.value = conn.format;
      }
      if (authBtn) {
        authBtn.disabled = !conn.supported;
        authBtn.textContent = (id === 'markdown' || id === 'ics')
          ? (conn.targetName ? '更换目录' : '选择目录并授权')
          : id === 'webhook'
            ? (conn.authorized ? '重新测试并保存' : '验证连通并授权')
            : (conn.authorized ? '重新检查授权' : '一键授权并连接');
      }
      if (meta) {
        meta.textContent = conn.lastError || (conn.authorized ? `当前目标：${conn.targetName || '系统默认'}` : (conn.supported ? `点击授权以允许 ChatsHub 写入${CONNECTOR_LABELS[id]}` : '当前系统平台不支持此原生应用'));
      }
      if (privacyBtn) {
        privacyBtn.hidden = !(conn.supported && !['markdown', 'ics', 'webhook'].includes(id) && !conn.authorized && conn.lastError);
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
    }).catch(() => { candidateError = true; }).finally(() => { candidateRequest = null; renderCandidates(); renderWhitelistPicker(); });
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
    const panel = document.querySelector('[data-settings-panel="assistant-rules"]')
      || document.querySelector('[data-settings-panel="third-party-sync"]');
    if (!panel) return;

    const chkAutopilot = byId('chkAssistantAutopilot');
    if (chkAutopilot) {
      chkAutopilot.onchange = async () => {
        const res = await window.bridge?.connectorsUpdate?.({ autopilot: chkAutopilot.checked });
        if (res?.ok) renderState(res);
      };
    }
    const chkDesktopNotify = byId('chkAssistantDesktopNotify');
    if (chkDesktopNotify) {
      chkDesktopNotify.onchange = async () => {
        const res = await window.bridge?.connectorsUpdate?.({ desktopNotify: chkDesktopNotify.checked });
        if (res?.ok) renderState(res);
      };
    }
    const crossChat = byId('chkAssistantCloudCrossChat');
    if (crossChat) crossChat.onchange = async () => {
      const result = await window.bridge?.connectorsUpdate?.({ crossChatCloudAllowed: crossChat.checked }).catch(() => null);
      renderState(result?.ok ? result : latestState);
    };

    const saveMissedReply = async () => {
      const mode = byId('missedReplyMode')?.value || 'precision';
      if (mode === 'whitelist' && !candidatesLoaded) void loadCandidates();
      const res = await window.bridge?.connectorsUpdate?.({
        missedReplyRadar: {
          enabled: byId('chkMissedReplyEnabled')?.checked !== false,
          mode,
          thresholdHours: Number(byId('missedReplyThresholdHours')?.value || 2),
          maxAgeHours: Number(byId('missedReplyMaxAgeHours')?.value || 24),
          requirePriorInteraction: byId('chkMissedReplyPriorInteraction')?.checked !== false,
          aiVerify: byId('chkMissedReplyAiVerify')?.checked !== false,
          includeGroupsMentioned: byId('chkMissedReplyGroups')?.checked !== false,
          autoSyncExternal: byId('chkMissedReplyAutoSync')?.checked === true,
        },
      }).catch(() => null);
      if (res?.ok) renderState(res);
    };
    for (const id of [
      'chkMissedReplyEnabled',
      'missedReplyMode',
      'missedReplyThresholdHours',
      'missedReplyMaxAgeHours',
      'chkMissedReplyPriorInteraction',
      'chkMissedReplyAiVerify',
      'chkMissedReplyGroups',
      'chkMissedReplyAutoSync',
    ]) {
      if (byId(id)) byId(id).onchange = () => void saveMissedReply();
    }
    const wlSearch = byId('missedReplyWhitelistSearch');
    if (wlSearch) {
      wlSearch.oninput = () => {
        if (wlSearch.value.trim() && !candidatesLoaded) void loadCandidates();
        renderWhitelistPicker();
      };
    }
    const wlBrowseBtn = byId('btnMissedReplyWhitelistBrowse');
    if (wlBrowseBtn) {
      wlBrowseBtn.onclick = () => {
        wlBrowse = !wlBrowse;
        wlBrowseBtn.textContent = wlBrowse ? '收起列表' : '选择会话';
        if (wlBrowse && !candidatesLoaded) void loadCandidates();
        renderWhitelistPicker();
      };
    }

    const briefingNote = byId('briefingScheduleNote');
    const saveBriefingSchedule = async (includeWebhookFields = false) => {
      try {
        const patch = {
          briefingSchedule: {
            morningEnabled: byId('chkBriefingMorningEnabled')?.checked === true,
            morningTime: byId('briefingMorningTime')?.value || '09:00',
            eveningEnabled: byId('chkBriefingEveningEnabled')?.checked === true,
            eveningTime: byId('briefingEveningTime')?.value || '18:30',
            channels: {
              desktop: byId('chkBriefingDesktop')?.checked !== false,
              wechatBot: byId('chkBriefingWechatBot')?.checked !== false,
              webhook: byId('chkBriefingWebhook')?.checked === true,
            },
            ...(includeWebhookFields ? {
              webhookUrl: byId('briefingWebhookUrl')?.value?.trim() || '',
              webhookFormat: byId('briefingWebhookFormat')?.value || 'auto',
              webhookSecret: byId('briefingWebhookSecret')?.value || '',
            } : {}),
          },
        };
        const res = await window.bridge?.connectorsUpdate?.(patch);
        if (res?.ok) {
          renderState(res);
          if (includeWebhookFields && byId('briefingWebhookSecret')) byId('briefingWebhookSecret').value = '';
          if (briefingNote) briefingNote.textContent = '早晚报推送配置已保存。';
        }
      } catch (e) {
        if (briefingNote) briefingNote.textContent = e?.message || '无法保存早晚报配置，请检查 Webhook 地址格式。';
      }
    };
    for (const id of ['chkBriefingMorningEnabled', 'briefingMorningTime', 'chkBriefingEveningEnabled', 'briefingEveningTime', 'chkBriefingDesktop', 'chkBriefingWechatBot']) {
      if (byId(id)) byId(id).onchange = () => void saveBriefingSchedule(false);
    }
    if (byId('chkBriefingWebhook')) {
      byId('chkBriefingWebhook').onchange = () => {
        if (byId('briefingWebhookPanel')) byId('briefingWebhookPanel').hidden = !byId('chkBriefingWebhook').checked;
        void saveBriefingSchedule(true);
      };
    }
    if (byId('btnSaveBriefingWebhook')) byId('btnSaveBriefingWebhook').onclick = () => void saveBriefingSchedule(true);
    if (byId('btnTestBriefingWebhook')) {
      byId('btnTestBriefingWebhook').onclick = async () => {
        if (briefingNote) briefingNote.textContent = '正在发送 Webhook 测试消息…';
        const res = await window.bridge?.connectorsTestWebhook?.({
          url: byId('briefingWebhookUrl')?.value?.trim() || '',
          format: byId('briefingWebhookFormat')?.value || 'auto',
          secret: byId('briefingWebhookSecret')?.value || '',
        }).catch(() => null);
        if (briefingNote) briefingNote.textContent = res?.ok ? `Webhook 测试成功（格式：${res.format}）。` : (res?.error || 'Webhook 测试失败。');
      };
    }
    for (const [btnId, slot, label] of [['btnTestMorningBriefing', 'morning', '早报'], ['btnTestEveningBriefing', 'evening', '晚报']]) {
      const btn = byId(btnId);
      if (!btn) continue;
      btn.onclick = async () => {
        btn.disabled = true;
        if (briefingNote) briefingNote.textContent = `正在生成并推送${label}…`;
        try {
          const res = await window.bridge?.assistantTriggerBriefingSlot?.(slot);
          if (res?.ok) {
            const parts = [];
            if (res.deliveries?.desktop?.ok) parts.push('桌面通知');
            if (res.deliveries?.wechatBot?.ok) parts.push('微信机器人');
            if (res.deliveries?.webhook?.ok) parts.push('Webhook');
            if (briefingNote) briefingNote.textContent = `${label}已生成並写入任务历史${parts.length ? `（已送达：${parts.join('、')}）` : ''}。`;
          } else if (briefingNote) {
            briefingNote.textContent = res?.error || `${label}发送失败。`;
          }
        } finally {
          btn.disabled = false;
        }
      };
    }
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
              : id === 'ics'
                ? await window.bridge?.connectorsChooseIcsDir?.()
                : id === 'webhook'
                  ? await window.bridge?.connectorsAuthorize?.('webhook', {
                      targetName: byId('connectorWebhookUrl')?.value?.trim() || '',
                      format: byId('connectorWebhookFormat')?.value || 'auto',
                    })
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

  async function refreshTelegramBot() {
    if (!window.bridge?.telegramBot) return null;
    const st = await window.bridge.telegramBot('status').catch(() => null);
    if (!st?.ok) return null;
    const badge = byId('tgBotStatus');
    if (badge) {
      badge.textContent = st.connected ? (st.running ? `@${st.botUsername || 'Bot'} 在线` : '已保存') : '未连接';
      badge.dataset.state = st.connected ? (st.running ? 'ready' : 'paused') : 'idle';
    }
    if (byId('tgBotChatId') && document.activeElement !== byId('tgBotChatId')) byId('tgBotChatId').value = st.allowedChatId || '';
    if (byId('tgBotPush')) byId('tgBotPush').checked = st.push !== false;
    if (byId('btnTgBotSave')) byId('btnTgBotSave').hidden = !st.connected;
    if (byId('btnTgBotTest')) byId('btnTgBotTest').hidden = !st.connected || !st.allowedChatId;
    if (byId('btnTgBotDisconnect')) byId('btnTgBotDisconnect').hidden = !st.connected;
    if (byId('btnTgBotConnect')) byId('btnTgBotConnect').textContent = st.connected ? '更新 Token 并重连' : '连接并启动';
    const logs = byId('tgBotLogs');
    if (logs && Array.isArray(st.events) && st.events.length) {
      logs.replaceChildren(...st.events.slice(0, 8).map((ev) => {
        const li = document.createElement('li');
        li.textContent = `${new Date(ev.at).toLocaleTimeString('zh-CN', { hour12: false })} · ${ev.message}`;
        return li;
      }));
    }
    return st;
  }
  window.refreshTelegramBot = refreshTelegramBot;

  async function refreshMailSource() {
    if (!window.bridge?.mailStatus) return null;
    const st = await window.bridge.mailStatus().catch(() => null);
    if (!st?.ok) return null;
    const badge = byId('mailSourceBadge');
    if (badge) {
      badge.textContent = st.connected ? '已挂载' : '未挂载';
      badge.dataset.state = st.connected ? 'ready' : 'idle';
    }
    if (byId('mailSourceMeta')) {
      byId('mailSourceMeta').textContent = st.connected
        ? `${st.folderPath} · 已解析 ${st.scannedFiles} 个邮件文件，归类 ${st.chatCount} 个主题（${st.messageCount} 封邮件）`
        : '尚未选择本地邮件目录。';
    }
    if (byId('btnMailApiToggle')) {
      byId('btnMailApiToggle').hidden = !st.connected;
      byId('btnMailApiToggle').textContent = st.apiShared ? '收回 API 权限' : '开放 API';
    }
    if (byId('btnMailDisconnect')) byId('btnMailDisconnect').hidden = !st.connected;
    return st;
  }
  window.refreshMailSource = refreshMailSource;

  function bindP2Controls() {
    if (byId('btnExportProfile')) {
      byId('btnExportProfile').onclick = async () => {
        const note = byId('profileMigrationNote');
        if (note) note.textContent = '正在打包导出工作台规则与配置…';
        const res = await window.bridge?.profileExport?.().catch(() => null);
        if (res?.canceled) { if (note) note.textContent = ''; return; }
        if (note) note.textContent = res?.ok ? `已导出配置迁移包：${res.filePath}` : (res?.error || '导出失败。');
      };
    }
    if (byId('btnImportProfile')) {
      byId('btnImportProfile').onclick = async () => {
        const note = byId('profileMigrationNote');
        if (note) note.textContent = '正在导入并校验迁移包…';
        const res = await window.bridge?.profileImport?.().catch(() => null);
        if (res?.canceled) { if (note) note.textContent = ''; return; }
        if (res?.ok) {
          if (res.connectors) renderState(res.connectors);
          const a = res.applied || {};
          if (note) note.textContent = `导入成功：新增排除会话 ${a.blacklistAdded || 0} 个、订阅 ${a.subscriptionsAdded || 0} 条、项目 ${a.projectsAdded || 0} 个（模型与 Webhook 密钥需自行重填）。`;
        } else if (note) {
          note.textContent = res?.error || '导入失败，请确认文件为 ChatsHub 配置迁移包。';
        }
      };
    }
    if (byId('btnTgBotConnect')) {
      byId('btnTgBotConnect').onclick = async () => {
        const fb = byId('tgBotFeedback');
        if (fb) fb.textContent = '正在验证 Bot Token…';
        const res = await window.bridge?.telegramBot?.('connect', {
          token: byId('tgBotToken')?.value?.trim() || '',
          allowedChatId: byId('tgBotChatId')?.value?.trim() || '',
          push: byId('tgBotPush')?.checked !== false,
        }).catch(() => null);
        if (fb) fb.textContent = res?.ok ? `已连接 @${res.botUsername || res.botFirstName}，可向机器人发 /bind 自动绑定当前聊天。` : (res?.error || '连接失败。');
        if (byId('tgBotToken') && res?.ok) byId('tgBotToken').value = '';
        void refreshTelegramBot();
      };
    }
    if (byId('btnTgBotSave')) {
      byId('btnTgBotSave').onclick = async () => {
        const res = await window.bridge?.telegramBot?.('configure', {
          allowedChatId: byId('tgBotChatId')?.value?.trim() || '',
          push: byId('tgBotPush')?.checked !== false,
        }).catch(() => null);
        if (byId('tgBotFeedback')) byId('tgBotFeedback').textContent = res?.ok ? '已保存 Telegram 接收对话与推送设置。' : (res?.error || '保存失败。');
        void refreshTelegramBot();
      };
    }
    if (byId('btnTgBotTest')) {
      byId('btnTgBotTest').onclick = async () => {
        const res = await window.bridge?.telegramBot?.('test').catch(() => null);
        if (byId('tgBotFeedback')) byId('tgBotFeedback').textContent = res?.ok ? '测试通知已发送至绑定的 Telegram 对话。' : (res?.error || '发送失败。');
      };
    }
    if (byId('btnTgBotDisconnect')) {
      byId('btnTgBotDisconnect').onclick = async () => {
        await window.bridge?.telegramBot?.('disconnect').catch(() => null);
        if (byId('tgBotFeedback')) byId('tgBotFeedback').textContent = '已断开并清除 Telegram Bot 凭据。';
        void refreshTelegramBot();
      };
    }
    if (byId('btnMailChooseDir')) {
      byId('btnMailChooseDir').onclick = async () => {
        const btn = byId('btnMailChooseDir');
        if (btn) btn.disabled = true;
        try {
          const res = await window.bridge?.mailChooseDir?.().catch(() => null);
          if (res?.ok) void refreshMailSource();
        } finally {
          if (btn) btn.disabled = false;
        }
      };
    }
    if (byId('btnMailApiToggle')) {
      byId('btnMailApiToggle').onclick = async () => {
        const cur = await window.bridge?.mailStatus?.().catch(() => null);
        await window.bridge?.mailSetApiAccess?.(!(cur?.apiShared === true)).catch(() => null);
        void refreshMailSource();
      };
    }
    if (byId('btnMailDisconnect')) {
      byId('btnMailDisconnect').onclick = async () => {
        await window.bridge?.mailDisconnect?.().catch(() => null);
        void refreshMailSource();
      };
    }
  }

  window.openIntegrationsSettings = function openIntegrationsSettings(tab = 'assistant-rules') {
    if (typeof switchPage === 'function') switchPage('settings');
    document.querySelector(`[data-setting="${tab}"]`)?.click();
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', () => {
      bindHandlers();
      bindP2Controls();
      void loadConnectors();
      void refreshTelegramBot();
      void refreshMailSource();
    });
  }
})();
