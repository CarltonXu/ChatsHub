'use strict';

let wechatSidebarAccount, ensureWechatConversations, concealWechatDbKey, concealWechatImageXor, showWechatStorageEvidence, stopWechatVoice;

function bindWechat() {
  if (!window.bridge.wxStatus) return;
  const wx = $('wxWorkspace'), list = $('wxChats'), stream = $('wxMessages'), stack = $('wxMessageStack');
  const edge = bindLatestMessageEdge(stream, stack, updateLatestJump, () => !$('wxMessageSearch').value.trim() && !loadingThread && !historyWindow);
  let status, loadedConnection, chatLoad, retryOffset, sourceRun = 0, messageRun = 0, selected, nextMessage, seen = new Map(), changing = false;
  const threadCache = new Map();
  let viewedUnread = null, historyWindow=false;
  let profile, profileRequest, loadingThread = false, liveTimer, liveRunning = false, liveQueued = false;
  let liveDelay=350, liveCanRetry=false, liveListTimer, liveRevision=0;
  const mediaCache=createWechatPreviewCache(), avatarLoads=new Map(), avatarNodes=new Map();
  let pendingAvatars=new Set(),avatarRequest,avatarRevision=0,mediaRevision=0;
  let sharing = false;
  function renderApiAccess() {
    const connected = !!status?.connected, shared = connected && status.shared === true;
    renderAccessTag($('wxApiAccessStatus'), shared);
    renderAccessTag($('settingsWxAccess'), shared, 'API ');
    renderAccessAction($('btnSettingsWxShare'), shared, !connected || sharing);
  }
  let access = null, checkingAccess = false, accessRun = 0, verifying = false, verifyFailed = false;
  const selectedIndex = () => $('wxAccount').value === '' ? null : Number($('wxAccount').value);
  const keyValue = () => $('wxKey').value.trim().replace(/^0x/i, '');
  const readyToOpen = () => !!(status?.hasRuntime && access?.ok && /^[a-f\d]{64}$/i.test(keyValue()));
  function renderSetup() {
    const index = selectedIndex(), key = keyValue(), ready = readyToOpen();
    const states = [
      ['Account', index !== null ? '已选择' : '未选择', index !== null ? 'done' : 'current'],
      ['Permission', checkingAccess ? '检查中…' : access?.ok ? '文件可打开' : access ? '读取未通过' : '待检查', access?.ok ? 'done' : access ? 'error' : index !== null ? 'current' : ''],
      ['Key', /^[a-f\d]{64}$/i.test(key) ? '格式正确' : key ? '格式未完成' : '待填写', /^[a-f\d]{64}$/i.test(key) ? 'done' : access?.ok ? 'current' : ''],
      ['Verify', verifying ? '验证中…' : verifyFailed ? '验证未通过' : status?.connected ? '已有连接' : '未验证', verifying ? 'current' : verifyFailed ? 'error' : status?.connected ? 'done' : ready ? 'current' : ''],
    ];
    for (const [step, label, state] of states) {
      $('wxStep' + step).dataset.state = state;
      $('wxStep' + step + 'State').textContent = label;
    }
    $('wxAccount').disabled = changing || !(status?.accounts?.length);
    $('wxKey').disabled = changing || !access?.ok || !status?.hasRuntime;
    $('wxCheckAccess').disabled = changing || checkingAccess || index === null;
    $('wxOpen').disabled = changing || checkingAccess || !ready;
    const restoring = status?.restoreState === 'connecting';
    $('wxOpen').disabled ||= restoring;
    $('wxReconnect').disabled = changing || restoring || !status?.secureStorage;
    $('wxForget').disabled = changing || restoring;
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
    $('wxAccountRow').hidden = !accounts.length;
    $('wxKeyRow').hidden = !s.hasRuntime || !accounts.length;
    $('wxRememberRow').hidden = !s.secureStorage || !accounts.length;
    if ($('wxRememberRow').hidden) $('wxRemember').checked = false;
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
    if (!previousStatus || previousStatus.connectionId !== s.connectionId) { clear(); resetImageTest(true); resetDbEditor(); }
    if (!s.connected) showChatConnectionNote();
    else ensureWechatConversations?.();
    if (typeof onWechatNavigationStatus === 'function') onWechatNavigationStatus(s);
    if (currentPage === 'api' && (previousStatus?.connectionId !== s.connectionId || previousStatus?.shared !== s.shared)) void refreshApiSources(true);
  };
  function showChatConnectionNote() {
    $('wxChatNote').textContent = status?.restoreState === 'connecting' ? '正在用已保存的账号验证本机数据库…'
      : status?.restoreState === 'failed' ? '自动连接失败，请到「设置 → 数据源」查看原因或重试。'
        : status?.saved ? '微信已断开，可重新连接。' : '尚未连接此 Mac 上的微信账号。';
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
      note.textContent = result.ok ? '能以只读方式打开文件；密钥是否正确仍需在第 4 步验证。'
        : `${result.error}${result.code === 'permission_denied' ? ' 请在「完全磁盘访问权限」中授权，重开 ChatsHub 后重试。' : ''}`;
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
  let autoBusy = false, environmentPassed = false;
  function showMode(manual) {
    $('wxModeAuto').setAttribute('aria-pressed', String(!manual));
    $('wxModeManual').setAttribute('aria-pressed', String(manual));
    $('wxAutoGuide').hidden = manual;
    $('wxForm').hidden = !manual;
    if (manual && selectedIndex() !== null && !access?.ok) void checkAccess();
    if (!manual) { $('wxKey').value = ''; renderSetup(); }
  }
  $('wxModeAuto').onclick = () => showMode(false);
  $('wxModeManual').onclick = $('wxAutoToManual').onclick = () => showMode(true);
  $('wxAutoPermission').onclick = async () => {
    try { const result=await window.bridge.openFullDiskAccess();if(!result?.ok)throw Error(); $('wxEnvironmentNote').textContent = '如果已更改授权，请完全退出并重开 ChatsHub，再检查一次。'; }
    catch { $('wxEnvironmentNote').textContent = '请手动打开「系统设置 → 隐私与安全性 → 完全磁盘访问权限」。'; }
  };
  function autoStage(requirements) {
    $('wxAutoStepRequirements').hidden = $('wxAutoStepKey').hidden = !requirements;
    $('wxAutoStepEnvironment').dataset.state = requirements ? 'done' : 'current';
  }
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
      autoStage(false);
      environmentPassed = false;
      accessRun++; access = null; checkingAccess = false; $('wxKey').value = '';
      $('wxEnvironmentState').textContent = '检查中…';
      note.textContent = ''; details.hidden = true;
      const r = await window.bridge.wxEnvironment();
      present(r);
      const host = r.host || {};
      environmentPassed = host.platform === 'darwin' && !!r.hasRuntime && r.layout === 'found';
      const rows = [
        ['操作系统', host.platform === 'darwin' ? `macOS ${host.version || '版本未识别'}（${host.arch || '架构未识别'}）` : '不是 macOS 或无法识别'],
        ['微信客户端', host.clientVersion || '标准应用目录未检测到版本'],
        ['微信运行状态', host.clientRunning ? '检测到微信进程，未检查登录状态' : '未确认微信正在运行'],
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
      note.textContent = environmentPassed ? '可以继续查看取钥条件。客户端版本和登录状态不代表已通过取钥验证。'
        : r.layout === 'permission_denied' ? '系统拒绝读取。请检查 ChatsHub 的文件访问权限，再重新检查。' : r.error || '请检查系统、读取组件及账号目录。';
    } catch { environmentPassed = false; $('wxEnvironmentState').textContent = '检查失败'; note.textContent = '未能完成检查，请重试。'; }
    finally { autoBusy = false; $('wxModeManual').disabled = false; check.disabled = chooseDir.disabled = false; check.textContent = '重新检查'; next.disabled = !environmentPassed; }
  }
  $('wxCheckEnvironment').onclick = () => void inspectEnvironment();
  $('wxAutoChoose').onclick = () => void inspectEnvironment(true);
  $('wxAutoBack').onclick = () => { autoStage(false); $('wxCheckEnvironment').focus(); };
  async function showSipStatus() {
    const button = $('wxCheckSip'), label = $('wxSipState'), note = $('wxAutoRequirements');
    button.disabled = true; label.textContent = '检测中…';
    try {
      const { sip } = await window.bridge.wxSipStatus();
      label.textContent = ({ enabled: 'SIP 已开启', disabled: 'SIP 已关闭', custom: 'SIP 为自定义配置' })[sip] || 'SIP 状态未确认';
      note.textContent = sip === 'enabled' ? 'TraceMemo 的自动取钥方案在 SIP 开启时会停止。ChatsHub 当前不提供该取钥流程；已有密钥时可直接手动连接。'
        : 'SIP 状态不代表自动取钥可用。当前版本不会尝试取钥；手动连接不检查 SIP。';
    } catch { label.textContent = 'SIP 状态未确认'; note.textContent = '可以重查；不影响已有密钥的手动连接。'; }
    finally { button.disabled = false; }
  }
  $('wxCheckSip').onclick = showSipStatus;
  $('wxAutoNext').onclick = async () => {
    if (!environmentPassed || autoBusy) return;
    autoStage(true);
    await showSipStatus();
  };
  $('wxCheckAccess').onclick = () => void checkAccess();
  function changeAccount() {
    $('wxKey').value = '';
    verifyFailed = false;
    return checkAccess();
  }
  $('wxAccount').onchange = () => void changeAccount();
  $('wxKey').oninput = () => { verifyFailed = false; renderSetup(); };
  async function chooseAccounts(action, message) {
    if (changing) return;
    accessRun++; access = null; checkingAccess = false; verifyFailed = false;
    const result = await change(action, message);
    if (result?.ok === false) {
      access = result;
      $('wxPermissionNote').textContent = result.error;
      renderSetup();
    } else if (result) await changeAccount();
  }
  $('wxSelect').onclick = () => chooseAccounts(() => window.bridge.wxSelect(), '请选择微信数据目录…');
  $('wxDiscover').onclick = () => chooseAccounts(() => window.bridge.wxDiscover(), '正在检查默认微信数据目录…');
  async function verify(action, headline) {
    if (changing) return;
    verifying = true; verifyFailed = false; renderSetup();
    try {
      const result = await change(action, headline);
      verifyFailed = !result?.ok;
      if (result?.ok && !result.warning) $('wxNote').textContent = '微信账号库已验证，可以打开会话。';
    } finally { verifying = false; renderSetup(); }
  }
  $('wxForm').onsubmit = async (e) => {
    e.preventDefault();
    if (changing || !readyToOpen()) return;
    const index = selectedIndex(), key = keyValue();
    $('wxKey').value = '';
    await verify(() => window.bridge.wxOpen(index, key, $('wxRemember').checked), '正在用所选账号的密钥验证数据库…');
  };
  $('wxReconnect').onclick = () => verify(() => window.bridge.wxReconnect(), '正在验证已记住的账号…');
  $('wxForget').onclick = () => { if (confirm('清除保存的密钥和账号路径？不会删除微信数据，也不会断开当前连接。')) void change(() => window.bridge.wxForget(), '正在清除…'); };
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
  const applyChatsFilter = () => {
    const q = $('wxChatSearch').value.trim().toLowerCase();
    const rows = [...wxRows.values()], matches = q ? rows.filter((c) => (c.name || c.id).toLowerCase().includes(q)) : rows;
    chatAvatarObserver.disconnect();pendingAvatars.clear();avatarNodes.clear();
    renderConversationGroups(list, matches, { provider: 'wechat', activeId: selected?.id, query: q, totals: categoryCounts, expansion: wxExpansion,
      unreadFor: (row) => conversationUnread.count(unreadScope(),row),
      onAvatar(row,avatar,li,button){avatarNodes.set(row.id,{avatar,row:li,button});if(!row.avatarUrl&&!row.avatarUrls&&window.bridge.wxChatAvatars){avatar.dataset.chatId=row.id;chatAvatarObserver.observe(avatar);}},
      open(c) { void thread(c); if (window.matchMedia('(max-width: 760px)').matches) $('wxBackToChats').focus(); } });
    if (status?.connected) $('wxChatNote').textContent = q ? `匹配 ${matches.length} / ${chatTotal} 个会话` : `共 ${chatTotal.toLocaleString('zh-CN')} 个会话`;
  };
  function updateLatestJump() {
    const button = $('wxLatestMessages');
    const below = stream.scrollHeight - stream.clientHeight - Math.max(0, stream.scrollTop);
    const away = below > 32;
    const filtered = $('wxMessageSearch').value.trim();
    const label = historyWindow?'回到最新消息':filtered?'跳到最后一条匹配记录':'跳到最新消息';
    button.hidden = !selected || !stream.clientHeight || !historyWindow&&!away;
    button.title = label;
    button.setAttribute('aria-label', label);
    if (viewedUnread && viewedUnread.id === selected?.id && !loadingThread && atUnreadEdge({
      visible:visible() && (typeof isSummaryPaneActive !== 'function' || !isSummaryPaneActive('wechat')), focused:document.hasFocus(), blocked:!!document.querySelector('dialog[open]'),
      filtered, height:stream.clientHeight, below,
    }) && conversationUnread.read(unreadScope(),viewedUnread,wxRows.get(selected.id))) clearConversationBadge(list,selected.id);
  }
  const applyMessageFilter = () => {
    const count = filterRows(stack, $('wxMessageSearch'));
    syncMessageDays(stack);
    updateLatestJump();
    if (selected) $('wxMessageNote').textContent = $('wxMessageSearch').value.trim() ? `匹配 ${count} / ${seen.size} 条 · 仅搜索已加载消息`
      : historyWindow?'当前浏览搜索结果附近的记录 · 可回到最新消息':`微信本机 · 已加载 ${seen.size} 条消息，不代表完整历史`;
  };
  $('wxChatSearch').oninput = applyChatsFilter;
  $('wxMessageSearch').oninput = () => { edge.pause(); applyMessageFilter(); };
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
  function openSearch(account) {
    const connectionId=status?.connectionId;
    const scope=account?{connectionId,valid:()=>!!status?.connected&&status.connectionId===connectionId}:scopeOfSelection();
    if(!scope?.valid())return;
    cancelSearch();searchRun++;
    searchScope=scope;searchData={pages:[],index:0,more:false,busy:false,query:''};
    $('wxSearchTitle').textContent=account?'微信跨会话搜索':'搜索会话历史';
    $('wxSearchScope').textContent=account?'当前账号的所有本机会话与聊天记录':`${scope.chat.name} · 全部本机历史`;
    $('wxSearchQueryLabel').textContent=account?'会话名称、发言人或消息内容':'发言人或消息内容';
    $('wxQuery').value=account?'':$('wxMessageSearch').value;
    $('wxSearchNote').textContent='输入关键词开始搜索。点击结果可在原会话中定位。';
    $('wxSearchResults').replaceChildren();
    $('wxSearchSubmit').textContent='搜索';
    updateSearchPager();
    searchDialog.showModal();
    $('wxQuery').focus();
  }
  function updateSearchPager(){
    const {pages,index,more,busy,query}=searchData;
    const prev=$('wxSearchPrev'), next=$('wxSearchNext'), stop=$('wxSearchCancel');
    prev.hidden=index===0;prev.disabled=busy;
    next.hidden=index+1>=pages.length&&!more;
    next.disabled=busy||(index+1>=pages.length&&$('wxQuery').value.trim()!==query);
    next.textContent=index+1<pages.length?'下一页':'继续搜索';
    stop.hidden=!busy;
    $('wxSearchSubmit').disabled=busy;
    $('wxSearchPage').textContent=pages.length?`第 ${index+1} 页`:' ';
  }
  const listSearchCount=n=>(n||0).toLocaleString('zh-CN');
  function describeCoverage(c){
    const chats=searchScope?.chat?'':`会话 ${listSearchCount(c.checkedConversations)} / ${listSearchCount(c.totalConversations)} · `;
    return `${chats}已检查 ${listSearchCount(c.scanned)} 条消息 · 命中 ${listSearchCount(c.matches)} 项`;
  }
  function renderSearchHits(hits, hydrateAvatars=true){
    const list=$('wxSearchResults'),scope=searchScope, data=searchData, avatars=new Map();
    list.replaceChildren();list.scrollTop=0;
    for(const {conversation,message:m} of hits){
      const chat=wxRows.get(conversation.id)||conversation;
      const make=(tag,text,cls)=>{const el=document.createElement(tag);if(text)el.textContent=text;if(cls)el.className=cls;return el;};
      const li=make('li'),view=make('button',null,'quiet wx-history-hit'), avatar=make('span',null,'wx-search-avatar');
      view.type='button';avatar.setAttribute('aria-hidden','true');
      const name=m?(m.fromMe?'我':m.senderName||'未知成员'):chat.name||chat.id;
      setAvatar(avatar,name,m?.avatarUrl||(!m?(chat.avatarUrls||chat.avatarUrl):!chat.isGroup&&!m.fromMe?chat.avatarUrl:null),!m&&chat.isGroup,m?.senderId||chat.id);
      const content=make('span',null,'wx-search-hit-content'),header=make('span',null,'wx-search-hit-heading');
      header.append(make('strong',name));
      if(m?.timestamp){const time=make('time',new Date(m.timestamp*1000).toLocaleString('zh-CN',{hour12:false}));time.dateTime=new Date(m.timestamp*1000).toISOString();header.append(time);}
      content.append(header,make('span',m?wechatEmojiText(m.body||m.label||'非文本消息'):(chat.isGroup?'群聊':'微信会话'),'wx-search-hit-preview'));
      if(m&&!scope.chat)content.append(make('small',chat.name||chat.id,'wx-search-hit-origin'));
      const go=make('span',m?'定位':'打开','wx-search-hit-action');view.append(avatar,content,go);
      view.onclick=async()=>{
        if(!scope.valid()||!searchDialog.open)return;
        if(!m){searchDialog.close();void thread(chat);return;}
        view.disabled=true;const note=$('wxSearchNote');note.textContent='正在定位原会话消息…';
        try{
          const r=await window.bridge.wxMessageWindow({chatId:chat.id,connectionId:scope.connectionId,id:m.id,timestamp:m.timestamp});
          if(searchScope!==scope||searchData!==data||!scope.valid()||!searchDialog.open)return;
          if(!r?.ok){note.textContent=r?.error||'本机暂时无法定位该消息。';return;}
          searchDialog.close();showMessageWindow(chat,r);
        }catch{if(searchScope===scope&&scope.valid())note.textContent='定位消息失败，请重试。';}
        finally{view.disabled=false;}
      };
      li.append(view);list.append(li);
      if(m?.senderId&&!m.avatarUrl){
        if(!avatars.has(chat.id))avatars.set(chat.id,[]);
        avatars.get(chat.id).push({avatar,id:m.senderId,name});
      }
    }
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
    data.busy=true;data.preview=[];updateSearchPager();
    const requestId=searchRequest, run=++searchRun, note=$('wxSearchNote');
    note.textContent=continuing?'正在继续搜索后续本机记录…':'正在读取微信本机历史…';
    const current=()=>run===searchRun&&searchScope===scope&&scope.valid()&&searchDialog.open;
    try{
      for(;;){
        const r=await window.bridge.wxSearch({scope:scope.chat?'conversation':'account',id:scope.chat?.id,connectionId:scope.connectionId,q:data.query,requestId,continue:continuing});
        if(!current())return;
        if(!r?.ok){data.more=false;searchRequest=null;note.textContent=r?.error||'未能搜索微信历史。';return;}
        data.more=r.hasMore;
        const c=r.coverage;
        const failed=c.failedConversations?` · ${listSearchCount(c.failedConversations)} 个会话未能完整读取`:'';
        if(data.more&&!r.hits.length){
          note.textContent=`${describeCoverage(c)}${failed}。当前批次暂无匹配，正在继续查找更早记录…`;
          continuing=true;
          continue;
        }
        if(!data.more)searchRequest=null;
        if(r.hits.length){data.pages.push(r.hits);data.index=data.pages.length-1;renderSearchHits(r.hits);}
        note.textContent=`${describeCoverage(c)}${failed}。${data.more?'可继续搜索后续记录。':c.failedConversations?'本次搜索结束，结果仅覆盖已读记录。':'已搜索完本机可读历史。'}`;
        break;
      }
    }catch{if(current()){data.more=false;cancelSearch();note.textContent='未能读取微信历史。';}}
    finally{if(current()){data.busy=false;updateSearchPager();}}
  }
  $('wxSearchAccount').onclick=()=>typeof window.openUnifiedSearch==='function'?window.openUnifiedSearch('wechat',()=>openSearch(true)):openSearch(true);
  $('wxSearchHistory').onclick=()=>openSearch(false);
  window.bridge.onWxSearchProgress?.(c=>{
    if(!searchDialog.open||searchRequest!==c.requestId||!searchScope?.valid()||!searchData?.busy)return;
    $('wxSearchNote').textContent=`正在搜索本机历史 · ${describeCoverage(c)}`;
    if(c.preview?.length>searchData.preview.length){
      searchData.preview=c.preview;if(!searchData.pages.length)renderSearchHits(c.preview,false);
    }
  });
  searchDialog.addEventListener('close',()=>{if(!searchDialog.open){cancelSearch();searchRun++;searchScope=searchData=null;$('wxSearchResults').replaceChildren();}});
  $('wxSearchForm').onsubmit=event=>{
    event.preventDefault();
    if(!searchScope?.valid()||searchData.busy)return;
    const query=$('wxQuery').value.trim();
    if(!query){$('wxSearchNote').textContent='请输入关键词。';return;}
    cancelSearch();searchData={pages:[],index:0,more:false,busy:false,query};
    searchRequest=globalThis.crypto.randomUUID();$('wxSearchResults').replaceChildren();
    void readSearchPage(false);
  };
  $('wxSearchPrev').onclick=()=>{if(searchData?.index>0&&!searchData.busy){renderSearchHits(searchData.pages[--searchData.index]);updateSearchPager();}};
  $('wxSearchNext').onclick=()=>{
    if(!searchData||searchData.busy)return;
    if(searchData.index+1<searchData.pages.length){renderSearchHits(searchData.pages[++searchData.index]);updateSearchPager();}
    else if(searchData.more&&searchRequest)void readSearchPage(true);
  };
  $('wxSearchCancel').onclick=()=>{
    if(!searchData?.busy)return;
    cancelSearch();searchRun++;searchData.busy=searchData.more=false;
    if(searchData.preview?.length){
      searchData.pages.push(searchData.preview);searchData.index=searchData.pages.length-1;renderSearchHits(searchData.preview);
    }
    $('wxSearchNote').textContent='已停止搜索，当前结果仍可查看。';updateSearchPager();
  };
  $('wxQuery').oninput=()=>{if(searchData)updateSearchPager();};
  $('wxDisconnect').onclick = async () => {
    const r = await change(() => window.bridge.wxDisconnect(), '正在断开…');
    if (r && !r.connected && r.saved) $('wxNote').textContent = '已断开本次连接。下次启动仍会尝试恢复；如不需要，可点击「忘记连接」。';
  };
  function clear() {
    mediaRevision++;mediaCache.clear();avatarRevision++;chatAvatarObserver.disconnect();pendingAvatars.clear();avatarLoads.clear();avatarNodes.clear();avatarRequest=null;
    clearTimeout(liveTimer); clearTimeout(liveListTimer); liveTimer=liveListTimer=null; liveQueued=false; liveCanRetry=false; loadingThread=false;
    loadedConnection = null; chatLoad = null; sourceRun++; messageRun++; selected = null; nextMessage = null; retryOffset = null; viewedUnread = null; historyWindow=false;
    edge.pause(); list.replaceChildren(); stack.replaceChildren(); seen.clear(); threadCache.clear(); chatTotal = 0; wxRows.clear(); categoryCounts = null; wxExpansion.clear();
    wx.classList.remove('is-reading');
    setAvatar($('wxThreadAvatar'), '聊'); $('wxThreadSubtitle').textContent = '只读浏览';
    $('wxChatSearch').value = $('wxMessageSearch').value = '';
    $('wxThreadTools').hidden = true;
    cancelSearch(); searchRun++; proofRun++;
    clearMedia();
    if (exportSnapshot?.provider === 'wechat' && $('exportDialog').open) $('exportDialog').close();
    for (const dialog of [searchDialog, proofDialog]) if (dialog.open) dialog.close();
    if (typeof invalidateSummaryView === 'function') invalidateSummaryView('wechat');
    $('wxThreadTitle').textContent = '聊天记录';
    $('wxMessageNote').textContent = '请选择微信会话';
    $('wxMoreMessages').hidden = $('wxRetryThread').hidden = $('wxLatestMessages').hidden = true;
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
        const previousRows=quiet?[...wxRows.values()]:[];
        const rows=r.chats.map(row=>{
          const previous=wxRows.get(row.id);
          return {...row,avatarUrl:row.avatarUrl||previous?.avatarUrl||null,...(!row.avatarUrl&&previous?.avatarUrls?{avatarUrls:previous.avatarUrls}:{})};
        });
        const unchanged=quiet&&loadedConnection===connection&&chatTotal===r.total&&rows.length===wxRows.size
          &&rows.every((row,i)=>row.id===previousRows[i]?.id&&JSON.stringify(row)===JSON.stringify(previousRows[i]));
        if(unchanged)return;
        wxRows.clear();
        for(const row of rows)wxRows.set(row.id,row);
        chatTotal = r.total;
        categoryCounts = r.categoryCounts || null;
        applyChatsFilter();
        loadedConnection = connection;
        openFirstWechatChat();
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
        if(target?.isConnected){setAvatar(target,row.name,photos,row.isGroup,id);chatAvatarObserver.unobserve(target);}
        if(selected?.id===id)setAvatar($('wxThreadAvatar'),row.name,photos,row.isGroup,id);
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
    const chat = firstConversationInList([...wxRows.values()], 'wechat', wxExpansion, query);
    if (!chat) return;
    const kind = conversationKind(chat, 'wechat');
    if (!query.trim() && wxExpansion.get(kind) === false) wxExpansion.set(kind, true);
    void thread(chat, 0, !window.matchMedia('(max-width: 760px)').matches);
  }
  ensureWechatConversations = ({ first = false } = {}) => {
    if (!visible()) return;
    updateLatestJump();
    void loadProfile();
    if (loadedConnection && loadedConnection === status?.connectionId) {
      openFirstWechatChat(first);
      scheduleLive();
    }
    else void chats();
  };
  function fillWechatBody(element, message) {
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
      const block = document.createElement('blockquote'); block.className = 'wx-quote';
      const author = document.createElement('strong'); author.textContent = message.quote.sender || '引用';
      const content = document.createElement('span'); content.textContent = wechatEmojiText(message.quote.text || '引用原文不可用');
      block.append(author, content); element.append(block);
    }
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
    }else if(['location','miniProgram','notice','call'].includes(rich.kind)){
      box.append(make('div',rich.publisher||rich.label,'wx-rich-kicker'));
      const item=rich.kind==='call'&&rich.seconds?{...rich,description:`${Math.floor(rich.seconds/60)}:${String(rich.seconds%60).padStart(2,'0')}`}:rich;
      const glyph=rich.kind==='location'?'位置':rich.label==='微信红包'?'红包':rich.label==='微信转账'?'转账':undefined;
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
    if(ids.size)for(const node of [...stack.children])if(ids.has(node.dataset.messageId))node.remove();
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
  function showMessageWindow(chat,result){
    if(typeof closeSummaryPane==='function')closeSummaryPane();
    const connection=status?.connectionId, previous=selected?.id;
    if(previous&&previous!==chat.id)rememberThread(connection,previous);
    const run=++messageRun;
    historyWindow=true;loadingThread=false;liveQueued=liveCanRetry=false;
    clearTimeout(liveTimer);liveTimer=null;retryOffset=null;viewedUnread=null;
    edge.pause();clearMedia();selected=chat;seen=new Map();
    nextMessage=result.nextAnchor||null;
    stack.replaceChildren(...reconcileRecalls(result.messages).map(m=>messageBubble(chat,m)));
    wx.classList.add('is-reading');reconcileActiveChat(previous,chat.id);
    $('wxMessageSearch').value='';
    $('wxThreadTitle').textContent=chat.name||chat.id;
    $('wxThreadSubtitle').textContent=chat.isGroup?'微信 · 群聊':'微信 · 本机记录';
    $('wxThreadTools').hidden=false;
    $('wxMoreMessages').hidden=nextMessage==null;$('wxMoreMessages').disabled=false;
    $('wxRetryThread').hidden=true;$('wxExport').disabled=!seen.size;
    setAvatar($('wxThreadAvatar'),chat.name||chat.id,wxRows.get(chat.id)?.avatarUrls||chat.avatarUrl,chat.isGroup,chat.id);
    applyMessageFilter();
    const target=[...stack.children].find(node=>node.dataset.messageId===result.targetId);
    if(target){
      target.classList.add('wx-search-jump-target');target.tabIndex=-1;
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
    const unread = !offset ? unreadSnapshot(wxRows.get(c.id)) : null;
    if (!offset) viewedUnread = null;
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
        clearMedia(); selected = c; nextMessage = cached?.nextMessage ?? null; seen = new Map(); stack.replaceChildren(); $('wxMoreMessages').hidden = nextMessage == null;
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
      setAvatar($('wxThreadAvatar'), c.name || c.id, wxRows.get(c.id)?.avatarUrls || c.avatarUrl, c.isGroup, c.id);
      $('wxThreadSubtitle').textContent = c.isGroup ? '微信 · 群聊' : '微信 · 本机记录';
      $('wxThreadTools').hidden = false;
      if (!offset) reconcileActiveChat(previousChatId,c.id);
      $('wxExport').disabled = !seen.size;
      $('wxThreadTitle').textContent = c.name || c.id;
      $('wxMoreMessages').disabled = true;
      $('wxMessageNote').textContent = offset ? '正在读取更早的本机消息…' : cached ? '正在检查最新消息…' : '正在读取微信本机数据库…';
      const r = await window.bridge.wxMessages(c.id, offset, connection, pageLimit, true);
      if (!current()) return;
      if (!r.ok) { failed(r.error); return; }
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
      $('wxMoreMessages').hidden = nextMessage == null;
      applyMessageFilter();
      if (offset) stream.scrollTop = top + stream.scrollHeight - before;
      else edge.follow();
      if (!offset && coversUnreadSnapshot(unread,r.messages)) viewedUnread = unread;
      rememberThread(connection, c.id);
      void hydrateThreadAvatars(c, [...seen.values()].filter((message) => !message.avatarUrl), connection, run);
      if (!r.messages.length && !seen.size) $('wxMessageNote').textContent = '本机数据库未返回此会话的消息。可刷新会话列表或重新连接微信后重试。';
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
        $('wxMoreMessages').disabled = false;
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
    if (m.type==='audio' && window.bridge.wxVoice) renderWechatVoice(body,c,m);
    else if (m.type==='document' && window.bridge.wxDocument) renderWechatDocument(body,c,m);
    else if (!m.rich || !renderWechatRich(body,c,m)) fillWechatBody(body, m);
    header.append(sender);
    if (timeIso) {
      const time = document.createElement('time');
      time.className = 'message-meta-time'; time.dateTime = timeIso;
      time.textContent = threadClockLabel(new Date(timeIso));
      header.append(time);
    }
    if (m.type === 'image' || m.type === 'video' || m.type === 'sticker') setUpMedia(body,c,m,timeIso);
    bubble.append(body);
    const content = document.createElement('div'), avatar = document.createElement('span');
    content.className = 'message-content';
    avatar.className = 'message-avatar'; avatar.setAttribute('aria-hidden', 'true');
    setAvatar(avatar, sender.textContent, m.avatarUrl || (!m.fromMe && !c.isGroup ? c.avatarUrl : null));
    content.append(header, bubble);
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
    const connectionId=status?.connectionId, input={id:message.id,chatId:chat.id,connectionId,timestamp:message.timestamp};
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
    play.append(glyph,wave,time);bar.append(play,convert);box.append(bar,playNote,detail);body.replaceChildren(box);paint('idle');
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
    meta.textContent=[size,canOpen?'打开文件':'在 Finder 中显示'].filter(Boolean).join(' · ');
    file.setAttribute('aria-label',`${canOpen?'打开文件':'在 Finder 中显示'}：${name}`);
    reveal.textContent='在 Finder 中显示';reveal.hidden=!canOpen;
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
      for (const [senderId, avatarUrl] of Object.entries(result.avatars || {})) {
        for (const article of stream.querySelectorAll('.msg')) if (article.dataset.sender === senderId) {
          const message = seen.get(article.dataset.messageId);
          if (message) message.avatarUrl = avatarUrl;
          const fallback = article.querySelector('.message-avatar');
          if (fallback) setAvatar(fallback, message?.senderName || senderId, avatarUrl, false, senderId);
        }
      }
      rememberThread(connection, chat.id);
    } catch (error) { console.warn('[wechat] group avatar hydration failed:', error); }
  }
  function refreshLiveList() {
    if(!visible()||!status?.connected)return;
    return chats({refresh:true,quiet:true,light:true});
  }
  function armLive() {
    if(!visible()||!status?.connected||historyWindow||!liveQueued||liveTimer||liveRunning||loadingThread)return;
    liveTimer=setTimeout(()=>{liveTimer=null;void refreshLive();},liveDelay);
  }
  function scheduleLive(event) {
    if (!visible() || !status?.connected) return;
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
    const retry=liveCanRetry, revision=++liveRevision;liveCanRetry=false;
    const c=selected, connection=status.connectionId, run=messageRun;
    const current=()=>visible()&&connection===status?.connectionId&&run===messageRun;
    let found=false;
    try {
      if(!c){void refreshLiveList();return;}
      const incoming=new Map(), before=unreadSnapshot(wxRows.get(c.id));
      let offset=0,firstPageNext=null,latestRows=[],listRefresh;
      for(;;){
        // Queue the current conversation read first. List metadata never gates painting.
        const request=window.bridge.wxMessages(c.id,offset,connection,20,undefined,true);
        if(!offset)listRefresh=Promise.resolve(refreshLiveList());
        const r=await request;
        if(!current())return;
        if(!r.ok)throw new Error('live_read_failed');
        if(!offset){firstPageNext=pageAnchor(r);latestRows=r.messages;}
        for(const m of r.messages)if(!seen.has(m.id))incoming.set(m.id,m);
        if(!seen.size||r.messages.some(m=>seen.has(m.id))||r.nextOffset==null)break;
        if(!r.messages.length||!Number.isSafeInteger(r.nextOffset)||r.nextOffset<=offset||r.nextOffset>100000)throw new Error('live_invalid_offset');
        offset=r.nextOffset;
      }
      found=incoming.size>0;
        if (current() && incoming.size) {
          if (!seen.size) nextMessage = firstPageNext;
          else if (typeof nextMessage === 'number') nextMessage += incoming.size;
          const atBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 64;
          const top = stream.scrollTop;
          const anchor = !atBottom && [...stack.children].find((node) => node.dataset.messageId && !node.hidden && node.offsetTop + node.offsetHeight > top);
          const anchorOffset = anchor?.offsetTop;
          const rows = [...incoming.values()].sort((a,b) => (a.timestamp || 0) - (b.timestamp || 0));
          insertNewMessages(c, rows);
          rememberThread(connection, c.id);
          void hydrateThreadAvatars(c, rows, connection, run);
          applyMessageFilter();
          $('wxMoreMessages').hidden = nextMessage == null;
          if (atBottom && !$('wxMessageSearch').value.trim()) edge.follow();
          else if (anchor) stream.scrollTop = top + anchor.offsetTop - anchorOffset;
          $('wxExport').disabled = false;
          updateLatestJump();
        }
      if(current()){
        viewedUnread=coversUnreadSnapshot(before,latestRows)?before:null;
        updateLatestJump();
      }
      void listRefresh?.then(()=>{
        if(!current()||loadingThread||revision!==liveRevision)return;
        const sample=unreadSnapshot(wxRows.get(c.id));
        // A later list reply may describe messages not yet in the earlier DB page.
        // Accept exact IDs, or a strictly later message time for timestamp-only snapshots.
        const proven=sample?.exact||sample?.identity?coversUnreadSnapshot(sample,latestRows):sample?.count&&sample.time>0&&latestRows.some(m=>Number(m.timestamp)>sample.time);
        if(proven){viewedUnread=sample;updateLatestJump();}
      });
    } catch { /* A native/WAL event can precede the commit; one bounded retry below. */ }
    finally {
      liveRunning=false;
      if(current()&&retry&&!found&&!liveQueued){liveQueued=true;liveDelay=600;}
      armLive();
    }
  }
  const media = new Map(), mediaQueue = [];
  let pumping = false, toRetry = null, mediaSettingsRun = 0, mediaBusy = false;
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
        if (wx.hidden || currentPage !== 'chats') { item.state = 'pending'; continue; }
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
    button.type = 'button'; button.className = 'message-media-button wx-image-frame'; button.setAttribute('aria-label','放大图片');
    image.className = 'message-media-image'; image.alt = '图片消息';
    image.onerror = () => { if (validMedia(item)) { item.state = 'failed'; item.url = null; mediaCache.delete(item.cacheKey); showMediaFallback(item,'图片文件不完整或无法显示。'); } };
    image.src = url; button.append(image); item.body.replaceChildren(button);
    button.onclick = () => {
      const visible = [...media.values()].filter((m) => validMedia(m) && m.url).sort((a,b) => (a.message.timestamp || 0) - (b.message.timestamp || 0));
      const items = visible.map((m) => ({ ...m.message, time:m.time, mediaDataUrl:m.url, imageQuality:m.imageQuality }));
      const loadOriginal = (message) => validMedia(item) && !wx.hidden && currentPage === 'chats'
        ? window.bridge.wxImage({ id:message.id, chatId:item.chat.id, connectionId:item.connectionId, quality:'original' })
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
  let imageTestRun = 0, imageListRun = 0, imageListConnection, imageChats = [], imageToken, imageSaved = false, imageStorage = false;
  let xorRun = 0, hasSavedXor = false, xorVisible = false;
  concealWechatImageXor = () => {
    xorRun++; xorVisible = false;
    $('wxMediaSavedXOR').value = hasSavedXor ? '****' : '未配置';
    $('wxMediaRevealXOR').setAttribute('aria-label', '显示 XOR 值');
    $('wxMediaRevealXOR').setAttribute('aria-pressed', 'false');
  };
  $('wxMediaRevealXOR').onclick = async () => {
    if (xorVisible) { concealWechatImageXor(); return; }
    const connectionId = status?.connectionId, run = ++xorRun;
    if (!hasSavedXor || !connectionId) return;
    try {
      const result = await window.bridge.wxMediaRevealXor(connectionId);
      if (run !== xorRun || status?.connectionId !== connectionId) return;
      if (!result.ok) throw new Error();
      xorVisible = true;
      $('wxMediaSavedXOR').value = result.xor;
      $('wxMediaRevealXOR').setAttribute('aria-label', '隐藏 XOR 值');
      $('wxMediaRevealXOR').setAttribute('aria-pressed', 'true');
    } catch { if (run === xorRun) $('wxMediaNote').textContent = '无法读取已保存的 XOR 值。'; }
  };
  function resetImageTest(accountChanged = false) {
    imageTestRun++; imageToken = null;
    $('wxMediaSave').disabled = true;
    const sample = $('wxMediaSample'); sample.hidden = true; sample.removeAttribute('src');
    $('wxMediaResult').textContent = '测试后在此显示结果。';
    if (accountChanged) {
      mediaSettingsRun++; imageListRun++; imageListConnection = null; imageChats = []; imageStorage = imageSaved = hasSavedXor = false;
      $('wxMediaForm').hidden = $('wxMediaSavedKeys').hidden = $('wxMediaRevealXOR').hidden = true;
      $('wxMediaSavedAES').value = '';
      concealWechatImageXor();
      $('wxMediaChat').replaceChildren(); $('wxMediaSearch').value = $('wxImageAES').value = $('wxImageXOR').value = '';
    }
  }
  function drawImageChats(preferred = $('wxMediaChat').value) {
    const query = $('wxMediaSearch').value.trim().toLocaleLowerCase(), kind = $('wxMediaKind').value || 'all';
    const results = imageChats.filter((c)=>(kind==='all' || c.isGroup===(kind==='group')) &&
      (!query || [c.name,c.id].some((s)=>typeof s==='string' && s.toLocaleLowerCase().includes(query))));
    const list = $('wxMediaChat');
    const visible=results.slice(0,200);
    const preferredRow=results.find((chat)=>chat.id===preferred);
    if (preferredRow && !visible.includes(preferredRow)) visible.splice(0,1,preferredRow);
    list.replaceChildren(...visible.map((c)=> new Option(`${c.name || c.id}${c.isGroup ? ' · 群聊' : ''}`,c.id)));
    const found = [...list.options].find((option)=>option.value===preferred);
    list.value = found?.value || results[0]?.id || '';
    if (list.value !== preferred) resetImageTest();
    $('wxMediaListNote').textContent = results.length > 200 ? `匹配 ${results.length} 项，显示前 200 项；可缩小搜索范围。` : results.length ? `匹配 ${results.length} 项` : '没有匹配的会话。';
    $('wxTestMedia').disabled = mediaBusy || !list.value;
  }
  async function loadImageChats(quiet = false) {
    const connectionId = status?.connectionId;
    if (!connectionId || !window.bridge.wxMediaChats) return;
    const preferred = toRetry?.chat.id || selected?.id || $('wxMediaChat').value;
    if (loadedConnection === connectionId) {
      imageChats = [...wxRows.values()]; imageListConnection = connectionId; drawImageChats(preferred); return;
    }
    if (imageListConnection === connectionId) { drawImageChats(preferred); return; }
    const run = ++imageListRun;
    $('wxMediaListNote').textContent = '正在读取会话列表…';
    try {
      const r = await window.bridge.wxMediaChats(connectionId, quiet);
      if (run !== imageListRun || status?.connectionId !== connectionId) return;
      if (!r.ok) throw new Error(r.error);
      imageListConnection = connectionId; imageChats = r.chats; drawImageChats(preferred);
    } catch { if (run === imageListRun) $('wxMediaListNote').textContent = '会话列表读取失败，请重新打开图片解密页。'; }
  }
  async function refreshMediaSettings(quiet = false) {
    const run = ++mediaSettingsRun, connectionId = status?.connectionId ?? null;
    $('wxMediaState').textContent = '正在检查当前微信连接…';
    try {
      const r = await window.bridge.wxMediaStatus(connectionId, quiet);
      if (run !== mediaSettingsRun || (status?.connectionId ?? null) !== connectionId) return;
      if (!r.ok) throw new Error();
      $('wxMediaForm').hidden = !r.connected;
      imageStorage = r.secureStorage; imageSaved = r.saved || r.configured;
      $('wxClearMedia').disabled = !imageSaved || mediaBusy;
      $('wxTestMedia').disabled = mediaBusy || !$('wxMediaChat').value;
      $('wxMediaSave').disabled = !imageStorage || mediaBusy || !imageToken;
      $('wxMediaKeyState').textContent = r.configured ? (r.verified ? '已配置并验证' : '已配置') : r.saved ? '已保存，未加载' : '未配置';
      $('wxMediaKeyState').className = r.configured && r.verified ? 'is-ok' : '';
      $('wxMediaAccount').textContent = r.account || (r.connected ? '当前账号信息不可用' : '微信未连接');
      $('wxMediaAccountRoot').textContent = r.accountRoot || '—';
      $('wxMediaVerifiedAt').textContent = r.verifiedAt ? new Date(r.verifiedAt).toLocaleString('zh-CN') : r.verified ? '已验证，未记录时间' : '尚未验证';
      $('wxMediaRoot').textContent = r.mediaRoot || (r.connected ? '目录信息不可用' : '微信未连接');
      $('wxMediaCacheState').textContent = { readable: '缓存目录可访问', missing: '未找到缓存目录', unreadable: '缓存目录不可访问' }[r.cacheState] || '未连接';
      $('wxMediaSavedKeys').hidden = !r.aes;
      $('wxMediaKeysEmpty').hidden = !!r.aes;
      $('wxMediaSavedAES').value = r.aes || '';
      hasSavedXor = r.hasXor === true;
      $('wxMediaRevealXOR').hidden = !hasSavedXor;
      concealWechatImageXor();
      $('wxMediaState').textContent = r.statusError || (!r.connected ? '请先连接微信。' : r.saved && r.verified ? '当前账号已安全保存经过验证的图片密钥。' : r.configured ? '当前账号有图片配置，可选会话重新测试。' : '当前账号尚未配置图片密钥。');
    } catch {
      if (run !== mediaSettingsRun) return;
      $('wxMediaAccount').textContent = connectionId ? '账号状态读取失败' : '微信未连接';
      $('wxMediaAccountRoot').textContent = '—';
      $('wxMediaRoot').textContent = '—';
      $('wxMediaCacheState').textContent = '暂不可用';
      $('wxMediaKeysEmpty').hidden = false;
      $('wxMediaSavedKeys').hidden = true;
      $('wxMediaState').textContent = '状态读取失败，请刷新状态或重新连接微信。';
    }
  }
  $('wxMediaRefreshStatus').onclick = () => { void refreshMediaSettings(); void loadImageChats(); };
  $('wxAdvanced').addEventListener('toggle', () => {
    if (!$('wxAdvanced').open) { concealWechatDbKey?.(); concealWechatImageXor?.(); return; }
    if (currentPage !== 'settings' || $('wxConfig').hidden) return;
    $('wxMediaNote').textContent = '';
    void refreshDbSettings(); void refreshMediaSettings(); void loadImageChats();
  });
  $('wxMediaSearch').oninput = () => drawImageChats();
  $('wxMediaKind').onchange = () => drawImageChats();
  $('wxMediaChat').onchange = () => resetImageTest();
  for (const id of ['wxImageAES','wxImageXOR']) $(id).oninput = () => resetImageTest();
  $('wxMediaForm').onsubmit = async (event) => {
    event.preventDefault();
    const connectionId = status?.connectionId, chatId = $('wxMediaChat').value;
    if (!connectionId || !chatId || mediaBusy) return;
    resetImageTest(); const run = imageTestRun;
    const note = $('wxMediaResult'); mediaBusy = true;
    $('wxTestMedia').disabled = $('wxClearMedia').disabled = true;
    note.textContent = '正在检查此会话近期图片…';
    try {
      const r = await window.bridge.wxImageTest({ connectionId, chatId, aes:$('wxImageAES').value, xor:$('wxImageXOR').value });
      if (run !== imageTestRun || status?.connectionId !== connectionId) return;
      if (!r.ok) { note.textContent = r.error || '没有找到可解析的图片。'; return; }
      if (/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(r.url || '')) {
        $('wxMediaSample').src = r.url; $('wxMediaSample').hidden = false;
      }
      imageToken = r.token || null;
      const via = {inline:'消息缩略图',attachment:'本机附件',cache:'本机缓存',hardlink:'数据库附件索引'}[r.via] || '本机资源';
      const outcome = r.token ? (imageStorage ? '密钥验证通过，可以确认保存' : '密钥验证通过，但系统安全存储不可用') : r.encrypted ? '当前配置可解密这张图片' : '普通图片可读取，无需解密';
      note.textContent = `${outcome} · ${via}${r.time ? ' · '+new Date(r.time*1000).toLocaleString('zh-CN') : ''}${r.verificationNotSaved ? ' · 未能保存验证时间' : ''}`;
    } catch { if (run === imageTestRun) note.textContent = '图片解析测试未完成，请重试。'; }
    finally { mediaBusy = false; void refreshMediaSettings(); }
  };
  $('wxMediaSave').onclick = async () => {
    const connectionId = status?.connectionId, chatId = $('wxMediaChat').value, token = imageToken;
    if (!connectionId || !token || mediaBusy) return;
    mediaBusy = true; $('wxMediaSave').disabled = true;
    try {
      const r = await window.bridge.wxImageSave({connectionId,chatId,token});
      if (status?.connectionId !== connectionId) return;
      $('wxMediaNote').textContent = r.ok ? '已加密保存并应用到当前微信账号。' : r.error || '未能保存配置。';
      if (r.ok) { mediaRevision++;mediaCache.clear();$('wxImageAES').value = $('wxImageXOR').value = ''; imageToken = null; }
    } catch { $('wxMediaNote').textContent = '未能保存配置。'; }
    finally { mediaBusy=false; void refreshMediaSettings(); }
  };
  $('wxClearMedia').onclick = async () => {
    const connectionId = status?.connectionId;
    if (mediaBusy || !connectionId || !confirm('清除当前账号在 ChatsHub 中的图片解密配置？不会删除聊天或图片。')) return;
    resetImageTest(); concealWechatImageXor();
    try { const r = await window.bridge.wxImageKeys({connectionId,clear:true}); if(r.ok){mediaRevision++;mediaCache.clear();} $('wxMediaNote').textContent = r.ok ? '已清除图片配置。' : r.error; }
    catch { $('wxMediaNote').textContent = '未能清除图片配置。'; }
    finally { void refreshMediaSettings(); }
  };
  let dbToken, dbBusy = false, dbRun = 0, accountRun = 0;
  let dbVisible = false, dbReplacing = false, dbSaved = false, dbStorage = false, revealRun = 0;
  function renderDbEditor() {
    const input = $('wxDbValue'), editing = !dbSaved || dbReplacing;
    input.readOnly = !editing || dbBusy;
    input.type = dbVisible && !editing ? 'text' : 'password';
    if (!editing && !dbVisible) input.value = '•'.repeat(64);
    for (const id of ['wxDbReveal', 'wxDbCopy']) { $(id).hidden = editing; $(id).disabled = dbBusy; }
    $('wxDbReveal').textContent = dbVisible ? '隐藏' : '显示';
    $('wxDbReplace').hidden = !dbSaved;
    $('wxDbReplace').textContent = dbReplacing ? '取消更换' : '更换';
    $('wxDbReplace').disabled = dbBusy;
    $('wxDbForget').disabled = !dbSaved || dbBusy;
    $('wxDbTest').disabled = dbBusy || !editing || !dbStorage;
    $('wxDbSave').disabled = dbBusy || !dbToken;
    $('wxDbAccount').disabled = dbBusy;
  }
  function resetDbProof() { dbRun++; dbToken = null; $('wxDbSave').disabled = true; }
  function resetDbEditor() {
    revealRun++; dbReplacing = dbVisible = false;
    resetDbProof(); $('wxDbValue').value = ''; $('wxDbFieldNote').textContent = ''; renderDbEditor();
  }
  concealWechatDbKey = resetDbEditor;
  async function refreshDbSettings(quiet = false) {
    if (!window.bridge.wxAccountStatus) return;
    const run = ++accountRun;
    try {
      const r=await window.bridge.wxAccountStatus(quiet);
      if (run!==accountRun) return;
      $('wxAccountConnection').textContent = r.connected ? '已连接 · 只读' : r.restoreState === 'connecting' ? '正在恢复' : r.restoreError || '未连接';
      $('wxAccountName').textContent = r.account || '—'; $('wxAccountPath').textContent = r.directory || '—';
      $('wxAccountCheck').disabled = $('wxAccountDisconnect').disabled = !r.connected;
      $('wxAccountAuto').disabled = !r.saved; $('wxAccountAuto').checked = !!r.autoConnect;
      $('wxDbState').textContent = r.saved ? '数据库密钥已加密保存' : '尚未保存数据库密钥';
      $('wxDbSavedState').textContent = r.saved ? '已配置' : '未配置';
      $('wxDbSavedState').className = r.saved ? 'is-ok' : '';
      $('wxDbStorageState').textContent = r.secureStorage ? '系统安全存储' : '不可用';
      $('wxDbSavedAccount').textContent = r.account || '—';
      $('wxDbDatabaseState').textContent = r.connected ? '连接正常' : '未连接';
      if (dbSaved !== !!r.saved) { dbSaved = !!r.saved; resetDbEditor(); }
      dbStorage = !!r.secureStorage;
      renderDbEditor();
      const select=$('wxDbAccount'), previous=select.value;
      select.replaceChildren(new Option(r.connected ? '当前账号 · '+r.account : '请检测或选择账号目录',''),...r.accounts.map((label,i)=>new Option(label,String(i))));
      if (!previous && !r.connected && r.accounts.length===1) select.value='0';
      else if ([...select.options].some((item)=>item.value===previous)) select.value=previous;
    } catch { $('wxAccountConnection').textContent = '无法读取连接状态'; }
  }
  $('wxAccountSwitch').onclick=()=>{resetDbProof();$('wxDbKeySettingsTitle').focus();};
  $('wxAccountCheck').onclick=async()=>{
    const btn=$('wxAccountCheck'), note=$('wxAccountHealthNote');
    btn.disabled=true; note.textContent='正在检查文件与会话读取…';
    try { const r=await window.bridge.wxAccountHealth(); note.textContent=r.ok && r.readable ? `数据库可读 · ${r.total ?? 0} 个会话` : r.error || '未能读取会话。'; }
    catch { note.textContent='连接检查未完成。'; }
    finally { void refreshDbSettings(); }
  };
  $('wxAccountDisconnect').onclick=async()=>{await change(()=>window.bridge.wxDisconnect(),'正在断开…'); void refreshDbSettings();};
  $('wxAccountAuto').onchange=async()=>{
    const field=$('wxAccountAuto'); field.disabled=true;
    try { const r=await window.bridge.wxAccountAutoConnect(field.checked); $('wxAccountAutoNote').textContent=r.ok ? '启动选项已更新。' : r.error; }
    catch { $('wxAccountAutoNote').textContent='未能保存启动选项。'; }
    finally { void refreshDbSettings(); }
  };
  for (const [id,method] of [['wxDbDiscover','wxDiscover'],['wxDbChoose','wxSelect']]) $(id).onclick=async()=>{
    if (dbBusy) return;
    resetDbProof(); const r=await change(()=>window.bridge[method](),'正在查找微信账号…');
    if (r) $('wxDbNote').textContent=r.error || (!r.canceled ? `找到 ${r.accounts.length} 个账号。` : '');
    void refreshDbSettings();
  };
  $('wxDbValue').oninput = $('wxDbAccount').onchange = () => {
    resetDbProof(); $('wxDbFieldNote').textContent = ''; $('wxDbNote').textContent = '';
  };
  $('wxDbReveal').onclick = async () => {
    if (!dbSaved || dbReplacing) return;
    const run = ++revealRun;
    if (dbVisible) { dbVisible = false; renderDbEditor(); return; }
    const note = $('wxDbFieldNote');
    try {
      const r = await window.bridge.wxDbReveal();
      if (run !== revealRun) return;
      if (r.ok) { dbVisible = true; $('wxDbValue').value = r.key; renderDbEditor(); note.textContent = ''; }
      else note.textContent = r.error || '无法显示密钥。';
    } catch { if (run === revealRun) note.textContent = '无法显示密钥。'; }
  };
  $('wxDbCopy').onclick = async () => {
    const note = $('wxDbFieldNote'), run = revealRun;
    try {
      const r = await window.bridge.wxDbCopy();
      if (run === revealRun) note.textContent = r.ok ? '数据库密钥已复制到剪贴板' : r.error || '复制失败。';
    } catch { if (run === revealRun) note.textContent = '复制失败，请重试。'; }
  };
  $('wxDbReplace').onclick = () => {
    if (dbBusy || !dbSaved) return;
    if (dbReplacing) { resetDbEditor(); $('wxDbNote').textContent = ''; return; }
    revealRun++; dbVisible = false; dbReplacing = true;
    resetDbProof(); $('wxDbValue').value = ''; $('wxDbNote').textContent = '';
    $('wxDbFieldNote').textContent = '输入新密钥后先验证，原密钥在保存前不会更改';
    renderDbEditor(); $('wxDbValue').focus();
  };
  $('wxDbForm').onsubmit=async(event)=>{
    event.preventDefault(); if (dbBusy || (dbSaved && !dbReplacing)) return;
    resetDbProof(); const run=dbRun;
    const select=$('wxDbAccount').value, key=$('wxDbValue').value;
    dbBusy=true; renderDbEditor(); $('wxDbNote').textContent='正在验证数据库密钥…';
    try {
      const r=await window.bridge.wxDbKey({action:'test',index:select==='' ? null : Number(select),key});
      if (run!==dbRun) return;
      if (r.ok) dbToken=r.token;
      $('wxDbNote').textContent=r.ok ? '验证通过。确认后才会保存密钥并连接此账号。' : r.error || '验证失败。';
    } catch { if (run===dbRun) $('wxDbNote').textContent='未能验证数据库密钥。'; }
    finally { dbBusy=false; renderDbEditor(); void refreshDbSettings(); }
  };
  $('wxDbSave').onclick=async()=>{
    if (dbBusy || !dbToken) return;
    const token=dbToken; resetDbProof(); dbBusy=true; renderDbEditor(); $('wxDbNote').textContent='正在保存并连接…';
    try { const r=await change(()=>window.bridge.wxDbKey({action:'save',token}),'正在保存并连接…'); $('wxDbNote').textContent=r?.ok ? r.warning || '已加密保存并连接。' : r?.error || '未能保存。'; }
    finally { dbBusy=false; renderDbEditor(); void refreshDbSettings(); }
  };
  $('wxDbForget').onclick=async()=>{
    if (!confirm('忘记已保存的数据库密钥？当前连接不会断开，也不会删除微信原始数据。')) return;
    resetDbEditor(); const r=await change(()=>window.bridge.wxForget(),'正在忘记保存的密钥…'); $('wxDbNote').textContent=r?.error || '已忘记保存的密钥。'; void refreshDbSettings();
  };
  $('wxMediaReturn').onclick = () => {
    const item = toRetry; toRetry = null; $('wxMediaReturn').hidden = true;
    selectConversationSource('wechat'); switchPage('chats');
    if (item && validMedia(item)) enqueue(item,true);
  };
  $('wxBackToChats').onclick = () => { stopWechatVoice?.(); wx.classList.remove('is-reading'); (list.querySelector('[aria-current]') || $('wxChatSearch')).focus(); };
  $('wxRefreshChats').onclick = () => void chats({ refresh: true });
  $('wxRetryThread').onclick = () => { if (selected && retryOffset !== null) void thread(selected, retryOffset); };
  function loadEarlier(automatic = false) {
    if (selected && nextMessage != null && !loadingThread && (!automatic || (retryOffset == null && !$('wxMessageSearch').value.trim()))) void thread(selected, nextMessage);
  }
  $('wxMoreMessages').onclick = () => loadEarlier();
  $('wxLatestMessages').onclick = () => { if (selected && status?.connectionId) {
      stream.focus({ preventScroll: true });
      if(historyWindow){void thread(selected);return;}
      if ($('wxMessageSearch').value.trim()) stream.scrollTop = stream.scrollHeight;
      else edge.follow();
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
  window.addEventListener('focus', scheduleLive);
  // The watcher can miss a WAL replacement or fire just before commit.
  window.setInterval(scheduleLive, 15000);
  let statusEvents = 0;
  function showStartupState(s) {
    present(s);
    if (currentPage === 'settings' && !$('wxConfig').hidden && $('wxAdvanced').open) {
      void refreshDbSettings(true); void refreshMediaSettings(true); void loadImageChats(true);
    }
    if (!s.hasRuntime) $('wxNote').textContent = '此安装包未包含微信原生读取组件。';
    else if (s.restoreState === 'connecting') $('wxNote').textContent = '正在恢复已安全记住的微信账号…';
    else if (s.restoreState === 'failed') $('wxNote').textContent = s.restoreError || '自动连接未完成，可重新连接或检查账号配置。';
    else if (s.restoreState === 'restored') $('wxNote').textContent = s.restoreError || '已自动恢复微信连接。';
  }
  window.bridge.onWxStatus?.((s) => { statusEvents++; showStartupState(s); });
  const initialEvent = statusEvents;
  void window.bridge.wxStatus().then((s) => { if (initialEvent === statusEvents && !status && !changing) showStartupState(s); }).catch(() => {});

}
