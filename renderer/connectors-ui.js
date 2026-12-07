(function () {
  'use strict';

  const byId = (id) => typeof document !== 'undefined' ? document.getElementById(id) : null;
  let initialized = false;
  let latestState = null;

  const CONNECTOR_LABELS = {
    calendar: 'Apple 日历',
    reminders: 'Apple 提醒事项',
    notes: 'Apple 备忘录',
    markdown: 'Markdown / Obsidian 目录',
  };

  function renderState(state) {
    if (!state?.ok) return;
    latestState = state;
    const chkAutopilot = byId('chkAssistantAutopilot');
    if (chkAutopilot) chkAutopilot.checked = state.autopilot !== false;
    const summaryEl = byId('integrationsSummary');
    const authCount = Object.values(state.connectors || {}).filter((c) => c.enabled && c.authorized).length;
    if (summaryEl) {
      summaryEl.textContent = authCount
        ? `已授权 ${authCount} 项外部应用联动 · ${state.autopilot ? '后台自主思考已开启' : '仅手动思考'}`
        : '尚未连接外部应用；完成一次授权后，智能工作台可一键批准或按策略自动写入。';
    }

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
        if (!conn.supported) {
          badge.textContent = '仅 macOS';
          badge.dataset.state = 'unsupported';
        } else if (conn.authorized && conn.enabled) {
          badge.textContent = '已授权并启用';
          badge.dataset.state = 'ready';
        } else if (conn.authorized) {
          badge.textContent = '已授权（未启用）';
          badge.dataset.state = 'paused';
        } else {
          badge.textContent = '未授权';
          badge.dataset.state = 'idle';
        }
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

      if (enabledChk) {
        enabledChk.onchange = async () => {
          const res = await window.bridge?.connectorsUpdate?.({ connector: id, enabled: enabledChk.checked });
          if (res?.ok) renderState(res);
        };
      }

      if (modeSel) {
        modeSel.onchange = async () => {
          const res = await window.bridge?.connectorsUpdate?.({ connector: id, mode: modeSel.value });
          if (res?.ok) renderState(res);
        };
      }

      if (targetEl?.tagName === 'SELECT') {
        targetEl.onchange = async () => {
          const res = await window.bridge?.connectorsUpdate?.({ connector: id, targetName: targetEl.value });
          if (res?.ok) renderState(res);
        };
      }

      if (privacyBtn) {
        privacyBtn.onclick = () => void window.bridge?.openPrivacyAutomation?.();
      }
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
