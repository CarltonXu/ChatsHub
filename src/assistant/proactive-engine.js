'use strict';

const { createHash } = require('node:crypto');
const { askModel, askModelWithFallback } = require('../summary/summary-models');
const { extractSearchTerms } = require('../summary/ai-assistant');
const { scanRadar, didMentionMe } = require('../summary/radar');

const STRICT_SELF_RE = /(?:和我相关|与我相关|和我有关|与我有关|只看@我|群消息@我|@我的|我做了应答|我回复的|我参与的|不属于我的|与我无关)/;
function wantsStrictSelfRelevance(customPrompt = '') {
  return STRICT_SELF_RE.test(String(customPrompt || ''));
}

const MY_PROMISE_RE = /(?:我|稍后|晚点|待会|一会|明天|后天|今晚|下周|周[一二三四五六日天]).{0,16}(?:发你|发群|发过去|给你|传你|确认一下|回复你|核对|整理|处理完|同步你)|(?:我先看下|晚点回你|明天给你答复)/;
const THEIR_PROMISE_RE = /(?:今天内|明天|后天|周[一二三四五六日天]|下周|稍后|晚点|忙完).{0,16}(?:给你|发你|发过去|答复|确认|同步|回复你|发出来)|(?:我去问下|我问完告诉你|我确认一下)/;
const TIME_TRIGGER_RE = /(?:今天|明天|后天|今晚|明早|本周[一二三四五六日天]|下周[一二三四五六日天]|周[一二三四五六日天]|\d{1,2}月\d{1,2}日|\d{4}-\d{1,2}-\d{1,2})\s*(?:上午|早上|中午|下午|晚上)?\s*(?:\d{1,2}(?:[:：点]\d{0,2})?)?/;
const DOC_INVOICE_RE = /(?:发票|报销|合同|协议|报价|pdf|xlsx|docx|zip)/i;
const BANTER_RE = /^(?:哈哈+|呵呵+|嘿嘿+|好的|收到|ok|嗯嗯|666+|厉害|赞|谢谢|辛苦了?|红包|拼单|奶茶|午饭|吃啥|打卡|\[表情\]|\[动画表情\]|😂+|👍+|🙏+|[!！?？.\s]+)$/i;
const RESOLVED_ME_RE = /(?:已发|发好了|发过去了|请查收|查收一下|搞定|已处理|已确认|确认好|没问题|ok了|完成啦|sent|done)/i;
const RESOLVED_ANY_RE = /(?:已拍板|就按这个|已定下来|已解决|已处理完|感谢确认|closed|resolved)/i;

const MATTER_STOP_WORDS = new Set([
  '跟进', '处理', '确认', '回复', '待办', '事项', '事件', '聊天', '对话', '讨论',
  '微信', 'whatsapp', '客户', '群聊', '消息', '记录', '问题', '安排', '计划', '一下',
  '这个', '那个', '我们', '对方', '承诺', '交付', '文件', '附件', '相关',
  '今天', '明天', '后天', '昨天', '今晚', '明早', '昨晚', '上午', '早上', '中午', '下午', '晚上', '凌晨',
  '本周', '下周', '上周', '周一', '周二', '周三', '周四', '周五', '周六', '周日', '周天', '星期', '时间', '日期',
  '今年', '明年', '月份', '需要', '可以', '已经', '发你', '发群', '发我', '给你', '看看', '看下', '同步', '群里',
  '大家', '通知', '联系', '沟通', '咨询', '情况', '东西', '事情', '麻烦', '感谢', '谢谢', '收到', '好的', '没有',
  '不是', '还是', '就是', '目前', '现在', '之后', '之前', '这边', '那边', '咱们', '推进', '成员', '完成', '准备',
]);

const GENERIC_TIME_STRIP_RE = /(?:\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?|\d{1,2}月\d{1,2}[日号]?|\d{1,2}[:：点]\d{0,2}|今天内?|明天|后天|昨天|今晚|明早|昨晚|上午|早上|中午|下午|晚上|凌晨|本周[一二三四五六日天]?|下周[一二三四五六日天]?|上周[一二三四五六日天]?|周[一二三四五六日天]|星期[一二三四五六日天])/g;

function extractMatterTokens(text) {
  const clean = String(text || '').toLowerCase().replace(GENERIC_TIME_STRIP_RE, ' ');
  const tokens = new Set();
  for (const m of clean.matchAll(/[a-z0-9][a-z0-9._-]{1,23}/g)) {
    const tok = m[0].replace(/[._-]+$/, '');
    if (tok.length < 2 || MATTER_STOP_WORDS.has(tok)) continue;
    // Ignore bare small numbers like "10" / "15" / "2026" unless version-like or alphabetic
    if (/^\d+$/.test(tok) && tok.length < 5) continue;
    tokens.add(tok);
  }
  for (const m of clean.matchAll(/[\u4e00-\u9fff]{2,14}/g)) {
    const phrase = m[0];
    if (phrase.length <= 3 && !MATTER_STOP_WORDS.has(phrase)) {
      tokens.add(phrase);
    } else {
      for (let i = 0; i <= phrase.length - 2; i++) {
        const bg = phrase.slice(i, i + 2);
        if (!MATTER_STOP_WORDS.has(bg)) tokens.add(bg);
      }
    }
  }
  return tokens;
}

function shareExactEvidence(a, b) {
  const idsA = new Set((a?.evidence || []).map((e) => `${e.provider || ''}:${e.chatId || ''}:${e.id}`).filter((k) => !k.endsWith(':')));
  return (b?.evidence || []).some((e) => e?.id && idsA.has(`${e.provider || ''}:${e.chatId || ''}:${e.id}`));
}

function shareChatIdentity(a, b) {
  const chatsA = new Set((a?.evidence || []).map((e) => `${e.provider || ''}:${e.chatId || ''}`).filter((k) => !k.endsWith(':')));
  if (!chatsA.size) return false;
  return (b?.evidence || []).some((e) => e?.chatId && chatsA.has(`${e.provider || ''}:${e.chatId || ''}`));
}

function timelineAdditions(existing = [], incoming = []) {
  const base = Array.isArray(existing) ? existing : [];
  const baseKeys = new Set(base.map((e) => `${e.provider || 'chat'}:${e.chatId || ''}:${e.id}`));
  const maxExistingTs = base.length ? Math.max(0, ...base.map((e) => Number(e.timestamp || 0))) : 0;

  const additions = [];
  const seenIncoming = new Set();
  for (const ev of incoming || []) {
    if (!ev || !ev.id) continue;
    const key = `${ev.provider || 'chat'}:${ev.chatId || ''}:${ev.id}`;
    if (baseKeys.has(key) || seenIncoming.has(key)) continue;
    const ts = Number(ev.timestamp || 0);
    // Reject messages older than the bottom of the existing timeline
    if (base.length && maxExistingTs > 0 && ts > 0 && ts < maxExistingTs) continue;
    seenIncoming.add(key);
    additions.push({
      id: String(ev.id),
      provider: ev.provider || 'wechat',
      connection: ev.connection || null,
      chatId: String(ev.chatId || ''),
      chatName: String(ev.chatName || ev.chatId || '会话'),
      sender: ev.fromMe ? '我' : String(ev.sender || ev.senderName || '成员'),
      fromMe: !!ev.fromMe,
      timestamp: ts,
      text: String(ev.text || ev.body || ev.attachment?.name || ev.filename || '').slice(0, 500),
    });
  }
  return additions.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
}

// Strict Append-Only timeline merge: NEVER splice older historical messages into the middle of an existing timeline
function appendEvidenceChronologically(existing = [], incoming = [], maxItems = 30) {
  const base = Array.isArray(existing) ? existing : [];
  return appendTimelineAdditions(base, timelineAdditions(base, incoming), maxItems);
}

function appendTimelineAdditions(base, additions, maxItems = 30) {
  const combined = [...base, ...additions].slice(-Math.max(1, maxItems));
  return combined.map((item, idx) => ({ ...item, ref: idx + 1 }));
}

function areMattersSimilar(a, b) {
  if (!a || !b) return false;
  if (a.dedupKey && b.dedupKey && a.dedupKey === b.dedupKey) return true;
  if (shareExactEvidence(a, b)) return true;

  // Hard single-chat boundary: NEVER merge matters from different chats automatically
  if (!shareChatIdentity(a, b)) return false;

  const timeA = Date.parse(a.payload?.startIso || '');
  const timeB = Date.parse(b.payload?.startIso || '');
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && Math.abs(timeA - timeB) > 2 * 3600_000) {
    return false;
  }

  const titleTokA = extractMatterTokens(a.title || '');
  const titleTokB = extractMatterTokens(b.title || '');
  let titleInter = 0;
  let strongEntityMatch = false;
  for (const t of titleTokA) {
    if (titleTokB.has(t)) {
      titleInter++;
      if (/[a-z]/.test(t)) strongEntityMatch = true;
    }
  }
  const minTitle = Math.min(titleTokA.size, titleTokB.size);
  return minTitle > 0 && ((strongEntityMatch && titleInter >= 2) || (titleInter >= 3 && (titleInter / minTitle) >= 0.65));
}

function mergeTwoMatters(base, incoming) {
  // Append-Only timeline + frozen existing title/summary so generated items never arbitrarily mutate
  const timeline = appendEvidenceChronologically(base.evidence || [], incoming.evidence || []);
  const basePayload = base.payload && typeof base.payload === 'object' ? base.payload : {};
  const inPayload = incoming.payload && typeof incoming.payload === 'object' ? incoming.payload : {};
  const baseTitle = String(base.title || '').trim();
  const baseSummary = String(base.summary || '').trim();
  return {
    ...base,
    title: baseTitle || incoming.title,
    confidence: Math.max(Number(base.confidence || 0.75), Number(incoming.confidence || 0.75)),
    summary: baseSummary || incoming.summary,
    payload: {
      ...basePayload,
      ...(!basePayload.startIso && inPayload.startIso ? { startIso: inPayload.startIso, endIso: inPayload.endIso } : {}),
      ...(!basePayload.dueIso && inPayload.dueIso ? { dueIso: inPayload.dueIso } : {}),
      analysisReason: String(basePayload.analysisReason || '').trim() || String(inPayload.analysisReason || '').trim(),
      ...(inPayload.resolutionNote ? { resolutionNote: inPayload.resolutionNote } : {}),
    },
    evidence: timeline,
  };
}

function consolidateSimilarMatters(candidates = []) {
  const merged = [];
  for (const cand of candidates) {
    const idx = merged.findIndex((existing) => areMattersSimilar(existing, cand));
    if (idx >= 0) merged[idx] = mergeTwoMatters(merged[idx], cand);
    else merged.push(cand);
  }
  return merged;
}

function localDayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function stableHash(input) {
  return createHash('sha1').update(String(input || '')).digest('hex').slice(0, 16);
}

function parseRelativeSchedule(text, anchorMs = Date.now()) {
  const raw = String(text || '');
  if (!TIME_TRIGGER_RE.test(raw)) return null;
  const base = new Date(anchorMs);
  base.setSeconds(0, 0);
  let dayOffset = 0;

  const isoMatch = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(raw);
  const cnDateMatch = /(\d{1,2})月(\d{1,2})日/.exec(raw);
  if (isoMatch) {
    base.setFullYear(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
  } else if (cnDateMatch) {
    base.setMonth(Number(cnDateMatch[1]) - 1, Number(cnDateMatch[2]));
    if (base.getTime() < anchorMs - 86400_000) base.setFullYear(base.getFullYear() + 1);
  } else {
    if (/明天|明早/.test(raw)) dayOffset = 1;
    else if (/后天/.test(raw)) dayOffset = 2;
    else {
      const wdMatch = /(下?)周([一二三四五六日天])/.exec(raw);
      if (wdMatch) {
        const map = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 0, '天': 0 };
        const targetWd = map[wdMatch[2]];
        const currentWd = base.getDay();
        let diff = (targetWd - currentWd + 7) % 7;
        if (wdMatch[1] === '下') diff += (diff === 0 ? 7 : 7);
        else if (diff === 0) diff = 7;
        dayOffset = diff;
      }
    }
    base.setDate(base.getDate() + dayOffset);
  }

  let hour = 10;
  let minute = 0;
  const timeMatch = /(?:(上午|早上|中午|下午|晚上)\s*)?(\d{1,2})(?:[:：点](\d{1,2}))?/.exec(raw.replace(/\d{4}-\d{1,2}-\d{1,2}|\d{1,2}月\d{1,2}日/g, ' '));
  if (timeMatch) {
    let h = Number(timeMatch[2]);
    const period = timeMatch[1] || '';
    const m = Number(timeMatch[3] || 0);
    if ((period === '下午' || period === '晚上') && h >= 1 && h <= 11) h += 12;
    else if (period === '中午' && h >= 1 && h <= 10) h += 12;
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      hour = h;
      minute = m;
    }
  } else if (/下午/.test(raw)) {
    hour = 15;
  } else if (/晚上|今晚/.test(raw)) {
    hour = 20;
  }

  base.setHours(hour, minute, 0, 0);
  if (base.getTime() < anchorMs && !isoMatch && !cnDateMatch) {
    base.setDate(base.getDate() + 1);
  }
  const end = new Date(base.getTime() + 60 * 60_000);
  return { startIso: base.toISOString(), endIso: end.toISOString() };
}

