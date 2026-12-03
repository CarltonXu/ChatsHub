/**
 * preload.js — 渲染进程与主进程之间的安全桥（contextIsolation）。
 * 渲染进程默认拿不到 Token，只能调主进程暴露的只读接口；
 * 显示 Token 需用户主动点击，由主进程一次性返回明文。
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Report only operation names and IDs: never forward request arguments or results.
const requestListeners = new Set();
let requestSequence = 0;
function emitRequest(event) {
  for (const listener of requestListeners) {
    try { listener(event); } catch { /* UI feedback must not affect IPC. */ }
  }
}
async function request(channel, quiet, args, kind = channel.slice('bridge:'.length)) {
  if (quiet || !requestListeners.size) return ipcRenderer.invoke(channel, ...args);
  const id = ++requestSequence;
  emitRequest({ id, kind, pending: true });
  try { return await ipcRenderer.invoke(channel, ...args); }
  finally { emitRequest({ id, pending: false }); }
}
const invoke = (channel, ...args) => request(channel, false, args);
const storageActivity = new Map([
  ['list','storage-list'], ['stats','storage-stats'], ['lens','storage-lens'],
  ['lens-dimension','storage-lens-dimension'], ['preview','storage-preview'],
  ['similar','storage-similar'],
  ['intelligence-advice','storage-ai'], ['intelligence-rules','storage-ai'],
]);
const storageQuiet = new Set(['thumbnails','start','cancel']);

