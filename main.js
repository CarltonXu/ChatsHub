/**
 * main.js — ChatsHub 主进程。
 *
 * - 启动内嵌的 chatshub 服务（监听地址与端口可配置，V2 仅本机）
 * - 主窗口（状态 / 二维码 / 会话只读列表 / 日志）
 * - 菜单栏托盘图标 + 菜单（打开窗口、重启服务、退出）
 * - 开机自启（app.setLoginItemSettings）
 * - API Token 首次运行自动生成，存在 userData/config.json；绝不读取旧服务的 .env
 */
'use strict';

const { app, BrowserWindow, Tray, Menu, ipcMain, shell, clipboard, nativeImage, nativeTheme, dialog, safeStorage, protocol, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const net = require('net');
const { createLogBuffer } = require('./src/shared/log-buffer');
const { startService } = require('./src/whatsapp/wa-service');
const { modes: browserModes, findBrowsers, publicBrowserChoices, browserReadError } = require('./src/whatsapp/browser-options');
const { buildCatalogRequest } = require('./src/api/api-catalog');
const { createSourceRegistry } = require('./src/api/source-registry');
const { registerWechat } = require('./src/wechat/wechat-ipc');
const { registerStorage } = require('./src/storage/service');
const { createStorageIntelligence, fingerprint } = require('./src/storage/intelligence');
const { SCHEME: MEDIA_SCHEME, createVideoTokens } = require('./src/wechat/wechat-video');
const { createWechatStickerService } = require('./src/wechat/wechat-sticker');
const { openWechatMediaCredentials } = require('./src/wechat/wechat-media-credentials');
const { openWechatCredentials } = require('./src/wechat/wechat-credentials');
const { filters, archiveFileStem } = require('./src/shared/workspace-tools');
const { describeMediaReason, exportOptions, planExport, saveConversationExport, saveBatchConversationExport, imageFromData, webMediaAsset } = require('./src/archive/conversation-archive');
const { saveStreamConversationArchive } = require('./src/archive/stream-conversation-archive');
const {registerSearchIndex}=require('./src/search/index-service');
const { registerBackup } = require('./src/backup/service');
const { MAX_EXPORT_TASKS, readExportTasks, writeExportTasks, exportRetryOptions } = require('./src/archive/export-task-history');
const { openModelStore, connectionRoute } = require('./src/summary/summary-models');
const { registerSummary } = require('./src/summary/summary-workflow');
const { createSummaryHistory } = require('./src/summary/summary-history');
const { defaultDesktopPath } = require('./src/whatsapp/desktop-source');
const { loadReaderSkill, renderReaderSkill, apiConnectionInfo, DEFAULT_API_PORT } = require('./src/api/reader-skill');
const {vpnOrigin,startReaderGateway,READER_GATEWAY_PORT}=require('./src/api/reader-gateway');
const { createAuditStore, auditEvent, auditRoutes, PAYLOAD_LIMIT } = require('./src/api/api-audit');
// Preserve existing LocalAuth/cache and keychain-backed model settings without copying profiles.
if (app.isPackaged) {
  const support = app.getPath('appData');
  const current = path.join(support, 'ChatsHub');
  const legacy = path.join(support, 'WhatsApp Bridge');
  if (!fs.existsSync(path.join(current, 'config.json')) && fs.existsSync(path.join(legacy, 'config.json'))) app.setPath('userData', legacy);
}
let readerTemplate = null;
try { readerTemplate = loadReaderSkill(app.isPackaged ? process.resourcesPath : __dirname); }
catch { console.warn('[api] 随附 Reader Skill 不可用，其他功能仍可使用。'); }

const browserPreference = () => browserModes.has(config.waBrowser) ? config.waBrowser : 'auto';
const APP_VERSION = require('./package.json').version;
const appearanceModes = new Set(['system', 'light', 'dark']);
const appearanceMode = () => appearanceModes.has(config.appearance) ? config.appearance : 'system';
const validApiPort = (port) => Number.isInteger(port) && port >= 1 && port <= 65535;
const configuredApiPort = () => validApiPort(config.apiPort) ? config.apiPort : DEFAULT_API_PORT;
const currentApiHost = () => liveInfo?.startedAt ? liveInfo.listenHost : config.apiHost || '127.0.0.1';
const currentApiPort = () => liveInfo?.startedAt ? liveInfo.listenPort : configuredApiPort();
const serviceBase = () => apiConnectionInfo(currentApiHost(), currentApiPort()).baseUrl;

let mainWindow = null;
let tray = null;
let service = null;
let serviceState = 'init';
let isQuitting = false;
let token = '';
let config = { token: '', autoLaunch: false };
let configPath = '';
let savedWaProfile = false;
let logPath = '';
let apiAudit;
let logDir = '';
const logBuffer = createLogBuffer();
let liveInfo = null;
let startFailure = null;
let statusRevision = 0;
let logRevision = 0;
let chatsJob = null;
let lifecycleBusy = false;
const exportTasks = new Map();
let exportJob;
let backup, searchIndex;
let exportHistoryPath;
const sourceRegistry = createSourceRegistry({identityKey:()=>config.readerIdentityKey,indexedSearch:(scope,opts)=>searchIndex?.readerSearch(scope,opts)});
const videoTokens = createVideoTokens();
protocol?.registerSchemesAsPrivileged([{ scheme: MEDIA_SCHEME, privileges: { standard: true, stream: true, secure: true, supportFetchAPI: true } }]);
let wechat;
let wechatStorage;
let readerGateway, readerGatewayBusy=false, readerGatewayError='';
const readerGatewayStatus=()=>({ok:true,origin:config.readerVpnOrigin||'',active:!!readerGateway,
  target:`http://127.0.0.1:${READER_GATEWAY_PORT}`,error:readerGatewayError});
async function applyReaderGateway(value){
  if(readerGatewayBusy||isQuitting)return {...readerGatewayStatus(),ok:false,error:'Reader 入口正在切换，请稍候。'};
  const origin=value===''?'':vpnOrigin(value);
  if(origin===null)return {...readerGatewayStatus(),ok:false,error:'请输入 HTTPS 域名，可含端口，但不能包含路径、参数或凭据。'};
  readerGatewayBusy=true;
  const previous=config.readerVpnOrigin;
  try{
    if(readerGateway?.origin!==origin){
      const old=readerGateway;readerGateway=null;
      await old?.close();
      if(origin&&!isQuitting)readerGateway=await startReaderGateway({origin,registry:sourceRegistry,
        token:()=>token,reader:readerTemplate,version:APP_VERSION,audit:apiAudit,auditCapture:()=>config.apiAuditCapture===true});
    }
    config.readerVpnOrigin=origin;saveConfig(true);readerGatewayError='';
    return readerGatewayStatus();
  }catch(e){
    config.readerVpnOrigin=previous;
    await readerGateway?.close();readerGateway=null;
    readerGatewayError=e.code==='EADDRINUSE'?`本机端口 ${READER_GATEWAY_PORT} 已占用。`:'无法启动或保存私有代理入口。';
    return {...readerGatewayStatus(),ok:false};
  }finally{readerGatewayBusy=false;}
}

function serviceErrorMessage(error) {
  return error.code === 'EADDRINUSE'
    ? `端口 ${configuredApiPort()} 已被其他进程占用。请先退出旧版应用 或停止占用端口的本地 API，再重试。可用 lsof -nP -iTCP:${configuredApiPort()} -sTCP:LISTEN 查看占用者。`
    : error.message;
}

function recordStartFailure(error) {
  startFailure = serviceErrorMessage(error);
  liveInfo = null;
  serviceState = 'disconnected';
  publishStatus();
  refreshTray();
}

async function manageService(action) {
  if (lifecycleBusy) return { ok: false, error: '服务正在切换，请稍候。' };
  lifecycleBusy = true;
  try { return await action(); }
  catch (e) {
    startFailure = e.message;
    publishStatus();
    return { ok: false, error: e.message };
  } finally { lifecycleBusy = false; }
}

function push(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function statusSnapshot() {
  const apiAccess = config.apiAccess?.whatsapp?.[config.source === 'desktop' ? 'desktop' : 'web'] === true;
  return {
    ...liveInfo, version: APP_VERSION, webCacheEnabled: config.webCache === true, source: config.source === 'desktop' ? 'desktop' : 'web',
    desktopPath: config.desktopPath || defaultDesktopPath(), listenHost: currentApiHost(), listenPort: currentApiPort(), revision: statusRevision, state: serviceState,
    error: startFailure || liveInfo?.error, startFailure,
    health: { ok: !!liveInfo?.startedAt },
    browser: liveInfo?.browser || { mode: 'unknown' },
    tokenMasked: maskToken(token),
    apiBaseUrl: serviceBase(),
    apiAccess: { whatsapp: apiAccess },
    savedSource: config.source === 'desktop' || savedWaProfile || serviceState === 'ready',
    sessionPath: path.join(app.getPath('userData'), '.wwebjs_auth'),
  };
}

function publishStatus() {
  statusRevision += 1;
  push('bridge:status-update', statusSnapshot());
}

function logSnapshot() { return { revision: logRevision, ...logBuffer.snapshot(), path: logPath }; }

function publishLogs() {
  logRevision += 1;
  push('bridge:logs-update', logSnapshot());
}

function timestamp() {
  // 本地时间（v1.0.0 用 toISOString 是 UTC，界面上差 8 小时）
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function logLine(msg, {detail=false}={}) {
  const line = `[${timestamp()}] ${detail ? '[诊断] ' : ''}${msg}`;
  if (!logBuffer.append(line,{detail,key:msg})) return;
  publishLogs();
  try {
    fs.appendFileSync(logPath, line + '\n');
  } catch (e) {
    // 日志写盘失败不阻塞运行
  }
  console.log(line);
}

function loadConfig() {
  const userData = app.getPath('userData');
  configPath = path.join(userData, 'config.json');
  logDir = path.join(userData, 'logs');
  logPath = path.join(logDir, 'app.log');
  fs.mkdirSync(logDir, { recursive: true });
  try {
    if (fs.existsSync(configPath)) {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
  } catch (e) {
    console.error('读取配置失败，使用默认配置：', e.message);
    config = { token: '', autoLaunch: false };
  }
  if (!config.token) {
    // 首次运行：生成随机 Token（与旧服务的 .env 完全无关）
    config.token = crypto.randomBytes(32).toString('hex');
    saveConfig();
    console.log('[app] 首次运行，已生成新的 API Token（保存在应用配置中）');
  }
  if(!/^[a-f0-9]{64}$/.test(config.readerIdentityKey||'')){
    config.readerIdentityKey=crypto.randomBytes(32).toString('hex');
    saveConfig();
  }
  token = config.token;
  savedWaProfile = fs.existsSync(path.join(userData,'.wwebjs_auth','session-whatsapp-api','Default','IndexedDB'));
  exportHistoryPath = path.join(userData, 'export-tasks.json');
  try {
    for (const task of readExportTasks(exportHistoryPath)) exportTasks.set(task.id, task);
    if ([...exportTasks.values()].some((task) => task.status === 'interrupted')) persistExportTasks();
  } catch { logLine('[export] 无法读取本机导出任务记录'); }
}

function persistExportTasks() {
  try { writeExportTasks(exportHistoryPath, exportTasks.values()); return true; }
  catch { logLine('[export] 无法保存本机导出任务记录'); return false; }
}

function saveConfig(strict = false) {
  try {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  } catch (e) {
    console.error('保存配置失败：', e.message);
    if (strict) throw e;
  }
}

function apiHostCandidates() {
  const out = [{ address: '127.0.0.1', label: '本机回环地址', internal: true }, { address: '0.0.0.0', label: '所有 IPv4 网卡', internal: false }];
  for (const [name, values] of Object.entries(os.networkInterfaces())) {
    for (const value of values || []) {
      if (value.family === 'IPv4' && value.address !== '127.0.0.1') out.push({ address: value.address, label: `${name} · IPv4`, internal: false });
      if (value.family === 'IPv6' && value.address !== '::1') out.push({ address: value.address, label: `${name} · IPv6`, internal: false });
    }
  }
  return [...new Map(out.map((item) => [item.address, item])).values()];
}
function validApiHost(value) {
  const host = typeof value === 'string' ? value.trim() : '';
  return apiHostCandidates().some((item) => item.address === host) || host === '::1' || host === '::';
}
async function testApiHost(host, port) {
  if (!validApiHost(host)) return { ok: false, error: '该地址不是本机可用的监听地址。' };
  if (!validApiPort(port)) return { ok: false, error: '请输入 1–65535 之间的整数端口。' };
  // The running service can occupy the same port during an address change.
  if (liveInfo?.startedAt && port === liveInfo.listenPort) return { ok: true, deferred: host !== liveInfo.listenHost };
  const hosts = ['127.0.0.1', '0.0.0.0', '::1', '::'].includes(host) ? [host] : [host, '127.0.0.1'];
  for (const address of hosts) {
    const failure = await new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', resolve);
      probe.listen({ host: address, port }, () => probe.close(() => resolve(null)));
    });
    if (failure) return { ok: false, error: failure.code === 'EADDRINUSE' ? `端口 ${port} 已被占用。` : failure.message };
  }
  return { ok: true };
}

function maskToken(t) {
  if (!t || t.length < 8) return '******';
  return `${t.slice(0, 4)}…${t.slice(-4)}（共 ${t.length} 位）`;
}

// ---- 本地 HTTP 调用（主进程代界面调本机服务，Token 不进渲染进程） ------------
async function apiFetch(pathname, init) {
  if (!service || !liveInfo?.startedAt || lifecycleBusy) throw new Error('ChatsHub 本地 API 未就绪。');
  const ticket=apiAudit?.ticket('app');
  const res = await fetch(`${serviceBase()}${pathname}`, {
    ...(init || {}),
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init && init.headers ? init.headers : {}),
      ...(ticket ? {'X-ChatsHub-Audit-Ticket':ticket} : {}),
    },
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* 非 JSON（如二维码 PNG）时 data 为空 */ }
  return { status: res.status, ok: res.ok, data, raw: text };
}

// ---- 窗口 -------------------------------------------------------------------
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1020,
    height: 740,
    minWidth: 880,
    minHeight: 620,
    title: 'ChatsHub',
    ...(process.platform === 'darwin' ? {
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 9, y: 10 },
    } : {}),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1f' : '#ffffff',
    alwaysOnTop: false,
    fullscreenable: true,
    simpleFullscreen: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('close', (event) => {
    // 点关闭按钮时收到托盘继续后台运行；真正退出走托盘菜单或界面上的退出按钮
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

function showWindow() {
  if (isQuitting) return;
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function reopenWindowOnActivate() {
  if (!mainWindow || mainWindow.isMinimized() || !mainWindow.isVisible()) showWindow();
}

// ---- 托盘 -------------------------------------------------------------------
function loadBrandImage(filename) {
  const candidates = [
    path.join(process.resourcesPath, filename), // 打包后
    path.join(__dirname, 'build', filename),   // 开发态
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const img = nativeImage.createFromPath(p);
        if (!img.isEmpty()) return img;
      }
    } catch (e) { /* 继续试下一个 */ }
  }
  return nativeImage.createEmpty();
}

function getTrayIcon() {
  // macOS tints the template against the actual menu bar, independently of
  // the application's theme (e.g. light ChatsHub on a dark desktop).
  const img = loadBrandImage('tray.png');
  if (process.platform === 'darwin' && !img.isEmpty()) img.setTemplateImage(true);
  return img;
}

function syncDockIcon() {
  if (!app.dock) return;
  const img = loadBrandImage(nativeTheme.shouldUseDarkColors ? 'dock-dark.png' : 'dock-light.png');
  if (!img.isEmpty()) app.dock.setIcon(img);
}

function stateLabel(s) {
  return { init: '启动中', qr: '等待扫码', authenticated: '已认证', ready: '已连接', disconnected: '已断开', auth_failure: '认证失败' }[s] || s;
}

function buildTrayMenu() {
  const autoLaunch = app.getLoginItemSettings().openAtLogin;
  return Menu.buildFromTemplate([
    { label: `状态：${stateLabel(serviceState)}`, enabled: false },
    { type: 'separator' },
    { label: '打开窗口', click: showWindow },
    {
      label: '重启服务',
      click: async () => {
        logLine('[app] 通过托盘重启服务');
        await manageService(restartService);
      },
    },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: autoLaunch,
      click: (item) => setAutoLaunch(item.checked),
    },
    { type: 'separator' },
    {
      label: '退出',
      click: async () => { await quitApp(); },
    },
  ]);
}

