'use strict';

function createSourceWizard({ document, bridge, onFinish, onSkip }) {
  const $ = id => document.getElementById(id);
  const dialog = $('sourceWizard');
  const panels = [...(dialog.querySelectorAll?.('[data-wizard-panel]') || [])];
  const mac = bridge.platform === 'darwin';
  const win = bridge.platform === 'win32';
  const supportsAutoPlatform = mac || win;
  const supportsDesktopMode = mac && typeof bridge.setSource === 'function';
  let panel = 'choose', provider, lastWhatsApp;
  let busy = false, autoKeyBusy = false, mediaAutoBusy = false, canRemember = false, wizardRetryElevated = false;
  let autoKeySupported = supportsAutoPlatform && typeof bridge.wxAutoKey === 'function';
  let denied = false, connected = false, desktopDenied = false, waLaunchPending = false;
  let hostEnv = null, checkingEnv = false, keyTab = 'auto', waMode = 'web';
  let mediaConnectionId = null, mediaConfigured = false, mediaResult = null, pendingWxWarning = '';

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

  function describeWebStage(st, launchPending) {
    const empty = {
      step: 0,
      pct: 0,
      tone: 'neutral',
      live: false,
      failed: false,
      badge: '待开启',
      title: '通过本机浏览器扫码连接 WhatsApp',
      desc: '点击下方按钮后，会在独立浏览器窗口中打开官方网页版；扫完码会自动检测并开始同步会话。',
      step3Desc: '扫码后将自动切换到后台保存凭证并初始化最近聊天',
      canFocus: false,
      scanLabel: '打开扫码窗口',
    };
    if (st?.source === 'desktop' && !launchPending) return empty;
    const browser = st?.browser || {};
    const d = browser.diagnostics || {};
    const state = st?.state;
    const stage = browser.stage;
    const progressMsg = st?.progress?.message || '';
    const isFailed = Boolean(st?.startFailure || state === 'auth_failure' || (stage === 'failed' && state !== 'ready'));
    if (isFailed) {
      return {
        step: d.authorized || state === 'authenticated' ? 3 : (d.officialLogin || state === 'qr' ? 2 : 1),
        pct: 35,
        tone: 'warn',
        live: false,
        failed: true,
        badge: '需要重试',
        title: state === 'auth_failure' ? '扫码授权无效或已过期' : '扫码连接遇到异常',
        desc: st?.startFailure || st?.error || '未能完成浏览器登录，请点击下方按钮重新打开扫码窗口。',
        step3Desc: '请重新扫码完成授权同步',
        canFocus: false,
        scanLabel: '重新打开扫码窗口',
      };
    }
    if (state === 'ready' && st?.source !== 'desktop') {
      return {
        step: 4,
        pct: 100,
        tone: 'ready',
        live: false,
        failed: false,
        badge: '已连接',
        title: 'WhatsApp Web 已连接',
        desc: '已完成会话同步，正在进入完成确认。',
        step3Desc: '会话索引与读取服务均已就绪',
        canFocus: false,
        scanLabel: '打开扫码窗口',
      };
    }
    const isSyncing = Boolean(
      state === 'authenticated'
      || stage === 'handoff-background'
      || d.authorized
      || d.browserHandoff
      || d.phase === 'browser-handoff'
      || d.phase === 'sync'
      || (progressMsg && /加载|同步|授权已确认|后台读取/.test(progressMsg) && state !== 'qr' && !d.officialLogin)
    );
    if (isSyncing) {
      const percentMatch = progressMsg.match(/(\d{1,3})\s*%/);
      const parsedPct = percentMatch ? Math.max(62, Math.min(92, Number(percentMatch[1]))) : null;
      const pct = stage === 'handoff-background' ? 90 : parsedPct ?? (state === 'authenticated' ? 78 : 66);
      return {
        step: 3,
        pct,
        tone: 'live',
        live: true,
        failed: false,
        badge: stage === 'handoff-background' ? '切换后台同步中' : '已扫码 · 同步中',
        title: '已捕获登录，正在同步账号会话',
        desc: progressMsg || '已检测到你完成扫码！正在保存会话凭证并切换到后台同步最近聊天，请稍候…',
        step3Desc: stage === 'handoff-background' ? '正在将扫码登录切换至后台服务并载入会话列表…' : '正在验证授权并初始化 WhatsApp Web 会话…',
        canFocus: false,
        scanLabel: '正在同步会话…',
      };
    }
    const isQr = Boolean(state === 'qr' || d.officialLogin || d.needsPairing || stage === 'qr');
    if (isQr) {
      return {
        step: 2,
        pct: d.qrVisible ? 45 : 35,
        tone: 'live',
        live: true,
        failed: false,
        badge: d.qrVisible ? '二维码已就绪 · 请扫码' : '等待扫码',
        title: d.qrVisible ? '请在浏览器窗口中使用手机扫码' : '正在加载官方登录二维码',
        desc: d.qrVisible
          ? '已在独立浏览器显示二维码。打开手机 WhatsApp「已关联设备」扫码，完成后这里会自动识别并显示同步进度。'
          : (progressMsg || '登录窗口已开启，正在等待官方网页显示二维码…'),
        step3Desc: empty.step3Desc,
        canFocus: browser.visible === true || d.officialLogin === true,
        scanLabel: '打开扫码窗口',
      };
    }
    if (launchPending || (stage && stage !== 'awaiting-login')) {
      return {
        step: 1,
        pct: stage === 'page' ? 22 : 12,
        tone: 'live',
        live: true,
        failed: false,
        badge: '正在准备浏览器',
        title: '正在打开官方网页版扫码窗口',
        desc: progressMsg || '正在启动独立浏览器并载入 web.whatsapp.com，请稍候…',
        step3Desc: empty.step3Desc,
        canFocus: browser.visible === true,
        scanLabel: '打开扫码窗口',
      };
    }
    return empty;
  }

  function renderWaWebState() {
    const info = describeWebStage(lastWhatsApp, waLaunchPending);
    setText('wizardWaStageTitle', info.title);
    setText('wizardWaStageDesc', info.desc);
    setText('wizardWaStep3Desc', info.step3Desc);
    setText('wizardWaBadgeText', info.badge);
    const badge = $('wizardWaBadge');
    if (badge) {
      toggleClass(badge, 'is-ready', info.tone === 'ready');
      toggleClass(badge, 'is-warn', info.tone === 'warn');
      toggleClass(badge, 'is-live', info.tone === 'live');
    }
    toggleClass($('wizardWaStateIcon'), 'is-live', info.live);
    const track = $('wizardWaProgressTrack');
    const bar = $('wizardWaProgressBar');
    if (track) {
      toggleClass(track, 'is-running', info.live);
      setAttr(track, 'aria-valuenow', String(info.pct));
    }
    if (bar?.style) bar.style.width = `${info.pct}%`;
    const stepsHost = $('wizardWaSteps');
    const stepItems = [...(stepsHost?.querySelectorAll?.('li') || [])];
    stepItems.forEach((li, index) => {
      const stepNum = index + 1;
      const doneStep = info.step > stepNum || info.step === 4;
      const activeStep = !doneStep && info.step === stepNum;
      toggleClass(li, 'is-done', doneStep);
      toggleClass(li, 'is-active', activeStep && !info.failed);
      toggleClass(li, 'is-failed', activeStep && info.failed);
      toggleClass(li, 'is-pending', info.step > 0 && !doneStep && !activeStep);
      const dot = li.querySelector?.('.tm-step-dot');
      if (dot) dot.textContent = doneStep ? '✓' : activeStep && info.failed ? '!' : String(stepNum);
    });
    const scanBtn = $('wizardScan');
    if (scanBtn) {
      scanBtn.textContent = info.scanLabel;
      scanBtn.disabled = busy || info.step === 3 || info.step === 4;
    }
    setHidden('wizardWaFocus', !info.canFocus || typeof bridge.waFocusLogin !== 'function');
  }

  function renderWaDesktopState() {
    const isDesktopSource = lastWhatsApp?.source === 'desktop';
    const isReady = isDesktopSource && lastWhatsApp?.state === 'ready';
    const needsAccess = desktopDenied || Boolean(isDesktopSource && lastWhatsApp?.permissionDenied);
    const desktopInfo = isDesktopSource ? lastWhatsApp?.desktop : null;
    setText('wizardWaDesktopPath', desktopInfo?.dbPath || '默认应用容器路径');
    setHidden('wizardWaDesktopAccess', !(mac && needsAccess));
    setHidden('wizardWaDesktopDefault', !(desktopInfo?.customDb && typeof bridge.useDefaultDesktopDb === 'function'));
    const connectBtn = $('wizardWaDesktopConnect');
    if (connectBtn) connectBtn.textContent = needsAccess || isDesktopSource ? '重新检测桌面端' : '检测并连接桌面端';
    const badge = $('wizardWaDesktopBadge');
    if (badge) {
      badge.textContent = isReady ? '已连接 · 免解密' : needsAccess ? '等待授权' : '免解密直连';
      toggleClass(badge, 'is-ready', isReady);
      toggleClass(badge, 'is-warn', needsAccess);
    }
    setText(
      'wizardWaDesktopState',
      isReady
        ? '本机数据库可读，可直接进入会话工作台'
        : needsAccess
          ? '需要开启「完全磁盘访问权限」或手动选择数据库文件'
          : (isDesktopSource && lastWhatsApp?.error) || '点击下方「检测并连接桌面端」开始读取（无需密钥）'
    );
  }

  function updateControls() {
    setHidden('wizardPermission', !mac || !denied || panel !== 'account');
    setHidden('wizardBack', panel === 'choose' || panel === 'media' || panel === 'done');
    setHidden('wizardSkip', panel === 'done');

    const isScanPanel = panel === 'scan';
    const showWaDesktop = isScanPanel && supportsDesktopMode;
    const desktopActive = showWaDesktop && waMode === 'desktop';
    setHidden('wizardWaTabs', !showWaDesktop);
    toggleClass($('wizardWaTabWeb'), 'is-active', !desktopActive);
    toggleClass($('wizardWaTabDesktop'), 'is-active', desktopActive);
    setAttr($('wizardWaTabWeb'), 'aria-selected', desktopActive ? 'false' : 'true');
    setAttr($('wizardWaTabDesktop'), 'aria-selected', desktopActive ? 'true' : 'false');
    setHidden('wizardWaWebPane', desktopActive);
    setHidden('wizardWaDesktopPane', !desktopActive);
    if (isScanPanel) {
      if (desktopActive) renderWaDesktopState();
      else renderWaWebState();
    }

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
      setHidden('wizardAutoKeyElevated', !win || !activeAutoPane || autoKeyBusy || !wizardRetryElevated);
      const elevatedBtn = $('wizardAutoKeyElevated');
      if (elevatedBtn) elevatedBtn.disabled = busy || autoKeyBusy || !info.canRun;
      setHidden('wizardRecheckEnv', !info.showRecheck);
      const recheck = $('wizardRecheckEnv');
      if (recheck) recheck.disabled = busy || autoKeyBusy || checkingEnv;
      setHidden('wizardPrepareIntelBtn', !info.showPrepareIntel || typeof bridge.wxInstallIntelRuntime !== 'function');
      const prep = $('wizardPrepareIntelBtn');
      if (prep) prep.disabled = busy || autoKeyBusy || checkingEnv;
    }

    setHidden('wizardAutoCancel', !activeAutoPane || !autoKeyBusy);
    if (panel === 'media') {
      const badge = $('wizardMediaBadge');
      const ok = mediaConfigured;
      const failed = !mediaAutoBusy && !ok && mediaResult && mediaResult.ok === false;
      if (badge) {
        badge.textContent = mediaAutoBusy ? '获取中' : ok ? '已自动配置' : failed ? '待重试' : '检测中';
        toggleClass(badge, 'is-ready', ok);
        toggleClass(badge, 'is-warn', failed);
      }
      setHidden('wizardMediaNext', !ok);
      setHidden('wizardMediaRetry', mediaAutoBusy || ok);
      setHidden('wizardMediaCancel', !mediaAutoBusy);
      setHidden('wizardMediaSkip', ok);
      const retryBtn = $('wizardMediaRetry');
      if (retryBtn) retryBtn.disabled = busy || mediaAutoBusy;
      const nextBtn = $('wizardMediaNext');
      if (nextBtn) nextBtn.disabled = busy || mediaAutoBusy || !ok;
      const cancelBtn = $('wizardMediaCancel');
      if (cancelBtn) cancelBtn.disabled = !mediaAutoBusy;
      const skipBtn = $('wizardMediaSkip');
      if (skipBtn) skipBtn.disabled = ok;
    }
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
      media: ['3 / 3 · 自动配置图片解密', '配置图片解密'],
      scan: [waMode === 'desktop' && supportsDesktopMode ? '2 / 3 · Mac 桌面端（无需解密）' : '2 / 3 · 手机扫码', waMode === 'desktop' && supportsDesktopMode ? '连接 WhatsApp Desktop' : '连接 WhatsApp'],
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
      el => !el.disabled && el !== $('wizardAutoCancel') && el !== $('wizardMediaCancel') && el !== $('wizardMediaSkip') && el !== $('wizardSkip')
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
    waLaunchPending = false;
    const sourceLabel = provider === 'wechat'
      ? '微信'
      : waMode === 'desktop'
        ? 'WhatsApp Desktop 本机数据库'
        : 'WhatsApp Web';
    const mediaSuffix = provider === 'wechat' && typeof bridge.wxMediaAuto === 'function'
      ? (mediaConfigured ? '图片解密密钥已自动配置，聊天图片可直接显示。' : '图片解密暂未配置，可稍后在「设置 → 数据源 → 高级设置 → 图片解密」中自动获取。')
      : '你也可以稍后在设置里添加另一个来源。';
    setText('wizardDoneText', `已验证 ${sourceLabel} 连接。${mediaSuffix}`);
    show('done', warning || '');
  }

  async function performMediaAutoDetect() {
    if (!mediaConnectionId || typeof bridge.wxMediaAuto !== 'function') {
      ready(pendingWxWarning);
      return;
    }
    mediaAutoBusy = true;
    mediaConfigured = false;
    mediaResult = null;
    setHidden('wizardMediaPreviewWrap', true);
    const sample = $('wizardMediaSample');
    if (sample) { sample.hidden = true; sample.removeAttribute?.('src'); }
    setText(
      'wizardMediaDesc',
      mac
        ? '正在扫描本机微信缓存（kvcomm）与图片样本，自动生成并验证图片密钥…'
        : '正在从本机缓存推导图片密钥；若缓存未命中，将自动扫描运行中的微信内存…'
    );
    updateControls();
    const unsubscribe = typeof bridge.onWxMediaKeyStatus === 'function'
      ? bridge.onWxMediaKeyStatus((ev) => {
          if (mediaAutoBusy && dialog.open && ev?.connectionId === mediaConnectionId && ev.message) setText('wizardMediaDesc', ev.message);
        })
      : () => {};
    try {
      const res = await bridge.wxMediaAuto({ connectionId: mediaConnectionId, save: true });
      if (!dialog.open || panel !== 'media') return;
      mediaResult = res;
      if (res?.ok) {
        mediaConfigured = true;
        setText(
          'wizardMediaDesc',
          res.warning
            ? `已自动生成并验证图片密钥（${res.warning}）。`
            : '已自动生成、验证并加密保存图片密钥，聊天中的加密图片可直接查看。'
        );
        if (sample && /^data:image\/(?:png|jpeg|gif|webp);base64,/.test(res.url || '')) {
          sample.src = res.url;
          sample.hidden = false;
          setHidden('wizardMediaPreviewWrap', false);
        }
        note(pendingWxWarning || '');
        return $('wizardMediaNext');
      }
      const errText = res?.error || '未能自动生成图片密钥。请先在微信中打开 1-2 张图片大图后再试。';
      setText('wizardMediaDesc', `${errText}\n如暂不需要查看图片，可点击下方「跳过」。`);
      note('');
      return $('wizardMediaRetry');
    } catch {
      mediaResult = { ok: false };
      if (dialog.open && panel === 'media') {
        setText('wizardMediaDesc', '自动获取图片密钥未完成。请先在微信中打开一张图片后重试，或点击「跳过」。');
      }
      return $('wizardMediaRetry');
    } finally {
      mediaAutoBusy = false;
      unsubscribe();
      if (dialog.open) updateControls();
    }
  }

  async function enterWechatAfterDbConnect(result) {
    mediaConfigured = false;
    mediaResult = null;
    mediaConnectionId = result?.connectionId || null;
    pendingWxWarning = result?.warning || '';
    if (typeof bridge.wxMediaAuto !== 'function') {
      ready(result?.warning);
      return;
    }
    if (!mediaConnectionId && typeof bridge.wxStatus === 'function') {
      try { mediaConnectionId = (await bridge.wxStatus())?.connectionId || null; } catch {}
    }
    if (!mediaConnectionId) {
      ready(result?.warning);
      return;
    }
    if (typeof bridge.wxMediaStatus === 'function') {
      try {
        const st = await bridge.wxMediaStatus(mediaConnectionId, true);
        if (st?.configured && st?.verified) {
          mediaConfigured = true;
          ready(result?.warning);
          return;
        }
      } catch {}
    }
    show('media', result?.warning || '');
    return await performMediaAutoDetect();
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
    } else {
      waMode = 'web';
      waLaunchPending = false;
      desktopDenied = false;
      if (lastWhatsApp?.state === 'ready' && lastWhatsApp.source !== 'desktop') ready();
      else show('scan');
    }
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

  function runWizardAutoKey(elevated = false) {
    return work(async () => {
      autoKeyBusy = true;
      wizardRetryElevated = false;
      updateControls();
      note(elevated ? '正在请求管理员权限以连接微信进程…' : '正在查找微信进程…');
      const unsubscribe = typeof bridge.onWxKeyStatus === 'function'
        ? bridge.onWxKeyStatus((ev) => { if (autoKeyBusy && dialog.open && ev?.message) note(ev.message); })
        : () => {};
      try {
        const accountIdx = Number($('wizardAccount').value);
        const remember = canRemember && $('wizardRemember').checked;
        const result = elevated
          ? await bridge.wxAutoKey(accountIdx, remember, { elevated: true })
          : await bridge.wxAutoKey(accountIdx, remember);
        if (result?.ok && result.connected) {
          autoKeyBusy = false;
          wizardRetryElevated = false;
          return await enterWechatAfterDbConnect(result);
        }
        wizardRetryElevated = !!result?.canRetryElevated;
        if (result?.code === 'permission_denied') { show('account'); accountError(result); return; }
        note(result?.error || '未能自动获取数据库密钥，可尝试手动填写密钥。', true);
      } finally {
        autoKeyBusy = false;
        unsubscribe();
        if (dialog.open) updateControls();
      }
    });
  }

  if ($('wizardAutoKeyBtn')) {
    $('wizardAutoKeyBtn').onclick = () => runWizardAutoKey(false);
  }
  if ($('wizardAutoKeyElevated')) {
    $('wizardAutoKeyElevated').onclick = () => runWizardAutoKey(true);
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
      if (result?.ok && result.connected) return await enterWechatAfterDbConnect(result);
      else if (result?.code === 'permission_denied') { show('account'); accountError(result); }
      else note(result?.error || '验证未通过，请检查账号与密钥。', true);
    });
  };

  if ($('wizardMediaRetry')) {
    $('wizardMediaRetry').onclick = () => work(() => performMediaAutoDetect());
  }
  if ($('wizardMediaCancel')) {
    $('wizardMediaCancel').onclick = () => { if (mediaAutoBusy) void bridge.wxMediaAutoCancel?.(mediaConnectionId); };
  }
  if ($('wizardMediaNext')) {
    $('wizardMediaNext').onclick = () => { if (!mediaAutoBusy) ready(pendingWxWarning); };
  }
  if ($('wizardMediaSkip')) {
    $('wizardMediaSkip').onclick = () => {
      if (mediaAutoBusy) void bridge.wxMediaAutoCancel?.(mediaConnectionId);
      ready(pendingWxWarning);
    };
  }

  if ($('wizardWaTabWeb')) {
    $('wizardWaTabWeb').onclick = () => {
      if (busy) return;
      waMode = 'web';
      setText('sourceWizardStep', '2 / 3 · 手机扫码');
      setText('sourceWizardTitle', '连接 WhatsApp');
      note('');
      updateControls();
      if (lastWhatsApp?.state === 'ready' && lastWhatsApp.source !== 'desktop') ready();
    };
  }
  if ($('wizardWaTabDesktop')) {
    $('wizardWaTabDesktop').onclick = () => {
      if (busy || !supportsDesktopMode) return;
      waMode = 'desktop';
      desktopDenied = Boolean(lastWhatsApp?.source === 'desktop' && lastWhatsApp?.permissionDenied);
      setText('sourceWizardStep', '2 / 3 · Mac 桌面端（无需解密）');
      setText('sourceWizardTitle', '连接 WhatsApp Desktop');
      note('');
      updateControls();
      if (lastWhatsApp?.state === 'ready' && lastWhatsApp.source === 'desktop') ready();
    };
  }

  $('wizardScan').onclick = () => work(async () => {
    waLaunchPending = true;
    renderWaWebState();
    note('正在准备扫码窗口，请在打开的浏览器中完成扫码…');
    if (lastWhatsApp?.source === 'desktop' && typeof bridge.setSource === 'function') {
      const switched = await bridge.setSource('web');
      if (switched && switched.ok === false) {
        waLaunchPending = false;
        renderWaWebState();
        note(switched.error || '未能切换到 WhatsApp Web。', true);
        return;
      }
    }
    const result = await bridge.waOpenLogin();
    if (!result?.ok) waLaunchPending = false;
    if (!connected) {
      renderWaWebState();
      note(result?.ok ? '浏览器已启动，请在官方网页中使用手机扫码；扫完后这里会自动检测并显示同步进度。' : result?.error || '未能打开扫码窗口，请重试。', !result?.ok);
    }
  });

  if ($('wizardWaFocus')) {
    $('wizardWaFocus').onclick = () => work(async () => {
      const res = await bridge.waFocusLogin?.();
      if (!res?.ok) await bridge.waOpenLogin?.();
    });
  }

  async function refreshDesktopStatus() {
    if (typeof bridge.getStatus !== 'function') return lastWhatsApp;
    try {
      const st = await bridge.getStatus();
      if (st && typeof st === 'object') lastWhatsApp = st;
    } catch {}
    return lastWhatsApp;
  }

  async function runDesktopAction(pendingMessage, action) {
    note(pendingMessage);
    desktopDenied = false;
    const result = await action();
    if (result?.canceled) { note(''); return; }
    await refreshDesktopStatus();
    if (lastWhatsApp?.state === 'ready' && lastWhatsApp.source === 'desktop') {
      desktopDenied = false;
      ready();
      return;
    }
    const errText = result?.error || lastWhatsApp?.error || '';
    desktopDenied = Boolean(
      result?.code === 'permission_denied'
      || lastWhatsApp?.permissionDenied
      || /授权|权限|permission/i.test(errText)
    );
    renderWaDesktopState();
    if (desktopDenied) {
      note('没有读取 WhatsApp Desktop 默认目录的权限，请先开启系统「完全磁盘访问权限」，或点击「选择数据库文件…」改选副本。', true);
    } else if (result?.ok === false || errText) {
      note(errText || '未检测到可读的 WhatsApp Desktop 数据库，请确认已在 Mac 安装并登录过 WhatsApp Desktop，或手动选择数据库文件。', true);
    }
  }

  if ($('wizardWaDesktopConnect')) {
    $('wizardWaDesktopConnect').onclick = () => work(() => runDesktopAction(
      '正在检测本机 WhatsApp Desktop 数据库…',
      () => (lastWhatsApp?.source === 'desktop' && typeof bridge.probeDesktop === 'function'
        ? bridge.probeDesktop()
        : bridge.setSource('desktop'))
    ));
  }
  if ($('wizardWaDesktopChoose')) {
    $('wizardWaDesktopChoose').onclick = () => work(() => runDesktopAction(
      '请选择 WhatsApp Desktop 数据库文件（ChatStorage.sqlite）…',
      () => (typeof bridge.chooseDesktopDb === 'function' ? bridge.chooseDesktopDb() : Promise.resolve({ ok: false, error: '当前版本不支持选择数据库文件。' }))
    ));
  }
  if ($('wizardWaDesktopDefault')) {
    $('wizardWaDesktopDefault').onclick = () => work(() => runDesktopAction(
      '正在切回默认数据库路径并检测…',
      () => (typeof bridge.useDefaultDesktopDb === 'function' ? bridge.useDefaultDesktopDb() : bridge.setSource('desktop'))
    ));
  }
  if ($('wizardWaDesktopAccess')) {
    $('wizardWaDesktopAccess').onclick = () => mac && work(async () => {
      const result = await bridge.openFullDiskAccess();
      note(result?.ok ? '完成系统授权后，返回这里点击「重新检测桌面端」。' : result?.error || '请在系统设置中开启「完全磁盘访问权限」。', !result?.ok);
    });
  }

  $('wizardBack').onclick = () => { if (!busy) show(panel === 'key' ? 'account' : 'choose'); };

  function close(finish) {
    if (autoKeyBusy && !finish) void bridge.wxAutoKeyCancel?.();
    if (mediaAutoBusy) void bridge.wxMediaAutoCancel?.(mediaConnectionId);
    if ((busy && !autoKeyBusy && !mediaAutoBusy) || !dialog.open || finish !== connected) return;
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
      connected = denied = desktopDenied = autoKeyBusy = mediaAutoBusy = mediaConfigured = checkingEnv = waLaunchPending = wizardRetryElevated = false;
      hostEnv = null;
      mediaConnectionId = mediaResult = null;
      pendingWxWarning = '';
      keyTab = 'auto';
      waMode = 'web';
      setText('wizardWaChooseTitle', supportsDesktopMode ? 'WhatsApp · 网页扫码 / 桌面库' : 'WhatsApp · 网页扫码');
      setText(
        'wizardWaChooseDesc',
        supportsDesktopMode
          ? '支持浏览器扫码同步；也可免解密直连 Mac 版 WhatsApp 本地数据库'
          : '使用本机浏览器打开官方网页版并扫码同步最近对话'
      );
      show('choose');
      dialog.showModal();
      $('sourceWizardTitle').focus();
    },
    update({ whatsapp }) {
      lastWhatsApp = whatsapp;
      if (!dialog.open || panel !== 'scan') return;
      if (waMode === 'desktop') {
        desktopDenied = Boolean(whatsapp?.source === 'desktop' && whatsapp?.permissionDenied);
        renderWaDesktopState();
        if (whatsapp?.state === 'ready' && whatsapp.source === 'desktop') {
          ready();
        } else if (whatsapp?.source === 'desktop' && whatsapp?.error) {
          note(whatsapp.error, true);
        }
        return;
      }
      if (whatsapp?.source !== 'desktop' && ((whatsapp?.state && whatsapp.state !== 'init') || (whatsapp?.browser?.stage && whatsapp.browser.stage !== 'awaiting-login'))) {
        waLaunchPending = false;
      }
      renderWaWebState();
      if (whatsapp?.state === 'ready' && whatsapp.source !== 'desktop') {
        ready();
      } else if (whatsapp?.source !== 'desktop') {
        if (whatsapp?.startFailure || whatsapp?.state === 'auth_failure') {
          note(whatsapp.startFailure || whatsapp.error || '登录失败，请重新打开扫码窗口。', true);
        } else if (whatsapp?.state === 'authenticated' || whatsapp?.browser?.diagnostics?.authorized || whatsapp?.browser?.diagnostics?.browserHandoff) {
          note(whatsapp?.progress?.message || '已捕获扫码登录，正在同步会话列表，请稍候…');
        } else if (whatsapp?.state === 'qr' || whatsapp?.browser?.diagnostics?.officialLogin) {
          note('二维码已就绪，请在浏览器窗口中使用手机扫码。');
        } else if (whatsapp?.progress?.message && waLaunchPending) {
          note(whatsapp.progress.message);
        }
      }
    },
  };
}

if (typeof module !== 'undefined') module.exports = { createSourceWizard };
