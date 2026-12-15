'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const TOKEN_RE = /^\d{5,16}:[A-Za-z0-9_-]{20,100}$/;

function openTelegramStorage(file, safeStorage) {
  function read() {
    if (!file || !fs.existsSync(file)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      let token = '';
      if (raw?.encryptedToken && safeStorage?.isEncryptionAvailable?.()) {
        token = safeStorage.decryptString(Buffer.from(raw.encryptedToken, 'base64'));
      } else if (typeof raw?.plainToken === 'string') {
        token = raw.plainToken;
      }
      return {
        token,
        botUsername: String(raw?.botUsername || ''),
        botFirstName: String(raw?.botFirstName || ''),
        allowedChatId: String(raw?.allowedChatId || ''),
        push: raw?.push !== false,
        scopeMode: raw?.scopeMode === 'selected' ? 'selected' : 'all',
        scopes: Array.isArray(raw?.scopes) ? raw.scopes : [],
      };
    } catch {
      return null;
    }
  }
  function save(data) {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let encryptedToken = '';
    let plainToken = '';
    if (data?.token) {
      if (safeStorage?.isEncryptionAvailable?.() && safeStorage.getSelectedStorageBackend?.() !== 'basic_text') {
        encryptedToken = safeStorage.encryptString(data.token).toString('base64');
      } else {
        plainToken = data.token;
      }
    }
    const payload = {
      encryptedToken,
      ...(plainToken ? { plainToken } : {}),
      botUsername: data?.botUsername || '',
      botFirstName: data?.botFirstName || '',
      allowedChatId: data?.allowedChatId || '',
      push: data?.push !== false,
      scopeMode: data?.scopeMode === 'selected' ? 'selected' : 'all',
      scopes: Array.isArray(data?.scopes) ? data.scopes : [],
    };
    const tmp = `${file}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  }
  function forget() {
    try { if (file && fs.existsSync(file)) fs.unlinkSync(file); } catch { /* ignore */ }
  }
  return { read, save, forget };
}

function createTelegramBot({
  storage,
  answer,
  modelFor,
  fetchImpl = globalThis.fetch,
  pollTimeoutSec = 20,
} = {}) {
  let state = storage?.read?.() || null;
  let running = false;
  let abortCtrl = null;
  let offset = 0;
  let error = '';
  const events = [];

  const log = (level, message) => {
    events.unshift({ at: Date.now(), level, message: String(message || '').slice(0, 220) });
    if (events.length > 40) events.length = 40;
  };

  async function tgCall(token, method, body = null, signal) {
    if (typeof fetchImpl !== 'function') throw new Error('HTTP 请求不可用。');
    const url = `https://api.telegram.org/bot${token}/${method}`;
    const resp = await fetchImpl(url, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data?.ok) {
      throw new Error(data?.description || `Telegram API 错误 (HTTP ${resp.status})`);
    }
    return data.result;
  }

  function settingsForHub() {
    return {
      workbench: true,
      history: true,
      reply: true,
      allowRemoteModel: true,
      scopeMode: state?.scopeMode || 'all',
      scopes: state?.scopes || [],
      triggerSource: 'telegram',
    };
  }

  async function handleUpdate(upd, signal) {
    const msg = upd?.message;
    const text = String(msg?.text || '').trim();
    const chatId = msg?.chat?.id != null ? String(msg.chat.id) : '';
    if (!chatId || !text) return;

    if (text === '/id' || text === '/start') {
      await tgCall(state.token, 'sendMessage', {
        chat_id: chatId,
        text: `ChatsHub Telegram 助手\n当前 Chat ID: ${chatId}\n${state.allowedChatId === chatId ? '状态：已绑定授权 ✓' : '如需绑定此对话，请在 ChatsHub 接入中心填入此 Chat ID 或发送 /bind'}`,
      }, signal).catch(() => {});
      return;
    }

    if (!state.allowedChatId) {
      if (text === '/bind') {
        state.allowedChatId = chatId;
        storage?.save?.(state);
        log('info', `已通过 /bind 绑定 Telegram 对话 ${chatId}`);
        await tgCall(state.token, 'sendMessage', {
          chat_id: chatId,
          text: '已绑定当前对话为 ChatsHub 授权接收端！可直接发消息查询今日待办、日程或早晚报。',
        }, signal).catch(() => {});
      }
      return;
    }

    if (chatId !== state.allowedChatId) {
      log('warn', `拦截未授权 Chat ID: ${chatId}`);
      return;
    }

    log('info', `收到 Telegram 指令：${text.slice(0, 60)}`);
    let reply = '';
    try {
      const res = await answer(text, settingsForHub(), signal, () => {});
      reply = String(res?.text || res || '已收到。').trim();
    } catch (e) {
      reply = e?.message || '处理指令时出错。';
    }
    if (!reply) reply = '暂无匹配结果。';
    for (let i = 0; i < reply.length; i += 3600) {
      await tgCall(state.token, 'sendMessage', { chat_id: chatId, text: reply.slice(i, i + 3600) }, signal);
    }
  }

  async function pollLoop() {
    while (running && state?.token) {
      abortCtrl = new AbortController();
      try {
        const updates = await tgCall(
          state.token,
          'getUpdates',
          { offset, timeout: pollTimeoutSec, allowed_updates: ['message'] },
          abortCtrl.signal,
        );
        error = '';
        if (Array.isArray(updates)) {
          for (const upd of updates) {
            if (typeof upd?.update_id === 'number' && upd.update_id >= offset) offset = upd.update_id + 1;
            await handleUpdate(upd, abortCtrl.signal);
          }
        }
      } catch (e) {
        if (!running || abortCtrl.signal.aborted) break;
        error = e?.message || '轮询连接异常';
        log('warn', error);
        await new Promise((r) => setTimeout(r, 3500));
      }
    }
  }

  function startListening() {
    if (running || !state?.token) return;
    running = true;
    void pollLoop();
  }

  function stop() {
    running = false;
    try { abortCtrl?.abort(); } catch {}
    abortCtrl = null;
  }

  async function connect({ token, allowedChatId = '', push = true } = {}) {
    const cleanToken = String(token || state?.token || '').trim();
    if (!TOKEN_RE.test(cleanToken)) throw new Error('Telegram Bot Token 格式不正确（形如 123456:ABC...）。');
    const me = await tgCall(cleanToken, 'getMe');
    stop();
    state = {
      token: cleanToken,
      botUsername: me?.username || '',
      botFirstName: me?.first_name || 'ChatsHub Bot',
      allowedChatId: String(allowedChatId || state?.allowedChatId || '').trim(),
      push: push !== false,
      scopeMode: state?.scopeMode || 'all',
      scopes: state?.scopes || [],
    };
    error = '';
    storage?.save?.(state);
    log('info', `已连接 Telegram Bot @${state.botUsername || state.botFirstName}`);
    startListening();
    return status();
  }

  function configure({ allowedChatId, push, scopeMode, scopes } = {}) {
    if (!state?.token) return status();
    if (typeof allowedChatId === 'string') state.allowedChatId = allowedChatId.trim().slice(0, 64);
    if (typeof push === 'boolean') state.push = push;
    if (scopeMode === 'all' || scopeMode === 'selected') state.scopeMode = scopeMode;
    if (Array.isArray(scopes)) state.scopes = scopes;
    storage?.save?.(state);
    return status();
  }

  async function pushText(text) {
    if (!state?.token || !state.allowedChatId || !state.push) return { ok: false, skipped: true };
    const clean = String(text || '').trim().slice(0, 3600);
    if (!clean) return { ok: false, skipped: true };
    try {
      await tgCall(state.token, 'sendMessage', { chat_id: state.allowedChatId, text: clean });
      return { ok: true };
    } catch (e) {
      log('warn', `Telegram 推送失败：${e?.message || '未知错误'}`);
      return { ok: false, error: e?.message || '发送失败' };
    }
  }

  async function test() {
    if (!state?.token) return { ok: false, error: '请先连接 Telegram Bot。' };
    if (!state.allowedChatId) return { ok: false, error: '请先绑定目标 Chat ID（对机器人发 /bind 或填入 Chat ID）。' };
    return pushText('ChatsHub 测试通知 · Telegram 双向通道已连通。');
  }

  function disconnect() {
    stop();
    storage?.forget?.();
    state = null;
    error = '';
    log('info', '已断开 Telegram Bot 并清除本机凭据。');
    return status();
  }

  function status() {
    const model = modelFor?.(settingsForHub());
    return {
      ok: true,
      connected: !!state?.token,
      running,
      botUsername: state?.botUsername || '',
      botFirstName: state?.botFirstName || '',
      allowedChatId: state?.allowedChatId || '',
      push: state?.push !== false,
      error,
      modelReady: !!model?.primary,
      events: events.slice(0, 15),
    };
  }

  return { status, connect, listen: startListening, stop, configure, pushText, test, disconnect };
}

module.exports = {
  openTelegramStorage,
  createTelegramBot,
};
