/**
 * wa-service.js — chatshub 的服务模块版（供 Electron 主进程内启动）。
 *
 * 保留 Web 模式 HTTP 接口，同时支持 Desktop 只读来源：
 *   GET  /health                    公开，不用 Token
 *   /api/v2/*                  统一只读 API（须验证 Token 和数据源共享）
 *
 * API 默认监听 127.0.0.1:6132；配置具体网卡时保留本机回环入口。
 *
 * 与 server.js 的区别：
 *  - 以模块方式导出 start/stop，可被主进程重启；不读 .env，Token 由主进程传入；
 *  - 会话保存在 app.getPath('userData') 下的 .wwebjs_auth/；
 *  - 自动模式优先使用兼容的系统默认浏览器，只使用本机已安装浏览器。
 *
 * 用法：
 *   const svc = await startService({ port: 6132, token, userDataPath, log, onState });
 *   await svc.stop();
 */

'use strict';

const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const { Client, LocalAuth } = require('whatsapp-web.js');
const {createWebGroupReader}=require('./reader-group');
const { createDesktopSource } = require('./desktop-source');
const { openWebCache } = require('./web-cache');
const { embeddedSender, resolveWhatsAppSender } = require('./sender-identity');
const { loadReaderSkill, renderReaderSkill, apiConnectionInfo, isLoopbackListener, DEFAULT_API_PORT } = require('../api/reader-skill');

const VERSION = require('../../package.json').version;
const APP_ROOT = path.join(__dirname, '../..');
const { classifyWebRoute,installWebLoginGate } = require('./web-login-gate');
const { probeWebPage,safePageProbe,webPhase,phaseLabel,diagnosticsLine } = require('./web-connection-diagnostics');
const { modes, findBrowsers, browserCandidates, startupFailure, browserReadError } = require('./browser-options');

const { createAuditMiddleware } = require('../api/api-audit');
const {MAX_IMAGE}=require('../api/reader-evidence');
const {MAX_AUDIO,decodeWebAsset,readLocalAsset,imageAsset,createVoiceReader}=require('./reader-media');
const {MAX_WEB_PAGE_WINDOW,bounded:boundedWeb,searchWebHistory}=require('./reader-web-history');
const { createSourceRegistry, mountSourceRoutes } = require('../api/source-registry');

