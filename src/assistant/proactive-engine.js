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
]);

function extractMatterTokens(text) {
  const clean = String(text || '').toLowerCase();
  const tokens = new Set();
  for (const m of clean.matchAll(/[a-z0-9][a-z0-9._-]{1,23}/g)) {
    const tok = m[0].replace(/[._-]+$/, '');
    if (tok.length >= 2 && !MATTER_STOP_WORDS.has(tok)) tokens.add(tok);
  }
  for (const m of clean.matchAll(/[\u4e00-\u9fff]{2,12}/g)) {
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

function areMattersSimilar(a, b) {
  if (!a || !b) return false;
  if (a.dedupKey && b.dedupKey && a.dedupKey === b.dedupKey) return true;

  const idsA = new Set((a.evidence || []).map((e) => `${e.provider || ''}:${e.chatId || ''}:${e.id}`).filter(Boolean));
  const idsB = (b.evidence || []).map((e) => `${e.provider || ''}:${e.chatId || ''}:${e.id}`).filter(Boolean);
  if (idsB.some((id) => idsA.has(id))) return true;

  const chatsA = new Set((a.evidence || []).map((e) => `${e.provider || ''}:${e.chatId || ''}`));
  const sameChat = (b.evidence || []).some((e) => chatsA.has(`${e.provider || ''}:${e.chatId || ''}`));

  const titleTokA = extractMatterTokens(a.title || '');
  const titleTokB = extractMatterTokens(b.title || '');
  let titleInter = 0;
  for (const t of titleTokA) if (titleTokB.has(t)) titleInter++;
  const minTitle = Math.min(titleTokA.size, titleTokB.size);
  if (minTitle > 0 && titleInter >= 2 && (titleInter / minTitle) >= 0.45) return true;

  const tokA = extractMatterTokens(`${a.title || ''} ${a.summary || ''}`);
  const tokB = extractMatterTokens(`${b.title || ''} ${b.summary || ''}`);
  if (!tokA.size || !tokB.size) return false;

  let inter = 0;
  for (const t of tokA) if (tokB.has(t)) inter++;
  const overlapCoeff = inter / Math.min(tokA.size, tokB.size);

  if (sameChat && inter >= 2 && overlapCoeff >= 0.35) return true;
  return inter >= 4 && overlapCoeff >= 0.45;
}

function mergeTwoMatters(base, incoming) {
  const timeline = normalizeTimeline([...(base.evidence || []), ...(incoming.evidence || [])]);
  const preferIncomingSummary = String(incoming.summary || '').length > String(base.summary || '').length + 12;
  const basePayload = base.payload && typeof base.payload === 'object' ? base.payload : {};
  const inPayload = incoming.payload && typeof incoming.payload === 'object' ? incoming.payload : {};
  return {
    ...base,
    confidence: Math.max(Number(base.confidence || 0.75), Number(incoming.confidence || 0.75)),
    summary: preferIncomingSummary ? incoming.summary : base.summary,
    payload: {
      ...basePayload,
      ...(!basePayload.startIso && inPayload.startIso ? { startIso: inPayload.startIso, endIso: inPayload.endIso } : {}),
      ...(!basePayload.dueIso && inPayload.dueIso ? { dueIso: inPayload.dueIso } : {}),
      analysisReason: String(inPayload.analysisReason || '').length > String(basePayload.analysisReason || '').length
        ? inPayload.analysisReason
        : basePayload.analysisReason,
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

function normalizeTimeline(rows = []) {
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
  return [...byKey.values()]
    .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
    .slice(-24)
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

function buildRuleProposals({ radarItems = [], openLoops = [], upcomingEvents = [], threads = [] }) {
  const out = [];
  const threadByChat = new Map(threads.map((t) => [`${t.provider}:${t.chatId}`, t]));

  const contextSlice = (provider, chatId, anchorTs) => {
    const t = threadByChat.get(`${provider}:${chatId}`);
    if (!t?.messages?.length) return [];
    const sorted = [...t.messages].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const around = sorted.filter((m) => !anchorTs || Math.abs((m.timestamp || 0) - anchorTs) <= 6 * 3600);
    return (around.length ? around : sorted.slice(-6)).slice(-8).map((m) => ({
      id: m.id,
      provider,
      connection: t.connection,
      chatId,
      chatName: t.chatName,
      sender: m.fromMe ? '我' : (m.senderName || '成员'),
      fromMe: !!m.fromMe,
      timestamp: m.timestamp,
      text: m.body || m.attachment?.name || m.filename || '',
    }));
  };

  for (const loop of openLoops) {
    const m = loop.message;
    const isMe = loop.loopOwner === 'me';
    const snippet = String(m.body || '').slice(0, 80);
    const tl = normalizeTimeline(
      (loop.timeline || [m]).map((x) => ({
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
    out.push({
      dedupKey: `openloop:${loop.provider}:${loop.chatId}:${m.id}`,
      kind: 'open_loop',
      confidence: isMe ? 0.86 : 0.78,
      title: isMe ? `兑现承诺：在「${loop.chatName}」跟进交付` : `跟进催办：等待 ${m.senderName || '对方'} 在「${loop.chatName}」回复`,
      summary: `${loop.reason}。触发原话：「${snippet}」`,
      payload: {
        title: isMe ? `回复 ${loop.chatName}：${snippet.slice(0, 32)}` : `跟进 ${loop.chatName}（${m.senderName || '对方'}）`,
        loopOwner: loop.loopOwner,
        analysisReason: loop.reason,
        dueIso: new Date(Date.now() + 3 * 3600_000).toISOString(),
        targetConnector: 'reminders',
      },
      evidence: tl,
    });
  }

  const calByHour = new Map();
  const todoGroups = new Map();
  for (const item of radarItems.slice(0, 60)) {
    const text = String(item.body || '').trim();
    if (!text || isBanterNoise(text)) continue;
    const sched = !item.fromMe && (item.category === 'mentions' || item.category === 'todos') ? parseRelativeSchedule(text) : null;
    if (sched) {
      const hourKey = `${item.provider}:${item.chatId}:${sched.startIso.slice(0, 13)}`;
      if (!calByHour.has(hourKey)) calByHour.set(hourKey, { item, sched, evs: [item] });
      else calByHour.get(hourKey).evs.push(item);
      continue;
    }
    if (item.category === 'mentions' || (item.category === 'todos' && item.priority >= 4)) {
      const key = `${item.provider}:${item.chatId}`;
      if (!todoGroups.has(key)) todoGroups.set(key, []);
      todoGroups.get(key).push(item);
    }
  }

  for (const g of calByHour.values()) {
    const { item, sched, evs } = g;
    const lead = String(item.body || '').trim();
    const fullContext = contextSlice(item.provider, item.chatId, item.timestamp);
    const tl = normalizeTimeline([
      ...fullContext,
      ...evs.map((e) => ({ ...e, text: e.body })),
    ]);
    out.push({
      dedupKey: `cal:${item.provider}:${item.chatId}:${sched.startIso.slice(0, 13)}`,
      kind: 'calendar_event',
      confidence: 0.87,
      title: `${item.chatName} · ${lead.slice(0, 36)}`,
      summary: `「${item.chatName}」围绕该时段有 ${tl.length} 条上下文讨论，核心排期：${lead.slice(0, 120)}`,
      payload: {
        title: `${item.chatName}：${lead.slice(0, 42)}`,
        analysisReason: '对话中提及具体日期时间及参会/截止要求，已合并该会话相关上下文',
        startIso: sched.startIso,
        endIso: sched.endIso,
        targetConnector: 'calendar',
      },
      evidence: tl,
    });
  }

  for (const [, group] of todoGroups) {
    const sorted = [...group].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const head = sorted[sorted.length - 1];
    const hasMention = sorted.some((x) => x.category === 'mentions');
    const fullContext = contextSlice(head.provider, head.chatId, head.timestamp);
    const tl = normalizeTimeline([
      ...fullContext,
      ...sorted.map((e) => ({ ...e, text: e.body })),
    ]);
    out.push({
      dedupKey: `todogrp:${head.provider}:${head.chatId}:${localDayKey(new Date((head.timestamp || Date.now() / 1000) * 1000))}`,
      kind: 'reminder_todo',
      confidence: hasMention ? 0.86 : 0.77,
      title: sorted.length > 1 ? `处理「${head.chatName}」的 ${sorted.length} 项待确认讨论` : `跟进「${head.chatName}」：${String(head.body || '').slice(0, 36)}`,
      summary: sorted.map((x) => `${x.senderName}：${String(x.body || '').slice(0, 72)}`).join('；'),
      payload: {
        title: sorted.length > 1 ? `[${head.chatName}] 跟进 ${sorted.length} 项待确认` : `[${head.chatName}] ${String(head.body || '').slice(0, 46)}`,
        analysisReason: hasMention ? '对话直接提及你并包含有效动作诉求（已过滤寒暄噪点）' : '规则识别为待确认事项（建议配置默认 AI 模型以获得更精准的跨源研判）',
        dueIso: new Date(Date.now() + 4 * 3600_000).toISOString(),
        targetConnector: 'reminders',
      },
      evidence: tl,
    });
  }

  const docs = radarItems.filter((i) => i.category === 'documents' || DOC_INVOICE_RE.test(i.body || ''));
  if (docs.length >= 2) {
    const dayKey = localDayKey();
    const tl = normalizeTimeline(docs.slice(0, 8).map((d) => ({ ...d, text: d.body })));
    out.push({
      dedupKey: `docpack:${dayKey}:${stableHash(docs.slice(0, 6).map((d) => d.id).join('|'))}`,
      kind: 'note_digest',
      confidence: 0.85,
      title: `资料归档：近期收到 ${docs.length} 份文件/发票附件`,
      summary: `已自动整理近期群聊和私聊里的合同、发票及附件清单。`,
      payload: {
        title: `${dayKey} 聊天收件文件与发票汇总`,
        analysisReason: '多条会话连续出现合同/发票/文档附件，适合统一归档备查',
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
  '你会收到：【用户的自定义关注范围与要求】、【近期用户曾手动忽略的噪音案例】、【未来24小时日历】以及【按时间线整理的微信+WhatsApp跨源消息池（均带唯一 ref 编号）】。',
  '你的核心职责：',
  '1. **噪音零容忍（Gatekeeper 判定）**：任何群内打趣、起哄、@我开玩笑、抢红包、外卖拼单、日常问候、无明确动作要求的闲聊，必须直接丢弃！绝对不要为了凑数而把玩笑话当待办！',
  '2. **跨数据源全局聚合**：如果微信某个群与 WhatsApp 某个会话、或私聊都在推进同一件事，请务必把它们合并为**同一条**事件，在 refs 里把微信与 WhatsApp 相关消息的 ref 全列出来组成完整时间线。',
  '3. **给出清晰可信的分析理由**：每条事件必须提供 analysisReason（解释为何判定为真实待办/事件，涉及哪些跨源关联依据）以及综合建议 summary。',
  '4. 只依据提供的真实 refs 编号提炼事实，绝不编造对话或时间。',
  '5. 支持 kind：calendar_event（日程）、reminder_todo（待办跟进）、open_loop（未闭环承诺）、conflict_alert（跨群/跨平台结论或排期冲突）、meeting_briefing（会前准备）、note_digest（重要文件发票或方案拍板归档）。',
  '6. 只返回合法 JSON（无 markdown 代码块）：',
  '{"ignoredNoiseCount":0,"digestTitle":"今日跨平台事件概览","digestMarkdown":"两三句精准客观的今日核心局势汇报","events":[{"kind":"reminder_todo","topicKey":"project-v2-release","confidence":0.9,"status":"pending","title":"简明核心事件标题","analysisReason":"为什么判定这是需要关注的事件及其跨源关联依据","summary":"完整背景分析、目前卡点与建议处理方式","outcomeNote":"当前最新进展备注（如有）","refs":[1,2,3],"payload":{"title":"写入外部应用的精简标题","startIso":"","dueIso":"","conflictA":"","conflictB":"","targetConnector":"reminders"}}]}',
].join('\n');

const EVOLUTION_INSTRUCTION = [
  '你是 ChatsHub 的事件状态追踪器。请基于【既有事件记录（含旧摘要与历史时间线）】以及【刚刚新增的相关消息】重新评估该事件的最新状态。',
  '请输出更新后的真实进展：',
  '- 若新消息表明此事仍在讨论推进（如改了时间、补充了资料、指定了新负责人），将 status 设为 "progressing"（或保持 "pending"），更新 summary 和 outcomeNote（例如："15:20 李总确认改到周五下午3点"）。',
  '- 若新消息表明此事已经完成或双方达成完结共识（例如已发送文件、回复确认收到并结束讨论），将 status 设为 "resolved"，并在 outcomeNote 写明最终结果结论（例如："你已于 16:05 发送报价文件并获对方确认，事件已完结"）。',
  '只返回合法 JSON：{"status":"pending|progressing|resolved","title":"更新后的标题(可不变)","analysisReason":"更新后的判断理由","summary":"整合新进展后的全局结论","outcomeNote":"简明进展/结果备注","startIso":"","dueIso":""}',
].join('\n');

function decodeGatekeeperResponse(raw, evidence) {
  let parsed;
  const cleaned = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }
  const allowedKinds = new Set(['calendar_event', 'reminder_todo', 'open_loop', 'conflict_alert', 'meeting_briefing', 'note_digest']);
  const events = [];
  for (const ev of Array.isArray(parsed?.events) ? parsed.events.slice(0, 14) : []) {
    if (!ev || !allowedKinds.has(ev.kind) || typeof ev.title !== 'string' || !ev.title.trim()) continue;
    const refs = [...new Set(Array.isArray(ev.refs) ? ev.refs : [])]
      .map((n) => Number.isSafeInteger(n) && n >= 1 && n <= evidence.length ? evidence[n - 1] : null)
      .filter(Boolean);
    if (!refs.length) continue;
    const timeline = normalizeTimeline(refs);
    const anchor = timeline[0];
    const topicSlug = typeof ev.topicKey === 'string' && ev.topicKey.trim()
      ? stableHash(ev.topicKey.trim().toLowerCase())
      : stableHash(ev.title);
    const payload = ev.payload && typeof ev.payload === 'object' ? { ...ev.payload } : {};
    payload.analysisReason = String(ev.analysisReason || payload.analysisReason || '').trim().slice(0, 500);
    if (ev.outcomeNote) payload.resolutionNote = String(ev.outcomeNote).trim().slice(0, 300);
    events.push({
      dedupKey: `ai:${ev.kind}:${anchor.provider}:${anchor.chatId}:${topicSlug}`,
      kind: ev.kind,
      status: ev.status === 'progressing' ? 'progressing' : 'pending',
      confidence: Math.max(0.45, Math.min(0.99, Number(ev.confidence || 0.85))),
      title: ev.title.trim().slice(0, 200),
      summary: String(ev.summary || '').trim().slice(0, 800),
      payload,
      evidence: timeline,
    });
  }
  return {
    digestTitle: typeof parsed?.digestTitle === 'string' && parsed.digestTitle.trim() ? parsed.digestTitle.trim().slice(0, 120) : `${localDayKey()} 跨平台事件概览`,
    digestMarkdown: typeof parsed?.digestMarkdown === 'string' ? parsed.digestMarkdown.trim().slice(0, 6000) : '',
    events,
  };
}

function createProactiveEngine({ assistantStore, connectors, modelStore, searchIndex, getWechat, getWhatsapp, notify }) {
  let inflight = null;
  let timer = null;
  let liveDebounceTimer = null;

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

    return normalizeTimeline(raw).slice(-90);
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
          if (Number(m.timestamp || 0) > maxTs && String(m.body || m.attachment?.name || '').trim()) {
            newMessages.push({
              id: m.id,
              provider: thread.provider,
              connection: thread.connection,
              chatId: thread.chatId,
              chatName: thread.chatName,
              sender: m.fromMe ? '我' : (m.senderName || '成员'),
              fromMe: !!m.fromMe,
              timestamp: m.timestamp,
              text: m.body || m.attachment?.name || '',
            });
          }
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
          });
          const cleaned = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
          const parsed = JSON.parse(cleaned);
          if (parsed && ['pending', 'progressing', 'resolved'].includes(parsed.status)) {
            aiUpdated = true;
            if (['pending', 'progressing'].includes(prop.status)) {
              nextStatus = parsed.status === 'resolved' ? 'auto_resolved' : parsed.status;
            }
            if (typeof parsed.title === 'string' && parsed.title.trim()) nextTitle = parsed.title.trim().slice(0, 200);
            if (typeof parsed.summary === 'string' && parsed.summary.trim()) nextSummary = parsed.summary.trim().slice(0, 800);
            if (typeof parsed.analysisReason === 'string' && parsed.analysisReason.trim()) nextPayload.analysisReason = parsed.analysisReason.trim().slice(0, 500);
            if (typeof parsed.outcomeNote === 'string' && parsed.outcomeNote.trim()) nextPayload.resolutionNote = parsed.outcomeNote.trim().slice(0, 300);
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

  async function runCycle({ days = 3, force = false } = {}) {
    if (inflight) return inflight;
    inflight = (async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const dayKey = localDayKey();
      const watermark = await assistantStore.getWatermark('proactive_last_ts');

      const [rawRadar, threads, upcomingEvents, ignoredPatterns] = await Promise.all([
        scanRadar({ days, getWechat, getWhatsapp, maxChats: 18 }),
        collectRecentThreads({ days, maxChats: 16 }),
        connectors?.readUpcomingCalendarEvents?.({ hours: 24 }).catch(() => []) || [],
        assistantStore.listIgnoredPatterns(10).catch(() => []),
      ]);

      // Enforce blacklist on radar items as well
      const radarItems = (rawRadar.items || []).filter((i) => !isBlacklisted(i.provider, i.chatId));
      const modelsInfo = modelStore?.list?.() || { models: [], defaultId: '' };
      const chosen = modelStore?.get?.(modelsInfo.defaultId);

      // Step 1: Incrementally evolve existing open events with new messages
      const evolved = await evolveActiveProposals(threads, chosen?.tested ? chosen : null);

      const openLoops = detectOpenLoopsFromThreads(threads, nowSec);
      const latestItemTs = Math.max(0, ...radarItems.map((i) => i.timestamp || 0), ...threads.flatMap((t) => (t.messages || []).map((m) => m.timestamp || 0)));
      const hasNewSignals = force || latestItemTs > watermark || !await assistantStore.getBriefing(dayKey);

      let proposalsToSave = [];
      let digestTitle = `${dayKey} 跨平台事件概览`;
      let digestMarkdown = '';
      let usedModel = false;

      if (chosen?.tested && hasNewSignals && (threads.length || radarItems.length || upcomingEvents.length)) {
        try {
          const pool = await buildCrossSourcePool(threads, radarItems);
          if (pool.length) {
            const raw = await askModel(chosen, modelStore.credentials(chosen), GATEKEEPER_INSTRUCTION, {
              today: dayKey,
              userDirectives: connectors?.status?.()?.customPrompt || '',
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
            });
            const aiOut = decodeGatekeeperResponse(raw, pool);
            if (aiOut) {
              usedModel = true;
              digestTitle = aiOut.digestTitle;
              digestMarkdown = aiOut.digestMarkdown;
              proposalsToSave = aiOut.events;
            }
          }
        } catch {
          // Graceful fallback if model call fails
        }
      }

      if (!usedModel && hasNewSignals) {
        proposalsToSave = buildRuleProposals({ radarItems, openLoops, upcomingEvents, threads });
      }

      if (!digestMarkdown) {
        const msgCount = threads.reduce((acc, t) => acc + (t.messages?.length || 0), 0);
        digestMarkdown = chosen?.tested
          ? `后台已实时检索微信与 WhatsApp 共 ${threads.length} 个活跃会话（${msgCount} 条近期消息），AI 守门员已过滤闲聊噪点。`
          : `已扫描 ${threads.length} 个活跃会话，建议在「设置 → AI 能力」配置模型以开启语义噪点过滤与跨平台深度关联。`;
      }

      const dedupedCandidates = consolidateSimilarMatters(proposalsToSave);
      const existingOpen = [
        ...await assistantStore.listProposals({ status: 'pending', limit: 100 }),
        ...await assistantStore.listProposals({ status: 'progressing', limit: 100 }),
        ...await assistantStore.listProposals({ status: 'approved', limit: 60 }),
        ...await assistantStore.listProposals({ status: 'auto_executed', limit: 60 }),
      ];

      const trulyNew = [];
      let mergedIntoExisting = 0;
      for (const cand of dedupedCandidates) {
        const match = existingOpen.find((ex) => areMattersSimilar(ex, cand));
        if (match) {
          const merged = mergeTwoMatters(match, cand);
          const grewTimeline = (merged.evidence?.length || 0) > (match.evidence?.length || 0);
          if (grewTimeline || merged.summary !== match.summary) {
            const nextPayload = { ...(merged.payload || {}) };
            if (grewTimeline && !nextPayload.resolutionNote) {
              nextPayload.resolutionNote = `已自动合并 ${merged.evidence.length - (match.evidence?.length || 0)} 条相似关联对话`;
            }
            const updated = await assistantStore.updateProposal(match.id, {
              summary: merged.summary,
              payload: nextPayload,
              evidence: merged.evidence,
            });
            if (updated) {
              mergedIntoExisting++;
              Object.assign(match, updated);
              if (updated.externalRef && grewTimeline) {
                await connectors?.appendOutcomeNote?.(updated.externalRef, `[ChatsHub 关联合并] ${updated.summary.slice(0, 120)}`).catch(() => {});
              }
            }
          }
          continue;
        }
        trulyNew.push(cand);
      }

      const { inserted } = await assistantStore.upsertProposals(trulyNew);
      const autoExecuted = await applyAutoPolicies(inserted);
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
      if (latestItemTs > watermark) await assistantStore.setWatermark('proactive_last_ts', latestItemTs);

      const snapshot = await getWorkspaceState();
      notify?.({ type: 'updated', insertedCount: inserted.length, evolvedCount: evolved.length + mergedIntoExisting, autoExecutedCount: autoExecuted.length, snapshot });
      return { ok: true, usedModel, insertedCount: inserted.length, evolvedCount: evolved.length + mergedIntoExisting, autoExecutedCount: autoExecuted.length, snapshot };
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
      });
      const cleaned = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      let parsed = null;
      try { parsed = JSON.parse(cleaned); } catch { parsed = null; }
      if (!parsed) throw new Error('模型未能返回有效分析结果，请重试。');
      if (typeof parsed.title === 'string' && parsed.title.trim()) {
        nextTitle = parsed.title.trim().slice(0, 200);
        nextPayload.title = nextTitle;
      }
      if (typeof parsed.summary === 'string' && parsed.summary.trim()) nextSummary = parsed.summary.trim().slice(0, 800);
      if (typeof parsed.analysisReason === 'string' && parsed.analysisReason.trim()) nextPayload.analysisReason = parsed.analysisReason.trim().slice(0, 500);
      if (typeof parsed.outcomeNote === 'string' && parsed.outcomeNote.trim()) nextPayload.resolutionNote = parsed.outcomeNote.trim().slice(0, 300);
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
    const [proposals, briefings] = await Promise.all([
      assistantStore.listProposals({ status: 'all', limit: 150 }),
      assistantStore.listBriefings(7),
    ]);
    return {
      ok: true,
      connectors: connectors.status(),
      proposals,
      briefings,
      counts: {
        pending: proposals.filter((p) => p.status === 'pending').length,
        progressing: proposals.filter((p) => p.status === 'progressing').length,
        done: proposals.filter((p) => ['approved', 'auto_executed', 'auto_resolved', 'dismissed'].includes(p.status)).length,
        openLoops: proposals.filter((p) => ['pending', 'progressing'].includes(p.status) && p.kind === 'open_loop').length,
        conflicts: proposals.filter((p) => ['pending', 'progressing'].includes(p.status) && p.kind === 'conflict_alert').length,
      },
    };
  }

  function scheduleLiveCheck(delayMs = 18_000) {
    if (!connectors?.status?.()?.autopilot) return;
    if (liveDebounceTimer) clearTimeout(liveDebounceTimer);
    liveDebounceTimer = setTimeout(() => {
      liveDebounceTimer = null;
      if (connectors?.status?.()?.autopilot) {
        void runCycle({ days: 3, force: false }).catch(() => {});
      }
    }, delayMs);
    liveDebounceTimer.unref?.();
  }

  function startAutopilot() {
    stopAutopilot();
    const prefs = connectors.status();
    if (!prefs.autopilot) return;
    const ms = Math.max(10, prefs.autoIntervalMinutes || 30) * 60_000;
    timer = setInterval(() => {
      if (connectors.status().autopilot) {
        void runCycle({ days: 3, force: false }).catch(() => {});
      }
    }, ms);
    timer.unref?.();
  }

  function stopAutopilot() {
    if (timer) { clearInterval(timer); timer = null; }
    if (liveDebounceTimer) { clearTimeout(liveDebounceTimer); liveDebounceTimer = null; }
  }

  return {
    runCycle,
    evolveActiveProposals,
    reanalyzeProposal,
    approveProposal,
    resolveProposal,
    undoProposal,
    dismissProposal,
    deleteProposal,
    getWorkspaceState,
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
  detectOpenLoopsFromThreads,
  buildRuleProposals,
  createProactiveEngine,
};
