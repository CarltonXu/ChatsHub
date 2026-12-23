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

const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, shell, clipboard, nativeImage, nativeTheme, dialog, safeStorage, protocol, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const net = require('net');
const { pathToFileURL } = require('url');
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
const { filters } = require('./src/shared/workspace-tools');
const { registerExportIpc } = require('./src/archive/export-ipc');
const {registerSearchIndex}=require('./src/search/index-service');
const { registerBackup } = require('./src/backup/service');
const { openModelStore, connectionRoute, askModelWithFallback, setTelemetryRecorder } = require('./src/summary/summary-models');
const { createAiTelemetry } = require('./src/summary/ai-telemetry');
const { registerSummary } = require('./src/summary/summary-workflow');
const { createTranslationService } = require('./src/summary/chat-translation');
const { registerAiAssistant } = require('./src/summary/ai-assistant');
const { scanRadar } = require('./src/summary/radar');
const { createSummaryHistory } = require('./src/summary/summary-history');
const { createConnectorManager } = require('./src/assistant/connectors');
const { createBriefingScheduler } = require('./src/assistant/briefing-scheduler');
const { openAssistantStore } = require('./src/assistant/assistant-store');
const { createProactiveEngine } = require('./src/assistant/proactive-engine');
const { createWechatBot, openBotStorage } = require('./src/assistant/wechat-bot');
const { createWechatBotTransport } = require('./src/assistant/wechat-bot-transport');
const { createTelegramBot, openTelegramStorage } = require('./src/assistant/telegram-bot');
const { createBotQueries } = require('./src/assistant/wechat-bot-queries');
const { formatWorkbenchExport } = require('./src/assistant/workbench-export');
const { exportProfileBundle, importProfileBundle } = require('./src/assistant/profile-backup');
const { resolveEvidenceContext, resolveEvidenceTarget } = require('./src/assistant/evidence-context');
const { createLocalMailSource } = require('./src/mail/local-mail-source');
const { decodeVoiceInWorker } = require('./src/wechat/wechat-voice');
const { transcribeWechatVoice } = require('./src/wechat/wechat-transcribe');
const { decodeVoice: decodeGenericVoice, audioFormat } = require('./src/whatsapp/reader-media');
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
const themeStyles = new Set(['wechat', 'ocean', 'graphite', 'violet']);
const themeStyle = () => themeStyles.has(config.themeStyle) ? config.themeStyle : 'wechat';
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
let exportController;
let backup, searchIndex;
const sourceRegistry = createSourceRegistry({
  identityKey:()=>config.readerIdentityKey,
  indexedSearch:(scope,opts)=>searchIndex?.readerSearch(scope,opts),
  crossSearch:(opts)=>searchIndex?.searchAcross(opts),
  radarScan:({days,since,category,sharedProviders})=>scanRadar({
    days,
    since,
    category,
    getWechat:()=>sharedProviders?.has('wechat')?wechat.current():null,
    getWhatsapp:()=>sharedProviders?.has('whatsapp')&&serviceState==='ready'?{service,readyAt:liveInfo?.readyAt,pushname:liveInfo?.me?.pushname,account:liveInfo?.me?.wid}:null,
  }),
  assistantProposals:(opts)=>assistantStore?.listProposals(opts)||[],
  todoFlow:(opts)=> {
    if (!assistantStore) throw Object.assign(new Error('source_not_ready'), { status: 503 });
    return assistantStore.readTodoFlow(opts);
  },
  assistantBriefing:async({dayKey})=>dayKey?assistantStore?.getBriefing(dayKey):(await assistantStore?.listBriefings(1))?.[0]||null,
});
const videoTokens = createVideoTokens();
protocol?.registerSchemesAsPrivileged([{ scheme: MEDIA_SCHEME, privileges: { standard: true, stream: true, secure: true, supportFetchAPI: true } }]);
let wechat;
let wechatStorage;
let summary;
let aiTelemetry;
let chatTranslation;
let connectors;
let assistantStore;
let proactiveEngine;
let wechatBot;
let telegramBot;
let briefingScheduler;
let localMail = null;
let localMailUnregister = null;
let readerGateway, readerGatewayBusy=false, readerGatewayError='', gatewayStartup=null;
const readerGatewayStatus=()=>({ok:true,origin:config.readerVpnOrigin||'',active:!!readerGateway,
  target:`http://127.0.0.1:${READER_GATEWAY_PORT}`,error:readerGatewayError});
async function applyReaderGateway(value){
  if(readerGatewayBusy||isQuitting)return {...readerGatewayStatus(),ok:false,error:'Reader 入口正在切换，请稍候。'};
  const origin=value===''?'':vpnOrigin(value);
  if(origin===null)return {...readerGatewayStatus(),ok:false,error:'请输入 HTTPS 域名，可含端口，但不能包含路径、参数或凭据。'};
  readerGatewayBusy=true;
  const previous=config.readerVpnOrigin;
  const hadPrevious=!!readerGateway&&previous&&previous!==origin;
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
    await readerGateway?.close().catch(()=>{});readerGateway=null;
    if(hadPrevious&&!isQuitting){
      try{
        readerGateway=await startReaderGateway({origin:previous,registry:sourceRegistry,
          token:()=>token,reader:readerTemplate,version:APP_VERSION,audit:apiAudit,auditCapture:()=>config.apiAuditCapture===true});
      }catch{}
    }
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

const LOG_MAX_BYTES = 5 * 1024 * 1024;
let logWriteQueue = Promise.resolve();

function enqueueLogWrite(line) {
  if (!logPath) return;
  logWriteQueue = logWriteQueue.then(async () => {
    try {
      const stat = await fs.promises.stat(logPath).catch(() => null);
      if (stat && stat.size >= LOG_MAX_BYTES) {
        await fs.promises.rename(logPath, `${logPath}.1`).catch(() => {});
      }
      await fs.promises.appendFile(logPath, line + '\n', { mode: 0o600 });
    } catch {
      // 日志写盘失败不阻塞运行
    }
  });
}

function logLine(msg, {detail=false}={}) {
  const line = `[${timestamp()}] ${detail ? '[诊断] ' : ''}${msg}`;
  if (!logBuffer.append(line,{detail,key:msg})) return;
  publishLogs();
  enqueueLogWrite(line);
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
  if (process.platform === 'win32' && config.source === 'desktop') config.source = 'web';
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
}

function saveConfig(strict = false) {
  const payload = JSON.stringify(config, null, 2);
  if (typeof fs.renameSync !== 'function') {
    try {
      fs.writeFileSync(configPath, payload, { mode: 0o600 });
    } catch (e) {
      console.error('保存配置失败：', e.message);
      if (strict) throw e;
    }
    return;
  }
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
    fs.renameSync(tmpPath, configPath);
  } catch (e) {
    try { fs.rmSync?.(tmpPath, { force: true }); } catch {}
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
  const addressKey = typeof host === 'string' ? host.trim() : '';
  if (!validApiHost(addressKey)) return { ok: false, error: '该地址不是本机可用的监听地址。' };
  if (!validApiPort(port)) return { ok: false, error: '请输入 1–65535 之间的整数端口。' };
  // The running service can occupy the same port during an address change.
  if (liveInfo?.startedAt && port === liveInfo.listenPort) return { ok: true, deferred: addressKey !== liveInfo.listenHost };
  const hosts = ['127.0.0.1', '0.0.0.0', '::1', '::'].includes(addressKey) ? [addressKey] : [addressKey, '127.0.0.1'];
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
  const startHidden = !!process.argv?.includes('--hidden');
  mainWindow = new BrowserWindow({
    width: 1020,
    height: 740,
    minWidth: 880,
    minHeight: 620,
    title: 'ChatsHub',
    show: !startHidden,
    ...(process.platform === 'win32' ? {
      icon: path.join(typeof app !== 'undefined' && app?.isPackaged ? process.resourcesPath : path.join(__dirname, 'build'), 'ChatsHub.ico'),
      autoHideMenuBar: true,
    } : {}),
    ...(process.platform === 'darwin' ? {
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 9, y: 10 },
      vibrancy: 'sidebar',
      visualEffectState: 'followWindow',
      backgroundColor: '#00000000',
    } : {
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1f' : '#ffffff',
    }),
    alwaysOnTop: false,
    fullscreenable: true,
    simpleFullscreen: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const entryFile = path.join(__dirname, 'renderer', 'index.html');
  mainWindow.loadFile(entryFile);
  if (mainWindow.webContents) {
    const allowedPrefix = pathToFileURL(entryFile).href.split('#')[0];
    mainWindow.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    mainWindow.webContents.on?.('will-navigate', (event, targetUrl) => {
      if (String(targetUrl || '').split('#')[0] !== allowedPrefix) event.preventDefault();
    });
  }
  mainWindow.on('close', (event) => {
    // 点关闭按钮时收到托盘继续后台运行；真正退出走托盘菜单或界面上的退出按钮
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
      applyDockVisibility();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

function showWindow() {
  if (isQuitting) return;
  if (!mainWindow) {
    createWindow();
    applyDockVisibility();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  applyDockVisibility();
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
  if (process.platform === 'win32') {
    const ico = loadBrandImage('ChatsHub.ico');
    if (!ico.isEmpty()) return ico;
  }
  const img = loadBrandImage('tray.png');
  if (process.platform === 'darwin' && !img.isEmpty()) img.setTemplateImage(true);
  return img;
}

function syncDockIcon() {
  if (!app.dock) return;
  const img = loadBrandImage(nativeTheme.shouldUseDarkColors ? 'dock-dark.png' : 'dock-light.png');
  if (!img.isEmpty()) app.dock.setIcon(img);
}

// 隐藏 Dock 图标（macOS）：常驻托盘运行时可只留菜单栏图标，窗口仍可从托盘打开。
function applyDockVisibility() {
  if (!app.dock) return;
  if (!config.hideDockIcon) { app.dock.show(); return; }
  // 窗口开着时不隐藏：dock.hide() 会连窗口一起藏掉。配置只管 Dock，
  // 关不关窗口由用户决定；隐藏推迟到窗口关闭后（close 处理里会再调用）。
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) return;
  app.dock.hide();
}

function setHideDockIcon(enabled) {
  config.hideDockIcon = !!enabled;
  saveConfig();
  applyDockVisibility();
  return !!config.hideDockIcon;
}

function stateLabel(s) {
  return { init: '启动中', qr: '等待扫码', authenticated: '已认证', ready: '已连接', disconnected: '已断开', auth_failure: '认证失败' }[s] || s;
}

function buildTrayMenu() {
  const autoLaunch = loginItemEnabled();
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
      proactiveEngine?.scheduleLiveCheck?.({
        provider: 'whatsapp',
        reason: event?.reason || 'chats-changed',
        chatIds: Array.isArray(event?.chatIds) ? event.chatIds : [],
      });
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
  if (source === 'desktop' && process.platform === 'win32') return {ok:false,error:'Windows 请使用 WhatsApp Web 扫码连接。'};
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
    try {
      saveConfig(true);
    } catch (saveError) {
      logLine(`[app] 保存数据源配置失败：${saveError.message}`);
      return { ok: false, error: '切换已生效，但写入配置文件失败。' };
    }
    logLine(`[app] 数据源已切换至 ${source === 'desktop' ? 'WhatsApp Desktop 本机库' : 'WhatsApp Web 扫码'}`);
    return { ok: true };
  });
}

function loginItemEnabled() {
  return app.getLoginItemSettings(process.platform === 'win32' ? { args: ['--hidden'] } : undefined).openAtLogin;
}

function applyLoginItem(enabled) {
  if (process.platform === 'win32') {
    app.setLoginItemSettings({ openAtLogin: enabled, args: ['--hidden'] });
  } else {
    app.setLoginItemSettings({ openAtLogin: enabled, openAsHidden: true });
  }
}

function setAutoLaunch(enabled) {
  const previous = config.autoLaunch;
  config.autoLaunch = enabled;
  try {
    saveConfig(true);
  } catch (e) {
    config.autoLaunch = previous;
    throw e;
  }
  applyLoginItem(enabled);
  logLine(`[app] 开机自启：${enabled ? '已开启' : '已关闭'}`);
  refreshTray();
  return loginItemEnabled();
}

let discardAppUpdate;
const withTimeout = (promise, ms = 3000) => Promise.race([
  Promise.resolve(promise).catch(() => {}),
  new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); }),
]);
async function quitApp() {
  if(isQuitting)return;
  isQuitting = true;
  logLine('[app] 正在退出…');
  const safely = async (step, ms) => {
    try { await withTimeout(typeof step === 'function' ? step() : step, ms); }
    catch { /* Cleanup failures must not block remaining shutdown steps or app.quit(). */ }
  };
  try {
    await safely(() => wechatBot?.stop());
    try { telegramBot?.stop?.(); } catch {}
    try { localMailUnregister?.(); localMailUnregister = null; } catch {}
    await safely(gatewayStartup, 1500);
    await safely(() => readerGateway?.close(), 1500);
    await safely(() => searchIndex?.stop(), 3000);
    await safely(() => backup?.stop(), 3000);
    await safely(() => exportController?.stop(), 3000);
    try { wechatStorage?.revoke?.(); } catch {}
    try { summary?.invalidate?.(); } catch {}
    await safely(() => aiTelemetry?.flush?.(), 1000);
    try { chatTranslation?.cancelActive?.(); } catch {}
    try { proactiveEngine?.stopAutopilot?.(); } catch {}
    try { briefingScheduler?.stop?.(); } catch {}
    await safely(() => assistantStore?.close?.(), 1500);
    await safely(() => wechat?.stop(), 3000);
    try {
      if (service) await withTimeout(Promise.resolve().then(() => service.stop()), 4000);
    } catch (e) {
      logLine(`[app] 停止服务时出错：${e.message}`);
    }
    await safely(() => apiAudit?.close(), 1200);
    await safely(logWriteQueue, 500);
    await safely(() => discardAppUpdate?.(), 2000);
  } finally {
    app.quit();
  }
}

