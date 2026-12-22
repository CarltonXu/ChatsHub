'use strict';

let wechatSidebarAccount, ensureWechatConversations, concealWechatDbKey, concealWechatImageAes, showWechatStorageEvidence, stopWechatVoice;

function bindWechat() {
  if (!window.bridge.wxStatus) return;
  const wx = $('wxWorkspace'), list = $('wxChats'), stream = $('wxMessages'), stack = $('wxMessageStack');
  const edge = bindLatestMessageEdge(stream, stack, updateLatestJump, () => !loadingThread && !historyWindow);
  let status, loadedConnection, chatLoad, retryOffset, sourceRun = 0, messageRun = 0, selected, nextMessage, seen = new Map(), changing = false;
  const threadCache = new Map();
  const wxGroupCountCache = new Map();
  function renderWxSubtitle(chat, count = null, customLabel = null) {
    const el = $('wxThreadSubtitle');
    if (!el) return;
    if (customLabel) {
      el.classList.remove('thread-subtitle-group');
      el.textContent = customLabel;
      return;
    }
    const isGroup = !!chat?.isGroup;
    const sessionLabels = { official_accounts: '微信 · 公众号', service_accounts: '微信 · 服务号', service_notifications: '微信 · 服务通知', minimized_groups: '微信 · 折叠会话' };
    const label = isGroup ? '微信 · 群聊' : sessionLabels[chat?.sessionKind] || '微信 · 本机记录';
    if (window.chatshubShared?.renderThreadSubtitle) {
      window.chatshubShared.renderThreadSubtitle(el, { isGroup, count, label });
      return;
    }
    el.textContent = isGroup && Number.isInteger(count) && count > 0 ? `${count} 人 · ${label}` : label;
  }
  async function hydrateWxGroupHeader(chat, connection) {
    if (!chat?.isGroup) {
      renderWxSubtitle(chat, null);
      return;
    }
    const key = `${connection || ''}:${chat.id}`;
    const cached = wxGroupCountCache.get(key);
    renderWxSubtitle(chat, cached || null);
    if (cached != null || !connection || !window.bridge?.wxGroupMembers) return;
    const r = await window.bridge.wxGroupMembers({ chatId: chat.id, connectionId: connection }).catch(() => null);
    if (!r?.ok || !Array.isArray(r.members) || !r.members.length) return;
    wxGroupCountCache.set(key, r.members.length);
    if (selected?.id === chat.id && status?.connectionId === connection) {
      renderWxSubtitle(chat, r.members.length);
    }
  }
  let historyWindow=false;
  let profile, profileRequest, loadingThread = false, liveTimer, liveRunning = false, liveQueued = false;
  let liveDelay=350, liveCanRetry=false, liveListTimer, liveFailures=0;
  const mediaCache=createWechatPreviewCache(), avatarLoads=new Map(), avatarNodes=new Map();
  const sameWxChatRow = (a, b) => !!a && !!b && a.id === b.id && a.name === b.name && !!a.isGroup === !!b.isGroup
    && (a.unreadCount || 0) === (b.unreadCount || 0) && (a.lastMessageTime || 0) === (b.lastMessageTime || 0)
    && (a.lastMessageId || null) === (b.lastMessageId || null) && (a.avatarUrl || null) === (b.avatarUrl || null)
    && a.lastMessageKey === b.lastMessageKey && a.lastMessageIdentity === b.lastMessageIdentity && a.lastMessageServerIdentity === b.lastMessageServerIdentity
    && (a.lastMessage?.body || '') === (b.lastMessage?.body || '') && (a.lastMessage?.type || null) === (b.lastMessage?.type || null)
    && !!a.lastMessage?.fromMe === !!b.lastMessage?.fromMe && (a.lastMessage?.senderName || null) === (b.lastMessage?.senderName || null);
  let pendingAvatars=new Set(),avatarRequest,avatarRevision=0,mediaRevision=0;
  let sharing = false;
  function renderApiAccess() {
    const connected = !!status?.connected, shared = connected && status.shared === true;
    renderAccessTag($('wxApiAccessStatus'), shared);
    renderAccessTag($('settingsWxAccess'), shared, 'API ');
    renderAccessAction($('btnSettingsWxShare'), shared, !connected || sharing);
  }
  let access = null, checkingAccess = false, accessRun = 0, verifying = false, verification = null;
  const selectedIndex = () => $('wxAccount').value === '' ? null : Number($('wxAccount').value);
  const keyValue = () => $('wxKey').value.trim().replace(/^0x/i, '');
  const readyToOpen = () => !!(status?.hasRuntime && access?.ok && /^[a-f\d]{64}$/i.test(keyValue()));
  const macDiskSettings = window.bridge.platform === 'darwin';
  const winPlatform = window.bridge.platform === 'win32';
  const autoKeyPlatform = macDiskSettings || winPlatform;
  const autoKeyAvailable = () => autoKeyPlatform && typeof window.bridge.wxAutoKey === 'function' && status?.autoKeySupported !== false;
  $('wxPermission').hidden = $('wxAutoPermission').hidden = !macDiskSettings;
  if (autoKeyPlatform) {
    $('wxModeAutoTitle').textContent = '自动获取密钥';
    $('wxModeAutoHint').textContent = '从微信客户端自动提取并连接';
  }
  let autoBusy = false, autoKeyBusy = false, environmentPassed = false, lastEnvReport = null, winRetryElevated = false;
  function renderSetup() {
    const index = selectedIndex(), key = keyValue(), ready = readyToOpen();
    const canAutoKey = autoKeyAvailable() && !!status?.hasRuntime;
    const states = [
      ['Account', index !== null ? '已选择' : '未选择', index !== null ? 'done' : 'current'],
      ['Permission', checkingAccess ? '检查中…' : access?.ok ? '文件可打开' : access ? '读取未通过' : '待检查', access?.ok ? 'done' : access ? 'error' : index !== null ? 'current' : ''],
      ['Key', /^[a-f\d]{64}$/i.test(key) ? '格式正确' : key ? '格式未完成' : '待填写', /^[a-f\d]{64}$/i.test(key) ? 'done' : access?.ok ? 'current' : ''],
      ['Verify', verifying ? '验证中…' : verification?.failed ? '连接失败' : verification ? '已验证' : status?.connected ? '已有连接' : '未验证', verifying ? 'current' : verification?.failed ? 'error' : status?.connected ? 'done' : ready ? 'current' : ''],
    ];
    for (const [step, label, state] of states) {
      $('wxStep' + step).dataset.state = state;
      $('wxStep' + step + 'State').textContent = label;
    }
    $('wxVerifyNote').textContent = verifying ? '正在打开所选账号的数据库并检查会话…' : verification?.message || '';
    $('wxAccount').disabled = changing || autoKeyBusy || !(status?.accounts?.length);
    $('wxKey').disabled = changing || autoKeyBusy || !access?.ok || !status?.hasRuntime;
    $('wxCheckAccess').disabled = changing || autoKeyBusy || checkingAccess || index === null;
    $('wxOpen').disabled = changing || autoKeyBusy || checkingAccess || !ready;
    const restoring = status?.restoreState === 'connecting';
    $('wxOpen').disabled ||= restoring;
    $('wxManualAutoRow').hidden = !canAutoKey || !(status?.accounts?.length);
    $('wxManualAutoKey').disabled = changing || autoKeyBusy || restoring || !access?.ok || index === null;
    $('wxAutoStepKey').hidden = !canAutoKey;
    $('wxAutoNext').hidden = canAutoKey;
    const autoIndex = $('wxAutoAccount').value === '' ? null : Number($('wxAutoAccount').value);
    const macBlocked = macDiskSettings && lastEnvReport && (lastEnvReport.macKeyFlow === 'arch-mismatch' || lastEnvReport.sipStatus === 'enabled');
    const intelNeedsPrep = macDiskSettings && lastEnvReport?.macKeyFlow === 'intel' && lastEnvReport.intelRuntime && (!lastEnvReport.intelRuntime.pythonAvailable || !lastEnvReport.intelRuntime.fridaAvailable);
    const winHelperMissing = !macDiskSettings && lastEnvReport?.windowsRuntime?.keyHelperReady === false;
    $('wxIntelPrepare').hidden = !intelNeedsPrep || typeof window.bridge.wxInstallIntelRuntime !== 'function';
    $('wxIntelPrepare').disabled = autoBusy || autoKeyBusy || changing;
    $('wxAutoKeyGuideText').textContent = macDiskSettings
      ? (lastEnvReport?.sipStatus === 'enabled'
        ? '当前 macOS 系统完整性保护（SIP）已开启，需先在恢复模式终端执行 csrutil disable 并重启后才能自动获取密钥；如已有密钥，可点击「改用已有密钥」手动输入。'
        : lastEnvReport?.macKeyFlow === 'arch-mismatch'
          ? '当前在 Apple 芯片 Mac 上运行了 Intel 版本，请改用 arm64 安装包，或点击「改用已有密钥」手动输入。'
          : 'macOS 自动提取步骤：1. 启动微信并停留在未登录界面（若已登录请先退出，暂不要点登录）；2. 点击「自动获取密钥并连接」并在系统弹窗中输入开机密码授权；3. 授权后回到微信点击「登录」。')
      : (winHelperMissing
        ? '当前安装包缺少 Windows 自动取钥助手（wechat-key.exe / wx_key.dll），请点击「改用已有密钥」或安装完整版。'
        : lastEnvReport?.host?.clientRunning === false
          ? '当前未检测到微信运行。请先打开 Windows 微信客户端并停留在未登录界面，点击下方「自动获取密钥并连接」后再回到微信登录（若提示权限不足，请以管理员身份运行 ChatsHub）。'
          : '如微信当前已登录，请先退出当前微信账号，让微信停留在未登录界面；点击「自动获取密钥并连接」后，再在微信窗口点击登录。若提示权限不足，请以管理员身份运行 ChatsHub。');
    $('wxAutoAccount').disabled = changing || autoKeyBusy || !(status?.accounts?.length);
    $('wxAutoRemember').disabled = changing || autoKeyBusy;
    const canStartAuto = !(changing || autoBusy || autoKeyBusy || restoring || autoIndex === null || !canAutoKey || !!macBlocked || !!intelNeedsPrep || !!winHelperMissing);
    $('wxAutoKeyStart').disabled = !canStartAuto;
    const elevatedBtn = $('wxAutoKeyElevated');
    if (elevatedBtn) {
      elevatedBtn.hidden = !winPlatform || !winRetryElevated || autoKeyBusy;
      elevatedBtn.disabled = !canStartAuto;
    }
    $('wxAutoKeyCancel').hidden = !autoKeyBusy;
    $('wxAutoKeyCancel').disabled = !autoKeyBusy;
    $('wxAutoSwitchManual').disabled = changing || autoKeyBusy;
    $('wxReconnect').disabled = changing || autoKeyBusy || restoring || !status?.secureStorage;
    $('wxForget').disabled = changing || autoKeyBusy || restoring;
  }
  const present = (s) => {
    const previousStatus = status;
    const restoring = s.restoreState === 'connecting';
    const connectionLabel = s.connected ? '已连接' : restoring ? '正在恢复连接' : s.restoreState === 'failed' ? '自动连接未完成' : '未连接';
    const displayLabel = !s.connected && !restoring && s.restoreState !== 'failed' && s.saved ? '已记住，未连接' : connectionLabel;
    const displayState = s.connected ? 'ready' : restoring ? 'pending' : s.restoreState === 'failed' ? 'failed' : 'idle';
    const accounts = s.accounts || [];
    const oldAccounts = status?.accounts || [];
    const previous = $('wxAccount').value;
    const sameAccounts = accounts.length === oldAccounts.length && accounts.every((label, i) => label === oldAccounts[i]);
    status = s;
    if (previousStatus?.connectionId !== s.connectionId) { profile = null; profileRequest = null; }
    if (typeof renderSidebarAccount === 'function' && !wx.hidden) renderSidebarAccount();
    if (visible() && s.connected) void loadProfile();
    const choices = accounts.map((label,i) => new Option(label, String(i)));
    if (accounts.length !== 1) choices.unshift(new Option('请选择微信账号', ''));
    $('wxAccount').replaceChildren(...choices);
    if (sameAccounts && previous && choices.some((option) => option.value === previous)) $('wxAccount').value = previous;
    const prevAuto = $('wxAutoAccount').value;
    const autoChoices = accounts.map((label,i) => new Option(label, String(i)));
    if (accounts.length !== 1) autoChoices.unshift(new Option('请选择微信账号', ''));
    $('wxAutoAccount').replaceChildren(...autoChoices);
    if (sameAccounts && prevAuto && autoChoices.some((option) => option.value === prevAuto)) $('wxAutoAccount').value = prevAuto;
    $('wxAccountRow').hidden = !accounts.length;
    $('wxAutoAccountRow').hidden = !accounts.length;
    $('wxKeyRow').hidden = !s.hasRuntime || !accounts.length;
    $('wxRememberRow').hidden = !s.secureStorage || !accounts.length;
    $('wxAutoRememberRow').hidden = !s.secureStorage || !accounts.length;
    if ($('wxRememberRow').hidden) $('wxRemember').checked = false;
    if ($('wxAutoRememberRow').hidden) $('wxAutoRemember').checked = false;
    $('wxSavedActions').hidden = !s.saved || !s.hasRuntime;
    $('wxReconnect').hidden = s.connected;
    $('wxSearchAccount').disabled = $('wxChatSearch').disabled = !s.connected;
    $('wxRefreshChats').disabled = !s.connected || !!chatLoad;
    $('wxStatus').textContent = displayLabel;
    $('wxStatus').dataset.state = displayState;
    $('wxConnectionDescription').textContent = s.connected ? '可查看已写入本机数据库的会话。'
      : restoring ? '正在验证已记住的账号与数据库。'
        : s.saved ? '可使用已记住的账号和密钥重新连接。' : '连接前需要选择账号并验证数据库密钥。';
    const hasConnection = !!(s.connected || s.saved);
    const setup = $('wxConnectionSetup');
    if (!previousStatus || hasConnection !== !!(previousStatus.connected || previousStatus.saved) || (s.connected && !previousStatus.connected)) {
      if (hasConnection && setup.contains?.(document.activeElement)) $('wxSetupTitle').focus();
      setup.open = !hasConnection;
    }
    $('wxConnectionSetupTitle').textContent = s.connected ? '更换连接' : hasConnection ? '手动配置连接' : '连接设置';
    $('settingsWxState').textContent = displayLabel;
    $('wxInboxStatus').textContent = connectionLabel;
    $('addedWx').hidden = !s.connected && !s.saved;
    $('addedWxDetail').textContent = displayLabel;
    $('addedWxDetail').dataset.state = displayState;
    $('addedWxApi').hidden = !s.connected;
    $('addedWxApi').textContent = s.shared ? 'API 已开放' : 'API 未开放';
    updateAddedSources();
    $('chatWxDot').className = $('chatWxDotInWx').className = s.connected ? 'dot dot-ok' : restoring ? 'dot dot-wait' : s.restoreState === 'failed' ? 'dot dot-bad' : 'dot dot-idle';
    $('chatWx').title = $('chatWxInWx').title = `微信：${connectionLabel}`;
    $('wxDisconnect').hidden = $('wxBrowse').hidden = !s.connected;
    renderApiAccess();
    renderSetup();
    if (!previousStatus || previousStatus.connectionId !== s.connectionId || previousStatus.connected !== s.connected) {
      clear();
      conversationSourceNotices.reset('wechat');
      renderConversationSourceNotices();
      creds?.resetImageTest(true);
      creds?.resetDbEditor();
      if (s.connected && !visible()) void chats({ quiet: true, light: true });
    }
    if (!s.connected) showChatConnectionNote();
    else ensureWechatConversations?.();
    if (typeof onWechatNavigationStatus === 'function') onWechatNavigationStatus(s);
    if (currentPage === 'api' && (previousStatus?.connectionId !== s.connectionId || previousStatus?.shared !== s.shared)) void refreshApiSources(true);
  };
  function showChatConnectionNote() {
    $('wxChatNote').textContent = status?.restoreState === 'connecting' ? '正在用已保存的账号验证本机数据库…'
      : status?.restoreState === 'failed' ? '自动连接失败，请到「设置 → 数据源」查看原因或重试。'
        : status?.saved ? '微信已断开，可重新连接。' : '尚未连接本机微信账号。';
  }
  async function checkAccess() {
    const index = selectedIndex(), run = ++accessRun, note = $('wxPermissionNote');
    access = null;
    checkingAccess = index !== null;
    renderSetup();
    if (index === null) { note.textContent = '请先选择账号，再检查本机文件读取权限。'; return; }
    if (!window.bridge.wxCheckPermission) { checkingAccess = false; renderSetup(); return; }
    note.textContent = '正在检查所选账号的数据库文件…';
    try {
      const result = await window.bridge.wxCheckPermission(index);
      if (run !== accessRun) return;
      access = result;
      note.textContent = result.ok ? '能以只读方式打开文件；密钥是否正确仍需在连接时验证。'
        : `${result.error}${macDiskSettings && result.code === 'permission_denied' ? ' 请在「完全磁盘访问权限」中授权，重开 ChatsHub 后重试。' : ''}`;
    } catch { if (run === accessRun) { access = { ok: false }; note.textContent = '未能检查文件读取权限，请重试。'; } }
    finally { if (run === accessRun) { checkingAccess = false; renderSetup(); } }
  }
  async function change(action, headline) {
    if (changing) return null;
    changing = true;
    const controls = [...$('wxForm').querySelectorAll('button')].filter((el) => !el.disabled);
    controls.forEach((el) => { el.disabled = true; });
    $('wxNote').textContent = headline;
    try {
      const result = await action(); if (result?.accounts) present(result);
      $('wxNote').textContent = result.error || result.warning || '';
      return result;
    } catch { $('wxNote').textContent = '操作未完成，请重试。'; return null; }
    finally { changing = false; controls.forEach((el) => { el.disabled = false; }); renderSetup(); }
  }
  $('wxPermission').onclick = async () => {
    try {
      const result=await window.bridge.openFullDiskAccess();if(!result?.ok)throw Error();
      $('wxPermissionNote').textContent = '只有读取被拒绝时才需要授权。若修改了权限，请完全退出并重开 ChatsHub，再检查。';
    } catch { $('wxPermissionNote').textContent = '请手动打开「系统设置 → 隐私与安全性 → 完全磁盘访问权限」。'; }
  };
  function showMode(manual) {
    $('wxModeAuto').setAttribute('aria-pressed', String(!manual));
    $('wxModeManual').setAttribute('aria-pressed', String(manual));
    $('wxAutoGuide').hidden = manual;
    $('wxForm').hidden = !manual;
    if (manual && selectedIndex() !== null && !access?.ok) void checkAccess();
    if (!manual) { $('wxKey').value = ''; renderSetup(); }
  }
  $('wxModeAuto').onclick = () => { if (!autoKeyBusy) showMode(false); };
  $('wxModeManual').onclick = () => { if (!autoKeyBusy) showMode(true); };
  $('wxAutoSwitchManual').onclick = () => { if (!autoKeyBusy) { showMode(true); $('wxAccount').focus(); } };
  $('wxAutoAccount').onchange = () => { $('wxAutoKeyNote').textContent = ''; renderSetup(); };
  $('wxAutoPermission').onclick = async () => {
    try { const result=await window.bridge.openFullDiskAccess();if(!result?.ok)throw Error(); $('wxEnvironmentNote').textContent = '如果已更改授权，请完全退出并重开 ChatsHub，再检查一次。'; }
    catch { $('wxEnvironmentNote').textContent = '请手动打开「系统设置 → 隐私与安全性 → 完全磁盘访问权限」。'; }
  };
  async function inspectEnvironment(choose = false) {
    if (autoBusy || changing) return;
    const check = $('wxCheckEnvironment'), chooseDir = $('wxAutoChoose'), next = $('wxAutoNext');
    const note = $('wxEnvironmentNote'), details = $('wxEnvironmentDetails');
    autoBusy = true;
    $('wxModeManual').disabled = true;
    check.disabled = chooseDir.disabled = next.disabled = true;
    try {
      if (choose) {
        const picked = await window.bridge.wxSelect();
        if (picked.canceled) return;
      }
      environmentPassed = false;
      accessRun++; access = null; checkingAccess = false; verification = null; $('wxKey').value = '';
      $('wxEnvironmentState').textContent = '检查中…';
      note.textContent = ''; details.hidden = true;
      const r = await window.bridge.wxEnvironment();
      lastEnvReport = r;
      present(r);
      const host = r.host || {};
      environmentPassed = ['darwin', 'win32'].includes(host.platform) && !!r.hasRuntime && r.layout === 'found';
      const sipLabel = { enabled: '已开启（自动取钥前需关闭）', disabled: '已关闭（支持自动取钥）', custom: '自定义配置', unknown: '未识别' }[r.sipStatus] || '未检测';
      const flowLabel = { 'apple-silicon': 'Apple 芯片原生', intel: 'Intel 原生', 'arch-mismatch': '架构不匹配（请安装 arm64 版）' }[r.macKeyFlow] || '';
      const rows = [
        ['操作系统', host.platform === 'darwin' ? `macOS ${host.version || '版本未识别'}（${host.arch || '架构未识别'}）` : host.platform === 'win32' ? `Windows ${host.version || ''}（${host.arch || '架构未识别'}）` : '系统未识别'],
        ...(host.platform === 'darwin' ? [
          ['SIP 状态', sipLabel],
          ...(flowLabel ? [['运行架构', flowLabel]] : []),
          ...(r.macKeyFlow === 'intel' && r.intelRuntime ? [['Intel 组件', r.intelRuntime.pythonAvailable && r.intelRuntime.fridaAvailable ? '已准备' : '需准备']] : []),
        ] : []),
        ...(host.platform === 'win32' && r.windowsRuntime ? [
          ['自动取钥', r.windowsRuntime.keyHelperReady ? '已就绪（wx_key.dll）' : '缺少取钥组件'],
        ] : []),
        ['微信客户端', host.clientVersion || '标准应用目录未检测到版本'],
        ['微信运行状态', host.clientRunning === true ? '检测到微信进程（自动取钥需停留在未登录界面）' : host.clientRunning === false ? '未检测到微信运行' : '未确认微信正在运行'],
        ['存储路径', r.pathMode === 'custom' ? '手动选择的目录' : '默认微信目录（xwechat_files）'],
        ['数据结构', r.layout === 'found' ? `找到 ${r.accounts.length} 个含账号库的目录，未验证解密` : r.error || '未找到可读账号库'],
        ['读库组件', r.hasRuntime ? '已包含' : '未包含'],
      ];
      details.replaceChildren();
      for (const [name, value] of rows) {
        const dt = document.createElement('dt'), dd = document.createElement('dd');
        dt.textContent = name; dd.textContent = value; details.append(dt, dd);
      }
      details.hidden = false;
      $('wxEnvironmentState').textContent = environmentPassed ? '基础检查通过' : '需处理';
      if (autoKeyAvailable()) {
        $('wxAutoStepEnvironment').dataset.state = environmentPassed ? 'done' : 'current';
        $('wxAutoStepKey').dataset.state = environmentPassed ? 'current' : '';
      }
      note.textContent = !environmentPassed
        ? (r.layout === 'permission_denied' ? '系统拒绝读取。请检查 ChatsHub 的文件访问权限，再重新检查。' : r.error || '请检查系统、读取组件及账号目录。')
        : host.platform === 'darwin' && r.sipStatus === 'enabled'
          ? '已找到账号目录，但 SIP 已开启；关闭 SIP 后可自动取钥，或点击下方「改用已有密钥」手动连接。'
          : host.platform === 'darwin' && r.macKeyFlow === 'arch-mismatch'
            ? '已找到账号目录，但当前在 Apple 芯片上运行了 Intel 版；请改用 arm64 版或手动填写密钥。'
            : (autoKeyAvailable() ? '找到账号目录，请在下方选择账号并点击「自动获取密钥并连接」。' : '找到账号目录，可以继续使用已有密钥连接。');
    } catch { environmentPassed = false; $('wxEnvironmentState').textContent = '检查失败'; note.textContent = '未能完成检查，请重试。'; }
    finally { autoBusy = false; $('wxModeManual').disabled = false; check.disabled = chooseDir.disabled = false; check.textContent = '重新检查'; next.disabled = !environmentPassed; renderSetup(); }
  }
  $('wxCheckEnvironment').onclick = () => void inspectEnvironment();
  $('wxAutoChoose').onclick = () => void inspectEnvironment(true);
  $('wxIntelPrepare').onclick = async () => {
    if (autoBusy || autoKeyBusy || typeof window.bridge.wxInstallIntelRuntime !== 'function') return;
    autoBusy = true;
    $('wxEnvironmentNote').textContent = '正在准备 Intel 连接组件，请保持联网…';
    renderSetup();
    const unsubscribe = typeof window.bridge.onWxKeyStatus === 'function'
      ? window.bridge.onWxKeyStatus((ev) => { if (ev?.message) $('wxEnvironmentNote').textContent = ev.message; })
      : () => {};
    try {
      const result = await window.bridge.wxInstallIntelRuntime();
      if (result?.ok) { autoBusy = false; await inspectEnvironment(); return; }
      $('wxEnvironmentNote').textContent = result?.error || '未能准备 Intel 连接组件，请重试。';
    } finally {
      autoBusy = false;
      unsubscribe();
      renderSetup();
    }
  };
  $('wxAutoNext').onclick = async () => {
    if (!environmentPassed || autoBusy) return;
    if (autoKeyAvailable()) { $('wxAutoKeyStart').focus(); return; }
    showMode(true);
    $('wxAccount').focus();
  };
  async function autoSetupMediaAfterConnect(connectionId, { allowMemoryScan = false, onProgress } = {}) {
    if (!connectionId || typeof window.bridge.wxMediaAuto !== 'function') return null;
    const unsub = typeof onProgress === 'function' && typeof window.bridge.onWxMediaKeyStatus === 'function'
      ? window.bridge.onWxMediaKeyStatus((ev) => { if (ev?.connectionId === connectionId && ev.message) onProgress(ev.message); })
      : () => {};
    try {
      if (typeof window.bridge.wxMediaStatus === 'function') {
        const st = await window.bridge.wxMediaStatus(connectionId, true);
        if (st?.configured && st?.verified) return { ok: true, alreadyConfigured: true };
      }
      const res = await window.bridge.wxMediaAuto({ connectionId, save: true, ...(allowMemoryScan ? {} : { localOnly: true }) });
      if (status?.connectionId !== connectionId) return null;
      if (res?.ok) {
        mediaRevision++;
        mediaCache.clear();
        if (currentPage === 'settings' && !$('wxConfig').hidden && $('wxAdvanced').open) {
          void creds?.refreshMediaSettings(true);
        }
        return { ok: true, saved: res.saved };
      }
      return { ok: false, code: res?.code };
    } catch {
      return null;
    } finally {
      unsub();
    }
  }
  let autoMediaConnectionId = null;
  async function runAutoKeyConnect(index, remember, fromManual = false, elevated = false) {
    if (autoKeyBusy || changing || index === null || !autoKeyAvailable()) return;
    autoKeyBusy = true;
    winRetryElevated = false;
    autoMediaConnectionId = null;
    if (fromManual) { verifying = true; verification = null; }
    $('wxAutoKeyState').textContent = '获取中…';
    $('wxAutoStepKey').dataset.state = 'current';
    $('wxAutoKeyNote').textContent = elevated
      ? '正在请求管理员权限以连接微信进程…'
      : (macDiskSettings ? '正在检查系统环境与微信进程…' : '正在查找微信进程…');
    if (fromManual) $('wxNote').textContent = '正在自动获取密钥并验证数据库…';
    renderSetup();
    const unsubscribe = typeof window.bridge.onWxKeyStatus === 'function'
      ? window.bridge.onWxKeyStatus((ev) => {
          if (!autoKeyBusy || !ev?.message) return;
          $('wxAutoKeyNote').textContent = ev.message;
          if (fromManual) $('wxVerifyNote').textContent = ev.message;
        })
      : () => {};
    try {
      const result = elevated
        ? await window.bridge.wxAutoKey(index, remember, { elevated: true })
        : await window.bridge.wxAutoKey(index, remember);
      if (result?.accounts) present(result);
      const ok = !!result?.ok && !!result?.connected;
      winRetryElevated = !ok && !!result?.canRetryElevated;
      let msg = ok ? (result.warning || '微信账号库已验证，可以打开会话。') : (result?.error || '未能自动获取数据库密钥，请重试。');
      if (ok && result?.connectionId) {
        autoMediaConnectionId = result.connectionId;
        const progressNote = (text) => {
          $('wxAutoKeyNote').textContent = text;
          $('wxNote').textContent = text;
          if (fromManual) $('wxVerifyNote').textContent = text;
        };
        progressNote('数据库已连接，正在自动配置图片解密密钥…');
        const mediaRes = await autoSetupMediaAfterConnect(result.connectionId, { allowMemoryScan: true, onProgress: progressNote });
        autoMediaConnectionId = null;
        if (mediaRes?.ok && !mediaRes.alreadyConfigured) {
          msg = `${msg} 图片密钥已自动获取并验证。`;
        } else if (mediaRes && !mediaRes.ok) {
          msg = `${msg} 如需解密图片，请在下方「高级设置 → 图片解密」中点击自动获取。`;
        }
      }
      $('wxAutoKeyState').textContent = ok ? '已连接' : '未完成';
      $('wxAutoStepKey').dataset.state = ok ? 'done' : 'error';
      $('wxAutoKeyNote').textContent = msg;
      $('wxNote').textContent = msg;
      if (fromManual) verification = { failed: !ok, message: msg };
    } catch {
      const msg = '自动获取密钥未完成，请确认微信仍在运行后重试。';
      $('wxAutoKeyState').textContent = '未完成';
      $('wxAutoStepKey').dataset.state = 'error';
      $('wxAutoKeyNote').textContent = msg;
      $('wxNote').textContent = msg;
      if (fromManual) verification = { failed: true, message: msg };
    } finally {
      autoMediaConnectionId = null;
      autoKeyBusy = false;
      verifying = false;
      unsubscribe();
      renderSetup();
    }
  }
  $('wxAutoKeyStart').onclick = () => {
    const idx = $('wxAutoAccount').value === '' ? null : Number($('wxAutoAccount').value);
    void runAutoKeyConnect(idx, $('wxAutoRemember').checked, false, false);
  };
  if ($('wxAutoKeyElevated')) {
    $('wxAutoKeyElevated').onclick = () => {
      const idx = $('wxAutoAccount').value === '' ? null : Number($('wxAutoAccount').value);
      void runAutoKeyConnect(idx, $('wxAutoRemember').checked, false, true);
    };
  }
  $('wxManualAutoKey').onclick = () => {
    void runAutoKeyConnect(selectedIndex(), $('wxRemember').checked, true, false);
  };
  $('wxAutoKeyCancel').onclick = () => {
    if (!autoKeyBusy) return;
    if (autoMediaConnectionId) void window.bridge.wxMediaAutoCancel?.(autoMediaConnectionId);
    else void window.bridge.wxAutoKeyCancel?.();
  };
  $('wxCheckAccess').onclick = () => void checkAccess();
  function changeAccount() {
    $('wxKey').value = '';
    verification = null;
    return checkAccess();
  }
  $('wxAccount').onchange = () => void changeAccount();
  $('wxKey').oninput = () => { verification = null; renderSetup(); };
  async function chooseAccounts(action, message) {
    if (changing) return;
    accessRun++; access = null; checkingAccess = false; verification = null;
    const result = await change(action, message);
    if (result?.ok === false) {
      access = result;
      $('wxPermissionNote').textContent = result.error;
      renderSetup();
    } else if (result) await changeAccount();
  }
  $('wxSelect').onclick = () => chooseAccounts(() => window.bridge.wxSelect(), '请选择微信数据目录…');
  $('wxDiscover').onclick = () => chooseAccounts(() => window.bridge.wxDiscover(), '正在检查默认微信数据目录…');
  async function verify(action, headline, manual = false) {
    if (changing) return;
    if (manual) { verifying = true; verification = null; renderSetup(); }
    try {
      const result = await change(action, headline);
      let message = result?.ok ? result.warning || '微信账号库已验证，可以打开会话。'
        : result?.error || '未能完成验证，请重试。';
      if (result?.ok && result?.connectionId) {
        const mediaRes = await autoSetupMediaAfterConnect(result.connectionId);
        if (mediaRes?.ok && !mediaRes.alreadyConfigured) {
          message = `${message} 图片密钥已自动获取并验证。`;
        } else if (mediaRes && !mediaRes.ok) {
          message = `${message} 如需解密图片，请在下方「高级设置 → 图片解密」中点击自动获取。`;
        }
      }
      if (manual) verification = { failed: !result?.ok, message };
      $('wxNote').textContent = message;
    } finally { verifying = false; renderSetup(); }
  }
  $('wxForm').onsubmit = async (e) => {
    e.preventDefault();
    if (changing || !readyToOpen()) return;
    const index = selectedIndex(), key = keyValue();
    $('wxKey').value = '';
    await verify(() => window.bridge.wxOpen(index, key, $('wxRemember').checked), '正在用所选账号的密钥验证数据库…', true);
  };
  $('wxReconnect').onclick = () => verify(() => window.bridge.wxReconnect(), '正在验证已记住的账号…');
  $('wxForget').onclick = async () => { if (await confirmAction({ title: '忘记微信配置', message: '清除保存的密钥和账号路径？', detail: '不会删除微信数据，也不会断开当前连接。', confirmText: '清除配置', danger: true })) { const res = await change(() => window.bridge.wxForget(), '正在清除…'); if (res && !res.saved && typeof onWechatForgotten === 'function') onWechatForgotten(); } };
  function filterRows(container, input) {
    const q = input.value.trim().toLocaleLowerCase();
    let count = 0;
    for (const child of container.children) {
      if (child.className === 'message-day') continue;
      child.hidden = !!q && !child.textContent.toLocaleLowerCase().includes(q);
      if (!child.hidden) count++;
    }
    return count;
  }
  let chatTotal = 0, categoryCounts = null;
  const wxRows = new Map(), wxExpansion = new Map();
  const unreadScope = () => status?.unreadAccount && `wechat:${status.unreadAccount}`;
  const unreadFor = (row) => conversationUnread.count(unreadScope(), row);
  const applyChatsFilter = () => {
    const q = $('wxChatSearch').value.trim().toLowerCase();
    const rows = [...wxRows.values()], matches = q ? rows.filter((c) => (c.name || c.id).toLowerCase().includes(q)) : rows;
    chatAvatarObserver.disconnect();pendingAvatars.clear();avatarNodes.clear();
    renderConversationGroups(list, matches, { provider: 'wechat', activeId: selected?.id, query: q, totals: categoryCounts, expansion: wxExpansion,
      mode: conversationListView(), unreadFor,
      onAvatar(row,avatar,li,button){avatarNodes.set(row.id,{avatar,row:li,button});if(!row.avatarUrl&&!row.avatarUrls&&window.bridge.wxChatAvatars){avatar.dataset.chatId=row.id;chatAvatarObserver.observe(avatar);}},
      open(c) { void thread(c); if (window.matchMedia('(max-width: 760px)').matches) $('wxBackToChats').focus(); } });
    if (status?.connected) $('wxChatNote').textContent = q ? `匹配 ${matches.length} / ${chatTotal} 个会话` : `共 ${chatTotal.toLocaleString('zh-CN')} 个会话`;
  };
  function updateLatestJump() {
    const button = $('wxLatestMessages');
    const below = stream.scrollHeight - stream.clientHeight - Math.max(0, stream.scrollTop);
    const away = below > 32;
    const label = historyWindow ? '回到最新消息' : '跳到最新消息';
    button.hidden = !selected || !stream.clientHeight || !historyWindow&&!away;
    button.title = label;
    button.setAttribute('aria-label', label);
    if (selected && !loadingThread && atUnreadEdge({
      visible:visible() && (typeof isSummaryPaneActive !== 'function' || !isSummaryPaneActive('wechat')), focused:document.hasFocus(), blocked:!!document.querySelector('dialog[open]'),
      historical:historyWindow, filtered:false, height:stream.clientHeight, below,
    })) {
      const row = wxRows.get(selected.id);
      const sample = unreadSnapshot(row);
      if (conversationUnread.count(unreadScope(), row) > 0 && coversUnreadSnapshot(sample, [...seen.values()])
        && conversationUnread.read(unreadScope(), sample, row)) {
        clearConversationBadge(list,selected.id);
        if (conversationListView() === 'grouped') applyChatsFilter();
        updateConversationNavUnread('wechat', unreadScope(), [...wxRows.values()]);
      }
    }
  }
  const applyMessageFilter = () => {
    syncMessageDays(stack);
    updateLatestJump();
    wxSelection?.sync?.();
    if (selected) $('wxMessageNote').textContent = historyWindow
      ? '当前浏览搜索结果附近的记录 · 可回到最新消息'
      : `微信本机 · 已加载 ${seen.size} 条消息，不代表完整历史`;
  };
  let wxChatSearchTimer = null;
  $('wxChatSearch').oninput = (e) => {
    clearTimeout(wxChatSearchTimer);
    const value = e?.target ? e.target.value : $('wxChatSearch').value;
    if (!e || !value.trim()) { applyChatsFilter(); return; }
    wxChatSearchTimer = setTimeout(applyChatsFilter, 120);
  };
  window.__wxActiveChat = () => ({ chat: selected, connectionId: status?.connectionId });
  $('wxMessageSearch').onclick = () => {
    if (selected) openSearch(false, '');
  };
  const wxSelection = window.ChatsHubThreadTools?.createSelectionController?.({
    getStream: () => stack,
    getRowMessage: (node) => seen.get(node.dataset?.messageId),
    getChatContext: () => selected && status?.connectionId ? { provider: 'wechat', chatId: selected.id, chatName: selected.name, isGroup: !!selected.isGroup, readyAt: status.connectionId } : null,
    isActiveView: () => currentPage === 'chats' && !wx.hidden && !!selected,
    onCopy: (rows) => {
      const txt = window.ChatsHubThreadTools.formatSelectedTranscript(rows);
      void window.ChatsHubQuote?.copyQuoteText(txt, (msg, kind) => notifyApp(msg === '已复制引用内容。' ? (rows.length > 1 ? `已复制 ${rows.length} 条对话文本。` : '已复制消息内容。') : msg, kind));
    },
    onAskAi: (rows) => {
      if (!selected || !rows.length) return;
      wxSelection?.setEnabled?.(false);
      if (typeof window.openSelectedMessagesSummary === 'function') {
        window.openSelectedMessagesSummary({ provider: 'wechat', readyAt: status?.connectionId, chat: selected, messages: rows, scopeLabel: `已带入 ${rows.length} 条微信消息，可直接在本会话生成并保存摘要。` });
      } else notifyApp('会话摘要功能正在初始化。');
    },
    onExport: (rows) => {
      if (!selected || !rows.length || !status?.connectionId) return;
      openArchiveExport({ provider: 'wechat', chatId: selected.id, readyAt: status.connectionId, title: `${selected.name}（精选 ${rows.length} 条）`, source: '微信本机', messages: rows });
    },
    onJumpQuote: (q, msg) => void jumpToWechatQuote(q, selected, msg),
  });
  if ($('wxDateJump')) {
    $('wxDateJump').onclick = () => {
      const connectionId = status?.connectionId, chat = selected;
      if (!chat || !connectionId || !window.bridge?.wxDateWindow) return;
      window.ChatsHubThreadTools?.openDatePopover?.({
        anchor: $('wxDateJump'),
        onSubmit: async ({ startTs, endTs }, dateLabel) => {
          $('wxMessageNote').textContent = `正在跳转到 ${dateLabel} 附近记录…`;
          const r = await window.bridge.wxDateWindow({ chatId: chat.id, startTs, endTs, connectionId }).catch(() => null);
          if (status?.connectionId !== connectionId || selected?.id !== chat.id) return;
          if (!r?.ok) { notifyApp(r?.error || '所选日期暂无本机记录。'); return; }
          showMessageWindow(chat, r, { dateJump: true });
          $('wxMessageNote').textContent = r.matchedExactDay ? `已定位到 ${dateLabel} 的首条消息` : `所选日期无消息，已定位到 ${dateLabel} 之前最近的记录`;
        },
      });
    };
  }
  $('wxExport').onclick = () => {
    if (!selected || !seen.size || !status?.connectionId) return;
    openArchiveExport({ provider:'wechat', chatId:selected.id, readyAt:status.connectionId, title:selected.name, source:'微信本机', messages:[...seen.values()] });
  };
  $('btnSettingsWxShare').onclick = async () => {
    if (sharing || !status?.connected) return;
    const connection = status.connectionId;
    sharing = true;
    renderApiAccess();
    try {
      const result = await window.bridge.wxShare(!status.shared, connection);
      if (status.connectionId !== connection) return;
      if (result.connectionId !== connection) {
        if (result.error) notifyApp(result.error, 'error');
        return;
      }
      present(result);
      if (result.canceled) return;
      if (result.ok) notifyApp(result.shared ? '微信 API 权限已开放' : '微信 API 权限已撤销');
      else notifyApp(result.error || '未能更新微信 API 权限，请重试', 'error');
    } catch { if (status.connectionId === connection) notifyApp('未能更新微信 API 权限，请重试', 'error'); }
    finally { sharing = false; renderApiAccess(); }
  };
  const searchDialog = $('wxSearchDialog'), proofDialog = $('wxProofDialog');
  let searchRun = 0, proofRun = 0, searchRequest, searchScope, searchData;
  const cancelSearch = () => {
    if (searchRequest && window.bridge.wxCancelSearch) void window.bridge.wxCancelSearch(searchRequest).catch(() => {});
    searchRequest = null;
  };
  const scopeOfSelection = () => {
    const chat = selected, connectionId = status?.connectionId;
    if (!chat || !connectionId || !status.connected) return null;
    const valid = () => selected === chat && status?.connectionId === connectionId && status.connected;
    return { chat, connectionId, valid };
  };
  const showProof = (scope, messages, id) => {
    if (!scope.valid()) return;
    $('wxProofScope').textContent = scope.chat.name;
    const body = $('wxProofBody');
    body.replaceChildren();
    if (!messages.length) body.textContent = '此原文不可用，请在当前连接重新生成或搜索。';
    for (const m of messages) {
      const row = document.createElement('article');
      const header = document.createElement('strong');
      header.textContent = `${m.fromMe ? '我' : m.senderName || '未知成员'} · ${m.timestamp ? new Date(m.timestamp * 1000).toLocaleString('zh-CN') : '日期未知'}`;
      const text = document.createElement('p');
      text.textContent = m.body || '此消息没有可显示的文字。';
      row.append(header, text);
      row.classList.toggle('wx-proof-hit', m.id === id);
      body.append(row);
    }
    if (!proofDialog.open) proofDialog.showModal();
  };
  showWechatStorageEvidence = (connectionId, chat, messages, id) => {
    showProof({chat,connectionId,valid:()=>status?.connected && status.connectionId===connectionId},messages,id);
  };
  wechatSummaryScope = (chat, connectionId) => {
    if (!chat || !connectionId) return null;
    const valid = () => status?.connected && status.connectionId===connectionId;
    const scope={chat,connectionId,valid};
    return { chat, provider: 'wechat', readyAt: connectionId, source: '微信本机', valid,
      returnToChat() { if(valid()){openWechat();void thread(chat);} },
      async openEvidence(refId, id) {
        const current = ++proofRun;
        try {
          const result = await window.bridge.wxSummaryContext({ refId, id, chatId: scope.chat.id, connectionId: scope.connectionId });
          if (current === proofRun) showProof(scope, result.messages || [], id);
        } catch { if (current === proofRun) showProof(scope, [], id); }
      },
    };
  };
  $('wxSummarize').onclick = () => {
    const scope = scopeOfSelection();
    if (scope) openWechatSummary?.(wechatSummaryScope(scope.chat,scope.connectionId));
  };
  const WX_CATEGORY_LABELS = { all: '全部', files: '文件', media: '图片与视频', links: '链接', music: '音乐', miniPrograms: '小程序', channels: '视频号' };
  const PINYIN_COLLATOR = typeof Intl !== 'undefined' ? new Intl.Collator('zh-Hans-CN', { sensitivity: 'base' }) : null;
  const PINYIN_BOUNDS = [['A','吖'],['B','八'],['C','擦'],['D','搭'],['E','鹅'],['F','发'],['G','噶'],['H','哈'],['J','击'],['K','喀'],['L','垃'],['M','妈'],['N','拿'],['O','哦'],['P','啪'],['Q','期'],['R','然'],['S','撒'],['T','塌'],['W','挖'],['X','昔'],['Y','压'],['Z','匝']];
  let searchFilters = { category: 'all', memberId: '', memberName: '', memberMe: false, days: 0, fromDate: '', untilDate: '' };
  let searchMembersCache = { key: '', items: [], avatars: new Map() };
  let searchThumbCache = new Map();
  let wxQuerySearchTimer = null;
  const formatByteSize = (bytes) => !Number.isFinite(bytes) || bytes <= 0 ? '' : bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)}M` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}K` : `${bytes}B`;
  function memberAlphaBucket(name) {
    const ch = String(name || '').trim().charAt(0);
    if (!ch) return '#';
    if (/[a-z]/i.test(ch)) return ch.toUpperCase();
    if (/[\u4e00-\u9fff]/.test(ch) && PINYIN_COLLATOR) {
      let found = 'A';
      for (const [letter, mark] of PINYIN_BOUNDS) {
        if (PINYIN_COLLATOR.compare(ch, mark) >= 0) found = letter;
        else break;
      }
      return found;
    }
    return '#';
  }
  function fileIconMeta(filename) {
    const ext = String(filename || '').split('.').pop().toLowerCase();
    if (/^(docx?|rtf|wps)$/.test(ext)) return { text: 'W', fill: '#2b72d6', fold: '#93c5fd', kind: 'word' };
    if (/^(xlsx?|csv|et)$/.test(ext)) return { text: 'X', fill: '#198754', fold: '#86efac', kind: 'excel' };
    if (/^(pptx?|dps)$/.test(ext)) return { text: 'P', fill: '#d95326', fold: '#fdba74', kind: 'ppt' };
    if (ext === 'pdf') return { text: 'PDF', fill: '#d93025', fold: '#fca5a5', kind: 'pdf' };
    if (/^(zip|rar|7z|tar|gz|tgz)$/.test(ext)) return { text: 'ZIP', fill: '#7c3aed', fold: '#c4b5fd', kind: 'zip' };
    if (/^(html?|md|txt|json|xml|ya?ml|js|ts|py|sh|log)$/.test(ext)) return { text: ext.toUpperCase().slice(0, 4), fill: '#475569', fold: '#cbd5e1', kind: 'code' };
    return { text: '', fill: '#64748b', fold: '#cbd5e1', kind: 'file' };
  }
  function populateFileIcon(holder, filename) {
    const meta = fileIconMeta(filename);
    holder.classList.add('is-file-icon');
    holder.dataset.ext = meta.kind;
    if (typeof document.createElementNS !== 'function') {
      holder.textContent = meta.text || 'FILE';
      return;
    }
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 36 42');
    svg.setAttribute('class', 'wx-file-icon-svg');
    svg.setAttribute('aria-hidden', 'true');
    const mk = (tag, attrs) => {
      const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      return el;
    };
    svg.append(
      mk('path', { d: 'M5 3.5A2.5 2.5 0 0 1 7.5 1H24l9 9v28.5A2.5 2.5 0 0 1 30.5 41h-23A2.5 2.5 0 0 1 5 38.5z', fill: meta.text ? meta.fill : '#f8fafc', stroke: meta.text ? meta.fill : '#cbd5e1', 'stroke-width': '1.5' }),
      mk('path', { d: 'M24 1v6.5A2.5 2.5 0 0 0 26.5 10H33z', fill: meta.fold }),
    );
    if (meta.text) {
      const label = mk('text', { x: '19', y: '28', 'text-anchor': 'middle', fill: '#ffffff', 'font-size': meta.text.length >= 3 ? '8.2' : '14', 'font-weight': '700', 'font-family': 'system-ui, -apple-system, sans-serif' });
      label.textContent = meta.text;
      svg.append(label);
    } else {
      svg.append(
        mk('path', { d: 'M10.5 18h17M10.5 23.5h17M10.5 29h11', stroke: '#94a3b8', 'stroke-width': '2', 'stroke-linecap': 'round' }),
      );
    }
    holder.replaceChildren(svg);
  }
  function createMediaPlaceholder(isVideo) {
    const wrap = document.createElement('span');
    wrap.className = 'wx-media-tile-placeholder';
    if (typeof document.createElementNS === 'function') {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      const p1 = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      p1.setAttribute('x', '3'); p1.setAttribute('y', '5'); p1.setAttribute('width', '18'); p1.setAttribute('height', '14'); p1.setAttribute('rx', '2.5');
      const p2 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p2.setAttribute('d', isVideo ? 'm10 9 5 3-5 3z' : 'm4 16 4.5-4.5 3.5 3.5 3-3 5 4');
      svg.append(p1, p2);
      wrap.append(svg);
    }
    const txt = document.createElement('span');
    txt.textContent = isVideo ? '视频' : '图片';
    wrap.append(txt);
    return wrap;
  }
  function formatSearchHitDate(ts) {
    const d = new Date(ts * 1000), now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    if (d.getFullYear() === now.getFullYear()) return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
    return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  }
  const hasActiveSearchFilter = () => Boolean(searchFilters.category !== 'all' || searchFilters.memberId || searchFilters.memberName || searchFilters.memberMe || searchFilters.days || searchFilters.fromDate || searchFilters.untilDate);
  const currentSearchFilterKey = (query = '') => JSON.stringify({ q: query, ...searchFilters });
  function resolveSearchRange() {
    if (searchFilters.fromDate || searchFilters.untilDate) {
      const from = searchFilters.fromDate ? Math.floor(Date.parse(`${searchFilters.fromDate}T00:00:00`) / 1000) : 0;
      const untilRaw = searchFilters.untilDate ? Math.floor(Date.parse(`${searchFilters.untilDate}T00:00:00`) / 1000) : 0;
      const until = untilRaw > 0 ? untilRaw + 86400 : 0;
      return { ...(Number.isSafeInteger(from) && from > 0 ? { from } : {}), ...(Number.isSafeInteger(until) && until > 0 ? { until } : {}) };
    }
    if (searchFilters.days > 0) {
      const d = new Date();
      if (searchFilters.days === 1) {
        d.setHours(0, 0, 0, 0);
        return { from: Math.floor(d.getTime() / 1000) };
      }
      return { from: Math.floor(Date.now() / 1000) - searchFilters.days * 86400 };
    }
    return {};
  }
  function resetSearchFilters() {
    searchFilters = { category: 'all', memberId: '', memberName: '', memberMe: false, days: 0, fromDate: '', untilDate: '' };
    if ($('wxMemberFilterQuery')) $('wxMemberFilterQuery').value = '';
    if ($('wxDateFrom')) $('wxDateFrom').value = '';
    if ($('wxDateUntil')) $('wxDateUntil').value = '';
    if ($('wxMemberPanel')) $('wxMemberPanel').hidden = true;
    if ($('wxDatePanel')) $('wxDatePanel').hidden = true;
  }
  function syncSearchFilterUi() {
    const cats = $('wxSearchCategories');
    if (cats?.children) {
      for (const btn of cats.children) {
        const active = btn.dataset?.wxCategory === searchFilters.category;
        if (active) btn.classList.add('active'); else btn.classList.remove('active');
        btn.setAttribute?.('aria-selected', String(active));
      }
    }
    const memberActive = Boolean(searchFilters.memberId || searchFilters.memberName || searchFilters.memberMe);
    const memberBtn = $('wxMemberFilterBtn');
    if (memberBtn) {
      memberBtn.textContent = searchScope?.chat && !searchScope.chat.isGroup ? '发送者' : searchScope?.chat ? '群成员' : '按成员';
      if (memberActive || ($('wxMemberPanel') && !$('wxMemberPanel').hidden)) memberBtn.classList.add('active');
      else memberBtn.classList.remove('active');
      memberBtn.setAttribute?.('aria-expanded', String($('wxMemberPanel') ? !$('wxMemberPanel').hidden : false));
    }
    const dateActive = Boolean(searchFilters.days || searchFilters.fromDate || searchFilters.untilDate);
    const dateBtn = $('wxDateFilterBtn');
    if (dateBtn) {
      if (dateActive || ($('wxDatePanel') && !$('wxDatePanel').hidden)) dateBtn.classList.add('active');
      else dateBtn.classList.remove('active');
      dateBtn.setAttribute?.('aria-expanded', String($('wxDatePanel') ? !$('wxDatePanel').hidden : false));
    }
    const presets = $('wxDatePresets');
    if (presets?.children) {
      for (const btn of presets.children) {
        const active = !searchFilters.fromDate && !searchFilters.untilDate && Number(btn.dataset?.wxDays || 0) === searchFilters.days;
        if (active) btn.classList.add('active'); else btn.classList.remove('active');
      }
    }
    const chipsBox = $('wxSearchChips');
    if (!chipsBox) return;
    const chips = [];
    if (searchFilters.category !== 'all') {
      chips.push({ label: WX_CATEGORY_LABELS[searchFilters.category] || searchFilters.category, clear: () => { searchFilters.category = 'all'; } });
    }
    if (memberActive) {
      const memberLabel = searchFilters.memberMe && !searchFilters.memberName ? '我' : (searchFilters.memberName || searchFilters.memberId);
      chips.push({ label: `成员：${memberLabel}`, clear: () => { searchFilters.memberId = ''; searchFilters.memberName = ''; searchFilters.memberMe = false; } });
    }
    if (dateActive) {
      const dateLabel = searchFilters.fromDate || searchFilters.untilDate
        ? `${searchFilters.fromDate || '不限'} ~ ${searchFilters.untilDate || '今天'}`
        : searchFilters.days === 1 ? '今天' : `近 ${searchFilters.days} 天`;
      chips.push({ label: dateLabel, clear: () => { searchFilters.days = 0; searchFilters.fromDate = ''; searchFilters.untilDate = ''; if ($('wxDateFrom')) $('wxDateFrom').value = ''; if ($('wxDateUntil')) $('wxDateUntil').value = ''; } });
    }
    chipsBox.hidden = !chips.length;
    chipsBox.replaceChildren(...chips.map((chip) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wx-search-chip';
      btn.textContent = `${chip.label} ×`;
      btn.onclick = () => {
        chip.clear();
        syncSearchFilterUi();
        if ($('wxQuery').value.trim() || hasActiveSearchFilter()) startDialogSearch(true);
        else { cancelSearch(); $('wxSearchResults').replaceChildren(); $('wxSearchNote').textContent = '输入关键词或选择分类开始查找。'; updateSearchPager(); }
      };
      return btn;
    }));
  }
  function renderMemberChips() {
    const list = $('wxMemberList');
    if (!list) return;
    const needle = ($('wxMemberFilterQuery')?.value || '').trim().toLowerCase();
    const items = searchMembersCache.items.filter((m) => !needle || m.name.toLowerCase().includes(needle) || m.id.toLowerCase().includes(needle));
    const applyBtn = $('wxMemberApplyQuery');
    if (applyBtn) applyBtn.hidden = !needle;
    const groups = new Map();
    const sorted = [...items].sort((a, b) => {
      if (a.me !== b.me) return a.me ? -1 : 1;
      const ba = memberAlphaBucket(a.name), bb = memberAlphaBucket(b.name);
      if (ba !== bb) {
        if (ba === '#') return 1;
        if (bb === '#') return -1;
        return ba.localeCompare(bb);
      }
      return (PINYIN_COLLATOR ? PINYIN_COLLATOR.compare(a.name, b.name) : a.name.localeCompare(b.name));
    });
    for (const item of sorted.slice(0, 240)) {
      const letter = item.me ? '我' : memberAlphaBucket(item.name);
      if (!groups.has(letter)) groups.set(letter, []);
      groups.get(letter).push(item);
    }
    const nodes = [];
    for (const [letter, group] of groups) {
      if (letter !== '我') {
        const heading = document.createElement('div');
        heading.className = 'wx-member-letter';
        heading.textContent = letter;
        nodes.push(heading);
      }
      for (const item of group) {
        const btn = document.createElement('button');
        btn.type = 'button';
        const selectedChip = (item.me && searchFilters.memberMe) || (!item.me && searchFilters.memberId === item.id);
        btn.className = selectedChip ? 'wx-member-row active' : 'wx-member-row';
        const av = document.createElement('span');
        av.className = 'wx-member-avatar';
        av.setAttribute('aria-hidden', 'true');
        const cachedAv = searchMembersCache.avatars.get(item.id) || null;
        setAvatar(av, item.name, cachedAv, false, item.id);
        const label = document.createElement('span');
        label.className = 'wx-member-name';
        label.textContent = item.name;
        btn.append(av, label);
        btn.onclick = () => {
          searchFilters.memberId = item.me ? '' : item.id;
          searchFilters.memberName = item.name;
          searchFilters.memberMe = !!item.me;
          if ($('wxMemberPanel')) $('wxMemberPanel').hidden = true;
          syncSearchFilterUi();
          startDialogSearch(true);
        };
        nodes.push(btn);
      }
    }
    list.replaceChildren(...nodes);
  }
  async function loadSearchMembers() {
    const scope = searchScope;
    if (!scope?.valid()) return;
    const key = `${scope.connectionId}:${scope.chat?.id || 'account'}`;
    if (searchMembersCache.key !== key) {
      const items = [{ id: '__me__', name: '我', me: true }];
      if (scope.chat && !scope.chat.isGroup) items.push({ id: scope.chat.id, name: scope.chat.name || scope.chat.id });
      searchMembersCache = { key, items, avatars: new Map() };
      renderMemberChips();
      if (scope.chat?.isGroup && window.bridge.wxGroupMembers) {
        if ($('wxMemberNote')) { $('wxMemberNote').hidden = false; $('wxMemberNote').textContent = '正在读取群成员列表…'; }
        const r = await window.bridge.wxGroupMembers({ chatId: scope.chat.id, connectionId: scope.connectionId }).catch(() => null);
        if (searchScope !== scope || !searchDialog.open) return;
        if (r?.ok && Array.isArray(r.members) && r.members.length) {
          const seenIds = new Set(['__me__']);
          const merged = [{ id: '__me__', name: '我', me: true }];
          for (const m of r.members) {
            if (m?.id && !seenIds.has(m.id)) { seenIds.add(m.id); merged.push({ id: m.id, name: m.name || m.id }); }
          }
          searchMembersCache = { key, items: merged, avatars: new Map() };
          if ($('wxMemberNote')) $('wxMemberNote').hidden = true;
        } else if ($('wxMemberNote')) {
          $('wxMemberNote').hidden = false;
          $('wxMemberNote').textContent = '未能读取完整群成员名单，可直接输入成员名称后点“按此名筛选”。';
        }
        renderMemberChips();
        if (window.bridge.wxMessageAvatars) {
          const userIds = searchMembersCache.items.filter((m) => !m.me).map((m) => m.id);
          for (let i = 0; i < userIds.length; i += 80) {
            if (searchScope !== scope || !scope.valid() || !searchDialog.open || $('wxMemberPanel')?.hidden) break;
            const res = await window.bridge.wxMessageAvatars(scope.chat.id, userIds.slice(i, i + 80), scope.connectionId).catch(() => null);
            if (searchScope !== scope || !searchDialog.open) return;
            if (res?.avatars) {
              for (const [uid, url] of Object.entries(res.avatars)) if (url) searchMembersCache.avatars.set(uid, url);
              renderMemberChips();
            }
          }
        }
      } else if ($('wxMemberNote')) {
        $('wxMemberNote').hidden = true;
      }
    } else {
      renderMemberChips();
    }
  }
  function openSearch(account, initialQuery = '') {
    const connectionId=status?.connectionId;
    const scope=account?{connectionId,valid:()=>!!status?.connected&&status.connectionId===connectionId}:scopeOfSelection();
    if(!scope?.valid())return;
    clearTimeout(wxQuerySearchTimer); wxQuerySearchTimer = null;
    cancelSearch();searchRun++;
    resetSearchFilters();
    searchMembersCache = { key: '', items: [], avatars: new Map() };
    searchScope=scope;searchData={items:[],preview:[],more:false,busy:false,query:'',filterKey:currentSearchFilterKey(''),coverage:null};
    $('wxSearchTitle').textContent=account?'微信跨会话搜索':'搜索会话历史';
    $('wxSearchScope').textContent=account?'当前账号的所有本机会话与聊天记录':`${scope.chat.name} · 全部本机历史`;
    $('wxSearchQueryLabel').textContent=account?'会话名称、发言人或消息内容':'发言人或消息内容';
    const nextQuery=account?'':(initialQuery||($('wxMessageSearch').value||'').trim());
    $('wxQuery').value=nextQuery;
    $('wxSearchNote').textContent='输入关键词或点击下方分类开始查找。点击结果可在原会话中定位。';
    $('wxSearchResults').classList?.remove('is-media-grid');
    $('wxSearchResults').replaceChildren();
    $('wxSearchSubmit').textContent='搜索';
    syncSearchFilterUi();
    updateSearchPager();
    searchDialog.showModal();
    if(!account&&nextQuery)startDialogSearch();
    else $('wxQuery').focus();
  }
  function updateSearchPager(){
    const stop=$('wxSearchCancel');
    if (stop) stop.hidden = !searchData?.busy;
    if ($('wxSearchSubmit')) $('wxSearchSubmit').disabled = !!searchData?.busy;
  }
  const listSearchCount=n=>(n||0).toLocaleString('zh-CN');
  function describeCoverage(c){
    const chats=searchScope?.chat?'':`会话 ${listSearchCount(c.checkedConversations)} / ${listSearchCount(c.totalConversations)} · `;
    return `${chats}已检查 ${listSearchCount(c.scanned)} 条消息 · 命中 ${listSearchCount(c.matches)} 项`;
  }
  function formatSearchSummary(data, c) {
    const loaded = listSearchCount(data.items.length);
    const scanned = listSearchCount(c?.scanned || 0);
    const failed = c?.failedConversations ? ` · ${listSearchCount(c.failedConversations)} 个会话未能完整读取` : '';
    if (data.more) return `已显示 ${loaded} 条 · 向下滚动自动加载更多（已检查 ${scanned} 条消息）${failed}`;
    return c?.failedConversations
      ? `共 ${loaded} 条结果 · 本次检索覆盖 ${scanned} 条消息${failed}`
      : `共 ${loaded} 条结果 · 已检索全部 ${scanned} 条消息`;
  }
  function applyThumbToContainer(container, url, imgClass) {
    if (!url || !container?.isConnected) return;
    const img = document.createElement('img');
    img.className = imgClass;
    img.alt = '';
    img.loading = 'lazy';
    img.onerror = () => img.remove();
    img.src = url;
    container.replaceChildren(img);
  }
  async function hydrateSearchMedia(jobs, scope, data) {
    for (const { chat, m, holder, imgClass, videoOverlay } of jobs) {
      if (searchScope !== scope || searchData !== data || !scope.valid() || !searchDialog.open || !holder.isConnected) return;
      const cacheKey = `${scope.connectionId}:${chat.id}:${m.id}`;
      let thumbUrl = searchThumbCache.get(cacheKey);
      if (thumbUrl === undefined) {
        if (m.type === 'image' && window.bridge.wxImage) {
          const r = await window.bridge.wxImage({ chatId: chat.id, id: m.id, connectionId: scope.connectionId, timestamp: m.timestamp }, true).catch(() => null);
          thumbUrl = r?.ok && r.url ? r.url : '';
        } else if (m.type === 'video' && window.bridge.wxVideo) {
          const r = await window.bridge.wxVideo({ chatId: chat.id, id: m.id, connectionId: scope.connectionId, timestamp: m.timestamp }, true).catch(() => null);
          thumbUrl = r?.ok && r.poster ? r.poster : '';
        } else {
          thumbUrl = '';
        }
        if (thumbUrl) {
          searchThumbCache.set(cacheKey, thumbUrl);
          if (searchThumbCache.size > 300) searchThumbCache.delete(searchThumbCache.keys().next().value);
        }
      }
      if (searchScope !== scope || searchData !== data || !scope.valid() || !searchDialog.open || !holder.isConnected) return;
      if (thumbUrl) {
        applyThumbToContainer(holder, thumbUrl, imgClass);
        if (videoOverlay) holder.append(videoOverlay);
      }
    }
  }
  function renderSearchHits(hits, hydrateAvatars=true, { append = false } = {}){
    const list=$('wxSearchResults'),scope=searchScope, data=searchData, avatars=new Map(), mediaJobs=[];
    const mediaGridMode = searchFilters.category === 'media' && hits.some(({ message: m }) => m && (m.type === 'image' || m.type === 'video'));
    if (mediaGridMode) list.classList?.add('is-media-grid'); else if (!append) list.classList?.remove('is-media-grid');
    if (!append) { list.replaceChildren(); list.scrollTop=0; }
    for(const {conversation,message:m} of hits){
      const chat=wxRows.get(conversation.id)||conversation;
      const make=(tag,text,cls)=>{const el=document.createElement(tag);if(text)el.textContent=text;if(cls)el.className=cls;return el;};
      const senderName=m?(m.fromMe?'我':m.senderName||'未知成员'):chat.name||chat.id;
      const openHit=async(btn)=>{
        if(!scope.valid()||!searchDialog.open)return;
        if(!m){searchDialog.close();void thread(chat);return;}
        btn.disabled=true;const note=$('wxSearchNote');note.textContent='正在定位原会话消息…';
        try{
          const r=await window.bridge.wxMessageWindow({chatId:chat.id,connectionId:scope.connectionId,id:m.id,timestamp:m.timestamp});
          if(searchScope!==scope||searchData!==data||!scope.valid()||!searchDialog.open)return;
          if(!r?.ok){note.textContent=r?.error||'本机暂时无法定位该消息。';return;}
          searchDialog.close();showMessageWindow(chat,r);
        }catch{if(searchScope===scope&&scope.valid())note.textContent='定位消息失败，请重试。';}
        finally{btn.disabled=false;}
      };
      const li=make('li');
      if(mediaGridMode && m && (m.type==='image'||m.type==='video')){
        const tile=make('button',null,'wx-media-tile');
        tile.type='button';
        tile.title=`${senderName}${m.timestamp?` · ${formatSearchHitDate(m.timestamp)}`:''}`;
        const thumbBox=make('span',null,'wx-media-thumb-wrap');
        const isVideo=m.type==='video';
        const cacheKey=`${scope.connectionId}:${chat.id}:${m.id}`;
        const cachedThumb=searchThumbCache.get(cacheKey);
        const videoOverlay=isVideo?make('span','▶','wx-media-play'):null;
        if(cachedThumb){
          applyThumbToContainer(thumbBox,cachedThumb,'wx-media-tile-img');
          if(videoOverlay)thumbBox.append(videoOverlay);
        }else{
          thumbBox.append(createMediaPlaceholder(isVideo));
          if(videoOverlay)thumbBox.append(videoOverlay);
          mediaJobs.push({chat,m,holder:thumbBox,imgClass:'wx-media-tile-img',videoOverlay});
        }
        const foot=make('span',null,'wx-media-tile-foot');
        foot.append(make('span',senderName),make('span',m.timestamp?formatSearchHitDate(m.timestamp):''));
        tile.append(thumbBox,foot);
        tile.onclick=()=>openHit(tile);
        li.append(tile);list.append(li);
        continue;
      }
      const view=make('button',null,'quiet wx-history-hit'), avatar=make('span',null,'wx-search-avatar');
      view.type='button';avatar.setAttribute('aria-hidden','true');
      const isFile=Boolean(m&&(m.type==='document'||m.attachment));
      const isMedia=Boolean(m&&(m.type==='image'||m.type==='video'));
      const content=make('span',null,'wx-search-hit-content'),header=make('span',null,'wx-search-hit-heading');
      if(isFile){
        const fileName=m.attachment?.name||m.body||'未命名文件';
        populateFileIcon(avatar,fileName);
        header.append(make('strong',wechatEmojiText(fileName)));
        const sub=[senderName,!scope.chat?(chat.name||chat.id):''].filter(Boolean).join(' · ');
        if(sub)content.append(header,make('span',sub,'wx-search-hit-sub'));
        else content.append(header);
      }else if(isMedia){
        avatar.classList.add('is-media-thumb');
        const cacheKey=`${scope.connectionId}:${chat.id}:${m.id}`;
        const cachedThumb=searchThumbCache.get(cacheKey);
        if(cachedThumb){
          applyThumbToContainer(avatar,cachedThumb,'');
        }else{
          avatar.textContent=m.type==='video'?'▶':'图';
          mediaJobs.push({chat,m,holder:avatar,imgClass:'',videoOverlay:null});
        }
        header.append(make('strong',senderName),make('span',m.type==='video'?'视频':'图片','wx-search-kind-tag'));
        const subMeta=[m.type==='video'?'视频消息':'图片消息',!scope.chat?(chat.name||chat.id):''].filter(Boolean).join(' · ');
        content.append(header,make('span',subMeta,'wx-search-hit-preview'));
      }else{
        setAvatar(avatar,senderName,m?.avatarUrl||(!m?(chat.avatarUrls||chat.avatarUrl):!chat.isGroup&&!m.fromMe?chat.avatarUrl:null),!m&&chat.isGroup,m?.senderId||chat.id,!m?chat.sessionKind||'':'');
        header.append(make('strong',senderName));
        const kindBadge=m?.rich?.label||(m?.type==='audio'?'语音':null);
        if(kindBadge)header.append(make('span',kindBadge,'wx-search-kind-tag'));
        const previewText=m?wechatEmojiText(m.rich?.title||m.body||m.label||'非文本消息'):(chat.isGroup?'群聊':'微信会话');
        const subMeta=[m?.rich?.publisher,m&&!scope.chat?(chat.name||chat.id):''].filter(Boolean).join(' · ');
        content.append(header,make('span',previewText,'wx-search-hit-preview'));
        if(subMeta)content.append(make('small',subMeta,'wx-search-hit-origin'));
      }
      const meta=make('span',null,'wx-search-hit-meta');
      if(m?.timestamp){
        const time=make('time',formatSearchHitDate(m.timestamp));
        time.dateTime=new Date(m.timestamp*1000).toISOString();
        time.title=new Date(m.timestamp*1000).toLocaleString('zh-CN',{hour12:false});
        meta.append(time);
      }
      const sizeText=isFile?formatByteSize(m.attachment?.size):'';
      if(sizeText)meta.append(make('span',sizeText,'wx-search-hit-size'));
      else meta.append(make('span',m?'定位':'打开','wx-search-hit-action'));
      view.append(avatar,content,meta);
      view.onclick=()=>openHit(view);
      li.append(view);list.append(li);
      if(!isFile&&!isMedia&&m?.senderId&&!m.avatarUrl){
        if(!avatars.has(chat.id))avatars.set(chat.id,[]);
        avatars.get(chat.id).push({avatar,id:m.senderId,name:senderName});
      }
    }
    if(hydrateAvatars&&mediaJobs.length)void hydrateSearchMedia(mediaJobs,scope,data);
    if(hydrateAvatars&&window.bridge.wxMessageAvatars&&avatars.size)void(async()=>{
      for(const [chatId,entries] of avatars){
        if(searchScope!==scope||!scope.valid()||!searchDialog.open||!entries[0]?.avatar.isConnected)return;
        const r=await window.bridge.wxMessageAvatars(chatId,[...new Set(entries.map(e=>e.id))],scope.connectionId).catch(()=>null);
        if(searchScope!==scope||!scope.valid())return;
        for(const {avatar,id,name} of entries)if(avatar.isConnected&&Object.hasOwn(r?.avatars||{},id))setAvatar(avatar,name,r.avatars[id],false,id);
      }
    })();
  }
  async function readSearchPage(continuing){
    const scope=searchScope, data=searchData;
    if(!scope?.valid()||data.busy)return;
    data.busy=true;
    if(!continuing)data.preview=[];
    updateSearchPager();
    const requestId=searchRequest, run=++searchRun, note=$('wxSearchNote');
    note.textContent=continuing&&data.items.length?`已显示 ${listSearchCount(data.items.length)} 条 · 正在加载更多…`:'正在读取微信本机历史…';
    const current=()=>run===searchRun&&searchScope===scope&&scope.valid()&&searchDialog.open;
    const range=resolveSearchRange();
    try{
      for(;;){
        const r=await window.bridge.wxSearch({
          scope:scope.chat?'conversation':'account',
          id:scope.chat?.id,
          connectionId:scope.connectionId,
          q:data.query,
          ...(searchFilters.category!=='all'?{category:searchFilters.category}:{}),
          ...(searchFilters.memberId?{memberId:searchFilters.memberId}:{}),
          ...(searchFilters.memberName?{memberName:searchFilters.memberName}:{}),
          ...(searchFilters.memberMe?{memberMe:true}:{}),
          ...range,
          requestId,
          continue:continuing,
        });
        if(!current())return;
        if(!r?.ok){data.more=false;searchRequest=null;note.textContent=r?.error||'未能搜索微信历史。';return;}
        data.more=r.hasMore;
        data.coverage=r.coverage;
        const c=r.coverage;
        const failed=c.failedConversations?` · ${listSearchCount(c.failedConversations)} 个会话未能完整读取`:'';
        if(data.more&&!r.hits.length){
          note.textContent=data.items.length
            ?`已显示 ${listSearchCount(data.items.length)} 条 · 正在继续检索（${describeCoverage(c)}${failed}）…`
            :`${describeCoverage(c)}${failed}。当前批次暂无匹配，正在继续查找更早记录…`;
          continuing=true;
          continue;
        }
        if(!data.more)searchRequest=null;
        if(r.hits.length){
          const append = continuing && data.items.length > 0;
          data.items = append ? [...data.items, ...r.hits] : [...r.hits];
          renderSearchHits(r.hits, true, { append });
        }
        note.textContent=formatSearchSummary(data, c);
        break;
      }
    }catch{if(current()){data.more=false;cancelSearch();note.textContent='未能读取微信历史。';}}
    finally{
      if(current()){
        data.busy=false;
        updateSearchPager();
        const list=$('wxSearchResults');
        if(data.more&&searchRequest&&list&&list.clientHeight>0&&list.scrollHeight<=list.clientHeight+40){
          void readSearchPage(true);
        }
      }
    }
  }
  $('wxSearchAccount').onclick=()=>typeof window.openUnifiedSearch==='function'?window.openUnifiedSearch('wechat',()=>openSearch(true)):openSearch(true);
  function startDialogSearch(interrupt = false) {
    clearTimeout(wxQuerySearchTimer); wxQuerySearchTimer = null;
    if(!searchScope?.valid())return;
    if(searchData?.busy){
      if(!interrupt)return;
      cancelSearch();searchRun++;
    }
    const query=$('wxQuery').value.trim();
    if(!query&&!hasActiveSearchFilter()){$('wxSearchNote').textContent='请输入关键词或选择分类开始查找。';return;}
    cancelSearch();searchData={items:[],preview:[],more:false,busy:false,query,filterKey:currentSearchFilterKey(query),coverage:null};
    searchRequest=globalThis.crypto.randomUUID();$('wxSearchResults').replaceChildren();
    void readSearchPage(false);
  }
  if ($('wxSearchCategories')?.children) {
    for (const btn of $('wxSearchCategories').children) {
      btn.onclick = () => {
        const nextCat = btn.dataset?.wxCategory || 'all';
        searchFilters.category = nextCat;
        syncSearchFilterUi();
        if (nextCat !== 'all' || $('wxQuery').value.trim() || hasActiveSearchFilter()) startDialogSearch(true);
        else { cancelSearch(); searchRun++; $('wxSearchResults').replaceChildren(); $('wxSearchNote').textContent = '输入关键词或选择分类开始查找。'; updateSearchPager(); }
      };
    }
  }
  if ($('wxMemberFilterBtn')) {
    $('wxMemberFilterBtn').onclick = () => {
      if ($('wxDatePanel')) $('wxDatePanel').hidden = true;
      if ($('wxMemberPanel')) {
        $('wxMemberPanel').hidden = !$('wxMemberPanel').hidden;
        if (!$('wxMemberPanel').hidden) { void loadSearchMembers(); $('wxMemberFilterQuery')?.focus?.(); }
      }
      syncSearchFilterUi();
    };
  }
  if ($('wxDateFilterBtn')) {
    $('wxDateFilterBtn').onclick = () => {
      if ($('wxMemberPanel')) $('wxMemberPanel').hidden = true;
      if ($('wxDatePanel')) $('wxDatePanel').hidden = !$('wxDatePanel').hidden;
      syncSearchFilterUi();
    };
  }
  if ($('wxMemberFilterQuery')) {
    $('wxMemberFilterQuery').oninput = () => renderMemberChips();
    $('wxMemberFilterQuery').onkeydown = (e) => {
      if (e?.key !== 'Enter') return;
      e.preventDefault?.();
      $('wxMemberApplyQuery')?.onclick?.();
    };
  }
  if ($('wxMemberApplyQuery')) {
    $('wxMemberApplyQuery').onclick = () => {
      const name = ($('wxMemberFilterQuery')?.value || '').trim();
      if (!name) return;
      searchFilters.memberId = '';
      searchFilters.memberName = name;
      searchFilters.memberMe = name === '我';
      if ($('wxMemberPanel')) $('wxMemberPanel').hidden = true;
      syncSearchFilterUi();
      startDialogSearch(true);
    };
  }
  if ($('wxMemberReset')) {
    $('wxMemberReset').onclick = () => {
      searchFilters.memberId = '';
      searchFilters.memberName = '';
      searchFilters.memberMe = false;
      if ($('wxMemberFilterQuery')) $('wxMemberFilterQuery').value = '';
      if ($('wxMemberPanel')) $('wxMemberPanel').hidden = true;
      syncSearchFilterUi();
      if ($('wxQuery').value.trim() || hasActiveSearchFilter()) startDialogSearch(true);
      else { cancelSearch(); $('wxSearchResults').replaceChildren(); $('wxSearchNote').textContent = '输入关键词或选择分类开始查找。'; updateSearchPager(); }
    };
  }
  if ($('wxDatePresets')?.children) {
    for (const btn of $('wxDatePresets').children) {
      btn.onclick = () => {
        searchFilters.days = Number(btn.dataset?.wxDays || 0);
        searchFilters.fromDate = searchFilters.untilDate = '';
        if ($('wxDateFrom')) $('wxDateFrom').value = '';
        if ($('wxDateUntil')) $('wxDateUntil').value = '';
        syncSearchFilterUi();
        if ($('wxQuery').value.trim() || hasActiveSearchFilter()) startDialogSearch(true);
      };
    }
  }
  for (const id of ['wxDateFrom', 'wxDateUntil']) {
    if ($(id)) $(id).onchange = () => {
      searchFilters.days = 0;
      searchFilters.fromDate = $('wxDateFrom')?.value || '';
      searchFilters.untilDate = $('wxDateUntil')?.value || '';
      syncSearchFilterUi();
      if ($('wxQuery').value.trim() || hasActiveSearchFilter()) startDialogSearch(true);
    };
  }
  window.bridge.onWxSearchProgress?.(c=>{
    if(!searchDialog.open||searchRequest!==c.requestId||!searchScope?.valid()||!searchData?.busy)return;
    searchData.coverage=c;
    const totalNow = searchData.items.length || (c.preview?.length || 0);
    $('wxSearchNote').textContent=totalNow
      ?`已显示 ${listSearchCount(totalNow)} 条 · 正在搜索（${describeCoverage(c)}）`
      :`正在搜索本机历史 · ${describeCoverage(c)}`;
    if(!searchData.items.length && c.preview?.length>searchData.preview.length){
      searchData.preview=c.preview;renderSearchHits(c.preview,false,{append:false});
    }
  });
  $('wxSearchResults')?.addEventListener?.('scroll',()=>{
    const list=$('wxSearchResults');
    if(!list||!searchData||searchData.busy||!searchData.more||!searchRequest||!searchDialog.open||!searchScope?.valid())return;
    if(list.scrollHeight-list.clientHeight-list.scrollTop<=140)void readSearchPage(true);
  },{passive:true});
  searchDialog.addEventListener('close',()=>{if(!searchDialog.open){clearTimeout(wxQuerySearchTimer);wxQuerySearchTimer=null;cancelSearch();searchRun++;searchScope=searchData=null;$('wxSearchResults').replaceChildren();}});
  searchDialog.addEventListener('cancel',(e)=>{if($('wxMemberPanel')&&!$('wxMemberPanel').hidden){e.preventDefault();$('wxMemberPanel').hidden=true;syncSearchFilterUi();}});
  searchDialog.addEventListener('pointerdown',(e)=>{
    const panel=$('wxMemberPanel'), btn=$('wxMemberFilterBtn');
    if(!panel||panel.hidden)return;
    if(panel.contains?.(e.target)||btn?.contains?.(e.target))return;
    panel.hidden=true;syncSearchFilterUi();
  });
  $('wxSearchForm').onsubmit=event=>{
    event.preventDefault();
    startDialogSearch(true);
  };
  if ($('wxSearchCancel')) $('wxSearchCancel').onclick=()=>{
    if(!searchData?.busy)return;
    cancelSearch();searchRun++;searchData.busy=searchData.more=false;
    if(!searchData.items.length&&searchData.preview?.length){
      searchData.items=[...searchData.preview];renderSearchHits(searchData.preview,true,{append:false});
    }
    $('wxSearchNote').textContent=`已停止扫描 · 当前共显示 ${listSearchCount(searchData.items.length)} 条结果`;updateSearchPager();
  };
  $('wxQuery').oninput=()=>{
    if(searchData)updateSearchPager();
    clearTimeout(wxQuerySearchTimer);
    if(!searchDialog.open||!searchScope?.valid())return;
    wxQuerySearchTimer=setTimeout(()=>{
      if(!searchDialog.open||!searchScope?.valid())return;
      if($('wxQuery').value.trim()||hasActiveSearchFilter())startDialogSearch(true);
      else{cancelSearch();searchRun++;$('wxSearchResults').classList?.remove('is-media-grid');$('wxSearchResults').replaceChildren();$('wxSearchNote').textContent='输入关键词或选择分类开始查找。';updateSearchPager();}
    },280);
  };
  $('wxDisconnect').onclick = async () => {
    const r = await change(() => window.bridge.wxDisconnect(), '正在断开…');
    if (r && !r.connected && r.saved) $('wxNote').textContent = '已断开本次连接。下次启动仍会尝试恢复；如不需要，可点击「忘记连接」。';
  };
  function clear() {
    updateConversationNavUnread('wechat', null, []);
    mediaRevision++;mediaCache.clear();searchThumbCache.clear();avatarRevision++;chatAvatarObserver.disconnect();pendingAvatars.clear();avatarLoads.clear();avatarNodes.clear();avatarRequest=null;
    clearTimeout(liveTimer); clearTimeout(liveListTimer); liveTimer=liveListTimer=null; liveQueued=false; liveCanRetry=false; loadingThread=false;
    loadedConnection = null; chatLoad = null; sourceRun++; messageRun++; selected = null; nextMessage = null; retryOffset = null; historyWindow=false;
    edge.pause(); list.replaceChildren(); stack.replaceChildren(); seen.clear(); threadCache.clear(); wxGroupCountCache.clear(); chatTotal = 0; wxRows.clear(); categoryCounts = null; wxExpansion.clear();
    wx.classList.remove('is-reading');
    setAvatar($('wxThreadAvatar'), '聊'); renderWxSubtitle(null, null, '只读浏览');
    $('wxChatSearch').value = $('wxMessageSearch').value = '';
    $('wxThreadTools').hidden = true;
    cancelSearch(); searchRun++; proofRun++;
    clearMedia();
    if (exportSnapshot?.provider === 'wechat' && $('exportDialog').open) $('exportDialog').close();
    for (const dialog of [searchDialog, proofDialog]) if (dialog.open) dialog.close();
    if (typeof invalidateSummaryView === 'function') invalidateSummaryView('wechat');
    $('wxThreadTitle').textContent = '聊天记录';
    $('wxMessageNote').textContent = '请选择微信会话';
    $('wxRetryThread').hidden = $('wxLatestMessages').hidden = true;
    $('wxChatNote').textContent = '';
    $('wxRefreshChats').disabled = !status?.connected;
  }
  function openWechat(options) {
    selectConversationSource('wechat', options);
    switchPage('chats');
  }
  function chats({ refresh = false, quiet = false, light = false } = {}) {
    const connection = status?.connectionId;
    if (!status?.connected || !connection || chatLoad || (!refresh && loadedConnection === connection)) return chatLoad;
    const run = sourceRun;
    const current = () => run === sourceRun && connection === status?.connectionId;
    $('wxRefreshChats').disabled = true;
    if (!quiet) $('wxChatNote').textContent = '正在读取会话…';
    chatLoad = Promise.resolve().then(async () => {
      try {
        const r = await window.bridge.wxChats(connection, refresh, quiet, light || !!window.bridge.wxChatAvatars);
        if (!current()) return;
        if (!r.ok) { if (!quiet) $('wxChatNote').textContent = r.error || '会话读取失败，请点击刷新重试。'; return; }
        conversationUnread.observe(unreadScope(),r.chats);
        updateConversationNavUnread('wechat', unreadScope(), r.chats);
        conversationSourceNotices.observe('wechat', r.chats);
        renderConversationSourceNotices();
        const previousRows=quiet?[...wxRows.values()]:[];
        const rows=r.chats.map(row=>{
          const previous=wxRows.get(row.id);
          return {...row,avatarUrl:row.avatarUrl||previous?.avatarUrl||null,...(!row.avatarUrl&&previous?.avatarUrls?{avatarUrls:previous.avatarUrls}:{})};
        });
        const unchanged=quiet&&loadedConnection===connection&&chatTotal===r.total&&rows.length===wxRows.size
          &&rows.every((row,i)=>sameWxChatRow(row,previousRows[i]));
        if(unchanged)return;
        wxRows.clear();
        for(const row of rows)wxRows.set(row.id,row);
        chatTotal = r.total;
        categoryCounts = r.categoryCounts || null;
        applyChatsFilter();
        loadedConnection = connection;
        openFirstWechatChat();
        updateLatestJump();
      } catch { if (current() && !quiet) $('wxChatNote').textContent = '会话读取失败，请点击刷新重试。'; }
      finally { if (current()) { chatLoad = null; $('wxRefreshChats').disabled = !status?.connected; } }
    });
    return chatLoad;
  }
  const visible = () => currentPage === 'chats' && !wx.hidden && !document.hidden;
  const chatAvatarObserver=new IntersectionObserver(entries=>{
    if(!visible()||!window.bridge.wxChatAvatars)return;
    for(const entry of entries){
      const id=entry.target.dataset.chatId;
      if(avatarNodes.get(id)?.avatar!==entry.target)continue;
      if(!entry.isIntersecting){pendingAvatars.delete(id);continue;}
      const row=wxRows.get(id);
      if(row&&!row.avatarUrl&&!row.avatarUrls&&(avatarLoads.get(id)||0)<=Date.now())pendingAvatars.add(id);
    }
    void pumpChatAvatars();
  },{root:$('wxSessionScroll'),rootMargin:'72px 0px'});
  async function pumpChatAvatars(){
    if(avatarRequest||!visible()||!pendingAvatars.size)return;
    const request=avatarRequest={}, connection=status?.connectionId, revision=avatarRevision;
    const ids=[...pendingAvatars].slice(0,6);
    for(const id of ids){pendingAvatars.delete(id);avatarLoads.set(id,Date.now()+30000);}
    while(avatarLoads.size>1000)avatarLoads.delete(avatarLoads.keys().next().value);
    try{
      const result=await window.bridge.wxChatAvatars(ids,connection);
      if(avatarRevision!==revision||status?.connectionId!==connection||!result?.ok)return;
      for(const id of ids){
        const photos=Object.hasOwn(result.avatars||{},id)?result.avatars[id]:null;
        const row=wxRows.get(id), target=avatarNodes.get(id)?.avatar;
        if(!row||!photos?.length)continue;
        row.avatarUrls=photos;
        if(target?.isConnected){setAvatar(target,row.name,photos,row.isGroup,id,row.sessionKind||'');chatAvatarObserver.unobserve(target);}
        if(selected?.id===id)setAvatar($('wxThreadAvatar'),row.name,photos,row.isGroup,id,row.sessionKind||'');
      }
    }catch{/* Keep placeholders and allow a later visible pass to retry. */}
    finally{if(avatarRequest===request){avatarRequest=null;void pumpChatAvatars();}}
  }
  function reconcileActiveChat(previous,current){
    const before=avatarNodes.get(previous), after=avatarNodes.get(current);
    if(before&&previous!==current){before.row.classList.remove('active');before.button.removeAttribute('aria-current');}
    if(after){after.row.classList.add('active');after.button.setAttribute('aria-current','true');}
  }

  async function loadProfile() {
    const connection = status?.connectionId;
    if (!connection || profile || profileRequest === connection || !window.bridge.wxProfile) return;
    profileRequest = connection;
    try {
      const result = await window.bridge.wxProfile(connection);
      if (result.ok && connection === status?.connectionId) {
        profile = result;
        if (typeof renderSidebarAccount === 'function' && !wx.hidden) renderSidebarAccount();
      }
    } catch { /* An unavailable profile never blocks the workspace. */ }
    finally { if (profileRequest === connection) profileRequest = null; }
  }
  wechatSidebarAccount = () => ({ active: !wx.hidden, connected: !!status?.connected, profile });
  function openFirstWechatChat(first = false) {
    if (!visible() || !status?.connected || (!first && selected)) return;
    const query = $('wxChatSearch').value;
    const mode = conversationListView();
    const chat = firstConversationInList([...wxRows.values()], 'wechat', wxExpansion, query, { mode, unreadFor });
    if (!chat) return;
    const kind = conversationKind(chat, 'wechat');
    if (mode === 'grouped' && !unreadFor(chat) && !query.trim() && wxExpansion.get(kind) === false) {
      wxExpansion.set(kind, true);
      applyChatsFilter();
    }
    void thread(chat, 0, !window.matchMedia('(max-width: 760px)').matches);
  }
  ensureWechatConversations = ({ first = false } = {}) => {
    if (!visible()) return;
    updateLatestJump();
    void loadProfile();
    if (loadedConnection && loadedConnection === status?.connectionId) {
      openFirstWechatChat(first);
      scheduleLive();
      for (const item of media.values()) {
        if (item.state === 'pending' && validMedia(item)) {
          observer.unobserve(item.body);
          observer.observe(item.body);
        }
      }
      void pumpMedia();
      void pumpChatAvatars();
    }
    else void chats();
  };
  async function resolveWechatQuote(quote, chat, message, connectionId) {
    if (!quote || quote.targetId || !quote.targetServerId || !window.bridge?.wxResolveQuote) return quote;
    const cacheKey = `${connectionId}:${chat.id}:${quote.targetServerId}`;
    if (resolvedQuoteCache.has(cacheKey)) {
      const hit = resolvedQuoteCache.get(cacheKey);
      if (hit) Object.assign(quote, hit);
      return quote;
    }
    const res = await window.bridge.wxResolveQuote({
      chatId: chat.id,
      serverId: quote.targetServerId,
      maxTimestamp: quote.maxTimestamp || message?.timestamp,
      connectionId,
    }).catch(() => null);
    if (res?.found && res.targetId) {
      const patch = {
        targetId: res.targetId,
        targetTimestamp: res.targetTimestamp,
        ...(res.type && res.type !== 'other' ? { type: res.type } : {}),
        ...(res.text && (!quote.text || /^\[.+\]$/.test(quote.text)) ? { text: res.text } : {}),
        ...(res.filename ? { filename: res.filename } : {}),
        ...(res.durationMs ? { durationMs: res.durationMs } : {}),
        ...(res.hasMedia ? { hasMedia: true } : {}),
      };
      resolvedQuoteCache.set(cacheKey, patch);
      Object.assign(quote, patch);
    } else {
      resolvedQuoteCache.set(cacheKey, null);
    }
    return quote;
  }
  async function loadWechatQuoteMediaUrl(quote, chat, connectionId, quality = 'preview') {
    if (!quote?.targetId || !chat?.id || !connectionId) return null;
    const qType = quote.type || 'image';
    const mediaKey = JSON.stringify([connectionId, chat.id, quote.targetId]);
    if (quality === 'preview' && qType !== 'video') {
      const cached = mediaCache.get(mediaKey);
      if (cached?.url) return { url: cached.url, quality: cached.quality };
    }
    if (qType === 'image' && window.bridge?.wxImage) {
      const r = await window.bridge.wxImage({
        id: quote.targetId,
        chatId: chat.id,
        connectionId,
        timestamp: quote.targetTimestamp,
        ...(quality === 'original' ? { quality: 'original' } : {}),
      }, true).catch(() => null);
      if (r?.ok && /^data:image\/(jpeg|png|gif|webp);base64,/i.test(r.url)) {
        mediaCache.set(mediaKey, { url: r.url, quality: r.quality });
        return { url: r.url, quality: r.quality };
      }
      return null;
    }
    if (qType === 'sticker' && window.bridge?.wxSticker) {
      const r = await window.bridge.wxSticker({ id: quote.targetId, chatId: chat.id, connectionId, timestamp: quote.targetTimestamp }, true).catch(() => null);
      if (r?.ok && /^data:image\/(jpeg|png|gif|webp);base64,/i.test(r.url)) {
        mediaCache.set(mediaKey, { url: r.url, quality: 'standard' });
        return { url: r.url, quality: 'standard' };
      }
      return null;
    }
    if (qType === 'video' && window.bridge?.wxVideo) {
      const r = await window.bridge.wxVideo({ id: quote.targetId, chatId: chat.id, connectionId, timestamp: quote.targetTimestamp }, true).catch(() => null);
      const local = /^chatshub-media:\/\/local\/[a-f0-9]{48}$/;
      if (r?.ok && local.test(r.poster || '')) return { url: r.poster, quality: 'preview', videoResult: r };
      return r?.ok ? { url: null, videoResult: r } : null;
    }
    return null;
  }
  async function jumpToWechatQuote(quote, chat, message) {
    const connectionId = status?.connectionId;
    if (!chat || !connectionId || !status?.connected) return;
    if (!quote.targetId && quote.targetServerId) {
      $('wxMessageNote').textContent = '正在查找被引用的原始消息…';
      await resolveWechatQuote(quote, chat, message, connectionId);
    }
    if (status?.connectionId !== connectionId || selected?.id !== chat.id) return;
    if (!quote.targetId) {
      notifyApp('未在当前本地记录中找到被引用的原消息，可能已被删除或尚未同步。');
      $('wxMessageNote').textContent = historyWindow
        ? '当前浏览上下文记录 · 可回到最新消息'
        : `微信本机 · 已加载 ${seen.size} 条消息，不代表完整历史`;
      return;
    }
    const existing = [...stack.children].find((node) => node.dataset?.messageId === quote.targetId);
    if (existing) {
      for (const node of stack.querySelectorAll('.wx-search-jump-target')) node.classList.remove('wx-search-jump-target');
      edge.pause();
      existing.classList.add('wx-search-jump-target');
      window.ChatsHubThreadTools?.highlightLocatedRow?.(stack, existing);
      existing.tabIndex = -1;
      existing.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      existing.focus?.({ preventScroll: true });
      updateLatestJump();
      $('wxMessageNote').textContent = '已定位到被引用的原始消息。';
      return;
    }
    if (!window.bridge?.wxMessageWindow) {
      notifyApp('当前来源不支持跨页定位原文。');
      return;
    }
    $('wxMessageNote').textContent = '正在加载原始消息上下文…';
    const result = await window.bridge.wxMessageWindow({
      chatId: chat.id,
      id: quote.targetId,
      timestamp: quote.targetTimestamp,
      connectionId,
    }).catch(() => null);
    if (status?.connectionId !== connectionId || selected?.id !== chat.id) return;
    if (result?.ok) showMessageWindow(chat, result);
    else notifyApp(result?.error || '未能定位到被引用的原消息，可能已被撤回或超出本地记录范围。');
  }
  async function previewWechatQuote(quote, chat, message) {
    const connectionId = status?.connectionId;
    if (!chat || !connectionId || !status?.connected) return;
    if (!quote.targetId && quote.targetServerId) await resolveWechatQuote(quote, chat, message, connectionId);
    if (status?.connectionId !== connectionId || selected?.id !== chat.id) return;
    if (quote.type === 'video') {
      await jumpToWechatQuote(quote, chat, message);
      return;
    }
    let url = quote.mediaUrl, quality = 'preview';
    if (!url && quote.targetId) {
      const loaded = await loadWechatQuoteMediaUrl(quote, chat, connectionId, 'preview');
      if (loaded?.url) { url = loaded.url; quality = loaded.quality || quality; }
    }
    if (!url) {
      notifyApp('引用媒体暂未在本地缓存中可用，正在尝试定位原消息。');
      await jumpToWechatQuote(quote, chat, message);
      return;
    }
    const item = {
      id: quote.targetId || `${message.id}:quote`,
      type: 'image',
      senderName: quote.sender || '引用',
      time: quote.targetTimestamp ? new Date(quote.targetTimestamp * 1000).toISOString() : '',
      mediaDataUrl: url,
      imageQuality: quality,
    };
    const loadOriginal = quote.type === 'image' && quote.targetId && window.bridge?.wxImage
      ? () => window.bridge.wxImage({ id: quote.targetId, chatId: chat.id, connectionId, timestamp: quote.targetTimestamp, quality: 'original' })
      : null;
    showImage(item, { items: [item], provider: 'wechat', name: chat.name || chat.id, loadOriginal });
  }
  function fillWechatBody(element, message, chat = selected, { detachQuote = false } = {}) {
    let text = message.body || (message.type === 'chat' ? '文本暂不可读' : message.label || ({ audio: '语音 · 暂不支持播放', video: '视频 · 暂不支持播放', sticker: '表情 · 暂不支持预览' })[message.type] || '未支持的消息类型');
    if (['audio','video','sticker'].includes(message.type) && !message.body) text = `${message.label || text.split(' · ')[0]} · 暂不可${message.type === 'sticker' ? '预览' : '播放'}`;
    const map = new Map((message.mentions || []).map(({ id, name }) => [id, name]));
    for (const [id, name] of map) {
      const target = new RegExp(`@${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w@.-])`, 'gu');
      text = text.replace(target, () => `@${name}`);
    }
    element.textContent = wechatEmojiText(text);
    const shown = [...map.values()].filter((name) => !text.includes(`@${name}`));
    if (shown.length) {
      const line = document.createElement('small'); line.className = 'wx-mentions'; line.textContent = shown.map((name) => `@${name}`).join(' ');
      element.append(line);
    }
    if (message.quote) {
      const connectionId = status?.connectionId;
      if (window.ChatsHubQuote?.renderQuoteBlock) {
        const block = window.ChatsHubQuote.renderQuoteBlock(message.quote, {
          baseClass: 'wx-quote',
          formatText: wechatEmojiText,
          onJump: (q) => void jumpToWechatQuote(q, chat, message),
          onPreview: (q) => void previewWechatQuote(q, chat, message),
          onCopy: (txt) => void window.ChatsHubQuote?.copyQuoteText(txt, notifyApp),
          onHydrate: ({ quote, block: quoteEl, setThumb, updateQuote }) => {
            if (!chat || !connectionId) return;
            if (!quote.targetId && quote.targetServerId && resolvedQuoteCache.has(`${connectionId}:${chat.id}:${quote.targetServerId}`)) {
              const hit = resolvedQuoteCache.get(`${connectionId}:${chat.id}:${quote.targetServerId}`);
              if (hit) updateQuote(hit);
            }
            if (quote.targetId && ['image', 'sticker'].includes(quote.type)) {
              const cached = mediaCache.get(JSON.stringify([connectionId, chat.id, quote.targetId]));
              if (cached?.url) { setThumb(cached.url); return; }
            }
            const needsResolve = !quote.targetId && !!quote.targetServerId;
            const needsThumb = !quote.mediaUrl && ['image', 'video', 'sticker'].includes(quote.type) && (!!quote.targetId || needsResolve);
            if (!needsResolve && !needsThumb) return;
            quoteHydrations.set(quoteEl, async () => {
              if (!quoteEl.isConnected || status?.connectionId !== connectionId || selected?.id !== chat.id) return;
              if (needsResolve) {
                const beforeId = quote.targetId;
                await resolveWechatQuote(quote, chat, message, connectionId);
                if (!quoteEl.isConnected || status?.connectionId !== connectionId || selected?.id !== chat.id) return;
                if (quote.targetId && quote.targetId !== beforeId) updateQuote(quote);
              }
              if (quote.targetId && !quote.mediaUrl && ['image', 'video', 'sticker'].includes(quote.type)) {
                const loaded = await loadWechatQuoteMediaUrl(quote, chat, connectionId, 'preview');
                if (loaded?.url && quoteEl.isConnected && status?.connectionId === connectionId && selected?.id === chat.id) setThumb(loaded.url);
              }
            });
            quoteObserver?.observe?.(quoteEl);
          },
        });
        if (detachQuote) return block;
        element.append(block);
      } else {
        const block = document.createElement('blockquote'); block.className = 'wx-quote';
        const author = document.createElement('strong'); author.textContent = message.quote.sender || '引用';
        const content = document.createElement('span'); content.textContent = wechatEmojiText(message.quote.text || '引用原文不可用');
        block.append(author, content);
        if (detachQuote) return block;
        element.append(block);
      }
    }
    return null;
  }
  function renderWechatRich(body,chat,message) {
    const rich=message.rich, connectionId=status?.connectionId;
    const make=(tag,text,cls)=>{
      const el=document.createElement(tag);
      if(text)el.textContent=text;
      if(cls)el.className=cls;
      return el;
    };
    const isCurrent=()=>body.isConnected&&connectionId===status?.connectionId&&selected?.id===chat.id;
    const webTarget=value=>{
      try{const url=new URL(value);return /^https?:$/.test(url.protocol)&&!url.username&&!url.password?url:null;}catch{return null;}
    };
    const cover=(url)=>{
      if(!/^https:\/\//i.test(url||''))return null;
      const img=make('img',null,'wx-rich-cover');img.alt='';img.loading='lazy';img.referrerPolicy='no-referrer';
      img.onerror=()=>img.remove();img.src=url;
      return img;
    };
    const entry=(item,{host=false,glyph,extra}={})=>{
      const target=webTarget(item.url), clickable=!!target&&!!window.bridge.wxOpenLink;
      const row=make(clickable?'button':'div',null,'wx-rich-entry');
      if(clickable){
        row.type='button';row.title=target.hostname;
        row.onclick=async()=>{
          if(!isCurrent())return;
          try{
            const r=await window.bridge.wxOpenLink({connectionId,url:target.href});
            if(!r?.ok&&isCurrent())notifyApp(r?.error||'无法打开链接。','error');
          }catch{if(isCurrent())notifyApp('无法打开链接。','error');}
        };
      }
      if(glyph)row.append(make('span',glyph,'wx-rich-glyph'));
      const copy=make('span',null,'wx-rich-copy');
      copy.append(make('strong',wechatEmojiText(item.title||'链接'),'wx-rich-title'));
      if(item.description)copy.append(make('small',wechatEmojiText(item.description),'wx-rich-description'));
      if(host&&target)copy.append(make('small',target.hostname,'wx-rich-host'));
      if(extra)copy.append(extra);
      row.append(copy);
      const thumbnail=cover(item.cover);if(thumbnail)row.append(thumbnail);
      return row;
    };
    const box=make('div',null,'wx-rich-message');box.dataset.kind=rich.kind;
    if(rich.kind==='share'&&rich.articles?.length){
      box.append(make('div',rich.publisher||rich.label,'wx-rich-kicker'));
      const list=make('div',null,'wx-rich-list');
      for(const article of rich.articles)list.append(entry(article,{host:rich.articles.length===1}));
      box.append(list);
    }else if(rich.kind==='contact'){
      const name=rich.title||'微信名片';
      let copyId;
      if(rich.username){
        copyId=make(window.bridge.copyText?'button':'span',rich.username,'wx-rich-contact-id');
        if(window.bridge.copyText){
          copyId.type='button';copyId.title='复制微信账号';
          copyId.setAttribute('aria-label',`复制微信账号：${rich.username}`);
          copyId.onclick=async()=>{
            if(!isCurrent())return;
            try{await window.bridge.copyText(rich.username);if(isCurrent())notifyApp('已复制微信账号。');}
            catch{if(isCurrent())notifyApp('无法复制微信账号。','error');}
          };
        }
      }
      box.append(make('div','微信名片','wx-rich-kicker'),entry({title:name},{glyph:Array.from(name)[0],extra:copyId}));
    }else if(rich.kind==='forwardBundle'){
      box.append(make('div','合并转发','wx-rich-kicker'),entry(rich));
      const preview=make('div',null,'wx-rich-forward');
      const items=rich.items||[], line=item=>make('p',wechatEmojiText(item.sender?`${item.sender}：${item.text}`:item.text));
      for(const item of items.slice(0,3))preview.append(line(item));
      if(items.length>3){
        const more=make('details');more.append(make('summary',`其余 ${items.length-3} 条记录`));
        for(const item of items.slice(3))more.append(line(item));
        preview.append(more);
      }
      if(items.length)box.append(preview);
    }else if(['location','miniProgram','notice','call','music','channel'].includes(rich.kind)){
      box.append(make('div',rich.publisher||rich.label,'wx-rich-kicker'));
      const item=rich.kind==='call'&&rich.seconds?{...rich,description:`${Math.floor(rich.seconds/60)}:${String(rich.seconds%60).padStart(2,'0')}`}:rich;
      const glyph=rich.kind==='location'?'位置':rich.kind==='music'?'音乐':rich.kind==='channel'?'视频号':rich.label==='微信红包'?'红包':rich.label==='微信转账'?'转账':undefined;
      box.append(entry(item,{glyph}));
    }else return false;
    body.replaceChildren(box);
    return true;
  }
  function rememberThread(connection, chatId) {
    if(historyWindow)return;
    const key = `${connection}:${chatId}`;
    threadCache.delete(key);
    if (!seen.size) return;
    // Cache the latest contiguous tail, never the user's old scroll position.
    const displayed = [...stack.children].map((node) => seen.get(node.dataset.messageId)).filter(Boolean);
    const start = Math.max(0, displayed.length - 500);
    const messages = displayed.slice(start);
    const oldest = messages[0]?.timestamp;
    const next = start && oldest ? { before: oldest, skip: messages.filter((row) => row.timestamp === oldest).length } : nextMessage;
    threadCache.set(key, { messages, nextMessage: next });
    if (threadCache.size > 12) threadCache.delete(threadCache.keys().next().value);
  }
  const pageAnchor = (r) => r.nextAnchor || r.nextOffset;
  function reconcileRecalls(messages) {
    const result=resolveWechatRecalls([...seen.values()],messages);
    const ids=new Set(result.remove);
    for(const id of ids)seen.delete(id);
    if(ids.size){
      for(const [body,item] of media.entries()){
        if(!ids.has(item.message?.id))continue;
        media.delete(body);
        observer.unobserve(body);
        const queuedIndex=mediaQueue.indexOf(item);
        if(queuedIndex>=0)mediaQueue.splice(queuedIndex,1);
      }
      for(const node of [...stack.children])if(ids.has(node.dataset.messageId))node.remove();
    }
    return result.rows;
  }
  function insertNewMessages(chat, messages) {
    messages=reconcileRecalls(messages);
    let cursor = stack.firstElementChild;
    for (const m of messages) {
      if (seen.has(m.id)) continue;
      while (cursor && (cursor.className === 'message-day' || Number(cursor.dataset.timestamp) <= (m.timestamp || 0))) cursor = cursor.nextElementSibling;
      const node = messageBubble(chat, m);
      if (cursor) stack.insertBefore(node, cursor); else stack.append(node);
    }
  }
  window.openIndexedWechat=async hit=>{
    const connection=status?.connectionId;
    if(!status?.connected||connection!==hit.connection)return false;
    const chat={id:hit.chat,name:hit.name,isGroup:!!hit.isGroup};
    if(hit.kind==='conversation'){openWechat();void thread(chat);return true;}
    const result=await window.bridge.wxMessageWindow({chatId:hit.chat,id:hit.id,timestamp:hit.ts,connectionId:connection}).catch(()=>null);
    if(!result?.ok||status?.connectionId!==connection)return false;
    openWechat();showMessageWindow(chat,result);return true;
  };
  function showMessageWindow(chat,result,{dateJump=false}={}){
    if(typeof closeSummaryPane==='function')closeSummaryPane();
    const connection=status?.connectionId, previous=selected?.id;
    if(previous&&previous!==chat.id)rememberThread(connection,previous);
    const run=++messageRun;
    historyWindow=true;loadingThread=false;liveQueued=liveCanRetry=false;
    clearTimeout(liveTimer);liveTimer=null;retryOffset=null;
    edge.pause();clearMedia();selected=chat;seen=new Map();
    nextMessage=result.nextAnchor||null;
    stack.replaceChildren(...reconcileRecalls(result.messages).map(m=>messageBubble(chat,m)));
    wx.classList.add('is-reading');reconcileActiveChat(previous,chat.id);
    $('wxMessageSearch').value='';
    $('wxThreadTitle').textContent=chat.name||chat.id;
    if (typeof hydrateWxGroupHeader === 'function') void hydrateWxGroupHeader(chat, connection);
    else $('wxThreadSubtitle').textContent=chat.isGroup?'微信 · 群聊':'微信 · 本机记录';
    $('wxThreadTools').hidden=false;
    $('wxRetryThread').hidden=true;$('wxExport').disabled=!seen.size;
    setAvatar($('wxThreadAvatar'),chat.name||chat.id,wxRows.get(chat.id)?.avatarUrls||chat.avatarUrl,chat.isGroup,chat.id,chat.sessionKind||wxRows.get(chat.id)?.sessionKind||'');
    applyMessageFilter();
    const target=[...stack.children].find(node=>node.dataset.messageId===result.targetId);
    if(target){
      target.classList.add('wx-search-jump-target');target.tabIndex=-1;
      window.ChatsHubThreadTools?.highlightLocatedRow?.(stack,target,{dateJump});
      target.scrollIntoView?.({block:'center',behavior:'instant'});target.focus({preventScroll:true});
    }else $('wxMessageNote').textContent='已打开原会话位置；该消息可能已撤回。';
    updateLatestJump();
    void hydrateThreadAvatars(chat,[...seen.values()].filter(m=>!m.avatarUrl),connection,run);
  }
  async function thread(c, offset = 0, reveal = true) {
    const connection = status?.connectionId;
    if (!status?.connected || !connection) return;
    if (!offset && typeof closeSummaryPane === 'function') closeSummaryPane();
    const run = ++messageRun;
    loadingThread = true;
    if (offset) edge.pause();
    const current = () => run === messageRun && connection === status?.connectionId;
    const startedAt = performance.now();
    retryOffset = null;
    $('wxRetryThread').hidden = true;
    const failed = (error) => {
      $('wxMessageNote').textContent = error || '消息读取失败，请重试。';
      retryOffset = offset;
      $('wxRetryThread').hidden = false;
    };
    try {
      const previousChatId=selected?.id;
      if (!offset && selected && selected.id !== c.id) rememberThread(connection, selected.id);
      const reopenLatest=!offset&&historyWindow;
      if(!offset)historyWindow=false;
      const cacheKey = `${connection}:${c.id}`;
      const sameThread = !offset && !reopenLatest && selected?.id === c.id && seen.size > 0;
      let cached = !offset&&!reopenLatest ? (sameThread ? { nextMessage } : threadCache.get(cacheKey)) : null;
      if(cached?.messages?.length>60){
        const messages=cached.messages.slice(-60), oldest=messages[0]?.timestamp;
        if(oldest)cached={messages,nextMessage:{before:oldest,skip:messages.filter(row=>row.timestamp===oldest).length}};
      }
      const pageLimit = offset ? 100 : 20;
      if (!offset && !sameThread) {
        clearMedia(); selected = c; nextMessage = cached?.nextMessage ?? null; seen = new Map(); stack.replaceChildren();
        if (cached?.messages?.length) {
          // messageBubble records the ID in seen, but does not attach the node.
          // Attach cached rows before merging the latest page, which skips seen IDs.
          stack.append(...cached.messages.map((m) => messageBubble(c, m)));
        }
      }
      if (reveal) wx.classList.add('is-reading');
      if (!offset) {
        $('wxMessageSearch').value = '';
        applyMessageFilter();
        edge.follow();
      }
      setAvatar($('wxThreadAvatar'), c.name || c.id, wxRows.get(c.id)?.avatarUrls || c.avatarUrl, c.isGroup, c.id, c.sessionKind || wxRows.get(c.id)?.sessionKind || '');
      if (typeof renderWxSubtitle === 'function') renderWxSubtitle(c, c.isGroup ? (wxGroupCountCache.get(`${connection}:${c.id}`) || null) : null);
      else $('wxThreadSubtitle').textContent = c.isGroup ? '微信 · 群聊' : '微信 · 本机记录';
      $('wxThreadTools').hidden = false;
      if (!offset) reconcileActiveChat(previousChatId,c.id);
      $('wxExport').disabled = !seen.size;
      $('wxThreadTitle').textContent = c.name || c.id;
      $('wxMessageNote').textContent = offset ? '正在读取更早的本机消息…' : cached ? '正在检查最新消息…' : '正在读取微信本机数据库…';
      const r = await window.bridge.wxMessages(c.id, offset, connection, pageLimit, true);
      if (!current()) return;
      if (!r.ok) { failed(r.error); return; }
      const resolvedChat = r.chat ? { ...c, ...r.chat } : c;
      if (r.chat) {
        selected = resolvedChat;
        $('wxThreadTitle').textContent = resolvedChat.name || resolvedChat.id;
        if (!resolvedChat.isGroup) renderWxSubtitle(resolvedChat, null);
        setAvatar($('wxThreadAvatar'), resolvedChat.name || resolvedChat.id, wxRows.get(resolvedChat.id)?.avatarUrls || resolvedChat.avatarUrl, resolvedChat.isGroup, resolvedChat.id, resolvedChat.sessionKind || wxRows.get(resolvedChat.id)?.sessionKind || '');
      }
      if (resolvedChat.isGroup && typeof hydrateWxGroupHeader === 'function') void hydrateWxGroupHeader(resolvedChat, connection);
      console.info(`[wechat] thread page loaded: ${r.messages.length} messages in ${Math.round(performance.now() - startedAt)}ms`);
      const before = stream.scrollHeight, top = stream.scrollTop;
      let mergeCached = !!cached;
      if (cached) {
        const latest = [...r.messages];
        let cursor = r.nextOffset, covered = latest.some((row) => seen.has(row.id));
        // Reopening with new arrivals must not stitch two disjoint ranges
        // together and present the gap as part of a continuous history.
        for (let i = 0; !covered && cursor != null && i < 4; i++) {
          const page = await window.bridge.wxMessages(c.id, cursor, connection, 100, true).catch(() => null);
          if (!current()) return;
          if (!page?.ok || (page.nextOffset != null && page.nextOffset <= cursor)) break;
          latest.push(...page.messages);
          covered = page.messages.some((row) => seen.has(row.id));
          cursor = page.nextOffset;
        }
        if (covered || cursor == null) {
          const added = new Set(latest.filter((row) => !seen.has(row.id)).map((row) => row.id)).size;
          nextMessage = typeof cached.nextMessage === 'number' ? cached.nextMessage + added : cached.nextMessage;
          insertNewMessages(c, latest.sort((a,b) => (a.timestamp || 0) - (b.timestamp || 0)));
        } else {
          // The cached tail and the new page are too far apart. Start at the
          // current newest page instead of reopening a disconnected old range.
          clearMedia(); seen = new Map(); stack.replaceChildren();
          mergeCached = false;
        }
      }
      if (!mergeCached) {
        const fragment = document.createDocumentFragment();
        for (const m of reconcileRecalls(r.messages)) if (!seen.has(m.id)) fragment.append(messageBubble(c, m));
        stack.prepend(fragment);
        nextMessage = pageAnchor(r);
      }
      applyMessageFilter();
      if (offset) stream.scrollTop = top + stream.scrollHeight - before;
      else edge.follow();
      rememberThread(connection, c.id);
      void hydrateThreadAvatars(c, [...seen.values()].filter((message) => !message.avatarUrl), connection, run);
      if (!r.messages.length && !seen.size) {
        const isFeedFolder = ['official_accounts', 'service_accounts'].includes(resolvedChat.sessionKind);
        $('wxMessageNote').textContent = isFeedFolder
          ? `此条目为微信原生「${resolvedChat.name || resolvedChat.id}」信息流入口，本机聊天库未保存其内容；请在微信中查看。`
          : '本机数据库未返回此会话的消息。可刷新会话列表或重新连接微信后重试。';
      }
    } catch (error) {
      if (current()) {
        console.error('[wechat] thread page failed:', error);
        failed(error?.message || '消息读取失败，请检查微信连接后重试。');
      }
    }
    finally {
      if (current()) {
        loadingThread = false;
        updateLatestJump();
        $('wxExport').disabled = !seen.size;
        if (liveQueued) armLive();
      }
    }
  }
  function messageBubble(c, m) {
    const timeIso = m.timestamp && Number.isFinite(new Date(m.timestamp * 1000).valueOf()) ? new Date(m.timestamp * 1000).toISOString() : '';
    seen.set(m.id, { ...m, time: timeIso });
    const article = document.createElement('article'), bubble = document.createElement('div'), header = document.createElement('div'), sender = document.createElement('span'), body = document.createElement('div');
    article.dataset.timestamp = String(m.timestamp || 0);
    article.dataset.sender = m.senderId || '';
    article.dataset.messageId = m.id;
    article.className = m.fromMe ? 'msg me' : 'msg'; bubble.className = 'message-bubble'; header.className = 'message-header'; body.className = 'body';
    if(m.type==='revoked'||m.type==='system'){
      article.className=`msg wx-recall-notice${m.type==='system'?' wx-system-notice':''}`;
      const text=document.createElement('span');text.className='wx-notice-text';
      if(m.noticeParts?.length){
        for(const part of m.noticeParts){
          const span=document.createElement('span');span.textContent=part.text;
          if(part.name)span.className='wx-notice-name';
          text.append(span);
        }
      }else text.textContent=m.body||(m.type==='revoked'?'撤回了一条消息':'系统消息');
      article.append(text);
      if(timeIso){const time=document.createElement('time');time.className='message-meta-time';time.dateTime=timeIso;time.textContent=threadClockLabel(new Date(timeIso));article.append(time);}
      return article;
    }
    sender.textContent = m.senderName || (m.fromMe ? '我' : c.isGroup ? '未知成员' : c.name);
    let quoteBlock = null;
    if (m.type==='audio' && window.bridge.wxVoice) renderWechatVoice(body,c,m);
    else if (m.type==='document' && window.bridge.wxDocument) renderWechatDocument(body,c,m);
    else if (!m.rich || !renderWechatRich(body,c,m)) quoteBlock = fillWechatBody(body, m, c, { detachQuote: true });
    header.append(sender);
    if (timeIso) {
      const time = document.createElement('time');
      time.className = 'message-meta-time'; time.dateTime = timeIso;
      time.textContent = threadClockLabel(new Date(timeIso));
      header.append(time);
    }
    if (m.type === 'image' || m.type === 'video' || m.type === 'sticker') {
      bubble.classList.add('is-bare-media');
      setUpMedia(body,c,m,timeIso);
    }
    bubble.append(body);
    const content = document.createElement('div'), avatar = document.createElement('span');
    content.className = 'message-content';
    avatar.className = 'message-avatar'; avatar.setAttribute('aria-hidden', 'true');
    setAvatar(avatar, sender.textContent, m.avatarUrl || (!m.fromMe && !c.isGroup ? c.avatarUrl : null));
    content.append(header, bubble);
    if (quoteBlock) content.append(quoteBlock);
    article.append(avatar, content);
    return article;
  }
  let playingVoice=null, voicePlayer=null, voiceRun=0;
  stopWechatVoice=()=>{
    voiceRun++;
    if(voicePlayer){voicePlayer.pause();voicePlayer.removeAttribute('src');voicePlayer.load();voicePlayer=null;}
    playingVoice?.paint('idle');playingVoice=null;
  };
  function renderWechatVoice(body,chat,message){
    const box=document.createElement('div'), bar=document.createElement('div'), play=document.createElement('button');
    const glyph=document.createElement('span'), wave=document.createElement('span'), time=document.createElement('span');
    const convert=document.createElement('button'), detail=document.createElement('span'), playNote=document.createElement('span');
    const connectionId=status?.connectionId, input={id:message.id,chatId:chat.id,connectionId,timestamp:message.timestamp,...(message.voiceRef?{voiceRef:message.voiceRef}:{})};
    const current=()=>connectionId===status?.connectionId&&selected?.id===chat.id&&body.isConnected;
    let duration=message.durationMs, transcript=null, transcribing=false;
    box.className='wx-voice';bar.className='wx-voice-bar';play.className='wx-voice-play';
    glyph.className='wx-voice-glyph';wave.className='wx-voice-wave';time.className='wx-voice-time';convert.className='wx-voice-convert quiet';
    detail.className='wx-voice-detail';playNote.className='wx-voice-detail';
    play.type=convert.type='button';convert.textContent='转文字';detail.hidden=playNote.hidden=true;
    glyph.setAttribute('aria-hidden','true');wave.setAttribute('aria-hidden','true');detail.setAttribute('role','status');playNote.setAttribute('role','status');
    const format=(ms)=>{const n=Math.ceil(ms/1000);return `${Math.floor(n/60)}:${String(n%60).padStart(2,'0')}`;};
    const paint=(state,elapsed)=>{
      bar.dataset.state=state;
      play.setAttribute('aria-label',state==='playing'?'暂停语音':state==='loading'?'取消加载语音':'播放语音');
      time.textContent=duration?state==='playing'&&elapsed>0?`${format(Math.floor(elapsed)*1000)} / ${format(duration)}`:format(duration):'语音';
    };
    const item={paint};
    for(let i=0;i<4;i++)wave.append(document.createElement('i'));
    play.append(glyph,wave,time);bar.append(play);if(macDiskSettings)bar.append(convert);box.append(bar,playNote,detail);body.replaceChildren(box);paint('idle');
    play.onclick=async()=>{
      if(!current()||!visible())return;
      if(playingVoice===item){
        if(bar.dataset.state==='loading'){stopWechatVoice();return;}
        if(voicePlayer){
          if(!voicePlayer.paused){voicePlayer.pause();paint('paused');}
          else {try{await voicePlayer.play();}catch{stopWechatVoice();playNote.hidden=false;playNote.textContent='无法播放这段语音，请重试。';}}
          return;
        }
      }
      stopWechatVoice();playingVoice=item;const run=voiceRun;
      playNote.hidden=true;paint('loading');
      const active=()=>run===voiceRun&&current()&&visible();
      const fail=(error)=>{if(active()){stopWechatVoice();playNote.hidden=false;playNote.textContent=error||'读取语音失败，请重试。';}};
      try{
        const r=await window.bridge.wxVoice({...input,action:'play'});
        if(!active())return;
        if(!r?.ok||!/^data:audio\/wav;base64,/.test(r.url)){fail(r?.error);return;}
        duration=r.durationMs||duration;
        const audio=voicePlayer=new Audio(r.url);
        audio.onplaying=()=>{if(active())paint('playing',audio.currentTime);};
        audio.ontimeupdate=()=>{if(active()&&!audio.paused)paint('playing',audio.currentTime);};
        audio.onended=()=>{if(active())stopWechatVoice();};
        audio.onerror=()=>fail('无法播放这段语音，请重试。');
        await audio.play();
      }catch{fail('无法播放这段语音，请重试。');}
    };
    convert.onclick=async()=>{
      if(!current()||transcribing)return;
      if(transcript){detail.hidden=!detail.hidden;convert.textContent=detail.hidden?'转文字':'收起';return;}
      transcribing=convert.disabled=true;detail.hidden=false;detail.textContent='正在本机转文字…';
      try{
        const r=await window.bridge.wxVoice({...input,action:'transcribe'});
        if(!current())return;
        if(!r?.ok){detail.textContent=r?.error||'转文字失败，请重试。';return;}
        transcript=r.text;detail.textContent=transcript;convert.textContent='收起';
        duration=r.durationMs||duration;if(playingVoice!==item)paint('idle');
      }catch{if(current())detail.textContent='转文字失败，请重试。';}
      finally{transcribing=convert.disabled=false;}
    };
  }
  function renderWechatDocument(body,chat,message) {
    const attachment=message.attachment;
    const name=attachment?.name || message.body || '微信文件';
    const ext=/\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toUpperCase() || '文件';
    const bytes=attachment?.size;
    const unit=bytes>=1024**3?'GB':bytes>=1024**2?'MB':bytes>=1024?'KB':'B';
    const divisor={GB:1024**3,MB:1024**2,KB:1024,B:1}[unit];
    const size=Number.isSafeInteger(bytes) && bytes>0 ? `${(bytes/divisor).toLocaleString('zh-CN',{maximumFractionDigits:1})} ${unit}` : '';
    const connectionId=status?.connectionId;
    const card=document.createElement('div'), file=document.createElement('button'), icon=document.createElement('span');
    const info=document.createElement('span'), title=document.createElement('strong'), meta=document.createElement('small');
    const reveal=document.createElement('button'), note=document.createElement('small');
    const canOpen=attachment?.openable===true;
    card.className='wx-document';file.className='wx-document-main';reveal.className='wx-document-reveal quiet';
    note.className='wx-document-note';info.className='wx-document-info';icon.className='wx-document-icon';
    file.type=reveal.type='button';icon.setAttribute('aria-hidden','true');icon.textContent=ext.length>4?'文件':ext;
    title.textContent=name;title.title=name;
    meta.textContent=[size,canOpen?'打开文件':'在文件夹中显示'].filter(Boolean).join(' · ');
    file.setAttribute('aria-label',`${canOpen?'打开文件':'在文件夹中显示'}：${name}`);
    reveal.textContent='在文件夹中显示';reveal.hidden=!canOpen;
    note.hidden=true;note.setAttribute('role','status');
    info.append(title,meta);file.append(icon,info);card.append(file,reveal,note);body.replaceChildren(card);
    const launch=async(action)=>{
      if (file.disabled || !connectionId || status?.connectionId!==connectionId || selected?.id!==chat.id) return;
      file.disabled=reveal.disabled=true;note.hidden=false;note.textContent='正在查找本机附件…';
      try {
        const r=await window.bridge.wxDocument({id:message.id,chatId:chat.id,connectionId,timestamp:message.timestamp,action});
        if (status?.connectionId!==connectionId || selected?.id!==chat.id) return;
        note.hidden=!!r?.ok;
        note.textContent=r?.ok?'':r?.error || '未能读取本机附件，请重试。';
      } catch { note.textContent='未能读取本机附件，请重试。'; }
      finally { file.disabled=reveal.disabled=false; }
    };
    file.onclick=()=>launch(canOpen?'open':'reveal');
    reveal.onclick=()=>launch('reveal');
  }
  async function hydrateThreadAvatars(chat, messages, connection, run) {
    const users = [...new Set(messages.map((message) => message.senderId).filter((id) => typeof id === 'string' && id))].slice(0,100);
    if (!users.length) return;
    try {
      const result = await window.bridge.wxMessageAvatars(chat.id, users, connection);
      if (!result.ok || status?.connectionId !== connection || messageRun !== run || selected?.id !== chat.id) return;
      const avatars = new Map(Object.entries(result.avatars || {}));
      if (!avatars.size) return;
      for (const article of stream.querySelectorAll('.msg')) {
        const avatarUrl = avatars.get(article.dataset.sender);
        if (!avatarUrl) continue;
        const message = seen.get(article.dataset.messageId);
        if (message) message.avatarUrl = avatarUrl;
        const fallback = article.querySelector('.message-avatar');
        if (fallback) setAvatar(fallback, message?.senderName || article.dataset.sender, avatarUrl, false, article.dataset.sender);
      }
      rememberThread(connection, chat.id);
    } catch (error) { console.warn('[wechat] group avatar hydration failed:', error); }
  }
  function refreshLiveList() {
    if(!status?.connected)return;
    return chats({refresh:true,quiet:true,light:true});
  }
  function armLive() {
    if(!visible()||!status?.connected||historyWindow||!liveQueued||liveTimer||liveRunning||loadingThread)return;
    liveTimer=setTimeout(()=>{liveTimer=null;void refreshLive();},liveDelay);
  }
  function scheduleLive(event) {
    if (!status?.connected) return;
    if (!visible()) {
      if (!liveListTimer && (event?.transport || !document.hidden)) {
        const connection = status.connectionId;
        liveListTimer = setTimeout(async () => {
          await chatLoad;
          if (status?.connectionId !== connection) return;
          liveListTimer = null;
          void refreshLiveList();
        }, 350);
      }
      return;
    }
    if(historyWindow||(event?.transport==='native'&&event.chatId&&selected?.id!==event.chatId)){
      if(!liveListTimer)liveListTimer=setTimeout(()=>{liveListTimer=null;void refreshLiveList();},350);
      return;
    }
    liveQueued=true;
    liveDelay=event?.transport==='file'?80:350;
    liveCanRetry ||= !!event?.transport;
    armLive();
  }
  async function refreshLive() {
    if (!visible() || !status?.connected || historyWindow || loadingThread || liveRunning) return;
    liveRunning=true;liveQueued=false;
    const retry=liveCanRetry;liveCanRetry=false;
    const c=selected, connection=status.connectionId, run=messageRun;
    const current=()=>visible()&&connection===status?.connectionId&&run===messageRun;
    let found=false;
    try {
      if(!c){void refreshLiveList();return;}
      const incoming=new Map();
      let offset=0,firstPageNext=null;
      for(;;){
        // Queue the current conversation read first. List metadata never gates painting.
        const request=window.bridge.wxMessages(c.id,offset,connection,20,undefined,true);
        if(!offset)void refreshLiveList();
        const r=await request;
        if(!current())return;
        if(!r.ok)throw new Error('live_read_failed');
        if(!offset)firstPageNext=pageAnchor(r);
        for(const m of r.messages)if(!seen.has(m.id))incoming.set(m.id,m);
        if(!seen.size||r.messages.some(m=>seen.has(m.id))||r.nextOffset==null)break;
        if(!r.messages.length||!Number.isSafeInteger(r.nextOffset)||r.nextOffset<=offset||r.nextOffset>100000)throw new Error('live_invalid_offset');
        offset=r.nextOffset;
      }
      found=incoming.size>0;
      liveFailures=0;
      if($('wxMessageNote').dataset.liveError==='1'){delete $('wxMessageNote').dataset.liveError;$('wxMessageNote').textContent='';}
        if (current() && incoming.size) {
          if (!seen.size) nextMessage = firstPageNext;
          else if (typeof nextMessage === 'number') nextMessage += incoming.size;
          const atBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 64;
          const top = stream.scrollTop;
          let anchor = null;
          if (!atBottom && stack.children.length) {
            let low = 0, high = stack.children.length;
            while (low < high) {
              const mid = (low + high) >> 1;
              const node = stack.children[mid];
              if (node.offsetTop + node.offsetHeight <= top) low = mid + 1;
              else high = mid;
            }
            let cand = stack.children[low];
            while (cand && (!cand.dataset.messageId || cand.hidden)) cand = cand.nextElementSibling;
            anchor = cand || null;
          }
          const anchorOffset = anchor?.offsetTop;
          const rows = [...incoming.values()].sort((a,b) => (a.timestamp || 0) - (b.timestamp || 0));
          insertNewMessages(c, rows);
          rememberThread(connection, c.id);
          void hydrateThreadAvatars(c, rows, connection, run);
          applyMessageFilter();
          if (atBottom) edge.follow();
          else if (anchor) stream.scrollTop = top + anchor.offsetTop - anchorOffset;
          $('wxExport').disabled = false;
          updateLatestJump();
        }
      if(current())updateLatestJump();
    } catch {
      liveFailures++;
      if (current() && liveFailures >= 3 && !$('wxMessageNote').textContent) {
        $('wxMessageNote').dataset.liveError = '1';
        $('wxMessageNote').textContent = '实时同步暂不可用，可点击刷新重试。';
      }
    }
    finally {
      liveRunning=false;
      if(current()&&retry&&!found&&!liveQueued){liveQueued=true;liveDelay=600;}
      armLive();
    }
  }
  const media = new Map(), mediaQueue = [], quoteHydrations = new Map(), resolvedQuoteCache = new Map();
  let pumping = false, toRetry = null, mediaBusy = false, creds = null;
  const quoteObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
    if (currentPage !== 'chats' || wx.hidden) return;
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const run = quoteHydrations.get(entry.target);
      quoteObserver.unobserve(entry.target);
      quoteHydrations.delete(entry.target);
      if (run) void run();
    }
  }, { root: stream, rootMargin: '160px 0px' }) : null;
  const observer = new IntersectionObserver((entries) => {
    if (currentPage !== 'chats' || wx.hidden) return;
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const item = media.get(entry.target);
      if (item?.state === 'pending') enqueue(item);
    }
  }, { root: stream, rootMargin: '120px 0px' });
  function clearMedia() {
    stopWechatVoice?.();
    for (const video of stream.querySelectorAll?.('video') || []) { video.pause(); video.removeAttribute('src'); video.load(); }
    if (viewerScope?.provider === 'wechat' && $('imageViewer').open) $('imageViewer').close();
    window.ChatsHubQuote?.closeQuoteContextMenu?.();
    window.ChatsHubThreadTools?.closeMessageContextMenu?.();
    window.ChatsHubThreadTools?.closeDatePopover?.();
    wxSelection?.setEnabled?.(false);
    quoteObserver?.disconnect?.(); quoteHydrations.clear();
    observer.disconnect(); media.clear(); mediaQueue.length = 0; toRetry = null;
    $('wxMediaReturn').hidden = true;
  }
  const validMedia = (item) => media.get(item.body) === item && item.connectionId === status?.connectionId && selected?.id === item.chat.id && item.body.isConnected;
  function goToMediaSettings(item) {
    toRetry = item;
    $('wxMediaReturn').hidden = false;
    openSourceSettings('wechat',{advanced:true,focusId:'wxMediaSettingsTitle'});
  }
  function showMediaFallback(item, text, action = 'retry') {
    if(item.videoFrame){paintVideoFrame(item,'failed',text,action==='retry');return;}
    const note = document.createElement('span'); note.className = 'hint'; note.textContent = text;
    const image=['image','sticker'].includes(item.message.type);
    const target=image?document.createElement('span'):item.body;
    if(image){target.className='wx-image-frame wx-media-placeholder';item.body.replaceChildren(target);}
    target.replaceChildren(note);
    if (action === 'none') return;
    if (action === 'settings' && typeof window.bridge.wxMediaAuto === 'function') {
      const autoBtn = document.createElement('button'); autoBtn.type = 'button'; autoBtn.className = 'quiet';
      autoBtn.textContent = '自动获取图片密钥';
      autoBtn.onclick = async () => {
        const connId = item.connectionId;
        if (!connId || connId !== status?.connectionId) return;
        autoBtn.disabled = true;
        note.textContent = window.bridge.platform === 'win32'
          ? '正在推导图片密钥（若缓存未命中将扫描微信内存）…'
          : '正在从本机微信缓存推导图片密钥…';
        const unsub = typeof window.bridge.onWxMediaKeyStatus === 'function'
          ? window.bridge.onWxMediaKeyStatus((ev) => { if (ev?.connectionId === connId && ev.message) note.textContent = ev.message; })
          : () => {};
        try {
          const r = await window.bridge.wxMediaAuto({ connectionId: connId, save: true });
          if (r?.ok) {
            mediaRevision++; mediaCache.clear();
            for (const entry of media.values()) {
              if (entry.connectionId === connId && (entry.state === 'failed' || entry.state === 'pending')) {
                entry.state = 'pending'; entry.revision = mediaRevision;
                observer.unobserve(entry.body); observer.observe(entry.body);
              }
            }
            if (validMedia(item)) enqueue(item, true);
            if (currentPage === 'settings' && !$('wxConfig').hidden) void creds?.refreshMediaSettings(true);
            return;
          }
          note.textContent = r?.error || text;
        } catch {
          note.textContent = '自动获取图片密钥失败，请打开设置配置或重试。';
        } finally {
          unsub();
          autoBtn.disabled = false;
        }
      };
      target.append(autoBtn);
    }
    const button = document.createElement('button'); button.type = 'button'; button.className = 'quiet';
    button.textContent = action === 'settings' ? '检查图片密钥' : '重试';
    button.onclick = () => action === 'settings' ? goToMediaSettings(item) : enqueue(item,true);
    target.append(button);
  }
  function setUpMedia(body,chat,message,time) {
    const item = { body,chat,message,time,connectionId:status?.connectionId,state:'pending', revision:mediaRevision };
    body.classList.add('wx-bubble-media');
    media.set(body,item);
    item.cacheKey=JSON.stringify([item.connectionId,chat.id,message.id]);
    if (message.type==='image'||message.type==='sticker') {
      const cached=mediaCache.get(item.cacheKey);
      if(cached){renderThumbnail(item,cached.url,cached.quality);return;}
      renderMediaPlaceholder(item,false);
    } else {
      item.videoFrame=document.createElement('div');item.videoFrame.className='wx-video-frame';
      body.replaceChildren(item.videoFrame);
      paintVideoFrame(item,'pending');
    }
    observer.observe(body);
  }
  function paintVideoFrame(item,state,error,retry=false){
    const frame=item.videoFrame;
    frame.dataset.state=state;frame.setAttribute('aria-busy',String(state==='loading'));
    const panel=document.createElement('div'), glyph=document.createElement('span'), label=document.createElement('span');
    panel.className='wx-video-placeholder';glyph.className=state==='loading'?'wx-media-spinner':'wx-video-glyph';
    glyph.setAttribute('aria-hidden','true');
    label.setAttribute('role','status');label.className='wx-video-status';
    label.textContent=state==='failed'?'视频加载失败':state==='loading'?'正在读取本机视频…':'视频待加载';
    panel.append(glyph,label);
    if(error){const note=document.createElement('span');note.className='wx-video-note';note.textContent=error;panel.append(note);}
    if(state==='pending'||retry){
      const button=document.createElement('button');button.type='button';button.className='quiet';
      button.textContent=retry?'重新查找':'加载视频';
      button.onclick=()=>{item.refreshVideo=retry;enqueue(item,true);};
      panel.append(button);
    }
    frame.replaceChildren(panel);
    return panel;
  }
  function renderMediaPlaceholder(item,loading){
    const frame=document.createElement('span'),indicator=document.createElement('span'),label=document.createElement('span');
    frame.className='wx-image-frame wx-media-placeholder';frame.setAttribute('aria-busy',String(loading));
    indicator.className=loading?'wx-media-spinner':'wx-media-glyph';indicator.setAttribute('aria-hidden','true');
    label.textContent=item.message.type==='sticker'?(loading?'正在读取表情…':'表情待加载'):(loading?'正在读取图片…':'图片待加载');
    frame.append(indicator,label);item.body.replaceChildren(frame);
  }
  function enqueue(item, priority = false) {
    if (!validMedia(item) || item.state === 'queued' || item.state === 'loading') return;
    item.state = 'queued';item.revision=mediaRevision;
    if (priority) mediaQueue.unshift(item); else mediaQueue.push(item);
    void pumpMedia();
  }
  async function pumpMedia() {
    if (pumping) return;
    pumping = true;
    try {
      while (mediaQueue.length) {
        const item = mediaQueue.shift();
        if (!validMedia(item)) continue;
        if (wx.hidden || currentPage !== 'chats') {
          item.state = 'pending';
          observer.unobserve(item.body);
          observer.observe(item.body);
          continue;
        }
        item.state = 'loading';
        const image = item.message.type === 'image' || item.message.type === 'sticker';
        if(image){
          const cached=mediaCache.get(item.cacheKey);
          if(cached){renderThumbnail(item,cached.url,cached.quality);continue;}
          renderMediaPlaceholder(item,true);
        }else paintVideoFrame(item,'loading');
        try {
          const input = { id:item.message.id, chatId:item.chat.id, connectionId:item.connectionId };
          const refreshVideo=item.refreshVideo===true;
          item.refreshVideo=false;
          const result = item.message.type === 'sticker' ? await window.bridge.wxSticker(input, true) : image ? await window.bridge.wxImage(input, true)
            : await window.bridge.wxVideo({...input, timestamp:item.message.timestamp, refresh:refreshVideo}, true);
          const photo=image&&result?.ok&&/^data:image\/(jpeg|png|gif|webp);base64,/.test(result.url);
          if(photo&&item.connectionId===status?.connectionId&&item.revision===mediaRevision)mediaCache.set(item.cacheKey,{url:result.url,quality:result.quality});
          if (!validMedia(item)||(image&&item.revision!==mediaRevision)) continue;
          if (!result?.ok) {
            item.state = 'failed';
            const keyIssue = item.message.type === 'image' && ['image_key_required','image_key_invalid'].includes(result?.code);
            const action = keyIssue ? 'settings' : ['image_missing','sticker_missing','image_format','image_wxgf','image_reference_missing','video_reference_missing'].includes(result?.code) ? 'none' : 'retry';
            showMediaFallback(item,result?.error || '媒体不可用。', action);
            continue;
          }
          if (photo) {
            renderThumbnail(item,result.url,result.quality);
          } else if (!image && playVideoCandidates(item,result)) {
            // The player can try another copy without changing the message layout.
          } else { item.state = 'failed'; showMediaFallback(item,'媒体格式不可用。'); }
        } catch { if (validMedia(item)) { item.state = 'failed'; showMediaFallback(item,'媒体读取失败，请重试。'); } }
      }
    } finally { pumping = false; }
  }
  function playVideoCandidates(item,result) {
    const local=/^chatshub-media:\/\/local\/[a-f0-9]{48}$/;
    const candidates=[result,...(Array.isArray(result.alternates)?result.alternates.slice(0,2):[])].filter(
      (candidate,index,all)=>local.test(candidate?.url||'')&&all.findIndex(row=>row?.url===candidate.url)===index);
    if(!candidates.length)return false;
    const frame=item.videoFrame;
    let decodeFailed=false, networkFailed=false;
    function play(index){
      if(!validMedia(item))return;
      const {url,poster}=candidates[index];
      const panel=paintVideoFrame(item,'loading');
      item.state='loading';
      const video=document.createElement('video');
      video.controls=true;video.preload='metadata';video.playsInline=true;
      if(local.test(poster||''))video.poster=poster;
      video.onloadedmetadata=()=>{
        if(!validMedia(item)||video.parentElement!==frame)return;
        panel.remove();frame.dataset.state='ready';frame.setAttribute('aria-busy','false');item.state='ready';
      };
      video.onerror=()=>{
        if(!validMedia(item)||video.parentElement!==frame)return;
        decodeFailed||=video.error?.code===3;
        networkFailed||=video.error?.code===2;
        video.onerror=video.onloadedmetadata=null;
        video.remove();video.removeAttribute('src');video.load?.();
        if(index+1<candidates.length){play(index+1);return;}
        item.state='failed';
        showMediaFallback(item,decodeFailed?'已找到视频，但应用内播放器解码失败。可在微信里播放原视频。'
          :networkFailed?'本地视频读取中断。请重新查找后再试。'
          :'已找到视频，但应用内播放器无法打开。缓存可能不完整，或播放器不支持其格式。','retry');
      };
      frame.append(video);video.src=url;
    }
    play(0);
    return true;
  }
  function renderThumbnail(item,url,quality) {
    item.state = 'ready'; item.url = url; item.imageQuality = quality;
    const button = document.createElement('button'), image = document.createElement('img');
    button.type = 'button'; button.className = item.message.type === 'sticker' ? 'message-media-button wx-image-frame is-sticker' : 'message-media-button wx-image-frame'; button.setAttribute('aria-label','放大图片');
    image.className = 'message-media-image'; image.alt = '图片消息';
    image.onerror = () => { if (validMedia(item)) { item.state = 'failed'; item.url = null; mediaCache.delete(item.cacheKey); showMediaFallback(item,'图片文件不完整或无法显示。'); } };
    image.src = url; button.append(image); item.body.replaceChildren(button);
    button.onclick = () => {
      const visible = [...media.values()].filter((m) => validMedia(m) && m.url).sort((a,b) => (a.message.timestamp || 0) - (b.message.timestamp || 0));
      const items = visible.map((m) => ({ ...m.message, time:m.time, mediaDataUrl:m.url, imageQuality:m.imageQuality }));
      const loadOriginal = (message) => validMedia(item) && !wx.hidden && currentPage === 'chats'
        ? window.bridge.wxImage({ id:message.id, chatId:item.chat.id, connectionId:item.connectionId, ...(message.timestamp ? { timestamp: message.timestamp } : {}), quality:'original' })
        : null;
      showImage(items[visible.indexOf(item)], { items, provider:'wechat', name:item.chat.name, loadOriginal });
    };
    if(media.size>100){
      const loaded=[...media.values()].filter(m=>m.url);
      if(loaded.length>100){
        const viewport=stream.getBoundingClientRect();
        for(const other of loaded.slice(0,-100)){
          if(other===item)continue;
          const bounds=other.body.getBoundingClientRect();
          if(bounds.bottom>=viewport.top-160&&bounds.top<=viewport.bottom+160)continue;
          other.url=null;other.state='pending';renderMediaPlaceholder(other,false);
          observer.unobserve(other.body);observer.observe(other.body);
        }
      }
    }
  }
  creds = window.bindWechatCredentials?.({
    getStatus: () => status,
    getLoadedConnection: () => loadedConnection,
    getWxRows: () => wxRows,
    getSelected: () => selected,
    getToRetry: () => toRetry,
    onMediaUpdated: () => { mediaRevision++; mediaCache.clear(); },
    getMediaBusy: () => mediaBusy,
    setMediaBusy: (value) => { mediaBusy = value; },
    change,
  });
  $('wxMediaReturn').onclick = () => {
    const item = toRetry; toRetry = null; $('wxMediaReturn').hidden = true;
    selectConversationSource('wechat'); switchPage('chats');
    if (item && validMedia(item)) enqueue(item,true);
  };
  $('wxBackToChats').onclick = () => { stopWechatVoice?.(); wx.classList.remove('is-reading'); (list.querySelector('[aria-current]') || $('wxChatSearch')).focus(); };
  $('wxRefreshChats').onclick = () => void chats({ refresh: true });
  $('wxRetryThread').onclick = () => { if (selected && retryOffset !== null) void thread(selected, retryOffset); };
  function loadEarlier(automatic = false) {
    if (selected && nextMessage != null && !loadingThread && (!automatic || retryOffset == null)) void thread(selected, nextMessage);
  }
  $('wxLatestMessages').onclick = () => { if (selected && status?.connectionId) {
      stream.focus({ preventScroll: true });
      if(historyWindow){void thread(selected);return;}
      edge.follow();
      updateLatestJump();
    } };
  let lastScroll = 0;
  stream.addEventListener('scroll', () => {
    const top = Math.max(0, stream.scrollTop), movingUp = top < lastScroll;
    lastScroll = top;
    if (movingUp && top <= 4) loadEarlier(true);
    updateLatestJump();
  }, { passive: true });
  stream.addEventListener('wheel', (event) => {
    if (event.deltaY < 0 && stream.scrollTop <= 4) loadEarlier(true);
  }, { passive: true });
  $('wxBrowse').onclick = () => openWechat({ remember:true });
  $('wxMarkAllRead').onclick = () => {
    const scope = unreadScope();
    if (!scope) return;
    const rows = [...wxRows.values()];
    conversationUnread.readAll(scope, rows);
    updateConversationNavUnread('wechat', scope, rows);
    applyChatsFilter();
  };
  $('chatWx').onclick = $('chatWxInWx').onclick = () => {
    const first = wx.hidden;
    if (first) {
      wx.classList.remove('is-reading');
      if ($('wxChatSearch').value) { $('wxChatSearch').value = ''; applyChatsFilter(); }
    }
    openWechat({ first, remember:true }); $('chatWxInWx').focus();
  };
  for (const id of ['chatWa','chatWaInWx']) $(id).addEventListener('click', () => { for (const video of stream.querySelectorAll('video')) video.pause(); });
  window.bridge.onWxDataChanged?.(event => { if (event.connectionId === status?.connectionId) scheduleLive(event); });
  document.addEventListener('visibilitychange', scheduleLive);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stopWechatVoice?.();});
  window.addEventListener('focus', () => { updateLatestJump(); scheduleLive(); });
  // The watcher can miss a WAL replacement or fire just before commit.
  window.setInterval(scheduleLive, 15000);
  let statusEvents = 0;
  function showStartupState(s) {
    present(s);
    if (currentPage === 'settings' && !$('wxConfig').hidden && $('wxAdvanced').open) {
      void creds?.refreshDbSettings(true); void creds?.refreshMediaSettings(true); void creds?.loadImageChats(true);
    }
    if (!s.hasRuntime) $('wxNote').textContent = '此安装包未包含微信原生读取组件。';
    else if (s.restoreState === 'connecting') $('wxNote').textContent = '正在恢复已安全记住的微信账号…';
    else if (s.restoreState === 'failed') $('wxNote').textContent = s.restoreError || '自动连接未完成，可重新连接或检查账号配置。';
    else if (s.restoreState === 'restored') $('wxNote').textContent = s.restoreError || '已自动恢复微信连接。';
  }
  window.lookupWxChatAvatar = (chatId) => {
    const row = wxRows.get(chatId);
    return row ? (row.avatarUrls || row.avatarUrl || null) : null;
  };
  window.hydrateWxSearchAvatars = async (chatIds, expectedConn) => {
    if (!window.bridge.wxChatAvatars || !expectedConn || status?.connectionId !== expectedConn) return {};
    const unique = [...new Set((chatIds || []).filter((id) => typeof id === 'string' && id && !window.lookupWxChatAvatar(id)))];
    const resolved = {};
    for (let i = 0; i < unique.length; i += 8) {
      if (status?.connectionId !== expectedConn) break;
      const chunk = unique.slice(i, i + 8);
      const r = await window.bridge.wxChatAvatars(chunk, expectedConn).catch(() => null);
      if (!r?.ok || status?.connectionId !== expectedConn) break;
      for (const id of chunk) {
        const photos = Object.hasOwn(r.avatars || {}, id) ? r.avatars[id] : null;
        if (!photos?.length) continue;
        resolved[id] = photos;
        const row = wxRows.get(id);
        if (row) row.avatarUrls = photos;
      }
    }
    return resolved;
  };
  window.bridge.onWxStatus?.((s) => { statusEvents++; showStartupState(s); });
  const initialEvent = statusEvents;
  void window.bridge.wxStatus().then((s) => { if (initialEvent === statusEvents && !status && !changing) showStartupState(s); }).catch(() => {
    if (!status) $('wxNote').textContent = '无法读取微信连接状态，请尝试重新打开或刷新。';
  });
  return applyChatsFilter;
}
