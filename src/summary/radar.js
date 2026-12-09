'use strict';

const TODO_PATTERN = /(?:请确认|请帮忙|麻烦你|帮忙看一下|尽快|截止|今天前|明天前|下周|本周|记得|别忘了|待确认|待处理|跟进一下|deadline|todo|action item|please confirm|follow up|[？?]$)/i;
const PROMO_SPAM_RE = /(?:双12|双十一|618|大会员|永久卡|年卡|体验课|试听课|优惠券|限时优惠|拼团|秒杀|转发集赞|抽奖|福利群|下单立减)/i;

const normalizeMentionName = (value) => String(value || '').normalize('NFKC').replace(/[\u200B-\u200F\u2060\uFEFF]/gu, '').trim().toLowerCase();

function textMentionsName(body, name) {
  if (!name) return false;
  const marker = `@${name}`;
  let position = body.indexOf(marker);
  while (position !== -1) {
    const before = body[position - 1] || '';
    const after = body[position + marker.length] || '';
    if (!/[a-z0-9_.-]/i.test(before) && (!after || /[\s@,，。:：;；、!?！？)）]/u.test(after))) return true;
    position = body.indexOf(marker, position + marker.length);
  }
  return false;
}

function didMentionMe(m, { selfName = '', selfNames = [], selfId = '' } = {}) {
  if (!m || m.fromMe) return false;
  const body = normalizeMentionName(m.body || m.text);
  const names = new Set([selfName, ...(Array.isArray(selfNames) ? selfNames : [])].map(normalizeMentionName).filter(Boolean));
  const mentionsMe = !!m.mentionedMe || (Array.isArray(m.mentions) && m.mentions.some((x) => {
    if (!x) return false;
    if (x.id === 'notify@all' || x.name === '所有人') return true;
    if (selfId && (x.id === selfId || String(x.id).split('@')[0] === String(selfId).split('@')[0])) return true;
    return names.has(normalizeMentionName(x.name));
  }));
  const textMentionsMe = [...names, '所有人', 'all'].some((name) => textMentionsName(body, name));
  return mentionsMe || textMentionsMe;
}

function classifyRadarMessage(m, self = {}) {
  if (!m || m.type === 'system') return null;
  if (m.type === 'revoked') {
    return { category: 'quotes', tag: '撤回动态', priority: 2, reason: '消息撤回提醒' };
  }
  if (m.type === 'document') {
    return {
      category: 'documents',
      tag: '文件附件',
      priority: 3,
      reason: `附件：${m.attachment?.name || m.filename || '未命名文件'}`,
    };
  }
  const body = String(m.body || '').trim();
  if (didMentionMe(m, self)) {
    return { category: 'mentions', tag: '@我', priority: 5, reason: '群聊或对话中直接提及你' };
  }
  if (!m.fromMe && !PROMO_SPAM_RE.test(body) && body.length >= 4 && body.length <= 400 && TODO_PATTERN.test(body)) {
    return { category: 'todos', tag: '待办/确认', priority: 4, reason: '疑似请求、待确认或含时间节点' };
  }
  if (!m.fromMe && m.quote?.text) {
    return { category: 'quotes', tag: '回复动态', priority: 1, reason: `回复了「${String(m.quote.sender || '消息').slice(0, 20)}」` };
  }
  return null;
}

async function scanRadar({ getWechat, getWhatsapp, days = 3, since = 0, category = 'all', maxChats = 18, isBlacklisted = null } = {}) {
  const safeDays = Number.isInteger(days) ? Math.max(1, Math.min(30, days)) : 3;
  const fallbackSince = Math.floor(Date.now() / 1000) - safeDays * 86400;
  const sinceTs = Number.isSafeInteger(since) && since > 0 ? Math.max(since, fallbackSince) : fallbackSince;
  const items = [];
  const counts = { mentions: 0, todos: 0, documents: 0, quotes: 0 };
  let skippedBlacklist = 0;

  const collect = (provider, connection, chat, msgs, selfMeta = {}) => {
    for (const m of msgs || []) {
      if (!m || (m.timestamp && m.timestamp < sinceTs)) continue;
      const hit = classifyRadarMessage(m, selfMeta);
      if (!hit) continue;
      counts[hit.category] = (counts[hit.category] || 0) + 1;
      if (category !== 'all' && hit.category !== category) continue;
      items.push({
        id: m.id,
        provider,
        connection,
        chatId: chat.id,
        chatName: chat.name || chat.id,
        isGroup: !!chat.isGroup,
        timestamp: m.timestamp || 0,
        senderName: m.fromMe ? '我' : (m.senderName || '成员'),
        fromMe: !!m.fromMe,
        body: m.body || m.attachment?.name || m.filename || hit.reason,
        type: m.type,
        category: hit.category,
        tag: hit.tag,
        reason: hit.reason,
        priority: hit.priority,
      });
    }
  };

  const wx = getWechat?.();
  if (wx?.service?.ready?.()) {
    try {
      const profile = await wx.service.profile?.().catch(() => null);
      const chatsRes = await wx.service.conversations('all', 0, { includeAvatars: false, refresh: true }).catch(() => null);
      const activeChats = (chatsRes?.chats || [])
        .filter((c) => !c.lastMessageTime || c.lastMessageTime >= sinceTs)
        .filter((c) => {
          if (isBlacklisted?.('wechat', c.id)) {
            skippedBlacklist++;
            return false;
          }
          return true;
        })
        .slice(0, maxChats);
      for (const chat of activeChats) {
        const res = await wx.service.messages(chat.id, 35, 0, { includeAvatars: false }).catch(() => null);
        if (res?.ok) collect('wechat', wx.readyAt, chat, res.messages, { selfNames: [res.chat?.selfName, chat.selfName, profile?.name] });
      }
    } catch { /* partial failure in one provider shouldn't block radar */ }
  }

  const wa = getWhatsapp?.();
  if (wa?.service) {
    try {
      const chatsRes = await wa.service.readChats('all', undefined, { preferCache: true, recentOnly: true }).catch(() => null);
      const activeChats = (chatsRes?.chats || [])
        .filter((c) => !c.lastMessageTime || c.lastMessageTime >= sinceTs)
        .filter((c) => {
          if (isBlacklisted?.('whatsapp', c.id)) {
            skippedBlacklist++;
            return false;
          }
          return true;
        })
        .slice(0, maxChats);
      for (const chat of activeChats) {
        const res = await wa.service.readMessages(chat.id, 35, { recentOnly: true }).catch(() => null);
        if (res?.ok) collect('whatsapp', wa.readyAt, chat, res.messages, { selfName: wa.pushname || '', selfId: wa.account || '' });
      }
    } catch { /* partial failure in one provider shouldn't block radar */ }
  }

  items.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0) || b.priority - a.priority);
  return {
    ok: true,
    days: safeDays,
    since: sinceTs,
    generatedAt: Date.now(),
    counts,
    skippedBlacklist,
    items: items.slice(0, 150),
  };
}

module.exports = { didMentionMe, classifyRadarMessage, scanRadar };