// ---- Token 重新生成：换 Token 后重启服务，让新 Token 立即生效 --------------
async function regenerateToken() {
  const previous = config.token;
  const newToken = crypto.randomBytes(32).toString('hex');
  config.token = newToken;
  try {
    saveConfig(true);
  } catch (e) {
    config.token = previous;
    return { ok: false, error: `未能保存新 Token：${e.message}` };
  }
  token = newToken;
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
  const {createUpdateChecker,isNewerVersion}=require('./src/shared/release-updates');
  const {createUpdateDownloader}=require('./src/shared/update-download');
  const {createMacUpdateInstaller,createWinUpdateInstaller}=require('./src/shared/update-install');
  const supported=app.isPackaged&&((process.platform==='darwin'&&['arm64','x64'].includes(process.arch))||(process.platform==='win32'&&['x64','arm64'].includes(process.arch)));
  const updates=createUpdateChecker({version:APP_VERSION,supported});
  const resultPath=path.join(app.getPath('userData'),'app-update-result');
  let restartWarning=null, restarting=false;
  try{
    const value=fs.readFileSync(resultPath,'utf8').trim();
    if(['swap','timeout','launch'].includes(value))restartWarning=value;
    fs.unlinkSync(resultPath);
  }catch{}
  const updateInstaller=process.platform==='win32'
    ?createWinUpdateInstaller({execPath:process.execPath})
    :createMacUpdateInstaller({execPath:process.execPath,resultPath,swapPath:path.join(process.resourcesPath,'wechat-runtime','update-swap')});
  let offered=null;
  const installer=createUpdateDownloader({temp:app.getPath('temp'),preflight:updateInstaller.preflight,prepare:updateInstaller.prepare,
    emit:state=>push('bridge:update-download-state',state)});
  discardAppUpdate=async()=>{await installer.stop({wait:false});await updateInstaller.discard();};
  const view=()=>({...updates.state(),update:offered,download:installer.state(),restartWarning});
  const isMainRendererFrame=event=>!!mainWindow&&!mainWindow.isDestroyed()&&event?.sender===mainWindow.webContents&&
    !!event?.senderFrame&&event.senderFrame===mainWindow.webContents.mainFrame;
  const handleMain=(channel,fn,fallback=null)=>ipcMain.handle(channel,(event,...args)=>isMainRendererFrame(event)?fn(event,...args):(typeof fallback==='function'?fallback():fallback));
  const updateRequestAllowed=isMainRendererFrame;
  async function checkUpdate(options){
    if(isQuitting)return view();
    const state=await updates.check(options);
    const active=installer.state().status;
    const prevOffered = offered?.version;
    if(!['downloading','verifying','preparing'].includes(active)){
      if(active==='ready'&&offered&&state.update&&isNewerVersion(state.update.version,offered.version)){
        await updateInstaller.discard();
        offered=state.update;
      }else if(active!=='ready'){
        offered=state.update;
      }
    }
    if(state.update?.version&&state.update.version!==prevOffered)logLine(`[update] 发现新版本 v${state.update.version}`);
    else if(state.error&&options?.manual)logLine(`[update] 检查更新失败 · ${state.error}`);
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
    if(!await updateInstaller.restart(version)){restarting=false;installer.invalidate();return {ok:false,error:'launch'};}
    setImmediate(()=>void quitApp());
    return {ok:true};
  });
  ipcMain.handle('bridge:update-open',async(event,kind)=>{
    if(!updateRequestAllowed(event)||!offered||!['release','download'].includes(kind))return false;
    try{await shell.openExternal(kind==='download'?offered.downloadUrl:offered.releaseUrl);return true;}catch{return false;}
  });
  let activeBriefingCount = 0;
  const runningTaskCount=()=>Number(!!exportController?.isActive())+Number(!!backup?.isRunning())+Number(!!summary?.isRunning())+Number(!!chatTranslation?.isRunning())+Number(!!wechatStorage?.isBusy?.())+activeBriefingCount;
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
  aiTelemetry = createAiTelemetry(path.join(app.getPath('userData'), 'ai-telemetry.json'));
  setTelemetryRecorder((ev) => aiTelemetry.recordCall(ev));
  const resolveVoiceFallback = () => {
    try {
      const listed = store.list?.();
      const allowCloudFallback = listed?.policy?.allowVoiceCloudFallback === true;
      if (!allowCloudFallback) return { allowCloudFallback: false };
      const scene = store.resolveScene?.('summary');
      const rec = [scene?.primary, scene?.backup].find((m) => m?.tested && (m.type === 'openai' || m.type === 'compatible'));
      if (!rec) return { allowCloudFallback: false };
      const route = connectionRoute(rec);
      return {
        allowCloudFallback: true,
        fallbackBaseUrl: route.base,
        fallbackApiKey: store.credentials(rec) || '',
      };
    } catch {
      return { allowCloudFallback: false };
    }
  };
  const storageResources=app.isPackaged?path.join(process.resourcesPath,'wechat-runtime'):path.join(__dirname,'build','wechat-runtime');
  const intelligence=createStorageIntelligence({store:()=>store,vision:path.join(storageResources,'storage-vision'),dialog,window:()=>mainWindow,
    configGet:()=>config.storageIntelligence,configSave:(next)=>{const before=config.storageIntelligence;config.storageIntelligence=next;
      try{saveConfig(true);}catch(error){config.storageIntelligence=before;throw error;}}});
  ipcMain.handle('bridge:storage-ai-settings',(event,input)=>{
    if(!isMainRendererFrame(event))return {ok:false};
    try{return {ok:true,config:input?intelligence.save(input):intelligence.config(),models:store.list().models.filter(m=>m.tested)};}
    catch{return {ok:false,error:'未能保存 AI 能力设置，请先测试模型连接。'};}
  });
  const stickers = createWechatStickerService(path.join(app.getPath('userData'),'wechat-stickers'));
  wechat = registerWechat({ ipcMain, dialog, shell, window: () => mainWindow, registry: sourceRegistry, logLine,
    documentsDir: app.getPath('documents'),
    userDataDir: app.getPath('userData'),
    logDir,
    onShareChange: (enabled) => auditEvent(apiAudit,enabled?'share-enabled':'share-disabled',{provider:'wechat'}),
    videos: videoTokens,
    stickers,
    validateMediaSample: (url) => !nativeImage.createFromDataURL(url).isEmpty(),
    mediaCredentials: openWechatMediaCredentials(path.join(app.getPath('userData'), 'wechat-media-keys'), safeStorage),
    onKeyStatus: (event) => push('bridge:wx-key-status', event),
    onMediaKeyStatus: (event) => push('bridge:wx-media-key-status', event),
    onSearchProgress: (event) => push('bridge:wx-search-progress', event),
    onStatus: (event) => { wechatStorage?.revoke(); push('bridge:wx-status-changed', event); backup?.wake(); },
    onChange:event=>{push('bridge:wx-data-changed',event);searchIndex?.invalidate('wechat',event.chatId);searchIndex?.wake();proactiveEngine?.scheduleLiveCheck?.({provider:'wechat',reason:event?.transport||'db-change',chatId:event?.chatId||''});},
    onVoiceTranscript: ({ chatId, id, text }) => void searchIndex?.enrichMessage({ provider: 'wechat', chatId, id, prefix: '语音转写', text }),
    resolveVoiceFallback,
    credentials: openWechatCredentials(path.join(app.getPath('userData'), 'wechat-connection.json'), safeStorage),
    resources: app.isPackaged ? path.join(process.resourcesPath, 'wechat-runtime') : path.join(__dirname, 'build', process.platform === 'win32' ? 'wechat-runtime-win' : 'wechat-runtime') });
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
    foregroundBusy:()=>!!exportController?.isBusy(),notify:()=>{push('bridge:backup-change',{});publishTaskCount();},isBlockedPath:dir=>{
      const roots=[wechat.current().service?.mediaAccount?.(),service?.backupDesktop?.()?.mediaRoot?.(),
        ...(process.platform==='darwin'?[path.join(app.getPath('home'),'Library','Containers'),path.join(app.getPath('home'),'Library','Group Containers')]:[]),
        ...(process.platform==='win32'?[path.join(app.getPath('documents'),'xwechat_files'),path.join(app.getPath('documents'),'WeChat Files'),
          process.env.APPDATA?path.join(process.env.APPDATA,'Tencent'):null,process.env.LOCALAPPDATA?path.join(process.env.LOCALAPPDATA,'Packages'):null]:[]),
      ].filter(Boolean);
      return roots.some(root=>{const rel=path.relative(root,dir);return !rel||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));});
    }});
  const knownWechatIndexes=new WeakSet();
  searchIndex=registerSearchIndex({ipcMain,window:()=>mainWindow,home:app.getPath('userData'),defaultEnabled:true,busy:()=>!!exportController?.isBusy()||backup?.isRunning(),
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
      if (localMail?.ready?.()) {
        rows.push({
          provider: 'mail',
          kind: 'local',
          account: localMail.folderPath,
          connection: localMail.folderPath,
          label: '本地邮件',
          current: () => localMail?.folderPath === config.mailSourceDir,
          list: async () => (await localMail.conversations()).chats,
          read: async (id) => {
            const res = await localMail.messages(id, 400);
            return { rows: (res.messages || []).map((m) => ({ ...m, filename: m.attachment?.name })), cursor: null };
          },
        });
      }
      rows.push(...await backup.searchIndexSources());
      return rows;
    }});
  powerMonitor.on('resume',searchIndex.wake);
  powerMonitor.on('resume',backup.wake);
  wechatStorage = registerStorage({ipcMain,dialog,shell,videos:videoTokens,window:()=>mainWindow,connection:()=>wechat.current(),
    page:path.join(__dirname,'renderer','index.html'),home:app.getPath('userData'),
    helper:path.join(app.isPackaged ? path.join(process.resourcesPath,'wechat-runtime') : path.join(__dirname,'build',process.platform==='win32'?'wechat-runtime-win':'wechat-runtime'),process.platform==='win32'?'wechat-storage.exe':'wechat-storage'),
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
    validateImage:(url)=>!nativeImage.createFromDataURL(url).isEmpty(),
    onImageOcr: ({ chatId, id, text }) => void searchIndex?.enrichMessage({ provider: 'wechat', chatId, id, prefix: '图片文字', text }),
    notify:(event)=>{
      if(event.phase==='error')logLine(`[storage] 扫描失败 · ${event.step||'prepare'} · ${event.code} · 已盘点 ${event.count||0} 项 · 跳过 ${event.skipped||0} 项 · ${Math.round((event.endedAt-event.startedAt)/1000)} 秒`);
      if(event.phase==='done')logLine(`[storage] 扫描完成 · ${event.count||0} 项 · 核验 ${event.checked||0} 项 · 跳过 ${event.skipped||0} 项 · ${Math.round((event.endedAt-event.startedAt)/1000)} 秒`);
      if(event.phase==='trash-result'){
        const detail=event.failures.map(f=>`${f.step}/${f.reason}${f.cause!==f.reason?`(${f.cause})`:''} × ${f.count}`).join('，');
        logLine(`[storage] 清理 ${event.diagnosticId} · 移入 ${event.totals.moved} · 未移动 ${event.totals.failed} · 未执行 ${event.totals.unprocessed}${detail?` · ${detail}`:''}`);
      }
      push('bridge:wx-storage-progress',event);
    }});
  ipcMain.handle('bridge:get-status', statusSnapshot);
  handleMain('bridge:set-source', (_event, source) => switchDataSource(source), { ok: false });
  handleMain('bridge:choose-desktop-db', async () => {
    if (process.platform === 'win32') return {ok:false,error:'Windows 请使用 WhatsApp Web 扫码连接。'};
    const selection = await dialog.showOpenDialog(mainWindow, {
      title: '选择你有权读取的 WhatsApp 数据库', properties: ['openFile'],
      filters: [{ name: 'SQLite', extensions: ['sqlite', 'sqlite3', 'db'] }],
    });
    if (selection.canceled || !selection.filePaths[0]) return { canceled: true };
    return switchDataSource('desktop', selection.filePaths[0]);
  }, { canceled: true });
  handleMain('bridge:use-default-desktop-db', () => switchDataSource('desktop', defaultDesktopPath()), { ok: false });
  ipcMain.handle('bridge:probe-desktop', async () => {
    if (!service?.probeDesktop) return { ok: false, error: '当前不是 Desktop 数据源' };
    return service.probeDesktop();
  });
  handleMain('bridge:open-full-disk-access', async () => {
    if (process.platform !== 'darwin') return {ok:false,error:'当前系统不提供 macOS 磁盘授权设置。'};
    const url = 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles';
    try{await shell.openExternal(url);return {ok:true};}
    catch{return {ok:false,error:'请手动打开「系统设置 → 隐私与安全性 → 完全磁盘访问权限」。'};}
  }, { ok: false });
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
  const readerRequestAllowed=isMainRendererFrame;
  ipcMain.handle('bridge:reader-vpn-status',event=>readerRequestAllowed(event)?readerGatewayStatus():null);
  ipcMain.handle('bridge:reader-vpn-save',(event,value)=>readerRequestAllowed(event)?applyReaderGateway(value):null);
  ipcMain.handle('bridge:api-host-options', () => ({
    ok: true, host: config.apiHost || '127.0.0.1', port: configuredApiPort(), candidates: apiHostCandidates(),
  }));
  handleMain('bridge:test-api-host', (_event, host, port) => testApiHost(host, port), { ok: false });
  handleMain('bridge:set-api-host', async (_event, host, port) => {
    const result=await changeApiListener(host,port);
    if (!result.unchanged) auditEvent(apiAudit,'listener-changed',{host,port,ok:result.ok});
    return result;
  }, { ok: false });
  handleMain('bridge:set-whatsapp-api-access', (_event, enabled) => {
    const mode = config.source === 'desktop' ? 'desktop' : 'web';
    config.apiAccess ||= { whatsapp: {} };
    config.apiAccess.whatsapp ||= {};
    const previous = config.apiAccess.whatsapp[mode] === true;
    config.apiAccess.whatsapp[mode] = enabled === true;
    try { saveConfig(true); }
    catch {
      config.apiAccess.whatsapp[mode] = previous;
      return { ok: false, error: '保存共享设置失败，请重试。' };
    }
    service?.setApiAccess?.(enabled === true);
    if (previous !== (enabled===true)) auditEvent(apiAudit,enabled===true?'share-enabled':'share-disabled',{provider:'whatsapp',mode});
    publishStatus();
    return { ok: true, shared: enabled === true, mode };
  }, { ok: false });

  ipcMain.handle('bridge:get-chats', async (_event, refresh, live) => {
    if (!service || serviceState !== 'ready') return { ok: false, error: 'whatsapp_not_ready' };
    const source = service;
    const readyAt = liveInfo?.readyAt;
    while (chatsJob?.source === source && chatsJob.readyAt === readyAt) {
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
  ipcMain.handle('bridge:wa-group-members', async (_event, chatId) => {
    if (typeof chatId !== 'string' || !chatId || chatId.length > 512) return { ok: false, error: '无效会话。' };
    if (serviceState !== 'ready' || !service?.groupMembers) return { ok: false, error: '当前来源未就绪。' };
    try { return await service.groupMembers(chatId); } catch { return { ok: false, error: '暂时无法读取群成员列表。' }; }
  });
  const getSummaryBound = (provider) => provider === 'wechat' ? wechat.current() : ({ service: serviceState === 'ready' ? service : null, readyAt: liveInfo?.readyAt, account: liveInfo?.me?.wid, mode: liveInfo?.source });
  const formatLocalDayKey = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const briefingTaskRecord = (row) => ({
    id: row.id,
    provider: 'workbench',
    taskKind: 'daily_briefing',
    triggerSource: row.triggerSource || 'manual',
    dayKey: row.dayKey,
    title: row.title,
    status: row.status,
    model: row.modelName || '本地规则汇总',
    digestMarkdown: row.digestMarkdown || '',
    error: row.errorMessage || '',
    stats: row.stats || {},
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    finishedAt: row.finishedAt || null,
  });
  chatTranslation = createTranslationService({
    ipcMain,
    window: () => mainWindow,
    store,
    historyPath: path.join(app.getPath('userData'), 'translation-tasks.json'),
    currentSource: getSummaryBound,
    clipboardWriter: (text) => clipboard.writeText(text),
    notify: (event) => {
      push('bridge:translate-progress', event);
      push('bridge:summary-progress', {
        id: event.taskId,
        stage: 'translate',
        count: event.completed || 0,
        total: event.total || 0,
        status: event.status || event.type,
      });
      publishTaskCount();
    },
  });
  chatTranslation.registerIpc();
  summary = registerSummary({ ipcMain, window: () => mainWindow, store, history:createSummaryHistory(path.join(app.getPath('userData'),'summary-history.bin'),safeStorage),
    currentSource: getSummaryBound,
    notify: (event) => { push('bridge:summary-progress',event);publishTaskCount(); },
    extraTasks: async () => {
      const briefingRows = assistantStore ? (await assistantStore.listBriefingVersions({ limit: 40, includeTaskHidden: false })).map(briefingTaskRecord) : [];
      const translationRows = chatTranslation ? chatTranslation.listTaskRecords() : [];
      return [...translationRows, ...briefingRows];
    },
    removeExtraTask: async (id) => {
      if (chatTranslation?.removeTaskRecord(id)) return true;
      return (await ensureAssistant()).assistantStore.hideBriefingTask(id);
    },
    clearExtraTasks: async () => {
      chatTranslation?.clearFinishedTasks?.();
      await (await ensureAssistant()).assistantStore.clearFinishedBriefingTasks();
    },
    confirm: async ({ model, scope }) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      const day = (ts) => new Date(ts * 1000).toLocaleDateString('zh-CN');
      const span = scope.first ? `${day(scope.first)} 至 ${day(scope.last)}` : '无可用日期';
      const remote = model.type !== 'ollama';
      const route = connectionRoute(model);
      const targetDesc = model.type === 'agent'
        ? `本机 Agent CLI（${model.agentKind || 'CLI'} · 经服务商云端推理）`
        : `${route.base}${route.endpoint}${/^http:\/\//i.test(route.base) ? '（HTTP 明文传输）' : ''}`;
      const result = await dialog.showMessageBox(mainWindow, { type: 'warning', title: '确认摘要范围',
        message: remote ? '确认将聊天文本发送给外部模型？' : '本次仅能总结部分记录，是否继续？',
        detail: `${model.name} / ${model.model}\n目标：${targetDesc}\n范围：${scope.count} 条文本（${span}${scope.undated ? `；${scope.undated} 条无日期` : ''}），${scope.batches} 批\n来源：${scope.boundary}${scope.reason ? `\n${scope.reason}` : ''}\n不发送附件原件。`,
        buttons: ['取消', remote ? '发送并生成' : '生成部分摘要'], defaultId: 0, cancelId: 0, noLink: true });
      return result.response === 1;
    },
  });
  registerAiAssistant({ ipcMain, window: () => mainWindow, dialog, store, searchIndex, getBound: getSummaryBound });
  connectors = createConnectorManager(path.join(app.getPath('userData'), 'connectors.json'));
  const botQueries = createBotQueries({
    isExcluded: (provider, id) => connectors.isBlacklisted(provider, id),
    sourceIdForConnection: (provider, connection) => sourceRegistry.sourceIdForConnection(provider, connection),
    sourceFor(provider) {
      if (provider === 'wechat') {
        const { service: current, account, readyAt } = wechat.current();
        if (!current?.rangeMessages) return null;
        return { account, connection: readyAt, list: async () => (await current.conversations('all', 0, { includeAvatars: false })).chats || [],
          read: (id, range, offset = 0) => current.rangeMessages(id, 100, offset, range) };
      }
      const current = service;
      if (!current || serviceState !== 'ready' || !liveInfo?.me?.wid || !liveInfo.readyAt) return null;
      return { account: JSON.stringify([liveInfo.source, liveInfo.me.wid]), connection: liveInfo.readyAt,
        list: async () => (await current.readChats('all', undefined, { preferCache: true, metadataOnly: true })).chats || [],
        read: async (id, range, offset = 0) => {
          const page = await current.readQueryPage(id, 100, offset, { range, recentOnly: true });
          return page.coverage === 'web_recent_window' ? { ...page, partial: true } : page;
        } };
    },
    listProposals: async (options) => (await ensureAssistant()).assistantStore.listProposals(options),
    getProposal: async (id) => (await ensureAssistant()).assistantStore.getProposal(id),
    createProposal: async (item) => {
      const { assistantStore: db } = await ensureAssistant();
      const { inserted } = await db.upsertProposals([item]);
      if (inserted[0]) push('bridge:assistant-updated', { type: 'proposal-updated', proposal: inserted[0] });
      return inserted[0] || null;
    },
    updateTodoStatus: async (proposal, status, resolutionNote, canUpdate) => {
      const { assistantStore: db } = await ensureAssistant();
      const payload = resolutionNote ? { ...(proposal.payload || {}), resolutionNote } : proposal.payload;
      const updated = await db.updateProposal(proposal.id, { status, payload }, { expected: proposal, canUpdate });
      if (updated) push('bridge:assistant-updated', { type: 'proposal-updated', proposal: updated });
      return !!updated;
    },
    startFollowing: async (proposal, canUpdate) => {
      const { assistantStore: db } = await ensureAssistant();
      const updated = await db.updateProposal(proposal.id, { status: 'progressing' }, { expected: proposal, canUpdate });
      if (updated) push('bridge:assistant-updated', { type: 'proposal-updated', proposal: updated });
      return !!updated;
    },
    searchAcross: async (opts) => searchIndex?.searchAcross?.(opts) || { enabled: false, hits: [] },
    listSubscriptions: async () => (await ensureAssistant()).assistantStore.listSubscriptions(),
    upsertSubscription: async (sub) => {
      const { assistantStore: db } = await ensureAssistant();
      const saved = await db.upsertSubscription(sub);
      push('bridge:assistant-updated', { type: 'subscriptions-updated' });
      return saved;
    },
    deleteSubscription: async (id) => {
      const { assistantStore: db } = await ensureAssistant();
      const removed = await db.deleteSubscription(id);
      push('bridge:assistant-updated', { type: 'subscriptions-updated' });
      return removed;
    },
    getMissedReplyDigest: async () => (await ensureAssistant()).assistantStore.getScanBacklog('missed_reply_digest_v1'),
    modelFor(_settings) {
      try {
        const { primary, backup } = store.resolveScene('assistant');
        const supported = (record) => record?.type === 'ollama' || record?.type === 'agent'
          || (!!record && connectionRoute(record).base.startsWith('https://'));
        const resolvedPrimary = supported(primary) ? primary : null;
        const resolvedBackup = supported(backup) ? backup : null;
        const reason = resolvedPrimary ? 'ready' : !primary ? 'unconfigured' : 'unsupported';
        return {
          primary: resolvedPrimary,
          backup: resolvedBackup,
          reason,
          configuredName: primary?.name || primary?.model || '',
        };
      } catch { return { primary: null, backup: null, reason: 'unconfigured', configuredName: '' }; }
    },
    infer: async (models, instruction, data, signal, onModelAttempt) => (await askModelWithFallback({ ...models, instruction, data, onModelAttempt,
      getKey: (record) => store.credentials(record), options: { signal, instructionOnly: true, timeoutMs: 90_000, scene: 'bot' } })).text,
    onDailyBriefStart: async ({ triggerSource = 'bot', modelName = '' } = {}) => {
      const { assistantStore: db } = await ensureAssistant();
      const dayKey = formatLocalDayKey();
      const version = await db.createBriefingVersion({
        dayKey,
        title: `${dayKey} 跨平台智能简报`,
        triggerSource,
        status: 'running',
        modelName,
      });
      activeBriefingCount += 1;
      push('bridge:summary-progress', { id: version.id, stage: 'task', status: 'running', briefing: true });
      publishTaskCount();
      return version.id;
    },
    onDailyBriefFinish: async (runId, { status = 'done', digestMarkdown = '', errorMessage = '', modelName = '', durationMs = 0 } = {}) => {
      const { assistantStore: db } = await ensureAssistant();
      const updated = await db.updateBriefingVersion(runId, {
        status,
        ...(modelName ? { modelName } : {}),
        ...(digestMarkdown ? { digestMarkdown } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        stats: { durationMs },
      });
      if (status === 'done' && updated) {
        await db.saveBriefing({ dayKey: updated.dayKey, title: updated.title, digestMarkdown });
      }
      activeBriefingCount = Math.max(0, activeBriefingCount - 1);
      push('bridge:summary-progress', { id: runId, stage: 'task', status, briefing: true });
      push('bridge:assistant-updated', { type: 'proposal-updated' });
      publishTaskCount();
    },
  });
  const voiceResourcesDir = () => (app.isPackaged ? path.join(process.resourcesPath, 'wechat-runtime') : path.join(__dirname, 'build', 'wechat-runtime'));
  wechatBot = createWechatBot({ ...botQueries, transport: createWechatBotTransport(),
    storage: openBotStorage(path.join(app.getPath('userData'), 'wechat-bot.bin'), safeStorage),
    progressDelay: 9000,
    historyStore: {
      load: async (limit = 12) => (await ensureAssistant()).assistantStore.listBotTurns('wechat', limit),
      append: async (userTurn, botTurn) => {
        const { assistantStore: db } = await ensureAssistant();
        const at = Date.now();
        await db.appendBotTurn({ channel: 'wechat', role: 'user', kind: 'chat', text: userTurn.text, at });
        await db.appendBotTurn({ channel: 'wechat', role: 'assistant', kind: 'chat', text: botTurn.text, meta: botTurn.meta || null, at: at + 1 });
      },
      clear: async () => (await ensureAssistant()).assistantStore.clearBotTurns('wechat'),
    },
    qrEncode: (value) => require('qrcode').toDataURL(value, { width: 240, margin: 2 }),
    transcribeVoice: async (bytes) => {
      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
      let wav;
      if (buf.subarray(0, 12).toString('ascii').includes('#!SILK_V3')) {
        wav = (await decodeVoiceInWorker(buf)).wav;
      } else if (buf.subarray(0, 4).toString('ascii') === 'RIFF') {
        wav = buf;
      } else if (audioFormat(buf)) {
        wav = await decodeGenericVoice(buf);
      } else {
        throw new Error('voice_format');
      }
      return transcribeWechatVoice(voiceResourcesDir(), wav, { platform: process.platform, ...resolveVoiceFallback() });
    },
  });
  telegramBot = createTelegramBot({
    storage: openTelegramStorage(path.join(app.getPath('userData'), 'telegram-bot.bin'), safeStorage),
    answer: botQueries.answer,
    modelFor: botQueries.modelFor,
  });
  if (telegramBot.status().connected) telegramBot.listen();

  async function mountLocalMailFolder(dirPath) {
    try { localMailUnregister?.(); } catch {}
    localMailUnregister = null;
    localMail = null;
    if (!dirPath) return { ok: true, connected: false };
    const source = await createLocalMailSource(dirPath);
    localMail = source;
    localMailUnregister = sourceRegistry.register({
      provider: 'mail',
      mode: 'local',
      account: source.folderPath,
      indexConnection: source.folderPath,
      shared: config.mailApiShared === true,
      adapter: {
        ready: () => true,
        supports: () => false,
        conversations: () => source.conversations(),
        messages: (chatId, limit) => source.messages(chatId, limit),
      },
    });
    searchIndex?.wake();
    return {
      ok: true,
      connected: true,
      folderPath: source.folderPath,
      scannedFiles: source.scannedFiles,
      chatCount: source.chatCount,
      messageCount: source.messageCount,
      apiShared: config.mailApiShared === true,
    };
  }
  if (config.mailSourceDir) {
    void mountLocalMailFolder(config.mailSourceDir).catch(() => {});
  }
  const assistantReady = openAssistantStore(path.join(app.getPath('userData'), 'assistant.db')).then((db) => {
    assistantStore = db;
    proactiveEngine = createProactiveEngine({
      assistantStore: db,
      connectors,
      modelStore: store,
      searchIndex,
      sourceIdForConnection: (provider, connection) => sourceRegistry.sourceIdForConnection(provider, connection),
      getWechat: () => wechat.current(),
      getWhatsapp: () => serviceState === 'ready' ? { service, readyAt: liveInfo?.readyAt, pushname: liveInfo?.me?.pushname, account: liveInfo?.me?.wid } : null,
      notify: (ev) => push('bridge:assistant-updated', ev),
      onInserted: (items, context) => {
        wechatBot?.onInserted(items, context);
        const cfg = connectors?.status?.();
        if (cfg?.desktopNotify && !context?.diagnostic && !context?.backfill && !context?.bootstrap && items?.length && Notification?.isSupported?.()) {
          try {
            const first = items[0];
            const n = new Notification({
              title: context?.missedReply ? 'ChatsHub 防漏回复提醒' : `ChatsHub 工作台新增 ${items.length} 项待办`,
              body: String(first?.title || '').slice(0, 140),
            });
            n.on('click', () => { if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } });
            n.show();
          } catch {}
        }
      },
      onSubscriptionHits: (hits) => {
        wechatBot?.onSubscriptionHits(hits);
        if (Array.isArray(hits) && hits.length && telegramBot?.status?.().connected) {
          const lines = [`ChatsHub · 订阅命中 ${hits.length} 条`, ...hits.slice(0, 5).map((h) => `• [${h.chatName || '会话'} · ${h.sender || '成员'}] ${String(h.text || '').slice(0, 140)}`)];
          void telegramBot.pushText(lines.join('\n')).catch(() => {});
        }
        const cfg = connectors?.status?.();
        if (Array.isArray(hits) && hits.length && cfg?.desktopNotify && Notification?.isSupported?.()) {
          try {
            const first = hits[0];
            const n = new Notification({
              title: `ChatsHub 订阅命中（${hits.length} 条）`,
              body: `[${first.chatName || '会话'}] ${first.sender || ''}: ${String(first.text || '').slice(0, 120)}`,
            });
            n.on('click', () => { if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } });
            n.show();
          } catch {}
        }
        if (Array.isArray(hits) && hits.length && cfg?.briefingSchedule?.channels?.webhook && cfg?.briefingSchedule?.webhookUrl) {
          const md = hits.slice(0, 5).map((h) => `- **[${h.chatName || '会话'} · ${h.sender || '成员'}]** ${String(h.text || '').slice(0, 140)}`).join('\n');
          void connectors.sendBriefingWebhook({ title: `ChatsHub 订阅命中（${hits.length} 条）`, markdown: md }).catch(() => {});
        }
      },
    });
    briefingScheduler = createBriefingScheduler({
      assistantStore: db,
      connectors,
      generateSlotBriefing: ({ slot, triggerSource }) => runBriefingGeneration({ triggerSource, slot }),
      deliverDesktop: ({ title, body }) => {
        if (!Notification?.isSupported?.()) return { ok: false, skipped: true };
        const n = new Notification({ title, body: String(body || '').replace(/\n+/g, ' ').slice(0, 180) });
        n.on('click', () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
          }
        });
        n.show();
        return { ok: true };
      },
      deliverWechatBot: async ({ slot, text }) => {
        const wx = await wechatBot?.pushBriefing?.({ slot, text });
        if (telegramBot?.status?.().connected) {
          void telegramBot.pushText(text).catch(() => {});
        }
        return wx;
      },
      deliverWebhook: ({ title, markdown }) => connectors.sendBriefingWebhook({ title, markdown }),
    });
    proactiveEngine.startAutopilot();
    briefingScheduler.start();
    const initialRun = setTimeout(() => {
      if (!isQuitting) proactiveEngine.scheduleAutoCheck('startup');
    }, 12_000);
    initialRun.unref?.();
    return db;
  });
  const ensureAssistant = async () => { await assistantReady; return { assistantStore, proactiveEngine }; };
  if (wechatBot.status().connected) wechatBot.listen();

  const botActions = new Map([
    ['status', () => wechatBot.status()], ['connect', () => wechatBot.connect()],
    ['conversation', () => wechatBot.conversation()],
    ['logs', () => wechatBot.logs()],
    ['cancel', () => wechatBot.cancelLogin()],
    ['resume', () => wechatBot.listen()],
    ['scopes', async () => ({ ok: true, scopes: await wechatBot.candidates() })], ['configure', (data) => wechatBot.configure(data)],
    ['test', () => wechatBot.test()], ['disconnect', () => wechatBot.disconnect()],
  ]);
  handleMain('bridge:wechat-bot', async (_event, action, data) => {
    if (isQuitting || !botActions.has(action)) return { ok: false };
    try { return await botActions.get(action)(data); }
    catch { return { ok: false, error: '机器人操作未完成，请检查系统安全存储与连接状态后重试。' }; }
  }, { ok: false });

  handleMain('bridge:connectors-status', () => connectors.status(), { ok: false });
  handleMain('bridge:connectors-blacklist-candidates', async () => {
    const chats = [];
    const collect = (provider, rows) => {
      for (const c of rows || []) if (c.id) chats.push({ provider, chatId: c.id, chatName: c.name || c.id,
        isGroup: !!c.isGroup, lastMessageTime: c.lastMessageTime });
    };
    const wx = wechat.current();
    const wa = serviceState === 'ready' ? service : null;
    const [wxRows, waRows] = await Promise.all([
      wx?.service?.ready?.() ? wx.service.conversations('all', 0, { includeAvatars: false }).catch(() => null) : null,
      wa ? wa.readChats('all', undefined, { preferCache: true, metadataOnly: true }).catch(() => null) : null,
    ]);
    if (wechat.current()?.service === wx?.service) collect('wechat', wxRows?.chats);
    if (service === wa) collect('whatsapp', waRows?.chats);
    return { ok: true, chats };
  }, { ok: false, chats: [] });
  handleMain('bridge:connectors-update', async (_event, patch) => {
    const res = connectors.updatePreferences(patch);
    if (patch?.missedReplyRadar?.muteRemoveKey && assistantStore) {
      const counts = (await assistantStore.getScanBacklog?.('missed_reply_dismiss_counts_v1').catch(() => null)) || {};
      if (patch.missedReplyRadar.muteRemoveKey in counts) {
        delete counts[patch.missedReplyRadar.muteRemoveKey];
        await assistantStore.saveScanBacklog?.('missed_reply_dismiss_counts_v1', counts).catch(() => {});
      }
    }
    if (typeof patch?.autopilot === 'boolean' || Number.isInteger(patch?.autoIntervalMinutes)) proactiveEngine?.startAutopilot();
    if (typeof patch?.customPrompt === 'string') proactiveEngine?.scheduleLiveCheck?.({ trigger: 'prompt_update', reason: '自定义规则修改' });
    if (patch?.missedReplyRadar) proactiveEngine?.scheduleLiveCheck?.({ trigger: 'radar_update', reason: '防漏规则修改' });
    if (patch?.briefingSchedule) briefingScheduler?.start();
    return res;
  }, { ok: false });
  handleMain('bridge:connectors-test-webhook', async (_event, input = {}) => {
    try {
      return await connectors.testWebhook(input || {});
    } catch (e) {
      return { ok: false, error: e?.message || 'Webhook 测试发送失败。' };
    }
  }, { ok: false });
  handleMain('bridge:connectors-authorize', async (_event, id, opts) => {
    try {
      return await connectors.authorize(id, opts);
    } catch (e) {
      return { ok: false, error: e?.message || '授权失败。', needsSystemPrivacy: !!e?.needsSystemPrivacy };
    }
  }, { ok: false });
  handleMain('bridge:connectors-choose-markdown-dir', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, canceled: true };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择 Markdown / Obsidian 归档目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (picked.canceled || !picked.filePaths?.[0]) return { ok: false, canceled: true };
    return connectors.authorize('markdown', { folderPath: picked.filePaths[0] });
  }, { ok: false });
  handleMain('bridge:connectors-choose-ics-dir', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, canceled: true };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择 .ics 标准日历保存目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (picked.canceled || !picked.filePaths?.[0]) return { ok: false, canceled: true };
    return connectors.authorize('ics', { folderPath: picked.filePaths[0] });
  }, { ok: false });
  handleMain('bridge:summary-telemetry', (_event, range) => aiTelemetry.summary(range), { ok: false });
  handleMain('bridge:summary-telemetry-reset', () => aiTelemetry.reset(), { ok: false });
  handleMain('bridge:storage-wa-cache-summary', async () => {
    const dirBytes = async (rootDir, maxEntries = 2000) => {
      let bytes = 0, files = 0, seen = 0;
      const walk = async (dir) => {
        if (seen >= maxEntries) return;
        let entries;
        try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          if (seen++ >= maxEntries) break;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) await walk(full);
          else if (ent.isFile()) {
            const st = await fs.promises.stat(full).catch(() => null);
            if (st) { bytes += st.size; files += 1; }
          }
        }
      };
      await walk(rootDir);
      return { bytes, files };
    };
    const webCache = await dirBytes(path.join(app.getPath('userData'), 'web-cache'));
    const sessionCache = await dirBytes(path.join(app.getPath('userData'), '.wwebjs_auth'));
    return {
      ok: true,
      webCacheEnabled: config.webCache === true,
      webCacheBytes: webCache.bytes,
      webCacheFiles: webCache.files,
      sessionBytes: sessionCache.bytes,
      totalBytes: webCache.bytes + sessionCache.bytes,
    };
  }, { ok: false });
  handleMain('bridge:open-privacy-automation', async () => {
    if (process.platform !== 'darwin') return { ok: false, error: '仅 macOS 提供自动化隐私设置。' };
    try {
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Automation');
      return { ok: true };
    } catch {
      return { ok: false, error: '请手动打开「系统设置 → 隐私与安全性 → 自动化」。' };
    }
  }, { ok: false });

  handleMain('bridge:assistant-state', async (_event, offset) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    return eng.getWorkspaceState(offset);
  }, { ok: false });
  handleMain('bridge:assistant-mark-seen', async (_event, id, throughCount) => {
    const { assistantStore: store } = await ensureAssistant();
    return { ok: await store.markProposalSeen(id, throughCount) };
  }, { ok: false });
  handleMain('bridge:assistant-subscriptions', async () => {
    const { assistantStore: db } = await ensureAssistant();
    return { ok: true, subscriptions: await db.listSubscriptions() };
  }, { ok: false, subscriptions: [] });
  handleMain('bridge:assistant-subscription-upsert', async (_event, input) => {
    const { assistantStore: db } = await ensureAssistant();
    const item = await db.upsertSubscription(input);
    push('bridge:assistant-updated', { type: 'subscriptions-updated' });
    return { ok: true, item, subscriptions: await db.listSubscriptions() };
  }, { ok: false });
  handleMain('bridge:assistant-subscription-toggle', async (_event, id, enabled) => {
    const { assistantStore: db } = await ensureAssistant();
    const item = await db.toggleSubscription(id, enabled);
    push('bridge:assistant-updated', { type: 'subscriptions-updated' });
    return { ok: true, item, subscriptions: await db.listSubscriptions() };
  }, { ok: false });
  handleMain('bridge:assistant-subscription-delete', async (_event, id) => {
    const { assistantStore: db } = await ensureAssistant();
    const removed = await db.deleteSubscription(id);
    push('bridge:assistant-updated', { type: 'subscriptions-updated' });
    return { ok: removed, subscriptions: await db.listSubscriptions() };
  }, { ok: false });
  handleMain('bridge:assistant-trace', async () => {
    const { proactiveEngine: eng } = await ensureAssistant();
    return eng.getTraceState();
  }, { ok: false });
  handleMain('bridge:assistant-run', async (_event, opts) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    try {
      return await eng.runCycle(opts || {});
    } catch (e) {
      return { ok: false, error: e?.message || '扫描执行失败。', traceState: await eng.getTraceState() };
    }
  }, { ok: false });
  handleMain('bridge:assistant-ask', async (_event, input) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    try {
      return await eng.askAndPersist(input || {});
    } catch (e) {
      return { ok: false, error: e?.message || '跨会话 AI 问答失败。' };
    }
  }, { ok: false });
  handleMain('bridge:assistant-approve', async (_event, id, overrides) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    try {
      const options = { ...overrides, resetUncertainDelivery: false };
      if (overrides?.resetUncertainDelivery === true) {
        const confirmation = await dialog.showMessageBox(mainWindow, {
          type: 'warning', message: '确认目标应用中没有重复记录？',
          detail: '上次写入可能已成功。只有确认目标应用中没有对应记录后，才应重新写入。',
          buttons: ['取消', '已核对，重新写入'], defaultId: 0, cancelId: 0,
        });
        if (confirmation.response !== 1) return { ok: false, cancelled: true };
        options.resetUncertainDelivery = true;
      }
      return await eng.approveProposal(id, options);
    } catch (e) {
      return { ok: false, needsDeliveryCheck: e?.code === 'delivery_uncertain', error: e?.message || '执行批准动作失败。' };
    }
  }, { ok: false });
  handleMain('bridge:assistant-progress', async (_event, id, note) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    try { return await eng.progressProposal(id, note || ''); }
    catch (e) { return { ok: false, error: e?.message || '移入跟进失败。' }; }
  }, { ok: false });
  handleMain('bridge:assistant-create', async (_event, input) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    try { return await eng.createManualProposal(input || {}); }
    catch (e) { return { ok: false, error: e?.message || '创建待办或日程失败。' }; }
  }, { ok: false });
  handleMain('bridge:assistant-batch', async (_event, input) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    try { return await eng.batchProposals(input || {}); }
    catch (e) { return { ok: false, error: e?.message || '批量操作失败。' }; }
  }, { ok: false });
  async function resolveWorkbenchExportRows(db, input = {}) {
    const scope = ['filtered', 'all', 'ids'].includes(input?.scope) ? input.scope : 'filtered';
    if (scope === 'ids' && Array.isArray(input.ids) && input.ids.length) {
      const wanted = new Set(input.ids.filter((id) => typeof id === 'string'));
      const all = await db.listProposals({ status: 'all', limit: 1000 });
      return { scope, rows: all.filter((item) => wanted.has(item.id)), scopeLabel: '智能工作台 · 选中事项导出' };
    }
    if (scope === 'filtered' && input.filters && typeof input.filters === 'object') {
      const rows = await db.listProposals({ limit: 1000, workspace: input.filters });
      return { scope, rows, scopeLabel: '智能工作台 · 筛选结果导出' };
    }
    const rows = await db.listProposals({ status: 'all', limit: 1000 });
    return { scope, rows, scopeLabel: '智能工作台 · 全部事项导出' };
  }
  function buildWorkbenchExportFilterSummary(input = {}, count = 0) {
    const tabLabels = { pending: '待确认', progressing: '跟进中', done: '已完成', ignored: '已忽略', all: '全部状态' };
    const kindLabels = { calendar_event: '日程事件', reminder_todo: '提醒待办', open_loop: '未闭环事项', meeting_briefing: '会前准备' };
    const srcLabels = { wechat: '仅微信', whatsapp: '仅 WhatsApp' };
    if (input.scope === 'ids') return `已选定 ${count} 项`;
    if (input.scope === 'all') return `全部事项（${count} 项）`;
    const f = input.filters || {};
    return [tabLabels[f.tab] || '当前筛选', f.kind ? (kindLabels[f.kind] || f.kind) : '', f.source ? (srcLabels[f.source] || f.source) : '', f.q ? `关键词“${f.q}”` : '']
      .filter(Boolean).join(' · ') || `当前筛选（${count} 项）`;
  }
  async function runWorkbenchExport(input = {}) {
    const startedMs = Date.now();
    const { assistantStore: db } = await ensureAssistant();
    const format = ['md', 'csv', 'json'].includes(input?.format) ? input.format : 'md';
    const includeEvidence = input?.includeEvidence !== false;
    const { scope, rows, scopeLabel } = await resolveWorkbenchExportRows(db, input);
    const content = formatWorkbenchExport(rows, { format, includeEvidence, scopeLabel });
    const filterSummary = buildWorkbenchExportFilterSummary({ ...input, scope }, rows.length);
    const replay = { taskKind: 'workbench_ledger', format, includeEvidence, scope, ...(input.filters ? { filters: input.filters } : {}), ...(input.ids ? { ids: input.ids } : {}) };
    const formatNames = { md: 'Markdown', csv: 'CSV', json: 'JSON' };
    if (input?.clipboardOnly) {
      clipboard.writeText(content);
      exportController?.recordExternalExportTask?.({
        taskKind: 'workbench_ledger',
        title: `工作台台账（${formatNames[format]} 剪贴板）`,
        format,
        clipboardOnly: true,
        status: 'done',
        count: rows.length,
        filterSummary,
        includeEvidence,
        durationMs: Math.max(0, Date.now() - startedMs),
        detail: `已导出 ${rows.length} 项到系统剪贴板`,
        replay,
      });
      return { ok: true, count: rows.length, copied: true };
    }
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, canceled: true };
    const extLabels = { md: 'Markdown 文档', csv: 'CSV 表格', json: 'JSON 数据' };
    const dayKey = formatLocalDayKey();
    const picked = await dialog.showSaveDialog(mainWindow, {
      title: '导出智能工作台记录',
      defaultPath: path.join(app.getPath('downloads'), `ChatsHub-工作台-${dayKey}.${format}`),
      filters: [{ name: extLabels[format], extensions: [format] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    try {
      await fs.promises.writeFile(picked.filePath, content, 'utf8');
      exportController?.recordExternalExportTask?.({
        taskKind: 'workbench_ledger',
        title: `工作台台账（${formatNames[format]}）`,
        format,
        destination: picked.filePath,
        status: 'done',
        count: rows.length,
        filterSummary,
        includeEvidence,
        outputBytes: Buffer.byteLength(content, 'utf8'),
        durationMs: Math.max(0, Date.now() - startedMs),
        detail: `已保存 ${rows.length} 项至 ${path.basename(picked.filePath)}`,
        replay,
      });
      return { ok: true, count: rows.length, filePath: picked.filePath };
    } catch (err) {
      const message = err?.message || '写入导出文件失败';
      exportController?.recordExternalExportTask?.({
        taskKind: 'workbench_ledger',
        title: `工作台台账（${formatNames[format]}）`,
        format,
        destination: picked.filePath,
        status: 'failed',
        count: rows.length,
        filterSummary,
        includeEvidence,
        error: message,
        durationMs: Math.max(0, Date.now() - startedMs),
        detail: message,
        replay,
      });
      return { ok: false, error: message };
    }
  }
  handleMain('bridge:assistant-export', (_event, input = {}) => runWorkbenchExport(input), { ok: false });
  async function runBriefingGeneration({ triggerSource = 'manual', slot = 'daily' } = {}) {
    const { assistantStore: db } = await ensureAssistant();
    const dayKey = formatLocalDayKey();
    const resolvedModel = store.resolveScene?.('assistant')?.primary;
    const modelName = resolvedModel?.name || resolvedModel?.model || '本地规则汇总';
    const slotTag = slot === 'morning' ? '早报' : slot === 'evening' ? '晚报' : '跨平台智能简报';
    const title = `${dayKey} ${slotTag}`;
    const startedMs = Date.now();
    const version = await db.createBriefingVersion({
      dayKey,
      title,
      triggerSource,
      status: 'running',
      modelName,
    });
    activeBriefingCount += 1;
    push('bridge:summary-progress', { id: version.id, stage: 'task', status: 'running', briefing: true });
    push('bridge:assistant-updated', { type: 'proposal-updated' });
    publishTaskCount();
    try {
      const res = await botQueries.dailyBrief({ workbench: true, history: true, scopeMode: 'all', scopes: [], skipBriefingRecord: true, slot }, new AbortController().signal, () => {});
      const digestMarkdown = res?.text || '今日暂无工作台或群聊摘要。';
      await db.updateBriefingVersion(version.id, {
        status: 'done',
        digestMarkdown,
        modelName,
        stats: { durationMs: Math.max(0, Date.now() - startedMs) },
      });
      const briefing = await db.saveBriefing({
        dayKey,
        title,
        digestMarkdown,
      });
      push('bridge:assistant-updated', { type: 'proposal-updated' });
      return {
        ok: true,
        digestMarkdown,
        briefing,
        briefings: await db.listBriefings(7),
        briefingVersions: await db.listBriefingVersions({ limit: 40, includeTaskHidden: true }),
      };
    } catch (e) {
      const errorMessage = e?.message || '生成今日简报失败。';
      await db.updateBriefingVersion(version.id, {
        status: 'failed',
        errorMessage,
        stats: { durationMs: Math.max(0, Date.now() - startedMs) },
      }).catch(() => {});
      return { ok: false, error: errorMessage };
    } finally {
      activeBriefingCount = Math.max(0, activeBriefingCount - 1);
      push('bridge:summary-progress', { id: version.id, stage: 'task', status: 'done', briefing: true });
      publishTaskCount();
    }
  }
  handleMain('bridge:assistant-generate-briefing', () => runBriefingGeneration({ triggerSource: 'manual', slot: 'daily' }), { ok: false });
  handleMain('bridge:assistant-trigger-briefing-slot', async (_event, slot = 'morning') => {
    await ensureAssistant();
    const safeSlot = slot === 'evening' ? 'evening' : 'morning';
    if (!briefingScheduler) return { ok: false, error: '简报调度服务未就绪。' };
    return briefingScheduler.runSlot(safeSlot, { manual: true });
  }, { ok: false });
  handleMain('bridge:profile-export', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, canceled: true };
    const { assistantStore: db } = await ensureAssistant();
    const picked = await dialog.showSaveDialog(mainWindow, {
      title: '导出 ChatsHub 工作台配置迁移包',
      defaultPath: path.join(app.getPath('downloads'), `ChatsHub-配置迁移-${formatLocalDayKey()}.json`),
      filters: [{ name: 'ChatsHub 配置包', extensions: ['json'] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    const plansRes = backup?.plans ? await backup.plans().catch(() => null) : null;
    const bundle = await exportProfileBundle({
      connectors,
      assistantStore: db,
      modelStore: store,
      backupPlans: plansRes?.plans || [],
    });
    await fs.promises.writeFile(picked.filePath, JSON.stringify(bundle, null, 2), { mode: 0o600 });
    return { ok: true, filePath: picked.filePath };
  }, { ok: false });
  handleMain('bridge:profile-import', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, canceled: true };
    const { assistantStore: db } = await ensureAssistant();
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择 ChatsHub 配置迁移包 (.json)',
      properties: ['openFile'],
      filters: [{ name: 'ChatsHub 配置包', extensions: ['json'] }],
    });
    if (picked.canceled || !picked.filePaths?.[0]) return { ok: false, canceled: true };
    const raw = JSON.parse(await fs.promises.readFile(picked.filePaths[0], 'utf8'));
    const result = await importProfileBundle(raw, { connectors, assistantStore: db });
    proactiveEngine?.startAutopilot?.();
    briefingScheduler?.start?.();
    push('bridge:assistant-updated', { type: 'subscriptions-updated' });
    return { ...result, connectors: connectors.status() };
  }, { ok: false });
  handleMain('bridge:telegram-bot', async (_event, action, data) => {
    if (!telegramBot) return { ok: false };
    try {
      if (action === 'status') return telegramBot.status();
      if (action === 'connect') return await telegramBot.connect(data || {});
      if (action === 'configure') return telegramBot.configure(data || {});
      if (action === 'test') return await telegramBot.test();
      if (action === 'disconnect') return telegramBot.disconnect();
      return { ok: false };
    } catch (e) {
      return { ok: false, error: e?.message || 'Telegram Bot 操作失败。' };
    }
  }, { ok: false });
  handleMain('bridge:mail-status', () => ({
    ok: true,
    connected: !!localMail?.ready?.(),
    folderPath: localMail?.folderPath || config.mailSourceDir || '',
    scannedFiles: localMail?.scannedFiles || 0,
    chatCount: localMail?.chatCount || 0,
    messageCount: localMail?.messageCount || 0,
    apiShared: config.mailApiShared === true,
  }), { ok: false });
  handleMain('bridge:mail-choose-dir', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, canceled: true };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择包含 .eml / .mbox 的本地邮件目录',
      properties: ['openDirectory'],
    });
    if (picked.canceled || !picked.filePaths?.[0]) return { ok: false, canceled: true };
    const res = await mountLocalMailFolder(picked.filePaths[0]);
    config.mailSourceDir = picked.filePaths[0];
    saveConfig(true);
    return res;
  }, { ok: false });
  handleMain('bridge:mail-disconnect', async () => {
    config.mailSourceDir = '';
    saveConfig(true);
    await mountLocalMailFolder('');
    searchIndex?.wake();
    return { ok: true, connected: false };
  }, { ok: false });
  handleMain('bridge:mail-set-api-access', async (_event, shared) => {
    config.mailApiShared = shared === true;
    saveConfig(true);
    if (config.mailSourceDir) await mountLocalMailFolder(config.mailSourceDir);
    return { ok: true, apiShared: config.mailApiShared };
  }, { ok: false });
  handleMain('bridge:assistant-copy-briefing', async (_event, id) => {
    const { assistantStore: db } = await ensureAssistant();
    const version = await db.getBriefingVersion(id);
    if (!version?.digestMarkdown) return { ok: false, error: '找不到该简报正文。' };
    clipboard.writeText(version.digestMarkdown);
    return { ok: true };
  }, { ok: false });
  handleMain('bridge:assistant-save-briefing-file', async (_event, id) => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, canceled: true };
    const { assistantStore: db } = await ensureAssistant();
    const version = await db.getBriefingVersion(id);
    if (!version?.digestMarkdown) return { ok: false, error: '没有可保存的简报正文。' };
    const picked = await dialog.showSaveDialog(mainWindow, {
      title: '另存简报为 Markdown',
      defaultPath: path.join(app.getPath('downloads'), `ChatsHub-每日简报-${version.dayKey}.md`),
      filters: [{ name: 'Markdown 文档', extensions: ['md'] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    const startedMs = Date.now();
    await fs.promises.writeFile(picked.filePath, version.digestMarkdown, 'utf8');
    exportController?.recordExternalExportTask?.({
      taskKind: 'briefing_markdown',
      title: `${version.title}（简报导出）`,
      format: 'md',
      destination: picked.filePath,
      status: 'done',
      count: 1,
      filterSummary: `每日简报 · ${version.dayKey}`,
      includeEvidence: false,
      outputBytes: Buffer.byteLength(version.digestMarkdown, 'utf8'),
      durationMs: Math.max(0, Date.now() - startedMs),
      detail: `已保存至 ${path.basename(picked.filePath)}`,
      replay: { taskKind: 'briefing_markdown', briefingVersionId: version.id },
    });
    return { ok: true, filePath: picked.filePath };
  }, { ok: false });
  handleMain('bridge:assistant-undo', async (_event, id) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    try {
      return await eng.undoProposal(id);
    } catch (e) {
      return { ok: false, error: e?.message || '撤回操作失败。' };
    }
  }, { ok: false });
  handleMain('bridge:assistant-dismiss', async (_event, id, opts) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    return eng.dismissProposal(id, opts || {});
  }, { ok: false });
  handleMain('bridge:assistant-resolve', async (_event, id, note) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    return eng.resolveProposal(id, note || '');
  }, { ok: false });
  handleMain('bridge:assistant-reopen', async (_event, id, reason) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    try { return await eng.reopenProposal(id, reason || ''); }
    catch (e) { return { ok: false, error: e?.message || '重新打开失败。' }; }
  }, { ok: false });
  handleMain('bridge:assistant-delete', async (_event, id) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    return eng.deleteProposal(id);
  }, { ok: false });
  handleMain('bridge:assistant-detach-evidence', async (_event, id, opts) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    try {
      return await eng.detachEvidenceItem(id, opts || {});
    } catch (e) {
      return { ok: false, error: e?.message || '移出时间线失败。' };
    }
  }, { ok: false });
  handleMain('bridge:assistant-reanalyze', async (_event, id, opts) => {
    const { proactiveEngine: eng } = await ensureAssistant();
    try {
      return await eng.reanalyzeProposal(id, opts || {});
    } catch (e) {
      return { ok: false, error: e?.message || '更新分析失败。' };
    }
  }, { ok: false });
  handleMain('bridge:assistant-evidence-context', async (_event, input) => {
    const { assistantStore: db } = await ensureAssistant();
    try {
      return await resolveEvidenceContext({
        input: input || {},
        getBound: getSummaryBound,
        sourceIdForConnection: (provider, connection) => sourceRegistry.sourceIdForConnection(provider, connection),
        assistantStore: db,
      });
    } catch (e) {
      return { ok: false, error: e?.message || '读取上下文失败。' };
    }
  }, { ok: false });
  handleMain('bridge:assistant-evidence-target', async (_event, input) => {
    try {
      return await resolveEvidenceTarget({
        input: input || {},
        getBound: getSummaryBound,
        sourceIdForConnection: (provider, connection) => sourceRegistry.sourceIdForConnection(provider, connection),
      });
    } catch (e) {
      return { ok: false, error: e?.message || '解析来源连接失败。' };
    }
  }, { ok: false });
  handleMain('bridge:assistant-save-briefing', async (_event, dayKey, targetConnector = 'notes') => {
    const { assistantStore: db } = await ensureAssistant();
    const b = dayKey ? await db.getBriefing(dayKey) : (await db.listBriefings(1))[0];
    if (!b) return { ok: false, error: '找不到该日期的简报内容。' };
    try {
      const ref = await connectors.execute({
        id: `brief-${b.dayKey}`,
        kind: 'note_digest',
        title: b.title,
        summary: b.digestMarkdown || b.highlights?.join('\n') || '暂无正文',
        payload: { title: b.title, body: b.digestMarkdown, targetConnector },
      });
      return { ok: true, externalRef: ref };
    } catch (e) {
      return { ok: false, error: e?.message || '写入简报失败。' };
    }
  }, { ok: false });
  ipcMain.handle('bridge:radar-scan', async (event, input) => {
    if (!isMainRendererFrame(event)) return { ok: false, error: '当前页面无权执行雷达扫描。' };
    const days = Number.isInteger(input?.days) ? input.days : 3;
    try {
      return await scanRadar({
        days,
        getWechat: () => wechat.current(),
        getWhatsapp: () => serviceState === 'ready' ? { service, readyAt: liveInfo?.readyAt, pushname: liveInfo?.me?.pushname, account: liveInfo?.me?.wid } : null,
      });
    } catch (e) {
      return { ok: false, error: e?.message || '雷达简报扫描失败。' };
    }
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
  const scopedChatRequest = (handler, error) => async (_event, input) => {
    const { chatId, readyAt } = input || {}, source = service;
    const valid = (v) => typeof v === 'string' && v.length > 0 && v.length <= 512;
    const sameSource = () => !!source && source === service && serviceState === 'ready' && readyAt === liveInfo?.readyAt;
    if (!sameSource() || !valid(chatId)) return { ok: false, error: '会话来源已变更，请重新打开。' };
    try {
      const result = await handler(source, chatId, input);
      return sameSource() ? result : { ok: false, error: '会话来源已变更，请重新打开。' };
    } catch { return { ok: false, error }; }
  };
  ipcMain.handle('bridge:wa-date-window', scopedChatRequest((s, chat, input) => s.dateWindow(chat, input.startTs, input.endTs), '未能按日期定位消息，请稍后重试。'));
  ipcMain.handle('bridge:wa-chat-media', scopedChatRequest((s, chat, input) => s.chatMedia(chat, { category: input.category, limit: input.limit, offset: input.offset }), '未能读取媒体与文件清单。'));
  ipcMain.handle('bridge:message-context', scopedThreadRequest((s, chat, id, input) => summary.context(input.refId, chat, id) || s.messageContext(chat, id), '无法读取原文，请稍后重试。'));
  ipcMain.handle('bridge:read-image', scopedThreadRequest(async (s, chat, id) => {
    const url = await s.readImage(chat, id);
    return url ? { ok: true, url } : { ok: false, error: '图片已不可用或超出预览大小。' };
  }, '图片暂未取到，请稍后重试。'));
  handleMain('bridge:web-cache', (_event, action) => {
    if (!['enable', 'disable', 'clear'].includes(action)) return { ok: false, error: '无效操作' };
    return manageService(async () => {
      if (action === 'clear' && (!service || config.source === 'desktop')) {
        // The Desktop provider cannot hold a Web cache handle.
        await fs.promises.rm(path.join(app.getPath('userData'), 'web-cache'), { recursive: true, force: true });
      } else await service?.setWebCache(action === 'enable', action === 'clear');
      const previous = config.webCache;
      config.webCache = action === 'enable';
      try { saveConfig(true); }
      catch (e) { config.webCache = previous; return { ok: false, error: `缓存设置未保存：${e.message}` }; }
      if(action==='clear')await searchIndex?.clearWeb();
      publishStatus();
      return { ok: true };
    });
  }, { ok: false });
  exportController = registerExportIpc({
    ipcMain, dialog, shell, window: () => mainWindow,
    historyPath: path.join(app.getPath('userData'), 'export-tasks.json'),
    getSource: (provider, readyOnly = false) => provider === 'wechat'
      ? wechat.current()
      : { service: !readyOnly || serviceState === 'ready' ? service : null, readyAt: liveInfo?.readyAt, mode: config.source },
    getAccountId: (provider, current) => provider === 'wechat' ? current.service?.mediaAccount?.() : liveInfo?.me?.wid,
    stickers, logLine, push, onTaskCountChange: publishTaskCount,
    onRerunExternalExport: async (taskView, replay) => {
      if (replay?.taskKind === 'briefing_markdown') {
        const { assistantStore: db } = await ensureAssistant();
        const version = await db.getBriefingVersion(replay.briefingVersionId);
        if (!version?.digestMarkdown) return { ok: false, error: '找不到原简报正文。' };
        if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, canceled: true };
        const picked = await dialog.showSaveDialog(mainWindow, {
          title: '重新导出简报为 Markdown',
          defaultPath: path.join(app.getPath('downloads'), `ChatsHub-每日简报-${version.dayKey}.md`),
          filters: [{ name: 'Markdown 文档', extensions: ['md'] }],
        });
        if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
        await fs.promises.writeFile(picked.filePath, version.digestMarkdown, 'utf8');
        exportController.recordExternalExportTask({
          taskKind: 'briefing_markdown', title: `${version.title}（简报导出）`, format: 'md',
          destination: picked.filePath, status: 'done', count: 1, filterSummary: `每日简报 · ${version.dayKey}`,
          includeEvidence: false, outputBytes: Buffer.byteLength(version.digestMarkdown, 'utf8'),
          detail: `已保存至 ${path.basename(picked.filePath)}`, replay,
        });
        return { ok: true, filePath: picked.filePath };
      }
      if (replay?.taskKind === 'workbench_ledger') {
        return runWorkbenchExport({ ...replay, clipboardOnly: taskView.clipboardOnly === true && taskView.status === 'done' && !taskView.destination });
      }
      return { ok: false, error: '不支持重导该记录。' };
    },
    onCopyExternalExport: async (taskView, replay) => {
      if (replay?.taskKind === 'briefing_markdown') {
        const { assistantStore: db } = await ensureAssistant();
        const version = await db.getBriefingVersion(replay.briefingVersionId);
        if (!version?.digestMarkdown) return { ok: false, error: '找不到原简报正文。' };
        clipboard.writeText(version.digestMarkdown);
        return { ok: true };
      }
      if (replay?.taskKind === 'workbench_ledger') {
        const { assistantStore: db } = await ensureAssistant();
        const { rows, scopeLabel } = await resolveWorkbenchExportRows(db, replay);
        clipboard.writeText(formatWorkbenchExport(rows, { format: replay.format, includeEvidence: replay.includeEvidence !== false, scopeLabel }));
        return { ok: true, count: rows.length };
      }
      if (taskView.provider === 'workbench' && taskView.destination && fs.existsSync(taskView.destination)) {
        clipboard.writeText(await fs.promises.readFile(taskView.destination, 'utf8'));
        return { ok: true };
      }
      return { ok: false, error: '没有可复制的导出内容。' };
    },
  });
  handleMain('bridge:wx-db-reveal', () => {
    try {
      const value = openWechatCredentials(path.join(app.getPath('userData'), 'wechat-connection.json'), safeStorage).read();
      return {ok:true,key:value.key};
    } catch { return {ok:false,error:'没有可读取的已保存数据库密钥。'}; }
  }, { ok: false });
  handleMain('bridge:wx-db-copy', () => {
    try {
      const value = openWechatCredentials(path.join(app.getPath('userData'), 'wechat-connection.json'), safeStorage).read();
      clipboard.writeText(value.key); return {ok:true};
    } catch { return {ok:false,error:'没有可复制的已保存数据库密钥。'}; }
  }, { ok: false });
  handleMain('bridge:copy-token', () => {
    clipboard.writeText(token);
    return { ok: true };
  }, { ok: false });

  ipcMain.handle('bridge:wa-browser-options', () => ({preference:browserPreference(),choices:publicBrowserChoices(findBrowsers())}));
  handleMain('bridge:wa-set-browser', (_event, preference) => manageService(async () => {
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
  }), { ok: false });

  handleMain('bridge:wa-open-login', () => manageService(async () => {
    if (config.source === 'desktop') return {ok:false,error:'请先切换到 WhatsApp Web。'};
    if (!service) await startBridgeService();
    return service.openWebLogin();
  }), { ok: false });
  ipcMain.handle('bridge:wa-focus-login', async () => {
    try { return {ok: !!await service?.focusLoginBrowser?.()}; }
    catch { return {ok:false}; }
  });
  handleMain('bridge:restart-service', async () => manageService(restartService), { ok: false });

  handleMain('bridge:open-logs', async () => {
    const error = await shell.openPath(logPath);
    if (error) return { ok: false, error };
    return { ok: true, path: logPath };
  }, { ok: false });

  handleMain('bridge:clear-logs', () => {
    logBuffer.clear();
    publishLogs();
    return { ok: true };
  }, { ok: false });

  handleMain('bridge:copy-text', (_event, text) => {
    clipboard.writeText(String(text || ''));
    return { ok: true };
  }, { ok: false });

  // 显示 Token：仅在用户主动点击“显示”时才把明文交给渲染进程展示
  handleMain('bridge:reveal-token', () => ({ token }));

  handleMain('bridge:regenerate-token', async () => {
    const result=await manageService(regenerateToken);
    auditEvent(apiAudit,'token-rotated',{ok:result.ok});
    return result;
  }, { ok: false });

  handleMain('bridge:test-api', async (_event, pathName) => testApi(pathName), { ok: false });

  handleMain('bridge:logout', async () => manageService(logoutAndClearSession), { ok: false });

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

  ipcMain.handle('bridge:get-theme-style', () => ({ style: themeStyle() }));
  ipcMain.handle('bridge:set-theme-style', (_event, style) => {
    if (!themeStyles.has(style)) return { ok: false, style: themeStyle() };
    const previous = config.themeStyle;
    if (style !== themeStyle()) {
      config.themeStyle = style;
      try { saveConfig(true); }
      catch {
        config.themeStyle = previous;
        return { ok: false, style: themeStyle() };
      }
    }
    return { ok: true, style };
  });

  ipcMain.handle('bridge:get-auto-launch', () => ({
    autoLaunch: loginItemEnabled(),
  }));

  ipcMain.handle('bridge:get-hide-dock-icon', () => ({
    hideDockIcon: !!config.hideDockIcon,
    supported: process.platform === 'darwin',
  }));

  handleMain('bridge:set-hide-dock-icon', (_event, enabled) => {
    try { return { ok: true, hideDockIcon: setHideDockIcon(!!enabled) }; }
    catch (e) { return { ok: false, hideDockIcon: !!config.hideDockIcon, error: e.message }; }
  }, { ok: false });

  handleMain('bridge:set-auto-launch', (_event, enabled) => {
    try { return { ok: true, autoLaunch: setAutoLaunch(!!enabled) }; }
    catch (e) { return { ok: false, autoLaunch: loginItemEnabled(), error: e.message }; }
  }, { ok: false });

  handleMain('bridge:quit', async () => { await quitApp(); return { ok: true }; }, { ok: false });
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
    // macOS sidebar vibrancy uses a transparent window backdrop; Windows updates the opaque background.
    if (mainWindow && !mainWindow.isDestroyed() && process.platform !== 'darwin') {
      mainWindow.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#181b1b' : '#ffffff');
    }
    syncDockIcon();
  });
  logLine(`[app] ChatsHub v${APP_VERSION} 启动`);
  logLine(`[app] 环境基线 · ${process.platform}/${process.arch} · Electron ${process.versions.electron} · 默认数据源 ${config.source === 'desktop' ? 'WhatsApp Desktop' : 'WhatsApp Web'} · API ${currentApiHost()}:${currentApiPort()}`, { detail: true });
  // 恢复开机自启设置（与上次保存一致）
  if (config.autoLaunch !== loginItemEnabled()) {
    applyLoginItem(!!config.autoLaunch);
  }
  protocol.handle(MEDIA_SCHEME, (request) => videoTokens.serve(request));
  registerIpc();
  if(config.readerVpnOrigin)gatewayStartup=applyReaderGateway(config.readerVpnOrigin);
  createWindow();
  createTray();
  applyDockVisibility();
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