function refreshTray() {
  if (!tray) return;
  tray.setContextMenu(buildTrayMenu());
  tray.setToolTip(`ChatsHub — ${stateLabel(serviceState)}`);
}

function createTray() {
  tray = new Tray(getTrayIcon());
  tray.setToolTip('ChatsHub');
  tray.on('click', showWindow);
  refreshTray();
}

// ---- 服务生命周期 ------------------------------------------------------------
async function startBridgeService({ strictHost = false } = {}) {
  startFailure = null;
  let starting = true;
  const configuredHost = config.apiHost || '127.0.0.1';
  if (!validApiHost(configuredHost)) {
    if (strictHost) throw new Error('所选网卡地址已不可用。');
    config.apiHost = '127.0.0.1';
    logLine(`[api] 配置的监听地址不可用：${configuredHost}，已回退到 127.0.0.1`);
  }
  service = await startService({
    port: configuredApiPort(),
    sourceRegistry,
    token,
    reader: readerTemplate,
    audit: apiAudit,
    auditCapture: () => config.apiAuditCapture===true,
    source: config.source,
    browserPreference: browserPreference(),
    desktopPath: config.desktopPath,
    voiceResources:app.isPackaged?path.join(process.resourcesPath,'wechat-runtime'):path.join(__dirname,'build','wechat-runtime'),
    webCache: config.webCache === true,
    apiAccess: () => config.apiAccess?.whatsapp?.[config.source === 'desktop' ? 'desktop' : 'web'] === true,
    listenHost: config.apiHost,
    userDataPath: app.getPath('userData'),
    log: logLine,
    onUpdate: (info) => {
      if (starting && info.state === 'ready') return;
      liveInfo = info;
      if (info.state === 'ready' && config.source !== 'desktop') savedWaProfile = true;
      if (serviceState !== info.state) {
        serviceState = info.state;
        backup?.wake();
        refreshTray();
      }
      publishStatus();
    },
    onChatsChanged: (event) => {
      if (serviceState === 'ready') push('bridge:chats-invalidated', event);
      for(const id of event.chatIds||[])searchIndex?.invalidate('whatsapp',id);
      searchIndex?.wake();
    },
  });
  starting = false;
  liveInfo = service.getInfo();
  serviceState = service.getState();
  publishStatus();
  refreshTray();
}

