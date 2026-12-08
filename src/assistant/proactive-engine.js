'use strict';

const { createHash } = require('node:crypto');
const { askModel } = require('../summary/summary-models');
const { extractSearchTerms } = require('../summary/ai-assistant');
const { scanRadar } = require('../summary/radar');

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

function areMattersSimilar(a, b) {
  if (!a || !b) return false;
  if (a.dedupKey && b.dedupKey && a.dedupKey === b.dedupKey) return true;
  if (shareExactEvidence(a, b)) return true;

  // Never merge two calendar events scheduled more than 2 hours apart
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
  if (minTitle > 0 && ((strongEntityMatch && titleInter >= 2) || (titleInter >= 3 && (titleInter / minTitle) >= 0.55))) {
    return true;
  }

  const tokA = extractMatterTokens(`${a.title || ''} ${a.summary || ''}`);
  const tokB = extractMatterTokens(`${b.title || ''} ${b.summary || ''}`);
  if (!tokA.size || !tokB.size) return false;

  let inter = 0;
  let strongBodyEntity = false;
  for (const t of tokA) {
    if (tokB.has(t)) {
      inter++;
      if (/[a-z]/.test(t)) strongBodyEntity = true;
    }
  }
  const overlapCoeff = inter / Math.min(tokA.size, tokB.size);
  if (strongBodyEntity && inter >= 3 && overlapCoeff >= 0.5) return true;
  return inter >= 5 && overlapCoeff >= 0.62;
}

