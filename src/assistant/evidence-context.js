'use strict';

const clampInt = (value, min, max, fallback) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
};

function normalizeTimestamp(ts) {
  return Number.isSafeInteger(ts) && ts > 0 && ts < 253402300800 ? ts : null;
}

function summarizeMessageShape(msg, targetId) {
  if (!msg) return null;
  const type = typeof msg.type === 'string' ? msg.type : 'chat';
  const body = typeof msg.body === 'string' ? msg.body : '';
  const attachmentName = msg.attachment?.name || msg.filename || '';
  const quoteText = msg.quote?.text || msg.quote?.body || '';
  const quoteSender = msg.quote?.senderName || msg.quote?.sender || '';
  return {
    id: String(msg.id || ''),
    senderId: typeof msg.senderId === 'string' ? msg.senderId : (typeof msg.author === 'string' ? msg.author : ''),
    senderName: msg.fromMe ? '我' : String(msg.senderName || msg.sender || msg.senderNumber || '成员').slice(0, 80),
    senderNumber: typeof msg.senderNumber === 'string' ? msg.senderNumber : '',
    avatarUrl: typeof msg.avatarUrl === 'string' ? msg.avatarUrl : '',
    fromMe: !!msg.fromMe,
    timestamp: normalizeTimestamp(msg.timestamp),
    type,
    body,
    hasMedia: !!msg.hasMedia || ['image', 'video', 'audio', 'document', 'sticker'].includes(type),
    attachmentName: typeof attachmentName === 'string' ? attachmentName.slice(0, 160) : '',
    quoteText: typeof quoteText === 'string' ? quoteText.slice(0, 200) : '',
    quoteSender: typeof quoteSender === 'string' ? quoteSender.slice(0, 80) : '',
    isTarget: !!targetId && msg.id === targetId,
  };
}

function matchesTargetId(candidateId, targetId) {
  if (!candidateId || !targetId) return false;
  if (candidateId === targetId) return true;
  if (typeof targetId === 'string' && targetId.startsWith('stanza:')) {
    const stanza = targetId.slice(7);
    if (!stanza) return false;
    return candidateId === stanza || String(candidateId).split('_')[2] === stanza || String(candidateId).endsWith(`_${stanza}`);
  }
  return false;
}

