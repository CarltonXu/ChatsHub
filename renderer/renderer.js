/* renderer.js — ChatsHub 界面逻辑（只读，不发送消息） */
'use strict';

const $ = (id) => document.getElementById(id);
const startErrorBox = $('startError');
const browserNoteBox = $('browserNote');
const logView = $('logView');

let currentState = 'init';
let currentChatId = null;
let currentChatName = '';
let currentChatIsGroup = false;
let currentChat = null;
let currentMessages = [];
let renderedMessagesRef = null;
let messageRequest = 0;
let waMessageEdge;
let currentThreadCached = false;
let threadStage = '', threadComplete = false, threadContext = false, threadLoading = false, focusScrollPending = false;
let focusedMessageId = null;
let livePending = null;
let liveRefreshing = false;
let serviceStartedAt = null;
let uptimeTimer = null;
let allChats = [];
let chatSearchQuery = '';
let chatRequest = null;
let chatProgress = null;
let chatResult = null;
let logRevision = -1;
let logLines = [], detailedLogLines = [];
let logFilePath = '';
let logAutoScroll = true;
let apiSourceReadableCount = null;
let tokenRevealed = false;
let currentPage = 'chats';
let waHistoryOffset = 0, waHistoryFailed = false, waHistoryLimited = false;
let latestStatus = null;
let wxNavigationStatus = null;
let startupMode = 'pending', fallbackFrom = null;
let firstSourceWizard;
const sourcePreferences = readSourceView(window.localStorage);

const STATE_TEXT = {
  init: '启动中',
  qr: '等待扫码',
  authenticated: '已认证',
  ready: '已连接',
  disconnected: '已断开',
  auth_failure: '认证失败',
};

const AGENT_GUIDES = {
  codex: { name: 'Codex', target: '根据当前任务确认安装范围：项目级 .agents/skills 或用户级 ~/.agents/skills。只选择一个目录，避免同名 Skill 重复安装。' },
  claude: { name: 'Claude Code', target: '根据当前任务确认安装范围：项目级 .claude/skills 或用户级 ~/.claude/skills。只选择一个目录。' },
  gemini: { name: 'Gemini', target: '根据当前任务确认安装范围：项目级 .gemini/skills 或用户级 ~/.gemini/skills。只选择一个目录，避免同名 Skill 重复安装。' },
  generic: { name: '其他 Agent', target: '先确认此 Agent 支持的 Skill 或项目指令目录。若不支持 Skill，经用户同意可将文件作为项目说明使用；不要声称已注册原生 Skill。' },
};
let selectedAgent = 'codex';
let readerSkill = null;
let readerSkillRequest = 0;
const agentTestCommand = (base) => [
  `curl --noproxy '*' --globoff --fail --silent --show-error --max-time 10 "${base}/health"`,
  "test -n \"$CHATSHUB_API_TOKEN\" && curl --noproxy '*' --globoff --fail --silent --show-error --max-time 10 \\",
  `  -H "Authorization: Bearer $CHATSHUB_API_TOKEN" "${base}/api/v2/status"`,
].join('\n');

let readerVpn=null, readerVpnPending=false, readerVpnReading=false;
function readerConnection(skill, mode='local', vpn=readerVpn){
  if(!skill)return null;
  return mode==='vpn'?(vpn?.active?{base:vpn.origin,remote:true}:null):{base:skill.baseUrl,remote:false};
}
function readerAddresses(status) {
  const local = status?.health?.ok ? status.apiBaseUrl || '' : '';
  const host = status?.listenHost || '127.0.0.1';
  const port = status?.listenPort || 6132;
  const view = { local, direct: '', note: '服务未就绪，暂不能直连。' };
  if (!status?.health?.ok) return view;
  if (host.startsWith('127.') || host === '::1') {
    return { ...view, note: '当前仅监听本机。其他设备要直连，请在设置中选择 Mac 的内网地址。' };
  }
  if (host === '0.0.0.0' || host === '::') {
    const scope = host === '0.0.0.0' ? '所有 IPv4 网卡' : 'IPv6 通配地址';
    return { ...view, note: `当前监听${scope}。其他设备使用这台 Mac 可达的内网 IP，端口 ${port}。HTTP 直连仅用于可信的加密内网。` };
  }
  if (host.includes('%') || /^fe[89ab][0-9a-f]:/i.test(host)) {
    return { ...view, note: '当前绑定接口专用的 IPv6 地址。要直连，请在设置中选择其他设备可达的内网地址。' };
  }
  return { local, direct: `http://${host.includes(':') ? `[${host}]` : host}:${port}`,
    note: '在可信的加密内网中，将此地址设为 Agent 的 CHATSHUB_API_BASE_URL。' };
}
function readerConfigText(connection,skill){
  const listener=skill.listenAddress||'以 ChatsHub API 页显示为准';
  const scope=listener.startsWith('0.0.0.0:')?'（所有 IPv4 网卡；这不是请求地址）':listener.startsWith('[::]:')?'（IPv6 通配监听；这不是请求地址）':'';
  return `Reader 使用固定的 /api/v2 路径。请在 Agent 的持久连接配置或运行环境中设置 CHATSHUB_API_BASE_URL=${connection.base}，不要写入 SKILL.md。不需要重装 Skill。
ChatsHub 主服务实际监听：${listener}${scope}。
${connection.remote?'从可信内网中的 Agent 设备访问上方私有 HTTPS 入口，正常校验 TLS。不要把 Mac 的回环或通配地址当作远程地址。':'此地址仅用于同一台 Mac。其他设备请让用户从「连接信息」确认可达的内网地址与端口，不要自行替换回环地址或尝试其他网卡。'}
保留已有 CHATSHUB_API_TOKEN；未配置或返回 401 时，请用户在 Agent 侧单独配置。先不带 Token 检查 /health，确认 service=chatshub、baseUrl 一致，再带 Token 检查 /api/v2/status。不要发送 Token 到其他地址、跟随重定向、猜端口或回退到旧接口。HTTP 可达不代表数据源已连接或已授权。`;
}
function readerConnectionPrompt(skill, connection) {
  return `为已安装的 ChatsHub Reader 更新连接配置。不要安装、更新或修改 Skill 文件。\n\n${readerConfigText(connection,skill)}`;
}
function agentPrompt(skill, agent, connection=readerConnection(skill)) {
  if(!connection)return '先保存并启用所选连接，再复制指令。';
  const { name, version } = skill.manifest;
  const base = connection.base;
  return `为 ${agent.name} 安装或更新 ${name} v${version}。不查找开发目录或 .app，不配置 MCP。

${readerConfigText(connection,skill)}

1. 在 Agent 所在设备请求 GET ${base}/health（不带 Token、不跟随重定向），确认 ok、service 为 chatshub、baseUrl 一致及 skill.name、skill.version 匹配。不一致就停止，不覆盖旧文件。
2. 通过 Agent 环境中的 CHATSHUB_API_TOKEN 调用 GET ${base}/api/v2/status 和 GET ${base}/api/v2/skill/${name}，不要请求聊天。不要在对话里索取、打印或记录 Token。
3. 核对 Skill 响应的 name、version、baseUrl；计算 markdown 的 UTF-8 SHA-256，核对响应与 /health 的 contentHash。${agent.target} 经用户确认后，备份同名旧文件，将 markdown 原样保存为 ${name}/SKILL.md。
4. 报告安装版本、鉴权和已授权来源状态。远程必须在 Agent 所在设备验证；不要自动设置转发或扩大授权。`;
}

function fmtTime(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch (e) {
    return iso;
  }
}

