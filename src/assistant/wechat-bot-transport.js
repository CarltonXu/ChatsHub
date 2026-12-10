'use strict';

const { randomBytes, randomUUID } = require('node:crypto');
const BASE = 'https://ilinkai.weixin.qq.com';
const BOT_APP_ID = 'bot';
const CHANNEL_VERSION = '2.4.6';
const CLIENT_VERSION = String((2 << 16) | (4 << 8) | 6);

function botOrigin(value) {
  const url = new URL(value || BASE);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash || url.pathname !== '/'
    || !/^ilinkai(?:-[a-z0-9]+)?\.weixin\.qq\.com$/i.test(url.hostname)) throw new Error('bot_host_unsupported');
  return url.origin;
}

function createWechatBotTransport({ fetcher = fetch } = {}) {
  async function request(account, endpoint, { body, signal, timeout = 40_000 } = {}) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeout);
    try {
      const response = await fetcher(`${botOrigin(account.origin)}/ilink/bot/${endpoint}`, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal: controller.signal,
        headers: {
          'iLink-App-Id': account.appId || BOT_APP_ID, 'iLink-App-ClientVersion': CLIENT_VERSION,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(account.token ? { Authorization: `Bearer ${account.token}`, AuthorizationType: 'ilink_bot_token',
            'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64') } : {}),
        },
        ...(body ? { body: JSON.stringify(account.token ? { ...body, base_info: { channel_version: CHANNEL_VERSION, bot_agent: 'ChatsHub/1.0.0' } } : body) } : {}),
      });
      if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? 'bot_auth_failed' : 'bot_http_failed');
      let size = 0;
      const chunks = [];
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new Error('bot_response_limit');
        chunks.push(Buffer.from(chunk));
      }
      const result = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/("message_id"\s*:\s*)(\d+)(?=\s*[,}])/g, '$1"$2"'));
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('bot_response_invalid');
      if ([result.ret, result.errcode].some((value) => Number(value || 0) !== 0)) {
        throw new Error([result.ret, result.errcode].some((value) => Number(value) === -14) ? 'bot_auth_failed' : 'bot_rejected');
      }
      return result;
    } catch (error) {
      if (controller.signal.aborted && !signal?.aborted) throw new Error('bot_timeout');
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
  return {
    start: (signal) => request({}, 'get_bot_qrcode?bot_type=3', { body: { local_token_list: [] }, signal, timeout: 20_000 }),
    login: (ticket, signal) => request({}, `get_qrcode_status?qrcode=${encodeURIComponent(ticket)}`, { signal }),
    poll: (account, cursor, signal) => request(account, 'getupdates', { body: { get_updates_buf: cursor }, signal, timeout: 55_000 }),
    async send(account, recipient, context, text, signal) {
      const result = await request(account, 'sendmessage', { signal, timeout: 12_000, body: { msg: {
        from_user_id: '', to_user_id: recipient, client_id: randomUUID(), message_type: 2, message_state: 2,
        context_token: context, item_list: [{ type: 1, text_item: { text } }],
      } } });
      if (result.ret !== 0 && result.ret !== '0' && !/^[1-9]\d*$/.test(result.message_id || '')) throw new Error('bot_ack_missing');
    },
  };
}

module.exports = { botOrigin, createWechatBotTransport };