function changeApiListener(host, port) {
  return manageService(async () => {
    const next = typeof host === 'string' ? host.trim() : '';
    const tested = await testApiHost(next, port);
    if (!tested.ok) return tested;
    if (service && next === liveInfo?.listenHost && port === liveInfo?.listenPort) return { ok: true, host: next, port, unchanged: true };
    const previous = config;
    try {
      if (service) await service.stop();
      service = null;
      liveInfo = null;
      config = { ...previous, apiHost: next, apiPort: port };
      await startBridgeService({ strictHost: true });
      saveConfig(true);
      return { ok: true, host: config.apiHost, port };
    } catch (error) {
      await service?.stop().catch(() => {});
      service = null;
      liveInfo = null;
      config = previous;
      try { await startBridgeService(); }
      catch (restoreError) { recordStartFailure(restoreError); }
      return { ok: false, error: `监听设置未保存：${error.message}` };
    }
  });
}

async function restartService() {
  startFailure = null;
  try {
    if (service) await service.restart();
    else await startBridgeService();
    serviceState = service.getState();
    refreshTray();
    return { ok: true, state: serviceState };
  } catch (e) {
    recordStartFailure(e);
    logLine(`[app] 重启服务失败：${e.message}`);
    return { ok: false, error: startFailure };
  }
}

async function switchDataSource(source, filename) {
  if (source !== 'web' && source !== 'desktop') return { ok: false, error: '无效的数据来源' };
  return manageService(async () => {
    const previous = config;
    if (service) await service.stop();
    service = null;
    config = { ...previous, source, ...(filename ? { desktopPath: filename } : {}) };
    try {
      await startBridgeService();
    } catch (e) {
      logLine(`[app] 切换数据来源失败：${e.message}`);
      config = previous;
      const reason = serviceErrorMessage(e);
      try {
        await startBridgeService();
        const restored = serviceState === 'disconnected' ? '已切回原数据来源，但原来源尚未就绪。' : '已切回原数据来源。';
        return { ok: false, error: `${reason} ${restored}` };
      } catch (restoreError) {
        logLine(`[app] 恢复原数据来源失败：${restoreError.message}`);
        recordStartFailure(restoreError);
        return { ok: false, error: `${reason} 已保留原数据来源设置，但服务尚未恢复。` };
      }
    }
    saveConfig();
    return { ok: true };
  });
}

function setAutoLaunch(enabled) {
  app.setLoginItemSettings({ openAtLogin: enabled, openAsHidden: true });
  config.autoLaunch = enabled;
  saveConfig();
  logLine(`[app] 开机自启：${enabled ? '已开启' : '已关闭'}`);
  refreshTray();
  return app.getLoginItemSettings().openAtLogin;
}

let discardAppUpdate;
async function quitApp() {
  if(isQuitting)return;
  isQuitting = true;
  logLine('[app] 正在退出…');
  await readerGateway?.close();
  await searchIndex?.stop().catch(()=>{});
  await backup?.stop().catch(() => {});
  const job = exportJob;
  if (job && job.task.status !== 'choosing') {
    job.controller.abort();
    await job.finished;
  }
  await wechat?.stop().catch(() => {});
  try {
    if (service) await service.stop();
  } catch (e) {
    logLine(`[app] 停止服务时出错：${e.message}`);
  }
  await Promise.race([apiAudit?.close().catch(() => {}), new Promise(resolve=>{ const timer=setTimeout(resolve,1200); timer.unref?.(); })]);
  await discardAppUpdate?.().catch(()=>{});
  app.quit();
}

// ---- Token 重新生成：换 Token 后重启服务，让新 Token 立即生效 --------------
async function regenerateToken() {
  const newToken = crypto.randomBytes(32).toString('hex');
  config.token = newToken;
  token = newToken;
  saveConfig();
  logLine('[app] API Token 已重新生成，正在重启服务以生效…');
  try {
    if (service) await service.stop();
  } catch (e) {
    logLine(`[app] 停止旧服务失败：${e.message}`);
  }
  serviceState = 'init';
  refreshTray();
  try {
    await startBridgeService();
    logLine('[app] 服务已重启，新 Token 已生效，旧 Token 已失效');
    return { ok: true, tokenMasked: maskToken(token) };
  } catch (e) {
    recordStartFailure(e);
    logLine(`[app] 服务重启失败：${e.message}`);
    return { ok: false, error: startFailure };
  }
}

// ---- 登出并清除会话：删掉 .wwebjs_auth，重启后需重新扫码 --------------------
async function logoutAndClearSession() {
  if (config.source === 'desktop') return { ok: false, error: '本地模式不会修改 WhatsApp Desktop 登录数据。' };
  try {
    if (service) await service.stop();
  } catch (e) {
    logLine(`[app] 停止服务失败：${e.message}`);
  }
  const sessionDir = path.join(app.getPath('userData'), '.wwebjs_auth');
  try {
    fs.rmSync(sessionDir, { recursive: true, force: true });
    savedWaProfile = false;
    logLine('[app] 已清除 WhatsApp 登录会话，重启后需重新扫码');
  } catch (e) {
    logLine(`[app] 清除会话失败：${e.message}`);
    return { ok: false, error: e.message };
  }
  serviceState = 'init';
  refreshTray();
  try {
    await startBridgeService();
    return { ok: true };
  } catch (e) {
    recordStartFailure(e);
    logLine(`[app] 服务重启失败：${e.message}`);
    return { ok: false, error: startFailure };
  }
}

// ---- API 接口测试：主进程代界面调本机接口，Token 不进渲染进程 --------------
async function testApi(input) {
  try {
    const { method,path,body,public:open } = buildCatalogRequest(input);
    if (!service || !liveInfo?.startedAt || lifecycleBusy) throw new Error('ChatsHub 本地 API 未就绪。');
    const start=performance.now();
    const ticket=apiAudit?.ticket();
    const res=await fetch(`${serviceBase()}${path}`,{
      method,body,redirect:'error',signal:AbortSignal.timeout(20000),
      headers:{ ...(open ? {} : {Authorization:`Bearer ${token}`}), ...(body ? {'Content-Type':'application/json'} : {}), ...(ticket ? {'X-ChatsHub-Audit-Ticket':ticket} : {}) },
    });
    const kind=res.headers.get('content-type') || '';
    const reader=res.body?.getReader();
    const chunks=[];
    const imageMime=res.ok&&input?.id==='image-evidence'&&/^image\/(png|jpeg|gif|webp|avif)$/.test(kind)?kind:null;
    const max=imageMime?8*1024*1024:80*1024;
    let size=0,truncated=false;
    try {
      if (reader) for (;;) {
        const {done,value}=await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value.subarray(0,max-size))); size+=value.length;
        if (size > max) { truncated=true; await reader.cancel().catch(()=>{}); break; }
      }
    } finally { reader?.releaseLock(); }
    const bytes=Buffer.concat(chunks);
    const image=imageMime&&!truncated&&bytes.length?`data:${imageMime};base64,${bytes.toString('base64')}`:null;
    let result=imageMime?`${kind} · ${size.toLocaleString('zh-CN')} B`:bytes.toString('utf8');
    if (!truncated && kind.includes('application/json')) { try { result=JSON.stringify(JSON.parse(result),null,2); } catch {} }
    return {ok:res.ok,status:res.status,kind,body:result,image,imageQuality:res.headers.get('x-chatshub-image-quality'),truncated,elapsed:Math.round(performance.now()-start),nextOffset:res.headers.get('x-chatshub-next-offset'),requestId:res.headers.get('x-chatshub-request-id')};
  } catch(error) { return {ok:false,status:0,summary:error.name === 'TimeoutError' ? '本机 API 请求超时。' : error instanceof SyntaxError ? 'JSON 格式不正确。' : error.message}; }
}

