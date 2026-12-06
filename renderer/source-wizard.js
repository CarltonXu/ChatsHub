'use strict';

function createSourceWizard({ document, bridge, onFinish, onSkip }) {
  const $ = id => document.getElementById(id);
  const dialog = $('sourceWizard');
  const panels = [...(dialog.querySelectorAll?.('[data-wizard-panel]') || [])];
  const mac = bridge.platform === 'darwin';
  const win = bridge.platform === 'win32';
  const supportsAutoPlatform = mac || win;
  let panel = 'choose', provider, lastWhatsApp;
  let busy = false, autoKeyBusy = false, canRemember = false;
  let autoKeySupported = supportsAutoPlatform && typeof bridge.wxAutoKey === 'function';
  let denied = false, connected = false;
  let hostEnv = null, checkingEnv = false, keyTab = 'auto';

  const setHidden = (id, value) => {
    const el = $(id);
    if (el) el.hidden = value;
  };
  const setText = (id, value) => {
    const el = $(id);
    if (el) el.textContent = value;
  };
  const toggleClass = (el, cls, active) => {
    el?.classList?.toggle?.(cls, active);
  };
  const setAttr = (el, name, value) => {
    el?.setAttribute?.(name, value);
  };

  const note = (text, isError = false) => {
    const el = $('wizardNote');
    if (!el) return;
    el.textContent = text;
    toggleClass(el, 'is-error', Boolean(text && isError));
  };

  function updateProgress(currentPanel) {
    const progress = $('wizardProgress');
    const bars = [...(progress?.querySelectorAll?.('span') || [])];
    if (!bars.length) return;
    const activeCount = currentPanel === 'choose' ? 1
      : currentPanel === 'account' || currentPanel === 'scan' ? 2
      : 3;
    bars.forEach((bar, index) => toggleClass(bar, 'is-active', index < activeCount));
  }

  function updateAccountDiagnostics({ count = null, discovered = false, hasRuntime = true } = {}) {
    setText('wizardDiagOs', mac ? 'macOS' : win ? 'Windows' : (bridge.platform || '桌面系统'));
    setText('wizardDiagRuntime', !hasRuntime ? '缺少原生组件' : autoKeySupported ? '支持自动取钥 + 密钥直连' : '仅手动填写密钥');
    if (discovered) {
      setText('wizardDiagAccounts', count > 0 ? `已发现 ${count} 个账号` : '未检测到默认目录账号');
    } else {
      setText('wizardDiagAccounts', '尚未扫描');
    }
  }

  function syncAccountCards() {
    const select = $('wizardAccount');
    const cardsHost = $('wizardAccountCards');
    if (!select || !cardsHost || typeof cardsHost.replaceChildren !== 'function') return;
    const buttons = [...(cardsHost.querySelectorAll?.('.tm-account-card') || [])];
    const current = String(select.value || '0');
    buttons.forEach((btn) => {
      const selected = btn.dataset?.accountIndex === current;
      toggleClass(btn, 'is-selected', selected);
      setAttr(btn, 'aria-selected', selected ? 'true' : 'false');
    });
  }

  function renderAccountCards(accounts) {
    const cardsHost = $('wizardAccountCards');
    const select = $('wizardAccount');
    if (!cardsHost || typeof cardsHost.replaceChildren !== 'function' || typeof document.createElement !== 'function') return;
    const nodes = [];
    for (let i = 0; i < accounts.length; i += 1) {
      const card = document.createElement('button');
      if (!card || !('textContent' in card) && typeof card.append !== 'function') break;
      const label = accounts[i] || `账号 ${i + 1}`;
      card.type = 'button';
      card.className = `tm-account-card${i === 0 ? ' is-selected' : ''}`;
      if (card.dataset) card.dataset.accountIndex = String(i);
      setAttr(card, 'role', 'option');
      setAttr(card, 'aria-selected', i === 0 ? 'true' : 'false');

      const avatar = document.createElement('span');
      avatar.className = 'tm-account-avatar';
      avatar.textContent = String(label).trim().charAt(0).toUpperCase() || '微';

      const meta = document.createElement('span');
      meta.className = 'tm-account-meta';
      const title = document.createElement('strong');
      title.textContent = label;
      const sub = document.createElement('small');
      sub.textContent = '已发现本地微信数据目录，点击「继续」检查读取权限';
      meta.append?.(title, sub);

      const badge = document.createElement('span');
      badge.className = 'tm-account-badge';
      badge.textContent = `账号 ${i + 1}`;

      card.append?.(avatar, meta, badge);
      card.onclick = () => {
        if (busy) return;
        if (select) select.value = String(i);
        syncAccountCards();
      };
      nodes.push(card);
    }
    cardsHost.replaceChildren(...nodes);
    if (select) {
      select.onchange = () => syncAccountCards();
    }
  }

  function syncGuideSteps() {
    const steps = mac
      ? [
          ['启动微信并停留在未登录界面', '如已登录请先退出当前账号，此时暂时不要点登录'],
          ['点击下方按钮并在系统弹窗输入密码授权', '仅在当前安装会话中读取派生出的数据库密钥'],
          ['回到微信点击「登录」完成验证', '自动捕获密钥后 ChatsHub 会立即验证并进入工作台'],
        ]
      : [
          ['保持微信停留在未登录界面', '如果微信当前已登录，请先退出当前账号；如未启动，请先打开登录窗口'],
          ['点击下方「自动获取密钥并连接」', 'ChatsHub 将启动本机取钥助手等待登录触发；若提示权限不足，请以管理员身份运行'],
          ['回到微信窗口扫码或点击登录', '捕获密钥后会自动校验所选账号本地数据库并直接进入工作台'],
        ];
    steps.forEach(([title, desc], idx) => {
      setText(`wizardGuideStep${idx + 1}Title`, title);
      setText(`wizardGuideStep${idx + 1}Desc`, desc);
    });
  }

  function describeAutoKey() {
    if (!mac) {
      if (hostEnv?.windowsRuntime?.keyHelperReady === false) {
        return {
          text: '当前安装包缺少 Windows 自动取钥组件（wechat-key.exe / wx_key.dll），请切换上方「已有密钥？手动连接」或重新安装完整版。',
          badgeText: '缺少取钥组件',
          badgeTone: 'warn',
          canRun: false,
          showRecheck: true,
          showPrepareIntel: false,
        };
      }
      if (checkingEnv && !hostEnv) {
        return {
          text: '正在检查 Windows 微信运行状态与取钥组件…',
          badgeText: '检测中',
          badgeTone: 'neutral',
          canRun: true,
          showRecheck: false,
          showPrepareIntel: false,
        };
      }
      if (hostEnv?.host?.clientRunning === false) {
        return {
          text: '当前未检测到微信进程。请先打开微信并停留在未登录界面（若已登录请先退出），然后点击下方按钮并登录微信。',
          badgeText: '未检测到微信',
          badgeTone: 'warn',
          canRun: true,
          showRecheck: true,
          showPrepareIntel: false,
        };
      }
      if (hostEnv?.host?.clientRunning === true) {
        const ver = hostEnv.host.clientVersion ? ` ${hostEnv.host.clientVersion}` : '';
        return {
          text: `已检测到 Windows 微信${ver} 进程。若已停留在未登录界面，点击下方按钮并回到微信点击「登录」即可。`,
          badgeText: `微信${ver} 运行中 · 就绪`,
          badgeTone: 'ready',
          canRun: true,
          showRecheck: true,
          showPrepareIntel: false,
        };
      }
      return {
        text: '请保持微信停留在未登录界面，点击下方按钮并回到微信完成登录即可自动获取密钥。',
        badgeText: 'Windows 自动提取',
        badgeTone: 'ready',
        canRun: true,
        showRecheck: typeof bridge.wxEnvironment === 'function',
        showPrepareIntel: false,
      };
    }
    if (checkingEnv && !hostEnv) {
      return {
        text: '正在检查 macOS SIP 状态与芯片架构…',
        badgeText: '检测中',
        badgeTone: 'neutral',
        canRun: false,
        showRecheck: false,
        showPrepareIntel: false,
      };
    }
    if (hostEnv?.macKeyFlow === 'arch-mismatch') {
      return {
        text: '检测到当前在 Apple 芯片 Mac 上运行 Intel 版本，无法自动提取密钥。请改用 Apple Silicon（arm64）版 ChatsHub，或切换右侧「手动连接」。',
        badgeText: '架构不匹配',
        badgeTone: 'warn',
        canRun: false,
        showRecheck: false,
        showPrepareIntel: false,
      };
    }
    if (hostEnv?.sipStatus === 'enabled') {
      return {
        text: '当前 macOS 系统完整性保护（SIP）已开启，暂不能自动提取微信密钥。\n• 如需自动提取：重启 Mac 进入恢复模式 → 实用工具 → 终端执行 csrutil disable 并重启，然后点击「重新检查环境」；\n• 如已有密钥：可切换上方「已有密钥？手动连接」标签直接输入。',
        badgeText: 'SIP 已开启',
        badgeTone: 'warn',
        canRun: false,
        showRecheck: true,
        showPrepareIntel: false,
      };
    }
    if (hostEnv?.macKeyFlow === 'intel' && hostEnv?.intelRuntime && (!hostEnv.intelRuntime.pythonAvailable || !hostEnv.intelRuntime.fridaAvailable)) {
      return {
        text: 'Intel Mac 首次自动提取密钥需要先准备连接组件（请保持联网）。准备好后，让微信停留在未登录界面即可自动取钥。',
        badgeText: '需准备组件',
        badgeTone: 'warn',
        canRun: false,
        showRecheck: true,
        showPrepareIntel: true,
      };
    }
    const notRunningHint = hostEnv?.host && hostEnv.host.clientRunning === false ? '\n提示：当前未检测到微信运行，请先打开微信并停留在未登录界面。' : '';
    const readyLabel = hostEnv?.sipStatus === 'disabled' ? 'SIP 已关闭 · 就绪' : 'macOS 就绪';
    return {
      text: `请确保微信保持在未登录界面，点击下方按钮并完成系统管理员授权，然后回到微信点击「登录」。${notRunningHint}`,
      badgeText: readyLabel,
      badgeTone: 'ready',
      canRun: true,
      showRecheck: true,
      showPrepareIntel: false,
    };
  }

  function updateControls() {
    setHidden('wizardPermission', !mac || !denied || panel !== 'account');
    setHidden('wizardBack', panel === 'choose' || panel === 'done');
    setHidden('wizardSkip', panel === 'done');

    const isKeyPanel = panel === 'key';
    const showAuto = autoKeySupported && isKeyPanel;
    const activeAutoPane = showAuto && keyTab !== 'manual';

    setHidden('wizardKeyTabs', !showAuto);
    toggleClass($('wizardTabAuto'), 'is-active', activeAutoPane);
    toggleClass($('wizardTabManual'), 'is-active', !activeAutoPane);
    setAttr($('wizardTabAuto'), 'aria-selected', activeAutoPane ? 'true' : 'false');
    setAttr($('wizardTabManual'), 'aria-selected', !activeAutoPane ? 'true' : 'false');

    setHidden('wizardAutoKeyBox', !activeAutoPane);
    setHidden('wizardManualPane', isKeyPanel && showAuto && activeAutoPane);
    setHidden('wizardMacGuideBox', !activeAutoPane || !supportsAutoPlatform);
    if (activeAutoPane && supportsAutoPlatform) syncGuideSteps();

    if (showAuto) {
      const info = describeAutoKey();
      setText('wizardAutoKeyDesc', info.text);
      const badge = $('wizardSipBadge');
      if (badge) {
        badge.hidden = !info.badgeText;
        badge.textContent = info.badgeText || '';
        toggleClass(badge, 'is-ready', info.badgeTone === 'ready');
        toggleClass(badge, 'is-warn', info.badgeTone === 'warn');
      }
      const btn = $('wizardAutoKeyBtn');
      if (btn) btn.disabled = busy || autoKeyBusy || !info.canRun;
      setHidden('wizardRecheckEnv', !info.showRecheck);
      const recheck = $('wizardRecheckEnv');
      if (recheck) recheck.disabled = busy || autoKeyBusy || checkingEnv;
      setHidden('wizardPrepareIntelBtn', !info.showPrepareIntel || typeof bridge.wxInstallIntelRuntime !== 'function');
      const prep = $('wizardPrepareIntelBtn');
      if (prep) prep.disabled = busy || autoKeyBusy || checkingEnv;
    }

    setHidden('wizardAutoCancel', !activeAutoPane || !autoKeyBusy);
    setText(
      'wizardKeyHint',
      showAuto
        ? '仅适用于已通过其他方式获取当前账号 64 位十六进制密钥的用户（不是微信登录密码）。'
        : '请输入 64 位十六进制密钥，不是微信登录密码。ChatsHub 不会自动获取密钥。'
    );
  }

  async function refreshWizardEnv() {
    if (!supportsAutoPlatform || !autoKeySupported || typeof bridge.wxEnvironment !== 'function') return;
    checkingEnv = true;
    updateControls();
    try {
      const report = await bridge.wxEnvironment();
      if (report && typeof report === 'object') hostEnv = report;
    } catch {}
    finally {
      checkingEnv = false;
      if (dialog.open) updateControls();
    }
  }

  function show(next, message = '') {
    panel = next;
    if (next === 'key') {
      keyTab = autoKeySupported ? 'auto' : 'manual';
    }
    if (next === 'account') updateAccountDiagnostics();
    $('wizardKey').value = '';
    for (const item of panels) item.hidden = item.dataset.wizardPanel !== next;
    const [step, title] = {
      choose: ['1 / 3 · 选择来源', '欢迎使用 ChatsHub'],
      account: ['2 / 3 · 环境与账号', '连接微信'],
      key: [autoKeySupported ? '3 / 3 · 获取密钥并连接' : '3 / 3 · 验证连接', autoKeySupported ? '连接微信数据库' : '填写数据库密钥'],
      scan: ['2 / 3 · 手机扫码', '连接 WhatsApp'],
      done: ['3 / 3 · 配置完成', '已连接'],
    }[next];
    setText('sourceWizardStep', step);
    setText('sourceWizardTitle', title);
    updateProgress(next);
    updateControls();
    note(message);
    if (dialog.open) $('sourceWizardTitle').focus();
  }

  async function work(action, error = '操作未完成，请重试。') {
    if (busy || !dialog.open) return;
    busy = true;
    const controls = [...dialog.querySelectorAll('button, input, select')].filter(
      el => !el.disabled && el !== $('wizardAutoCancel') && el !== $('wizardSkip')
    );
    controls.forEach(el => { el.disabled = true; });
    let nextFocus;
    try { nextFocus = await action(); }
    catch { if (!connected) note(error, true); }
    finally {
      busy = false;
      controls.forEach(el => { el.disabled = false; });
      if (dialog.open) updateControls();
      if (dialog.open && nextFocus) nextFocus.focus();
      else if (dialog.open && document.activeElement === document.body) $('sourceWizardTitle').focus();
    }
  }

  function ready(warning) {
    connected = true;
    setText('wizardDoneText', `已验证 ${provider === 'wechat' ? '微信' : 'WhatsApp'} 连接。你也可以稍后在设置里添加另一个来源。`);
    show('done', warning || '');
  }

  function choose(providerName) {
    if (busy) return;
    provider = providerName;
    if (provider === 'wechat') {
      denied = false;
      setHidden('wizardAccountField', true);
      setHidden('wizardNext', true);
      $('wizardAccount').replaceChildren();
      $('wizardAccountCards')?.replaceChildren?.();
      show('account');
    } else if (lastWhatsApp?.state === 'ready' && lastWhatsApp.source !== 'desktop') ready();
    else show('scan');
  }

  dialog.querySelectorAll('[data-wizard-source]').forEach(button => {
    button.onclick = () => choose(button.dataset.wizardSource);
  });

  if ($('wizardTabAuto')) {
    $('wizardTabAuto').onclick = () => {
      if (busy || autoKeyBusy) return;
      keyTab = 'auto';
      note('');
      updateControls();
    };
  }
  if ($('wizardTabManual')) {
    $('wizardTabManual').onclick = () => {
      if (busy || autoKeyBusy) return;
      keyTab = 'manual';
      note('');
      updateControls();
      $('wizardKey')?.focus();
    };
  }

  function accountError(result, fallback) {
    denied = result?.code === 'permission_denied';
    note(
      denied
        ? (mac
          ? '无法读取账号目录。请授权后重新检查；若系统要求，退出并重新打开 ChatsHub。'
          : '无法读取账号目录。请选择当前 Windows 用户有权读取的目录后重试。')
        : result?.error || fallback,
      true
    );
    updateControls();
  }

  function discover(custom) {
    return work(async () => {
      const result = await (custom ? bridge.wxSelect() : bridge.wxDiscover());
      if (result?.canceled) return;
      denied = false;
      const accounts = result?.ok === false || !result?.hasRuntime ? [] : result.accounts || [];
      const choices = accounts.map((label, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        option.textContent = label;
        return option;
      });
      $('wizardAccount').replaceChildren(...choices);
      renderAccountCards(accounts);
      setHidden('wizardAccountField', !choices.length);
      setHidden('wizardNext', !choices.length);
      canRemember = result?.secureStorage === true;
      autoKeySupported = supportsAutoPlatform && typeof bridge.wxAutoKey === 'function' && result?.autoKeySupported !== false;
      updateAccountDiagnostics({ count: choices.length, discovered: true, hasRuntime: result?.hasRuntime !== false });
      if (result?.hasRuntime === false) note('当前安装包缺少微信读取组件，可返回上一步选择 WhatsApp。', true);
      else if (!choices.length) return accountError(result, '未找到本机微信账号，请手动选择数据目录。');
      else note('已找到可选账号。请确认选中账号后点击「检查完成，继续连接」。');
      updateControls();
    });
  }

  $('wizardDiscover').onclick = () => discover(false);
  $('wizardChooseDirectory').onclick = () => discover(true);
  $('wizardNext').onclick = () => work(async () => {
    const result = await bridge.wxCheckPermission(Number($('wizardAccount').value));
    if (!result?.ok) return accountError(result, '未能读取所选账号。');
    denied = false;
    setHidden('wizardRememberField', !canRemember);
    if ($('wizardRemember')) $('wizardRemember').checked = canRemember && autoKeySupported;
    show('key');
    if (supportsAutoPlatform && autoKeySupported) void refreshWizardEnv();
    return autoKeySupported && !$('wizardAutoKeyBtn').disabled ? $('wizardAutoKeyBtn') : $('wizardKey');
  });

  if ($('wizardRecheckEnv')) $('wizardRecheckEnv').onclick = () => void refreshWizardEnv();
  if ($('wizardPrepareIntelBtn')) {
    $('wizardPrepareIntelBtn').onclick = () => work(async () => {
      if (typeof bridge.wxInstallIntelRuntime !== 'function') return;
      note('正在准备 Intel 连接组件，请保持联网…');
      const unsubscribe = typeof bridge.onWxKeyStatus === 'function'
        ? bridge.onWxKeyStatus((ev) => { if (dialog.open && ev?.message) note(ev.message); })
        : () => {};
      try {
        const result = await bridge.wxInstallIntelRuntime();
        if (result?.ok) {
          await refreshWizardEnv();
          note('Intel 连接组件已准备就绪，请点击「自动获取密钥并连接」。');
        } else {
          note(result?.error || '未能准备连接组件，请重试。', true);
        }
      } finally { unsubscribe(); }
    });
  }

  $('wizardPermission').onclick = () => mac && work(async () => {
    const result = await bridge.openFullDiskAccess();
    note(result?.ok ? '完成授权后，返回这里重新检测账号。' : result?.error || '请在系统设置中打开「完全磁盘访问权限」。', !result?.ok);
  });

  if ($('wizardAutoKeyBtn')) {
    $('wizardAutoKeyBtn').onclick = () => work(async () => {
      autoKeyBusy = true;
      updateControls();
      note('正在查找微信进程…');
      const unsubscribe = typeof bridge.onWxKeyStatus === 'function'
        ? bridge.onWxKeyStatus((ev) => { if (autoKeyBusy && dialog.open && ev?.message) note(ev.message); })
        : () => {};
      try {
        const result = await bridge.wxAutoKey(Number($('wizardAccount').value), canRemember && $('wizardRemember').checked);
        if (result?.ok && result.connected) { ready(result.warning); return; }
        if (result?.code === 'permission_denied') { show('account'); accountError(result); return; }
        note(result?.error || '未能自动获取数据库密钥，可尝试手动填写密钥。', true);
      } finally {
        autoKeyBusy = false;
        unsubscribe();
        if (dialog.open) updateControls();
      }
    });
  }

  if ($('wizardAutoCancel')) {
    $('wizardAutoCancel').onclick = () => { if (autoKeyBusy) void bridge.wxAutoKeyCancel?.(); };
  }

  panels.find(p => p.dataset.wizardPanel === 'key').onsubmit = event => {
    event.preventDefault();
    return work(async () => {
      const key = $('wizardKey').value.trim().replace(/^0x/i, '');
      if (!/^[0-9a-f]{64}$/i.test(key)) { note('请输入 64 位十六进制数据库密钥。', true); return; }
      $('wizardKey').value = '';
      note('正在验证数据库…');
      const result = await bridge.wxOpen(Number($('wizardAccount').value), key, canRemember && $('wizardRemember').checked);
      if (result?.ok && result.connected) ready(result.warning);
      else if (result?.code === 'permission_denied') { show('account'); accountError(result); }
      else note(result?.error || '验证未通过，请检查账号与密钥。', true);
    });
  };

  $('wizardScan').onclick = () => work(async () => {
    note('正在打开浏览器…');
    const result = await bridge.waOpenLogin();
    if (!connected) note(result?.ok ? '等待手机扫码并同步会话。' : result?.error || '未能打开扫码窗口，请重试。', !result?.ok);
  });

  $('wizardBack').onclick = () => { if (!busy) show(panel === 'key' ? 'account' : 'choose'); };

  function close(finish) {
    if (autoKeyBusy && !finish) void bridge.wxAutoKeyCancel?.();
    if ((busy && !autoKeyBusy) || !dialog.open || finish !== connected) return;
    $('wizardKey').value = '';
    dialog.close();
    if (finish) onFinish(provider); else onSkip();
  }

  $('wizardFinish').onclick = () => close(true);
  $('wizardSkip').onclick = () => close(false);
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(connected); });

  return {
    open() {
      if (dialog.open) return;
      connected = denied = autoKeyBusy = checkingEnv = false;
      hostEnv = null;
      keyTab = 'auto';
      show('choose');
      dialog.showModal();
      $('sourceWizardTitle').focus();
    },
    update({ whatsapp }) {
      lastWhatsApp = whatsapp;
      if (!dialog.open || panel !== 'scan') return;
      if (whatsapp?.state === 'ready' && whatsapp.source !== 'desktop') ready();
      else if (whatsapp?.startFailure || whatsapp?.state === 'auth_failure') note(whatsapp.startFailure || '登录失败，请重新打开扫码窗口。', true);
    },
  };
}

if (typeof module !== 'undefined') module.exports = { createSourceWizard };