function fmtUptime() {
  if (!serviceStartedAt) return '—';
  const sec = Math.max(0, Math.floor((Date.now() - new Date(serviceStartedAt).getTime()) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h} 小时 ${m} 分`;
  if (m > 0) return `${m} 分 ${s} 秒`;
  return `${s} 秒`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

const GROUP_AVATAR_TONES = ['brown', 'blue', 'green', 'violet', 'teal', 'rose'];

function groupAvatarTone(id) {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return GROUP_AVATAR_TONES[(hash >>> 0) % GROUP_AVATAR_TONES.length];
}

function setAvatar(element, name, url, group = false, id = name, kind = '') {
  const initial = chatInitial(name);
  const tone = group ? groupAvatarTone(id) : '';
  const urls=Array.isArray(url)?url.filter(Boolean).slice(0,4):url?[url]:[];
  const systemKind = !urls.length && !group && ['official_accounts', 'service_accounts', 'service_notifications', 'minimized_groups'].includes(kind) ? kind : '';
  const key = `${initial}|${urls.join('|')}|${tone}|${systemKind}`;
  if (element.dataset.avatarKey === key) return;
  element.dataset.avatarKey = key;
  if(urls.length>1)element.dataset.avatarTiles=String(urls.length);else delete element.dataset.avatarTiles;
  element.classList.toggle('avatar-group', group);
  if (group) element.dataset.avatarTone = tone;
  else delete element.dataset.avatarTone;
  if (systemKind) element.dataset.systemAvatar = systemKind;
  else delete element.dataset.systemAvatar;
  element.textContent = (group || systemKind) ? '' : initial;
  if (!urls.length) return;
  for(const source of urls){if(typeof isAvatarPreviewUrl==='function'&&!isAvatarPreviewUrl(source))continue;const photo=document.createElement('img');photo.alt='';photo.addEventListener('error',()=>photo.remove(),{once:true});element.appendChild(photo);photo.src=source;}
}

const waGroupRosterCache = new Map();

function waRosterKey(chatId) {
  return `${latestStatus?.readyAt || 'default'}:${chatId || ''}`;
}

function buildWaRosterNames(members = []) {
  const names = new Map();
  for (const member of members) {
    const cleanName = waDisplayName(member?.name);
    const rawId = String(member?.id || '').trim();
    if (!cleanName || !rawId) continue;
    const bare = rawId.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/@(?:c\.us|s\.whatsapp\.net|lid)$/i, '');
    for (const key of [rawId, bare, `${bare}@c.us`, `${bare}@s.whatsapp.net`, `${bare}@lid`]) {
      if (key && !names.has(key)) names.set(key, cleanName);
    }
  }
  return names;
}

function lookupWaRosterName(roster, id) {
  if (!roster?.size || !id) return '';
  const raw = String(id).replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  const bare = raw.replace(/@(?:c\.us|s\.whatsapp\.net|lid)$/i, '');
  return roster.get(raw) || roster.get(bare) || roster.get(`${bare}@c.us`)
    || roster.get(`${bare}@s.whatsapp.net`) || roster.get(`${bare}@lid`) || '';
}

function renderWaSubtitle(isGroup, count = null, customLabel = null) {
  const el = $('threadSubtitle');
  if (!el) return;
  if (customLabel) {
    el.classList.remove('thread-subtitle-group');
    el.textContent = customLabel;
    return;
  }
  const label = isGroup ? '群聊 · 只读记录' : '单聊 · 只读记录';
  if (window.chatshubShared?.renderThreadSubtitle) {
    window.chatshubShared.renderThreadSubtitle(el, { isGroup: !!isGroup, count, label });
    return;
  }
  el.textContent = isGroup && Number.isInteger(count) && count > 0 ? `${count} 人 · ${label}` : label;
}

async function hydrateWaGroupMeta(chat) {
  if (!chat?.isGroup) {
    renderWaSubtitle(false, null);
    return;
  }
  const key = waRosterKey(chat.id);
  const cached = waGroupRosterCache.get(key);
  renderWaSubtitle(true, cached?.count || null);
  if (cached || !window.bridge?.waGroupMembers) return;
  const readyAt = latestStatus?.readyAt || 'default';
  const r = await window.bridge.waGroupMembers(chat.id).catch(() => null);
  if (!r?.ok || !Array.isArray(r.members) || !r.members.length) return;
  const info = { count: r.members.length, names: buildWaRosterNames(r.members) };
  waGroupRosterCache.set(`${readyAt}:${chat.id}`, info);
  if (currentChatId !== chat.id || !currentChatIsGroup || threadContext || (latestStatus?.readyAt || 'default') !== readyAt) return;
  renderWaSubtitle(true, info.count);
  if (info.names.size && currentMessages.length) {
    renderMessages({ preserve: true });
  }
}

function waDisplayName(value) {
  if (typeof value !== 'string') return '';
  const name=value.replace(/^\s*~\s*/, '').trim();
  return /@(?:lid|c\.us|s\.whatsapp\.net|g\.us|broadcast|newsletter)$/i.test(name) || ['未知成员','未知联系人','未提供昵称的成员'].includes(name) ? '' : name;
}
function senderLabel(message, chatName, isGroup) {
  if (message.fromMe) return '我';
  const name = waDisplayName(message.senderName);
  const author = /^\d{4,20}$/.test(message.senderNumber || '') ? message.senderNumber
    : /^(\d+)@(c\.us|s\.whatsapp\.net)$/.exec(message.author || '')?.[1];
  if (isGroup) return name || author || (/@lid$/i.test(message.author || '') ? '未提供昵称的成员' : '未知成员');
  return name || chatName || author || '未知联系人';
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatMessageText(text, mentions = []) {
  const output = escapeHtml(text || '');
  if (!mentions?.length) return output;
  const byId = new Map();
  for (const mention of mentions) {
    const id = String(mention.id || '')
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
      .replace(/@c\.us$|@s\.whatsapp\.net$|@lid$/i, '');
    if (!id || !mention.name) continue;
    const safeId = escapeHtml(id);
    if (!byId.has(safeId)) byId.set(safeId, escapeHtml(mention.name));
  }
  if (!byId.size) return output;
  const bidi = '[\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]*';
  const pattern = new RegExp(`@${bidi}(${[...byId.keys()].map(escapeRegExp).join('|')})${bidi}(?!\\d)`, 'g');
  return output.replace(pattern, (_match, id) => `@${byId.get(id)}`);
}

// ---- 页面切换 ---------------------------------------------------------------
const accessTabKey = 'chatshub.access.tab';
const accessTabs = { reader: ['accessTabReader', 'accessReader'], bot: ['accessTabBot', 'accessBot'], tg: ['accessTabTg', 'accessTg'] };
let activeAccessTab = 'reader';
try {
  const savedAccess = window.localStorage.getItem(accessTabKey);
  if (savedAccess === 'bot' || savedAccess === 'tg') activeAccessTab = savedAccess;
} catch { /* Use the default tab. */ }

function selectAccessTab(tab, { focus = false } = {}) {
  if (!Object.hasOwn(accessTabs, tab)) return;
  activeAccessTab = tab;
  try { window.localStorage.setItem(accessTabKey, tab); } catch { /* Keep the selection in this window. */ }
  for (const [key, [buttonId, paneId]] of Object.entries(accessTabs)) {
    const selected = key === tab;
    $(buttonId).setAttribute('aria-selected', String(selected));
    $(buttonId).tabIndex = selected ? 0 : -1;
    $(paneId).hidden = !selected;
  }
  if (focus) $(accessTabs[tab][0]).focus();
  if (tab === 'bot') void window.refreshWechatBot?.();
  else if (tab === 'tg') void window.refreshTelegramBot?.();
  else {
    $('apiUptime').textContent = fmtUptime();
    void refreshApiSources();
    if (!readerSkill) void initReaderSkill();
  }
}

function switchPage(page, { automatic = false, accessTab } = {}) {
  if (!automatic) startupMode = 'done';
  if(page!=='chats')stopWechatVoice?.();
  if (page !== currentPage) {
    for (const pane of $(`page-${currentPage}`)?.querySelectorAll('[data-workspace-scroll]') || []) pane.scrollTop = 0;
  }
  if (currentPage === 'chats' && page !== 'chats') {
    window.ChatsHubThreadTools?.exitAllSelections?.();
  }
  if (currentPage === 'settings' && page !== 'settings') {
    $('wxAdvanced').open=false;
    $('waAdvanced').open=false;
    concealWechatDbKey?.();
    concealWechatImageAes?.();
  }
  currentPage = page;
  window.ChatsHubThreadTools?.syncTranslationBar?.();
  document.querySelectorAll('.nav-item[data-page]').forEach((b) => {
    const active = b.dataset.page === page;
    b.classList.toggle('active', active);
    if (active) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  document.querySelectorAll('.page').forEach((p) => {
    p.classList.toggle('active', p.id === `page-${page}`);
  });
  if (page === 'assistant') void window.refreshAssistantPage?.();
  if (page === 'storage') void ensureWechatStorage?.();
  if (page === 'api') selectAccessTab(Object.hasOwn(accessTabs, accessTab) ? accessTab : activeAccessTab);
  if (page === 'chats' && typeof ensureWechatConversations === 'function') ensureWechatConversations();
  if (page === 'chats') { queueMicrotask(() => openFirstWhatsAppChat()); updateThreadJumps(); pollWhatsAppWorkspace(); }
  if (page === 'tasks' && typeof window.refreshExportTasks === 'function') void window.refreshExportTasks();
  if (page === 'tasks') { void window.refreshSummaryTasks?.(); void window.refreshBackupTasks?.(); }
  if (page === 'settings' && document.querySelector('[data-setting="backup"][aria-current="true"]')) void window.refreshBackupPlans?.();
  if (page === 'logs') {
    window.refreshAuditIfVisible?.();
    logAutoScroll = true;
    updateLogText();
    updateLogScrollUI();
    const listEl = $('logStructuredList');
    if (listEl && !listEl.hidden) listEl.scrollTop = listEl.scrollHeight;
    else logView.scrollTop = logView.scrollHeight;
  }
}

// Platform navigation changes the view, not the active database or session.
function updateAddedSources() {
  const hasWa = !$('addedWa').hidden, hasWx = !$('addedWx').hidden;
  const count = Number(hasWa) + Number(hasWx);
  $('addedSourceCount').textContent = `${count} 个连接`;
  $('addedSourcesEmpty').hidden = count > 0;
  $('setupWa').hidden = hasWa;
  $('setupWx').hidden = hasWx;
  $('sourceCatalog').hidden = hasWa && hasWx;
}

function selectSetupSource(provider) {
  const wx = provider === 'wechat', wa = provider === 'whatsapp';
  if (!wx) $('wxAdvanced').open = false;
  if (!wa) $('waAdvanced').open = false;
  $('setupWa').setAttribute('aria-pressed', String(wa));
  $('setupWx').setAttribute('aria-pressed', String(wx));
  $('sourceOverview').hidden = wa || wx;
  $('sourcePageHead').hidden = wa || wx;
  $('sourceFlow').hidden = !wa && !wx;
  $('waSetup').hidden = !wa;
  $('wxConfig').hidden = !wx;
}

function openSourceSettings(provider, { onboarding = false, advanced = false, focusId } = {}) {
  onboarding = onboarding || (!sourcePreferences.configured && !latestStatus?.savedSource && !wxNavigationStatus?.saved);
  switchPage('settings', { automatic:onboarding });
  if (onboarding) startupMode='onboarding';
  const sources = document.querySelector('[data-setting="sources"]');
  selectSettingsTab(sources);
  $('sourceSetupIntro').textContent = onboarding ? '先添加一个聊天来源，连接后即可查看会话。' : '连接聊天平台，管理本机读取与 API 权限';
  selectSetupSource(provider);
  if (provider === 'wechat' || provider === 'whatsapp') $(provider === 'wechat' ? 'wxAdvanced' : 'waAdvanced').open = advanced;
  $(focusId || (provider === 'wechat' ? 'wxSetupTitle' : provider === 'whatsapp' ? 'waSetupTitle' : 'sourceSetupHeading')).focus({preventScroll:!focusId});
}

function saveSourcePreferences(changes) {
  Object.assign(sourcePreferences,changes);
  try { window.localStorage.setItem(SOURCE_VIEW_KEY,JSON.stringify(sourcePreferences)); } catch { /* still applies in this window */ }
}

function selectSettingsTab(button) {
  if (button.dataset.setting !== 'sources') {
    $('wxAdvanced').open=false;
    $('waAdvanced').open=false;
    concealWechatDbKey?.();
    concealWechatImageAes?.();
  }
  if (button.getAttribute('aria-current') !== 'true') {
    for (const pane of $('page-settings').querySelectorAll('[data-workspace-scroll]')) pane.scrollTop = 0;
  }
  document.querySelectorAll('[data-setting]').forEach((item) => item.setAttribute('aria-current', String(item === button)));
  document.querySelectorAll('[data-settings-panel]').forEach((panel) => { panel.hidden = panel.dataset.settingsPanel !== button.dataset.setting; });
}

function selectConversationSource(provider, { first = false, remember = false } = {}) {
  const wx = provider === 'wechat';
  const changed = $('wxWorkspace').hidden === wx;
  if (changed && typeof closeSummaryPane === 'function') closeSummaryPane();
  if (remember) {
    startupMode = 'done'; fallbackFrom = null;
    saveSourcePreferences({preferred:provider});
  }
  if(!wx && typeof stopWechatVoice==='function')stopWechatVoice();
  for (const id of ['chatWa','chatWaInWx']) $(id).setAttribute('aria-pressed', String(!wx));
  for (const id of ['chatWx','chatWxInWx']) $(id).setAttribute('aria-pressed', String(wx));
  $('waWorkspace').hidden = wx;
  $('wxWorkspace').hidden = !wx;
  conversationSourceNotices.select(provider);
  renderConversationSourceNotices();
  if (wx && typeof ensureWechatConversations === 'function') ensureWechatConversations({ first });
  if (!wx && typeof openFirstWhatsAppChat === 'function') {
    if (first) openFirstWhatsAppChat(true);
    else queueMicrotask(() => openFirstWhatsAppChat());
    if (changed) pollWhatsAppWorkspace();
  }
  if (typeof renderSidebarAccount === 'function') renderSidebarAccount();
  if (typeof renderChatConnection === 'function') renderChatConnection();
}

function navigationSourceName(provider) { return provider==='wechat' ? '微信' : 'WhatsApp'; }

const chatPermissionFeedback={provider:null,pending:false,message:''};
function permissionContext(){
  const provider=$('wxWorkspace').hidden?'whatsapp':'wechat';
  const status=provider==='wechat'?wxNavigationStatus:latestStatus;
  return {provider,status,denied:sourcePermissionDenied(provider,status)};
}

async function recheckChatPermission(){
  const {provider,denied}=permissionContext();
  if(!denied||chatPermissionFeedback.pending)return;
  chatPermissionFeedback.pending=true;
  chatPermissionFeedback.message='正在重新检查磁盘访问权限…';
  renderChatConnection();
  try{
    const work=provider==='wechat'?window.bridge.wxRecheckAccess():window.bridge.probeDesktop();
    const result=await work;
    if(chatPermissionFeedback.provider===provider)chatPermissionFeedback.message=result?.ok?'权限检查通过。':result?.error||'仍未能读取，确认已授权后再试。';
    if(provider==='whatsapp')await refreshStatus();
    else if(result?.ok)void ensureWechatConversations?.();
  }catch{if(chatPermissionFeedback.provider===provider)chatPermissionFeedback.message='检查未完成，请重试。';}
  finally{chatPermissionFeedback.pending=false;renderChatConnection();}
}

function renderChatConnection() {
  const {provider,status,denied}=permissionContext();
  const wx=provider==='wechat';
  const state = sourceStartupState(provider,status);
  const reconnect = $('btnChatReconnect'), manage = $('btnChatManageSources');
  const name = navigationSourceName(provider);
  const reason = wx ? status?.restoreError : (status?.startFailure || status?.error);
  const disconnectedSource = fallbackFrom === 'wechat' ? wxNavigationStatus : latestStatus;
  const switched = fallbackFrom && fallbackFrom !== provider && state==='ready' && sourceStartupState(fallbackFrom,disconnectedSource)!=='ready';
  $('chatPermissionPanel').hidden=!denied;
  if(chatPermissionFeedback.provider!==provider){chatPermissionFeedback.provider=provider;chatPermissionFeedback.message='';}
  if(denied){
    $('chatPermissionTitle').textContent=`无法读取${wx?'微信':' WhatsApp'}本机数据`;
    const mac = window.bridge.platform === 'darwin';
    $('btnChatOpenPermission').hidden = !mac;
    $('chatPermissionDescription').textContent = mac
      ? '请在 macOS 的「完全磁盘访问权限」中允许 ChatsHub，然后返回这里重新检查。如果系统要求重开应用，请退出后重新打开。'
      : '请检查当前用户是否有权读取该目录，或到「设置 → 数据源」选择一个可读取的目录。';
    $('chatPermissionStatus').textContent=chatPermissionFeedback.message;
    $('btnChatCheckPermission').disabled=chatPermissionFeedback.pending;
    $('btnChatCheckPermission').textContent=chatPermissionFeedback.pending?'正在重新检查…':mac ? '我已授权，重新检查' : '重新检查';
    $('btnChatPermissionSwitch').textContent=wx?'切换到 WhatsApp':'切换到微信';
  }
  $('chatConnectionBanner').hidden=denied||state==='ready'&&!switched;
  $('chatConnectionMessage').textContent=switched
    ? `${navigationSourceName(fallbackFrom)} 暂不可读，已切换到 ${name}。可到「设置 → 数据源」检查原连接。`
    : state==='ready' ? '' : state==='unknown' ? '正在检查已配置的连接…'
      : state==='pending' ? `${name} 正在恢复连接…`
        : reason ? `${name}：${reason}` : `${name} 当前未连接。`;
  manage.hidden=state==='unknown' || (state==='ready'&&!switched);
  reconnect.hidden=state!=='unavailable';
  reconnect.textContent=wx && !status?.saved ? '连接微信'
    : !wx && (status?.state==='qr' || status?.browser?.diagnostics?.officialLogin) ? '返回扫码窗口' : '重新连接';
}

function onWechatNavigationStatus(status) {
  wxNavigationStatus=status;
  updateSourceStartup();
}

function onWechatForgotten() {
  if (!latestStatus?.savedSource && latestStatus?.state !== 'ready') {
    saveSourcePreferences({ configured: false, preferred: null });
  }
}

function updateSourceStartup(wait = true) {
  const states={whatsapp:sourceStartupState('whatsapp',latestStatus),wechat:sourceStartupState('wechat',wxNavigationStatus)};
  const ready=sourceProviders.find(provider=>states[provider]==='ready');
  if (startupMode==='pending') {
    if (latestStatus && wxNavigationStatus && sourcePreferences.configured
      && !wxNavigationStatus.saved && !latestStatus.savedSource
      && states.whatsapp === 'unavailable' && states.wechat === 'unavailable') {
      saveSourcePreferences({ configured: false, preferred: null });
    }
    const decision=decideSourceStartup({whatsapp:latestStatus,wechat:wxNavigationStatus,preferences:sourcePreferences,wait});
    if (decision?.page==='setup') {
      startupMode='wizard';
      firstSourceWizard.update({ whatsapp: latestStatus });
      firstSourceWizard.open();
    } else if (decision) {
      startupMode=!latestStatus || !wxNavigationStatus ? 'pending' : states[decision.provider]!=='ready' && sourceProviders.some(p=>states[p]==='pending') ? 'fallback' : 'done';
      fallbackFrom=decision.fallbackFrom;
      selectConversationSource(decision.provider);
    }
  } else if (startupMode==='wizard') {
    return;
  } else if (startupMode==='onboarding' && ready && currentPage==='settings' && !document.querySelector('[data-settings-panel=\"sources\"]').hidden) {
    startupMode='done';
    selectConversationSource(ready,{remember:true});
    switchPage('chats',{automatic:true});
  } else if (startupMode==='fallback' && currentPage==='chats') {
    const shown=$('wxWorkspace').hidden?'whatsapp':'wechat';
    if(sourcePermissionDenied(shown,shown==='wechat'?wxNavigationStatus:latestStatus))startupMode='done';
    else if (states[shown]==='ready') startupMode='done';
    else if (states[shown]==='unavailable' && ready) {
      fallbackFrom=shown; startupMode='done'; selectConversationSource(ready);
    } else if (states[shown]==='unavailable' && !sourceProviders.some(p=>states[p]==='pending'||states[p]==='unknown')) startupMode='done';
  }
  const shown=$('wxWorkspace').hidden?'whatsapp':'wechat';
  if (states[shown]==='ready' && !sourcePreferences.preferred && !fallbackFrom) saveSourcePreferences({configured:true,preferred:shown});
  else if (ready && !sourcePreferences.configured) saveSourcePreferences({configured:true});
  renderChatConnection();
}

// ---- 状态 -------------------------------------------------------------------
function dotClass(state) {
  if (state === 'ready') return 'dot-ok';
  if (state === 'qr' || state === 'init' || state === 'authenticated') return 'dot-wait';
  return 'dot-bad';
}

let waApiAccessPending = false;
let toastTimer;
function notifyApp(message, tone = 'success') {
  const toast = $('appToast');
  clearTimeout(toastTimer);
  toast.dataset.tone = tone;
  toast.textContent = message;
  toastTimer = setTimeout(() => { toast.textContent = ''; }, tone === 'error' ? 8000 : 4500);
}

function renderAccessTag(element, shared, prefix = '') {
  element.dataset.access = shared ? 'open' : 'closed';
  element.textContent = `${prefix}${shared ? '已开放' : '未开放'}`;
}

function renderAccessAction(element, shared, disabled) {
  element.dataset.action = shared ? 'revoke' : 'grant';
  element.textContent = shared ? '撤销 API 权限' : '开放 API';
  element.disabled = disabled;
}

function renderWaApiAccess(st) {
  const ready = st?.state === 'ready', shared = st?.apiAccess?.whatsapp === true;
  renderAccessAction($('btnSettingsWaShare'), shared, !ready || waApiAccessPending);
  renderAccessTag($('waApiAccessStatus'), shared);
  renderAccessTag($('settingsWaAccess'), shared, 'API ');
}

function renderConnectionPanel(st) {
  const state = currentState;
  const titles = {
    init: ['正在启动 WhatsApp', '正在准备本地服务和浏览器，请稍候。', '刷新状态'],
    qr: ['请在浏览器扫码', '用手机扫描官方网页里的二维码，完成后会自动接入。', '返回扫码窗口'],
    authenticated: ['已授权，正在初始化', '登录已确认，正在等待 WhatsApp 完成初始化。', '刷新状态'],
    ready: ['WhatsApp Web 已连接', '已在后台读取，不需要保留扫码浏览器窗口。', '查看会话'],
    disconnected: ['连接已断开', 'WhatsApp 暂时没有连接成功。可以重试，或打开日志查看原因。', '重试连接'],
    auth_failure: ['登录失效', '保存的登录凭证无法使用，请重新登录。', '重新登录'],
  };
  if (st.source === 'desktop') Object.assign(titles, {
    init: ['正在检测本地数据库', '正在验证数据库是否可读。', '刷新状态'],
    ready: ['本地数据库可读', '查看这台 Mac 上已有的文本记录。', '查看会话'],
    disconnected: ['无法读取本地数据库', '检查权限或手动选择数据库。', '重新检测'],
  });
  const browser = st.browser || {};
  if (st.source !== 'desktop' && browser.stage === 'awaiting-login') {
    titles.init = ['WhatsApp Web 待连接', '已完成本机检查。开始连接时才会打开浏览器。', '开始浏览器登录'];
  } else if (st.source !== 'desktop' && state === 'init' && browser.diagnostics?.officialLogin) {
    titles.init = ['请在浏览器扫码', '扫官方网页里的二维码，完成后 ChatsHub 会尝试接入会话。', '返回扫码窗口'];
  } else if (st.source !== 'desktop' && state === 'init' && browser.diagnostics?.browserHandoff) {
    titles.init = ['正在接入会话', '浏览器已离开扫码页，仍在等待会话读取就绪。', '刷新状态'];
  }
  if (st.startFailure) titles.init = ['本地服务未启动', '查看日志后重试连接。', '重试连接'];
  if (st.source !== 'desktop' && ['disconnected','auth_failure'].includes(state)) titles[state][2] = '重新打开浏览器登录';
  const fallback = titles[state] || ['连接状态未知', '暂时无法判断 WhatsApp 的连接状态。', '刷新状态'];
  const serviceError = st.error || (st.health && st.health.error) || (st.status && st.status.error);
  $('connectionTitle').textContent = fallback[0];
  $('connectionHint').textContent = serviceError || (['init','authenticated'].includes(state) && st.source !== 'desktop' ? st.progress?.message : '') || fallback[1];
  $('btnConnectionAction').textContent = fallback[2];
  $('btnConnectionAction').className = `primary ${state === 'ready' ? 'success-action' : ''}`;
  $('addedWa').hidden = state !== 'ready' && !st.savedSource;
  const apiLabel = st.apiAccess?.whatsapp === true ? 'API 已开放' : 'API 未开放';
  $('addedWaDetail').textContent = st.source === 'desktop' ? 'Desktop 本机读取' : 'Web 扫码';
  $('addedWaApi').textContent = apiLabel;
  $('addedWaState').textContent = STATE_TEXT[state] || '未连接';
  $('addedWaState').dataset.state = state==='ready' ? 'ready' : sourceStartupState('whatsapp',st)==='pending' ? 'pending' : 'failed';
  updateAddedSources();
  $('chatWaDot').className = $('chatWaDotInWx').className = `dot ${dotClass(state)}`;
  $('chatWa').title = $('chatWaInWx').title = `WhatsApp：${STATE_TEXT[state] || '未连接'}`;
  $('topStatus').innerHTML = `<span class="dot ${dotClass(state)}"></span><span>${escapeHtml(STATE_TEXT[state] || state)}</span>`;
}

function renderConnectionProgress(st) {
  const state = currentState;
  const failed = st.startFailure || state === 'disconnected' || state === 'auth_failure';
  const desktop = st.source === 'desktop';
  const browser = st.browser || {}, d = browser.diagnostics || {};
  const phaseStep = {launch:1,page:2,version:3,socket:4,qr:5,scan:5,session:5,'browser-login':5,'browser-handoff':6,sync:6,ready:7};
  const done = desktop ? (state === 'ready' ? 2 : st.startedAt ? 1 : 0)
    : !st.startedAt ? 0 : state === 'ready' ? 7 : state === 'authenticated' ? 6 : ['qr','auth_failure'].includes(state) ? 5 : phaseStep[d.phase] || 1;
  const steps = desktop ? [['启动本地服务', '按网络监听设置启动 API'], ['检测本地数据库', '检查读取权限和 SQLite 结构']] : [
    ['启动本地服务', st.startedAt ? `已监听 ${st.listenPort || 6132} 端口` : '等待 API 开始监听'],
    ['准备浏览器', browser.label ? `${browser.label} · ${browser.visible ? '扫码窗口' : '后台读取'}` : '检查本机浏览器'],
    ['载入官方网页', d.httpStatus ? `HTTP ${d.httpStatus}${d.dom ? ` · DOM ${d.dom}` : ''}` : '尚未收到主页面响应'],
    ['识别网页版本', d.version || '等待网页版本对象出现'],
    ['检查内部连接', d.officialLogin || d.browserHandoff ? '官方登录页流程，不要求读取内部状态' : d.socket || (d.loader ? '等待库返回连接状态' : '尚无法读取连接状态')],
    ['生成二维码或恢复授权', d.officialLogin ? (d.qrVisible ? '网页已检测到二维码，请在浏览器扫码' : '请在浏览器扫码') : d.needsPairing ? '请在浏览器扫码' : d.authorized ? '授权已确认' : d.browserHandoff ? '已离开浏览器登录页' : '尚未收到二维码或授权确认'],
    ['初始化会话读取', state === 'ready' ? '会话读取已就绪' : d.injected ? '读取模块已加载' : '等待账号同步和读取模块就绪'],
  ];
  $('waDiagnosticMeta').hidden = desktop;
  $('syncProgressSteps').classList.toggle('is-web', !desktop);
  if (!desktop) {
    $('waDiagnosticSummary').textContent = browser.label ? `${browser.label}${d.chromeVersion ? ` ${d.chromeVersion}` : ''} · 独立窗口${browser.attempts ? ` · 尝试 ${browser.attempt} / ${browser.attempts}` : ''}${browser.errorCode ? ` · ${browser.errorCode}` : ''}` : '尚未选择浏览器。';
    $('waDiagnosticSignals').textContent = `请求失败 ${d.failedRequests || 0} · 资源 HTTP 错误 ${d.httpErrors || 0} · 页面异常 ${d.jsErrors || 0}`;
  }
  $('syncProgressSteps').innerHTML = steps.map(([label, detail], i) => {
    const active = i === done;
    return `<li class="${i < done ? 'done' : active ? (failed ? 'failed' : 'active') : ''}" ${active ? 'aria-current="step"' : ''}>
      <span class="progress-marker">${i < done ? '✓' : active && failed ? '!' : i + 1}</span>
      <span><strong>${escapeHtml(label)}</strong><small>${escapeHtml(detail)}</small></span></li>`;
  }).join('');
  $('syncProgressBar').style.width = `${done / steps.length * 100}%`;
  $('syncProgressTrack').classList.toggle('is-running', !failed && state !== 'ready' && state !== 'qr' && !d.officialLogin && browser.stage !== 'awaiting-login');
  $('syncProgressSummary').textContent = failed && st.error ? st.error : st.progress && st.progress.message
    ? st.progress.message
    : (state === 'ready' ? '连接已完成。' : '正在等待状态更新…');
  $('connectionActivity').textContent = st.error
    ? `最近一次操作遇到问题：${st.error}`
    : (st.progress && st.progress.message) || '正在检查本地服务…';
  updateProgressClock();
}

function updateProgressClock() {
  const startedAt = latestStatus && latestStatus.progress && latestStatus.progress.startedAt;
  if (!startedAt) {
    $('syncElapsed').textContent = '已用时 —';
    return;
  }
  const finish = latestStatus.readyAt || latestStatus.browser?.failedAt;
  const end = finish ? Date.parse(finish) : Date.now();
  const sec = Math.max(0, Math.floor((end - Date.parse(startedAt)) / 1000));
  $('syncElapsed').textContent = `已用时 ${sec} 秒`;
}

async function refreshStatus(reportError = false) {
  let st;
  try {
    st = await window.bridge.getStatus();
  } catch (e) {
    if (reportError) notifyApp('未能获取连接状态，请稍后重试。', 'error');
    return;
  }
  applyStatus(st);
}

function renderSidebarAccount() {
  const wx = typeof wechatSidebarAccount === 'function' ? wechatSidebarAccount() : null;
  if (wx?.active) {
    const label = wx.profile?.name || '微信';
    setAvatar($('acctAvatar'), label, wx.profile?.avatarUrl);
    $('acctName').textContent = label;
    $('acctWid').textContent = '';
    $('accountCard').title = `${label} · ${wx.connected ? '已连接' : '未连接'}`;
    $('acctDot').className = `dot ${dotClass(wx.connected ? 'ready' : 'disconnected')}`;
    return;
  }
  const me = latestStatus?.me;
  const desktop = latestStatus?.source === 'desktop';

  // 侧边栏账号卡：单一状态文案，绝不在已认证/已连接时显示“未登录”
  let acctName;
  let acctWid;
  if (me && me.wid) {
    acctName = me.pushname && me.pushname !== me.wid && !/^\+?[0-9 ]{6,}(?:@[\w.]+)?$/.test(me.pushname) ? me.pushname : 'WhatsApp';
    acctWid = me.wid;
    setAvatar($('acctAvatar'), acctName, me.avatarUrl);
  } else if (desktop && currentState === 'ready') {
    acctName = 'WhatsApp Desktop';
    acctWid = '本地已连接 · 未提供账号资料';
    setAvatar($('acctAvatar'), 'Desktop');
  } else if (currentState === 'authenticated' || currentState === 'ready') {
    acctName = '已认证（正在同步账号信息…）';
    acctWid = '—';
    setAvatar($('acctAvatar'), '未');
  } else if (currentState === 'qr') {
    acctName = '未登录';
    acctWid = '等待扫码';
    setAvatar($('acctAvatar'), '未');
  } else if (currentState === 'init') {
    acctName = '启动中…';
    acctWid = '—';
    setAvatar($('acctAvatar'), '未');
  } else {
    acctName = '未连接';
    acctWid = STATE_TEXT[currentState] || currentState;
    setAvatar($('acctAvatar'), '未');
  }
  $('acctName').textContent = acctName;
  $('acctWid').textContent = acctWid;
  $('accountCard').title = [acctName, acctWid === '—' ? '' : acctWid, STATE_TEXT[currentState] || currentState].filter(Boolean).join('\n');
  $('acctDot').className = `dot ${dotClass(currentState)}`;

}

function applyStatus(st) {
  if (latestStatus && st.revision < latestStatus.revision) return;
  const previousStatus = latestStatus;
  const previousReady = latestStatus?.readyAt;
  const previousSource = latestStatus?.source;
  const prevState = currentState;
  currentState = st.state || 'init';
  latestStatus = st;
  firstSourceWizard?.update({ whatsapp: st });
  const baseChanged = window.chatshubApiBaseUrl !== st.apiBaseUrl;
  const listenerChanged = !!previousStatus && (st.listenHost !== previousStatus.listenHost || st.listenPort !== previousStatus.listenPort);
  window.chatshubApiBaseUrl = st.apiBaseUrl;
  const addresses = readerAddresses(st);
  $('apiClientBase').textContent = addresses.local || '—';
  $('apiDirectBase').textContent = addresses.direct;
  $('apiDirectAddress').hidden = !addresses.direct;
  $('apiDirectNote').textContent = addresses.note;
  $('btnCopyApiLocal').disabled = !addresses.local;
  $('btnCopyApiDirect').disabled = !addresses.direct;
  if (baseChanged || listenerChanged) $('apiConnectionFeedback').textContent = '';
  $('curlExample').textContent = st.apiBaseUrl ? agentTestCommand(st.apiBaseUrl) : '正在检查本机访问地址…';
  $('btnCopyCurl').disabled = !st.apiBaseUrl || !st.health?.ok;
  if (baseChanged || listenerChanged) {
    readerSkill = null;
    if (baseChanged) window.dispatchEvent(new Event('chatshub-api-address'));
    void initReaderSkill();
  }
  renderAgentGuide();
  if (currentPage === 'api' && (previousStatus?.startedAt !== st.startedAt || previousStatus?.state !== st.state || previousStatus?.apiAccess?.whatsapp !== st.apiAccess?.whatsapp)) void refreshApiSources(true);
  updateWorkspace(st);
  const desktop = st.source === 'desktop';
  document.querySelectorAll('[data-source]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.source === (st.source || 'web'))));
  $('desktopSettings').classList.toggle('hidden', !desktop);
  $('desktopPath').textContent = st.desktopPath || '';
  $('desktopReadAt').textContent = st.desktop?.lastReadAt ? `上次读取：${fmtTime(st.desktop.lastReadAt)}` : '尚未读取';
  $('chatSourceLabel').textContent = workspaceSourceLabel(st, chatResult?.cached);
  $('brandVersion').textContent = `v${st.version || '—'}`;
  const listenHost = st.listenHost || '127.0.0.1';
  const listenAddress = `${listenHost.includes(':') ? `[${listenHost}]` : listenHost}:${st.listenPort || 6132}`;
  $('apiListen').textContent = st.health?.ok ? listenAddress : `${listenAddress}（未监听）`;
  $('apiHostCurrent').textContent = st.listenHost || '127.0.0.1';
  $('apiHostPort').textContent = String(st.listenPort || 6132);
  $('apiHostState').textContent = st.health?.ok ? '监听中' : '未监听';
  $('btnLogout').disabled = desktop;
  $('settingsWebState').textContent = desktop ? '未启用' : '当前来源';
  renderConnectionPanel(st);
  renderConnectionProgress(st);
  serviceStartedAt = st.startedAt;
  startErrorBox.classList.toggle('hidden', !st.startFailure);
  startErrorBox.textContent = st.startFailure ? `服务启动失败：${st.startFailure}` : '';
  renderSidebarAccount();

  // API 页运行状态
  $('apiState').textContent = st.health?.ok ? '服务在线' : '服务未就绪';
  $('apiState').dataset.state = st.health?.ok ? 'online' : 'offline';
  $('apiReadyAt').textContent = fmtTime(st.startedAt);
  $('apiUptime').textContent = fmtUptime();
  $('apiVersion').textContent = st.version || '—';
  $('settingsWaState').textContent = `${desktop ? 'Desktop' : 'Web'} · ${STATE_TEXT[currentState] || '未连接'}`;
  renderWaApiAccess(st);
  if (!tokenRevealed) {
    $('tokenDisplay').textContent = st.tokenMasked || '—';
  }

  if (st.sessionPath) {
    $('sessionPathNote').textContent = `会话保存在本机：${st.sessionPath}`;
  }

  const browser = st.browser || {};
  $('waBrowserPanel').hidden = desktop;
  if (!desktop && browser.label) {
    $('waBrowserState').textContent = `${browser.stage === 'failed' ? '最后尝试' : '当前浏览器'}：${browser.label}${browser.fallback ? '（自动回退）' : ''}。`;
  } else if (!desktop && browser.mode === 'missing') {
    $('waBrowserState').textContent = '未找到可用的浏览器，请安装 Chrome 或 Edge 后重试。';
  } else $('waBrowserState').textContent = '';
  browserNoteBox.classList.add('hidden');

  if (prevState !== currentState || previousReady !== st.readyAt || previousSource !== st.source) {
    conversationSourceNotices.reset('whatsapp');
    renderConversationSourceNotices();
    updateConversationNavUnread('whatsapp', null, []);
    resetWorkspaceDialogs();
    livePending = null;
    chatRequest = null;
    chatProgress = null;
    chatResult = null;
    $('chatSourceLabel').textContent = workspaceSourceLabel(st);
    allChats = [];
    currentChatId = null;
    currentChatName = '';
    currentChat = null;
    $('chatList').replaceChildren();
    resetThread();
    if (currentState === 'ready') void refreshChats();
  }
  renderChatProgress();
  updateSourceStartup();
}

// ---- 会话 -------------------------------------------------------------------
const waExpansion = new Map();
const waUnreadScope = () => {
  if (latestStatus?.source === 'desktop') {
    const account = latestStatus.me?.wid || latestStatus.readyAt;
    return account ? `whatsapp-desktop:${account}` : null;
  }
  return latestStatus?.me?.wid ? `whatsapp:${latestStatus.me.wid}` : null;
};
const waUnreadFor = (row) => conversationUnread.count(waUnreadScope(), row);
function renderChatList() {
  const listEl = $('chatList'), q = chatSearchQuery.trim().toLowerCase();
  const filtered = q ? allChats.filter((c) => (c.name || c.id || '').toLowerCase().includes(q)) : allChats;
  $('chatsEmpty').textContent = allChats.length ? '没有匹配的会话' : '暂无会话';
  $('chatsEmpty').classList.remove('loading-note');
  $('chatsEmpty').classList.toggle('hidden', filtered.length > 0);
  renderConversationGroups(listEl, filtered, { provider: 'whatsapp', activeId: currentChatId, query: q,
    totals: allChats.length ? countConversations(allChats, 'whatsapp') : null, expansion: waExpansion,
    mode: conversationListView(), unreadFor: waUnreadFor,
    open(c) { openChat(c); if (window.matchMedia('(max-width: 760px)').matches) $('btnBackToChats').focus(); },
  });
}

function openFirstWhatsAppChat(first = false) {
  if (currentPage !== 'chats' || $('waWorkspace').hidden || currentState !== 'ready' || (!first && currentChatId)) return;
  const mode = conversationListView();
  const chat = firstConversationInList(allChats, 'whatsapp', waExpansion, chatSearchQuery, { mode, unreadFor: waUnreadFor });
  if (!chat) return;
  const kind = conversationKind(chat, 'whatsapp');
  if (mode === 'grouped' && !waUnreadFor(chat) && !chatSearchQuery.trim() && waExpansion.get(kind) === false) {
    waExpansion.set(kind, true);
    renderChatList();
  }
  openChat(chat, null, null, !window.matchMedia('(max-width: 760px)').matches);
}

function openChat(chat, focusId = null, refId = null, reveal = true) {
  closeSummaryPane();
  currentChatId = chat.id;
  currentChatName = chat.name || chat.id;
  currentChat = chat;
  focusedMessageId = focusId;
  focusScrollPending = !!focusId;
  if (reveal) $('waWorkspace').classList.add('is-reading');
  refreshChatsSelection();
  void loadMessages(chat, false, refId);
}

function chatInitial(name) {
  return name.match(/[\p{L}\p{N}]/u)?.[0].toUpperCase() || '聊';
}

function createMessageAvatar(name, url) {
  const avatar = document.createElement('span');
  avatar.className = 'message-avatar';
  avatar.setAttribute('aria-hidden', 'true');
  setAvatar(avatar, name, url);
  return avatar;
}

function chatTime(seconds) {
  if (!seconds) return '';
  const date = new Date(seconds * 1000);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    : date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function refreshChatsSelection() {
  document.querySelectorAll('#chatList li[data-chat-id]').forEach((li) => {
    const active = li.dataset.chatId === currentChatId;
    li.classList.toggle('active', active);
    if (active) li.firstElementChild.setAttribute('aria-current', 'true');
    else li.firstElementChild.removeAttribute('aria-current');
  });
}

const CHAT_STAGES = ['reading', 'formatting', 'complete'];

function renderChatProgress() {
  const active = currentState === 'ready' && !!chatRequest;
  const stage = chatProgress?.stage;
  const failed = stage === 'failed';
  const index = CHAT_STAGES.indexOf(failed ? chatProgress.failedStage : stage);
  const detail = chatProgress?.detail || (currentState === 'ready' ? '准备读取会话列表' : '连接成功后自动读取一次');
  const ms = chatProgress?.elapsedMs;
  const summary = `${detail}${Number.isFinite(ms) ? `（${ms} ms）` : ''}`;
  $('chatSyncDetail').textContent = summary;
  $('chatSyncBrief').textContent = failed ? '读取失败' : active ? '读取中…' : chatResult?.ok ? '已完成' : '等待连接';
  if (failed) $('chatSyncPanel').open = true;
  $('connectionChatSummary').textContent = `会话读取：${summary.replace(/^：/, '')}`;
  $('chatSyncSteps').querySelectorAll('li').forEach((li, i) => {
    li.classList.toggle('done', i < index || (i === 2 && stage === 'complete'));
    li.classList.toggle('active', i === index && active && stage !== 'complete' && !failed);
    li.classList.toggle('failed', i === index && failed);
  });
  $('btnRefreshChats').disabled = currentState !== 'ready' || active;
  $('chatSearch').disabled = !chatResult?.ok;
  $('chatsCount').textContent = chatResult?.ok ? `已加载 ${chatResult.count} / ${chatResult.total}` : '最近会话';
  if (chatResult?.ok) return;
  const empty = $('chatsEmpty');
  empty.classList.remove('hidden');
  empty.classList.toggle('loading-note', active && !failed);
  empty.textContent = failed ? '会话读取失败，请重试。' : active ? '正在读取最近会话…'
    : '连接后将在这里显示会话。';
}

async function refreshChats(force = false, quiet = false) {
  if (currentState !== 'ready') return;
  if (chatRequest) {
    if (!force || chatRequest.force) return chatRequest.promise;
    await chatRequest.promise;
    if (currentState !== 'ready' || chatRequest) return;
  }
  const request = { force: !!force, promise: null };
  chatRequest = request;
  if(!quiet){
    chatProgress = { stage: 'reading', detail: '准备向 Web 客户端读取会话' };
    renderChatProgress();
  }
  request.promise = (async () => {
    const r = await window.bridge.getChats(force, quiet).catch((e) => ({ ok: false, error: e.message }));
    if (chatRequest !== request) return;
    chatRequest = null;
    if (!r.ok) {
      if ((!quiet||!chatResult?.ok)&&chatProgress?.stage !== 'failed') chatProgress = { stage: 'failed', failedStage: 'reading', detail: `读取失败：${r.error}` };
    } else {
      chatResult = r;
      $('chatSourceLabel').textContent = workspaceSourceLabel(latestStatus, r.cached);
      const previous = new Map(allChats.map(c=>[c.id,c]));
      const next = (r.chats||[]).map(c=>{
        const old=previous.get(c.id);
        if(!old)return c;
        return {...c,avatarUrl:c.avatarUrl||old.avatarUrl,
          lastMessage:c.lastMessageId && c.lastMessageId===old.lastMessageId && c.lastMessage
            ? mergeWhatsAppMessage(old.lastMessage,c.lastMessage) : c.lastMessage};
      });
      const unchanged=quiet&&allChats.length===next.length&&next.every((c,i)=>{
        const old=allChats[i];
        return c.id===old.id&&c.name===old.name&&c.unreadCount===old.unreadCount&&c.lastMessageId===old.lastMessageId&&c.lastMessageTime===old.lastMessageTime
          &&c.lastMessage?.body===old.lastMessage?.body&&c.lastMessage?.senderName===old.lastMessage?.senderName&&c.lastMessage?.type===old.lastMessage?.type;
      });
      allChats=next;
      conversationUnread.observe(waUnreadScope(),allChats);
      updateConversationNavUnread('whatsapp', waUnreadScope(), allChats);
      conversationSourceNotices.observe('whatsapp', allChats);
      renderConversationSourceNotices();
      if (currentChatId) {
        currentChat = allChats.find((chat) => chat.id === currentChatId) || currentChat;
      }
      if(!unchanged)renderChatList();
      openFirstWhatsAppChat();
      updateThreadJumps();
    }
    renderChatProgress();
    if (livePending) void refreshLiveData();
  })();
  return request.promise;
}

function mediaPlaceholder(m) {
  const t = (m.type || '').toLowerCase();
  if (t === 'image') return '[图片消息]';
  if (t === 'video') return '[视频消息]';
  if (t === 'audio' || t === 'ptt') return '[语音消息]';
  if (t === 'document') return '[文件消息]';
  if (t === 'sticker') return '[贴纸消息]';
  return '[图片/文件等媒体消息]';
}

function showThreadNotice(title, detail) {
  renderedMessagesRef = null;
  const notice = document.createElement('div');
  notice.className = 'message-placeholder';
  const heading = document.createElement('strong');
  heading.textContent = title;
  notice.append(heading, detail);
  $('messageStack').replaceChildren(notice);
  updateThreadJumps();
}

const waSelection = window.ChatsHubThreadTools?.createSelectionController?.({
  getStream: () => $('messageStack'),
  getRowMessage: (node) => currentMessages.find((m) => m.id === node.dataset?.messageId),
  getChatContext: () => currentChatId ? { provider: 'whatsapp', chatId: currentChatId, chatName: currentChatName, isGroup: !!currentChatIsGroup, readyAt: latestStatus?.readyAt } : null,
  isActiveView: () => currentPage === 'chats' && !$('waWorkspace').hidden && !!currentChatId,
  onCopy: (rows) => {
    const txt = window.ChatsHubThreadTools.formatSelectedTranscript(rows);
    void window.ChatsHubQuote?.copyQuoteText(txt, (msg, kind) => notifyApp(msg === '已复制引用内容。' ? (rows.length > 1 ? `已复制 ${rows.length} 条对话文本。` : '已复制消息内容。') : msg, kind));
  },
  onAskAi: (rows) => {
    if (!currentChat || !rows.length) return;
    waSelection?.setEnabled?.(false);
    if (typeof window.openSelectedMessagesSummary === 'function') {
      window.openSelectedMessagesSummary({ provider: 'whatsapp', readyAt: latestStatus?.readyAt, chat: currentChat, messages: rows, scopeLabel: `已带入 ${rows.length} 条 WhatsApp 消息，可直接在本会话生成并保存摘要。` });
    } else notifyApp('会话摘要功能正在初始化。');
  },
  onExport: (rows) => {
    if (!currentChat || !rows.length) return;
    openArchiveExport({ provider: 'whatsapp', chatId: currentChatId, readyAt: latestStatus?.readyAt, title: `${currentChatName}（精选 ${rows.length} 条）`, source: workspaceSourceLabel(latestStatus, currentThreadCached), messages: rows });
  },
  onJumpQuote: (q) => jumpToWaQuotedMessage(q),
});

let dateJumpPending = false;

function setWaExtraToolsEnabled(enabled) {
  if ($('btnWaDateJump')) $('btnWaDateJump').disabled = !enabled;
}

function resetThread() {
  waMessageEdge?.pause();
  if (typeof waSelection !== 'undefined') waSelection?.setEnabled?.(false);
  if (typeof window !== 'undefined') {
    window.ChatsHubThreadTools?.closeMessageContextMenu?.();
    window.ChatsHubThreadTools?.closeDatePopover?.();
  }
  dateJumpPending = false;
  focusedMessageId = null;
  threadStage = ''; threadComplete = threadContext = threadLoading = focusScrollPending = false;
  $('threadTools').hidden = $('threadCoverage').hidden = $('threadMatch').hidden = true;
  $('btnSummarizeThread').disabled = true;
  $('btnExportThread').disabled = true;
  if (typeof setWaExtraToolsEnabled === 'function') setWaExtraToolsEnabled(false);
  messageRequest += 1;
  currentMessages = [];
  currentChatIsGroup = false;
  $('page-chats').querySelector('.chat-workspace').classList.remove('is-reading');
  $('chatDetailTitle').textContent = '聊天记录';
  renderWaSubtitle(false, null, '只读浏览');
  setAvatar($('threadAvatar'), '聊');
  $('threadAvatar').classList.remove('is-group');
  $('messageSearch').value = '';
  $('messageSearch').disabled = true;
  showThreadNotice('选择一个会话', '从左侧列表打开最近的聊天记录。');
}

const scrollToNewest = () => waMessageEdge.follow();

function updateThreadJumps() {
  const list = $('messageList');
  const visible = !!list.clientHeight && !!currentChatId;
  const above = list.scrollTop;
  const below = list.scrollHeight - list.clientHeight - above;
  const threshold = 32;
  $('btnOldestMessage').hidden = !visible || above <= threshold;
  const latestLabel = threadContext ? '返回会话最新消息' : '跳到最新消息';
  const newest = $('btnNewestMessage');
  newest.hidden = !visible || (!threadContext && below <= threshold);
  if (newest.title !== latestLabel) {
    newest.title = latestLabel;
    newest.setAttribute('aria-label', latestLabel);
  }
  const oldest = $('btnOldestMessage');
  const oldestLabel = '跳到最早已读消息';
  if (oldest.title !== oldestLabel) {
    oldest.title = oldestLabel;
    oldest.setAttribute('aria-label', oldestLabel);
  }
  if (currentChat?.id === currentChatId && !threadLoading && atUnreadEdge({
    visible:currentPage === 'chats' && !$('waWorkspace').hidden && !document.hidden && !isSummaryPaneActive('whatsapp'),
    focused:document.hasFocus(), blocked:!!document.querySelector('dialog[open]'),
    historical:threadContext, filtered:false, height:list.clientHeight, below,
  })) {
    const sample = unreadSnapshot(currentChat);
    if (conversationUnread.count(waUnreadScope(), currentChat) > 0 && coversUnreadSnapshot(sample, currentMessages)
      && conversationUnread.read(waUnreadScope(), sample, currentChat)) {
      clearConversationBadge($('chatList'),currentChatId);
      if (conversationListView() === 'grouped') renderChatList();
      updateConversationNavUnread('whatsapp', waUnreadScope(), allChats);
    }
  }
}

function jumpThread(toEnd) {
  const list = $('messageList');
  list.focus({ preventScroll: true });
  if (toEnd) { scrollToNewest(); return; }
  waMessageEdge.pause();
  list.scrollTo({ top: toEnd ? list.scrollHeight : 0,
    behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
}

function readingAnchor(list, stack) {
  // Find the first visible row without measuring every message in a long thread.
  let low = 0, high = stack.children.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const row = stack.children[mid];
    if (row.offsetTop + row.offsetHeight <= list.scrollTop) low = mid + 1;
    else high = mid;
  }
  let row = stack.children[low];
  while (row && !row.dataset.messageId) row = row.nextElementSibling;
  return row ? { id: row.dataset.messageId, offset: row.offsetTop - list.scrollTop } : null;
}

function updateThreadCoverage() {
  const box = $('threadCoverage');
  box.hidden = !currentChatId;
  if (box.hidden) return;
  $('threadScope').textContent = threadContext ? `${workspaceSourceLabel(latestStatus, currentThreadCached)} · 原文上下文` : currentThreadCached ? (threadStage ? 'Web · 本机缓存' : 'Web · 含本机缓存') : latestStatus?.source === 'desktop' ? 'Desktop · 本机数据库' : 'WhatsApp Web';
  $('threadRange').textContent = currentMessages.length ? `${currentMessages.length} 条已读取 · ${recordSpan(currentMessages)}` : '尚无已读取记录';
  $('threadCoverageNote').textContent = threadStage || (waHistoryLimited ? '已达到 Web 本次读取上限，可能还有更早记录' : threadContext ? '只显示命中附近的记录' : threadComplete ? (latestStatus?.source === 'desktop' ? '已读尽当前数据库可见记录' : 'Web 本次未返回更多，完整历史未知') : '目前只显示已读取的部分');
}

function mergeWhatsAppMessage(previous, next) {
  if(!previous||next.type==='revoked')return next;
  if(previous.type==='revoked')return previous;
  return {...previous,...next,
    author:next.author||previous.author,
    senderName:waDisplayName(next.senderName)||waDisplayName(previous.senderName)||null,
    senderNumber:next.senderNumber||previous.senderNumber,
    mediaDataUrl:next.mediaDataUrl||previous.mediaDataUrl,mediaUrl:next.mediaUrl||previous.mediaUrl,
    avatarUrl:next.avatarUrl||previous.avatarUrl,
    mentions:next.mentions?.length ? next.mentions : previous.mentions ?? next.mentions};
}
function mergeThread(...sets) {
  const byId = new Map();
  const withoutId = [];
  const senders=new Map();
  for (const m of sets.flat()) {
    const name=waDisplayName(m.senderName);
    if(m.author&&name)senders.set(m.author,name);
    if (!m.id) { withoutId.push(m); continue; }
    const previous = byId.get(m.id);
    byId.set(m.id,mergeWhatsAppMessage(previous,m));
  }
  return [...byId.values(), ...withoutId].map(m=>!waDisplayName(m.senderName)&&senders.has(m.author)?{...m,senderName:senders.get(m.author)}:m)
    .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
}

async function readWhatsAppLiveWindow(read, existing, current) {
  const limit=50;
  const first=await read(limit);
  if(!first?.ok||!current())return first;
  const baseline=new Set(existing.map(m=>m.id).filter(Boolean));
  let rows=first.messages||[];
  let complete=!!first.complete;
  let contiguous=!baseline.size||!rows.length||rows.some(m=>baseline.has(m.id));
  for(let i=0;i<3&&!contiguous&&!complete;i++){
    const page=await read(100,rows.length);
    if(!current()||!page?.ok||!page.messages?.length)break;
    rows=[...page.messages,...rows];complete=!!page.complete;
    contiguous=page.messages.some(m=>baseline.has(m.id));
  }
  return {...first,messages:rows,complete,contiguous};
}

async function loadThreadImage(m, button) {
  const chatId = currentChatId, readyAt = latestStatus?.readyAt;
  button.disabled = true;
  button.textContent = '正在读取图片…';
  const r = await window.bridge.readImage({ chatId, readyAt, id: m.id }).catch(() => null);
  if (currentChatId !== chatId || readyAt !== latestStatus?.readyAt) return;
  const message = currentMessages.find((item) => item.id === m.id && item.type === 'image');
  if (!message || !r?.ok || !isPreviewImage(r.url)) {
    if (button.isConnected) {
      button.textContent = '重试读取图片';
      button.title = r?.error || '图片暂时无法读取';
      button.disabled = false;
    }
    return;
  }
  const openPreview = button.isConnected;
  // Keep only the most recently requested Web image in memory.
  for (const item of currentMessages) {
    if (item === message || !item.mediaDataUrl) continue;
    item.mediaDataUrl = null;
    if (!item.mediaUrl && item.id && latestStatus?.source !== 'desktop') {
      const otherRow = $('messageStack').querySelector(`article[data-message-id="${CSS.escape(item.id)}"] .message-media-button`);
      if (otherRow) otherRow.replaceWith(createThreadLoadImageButton(item));
    }
  }
  message.mediaDataUrl = r.url;
  if (openPreview) {
    button.replaceWith(createThreadImageButton(message, r.url));
    updateThreadJumps();
  } else {
    renderMessages({ preserve: true });
  }
  if ($('page-chats').classList.contains('active') && !$('waWorkspace').hidden && !document.querySelector('dialog[open]')) showImage(message);
}

function createThreadLoadImageButton(message) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'load-thread-image quiet';
  button.textContent = '读取图片';
  button.onclick = () => void loadThreadImage(message, button);
  return button;
}

function bindThreadImageButton(button, message) {
  button.onclick = () => showImage(message);
  const img = button.firstElementChild;
  if (!img) return;
  img.addEventListener('load', updateThreadJumps, { once: true });
  img.addEventListener('error', () => {
    const fallback = document.createElement('span');
    fallback.className = 'msg-media';
    fallback.textContent = '图片无法读取';
    button.replaceWith(fallback);
    updateThreadJumps();
  }, { once: true });
}

function createThreadImageButton(message, url) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'message-media-button';
  button.setAttribute('aria-label', '放大图片');
  const img = document.createElement('img');
  img.className = 'message-media-image';
  img.alt = '图片消息';
  img.loading = 'lazy';
  img.src = url;
  button.append(img);
  bindThreadImageButton(button, message);
  return button;
}

function messageSearchIndexText(m) {
  return [m.body, m.senderName, m.author, m.from, m.hasMedia ? mediaPlaceholder(m) : '']
    .map((value) => String(value || ''))
    .join('\n')
    .toLowerCase();
}

function searchLoadedWaMessages({ q = '', sender = '', type = '', from = 0, until = 0 } = {}) {
  const needle = String(q || '').trim().toLowerCase();
  const senderNeedle = String(sender || '').trim().toLowerCase();
  const typeFilter = String(type || '').trim();
  const hits = [];
  for (let i = currentMessages.length - 1; i >= 0; i--) {
    const m = currentMessages[i];
    if (needle && !messageSearchIndexText(m).includes(needle)) continue;
    if (senderNeedle) {
      const label = [m.fromMe ? (latestStatus?.me?.pushname || '我') : senderLabel(m, currentChatName, currentChatIsGroup), m.senderNumber, m.author, m.from]
        .filter(Boolean).join('\n').toLowerCase();
      if (!label.includes(senderNeedle)) continue;
    }
    if (typeFilter && typeFilter !== 'all') {
      if (typeFilter === 'image_video' && !['image', 'video'].includes(m.type)) continue;
      else if (typeFilter === 'link' && !/https?:\/\/\S+/i.test(String(m.body || ''))) continue;
      else if (typeFilter === 'media' && !m.hasMedia) continue;
      else if (!['image_video', 'link', 'media'].includes(typeFilter) && m.type !== typeFilter) continue;
    }
    const ts = Number.isSafeInteger(m.timestamp) ? m.timestamp : (m.time ? Math.floor(+new Date(m.time) / 1000) : 0);
    if (from && ts && ts < from) continue;
    if (until && ts && ts > until) continue;
    hits.push({ chat: currentChat, message: m });
    if (hits.length >= 100) break;
  }
  return hits;
}

function jumpToLoadedWaMessage(id, { smooth = false } = {}) {
  if (!id) return false;
  focusedMessageId = id;
  focusScrollPending = false;
  const stack = $('messageStack');
  let targetRow = null;
  for (const node of [...(stack?.children || [])]) {
    if (node.classList?.contains('message-search-hit')) node.classList.remove('message-search-hit');
    if (node.dataset?.messageId === id) targetRow = node;
  }
  if (!targetRow) return false;
  targetRow.classList?.add('message-search-hit');
  (typeof window !== 'undefined' ? window : globalThis)?.ChatsHubThreadTools?.highlightLocatedRow?.(stack, targetRow);
  focusedMessageId = null;
  waMessageEdge?.pause?.();
  targetRow.scrollIntoView?.({ block: 'center', behavior: smooth ? 'smooth' : 'instant' });
  targetRow.tabIndex = -1;
  targetRow.focus?.({ preventScroll: true });
  updateThreadJumps();
  return true;
}

function findLoadedWaQuoteTargetId(quote) {
  if (!quote) return null;
  if (quote.targetId && currentMessages.some((m) => m.id === quote.targetId)) return quote.targetId;
  if (quote.stanzaId) {
    const match = currentMessages.find((m) => m.id === quote.stanzaId
      || String(m.id || '').endsWith(`_${quote.stanzaId}`)
      || String(m.id || '').includes(`_${quote.stanzaId}_`));
    if (match?.id) {
      quote.targetId = match.id;
      return match.id;
    }
  }
  return quote.targetId || null;
}

function jumpToWaQuotedMessage(quote) {
  const matchedId = findLoadedWaQuoteTargetId(quote);
  if (matchedId && jumpToLoadedWaMessage(matchedId, { smooth: true })) return;
  const lookupId = quote?.targetId || (quote?.stanzaId ? `stanza:${quote.stanzaId}` : null);
  if (lookupId && currentChat) {
    openChat(currentChat, lookupId);
    return;
  }
  notifyApp('未在当前本地记录或缓存中找到被引用的原消息，可能已被删除或尚未同步。');
}

async function previewWaQuotedMessage(quote) {
  if (!quote) return;
  if (quote.type === 'video') {
    jumpToWaQuotedMessage(quote);
    return;
  }
  const chatId = currentChatId, readyAt = latestStatus?.readyAt;
  let url = isPreviewImage(quote.mediaUrl) ? quote.mediaUrl : null;
  const targetId = findLoadedWaQuoteTargetId(quote);
  if (!url && targetId && latestStatus?.source !== 'desktop' && window.bridge?.readImage) {
    const r = await window.bridge.readImage({ chatId, readyAt, id: targetId }).catch(() => null);
    if (currentChatId !== chatId || readyAt !== latestStatus?.readyAt) return;
    if (r?.ok && isPreviewImage(r.url)) { url = r.url; quote.mediaUrl = url; }
  }
  if (!url) {
    notifyApp('该引用图片暂未缓存，正在定位原始消息。');
    jumpToWaQuotedMessage(quote);
    return;
  }
  const previewItem = {
    id: targetId || `quote:${Date.now()}`,
    type: 'image',
    senderName: quote.sender || '引用',
    time: quote.targetTimestamp ? new Date(quote.targetTimestamp * 1000).toISOString() : '',
    mediaDataUrl: url,
  };
  showImage(previewItem, {
    items: [previewItem],
    provider: 'whatsapp',
    name: currentChatName,
    ...(targetId && latestStatus?.source !== 'desktop' && window.bridge?.readImage ? {
      loadOriginal: async () => {
        const res = await window.bridge.readImage({ chatId, readyAt, id: targetId }).catch(() => null);
        return res?.ok && isPreviewImage(res.url) ? { ok: true, quality: 'high', url: res.url } : null;
      },
    } : {}),
  });
}

function renderMessages({ preserve = false, anchor = null } = {}) {
  const list = $('messageList'), stack = $('messageStack');
  const workspaceVisible = !$('waWorkspace').hidden && currentPage === 'chats';
  const lastScroll = list.scrollTop;
  const follow = list.scrollHeight - list.clientHeight - lastScroll < 80;
  $('btnExportThread').disabled = !currentMessages.length;
  $('btnSummarizeThread').disabled = !currentChatId || !window.bridge.prepareSummary || currentState !== 'ready';
  if (typeof setWaExtraToolsEnabled === 'function') setWaExtraToolsEnabled(!!currentChatId && currentState === 'ready');
  updateThreadCoverage();
  if (!currentMessages.length) {
    $('threadMatch').hidden = true;
    $('threadMatch').textContent = '';
    showThreadNotice('暂无消息', '这段会话没有返回最近消息。');
    return;
  }
  const buildMessageRow = (m, previousDay) => {
    const searchText = messageSearchIndexText(m);
    const date = m.time ? new Date(m.time) : null;
    const timestamp = Number.isSafeInteger(m.timestamp) && m.timestamp > 0 ? m.timestamp : (date && Number.isFinite(+date) ? Math.floor(+date / 1000) : 0);
    const day = threadDayLabel(date);
    let daySeparator = null;
    if (day && day !== previousDay) {
      daySeparator = document.createElement('div');
      daySeparator.className = 'message-day';
      daySeparator.textContent = day;
      previousDay = day;
    }
    const div = document.createElement('article');
    div.className = m.fromMe ? 'msg me' : 'msg';
    div.hidden = false;
    div.__searchText = searchText;
    if (timestamp > 0) div.dataset.timestamp = String(timestamp);
    if (m.id) div.dataset.messageId = m.id;
    const activeRoster = currentChatIsGroup ? waGroupRosterCache.get(waRosterKey(currentChatId))?.names : null;
    const rosterSender = !m.fromMe && !waDisplayName(m.senderName) ? lookupWaRosterName(activeRoster, m.author) : '';
    const sender = m.fromMe ? latestStatus?.me?.pushname || '我'
      : senderLabel(rosterSender ? { ...m, senderName: rosterSender } : m, currentChatName, currentChatIsGroup);
    let displayMentions = m.mentions || [];
    if (activeRoster?.size && m.body && m.body.includes('@')) {
      const enriched = new Map();
      for (const item of displayMentions) {
        const mid = String(item?.id || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/@c\.us$|@s\.whatsapp\.net$|@lid$/i, '');
        if (mid && item?.name && !enriched.has(mid)) enriched.set(mid, item.name);
      }
      for (const match of String(m.body).matchAll(/@[\u200e\u200f\u202a-\u202e\u2066-\u2069]*(\d{5,})/g)) {
        if (enriched.has(match[1])) continue;
        const memberName = lookupWaRosterName(activeRoster, match[1]);
        if (memberName) enriched.set(match[1], memberName);
      }
      if (enriched.size) displayMentions = [...enriched.entries()].map(([id, name]) => ({ id, name }));
    }
    const when = threadClockLabel(date);
    const number = !m.fromMe && m.senderNumber && m.senderNumber!==sender ? `<span class="sender-number">${escapeHtml(m.senderNumber)}</span>` : '';
    const imageUrl = m.mediaDataUrl || m.mediaUrl;
    const media = isPreviewImage(imageUrl) && m.type === 'image'
      ? `<button type="button" class="message-media-button" aria-label="放大图片"><img class="message-media-image" src="${escapeHtml(imageUrl)}" alt="图片消息" loading="lazy"></button>`
      : (m.hasMedia ? (m.type === 'image' && m.id && latestStatus?.source !== 'desktop' ? '<button type="button" class="load-thread-image quiet">读取图片</button>' : `<span class="msg-media">${mediaPlaceholder(m)}</span>`) : '');
    const bareMedia = isPreviewImage(imageUrl) && m.type === 'image' && !m.body;
    div.innerHTML = `<div class="message-content"><div class="message-header"><span>${escapeHtml(sender)}</span>${number}${when ? `<time class="message-meta-time" datetime="${escapeHtml(date.toISOString())}">${escapeHtml(when)}</time>` : ''}</div><div class="message-bubble${bareMedia ? ' is-bare-media' : ''}">${media}${m.body || !m.hasMedia ? `<div class="body">${formatMessageText(m.body || (m.hasMedia ? '' : '[无文本内容]'), displayMentions)}</div>` : ''}</div></div>`;
    if (m.quote && window.ChatsHubQuote?.renderQuoteBlock) {
      const contentEl = div.querySelector('.message-content');
      const quoteEl = window.ChatsHubQuote.renderQuoteBlock(m.quote, {
        baseClass: 'wa-quote',
        onJump: (q) => jumpToWaQuotedMessage(q),
        onPreview: (q) => void previewWaQuotedMessage(q),
        onCopy: (txt) => void window.ChatsHubQuote?.copyQuoteText(txt, notifyApp),
      });
      contentEl?.append?.(quoteEl);
    }
    const fetchImage = div.querySelector('.load-thread-image');
    if (fetchImage) fetchImage.onclick = () => void loadThreadImage(m, fetchImage);
    const image = div.querySelector('.message-media-button');
    if (image) bindThreadImageButton(image, m);
    if (focusedMessageId && m.id === focusedMessageId) div.classList.add('message-search-hit');
    const avatar = createMessageAvatar(sender, m.fromMe ? latestStatus?.me?.avatarUrl || m.avatarUrl : m.avatarUrl);
    div.prepend(avatar);
    return { day: previousDay, daySeparator, div };
  };
  const canAppendTail = preserve && !anchor && renderedMessagesRef
    && currentMessages.length > renderedMessagesRef.length
    && renderedMessagesRef.every((row, idx) => row === currentMessages[idx])
    && stack.children.length > 0 && !stack.querySelector('.message-placeholder');
  if (canAppendTail) {
    const fragment = document.createDocumentFragment();
    let previousDay = '';
    for (let i = stack.children.length - 1; i >= 0; i--) {
      if (stack.children[i].className === 'message-day') { previousDay = stack.children[i].textContent; break; }
    }
    for (let i = renderedMessagesRef.length; i < currentMessages.length; i++) {
      const built = buildMessageRow(currentMessages[i], previousDay);
      previousDay = built.day;
      if (built.daySeparator) fragment.appendChild(built.daySeparator);
      fragment.appendChild(built.div);
    }
    stack.appendChild(fragment);
    renderedMessagesRef = currentMessages;
    $('threadMatch').hidden = true;
    $('threadMatch').textContent = '';
    if (workspaceVisible) {
      if (follow) scrollToNewest();
      else { waMessageEdge.pause(); list.scrollTop = lastScroll; }
      updateThreadJumps();
    }
    return;
  }
  const fragment = document.createDocumentFragment();
  let previousDay, restoredRow;
  for (const m of currentMessages) {
    const built = buildMessageRow(m, previousDay);
    previousDay = built.day;
    if (built.daySeparator) fragment.appendChild(built.daySeparator);
    if (anchor?.id === m.id) restoredRow = built.div;
    fragment.appendChild(built.div);
  }
  $('threadMatch').hidden = true;
  $('threadMatch').textContent = '';
  stack.replaceChildren(fragment);
  renderedMessagesRef = currentMessages;
  if (typeof waSelection !== 'undefined') waSelection?.sync?.();
  if (!workspaceVisible) return;
  const hit = list.querySelector('.message-search-hit');
  if (hit && focusScrollPending) {
    waMessageEdge.pause();
    const isDateJump = typeof dateJumpPending !== 'undefined' && dateJumpPending;
    if (typeof dateJumpPending !== 'undefined') dateJumpPending = false;
    (typeof window !== 'undefined' ? window : globalThis)?.ChatsHubThreadTools?.highlightLocatedRow?.(stack, hit, { dateJump: isDateJump });
    hit.scrollIntoView({ block: 'center' });
    hit.tabIndex = -1;
    hit.focus({ preventScroll: true });
    focusScrollPending = false;
    focusedMessageId = null;
  }
  else if (restoredRow) { waMessageEdge.pause(); list.scrollTop = restoredRow.offsetTop - anchor.offset; }
  else if (preserve && !follow) { waMessageEdge.pause(); list.scrollTop = lastScroll; }
  else if (threadContext) { waMessageEdge.pause(); list.scrollTop = 0; }
  else scrollToNewest();
  updateThreadJumps();
}

async function loadMessages(chat, live = false, refId = null) {
  if (live && (threadLoading || threadContext)) return;
  const request = ++messageRequest;
  const current = () => request === messageRequest && currentState === 'ready';
  threadLoading = true;
  if (!live) {
    waMessageEdge.pause();
    currentMessages = [];
    threadComplete = false;
    waHistoryOffset = 0; waHistoryFailed = false; waHistoryLimited = false;
    threadContext = !!focusedMessageId;
    currentThreadCached = threadContext && latestStatus?.source !== 'desktop';
    if (typeof waSelection !== 'undefined') waSelection?.setEnabled?.(false);
    $('btnExportThread').disabled = true;
    if (typeof setWaExtraToolsEnabled === 'function') setWaExtraToolsEnabled(false);
    $('btnSummarizeThread').disabled = !window.bridge.prepareSummary || currentState !== 'ready';
    $('threadTools').hidden = false;
    $('threadMatch').hidden = true;
    currentChatIsGroup = !!chat.isGroup;
    $('chatDetailTitle').textContent = currentChatName;
    if (threadContext) {
      if (typeof renderWaSubtitle === 'function') renderWaSubtitle(!!chat.isGroup, null);
      else $('threadSubtitle').textContent = chat.isGroup ? '群聊 · 只读记录' : '单聊 · 只读记录';
    } else if (typeof hydrateWaGroupMeta === 'function') {
      void hydrateWaGroupMeta(chat);
    } else {
      $('threadSubtitle').textContent = chat.isGroup ? '群聊 · 只读记录' : '单聊 · 只读记录';
    }
    setAvatar($('threadAvatar'), currentChatName, chat.avatarUrl, chat.isGroup, chat.id);
    $('threadAvatar').classList.toggle('is-group', !!chat.isGroup);
    $('messageSearch').value = '';
    $('messageSearch').disabled = true;
    threadStage = threadContext ? '正在定位原文…' : '正在读取最近消息…';
    updateThreadCoverage();
    showThreadNotice(threadContext ? '正在定位原文' : '正在读取消息', '正在读取文本记录，不等待图片下载。');
  }
  try {
    if (threadContext) {
      const r = await window.bridge.messageContext({ chatId: chat.id, id: focusedMessageId, refId, readyAt: latestStatus?.readyAt }).catch(() => null);
      if (!current()) return;
      if (!r?.ok) {
        threadStage = '原文不可用'; updateThreadCoverage();
        showThreadNotice('无法定位原文', r?.error || '请返回搜索结果重试，或回到最新消息。');
        return;
      }
      currentThreadCached = r.cached;
      currentMessages = r.messages;
      if (r.targetId) focusedMessageId = r.targetId;
      if (r.evidence) {
        if (typeof renderWaSubtitle === 'function') renderWaSubtitle(false, null, '摘要原文 · 本次读取的文本');
        else $('threadSubtitle').textContent = '摘要原文 · 本次读取的文本';
      }
      threadStage = '';
      $('messageSearch').disabled = false;
      renderMessages();
      return;
    }
    if (latestStatus?.cache?.available && !live) {
      const cached = await window.bridge.cachedThread(chat.id).catch(() => []);
      if (!current()) return;
      if (cached.length) {
        currentMessages = cached;
        currentThreadCached = true;
        $('messageSearch').disabled = false;
        threadStage = '先显示本机缓存，正在检查 Web 新消息…';
        renderMessages();
      }
    }
    const read=(limit,offset)=>window.bridge.getMessages(chat.id,limit,offset,live).catch(()=>null);
    const r = live ? await readWhatsAppLiveWindow(read,currentMessages,current) : await read(200);
    if (!current()) return;
    if (!r?.ok) {
      threadStage = currentMessages.length ? '更新失败，保留已读记录' : '读取失败';
      updateThreadCoverage();
      if (!currentMessages.length) {
        showThreadNotice('读取消息失败', r?.error && !['source_changed','whatsapp_not_ready'].includes(r.error) ? r.error : '请重试读取；如果仍失败，请到「设置 → 数据源」检查连接。');
      }
      return;
    }
    threadStage = '';
    // Use cached rows older than the live boundary; the live page wins on overlaps.
    const next = r.messages || [];
    if(live) {
      const previous=currentMessages;
      const ids=new Set(previous.map(m=>m.id).filter(Boolean));
      const latest=previous.at(-1)?.timestamp||0;
      if(r.contiguous===false) { waHistoryOffset=next.length; threadComplete=!!r.complete; }
      else {
        waHistoryOffset+=new Set(next.filter(m=>m.id&&!ids.has(m.id)&&(m.timestamp||0)>=latest).map(m=>m.id)).size;
        if(!previous.length) threadComplete=!!r.complete;
      }
      currentMessages=mergeThread(r.contiguous===false?[]:previous,next);
      $('messageSearch').disabled=!currentMessages.length;
      const changed=previous.length!==currentMessages.length||currentMessages.some((m,i)=>{
        const p=previous[i];
        return m.id!==p.id||m.body!==p.body||m.type!==p.type||m.senderName!==p.senderName||m.senderNumber!==p.senderNumber||m.mediaUrl!==p.mediaUrl||m.mediaDataUrl!==p.mediaDataUrl;
      });
      if(changed)renderMessages({preserve:true});else updateThreadCoverage();
      return;
    }
    waHistoryOffset = next.length;
    const oldest = next[0]?.timestamp;
    const older = oldest ? currentMessages.filter((m) => (currentThreadCached || !r.complete) && m.timestamp < oldest)
      : currentThreadCached ? currentMessages : [];
    const images = new Map(currentMessages.filter((m) => m.mediaDataUrl).map((m) => [m.id, m.mediaDataUrl]));
    currentMessages = mergeThread(older, next.map((m) => images.has(m.id) && m.type === 'image' ? { ...m, mediaDataUrl: images.get(m.id) } : m));
    currentThreadCached = currentThreadCached && older.length > 0;
    threadComplete = threadComplete || !!r.complete;
    $('messageSearch').disabled = !currentMessages.length;
    renderMessages({ preserve: live });
  } finally {
    if (request === messageRequest) { threadLoading = false; updateThreadJumps(); if (livePending) void refreshLiveData(); }
  }
}

async function refreshLiveData(event) {
  if (event) {
    livePending ||= { ids:new Set(), deltas:[], allThreads:false };
    livePending.deltas.push(...(event.deltas||[]));
    if(livePending.deltas.length>600){livePending.deltas=livePending.deltas.slice(-600);livePending.allThreads=true;}
    if(!event.indexOnly){
      if(event.chatIds?.length)event.chatIds.forEach(id=>livePending.ids.add(id));
      else livePending.allThreads=true;
    }
  }
  if(liveRefreshing||currentState!=='ready'||chatRequest||threadLoading||!livePending)return;
  liveRefreshing=true;
  try {
    while(livePending&&currentState==='ready'&&!threadLoading){
      const batch=livePending;livePending=null;
      const revision=latestStatus?.readyAt, activeId=currentChatId, previousChat=currentChat;
      const deltas=!threadContext ? batch.deltas.filter(d=>d.chatId===activeId&&d.item?.id) : [];
      // Render incoming messages immediately. Reading the index is a separate
      // operation and must not delay messages in an already open conversation.
      let applied=false;
      if(activeId&&currentMessages.length&&deltas.length){
        const messages=new Map(currentMessages.map(m=>[m.id,m]));
        const newest=currentMessages.at(-1)?.timestamp||0;
        for(const {item,removedId} of deltas){
          const previous=messages.get(item.id);
          const replaced=!!removedId&&messages.has(removedId);
          if(removedId&&removedId!==item.id)messages.delete(removedId);
          if(!previous&&!replaced&&(item.timestamp||0)>=newest)waHistoryOffset++;
          messages.set(item.id,mergeWhatsAppMessage(previous,item));
        }
        currentMessages=mergeThread([...messages.values()]);
        applied=true;renderMessages({preserve:true});
      }
      await refreshChats(false,true);
      if(!currentChat||revision!==latestStatus?.readyAt||activeId!==currentChatId||threadContext)continue;
      if(applied){
        updateThreadJumps();
      }
      const desktopThreadChanged = latestStatus?.source === 'desktop' && previousChat
        && (currentChat.lastMessageId !== previousChat.lastMessageId || currentChat.lastMessageTime !== previousChat.lastMessageTime);
      if(!batch.allThreads&&!desktopThreadChanged&&(!batch.ids.has(activeId)||applied))continue;
      if(threadLoading){
        livePending ||= {ids:new Set(),deltas:[],allThreads:false};
        for(const id of batch.ids)livePending.ids.add(id);
        livePending.allThreads||=batch.allThreads;
        break;
      }
      await loadMessages(currentChat,true);
    }
  } finally {liveRefreshing=false;}
}

function pollWhatsAppWorkspace() {
  if(currentState!=='ready'||currentPage!=='chats'||$('waWorkspace').hidden||document.hidden||liveRefreshing)return;
  void refreshLiveData({});
}

// ---- API 页 -----------------------------------------------------------------
let apiSourceRequest = 0;
async function refreshApiSources(quiet = false) {
  const run = ++apiSourceRequest, list = $('apiSourceList'), note = $('apiSourceNote');
  note.textContent = '正在验证本机 API…';
  list.replaceChildren();
  try {
    const r = await window.bridge.apiSources(quiet);
    if (run !== apiSourceRequest) return;
    const verified = r.ok ? r.sources : [];
    const access = new Map((r.access || []).map((source) => [source.provider, source]));
    for (const source of verified) if (!access.has(source.provider)) access.set(source.provider, { ...source, shared: true });
    let readable = 0;
    for (const source of access.values()) {
      const exposed = verified.find((entry) => entry.provider === source.provider && (!source.mode || entry.mode === source.mode));
      const shared = source.shared === true, ready = shared && exposed?.ready;
      if (ready) readable++;
      const row = document.createElement('li'), header = document.createElement('div');
      const name = document.createElement('strong'), badge = document.createElement('span'), state = document.createElement('p');
      const label = source.provider === 'wechat' ? '微信' : source.provider === 'whatsapp' ? 'WhatsApp' : source.provider;
      const mode = {local:'本机',web:'Web',desktop:'Desktop'}[source.mode || exposed?.mode];
      name.textContent = mode ? `${label} · ${mode}` : label;
      header.className = 'api-source-heading';
      badge.className = 'access-tag';
      renderAccessTag(badge, shared);
      header.append(name, badge);
      state.className = 'hint';
      const capabilities = [['conversations','会话'],['messages','消息'],['pagedSearch','历史搜索'],['groupMembers','群成员'],['messageContext','消息上下文']]
        .filter(([key]) => exposed?.capabilities?.[key]).map(([, feature]) => feature);
      state.textContent = ready ? `可读取${capabilities.length ? `：${capabilities.join('、')}` : ''}`
        : source.connected === false ? '未连接 · API 不可读取' : shared ? '暂不可读取' : '已连接 · API 不可读取';
      row.append(header, state);
      if (shared && exposed?.id) {
        const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'quiet'; copy.textContent = '复制来源 ID';
        copy.onclick = async () => {
          if (run !== apiSourceRequest) return;
          try { await window.bridge.copyText(exposed.id); if (run === apiSourceRequest) notifyApp(`已复制 ${label} 来源 ID`); }
          catch { if (run === apiSourceRequest) notifyApp('复制来源 ID 失败，请重试', 'error'); }
        };
        row.append(copy);
      }
      list.append(row);
    }
    note.textContent = r.ok ? `${readable} 个来源可通过 API 读取` : 'API 验证失败，仅显示本机权限设置';
    if (typeof apiSourceReadableCount !== 'undefined') apiSourceReadableCount = readable;
    const wechatEntry = [...access.values()].find((s) => s.provider === 'wechat');
    const wechatVerified = verified.find((s) => s.provider === 'wechat' && s.ready);
    const waEntry = [...access.values()].find((s) => s.provider === 'whatsapp');
    const waVerified = verified.find((s) => s.provider === 'whatsapp' && s.ready);
    if ($('readerSourceWechat')?.dataset) $('readerSourceWechat').dataset.shared = String(Boolean(wechatEntry?.shared && wechatVerified));
    if ($('readerSourceWhatsapp')?.dataset) $('readerSourceWhatsapp').dataset.shared = String(Boolean(waEntry?.shared && waVerified));
    const manageBtn = $('btnApiManageAccess');
    if (manageBtn) {
      manageBtn.classList?.toggle?.('needs-setup', readable === 0);
      manageBtn.textContent = readable === 0 ? '前往开启来源权限 →' : '管理来源权限';
    }
    const readableNames = [];
    if (wechatEntry?.shared && wechatVerified) readableNames.push('微信');
    if (waEntry?.shared && waVerified) readableNames.push('WhatsApp');
    const step1Desc = $('guideStep1Desc');
    if (step1Desc) {
      step1Desc.textContent = readable > 0
        ? `已开放 ${readable} 个可读来源（${readableNames.join('、') || '已就绪'}），Agent 可只读查询授权数据。`
        : '尚未开启可读来源：请先连接微信或 WhatsApp，并在「数据源 API 权限」开放读取权限。';
    }
    if ($('guideStep1Actions')) $('guideStep1Actions').hidden = readable > 0;
    if (typeof renderAgentGuide === 'function') renderAgentGuide();
  } catch { if (run === apiSourceRequest) note.textContent = '暂时无法读取 API 状态，请重试。'; }
}

function renderAgentGuide() {
  const guide = AGENT_GUIDES[selectedAgent];
  $('guideTitle').textContent = `为 ${guide.name} 安装 Reader Skill`;
  $('guideDescription').textContent = `首次接入或更新 Skill，把下方安装指令发给本机的 ${guide.name}。`;
  const connection=readerConnection(readerSkill);
  const ready=!!connection&&!!latestStatus?.health?.ok;
  // The diagram always describes the default local path; remote setup does not change it.
  $('readerRoute').dataset.state=latestStatus?.health?.ok?'local':'idle';
  const routeStatus=latestStatus?.health?.ok?'本机 API 可用':latestStatus?'本机 API 未就绪':'正在检查本机 API';
  if($('readerRouteStatus').textContent!==routeStatus)$('readerRouteStatus').textContent=routeStatus;
  $('agentGuideText').textContent = readerSkill ? (ready?agentPrompt(readerSkill,guide,connection):'本机入口未就绪，请先启动服务。') : '正在读取随应用附带的 Skill…';
  if ($('mcpGuideText')) {
    $('mcpGuideText').textContent = connection ? JSON.stringify({
      mcpServers: {
        chatshub: {
          type: 'http',
          url: `${connection.base}/api/v2/mcp`,
          headers: { Authorization: 'Bearer ${CHATSHUB_API_TOKEN}' },
        },
      },
    }, null, 2) : '本机 API 未就绪，请先启动服务。';
  }
  if ($('btnCopyMcpConfig')) $('btnCopyMcpConfig').disabled = !ready;
  for(const id of ['btnCopyAgentGuide','btnCopyReaderConnection','btnCopyAgentTest'])$(id).disabled=!ready;
  $('readerVpnTarget').textContent=readerVpn?.target||'http://127.0.0.1:16132';
  $('readerVpnStatus').textContent=readerVpnReading?'正在检查代理配置…':readerVpn?.error||(readerVpn?.active?'本机转发目标已就绪。请从 Agent 所在设备验证连接。':'尚未启用代理入口。');
  $('readerVpnActions').hidden=!readerVpn?.active;
  $('btnDisableReaderVpn').hidden=!readerVpn?.active&&!readerVpn?.origin;
  for(const id of ['btnCopyVpnGuide','btnCopyVpnConnection','btnCopyVpnTest'])$(id).disabled=readerVpnPending||!readerConnection(readerSkill,'vpn');
  document.querySelectorAll('.agent-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.agent === selectedAgent);
    tab.setAttribute('aria-pressed', tab.dataset.agent === selectedAgent ? 'true' : 'false');
  });
  document.querySelectorAll('.reader-agent-brands li[data-brand]').forEach((item) => {
    item.classList?.toggle?.('is-selected', item.dataset?.brand === selectedAgent);
  });
  const sourceCount = typeof apiSourceReadableCount !== 'undefined' ? apiSourceReadableCount : null;
  const sourceReady = sourceCount === null ? Boolean(latestStatus?.health?.ok) : sourceCount > 0;
  const step1 = $('guideStep1'), step2 = $('guideStep2'), step3 = $('guideStep3');
  if (step1) {
    step1.classList?.toggle?.('is-done', sourceCount !== null && sourceCount > 0);
    step1.classList?.toggle?.('is-current', sourceCount === 0);
  }
  if ($('guideStep1Num')) $('guideStep1Num').textContent = sourceCount !== null && sourceCount > 0 ? '✓' : '1';
  if ($('guideStep1Badge')) $('guideStep1Badge').textContent = sourceCount === null ? '检查中' : sourceCount > 0 ? `已就绪 · ${sourceCount} 个来源` : '需先开启权限';
  if (step2) {
    step2.classList?.toggle?.('is-done', sourceCount !== null && sourceCount > 0);
    step2.classList?.toggle?.('is-current', false);
  }
  if ($('guideStep2Num')) $('guideStep2Num').textContent = sourceCount !== null && sourceCount > 0 ? '✓' : '2';
  if ($('guideStep2Badge')) $('guideStep2Badge').textContent = `已选 ${guide.name}`;
  if (step3) {
    step3.classList?.toggle?.('is-done', false);
    step3.classList?.toggle?.('is-current', ready && sourceReady);
  }
  if ($('guideStep3Badge')) {
    $('guideStep3Badge').textContent = !latestStatus?.health?.ok
      ? '服务未就绪'
      : sourceCount === 0
        ? '建议先完成第 1 步'
        : ready ? '可立即复制安装' : '加载 Skill 中';
  }
}

async function initReaderSkill() {
  const request = ++readerSkillRequest;
  $('btnCopyAgentGuide').disabled = $('btnCopyReaderSkill').disabled = true;
  $('readerSkillVersion').textContent = '读取版本中…';
  $('readerSkillText').textContent = '正在读取随应用附带的 SKILL.md…';
  renderAgentGuide();
  try {
    const result = await window.bridge.getReaderSkill();
    if (request !== readerSkillRequest) return;
    if (!result?.ok || (window.chatshubApiBaseUrl && result.baseUrl !== window.chatshubApiBaseUrl)) throw new Error();
    readerSkill = result;
    $('readerSkillVersion').textContent = `v${readerSkill.manifest.version}`;
    $('readerSkillText').textContent = readerSkill.markdown;
    $('btnCopyReaderSkill').disabled = false;
    renderAgentGuide();
  } catch {
    if (request !== readerSkillRequest) return;
    $('readerSkillVersion').textContent = '不可用';
    $('readerSkillText').textContent = '未能读取 SKILL.md，请检查安装后重新进入 API 页。';
    $('agentGuideText').textContent = '未能生成安装提示词，请重新进入 API 页。';
  }
}

async function copyAgentText(text, success, statusId='agentCopyStatus') {
  const status = $(statusId);
  try {
    await window.bridge.copyText(text);
    status.textContent = success;
  } catch {
    status.textContent = statusId === 'agentCopyStatus' ? '复制失败，可在预览里选择文本手动复制。' : '复制失败，请重试。';
  }
}

// ---- 日志 -------------------------------------------------------------------
function updateLogScrollUI() {
  $('btnScrollBottom').classList.toggle('hidden', logAutoScroll);
  const statusEl = $('logStatus');
  if (statusEl) {
    statusEl.textContent = `${$('logShowDetails').checked ? '含诊断细节' : '关键事件'} · ${logAutoScroll ? '跟随最新' : '已暂停跟随'}`;
    if (statusEl.dataset) statusEl.dataset.live = String(logAutoScroll);
  }
}

function updateLogText() {
  if (currentPage !== 'logs') return;
  const scroll = logView.scrollTop;
  const baseLines = $('logShowDetails').checked ? detailedLogLines : logLines;
  const parseEntry = (raw) => {
    let rest = String(raw || '');
    let time = '';
    const timeMatch = rest.match(/^\[(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}|\d{2}:\d{2}:\d{2})\]\s*/);
    if (timeMatch) {
      time = timeMatch[1].slice(-8);
      rest = rest.slice(timeMatch[0].length);
    }
    let isDetail = false;
    if (rest.startsWith('[诊断] ')) {
      isDetail = true;
      rest = rest.slice(5);
    }
    let mod = 'app';
    let modLabel = 'app';
    const modMatch = rest.match(/^\[([a-z-]+)\]\s*/i);
    if (modMatch) {
      modLabel = modMatch[1].toLowerCase();
      mod = modLabel === 'desktop' ? 'wa' : modLabel;
      rest = rest.slice(modMatch[0].length);
    }
    const isError = /失败|报错|异常|错误|不可读|不匹配|error|failed|aborted|permission_denied|not_readable|mismatch/i.test(rest);
    const isWarn = !isError && /重试|回退|暂停|跳过|缺少|警告|不可用|未通过|timeout|warn|retry|fallback/i.test(rest);
    const level = isError ? 'error' : isWarn ? 'warn' : 'info';
    return { raw, time, isDetail, mod, modLabel, body: rest, level };
  };
  const parsed = baseLines.map(parseEntry);
  const keyword = ($('logSearchInput')?.value || '').trim().toLowerCase();
  const modFilter = $('logModuleFilter')?.value || '';
  const levelFilter = $('logLevelFilter')?.value || '';
  const filteredEntries = parsed.filter((entry) => {
    if (modFilter && entry.mod !== modFilter) return false;
    if (levelFilter === 'error' && entry.level !== 'error') return false;
    if (levelFilter === 'issues' && entry.level === 'info') return false;
    if (keyword && !entry.raw.toLowerCase().includes(keyword)) return false;
    return true;
  });
  const lines = filteredEntries.map((entry) => entry.raw);
  logView.textContent = lines.join('\n') || '暂无日志';
  logView.scrollTop = logAutoScroll ? logView.scrollHeight : scroll;

  const issueCount = parsed.filter((entry) => entry.level !== 'info').length;
  const countEl = $('logCountMeta');
  if (countEl) {
    countEl.textContent = lines.length === parsed.length
      ? `共 ${parsed.length} 条 · ${issueCount} 条异常`
      : `筛选 ${lines.length} / ${parsed.length} 条 · ${issueCount} 条异常`;
  }
  const envEl = $('logEnvMeta');
  if (envEl) {
    const st = typeof latestStatus !== 'undefined' ? latestStatus : null;
    const plat = typeof window !== 'undefined' ? (window.bridge?.platform === 'win32' ? 'Windows' : window.bridge?.platform === 'darwin' ? 'macOS' : window.bridge?.platform || '') : '';
    const ver = st?.version ? `v${st.version}` : '运行中';
    envEl.textContent = [ver, plat, st?.listenHost ? `${st.listenHost}:${st.listenPort || 6132}` : ''].filter(Boolean).join(' · ');
  }
  const connEl = $('logConnMeta');
  if (connEl) {
    const st = typeof latestStatus !== 'undefined' ? latestStatus : null;
    const wx = typeof wxNavigationStatus !== 'undefined' ? wxNavigationStatus : null;
    const waText = st?.source === 'desktop'
      ? `WhatsApp 桌面库${st?.state === 'ready' ? '已连接' : '未就绪'}`
      : `WhatsApp Web ${st?.state === 'ready' ? '已连接' : st?.state || '待连接'}`;
    const wxText = wx?.connected ? '微信已连接' : '微信未连接';
    connEl.textContent = `${waText} · ${wxText}`;
  }
  const pathEl = $('logPathMeta');
  if (pathEl && typeof logFilePath !== 'undefined' && logFilePath) {
    pathEl.textContent = logFilePath;
    pathEl.title = logFilePath;
  }

  const structured = $('logStructuredList');
  const emptyEl = $('logEmptyState');
  if (structured && typeof structured.replaceChildren === 'function') {
    const prevScroll = structured.scrollTop;
    const rows = filteredEntries.map((entry) => {
      const row = document.createElement('div');
      row.className = `log-row${entry.level === 'error' ? ' is-error' : entry.level === 'warn' ? ' is-warn' : ''}${entry.isDetail ? ' is-detail' : ''}`;
      const timeSpan = document.createElement('span');
      timeSpan.className = 'log-time';
      timeSpan.textContent = entry.time || '--:--:--';
      const modSpan = document.createElement('span');
      modSpan.className = 'log-mod';
      if (modSpan.dataset) modSpan.dataset.mod = entry.isDetail ? 'detail' : entry.mod;
      modSpan.textContent = entry.isDetail ? `诊断:${entry.modLabel}` : entry.modLabel;
      const msgSpan = document.createElement('span');
      msgSpan.className = 'log-msg';
      msgSpan.textContent = entry.body;
      row.append?.(timeSpan, modSpan, msgSpan);
      return row;
    });
    structured.replaceChildren(...rows);
    structured.hidden = rows.length === 0;
    logView.hidden = true;
    if (emptyEl) {
      emptyEl.hidden = rows.length > 0;
      const titleEl = $('logEmptyTitle');
      const hintEl = $('logEmptyHint');
      if (titleEl && hintEl) {
        const hasFilter = Boolean(keyword || modFilter || levelFilter);
        titleEl.textContent = hasFilter ? '当前筛选条件下无匹配日志' : '暂无运行日志';
        hintEl.textContent = hasFilter ? '可清除搜索关键词或切回「全部模块 / 全部级别」查看完整记录。' : '当服务启动、连接数据源或产生事件时，记录会实时出现在这里。';
      }
    }
    if (rows.length > 0) {
      structured.scrollTop = logAutoScroll ? structured.scrollHeight : prevScroll;
    }
  }
}
function renderLogs(snapshot) {
  if (snapshot.revision <= logRevision) return;
  logRevision = snapshot.revision;
  logLines = snapshot.lines || [];
  detailedLogLines = snapshot.detailedLines || logLines;
  if (typeof logFilePath !== 'undefined' && snapshot.path) logFilePath = snapshot.path;
  updateLogText();
  $('connectionLogPreview').replaceChildren(...logLines.filter((line)=>/\[(?:wa|api|desktop|wechat|update)\]/.test(line)).slice(-5).map((line) => {
    const row = document.createElement('li');
    row.className = 'live-log-row';
    row.textContent = line;
    return row;
  }));
}

// ---- 事件绑定 ---------------------------------------------------------------
let waBrowserMode = 'auto', waBrowserSaving = false;
function updateWaBrowserButton() {
  const select = $('waBrowserMode');
  $('waBrowserApply').disabled = waBrowserSaving || select.disabled || select.value === waBrowserMode || !select.value;
}
async function loadWaBrowserOptions() {
  if (!window.bridge.waBrowserOptions) return;
  try {
    const {preference,choices} = await window.bridge.waBrowserOptions();
    const select = $('waBrowserMode');
    waBrowserMode = preference;
    select.replaceChildren(...choices.map(({mode,label,available}) => {
      const item = new Option(available ? label : `${label}（未安装或不可用）`,mode);
      item.disabled = !available && mode !== preference;
      return item;
    }));
    select.value = preference;
    select.disabled = waBrowserSaving;
    updateWaBrowserButton();
  } catch { $('waBrowserState').textContent = '暂时无法检查可用浏览器。'; }
}

function bindEvents() {
  $('waMarkAllRead').onclick = () => {
    const scope = waUnreadScope();
    if (!scope) return;
    conversationUnread.readAll(scope, allChats);
    updateConversationNavUnread('whatsapp', scope, allChats);
    renderChatList();
  };
  const mac = window.bridge.platform === 'darwin';
  for (const id of ['btnChatOpenPermission', 'btnOpenFullDiskAccess', 'desktopPermissionHint']) $(id).hidden = !mac;
  if (!mac) $('btnProbeDesktop').textContent = '重新检测';
  let fromSettings = false;
  firstSourceWizard = createSourceWizard({ document, bridge: window.bridge,
    onFinish(provider) {
      saveSourcePreferences({ configured: true });
      selectConversationSource(provider, { first: true, remember: true });
      switchPage('chats');
    },
    onSkip() {
      if (fromSettings) { $('sourceWizardReplay').focus(); return; }
      saveSourcePreferences({ onboardingDismissed: true });
      switchPage('chats');
      updateSourceStartup(false);
    },
  });
  $('sourceWizardReplay').onclick = () => {
    fromSettings = true;
    startupMode = 'done';
    if (latestStatus) firstSourceWizard.update({ whatsapp: latestStatus });
    firstSourceWizard.open();
  };
  const openSetup = (provider) => {
    selectSetupSource(provider);
    $(provider === 'wechat' ? 'wxSetupTitle' : 'waSetupTitle').focus();
  };
  $('addedWa').onclick = $('setupWa').onclick = () => openSetup('whatsapp');
  $('addedWx').onclick = $('setupWx').onclick = () => openSetup('wechat');
  $('backToSources').onclick = () => {
    const [added, setup] = $('wxConfig').hidden ? ['addedWa', 'setupWa'] : ['addedWx', 'setupWx'];
    selectSetupSource();
    ($(added).hidden ? $(setup) : $(added)).focus();
  };
  $('chatWa').onclick = $('chatWaInWx').onclick = () => {
    const first = $('waWorkspace').hidden;
    if (first) {
      $('waWorkspace').classList.remove('is-reading');
      if (chatSearchQuery) { chatSearchQuery = $('chatSearch').value = ''; renderChatList(); }
    }
    selectConversationSource('whatsapp', { first, remember:true }); $('chatWa').focus();
  };
  $('manageChatSource').onclick = $('manageWxChatSource').onclick = () => {
    openSourceSettings($('wxWorkspace').hidden ? 'whatsapp' : 'wechat');
  };
  $('btnChatOpenPermission').onclick=async()=>{
    const {provider}=permissionContext();
    const result=await window.bridge.openFullDiskAccess().catch(()=>null);
    if(chatPermissionFeedback.provider!==provider)return;
    chatPermissionFeedback.message=result?.ok?'完成授权后，点击「我已授权，重新检查」。':result?.error||'请从 macOS 系统设置手动打开「完全磁盘访问权限」。';
    renderChatConnection();
  };
  $('btnChatCheckPermission').onclick=()=>void recheckChatPermission();
  $('btnChatPermissionSwitch').onclick=()=>selectConversationSource(permissionContext().provider==='wechat'?'whatsapp':'wechat',{first:true,remember:true});
  $('btnChatManageSources').onclick = () => openSourceSettings(fallbackFrom || ($('wxWorkspace').hidden ? 'whatsapp' : 'wechat'));
  $('btnChatReconnect').onclick = () => {
    if (!$('wxWorkspace').hidden) {
      if (wxNavigationStatus?.saved && wxNavigationStatus.hasRuntime) $('wxReconnect').click();
      else openSourceSettings('wechat');
    } else if (latestStatus?.state === 'init' && !latestStatus?.startFailure && latestStatus?.browser?.stage !== 'awaiting-login' && !latestStatus?.browser?.diagnostics?.officialLogin) {
      openSourceSettings('whatsapp');
    } else $('btnConnectionAction').click();
  };
  document.querySelectorAll('.nav-item[data-page]').forEach((b) => {
    b.onclick = () => switchPage(b.dataset.page);
  });
  const accessTabNames = Object.keys(accessTabs);
  for (const [tab, [buttonId]] of Object.entries(accessTabs)) {
    $(buttonId).onclick = () => selectAccessTab(tab);
    $(buttonId).onkeydown = (event) => {
      const index = accessTabNames.indexOf(tab);
      const next = { ArrowLeft: (index + accessTabNames.length - 1) % accessTabNames.length,
        ArrowRight: (index + 1) % accessTabNames.length, Home: 0, End: accessTabNames.length - 1 }[event.key];
      if (!Number.isInteger(next)) return;
      event.preventDefault();
      selectAccessTab(accessTabNames[next], { focus: true });
    };
  }
  window.bindGlobalShortcuts?.({ getCurrentPage: () => currentPage, switchPage });
  window.ChatsHubTourGuide?.init?.({ switchPage });

  let chatSearchTimer = null;
  $('chatSearch').oninput = (e) => {
    chatSearchQuery = e?.target ? e.target.value : $('chatSearch').value;
    clearTimeout(chatSearchTimer);
    if (!e || !chatSearchQuery.trim()) { renderChatList(); return; }
    chatSearchTimer = setTimeout(renderChatList, 120);
  };
  $('btnRefreshChats').onclick = async () => {
    const selectedChat = currentChat;
    await refreshChats(true);
    if (latestStatus?.source === 'desktop' && selectedChat && currentChatId === selectedChat.id && !threadContext) await loadMessages(selectedChat);
  };
  async function changeSource(action) {
    const buttons = document.querySelectorAll('[data-source], #btnChooseDesktopDb, #btnDefaultDesktopDb, #btnProbeDesktop');
    buttons.forEach((button) => { button.disabled = true; });
    $('sourceNotice').textContent = '正在检查数据来源…';
    try {
      const result = await action();
      await refreshStatus();
      $('sourceNotice').textContent = result.ok || result.canceled ? '' : (result.error || '操作失败');
    } catch (e) { $('sourceNotice').textContent = e.message; }
    finally { buttons.forEach((button) => { button.disabled = false; }); }
  }
  document.querySelectorAll('[data-source]').forEach((button) => {
    button.onclick = async () => {
      if (button.dataset.source === latestStatus?.source) return;
      const label = button.dataset.source === 'desktop' ? 'WhatsApp Desktop 本地数据库' : 'WhatsApp Web 扫码连接';
      if (!await confirmAction({ title: '切换数据源', message: `切换到「${label}」会重启本地 API，并清空当前页面缓存。是否继续？`, confirmText: '切换数据源' })) return;
      void changeSource(() => window.bridge.setSource(button.dataset.source));
    };
  });
  $('btnOpenFullDiskAccess').onclick = async () => {
    const result=await window.bridge.openFullDiskAccess().catch(()=>null);
    $('sourceNotice').textContent=result?.ok?'系统授权页已打开。完成授权后，点击“我已授权，重新检测”。':result?.error||'未能打开系统设置。';
  };
  $('btnChooseDesktopDb').onclick = () => changeSource(() => window.bridge.chooseDesktopDb());
  $('btnDefaultDesktopDb').onclick = () => changeSource(() => window.bridge.useDefaultDesktopDb());
  $('btnProbeDesktop').onclick = () => changeSource(() => window.bridge.probeDesktop());
  $('messageSearch').onclick = () => {
    if (currentChat) window.openWhatsAppChatSearch?.(currentChat, '');
  };
  if ($('btnWaDateJump')) {
    $('btnWaDateJump').onclick = () => {
      const chat = currentChat, readyAt = latestStatus?.readyAt;
      if (!chat || !readyAt || !window.bridge?.waDateWindow) return;
      window.ChatsHubThreadTools?.openDatePopover?.({
        anchor: $('btnWaDateJump'),
        onSubmit: async ({ startTs, endTs }, dateLabel) => {
          threadStage = `正在跳转到 ${dateLabel}…`;
          updateThreadCoverage();
          const r = await window.bridge.waDateWindow({ chatId: chat.id, startTs, endTs, readyAt }).catch(() => null);
          if (currentChatId !== chat.id || latestStatus?.readyAt !== readyAt) return;
          if (!r?.ok || !r.messages?.length) {
            threadStage = '';
            updateThreadCoverage();
            notifyApp(r?.error || '所选日期暂无可读记录。');
            return;
          }
          focusedMessageId = r.targetId;
          focusScrollPending = true;
          dateJumpPending = true;
          threadContext = true;
          currentThreadCached = !!r.cached;
          currentMessages = r.messages;
          threadStage = r.matchedExactDay ? `已定位到 ${dateLabel}` : `所选日期无消息，已定位到 ${dateLabel} 之前最近记录`;
          renderMessages();
        },
      });
    };
  }
  const list = $('messageList');
  list.addEventListener('scroll', updateThreadJumps, { passive: true });
  window.addEventListener('focus', updateThreadJumps);
  document.addEventListener('visibilitychange', updateThreadJumps);
  waMessageEdge = bindLatestMessageEdge(list, $('messageStack'), updateThreadJumps,
    () => !threadContext && !threadLoading);
  $('btnOldestMessage').onclick = () => jumpThread(false);
  $('btnNewestMessage').onclick = () => {
    if (threadContext && currentChat) { openChat(currentChat); list.focus({ preventScroll: true }); }
    else jumpThread(true);
  };
  async function loadEarlier(automatic = false) {
    if (!currentChatId || threadLoading || threadContext || threadComplete || waHistoryLimited || !currentMessages.length
      || (automatic && waHistoryFailed)) return;
    waMessageEdge.pause();
    const requestedChat = currentChatId;
    const request = ++messageRequest;
    threadLoading = true;
    threadStage = '正在向来源读取更早的记录…'; updateThreadCoverage();
    const r = await window.bridge.getMessages(requestedChat, 100, waHistoryOffset).catch(() => null);
    if (request !== messageRequest || requestedChat !== currentChatId) return;
    threadLoading = false;
    waHistoryFailed = !r?.ok;
    if (r?.ok) {
      const older = r.messages || [];
      waHistoryOffset += older.length;
      waHistoryLimited = r.historyLimited === true;
      threadComplete = !waHistoryLimited && (!!r.complete || !older.length);
      threadStage = '';
      const anchor = !$('waWorkspace').hidden && currentPage === 'chats' ? readingAnchor(list, $('messageStack')) : null;
      currentMessages = mergeThread(older, currentMessages);
      renderMessages({ preserve: !!anchor, anchor });
    } else {
      threadStage = '历史读取失败，保留已加载消息'; updateThreadCoverage();
    }
    if (livePending) void refreshLiveData();
  }
  let lastHistoryScroll = 0;
  list.addEventListener('scroll', () => {
    const top = Math.max(0, list.scrollTop), movingUp = top < lastHistoryScroll;
    lastHistoryScroll = top;
    if (movingUp && top <= 4) void loadEarlier(true);
  }, { passive: true });
  list.addEventListener('wheel', (event) => {
    if (event.deltaY < 0 && list.scrollTop <= 4) void loadEarlier(true);
  }, { passive: true });
  $('btnBackToChats').onclick = () => {
    $('page-chats').querySelector('.chat-workspace').classList.remove('is-reading');
    ($('chatList').querySelector('.active button') || $('chatSearch')).focus();
  };
  document.querySelectorAll('.agent-tab').forEach((tab) => {
    tab.onclick = () => {
      selectedAgent = tab.dataset.agent;
      renderAgentGuide();
    };
  });
  const previewSubtitles = {
    prompt: '发送给选中 Agent 的提示词',
    mcp: '支持 Cursor / Claude / Codex / Gemini 原生 MCP 接入',
    skill: '通用只读协议说明 · 不含地址与 Token',
  };
  const selectPreviewTab = (target) => {
    const panels = { prompt: $('guidePreviewPrompt'), mcp: $('guidePreviewMcp'), skill: $('guidePreviewSkill') };
    document.querySelectorAll('.guide-preview-tab').forEach((tab) => {
      const active = tab.dataset.previewTab === target;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    });
    for (const [key, panel] of Object.entries(panels)) if (panel) panel.hidden = key !== target;
    if ($('guidePreviewSubtitle') && previewSubtitles[target]) $('guidePreviewSubtitle').textContent = previewSubtitles[target];
  };
  document.querySelectorAll('.guide-preview-tab').forEach((tab) => {
    tab.onclick = () => selectPreviewTab(tab.dataset.previewTab);
  });
  const copyAddress = (kind) => {
    const address = readerAddresses(latestStatus)[kind];
    if (address) return copyAgentText(address,'地址已复制。','apiConnectionFeedback');
  };
  $('btnCopyApiLocal').onclick=()=>copyAddress('local');
  $('btnCopyApiDirect').onclick=()=>copyAddress('direct');
  $('btnPauseReaderFlow').onclick=()=>{
    const route=$('readerRoute'), button=$('btnPauseReaderFlow');
    const paused=route.dataset.flowPaused!=='true';
    route.dataset.flowPaused=String(paused);
    button.setAttribute('aria-pressed',String(paused));
    button.textContent=paused?'继续动效':'暂停动效';
  };
  $('readerVpnPanel').ontoggle=async()=>{
    if(!$('readerVpnPanel').open||readerVpnReading||readerVpnPending)return;
    readerVpnReading=true;renderAgentGuide();
    try{
      const result=await window.bridge.readerVpnStatus();
      if(!readerVpnPending&&result){readerVpn=result;if(!$('readerVpnOrigin').value)$('readerVpnOrigin').value=result.origin||'';}
    }catch{if(!readerVpnPending)readerVpn={...readerVpn,error:'无法读取代理配置，请重新展开重试。'};}
    finally{readerVpnReading=false;renderAgentGuide();}
  };
  async function saveVpn(origin){
    if(readerVpnPending||readerVpnReading)return;
    $('apiProxyFeedback').textContent='';
    readerVpnPending=true;renderAgentGuide();$('btnSaveReaderVpn').disabled=$('btnDisableReaderVpn').disabled=true;
    try{
      readerVpn=await window.bridge.saveReaderVpn(origin)||{active:false,error:'无法更新代理入口。'};
      if(readerVpn.ok)$('readerVpnOrigin').value=readerVpn.origin;
    }catch{readerVpn={active:false,error:'无法更新代理入口。'};}
    finally{readerVpnPending=false;$('btnSaveReaderVpn').disabled=$('btnDisableReaderVpn').disabled=false;renderAgentGuide();}
  }
  $('btnSaveReaderVpn').onclick=()=>{const url=$('readerVpnOrigin').value.trim();if(url)return saveVpn(url);$('readerVpnStatus').textContent='请填写私有 HTTPS 地址。';};
  $('btnDisableReaderVpn').onclick=()=>saveVpn('');
  $('btnCopyReaderVpnTarget').onclick=()=>copyAgentText($('readerVpnTarget').textContent,'已复制本机转发目标。','apiProxyFeedback');
  if ($('btnGuideManageAccess')) {
    $('btnGuideManageAccess').onclick = () => $('btnApiManageAccess').click();
  }
  $('btnCopyAgentGuide').onclick = () => {
    const connection=readerConnection(readerSkill);if(connection)return copyAgentText(agentPrompt(readerSkill,AGENT_GUIDES[selectedAgent],connection),'安装提示词已复制，不含 Token。');
  };
  $('btnCopyReaderConnection').onclick=()=>{const c=readerConnection(readerSkill);if(c)return copyAgentText(readerConnectionPrompt(readerSkill,c),'本机连接配置已复制，不含 Token。');};
  $('btnCopyAgentTest').onclick=()=>{const c=readerConnection(readerSkill);if(c)return copyAgentText(agentTestCommand(c.base),'测试命令已复制，请在 Agent 所在设备执行。');};
  $('btnCopyVpnGuide').onclick=()=>{const c=readerConnection(readerSkill,'vpn');if(c)return copyAgentText(agentPrompt(readerSkill,AGENT_GUIDES[selectedAgent],c),'安装指令已复制，不含 Token。','apiProxyFeedback');};
  $('btnCopyVpnConnection').onclick=()=>{const c=readerConnection(readerSkill,'vpn');if(c)return copyAgentText(readerConnectionPrompt(readerSkill,c),'连接配置已复制，不含 Token。','apiProxyFeedback');};
  $('btnCopyVpnTest').onclick=()=>{const c=readerConnection(readerSkill,'vpn');if(c)return copyAgentText(agentTestCommand(c.base),'测试命令已复制，请在 Agent 所在设备执行。','apiProxyFeedback');};
  $('btnCopyReaderSkill').onclick = () => {
    if (readerSkill) return copyAgentText(readerSkill.markdown, 'SKILL.md 已复制。');
  };
  if ($('btnCopyMcpConfig')) {
    $('btnCopyMcpConfig').onclick = () => {
      const txt = $('mcpGuideText')?.textContent;
      if (txt) return copyAgentText(txt, 'MCP 配置 JSON 已复制，请替换其中的 CHATSHUB_API_TOKEN。');
    };
  }
  $('btnConnectionAction').onclick = async () => {
    const btn = $('btnConnectionAction');
    btn.disabled = true;
    try {
      if (latestStatus?.source !== 'desktop' && (currentState === 'qr' || (currentState === 'init' && latestStatus?.browser?.diagnostics?.officialLogin))) {
        try {
          const result = await window.bridge.waFocusLogin();
          if (!result.ok) notifyApp('扫码窗口已不可用，请重试连接。','error');
        } catch { notifyApp('无法切回扫码窗口。','error'); }
      } else if (currentState === 'ready') {
        selectConversationSource('whatsapp',{remember:true});
        switchPage('chats');
      } else if (latestStatus?.source !== 'desktop' && (['auth_failure','disconnected'].includes(currentState) || latestStatus?.browser?.stage === 'awaiting-login')) {
        try {
          const result = await window.bridge.waOpenLogin();
          if (!result.ok) notifyApp(result.error || '无法启动浏览器登录。','error');
        } catch { notifyApp('无法启动浏览器登录。','error'); }
      } else if (currentState === 'disconnected' || latestStatus?.startFailure) {
        const result = await window.bridge.restartService();
        if (result && !result.ok) notifyApp(result.error || '未能重启服务。', 'error');
      }
      await refreshStatus(true);
    } catch {
      notifyApp('操作未能完成，请重试。', 'error');
    } finally {
      btn.disabled = false;
    }
  };
  $('waBrowserMode').onchange = updateWaBrowserButton;
  $('waBrowserApply').onclick = async () => {
    const select = $('waBrowserMode');
    if (waBrowserSaving || !select.value) return;
    const preference = select.value;
    waBrowserSaving = true; select.disabled = true; updateWaBrowserButton();
    $('waBrowserState').textContent = '正在切换浏览器并重新连接…';
    try {
      const result = await window.bridge.setWaBrowser(preference);
      if (!result.ok) notifyApp(result.error || '浏览器切换失败。','error');
    } catch { notifyApp('浏览器切换失败。','error'); }
    finally { waBrowserSaving = false; await loadWaBrowserOptions(); await refreshStatus(); }
  };
  $('btnConnectionHelp').onclick = () => {
    const panel = $('waConnectionDiagnostics'); panel.open = true; panel.scrollIntoView({block:'nearest'});
    panel.querySelector('summary')?.focus({preventScroll:true});
  };
  $('btnWaFullLogs').onclick = () => switchPage('logs');
  $('btnWaCopyDiagnostic').onclick = async () => {
    const rows = detailedLogLines.filter((line)=>/\[wa\] (?:连接诊断 #|Web 初始化失败：|使用浏览器：|回退到浏览器：)/.test(line)).slice(-12);
    const report = ['ChatsHub WhatsApp Web 连接诊断', $('waDiagnosticSummary').textContent, $('syncProgressSteps').querySelector('[aria-current=step]')?.textContent.trim(),
      $('waDiagnosticSignals').textContent, ...rows].filter(Boolean).join('\n');
    try { await window.bridge.copyText(report); notifyApp('连接诊断摘要已复制。'); }
    catch { notifyApp('未能复制诊断摘要。','error'); }
  };
  let tokenRequest = 0;
  $('btnToggleToken').onclick = async () => {
    const req = ++tokenRequest;
    if (tokenRevealed) {
      tokenRevealed = false;
      $('btnToggleToken').textContent = '显示';
      await refreshStatus();
      return;
    }
    try {
      const r = await window.bridge.revealToken();
      if (req !== tokenRequest || tokenRevealed) return;
      if (r && r.token) {
        tokenRevealed = true;
        $('tokenDisplay').textContent = r.token;
        $('btnToggleToken').textContent = '隐藏';
      } else {
        notifyApp('未能读取 Token，请重试。', 'error');
      }
    } catch {
      if (req === tokenRequest) notifyApp('未能读取 Token，请重试。', 'error');
    }
  };
  $('btnCopyToken').onclick = async () => {
    const note = $('tokenNote');
    try { await window.bridge.copyToken(); note.textContent = '已复制 Token'; }
    catch { note.textContent = '复制失败'; }
  };
  $('btnRegenToken').onclick = async () => {
    if (!await confirmAction({ title: '重新生成 API Token', message: '重新生成 Token 后服务会自动重启，旧 Token 立即失效。确定吗？', confirmText: '重新生成', danger: true })) return;
    tokenRequest++;
    const btn = $('btnRegenToken');
    btn.disabled = true;
    const note = $('tokenNote');
    note.textContent = '正在重新生成 Token…';
    let r;
    try { r = await window.bridge.regenerateToken(); }
    catch { r = {ok:false,error:'未能完成操作'}; }
    finally { btn.disabled = false; }
    if (r && r.ok) {
      tokenRevealed = false;
      $('btnToggleToken').textContent = '显示';
      $('tokenDisplay').textContent = r.tokenMasked || '—';
      note.textContent = 'Token 已重新生成，服务已自动重启，旧 Token 已失效。调用方请用新 Token。';
    } else {
      note.textContent = '重新生成失败：' + (r && r.error ? r.error : '未知错误');
    }
    await refreshStatus();
  };
  $('btnRefreshApiSources').onclick = () => void refreshApiSources();
  $('btnSettingsWechat').onclick = () => openSourceSettings('wechat');
  $('btnSettingsWa').onclick = () => openSourceSettings('whatsapp');
  $('btnSettingsWaShare').onclick = async () => {
    if (waApiAccessPending || latestStatus?.state !== 'ready') return;
    const enabled = latestStatus?.apiAccess?.whatsapp !== true;
    if (enabled && !await confirmAction({ title: '开放 WhatsApp API 权限', message: '允许能访问 API 且持有有效 Token 的客户端读取当前 WhatsApp 数据源吗？', confirmText: '允许读取' })) return;
    waApiAccessPending = true;
    renderWaApiAccess(latestStatus);
    try {
      const result = await window.bridge.setWhatsAppApiAccess(enabled);
      await refreshStatus();
      if (result.ok) notifyApp(result.shared ? 'WhatsApp API 权限已开放' : 'WhatsApp API 权限已撤销');
      else notifyApp(result.error || '未能更新 WhatsApp API 权限，请重试', 'error');
    } catch { notifyApp('未能更新 WhatsApp API 权限，请重试', 'error'); }
    finally { waApiAccessPending = false; renderWaApiAccess(latestStatus); }
  };
  $('btnSettingsApi').onclick = () => switchPage('api', { accessTab: 'reader' });
  $('btnApiManageAccess').onclick = $('btnWaManageApi').onclick = $('btnWxManageApi').onclick = () => {
    switchPage('settings');
    const tab = document.querySelector('[data-setting="api"]');
    tab.click();
    $('apiPermissionSettingsTitle').focus();
  };
  if ($('btnApiHostSettings')) {
    $('btnApiHostSettings').onclick = () => {
      switchPage('settings');
      document.querySelector('[data-setting="api"]')?.click();
      $('apiHostSelect')?.focus();
    };
  }
  let apiHostBusy = false;
  const hostDraft = () => ({ host: $('apiHostSelect').value, port: $('apiPortInput').valueAsNumber });
  const updateHostButtons = () => {
    const { host, port } = hostDraft();
    const valid = !!host && $('apiPortInput').validity.valid;
    $('apiHostSelect').disabled = $('apiPortInput').disabled = apiHostBusy;
    $('btnTestApiHost').disabled = apiHostBusy || !valid;
    $('btnSaveApiHost').disabled = apiHostBusy || !valid || (latestStatus?.health?.ok && host === latestStatus.listenHost && port === latestStatus.listenPort);
  };
  const loadApiHostOptions = async () => {
    const result = await window.bridge.apiHostOptions().catch(() => ({ ok: false }));
    if (!result.ok) { $('apiHostNote').textContent = '无法加载本机监听地址列表。'; return; }
    $('apiHostSelect').replaceChildren(...result.candidates.map((item) => new Option(`${item.address} · ${item.label}`, item.address)));
    $('apiHostSelect').value = result.host;
    $('apiPortInput').value = String(result.port);
    updateHostButtons();
  };
  $('apiHostSelect').onchange = $('apiPortInput').oninput = () => { $('apiHostNote').textContent = ''; updateHostButtons(); };
  async function applyApiListener(save) {
    if (apiHostBusy || !$('apiPortInput').reportValidity()) return;
    const { host, port } = hostDraft(), note = $('apiHostNote');
    apiHostBusy = true; updateHostButtons();
    note.className = 'hint';
    note.textContent = save ? '正在保存并重启 API 服务…' : '正在检查地址与端口…';
    try {
      const result = await window.bridge[save ? 'setApiHost' : 'testApiHost'](host, port);
      note.className = `hint ${result.ok ? 'ok-text' : 'err-text'}`;
      note.textContent = !result.ok ? (result.error || '无法应用监听设置。')
        : save ? '监听设置已保存。' : result.deferred ? '地址可用；切换时会重新绑定当前端口。' : '地址和端口可用。';
      if (save) await refreshStatus();
    } catch { note.className = 'hint err-text'; note.textContent = '监听设置操作未完成，请重试。'; }
    finally { apiHostBusy = false; updateHostButtons(); }
  }
  $('btnTestApiHost').onclick = () => void applyApiListener(false);
  $('btnSaveApiHost').onclick = () => void applyApiListener(true);
  document.querySelector('[data-setting="api"]')?.addEventListener('click', () => void loadApiHostOptions());
  $('btnCopyCurl').onclick = async () => {
    const feedback = $('apiCurlFeedback');
    try { await window.bridge.copyText($('curlExample').textContent); feedback.textContent = '已复制，不含真实 Token'; }
    catch { feedback.textContent = '复制失败，可手动选择命令文本'; }
  };
  $('btnRestart').onclick = async () => {
    const btn = $('btnRestart');
    btn.disabled = true;
    $('apiState').textContent = '正在重启服务…';
    $('apiState').dataset.state = '';
    try { await window.bridge.restartService(); await refreshStatus(); }
    catch { $('apiState').textContent = '未能重启服务'; $('apiState').dataset.state = 'offline'; }
    finally { btn.disabled = false; }
  };
  $('btnQuit').onclick = () => window.bridge.quit();

  const handleLogScroll = (target) => {
    const nearBottom = target.scrollHeight - target.scrollTop - target.clientHeight < 40;
    if (logAutoScroll !== nearBottom) {
      logAutoScroll = nearBottom;
      updateLogScrollUI();
    }
  };
  logView.addEventListener('scroll', () => handleLogScroll(logView));
  $('logStructuredList')?.addEventListener('scroll', () => handleLogScroll($('logStructuredList')));
  $('btnScrollBottom').onclick = () => {
    logAutoScroll = true;
    const listEl = $('logStructuredList');
    if (listEl && !listEl.hidden) listEl.scrollTop = listEl.scrollHeight;
    else logView.scrollTop = logView.scrollHeight;
    updateLogScrollUI();
  };
  $('logSearchInput')?.addEventListener('input', () => { updateLogText(); });
  $('logModuleFilter')?.addEventListener('change', () => { updateLogText(); });
  $('logLevelFilter')?.addEventListener('change', () => { updateLogText(); });
  if ($('btnCopyLogs')) {
    $('btnCopyLogs').onclick = async () => {
      const content = logView.textContent && logView.textContent !== '暂无日志' ? logView.textContent : '';
      if (!content) { notifyApp('当前没有可复制的日志内容。', 'info'); return; }
      const header = [`# ${$('logEnvMeta')?.textContent || 'ChatsHub'}`, `# ${$('logConnMeta')?.textContent || ''}`, `# ${$('logCountMeta')?.textContent || ''}`].join('\n');
      try {
        await window.bridge.copyText(`${header}\n\n${content}`);
        notifyApp('已复制当前筛选日志与环境摘要。', 'success');
      } catch {
        notifyApp('未能复制到剪贴板。', 'error');
      }
    };
  }
  $('btnOpenLogs').onclick = async () => {
    try {
      const r = await window.bridge.openLogs();
      if (r && r.ok === false) notifyApp(r.error || '无法打开日志文件。', 'error');
    } catch { notifyApp('无法打开日志文件。', 'error'); }
  };
  $('logShowDetails').onchange = () => { updateLogText(); updateLogScrollUI(); };
  $('btnClearLogs').onclick = async () => {
    try {
      const r = await window.bridge.clearLogs();
      if (r && r.ok === false) notifyApp(r.error || '未能清空日志。', 'error');
    } catch { notifyApp('未能清空日志。', 'error'); }
  };
  document.querySelectorAll('[data-setting]').forEach((button) => {
    button.onclick = () => {
      selectSettingsTab(button);
      if (button.dataset.setting === 'backup') void window.refreshBackupPlans?.();
      if (button.dataset.setting === 'assistant-rules' || button.dataset.setting === 'third-party-sync') void window.refreshIntegrationsSettings?.();
      if (button.dataset.setting === 'sources') {
        selectSetupSource();
        if (!sourcePreferences.configured && !latestStatus?.savedSource && !wxNavigationStatus?.saved) startupMode='onboarding';
      }
      else if (startupMode === 'onboarding') startupMode = 'done';
    };
  });
  $('chkAutoLaunch').onchange = async (e) => {
    const previous = !e.target.checked;
    try {
      const r = await window.bridge.setAutoLaunch(e.target.checked);
      e.target.checked = !!r.autoLaunch;
      if (r && r.ok === false) notifyApp(r.error || '未能保存开机自启设置。', 'error');
    } catch {
      e.target.checked = previous;
      notifyApp('未能保存开机自启设置。', 'error');
    }
  };
  $('chkHideDock').onchange = async (e) => {
    const previous = !e.target.checked;
    try {
      const r = await window.bridge.setHideDockIcon(e.target.checked);
      e.target.checked = !!r.hideDockIcon;
      if (r && r.ok === false) notifyApp(r.error || '未能保存隐藏 Dock 图标设置。', 'error');
    } catch {
      e.target.checked = previous;
      notifyApp('未能保存隐藏 Dock 图标设置。', 'error');
    }
  };
  $('btnLogout').onclick = async () => {
    if (!await confirmAction({ title: '登出并清除会话', message: '确定要登出并清除本机保存的 WhatsApp 会话吗？', detail: '清除后需要重新扫码登录。', confirmText: '登出并清除', danger: true })) return;
    const btn = $('btnLogout');
    btn.disabled = true;
    btn.textContent = '清除中…';
    try {
      const r = await window.bridge.logout();
      if (r && r.ok) {
        currentChatId = null;
        currentChatName = '';
        allChats = [];
        resetThread();
        if (!wxNavigationStatus?.saved && !wxNavigationStatus?.connected) saveSourcePreferences({ configured: false, preferred: null });
        openSourceSettings('whatsapp');
      } else {
        notifyApp(r?.error || '未能清除登录会话，请重试。', 'error');
      }
      await refreshStatus();
    } catch {
      notifyApp('未能清除登录会话，请重试。', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '切换 Web 账号（重新扫码）';
    }
  };

  window.bridge.onStatusUpdate(applyStatus);
  window.bridge.onLogsUpdate(renderLogs);
  window.bridge.onChatsProgress((event) => {
    if (!chatRequest || event.readyAt !== latestStatus?.readyAt) return;
    chatProgress = event;
    renderChatProgress();
  });
  window.addEventListener('focus',pollWhatsAppWorkspace);
  document.addEventListener('visibilitychange',pollWhatsAppWorkspace);
  window.setInterval(pollWhatsAppWorkspace,15000);
  window.setInterval(() => {
    if (!document.hidden && (currentPage !== 'chats' || $('waWorkspace').hidden)) void refreshChats(false, true);
  },30000);
  window.bridge.onChatsInvalidated((event) => {
    if (currentState === 'ready') void refreshLiveData(event);
  });
}