// ---- IPC --------------------------------------------------------------------
function registerIpc() {
  const {createUpdateChecker}=require('./src/shared/release-updates');
  const {createUpdateDownloader}=require('./src/shared/update-download');
  const {createMacUpdateInstaller}=require('./src/shared/update-install');
  const supported=app.isPackaged&&process.platform==='darwin'&&process.arch==='arm64';
  const updates=createUpdateChecker({version:APP_VERSION,supported});
  const resultPath=path.join(app.getPath('userData'),'app-update-result');
  let restartWarning=null, restarting=false;
  try{
    const value=fs.readFileSync(resultPath,'utf8').trim();
    if(['swap','timeout','launch'].includes(value))restartWarning=value;
    fs.unlinkSync(resultPath);
  }catch{}
  const macInstaller=createMacUpdateInstaller({execPath:process.execPath,resultPath,
    swapPath:path.join(process.resourcesPath,'wechat-runtime','update-swap')});
  let offered=null;
  const installer=createUpdateDownloader({temp:app.getPath('temp'),preflight:macInstaller.preflight,prepare:macInstaller.prepare,
    emit:state=>push('bridge:update-download-state',state)});
  discardAppUpdate=async()=>{await installer.stop();await macInstaller.discard();};
  const view=()=>({...updates.state(),update:offered,download:installer.state(),restartWarning});
  const updateRequestAllowed=event=>!!mainWindow&&!mainWindow.isDestroyed()&&event.sender===mainWindow.webContents&&
    !!event.senderFrame&&event.senderFrame===mainWindow.webContents.mainFrame;
  async function checkUpdate(options){
    if(isQuitting)return view();
    const state=await updates.check(options);
    if(!['downloading','verifying','preparing','ready'].includes(installer.state().status))offered=state.update;
    const snapshot=view();
    push('bridge:update-available-state',snapshot);
    // Discovery is read-only; only the explicit user download IPC starts a transfer.
    return snapshot;
  }
  if(supported){
    const foreground=()=>void checkUpdate({foreground:true});
    setTimeout(()=>void checkUpdate(),2500).unref();
    setInterval(()=>void checkUpdate(),5*60*1000).unref();
    powerMonitor.on('resume',foreground);
    app.on('browser-window-focus',(_event,window)=>{if(window===mainWindow)foreground();});
  }
  ipcMain.handle('bridge:update-state',event=>updateRequestAllowed(event)?view():null);
  ipcMain.handle('bridge:update-check',(event,manual)=>updateRequestAllowed(event)?checkUpdate({manual:manual===true}):null);
  ipcMain.handle('bridge:update-download',(event,version)=>{
    if(!updateRequestAllowed(event)||!offered||offered.version!==version||isQuitting)return null;
    restartWarning=null;
    return installer.start(offered);
  });
  ipcMain.handle('bridge:update-restart',async(event,version)=>{
    if(!updateRequestAllowed(event)||restarting||isQuitting||offered?.version!==version||installer.state().status!=='ready')return {ok:false};
    if(lifecycleBusy||runningTaskCount())return {ok:false,error:'busy'};
    restarting=true;
    if(!await macInstaller.restart(version)){restarting=false;return {ok:false,error:'launch'};}
    setImmediate(()=>void quitApp());
    return {ok:true};
  });
  ipcMain.handle('bridge:update-open',async(event,kind)=>{
    if(!updateRequestAllowed(event)||!offered||!['release','download'].includes(kind))return false;
    try{await shell.openExternal(kind==='download'?offered.downloadUrl:offered.releaseUrl);return true;}catch{return false;}
  });
  let summary;
  const runningTaskCount=()=>Number(!!exportJob&&exportJob.task.status!=='choosing')+Number(!!backup?.isRunning())+Number(!!summary?.isRunning());
  let lastTaskCount;
  function publishTaskCount(){
    const count=runningTaskCount();
    if(count!==lastTaskCount){lastTaskCount=count;push('bridge:task-count-changed',count);}
  }
  ipcMain.handle('bridge:task-count',runningTaskCount);
  const store = (() => {
    try { return openModelStore(path.join(app.getPath('userData'), 'summary-models.json'), safeStorage); }
    catch (error) { return new Proxy({}, { get: () => () => { throw error; } }); }
  })();
  const storageResources=app.isPackaged?path.join(process.resourcesPath,'wechat-runtime'):path.join(__dirname,'build','wechat-runtime');
  const intelligence=createStorageIntelligence({store:()=>store,vision:path.join(storageResources,'storage-vision'),dialog,window:()=>mainWindow,
    configGet:()=>config.storageIntelligence,configSave:(next)=>{const before=config.storageIntelligence;config.storageIntelligence=next;
      try{saveConfig(true);}catch(error){config.storageIntelligence=before;throw error;}}});
  ipcMain.handle('bridge:storage-ai-settings',(event,input)=>{
    if(!event.senderFrame||event.sender!==mainWindow?.webContents||event.senderFrame!==event.sender.mainFrame)return {ok:false};
    try{return {ok:true,config:input?intelligence.save(input):intelligence.config(),models:store.list().models.filter(m=>m.tested)};}
    catch{return {ok:false,error:'未能保存 AI 能力设置，请先测试模型连接。'};}
  });
  const stickers = createWechatStickerService(path.join(app.getPath('userData'),'wechat-stickers'));
  wechat = registerWechat({ ipcMain, dialog, shell, window: () => mainWindow, registry: sourceRegistry,
    onShareChange: (enabled) => auditEvent(apiAudit,enabled?'share-enabled':'share-disabled',{provider:'wechat'}),
    videos: videoTokens,
    stickers,
    validateMediaSample: (url) => !nativeImage.createFromDataURL(url).isEmpty(),
    mediaCredentials: openWechatMediaCredentials(path.join(app.getPath('userData'), 'wechat-media-keys'), safeStorage),
    onSearchProgress: (event) => push('bridge:wx-search-progress', event),
    onStatus: (event) => { wechatStorage?.revoke(); push('bridge:wx-status-changed', event); backup?.wake(); },
    onChange:event=>{push('bridge:wx-data-changed',event);searchIndex?.invalidate('wechat',event.chatId);searchIndex?.wake();},
    credentials: openWechatCredentials(path.join(app.getPath('userData'), 'wechat-connection.json'), safeStorage),
    resources: app.isPackaged ? path.join(process.resourcesPath, 'wechat-runtime') : path.join(__dirname, 'build', 'wechat-runtime') });
  const archiveSource = (provider) => {
    if (provider === 'wechat') {
      const {service:wx,readyAt,account}=wechat.current();
      if(!wx?.supportsArchive||!readyAt||!account)return null;
      return {account,connection:readyAt,
        list:async()=>{const result=await wx.conversations('all',0,{refresh:true});if(!result.ok)throw new Error('无法读取微信会话。');return result.chats;},
        open:(id,opts)=>{const scan=wx.openExport(id,{...opts,backup:true});return {...scan,media:row=>scan.media(row,stickers),coverage:scanned=>scan.checkCoverage({scanned})};}};
    }
    if(provider!=='whatsapp'||liveInfo?.source!=='desktop'||!liveInfo?.readyAt||serviceState!=='ready')return null;
    const local=service?.backupDesktop?.(), account=local?.getAccount()?.wid;
    if(!local||!account)return null;
    return {account,connection:liveInfo.readyAt,list:async()=>(await local.listChats('all',{metadataOnly:true})).chats,
      open:(id,{from,until,signal})=>({
        countArchiveRows:()=>local.countArchiveRows(id,{from,until}),
        async *pages(){
          const chat=await local.conversationExists(id);
          if(!chat)throw new Error('WhatsApp Desktop 会话已不可读取。');
          let cursor=null;
          do{signal.throwIfAborted();const result=await local.archivePage(id,{from,until},cursor);signal.throwIfAborted();
            if(result.cursor&&cursor&&result.cursor.date===cursor.date&&result.cursor.mid===cursor.mid)throw new Error('WhatsApp Desktop 分页未能继续。');
            yield result.messages;cursor=result.cursor;
          }while(cursor);
        },coverage:async scanned=>{
          const complete=await local.countArchiveRows(id,{from,until})===scanned;
          return {complete,reason:complete?'仅覆盖当前 WhatsApp Desktop 的本机可读范围。':'消息计数与实际扫描不同，覆盖范围待核对。'};
        },media:async row=>{
          if(!row.archiveFile)throw new Error('media_reference_missing');
          const asset=await local.archiveMedia(row.archiveFile,{document:row.category==='document'});
          if(!asset)throw new Error('media_file_missing');
          return asset;
        },avatarFor:row=>local.archiveAvatar(row),close:async()=>{},
      })};
  };
  backup=registerBackup({ipcMain,window:()=>mainWindow,dialog,shell,home:app.getPath('userData'),sourceFor:archiveSource,
    foregroundBusy:()=>!!exportJob,notify:()=>{push('bridge:backup-change',{});publishTaskCount();},isBlockedPath:dir=>{
      const roots=[wechat.current().service?.mediaAccount?.(),service?.backupDesktop?.()?.mediaRoot?.(),path.join(app.getPath('home'),'Library','Containers'),path.join(app.getPath('home'),'Library','Group Containers')].filter(Boolean);
      return roots.some(root=>{const rel=path.relative(root,dir);return !rel||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));});
    }});
  const knownWechatIndexes=new WeakSet();
  searchIndex=registerSearchIndex({ipcMain,window:()=>mainWindow,home:app.getPath('userData'),busy:()=>!!exportJob||backup?.isRunning(),
    notify:()=>push('bridge:search-index-state',{}),discover:async()=>{
      const rows=[];
      const {service:wx,account,readyAt}=wechat.current();
      if(wx?.supportsArchive&&account&&readyAt)rows.push({provider:'wechat',kind:'local',account,connection:readyAt,label:'微信',
        current:()=>wechat.current().service===wx&&wechat.current().readyAt===readyAt,
        list:async()=>{const result=await wx.readerConversations({names:!knownWechatIndexes.has(wx),through:200});if(!result.ok)throw new Error('微信会话不可读');knownWechatIndexes.add(wx);return result.chats;},
        read:async(id,{cursor,from,until})=>{
          const page=await wx.messages(id,64,cursor?.offset||0,{range:{from,until},anchor:cursor?.anchor||null});
          if(!page.ok)throw new Error('微信消息不可读');
          return {rows:page.messages.map(m=>({...m,filename:m.attachment?.name})),cursor:page.nextOffset==null?null:{offset:page.nextOffset,anchor:page.nextAnchor||null}};
        }});
      const wa=service?.searchIndexSource?.();if(wa)rows.push(wa);
      rows.push(...await backup.searchIndexSources());
      return rows;
    }});
  powerMonitor.on('resume',searchIndex.wake);
  powerMonitor.on('resume',backup.wake);
  wechatStorage = registerStorage({ipcMain,dialog,shell,videos:videoTokens,window:()=>mainWindow,connection:()=>wechat.current(),
    page:path.join(__dirname,'renderer','index.html'),home:app.getPath('userData'),
    helper:path.join(app.isPackaged ? path.join(process.resourcesPath,'wechat-runtime') : path.join(__dirname,'build','wechat-runtime'),'wechat-storage'),
    intelligence,imageFingerprint:(bytes)=>{
      const image=nativeImage.createFromBuffer(bytes);
      return image.isEmpty()?null:fingerprint(image.resize({width:9,height:8}).toBitmap());
    },thumbnailImage:(url,limit=1600)=>{
      const image=nativeImage.createFromDataURL(url), {width,height}=image.getSize();
      if(!width||!height)return null;
      return (Math.max(width,height)>limit?image.resize(width>=height?{width:limit}:{height:limit}):image).toPNG();
    },
    nativeThumbnail:async(file,limit)=>{
      if(process.platform!=='darwin'||!nativeImage.createThumbnailFromPath)return null;
      let timer;
      try{
        const image=await Promise.race([
          nativeImage.createThumbnailFromPath(file,{width:limit,height:limit}),
          new Promise(resolve=>{timer=setTimeout(()=>resolve(null),3500);timer.unref?.();}),
        ]);
        return image&&!image.isEmpty()?image.toPNG():null;
      }finally{clearTimeout(timer);}
    },
    validateImage:(url)=>!nativeImage.createFromDataURL(url).isEmpty(),notify:(event)=>{
      if(event.phase==='error')logLine(`[storage] 扫描失败 · ${event.step||'prepare'} · ${event.code} · 已盘点 ${event.count||0} 项 · 跳过 ${event.skipped||0} 项 · ${Math.round((event.endedAt-event.startedAt)/1000)} 秒`);
      if(event.phase==='done')logLine(`[storage] 扫描完成 · ${event.count||0} 项 · 核验 ${event.checked||0} 项 · 跳过 ${event.skipped||0} 项 · ${Math.round((event.endedAt-event.startedAt)/1000)} 秒`);
      if(event.phase==='trash-result'){
        const detail=event.failures.map(f=>`${f.step}/${f.reason}${f.cause!==f.reason?`(${f.cause})`:''} × ${f.count}`).join('，');
        logLine(`[storage] 清理 ${event.diagnosticId} · 移入 ${event.totals.moved} · 未移动 ${event.totals.failed} · 未执行 ${event.totals.unprocessed}${detail?` · ${detail}`:''}`);
      }
      push('bridge:wx-storage-progress',event);
    }});
  ipcMain.handle('bridge:get-status', statusSnapshot);
  ipcMain.handle('bridge:set-source', (_event, source) => switchDataSource(source));
  ipcMain.handle('bridge:choose-desktop-db', async () => {
    const selection = await dialog.showOpenDialog(mainWindow, {
      title: '选择你有权读取的 WhatsApp 数据库', properties: ['openFile'],
      filters: [{ name: 'SQLite', extensions: ['sqlite', 'sqlite3', 'db'] }],
    });
    if (selection.canceled || !selection.filePaths[0]) return { canceled: true };
    return switchDataSource('desktop', selection.filePaths[0]);
  });
  ipcMain.handle('bridge:use-default-desktop-db', () => switchDataSource('desktop', defaultDesktopPath()));
  ipcMain.handle('bridge:probe-desktop', async () => {
    if (!service?.probeDesktop) return { ok: false, error: '当前不是 Desktop 数据源' };
    return service.probeDesktop();
  });
  ipcMain.handle('bridge:open-full-disk-access', async () => {
    const url = 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles';
    try{await shell.openExternal(url);return {ok:true};}
    catch{return {ok:false,error:'请手动打开「系统设置 → 隐私与安全性 → 完全磁盘访问权限」。'};}
  });
  ipcMain.handle('bridge:api-sources', async () => {
    const localAccess = () => {
      const wx = wechat.status(), wa = statusSnapshot();
      return [
        { provider: 'whatsapp', mode: wa.source, connected: wa.state === 'ready', shared: wa.apiAccess.whatsapp },
        { provider: 'wechat', mode: 'local', connected: wx.connected, shared: wx.shared },
      ];
    };
    try {
      const result = await apiFetch('/api/v2/status', { signal: AbortSignal.timeout(3000) });
      if (result.ok) return { ok: true, sources: result.data?.sources || [], access: localAccess() };
    } catch { /* Still show the local authorization state if HTTP is offline. */ }
    return { ok: false, sources: [], access: localAccess() };
  });
  ipcMain.handle('bridge:get-reader-skill', () => {
    if (!readerTemplate) return { ok: false };
    return { ok: true, ...renderReaderSkill(readerTemplate, currentApiHost(), currentApiPort()),
      listenAddress:apiConnectionInfo(currentApiHost(),currentApiPort()).listenAddress };
  });
  const readerRequestAllowed=event=>mainWindow&&!mainWindow.isDestroyed()&&event.sender===mainWindow.webContents&&
    !!event.senderFrame&&event.senderFrame===mainWindow.webContents.mainFrame;
  ipcMain.handle('bridge:reader-vpn-status',event=>readerRequestAllowed(event)?readerGatewayStatus():null);
  ipcMain.handle('bridge:reader-vpn-save',(event,value)=>readerRequestAllowed(event)?applyReaderGateway(value):null);
  ipcMain.handle('bridge:api-host-options', () => ({
    ok: true, host: config.apiHost || '127.0.0.1', port: configuredApiPort(), candidates: apiHostCandidates(),
  }));
  ipcMain.handle('bridge:test-api-host', (_event, host, port) => testApiHost(host, port));
  ipcMain.handle('bridge:set-api-host', async (_event, host, port) => {
    const result=await changeApiListener(host,port);
    if (!result.unchanged) auditEvent(apiAudit,'listener-changed',{host,port,ok:result.ok});
    return result;
  });
  ipcMain.handle('bridge:set-whatsapp-api-access', (_event, enabled) => {
    const mode = config.source === 'desktop' ? 'desktop' : 'web';
    config.apiAccess ||= { whatsapp: {} };
    config.apiAccess.whatsapp ||= {};
    const previous = config.apiAccess.whatsapp[mode] === true;
    config.apiAccess.whatsapp[mode] = enabled === true;
    saveConfig();
    service?.setApiAccess?.(enabled === true);
    if (previous !== (enabled===true)) auditEvent(apiAudit,enabled===true?'share-enabled':'share-disabled',{provider:'whatsapp',mode});
    publishStatus();
    return { ok: true, shared: enabled === true, mode };
  });

  ipcMain.handle('bridge:get-chats', async (_event, refresh, live) => {
    if (!service || serviceState !== 'ready') return { ok: false, error: 'whatsapp_not_ready' };
    const source = service;
    const readyAt = liveInfo?.readyAt;
    if (chatsJob?.source === source && chatsJob.readyAt === readyAt) {
      if (!refresh || chatsJob.refresh) return chatsJob.promise;
      await chatsJob.promise;
      if (service !== source || liveInfo?.readyAt !== readyAt) return { ok: false, error: 'source_changed' };
    }
    const job = { source, readyAt, refresh: !!refresh, promise: null };
    chatsJob = job;
    job.promise = source.readChats('all', (event) => {
      if (live!==true && service === source && serviceState === 'ready' && liveInfo?.readyAt === readyAt) {
        push('bridge:chats-progress', { ...event, readyAt });
      }
    }, { preferCache: !refresh && live!==true, liveIndex:live===true });
    try {
      const result = await job.promise;
      return service === source && serviceState === 'ready' && liveInfo?.readyAt === readyAt ? result : { ok: false, error: 'source_changed' };
    }
    finally { if (chatsJob === job) chatsJob = null; }
  });

  ipcMain.handle('bridge:get-messages', async (_event, chatId, limit, offset, live) => {
    try {
      const requestedLimit = limit === 'all' ? 'all' : Math.min(Math.max(Number(limit) || 200, 1), 500);
      const source = service, readyAt = liveInfo?.readyAt;
      if (typeof chatId !== 'string' || !source || serviceState !== 'ready') return { ok: false, error: 'whatsapp_not_ready' };
      if ((offset !== undefined || live===true) &&
          ((offset!==undefined&&(!Number.isSafeInteger(offset) || offset < 0 || offset > 100000)) || requestedLimit === 'all')) return { ok: false, error: 'invalid_offset' };
      const data = await source.readMessages(chatId, requestedLimit, { historyOffset: offset ?? null, recentOnly:live===true });
      return service === source && serviceState === 'ready' && liveInfo?.readyAt === readyAt ? data : { ok: false, error: 'source_changed' };
    } catch (e) {
      return { ok: false, error: browserReadError(e) || '无法读取会话。' };
    }
  });

  ipcMain.handle('bridge:cached-thread', async (_event, id) => {
    if (typeof id !== 'string' || id.length > 256) return [];
    return service?.cachedThread(id) || [];
  });
  ipcMain.handle('bridge:workspace-search', async (_event, input) => {
    const source = service, readyAt = liveInfo?.readyAt;
    const f = filters(input);
    if (f.from && f.until && f.from >= f.until) return { ok: false, error: '结束日期不能早于开始日期。' };
    try {
      const result = await source?.workspaceSearch(f);
      if (result && source === service && serviceState === 'ready' && readyAt === liveInfo?.readyAt) return result;
      return { ok: false, error: '当前来源未就绪，或已发生切换。' };
    } catch { return { ok: false, error: '读取搜索索引失败，请稍后重试。' }; }
  });
  summary = registerSummary({ ipcMain, store, history:createSummaryHistory(path.join(app.getPath('userData'),'summary-history.bin'),safeStorage),
    currentSource: (provider) => provider === 'wechat' ? wechat.current() : ({ service: serviceState === 'ready' ? service : null, readyAt: liveInfo?.readyAt, account: liveInfo?.me?.wid, mode:liveInfo?.source }),
    notify: (event) => { push('bridge:summary-progress',event);publishTaskCount(); },
    confirm: async ({ model, scope }) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      const day = (ts) => new Date(ts * 1000).toLocaleDateString('zh-CN');
      const span = scope.first ? `${day(scope.first)} 至 ${day(scope.last)}` : '无可用日期';
      const remote = model.type !== 'ollama';
      const route = connectionRoute(model);
      const result = await dialog.showMessageBox(mainWindow, { type: 'warning', title: '确认摘要范围',
        message: remote ? '确认将聊天文本发送给外部模型？' : '本次仅能总结部分记录，是否继续？',
        detail: `${model.name} / ${model.model}\n目标：${route.base}${route.endpoint}\n范围：${scope.count} 条文本（${span}${scope.undated ? `；${scope.undated} 条无日期` : ''}），${scope.batches} 批\n来源：${scope.boundary}${scope.reason ? `\n${scope.reason}` : ''}\n不发送附件原件。`,
        buttons: ['取消', remote ? '发送并生成' : '生成部分摘要'], defaultId: 0, cancelId: 0, noLink: true });
      return result.response === 1;
    },
  });
  const scopedThreadRequest = (handler, error) => async (_event, input) => {
    const { chatId, id, readyAt } = input || {}, source = service;
    const valid = (v) => typeof v === 'string' && v.length > 0 && v.length <= 512;
    const sameSource = () => !!source && source === service && serviceState === 'ready' && readyAt === liveInfo?.readyAt;
    if (!sameSource() || !valid(chatId) || !valid(id)) return { ok: false, error: '会话来源已变更，请重新打开。' };
    try {
      const result = await handler(source, chatId, id, input);
      return sameSource() ? result : { ok: false, error: '会话来源已变更，请重新打开。' };
    } catch { return { ok: false, error }; }
  };
  ipcMain.handle('bridge:wx-summary-context', (_event, input) => {
    if (!input?.connectionId || wechat.current().readyAt !== input.connectionId) return { ok: false };
    return summary.context(input.refId, input.chatId, input.id, 'wechat') || { ok: false };
  });
  ipcMain.handle('bridge:message-context', scopedThreadRequest((s, chat, id, input) => summary.context(input.refId, chat, id) || s.messageContext(chat, id), '无法读取原文，请稍后重试。'));
  ipcMain.handle('bridge:read-image', scopedThreadRequest(async (s, chat, id) => {
    const url = await s.readImage(chat, id);
    return url ? { ok: true, url } : { ok: false, error: '图片已不可用或超出预览大小。' };
  }, '图片暂未取到，请稍后重试。'));
  ipcMain.handle('bridge:web-cache', (_event, action) => {
    if (!['enable', 'disable', 'clear'].includes(action)) return { ok: false, error: '无效操作' };
    return manageService(async () => {
      if (action === 'clear' && (!service || config.source === 'desktop')) {
        // The Desktop provider cannot hold a Web cache handle.
        await fs.promises.rm(path.join(app.getPath('userData'), 'web-cache'), { recursive: true, force: true });
      } else await service?.setWebCache(action === 'enable', action === 'clear');
      config.webCache = action === 'enable';
      saveConfig();
      if(action==='clear')await searchIndex?.clearWeb();
      publishStatus();
      return { ok: true };
    });
  });
  const exportTaskView = (task) => ({
    id: task.id, provider: task.provider, chatId: task.chatId, title: task.title || '会话档案',
    format: task.format, zip: task.zip === true, destination: task.destination || null,
    range: Number.isSafeInteger(task.from) && Number.isSafeInteger(task.until) ? { from: task.from, until: task.until } : task.retry ? { from: task.retry.from, until: task.retry.until } : null,
    status: task.status, stage: task.stage || 'reading', phase: task.phase || 'reading', detail: task.detail || '',
    done: task.processed || 0, processed: task.processed || 0, total: task.total || 0, percent: task.percent || 0,
    startedAt: task.startedAt, updatedAt: task.updatedAt, finishedAt: task.finishedAt || null,
    count: task.count || 0, included: task.included || 0, missing: task.missing || 0,
    error: task.error || null, canRetry: !!task.retry, indeterminate: task.indeterminate === true, written: task.written || 0,
    runStartedAt: task.runStartedAt || null, durationMs: task.durationMs ?? null,
    phasePercent: task.phasePercent ?? null, remainingMs: task.remainingMs ?? null,
    stagedBytes: task.stagedBytes ?? null, archiveBytes: task.archiveBytes ?? null, outputBytes: task.outputBytes ?? null,
    estimatedBytes: task.estimatedBytes ?? null, estimatePartial: task.estimatePartial === true,
  });
  const publishExportTask = (task, event = {}) => {
    const phase = event.phase || ({ messages: 'reading', parse: 'parsing', media: 'media', document: 'writing', compress: 'compressing', complete: 'completed' }[event.stage] || event.stage);
    task.stage = event.stage || phase;
    task.phase = phase;
    task.processed = Number.isFinite(event.processed) ? event.processed : (event.done || 0);
    task.total = Number.isFinite(event.total) ? event.total : (event.total || 0);
    task.indeterminate = event.indeterminate === true;
    if (Number.isSafeInteger(event.written)) task.written = event.written;
    if (Number.isFinite(event.percent)) task.percent = Math.max(0, Math.min(100, event.percent));
    task.detail = event.detail || task.detail;
    task.phasePercent = event.phasePercent ?? null; task.remainingMs = event.remainingMs ?? null;
    for (const key of ['stagedBytes','archiveBytes','outputBytes','estimatedBytes','estimatePartial']) {
      if (Object.hasOwn(event,key)) task[key] = event[key];
    }
    task.updatedAt = new Date().toISOString();
    push('bridge:export-progress', { id: task.id, runStartedAt:task.runStartedAt, zip:task.zip, ...event });
  };
  function exportAccountKey(provider, current) {
    const id = provider === 'wechat' ? current.service?.mediaAccount?.() : liveInfo?.me?.wid;
    return id ? crypto.createHash('sha256').update(JSON.stringify([provider, current.mode || '', id])).digest('hex') : null;
  }
  async function exportThread(input) {
    if (exportJob) return { ok: false, error: '已有导出正在运行。' };
    if (!input || !['wechat','whatsapp'].includes(input.provider) || typeof input.chatId !== 'string' || !input.chatId || input.chatId.length > 512 || !/^[a-f0-9-]{36}$/i.test(input.jobId || '')) return { ok: false, error: '导出参数有误，请重新打开会话。' };
    const wx = input.provider === 'wechat', snapshot = wx ? wechat.current() : { service, readyAt: liveInfo?.readyAt, mode: config.source };
    const current = () => {
      const now = wx ? wechat.current() : { service: serviceState === 'ready' ? service : null, readyAt: liveInfo?.readyAt, mode: config.source };
      return !!now.service && now.service === snapshot.service && now.readyAt === snapshot.readyAt && now.mode === snapshot.mode;
    };
    if (!input.readyAt || snapshot.readyAt !== input.readyAt || !current()) return { ok: false, error: '来源已切换，请重新选择会话。' };
    if (![input.from ?? 0, input.until ?? 0].every((v) => Number.isSafeInteger(v) && v >= 0 && v <= 2147483647) || (input.from && input.until && input.from >= input.until)) return {ok:false,error:'导出日期范围无效。'};
    let options;
    try { options = exportOptions(input, wx ? '微信本机' : snapshot.mode === 'desktop' ? 'WhatsApp Desktop' : 'WhatsApp Web'); }
    catch { return {ok:false,error:'导出格式或筛选条件无效。'}; }
    const controller = new AbortController();
    const task = {
      retry: exportRetryOptions({ ...input, accountKey: exportAccountKey(input.provider, snapshot) }),
      id: input.jobId, provider: input.provider, chatId: input.chatId, title: input.title,
      format: options.format, zip: options.zip, status: 'choosing',
      from: input.from ?? 0, until: input.until ?? 0,
      stage: 'prepare', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    exportTasks.set(task.id, task);
    let finishJob;
    const finished = new Promise((resolve) => { finishJob = resolve; });
    exportJob = { id: input.jobId, controller, task, finished };
    const progress = (event) => publishExportTask(task, event);
    try {
      // Ask for the destination before doing the potentially long full-history
      // read. The user should never have to wait for database pagination before
      // seeing the native save dialog, and cancelling the dialog must not leave
      // a background export job behind.
      const requestedExt = options.zip ? 'zip' : options.format;
      const choice = await dialog.showSaveDialog(mainWindow, {
        title: '选择会话档案保存位置',
        defaultPath: `${archiveFileStem(input.name)}.${requestedExt}`,
        filters: [{ name: requestedExt.toUpperCase(), extensions: [requestedExt] }],
      });
      if (choice.canceled || !choice.filePath || controller.signal.aborted) {
        task.status = 'canceled'; task.finishedAt = new Date().toISOString(); task.detail = '未选择保存位置';
        return { canceled: true };
      }
      task.status = 'running'; task.destination = choice.filePath; task.runStartedAt = new Date().toISOString();
      publishTaskCount();
      while (exportTasks.size > MAX_EXPORT_TASKS) exportTasks.delete(exportTasks.keys().next().value);
      persistExportTasks();
      let result;
      if (wx && input.loadAll !== false) {
        const scan = snapshot.service.openExport(input.chatId,{...options,signal:controller.signal});
        try {
          result = await saveStreamConversationArchive(options,choice.filePath,{
            pages:scan.pages, avatarsFor: options.format === 'html' ? scan.avatarsFor : undefined,
            resolveAsset: (row)=>scan.media(row,stickers), checkCoverage:stats=>scan.checkCoverage(stats),
            isCurrent:current, signal:controller.signal,progress,
          });
          const readerMetrics = await scan.metrics();
          logLine(`[export] 微信导出耗时与内存：${JSON.stringify({...result.metrics,...readerMetrics})}`,{detail:true});
        } finally { await scan.close(); }
      } else {
        // Keep the bounded preview and WhatsApp adapters on their existing path.
        let exportInput = input, coverage = { complete: false, reason: '仅导出当前窗口已加载的消息。' };
        if (input.loadAll !== false) {
          progress({ stage: 'messages', phase: 'reading', processed: 0, total: 0, percent: 0, detail: '正在读取消息' });
          const result = typeof snapshot.service.readMessagesForExport === 'function'
            ? await snapshot.service.readMessagesForExport(input.chatId, { from: input.from || 0, until: input.until || 0 })
            : await snapshot.service.readMessages(input.chatId, 'all');
          if (controller.signal.aborted) throw Object.assign(new Error('export_canceled'), { code: 'export_canceled' });
          if (!result?.ok) throw Object.assign(new Error(result?.error || '无法读取全部消息'), { code: result?.code || 'read_failed' });
          const messages = result.messages || [];
          const fromReached = input.from && messages.some((row) => row.timestamp > 0 && row.timestamp <= input.from);
          const complete = !!fromReached || (snapshot.mode === 'desktop' && result.complete === true);
          coverage = { complete, reason: complete ? '' : snapshot.mode === 'desktop' ? '未读到请求范围的起点，可能缺少更早记录。' : '仅覆盖 WhatsApp Web 当前可读取的记录，无法确认手机上的完整历史。' };
          progress({ stage: 'messages', phase: 'reading', processed: messages.length, total: messages.length, percent: 10, detail: `已读取 ${messages.length.toLocaleString('zh-CN')} 条消息` });
          progress({ stage: 'messages', phase: 'reading', processed: messages.length, total: messages.length, percent: 10, detail: `读取完成，共 ${messages.length.toLocaleString('zh-CN')} 条消息` });
          progress({ stage: 'parse', phase: 'parsing', processed: 0, total: messages.length, percent: 12, detail: '正在解析消息内容' });
          exportInput = { ...input, messages, scope: input.from || input.until ? 'selected_time_range' : 'all_available_messages' };
        }
        const plan = planExport({ ...exportInput, scope: exportInput.scope || 'loaded_messages', coverage }, wx ? '微信本机' : snapshot.mode === 'desktop' ? 'WhatsApp Desktop' : 'WhatsApp Web');
        progress({ stage: 'parse', phase: 'parsing', processed: plan.rows.length, total: plan.rows.length, percent: 15,
          detail: input.from || input.until ? `时间范围筛选完成，导出 ${plan.rows.length.toLocaleString('zh-CN')} 条` : `消息解析完成，共 ${plan.rows.length.toLocaleString('zh-CN')} 条` });
        result = await saveConversationExport(plan, choice.filePath, { isCurrent: current, signal: controller.signal, progress,
          resolveAsset: async (row) => {
            if (!row.sourceMessageId) return null;
            if (wx && row.category === 'document') return snapshot.service.document(row.sourceMessageId,input.chatId);
            if (wx && row.type === 'sticker') return imageFromData(await stickers.resolve(snapshot.service.mediaAccount(), snapshot.service.sticker(row.sourceMessageId,input.chatId)));
            if (wx && row.category === 'video') {
              const v = await snapshot.service.video(row.sourceMessageId, input.chatId);
              return { file:v.file, ext:'mp4', mime:'video/mp4' };
            }
            if (!wx && snapshot.mode !== 'desktop') {
              const media = await snapshot.service.exportWebMedia(input.chatId,row.sourceMessageId,row.category);
              return media ? webMediaAsset(row.category,media) : null;
            }
            if (row.category !== 'image') return null;
            if (!wx && snapshot.mode === 'desktop') {
              const file = await snapshot.service.exportDesktopImage(input.chatId,row.sourceMessageId);
              return file ? { file } : null;
            }
            const url = await snapshot.service.image(row.sourceMessageId,input.chatId);
            return imageFromData(url);
          },
        });
      }
      const receipt = result.coverage.complete ? '导出完成' : '已保存 · 仅覆盖部分或无法确认完整范围';
      result.mediaFailureSummary = Object.entries(result.mediaFailures || {}).sort((a,b)=>b[1]-a[1]).slice(0,3).map(([reason,n])=>`${describeMediaReason(reason)} ${n.toLocaleString('zh-CN')} 个`).join('；');
      result.outputBytes ??= (await fs.promises.stat(choice.filePath).catch(()=>null))?.size ?? null;
      result.durationMs = Math.max(0,Date.now()-Date.parse(task.runStartedAt));
      task.durationMs = result.durationMs;
      progress({ stage: 'complete', phase: 'completed', processed: result.count, total: result.count, percent: 100, detail: receipt,outputBytes:result.outputBytes,durationMs:result.durationMs });
      logLine(`[export] ${receipt}：${result.count.toLocaleString('zh-CN')} 条消息${input.includeMedia ? `，附件 ${result.included} 个已包含、${result.missing} 个未包含` : ''}；用时 ${Math.round(result.durationMs/1000)} 秒。`);
      task.status = 'done'; task.finishedAt = new Date().toISOString(); task.count = result.count; task.included = result.included; task.missing = result.missing; task.percent = 100; task.detail = `${receipt}${input.includeMedia ? ` · ${result.included} 个附件已包含、${result.missing} 个未包含${result.mediaFailureSummary ? `（${result.mediaFailureSummary}）` : ''}` : ''}`;
      return result;
    } catch (error) {
      if (controller.signal.aborted || error.code === 'export_canceled') {
        progress({ stage: 'cancelled', phase: 'cancelled', processed: task.processed || 0, total: task.total || 0, percent: task.percent || 5, detail: '任务已取消' });
        logLine('[export] 导出已取消，未保存档案。');
        task.status = 'canceled'; task.finishedAt = new Date().toISOString(); task.detail = '任务已取消';
        return { canceled: true };
      }
      const errors = { empty_export:'选定范围内没有可导出的消息。', ENOSPC:'目标磁盘空间不足，未替换原档案。请释放空间或换一个位置。', EDQUOT:'目标磁盘的空间配额不足，未替换原档案。', export_sort_failed:'未能在目标磁盘整理消息顺序，未替换原档案。请检查保存位置和可用空间后重试。', db_read_failed:'本机消息读取失败，未生成档案。请检查微信连接后重试。', reader_timeout:'读取本机消息超时，未生成档案。请按原设置重试。', text_limit:'消息文本过大，暂时无法生成单个档案。', read_limit:'微信历史超过单次读取上限，未写入不完整档案。', source_changed:'来源已切换，未写入档案。' };
      const message = errors[error.code] || error.message || '导出失败';
      progress({ stage: 'failed', phase: 'failed', processed: task.processed || 0, total: task.total || 0, percent: 100, error: message, detail: message });
      logLine(`[export] 导出失败：${message}`);
      task.status = 'failed'; task.finishedAt = new Date().toISOString(); task.error = message; task.detail = task.error;
      return { ok: false, error: message };
    } finally {
      exportJob = null;
      publishTaskCount();
      if (task.runStartedAt && task.durationMs == null) task.durationMs = Math.max(0,Date.now()-Date.parse(task.runStartedAt));
      if (task.destination) {
        task.updatedAt = new Date().toISOString();
        if (!persistExportTasks()) push('bridge:export-progress', { id: task.id, historySaveFailed: true });
      } else exportTasks.delete(task.id);
      finishJob();
    }
  }
  ipcMain.handle('bridge:export-thread', (_event, input) => exportThread(input));
  ipcMain.handle('bridge:retry-export-task', (_event, id) => {
    const task = exportTasks.get(id);
    if (!['failed','interrupted'].includes(task?.status) || !task.retry) return {ok:false,error:'该任务没有可重用的导出设置。'};
    const snapshot = task.provider === 'wechat' ? wechat.current() : {service: serviceState === 'ready' ? service : null, readyAt: liveInfo?.readyAt, mode: config.source};
    if (!snapshot.service || !snapshot.readyAt || exportAccountKey(task.provider, snapshot) !== task.retry.accountKey) return {ok:false,error:'请先连接当时导出的同一数据源和账号。'};
    return exportThread({ ...task.retry, readyAt:snapshot.readyAt, jobId:crypto.randomUUID(), loadAll:true });
  });
  ipcMain.handle('bridge:export-tasks', () => ({ ok: true, tasks: [...exportTasks.values()].map(exportTaskView).reverse() }));
  ipcMain.handle('bridge:show-export-task', (_event, id) => {
    const task = exportTasks.get(id);
    if (task?.status !== 'done' || !task.destination) return { ok: false, error: '该任务还没有生成文件。' };
    if (!fs.existsSync(task.destination)) return { ok: false, error: '档案文件已移动或删除。' };
    shell.showItemInFolder(task.destination);
    return { ok: true };
  });
  ipcMain.handle('bridge:open-export-task', async (_event, id) => {
    const task = exportTasks.get(id);
    if (task?.status !== 'done' || !task.destination) return { ok: false, error: '该任务还没有生成文件。' };
    if (!fs.existsSync(task.destination)) return { ok: false, error: '档案文件已移动或删除。' };
    const error = await shell.openPath(task.destination);
    return error ? { ok: false, error } : { ok: true };
  });
  ipcMain.handle('bridge:remove-export-task', (_event, id) => {
    const task = exportTasks.get(id);
    if (!task || exportJob?.id === id) return { ok: false, error: '运行中的任务不能移除，请先取消。' };
    exportTasks.delete(id);
    if (!persistExportTasks()) {
      exportTasks.set(id, task);
      return { ok: false, error: '无法保存任务记录，请重试。' };
    }
    return { ok: true };
  });
  ipcMain.handle('bridge:cancel-export', (_event, id) => {
    if (!exportJob || !id || exportJob.id !== id) return { ok: false, error: '没有正在运行的导出任务。' };
    exportJob.task.status = 'canceling';
    exportJob.task.detail = '正在取消任务';
    exportJob.controller.abort();
    return { ok: true };
  });
  ipcMain.handle('bridge:wx-db-reveal', () => {
    try {
      const value = openWechatCredentials(path.join(app.getPath('userData'), 'wechat-connection.json'), safeStorage).read();
      return {ok:true,key:value.key};
    } catch { return {ok:false,error:'没有可读取的已保存数据库密钥。'}; }
  });
  ipcMain.handle('bridge:wx-db-copy', () => {
    try {
      const value = openWechatCredentials(path.join(app.getPath('userData'), 'wechat-connection.json'), safeStorage).read();
      clipboard.writeText(value.key); return {ok:true};
    } catch { return {ok:false,error:'没有可复制的已保存数据库密钥。'}; }
  });
  ipcMain.handle('bridge:copy-token', () => {
    clipboard.writeText(token);
    return { ok: true };
  });

  ipcMain.handle('bridge:wa-browser-options', () => ({preference:browserPreference(),choices:publicBrowserChoices(findBrowsers())}));
  ipcMain.handle('bridge:wa-set-browser', (_event, preference) => manageService(async () => {
    if (!browserModes.has(preference) || !publicBrowserChoices(findBrowsers()).some((option)=>option.mode===preference && option.available)) {
      return {ok:false,error:'所选浏览器不可用，请重新选择。'};
    }
    const old = config.waBrowser;
    if (preference === browserPreference()) return {ok:true,preference};
    const web = config.source !== 'desktop';
    let restarted = false;
    try {
      if (web) { restarted = true; await service?.stop(); service = null; liveInfo = null; }
      config.waBrowser = preference;
      if (web) await startBridgeService();
      saveConfig(true);
      return {ok:true,preference};
    } catch (error) {
      config.waBrowser = old;
      if (restarted) {
        await service?.stop().catch(()=>{}); service = null; liveInfo = null;
        try { await startBridgeService(); } catch (restoreError) { recordStartFailure(restoreError); }
      }
      return {ok:false,error:`浏览器设置未保存：${error.message}`};
    }
  }));

  ipcMain.handle('bridge:wa-open-login', () => manageService(async () => {
    if (config.source === 'desktop') return {ok:false,error:'请先切换到 WhatsApp Web。'};
    if (!service) await startBridgeService();
    return service.openWebLogin();
  }));
  ipcMain.handle('bridge:wa-focus-login', async () => {
    try { return {ok: !!await service?.focusLoginBrowser?.()}; }
    catch { return {ok:false}; }
  });
  ipcMain.handle('bridge:restart-service', async () => manageService(restartService));

  ipcMain.handle('bridge:open-logs', () => {
    shell.openPath(logPath);
    return { ok: true, path: logPath };
  });

  ipcMain.handle('bridge:clear-logs', () => {
    logBuffer.clear();
    publishLogs();
    return { ok: true };
  });

  ipcMain.handle('bridge:copy-text', (_event, text) => {
    clipboard.writeText(String(text || ''));
    return { ok: true };
  });

  // 显示 Token：仅在用户主动点击“显示”时才把明文交给渲染进程展示
  ipcMain.handle('bridge:reveal-token', () => ({ token }));

  ipcMain.handle('bridge:regenerate-token', async () => {
    const result=await manageService(regenerateToken);
    auditEvent(apiAudit,'token-rotated',{ok:result.ok});
    return result;
  });

  ipcMain.handle('bridge:test-api', async (_event, pathName) => testApi(pathName));

  ipcMain.handle('bridge:logout', async () => manageService(logoutAndClearSession));

  ipcMain.handle('bridge:get-logs', logSnapshot);
  ipcMain.handle('bridge:api-audit', async (event, options) => readerRequestAllowed(event)
    ? { ...await apiAudit.query({...options,includePayload:false}), routes:auditRoutes, capture:config.apiAuditCapture===true, payloadLimit:PAYLOAD_LIMIT } : null);
  ipcMain.handle('bridge:api-audit-detail', async (event, id) => {
    if(!readerRequestAllowed(event)||typeof id!=='string'||!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(id))return null;
    return (await apiAudit.query({requestId:id,includePayload:true})).records[0]||null;
  });
  ipcMain.handle('bridge:api-audit-capture', (event, enabled) => {
    if(!readerRequestAllowed(event)||typeof enabled!=='boolean')return {ok:false};
    const previous=config.apiAuditCapture;
    config.apiAuditCapture=enabled;
    try{saveConfig(true);return {ok:true};}catch{config.apiAuditCapture=previous;return {ok:false};}
  });

  ipcMain.handle('bridge:get-appearance', () => ({ mode: appearanceMode() }));
  ipcMain.handle('bridge:set-appearance', (_event, mode) => {
    if (!appearanceModes.has(mode)) return { ok: false, mode: appearanceMode() };
    const previous = config.appearance;
    if (mode !== appearanceMode()) {
      config.appearance = mode;
      try { saveConfig(true); }
      catch {
        config.appearance = previous;
        return { ok: false, mode: appearanceMode() };
      }
    }
    nativeTheme.themeSource = mode;
    return { ok: true, mode };
  });

  ipcMain.handle('bridge:get-auto-launch', () => ({
    autoLaunch: app.getLoginItemSettings().openAtLogin,
  }));

  ipcMain.handle('bridge:set-auto-launch', (_event, enabled) => ({
    autoLaunch: setAutoLaunch(!!enabled),
  }));

  ipcMain.handle('bridge:quit', async () => { await quitApp(); return { ok: true }; });
}

