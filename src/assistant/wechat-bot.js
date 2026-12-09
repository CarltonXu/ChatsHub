'use strict';

const fs = require('node:fs');
const { randomInt, randomUUID } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { botOrigin } = require('./wechat-bot-transport');

const TODO_KINDS = new Set(['reminder_todo', 'open_loop']);
const clean = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const safeId = (value) => typeof value === 'string' && /^[\w@.:-]{1,256}$/.test(value);
const errorText = (error) => ({
  bot_auth_failed: '机器人授权不可用，请重新连接。', bot_host_unsupported: '平台返回了不支持的连接地址。',
  bot_qr_expired: '二维码已过期，请重新连接。', bot_login_unsupported: '平台要求额外验证，此版本无法继续。',
  bot_rejected: '微信平台拒绝发送，请检查会话是否仍有效。', bot_timeout: '请求超时，发送结果无法确认。',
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

function createWechatBot({ transport, storage, qrEncode, candidates, authorize, answer, modelFor, now = Date.now, pushDelay = 2500 }) {
  let state, phase = 'disconnected', error = '', qr = '', pairing, login, loop, grants = new AbortController(), memory;
  let replies = [], notices = [], timer, sending = false, lastDelivery, lastQuestion = -Infinity;
  try { state = storage.load(); } catch (failure) { error = errorText(failure); }

  function save(next) { storage.save(next); state = next; }
  function persist(patch) { save({ ...state, ...patch }); }
  function invalidate() {
    grants.abort(); grants = new AbortController();
    memory = undefined; lastQuestion = -Infinity; replies = []; notices = []; clearTimeout(timer); timer = undefined;
  }
  function stop() {
    login?.abort(); login = undefined;
    loop?.abort(); loop = undefined;
    pairing = undefined; qr = ''; invalidate(); phase = 'disconnected';
  }
  function status() {
    if (pairing?.expires <= now()) pairing = undefined;
    const settings = state?.settings || {};
    return { ok: true, phase, error, qr, connected: !!state?.account, bound: !!state?.recipient,
      settings, modelReady: !!modelFor?.(settings)?.primary, pairing: pairing ? { code: pairing.code, pending: !!pairing.candidate } : null,
      lastDelivery };
  }
  async function connect(appId) {
    if (!/^[\w.-]{1,80}$/.test(appId || '')) return { ok: false, error: '请输入平台为此应用分配的 iLink App ID。' };
    stop(); error = ''; phase = 'connecting';
    const controller = new AbortController(); login = controller;
    const { signal } = controller;
    void (async () => {
      const initial = await transport.start(appId, signal);
      if (!initial.qrcode || typeof initial.qrcode_img_content !== 'string' || initial.qrcode_img_content.length > 2048) throw new Error('bot_login_unsupported');
      const image = await qrEncode(initial.qrcode_img_content);
      signal.throwIfAborted(); qr = image; phase = 'scan';
      const expires = now() + 180_000;
      while (!signal.aborted && now() < expires) {
        let next;
        try { next = await transport.login(appId, initial.qrcode, signal); }
        catch (failure) { if (failure.message !== 'bot_timeout') throw failure; continue; }
        signal.throwIfAborted();
        if (next.status === 'confirmed') {
          if (!safeId(next.ilink_bot_id) || typeof next.bot_token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(next.bot_token)) throw new Error('bot_login_unsupported');
          save({ account: { appId, id: next.ilink_bot_id, token: next.bot_token, origin: botOrigin(next.baseurl) }, cursor: '', seen: [], settings: {} });
          login = undefined; qr = ''; lastDelivery = undefined; listen(); return;
        }
        if (next.status === 'expired') break;
        if (!['wait', 'scaned'].includes(next.status)) throw new Error('bot_login_unsupported');
        phase = next.status === 'scaned' ? 'confirm' : 'scan';
        await pause(500, undefined, { signal });
      }
      throw new Error('bot_qr_expired');
    })().catch((failure) => {
      if (login !== controller) return;
      login = undefined; error = errorText(failure); phase = 'error'; qr = '';
    });
    return status();
  }

  function listen() {
    if (!state?.account || loop) return status();
    const controller = new AbortController(); loop = controller; phase = 'connecting'; error = '';
    const { signal } = controller;
    const account = state.account;
    void (async () => {
      let delay = 1000;
      while (!signal.aborted) {
        try {
          const batch = await transport.poll(account, state.cursor, signal);
          signal.throwIfAborted();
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
          if (failure.message === 'bot_auth_failed') { phase = 'error'; error = errorText(failure); invalidate(); return; }
          if (failure.message !== 'bot_timeout') { phase = 'reconnecting'; error = errorText(failure); }
          await pause(delay, undefined, { signal }); delay = Math.min(delay * 2, 30_000);
        }
      }
    })().catch(() => {}).finally(() => { if (loop === controller) loop = undefined; });
    return status();
  }

  function startPairing() {
    if (phase !== 'online') return { ok: false, error: '请先连接机器人。' };
    pairing = { code: String(randomInt(10000000, 100000000)), issued: now(), expires: now() + 120_000 };
    return status();
  }
  function receive(message) {
    const text = clean((Array.isArray(message.item_list) ? message.item_list : [])
      .filter((item) => item?.type === 1).map((item) => clean(item.text_item?.text, 1000)).join('\n'), 1000);
    const context = clean(message.context_token, 4096);
    const sender = message.from_user_id;
    if (!text || !context) return;
    if (pairing && pairing.expires > now() && !pairing.candidate && text === `绑定 ${pairing.code}`
      && Number(message.create_time_ms) >= pairing.issued - 5000) {
      pairing.candidate = { id: sender, context }; return;
    }
    if (sender !== state.recipient?.id) return;
    if (context !== state.recipient.context) persist({ recipient: { id: sender, context } });
    if ((!state.settings.workbench && !state.settings.history) || now() - lastQuestion < 2500 || replies.length >= 8) return;
    lastQuestion = now(); replies.push({ text, enqueued: now(), signal: grants.signal }); void drain();
  }
  function confirmPairing() {
    if (!pairing?.candidate || pairing.expires <= now()) return { ok: false, error: '请先用自己的微信发送当前绑定码。' };
    persist({ recipient: pairing.candidate, settings: {} }); pairing = undefined; invalidate(); return status();
  }
  async function configure(input) {
    if (!state?.recipient) return { ok: false, error: '请先绑定接收人。' };
    const before = state;
    const requested = Array.isArray(input?.scopes) ? [...new Set(input.scopes)].slice(0, 30) : [];
    const allowed = requested.length ? await candidates() : [];
    if (state !== before && (state?.recipient?.id !== before.recipient.id || state.settings !== before.settings)) return { ok: false, error: '配置已改变，请重试。' };
    if (state?.account !== before.account) return { ok: false, error: '机器人已切换，请重试。' };
    const available = new Map((before.settings.scopes || []).map((item) => [item.key, item]));
    for (const item of allowed) available.set(item.key, item);
    const scopes = requested.map((key) => available.get(key)).filter(Boolean).map(({ key, name, provider }) => ({ key, name, provider }));
    if (scopes.length !== requested.length || (input?.history === true && !scopes.length)) return { ok: false, error: '请选择仍可用的授权会话。' };
    persist({ settings: { push: input?.push === true, workbench: input?.workbench === true, history: input?.history === true,
      allowCloud: input?.allowCloud === true, scopes } });
    invalidate(); return status();
  }

  async function deliver(text, signal) {
    const { account, recipient } = state || {};
    if (signal.aborted || phase !== 'online' || !recipient?.context) return false;
    try {
      await transport.send(account, recipient.id, recipient.context, clean(text, 1700), signal);
      if (!signal.aborted) lastDelivery = { status: 'accepted', at: now() };
      return !signal.aborted;
    } catch (failure) {
      if (!signal.aborted) lastDelivery = { status: ['bot_rejected', 'bot_auth_failed'].includes(failure.message) ? 'failed' : 'unknown', error: errorText(failure), at: now() };
      return false;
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
          if (request.signal.aborted || now() - request.enqueued > 120_000 || phase !== 'online') continue;
          let result;
          try { result = await answer(request.text, settings, memory, signal); }
          catch { result = { text: '暂时无法完成查询，请稍后重试。' }; }
          if (!signal.aborted && result?.text && (!result.current || result.current())) {
            if (await deliver(result.text, signal)) memory = result.memory;
          }
        } else {
          const batch = notices.splice(0, 8).filter(({ proposal, at }) => now() - at < 60_000 && authorize(proposal, state.settings));
          if (batch.length) await deliver(`ChatsHub · 新待办 ${batch.length} 项\n${batch.map(({ proposal }) => {
            const due = Date.parse(proposal.payload?.dueIso || '');
            return `• ${clean(proposal.title, 130)}${Number.isFinite(due) ? `（截止 ${new Date(due).toLocaleString('zh-CN')}）` : ''}`;
          }).join('\n')}`, signal);
        }
      }
    } finally { sending = false; }
  }
  function onInserted(items) {
    if (!state?.settings.push || phase !== 'online' || !state.recipient?.context) return;
    const notified = new Set(state.notified || []);
    const fresh = items.filter((item) => safeId(item.id) && !notified.has(item.id) && item.status === 'pending'
      && TODO_KINDS.has(item.kind) && item.confidence >= 0.85 && authorize(item, state.settings)).slice(0, Math.max(0, 40 - notices.length));
    if (!fresh.length) return;
    for (const item of fresh) notified.add(item.id);
    persist({ notified: [...notified].slice(-1000) });
    notices.push(...fresh.map((proposal) => ({ proposal, at: now() })));
    if (!timer) {
      lastDelivery = { status: 'queued', at: now() };
      timer = setTimeout(() => { timer = undefined; void drain(); }, pushDelay);
      timer.unref?.();
    }
  }
  return { status, connect, listen, stop, startPairing, confirmPairing, configure, candidates, onInserted,
    cancelLogin() { if (login) stop(); return status(); },
    async test() { return await deliver('ChatsHub 测试通知 · 这条消息不包含聊天数据。', grants.signal) ? status() : { ok: false, error: lastDelivery?.error || '请先让机器人在线并绑定接收人。' }; },
    disconnect() { stop(); storage.forget(); state = undefined; error = ''; lastDelivery = undefined; return status(); },
  };
}

module.exports = { createWechatBot, openBotStorage, TODO_KINDS };