function mergeTwoMatters(base, incoming) {
  const timeline = normalizeTimeline([...(base.evidence || []), ...(incoming.evidence || [])]);
  const preferIncomingSummary = String(incoming.summary || '').length > String(base.summary || '').length + 12;
  const preferIncomingTitle = incoming.title && incoming.payload?.aiSynthesized && !base.payload?.aiSynthesized;
  const basePayload = base.payload && typeof base.payload === 'object' ? base.payload : {};
  const inPayload = incoming.payload && typeof incoming.payload === 'object' ? incoming.payload : {};
  return {
    ...base,
    title: preferIncomingTitle ? incoming.title : base.title,
    confidence: Math.max(Number(base.confidence || 0.75), Number(incoming.confidence || 0.75)),
    summary: preferIncomingSummary ? incoming.summary : base.summary,
    payload: {
      ...basePayload,
      ...(!basePayload.startIso && inPayload.startIso ? { startIso: inPayload.startIso, endIso: inPayload.endIso } : {}),
      ...(!basePayload.dueIso && inPayload.dueIso ? { dueIso: inPayload.dueIso } : {}),
      analysisReason: String(inPayload.analysisReason || '').length > String(basePayload.analysisReason || '').length
        ? inPayload.analysisReason
        : basePayload.analysisReason,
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

function buildRuleProposals({ radarItems = [], openLoops = [], upcomingEvents = [], threads = [] }) {
  const out = [];
  const threadByChat = new Map(threads.map((t) => [`${t.provider}:${t.chatId}`, t]));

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
  '你是 ChatsHub 的高级个人事件分析引擎（严苛守门员 + 跨平台关联大脑）。',
  '你会收到：【用户的自定义关注范围与要求】、【当前已存在的开放事件轻量目录 existingOpenEvents】、【近期用户曾手动忽略的噪音案例】、【未来24小时日历】以及【按时间线整理的微信+WhatsApp跨源消息池（均带唯一 ref 编号）】。',
  '你的核心职责：',
  '1. **噪音零容忍（Gatekeeper 判定）**：任何群内打趣、起哄、@我开玩笑、抢红包、外卖拼单、日常问候、无明确动作要求的闲聊，必须直接丢弃！绝对不要为了凑数而把玩笑话当待办！',
  '2. **严格单主题隔离，严禁把不相关的事混并**：每条事件只能对应同一件真实具体的事项。若微信/WhatsApp 中存在多个不同主题的待办或日程，必须分别拆开；绝不允许仅仅因为"同一天"、"同一个群"、"都说今天下午"就把两件无关事情塞进同一条事件的 refs！每一条填入 refs 的消息都必须与该事件直接相关。',
  '3. **跨周期 & 跨数据源智能合并（结合 existingOpenEvents）**：请先检查 existingOpenEvents 目录。如果本轮新消息与某个已有事件推进的是**完全同一件事**（哪怕沟通从微信转到了 WhatsApp 另一个群），请把 `"mergeIntoId"` 设为对应已有事件的 `id`（不要新开重复事件），并在 `refs` 里列出相关新消息 ref，同时重写融合后的完整标题、研判结论、最新进展备注 `outcomeNote` 与状态（若已完成可设为 `"resolved"`）。若属于全新事项，则设 `"mergeIntoId": null`。',
  '4. **标题与描述必须是提炼总结，不能堆砌原话片段**：',
  '   - `title` 必须是 AI 提炼后的明确动作/事项标题（例如："完成客户 A 合同盖章并确认周五复核会议"），严禁直接截取原话或使用"[群名] 张三：明天..."这类原文拼接。',
  '   - `analysisReason` 完整写明为何认定为有效待办/日程以及具体的跨源证据脉络（不截取省略）。',
  '   - `summary` 是结合下方时间线所有原始信息后形成的完整研判概述、当前卡点与可执行建议（下方时间线才是原始聊天，上方不要再重复粘贴碎片原话）。',
  '5. 只依据真实存在的 refs 编号提炼事实，绝不编造对话或时间。',
  '6. 支持 kind：calendar_event（日程）、reminder_todo（待办跟进）、open_loop（未闭环承诺）、conflict_alert（跨群/跨平台结论或排期冲突）、meeting_briefing（会前准备）、note_digest（重要文件发票或方案拍板归档）。',
  '7. 只返回合法 JSON（无 markdown 代码块）。若有明确被你判断为闲聊/噪点而丢弃的关键消息（尤其是群内 @我 但属于玩笑/无实质要求的消息），可简要列入 dropped 方便用户溯源：',
  '{"ignoredNoiseCount":0,"dropped":[{"ref":4,"reason":"群内玩笑闲聊，非实际待办"}],"digestTitle":"今日跨平台事件概览","digestMarkdown":"两三句精准客观的今日核心局势汇报","events":[{"mergeIntoId":null,"kind":"reminder_todo","topicKey":"project-v2-release","confidence":0.9,"status":"pending","title":"提炼后的明确事项标题","analysisReason":"完整研判依据与跨源证据说明","summary":"综合提炼后的完整事件描述、当前卡点与建议下一步动作","outcomeNote":"当前最新进展备注（如有）","refs":[1,2,3],"payload":{"title":"写入外部应用的精简标题","startIso":"","dueIso":"","conflictA":"","conflictB":"","targetConnector":"reminders"}}]}',
].join('\n');

const EVOLUTION_INSTRUCTION = [
  '你是 ChatsHub 的事件状态追踪器。请基于【既有事件记录（含旧摘要与历史时间线）】以及【刚刚新增的相关消息】重新评估该事件的最新状态。',
  '请输出提炼更新后的完整真实进展（不要截断原话拼凑，直接给出综合结论）：',
  '- 若新消息表明此事仍在讨论推进（如改了时间、补充了资料、指定了新负责人），将 status 设为 "progressing"（或保持 "pending"），更新完整 summary 和 outcomeNote（例如："15:20 李总确认改到周五下午3点"）。',
  '- 若新消息表明此事已经完成或双方达成完结共识（例如已发送文件、回复确认收到并结束讨论），将 status 设为 "resolved"，并在 outcomeNote 写明最终结果结论（例如："你已于 16:05 发送报价文件并获对方确认，事件已完结"）。',
  '只返回合法 JSON：{"status":"pending|progressing|resolved","title":"更新后的提炼标题(可不变)","analysisReason":"更新后的完整判断理由与依据","summary":"整合新进展后的完整全局结论与建议","outcomeNote":"简明进展/结果备注","startIso":"","dueIso":""}',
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
  const dropped = [];
  for (const drop of Array.isArray(parsed?.dropped) ? parsed.dropped.slice(0, 12) : []) {
    const idx = Number(drop?.ref);
    const ev = Number.isSafeInteger(idx) && idx >= 1 && idx <= evidence.length ? evidence[idx - 1] : null;
    if (!ev) continue;
    dropped.push({
      ref: idx,
      provider: ev.provider,
      chatName: ev.chatName,
      sender: ev.sender,
      snippet: String(ev.text || '').slice(0, 80),
      reason: String(drop.reason || 'AI 守门员判定为噪点/非待办').slice(0, 120),
    });
  }
  return {
    digestTitle: typeof parsed?.digestTitle === 'string' && parsed.digestTitle.trim() ? parsed.digestTitle.trim().slice(0, 120) : `${localDayKey()} 跨平台事件概览`,
    digestMarkdown: typeof parsed?.digestMarkdown === 'string' ? parsed.digestMarkdown.trim().slice(0, 6000) : '',
    ignoredNoiseCount: Number(parsed?.ignoredNoiseCount || dropped.length || 0),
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
  let traceBuffer = [];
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
        assistantStore?.getWatermark?.('proactive_last_ts_v2').catch(() => 0),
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
        const chatsRes = await wx.service.conversations('all', 0, { includeAvatars: false }).catch(() => null);
        for (const chat of (chatsRes?.chats || []).filter((c) => !c.lastMessageTime || c.lastMessageTime >= sinceTs)) {
          if (isBlacklisted('wechat', chat.id)) continue;
          if (threads.length >= maxChats) break;
          const res = await wx.service.messages(chat.id, 35, 0, { includeAvatars: false }).catch(() => null);
          if (res?.ok && res.messages?.length) {
            threads.push({
              provider: 'wechat',
              connection: wx.readyAt,
              chatId: chat.id,
              chatName: chat.name || chat.id,
              messages: res.messages.filter((m) => !m.timestamp || m.timestamp >= sinceTs),
            });
          }
        }
      } catch { /* ignore partial */ }
    }
    const wa = getWhatsapp?.();
    if (wa?.service) {
      try {
        const chatsRes = await wa.service.readChats('all', undefined, { preferCache: true, recentOnly: true }).catch(() => null);
        let waCount = 0;
        for (const chat of (chatsRes?.chats || []).filter((c) => !c.lastMessageTime || c.lastMessageTime >= sinceTs)) {
          if (isBlacklisted('whatsapp', chat.id)) continue;
          if (waCount >= maxChats) break;
          const res = await wa.service.readMessages(chat.id, 35, { recentOnly: true }).catch(() => null);
          if (res?.ok && res.messages?.length) {
            waCount++;
            threads.push({
              provider: 'whatsapp',
              connection: wa.readyAt,
              chatId: chat.id,
              chatName: chat.name || chat.id,
              messages: res.messages.filter((m) => !m.timestamp || m.timestamp >= sinceTs),
            });
          }
        }
      } catch { /* ignore partial */ }
    }
    return threads;
  }

  async function buildCrossSourcePool(threads = [], radarItems = []) {
    const raw = [];
    // Include chronological messages around every high-signal chat so AI sees full banter vs real context
    for (const thread of threads) {
      const sorted = [...(thread.messages || [])].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0)).slice(-16);
      for (const m of sorted) {
        const body = m.body || m.attachment?.name || m.filename || '';
        if (!String(body).trim()) continue;
        raw.push({
          id: m.id,
          provider: thread.provider,
          connection: thread.connection,
          chatId: thread.chatId,
          chatName: thread.chatName,
          sender: m.fromMe ? '我' : (m.senderName || '成员'),
          fromMe: !!m.fromMe,
          timestamp: m.timestamp,
          text: body,
        });
      }
    }

    // Force-include high-priority radar signals (especially @我 mentions) so they are never pushed out by noisy chats
    const priorityKeys = new Set();
    const highSignals = (radarItems || []).filter((r) => !isBlacklisted(r.provider, r.chatId) && (r.category === 'mentions' || r.priority >= 3));
    for (const r of highSignals.slice(0, 35)) {
      const k = `${r.provider || 'wechat'}:${r.chatId || ''}:${r.id}`;
      priorityKeys.add(k);
      raw.push({
        id: r.id,
        provider: r.provider || 'wechat',
        connection: r.connection || null,
        chatId: r.chatId || '',
        chatName: r.chatName || r.chatId || '会话',
        sender: r.fromMe ? '我' : (r.senderName || '成员'),
        fromMe: !!r.fromMe,
        timestamp: r.timestamp || 0,
        text: r.body || '',
      });
    }

    // Cross-source index linking: pull matching historical/sibling messages from the other platform
    if (searchIndex?.searchAcross) {
      const seedText = radarItems.slice(0, 10).map((r) => `${r.chatName} ${r.body}`).join(' ');
      const terms = extractSearchTerms(seedText).slice(0, 4);
      for (const term of terms) {
        const res = await searchIndex.searchAcross({ q: term, limit: 8 }).catch(() => null);
        for (const hit of res?.results || []) {
          if (hit.provider && hit.chatId && isBlacklisted(hit.provider, hit.chatId)) continue;
          raw.push({
            id: hit.id,
            provider: hit.provider || 'wechat',
            connection: hit.connection || null,
            chatId: hit.chatId || '',
            chatName: hit.chatName || hit.chatId || '会话',
            sender: hit.fromMe ? '我' : (hit.sender || hit.senderName || '成员'),
            fromMe: !!hit.fromMe,
            timestamp: hit.timestamp || 0,
            text: hit.text || hit.body || '',
          });
        }
      }
    }

    const deduped = normalizeTimeline(raw, 200);
    if (deduped.length <= 90) return deduped;
    const pinned = [];
    const rest = [];
    for (const item of deduped) {
      if (priorityKeys.has(`${item.provider}:${item.chatId}:${item.id}`)) pinned.push(item);
      else rest.push(item);
    }
    const keepRest = Math.max(0, 90 - pinned.length);
    return [...pinned, ...rest.slice(-keepRest)]
      .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
      .map((item, idx) => ({ ...item, ref: idx + 1 }));
  }

  async function evolveActiveProposals(threads = [], chosenModel = null) {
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

      const mergedTimeline = normalizeTimeline([...(prop.evidence || []), ...newMessages]);
      const nextPayload = { ...(prop.payload || {}) };
      let nextStatus = prop.status;
      let nextTitle = prop.title;
      let nextSummary = prop.summary;

      let aiUpdated = false;
      if (chosenModel?.tested) {
        try {
          const raw = await askModel(chosenModel, modelStore.credentials(chosenModel), EVOLUTION_INSTRUCTION, {
            customPrompt,
            existingEvent: { status: prop.status, title: prop.title, summary: prop.summary, outcomeNote: nextPayload.resolutionNote || '' },
            newMessages: newMessages.slice(0, 12),
          }, { instructionOnly: true });
          const parsed = JSON.parse(extractJsonObjectText(raw));
          if (parsed && ['pending', 'progressing', 'resolved'].includes(parsed.status)) {
            aiUpdated = true;
            if (['pending', 'progressing'].includes(prop.status)) {
              nextStatus = parsed.status === 'resolved' ? 'auto_resolved' : parsed.status;
            }
            if (typeof parsed.title === 'string' && parsed.title.trim()) nextTitle = parsed.title.trim().slice(0, 200);
            if (typeof parsed.summary === 'string' && parsed.summary.trim()) nextSummary = parsed.summary.trim().slice(0, 2400);
            if (typeof parsed.analysisReason === 'string' && parsed.analysisReason.trim()) nextPayload.analysisReason = parsed.analysisReason.trim().slice(0, 1200);
            if (typeof parsed.outcomeNote === 'string' && parsed.outcomeNote.trim()) nextPayload.resolutionNote = parsed.outcomeNote.trim().slice(0, 600);
            if (parsed.startIso) nextPayload.startIso = parsed.startIso;
            if (parsed.dueIso) nextPayload.dueIso = parsed.dueIso;
          }
        } catch { /* fallback below */ }
      }

      if (!aiUpdated) {
        const doneHit = newMessages.find((m) =>
          (m.fromMe && (RESOLVED_ME_RE.test(m.text) || !m.text.startsWith('[')))
          || RESOLVED_ANY_RE.test(m.text),
        );
        if (doneHit && ['pending', 'progressing'].includes(prop.status)) {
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

      const saved = await assistantStore.updateProposal(prop.id, {
        status: nextStatus,
        title: nextTitle,
        summary: nextSummary,
        payload: nextPayload,
        evidence: mergedTimeline,
      });
      if (saved) {
        updatedItems.push(saved);
        if (saved.externalRef && nextPayload.resolutionNote) {
          await connectors?.appendOutcomeNote?.(saved.externalRef, `[ChatsHub 更新] ${nextPayload.resolutionNote}`).catch(() => {});
        }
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
        const watermark = await assistantStore.getWatermark('proactive_last_ts_v2');
        lastWatermarkTs = Number(watermark || 0);

        const wxConnected = !!getWechat?.()?.service?.ready?.();
        const waConnected = !!getWhatsapp?.()?.service;
        setStage(0, {
          state: (wxConnected || waConnected) ? 'ok' : 'warn',
          detail: `微信 ${wxConnected ? '在线' : '离线'} · WhatsApp ${waConnected ? '在线' : '离线'}`,
        });

        const [rawRadar, threads, upcomingEvents, ignoredPatterns] = await Promise.all([
          scanRadar({ days, getWechat, getWhatsapp, maxChats: 18, isBlacklisted }),
          collectRecentThreads({ days, maxChats: 16 }),
          connectors?.readUpcomingCalendarEvents?.({ hours: 24 }).catch(() => []) || [],
          assistantStore.listIgnoredPatterns(10).catch(() => []),
        ]);

        const radarItems = (rawRadar.items || []).filter((i) => !isBlacklisted(i.provider, i.chatId));
        const modelsInfo = modelStore?.list?.() || { models: [], defaultId: '' };
        const chosen = modelStore?.get?.(modelsInfo.defaultId);

        const msgCount = threads.reduce((acc, t) => acc + (t.messages?.length || 0), 0);
        const latestItemTs = Math.max(0, ...radarItems.map((i) => i.timestamp || 0), ...threads.flatMap((t) => (t.messages || []).map((m) => m.timestamp || 0)));
        const briefingExists = !!await assistantStore.getBriefing(dayKey);
        const hasNewSignals = force || latestItemTs > watermark || !briefingExists;

        setStage(1, {
          state: hasNewSignals ? 'ok' : 'skip',
          detail: `扫描 ${threads.length} 个会话（${msgCount} 条消息），黑名单跳过 ${Number(rawRadar.skippedBlacklist || 0)} 个｜最新消息 ${latestItemTs ? new Date(latestItemTs * 1000).toLocaleTimeString('zh-CN', { hour12: false }) : '无'} vs 水位 ${watermark ? new Date(watermark * 1000).toLocaleTimeString('zh-CN', { hour12: false }) : '无'}`,
        });

        const mentionHits = radarItems.filter((r) => r.category === 'mentions');
        const todoHits = radarItems.filter((r) => r.category === 'todos');
        const docHits = radarItems.filter((r) => r.category === 'documents');
        const openLoops = detectOpenLoopsFromThreads(threads, nowSec);

        // If idle check found NO new messages (and not forced), skip gracefully WITHOUT polluting task history!
        if (!hasNewSignals) {
          const evolvedIdle = await evolveActiveProposals(threads, chosen?.tested ? chosen : null);
          lastCycleAt = Date.now();
          const tStr = new Date(lastCycleAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
          lastSkipNote = `${tStr} 例行检查：无新增消息${evolvedIdle.length ? `（更新已有事件 ${evolvedIdle.length} 条）` : ''}`;
          runningTrace = null;
          emitTraceUpdate();
          const snapshot = await getWorkspaceState();
          return { ok: true, skipped: true, usedModel: false, insertedCount: 0, evolvedCount: evolvedIdle.length, autoExecutedCount: 0, snapshot };
        }

        lastSkipNote = '';
        trace.progressPct = 38;
        trace.currentStepIndex = 2;
        trace.summaryText = `初筛命中 ${radarItems.length} 条信号（@我 ${mentionHits.length} / 待办 ${todoHits.length} / 附件 ${docHits.length}），准备进入 AI 研判…`;
        setStage(2, {
          state: (radarItems.length || openLoops.length) ? 'ok' : 'skip',
          detail: `初筛命中 ${radarItems.length} 条（@我 ${mentionHits.length} / 待办 ${todoHits.length} / 附件 ${docHits.length}），未闭环 ${openLoops.length} 条`,
          hits: [...mentionHits, ...todoHits.filter((x) => x.priority >= 4), ...docHits].slice(0, 8).map((r) => ({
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
          detail: chosen?.tested ? `正在准备跨源消息池并请求模型「${chosen.label || chosen.model}」…` : '未配置默认 AI 模型，准备走本地规则',
        });
        trace.progressPct = 55;
        trace.currentStepIndex = 3;
        emitTraceUpdate();

        // Step 1: Incrementally evolve existing open events with new messages
        const evolved = await evolveActiveProposals(threads, chosen?.tested ? chosen : null);

        const existingOpen = [
          ...await assistantStore.listProposals({ status: 'pending', limit: 100 }),
          ...await assistantStore.listProposals({ status: 'progressing', limit: 100 }),
          ...await assistantStore.listProposals({ status: 'approved', limit: 60 }),
          ...await assistantStore.listProposals({ status: 'auto_executed', limit: 60 }),
        ];
        const existingIdSet = new Set(existingOpen.map((p) => p.id));

        let proposalsToSave = [];
        let digestTitle = `${dayKey} 跨平台事件概览`;
        let digestMarkdown = '';
        let usedModel = false;
        let modelError = '';
        let droppedByAi = [];
        let ignoredNoiseCount = 0;
        let poolSize = 0;

        if (!chosen?.tested) {
          setStage(3, { state: 'warn', detail: '未配置已测试通过的默认 AI 模型，仅使用本地收紧规则兜底筛选。' });
        } else if (threads.length || radarItems.length || upcomingEvents.length) {
          try {
            const pool = await buildCrossSourcePool(threads, radarItems);
            poolSize = pool.length;
            if (pool.length) {
              trace.summaryText = `正在由模型「${chosen.label || chosen.model}」分析 ${pool.length} 条跨源消息（含 ${mentionHits.length} 条 @我）…`;
              setStage(3, { state: 'running', detail: `模型「${chosen.label || chosen.model}」正在研判 ${pool.length} 条跨源消息与 ${existingOpen.length} 条既有事件…` });
              emitTraceUpdate();

              const existingCatalog = existingOpen.slice(0, 24).map((p) => ({
                id: p.id,
                kind: p.kind,
                status: p.status,
                title: p.title,
                summary: String(p.summary || '').slice(0, 140),
                chats: [...new Set((p.evidence || []).map((e) => `${e.provider === 'wechat' ? '微信' : 'WA'}:${e.chatName}`))],
              }));
              const raw = await askModel(chosen, modelStore.credentials(chosen), GATEKEEPER_INSTRUCTION, {
                today: dayKey,
                userDirectives: connectors?.status?.()?.customPrompt || '',
                existingOpenEvents: existingCatalog,
                recentlyIgnoredByUser: ignoredPatterns.map((x) => `${x.title}${x.reason ? ` (${x.reason})` : ''}`),
                upcomingCalendarEvents: upcomingEvents.slice(0, 6),
                openLoopHints: openLoops.slice(0, 6).map((l) => ({ owner: l.loopOwner, chat: l.chatName, reason: l.reason, body: l.message.body })),
                crossSourceMessages: pool.map((e) => ({
                  ref: e.ref,
                  platform: e.provider === 'wechat' ? '微信' : 'WhatsApp',
                  chat: e.chatName,
                  sender: e.sender,
                  time: e.timestamp ? new Date(e.timestamp * 1000).toISOString().slice(0, 16) : '',
                  text: e.text,
                })),
              }, { instructionOnly: true });
              const aiOut = decodeGatekeeperResponse(raw, pool, existingIdSet);
              if (aiOut?.schemaMismatch) {
                modelError = '模型返回了旧版摘要格式（缺少 events 字段），已降级为本地规则引擎。';
              } else if (aiOut) {
                usedModel = true;
                digestTitle = aiOut.digestTitle;
                digestMarkdown = aiOut.digestMarkdown;
                proposalsToSave = aiOut.events;
                droppedByAi = aiOut.dropped || [];
                ignoredNoiseCount = aiOut.ignoredNoiseCount || droppedByAi.length;
              } else {
                modelError = 'AI 返回结果未能解析为有效事件 JSON，已降级为本地规则引擎。';
              }
            } else {
              setStage(3, { state: 'skip', detail: '过滤后跨源消息池为空，未触发 AI 调用。' });
            }
          } catch (err) {
            modelError = `AI 调用异常（${err?.message || '请求失败'}），已降级为本地规则。`;
          }
        }

        if (!usedModel) {
          proposalsToSave = buildRuleProposals({ radarItems, openLoops, upcomingEvents, threads });
        }

        if (chosen?.tested && (poolSize > 0 || modelError)) {
          const createdTitles = proposalsToSave.filter((x) => !x.mergeIntoId).map((x) => x.title);
          const mergedTitles = proposalsToSave.filter((x) => !!x.mergeIntoId).map((x) => x.title);
          setStage(3, {
            state: modelError ? 'error' : 'ok',
            detail: modelError
              ? modelError
              : `模型「${chosen.label || chosen.model}」完成 ${poolSize} 条跨源消息研判：新识别 ${createdTitles.length} 项、合并 ${mergedTitles.length} 项、过滤噪音 ${ignoredNoiseCount} 条`,
            created: createdTitles.slice(0, 8),
            merged: mergedTitles.slice(0, 8),
            dropped: droppedByAi.slice(0, 8),
          });
        }

        trace.progressPct = 85;
        trace.currentStepIndex = 4;
        setStage(4, { state: 'running', detail: '正在去重落库并分发状态…' });
        emitTraceUpdate();

        if (!digestMarkdown) {
          digestMarkdown = chosen?.tested
            ? `后台已实时检索微信与 WhatsApp 共 ${threads.length} 个活跃会话（${msgCount} 条近期消息），AI 守门员已过滤闲聊噪点。`
            : `已扫描 ${threads.length} 个活跃会话，建议在「设置 → AI 能力」配置模型以开启语义噪点过滤与跨平台深度关联。`;
        }

        // Only run heuristic text clustering on rule fallback; respect AI separation boundaries!
        const dedupedCandidates = usedModel ? proposalsToSave : consolidateSimilarMatters(proposalsToSave);

        const trulyNew = [];
        let mergedIntoExisting = 0;
        for (const cand of dedupedCandidates) {
          let match = null;
          if (cand.mergeIntoId) {
            match = existingOpen.find((ex) => ex.id === cand.mergeIntoId) || null;
          } else if (usedModel) {
            // Strict dedup only when AI explicitly decided this is a separate event
            match = existingOpen.find((ex) => (cand.dedupKey && ex.dedupKey === cand.dedupKey) || shareExactEvidence(ex, cand)) || null;
          } else {
            match = existingOpen.find((ex) => areMattersSimilar(ex, cand)) || null;
          }
          if (match) {
            const merged = mergeTwoMatters(match, cand);
            const grewTimeline = (merged.evidence?.length || 0) > (match.evidence?.length || 0);
            const nextStatus = cand.status === 'auto_resolved' && ['pending', 'progressing'].includes(match.status)
              ? 'auto_resolved'
              : (cand.status === 'progressing' && match.status === 'pending' ? 'progressing' : match.status);
            if (grewTimeline || merged.summary !== match.summary || merged.title !== match.title || nextStatus !== match.status) {
              const nextPayload = { ...(merged.payload || {}) };
              if (grewTimeline && !nextPayload.resolutionNote) {
                nextPayload.resolutionNote = `已关联补充 ${merged.evidence.length - (match.evidence?.length || 0)} 条新上下文对话`;
              }
              const updated = await assistantStore.updateProposal(match.id, {
                status: nextStatus,
                title: merged.title,
                summary: merged.summary,
                payload: nextPayload,
                evidence: merged.evidence,
              });
              if (updated) {
                mergedIntoExisting++;
                Object.assign(match, updated);
                if (updated.externalRef && (grewTimeline || nextPayload.resolutionNote)) {
                  await connectors?.appendOutcomeNote?.(updated.externalRef, `[ChatsHub 更新] ${nextPayload.resolutionNote || updated.summary.slice(0, 120)}`).catch(() => {});
                }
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
          detail: `新增待确认 ${inserted.length} 条 · 关联合并进既有事件 ${mergedIntoExisting} 条 · 增量进展追踪更新 ${evolved.length} 条`,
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
            threadsScanned: threads.length,
            evolvedCount: evolved.length + mergedIntoExisting,
            newProposals: inserted.length,
            autoExecuted: autoExecuted.length,
            usedModel,
          },
        });
        if (latestItemTs > watermark && !(chosen?.tested && modelError)) {
          await assistantStore.setWatermark('proactive_last_ts_v2', latestItemTs);
          lastWatermarkTs = latestItemTs;
        }

        lastCycleAt = Date.now();
        lastError = modelError || '';
        trace.finishedAt = lastCycleAt;
        trace.progressPct = 100;
        trace.currentStepIndex = 6;
        trace.status = modelError ? 'degraded' : 'ok';
        trace.summaryText = modelError
          ? `降级完成：${modelError}（规则补充 ${inserted.length} 条）`
          : `命中 ${radarItems.length} 信号 → 新增 ${inserted.length} · 合并 ${mergedIntoExisting} · 追踪 ${evolved.length} · 过滤噪音 ${ignoredNoiseCount}`;

        traceBuffer.unshift(trace);
        if (traceBuffer.length > 20) traceBuffer = traceBuffer.slice(0, 20);
        runningTrace = null;
        await assistantStore?.saveTrace?.(trace).catch(() => {});

        const snapshot = await getWorkspaceState();
        notify?.({ type: 'updated', insertedCount: inserted.length, evolvedCount: evolved.length + mergedIntoExisting, autoExecutedCount: autoExecuted.length, snapshot, traceState: getTraceState() });
        return { ok: true, usedModel, insertedCount: inserted.length, evolvedCount: evolved.length + mergedIntoExisting, autoExecutedCount: autoExecuted.length, snapshot, trace };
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

      const chosen = modelStore?.get?.(modelId);
      if (!chosen?.tested) throw new Error('请先在「设置 → AI 能力」测试并选择默认模型后执行重分析。');

      const prompt = '你是 ChatsHub 事件分析幕僚。请结合原有事件时间线、新增跨平台索引证据以及用户的最新补充指示，重新给出严谨分析结论、状态判断与最新进展备注。只返回 JSON：{"title":"事件标题","status":"pending|progressing|resolved","analysisReason":"更新后的判断理由与关联依据","summary":"更新后的全局结论与建议","outcomeNote":"最新进展备注"}。';
      const raw = await askModel(chosen, modelStore.credentials(chosen), prompt, {
        customPrompt: connectors?.status?.()?.customPrompt || '',
        currentEvent: { title: nextTitle, summary: nextSummary, status: prop.status },
        userDirective: cleanInst,
        timeline: timeline.map((e) => ({ platform: e.provider, chat: e.chatName, sender: e.sender, time: e.timestamp ? new Date(e.timestamp * 1000).toISOString().slice(0, 16) : '', text: e.text })),
      }, { instructionOnly: true });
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

    const updated = await assistantStore.updateProposal(id, {
      status: nextStatus,
      title: nextTitle,
      summary: nextSummary,
      payload: nextPayload,
      evidence: timeline,
    });
    if (updated?.externalRef && nextPayload.resolutionNote) {
      await connectors?.appendOutcomeNote?.(updated.externalRef, `[ChatsHub 更新] ${nextPayload.resolutionNote}`).catch(() => {});
    }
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
    const nextPayload = { ...(prop.payload || {}), resolutionNote: note || prop.payload?.resolutionNote || '已由你手动标记完成' };
    const updated = await assistantStore.updateProposal(id, { status: 'auto_resolved', payload: nextPayload });
    if (updated?.externalRef && note) {
      await connectors?.appendOutcomeNote?.(updated.externalRef, `[已完成] ${note}`).catch(() => {});
    }
    notify?.({ type: 'proposal-updated', proposal: updated });
    return { ok: true, proposal: updated };
  }

  async function undoProposal(id) {
    const prop = await assistantStore.getProposal(id);
    if (!prop) throw new Error('找不到该事件。');
    if (prop.externalRef) await connectors.undo(prop.externalRef);
    const updated = await assistantStore.updateProposal(id, { status: 'pending', externalRef: null });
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
    const [proposals, briefings] = await Promise.all([
      assistantStore.listProposals({ status: 'all', limit: 150 }),
      assistantStore.listBriefings(7),
    ]);
    return {
      ok: true,
      connectors: connectors.status(),
      proposals,
      briefings,
      traceState: getTraceState(),
      counts: {
        pending: proposals.filter((p) => p.status === 'pending').length,
        progressing: proposals.filter((p) => p.status === 'progressing').length,
        done: proposals.filter((p) => ['approved', 'auto_executed', 'auto_resolved', 'dismissed'].includes(p.status)).length,
        openLoops: proposals.filter((p) => ['pending', 'progressing'].includes(p.status) && p.kind === 'open_loop').length,
        conflicts: proposals.filter((p) => ['pending', 'progressing'].includes(p.status) && p.kind === 'conflict_alert').length,
      },
    };
  }

  function scheduleLiveCheck(delayMs = 18_000, meta = {}) {
    if (meta?.provider) recordSourceSignal(meta);
    if (!connectors?.status?.()?.autopilot) return;
    if (liveDebounceTimer) clearTimeout(liveDebounceTimer);
    const now = Date.now();
    const wait = Math.max(500, Number(delayMs) || 18_000);
    const triggerTag = meta?.provider ? `live:${meta.provider}` : (meta?.trigger || 'live');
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
      if (connectors?.status?.()?.autopilot) {
        void runCycle({ days: 3, force: false, trigger: triggerTag }).catch(() => {});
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
  normalizeTimeline,
  decodeGatekeeperResponse,
  detectOpenLoopsFromThreads,
  buildRuleProposals,
  createProactiveEngine,
};