// ---- 启动 --------------------------------------------------------------------
if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(async () => {
  app.on('second-instance', () => { if (!isQuitting) showWindow(); });
  loadConfig();
  apiAudit = createAuditStore(path.join(logDir,'api-audit.jsonl'));
  nativeTheme.themeSource = appearanceMode();
  syncDockIcon();
  nativeTheme.on('updated', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#181b1b' : '#ffffff');
    }
    syncDockIcon();
  });
  logLine(`[app] ChatsHub v${APP_VERSION} 启动`);
  // 恢复开机自启设置（与上次保存一致）
  if (config.autoLaunch !== app.getLoginItemSettings().openAtLogin) {
    app.setLoginItemSettings({ openAtLogin: !!config.autoLaunch, openAsHidden: true });
  }
  protocol.handle(MEDIA_SCHEME, (request) => videoTokens.serve(request));
  registerIpc();
  if(config.readerVpnOrigin)void applyReaderGateway(config.readerVpnOrigin);
  createWindow();
  createTray();
  void wechat.restore();
  try {
    lifecycleBusy = true;
    await startBridgeService();
  } catch (e) {
    // 常见原因：6132 端口被旧服务占用
    logLine(`[app] 服务启动失败：${e.message}`);
    recordStartFailure(e);
  } finally { lifecycleBusy = false; }
  refreshTray();
  app.on('activate', reopenWindowOnActivate);
});

app.on('window-all-closed', (event) => {
  // macOS 惯例：窗口都关了也不退出，留在菜单栏继续跑
  event.preventDefault();
});

app.on('before-quit', (event) => {
  if (isQuitting || !wechat) { isQuitting = true; return; }
  event.preventDefault();
  void quitApp();
});