function isBanterNoise(body) {
  const clean = String(body || '').replace(/@\S+/g, '').trim();
  if (!clean || clean.length < 4) return true;
  if (BANTER_RE.test(clean)) return true;
  // Pure exclamation / joking without concrete verb or noun substance
  if (clean.length <= 8 && /(?:哈哈|呵呵|666|牛|笑死|好家伙)/.test(clean)) return true;
  return false;
}

function normalizeTimeline(rows = [], maxItems = 24) {
  const byKey = new Map();
  for (const ev of rows) {
    if (!ev || !ev.id) continue;
    const key = `${ev.provider || 'chat'}:${ev.chatId || ''}:${ev.id}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        id: String(ev.id),
        provider: ev.provider || 'wechat',
        connection: ev.connection || null,
        chatId: String(ev.chatId || ''),
        chatName: String(ev.chatName || ev.chatId || '会话'),
        sender: ev.fromMe ? '我' : String(ev.sender || ev.senderName || '成员'),
        fromMe: !!ev.fromMe,
        timestamp: Number(ev.timestamp || 0),
        text: String(ev.text || ev.body || ev.attachment?.name || ev.filename || '').slice(0, 500),
      });
    }
  }
  const safeMax = Math.max(1, Math.min(200, Number(maxItems) || 24));
  return [...byKey.values()]
    .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
    .slice(-safeMax)
    .map((item, idx) => ({ ...item, ref: idx + 1 }));
}

function detectOpenLoopsFromThreads(threads = [], nowSec = Math.floor(Date.now() / 1000)) {
  const loops = [];
  for (const thread of threads) {
    const msgs = [...(thread.messages || [])].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      const text = String(m.body || '').trim();
      if (!text || isBanterNoise(text) || !m.timestamp) continue;
      const ageHours = (nowSec - m.timestamp) / 3600;
      if (ageHours < 6 || ageHours > 14 * 24) continue;

      if (m.fromMe && MY_PROMISE_RE.test(text)) {
        const laterFromMe = msgs.slice(i + 1).some((x) => x.fromMe && (x.type === 'document' || x.type === 'image' || RESOLVED_ME_RE.test(x.body || '')));
        if (!laterFromMe) {
          loops.push({
            loopOwner: 'me',
            provider: thread.provider,
            connection: thread.connection,
            chatId: thread.chatId,
            chatName: thread.chatName,
            message: m,
            timeline: msgs.slice(Math.max(0, i - 1), i + 4),
            reason: `你在 ${Math.round(ageHours)} 小时前承诺过对方，后续对话尚无发送文件或确认结果`,
          });
        }
      } else if (!m.fromMe && THEIR_PROMISE_RE.test(text)) {
        const laterFromThem = msgs.slice(i + 1).some((x) => !x.fromMe && x.senderName === m.senderName && (x.type === 'document' || (x.body || '').length > 6));
        if (!laterFromThem && ageHours >= 18) {
          loops.push({
            loopOwner: 'them',
            provider: thread.provider,
            connection: thread.connection,
            chatId: thread.chatId,
            chatName: thread.chatName,
            message: m,
            timeline: msgs.slice(Math.max(0, i - 1), i + 4),
            reason: `${m.senderName || '对方'} ${Math.round(ageHours)} 小时前表示会答复/交付，至今未有进展`,
          });
        }
      }
    }
  }
  return loops.slice(0, 12);
}

function synthesizeTopicPhrase(text, fallbackLabel = '待办跟进') {
  const cleaned = String(text || '')
    .replace(/@[^\s\u3000]+/g, ' ')
    .replace(/^(?:你好|您好|在吗|麻烦|辛苦|请|请问|那个|这个|哈喽|hi|hello)[，,、\s]*/i, '')
    .replace(/[！!？?。.…\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallbackLabel;
  return cleaned.length > 26 ? `${cleaned.slice(0, 26)}…` : cleaned;
}

function buildRuleProposals({ radarItems = [], openLoops = [], upcomingEvents = [], threads = [], strictSelfOnly = false } = {}) {
  const out = [];
  const threadByChat = new Map(threads.map((t) => [`${t.provider}:${t.chatId}`, t]));
  const selfActiveChats = new Set(
    threads
      .filter((t) => (t.messages || []).some((m) => m.fromMe || m.mentionsMe))
      .map((t) => `${t.provider}:${t.chatId}`),
  );

  // Tight ±15-minute non-banter slice to avoid sweeping unrelated group chatter into the timeline
  const tightContextSlice = (provider, chatId, anchorTs, anchorId) => {
    const t = threadByChat.get(`${provider}:${chatId}`);
    if (!t?.messages?.length) return [];
    const sorted = [...t.messages].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const idx = anchorId ? sorted.findIndex((m) => String(m.id) === String(anchorId)) : -1;
    const picked = [];
    for (let i = 0; i < sorted.length; i++) {
      const m = sorted[i];
      const text = String(m.body || m.attachment?.name || m.filename || '').trim();
      if (!text || isBanterNoise(text)) continue;
      const closeTime = anchorTs && m.timestamp && Math.abs(m.timestamp - anchorTs) <= 15 * 60;
      const adjacent = idx >= 0 && Math.abs(i - idx) <= 1;
      if (closeTime || adjacent || String(m.id) === String(anchorId)) {
        picked.push({
          id: m.id,
          provider,
          connection: t.connection,
          chatId,
          chatName: t.chatName,
          sender: m.fromMe ? '我' : (m.senderName || '成员'),
          fromMe: !!m.fromMe,
          timestamp: m.timestamp,
          text,
        });
      }
    }
    return picked.slice(-4);
  };

  for (const loop of openLoops) {
    const m = loop.message;
    const isMe = loop.loopOwner === 'me';
    const topic = synthesizeTopicPhrase(m.body || '', isMe ? '响应交付' : '等待反馈');
    const tl = normalizeTimeline(
      (loop.timeline || [m]).filter((x) => String(x.body || x.attachment?.name || '').trim()).map((x) => ({
        id: x.id,
        provider: loop.provider,
        connection: loop.connection,
        chatId: loop.chatId,
        chatName: loop.chatName,
        sender: x.fromMe ? '我' : (x.senderName || '成员'),
        fromMe: !!x.fromMe,
        timestamp: x.timestamp,
        text: x.body || x.attachment?.name || '',
      })),
    );
    const platName = loop.provider === 'wechat' ? '微信' : 'WhatsApp';
    out.push({
      dedupKey: `openloop:${loop.provider}:${loop.chatId}:${m.id}`,
      kind: 'open_loop',
      confidence: isMe ? 0.86 : 0.78,
      title: isMe ? `兑现承诺：${topic}` : `跟进反馈：${topic}`,
      summary: isMe
        ? `你在${platName}「${loop.chatName}」中曾作出交付或确认承诺，当前时间线共追踪 ${tl.length} 条对话但尚无最终交付回执。建议尽快完成对应事项并在会话中同步结果。`
        : `${m.senderName || '对方'} 在${platName}「${loop.chatName}」中表示稍后给出答复或交付结果，当前仍未收到闭环更新，建议视情况发起跟进提醒。`,
      payload: {
        title: isMe ? `回复「${loop.chatName}」：${topic}` : `催办「${loop.chatName}」：${topic}`,
        loopOwner: loop.loopOwner,
        analysisReason: `${loop.reason}（来源：${platName}「${loop.chatName}」，未启用大模型时仅做同会话紧邻上下文关联）。`,
        dueIso: new Date(Date.now() + 3 * 3600_000).toISOString(),
        targetConnector: 'reminders',
      },
      evidence: tl,
    });
  }

  const calBuckets = [];
  const todoClusters = [];
  for (const item of radarItems.slice(0, 60)) {
    const text = String(item.body || '').trim();
    if (!text || isBanterNoise(text)) continue;
    const chatKey = `${item.provider}:${item.chatId}`;
    // Enforce user's strict self-relevance preference in fallback rule mode as well
    if (strictSelfOnly && item.isGroup && item.category !== 'mentions' && !selfActiveChats.has(chatKey)) {
      continue;
    }
    const sched = !item.fromMe && (item.category === 'mentions' || item.category === 'todos') ? parseRelativeSchedule(text) : null;
    if (sched) {
      const hourPrefix = sched.startIso.slice(0, 13);
      const tok = extractMatterTokens(text);
      const match = calBuckets.find((b) =>
        b.hourPrefix === hourPrefix && b.item.provider === item.provider && b.item.chatId === item.chatId,
      );
      if (match) {
        match.evs.push(item);
      } else {
        calBuckets.push({ hourPrefix, item, sched, evs: [item], tok });
      }
      continue;
    }
    if (item.category === 'mentions' || (item.category === 'todos' && item.priority >= 4)) {
      const tok = extractMatterTokens(text);
      // Only cluster within the SAME chat + within 90 minutes when sharing >= 2 real domain tokens
      const match = todoClusters.find((c) => {
        if (c.head.provider !== item.provider || c.head.chatId !== item.chatId) return false;
        if (Math.abs((item.timestamp || 0) - (c.head.timestamp || 0)) > 90 * 60) return false;
        let shared = 0;
        for (const t of tok) if (c.tokens.has(t)) shared++;
        return shared >= 2;
      });
      if (match) {
        match.items.push(item);
        for (const t of tok) match.tokens.add(t);
      } else {
        todoClusters.push({ head: item, items: [item], tokens: new Set(tok) });
      }
    }
  }

  for (const g of calBuckets) {
    const { item, sched, evs } = g;
    const fullContext = tightContextSlice(item.provider, item.chatId, item.timestamp, item.id);
    const tl = normalizeTimeline([
      ...fullContext,
      ...evs.map((e) => ({ ...e, text: e.body })),
    ]);
    const topic = synthesizeTopicPhrase(item.body || '', '日程安排');
    const platName = item.provider === 'wechat' ? '微信' : 'WhatsApp';
    const schedText = new Date(sched.startIso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    const senders = [...new Set(tl.map((x) => x.sender))].slice(0, 4).join('、');
    out.push({
      dedupKey: `cal:${item.provider}:${item.chatId}:${sched.startIso.slice(0, 13)}:${stableHash(topic)}`,
      kind: 'calendar_event',
      confidence: 0.87,
      title: `日程：${topic}（${schedText}）`,
      summary: `基于${platName}「${item.chatName}」的 ${tl.length} 条紧邻上下文消息识别（参与人：${senders || item.senderName}），约定时间为 ${schedText} 左右。核心待协调事项围绕「${topic}」，建议确认参与时间并同步至日程应用。`,
      payload: {
        title: `${topic}（${item.chatName}）`,
        analysisReason: `识别到明确日程时间表达式（${schedText}）与行动诉求；为防止无关内容混入，仅收录该消息前后 15 分钟紧邻上下文。建议配置默认 AI 模型以获得跨平台语义融合。`,
        startIso: sched.startIso,
        endIso: sched.endIso,
        targetConnector: 'calendar',
      },
      evidence: tl,
    });
  }

  for (const cluster of todoClusters) {
    const sorted = [...cluster.items].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const head = sorted[sorted.length - 1];
    const hasMention = sorted.some((x) => x.category === 'mentions');
    const fullContext = sorted.length === 1 ? tightContextSlice(head.provider, head.chatId, head.timestamp, head.id) : [];
    const tl = normalizeTimeline([
      ...fullContext,
      ...sorted.map((e) => ({ ...e, text: e.body })),
    ]);
    const topic = synthesizeTopicPhrase(head.body || '', '确认跟进');
    const platName = head.provider === 'wechat' ? '微信' : 'WhatsApp';
    const senders = [...new Set(tl.map((x) => x.sender))].slice(0, 4).join('、');
    out.push({
      dedupKey: `todogrp:${head.provider}:${head.chatId}:${head.id}`,
      kind: 'reminder_todo',
      confidence: hasMention ? 0.85 : 0.77,
      title: sorted.length > 1 ? `协调跟进「${head.chatName}」：${topic}` : `待办确认：${topic}`,
      summary: `${senders || head.senderName} 在${platName}「${head.chatName}」发起与「${topic}」相关的确认/协作需求（关联 ${tl.length} 条原文见下方时间线）。建议查阅原文后确认责任人与交付节点，或写入本地提醒事项。`,
      payload: {
        title: `[${head.chatName}] ${topic}`,
        analysisReason: hasMention
          ? `对话直接提及你并触发真实动作需求（已过滤寒暄，并采用严格单主题隔离策略，未与同群其他话题混并）。`
          : `命中高优先级待办特征（单主题独立拆分；建议开启 AI 模型获得跨微信/WhatsApp 自动融合研判）。`,
        dueIso: new Date(Date.now() + 4 * 3600_000).toISOString(),
        targetConnector: 'reminders',
      },
      evidence: tl,
    });
  }

  // Group documents per chat only so files from unrelated groups are never mixed
  const docs = radarItems.filter((i) => i.category === 'documents' || DOC_INVOICE_RE.test(i.body || ''));
  const docsByChat = new Map();
  for (const d of docs) {
    const k = `${d.provider}:${d.chatId}`;
    if (!docsByChat.has(k)) docsByChat.set(k, []);
    docsByChat.get(k).push(d);
  }
  for (const [, groupDocs] of docsByChat) {
    if (groupDocs.length < 2) continue;
    const first = groupDocs[0];
    const dayKey = localDayKey();
    const tl = normalizeTimeline(groupDocs.slice(0, 8).map((d) => ({ ...d, text: d.body })));
    out.push({
      dedupKey: `docpack:${first.provider}:${first.chatId}:${dayKey}:${stableHash(groupDocs.slice(0, 6).map((d) => d.id).join('|'))}`,
      kind: 'note_digest',
      confidence: 0.84,
      title: `资料归档：整理「${first.chatName}」的 ${groupDocs.length} 份文件记录`,
      summary: `「${first.chatName}」近期连续收发 ${groupDocs.length} 份合同、发票或文档资料，建议汇总归档至备忘录或 Markdown 笔记目录以便后续核查。`,
      payload: {
        title: `${first.chatName} 文件与发票汇总（${dayKey}）`,
        analysisReason: `同一会话连续出现多条文件/发票相关消息，按单一会话维度聚合成归档清单，未混入其他无关会话文件。`,
        body: tl.map((d) => `- [${d.chatName}] ${d.sender}：${d.text}`).join('\n'),
        targetConnector: 'notes',
      },
      evidence: tl,
    });
  }

  for (const ev of upcomingEvents || []) {
    const title = String(ev.title || '').trim();
    if (!title) continue;
    const tokens = extractSearchTerms(`${title} ${ev.notes || ''}`);
    if (!tokens.length) continue;
    const matched = [];
    for (const thread of threads) {
      for (const m of thread.messages || []) {
        const hay = `${thread.chatName || ''} ${m.senderName || ''} ${m.body || ''}`.toLowerCase();
        if (tokens.some((t) => hay.includes(t.toLowerCase()))) {
          matched.push({
            id: m.id,
            provider: thread.provider,
            connection: thread.connection,
            chatId: thread.chatId,
            chatName: thread.chatName,
            sender: m.fromMe ? '我' : (m.senderName || '成员'),
            fromMe: !!m.fromMe,
            timestamp: m.timestamp,
            text: String(m.body || '').slice(0, 260),
          });
        }
        if (matched.length >= 8) break;
      }
      if (matched.length >= 8) break;
    }
    const tl = normalizeTimeline(matched);
    if (tl.length) {
      out.push({
        dedupKey: `meet:${ev.uid || stableHash(title)}:${String(ev.startIso || '').slice(0, 13)}`,
        kind: 'meeting_briefing',
        confidence: 0.88,
        title: `会前聊天简报：${title}`,
        summary: `你即将参加「${title}」，已从微信和 WhatsApp 找到 ${tl.length} 条近期关联讨论。`,
        payload: {
          title: `会前简报：${title}`,
          analysisReason: '系统日历未来 24 小时有此日程，已跨平台检索参会与主题相关讨论',
          body: tl.map((e) => `- [${e.chatName}] ${e.sender}：${e.text}`).join('\n'),
          targetConnector: 'notes',
        },
        evidence: tl,
      });
    }
  }

  return out;
}

const GATEKEEPER_INSTRUCTION = [
  '你是 ChatsHub 的高级个人事件分析引擎（严苛守门员 · 单会话严格增量模式）。',
  '本次你**只分析唯一这一个聊天会话（chatInfo）**的新增动态，绝对不要臆测或拼接其他群聊。',
  '你会收到：【用户的自定义关注范围与要求 userDirectives】、【会话身份信息 chatInfo（含是否群聊 chatType、我的昵称列表 myNames、我是否近期参与 iParticipatedRecently）】、【本会话既有事件 existingChatEvents】、【近期用户忽略样本】、【紧邻只读背景 contextMessages（禁止触发新待办）】以及【水位线后增量新消息 newMessages（含 fromMe / mentionsMe 标记，唯一可引用 ref: 1..N）】。',
  '你的核心职责（按优先级严格执行）：',
  '1. **【最高优先级硬性守门】严格落实 userDirectives**：必须逐条执行 userDirectives 的筛选条件！尤其当 userDirectives 要求“只关注与我相关 / 群消息 @我的 / 我应答回复的 / 我参与的”时：在群聊（chatType=群聊）里，凡既没有 mentionsMe=true / 未点名 myNames、我也未参与或应答（fromMe=false 且非我发起/承接的对话），以及第三方群友互相 @ 他人、营销广告（双12/优惠券/课程推广）、群内玩梗闲聊、抢红包、拼单，必须 **100% 强制丢弃进入 dropped**（写明原因），**绝不允许放行生成待办**！',
  '2. **严格只针对 newMessages（ref: 1..N）研判**：绝对不要针对 contextMessages 或旧内容重复生成事件！',
  '3. **既有事件增量追加（不可更改原标题与原描述！）**：先核对 existingChatEvents。如果某几条新消息是在延续、答复、改期或完成**本会话已有事件**，设 `"mergeIntoId": "<对应id>"`、填入新消息的 `refs`、给出新状态 `"progressing"` 或 `"resolved"` 以及简短最新动态备注 `outcomeNote`。**不要推翻已有事件的 title 和 summary！**',
  '4. **新建事件（mergeIntoId: null）与同群多主题分离**：只有当新消息明显开启了与我相关且有实质交付动作的新事项时才新建事件。不同主题必须拆开，禁止把无关对话混在同一条 events[].refs 里。新建事件的 `title` 必须是提炼后的明确动作/事项名称，`analysisReason` 与 `summary` 必须是综合提炼的完整结论。',
  '5. **精简丢弃字段以提升速度**：不要逐条编写冗长的丢弃说明！所有被过滤/丢弃的 newMessages 只需将编号放入 `droppedRefs` 数组，最多挑选 2 条代表写入 `droppedSamples` 简短说明原因即可。',
  '6. 只返回合法 JSON（无 markdown 代码块）：',
  '{"ignoredNoiseCount":0,"droppedRefs":[2],"droppedSamples":[{"ref":2,"reason":"未@我且与工作交付无关"}],"events":[{"mergeIntoId":null,"kind":"reminder_todo","topicKey":"contract-sign","confidence":0.9,"status":"pending","title":"提炼后的明确事项标题","analysisReason":"完整研判依据","summary":"综合提炼后的完整事件描述与建议动作","outcomeNote":"","refs":[1],"payload":{"title":"写入外部应用的精简标题","startIso":"","dueIso":"","targetConnector":"reminders"}}]}',
].join('\n');

function clampMessageForPrompt(text, maxChars = 3200) {
  const s = String(text || '').trim();
  if (s.length <= maxChars) return s;
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head - 24;
  return `${s.slice(0, head)}\n...[长文省略中间部分]...\n${s.slice(s.length - tail)}`;
}

function chunkBucketForModel(newMessages = [], initialContext = [], { maxChars = 4200, maxMessages = 16, overlap = 2 } = {}) {
  if (!Array.isArray(newMessages) || !newMessages.length) return [];
  const totalChars = newMessages.reduce((acc, m) => acc + clampMessageForPrompt(m?.text || '').length, 0);
  if (newMessages.length <= maxMessages && totalChars <= maxChars) {
    return [{ contextMessages: initialContext, newMessages }];
  }
  const chunks = [];
  let start = 0;
  while (start < newMessages.length) {
    let end = start;
    let chars = 0;
    while (end < newMessages.length && (end - start) < maxMessages) {
      const len = clampMessageForPrompt(newMessages[end]?.text || '').length + 80;
      if (end > start && chars + len > maxChars) break;
      chars += len;
      end++;
    }
    const slice = newMessages.slice(start, end);
    const contextMessages = start === 0
      ? initialContext
      : newMessages.slice(Math.max(0, start - overlap), start);
    chunks.push({ contextMessages, newMessages: slice });
    start = end;
  }
  return chunks;
}

const EVOLUTION_INSTRUCTION = [
  '你是 ChatsHub 的事件进展状态追踪器。请基于【既有事件】以及【刚刚新增的消息】判断状态进展与备注。',
  '注意：已有事件的标题与核心背景不允许推翻重写，你只需要给出状态判断与最新进展备注：',
  '- 若新消息表明仍在推进中，将 status 设为 "progressing"（或保持 "pending"），填写简明 outcomeNote。',
  '- 若新消息表明此事已完成/确认/解决，将 status 设为 "resolved"，并在 outcomeNote 写明完结结论。',
  '只返回合法 JSON：{"status":"pending|progressing|resolved","outcomeNote":"简明进展或结果备注","startIso":"","dueIso":""}',
].join('\n');

function extractJsonObjectText(raw) {
  const s = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) return s.slice(start, end + 1);
  return s;
}

function decodeGatekeeperResponse(raw, evidence, existingIds = new Set()) {
  let parsed;
  try {
    parsed = JSON.parse(extractJsonObjectText(raw));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  // Detect accidental legacy schema {"conclusions":[],"todos":[]} instead of {"events":[]}
  if (!('events' in parsed) && !('digestTitle' in parsed) && ('todos' in parsed || 'conclusions' in parsed)) {
    return { schemaMismatch: true, events: [], dropped: [], digestTitle: '', digestMarkdown: '' };
  }
  const allowedKinds = new Set(['calendar_event', 'reminder_todo', 'open_loop', 'conflict_alert', 'meeting_briefing', 'note_digest']);
  const events = [];
  for (const ev of Array.isArray(parsed?.events) ? parsed.events.slice(0, 14) : []) {
    if (!ev || !allowedKinds.has(ev.kind) || typeof ev.title !== 'string' || !ev.title.trim()) continue;
    const refs = [...new Set(Array.isArray(ev.refs) ? ev.refs.map((x) => Number(x)) : [])]
      .map((n) => Number.isSafeInteger(n) && n >= 1 && n <= evidence.length ? evidence[n - 1] : null)
      .filter(Boolean);
    if (!refs.length) continue;
    const timeline = normalizeTimeline(refs);
    const anchor = timeline[0];
    const topicSlug = typeof ev.topicKey === 'string' && ev.topicKey.trim()
      ? stableHash(ev.topicKey.trim().toLowerCase())
      : stableHash(ev.title);
    const payload = ev.payload && typeof ev.payload === 'object' ? { ...ev.payload } : {};
    payload.aiSynthesized = true;
    payload.analysisReason = String(ev.analysisReason || payload.analysisReason || '').trim().slice(0, 1200);
    if (ev.outcomeNote) payload.resolutionNote = String(ev.outcomeNote).trim().slice(0, 600);
    const rawMergeId = typeof ev.mergeIntoId === 'string' ? ev.mergeIntoId.trim() : '';
    const mergeIntoId = rawMergeId && existingIds.has(rawMergeId) ? rawMergeId : null;
    events.push({
      mergeIntoId,
      dedupKey: `ai:${ev.kind}:${anchor.provider}:${anchor.chatId}:${topicSlug}`,
      kind: ev.kind,
      status: ev.status === 'resolved' ? 'auto_resolved' : (ev.status === 'progressing' ? 'progressing' : 'pending'),
      confidence: Math.max(0.45, Math.min(0.99, Number(ev.confidence || 0.85))),
      title: ev.title.trim().slice(0, 200),
      summary: String(ev.summary || '').trim().slice(0, 2400),
      payload,
      evidence: timeline,
    });
  }
  const droppedByRef = new Map();
  const addDropped = (idx, reasonText) => {
    const ev = Number.isSafeInteger(idx) && idx >= 1 && idx <= evidence.length ? evidence[idx - 1] : null;
    if (!ev || droppedByRef.has(idx)) return;
    droppedByRef.set(idx, {
      ref: idx,
      provider: ev.provider,
      chatName: ev.chatName,
      sender: ev.sender,
      snippet: String(ev.text || '').slice(0, 80),
      reason: String(reasonText || 'AI 守门员判定为噪点/非待办').slice(0, 120),
    });
  };
  for (const drop of [
    ...(Array.isArray(parsed?.dropped) ? parsed.dropped.slice(0, 12) : []),
    ...(Array.isArray(parsed?.droppedSamples) ? parsed.droppedSamples.slice(0, 6) : []),
  ]) {
    addDropped(Number(drop?.ref), drop?.reason);
  }
  const droppedRefList = Array.isArray(parsed?.droppedRefs)
    ? [...new Set(parsed.droppedRefs.map((x) => Number(x)).filter((n) => Number.isSafeInteger(n) && n >= 1 && n <= evidence.length))]
    : [];
  for (const idx of droppedRefList) {
    if (droppedByRef.size >= 8) break;
    addDropped(idx, '不符合 userDirectives 或非个人工作待办');
  }
  const dropped = [...droppedByRef.values()];
  return {
    digestTitle: typeof parsed?.digestTitle === 'string' && parsed.digestTitle.trim() ? parsed.digestTitle.trim().slice(0, 120) : `${localDayKey()} 跨平台事件概览`,
    digestMarkdown: typeof parsed?.digestMarkdown === 'string' ? parsed.digestMarkdown.trim().slice(0, 6000) : '',
    ignoredNoiseCount: Math.max(Number(parsed?.ignoredNoiseCount || 0), droppedRefList.length, dropped.length),
    dropped,
    events,
  };
}

function createProactiveEngine({ assistantStore, connectors, modelStore, searchIndex, getWechat, getWhatsapp, notify }) {
  let inflight = null;
  let timer = null;
  let liveDebounceTimer = null;
  let runningTrace = null;
  let pendingTrigger = null;
  const pendingProviders = new Set();
  const completionSyncs = new Map();
  const completable = new Set(['pending', 'progressing', 'approved', 'auto_executed']);

  async function syncCompletion(proposal) {
    if (!proposal?.externalRef || !proposal.payload?.completionSyncPending) return proposal;
    if (completionSyncs.has(proposal.id)) return completionSyncs.get(proposal.id);
    const job = (async () => {
      const note = `[已完成] ${proposal.payload.resolutionNote || 'ChatsHub 已标记完成'}`;
      const result = await connectors?.appendOutcomeNote?.(proposal.externalRef, note, { completed: true }).catch(() => null);
      const current = await assistantStore.getProposal(proposal.id);
      if (!current || current.status !== 'auto_resolved' || !current.externalRef || !current.payload?.completionSyncPending
        || JSON.stringify(current.externalRef) !== JSON.stringify(proposal.externalRef)) return current;
      return assistantStore.updateProposal(proposal.id, { payload: { ...current.payload, completionSyncPending: !result?.updated } });
    })();
    completionSyncs.set(proposal.id, job);
    try { return await job; } finally { completionSyncs.delete(proposal.id); }
  }

  async function saveProposalProgress(previous, patch, progressPrefix = '[ChatsHub 更新]') {
    const completed = patch.status === 'auto_resolved' && previous.status !== 'auto_resolved';
    if (completed && previous.externalRef) patch.payload = { ...patch.payload, completionSyncPending: true };
    const saved = await assistantStore.updateProposal(previous.id, patch);
    if (completed && saved?.externalRef) return syncCompletion(saved);
    if (saved?.externalRef && saved.status !== 'auto_resolved' && patch.payload?.resolutionNote) {
      await connectors?.appendOutcomeNote?.(saved.externalRef, `${progressPrefix} ${patch.payload.resolutionNote}`).catch(() => {});
    }
    return saved;
  }
  let traceBuffer = [];
  let recentIdleTraces = [];
  let traceHydrated = false;
  let lastWatermarkTs = 0;
  let lastError = '';
  let lastCycleAt = 0;
  let lastSkipNote = '';
  const sourceHeartbeats = {
    wechat: { lastEventAt: 0, lastChatId: '', lastChatName: '', reason: '' },
    whatsapp: { lastEventAt: 0, lastChatId: '', lastChatName: '', reason: '' },
  };

  function getTraceState() {
    const wx = getWechat?.();
    const wa = getWhatsapp?.();
    const prefs = connectors?.status?.() || {};
    return {
      ok: true,
      autopilot: !!prefs.autopilot,
      intervalMinutes: Number(prefs.autoIntervalMinutes || 30),
      watermarkTs: lastWatermarkTs,
      lastCycleAt,
      lastSkipNote,
      lastError,
      pendingTrigger,
      runningTrace,
      traces: traceBuffer.slice(0, 20),
      recentSkipped: recentIdleTraces.slice(0, 5),
      heartbeats: {
        wechat: {
          connected: !!wx?.service?.ready?.(),
          ...sourceHeartbeats.wechat,
        },
        whatsapp: {
          connected: !!wa?.service,
          ...sourceHeartbeats.whatsapp,
        },
      },
    };
  }

  function emitTraceUpdate() {
    notify?.({ type: 'trace-updated', traceState: getTraceState() });
  }

  async function ensureTracesHydrated() {
    if (traceHydrated) return;
    traceHydrated = true;
    try {
      const [wm, saved] = await Promise.all([
        assistantStore?.getWatermark?.('proactive_last_ts_v3').catch(() => 0),
        assistantStore?.listTraces?.(20).catch(() => []),
      ]);
      if (wm) lastWatermarkTs = Number(wm || 0);
      if (Array.isArray(saved) && saved.length && !traceBuffer.length) {
        traceBuffer = saved.filter((t) => t && t.status !== 'skipped');
      }
    } catch { /* ignore store hydration issues */ }
  }

  function recordSourceSignal({ provider = '', reason = 'change', chatId = '', chatName = '' } = {}) {
    if (provider === 'wechat' || provider === 'whatsapp') {
      sourceHeartbeats[provider] = {
        lastEventAt: Date.now(),
        lastChatId: String(chatId || ''),
        lastChatName: String(chatName || ''),
        reason: String(reason || 'change'),
      };
      emitTraceUpdate();
    }
  }

  const isBlacklisted = (provider, chatId) => !!connectors?.isBlacklisted?.(provider, chatId);

  async function collectRecentThreads({ days = 4, maxChats = 16 } = {}) {
    const sinceTs = Math.floor(Date.now() / 1000) - days * 86400;
    const threads = [];
    const wx = getWechat?.();
    if (wx?.service?.ready?.()) {
      try {
        const profile = await wx.service.profile?.().catch(() => null);
        const wxSelfName = String(profile?.name || '').trim();
        const wxSelfId = String(wx.account || '').trim();
        const chatsRes = await wx.service.conversations('all', 0, { includeAvatars: false }).catch(() => null);
        for (const chat of (chatsRes?.chats || []).filter((c) => !c.lastMessageTime || c.lastMessageTime >= sinceTs)) {
          if (isBlacklisted('wechat', chat.id)) continue;
          if (threads.length >= maxChats) break;
          const res = await wx.service.messages(chat.id, 35, 0, { includeAvatars: false }).catch(() => null);
          if (res?.ok && res.messages?.length) {
            const chatSelf = String(chat.selfName || wxSelfName || '').trim();
            const isGroup = typeof chat.isGroup === 'boolean' ? chat.isGroup : String(chat.id || '').endsWith('@chatroom');
            threads.push({
              provider: 'wechat',
              connection: wx.readyAt,
              chatId: chat.id,
              chatName: chat.name || chat.id,
              isGroup,
              selfName: chatSelf,
              selfId: wxSelfId,
              messages: res.messages
                .filter((m) => !m.timestamp || m.timestamp >= sinceTs)
                .map((m) => ({ ...m, mentionsMe: didMentionMe(m, { selfName: chatSelf, selfId: wxSelfId }) })),
            });
          }
        }
      } catch { /* ignore partial */ }
    }
    const wa = getWhatsapp?.();
    if (wa?.service) {
      try {
        const waSelfName = String(wa.pushname || '').trim();
        const waSelfId = String(wa.account || '').trim();
        const chatsRes = await wa.service.readChats('all', undefined, { preferCache: true, recentOnly: true }).catch(() => null);
        let waCount = 0;
        for (const chat of (chatsRes?.chats || []).filter((c) => !c.lastMessageTime || c.lastMessageTime >= sinceTs)) {
          if (isBlacklisted('whatsapp', chat.id)) continue;
          if (waCount >= maxChats) break;
          const res = await wa.service.readMessages(chat.id, 35, { recentOnly: true }).catch(() => null);
          if (res?.ok && res.messages?.length) {
            waCount++;
            const isGroup = typeof chat.isGroup === 'boolean' ? chat.isGroup : String(chat.id || '').endsWith('@g.us');
            threads.push({
              provider: 'whatsapp',
              connection: wa.readyAt,
              chatId: chat.id,
              chatName: chat.name || chat.id,
              isGroup,
              selfName: waSelfName,
              selfId: waSelfId,
              messages: res.messages
                .filter((m) => !m.timestamp || m.timestamp >= sinceTs)
                .map((m) => ({ ...m, mentionsMe: didMentionMe(m, { selfName: waSelfName, selfId: waSelfId }) })),
            });
          }
        }
      } catch { /* ignore partial */ }
    }
    return threads;
  }

  const chatWatermarkKey = (provider, chatId) => `proactive_chat_ts_v1:${stableHash(`${provider}:${chatId}`)}`;

  function buildPerChatBuckets(threads = [], radarItemsAfterWm = [], watermark = 0, { strictSelfOnly = false, existingOpen = [], chatWatermarks = new Map() } = {}) {
    const radarByChat = new Map();
    for (const r of radarItemsAfterWm) {
      const k = `${r.provider}:${r.chatId}`;
      if (!radarByChat.has(k)) radarByChat.set(k, []);
      radarByChat.get(k).push(r);
    }

    const buckets = [];
    let skippedIrrelevantGroups = 0;
    for (const thread of threads) {
      if (isBlacklisted(thread.provider, thread.chatId)) continue;
      const chatKey = `${thread.provider}:${thread.chatId}`;
      const chatWm = Math.max(watermark, Number(chatWatermarks.get(chatKey) || 0));
      const sorted = [...(thread.messages || [])].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

      const rawNew = [];
      const rawBefore = [];
      for (const m of sorted) {
        const txt = String(m.body || m.attachment?.name || m.filename || '').trim();
        if (!txt) continue;
        const entry = {
          id: m.id,
          provider: thread.provider,
          connection: thread.connection,
          chatId: thread.chatId,
          chatName: thread.chatName,
          sender: m.fromMe ? '我' : (m.senderName || '成员'),
          fromMe: !!m.fromMe,
          mentionsMe: !!m.mentionsMe,
          timestamp: Number(m.timestamp || 0),
          text: txt,
        };
        if (entry.timestamp > chatWm) rawNew.push(entry);
        else rawBefore.push(entry);
      }

      // Include any radar hit for this chat that wasn't already captured in rawNew
      const chatRadar = radarByChat.get(chatKey) || [];
      const seenNewIds = new Set(rawNew.map((x) => String(x.id)));
      for (const r of chatRadar) {
        if (Number(r.timestamp || 0) > chatWm && !seenNewIds.has(String(r.id))) {
          seenNewIds.add(String(r.id));
          rawNew.push({
            id: r.id,
            provider: r.provider || thread.provider,
            connection: r.connection || thread.connection,
            chatId: r.chatId || thread.chatId,
            chatName: r.chatName || thread.chatName,
            sender: r.fromMe ? '我' : (r.senderName || '成员'),
            fromMe: !!r.fromMe,
            mentionsMe: r.category === 'mentions',
            timestamp: Number(r.timestamp || 0),
            text: String(r.body || '').trim(),
          });
        }
      }

      if (!rawNew.length) continue;

      const hasSubstantiveNew = rawNew.some((m) => !isBanterNoise(m.text) || m.fromMe) || chatRadar.length > 0;
      if (!hasSubstantiveNew) continue;

      const isGroup = typeof thread.isGroup === 'boolean'
        ? thread.isGroup
        : (String(thread.chatId).endsWith('@chatroom') || String(thread.chatId).endsWith('@g.us'));
      const iMentionedInNew = rawNew.some((m) => m.mentionsMe) || chatRadar.some((r) => r.category === 'mentions');
      const iParticipatedInNew = rawNew.some((m) => m.fromMe);
      const iParticipatedBefore = rawBefore.slice(-6).some((m) => m.fromMe || m.mentionsMe);
      const hasExistingInChat = existingOpen.some((p) => shareChatIdentity(p, { evidence: [{ provider: thread.provider, chatId: thread.chatId }] }));

      // Strict self-relevance guard: in GROUP chats, skip if nobody @mentioned me, I never participated recently, and no active item tracks this group
      if (strictSelfOnly && isGroup && !iMentionedInNew && !iParticipatedInNew && !iParticipatedBefore && !hasExistingInChat) {
        skippedIrrelevantGroups++;
        continue;
      }

      const numberedNew = normalizeTimeline(rawNew, 45).map((item) => {
        const orig = rawNew.find((x) => String(x.id) === item.id);
        return { ...item, mentionsMe: !!orig?.mentionsMe };
      });
      const contextBefore = rawBefore
        .filter((m) => !isBanterNoise(m.text))
        .slice(-3);

      buckets.push({
        chatKey,
        provider: thread.provider,
        chatId: thread.chatId,
        chatName: thread.chatName,
        isGroup,
        selfName: thread.selfName || '',
        hasMentionMe: iMentionedInNew,
        iParticipated: iParticipatedInNew || iParticipatedBefore,
        radarHits: chatRadar,
        contextMessages: contextBefore,
        newMessages: numberedNew,
        latestTs: Math.max(...numberedNew.map((x) => x.timestamp || 0)),
      });
    }

    return {
      buckets: buckets.sort((a, b) => b.latestTs - a.latestTs),
      skippedIrrelevantGroups,
    };
  }

  const resolveAssistantRoute = (overrideId = '') => {
    if (typeof modelStore?.resolveScene === 'function') {
      return modelStore.resolveScene('assistant', overrideId);
    }
    const list = modelStore?.list?.() || {};
    const primary = modelStore?.get?.(overrideId || list.defaultId) || null;
    const backup = list.fallbackId && list.fallbackId !== primary?.id ? (modelStore?.get?.(list.fallbackId) || null) : null;
    return { primary, backup, policy: { autoFailover: true, lowReasoning: true } };
  };

  async function evolveActiveProposals(threads = [], chosenModel = null, { backupModel = null, lowReasoning = true } = {}) {
    const [pendingList, progList, approvedList, autoList] = await Promise.all([
      assistantStore.listProposals({ status: 'pending', limit: 40 }),
      assistantStore.listProposals({ status: 'progressing', limit: 40 }),
      assistantStore.listProposals({ status: 'approved', limit: 25 }),
      assistantStore.listProposals({ status: 'auto_executed', limit: 25 }),
    ]);
    const active = [...pendingList, ...progList, ...approvedList, ...autoList];
    if (!active.length || !threads.length) return [];

    const byChat = new Map(threads.map((t) => [`${t.provider}:${t.chatId}`, t]));
    const customPrompt = connectors?.status?.()?.customPrompt || '';
    const updatedItems = [];

    for (const prop of active) {
      const involvedKeys = new Set((prop.evidence || []).map((e) => `${e.provider}:${e.chatId}`));
      const maxTs = Math.max(0, ...(prop.evidence || []).map((e) => Number(e.timestamp || 0)));
      const newMessages = [];

      for (const key of involvedKeys) {
        const thread = byChat.get(key);
        if (!thread) continue;
        for (const m of thread.messages || []) {
          const txt = String(m.body || m.attachment?.name || '').trim();
          if (Number(m.timestamp || 0) <= maxTs || !txt) continue;
          if (isBanterNoise(txt) && !m.fromMe) continue;
          newMessages.push({
            id: m.id,
            provider: thread.provider,
            connection: thread.connection,
            chatId: thread.chatId,
            chatName: thread.chatName,
            sender: m.fromMe ? '我' : (m.senderName || '成员'),
            fromMe: !!m.fromMe,
            timestamp: m.timestamp,
            text: txt,
          });
        }
      }
      if (!newMessages.length) continue;

      const additions = timelineAdditions(prop.evidence, newMessages);
      if (!additions.length) continue;
      const mergedTimeline = appendTimelineAdditions(prop.evidence || [], additions);
      const nextPayload = { ...(prop.payload || {}) };
      let nextStatus = prop.status;

      let aiUpdated = false;
      if (chosenModel?.tested) {
        try {
          const evoRes = await askModelWithFallback({
            primary: chosenModel,
            backup: backupModel,
            getKey: (rec) => modelStore.credentials(rec),
            instruction: EVOLUTION_INSTRUCTION,
            data: {
              customPrompt,
              existingEvent: { status: prop.status, title: prop.title, summary: prop.summary, outcomeNote: nextPayload.resolutionNote || '' },
              newMessages: newMessages.slice(0, 12),
            },
            options: { instructionOnly: true, stream: true, timeoutMs: 90000, idleTimeoutMs: 60000, reasoningEffort: lowReasoning ? 'low' : null, retryOnTimeout: 1 },
          });
          const raw = evoRes.text;
          const parsed = JSON.parse(extractJsonObjectText(raw));
          if (parsed && ['pending', 'progressing', 'resolved'].includes(parsed.status)) {
            aiUpdated = true;
            if (parsed.status === 'resolved' && completable.has(prop.status)) nextStatus = 'auto_resolved';
            else if (['pending', 'progressing'].includes(prop.status) && parsed.status !== 'resolved') nextStatus = parsed.status;
            if (typeof parsed.outcomeNote === 'string' && parsed.outcomeNote.trim()) nextPayload.resolutionNote = parsed.outcomeNote.trim().slice(0, 600);
            if (parsed.startIso && !nextPayload.startIso) nextPayload.startIso = parsed.startIso;
            if (parsed.dueIso && !nextPayload.dueIso) nextPayload.dueIso = parsed.dueIso;
          }
        } catch { /* fallback below */ }
      }

      if (!aiUpdated) {
        const doneHit = newMessages.find((m) =>
          (m.fromMe && RESOLVED_ME_RE.test(m.text))
          || RESOLVED_ANY_RE.test(m.text),
        );
        if (doneHit && completable.has(prop.status)) {
          const dt = new Date((doneHit.timestamp || Date.now() / 1000) * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
          nextStatus = 'auto_resolved';
          nextPayload.resolutionNote = `检测到 ${dt} 在「${doneHit.chatName}」已有响应处理（${doneHit.sender}：${doneHit.text.slice(0, 40)}），已自动更新并闭环`;
        } else {
          const latest = newMessages[newMessages.length - 1];
          const dt = new Date((latest.timestamp || Date.now() / 1000) * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
          if (prop.status === 'pending') nextStatus = 'progressing';
          nextPayload.resolutionNote = `${dt} 新动态（${latest.sender}）：${latest.text.slice(0, 80)}`;
        }
      }

      // Freeze existing title & summary; only append evidence, advance status, and update progress note
      const saved = await saveProposalProgress(prop, {
        status: nextStatus,
        payload: nextPayload,
        evidence: mergedTimeline,
        messageUpdateIncrement: additions.length,
      });
      if (saved) {
        updatedItems.push(saved);
      }
    }
    return updatedItems;
  }

  async function applyAutoPolicies(proposals = []) {
    const connState = connectors?.status?.()?.connectors || {};
    const autoResults = [];
    for (const prop of proposals) {
      if (prop.status !== 'pending' && prop.status !== 'progressing') continue;
      const targetConnector = prop.payload?.targetConnector
        || (prop.kind === 'calendar_event' ? 'calendar' : (prop.kind === 'note_digest' || prop.kind === 'meeting_briefing' || prop.kind === 'conflict_alert') ? 'notes' : 'reminders');
      const policy = connState[targetConnector];
      if (!policy?.enabled || !policy?.authorized || policy?.mode !== 'auto_high_confidence') continue;
      if (prop.confidence < 0.85) continue;
      try {
        const externalRef = await connectors.execute(prop, { connector: targetConnector });
        const updated = await assistantStore.updateProposal(prop.id, { status: 'auto_executed', externalRef });
        autoResults.push(updated);
      } catch { /* keep pending on connector failure */ }
    }
    return autoResults;
  }

  async function runCycle({ days = 3, force = false, trigger = 'manual' } = {}) {
    if (inflight) return inflight;
    inflight = (async () => {
      await ensureTracesHydrated();
      const startedAt = Date.now();
      const nowSec = Math.floor(startedAt / 1000);
      const dayKey = localDayKey();
      pendingTrigger = null;

      const trace = {
        id: `tr-${startedAt}-${Math.random().toString(36).slice(2, 7)}`,
        trigger: String(trigger || 'manual'),
        force: !!force,
        startedAt,
        finishedAt: null,
        progressPct: 12,
        currentStepIndex: 1,
        status: 'running',
        summaryText: '正在采集微信与 WhatsApp 会话并检查水位线…',
        stages: [
          { key: 'S1', name: '监听捕获', state: 'ok', detail: `触发：${trigger}${force ? '（手动全量诊断）' : ''}` },
          { key: 'S2', name: '范围与水位', state: 'running', detail: '正在扫描活跃会话…' },
          { key: 'S3', name: '初筛命中', state: 'pending', detail: '等待筛选' },
          { key: 'S4', name: 'AI 研判', state: 'pending', detail: '等待进入大模型' },
          { key: 'S5', name: '入库分流', state: 'pending', detail: '等待落库' },
          { key: 'S6', name: '外部联动', state: 'pending', detail: '等待同步策略' },
        ],
      };
      const setStage = (idx, patch) => {
        trace.stages[idx] = { ...trace.stages[idx], ...patch };
      };
      runningTrace = trace;
      emitTraceUpdate();

      try {
        if (connectors?.appendOutcomeNote) {
          const pendingSyncs = await assistantStore.listProposals({ completionSyncPending: true, limit: 5 });
          for (const proposal of pendingSyncs) await syncCompletion(proposal);
        }
        const watermark = await assistantStore.getWatermark('proactive_last_ts_v3');
        lastWatermarkTs = Number(watermark || 0);

        const wxConnected = !!getWechat?.()?.service?.ready?.();
        const waConnected = !!getWhatsapp?.()?.service;
        setStage(0, {
          state: (wxConnected || waConnected) ? 'ok' : 'warn',
          detail: `微信 ${wxConnected ? '在线' : '离线'} · WhatsApp ${waConnected ? '在线' : '离线'}`,
        });

        const [rawRadar, threads, upcomingEvents, ignoredPatterns] = await Promise.all([
          scanRadar({ days, since: watermark > 0 ? watermark : undefined, getWechat, getWhatsapp, maxChats: 18, isBlacklisted }),
          collectRecentThreads({ days, maxChats: 16 }),
          connectors?.readUpcomingCalendarEvents?.({ hours: 24 }).catch(() => []) || [],
          assistantStore.listIgnoredPatterns(10).catch(() => []),
        ]);

        const chatWatermarks = new Map();
        const wmEntries = await Promise.all(
          threads.map(async (t) => {
            const k = `${t.provider}:${t.chatId}`;
            const chatWm = await assistantStore?.getWatermark?.(chatWatermarkKey(t.provider, t.chatId)).catch(() => 0);
            return [k, Math.max(lastWatermarkTs, Number(chatWm || 0))];
          }),
        );
        for (const [k, ts] of wmEntries) chatWatermarks.set(k, ts);

        // Enforce strict per-chat watermark cutoff: NEVER re-scan completed chats or old messages
        const radarItemsAfterWm = (rawRadar.items || []).filter((i) => {
          if (isBlacklisted(i.provider, i.chatId)) return false;
          const chatWm = Math.max(lastWatermarkTs, Number(chatWatermarks.get(`${i.provider}:${i.chatId}`) || 0));
          return Number(i.timestamp || 0) > chatWm;
        });
        const assistantRoute = resolveAssistantRoute();
        const chosen = assistantRoute.primary;
        const backupModel = assistantRoute.backup;
        const lowReasoning = assistantRoute.policy?.lowReasoning !== false;

        const customPrompt = connectors?.status?.()?.customPrompt || '';
        const strictSelfOnly = wantsStrictSelfRelevance(customPrompt);
        const existingOpen = [
          ...await assistantStore.listProposals({ status: 'pending', limit: 100 }),
          ...await assistantStore.listProposals({ status: 'progressing', limit: 100 }),
          ...await assistantStore.listProposals({ status: 'approved', limit: 60 }),
          ...await assistantStore.listProposals({ status: 'auto_executed', limit: 60 }),
        ];

        const latestItemTs = Math.max(
          0,
          ...radarItemsAfterWm.map((i) => Number(i.timestamp || 0)),
          ...threads.flatMap((t) => {
            const chatWm = Math.max(lastWatermarkTs, Number(chatWatermarks.get(`${t.provider}:${t.chatId}`) || 0));
            return (t.messages || []).map((m) => Number(m.timestamp || 0)).filter((ts) => ts > chatWm);
          }),
        );
        const hasNewSignals = latestItemTs > lastWatermarkTs;
        const bucketResult = hasNewSignals
          ? buildPerChatBuckets(threads, radarItemsAfterWm, lastWatermarkTs, { strictSelfOnly, existingOpen, chatWatermarks })
          : { buckets: [], skippedIrrelevantGroups: 0 };
        const chatBuckets = bucketResult.buckets;
        const skippedIrrelevantGroups = Number(bucketResult.skippedIrrelevantGroups || 0);
        const newMsgCount = chatBuckets.reduce((acc, b) => acc + b.newMessages.length, 0);

        const wxThreadCount = threads.filter((t) => t.provider === 'wechat').length;
        const waThreadCount = threads.filter((t) => t.provider === 'whatsapp').length;
        const wxBucketCount = chatBuckets.filter((b) => b.provider === 'wechat').length;
        const waBucketCount = chatBuckets.filter((b) => b.provider === 'whatsapp').length;
        const scopeCounts = `扫描 微信 ${wxThreadCount} 群 / WhatsApp ${waThreadCount} 群 → 锁定待研判 微信 ${wxBucketCount} · WhatsApp ${waBucketCount}（${newMsgCount} 条新消息）`;
        const skipGroupNote = skippedIrrelevantGroups
          ? `，按个人相关规则前置屏蔽 ${skippedIrrelevantGroups} 个无关群聊`
          : '';
        setStage(1, {
          state: chatBuckets.length ? 'ok' : 'skip',
          detail: `${scopeCounts}，黑名单跳过 ${Number(rawRadar.skippedBlacklist || 0)} 个${skipGroupNote}｜最新时间 ${latestItemTs ? new Date(latestItemTs * 1000).toLocaleTimeString('zh-CN', { hour12: false }) : '无'} vs 水位 ${watermark ? new Date(watermark * 1000).toLocaleTimeString('zh-CN', { hour12: false }) : '无'}`,
        });

        // If no new substantive messages after watermark, skip gracefully WITHOUT polluting task history or reviving old items
        if (!hasNewSignals || !chatBuckets.length) {
          if (hasNewSignals && latestItemTs > watermark) {
            await assistantStore.setWatermark('proactive_last_ts_v3', latestItemTs);
            lastWatermarkTs = latestItemTs;
          }
          const evolvedIdle = await evolveActiveProposals(threads, chosen?.tested ? chosen : null, { backupModel, lowReasoning });
          lastCycleAt = Date.now();
          const tStr = new Date(lastCycleAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
          lastSkipNote = `${tStr} 检查完成：${skippedIrrelevantGroups ? `前置屏蔽 ${skippedIrrelevantGroups} 个无关群聊，无与我相关新消息` : '水位线之后无有效新增消息'}${evolvedIdle.length ? `（追加已有进展 ${evolvedIdle.length} 条）` : ''}`;
          setStage(2, {
            state: 'skip',
            detail: skippedIrrelevantGroups
              ? `已拦截 ${skippedIrrelevantGroups} 个未@我且未参与群聊，未发现需要 AI 处理的新消息`
              : '水位线之后未发现新的有效待办/触发信号',
          });
          setStage(3, { state: 'skip', detail: '本次无需调用大模型' });
          setStage(4, { state: evolvedIdle.length ? 'ok' : 'skip', detail: evolvedIdle.length ? `已为原有事件追加进展 ${evolvedIdle.length} 条` : '无新增或变更条目' });
          setStage(5, { state: 'skip', detail: '无待同步外部事项' });
          trace.finishedAt = lastCycleAt;
          trace.progressPct = 100;
          trace.currentStepIndex = 6;
          trace.status = 'skipped';
          trace.summaryText = skippedIrrelevantGroups
            ? `空窗跳过：屏蔽 ${skippedIrrelevantGroups} 个无关群聊${evolvedIdle.length ? ` · 追加进展 ${evolvedIdle.length} 条` : ''}`
            : `空窗跳过：水位线后无有效新增${evolvedIdle.length ? ` · 追加进展 ${evolvedIdle.length} 条` : ''}`;
          recentIdleTraces.unshift(trace);
          if (recentIdleTraces.length > 5) recentIdleTraces = recentIdleTraces.slice(0, 5);
          runningTrace = null;
          emitTraceUpdate();
          const snapshot = await getWorkspaceState();
          return { ok: true, skipped: true, skippedIrrelevantGroups, usedModel: false, insertedCount: 0, evolvedCount: evolvedIdle.length, autoExecutedCount: 0, snapshot };
        }

        const mentionHits = radarItemsAfterWm.filter((r) => r.category === 'mentions');
        const todoHits = radarItemsAfterWm.filter((r) => r.category === 'todos');
        const docHits = radarItemsAfterWm.filter((r) => r.category === 'documents');
        const openLoopsAll = detectOpenLoopsFromThreads(threads, nowSec).filter((l) => Number(l.message?.timestamp || 0) > watermark);

        lastSkipNote = '';
        trace.progressPct = 35;
        trace.currentStepIndex = 2;
        trace.summaryText = `锁定 ${chatBuckets.length} 个相关会话（${newMsgCount} 条新消息，@我 ${mentionHits.length} 条），准备单会话隔离研判…`;
        setStage(2, {
          state: (chatBuckets.length || openLoopsAll.length) ? 'ok' : 'skip',
          detail: `筛选后纳入 ${chatBuckets.length} 个会话共 ${newMsgCount} 条消息（@我 ${mentionHits.length} / 待办 ${todoHits.length} / 附件 ${docHits.length}）${skippedIrrelevantGroups ? `；已拦截 ${skippedIrrelevantGroups} 个既未@我也未参与的群聊` : ''}`,
          hits: [...mentionHits, ...(strictSelfOnly ? todoHits.filter((t) => !t.isGroup) : todoHits.filter((x) => x.priority >= 4)), ...docHits].slice(0, 8).map((r) => ({
            provider: r.provider,
            chatName: r.chatName,
            sender: r.senderName,
            tag: r.tag,
            time: r.timestamp ? new Date(r.timestamp * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '',
            text: String(r.body || '').slice(0, 90),
          })),
        });
        setStage(3, {
          state: 'running',
          detail: chosen?.tested ? `正在逐会话调用模型「${chosen.label || chosen.model}」隔离分析…` : '未配置默认 AI 模型，按单会话收紧规则增量处理',
        });
        trace.progressPct = 45;
        trace.currentStepIndex = 3;
        emitTraceUpdate();

        const activeBuckets = chatBuckets.slice(0, 10);
        const aiCoveredChatKeys = new Set();
        const succeededBuckets = [];
        const proposalsToSave = [];
        const droppedByAi = [];
        const modelErrors = [];
        let ignoredNoiseCount = 0;
        let analyzedMessagesCount = 0;
        let usedModelAny = false;

        const failoverNotes = new Set();
        async function analyzeBucketWithModel(bucket) {
          const chatExisting = existingOpen.filter((p) => shareChatIdentity(p, { evidence: [{ provider: bucket.provider, chatId: bucket.chatId }] }));
          const chatExistingIdSet = new Set(chatExisting.map((p) => p.id));
          const chatCatalog = chatExisting.slice(0, 12).map((p) => ({
            id: p.id,
            kind: p.kind,
            status: p.status,
            title: p.title,
            latestNote: p.payload?.resolutionNote || '',
            lastEvidenceTime: p.evidence?.at(-1)?.timestamp ? new Date(p.evidence.at(-1).timestamp * 1000).toISOString().slice(0, 16) : '',
          }));

          const chunks = chunkBucketForModel(bucket.newMessages, bucket.contextMessages);
          const pendingNewMap = new Map();
          const bucketEvents = [];
          const bucketDropped = [];
          let bucketIgnored = 0;

          const runSingleChunk = async (chunk, allowSplitOnTimeout) => {
            const numberedChunk = chunk.newMessages.map((e, idx) => ({ ...e, ref: idx + 1 }));
            const dynamicCatalog = [
              ...chatCatalog,
              ...[...pendingNewMap.entries()].map(([tempId, ev]) => ({
                id: tempId,
                kind: ev.kind,
                status: ev.status,
                title: ev.title,
                latestNote: ev.payload?.resolutionNote || '',
                lastEvidenceTime: ev.evidence?.at(-1)?.timestamp ? new Date(ev.evidence.at(-1).timestamp * 1000).toISOString().slice(0, 16) : '',
              })),
            ];
            const dynamicIds = new Set([...chatExistingIdSet, ...pendingNewMap.keys()]);
            let raw;
            try {
              const callRes = await askModelWithFallback({
                primary: chosen,
                backup: backupModel,
                getKey: (rec) => modelStore.credentials(rec),
                instruction: GATEKEEPER_INSTRUCTION,
                data: {
                  today: dayKey,
                  chatInfo: {
                    platform: bucket.provider === 'wechat' ? '微信' : 'WhatsApp',
                    chatName: bucket.chatName,
                    chatType: bucket.isGroup ? '群聊' : '单聊/私聊',
                    myNames: bucket.selfName ? [bucket.selfName] : [],
                    hasMentionMe: !!bucket.hasMentionMe,
                    iParticipatedRecently: !!bucket.iParticipated,
                  },
                  userDirectives: customPrompt,
                  existingChatEvents: dynamicCatalog,
                  recentlyIgnoredByUser: ignoredPatterns.slice(0, 6).map((x) => `${x.title}${x.reason ? ` (${x.reason})` : ''}`),
                  contextMessages: chunk.contextMessages.map((e) => ({
                    isNew: false,
                    sender: e.sender,
                    fromMe: !!e.fromMe,
                    mentionsMe: !!e.mentionsMe,
                    time: e.timestamp ? new Date(e.timestamp * 1000).toISOString().slice(0, 16) : '',
                    text: clampMessageForPrompt(e.text),
                  })),
                  newMessages: numberedChunk.map((e) => ({
                    ref: e.ref,
                    isNew: true,
                    sender: e.sender,
                    fromMe: !!e.fromMe,
                    mentionsMe: !!e.mentionsMe,
                    time: e.timestamp ? new Date(e.timestamp * 1000).toISOString().slice(0, 16) : '',
                    text: clampMessageForPrompt(e.text),
                  })),
                },
                options: {
                  instructionOnly: true,
                  stream: true,
                  timeoutMs: 120000,
                  idleTimeoutMs: 60000,
                  reasoningEffort: lowReasoning ? 'low' : null,
                  retryOnTimeout: 1,
                },
                onFailover: ({ from, to }) => {
                  failoverNotes.add(`「${from.name || from.model}」不可用，已自动切换至容灾备用「${to.name || to.model}」`);
                },
              });
              raw = callRes.text;
              if (callRes.failedOver && callRes.usedRecord) {
                failoverNotes.add(`「${chosen.name || chosen.model}」已由容灾备用「${callRes.usedRecord.name || callRes.usedRecord.model}」接管`);
              }
            } catch (err) {
              if (allowSplitOnTimeout && /超时/.test(err?.message || '') && chunk.newMessages.length >= 6) {
                const mid = Math.ceil(chunk.newMessages.length / 2);
                const firstHalf = { contextMessages: chunk.contextMessages, newMessages: chunk.newMessages.slice(0, mid) };
                const secondHalf = {
                  contextMessages: chunk.newMessages.slice(Math.max(0, mid - 2), mid),
                  newMessages: chunk.newMessages.slice(mid),
                };
                await runSingleChunk(firstHalf, false);
                await runSingleChunk(secondHalf, false);
                return;
              }
              throw err;
            }

            const aiOut = decodeGatekeeperResponse(raw, numberedChunk, dynamicIds);
            if (aiOut?.schemaMismatch) throw Object.assign(new Error('模型返回旧摘要格式'), { isFormatError: true });
            if (!aiOut) throw Object.assign(new Error('AI 响应 JSON 解析失败'), { isFormatError: true });

            for (const ev of aiOut.events) {
              if (ev.mergeIntoId && pendingNewMap.has(ev.mergeIntoId)) {
                const target = pendingNewMap.get(ev.mergeIntoId);
                Object.assign(target, mergeTwoMatters(target, { ...ev, mergeIntoId: null }));
                continue;
              }
              if (!ev.mergeIntoId) {
                const dup = [...pendingNewMap.values()].find((p) => p.dedupKey === ev.dedupKey);
                if (dup) {
                  Object.assign(dup, mergeTwoMatters(dup, ev));
                  continue;
                }
                const tempId = `chunk-ev-${pendingNewMap.size + 1}`;
                pendingNewMap.set(tempId, ev);
                bucketEvents.push(ev);
              } else {
                bucketEvents.push(ev);
              }
            }
            if (Array.isArray(aiOut.dropped)) bucketDropped.push(...aiOut.dropped);
            bucketIgnored += Number(aiOut.ignoredNoiseCount || aiOut.dropped?.length || 0);
          };

          for (const chunk of chunks) {
            await runSingleChunk(chunk, true);
          }
          return { bucketEvents, bucketDropped, bucketIgnored };
        }

        if (chosen?.tested) {
          let completedBuckets = 0;
          const workerCount = Math.min(2, activeBuckets.length);
          let cursor = 0;
          const runWorker = async () => {
            while (cursor < activeBuckets.length) {
              const bi = cursor++;
              const bucket = activeBuckets[bi];
              analyzedMessagesCount += bucket.newMessages.length;

              trace.progressPct = Math.min(84, 45 + Math.round((completedBuckets / Math.max(1, activeBuckets.length)) * 37));
              trace.summaryText = `正在隔离研判 (${completedBuckets + 1}/${activeBuckets.length})：「${bucket.chatName}」（${bucket.newMessages.length} 条新消息）…`;
              setStage(3, { state: 'running', detail: `模型「${chosen.label || chosen.model}」正在并发研判第 ${completedBuckets + 1}/${activeBuckets.length} 个会话：「${bucket.chatName}」…` });
              emitTraceUpdate();

              let chatHandledByAi = false;
              try {
                const { bucketEvents, bucketDropped, bucketIgnored } = await analyzeBucketWithModel(bucket);
                chatHandledByAi = true;
                usedModelAny = true;
                aiCoveredChatKeys.add(bucket.chatKey);
                succeededBuckets.push(bucket);
                proposalsToSave.push(...bucketEvents);
                droppedByAi.push(...bucketDropped);
                ignoredNoiseCount += bucketIgnored;
              } catch (err) {
                modelErrors.push(`「${bucket.chatName}」${err?.isFormatError ? err.message : `调用异常（${err?.message || '失败'}）`}`);
              } finally {
                completedBuckets++;
              }

              if (!chatHandledByAi) {
                const chatLoops = openLoopsAll.filter((l) => l.provider === bucket.provider && l.chatId === bucket.chatId);
                proposalsToSave.push(...buildRuleProposals({
                  radarItems: bucket.radarHits,
                  openLoops: chatLoops,
                  upcomingEvents: [],
                  strictSelfOnly,
                  threads: [{ provider: bucket.provider, connection: bucket.newMessages[0]?.connection || null, chatId: bucket.chatId, chatName: bucket.chatName, isGroup: bucket.isGroup, messages: bucket.newMessages }],
                }));
              }
            }
          };
          await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        } else {
          for (const bucket of activeBuckets) {
            const chatLoops = openLoopsAll.filter((l) => l.provider === bucket.provider && l.chatId === bucket.chatId);
            proposalsToSave.push(...buildRuleProposals({
              radarItems: bucket.radarHits,
              openLoops: chatLoops,
              upcomingEvents: [],
              strictSelfOnly,
              threads: [{ provider: bucket.provider, connection: bucket.newMessages[0]?.connection || null, chatId: bucket.chatId, chatName: bucket.chatName, isGroup: bucket.isGroup, messages: bucket.newMessages }],
            }));
          }
        }

        // Evolve existing events in any remaining chats NOT already processed by per-chat AI buckets
        const remainingThreads = threads.filter((t) => !aiCoveredChatKeys.has(`${t.provider}:${t.chatId}`));
        const evolved = await evolveActiveProposals(remainingThreads, chosen?.tested ? chosen : null, { backupModel, lowReasoning });
        const evolvedById = new Map(evolved.map((proposal) => [proposal.id, proposal]));
        for (const proposal of existingOpen) {
          if (evolvedById.has(proposal.id)) Object.assign(proposal, evolvedById.get(proposal.id));
        }

        const modelError = modelErrors.join('；');
        const failoverText = [...failoverNotes].join('；');
        if (chosen?.tested) {
          const createdTitles = proposalsToSave.filter((x) => !x.mergeIntoId).map((x) => x.title);
          const mergedTitles = proposalsToSave.filter((x) => !!x.mergeIntoId).map((x) => x.title);
          setStage(3, {
            state: modelError ? 'error' : 'ok',
            detail: modelError
              ? `${modelError}（已按单会话规则降级）`
              : `模型「${chosen.name || chosen.label || chosen.model}」逐群隔离研判 ${activeBuckets.length} 个会话（${analyzedMessagesCount} 条新消息）：新建 ${createdTitles.length} 项 · 增量续接 ${mergedTitles.length} 项 · 过滤噪音 ${ignoredNoiseCount} 条${failoverText ? `｜容灾：${failoverText}` : ''}`,
            created: createdTitles.slice(0, 8),
            merged: mergedTitles.slice(0, 8),
            dropped: droppedByAi.slice(0, 8),
          });
        } else {
          setStage(3, { state: 'warn', detail: '未配置已测试通过的默认 AI 模型，仅使用单会话收紧规则处理增量消息。' });
        }

        trace.progressPct = 88;
        trace.currentStepIndex = 4;
        setStage(4, { state: 'running', detail: '正在冻结原标题并增量追加时间线…' });
        emitTraceUpdate();

        const digestTitle = `${dayKey} 单会话增量事件概览`;
        const digestMarkdown = chosen?.tested
          ? `已完成 ${activeBuckets.length} 个活跃会话的严格单群隔离增量研判（共 ${newMsgCount} 条新消息）。`
          : `已按单会话增量扫描 ${activeBuckets.length} 个活跃会话，建议在「设置 → AI 能力」配置模型以开启语义守门。`;

        // Strict single-chat consolidation only when heuristic fallback produced items
        const dedupedCandidates = usedModelAny && !modelError ? proposalsToSave : consolidateSimilarMatters(proposalsToSave);

        const trulyNew = [];
        let mergedIntoExisting = 0;
        for (const cand of dedupedCandidates) {
          let match = null;
          if (cand.mergeIntoId) {
            match = existingOpen.find((ex) => ex.id === cand.mergeIntoId && shareChatIdentity(ex, cand)) || null;
          } else if (usedModelAny) {
            match = existingOpen.find((ex) => (cand.dedupKey && ex.dedupKey === cand.dedupKey) || shareExactEvidence(ex, cand)) || null;
          } else {
            match = existingOpen.find((ex) => areMattersSimilar(ex, cand)) || null;
          }
          if (match) {
            const merged = mergeTwoMatters(match, cand);
            const addedCount = timelineAdditions(match.evidence, cand.evidence).length;
            const nextStatus = cand.status === 'auto_resolved' && completable.has(match.status)
              ? 'auto_resolved'
              : (cand.status === 'progressing' && match.status === 'pending' ? 'progressing' : match.status);
            const noteChanged = merged.payload?.resolutionNote && merged.payload.resolutionNote !== match.payload?.resolutionNote;
            if (addedCount || nextStatus !== match.status || noteChanged) {
              const nextPayload = { ...(merged.payload || {}) };
              if (addedCount && !nextPayload.resolutionNote) {
                nextPayload.resolutionNote = `时间线末尾新增 ${addedCount} 条新消息进展`;
              }
              // Strictly preserve original title & summary on existing events!
              const updated = await saveProposalProgress(match, {
                status: nextStatus,
                payload: nextPayload,
                evidence: merged.evidence,
                messageUpdateIncrement: addedCount || 1,
              }, '[ChatsHub 追加]');
              if (updated) {
                mergedIntoExisting++;
                Object.assign(match, updated);
              }
            }
            continue;
          }
          trulyNew.push(cand);
        }

        const { inserted } = await assistantStore.upsertProposals(trulyNew);
        const autoExecuted = await applyAutoPolicies(inserted);

        setStage(4, {
          state: (inserted.length || mergedIntoExisting || evolved.length) ? 'ok' : 'skip',
          detail: `新建待确认 ${inserted.length} 条 · 原事件末尾追加更新 ${mergedIntoExisting + evolved.length} 条（原标题与原描述已锁定不变）`,
        });
        setStage(5, {
          state: autoExecuted.length ? 'ok' : 'skip',
          detail: autoExecuted.length
            ? `已自动直写外部应用 ${autoExecuted.length} 条：${autoExecuted.map((x) => x.title).join('、').slice(0, 100)}`
            : (inserted.length ? '新条目保留在「待确认」，等待你审核后写入外部应用。' : '无需要外部同步的新增事项。'),
        });

        await assistantStore.saveBriefing({
          dayKey,
          title: digestTitle,
          digestMarkdown,
          highlights: inserted.slice(0, 5).map((p) => p.title),
          stats: {
            threadsScanned: activeBuckets.length,
            evolvedCount: evolved.length + mergedIntoExisting,
            newProposals: inserted.length,
            autoExecuted: autoExecuted.length,
            usedModel: usedModelAny,
          },
        });
        // Save per-chat watermark checkpoints for every AI-verified chat even if another chat failed
        if (chosen?.tested && succeededBuckets.length) {
          await Promise.all(
            succeededBuckets
              .filter((b) => Number(b.latestTs || 0) > 0)
              .map((b) => assistantStore.setWatermark(chatWatermarkKey(b.provider, b.chatId), b.latestTs)),
          );
        }
        const completedMaxTs = Math.max(
          latestItemTs,
          ...succeededBuckets.map((b) => Number(b.latestTs || 0)),
          ...chatWatermarks.values(),
        );
        if (completedMaxTs > watermark && !modelError) {
          await assistantStore.setWatermark('proactive_last_ts_v3', completedMaxTs);
          lastWatermarkTs = completedMaxTs;
        }

        lastCycleAt = Date.now();
        lastError = modelError || '';
        trace.finishedAt = lastCycleAt;
        trace.progressPct = 100;
        trace.currentStepIndex = 6;
        trace.status = modelError ? 'degraded' : 'ok';
        trace.summaryText = modelError
          ? `降级完成：${modelError}（规则补充 ${inserted.length} 条）`
          : `隔离研判 ${activeBuckets.length} 会话｜${newMsgCount} 条新消息 → 新建 ${inserted.length} · 末尾追加 ${mergedIntoExisting + evolved.length} · 过滤 ${ignoredNoiseCount}`;

        traceBuffer.unshift(trace);
        if (traceBuffer.length > 20) traceBuffer = traceBuffer.slice(0, 20);
        runningTrace = null;
        await assistantStore?.saveTrace?.(trace).catch(() => {});

        const snapshot = await getWorkspaceState();
        notify?.({ type: 'updated', insertedCount: inserted.length, evolvedCount: evolved.length + mergedIntoExisting, autoExecutedCount: autoExecuted.length, snapshot, traceState: getTraceState() });
        return { ok: true, usedModel: usedModelAny, insertedCount: inserted.length, evolvedCount: evolved.length + mergedIntoExisting, autoExecutedCount: autoExecuted.length, snapshot, trace };
      } catch (err) {
        const msg = err?.message || '后台分析周期执行失败';
        lastCycleAt = Date.now();
        lastError = msg;
        trace.finishedAt = lastCycleAt;
        trace.status = 'error';
        trace.summaryText = `执行失败：${msg}`;
        const badIdx = trace.stages.findIndex((s) => s.state === 'running' || s.state === 'pending');
        if (badIdx >= 0) setStage(badIdx, { state: 'error', detail: msg });
        traceBuffer.unshift(trace);
        if (traceBuffer.length > 20) traceBuffer = traceBuffer.slice(0, 20);
        runningTrace = null;
        await assistantStore?.saveTrace?.(trace).catch(() => {});
        emitTraceUpdate();
        throw err;
      }
    })();
    try {
      return await inflight;
    } finally {
      inflight = null;
    }
  }

  async function reanalyzeProposal(id, { instruction = '', title, summary, startIso, dueIso, modelId } = {}) {
    const prop = await assistantStore.getProposal(id);
    if (!prop) throw new Error('找不到该事件。');
    const nextPayload = { ...(prop.payload || {}) };
    if (typeof title === 'string' && title.trim()) nextPayload.title = title.trim().slice(0, 200);
    if (typeof startIso === 'string') {
      nextPayload.startIso = startIso;
      const ms = Date.parse(startIso);
      if (Number.isFinite(ms)) nextPayload.endIso = new Date(ms + 3600_000).toISOString();
    }
    if (typeof dueIso === 'string') nextPayload.dueIso = dueIso;

    let nextTitle = typeof title === 'string' && title.trim() ? title.trim().slice(0, 200) : prop.title;
    let nextSummary = typeof summary === 'string' && summary.trim() ? summary.trim().slice(0, 800) : prop.summary;
    let timeline = prop.evidence || [];
    let nextStatus = prop.status;

    const cleanInst = String(instruction || '').trim().slice(0, 400);
    if (cleanInst) {
      // Pull fresh cross-platform evidence matching event + user instruction
      if (searchIndex?.searchAcross) {
        const terms = extractSearchTerms(`${nextTitle} ${cleanInst}`).slice(0, 3);
        const extra = [];
        for (const t of terms) {
          const hits = await searchIndex.searchAcross({ q: t, limit: 10 }).catch(() => null);
          for (const h of hits?.results || []) {
            if (!isBlacklisted(h.provider, h.chatId)) extra.push({ ...h, text: h.text || h.body });
          }
        }
        if (extra.length) timeline = normalizeTimeline([...timeline, ...extra]);
      }

      const route = resolveAssistantRoute(modelId);
      const chosen = route.primary;
      if (!chosen?.tested) throw new Error('请先在「设置 → AI 能力」测试并选择默认模型后执行重分析。');

      const prompt = '你是 ChatsHub 事件分析幕僚。请结合原有事件时间线、新增跨平台索引证据以及用户的最新补充指示，重新给出严谨分析结论、状态判断与最新进展备注。只返回 JSON：{"title":"事件标题","status":"pending|progressing|resolved","analysisReason":"更新后的判断理由与关联依据","summary":"更新后的全局结论与建议","outcomeNote":"最新进展备注"}。';
      const reRes = await askModelWithFallback({
        primary: chosen,
        backup: route.backup,
        getKey: (rec) => modelStore.credentials(rec),
        instruction: prompt,
        data: {
          customPrompt: connectors?.status?.()?.customPrompt || '',
          currentEvent: { title: nextTitle, summary: nextSummary, status: prop.status },
          userDirective: cleanInst,
          timeline: timeline.map((e) => ({ platform: e.provider, chat: e.chatName, sender: e.sender, time: e.timestamp ? new Date(e.timestamp * 1000).toISOString().slice(0, 16) : '', text: e.text })),
        },
        options: { instructionOnly: true, stream: true, timeoutMs: 120000, idleTimeoutMs: 60000, reasoningEffort: route.policy?.lowReasoning !== false ? 'low' : null, retryOnTimeout: 1 },
      });
      const raw = reRes.text;
      let parsed = null;
      try { parsed = JSON.parse(extractJsonObjectText(raw)); } catch { parsed = null; }
      if (!parsed) throw new Error('模型未能返回有效分析结果，请重试。');
      if (typeof parsed.title === 'string' && parsed.title.trim()) {
        nextTitle = parsed.title.trim().slice(0, 200);
        nextPayload.title = nextTitle;
      }
      if (typeof parsed.summary === 'string' && parsed.summary.trim()) nextSummary = parsed.summary.trim().slice(0, 2400);
      if (typeof parsed.analysisReason === 'string' && parsed.analysisReason.trim()) nextPayload.analysisReason = parsed.analysisReason.trim().slice(0, 1200);
      if (typeof parsed.outcomeNote === 'string' && parsed.outcomeNote.trim()) nextPayload.resolutionNote = parsed.outcomeNote.trim().slice(0, 600);
      if (['pending', 'progressing', 'resolved'].includes(parsed.status)) {
        nextStatus = parsed.status === 'resolved' ? 'auto_resolved' : parsed.status;
      }
    }

    const updated = await saveProposalProgress(prop, {
      status: nextStatus,
      title: nextTitle,
      summary: nextSummary,
      payload: nextPayload,
      evidence: timeline,
    });
    notify?.({ type: 'proposal-updated', proposal: updated });
    return { ok: true, proposal: updated };
  }

  async function approveProposal(id, overrides = {}) {
    const prop = await assistantStore.getProposal(id);
    if (!prop) throw new Error('找不到该事件。');
    const nextPayload = { ...(prop.payload || {}) };
    if (overrides.title) nextPayload.title = overrides.title;
    if (overrides.startIso) nextPayload.startIso = overrides.startIso;
    if (overrides.endIso) nextPayload.endIso = overrides.endIso;
    if (overrides.dueIso) nextPayload.dueIso = overrides.dueIso;
    const externalRef = await connectors.execute({ ...prop, payload: nextPayload }, overrides);
    const updated = await assistantStore.updateProposal(id, {
      status: 'approved',
      title: overrides.title || prop.title,
      summary: overrides.summary || prop.summary,
      payload: nextPayload,
      externalRef,
    });
    notify?.({ type: 'proposal-updated', proposal: updated });
    return { ok: true, proposal: updated };
  }

  async function resolveProposal(id, note = '') {
    const prop = await assistantStore.getProposal(id);
    if (!prop) throw new Error('找不到该事件。');
    const nextPayload = { ...(prop.payload || {}), resolutionNote: note || '已由你手动标记完成' };
    const updated = prop.status === 'auto_resolved' ? await syncCompletion(prop)
      : await saveProposalProgress(prop, { status: 'auto_resolved', payload: nextPayload });
    notify?.({ type: 'proposal-updated', proposal: updated });
    return { ok: true, proposal: updated };
  }

  async function undoProposal(id) {
    const prop = await assistantStore.getProposal(id);
    if (!prop) throw new Error('找不到该事件。');
    if (prop.externalRef) await connectors.undo(prop.externalRef);
    const updated = await assistantStore.updateProposal(id, { status: 'pending', externalRef: null, payload: { ...prop.payload, completionSyncPending: false } });
    notify?.({ type: 'proposal-updated', proposal: updated });
    return { ok: true, proposal: updated };
  }

  async function dismissProposal(id, { reason = '', blacklistChat = false } = {}) {
    const prop = await assistantStore.getProposal(id);
    if (!prop) throw new Error('找不到该事件。');
    await assistantStore.recordIgnoredPattern({ title: prop.title, reason: reason || prop.payload?.analysisReason || '' });
    if (blacklistChat) {
      const seen = new Set();
      for (const ev of prop.evidence || []) {
        if (!ev.provider || !ev.chatId) continue;
        const k = `${ev.provider}:${ev.chatId}`;
        if (seen.has(k)) continue;
        seen.add(k);
        connectors?.updatePreferences?.({ blacklistAdd: { provider: ev.provider, chatId: ev.chatId, chatName: ev.chatName } });
      }
      await dismissProposalsForChats([...seen]);
    }
    const updated = await assistantStore.updateProposal(id, { status: 'dismissed' });
    notify?.({ type: 'proposal-updated', proposal: updated });
    return { ok: true, proposal: updated, connectors: connectors?.status?.() };
  }

  async function dismissProposalsForChats(keys = []) {
    if (!keys.length) return;
    const keySet = new Set(keys);
    const allOpen = await assistantStore.listProposals({ status: 'pending', limit: 200 });
    for (const p of allOpen) {
      if ((p.evidence || []).some((e) => keySet.has(`${e.provider}:${e.chatId}`))) {
        await assistantStore.updateProposal(p.id, { status: 'dismissed' });
      }
    }
  }

  async function detachEvidenceItem(id, { itemId, provider = '', chatId = '', splitToNew = false } = {}) {
    const prop = await assistantStore.getProposal(id);
    if (!prop) throw new Error('找不到该事件。');
    const evidence = Array.isArray(prop.evidence) ? prop.evidence : [];
    const targetIdx = evidence.findIndex((e) =>
      String(e.id) === String(itemId)
      && (!provider || e.provider === provider)
      && (!chatId || String(e.chatId) === String(chatId)),
    );
    if (targetIdx < 0) throw new Error('未找到要移出的时间线消息。');
    if (evidence.length <= 1) {
      throw new Error('当前事件仅剩 1 条原始消息，若不相关请直接使用“忽略”或“删除”。');
    }
    const [removed] = evidence.slice(targetIdx, targetIdx + 1);
    const remaining = normalizeTimeline([...evidence.slice(0, targetIdx), ...evidence.slice(targetIdx + 1)]);
    const updated = await assistantStore.updateProposal(id, { evidence: remaining });

    let created = null;
    if (splitToNew && removed) {
      const topic = synthesizeTopicPhrase(removed.text || '', '独立待办事项');
      const platName = removed.provider === 'wechat' ? '微信' : 'WhatsApp';
      const { inserted } = await assistantStore.upsertProposals([{
        dedupKey: `split:${removed.provider}:${removed.chatId}:${removed.id}:${Date.now()}`,
        kind: 'reminder_todo',
        confidence: 0.8,
        title: `跟进「${removed.chatName || '会话'}」：${topic}`,
        summary: `从原事件中独立拆分出来的关注条目，来源${platName}「${removed.chatName}」（${removed.sender}）。请结合下方原始消息确认具体处理方式。`,
        payload: {
          title: `[${removed.chatName || platName}] ${topic}`,
          analysisReason: '由你手动从关联时间线中拆出为独立待办事项。',
          dueIso: new Date(Date.now() + 4 * 3600_000).toISOString(),
          targetConnector: 'reminders',
        },
        evidence: normalizeTimeline([removed]),
      }]);
      created = inserted[0] || null;
    }

    notify?.({ type: 'proposal-updated', proposal: updated, splitProposal: created });
    return { ok: true, proposal: updated, created };
  }

  async function deleteProposal(id) {
    const prop = await assistantStore.getProposal(id);
    if (!prop) throw new Error('找不到该事件。');
    if (prop.externalRef) {
      await connectors?.undo?.(prop.externalRef).catch(() => {});
    }
    await assistantStore.deleteProposal(id);
    notify?.({ type: 'proposal-deleted', id });
    return { ok: true, id };
  }

  async function getWorkspaceState() {
    await ensureTracesHydrated();
    const [proposals, briefings, progressing] = await Promise.all([
      assistantStore.listProposals({ status: 'all', limit: 150 }),
      assistantStore.listBriefings(7),
      assistantStore.countProgressingProposals(),
    ]);
    return {
      ok: true,
      connectors: connectors.status(),
      proposals,
      briefings,
      traceState: getTraceState(),
      counts: {
        pending: proposals.filter((p) => p.status === 'pending').length,
        progressing,
        done: proposals.filter((p) => ['auto_resolved', 'dismissed'].includes(p.status)).length,
        openLoops: proposals.filter((p) => ['pending', 'progressing'].includes(p.status) && p.kind === 'open_loop').length,
        conflicts: proposals.filter((p) => ['pending', 'progressing'].includes(p.status) && p.kind === 'conflict_alert').length,
      },
    };
  }

  function scheduleLiveCheck(delayMs = 18_000, meta = {}) {
    if (meta?.provider) {
      recordSourceSignal(meta);
      if (meta.provider === 'wechat' || meta.provider === 'whatsapp') pendingProviders.add(meta.provider);
    }
    if (!connectors?.status?.()?.autopilot) return;
    if (liveDebounceTimer) clearTimeout(liveDebounceTimer);
    const now = Date.now();
    const wait = Math.max(500, Number(delayMs) || 18_000);
    const triggerTag = pendingProviders.has('wechat') && pendingProviders.has('whatsapp')
      ? 'live:both'
      : (meta?.provider ? `live:${meta.provider}` : (meta?.trigger || 'live'));
    pendingTrigger = {
      scheduledAt: now,
      fireAt: now + wait,
      trigger: triggerTag,
      provider: meta?.provider || '',
      chatName: meta?.chatName || '',
      reason: meta?.reason || '消息变动防抖队列',
    };
    emitTraceUpdate();
    liveDebounceTimer = setTimeout(() => {
      liveDebounceTimer = null;
      pendingTrigger = null;
      const firedTag = pendingProviders.has('wechat') && pendingProviders.has('whatsapp') ? 'live:both' : triggerTag;
      pendingProviders.clear();
      if (connectors?.status?.()?.autopilot) {
        void runCycle({ days: 3, force: false, trigger: firedTag }).catch(() => {});
      }
    }, wait);
    liveDebounceTimer.unref?.();
  }

  function startAutopilot() {
    stopAutopilot();
    const prefs = connectors.status();
    if (!prefs.autopilot) return;
    const ms = Math.max(10, prefs.autoIntervalMinutes || 30) * 60_000;
    timer = setInterval(() => {
      if (connectors.status().autopilot) {
        void runCycle({ days: 3, force: false, trigger: 'interval' }).catch(() => {});
      }
    }, ms);
    timer.unref?.();
  }

  function stopAutopilot() {
    if (timer) { clearInterval(timer); timer = null; }
    if (liveDebounceTimer) { clearTimeout(liveDebounceTimer); liveDebounceTimer = null; }
    pendingTrigger = null;
    pendingProviders.clear();
  }

  return {
    runCycle,
    evolveActiveProposals,
    reanalyzeProposal,
    approveProposal,
    resolveProposal,
    undoProposal,
    dismissProposal,
    detachEvidenceItem,
    deleteProposal,
    getWorkspaceState,
    getTraceState: async () => {
      await ensureTracesHydrated();
      return getTraceState();
    },
    recordSourceSignal,
    scheduleLiveCheck,
    startAutopilot,
    stopAutopilot,
    detectOpenLoopsFromThreads,
    buildRuleProposals,
  };
}

module.exports = {
  localDayKey,
  parseRelativeSchedule,
  isBanterNoise,
  extractMatterTokens,
  areMattersSimilar,
  consolidateSimilarMatters,
  appendEvidenceChronologically,
  shareChatIdentity,
  wantsStrictSelfRelevance,
  normalizeTimeline,
  decodeGatekeeperResponse,
  chunkBucketForModel,
  detectOpenLoopsFromThreads,
  buildRuleProposals,
  createProactiveEngine,
};
