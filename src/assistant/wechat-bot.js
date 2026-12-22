'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { botOrigin } = require('./wechat-bot-transport');

const TODO_KINDS = new Set(['reminder_todo', 'open_loop']);
const PERMISSIONS = ['push', 'chat', 'workbench', 'workbenchWrite', 'history', 'allowCloud'];
const SCOPE_MODES = new Set(['all', 'selected']);
const DEFAULT_SETTINGS = {
  push: true,
  chat: true,
  workbench: true,
  workbenchWrite: true,
  history: true,
  allowCloud: true,
  scopeMode: 'all',
  scopes: [],
};
function botFailure(error) {
  if (/超时|timed?\s*out|timeout/i.test(error?.message || '')) return '模型请求超时';
  if (error?.status === 429) return '模型服务限流或额度不足';
  if ([401, 403].includes(error?.status)) return '模型认证或权限失败';
  if (/无法连接|network|fetch failed/i.test(error?.message || '')) return '无法连接模型服务';
  return '处理失败';
}
const isCapabilityQuestion = (value) => /^(?:帮助|help|菜单|使用说明|(?:请问\s*)?你(?:都)?(?:能|可以|会)(?:做|帮我做|查)(?:些)?(?:什么|哪些事|哪些事情)|有什么功能)[\s?!。！]*$/i.test(value.normalize('NFKC').trim());
const clean = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const safeId = (value) => typeof value === 'string' && /^[\w@.:-]{1,256}$/.test(value);
const errorText = (error) => ({
  bot_auth_failed: '机器人授权不可用，请重新连接。', bot_host_unsupported: '平台返回了不支持的连接地址。',
  bot_qr_expired: '二维码已过期，请重新连接。', bot_login_unsupported: '平台要求额外验证，此版本无法继续。',
  bot_rejected: '微信平台拒绝发送，请检查会话是否仍有效。', bot_timeout: '请求超时，发送结果无法确认。',
  bot_ack_missing: '微信未返回明确的发送回执，无法确认投递。请在手机上核对，或发送测试通知。',
  bot_storage: '系统安全存储不可用，无法保存机器人凭据。',
})[error?.message] || '微信机器人请求失败，请检查网络或平台接入配置。';

function openBotStorage(file, storage) {
  const available = () => storage.isEncryptionAvailable() && storage.getSelectedStorageBackend?.() !== 'basic_text';
  return {
    load() {
      if (!fs.existsSync(file)) return null;
      if (!available()) throw new Error('bot_storage');
      return JSON.parse(storage.decryptString(fs.readFileSync(file)));
    },
    save(state) {
      if (!available()) throw new Error('bot_storage');
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, storage.encryptString(JSON.stringify(state)), { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, file);
      } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
    },
    forget() { if (fs.existsSync(file)) fs.unlinkSync(file); },
  };
}