const subscribe = (channel, fn) => (cb) => {
  if (typeof cb !== 'function') return () => {};
  const handler = (_event, ...args) => fn(cb, ...args);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('bridge', {
  platform: process.platform,
  arch: process.arch,
  integratedTitleBar: process.platform === 'darwin',
  shortcutPrefix: process.platform === 'darwin' ? '⌘' : 'Ctrl+',
  getAppUpdateState: () => ipcRenderer.invoke('bridge:update-state'),
  onAppUpdateState: subscribe('bridge:update-available-state', (cb, state) => cb(state)),
  restartAppUpdate: version => ipcRenderer.invoke('bridge:update-restart',version),
  checkAppUpdate: (manual=false) => ipcRenderer.invoke('bridge:update-check', manual),
  downloadAppUpdate: version => ipcRenderer.invoke('bridge:update-download',version),
  onAppUpdateDownload: subscribe('bridge:update-download-state', (cb, state) => cb(state)),
  openAppUpdate: (kind) => invoke('bridge:update-open',kind),
  onRequestActivity: (cb) => { if (typeof cb !== 'function') return () => {}; requestListeners.add(cb); return () => requestListeners.delete(cb); },
  wxStatus: () => invoke('bridge:wx-status'),
  onWxStatus: subscribe('bridge:wx-status-changed', (cb, status) => cb(status)),
  onWxDataChanged: subscribe('bridge:wx-data-changed', (cb, event) => cb(event)),
  wxStorage: (action,input,quiet = false) => request('bridge:wx-storage', quiet || storageQuiet.has(action), [action,input], storageActivity.get(action) || 'wx-storage'),
  storageAiSettings: (input) => invoke('bridge:storage-ai-settings',input),
  onWxStorageProgress: subscribe('bridge:wx-storage-progress', (cb, event) => cb(event)),
  wxEnvironment: () => invoke('bridge:wx-environment'),
  wxSipStatus: () => invoke('bridge:wx-sip-status'),
  wxCheckPermission: (index) => invoke('bridge:wx-check-permission', index),
  wxDiscover: () => invoke('bridge:wx-discover'),
  wxSelect: () => invoke('bridge:wx-select'),
  wxOpen: (index, key, remember) => invoke('bridge:wx-open', index, key, remember),
  wxReconnect: () => invoke('bridge:wx-reconnect'),
  wxForget: () => invoke('bridge:wx-forget'),
  wxSearch: (input) => invoke('bridge:wx-search', input),
  wxGroupMembers: (input) => invoke('bridge:wx-group-members', input),
  wxMessageWindow: (input) => invoke('bridge:wx-message-window',input),
  onWxSearchProgress: subscribe('bridge:wx-search-progress', (cb, progress) => cb(progress)),
  wxCancelSearch: (id) => invoke('bridge:wx-search-cancel', id),
  wxSummaryContext: (input) => invoke('bridge:wx-summary-context', input),
  wxImage: (input, quiet = false) => request('bridge:wx-image', quiet === true, [input]),
  wxVideo: (input, quiet = false) => request('bridge:wx-video', quiet === true, [input]),
  wxDocument: (input) => invoke('bridge:wx-document', input),
  wxOpenLink: (input) => invoke('bridge:wx-open-link',input),
  wxVoice: (input) => invoke('bridge:wx-voice', input),
  wxSticker: (input, quiet = false) => request('bridge:wx-sticker', quiet === true, [input]),
  wxImageTest: (input) => invoke('bridge:wx-image-test', input),
  wxImageSave: (input) => invoke('bridge:wx-image-save', input),
  wxAccountStatus: (quiet = false) => request('bridge:wx-account-status', quiet === true, []),
  wxAccountHealth: () => invoke('bridge:wx-account-health'),
  wxAccountAutoConnect: (enabled) => invoke('bridge:wx-account-autoconnect',enabled),
  wxDbKey: (input) => invoke('bridge:wx-db-key',input),
  wxDbReveal: () => invoke('bridge:wx-db-reveal'),
  wxDbCopy: () => invoke('bridge:wx-db-copy'),
  wxMediaChats: (connectionId, quiet = false) => request('bridge:wx-media-chats', quiet === true, [connectionId]),
  wxMediaStatus: (connectionId, quiet = false) => request('bridge:wx-media-status', quiet === true, [connectionId]),
  wxMediaRevealXor: (connectionId) => invoke('bridge:wx-media-reveal-xor', connectionId),
  wxImageKeys: (input) => invoke('bridge:wx-image-keys', input),
  wxDisconnect: () => invoke('bridge:wx-disconnect'),
  wxShare: (enabled, connectionId) => invoke('bridge:wx-share', enabled, connectionId),
  wxChats: (connectionId, refresh = false, quiet = false, light = false) => request('bridge:wx-chats', quiet === true, [connectionId, refresh, light]),
  wxMessages: (id, offset, connectionId, limit, interactive, quiet = false) => request('bridge:wx-messages', quiet === true, [id, offset, connectionId, limit, interactive]),
  wxProfile: (connectionId) => request('bridge:wx-profile', true, [connectionId]),
  wxMessageAvatars: (id, usernames, connectionId) => request('bridge:wx-message-avatars', true, [id, usernames, connectionId]),
  wxChatAvatars: (id, connectionId) => request('bridge:wx-chat-avatars', true, [id, connectionId]),
  setSource: (source) => invoke('bridge:set-source', source),
  chooseDesktopDb: () => invoke('bridge:choose-desktop-db'),
  useDefaultDesktopDb: () => invoke('bridge:use-default-desktop-db'),
  probeDesktop: () => invoke('bridge:probe-desktop'),
  wxRecheckAccess:()=>invoke('bridge:wx-recheck-access'),
  openFullDiskAccess: () => invoke('bridge:open-full-disk-access'),
  getStatus: () => invoke('bridge:get-status'),
  apiSources: (quiet = false) => request('bridge:api-sources', quiet === true, []),
  getReaderSkill: () => invoke('bridge:get-reader-skill'),
  readerVpnStatus: () => invoke('bridge:reader-vpn-status'),
  saveReaderVpn: origin => invoke('bridge:reader-vpn-save',origin),
  getChats: (refresh = false, quiet = false) => request('bridge:get-chats', quiet === true, [refresh, quiet === true]),
  cachedThread: (id) => invoke('bridge:cached-thread', id),
  workspaceSearch: (filters) => invoke('bridge:workspace-search', filters),
  waGroupMembers: (chatId) => invoke('bridge:wa-group-members', chatId),
  messageContext: (input) => invoke('bridge:message-context', input),
  readImage: (input) => invoke('bridge:read-image', input),
  summaryModels: () => invoke('bridge:summary-models'),
  saveSummaryModel: (input) => invoke('bridge:summary-model-save', input),
  deleteSummaryModel: (id) => invoke('bridge:summary-model-delete', id),
  defaultSummaryModel: (id) => invoke('bridge:summary-model-default', id),
  catalogSummaryModels: (input) => invoke('bridge:summary-model-catalog', input),
  testSummaryModel: (input) => invoke('bridge:summary-model-test', input),
  prepareSummary: (input) => invoke('bridge:summary-prepare', input),
  summaryHistory: (input) => invoke('bridge:summary-history',input),
  summaryTasks: (quiet = false) => request('bridge:summary-tasks', quiet === true, []),
  summaryTaskTarget: (id) => invoke('bridge:summary-task-target',id),
  runSummary: (id) => invoke('bridge:summary-run', id),
  cancelSummary: (id) => invoke('bridge:summary-cancel', id),
  onSummaryProgress: subscribe('bridge:summary-progress', (cb, event) => cb(event)),
  webCache: (action) => invoke('bridge:web-cache', action),
  cancelExport: (id) => invoke('bridge:cancel-export', id),
  retryExportTask: (id) => invoke('bridge:retry-export-task', id),
  exportTasks: (quiet = false) => request('bridge:export-tasks', quiet === true, []),
  showExportTask: (id) => invoke('bridge:show-export-task', id),
  openExportTask: (id) => invoke('bridge:open-export-task', id),
  removeExportTask: (id) => invoke('bridge:remove-export-task', id),
  backupPlans: () => invoke('bridge:backup-plans'),
  backupTasks: () => invoke('bridge:backup-tasks'),
  backupIssues: (input) => invoke('bridge:backup-issues',input),
  backupSource: (provider) => invoke('bridge:backup-source',provider),
  backupChoose: () => invoke('bridge:backup-choose'),
  backupSave: (input) => invoke('bridge:backup-save',input),
  backupEnable: (input) => invoke('bridge:backup-enable',input),
  backupRemove: (id) => invoke('bridge:backup-remove',id),
  backupRun: (id) => invoke('bridge:backup-run',id),
  searchIndexState:()=>invoke('bridge:search-index-state'),
  searchIndexEnable:value=>invoke('bridge:search-index-enable',value),
  searchIndexReset:()=>invoke('bridge:search-index-reset'),
  searchIndexQuery:query=>request('bridge:search-index-query',false,[query]),
  onSearchIndexState: subscribe('bridge:search-index-state', (cb) => cb()),
  backupVerify:id=>invoke('bridge:backup-verify',id),
  backupRepair: (id) => invoke('bridge:backup-repair',id),
  backupRetry: (id) => invoke('bridge:backup-retry',id),
  backupStop: (id) => invoke('bridge:backup-stop',id),
  backupOpen: (input) => invoke('bridge:backup-open',input),
  backupRecover: (input) => invoke('bridge:backup-recover',input),
  taskCount: () => invoke('bridge:task-count'),
  onTaskCountChanged: subscribe('bridge:task-count-changed', (cb, count) => cb(count)),
  onBackupChange: subscribe('bridge:backup-change', (cb) => cb()),
  onExportProgress: subscribe('bridge:export-progress', (cb, p) => cb(p)),
  exportThread: (input) => request('bridge:export-thread', true, [input]),
  getMessages: (chatId, limit, offset, quiet = false) => request('bridge:get-messages', quiet === true, [chatId, limit, offset, quiet === true]),
  copyToken: () => invoke('bridge:copy-token'),
  revealToken: () => invoke('bridge:reveal-token'),
  regenerateToken: () => invoke('bridge:regenerate-token'),
  setWhatsAppApiAccess: (enabled) => invoke('bridge:set-whatsapp-api-access', enabled),
  apiHostOptions: () => invoke('bridge:api-host-options'),
  testApiHost: (host, port) => invoke('bridge:test-api-host', host, port),
  setApiHost: (host, port) => invoke('bridge:set-api-host', host, port),
  testApi: (input, lookup = false) => request('bridge:test-api', false, [input], lookup === true ? 'api-lookup' : 'test-api'),
  logout: () => invoke('bridge:logout'),
  copyText: (text) => invoke('bridge:copy-text', text),
  waOpenLogin: () => invoke('bridge:wa-open-login'),
  waFocusLogin: () => invoke('bridge:wa-focus-login'),
  waBrowserOptions: () => invoke('bridge:wa-browser-options'),
  setWaBrowser: (mode) => invoke('bridge:wa-set-browser', mode),
  restartService: () => invoke('bridge:restart-service'),
  openLogs: () => invoke('bridge:open-logs'),
  getLogs: () => invoke('bridge:get-logs'),
  apiAudit: (options) => invoke('bridge:api-audit', options),
  apiAuditDetail: (id) => invoke('bridge:api-audit-detail', id),
  setApiAuditCapture: (enabled) => invoke('bridge:api-audit-capture', enabled),
  clearLogs: () => invoke('bridge:clear-logs'),
  getAppearance: () => invoke('bridge:get-appearance'),
  setAppearance: (mode) => invoke('bridge:set-appearance', mode),
  getAutoLaunch: () => invoke('bridge:get-auto-launch'),
  setAutoLaunch: (enabled) => invoke('bridge:set-auto-launch', enabled),
  quit: () => invoke('bridge:quit'),
  onStatusUpdate: subscribe('bridge:status-update', (cb, data) => cb(data)),
  onLogsUpdate: subscribe('bridge:logs-update', (cb, data) => cb(data)),
  onChatsProgress: subscribe('bridge:chats-progress', (cb, data) => cb(data)),
  onChatsInvalidated: subscribe('bridge:chats-invalidated', (cb, data) => cb(data)),
});