async function init() {
  bindEvents();
  bindWorkspace();
  const refreshWechatList = bindWechat();
  bindConversationListView($('conversationViewPicker'), () => {
    if (allChats.length) renderChatList();
    refreshWechatList?.();
  });
  bindWechatStorage();
  resetThread();
  buildApiWorkbench();
  bindApiAudit();
  bindTaskCenter();
  bindBackupUI();
  bindAppUpdates();
  bindUnifiedSearch();
  window.initAssistantWorkspace?.();
  window.chatshubShared?.initResizablePanes?.();
  renderAgentGuide();
  updateLogScrollUI();
  setTimeout(() => { if (startupMode === 'pending') updateSourceStartup(false); },1800);
  try {
    await Promise.all([
      loadWaBrowserOptions(),
      refreshStatus(),
      window.bridge.getLogs().then(renderLogs),
      window.bridge.getAutoLaunch().then((al) => { $('chkAutoLaunch').checked = !!al.autoLaunch; }),
      window.bridge.getHideDockIcon().then((hd) => {
        $('chkHideDock').checked = !!hd.hideDockIcon;
        if (!hd.supported) $('dockSettingsSection').hidden = true;
      }),
    ]);
  } catch {
    notifyApp('部分初始化状态加载失败，可稍后刷新重试。', 'error');
  }
  // 本地时间显示，不读取服务或日志。
  setInterval(() => {
    if (document.hidden) return;
    updateProgressClock();
    tickExportClocks();
    if (currentPage === 'api') $('apiUptime').textContent = fmtUptime();
  }, 1000);
}

window.lookupWaChatAvatar = (chatId) => allChats.find((c) => c.id === chatId)?.avatarUrl || null;

init();
