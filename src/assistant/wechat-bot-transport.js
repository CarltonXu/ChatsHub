'use strict';

const { randomBytes, randomUUID, createDecipheriv } = require('node:crypto');
const BASE = 'https://ilinkai.weixin.qq.com';
const CDN_DOWNLOAD_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c/download';
const BOT_APP_ID = 'bot';
const CHANNEL_VERSION = '2.4.6';
const CLIENT_VERSION = String((2 << 16) | (4 << 8) | 6);

function botOrigin(value) {
  const url = new URL(value || BASE);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash || url.pathname !== '/'
    || !/^ilinkai(?:-[a-z0-9]+)?\.weixin\.qq\.com$/i.test(url.hostname)) throw new Error('bot_host_unsupported');
  return url.origin;
}

function validateCdnUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password
    || !/(?:^|\.)(?:weixin\.qq\.com|qpic\.cn)$/i.test(url.hostname)) {
    throw new Error('bot_host_unsupported');
  }
  return url.toString();
}

function parseAesKey(raw) {
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) return raw.length >= 16 ? raw.subarray(0, 16) : null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^[a-f0-9]{32}$/i.test(trimmed)) return Buffer.from(trimmed, 'hex');
  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length === 16) return decoded;
  if (/^[a-f0-9]{32}$/i.test(decoded.toString('utf8'))) return Buffer.from(decoded.toString('utf8'), 'hex');
  return decoded.length >= 16 ? decoded.subarray(0, 16) : null;
}

/**
 * Decrypt AES-128-ECB media bytes downloaded from WeChat iLink CDN.
 */
function decryptBotMedia(encryptedBytes, aesKeyRaw) {
  const bytes = Buffer.isBuffer(encryptedBytes) ? encryptedBytes : Buffer.from(encryptedBytes || []);
  const key = parseAesKey(aesKeyRaw);
  if (!key) return bytes;
  const decipher = createDecipheriv('aes-128-ecb', key, null);
  try {
    return Buffer.concat([decipher.update(bytes), decipher.final()]);
  } catch {
    const rawDecipher = createDecipheriv('aes-128-ecb', key, null);
    rawDecipher.setAutoPadding(false);
    return Buffer.concat([rawDecipher.update(bytes), rawDecipher.final()]);
  }
}

function createWechatBotTransport({ fetcher = fetch } = {}) {
  async function readBoundedBody(response, limit = 1024 * 1024) {
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw new Error('bot_response_limit');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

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
      const raw = await readBoundedBody(response);
      const result = JSON.parse(raw.toString('utf8').replace(/("message_id"\s*:\s*)(\d+)(?=\s*[,}])/g, '$1"$2"'));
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

  async function downloadMedia(media, signal) {
    const url = media?.url
      ? validateCdnUrl(media.url)
      : media?.encrypt_query_param
        ? validateCdnUrl(`${CDN_DOWNLOAD_BASE}?encrypted_query_param=${encodeURIComponent(String(media.encrypt_query_param))}`)
        : '';
    if (!url) throw new Error('voice_reference_missing');
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, 12_000);
    try {
      const response = await fetcher(url, { method: 'GET', redirect: 'error', signal: controller.signal });
      if (!response.ok) throw new Error('bot_http_failed');
      const raw = await readBoundedBody(response, 1024 * 1024);
      return decryptBotMedia(raw, media?.aes_key);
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
    downloadMedia,
    async getConfig(account, recipient, context, signal) {
      const result = await request(account, 'getconfig', {
        signal,
        timeout: 8_000,
        body: {
          ilink_user_id: recipient,
          ...(context ? { context_token: context } : {}),
        },
      });
      return typeof result.typing_ticket === 'string' ? result.typing_ticket : '';
    },
    async sendTyping(account, recipient, typingTicket, status = 1, signal) {
      if (!typingTicket) return false;
      await request(account, 'sendtyping', {
        signal,
        timeout: 8_000,
        body: {
          ilink_user_id: recipient,
          to_user_id: recipient,
          typing_ticket: typingTicket,
          status: status === 2 ? 2 : 1,
        },
      });
      return true;
    },
    async send(account, recipient, context, text, signal) {
      const result = await request(account, 'sendmessage', { signal, timeout: 12_000, body: { msg: {
        from_user_id: '', to_user_id: recipient, client_id: randomUUID(), message_type: 2, message_state: 2,
        context_token: context, item_list: [{ type: 1, text_item: { text } }],
      } } });
      if (result.ret !== 0 && result.ret !== '0' && !/^[1-9]\d*$/.test(result.message_id || '')) throw new Error('bot_ack_missing');
    },
  };
}

module.exports = { botOrigin, decryptBotMedia, createWechatBotTransport };
