'use strict';
const { createWechatSource, listWechatAccounts, probeWechatAccount } = require('./wechat-source');
const { access } = require('node:fs/promises');
const { constants, watch } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { parseImageKeys } = require('./wechat-image');
const { canOpenWechatDocument } = require('./wechat-document');
const { safeWebUrl } = require('./wechat-rich');
const {decodeVoiceInWorker,isVoiceReference}=require('./wechat-voice');
const {transcribeWechatVoice}=require('./wechat-transcribe');
const { inspectWechatHost, readSipStatus } = require('./wechat-preflight');
const { getWindowsDrives, scanWindowsDbRoots, getWindowsRootCandidates, inspectWindowsKeyEnvironment, startWindowsAutoKey, startWindowsImageKeyScan } = require('./wechat-key');
const { findImageScanTemplate, recoverXorForAes } = require('./wechat-image-audit');
const { getMacArchSnapshot, getIntelEnvironmentStatus, installIntelKeyRuntime, startMacAutoKey } = require('./wechat-key-mac');

// Watch directories, not individual files: SQLite may replace or create WALs.
function watchWechatChanges(directory, notify, watchDirectory = watch) {
  const storage = path.basename(directory) === 'db_storage' ? directory : path.join(directory, 'db_storage');
  const watchers = [];
  for (const [folder, pattern] of [['message', /^(?:(?:biz_)?message(?:_\d+)?)\.db(?:-wal)?$/i], ['session', /^session\.db(?:-wal)?$/i]]) {
    try {
      const watcher = watchDirectory(path.join(storage, folder), { persistent: false }, (_event, filename) => {
        if (filename == null || pattern.test(String(filename))) notify();
      });
      watcher.on('error', () => watcher.close());
      watchers.push(watcher);
    } catch { /* The visible workspace also performs a low-frequency check. */ }
  }
  return () => { for (const watcher of watchers) watcher.close(); };
}