async function startService(opts) {
  const port = opts.port || DEFAULT_API_PORT;
  const token = opts.token || '';
  const userDataPath = opts.userDataPath || APP_ROOT;
  const log = opts.log || console.log;
  const onState = opts.onState || (() => {});
  const onUpdate = opts.onUpdate || (() => {});
  const onChatsChanged = opts.onChatsChanged || (() => {});
  const skipInit = process.env.WA_SKIP_INIT === '1' || !!opts.skipInit;

  const sourceMode = opts.source === 'desktop' ? 'desktop' : 'web';
  const desktop = sourceMode === 'desktop' ? createDesktopSource(opts.desktopPath) : null;
  const listenHost = opts.listenHost || '127.0.0.1';
  const readerTemplate = Object.hasOwn(opts, 'reader') ? opts.reader : loadReaderSkill();
  const reader = readerTemplate ? renderReaderSkill(readerTemplate, listenHost, port) : null;
  const { baseUrl, listenAddress } = apiConnectionInfo(listenHost, port);
  const app = express();
  const registry = opts.sourceRegistry || createSourceRegistry();
  if (opts.audit) app.use(createAuditMiddleware(opts.audit, registry, { capture:opts.auditCapture, secret:()=>token }));
  mountSourceRoutes(app, { token, registry, reader, version: VERSION, baseUrl,
    loopbackOnly: isLoopbackListener(listenHost), jsonParser: express.json({limit:'16kb'}) });

  // ---- WhatsApp client state -----------------------------------------------
  let client = null;
  let clientState = 'init'; // init | qr | authenticated | ready | disconnected | auth_failure
  let readyAt = null;
  let myInfo = null;
  let lastError = null, desktopPermissionDenied=false;
  let progressStartedAt = null;
  let progressMessage = '正在启动本地服务…';
  let stopping = false;
  let retryTimer = null;
  let progressTimer = null;
  let diagnosticTimer, finalDiagnosticProbe;
  let desktopWatch = null;
  const stopDesktopWatch = () => {
    if (!desktopWatch) return;
    desktopWatch.closed = true;
    try { desktopWatch.watcher?.close?.(); } catch { /* ignore watcher close errors */ }
    if (desktopWatch.pollTimer) clearInterval(desktopWatch.pollTimer);
    if (desktopWatch.emitTimer) clearTimeout(desktopWatch.emitTimer);
    desktopWatch = null;
  };
  const startDesktopWatch = async () => {
    if (!desktop || stopping || skipInit) return;
    stopDesktopWatch();
    const dbFile = desktop.dbPath?.();
    if (!dbFile) return;
    const targets = [dbFile, `${dbFile}-wal`];
    const readSig = async () => {
      const parts = await Promise.all(targets.map(async (f) => {
        const st = await fs.promises.stat(f).catch(() => null);
        return st ? `${st.size}:${Math.trunc(st.mtimeMs)}` : '-';
      }));
      return parts.join('|');
    };
    const state = { closed: false, watcher: null, pollTimer: null, emitTimer: null, lastSig: await readSig(), checking: false };
    desktopWatch = state;
    const checkChange = async () => {
      if (state.closed || stopping || clientState !== 'ready' || state.checking) return;
      state.checking = true;
      try {
        const sig = await readSig();
        if (sig === state.lastSig) return;
        state.lastSig = sig;
        if (state.emitTimer) clearTimeout(state.emitTimer);
        state.emitTimer = setTimeout(() => {
          state.emitTimer = null;
          if (!state.closed && !stopping && clientState === 'ready') {
            onChatsChanged({ reason: 'desktop-db-change', chatIds: [], indexOnly: true, at: new Date().toISOString() });
          }
        }, 900);
        state.emitTimer.unref?.();
      } finally {
        state.checking = false;
      }
    };
    try {
      const dir = path.dirname(dbFile);
      const base = path.basename(dbFile);
      state.watcher = fs.watch(dir, (_eventType, name) => {
        if (state.closed) return;
        if (!name || name === base || name === `${base}-wal`) void checkChange();
      });
      state.watcher.unref?.();
    } catch { /* fallback to periodic stat polling below */ }
    state.pollTimer = setInterval(() => void checkChange(), 4000);
    state.pollTimer.unref?.();
  };
  const browserPreference = modes.has(opts.browserPreference) ? opts.browserPreference : 'auto';
  let browserInfo = { mode: 'unknown', preference:browserPreference, visible:false };
  let closingWebClient;
  const releasedClients = new WeakSet();
  let webStart;

  const clientJobs = new WeakMap();
  const jobsFor = (target) => {
    let state = clientJobs.get(target);
    if (!state) { state = { mediaJobs: new Map(), deltaJobs: Promise.resolve() }; clientJobs.set(target, state); }
    return state;
  };
  let startedAt = null;
  const cacheRoot = path.join(userDataPath, 'web-cache');
  let cacheEnabled = !desktop && opts.webCache === true;
  let cache = null;
  let cacheStats = null;
  let cacheError = false;
  let cacheEpoch = 0;
  const pendingCacheOpen = new Set();
  const pendingCacheClose = new Set();
  let reconcileTimer = null;
  let reconciliation = null;
  let deltaRevision = 0;
  let lastCacheSync = null;
  const detachCache = () => {
    if (cache) {
      const draining = cache.idle();
      pendingCacheClose.add(draining);
      void draining.then(() => pendingCacheClose.delete(draining));
    }
    cacheEpoch++; cache = null; cacheStats = null; cacheError = false; lastCacheSync = null;
  };
  const drainCache = () => Promise.allSettled([...pendingCacheOpen, ...pendingCacheClose]);
  function cacheFailed(error) {
    if (error) log(`[wa] Web 缓存异常：${error.message || error}`, { detail: true });
    cacheError = true;
    publish();
  }
  async function updateCacheStats(store) {
    if (cache !== store) return;
    const info = await store.stats();
    if (cache === store) { cacheStats = info; cacheError = false; publish(); }
  }
  async function attachCache(account, source) {
    if (!cacheEnabled || typeof account !== 'string' || !account || stopping || source !== client) return;
    const epoch = cacheEpoch;
    const opening = openWebCache(cacheRoot, account);
    pendingCacheOpen.add(opening);
    try {
      const store = await opening;
      if (epoch !== cacheEpoch || source !== client || stopping) return;
      cache = store;
      await updateCacheStats(store);
    } catch (e) { if (epoch === cacheEpoch) cacheFailed(e); }
    finally { pendingCacheOpen.delete(opening); }
  }
  async function reconcile() {
    if (!cache || reconciliation || stopping || clientState !== 'ready') return;
    const store = cache;
    const job = readChats('all', () => {}, { refresh: true });
    reconciliation = job;
    try {
      const result = await job;
      if (cache === store && !stopping && result.ok) onChatsChanged({ reason: 'cache-reconciled', indexOnly: true });
      else if (cache === store && !result.ok) cacheFailed(new Error(result.error || 'reconcile_failed'));
      if (cache === store && result.ok) await reconcileThreads(store, client);
    } catch (e) { if (cache === store) cacheFailed(e); }
    finally { if (reconciliation === job) reconciliation = null; }
  }
  async function reconcileThreads(store, source) {
    const touched = [];
    for (const id of await store.activeThreads()) {
      if (store !== cache || source !== client || stopping || clientState !== 'ready') return;
      const revision = deltaRevision;
      try {
        const chat = await source.getChatById(id);
        const messages = await chat.fetchMessages({ limit: 25 });
        const contacts = new Map();
        const items = await Promise.all(messages.map((m) => messageSummary(m, contacts, source, false)));
        if (store === cache && source === client && !stopping && revision === deltaRevision) {
          await store.writeMessages(id, items);
          touched.push(id);
        }
      } catch { /* An inaccessible thread does not block the remaining cache checks. */ }
    }
    if (cache === store && touched.length) await updateCacheStats(store);
  }
  function scheduleReconciliation(immediate = false) {
    clearTimeout(reconcileTimer);
    if (!cache || stopping) return;
    reconcileTimer = setTimeout(async () => {
      reconcileTimer = null;
      await reconcile();
      if (!reconcileTimer && !stopping) scheduleReconciliation();
    }, immediate ? 1500 : 5 * 60 * 1000);
    reconcileTimer.unref?.();
  }

  const getInfo = () => ({ state: clientState, readyAt, me: myInfo, startedAt, version: VERSION,
    cache: { enabled: cacheEnabled, available: !!cache, error: cacheError, lastSyncAt: lastCacheSync, ...cacheStats },
    source: sourceMode, listenHost, listenPort: port, desktop: desktop?.getInfo(), browser: browserInfo, error: lastError, permissionDenied:desktopPermissionDenied,
    progress: { startedAt: progressStartedAt, message: progressMessage } });
  const publish = () => { updateRegisteredSource(); onUpdate(getInfo()); };

  // 状态去重：同一状态重复触发时不重复记日志、不重复发 onState 回调
  function setState(s) {
    if (stopping) return false;
    if (s === clientState) return false;
    clientState = s;
    if (!desktop && ['qr','authenticated','ready','auth_failure'].includes(s)) browserInfo = {...browserInfo,stage:s};
    progressStartedAt = progressStartedAt || new Date().toISOString();
    progressMessage = {
      init: '正在启动本地服务和浏览器…',
      qr: '浏览器已打开 WhatsApp Web，等待手机扫码。',
      authenticated: '授权已确认，正在等待 Web 客户端初始化完成。',
      ready: desktop ? '本地数据库可读，可以查看会话。' : 'Web 客户端已就绪，可以读取会话。',
      disconnected: '连接已断开，等待重新连接。',
      auth_failure: '登录凭证无效，需要重新扫码。',
    }[s] || '正在处理连接…';
    if (s === 'qr') log('[wa] 等待在浏览器扫码。');
    else if (s === 'authenticated') log('[wa] 授权已确认，正在同步会话。');
    else if (s === 'ready') log(desktop ? '[desktop] 本地数据库可读。' : '[wa] WhatsApp Web 已连接。');
    else if (s === 'auth_failure') log('[wa] 登录授权失败，请重新扫码。');
    try { onState(s); } catch (e) { log(`[wa] onState 回调异常：${e.message}`); }
    publish();
    return true;
  }

  function stopWebDiagnostics() {
    clearInterval(diagnosticTimer); diagnosticTimer = null;
    finalDiagnosticProbe = null;
  }
  function closeWebClient(expected) {
    if (!expected || expected !== client) return closingWebClient || Promise.resolve();
    client = null; releasedClients.add(expected);
    stopWebDiagnostics();
    clearTimeout(progressTimer); progressTimer = null;
    clearTimeout(retryTimer); retryTimer = null;
    clearTimeout(reconcileTimer); reconcileTimer = null;
    detachCache(); readyAt = null; myInfo = null;
    const job = Promise.resolve().then(()=>expected.destroy());
    closingWebClient = job;
    void job.finally(()=>{ if (closingWebClient===job) closingWebClient=null; }).catch(()=>{});
    return job;
  }
  function requireWebLogin() {
    lastError = null;
    browserInfo = {...browserInfo,stage:'awaiting-login',visible:false,diagnostics:undefined};
    setState('init');
    progressMessage = '请进入 WhatsApp Web 配置，点击「开始浏览器登录」。';
    publish();
  }
  function parkBackground(client) {
    const closed = closeWebClient(client);
    requireWebLogin();
    void closed.catch(()=>{ if (!stopping) log('[wa] 后台浏览器关闭失败，请重启 ChatsHub 后再试。'); });
  }
  function buildClient(browser, pageInfo, interactive) {
    const authStrategy = new LocalAuth({ clientId:'whatsapp-api',dataPath:path.join(userDataPath,'.wwebjs_auth') });
    const c = new Client({
      authStrategy,
      // Load the official live WhatsApp page instead of injecting a historical
      // HTML snapshot fetched from a third-party repository.
      webVersionCache: {type:'none'},
      authTimeoutMs: 45000,
      userAgent:false,
      puppeteer:{ executablePath:browser.executablePath,headless:!interactive,
        timeout:20000,protocolTimeout:90000,
        args: ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage'],
      },
    });
    const current = () => !stopping && c === client;
    let handoffFailed = false;
    installWebLoginGate(c, {
      active:current,
      onLogin() {
        if (!interactive) { parkBackground(c); return; }
        if (!pageInfo.officialLogin) log('[wa] 官方登录页已打开，请在浏览器扫码。');
        handoffFailed = false;
        pageInfo.officialLogin = true; pageInfo.browserHandoff = false;
        pageInfo.needsPairing = pageInfo.authorized = pageInfo.ready = false;
        lastError = null; readyAt = null; myInfo = null;
        if (clientState !== 'init') { detachCache(); setState('init'); }
        recordProbe(true);
      },
      onHandoff() {
        pageInfo.officialLogin = false; pageInfo.browserHandoff = true;
        pageInfo.qrVisible = false; lastError = null;
        recordProbe(true);
      },
      onFailure() {
        log('[wa] 浏览器已离开登录页，但未能接入会话，请重试连接。');
        handoffFailed = true;
        lastError = '浏览器已离开扫码页，但 ChatsHub 尚未接入会话。可重试连接，已保存的网页登录资料不会被清除。';
        browserInfo = {...browserInfo,stage:'failed',errorCode:'browser_handoff_failed',failedAt:new Date().toISOString()};
        recordProbe(true);
        if (!setState('disconnected')) publish();
      },
    });
    let probeBusy = false, lastDiagnostic = '', lastDetailedPhase = '';
    const publicHost = (url) => /^https:\/\/(?:[^./]+\.)*(?:whatsapp\.(?:com|net)|facebook\.com|fbcdn\.net)\//i.test(url);
    function recordProbe(force = false) {
      if (!current()) return;
      const phase = webPhase(pageInfo);
      const info = {...pageInfo,phase};
      const line = diagnosticsLine(info), changed = line !== lastDiagnostic;
      browserInfo = {...browserInfo,diagnostics:info};
      if (phase !== lastDetailedPhase || (force && changed && browserInfo.stage === 'failed')) {
        log(`[wa] 连接诊断 #${browserInfo.attempt} · ${line}`,{detail:true});
        lastDetailedPhase = phase;
      }
      lastDiagnostic = line;
      if (clientState === 'init') progressMessage = pageInfo.officialLogin
        ? '请扫浏览器里的官方二维码；扫码后会自动接入。'
        : `${phaseLabel[phase]} · ${browser.label}`;
      if (changed || force) publish();
    }
    async function samplePage(force = false) {
      if (!current()) return;
      if (probeBusy || !c.pupPage?.evaluate) { if (force) recordProbe(true); return; }
      probeBusy = true;
      let timeout;
      try {
        const probe = c.pupPage.evaluate(probeWebPage);
        const raw = await Promise.race([probe,new Promise((resolve)=>{timeout=setTimeout(()=>resolve(null),1100);})]);
        if (current() && raw) Object.assign(pageInfo,safePageProbe(raw));
      } catch { /* Navigating or shutting down the page is not itself a fault. */ }
      finally { clearTimeout(timeout); probeBusy = false; }
      recordProbe(force);
      // Covers an SPA route transition if the upstream navigation callback
      // could not evaluate while Chromium replaced the document.
      if (current() && pageInfo.officialLogin && classifyWebRoute(c.pupPage.url?.()) === 'app') void c.inject();
    }
    authStrategy.afterBrowserInitialized = async () => {
      const page = c.pupPage;
      const userAgent = await c.pupBrowser.userAgent();
      await page.setUserAgent(userAgent.replace('HeadlessChrome/', 'Chrome/'));
      page.on('response',(res) => {
        if (!current()) return;
        if (res.request().isNavigationRequest() && res.request().frame() === page.mainFrame()) {
          pageInfo.httpStatus = res.status(); recordProbe();
        } else if (res.status() >= 400 && publicHost(res.url())) pageInfo.httpErrors++;
      });
      page.on('requestfailed',(req) => { if (current() && publicHost(req.url())) pageInfo.failedRequests++; });
      page.on('pageerror',() => { if (current()) pageInfo.jsErrors++; });
      const onBrowserClosed = () => {
        if (!current()) return;
        if (retryTimer) { clearTimeout(retryTimer); retryTimer=null; }
        if (progressTimer) { clearTimeout(progressTimer); progressTimer=null; }
        clearTimeout(reconcileTimer); reconcileTimer=null; detachCache();
        readyAt=null; myInfo=null;
        stopWebDiagnostics();
        const canResume = interactive;
        lastError = handoffFailed ? lastError : 'WhatsApp 浏览器会话已断开，请在数据源中重新连接。';
        log('[wa] 浏览器会话已断开。');
        pageInfo.officialLogin = false; pageInfo.browserHandoff = false; pageInfo.ready = pageInfo.authorized = pageInfo.needsPairing = false;
        recordProbe(true);
        if (!setState('disconnected')) publish();
        const closed = closeWebClient(c);
        if (canResume) void resumeInBackground(closed,browser.mode);
        else void closed.catch(()=>{});
      };
      c.pupBrowser.once?.('disconnected',onBrowserClosed);
      page.once?.('close',onBrowserClosed);
      if (!current()) {
        await c.destroy();
        throw new Error('source_changed');
      }
      pageInfo.browserStarted = true;
      pageInfo.chromeVersion = /(?:HeadlessChrome|Chrome)\/([\d.]{1,40})/.exec(userAgent)?.[1] || null;
      browserInfo = {...browserInfo,stage:'page'};
      finalDiagnosticProbe = samplePage;
      diagnosticTimer = setInterval(()=>void samplePage(),5000);
      recordProbe(true);
    };

    let chatChangeTimer = null;
    let changedChats = new Set();
    let threadDeltas = [];
    let indexOnly = true;
    const announceChatsChanged = (reason, id, listOnly = false, delta = null) => {
      if (stopping || c !== client) return;
      if (id) changedChats.add(id);
      if (delta) threadDeltas.push(delta);
      indexOnly &&= listOnly;
      if (chatChangeTimer) return;
      chatChangeTimer = setTimeout(() => {
        chatChangeTimer = null;
        const chatIds = [...changedChats];
        const skipThread = indexOnly;
        const deltas = threadDeltas;
        threadDeltas = [];
        changedChats = new Set();
        indexOnly = true;
        if (stopping || c !== client || clientState !== 'ready') return;
        onChatsChanged({ reason, chatIds, deltas, indexOnly: skipThread, at: new Date().toISOString() });
      }, 350);
    };

    const announcedMessages = new Set();
    function queueDelta(message, revoked, removedId = null, created = false) {
      if (stopping || c !== client || clientState !== 'ready') return;
      const chatId = message.fromMe ? message.to : message.from;
      const id=message.id?._serialized;
      if(created&&id){
        if(announcedMessages.has(id))return;
        announcedMessages.add(id);
        if(announcedMessages.size>2000)announcedMessages.delete(announcedMessages.values().next().value);
      }
      if(!chatId||!id){announceChatsChanged('message',chatId);return;}
      const store=cache;
      deltaRevision++;
      const cState = jobsFor(c);
      // Enqueue persistence immediately to preserve delta ordering while keeping live UI fast.
      const summaryTask = messageSummary(message,new Map(),c,false,false);
      void summaryTask.then(item=>{
        if(stopping||c!==client||clientState!=='ready')return;
        if(revoked)Object.assign(item,{body:'消息已撤回',type:'revoked',hasMedia:false,mentions:[]});
        announceChatsChanged('message',chatId,false,{chatId,item,removedId});
      }).catch(()=>announceChatsChanged('message',chatId));
      if(store&&store===cache){
        cState.deltaJobs=cState.deltaJobs.then(async()=>{
          let item = await summaryTask;
          if(store!==cache||stopping||c!==client)return;
          if(revoked)item={...item,body:'消息已撤回',type:'revoked',hasMedia:false,mentions:[]};
          const chat=await c.getChatById(chatId);
          const summary=await chatSummary(chat,new Map(),c,false);
          if(store!==cache||stopping||c!==client)return;
          if(revoked&&summary.lastMessage&&(chat.lastMessage?.id?._serialized===item.id||removedId===chat.lastMessage?.id?._serialized)){
            Object.assign(summary.lastMessage,{body:item.body,type:item.type});
          }
          if(!revoked&&!item.senderName) {
            const sender=await resolveWhatsAppSender(c,message,new Map(),true);
            if(store!==cache||stopping||c!==client)return;
            item={...item,senderName:sender.name||null,senderNumber:sender.number||item.senderNumber};
            // Only enrich the persisted row here; don't replay an old event.
          }
          await store.record(summary,item,removedId);
          if(cache===store)lastCacheSync=new Date().toISOString();
          await updateCacheStats(store);
        }).catch((e)=>{if(cache===store)cacheFailed(e);});
      }
    }

    // For legacy login layouts the library may still notify us, but we
    // intentionally discard its payload. Scan only in the official page.
    c.on('qr', () => {
      if (c === client && cache) detachCache();
      if (stopping || c !== client) return;
      if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
      if (!interactive) { parkBackground(c); return; }
      lastError = null;
      progressMessage = '二维码已生成，请使用手机 WhatsApp 扫码。';
      pageInfo.needsPairing = true;
      if (!setState('qr')) publish();
      recordProbe();
    });

    c.on('loading_screen', (percent) => {
      if (stopping || c !== client || clientState === 'ready') return;
      progressMessage = `WhatsApp 页面加载：${percent}%（不代表会话读取进度）`;
      publish();
    });

    c.on('change_state', (state) => {
      if (current()) { pageInfo.socket = safePageProbe({socket:state}).socket; recordProbe(); }
    });

    // Some client builds emit both incoming hooks; the message ID deduplicates them.
    c.on('message_create', (message) => queueDelta(message,false,null,true));
    c.on('message', (message) => queueDelta(message,false,null,true));
    c.on('message_edit', (message) => queueDelta(message, false));
    c.on('message_revoke_everyone', (message, original) => queueDelta(message, true, original?.id?._serialized));
    c.on('chat_removed', (chat) => {
      if (stopping || c !== client) return;
      const store = cache, id = chat?.id?._serialized;
      if (!store || !id) return announceChatsChanged('chat_removed', id);
      deltaRevision++;
      const cState = jobsFor(c);
      cState.deltaJobs = cState.deltaJobs.then(async () => {
        if (store !== cache || stopping || c !== client) return;
        await store.removeChat(id);
        await updateCacheStats(store);
        announceChatsChanged('chat_removed', id);
      }).catch((e) => { if (cache === store) cacheFailed(e); });
    });
    c.on('chat_archived', () => {
      if (stopping || c !== client) return;
      if (cache) scheduleReconciliation(true);
      else announceChatsChanged('chat_archived');
    });

    c.on('authenticated', () => {
      if (stopping || c !== client || clientState === 'ready' || clientState === 'authenticated') return;
      pageInfo.authorized = true;
      if (progressTimer) clearTimeout(progressTimer);
      lastError = null;
      progressTimer = setTimeout(() => {
        progressTimer = null;
        if (clientState === 'authenticated' && current()) {
          progressMessage = '授权已确认，正在等待账号同步，可查看下方连接诊断。';
          publish();
        }
      }, 15000);
      // 已认证时 client.info 可能已有账号信息，先取到就展示，不用等 ready
      if (!myInfo && c.info) {
        myInfo = { wid: c.info.wid ? c.info.wid._serialized : null, pushname: c.info.pushname };
      }
      setState('authenticated');
      recordProbe(true);
    });

    c.on('auth_failure', () => {
      if (c === client) detachCache();
      if (stopping || c !== client) return;
      if (!interactive) { parkBackground(c); return; }
      lastError = 'WhatsApp 登录凭证无效，请重新扫码。';
      recordProbe(true); stopWebDiagnostics();
      setState('auth_failure');
    });

    c.on('ready', async () => {
      if (stopping || c !== client) return;
      if (interactive) {
        // LocalAuth owns a single persistent Chrome profile. Let the visible
        // browser close (flushes storage) before its headless replacement.
        setState('authenticated');
        const closed = closeWebClient(c);
        browserInfo = {...browserInfo,stage:'handoff-background',visible:false,diagnostics:undefined};
        progressMessage = '授权已确认，正在切换到后台读取…'; publish();
        void resumeInBackground(closed,browser.mode);
        return;
      }
      if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
      stopWebDiagnostics();
      lastError = null;
      readyAt ||= new Date().toISOString();
      const connectedAt = readyAt;
      const info = c.info ? {
        wid: c.info.wid ? c.info.wid._serialized : null,
        pushname: c.info.pushname,
        avatarUrl: c.info.wid ? await c.getProfilePicUrl(c.info.wid._serialized).catch(() => null) : null,
      } : null;
      if (stopping || c !== client || readyAt !== connectedAt) return;
      myInfo = info;
      await attachCache(myInfo?.wid, c);
      if (stopping || c !== client || readyAt !== connectedAt) return;
      pageInfo.ready = true; pageInfo.authorized = true; pageInfo.browserHandoff = false;
      setState('ready');
      recordProbe(true);
      scheduleReconciliation(true);
    });

    c.on('disconnected', (reason) => {
      if (c === client) { clearTimeout(reconcileTimer); reconcileTimer = null; detachCache(); }
      if (chatChangeTimer) { clearTimeout(chatChangeTimer); chatChangeTimer = null; }
      if (stopping || c !== client) return;
      if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
      stopWebDiagnostics();
      lastError = reason ? `WhatsApp 已断开：${reason}` : 'WhatsApp 已断开';
      progressMessage = '连接已断开，系统会在稍后自动重试。';
      readyAt = null;
      myInfo = null;
      if (setState('disconnected')) {
        log('[wa] WhatsApp Web 已断开，10 秒后尝试重新连接。');
      }
      if (stopping) return;
      retryTimer = setTimeout(() => {
        if (stopping) return;
        retryTimer = null;
        if (c !== client) return;
        if (webStart) void webStart.then(() => { if (!stopping && c === client) void startWebClient(); });
        else void startWebClient();
      }, 10000);
    });

    return c;
  }

  // ---- Helpers ----------------------------------------------------------------
  async function chatSummary(chat, contactCache = new Map(), source = client, enrichAvatar = true) {
    const lm = chat.lastMessage || null;
    const chatId = chat.id ? chat.id._serialized : null;
    let avatarUrl = null;
    if (chatId && enrichAvatar) {
      avatarUrl = await Promise.race([
        source.getProfilePicUrl(chatId),
        new Promise((resolve) => setTimeout(() => resolve(null), 900)),
      ]).catch(() => null);
    }
    const sender = lm ? await resolveWhatsAppSender(source,lm,contactCache,true) : null;
    const senderName = sender?.name || null;
    return {
      id: chatId,
      name: chat.name || null,
      isGroup: !!chat.isGroup,
      avatarUrl,
      unreadCount: chat.unreadCount || 0,
      lastMessageTime: lm ? lm.timestamp : null,
      lastMessageId: lm?.id?._serialized || null,
      lastMessage: lm
        ? { from: lm.from, author: sender?.id || lm.author || null, senderName, senderNumber:sender?.number || null, fromMe: !!lm.fromMe, body: lm.body || '', type: lm.type || null }
        : null,
    };
  }

  function quoteThumbDataUrl(rawBody) {
    if (typeof rawBody !== 'string') return null;
    const compact = rawBody.replace(/\s+/g, '');
    if (compact.length < 32 || compact.length > 32768 || !/^[A-Za-z0-9+/]+=*$/.test(compact)) return null;
    const mime = compact.startsWith('/9j/') ? 'image/jpeg'
      : compact.startsWith('iVBORw0KGgo') ? 'image/png'
      : compact.startsWith('UklGR') ? 'image/webp'
      : compact.startsWith('R0lGOD') ? 'image/gif'
      : null;
    return mime ? `data:${mime};base64,${compact}` : null;
  }

  async function extractWaQuote(m, contactCache, source, enrich, localMedia = true) {
    const raw = m?._data;
    if (!m?.hasQuotedMsg && !raw?.quotedMsg && !raw?.quotedStanzaID) return null;
    const q = raw?.quotedMsg || {};
    const stanzaId = typeof raw?.quotedStanzaID === 'string' && raw.quotedStanzaID ? raw.quotedStanzaID.slice(0, 128) : null;
    const rawPart = raw?.quotedParticipant?._serialized || raw?.quotedParticipant?.$1 || (typeof raw?.quotedParticipant === 'string' ? raw.quotedParticipant : null);
    const myWid = myInfo?.wid || null;
    let qSender = q.fromMe || (myWid && rawPart && rawPart === myWid) ? '我' : (q.notifyName || q.pushname || '');
    if (!qSender && enrich && rawPart && typeof source?.getContactById === 'function') {
      const cacheKey = `qcontact:${rawPart}`;
      if (!contactCache.has(cacheKey)) contactCache.set(cacheKey, (async () => {
        let timer;
        try {
          const contact = await Promise.race([source.getContactById(rawPart), new Promise((resolve) => { timer = setTimeout(() => resolve(null), 500); })]);
          return contact?.name || contact?.pushname || contact?.shortName || contact?.number || '';
        } catch { return ''; } finally { clearTimeout(timer); }
      })());
      qSender = await contactCache.get(cacheKey);
    }
    if (!qSender && rawPart) qSender = rawPart.replace(/@.+$/, '');
    const rawType = String(q.type || 'chat').toLowerCase();
    const qType = rawType === 'chat' ? 'text'
      : ['image','video','sticker','document','location'].includes(rawType) ? rawType
      : rawType === 'gif' ? 'video'
      : rawType === 'audio' || rawType === 'ptt' ? 'audio'
      : rawType === 'vcard' || rawType === 'multi_vcard' ? 'contact'
      : 'other';
    const mediaKind = ['image','video','sticker'].includes(qType);
    const filename = qType === 'document' ? path.basename(String(q.filename || q.caption || q.body || '文件')).slice(0, 300) : '';
    const rawText = mediaKind ? (q.caption || '') : (q.caption || (typeof q.body === 'string' && !quoteThumbDataUrl(q.body) ? q.body : '') || '');
    const fallback = ({ image:'[图片]', video:'[视频]', audio:'[语音]', sticker:'[表情]', document:filename || '[文件]', location:'[位置]', contact:'[名片]' })[qType] || '[引用消息]';
    const mediaUrl = localMedia && mediaKind ? quoteThumbDataUrl(q.body) : null;
    const duration = Number(q.duration);
    return {
      sender: qSender || '引用',
      text: String(rawText || filename || fallback).slice(0, 600),
      type: qType,
      ...(stanzaId ? { stanzaId } : {}),
      ...(filename ? { filename } : {}),
      ...(mediaUrl ? { mediaUrl } : {}),
      ...(Number.isFinite(duration) && duration > 0 && duration < 86400 ? { durationMs: Math.round(duration * 1000) } : {}),
      hasMedia: mediaKind,
    };
  }

  function resolveBatchQuotes(items) {
    const byId = new Map(), byStanza = new Map();
    for (const item of items) {
      if (!item?.id) continue;
      byId.set(item.id, item);
      const parts = String(item.id).split('_');
      if (parts.length >= 3 && parts[2]) byStanza.set(parts[2], item);
    }
    for (const item of items) {
      if (!item?.quote) continue;
      const match = (item.quote.targetId && byId.get(item.quote.targetId)) || (item.quote.stanzaId && byStanza.get(item.quote.stanzaId));
      if (!match) continue;
      item.quote.targetId = match.id;
      if (match.timestamp != null) item.quote.targetTimestamp = match.timestamp;
      if (match.type && match.type !== 'chat' && item.quote.type === 'other') item.quote.type = match.type;
      if (match.filename && !item.quote.filename) item.quote.filename = match.filename;
      if (match.body && (!item.quote.text || /^\[.+\]$/.test(item.quote.text))) item.quote.text = match.body.slice(0, 600);
      if (match.hasMedia) item.quote.hasMedia = true;
    }
  }

  async function messageSummary(m, contactCache, source = client, enrichAvatar = true, enrich = true, localMedia = true) {
    const sender = await resolveWhatsAppSender(source,m,contactCache,enrich);
    let avatarUrl=null;
    if(enrichAvatar && sender.id && typeof sender.contact?.getProfilePicUrl==='function') {
      const avatarKey=`avatar:${sender.id}`;
      if(!contactCache.has(avatarKey))contactCache.set(avatarKey,(async()=>{
        let timer;
        try {return await Promise.race([sender.contact.getProfilePicUrl(),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),700);})]);}
        catch{return null;}
        finally{clearTimeout(timer);}
      })());
      avatarUrl=await contactCache.get(avatarKey);
    }
    let mentions = [];
    if (enrich && m.mentionedIds?.length) try {
      const mentioned = await Promise.race([m.getMentions(), new Promise((resolve) => setTimeout(() => resolve([]), 900))]);
      mentions = mentioned.map((contact) => ({
        id: contact.id?._serialized || contact.id || null,
        name: contact.name || contact.pushname || contact.shortName || contact.number || null,
      })).filter((item) => item.id && item.name);
    } catch { /* mention metadata is optional */ }
    const quote = await extractWaQuote(m, contactCache, source, enrich, localMedia);
    return {
      id: m.id ? m.id._serialized : null,
      from: m.from || null,
      author: sender.id || m.author || null,
      senderName: sender.name || null,
      senderNumber: sender.number || null,
      avatarUrl,
      to: m.to || null,
      fromMe: !!m.fromMe,
      body: m.body || '',
      type: m.type || null,
      hasMedia: !!m.hasMedia,
      ...(m.type==='document'&&typeof m.rawData?.filename==='string'?{filename:path.basename(m.rawData.filename).slice(0,300)}:{}),
      timestamp: m.timestamp || null,
      time: m.timestamp ? new Date(m.timestamp * 1000).toISOString() : null,
      ...(quote ? { quote } : {}),
      mentions,
      mediaDataUrl: null,
    };
  }

  // ---- Public endpoints -------------------------------------------------------
  app.get('/health', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({
      ok: true,
      ready: !stopping && clientState === 'ready',
      readerReady: registry.list().some(source=>source.ready),
      apiVersion: 2,
      service: 'chatshub',
      skill: reader?.manifest,
      baseUrl,
      source: sourceMode,
      lastReadAt: desktop?.getInfo().lastReadAt,
      version: VERSION,
      state: clientState,
      readyAt:clientState==='ready'?readyAt:null,
      me: null,
      error: lastError ? 'whatsapp_source_unavailable' : null,
      progress: { startedAt: progressStartedAt, message: progressMessage },
    });
  });
  app.use((_req,res)=>res.status(404).json({ok:false,error:'not_found'}));

  // 同一个读取管线供桌面和 HTTP 使用。只给本次请求报告阶段。
  function markDesktopPermission(e){
    if(!desktop||e?.code!=='permission_denied')return;
    desktopPermissionDenied=true;lastError=e.message;
    if(!setState('disconnected'))publish();
  }

  async function readChats(limit, report = () => {}, options = {}) {
    if (stopping || clientState !== 'ready' || (!client && !desktop)) {
      return { ok: false, error: 'whatsapp_not_ready', state: clientState };
    }
    const source = client;
    const store = cache;
    const startRevision = deltaRevision;
    const start = performance.now();
    let timer;
    let phase = 'reading';
    const update = (stage, detail, extra) => {
      phase = stage;
      const elapsedMs = Math.round(performance.now() - start);
      report({ stage, detail, elapsedMs, ...extra });
      if (stage === 'failed') log(`[wa] 会话列表读取失败${detail.replace(/^失败/,'')}`);
      else if (stage === 'complete') log(`[wa] 会话列表${detail}（${elapsedMs} ms）`,{detail:true});
    };
    try {
      if (desktop) {
        update('reading', '：读取本地 SQLite');
        const result = await desktop.listChats(limit, { metadataOnly:options.metadataOnly, recentOnly:options.liveIndex });
        update('complete', `：已返回 ${result.count} / ${result.total} 项`, { count: result.count, total: result.total });
        publish();
        return result;
      }
      if (store && options.preferCache && !cacheError) {
        try {
          if (await store.hasIndex()) {
            const items = await store.listChats();
            if (store === cache && !stopping && clientState === 'ready') {
              const chats = limit === 'all' ? items : items.slice(0, limit);
              update('complete', `：从本机缓存读取 ${chats.length} / ${items.length} 项`);
              return { ok: true, count: chats.length, total: items.length, chats, cached: true };
            }
          }
        } catch (e) { if (store === cache) cacheFailed(e); }
      }
      update('reading', limit === 'all' ? '：向 Web 客户端读取全部可用会话' : `：向 Web 客户端读取（最多显示 ${limit} 项）`);
      const chats = await Promise.race([
        source.getChats(),
        new Promise((_, reject) => {const ms=options.readerDirectory?8000:30000;timer=setTimeout(()=>reject(new Error(`Web 客户端 ${ms/1000} 秒内未返回会话`)),ms);}),
      ]);
      if (source !== client || stopping) return { ok: false, error: 'source_changed' };
      update('formatting', `：收到 ${chats.length} 项，按最近消息排序并整理摘要`, { total: chats.length });
      const contactCache = new Map();
      const sorted = [...chats].sort((a, b) =>
        (b.lastMessage?.timestamp || 0) - (a.lastMessage?.timestamp || 0)
      );
      const selected = limit === 'all' ? sorted : sorted.slice(0, limit);
      if (options.liveIndex) {
        const chats=selected.map(chat=>{
          const id=chat.id?._serialized, last=chat.lastMessage;
          const hint=last&&!last.fromMe?embeddedSender(last):null;
          return {id,name:chat.name||id,isGroup:!!chat.isGroup,unreadCount:chat.unreadCount||0,
            lastMessageTime:last?.timestamp||null,lastMessageId:last?.id?._serialized||null,
            lastMessage:last?{from:last.from,author:hint?.id||last.author||null,senderName:hint?.name||null,senderNumber:hint?.number||null,fromMe:!!last.fromMe,body:last.body||'',type:last.type||null}:null};
        }).filter(c=>c.id);
        return {ok:true,chats,total:sorted.length,count:chats.length};
      }
      if (options.metadataOnly) {
        const brief=selected.map((item)=>({id:item.id?._serialized,name:item.name,isGroup:!!item.isGroup,lastMessageTime:item.lastMessage?.timestamp||(Number.isFinite(item.timestamp)&&item.timestamp>0?item.timestamp:null)})).filter((item)=>item.id);
        return {ok:true,chats:brief,total:brief.length,count:brief.length};
      }
      const out = [];
      // Bound the number of simultaneous avatar/contact lookups, not the number of chats.
      for (let i = 0; i < selected.length; i += 24) {
        out.push(...await Promise.all(selected.slice(i, i + 24).map((chat) => chatSummary(chat, contactCache, source, !options.refresh))));
      }
      if (store && store === cache && source === client && !stopping && limit === 'all' && startRevision === deltaRevision) {
        try { await store.replaceChats(out); if (cache === store) lastCacheSync = new Date().toISOString(); await updateCacheStats(store); }
        catch (e) { if (store === cache) cacheFailed(e); }
      }
      if (source !== client || stopping) return { ok: false, error: 'source_changed' };
      update('complete', `：已返回 ${out.length} / ${chats.length} 项`, { count: out.length, total: chats.length });
      return { ok: true, count: out.length, total: chats.length, chats: out };
    } catch (e) {
      markDesktopPermission(e);
      const error = browserReadError(e) || '无法读取会话列表。';
      update('failed', `失败：${error}`, { failedStage: phase });
      return { ok: false, error };
    } finally {
      clearTimeout(timer);
    }
  }

  async function readMessages(chatId, requestedLimit, { apiPage = false, historyOffset = null, exportRead = false, recentOnly = false, range } = {}) {
    if (stopping || clientState !== 'ready') return { ok: false, error: 'whatsapp_not_ready' };
    const rawLimit = String(requestedLimit || '200').toLowerCase();
    const limit = rawLimit === 'all' ? Infinity : Math.min(Math.max(parseInt(rawLimit, 10) || 200, 1), exportRead && !desktop ? 20000 : 500);
    if (desktop) {
      const data=await desktop.getMessages(chatId,rawLimit==='all'?'all':limit,{offset:historyOffset??0,recentOnly,range}).catch(e=>{markDesktopPermission(e);throw e;});
      if (data.ok) publish();
      return data;
    }
    const source = client, store = cache, revision = deltaRevision;
    const chat=await (apiPage?boundedWeb(()=>source.getChatById(chatId)):source.getChatById(chatId));
    if(!chat||chat.id?._serialized!==chatId)return {ok:false,error:'chat_not_found'};
    const historyEnd = historyOffset == null ? null : Math.min(5001, historyOffset + limit + 1);
    let messages=await (apiPage?boundedWeb(()=>chat.fetchMessages({limit:historyEnd??limit})):chat.fetchMessages({limit:historyEnd??limit}));
    if (source !== client || stopping) throw new Error('source_changed');
    const historyLimited = historyEnd === 5001 && messages.length === 5001;
    const historyComplete = historyEnd == null ? null : messages.length <= historyOffset + limit && !historyLimited;
    if (historyEnd != null) messages = messages.slice(Math.max(0, messages.length - historyOffset - limit), Math.max(0, messages.length - historyOffset));
    const contactCache = new Map(), items = [];
    // Optional contact/mention lookups must not scale the wait with long histories.
    // Process the newest batches first; older rows still return their original text.
    const metadataDeadline = Date.now() + 4500;
    for (let end = messages.length; end > 0;) {
      const start = Math.max(0, end - 24);
      const enrich = !recentOnly && Date.now() < metadataDeadline;
      items.push(...await Promise.all(messages.slice(start, end).reverse().map((m) => messageSummary(m, contactCache, source, !apiPage, enrich, !apiPage))));
      end = start;
    }
    items.reverse();
    resolveBatchQuotes(items);
    if (!apiPage && !recentOnly && store && store === cache && source === client && !stopping && revision === deltaRevision) {
      try { await store.writeMessages(chatId, items); await updateCacheStats(store); }
      catch (e) { if (store === cache) cacheFailed(e); }
    }
    return { ok: true, chat: (apiPage || recentOnly) ? {id:chatId,name:chat.name,isGroup:!!chat.isGroup} : await chatSummary(chat, contactCache, source), count: items.length,
      requestedLimit: rawLimit === 'all' ? 'all' : limit, historyLimited, complete: historyComplete ?? (rawLimit === 'all' || items.length < limit), messages: items };
  }

  // ---- Start / stop -----------------------------------------------------------
  const listeners = [];
  async function closeListeners() {
    await Promise.all(listeners.splice(0).map((listener) => new Promise((resolve) => {
      listener.close(() => resolve());
      listener.closeIdleConnections?.();
    })));
  }

  const voiceRuntime=process.platform==='darwin'&&!!opts.voiceResources&&fs.existsSync(path.join(opts.voiceResources,'wechat-speech'));
  async function readQueryPage(id, limit, offset = 0, { range, recentOnly = false } = {}) {
    if (stopping || clientState !== 'ready') return { ok: false, error: 'whatsapp_not_ready' };
    if (desktop) return desktop.getMessages(id, limit, { offset, range, apiPage: true });
    if (offset >= MAX_WEB_PAGE_WINDOW) return { ok: true, messages: [], nextOffset: null, complete: false, coverage: 'web_recent_window' };
    const size = Math.min(limit, MAX_WEB_PAGE_WINDOW - offset);
    const page = await readMessages(id, size, { apiPage: true, historyOffset: offset, recentOnly });
    if (!page.ok) return page;
    return { ...page, coverage: 'web_recent_window', nextOffset: !page.complete && offset + size < MAX_WEB_PAGE_WINDOW ? offset + size : null };
  }
  const webGroupMembers=createWebGroupReader({currentClient:()=>!stopping&&clientState==='ready'?client:null});
  let revokeSource, sourceAccount, sourceReady, sourceGeneration = 0, registeredGeneration;
  const sourceShared = () => opts.apiAccess?.() === true;
  function updateRegisteredSource() {
    const account = myInfo?.wid || null;
    if (stopping) return;
    const ready = clientState === 'ready';
    if (revokeSource && sourceAccount === account && sourceReady === ready && registeredGeneration === sourceGeneration) return;
    revokeSource?.();
    sourceAccount = account;
    sourceReady = ready;
    registeredGeneration = sourceGeneration;
    revokeSource = registry.register({ provider: 'whatsapp', mode: sourceMode, account, indexConnection:readyAt, shared: sourceShared(), adapter: {
      ready: () => !stopping && clientState === 'ready' && (myInfo?.wid||null)===account,
      async readerConversations(){
        const live=await readChats('all',undefined,{metadataOnly:true,readerDirectory:true});
        if(live.ok||desktop||!cache)return live;
        const cached=await readChats('all',undefined,{preferCache:true,metadataOnly:true,readerDirectory:true});
        return cached.cached?{...cached,partial:true}:cached;
      },
      groupMembers:desktop?id=>desktop.groupMembers(id):webGroupMembers,
      async conversationInfo(id) {
        if (!desktop && client && clientState === 'ready') {
          try {
            const chat = await boundedWeb(() => client.getChatById(id));
            if (chat?.id?._serialized === id) {
              const lastTs = chat.lastMessage?.timestamp || (Number.isFinite(chat.timestamp) && chat.timestamp > 0 ? chat.timestamp : null);
              return { ok: true, conversation: { id, name: chat.name || null, isGroup: !!chat.isGroup, lastMessageTime: lastTs } };
            }
            return { ok: false, error: 'chat_not_found' };
          } catch { /* fall back to cached directory if live lookup fails */ }
        }
        const data=await readChats('all',undefined,{preferCache:true,metadataOnly:true});
        if (!data.ok) return data;
        const conversation=data.chats.find((row)=>row.id===id);
        return conversation ? {ok:true,conversation} : {ok:false,error:'chat_not_found'};
      },
      messagePagination:true,
      messages: (id, limit, offset) => readQueryPage(id, limit, offset),
      readerImage:async(id,chat)=>imageAsset(desktop?await readLocalAsset(await desktop.readerMediaFile(chat,id,'image'),MAX_IMAGE,'image_too_large'):
        decodeWebAsset(await readWebMedia(chat,id,'image'),MAX_IMAGE,'image_too_large')),
      readerVoice:createVoiceReader({resources:opts.voiceResources,available:()=>voiceRuntime,load:async(id,chat)=>desktop?
        readLocalAsset(await desktop.readerMediaFile(chat,id,'audio'),MAX_AUDIO,'voice_too_large'):
        decodeWebAsset(await readWebMedia(chat,id,'audio'),MAX_AUDIO,'voice_too_large')}),
      readerContext:desktop?(chat,id,_ts,window)=>desktop.messageContext(chat,id,window):async(chat,id,_ts,window)=>{
        const captured=cache, source=client;
        if(captured){
          const messages=await captured.messageContext(chat,id,window);
          if(captured!==cache)throw new Error('source_changed');
          if(messages.some(row=>row.id===id))return {messages,scope:'web_cache',partial:true};
        }
        const page=await readMessages(chat,500,{apiPage:true,historyOffset:0,recentOnly:true});
        if (source !== client || stopping) throw new Error('source_changed');
        if (page.ok && !page.messages.some((row) => row.id === id) && source?.getMessageById) {
          const message = await boundedWeb(() => source.getMessageById(id));
          if (source !== client || stopping) throw new Error('source_changed');
          if (message?.id?._serialized === id && (message.fromMe ? message.to : message.from) === chat) {
            const row = await messageSummary(message, new Map(), source, false, false, false);
            if (source !== client || stopping) throw new Error('source_changed');
            return { messages: [row], scope: 'web_message_by_id', partial: true };
          }
        }
        return {messages:page.ok?page.messages:[],scope:'web_recent_window',partial:true};
      },
      rangeMessages: desktop ? (id, limit, offset, range) => readQueryPage(id, limit, offset, { range }) : undefined,
      supports: method=>method==='groupMembers'?(!desktop||desktop.supportsGroupMembers()):method==='readerVoice'?voiceRuntime:true,
      async *readerSearch(q,{chatId,signal,range,pageSize}){
        const captured=cache;
        if(!desktop&&!captured){
          const live=client, names=new Map();
          yield* searchWebHistory({client:live,current:()=>!stopping&&clientState==='ready'?client:null,q,chatId,signal,range,pageSize,
            normalize:async(row,id)=>({kind:'message',conversation:{id,name:id,isGroup:id.endsWith('@g.us')},message:await messageSummary(row,names,live,false,false)})});
          return;
        }
        const f={q,chatId,kind:'all',type:'all',sender:'',reader:true,...range};
        for(let offset=0;;offset+=pageSize){
          signal.throwIfAborted();
          if(!desktop&&(!captured||captured!==cache))throw new Error('source_changed');
          const result=desktop?await desktop.workspaceSearch(f,{limit:pageSize,offset}):await captured.search(f,{limit:pageSize,offset});
          signal.throwIfAborted();
          if(!desktop&&captured!==cache)throw new Error('source_changed');
          yield {hits:result.hits.map(({chat,message})=>({kind:'message',conversation:{id:chat.id,name:chat.name,isGroup:!!chat.isGroup},message})),hasMore:result.more,
            coverage:{scope:desktop?'desktop_database':'web_cache',sourcePartial:!desktop,...(result.coverage?{availableCachedRows:result.coverage.count}:{}),returnedSoFar:offset+result.hits.length}};
          if(!result.more)break;
        }
      },
    } });
  }

  async function start() {
    stopping = false;
    progressStartedAt = new Date().toISOString();
    progressMessage = '正在启动本地 API 服务…';
    publish();
    const specific = !isLoopbackListener(listenHost) && !['0.0.0.0', '::'].includes(listenHost);
    try {
      for (const host of specific ? [listenHost, '127.0.0.1'] : [listenHost]) {
        await new Promise((resolve, reject) => {
          const listener = http.createServer(app);
          listeners.push(listener);
          listener.once('error', reject);
          listener.listen(port, host, resolve);
        });
      }
    } catch (error) {
      await closeListeners();
      revokeSource?.(); revokeSource = null;
      log(`[api] 启动失败（端口 ${port}）：${error.message}`);
      throw error;
    }
    startedAt = new Date().toISOString();
    progressMessage = desktop ? '正在检测本地数据库权限和结构。' : '本地 API 已开始监听，正在打开 WhatsApp Web。';
    publish();
    log(`[api] 本地服务已启动：http://${listenAddress}${token ? '' : '（未配置鉴权）'}`);
    if (skipInit) {
      log('[wa] HTTP 测试模式，未启动 WhatsApp 客户端。',{detail:true});
      return;
    }
    if (desktop) {
      try {
        await desktop.probe();
        desktopPermissionDenied=false;
        myInfo = desktop.getAccount();
        readyAt = new Date().toISOString();
        setState('ready');
        void startDesktopWatch();
      } catch (e) {
        lastError = e.message;
        desktopPermissionDenied=e.code==='permission_denied';
        setState('disconnected');
        progressMessage = '本地数据库未就绪。';
        publish();
        log(`[desktop] ${lastError}`);
      }
      return;
    }
    const profile = path.join(userDataPath,'.wwebjs_auth','session-whatsapp-api','Default','IndexedDB');
    if (!browserCandidates(browserPreference,findBrowsers()).length) {
      browserInfo = {mode:'missing',preference:browserPreference,stage:'failed',errorCode:'browser_missing',visible:false};
      lastError = '找不到可用浏览器，请安装 Chrome 或 Edge 后重试。';
      setState('disconnected'); publish();
    } else if (fs.existsSync(profile)) void startWebClient();
    else requireWebLogin();
  }

  async function resumeInBackground(closed, preferred) {
    const pending = webStart;
    try { await closed; if (pending) await pending; }
    catch {
      if (!stopping) {lastError='无法安全关闭扫码窗口，请重启 ChatsHub 后重试。';setState('disconnected');publish();}
      return;
    }
    if (!stopping && !client) void startWebClient({preferred});
  }

  function startWebClient({interactive=false,preferred} = {}) {
    if (webStart || stopping) return webStart;
    const job = (async () => {
      if (closingWebClient) await closingWebClient;
      if (client) await closeWebClient(client);
      if (stopping) return;
      const available = findBrowsers();
      const candidates = browserCandidates(browserPreference,available);
      if (preferred) candidates.sort((a,b)=>Number(b.mode===preferred)-Number(a.mode===preferred));
      if (!candidates.length) {
        browserInfo = {mode:'missing', preference:browserPreference, stage:'failed', errorCode:'browser_missing',visible:interactive};
        lastError = browserPreference === 'auto' ? '找不到可用浏览器。请安装 Chrome 或 Edge 后在本页重试。' : '未找到选定的浏览器。请在下方改用自动或其他已安装的浏览器。';
        log(`[wa] ${lastError}`);
        setState('disconnected'); publish(); return;
      }
      let lastFailure;
      for (const [index,browser] of candidates.entries()) {
        if (stopping) return;
        lastError = null;
        browserInfo = {mode:browser.mode,label:browser.label,preference:browserPreference,stage:'launch',fallback:index > 0,previousError:lastFailure?.code,visible:interactive,attempt:index+1,attempts:candidates.length};
        if (clientState !== 'init') setState('init');
        progressMessage = `${interactive ? '正在打开' : '正在后台检查'}${browser.label}…`;
        publish();
        log(`[wa] ${index ? '回退到' : '使用'}浏览器：${browser.label} · ${interactive ? '扫码窗口' : '后台读取'} · 尝试 ${index+1}/${candidates.length}`);
        const pageInfo = {failedRequests:0,httpErrors:0,jsErrors:0};
        const attempt = buildClient(browser,pageInfo,interactive);
        client = attempt;
        let timer;
        try {
          // Upstream navigation uses an unlimited timeout. Bound exactly the
          // pre-login startup; a QR already on screen stays usable.
          const limit = new Promise((_,reject)=>{ timer = setTimeout(()=>reject(new Error('startup timeout')),90000); });
          const initializing = attempt.initialize();
          await Promise.race([initializing,limit]);
          if (stopping || client !== attempt) {
            if (closingWebClient) await closingWebClient.catch(()=>{});
            else if (!releasedClients.has(attempt)) await attempt.destroy().catch(()=>{});
          }
          return;
        } catch (error) {
          if (stopping || client !== attempt) return;
          if (pageInfo.officialLogin || ['qr','authenticated','ready','auth_failure'].includes(clientState)) return;
          await finalDiagnosticProbe?.(true);
          if (stopping || client !== attempt || pageInfo.officialLogin || ['qr','authenticated','ready','auth_failure'].includes(clientState)) return;
          stopWebDiagnostics();
          lastFailure = startupFailure(error,attempt,pageInfo);
          if (lastFailure.code === 'web_init_timeout' && pageInfo.browserStarted) lastFailure.message = `网页登录初始化超时，停在「${phaseLabel[webPhase(pageInfo)]}」。`;
          log(`[wa] ${browser.label} 连接失败：${lastFailure.message}`);
          log(`[wa] Web 初始化失败：${browser.label} · ${lastFailure.code} · ${diagnosticsLine(pageInfo)}`,{detail:true});
          client = null;
          // Do not start another browser while it can still own the profile.
          try { await attempt.destroy(); }
          catch {
            lastFailure = {code:'browser_cleanup_failed',retry:false,message:'无法安全关闭旧的浏览器进程。请退出 ChatsHub 后重新打开。'};
          }
          if (!lastFailure.retry) break;
        } finally { clearTimeout(timer); }
      }
      if (stopping) return;
      lastError = `${lastFailure?.message || 'WhatsApp Web 启动失败。'}${browserPreference === 'auto' ? ' 可在下方手动选择浏览器再试。' : ' 可切换为自动或其他浏览器再试。'}`;
      browserInfo = {...browserInfo,stage:'failed',errorCode:lastFailure?.code,failedAt:new Date().toISOString()};
      setState('disconnected'); publish();
    })().catch((error)=>{
      if (stopping) return;
      lastError = '无法准备 WhatsApp Web 的独立浏览器会话。请查看日志后重试。';
      log(`[wa] Web 浏览器准备失败：${error.code || error.name || 'unknown'}`);
      setState('disconnected'); publish();
    });
    webStart = job;
    void job.finally(()=>{ if (webStart === job) webStart = null; });
    return job;
  }

  async function stop() {
    stopping = true;
    revokeSource?.(); revokeSource = null;
    clearTimeout(reconcileTimer); reconcileTimer = null;
    detachCache();
    await drainCache();
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
    stopDesktopWatch();
    stopWebDiagnostics();
    await closeListeners();
    const pendingStart = webStart;
    try { await closeWebClient(client); } catch (e) { log(`[api] 浏览器关闭失败：${e.message}`); }
    if (pendingStart) await pendingStart;
    clientState = 'init';
    lastError = null;
    progressStartedAt = null;
    progressMessage = '正在启动本地服务…';
    readyAt = null;
    myInfo = null;
    startedAt = null;
    publish();
    log('[api] 服务已停止');
  }

  try { await start(); }
  catch (error) { await stop(); throw error; }

  async function readWebMedia(chatId, id, category) {
    const source = client;
    if (!source || stopping || clientState !== 'ready') throw new Error('not_ready');
    const types = { image:['image'], video:['video'], audio:['audio','ptt'], document:['document'] };
    if (!Object.hasOwn(types,category)) return null;
    const mediaJobs = jobsFor(source).mediaJobs;
    const key = JSON.stringify([chatId,id,category]);
    if (!mediaJobs.has(key)) {
      if (mediaJobs.size >= 2) throw new Error('source_busy');
      const job = (async () => {
        const m = await source.getMessageById(id);
        if (!m || (m.fromMe ? m.to : m.from) !== chatId || !m.hasMedia || !types[category].includes(m.type) || source !== client || stopping) return null;
        const media = await m.downloadMedia();
        if (source !== client || stopping || !media?.data || typeof media.mimetype !== 'string') return null;
        if (media.data.length > 16 * 1024 * 1024) throw new Error(category==='image'?'image_too_large':category==='audio'?'voice_too_large':'media_too_large');
        return { data:media.data, mimetype:media.mimetype };
      })().finally(() => mediaJobs.delete(key));
      mediaJobs.set(key,job);
    }
    let timeout;
    try {
      return await Promise.race([mediaJobs.get(key), new Promise((_, reject) => { timeout = setTimeout(() => reject(Object.assign(new Error('source_read_timeout'),{status:503})), 12000); })]);
    } finally { clearTimeout(timeout); }
  }
  return {
    stop,
    restart: async () => { await stop(); await start(); },
    getState: () => clientState,
    getInfo,
    readChats,
    readMessages,
    readQueryPage,
    searchIndexSource(){
      if(stopping||clientState!=='ready'||!readyAt||(!desktop&&(!cache||!myInfo?.wid)))return null;
      const wid=myInfo?.wid||null,connection=readyAt,captured=cache;
      const volatile=!wid,account=wid||connection;
      const current=()=>!stopping&&clientState==='ready'&&(myInfo?.wid||null)===wid&&readyAt===connection&&(desktop||cache===captured);
      return {provider:'whatsapp',kind:sourceMode,account,connection,volatile,label:desktop?(volatile?'WhatsApp Desktop · 仅本次连接':'WhatsApp Desktop'):'WhatsApp Web 缓存',partial:!desktop,current,
        list:async()=>desktop?(await desktop.listChats('all',{metadataOnly:true})).chats:captured.listChats(),
        read:async(id,{cursor,from,until})=>{
          if(!desktop)return captured.indexPage(id,{cursor,from,until});
          const result=await desktop.archivePage(id,{from,until},cursor);
          return {cursor:result.cursor,rows:result.messages.map(m=>({...m,id:m.localMessageId,filename:m.category==='document'||m.type==='document'?path.basename(m.archiveFile||''):''}))};
        }};
    },
    async cachedThread(id) {
      const store = cache;
      if (!store || stopping || clientState !== 'ready') return [];
      const result = await store.thread(id).catch(() => []);
      return store === cache && !stopping ? result : [];
    },
    async readSummaryHistory(chatId, range, cap, progress, signal) {
      if (stopping || clientState !== 'ready') throw new Error('数据来源未就绪。');
      let messages = [], reason = '';
      const assertActive = () => {
        if (signal.aborted || stopping || clientState !== 'ready') throw new Error('读取已取消或数据来源已切换。');
      };
      if (desktop) {
        let cursor;
        while (messages.length <= cap) {
          assertActive();
          const page = await desktop.summaryPage(chatId, range, cursor, Math.min(200, cap + 1 - messages.length));
          assertActive();
          if (!page.messages.length) break;
          messages.push(...page.messages);
          progress(Math.min(messages.length, cap));
          cursor = page.cursor;
        }
        if (messages.length > cap) reason = '达到单次读取上限，仅纳入较新的记录。';
        return { messages: messages.slice(0, cap), reason, boundary: 'Desktop 本机数据库' };
      }
      const source = client;
      // Fetch a growing prefix: the Web client loads older records only as needed.
      // This is not a guarantee that the phone's full history is synced.
      let atBoundary = false;
      const bounded = async (run) => {
        const stop = AbortSignal.any([signal, AbortSignal.timeout(28000)]);
        let abort;
        try {
          return await Promise.race([run(), new Promise((_, reject) => {
            abort = () => reject(stop.reason);
            if (stop.aborted) abort(); else stop.addEventListener('abort', abort, { once: true });
          })]);
        } finally { stop.removeEventListener('abort', abort); }
      };
      const chat = await bounded(() => source.getChatById(chatId));
      for (const limit of [...new Set([200, 500, 1000, 2000].filter((n) => n < cap + 1).concat(cap + 1))]) {
        assertActive();
        if (source !== client) throw new Error('Web 账号已切换。');
        let rows;
        try { rows = await bounded(() => chat.fetchMessages({ limit })); }
        catch (error) {
          assertActive();
          if (!messages.length) throw new Error('无法读取 Web 历史，请稍后重试。');
          reason = 'Web 历史读取中断，无法确认更早记录。';
          break;
        }
        assertActive();
        const sorted = rows.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        const oldest = sorted.filter((m) => m.timestamp > 0).at(-1)?.timestamp;
        messages = sorted.filter((m) => (!range.from || m.timestamp >= range.from) && (!range.until || m.timestamp < range.until))
          .filter((m) => m.type !== 'revoked' && m.body?.trim()).map((m) => ({ id: m.id?._serialized, timestamp: m.timestamp,
            body: m.body, fromMe: m.fromMe, type: m.type,
            senderName: m.fromMe ? '我' : m.rawData?.notifyName || '未知成员' }));
        progress(Math.min(messages.length, cap));
        if ((range.from && oldest && oldest < range.from) || rows.length < limit) { atBoundary = true; break; }
      }
      if (!atBoundary && !reason) reason = '达到 Web 单次读取上限，无法确认更早记录。';
      if (messages.length > cap && !reason) reason = '达到单次读取上限，仅纳入较新的记录。';
      return { messages: messages.slice(0, cap), reason, boundary: 'WhatsApp Web 当前可返回的记录，不代表手机完整历史' };
    },
    async readMessagesForExport(chatId, range = {}) {
      if (stopping || clientState !== 'ready') return { ok: false, error: 'whatsapp_not_ready' };
      if (desktop) return readMessages(chatId, 'all');
      if (!range.from) return readMessages(chatId, 20000, { exportRead: true });
      // Read only the growing prefix needed to cross the selected lower
      // boundary. The caller reports incomplete coverage if the bounded read
      // still does not reach the selected date.
      const limits = [200, 500, 1000, 2000, 5000, 10000, 20000];
      let result = null;
      for (const limit of limits) {
        result = await readMessages(chatId, limit, { exportRead: true });
        if (!result?.ok) return result;
        const oldest = result.messages.filter((row) => row.timestamp > 0).at(0)?.timestamp;
        if (result.complete || (oldest && oldest < range.from)) return result;
      }
      return result;
    },
    async dateWindow(chatId, startTs, endTs) {
      if (stopping || clientState !== 'ready') return { ok: false, error: '数据来源还未就绪。' };
      if (!Number.isSafeInteger(startTs) || !Number.isSafeInteger(endTs) || startTs < 1 || endTs <= startTs) {
        return { ok: false, error: '请选择有效的日期。' };
      }
      const local = desktop, store = cache;
      if (local) {
        const res = await local.dateWindow(chatId, startTs, endTs);
        return stopping ? { ok: false, error: '数据来源已切换。' } : { ...res, cached: false };
      }
      if (store) {
        const cached = await store.dateContext(chatId, startTs, endTs).catch(() => null);
        if (cached?.ok && cached.messages?.length) return { ...cached, cached: true };
      }
      if (!client) return { ok: false, error: '当前缓存暂无该日期记录。' };
      const page = await readMessages(chatId, 400);
      if (!page?.ok || !page.messages?.length) return { ok: false, error: '当前暂未读到历史消息。' };
      const inDayIdx = page.messages.findIndex((m) => m.timestamp >= startTs && m.timestamp < endTs);
      const idx = inDayIdx >= 0 ? inDayIdx : page.messages.map((m) => m.timestamp).reduce((best, ts, i) => (ts && ts < endTs ? i : best), -1);
      if (idx < 0) return { ok: false, error: '当前可读取范围内暂无所选日期及之前的记录。' };
      const slice = page.messages.slice(Math.max(0, idx - 12), idx + 25);
      return { ok: true, messages: slice, targetId: page.messages[idx].id, matchedExactDay: inDayIdx >= 0, cached: false };
    },
    async chatMedia(chatId, { category = 'all', limit = 80, offset = 0 } = {}) {
      if (stopping || clientState !== 'ready') return { ok: false, error: '数据来源还未就绪。' };
      if (desktop) return desktop.chatMedia(chatId, { category, limit, offset });
      if (cache) return cache.chatMedia(chatId, { category, limit, offset });
      const page = await readMessages(chatId, 200);
      if (!page?.ok) return page;
      const accept = (m) => {
        if (category === 'image') return m.type === 'image';
        if (category === 'video') return m.type === 'video';
        if (category === 'document') return m.type === 'document';
        if (category === 'link') return /https?:\/\/\S+/i.test(m.body || '');
        return ['image', 'video', 'document'].includes(m.type) || /https?:\/\/\S+/i.test(m.body || '');
      };
      const items = page.messages.filter(accept).reverse().slice(0, limit);
      return { ok: true, items, hasMore: false, nextOffset: null };
    },
    async messageContext(chatId, id, opts = {}) {
      if (stopping || clientState !== 'ready') return { ok: false, error: '数据来源还未就绪。' };
      const before = Number.isInteger(opts?.before) ? Math.max(1, Math.min(40, opts.before)) : 12;
      const after = Number.isInteger(opts?.after) ? Math.max(1, Math.min(40, opts.after)) : 12;
      const store = cache, local = desktop;
      const stanza = typeof id === 'string' && id.startsWith('stanza:') ? id.slice(7) : '';
      const matchMsg = (list) => stanza
        ? list?.find((m) => m.id === stanza || String(m.id || '').split('_')[2] === stanza || String(m.id || '').endsWith(`_${stanza}`))
        : list?.find((m) => m.id === id);
      let messages = local ? await local.messageContext(chatId, id, { before, after }) : await store?.messageContext(chatId, id);
      if (stopping || (!local && store !== cache)) return { ok: false, error: '数据来源已切换。' };
      let target = matchMsg(messages);
      if (!target && !local && client) {
        try {
          const chat = await boundedWeb(() => client.getChatById(chatId));
          if (chat && chat.id?._serialized === chatId) {
            const raw = await boundedWeb(() => chat.fetchMessages({ limit: 500 }));
            const idx = stanza
              ? raw.findIndex((m) => m.id?.id === stanza || m.id?._serialized === stanza)
              : raw.findIndex((m) => m.id?._serialized === id);
            if (idx >= 0) {
              const slice = raw.slice(Math.max(0, idx - before), idx + after + 1);
              const contactCache = new Map();
              messages = await Promise.all(slice.map((m) => messageSummary(m, contactCache, client, true, true, true)));
              resolveBatchQuotes(messages);
              target = matchMsg(messages);
              return target ? { ok: true, messages, targetId: target.id, cached: false } : { ok: false, error: '当前数据库或缓存中已找不到这条消息。' };
            }
          }
        } catch { /* fall through to not-found message below */ }
      }
      if (!target) return { ok: false, error: '当前数据库或缓存中已找不到这条消息。' };
      return { ok: true, messages, targetId: target.id, cached: !local };
    },
    backupDesktop: () => !stopping && clientState === 'ready' && desktop ? desktop : null,
    exportDesktopImage: (chatId,id) => !stopping && clientState === 'ready' && desktop ? desktop.exportImage(chatId,id) : null,
    async readImage(chatId, id) {
      const media = await readWebMedia(chatId, id, 'image');
      if (!media || media.data.length > 8 * 1024 * 1024 || !/^image\/(jpeg|png|gif|webp|avif)$/i.test(media.mimetype)) return null;
      return `data:${media.mimetype};base64,${media.data}`;
    },
    exportWebMedia: (chatId,id,category) => readWebMedia(chatId,id,category),
    async workspaceSearch(filters) {
      if (stopping || clientState !== 'ready') return { ok: false, error: '请先连接当前数据来源。' };
      const page = Number.isSafeInteger(filters?.offset) && filters.offset > 0 ? { limit: 60, offset: filters.offset } : undefined;
      if (desktop) return { ok: true, scope: 'desktop', ...await desktop.workspaceSearch(filters, page) };
      const store = cache;
      if (!store) return { ok: false, error: '启用 Web 本机缓存后才能搜索跨会话记录。' };
      const result = await store.search(filters, page);
      return store === cache && !stopping ? { ok: true, scope: 'cache', ...result } : { ok: false, error: '数据来源已经变化。' };
    },
    async setWebCache(enabled, clear = false) {
      cacheEnabled = !!enabled && !desktop;
      clearTimeout(reconcileTimer); reconcileTimer = null;
      detachCache();
      await drainCache();
      if (clear) await fs.promises.rm(cacheRoot, { recursive: true, force: true });
      sourceGeneration++;
      if (clientState === 'ready' && cacheEnabled) await attachCache(myInfo?.wid, client);
      updateRegisteredSource();
      scheduleReconciliation(true);
      publish();
    },
    probeDesktop: async () => {
      if (!desktop) return { ok: false, error: '当前不是 Desktop 数据源' };
      try {
        await desktop.probe();
        desktopPermissionDenied=false;
        myInfo = desktop.getAccount();
        lastError = null;
        readyAt = readyAt || new Date().toISOString();
        setState('ready');
        void startDesktopWatch();
        progressMessage = '本地数据库可读，可以查看会话。';
        publish();
        return { ok: true };
      } catch (e) {
        myInfo = null;
        lastError = e.message;
        desktopPermissionDenied=e.code==='permission_denied';
        if (!stopping) setState('disconnected');
        progressMessage = '本地数据库仍不可读，请完成授权后重新检测。';
        publish();
        return {ok:false,error:e.message,...(desktopPermissionDenied?{code:'permission_denied'}:{})};
      }
    },
    getBrowserInfo: () => browserInfo,
    async openWebLogin() {
      if (desktop || stopping) return {ok:false,error:'请先切换到 WhatsApp Web。'};
      if (clientState === 'ready') return {ok:true};
      if (client && browserInfo.visible && client.pupPage) {
        await client.pupPage.bringToFront().catch(()=>{});
        return {ok:true};
      }
      if (webStart && browserInfo.stage !== 'awaiting-login') return {ok:false,error:'正在初始化浏览器，请稍候。'};
      if (webStart) await webStart;
      if (stopping) return {ok:false,error:'WhatsApp 服务已停止。'};
      void startWebClient({interactive:true});
      return {ok:true};
    },
    async focusLoginBrowser() {
      const page = client?.pupPage;
      if (stopping || !browserInfo.visible || !(classifyWebRoute(page?.url?.()) === 'login' || (clientState === 'qr' && classifyWebRoute(page?.url?.()) === 'app'))) return false;
      await page.bringToFront();
      return true;
    },
    setApiAccess: (enabled) => { revokeSource?.setShared?.(enabled); return sourceShared(); },
    apiAccess: sourceShared,
  };
}

module.exports = { startService };