function sliceContextWindow(messages, targetId, targetTimestamp, { before = 8, after = 8 } = {}) {
  const safeBefore = clampInt(before, 1, 40, 8);
  const safeAfter = clampInt(after, 1, 40, 8);
  const seen = new Map();
  for (const [idx, m] of (Array.isArray(messages) ? messages : []).entries()) {
    if (!m) continue;
    const key = m.id ? String(m.id) : `idx-${idx}`;
    if (!seen.has(key)) seen.set(key, { ...m, _order: idx });
  }
  const ordered = [...seen.values()].sort((a, b) => {
    const ta = normalizeTimestamp(a.timestamp) ?? 0;
    const tb = normalizeTimestamp(b.timestamp) ?? 0;
    return ta !== tb ? ta - tb : a._order - b._order;
  });
  if (!ordered.length) {
    return {
      messages: [],
      targetId: targetId || '',
      hasMoreBefore: false,
      hasMoreAfter: false,
      totalWindowCount: 0,
    };
  }

  let targetIdx = ordered.findIndex((m) => matchesTargetId(m.id, targetId));
  let matchedByTimestampOnly = false;
  if (targetIdx < 0 && Number.isSafeInteger(targetTimestamp) && targetTimestamp > 0) {
    let bestIdx = -1;
    let bestDiff = Infinity;
    for (let i = 0; i < ordered.length; i++) {
      const ts = normalizeTimestamp(ordered[i].timestamp);
      if (!ts) continue;
      const diff = Math.abs(ts - targetTimestamp);
      if (diff <= 2 && diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      targetIdx = bestIdx;
      matchedByTimestampOnly = true;
    }
  }

  const effectiveTargetIdx = targetIdx >= 0 ? targetIdx : Math.floor(ordered.length / 2);
  const resolvedTargetId = targetIdx >= 0 && !matchedByTimestampOnly
    ? String(ordered[targetIdx].id || targetId || '')
    : (matchedByTimestampOnly ? String(ordered[targetIdx].id || '') : String(targetId || ''));

  const start = Math.max(0, effectiveTargetIdx - safeBefore);
  const end = Math.min(ordered.length, effectiveTargetIdx + safeAfter + 1);
  const slice = ordered.slice(start, end).map((m) => summarizeMessageShape(m, resolvedTargetId)).filter(Boolean);

  return {
    messages: slice,
    targetId: resolvedTargetId,
    hasMoreBefore: start > 0,
    hasMoreAfter: end < ordered.length,
    totalWindowCount: ordered.length,
  };
}

function accountStateForProvider({ provider, input, getBound, sourceIdForConnection }) {
  if (!['wechat', 'whatsapp'].includes(provider)) {
    return { connected: false, bound: null, currentConnection: null, currentSourceId: null, mismatch: false };
  }
  const bound = getBound?.(provider) || null;
  if (!bound?.service || !bound?.readyAt) {
    return { connected: false, bound: null, currentConnection: null, currentSourceId: null, mismatch: false };
  }
  const currentConnection = bound.readyAt;
  const currentSourceId = sourceIdForConnection?.(provider, currentConnection) || null;
  const inputSourceId = typeof input?.sourceId === 'string' && input.sourceId.trim() ? input.sourceId.trim() : '';
  // Reject cross-account reuse only when both old and current records carry distinct stable sourceIds.
  const mismatch = !!(inputSourceId && currentSourceId && inputSourceId !== currentSourceId);
  return {
    connected: !mismatch,
    bound,
    currentConnection,
    currentSourceId,
    mismatch,
  };
}

async function resolveEvidenceTarget({ input, getBound, sourceIdForConnection }) {
  const provider = input?.provider;
  const chatId = typeof input?.chatId === 'string' ? input.chatId.trim() : '';
  if (!['wechat', 'whatsapp'].includes(provider) || !chatId) {
    return { ok: false, error: '该条记录缺少有效会话定位信息。' };
  }
  const account = accountStateForProvider({ provider, input, getBound, sourceIdForConnection });
  if (account.mismatch) {
    return { ok: false, error: '当前已登录其他账号，为避免串号暂不自动跳转原会话。' };
  }
  if (!account.connected) {
    return {
      ok: false,
      error: `当前${provider === 'wechat' ? '微信' : 'WhatsApp'}尚未连接，请先连接原账号后再定位。`,
    };
  }
  return {
    ok: true,
    provider,
    chatId,
    chatName: typeof input?.chatName === 'string' ? input.chatName : '',
    messageId: typeof input?.messageId === 'string' ? input.messageId : (typeof input?.id === 'string' ? input.id : ''),
    timestamp: normalizeTimestamp(input?.timestamp ?? input?.ts),
    currentConnection: account.currentConnection,
    currentSourceId: account.currentSourceId,
  };
}

async function fetchLiveWechatContext(bound, { chatId, messageId, timestamp, before, after }) {
  if (!bound?.service?.messageWindow) return { ok: false, error: '当前微信来源不支持消息窗口查询。' };
  const result = await bound.service.messageWindow(chatId, timestamp, messageId, true);
  if (result?.ok && Array.isArray(result.messages) && result.messages.length) {
    return { ok: true, messages: result.messages, chat: result.chat || null };
  }
  // If timestamp wasn't exact or messageWindow missed, try reading the recent window if before+after is small.
  if (bound.service.readMessages && Number.isSafeInteger(timestamp) && timestamp > 0) {
    const older = await bound.service.readMessages(chatId, before + 16, 0, { range: { until: timestamp + 1 }, includeAvatars: true }).catch(() => null);
    const newer = await bound.service.readMessages(chatId, after + 16, 0, { range: { from: timestamp + 1 }, ascending: true, includeAvatars: true }).catch(() => null);
    const combined = [...(older?.ok ? older.messages || [] : []), ...(newer?.ok ? newer.messages || [] : [])];
    if (combined.length) {
      return { ok: true, messages: combined, chat: older?.chat || newer?.chat || null };
    }
  }
  return { ok: false, error: result?.error || '本机微信记录中暂未找到该条消息的上下文。' };
}

async function fetchLiveWhatsappContext(bound, { chatId, messageId, before, after }) {
  if (!bound?.service?.messageContext) return { ok: false, error: '当前 WhatsApp 来源不支持上下文读取。' };
  const reqBefore = Math.min(25, Math.max(8, before));
  const reqAfter = Math.min(25, Math.max(8, after));
  const result = await bound.service.messageContext(chatId, messageId, { before: reqBefore, after: reqAfter });
  if (result?.ok && Array.isArray(result.messages) && result.messages.length) {
    return { ok: true, messages: result.messages, cached: !!result.cached };
  }
  return { ok: false, error: result?.error || '当前缓存或数据库中未找到该条 WhatsApp 消息。' };
}

async function buildOfflineFallback({ input, assistantStore, provider, chatId, targetId, targetTimestamp, before, after, note }) {
  const proposalId = typeof input?.proposalId === 'string' ? input.proposalId.trim() : '';
  if (!proposalId || !assistantStore?.getProposal) {
    return {
      ok: true,
      live: false,
      canOpenChat: false,
      provider,
      chatId,
      chatName: input?.chatName || '',
      note,
      ...sliceContextWindow(
        targetId && input?.text ? [{ id: targetId, senderName: input.senderName || '成员', fromMe: !!input.fromMe, timestamp: targetTimestamp, body: input.text, type: 'chat' }] : [],
        targetId,
        targetTimestamp,
        { before, after },
      ),
    };
  }
  const proposal = await assistantStore.getProposal(proposalId).catch(() => null);
  const evidence = Array.isArray(proposal?.evidence) ? proposal.evidence : [];
  const sameChat = evidence
    .filter((ev) => (!chatId || ev.chatId === chatId) && (!provider || ev.provider === provider))
    .map((ev) => ({
      id: ev.id,
      senderName: ev.sender || ev.senderName || '成员',
      fromMe: !!ev.fromMe,
      timestamp: normalizeTimestamp(ev.timestamp),
      type: ev.type || 'chat',
      body: ev.text || ev.body || '',
    }));

  const rows = sameChat.length ? sameChat
    : (targetId && input?.text ? [{ id: targetId, senderName: input.senderName || '成员', fromMe: !!input.fromMe, timestamp: targetTimestamp, body: input.text, type: 'chat' }] : []);

  return {
    ok: true,
    live: false,
    canOpenChat: false,
    provider,
    chatId,
    chatName: input?.chatName || sameChat[0]?.chatName || '',
    note,
    ...sliceContextWindow(rows, targetId, targetTimestamp, { before, after }),
  };
}

async function resolveEvidenceContext({ input, getBound, sourceIdForConnection, assistantStore }) {
  const provider = input?.provider || '';
  const chatId = typeof input?.chatId === 'string' ? input.chatId.trim() : '';
  const messageId = typeof input?.messageId === 'string' ? input.messageId.trim() : (typeof input?.id === 'string' ? input.id.trim() : '');
  const timestamp = normalizeTimestamp(input?.timestamp ?? input?.ts);
  const before = clampInt(input?.before, 1, 40, 8);
  const after = clampInt(input?.after, 1, 40, 8);

  if (provider === 'platform' || !['wechat', 'whatsapp'].includes(provider) || !chatId) {
    return buildOfflineFallback({
      input,
      assistantStore,
      provider: provider || 'platform',
      chatId,
      targetId: messageId,
      targetTimestamp: timestamp,
      before,
      after,
      note: '该条目来自工作台手动记录或聚合事件，展示已关联的上下文内容。',
    });
  }

  const account = accountStateForProvider({ provider, input, getBound, sourceIdForConnection });
  if (account.mismatch) {
    return buildOfflineFallback({
      input,
      assistantStore,
      provider,
      chatId,
      targetId: messageId,
      targetTimestamp: timestamp,
      before,
      after,
      note: '当前已登录其他账号，为避免串号已改用工作台已保存记录展示。',
    });
  }

  if (!account.connected) {
    return buildOfflineFallback({
      input,
      assistantStore,
      provider,
      chatId,
      targetId: messageId,
      targetTimestamp: timestamp,
      before,
      after,
      note: `当前${provider === 'wechat' ? '微信' : 'WhatsApp'}尚未连接，已展示工作台已保存的关联对话。`,
    });
  }

  const liveRes = provider === 'wechat'
    ? await fetchLiveWechatContext(account.bound, { chatId, messageId, timestamp, before, after }).catch((e) => ({ ok: false, error: e?.message }))
    : await fetchLiveWhatsappContext(account.bound, { chatId, messageId, before, after }).catch((e) => ({ ok: false, error: e?.message }));

  if (!liveRes.ok || !Array.isArray(liveRes.messages) || !liveRes.messages.length) {
    const fallback = await buildOfflineFallback({
      input,
      assistantStore,
      provider,
      chatId,
      targetId: messageId,
      targetTimestamp: timestamp,
      before,
      after,
      note: liveRes.error || '未能从活跃消息库拉取更多上下文，已展示工作台已保存记录。',
    });
    return {
      ...fallback,
      canOpenChat: true,
      currentConnection: account.currentConnection,
      currentSourceId: account.currentSourceId,
    };
  }

  const sliced = sliceContextWindow(liveRes.messages, messageId, timestamp, { before, after });
  return {
    ok: true,
    live: true,
    canOpenChat: true,
    provider,
    chatId,
    chatName: liveRes.chat?.name || input?.chatName || chatId,
    chatAvatarUrl: liveRes.chat?.avatarUrl || (Array.isArray(liveRes.chat?.avatarUrls) ? liveRes.chat.avatarUrls[0] : '') || '',
    isGroup: !!(liveRes.chat?.isGroup ?? (String(chatId).endsWith('@chatroom') || String(chatId).endsWith('@g.us'))),
    currentConnection: account.currentConnection,
    currentSourceId: account.currentSourceId,
    beforeCount: before,
    afterCount: after,
    note: liveRes.cached ? '以下展示本地缓存中的上下文消息。' : '',
    ...sliced,
  };
}

module.exports = {
  sliceContextWindow,
  resolveEvidenceTarget,
  resolveEvidenceContext,
};