function chunkReplyText(text, limit = 1650) {
  const source = String(text || '').trim();
  if (!source) return [];
  if (source.length <= limit) return [source];
  const chunks = [];
  let remaining = source;
  while (remaining.length > limit) {
    let split = remaining.lastIndexOf('\n\n', limit);
    if (split < Math.floor(limit * 0.45)) split = remaining.lastIndexOf('\n', limit);
    if (split < Math.floor(limit * 0.45)) split = limit;
    chunks.push(remaining.slice(0, split).trim());
    remaining = remaining.slice(split).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks.filter(Boolean);
}

function createWechatBot({ transport, storage, qrEncode, candidates, authorize, answer, modelFor, transcribeVoice, historyStore, progressDelay = 0, now = Date.now, pushDelay = 2500 }) {
  let state, phase = 'disconnected', error = '', qr = '', login, loop, grants = new AbortController(), memory;
  let replies = [], notices = [], timer, sending = false, lastDelivery, lastQuestion = -Infinity;
  let transcript = [], transcriptRevision = 0, dialogue = [], dialogueUntil = 0, dialogueHydrated = false, lastExplanation, typingCache = null;
  let events = [], requests = [], flows = [], connectionFlow, logRevision = 0;
  try {
    state = storage.load();
    if (state?.recipient && state.settings && !Object.keys(state.settings).length) {
      state = { ...state, settings: { ...DEFAULT_SETTINGS } };
    }
  } catch (failure) { error = errorText(failure); log('connection', 'error', error); }

  function log(source, level, message, flow = source === 'connection' ? connectionFlow : null) {
    if (events.length === 100) events.shift();
    events.push({ at: now(), source, level, message, ...(flow ? { flowId: flow.id } : {}) });
    if (flow) step(flow, source, level === 'error' ? 'error' : level === 'warn' ? 'unknown' : 'ok', message);
    logRevision++;
  }
  function startFlow(source, title) {
    const flow = { id: randomUUID(), at: now(), source, title, status: 'running', steps: [] };
    flows = [...flows.slice(-29), flow]; logRevision++; return flow;
  }
  function finishFlow(flow, status) {
    if (!flow) return;
    flow.status = status; flow.duration = Math.max(0, now() - flow.at); logRevision++;
  }

  function save(next) { storage.save(next); state = next; }
  function persist(patch) { save({ ...state, ...patch }); }
  function clearTranscript() { transcript = []; requests = []; transcriptRevision++; logRevision++; }
  function step(trace, stage, status, message, duration, facts = []) {
    if (trace.steps.length >= 24) trace.steps.shift();
    trace.steps.push({ stage, status, message, at: now(), ...(Number.isFinite(duration) ? { duration: Math.max(0, duration) } : {}),
      ...(facts.length ? { facts: facts.slice(0, 20).map(([label, value]) => [clean(label, 60), clean(value, 200)]) } : {}) });
    logRevision++;
  }
  function recordMessage(direction, kind, text, delivery) {
    transcript = [...transcript.slice(-49), { direction, kind, text: clean(text, 1700), at: now(), ...(delivery ? { delivery } : {}) }];
    transcriptRevision++;
  }
  function invalidate() {
    for (const trace of requests) if (['queued', 'running'].includes(trace.status)) {
      trace.status = 'blocked'; step(trace, 'access', 'blocked', '连接或权限已变化，停止处理。');
    }
    for (const flow of flows) if (flow.source === 'push' && ['queued', 'running'].includes(flow.status)) {
      step(flow, 'access', 'blocked', '连接或权限已变化，停止推送。'); finishFlow(flow, 'blocked');
    }
    grants.abort(); grants = new AbortController();
    memory = undefined; dialogue = []; dialogueUntil = 0; dialogueHydrated = false; lastExplanation = undefined; lastQuestion = -Infinity; typingCache = null; replies = []; notices = []; clearTimeout(timer); timer = undefined;
  }

  function startTypingIndicator(replyContext, signal) {
    if (typeof transport?.getConfig !== 'function' || typeof transport?.sendTyping !== 'function') {
      return () => {};
    }
    const { account, recipient } = state || {};
    if (!account?.id || !recipient?.id || phase !== 'online') return () => {};

    let stopped = false;
    let sentStart = false;
    let activeTicket = '';
    let keepaliveTimer;
    const typingController = new AbortController();
    const onOuterAbort = () => typingController.abort();
    if (signal?.aborted) return () => {};
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    const resolveTicket = async () => {
      if (typingCache && typingCache.accountId === account.id && typingCache.recipientId === recipient.id
        && typingCache.expiresAt > now() && typingCache.ticket) {
        return typingCache.ticket;
      }
      const ticket = await transport.getConfig(account, recipient.id, replyContext ?? recipient.context, typingController.signal);
      if (ticket && !stopped) {
        typingCache = { accountId: account.id, recipientId: recipient.id, ticket, expiresAt: now() + 12 * 3600_000 };
      }
      return ticket || '';
    };

    const sendTick = async (status) => {
      if (!activeTicket) return;
      try {
        await transport.sendTyping(account, recipient.id, activeTicket, status, status === 2 ? undefined : typingController.signal);
        if (status === 1) {
          sentStart = true;
          if (stopped && phase === 'online') {
            void transport.sendTyping(account, recipient.id, activeTicket, 2).catch(() => {});
          }
        }
      } catch {
        if (status === 1) typingCache = null;
      }
    };

    const startedAt = now();
    void (async () => {
      try {
        activeTicket = await resolveTicket();
        if (stopped || signal?.aborted || phase !== 'online' || !activeTicket) return;
        await sendTick(1);
        if (stopped || signal?.aborted || phase !== 'online') return;
        keepaliveTimer = setInterval(() => {
          if (stopped || signal?.aborted || phase !== 'online' || now() - startedAt > 120_000) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = undefined;
            return;
          }
          void sendTick(1);
        }, 4500);
        keepaliveTimer.unref?.();
      } catch { /* Typing indicator is best-effort and must never break replies. */ }
    })();

    return () => {
      if (stopped) return;
      stopped = true;
      clearInterval(keepaliveTimer);
      keepaliveTimer = undefined;
      typingController.abort();
      signal?.removeEventListener('abort', onOuterAbort);
      if (sentStart && activeTicket && phase === 'online') {
        void sendTick(2);
      }
    };
  }
  function stop() {
    login?.abort(); login = undefined;
    loop?.abort(); loop = undefined;
    qr = ''; invalidate(); phase = 'disconnected';
    if (connectionFlow?.status === 'running') {
      step(connectionFlow, 'connection', 'blocked', '连接流程已停止。'); finishFlow(connectionFlow, 'blocked');
    }
  }
  function status() {
    const settings = state?.settings || {};
    const resolvedModels = modelFor?.(settings) || {};
    const modelReady = !!resolvedModels.primary;
    const modelStatus = resolvedModels.reason || (modelReady ? 'ready' : 'unconfigured');
    const modelName = clean(resolvedModels.configuredName || resolvedModels.primary?.name || resolvedModels.primary?.model || '', 80);
    return { ok: true, phase, error, qr, loginPending: !!login, connected: !!state?.account, bound: !!state?.recipient,
      ownerId: state?.recipient?.id || null,
      settings, modelReady, modelStatus, modelName, recipientReady: !!state?.recipient?.context,
      lastDelivery, transcriptRevision, logRevision };
  }
  async function connect() {
    if (login) return status();
    stop(); error = ''; phase = 'connecting';
    connectionFlow = startFlow('connection', '微信扫码连接');
    log('connection', 'info', '开始扫码连接。');
    const controller = new AbortController(); login = controller;
    const { signal } = controller;
    void (async () => {
      const initial = await transport.start(signal);
      if (!initial.qrcode || typeof initial.qrcode_img_content !== 'string' || initial.qrcode_img_content.length > 2048) throw new Error('bot_login_unsupported');
      const image = await qrEncode(initial.qrcode_img_content);
      signal.throwIfAborted(); qr = image; phase = 'scan';
      log('connection', 'info', '二维码已准备好，等待扫码。');
      const expires = now() + 180_000;
      while (!signal.aborted && now() < expires) {
        let next;
        try { next = await transport.login(initial.qrcode, signal); }
        catch (failure) { if (failure.message !== 'bot_timeout') throw failure; continue; }
        signal.throwIfAborted();
        if (next.status === 'confirmed') {
          if (!safeId(next.ilink_bot_id) || typeof next.bot_token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(next.bot_token)) throw new Error('bot_login_unsupported');
          const owner = safeId(next.ilink_user_id) ? next.ilink_user_id : null;
          const sameOwner = owner && state?.account?.id === next.ilink_bot_id && state.recipient?.id === owner;
          const initialSettings = owner
            ? (sameOwner ? (Object.keys(state.settings || {}).length ? state.settings : { ...DEFAULT_SETTINGS }) : { ...DEFAULT_SETTINGS })
            : {};
          save({ account: { id: next.ilink_bot_id, token: next.bot_token, origin: botOrigin(next.baseurl) },
            recipient: owner ? { id: owner, context: '' } : undefined, cursor: sameOwner ? state.cursor : '',
            seen: sameOwner ? state.seen : [], settings: initialSettings, notified: sameOwner ? state.notified : [] });
          log('connection', 'info', '扫码确认成功，开始连接消息通道。');
          log('access', owner ? 'info' : 'warn', owner ? '已使用平台返回的扫码账号，无需再绑定。' : '平台未返回可验证的扫码账号，已关闭问答和推送。');
          login = undefined; qr = ''; lastDelivery = undefined; clearTranscript(); listen(); return;
        }
        if (next.status === 'expired') break;
        if (!['wait', 'scaned'].includes(next.status)) throw new Error('bot_login_unsupported');
        if (next.status === 'scaned' && phase !== 'confirm') log('connection', 'info', '已扫码，等待手机确认。');
        phase = next.status === 'scaned' ? 'confirm' : 'scan';
        await pause(500, undefined, { signal });
      }
      throw new Error('bot_qr_expired');
    })().catch((failure) => {
      if (login !== controller) return;
      login = undefined; error = errorText(failure); phase = 'error'; qr = '';
      log('connection', 'error', error);
      finishFlow(connectionFlow, 'error');
    });
    return status();
  }

  function listen() {
    if (!state?.account || loop) return status();
    if (connectionFlow?.status !== 'running') connectionFlow = startFlow('connection', '恢复微信连接');
    const controller = new AbortController(); loop = controller; phase = 'connecting'; error = '';
    const { signal } = controller;
    const account = state.account;
    void (async () => {
      let delay = 1000;
      while (!signal.aborted) {
        try {
          const batch = await transport.poll(account, state.cursor, signal);
          signal.throwIfAborted();
          if (phase !== 'online') { log('connection', 'info', '微信机器人消息通道已在线。'); finishFlow(connectionFlow, 'ok'); }
          phase = 'online'; error = ''; delay = 1000;
          const seen = new Set(state.seen || []), received = [];
          for (const message of (Array.isArray(batch.msgs) ? batch.msgs : []).slice(0, 250)) {
            const id = String(message?.message_id || message?.client_id || '');
            if (!safeId(id) || seen.has(id) || message.message_type !== 1 || message.group_id
              || !safeId(message.from_user_id) || (message.to_user_id && message.to_user_id !== account.id)) continue;
            seen.add(id); received.push(message);
          }
          const cursor = typeof batch.get_updates_buf === 'string' && batch.get_updates_buf.length <= 32768 ? batch.get_updates_buf || state.cursor : state.cursor;
          if (received.length || cursor !== state.cursor) persist({ cursor, seen: [...seen].slice(-500) });
          for (const message of received) receive(message);
          await pause(300, undefined, { signal });
        } catch (failure) {
          if (signal.aborted) return;
          if (failure.message === 'bot_auth_failed') {
            if (connectionFlow?.status !== 'running') connectionFlow = startFlow('connection', '微信连接失效');
            phase = 'error'; error = errorText(failure); log('connection', 'error', error); finishFlow(connectionFlow, 'error'); invalidate(); return;
          }
          if (failure.message !== 'bot_timeout') {
            if (phase !== 'reconnecting') {
              if (connectionFlow?.status !== 'running') connectionFlow = startFlow('connection', '微信消息通道重连');
              log('connection', 'warn', '消息通道暂时中断，正在重试。');
            }
            phase = 'reconnecting'; error = errorText(failure);
          }
          await pause(delay, undefined, { signal }); delay = Math.min(delay * 2, 30_000);
        }
      }
    })().catch(() => {}).finally(() => { if (loop === controller) loop = undefined; });
    return status();
  }

  function enqueueInbound(text, context, { kind = 'question', viaVoice = false } = {}) {
    recordMessage('in', kind, text);
    log('message', 'info', viaVoice ? '已识别微信语音指令，等待处理。' : '已接收绑定接收人的消息，等待处理。');
    const trace = { id: randomUUID(), at: now(), question: clean(text, 600), status: 'queued', steps: [] };
    requests = [...requests.slice(-29), trace];
    step(trace, 'inbound', 'ok', viaVoice ? '已验证发送者并识别语音，进入队列。' : '已验证发送者，消息进入队列。');
    replies.push({ text, context, trace, viaVoice, enqueued: now(), signal: grants.signal });
    void drain();
  }

  function enqueueFallbackNotice(label, hintText, context) {
    recordMessage('in', 'question', label);
    const trace = { id: randomUUID(), at: now(), question: label, status: 'queued', steps: [] };
    requests = [...requests.slice(-29), trace];
    step(trace, 'inbound', 'ok', '已接收非文字消息，准备返回操作指引。');
    replies.push({ directReply: hintText, context, trace, enqueued: now(), signal: grants.signal });
    void drain();
  }

  async function processVoiceMedia(voiceItem, context, signal) {
    try {
      if (!voiceItem?.media || !transport?.downloadMedia || !transcribeVoice) {
        enqueueFallbackNotice('[语音消息]', '收到你的语音消息。当前端暂未配置语音转文字能力，请先使用微信自带「转文字」或直接发送文字指令。', context);
        return;
      }
      const bytes = await transport.downloadMedia(voiceItem.media, signal);
      signal.throwIfAborted();
      const transcriptText = clean(await transcribeVoice(bytes, voiceItem), 1000);
      signal.throwIfAborted();
      if (!transcriptText) {
        enqueueFallbackNotice('[语音消息]', '收到你的语音消息，但未能识别出清晰文字，请再试一次或改为文字发送。', context);
        return;
      }
      enqueueInbound(transcriptText, context, { kind: 'voice', viaVoice: true });
    } catch (err) {
      if (signal.aborted) return;
      log('message', 'warn', `语音消息识别失败：${clean(err?.message || '', 80) || '转写异常'}`);
      enqueueFallbackNotice('[语音消息]', '收到你的语音消息，本机转写未成功；可先用微信转文字后发送，或直接打字告诉我。', context);
    }
  }

  function receive(message) {
    const items = Array.isArray(message.item_list) ? message.item_list : [];
    const text = clean(items.filter((item) => item?.type === 1).map((item) => clean(item.text_item?.text, 1000)).join('\n'), 1000);
    const voiceItems = items.filter((item) => item?.type === 3 && item?.voice_item);
    const voiceText = clean(voiceItems.map((item) => clean(item.voice_item?.text, 1000)).join('\n'), 1000);
    const context = message.context_token;
    const sender = message.from_user_id;
    if (typeof context !== 'string' || !context || context.length > 4096) return;
    if (/^绑定\s+\d{8}$/.test(text)) return;
    if (!state.recipient?.id || sender !== state.recipient.id) return;
    if (!text && !voiceText && !items.length) return;
    if (context !== state.recipient.context) {
      const first = !state.recipient.context;
      persist({ recipient: { ...state.recipient, context } });
      if (first) log('access', 'info', '已收到扫码账号消息，通知投递已就绪。');
    }
    if (now() - lastQuestion < 2500 || replies.length >= 8) return;
    lastQuestion = now();
    if (text) {
      enqueueInbound(text, context, { kind: 'question', viaVoice: false });
      return;
    }
    if (voiceText) {
      enqueueInbound(voiceText, context, { kind: 'voice', viaVoice: true });
      return;
    }
    if (voiceItems.length) {
      void processVoiceMedia(voiceItems[0].voice_item, context, grants.signal);
      return;
    }
    enqueueFallbackNotice('[非文字消息]', '已收到图片/文件等非文字消息。目前支持通过文字或语音指令管理待办、日程、订阅与搜索聊天记录。', context);
  }
  async function configure(input) {
    if (!state?.recipient || login) return { ok: false, error: '请先完成扫码并确认接收账号。' };
    const before = state;
    if (!input || typeof input !== 'object' || PERMISSIONS.some((key) => Object.hasOwn(input, key) && typeof input[key] !== 'boolean')
      || (Object.hasOwn(input, 'scopeMode') && !SCOPE_MODES.has(input.scopeMode))
      || (Object.hasOwn(input, 'scopes') && (!Array.isArray(input.scopes) || input.scopes.some((key) => typeof key !== 'string')))) {
      return { ok: false, error: '权限配置无效，原有授权未修改。' };
    }
    const existing = before.settings.scopes || [];
    const available = new Map(existing.map((item) => [item.key, item]));
    const requested = Object.hasOwn(input, 'scopes') ? [...new Set(input.scopes)] : [...available.keys()];
    const scopeMode = Object.hasOwn(input, 'scopeMode')
      ? input.scopeMode
      : (Object.hasOwn(input, 'scopes') ? 'selected' : (before.settings.scopeMode || (existing.length ? 'selected' : 'all')));
    if (requested.length > 500) return { ok: false, error: '最多授权 500 个会话，请减少选择后再保存。' };
    const settings = Object.fromEntries(PERMISSIONS.map((key) => [key, Object.hasOwn(input, key) ? input[key] : before.settings[key] === true]));
    if (scopeMode !== 'all' && settings.history && !requested.length) return { ok: false, error: '请选择仍可用的授权会话。' };
    const sameScopeMode = scopeMode === (before.settings.scopeMode || 'selected');
    const sameScopes = sameScopeMode && requested.length === available.size && requested.every((key) => available.has(key));
    if (sameScopes && PERMISSIONS.every((key) => settings[key] === (before.settings[key] === true))) return status();
    const allowed = requested.some((key) => !available.has(key)) ? await candidates() : [];
    if (state !== before && (state?.recipient?.id !== before.recipient.id || state.settings !== before.settings)) return { ok: false, error: '配置已改变，请重试。' };
    if (state?.account !== before.account || login) return { ok: false, error: '机器人连接正在切换，请重试。' };
    for (const item of allowed) available.set(item.key, item);
    const scopes = requested.map((key) => available.get(key)).filter(Boolean).map(({ key, id, name, provider, kind }) => ({ key, id, name, provider, kind }));
    if (scopes.length !== requested.length) return { ok: false, error: '请选择仍可用的授权会话。' };
    persist({ settings: { ...settings, scopeMode, scopes } });
    invalidate(); log('access', 'info', '机器人权限已保存。'); return status();
  }

  async function deliver(text, signal, kind, replyContext) {
    const { account, recipient } = state || {};
    if (signal.aborted || phase !== 'online' || !recipient?.context) return { status: 'blocked', error: '机器人离线或会话上下文不可用，未调用微信。' };
    const label = kind === 'test' ? '测试通知' : kind === 'notification' ? '待办通知' : '机器人回复';
    const source = kind === 'notification' ? 'push' : 'message';
    try {
      await transport.send(account, recipient.id, replyContext ?? recipient.context, clean(text, 1700), signal);
      if (!signal.aborted) {
        lastDelivery = { status: 'accepted', at: now() };
        recordMessage('out', kind, text, lastDelivery.status);
        log(source, 'info', `${label}已被微信平台接受。`);
      }
      return { status: signal.aborted ? 'blocked' : 'accepted' };
    } catch (failure) {
      const delivery = { status: ['bot_rejected', 'bot_auth_failed'].includes(failure.message) ? 'failed' : 'unknown', error: errorText(failure), at: now() };
      if (!signal.aborted) {
        lastDelivery = delivery;
        recordMessage('out', kind, '', lastDelivery.status);
        log(source, 'warn', `${label}：${lastDelivery.error}`);
      }
      return delivery;
    }
  }
  async function drain() {
    if (sending) return;
    sending = true;
    try {
      while (replies.length || (notices.length && !timer)) {
        const signal = grants.signal;
        if (replies.length) {
          const request = replies.shift(), settings = state.settings;
          const { trace } = request;
          if (request.signal.aborted || now() - request.enqueued > 300_000 || phase !== 'online') {
            trace.status = 'blocked'; step(trace, 'inbound', 'blocked', '请求过期或机器人已离线。'); continue;
          }
          if (!dialogueHydrated && historyStore?.load) {
            dialogueHydrated = true;
            try {
              const savedTurns = await historyStore.load(12);
              if (Array.isArray(savedTurns) && savedTurns.length) {
                dialogue = savedTurns;
                dialogueUntil = now() + 24 * 3600_000;
              }
            } catch { /* Keep in-memory dialogue if persistent load fails. */ }
          }
          let result;
          const recent = dialogueUntil > now() ? dialogue : [];
          const started = now();
          let progressTimer;
          let progressSent = false;
          const stopTyping = !request.directReply ? startTypingIndicator(request.context, signal) : () => {};
          if (progressDelay > 0 && !request.directReply) {
            progressTimer = setTimeout(() => {
              if (!signal.aborted && phase === 'online' && !progressSent) {
                progressSent = true;
                void deliver('收到，正在为你跨会话查询并分析工作台数据，稍后发出完整结果…', signal, 'reply', request.context);
              }
            }, progressDelay);
            progressTimer.unref?.();
          }
          trace.status = 'running'; step(trace, 'inbound', 'ok', '请求出队，开始处理。', undefined, [['队列等待', `${Math.max(0, started - request.enqueued)} ms`]]);
          try {
            if (request.directReply) {
              step(trace, 'access', 'ok', '返回非文字消息处理说明。');
              result = { text: request.directReply };
            } else if (!settings.chat && !settings.workbench && !settings.history && !isCapabilityQuestion(request.text)) {
              step(trace, 'access', 'blocked', '尚未开启机器人对话或查询权限，已返回配置指引。');
              result = {
                text: '已收到你的消息。目前桌面端尚未开启机器人回复与查询权限。\n请在 ChatsHub「接入中心 → 微信机器人」开启所需权限并保存；你也可以发送「帮助」查看支持的能力。',
                blocked: true,
              };
            } else if (lastExplanation?.until > now() && /^(?:那)?(?:为什么|为啥|怎么)(?:没(?:有)?(?:成功|查到|结果|回复)|不成功|失败了?)[？?。！!\s]*$/.test(request.text.trim())) {
              result = { text: lastExplanation.text, explanation: lastExplanation.text, memory };
            } else {
              const previous = memory;
              if (memory?.kind === 'todoConfirmation') memory = undefined;
              result = await answer(request.text, settings, previous, signal, recent, (message, detail = {}) => {
                if (!signal.aborted) {
                  log('message', detail.status === 'error' ? 'warn' : 'info', message);
                  step(trace, detail.stage || 'result', detail.status || 'ok', message, detail.duration, detail.facts);
                }
              }, { viaVoice: !!request.viaVoice });
            }
          }
          catch (error) {
            if (signal.aborted) continue;
            const reason = botFailure(error);
            log('message', 'warn', `${reason}，将返回失败提示。`);
            step(trace, 'result', 'error', reason, now() - started);
            if (trace.steps.some((entry) => entry.stage === 'route' && entry.status === 'error')
              && !trace.steps.some((entry) => ['workbench', 'lookup'].includes(entry.stage))) {
              step(trace, 'lookup', 'blocked', '意图识别未完成，没有读取工作台或聊天历史。', undefined, [['数据读取', '未执行']]);
            }
            result = { text: `${reason}。请稍后重试，或在桌面运行监控查看步骤。`, explanation: `上一条请求未完成：${reason}。`, failed: true };
          } finally {
            clearTimeout(progressTimer);
            stopTyping();
          }
          if (!signal.aborted && result?.text && (!result.current || result.current())) {
            const outcome = result.failed ? 'error' : result.blocked ? 'blocked' : result.empty ? 'empty' : 'ok';
            step(trace, 'result', outcome, result.failed ? '生成失败提示，未完成原请求。' : '回复已准备。', now() - started);
            trace.reply = clean(result.text, 1500);
            if (result.resetContext) {
              dialogue = [];
              dialogueUntil = 0;
              memory = undefined;
              await Promise.resolve(historyStore?.clear?.()).catch(() => {});
            }
            const deliveryStarted = now();
            step(trace, 'delivery', 'running', '提交给微信平台。');
            const chunks = chunkReplyText(result.text, 1650);
            let delivery = { status: 'accepted' };
            for (const part of chunks) {
              delivery = await deliver(part, signal, 'reply', request.context);
              if (signal.aborted || delivery.status !== 'accepted') break;
            }
            if (signal.aborted) continue;
            const delivered = delivery.status === 'accepted';
            trace.status = delivered ? outcome : delivery.status === 'failed' ? 'error' : delivery.status;
            trace.duration = Math.max(0, now() - trace.at);
            step(trace, 'delivery', delivered ? 'ok' : trace.status, delivered ? '微信平台已接受，不代表手机已送达。' : delivery.error, now() - deliveryStarted);
            if (delivered) {
              lastExplanation = result.explanation ? { text: result.explanation, until: now() + 300_000 } : undefined;
              if (result.resetContext) {
                memory = undefined;
              } else if (result.conversational || result.trackContext) {
                const userTurn = { role: 'user', text: clean(request.text, 800) };
                const botTurn = { role: 'assistant', text: clean(result.text, 1400), ...(result.contextMeta ? { meta: result.contextMeta } : {}) };
                dialogue = [...recent, userTurn, botTurn].slice(-12);
                dialogueUntil = now() + 24 * 3600_000;
                memory = result.memory;
                await Promise.resolve(historyStore?.append?.(userTurn, botTurn)).catch(() => {});
              } else {
                memory = result.memory;
              }
            }
          } else if (!signal.aborted) {
            trace.status = 'blocked'; step(trace, 'delivery', 'blocked', '没有可投递结果，或查询来源已变化。');
          }
        } else {
          const pending = notices.splice(0, 8);
          const batch = pending.filter((entry) => phase === 'online' && now() - entry.at < 60_000
            && (entry.kind === 'subscription' ? entry.authorized !== false : authorize(entry.proposal, state.settings)));
          const activeFlows = new Set(pending.map(({ flow }) => flow));
          for (const flow of activeFlows) {
            const approved = batch.filter((item) => item.flow === flow).length;
            const queued = pending.filter((item) => item.flow === flow).length;
            flow.status = 'running';
            step(flow, 'access', approved ? 'ok' : 'blocked', '投递前复核。', undefined, [['复核', `${queued} 项`], ['通过', `${approved} 项`], ['跳过', `${queued - approved} 项`]]);
          }
          if (batch.length !== pending.length) log('push', 'warn', `投递前跳过 ${pending.length - batch.length} 项：已离线、过期或授权已变更。`);
          if (batch.length) log('push', 'info', `将 ${batch.length} 项提醒合并为一条通知。`);
          const todoEntries = batch.filter((entry) => entry.kind !== 'subscription');
          const subEntries = batch.filter((entry) => entry.kind === 'subscription');
          const lines = [];
          if (todoEntries.length) {
            lines.push(`ChatsHub · 新待办 ${todoEntries.length} 项`);
            for (const { proposal } of todoEntries) {
              const due = Date.parse(proposal.payload?.dueIso || '');
              lines.push(`• ${clean(proposal.title, 130)}${Number.isFinite(due) ? `（截止 ${new Date(due).toLocaleString('zh-CN')}）` : ''}`);
            }
          }
          if (subEntries.length) {
            if (lines.length) lines.push('');
            lines.push(`ChatsHub · 订阅命中 ${subEntries.length} 条`);
            for (const { hit } of subEntries) {
              const label = hit.kind === 'chat' ? `关注会话「${hit.chatName || hit.chatId}」` : `关键词「${hit.keyword}」`;
              lines.push(`• [${hit.chatName || '会话'} · ${hit.sender || '成员'}]（${label}）${clean(hit.text, 140)}`);
            }
          }
          const started = now();
          const delivery = batch.length ? await deliver(lines.join('\n'), signal, 'notification') : { status: 'blocked', error: '未调用微信。' };
          const delivered = delivery.status === 'accepted';
          if (!signal.aborted) for (const flow of activeFlows) {
            const count = batch.filter((item) => item.flow === flow).length;
            const outcome = !count ? 'blocked' : delivered ? 'ok' : delivery.status === 'failed' ? 'error' : delivery.status;
            step(flow, 'delivery', outcome, !count ? '未调用微信。' : delivered ? '微信平台已接受合并通知。' : delivery.error,
              count ? now() - started : undefined, [['本流程条目', String(count)]]);
            if (!notices.some((item) => item.flow === flow)) {
              const results = new Set(flow.steps.filter((entry) => entry.stage === 'delivery').map((entry) => entry.status));
              finishFlow(flow, results.size > 1 ? 'partial' : outcome);
            }
          }
        }
      }
    } finally { sending = false; }
  }
  function onInserted(items, { diagnostic = false, backfill = false, bootstrap = false } = {}) {
    if (!state?.settings.push) return;
    const flow = startFlow('push', '新待办推送');
    step(flow, 'inbound', 'ok', `工作台新增 ${items.length} 项。`);
    if (diagnostic || backfill || bootstrap || phase !== 'online' || !state.recipient?.context) {
      const reason = diagnostic ? '手动诊断' : backfill ? '补扫' : bootstrap ? '首次扫描' : phase !== 'online' ? '机器人未在线' : '扫码账号尚未发来消息';
      log('push', 'info', `新增 ${items.length} 项，未推送：${reason}。`, flow); finishFlow(flow, 'blocked'); return;
    }
    const notified = new Set(state.notified || []);
    const fresh = [], skipped = new Map();
    for (const item of items) {
      const reason = !safeId(item.id) || notified.has(item.id) ? '重复或无效' : item.status !== 'pending' || !TODO_KINDS.has(item.kind) ? '不是待确认待办'
        : !(item.confidence >= 0.85) ? '低于置信度门槛' : !authorize(item, state.settings) ? '来源未授权或已断开'
          : fresh.length + notices.length >= 40 ? '队列已满' : '';
      if (reason) skipped.set(reason, (skipped.get(reason) || 0) + 1);
      else { fresh.push(item); notified.add(item.id); }
    }
    const detail = [...skipped].map(([reason, count]) => `${reason} ${count} 项`).join('；');
    if (detail) log('push', 'info', `新增 ${items.length} 项，跳过：${detail}。`, flow);
    step(flow, 'access', fresh.length ? 'ok' : 'blocked', `筛选后 ${fresh.length} 项可入队。`, undefined,
      [['置信度门槛', '0.85'], ...[...skipped].map(([reason, count]) => [reason, `${count} 项`])]);
    if (!fresh.length) { finishFlow(flow, 'blocked'); return; }
    try { persist({ notified: [...notified].slice(-1000) }); }
    catch {
      step(flow, 'result', 'error', '无法保存待办去重状态，未加入推送队列。'); finishFlow(flow, 'error'); return;
    }
    notices.push(...fresh.map((proposal) => ({ kind: 'todo', proposal, at: now(), flow })));
    flow.status = 'queued'; log('push', 'info', `${fresh.length} 项新待办已排队。`, flow);
    if (!timer) {
      lastDelivery = { status: 'queued', at: now() };
      timer = setTimeout(() => { timer = undefined; void drain(); }, pushDelay);
      timer.unref?.();
    }
  }
  function onSubscriptionHits(hits = []) {
    if (!state?.settings.push || !Array.isArray(hits) || !hits.length) return;
    if (phase !== 'online' || !state.recipient?.context) return;
    const notified = new Set(state.notified || []);
    const fresh = [];
    for (const hit of hits) {
      const subDedupId = `sub_${hit.subscriptionId}_${hit.messageId}`;
      if (notified.has(subDedupId)) continue;
      const scopeEvidence = { evidence: [{ provider: hit.provider, connection: hit.connection, chatId: hit.chatId }] };
      if (!authorize(scopeEvidence, state.settings)) continue;
      if (fresh.length + notices.length >= 40) break;
      notified.add(subDedupId);
      fresh.push(hit);
    }
    if (!fresh.length) return;
    try { persist({ notified: [...notified].slice(-1000) }); }
    catch { return; }
    const flow = startFlow('push', '平台订阅提醒');
    step(flow, 'access', 'ok', `${fresh.length} 条订阅命中消息进入投递队列。`);
    notices.push(...fresh.map((hit) => ({ kind: 'subscription', hit, authorized: true, at: now(), flow })));
    flow.status = 'queued'; log('push', 'info', `${fresh.length} 条订阅提醒已排队。`, flow);
    if (!timer) {
      lastDelivery = { status: 'queued', at: now() };
      timer = setTimeout(() => { timer = undefined; void drain(); }, pushDelay);
      timer.unref?.();
    }
  }
  return { status, connect, listen, stop, configure, candidates, onInserted, onSubscriptionHits,
    conversation: () => ({ ok: true, revision: transcriptRevision, messages: transcript }),
    logs: () => ({ ok: true, revision: logRevision, entries: events.slice(), requests: requests.slice(), flows: flows.slice() }),
    cancelLogin() { if (login) { stop(); log('connection', 'info', '扫码已取消。'); finishFlow(connectionFlow, 'blocked'); } return status(); },
    async test() {
      if (phase !== 'online') return { ok: false, error: '请先让机器人在线。' };
      if (!state?.recipient?.context) return { ok: false, error: '请先用扫码账号给机器人发一条普通消息。' };
      const delivery = await deliver('ChatsHub 测试通知 · 这条消息不包含聊天数据。', grants.signal, 'test');
      return delivery.status === 'accepted' ? status() : { ok: false, error: delivery.error || '此次通知未能确认投递。' };
    },
    async pushBriefing({ slot = 'daily', text = '' } = {}) {
      if (phase !== 'online' || !state?.recipient?.context) {
        return { ok: false, skipped: true, reason: phase !== 'online' ? '机器人未在线' : '扫码账号尚未建立对话' };
      }
      const cleanText = String(text || '').trim().slice(0, 2600);
      if (!cleanText) return { ok: false, skipped: true, reason: '简报正文为空' };
      const label = slot === 'morning' ? '早报推送' : slot === 'evening' ? '晚报推送' : '每日简报推送';
      const flow = startFlow('push', label);
      step(flow, 'access', 'ok', '已确认微信机器人在线与接收账号。');
      const delivery = await deliver(cleanText, grants.signal, 'briefing');
      const outcome = delivery.status === 'accepted' ? 'ok' : delivery.status === 'failed' ? 'error' : delivery.status;
      step(flow, 'delivery', outcome, outcome === 'ok' ? '已推送至微信对话。' : (delivery.error || '未能确认投递'));
      finishFlow(flow, outcome);
      return delivery.status === 'accepted' ? { ok: true } : { ok: false, error: delivery.error || '推送失败' };
    },
    disconnect() { stop(); storage.forget(); state = undefined; error = ''; lastDelivery = undefined; clearTranscript(); log('connection', 'info', '机器人已断开，本机授权已清除。', null); return status(); },
  };
}

module.exports = { createWechatBot, openBotStorage, TODO_KINDS, isCapabilityQuestion, botFailure };