function registerWechat({ ipcMain, dialog, window, shell, registry, resources, credentials, mediaCredentials, videos, stickers, validateMediaSample, documentsDir, userDataDir, logDir, platform = process.platform, logLine = () => {}, autoKey = startWindowsAutoKey, winImageKey = startWindowsImageKeyScan, macAutoKey = startMacAutoKey, onKeyStatus = () => {}, onMediaKeyStatus = () => {}, onSearchProgress = () => {}, onStatus = () => {}, onChange = () => {}, onShareChange = () => {}, onVoiceTranscript = () => {}, resolveVoiceFallback = () => ({}), openSource = createWechatSource }) {
  let source, unregister, accounts = [], busy = false, closing = false, connectionId = null, unreadAccount = null;
  let restoreState='idle',restoreError=null,restoreStarted=false,permissionDenied=false;
  const denied=e=>['EACCES','EPERM','permission_denied'].includes(e?.code||e?.message);
  let mediaAudit, mediaDraft, mediaProof, keyProof, activeDirectory;
  let historySearch, configuredRoot, selecting = false, closingSearch = Promise.resolve();
  let autoKeyJob = null, mediaAutoJob = null, cachedWinRoots = null;
  function stopHistorySearch(job=historySearch) {
    if(!job)return Promise.resolve();
    if(historySearch===job)historySearch=null;
    job.controller.abort();
    if(!job.iterator)return Promise.resolve();
    const done=Promise.resolve(job.iterator.return()).catch(()=>{});
    closingSearch=closingSearch.then(()=>done);
    return done;
  }
  let voiceJobs=new Map(), voiceCache=new Map(), speechState={busy:false};
  async function readVoiceAsset(s,input,transcribe){
    const key=JSON.stringify([input.chatId,input.id]);
    const live=()=>s===source&&input.connectionId===connectionId;
    const speech=speechState;
    let asset=voiceCache.get(key);
    if(!asset){
      let pending=voiceJobs.get(key);
      if(!pending){
        if(voiceJobs.size>=2)throw new Error('source_busy');
        const jobs=voiceJobs;
        pending=(async()=>{
          const bytes=await s.voice(input.id,input.chatId,input.timestamp,input.voiceRef);
          if(!live())throw new Error('source_changed');
          const audio=await decodeVoiceInWorker(bytes);
          if(!live())throw new Error('source_changed');
          let total=audio.wav.length;for(const item of voiceCache.values())total+=item.wav.length;
          while(voiceCache.size&&(voiceCache.size>=8||total>16*1024**2)){const first=voiceCache.keys().next().value;total-=voiceCache.get(first).wav.length;voiceCache.delete(first);}
          voiceCache.set(key,audio);return audio;
        })().finally(()=>jobs.delete(key));
        jobs.set(key,pending);
      }
      asset=await pending;
    }
    if(!live())throw new Error('source_changed');
    if(transcribe){
      if(asset.transcript){
        try{onVoiceTranscript({chatId:input.chatId,id:input.id,text:asset.transcript});}catch{}
        return {ok:true,text:asset.transcript,durationMs:asset.durationMs};
      }
      if(speech.busy)throw new Error('source_busy');
      speech.busy=true;
      try{
        const fb = typeof resolveVoiceFallback === 'function' ? (resolveVoiceFallback() || {}) : {};
        asset.transcript ||= await transcribeWechatVoice(resources, asset.wav, { platform, ...fb });
        if(!live())throw new Error('source_changed');
        if(asset.transcript){try{onVoiceTranscript({chatId:input.chatId,id:input.id,text:asset.transcript});}catch{}}
        return {ok:true,text:asset.transcript,durationMs:asset.durationMs};
      }finally{speech.busy=false;}
    }
    return {ok:true,url:`data:audio/wav;base64,${asset.wav.toString('base64')}`,durationMs:asset.durationMs};
  }
  function shareAdapter(s){
    const current=connectionId;
    return registry.register({provider:'wechat',mode:'local',account:s.mediaAccount?.()||activeDirectory,indexConnection:current,shared:true,adapter:{...s,
      readerImage:typeof s.image==='function'?(id,chat,timestamp)=>s.image(id,chat,true,timestamp):undefined,
      readerVoice:typeof s.voice==='function'?(id,chatId,timestamp,voiceRef)=>readVoiceAsset(s,{id,chatId,timestamp,voiceRef,connectionId:current},true):undefined,
    }});
  }
  const failure = {
    saved_unavailable: '无法读取已记住的连接，请重新选择账号并输入密钥。',
    forget_failed: '未能清除已保存的连接。',
    account_directory: '未找到微信账号库，请选择 xwechat_files 或某个账号目录。',
    db_read_failed: '已加载读取组件，但无法读取会话；请检查微信版本、数据库状态和访问权限。',
    invalid_key: '请输入本账号已有的 64 位十六进制数据库密钥。',
    db_open_failed: '读取组件无法打开该账号数据库，不能仅凭此结果判定密钥错误。请确认密钥与所选账号匹配，并检查微信版本。',
    reader_missing: '此安装包缺少微信读取助手。请重新安装对应系统架构的完整版本。',
    reader_unavailable: '未能启动微信读取助手。请检查安装是否完整，以及系统是否阻止了组件运行。',
    reader_library_load: '无法加载微信读取库或其依赖。请重新安装对应系统架构的完整版本。',
    reader_library_abi: '微信读取库与读取助手版本不匹配。请重新安装完整版本。',
    reader_init_failed: '微信读取库未能初始化，数据库密钥尚未验证。',
    reader_timeout: '微信读取超时。',
    video_missing: '本机没有找到对应的 MP4 视频。可在微信里打开原视频后重试。',
    video_incomplete: '找到了对应的本地视频，但缓存不完整或无法读取。请在微信里加载原视频，再重试。',
    video_reference_missing: '这条消息没有可用的本机视频引用。',
    document_missing: '本机没有找到这份附件。可先在微信里打开或下载，再回来重试。',
    document_reference_missing: '无法从这条消息确认本机附件。可在微信里打开该消息。',
    document_ambiguous: '找到多份同名文件，无法确认哪一份属于这条消息。请在微信中查看。',
    document_mismatch: '本机文件已变化或与这条消息不匹配，未打开。',
    document_verify_limit: '附件校验超过本次读取上限，请在微信中查看。',
    document_open_failed: '未能用默认应用打开。可以在 Finder 中显示文件。',
    document_open_unsupported: '此类型不从 ChatsHub 直接打开，可在 Finder 中查看。',
    voice_reference_missing:'无法确认这条语音的本机记录。',
    voice_missing:'本机没有找到这条语音。请先在微信里播放，再回来重试。',
    voice_format:'此语音格式暂不支持或数据不完整。',
    voice_decode_timeout:'语音解码超时，请重试。',
    voice_decode_failed:'这条语音无法解码。',
    voice_transcribe_permission:'请在 macOS「隐私与安全性 → 语音识别」中允许访问。',
    voice_transcribe_unavailable:'当前系统不支持离线中文语音识别。仍可正常播放。',
    voice_transcribe_timeout:'本机转文字超时，请重试。',
    voice_transcribe_failed:'本机未能识别这段语音。可重试或直接播放。',
    secure_storage_unavailable: '系统安全存储不可用，本次没有加密保存。',
    media_no_hints: '本机缓存没有可用的图片检测线索。可在微信里打开这个账号近期的图片后再试，或手动配置。',
    media_no_sample: '没有在当前账号找到可验证的加密图片样本。请先在微信打开一张近期图片再试。',
    media_unverified: '未能解开支持的样本；可能是密钥不匹配、样本损坏或格式不同。没有替换现有密钥。',
    media_canceled: '已取消图片密钥检测。没有替换现有密钥。',
    image_key_required: '此图片需要该微信账号的图片密钥。',
    image_key_invalid: '图片密钥或附件校验失败。',
    image_key_format: 'AES 图片密钥必须为 16 个可见 ASCII 字符；XOR 值须为 0–255 或 0x00–0xFF。',
    image_wxgf: '本机 WXGF 图片需要可用的 FFmpeg HEVC 解码器，或微信缓存中的普通缩略图。',
    image_reference_missing: '现有消息数据中没有可用的本机图片索引。',
    image_format: '本机图片格式暂不可预览。',
    image_missing: '本机没有找到对应的图片文件。请先在微信中打开该图片后重试。',
    image_no_message: '所选会话最近 300 条消息中没有图片，请换一个会话。',
    image_plain_sample: '只找到普通图片或未用到所填 XOR 值的样本，无法验证这组密钥。请换一个有加密图片的会话。',
    chat_not_found: '找不到该会话，请重新选择。',
    image_not_loaded: '此图片已不在会话读取范围内，请重新打开会话。',
    image_too_large: '图片超过本机 8 MB 的预览上限。',
    source_busy: '本机微信读取正忙，请稍后重试。',
    source_changed: '微信来源已切换。',
    ENOENT: '未找到 db_storage/session/session.db，请确认该账号已登录并在本机留有记录。',
    EACCES: process.platform === 'darwin' ? '无法读取微信目录。请在 macOS 隐私设置中授权后重新打开 ChatsHub。' : '无法读取微信目录。请选择当前用户有权读取的目录。',
    EPERM: process.platform === 'darwin' ? '无法读取微信目录。请在 macOS 隐私设置中授权后重新打开 ChatsHub。' : '无法读取微信目录。请选择当前用户有权读取的目录。',
  };
  function verificationFailure(error) {
    const cause = [error?.code, error?.message].find(value => typeof value === 'string' && Object.hasOwn(failure, value));
    const code = denied(error) ? 'permission_denied' : cause || 'db_read_failed';
    return { code, error: `${failure[cause || 'db_read_failed']}（${code}）` };
  }
  const fsSync = require('node:fs');
  const readerBin = path.join(resources, platform === 'win32' ? 'wechat-reader.exe' : 'wechat-reader');
  const readerAccessMode = platform === 'win32' ? constants.F_OK : constants.X_OK;
  const hasRuntime = fsSync.existsSync(readerBin);
  const macArch = platform === 'darwin' ? getMacArchSnapshot() : null;
  const autoKeySupported = platform === 'win32'
    ? fsSync.existsSync(path.join(resources, 'wechat-key.exe')) && fsSync.existsSync(path.join(resources, 'wx_key.dll'))
    : platform === 'darwin'
      ? (macArch.macKeyFlow === 'apple-silicon'
          ? (fsSync.existsSync(path.join(resources, 'xkey_helper')) || fsSync.existsSync(path.join(resources, 'xkey_helper_4_1_13')))
          : macArch.macKeyFlow === 'intel'
            ? fsSync.existsSync(path.join(resources, 'macos-key-tool', 'intel_mac_key_helper'))
            : false)
      : false;
  const status = () => {
    const saved = credentials?.saved() || false;
    return { connected: !!source?.ready(), accounts: accounts.map(({ label }) => label), shared: !!unregister, hasRuntime, autoKeySupported, connectionId, unreadAccount, saved,
      restoreQueued: !restoreStarted && saved && hasRuntime && credentials?.autoConnect?.() !== false,
      secureStorage: credentials?.available() || false, restoreState, restoreError, permissionDenied };
  };
  const publish = () => { if (!closing) onStatus(status()); };
  const unshare = () => { unregister?.(); unregister = null; };
  let stopWatching, changeTimer, nativeMonitor;
  const close = async () => {
    mediaAutoJob?.cancel();
    stopWatching?.(); stopWatching = null;
    const monitor=nativeMonitor;nativeMonitor=null;
    clearTimeout(changeTimer); changeTimer = null;
    await stopHistorySearch(); unshare(); videos?.revoke(connectionId);
    const previous = source; source = null; connectionId = null; unreadAccount = null; activeDirectory = null;
    voiceJobs=new Map();voiceCache=new Map();speechState={busy:false};
    mediaDraft = mediaProof = keyProof = null; await Promise.all([monitor?.stop(),previous?.stop()]);
  };
  const isAllowed = (event) => {
    const win = window?.();
    return !!win && !win.isDestroyed?.() && event?.sender === win.webContents && !!event?.senderFrame && event.senderFrame === win.webContents.mainFrame;
  };
  const handle = (channel, fn, fallback = () => ({ ok: false, error: '此操作不可用。' })) =>
    ipcMain.handle(channel, (event, ...args) => (isAllowed(event) ? fn(event, ...args) : fallback()));
  handle('bridge:wx-status', status, () => status());
  handle('bridge:wx-check-permission', async (_event, index) => {
    const directory = Number.isInteger(index) ? accounts[index]?.directory : null;
    if (busy || closing || !directory) return { ok: false, error: '请选择当前微信账号。' };
    try { await probeWechatAccount(directory); return { ok: true }; }
    catch (error) { return { ok: false, code: ['EACCES', 'EPERM'].includes(error.code) ? 'permission_denied' : 'not_readable', error: failure[error.code] || failure[error.message] || '无法打开该账号的本地数据库。' }; }
  });
  const defaultRoot = (() => {
    const home = require('node:os').homedir();
    if (platform === 'win32') {
      const candidates = getWindowsRootCandidates({ documentsDir, homeDir: home });
      return candidates.find((p) => require('node:fs').existsSync(p)) || candidates[0];
    }
    return path.join(home, 'Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files');
  })();
  const discover = async (directory) => {
    try { accounts = await listWechatAccounts(directory); return status(); }
    catch (e) {
      accounts = [];
      const code = ['EACCES', 'EPERM'].includes(e.code) ? 'permission_denied' : 'not_readable';
      const errMsg = failure[e.code] || failure[e.message] || '无法读取微信账号目录。';
      logLine(`[wechat] 检测账号目录失败 · ${code} · ${errMsg}`);
      return { ...status(), ok: false, code, error: errMsg };
    }
  };
  const discoverDefaultWin = async () => {
    const home = require('node:os').homedir();
    const candidates = getWindowsRootCandidates({ documentsDir, homeDir: home });
    let lastReport = null;
    for (const candidate of candidates) {
      if (!require('node:fs').existsSync(candidate)) continue;
      const report = await discover(candidate);
      if (accounts.length) return report;
      lastReport = report;
    }
    if (!cachedWinRoots) cachedWinRoots = scanWindowsDbRoots(getWindowsDrives(), 3);
    for (const candidate of cachedWinRoots) {
      if (candidates.some((item) => item.toLowerCase() === candidate.toLowerCase())) continue;
      const report = await discover(candidate);
      if (accounts.length) return report;
      lastReport = report;
    }
    return lastReport || await discover(defaultRoot);
  };
  handle('bridge:wx-environment', async () => {
    if (busy || closing || selecting) return { ...status(), ok: false, error: '请等当前操作完成。' };
    selecting = true;
    try {
      const [host, report, sipStatus] = await Promise.all([
        inspectWechatHost(),
        configuredRoot ? discover(configuredRoot) : (platform === 'win32' ? discoverDefaultWin() : discover(defaultRoot)),
        platform === 'darwin' ? readSipStatus() : Promise.resolve('unavailable'),
      ]);
      const intelRuntime = platform === 'darwin' && macArch?.macKeyFlow === 'intel'
        ? await getIntelEnvironmentStatus({ resources, userDataDir, archSnapshot: macArch })
        : undefined;
      const windowsRuntime = platform === 'win32'
        ? inspectWindowsKeyEnvironment({ resources })
        : undefined;
      return {
        ...report,
        host,
        ...(platform === 'darwin' ? { sipStatus, macKeyFlow: macArch?.macKeyFlow, ...(intelRuntime ? { intelRuntime } : {}) } : {}),
        ...(platform === 'win32' && windowsRuntime ? { windowsRuntime } : {}),
        pathMode: configuredRoot ? 'custom' : 'default',
        layout: accounts.length ? 'found' : report.code || 'not_readable',
      };
    } finally { selecting = false; }
  });
  handle('bridge:wx-discover', async () => {
    if (busy || closing || selecting) return status();
    selecting = true;
    configuredRoot = null;
    try { return platform === 'win32' ? await discoverDefaultWin() : await discover(defaultRoot); } finally { selecting = false; }
  });
  handle('bridge:wx-select', async () => {
    if (busy || closing || selecting) return status();
    selecting = true;
    try {
      const result = await dialog.showOpenDialog(window(), { title: '选择微信账号目录', defaultPath: configuredRoot || defaultRoot, properties: ['openDirectory'] });
      if (result.canceled || !result.filePaths[0]) return { ...status(), canceled: true };
      configuredRoot = result.filePaths[0];
      return await discover(configuredRoot);
    } finally { selecting = false; }
  });
  async function connect(load, remember, requireSave = false) {
    if (busy || closing || selecting) return { ...status(), ok: false, error: '请等当前操作完成。' };
    busy = true;
    const startedAt = Date.now();
    try {
      const { directory, key } = load();
      try { await access(readerBin, readerAccessMode); } catch (error) { throw new Error(error.code === 'ENOENT' ? 'reader_missing' : 'reader_unavailable'); }
      const next = await openSource({ directory, key, resources, direct: true });
      if (closing) { await next.stop(); return { ok: false }; }
      if (requireSave) { try { credentials.remember(directory,key); } catch (error) { await next.stop(); throw error; } }
      await close();
      if (closing) { await next.stop(); return { ok: false }; }
      source = next;
      permissionDenied=false;
      activeDirectory = directory;
      connectionId = randomUUID();
      unreadAccount = createHash('sha256').update(next.mediaAccount?.() || directory).digest('hex');
      const connectedId = connectionId;
      nativeMonitor=next.monitorChanges?.(event=>{
        if(closing||connectionId!==connectedId)return;
        clearTimeout(changeTimer);changeTimer=null;
        onChange({connectionId:connectedId,transport:'native',...event});
      });
      stopWatching = watchWechatChanges(next.mediaAccount?.() || directory, () => {
        if (closing || connectionId !== connectedId || changeTimer) return;
        changeTimer = setTimeout(() => {
          changeTimer = null;
          if (!closing && connectionId === connectedId) onChange({ connectionId: connectedId, transport:'file' });
        }, nativeMonitor?.isOnline()?1200:180);
        changeTimer.unref?.();
      });
      let warning;
      const mediaKeys = mediaCredentials?.read(next.mediaAccount());
      if (mediaKeys) try { next.setImageKeys(mediaKeys.aes,mediaKeys.xor,mediaKeys.verified === true); } catch { warning = '已连接微信，但保存的图片密钥不可用。'; }
      else if (typeof next.auditImages === 'function') {
        const detected = await next.auditImages('detect', validateMediaSample).catch(() => null);
        if (!closing && source === next && connectionId === connectedId && detected?.keys) {
          try {
            next.setImageKeys(detected.keys.aes, detected.keys.xor, true);
            if (mediaCredentials?.available()) {
              mediaCredentials.save(next.mediaAccount(), { ...detected.keys, verified: true, verifiedAt: new Date().toISOString() });
            }
            logLine('[wechat] 已从本机缓存自动推导并验证图片密钥');
          } catch {}
        }
      }
      if (remember === true && !requireSave) {
        try { credentials.remember(directory, key); }
        catch { warning = '已连接，但系统安全存储不可用，本次未记住连接。'; }
      }
      if (credentials?.apiAccess?.(activeDirectory)) unregister = shareAdapter(source);
      logLine(`[wechat] 数据库已连接（用时 ${Date.now() - startedAt} ms${unregister ? ' · API 已开放' : ''}）`);
      return { ok: true, ...status(), warning };
    } catch(e){
      permissionDenied=denied(e);
      const fail = verificationFailure(e);
      logLine(`[wechat] 数据库连接失败 · ${fail.code || e?.code || 'error'} · ${fail.error || e?.message || '验证失败'}`);
      return {ok:false,...status(),...fail};
    }
    finally { busy = false; }
  }
  handle('bridge:wx-open', (_event, index, key, remember) => {
    const directory = Number.isInteger(index) ? accounts[index]?.directory : null;
    if (!directory) return { ...status(), ok: false, error: '请先选择一个微信账号。' };
    return connect(() => ({ directory, key }), remember === true).then((result) => {
      if (result.ok) { restoreState = 'idle'; restoreError = null; publish(); }
      return { ...result, ...status() };
    });
  });
  handle('bridge:wx-auto-key', async (_event, index, remember, options = {}) => {
    if (!['win32', 'darwin'].includes(platform)) return { ...status(), ok: false, error: '当前系统不支持自动获取密钥。' };
    const directory = Number.isInteger(index) ? accounts[index]?.directory : null;
    if (!directory) return { ...status(), ok: false, error: '请先选择一个微信账号。' };
    if (busy || closing || selecting || autoKeyJob) return { ...status(), ok: false, error: '请等当前操作完成。' };
    const emitStatus = (message, raw) => {
      if (!closing) onKeyStatus({ message, phase: raw?.phase || '' });
    };
    const elevated = options?.elevated === true;
    const job = platform === 'win32'
      ? autoKey({ resources, timeoutMs: 60000, elevated, onStatus: emitStatus })
      : macAutoKey({ resources, accountRoot: directory, userDataDir, logDir, timeoutMs: 60000, onStatus: emitStatus });
    autoKeyJob = job;
    let extracted;
    try { extracted = await job.promise; }
    finally { if (autoKeyJob === job) autoKeyJob = null; }
    if (closing) return { ...status(), ok: false, error: '应用正在关闭。' };
    if (!extracted?.ok || !extracted.key) {
      const code = extracted?.code || 'timeout';
      const errMsg = extracted?.error || '未能自动获取数据库密钥。';
      logLine(`[wechat] 自动取钥未完成 · ${code} · ${errMsg}`);
      return {
        ...status(),
        ok: false,
        code,
        elevated: extracted?.elevated === true,
        canRetryElevated: extracted?.canRetryElevated === true,
        error: errMsg,
      };
    }
    const result = await connect(() => ({ directory, key: extracted.key }), remember === true);
    if (result.ok) {
      restoreState = 'idle';
      restoreError = null;
      publish();
      return { ...result, ...status() };
    }
    if (['db_open_failed', 'invalid_key'].includes(result.code)) {
      logLine('[wechat] 自动取钥校验失败 · account_mismatch · 获取到的密钥与所选账号不匹配');
      return {
        ...status(),
        ok: false,
        code: 'account_mismatch',
        error: '获取到的密钥与所选账号不匹配（或选择的账号目录有误）。请确认微信客户端当前登录的是所选账号后重试。',
      };
    }
    return { ...result, ...status() };
  });
  handle('bridge:wx-install-intel-runtime', async () => {
    if (platform !== 'darwin') return { ok: false, error: '仅 Intel Mac 需要准备此组件。' };
    if (busy || closing || selecting || autoKeyJob) return { ok: false, error: '请等当前操作完成。' };
    return installIntelKeyRuntime({
      resources,
      userDataDir,
      onStatus: (message, raw) => { if (!closing) onKeyStatus({ message, phase: raw?.phase || '' }); },
    });
  });
  handle('bridge:wx-auto-key-cancel', () => {
    autoKeyJob?.cancel();
    return { ok: true };
  });
  async function reconnect() {
    const result = await connect(() => {
      if (!credentials) throw new Error('saved_unavailable');
      return credentials.read();
    });
    if (result.ok) { restoreState = 'idle'; restoreError = null; }
    return { ...result, ...status() };
  }
  async function restore() {
    if (restoreStarted || busy || closing || source) return;
    restoreStarted = true;
    if (!credentials?.saved() || credentials.autoConnect?.() === false) return;
    restoreState = 'connecting';
    restoreError = null;
    publish();
    const result = await reconnect();
    if (closing) return;
    restoreState = result.ok ? 'restored' : 'failed';
    restoreError = result.ok ? result.warning || null : result.error || failure.saved_unavailable;
    if (result.ok) logLine('[wechat] 启动已自动恢复微信连接', { detail: true });
    else logLine(`[wechat] 启动恢复微信连接失败 · ${result.code || 'failed'} · ${restoreError}`);
    publish();
  }
  handle('bridge:wx-reconnect', reconnect);
  handle('bridge:wx-recheck-access', async()=>{
    if(busy||closing||selecting)return {ok:false,error:'请等当前操作完成。'};
    if(!source&&credentials?.saved()){
      const result=await reconnect();
      if(!result.ok){restoreState='failed';restoreError=result.error;}
      publish();return {...result,...status()};
    }
    if(!activeDirectory||!source)return {ok:false,error:'尚未配置微信账号，请在数据源中选择账号。'};
    const directory=activeDirectory,current=source;
    try{await probeWechatAccount(directory);const page=await current.conversations(1,0,{refresh:true});if(!page?.ok)throw new Error('db_read_failed');if(source!==current)return {ok:false,error:'来源已切换。'};permissionDenied=false;publish();return {ok:true,...status()};}
    catch(e){if(source===current){permissionDenied=denied(e);publish();}return {ok:false,error:failure[e.code]||failure[e.message]||'微信数据库仍不可读。'};}
  });
  handle('bridge:wx-forget', () => {
    if (busy || sharing) return { ...status(), ok: false, error: '请等当前操作完成。' };
    try { credentials?.forget(); unshare(); keyProof = null; restoreState = 'idle'; restoreError = null; permissionDenied=false; publish(); return status(); } catch { return { ...status(), ok: false, error: failure.forget_failed }; }
  });
  handle('bridge:wx-disconnect', async () => {
    if (busy) return { ...status(), ok: false, error: '请等当前操作完成。' };
    await close(); restoreState = 'idle'; restoreError = null; permissionDenied=false; publish(); return status();
  });
  let sharing = false;
  handle('bridge:wx-share', async (_event, enabled, expected) => {
    if (typeof enabled !== 'boolean' || !expected || expected !== connectionId || !source?.ready() || closing) {
      return { ...status(), ok: false, error: '微信连接已变更，请重新检查连接。' };
    }
    if (sharing || (enabled && busy)) return { ...status(), ok: false, error: '请等当前操作完成。' };
    const previouslyShared = !!unregister;
    if (!enabled) {
      try { credentials?.setApiAccess?.(activeDirectory, false); }
      catch { return { ...status(), ok: false, error: '未能保存撤销设置，API 权限未更改，请重试。' }; }
      unshare();
    }
    else if (!unregister) {
      const selected = source;
      sharing = true;
      try {
        const remembered = credentials?.matches?.(activeDirectory) === true;
        const detail = remembered ? '此账号已保存。以后重新连接同一账号时会恢复 API 权限，可随时撤销。' : '此账号未保存，权限仅在本次连接有效。';
        const { response } = await dialog.showMessageBox(window(), { type: 'warning', message: '允许持有 ChatsHub API Token 的客户端读取此微信账号？', detail:`${detail} 可读取消息、已缓存图片与群成员，也可请求本机离线语音转写。`, buttons: ['取消', '允许'], cancelId: 0, defaultId: 0, noLink: true });
        if (response !== 1) return { ...status(), canceled: true };
        if (selected !== source || expected !== connectionId || !source.ready() || closing || busy) return { ...status(), ok: false, error: '微信连接状态已变更，未开放权限。' };
        if (remembered) try {
          if (!credentials.setApiAccess(activeDirectory, true)) throw new Error('saved_account_changed');
        } catch { return { ...status(), ok: false, error: '未能保存微信 API 权限，权限未开放，请重试。' }; }
        unregister = shareAdapter(selected);
      } finally { sharing = false; }
    }
    if (previouslyShared !== !!unregister) onShareChange(!!unregister);
    publish();
    return { ...status(), ok: true };
  });
  const read = async (fn) => {
    const current = source;
    if (!current?.ready()) return { ok: false, error: '请先连接微信账号。' };
    try { const result = await fn(current); return source === current ? result : { ok: false, error: '来源已切换。' }; }
    catch (e) {
      if(current===source&&denied(e)){permissionDenied=true;publish();return {ok:false,code:'permission_denied',error:failure[e.code]||failure[e.message]};}
      return { ok: false, code: Object.hasOwn(failure, e.message) ? e.message : 'read_failed', error: failure[e.message] || '微信读取未完成，请重试。' }; }
  };
  handle('bridge:wx-search', async (_event, input) => {
    if(!input?.connectionId||input.connectionId!==connectionId)return {ok:false,error:'微信来源已切换。'};
    const accountSearch=input.scope==='account';
    const category = ['all','files','media','links','music','miniPrograms','channels'].includes(input.category) ? input.category : 'all';
    const memberId = typeof input.memberId === 'string' && !input.memberId.includes('\0') ? input.memberId.trim().slice(0, 128) : '';
    const memberName = typeof input.memberName === 'string' && !input.memberName.includes('\0') ? input.memberName.trim().slice(0, 120) : '';
    const memberMe = input.memberMe === true;
    const from = Number.isSafeInteger(input.from) && input.from >= 0 && input.from <= 253402300800 ? input.from : 0;
    const until = Number.isSafeInteger(input.until) && input.until >= 0 && input.until <= 253402300800 ? input.until : 0;
    if (from && until && from >= until) return { ok: false, error: '结束日期不能早于开始日期。' };
    const q = typeof input.q === 'string' ? input.q : '';
    const hasFilter = Boolean(category !== 'all' || memberId || memberName || memberMe || from || until);
    if((!accountSearch&&(typeof input.id!=='string'||!input.id||input.id.length>512))||q.length>200||(!q.trim()&&!hasFilter)||
      typeof input.requestId!=='string'||!input.requestId||input.requestId.length>64)return {ok:false,error:'请输入 1 至 200 字的搜索词，或选择筛选条件。'};
    let job=historySearch;
    if(input.continue===true){
      if(job?.id!==input.requestId||job.connectionId!==connectionId)return {ok:false,error:'搜索已结束，请重新搜索。'};
    }else{
      await stopHistorySearch(job);
      await closingSearch;
      if(input.connectionId!==connectionId)return {ok:false,error:'微信来源已切换。'};
      job=historySearch={id:input.requestId,connectionId,controller:new AbortController()};
    }
    if(job.busy)return {ok:false,error:'正在读取搜索结果。'};
    job.busy=true;
    try{
      const reply=await read(async(s)=>{
        if(!job.iterator)job.iterator=s.workspaceSearch(q,{chatId:accountSearch?null:input.id,signal:job.controller.signal,checkpointMs:4000,
          range:{...(from?{from}:{}),...(until?{until}:{})},
          filters:{category,memberId,memberName,memberMe},
          progress:coverage=>{if(historySearch===job)onSearchProgress({...coverage,requestId:job.id});}});
        const step=await job.iterator.next();
        return step.value||{ok:false,error:'搜索已结束，请重新搜索。'};
      });
      if(!reply.ok||!reply.hasMore)stopHistorySearch(job);
      return reply;
    }finally{job.busy=false;}
  });
  handle('bridge:wx-group-members', (_event, input) => {
    if (!input?.connectionId || input.connectionId !== connectionId) return stale();
    if (typeof input.chatId !== 'string' || !input.chatId || input.chatId.length > 512) return { ok: false, error: '无效会话。' };
    return read(s => s.groupMembers(input.chatId));
  });
  handle('bridge:wx-search-cancel', (_event,id)=>{if(historySearch?.id===id)void stopHistorySearch();}, () => undefined);
  handle('bridge:wx-message-window',(_event,input)=>{
    if(!input?.connectionId||input.connectionId!==connectionId)return stale();
    if(typeof input.chatId!=='string'||!input.chatId||input.chatId.length>512||
      typeof input.id!=='string'||!/^[a-f0-9]{32}$/.test(input.id))return {ok:false,error:'消息引用无效。'};
    return read(s=>s.messageWindow(input.chatId,input.timestamp,input.id));
  });
  handle('bridge:wx-resolve-quote', (_event, input) => {
    if (!input?.connectionId || input.connectionId !== connectionId) return stale();
    if (typeof input.chatId !== 'string' || !input.chatId || input.chatId.length > 512
      || typeof input.serverId !== 'string' || !/^[1-9]\d{0,24}$/.test(input.serverId)) return { ok: false, error: '引用标识无效。' };
    const maxTimestamp = Number.isSafeInteger(input.maxTimestamp) && input.maxTimestamp > 0 && input.maxTimestamp < 2147483647 ? input.maxTimestamp : undefined;
    return read((s) => s.resolveQuote ? s.resolveQuote(input.chatId, input.serverId, maxTimestamp) : { ok: true, found: false });
  });
  handle('bridge:wx-date-window', (_event, input) => {
    if (!input?.connectionId || input.connectionId !== connectionId) return stale();
    if (typeof input.chatId !== 'string' || !input.chatId || input.chatId.length > 512
      || !Number.isSafeInteger(input.startTs) || !Number.isSafeInteger(input.endTs)) return { ok: false, error: '日期范围无效。' };
    return read((s) => s.dateWindow ? s.dateWindow(input.chatId, input.startTs, input.endTs) : { ok: false, error: '当前来源不支持按日期定位。' });
  });
  handle('bridge:wx-chat-media', (_event, input) => {
    if (!input?.connectionId || input.connectionId !== connectionId) return stale();
    if (typeof input.chatId !== 'string' || !input.chatId || input.chatId.length > 512) return { ok: false, error: '会话标识无效。' };
    const category = ['all', 'image', 'video', 'document', 'link'].includes(input.category) ? input.category : 'all';
    const limit = Number.isInteger(input.limit) ? Math.max(1, Math.min(200, input.limit)) : 80;
    const cursor = input.cursor && typeof input.cursor === 'object' ? input.cursor : null;
    return read((s) => s.chatMedia ? s.chatMedia(input.chatId, { category, limit, cursor }) : { ok: false, error: '当前来源不支持媒体清单。' });
  });
  const accountStatus = () => {
    const saved = credentials?.saved() || false;
    const directory = activeDirectory || null;
    return { ...status(), directory, account: directory ? path.basename(path.basename(directory)==='db_storage' ? path.dirname(directory) : directory) : null,
      autoConnect: saved && credentials.autoConnect?.() !== false };
  };
  handle('bridge:wx-account-status', accountStatus, () => accountStatus());
  handle('bridge:wx-account-autoconnect', (_event, enabled) => {
    try { credentials.setAutoConnect(enabled); return { ok:true,...accountStatus() }; }
    catch { return { ok:false,...accountStatus(),error:'未能更改启动选项，请先安全保存账号密钥。' }; }
  });
  handle('bridge:wx-account-health', () => read(async (s)=>{
    await probeWechatAccount(activeDirectory);
    const check = await s.conversations(1);
    return {ok:true, total:check.total, readable:check.ok === true};
  }));
  handle('bridge:wx-db-key', async (_event, input) => {
    if (busy || selecting || closing) return {ok:false,error:'请等当前操作完成。'};
    if (input?.action === 'save') {
      const proof = keyProof;
      keyProof = null;
      if (!proof || proof.token !== input.token || proof.connectionId !== connectionId || proof.until < Date.now()) return {ok:false,error:'请重新测试数据库密钥。'};
      // Persist only after the new source validates. A failed validation keeps the current connection.
      const result = await connect(() => proof, true, true);
      if (result.ok) { restoreState = 'idle'; restoreError = null; publish(); }
      return result.ok ? {...result,...status()} : result;
    }
    if (input?.action !== 'test') return {ok:false,error:'不支持的操作。'};
    keyProof = null;
    const directory = Number.isInteger(input.index) ? accounts[input.index]?.directory : activeDirectory;
    const key = typeof input.key === 'string' && input.key.length <= 66 ? input.key.trim().replace(/^0x/i,'') : '';
    if (!directory || !/^[a-f0-9]{64}$/i.test(key)) return {ok:false,error:!directory ? '请先选择微信账号目录。' : failure.invalid_key};
    if (!credentials?.available()) return {ok:false,error:failure.secure_storage_unavailable};
    busy = true;
    let test;
    try {
      try { await access(readerBin, readerAccessMode); } catch (error) { throw new Error(error.code === 'ENOENT' ? 'reader_missing' : 'reader_unavailable'); }
      test = await openSource({directory,key,resources,direct:true});
      if (closing) return {ok:false,error:'应用正在关闭。'};
      const token = randomUUID();
      const proof = {token,directory,key,connectionId,until:Date.now()+300000};
      keyProof = proof;
      setTimeout(()=>{ if (keyProof===proof) keyProof=null; },300000).unref();
      return {ok:true,token};
    } catch (error) { return {ok:false,...verificationFailure(error)}; }
    finally { try { await test?.stop(); } finally { busy=false; } }
  });
  const offsetOf = (x) => Number.isSafeInteger(x) && x >= 0 && x <= 100000 ? x : 0;
  const stale = () => ({ ok: false, code: 'source_changed', error: '微信来源已切换。' });
  handle('bridge:wx-chats', (_event, expected, refresh = false, light = false) => !expected || expected !== connectionId ? stale() : read((s) => s.conversations('all', 0, { includeAvatars: light !== true, refresh: refresh === true })));
  handle('bridge:wx-messages', (_event, id, offset, expected, requestedLimit, interactive) => {
    if (!expected || expected !== connectionId) return stale();
    if (typeof id !== 'string' || !id || id.length > 512) return { ok: false, error: '请选择一个有效的微信会话。' };
    const limit = Number.isSafeInteger(requestedLimit) ? Math.max(1, Math.min(100, requestedLimit)) : 100;
    const anchor = offset && typeof offset === 'object' ? offset : null;
    if (anchor && (!Number.isSafeInteger(anchor.before) || anchor.before < 1 || anchor.before > 2147483647 || !Number.isSafeInteger(anchor.skip) || anchor.skip < 1 || anchor.skip > 100000)) return { ok:false, error:'历史读取位置无效，请重新打开会话。' };
    return read((s) => s.messages(id, limit, offsetOf(offset), { includeAvatars: false, interactive: interactive === true, anchor }));
  });
  handle('bridge:wx-profile', (_event, expected) => !expected || expected !== connectionId ? stale()
    : read(async (s) => ({ ok: true, ...await s.profile() })));
  handle('bridge:wx-chat-avatars', (_event, ids, expected) => {
    if (!expected || expected !== connectionId) return stale();
    if(!Array.isArray(ids)||ids.length<1||ids.length>8||ids.some(id=>typeof id!=='string'||!id.length||id.length>512))return {ok:false,error:'会话头像请求无效。'};
    return read(async s=>({ok:true,avatars:await s.chatAvatars?.(ids)||{}}));
  });
  handle('bridge:wx-message-avatars', (_event, id, usernames, expected) => {
    if (!expected || expected !== connectionId) return stale();
    if (typeof id !== 'string' || !id || id.length > 512 || !Array.isArray(usernames) || usernames.length > 100) return { ok:false, error:'头像请求无效。' };
    return read(async (s) => {
      try { return { ok:true, avatars:await s.messageAvatars(id,usernames) }; }
      catch { return { ok:false, error:'群成员头像读取失败。' }; }
    });
  });
  handle('bridge:wx-image', (_event, input) => {
    if (!input?.connectionId || input.connectionId !== connectionId) return { ok: false, error: '微信来源已切换。' };
    if (typeof input.chatId !== 'string' || !/^[a-f0-9]{32}$/.test(input.id || '')) return { ok: false, error: '图片引用不可用。' };
    const timestamp = Number.isSafeInteger(input.timestamp) && input.timestamp > 0 && input.timestamp < 2147483647 ? input.timestamp : undefined;
    return read(async (s) => {
      const asset = await s.image(input.id, input.chatId, input.quality === 'original', timestamp);
      return input.connectionId === connectionId ? { ok:true, url:asset.url, quality:asset.quality } : stale();
    });
  });
  handle('bridge:wx-video', (_event, input) => {
    if (!videos || !input?.connectionId || input.connectionId !== connectionId || typeof input.chatId !== 'string' || typeof input.id !== 'string' || !/^[a-f0-9]{32}$/.test(input.id)) return { ok: false, error: '此视频引用已失效。' };
    return read(async (s) => {
      const asset = await s.video(input.id,input.chatId,{refresh:input.refresh===true,timestamp:input.timestamp});
      if (s !== source || input.connectionId !== connectionId) return { ok: false, error: '微信来源已切换。' };
      const media=entry=>({url:videos.grant(connectionId,entry),...(entry.poster&&{poster:videos.grant(connectionId,entry.poster)})});
      return {ok:true,...media(asset),alternates:(asset.alternates||[]).map(media)};
    });
  });
  ipcMain.handle('bridge:wx-document', (event, input) => {
    if (!shell || !event.senderFrame || event.sender!==window()?.webContents || event.senderFrame!==event.sender.mainFrame) return {ok:false,error:'此操作不可用。'};
    if (!input?.connectionId || input.connectionId!==connectionId) return stale();
    if (typeof input.chatId!=='string' || !input.chatId || input.chatId.length>512 ||
        typeof input.id!=='string' || !/^[a-f0-9]{32}$/.test(input.id) || !['open','reveal'].includes(input.action))
      return {ok:false,error:'文件引用无效。'};
    return read(async(s)=>{
      let file;
      try { file=await s.viewDocument(input.id,input.chatId,input.timestamp); }
      catch(error) { throw new Error(['EACCES','EPERM'].includes(error.code)?error.code:error.message); }
      if (s!==source || input.connectionId!==connectionId) return stale();
      if (input.action==='reveal') shell.showItemInFolder(file);
      else {
        if (!canOpenWechatDocument(file)) throw new Error('document_open_unsupported');
        if (await shell.openPath(file)) throw new Error('document_open_failed');
      }
      return {ok:true};
    });
  });
  ipcMain.handle('bridge:wx-open-link', async (event,input)=>{
    if(!shell||!event?.senderFrame||event.sender!==window()?.webContents||event.senderFrame!==event.sender.mainFrame)return {ok:false,error:'此操作不可用。'};
    if(!input?.connectionId||input.connectionId!==connectionId||!source?.ready())return stale();
    const url=safeWebUrl(input.url);
    if(!url)return {ok:false,error:'只支持打开 HTTP 或 HTTPS 链接。'};
    try{await shell.openExternal(url);return {ok:true};}
    catch{return {ok:false,error:'无法打开链接，请重试。'};}
  });
  ipcMain.handle('bridge:wx-voice', (event,input)=>{
    if(!event?.senderFrame||event.sender!==window()?.webContents||event.senderFrame!==event.sender.mainFrame)return {ok:false,error:'此操作不可用。'};
    if(!input?.connectionId||input.connectionId!==connectionId)return stale();
    if(typeof input.chatId!=='string'||!input.chatId||input.chatId.length>512||typeof input.id!=='string'||!(/^[a-f0-9]{32}$/.test(input.id))||!['play','transcribe'].includes(input.action)||
      (input.voiceRef !== undefined && (!isVoiceReference(input.voiceRef) || input.voiceRef.chatId !== input.chatId)))return {ok:false,error:'语音引用无效。'};
    return read(async(s)=>{
      return readVoiceAsset(s,input,input.action==='transcribe');
    });
  });
  handle('bridge:wx-sticker', async (_event, input) => {
    if (!stickers || !input?.connectionId || input.connectionId !== connectionId || typeof input.chatId !== 'string' || !/^[a-f0-9]{32}$/.test(input.id || '')) return { ok:false, error:'表情引用已失效，请重新打开会话。' };
    const timestamp = Number.isSafeInteger(input.timestamp) && input.timestamp > 0 && input.timestamp < 2147483647 ? input.timestamp : undefined;
    try {
      const record = await read(async (s) => ({
        root: s.mediaAccount?.(),
        sticker: s.ensureSticker ? await s.ensureSticker(input.id, input.chatId, timestamp) : s.sticker(input.id, input.chatId),
      }));
      if (!record.sticker) return record;
      if (input.connectionId !== connectionId) return stale();
      const url = await stickers.resolve(record.root, record.sticker);
      return input.connectionId === connectionId ? { ok:true, url } : stale();
    } catch (error) { return { ok:false, code:error.message === 'sticker_missing' ? 'sticker_missing' : 'sticker_http', error:error.message === 'sticker_missing' ? '表情未缓存在本机。可先在微信打开表情。' : '表情资源暂时无法下载，请稍后重试。' }; }
  });
  handle('bridge:wx-media-chats', (_event,expected)=>!expected || expected!==connectionId ? stale() : read((s)=>s.conversations('all')));
  handle('bridge:wx-media-status', async (_event, expected) => {
    if (expected !== connectionId) return stale();
    const current = source;
    try {
      const root = current?.mediaAccount?.() || null;
      const saved = root ? mediaCredentials?.read(root) : null;
      const cacheState = root ? await access(path.join(root, 'cache'), constants.R_OK | constants.X_OK)
        .then(() => 'readable', (error) => error.code === 'ENOENT' ? 'missing' : 'unreadable') : null;
      if (current !== source || expected !== connectionId) return stale();
      return { ok: true, connected: !!current, configured: !!current?.hasImageKeys(), verified: !!current?.imageVerified(),
        saved: !!saved, secureStorage: !!mediaCredentials?.available(), connectionId,
        account: root ? path.basename(root).replace(/_[a-zA-Z0-9]{4}$/, '') : null, accountRoot: root,
        verifiedAt: saved?.verifiedAt || null, mediaRoot: root ? path.join(root, 'msg', 'attach') : null, cacheState,
        hasAes: !!saved?.aes, xor: saved?.xor ?? '' };
    } catch (error) {
      if (current !== source || expected !== connectionId) return stale();
      console.error('[wechat] 图片解密状态读取失败:', error);
      return { ok: true, connected: !!current, configured: false, verified: false, saved: false,
        secureStorage: !!mediaCredentials?.available(), connectionId, account: null, accountRoot: null,
        verifiedAt: null, mediaRoot: null, cacheState: 'unreadable', hasAes: false, xor: '',
        statusError: '部分图片解密状态暂不可读取。' };
    }
  });
  handle('bridge:wx-media-reveal-aes', (_event, expected) => {
    if (!expected || expected !== connectionId || !source?.ready()) return stale();
    const saved = mediaCredentials?.read(source.mediaAccount());
    return typeof saved?.aes === 'string' && saved.aes ? { ok: true, aes: saved.aes } : { ok: false };
  });
  handle('bridge:wx-media-auto-cancel', (_event, expected) => {
    if (!expected || expected !== connectionId) return stale();
    if (mediaAutoJob?.connectionId === expected) mediaAutoJob.cancel();
    return { ok: true };
  });
  handle('bridge:wx-media-auto', async (_event, input) => {
    if (!source || !input?.connectionId || input.connectionId !== connectionId) return stale();
    const current = source;
    if (mediaAudit === current || mediaAutoJob) return { ok: false, error: '图片检测正在运行，请稍等。' };
    mediaAudit = current;
    const controller = new AbortController();
    const { signal } = controller;
    let helper;
    const operation = { connectionId, cancel() {
      if (signal.aborted) return;
      controller.abort();
      helper?.cancel();
    } };
    mediaAutoJob = operation;
    const interruption = () => {
      if (closing || source !== current || operation.connectionId !== connectionId) return stale();
      if (signal.aborted) return { ok: false, code: 'media_canceled', error: failure.media_canceled };
      return null;
    };
    const emitMediaStatus = (phase, message) => {
      if (!interruption()) {
        onMediaKeyStatus({ phase, message, connectionId: operation.connectionId });
      }
    };
    try {
      emitMediaStatus('scanning', '正在从本机缓存推导图片密钥…');
      const detectRes = await read((s) => s.auditImages('detect', validateMediaSample, undefined, signal));
      let interrupted = interruption();
      if (interrupted) return interrupted;
      if (detectRes?.ok === false && !detectRes.problem) return detectRes;

      let foundKeys = detectRes?.keys || null;
      let resourcesReport = detectRes?.resources || null;
      if (!foundKeys && platform === 'win32' && input.localOnly !== true) {
        if (detectRes?.problem === 'media_no_sample') {
          return { ok: false, code: 'media_no_sample', resources: resourcesReport, error: failure.media_no_sample };
        }
        emitMediaStatus('scanning', '本机缓存未命中，准备扫描微信内存中的图片密钥…');
        const tpl = await read((s) => typeof s.findImageScanTemplate === 'function'
          ? s.findImageScanTemplate(signal)
          : findImageScanTemplate(s.mediaAccount(), signal));
        interrupted = interruption();
        if (interrupted) return interrupted;
        if (tpl?.ok === false) return tpl;
        if (!tpl?.ciphertextHex) {
          return { ok: false, code: 'media_no_sample', resources: resourcesReport, error: failure.media_no_sample };
        }
        helper = winImageKey({
          resources,
          ciphertextHex: tpl.ciphertextHex,
          timeoutMs: 60000,
          onStatus: (message, raw) => emitMediaStatus(raw?.phase || 'scanning_image', message),
        });
        let scanned;
        try { scanned = await helper.promise; }
        finally { helper = null; }
        interrupted = interruption();
        if (interrupted) return interrupted;
        if (!scanned?.ok || !scanned.aes) {
          return {
            ok: false,
            code: scanned?.code || 'timeout',
            resources: resourcesReport,
            error: scanned?.error || '未能从微信内存获取图片密钥。',
          };
        }
        const resolvedXor = Number.isInteger(tpl.xorHint) ? tpl.xorHint : recoverXorForAes(tpl.samples, scanned.aes);
        if (!Number.isInteger(resolvedXor)) {
          return {
            ok: false,
            code: 'media_xor_missing',
            resources: resourcesReport,
            error: '已扫描到 AES 密钥，但未能从图片模板推导出 XOR 值，请先在微信中打开 2-3 张不同图片大图后再试。',
          };
        }
        foundKeys = { aes: scanned.aes, xor: String(resolvedXor) };
      }
      if (!foundKeys) {
        const problemCode = detectRes?.problem || 'media_unverified';
        return { ok: false, code: problemCode, resources: resourcesReport, error: failure[problemCode] || failure.media_unverified };
      }
      const verifyRes = await read((s) => s.auditImages('test', validateMediaSample, foundKeys, signal));
      interrupted = interruption();
      if (interrupted) return interrupted;
      if (verifyRes?.ok === false && !verifyRes.problem) return verifyRes;
      resourcesReport = verifyRes?.resources || resourcesReport;
      if (verifyRes?.problem || !verifyRes?.url) {
        const problemCode = verifyRes?.problem || 'media_unverified';
        return { ok: false, code: problemCode, resources: resourcesReport, error: failure[problemCode] || failure.media_unverified };
      }
      const previewUrl = verifyRes.url;

      if (input.save !== false) {
        current.setImageKeys(foundKeys.aes, foundKeys.xor, true);
        let saved = false;
        let warning;
        if (mediaCredentials?.available()) {
          try {
            mediaCredentials.save(current.mediaAccount(), { ...foundKeys, verified: true, verifiedAt: new Date().toISOString() });
            saved = true;
          } catch {
            warning = failure.secure_storage_unavailable;
          }
        } else {
          warning = failure.secure_storage_unavailable;
        }
        mediaProof = mediaDraft = null;
        logLine(`[wechat] 图片密钥已自动获取并验证${saved ? '（已加密保存）' : '（仅本次会话生效）'}`);
        return { ok: true, verified: true, saved, url: previewUrl, resources: resourcesReport, ...(warning ? { warning } : {}) };
      }

      mediaProof = null;
      stageDraft(foundKeys);
      return { ok: true, verified: true, saved: false, draft: true, url: previewUrl, resources: resourcesReport };
    } catch {
      return interruption() || { ok: false, code: 'media_unverified', error: failure.media_unverified };
    } finally {
      if (mediaAutoJob === operation) mediaAutoJob = null;
      if (mediaAudit === current) mediaAudit = null;
    }
  });
  handle('bridge:wx-media-audit', async (_event, input) => {
    if (!source || !input?.connectionId || input.connectionId !== connectionId) return { ok: false, error: '微信来源已切换。' };
    if (!['inspect','detect','test'].includes(input.action)) return { ok: false, error: '不支持的图片检测操作。' };
    const current = source;
    if (mediaAudit === current) return { ok: false, error: '图片检查正在运行，请稍等。' };
    mediaAudit = current;
    try {
      return await read(async (s) => {
        const result = await s.auditImages(input.action, validateMediaSample);
        if (source !== current || connectionId !== input.connectionId) return { ok: false, error: '微信来源已切换。' };
        const { resources, problem, url, keys } = result;
        if (problem) return { ok: false, resources, error: failure[problem] || '没有通过样本验证。' };
        if (!keys) return { ok: true, resources, ...(url ? { url, verified: true } : {}) };
        mediaProof = null;
        stageDraft(keys);
        return {ok:true,resources,draft:true};
      });
    } finally { if (mediaAudit === current) mediaAudit = null; }
  });
  function stageDraft(keys) {
    const draft = {keys,until:Date.now()+300000};
    mediaDraft = draft;
    setTimeout(()=>{ if (mediaDraft===draft) mediaDraft=null; },300000).unref();
  }
  handle('bridge:wx-image-keys', (_event, input) => {
    if (!input?.connectionId || input.connectionId !== connectionId) return stale();
    if (mediaAudit === source) return { ok:false,error:'请等待当前图片检测完成。' };
    if (input.clear !== true) return {ok:false,error:'请先测试会话图片，再确认保存。'};
    return read((s)=>{
      mediaDraft = mediaProof = null;
      mediaCredentials?.forget(s.mediaAccount()); s.clearImageKeys();
      return {ok:true};
    });
  });
  handle('bridge:wx-image-test', async (_event,input)=>{
    if (!input?.connectionId || input.connectionId!==connectionId) return stale();
    const current=source;
    if (mediaAudit===current) return {ok:false,error:'请等待当前图片检测完成。'};
    if (typeof input.chatId !== 'string' || !input.chatId || input.chatId.length>512) return {ok:false,error:'请选择会话。'};
    mediaAudit=current; mediaProof=null;
    try {
      return await read(async(s)=>{
        let candidate=input.useDetected === true ? (mediaDraft?.until >= Date.now() ? mediaDraft.keys : null)
          : input.aes || input.xor ? {aes:input.aes,xor:input.xor} : null;
        if (input.useDetected === true && !candidate) return {ok:false,error:'检测结果已失效，请重新检测。'};
        if (input.useDetected !== true && input.keepSavedAes === true && !input.aes) {
          const saved = mediaCredentials?.read(s.mediaAccount());
          if (!saved?.aes) throw new Error('image_key_required');
          candidate = { aes: saved.aes, xor: input.xor };
        }
        if (candidate) {
          if (typeof candidate.aes !== 'string' || candidate.aes.length > 32 || typeof candidate.xor === 'string' && candidate.xor.length > 8) throw new Error('image_key_format');
          const normalized = parseImageKeys(candidate.aes,candidate.xor);
          candidate={aes:normalized.aes.toString('ascii'),xor:normalized.xor == null ? '' : String(normalized.xor)};
          normalized.aes.fill(0);
        }
        const result=await s.testConversationImage(input.chatId,candidate,validateMediaSample);
        if (s!==source || input.connectionId!==connectionId) return stale();
        let token;
        if (candidate && result.encrypted) {
          token=randomUUID();
          const proof={token,keys:candidate,chatId:input.chatId,until:Date.now()+300000};
          mediaProof=proof;
          setTimeout(()=>{if(mediaProof===proof) mediaProof=null;},300000).unref();
        } else if (result.encrypted) {
          const root = s.mediaAccount(), saved = mediaCredentials?.read(root);
          if (saved) {
            try {
              mediaCredentials.save(root, { ...saved, verified: true, verifiedAt: new Date().toISOString() });
              s.setImageKeys(saved.aes, saved.xor, true);
            } catch { return { ok: true, ...result, verificationNotSaved: true }; }
          }
        }
        return {ok:true,...result,token};
      });
    } finally { if (mediaAudit===current) mediaAudit=null; }
  });
  handle('bridge:wx-image-save', (_event,input)=>{
    if (!input?.connectionId || input.connectionId!==connectionId) return stale();
    const proof=mediaProof;
    if (mediaAudit===source || !proof || proof.token!==input.token || proof.chatId!==input.chatId || proof.until<Date.now()) return {ok:false,error:'请重新测试所选会话的图片。'};
    return read((s)=>{
      mediaCredentials.save(s.mediaAccount(),{...proof.keys,verified:true,verifiedAt:new Date().toISOString()});
      s.setImageKeys(proof.keys.aes,proof.keys.xor,true);
      mediaProof=mediaDraft=null;
      return {ok:true};
    });
  });

  return {
    restore,
    status,
    stop: async () => { closing = true; autoKeyJob?.cancel(); await close(); },
    current: () => ({ service: source?.ready() ? source : null, readyAt: connectionId, account:unreadAccount, mode:'local' }),
  };
}
module.exports = { registerWechat, watchWechatChanges };
