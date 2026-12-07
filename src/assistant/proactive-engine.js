'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { askModel } = require('../summary/summary-models');
const { extractSearchTerms, normalizeMessagesToEvidence, decodeAssistantReply } = require('../summary/ai-assistant');
const { scanRadar } = require('../summary/radar');

const MY_PROMISE_RE = /(?:我|稍后|晚点|待会|一会|明天|后天|今晚|下周|周[一二三四五六日天]).{0,14}(?:发你|发群|发过去|给你|传你|确认一下|回复你|核对|整理|处理完|同步你)|(?:我先看下|晚点回你|明天给你答复)/;
const THEIR_PROMISE_RE = /(?:今天内|明天|后天|周[一二三四五六日天]|下周|稍后|晚点|忙完).{0,14}(?:给你|发你|发过去|答复|确认|同步|回复你|发出来)|(?:我去问下|我问完告诉你|我确认一下)/;
const TIME_TRIGGER_RE = /(?:今天|明天|后天|今晚|明早|本周[一二三四五六日天]|下周[一二三四五六日天]|周[一二三四五六日天]|\d{1,2}月\d{1,2}日|\d{4}-\d{1,2}-\d{1,2})\s*(?:上午|早上|中午|下午|晚上)?\s*(?:\d{1,2}(?:[:：点]\d{0,2})?)?/;
const QUESTION_RE = /(?:上次|之前|请问|谁记得|哪版|多少钱|报价|账号|地址|会议纪要|怎么走|什么时候|deadline|[？?]$)/i;
const DOC_INVOICE_RE = /(?:发票|报销|合同|协议|报价|pdf|xlsx|docx|zip)/i;

const SYNTHESIS_INSTRUCTION = [
  '你是 ChatsHub 的主动式个人幕僚。输入包含最近微信/WhatsApp 高信号消息片段、本地未闭环承诺候选以及未来24小时日历日程（如有）。',
  '请主动按「同一件事 / 同一主题」聚类归并，产出 3~6 条真正需要人拍板的高价值事件卡，严格遵守以下规则：',
  '1. 严禁把同一场讨论拆成多张碎片卡；同一个群或跨平台围绕同一事物的多条消息，请合并为 1 个行动事件并在 refs 中引用全部相关消息编号。',
  '2. 只依据提供的真实消息 refs 编号提炼事实，绝不编造对话、时间或承诺。',
  '3. 支持的提案 kind 包括：',
  '   - calendar_event：约定了明确会议/评审/截止日程。payload: {title, startIso, endIso, location, targetConnector:"calendar"}。',
  '   - reminder_todo：需要跟进或确认的事件（合并同群待办）。payload: {title, dueIso, draftReply, targetConnector:"reminders"}。',
  '   - open_loop：我答应别人尚未发/回，或别人答应我逾期未回复的未闭环事项。payload: {title, dueIso, loopOwner:"me"|"them", draftReply, targetConnector:"reminders"}。',
  '   - reply_draft：有人提问且从历史检索到依据，或急需礼貌回复。payload: {title, draftReply, targetConnector:"reminders"}。',
  '   - conflict_alert：跨群/跨平台同一件事时间、报价或方案互相矛盾。payload: {title, conflictA, conflictB, draftReply, targetConnector:"notes"}。',
  '   - meeting_briefing：结合未来日历事件整理相关聊天上下文。payload: {title, body, targetConnector:"notes"}。',
  '   - note_digest：值得归档的方案拍板结论、发票报销清单或资料包。payload: {title, body, targetConnector:"notes"}。',
  '4. digestMarkdown 请写成 2~3 句简洁顺畅的今日局势叙事（像秘书口头汇报重点，不要用生硬的清单堆砌）。',
  '5. 只返回合法 JSON，不要 markdown 代码块包裹：',
  '{"digestTitle":"今日跨平台局势","digestMarkdown":"两三句自然语言局势总结","highlights":["要点1","要点2"],"proposals":[{"kind":"reminder_todo","confidence":0.9,"title":"简明事件标题","summary":"前因后果与待拍板建议","refs":[1,2],"payload":{"title":"...","draftReply":"..."}}]}',
].join('\n');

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

function detectOpenLoopsFromThreads(threads = [], nowSec = Math.floor(Date.now() / 1000)) {
  const loops = [];
  for (const thread of threads) {
    const msgs = [...(thread.messages || [])].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      const text = String(m.body || '').trim();
      if (!text || text.length < 4 || !m.timestamp) continue;
      const ageHours = (nowSec - m.timestamp) / 3600;
      if (ageHours < 6 || ageHours > 14 * 24) continue;

      if (m.fromMe && MY_PROMISE_RE.test(text)) {
        const laterFromMe = msgs.slice(i + 1).some((x) => x.fromMe && (x.type === 'document' || x.type === 'image' || /已发|发好了|发过去了|看下|请查收/.test(x.body || '')));
        if (!laterFromMe) {
          loops.push({
            loopOwner: 'me',
            provider: thread.provider,
            connection: thread.connection,
            chatId: thread.chatId,
            chatName: thread.chatName,
            message: m,
            reason: `你在 ${Math.round(ageHours)} 小时前承诺过对方，但之后尚未发送文件或跟进确认`,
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
            reason: `${m.senderName || '对方'} ${Math.round(ageHours)} 小时前说会答复/发送，但至今未见后续`,
          });
        }
      }
    }
  }
  return loops.slice(0, 12);
}

function buildRuleProposals({ radarItems = [], openLoops = [], upcomingEvents = [], threads = [] }) {
  const out = [];

  // 1. Open loops -> actionable reminders
  for (const loop of openLoops) {
    const m = loop.message;
    const isMe = loop.loopOwner === 'me';
    const snippet = String(m.body || '').slice(0, 80);
    out.push({
      dedupKey: `openloop:${loop.provider}:${loop.chatId}:${m.id}`,
      kind: 'open_loop',
      confidence: isMe ? 0.86 : 0.78,
      title: isMe ? `兑现承诺：在「${loop.chatName}」跟进回复/文件` : `催办跟进：${m.senderName || '对方'}在「${loop.chatName}」的答复`,
      summary: `${loop.reason}。原话：「${snippet}」`,
      payload: {
        title: isMe ? `回复 ${loop.chatName}：${snippet.slice(0, 32)}` : `跟进 ${loop.chatName}（${m.senderName || '对方'}）`,
        loopOwner: loop.loopOwner,
        dueIso: new Date(Date.now() + 3 * 3600_000).toISOString(),
        targetConnector: 'reminders',
      },
      evidence: [{
        ref: 1,
        id: m.id,
        provider: loop.provider,
        connection: loop.connection,
        chatId: loop.chatId,
        chatName: loop.chatName,
        sender: m.fromMe ? '我' : (m.senderName || '成员'),
        timestamp: m.timestamp,
        text: m.body || '',
      }],
    });
  }

  // 2. Schedule / Todo proposals clustered cleanly by chat & event
  const calByHour = new Map();
  const todoGroups = new Map();
  for (const item of radarItems.slice(0, 60)) {
    const text = String(item.body || '').trim();
    if (!text) continue;
    const sched = !item.fromMe && (item.category === 'mentions' || item.category === 'todos') ? parseRelativeSchedule(text) : null;
    if (sched) {
      const hourKey = `${item.provider}:${item.chatId}:${sched.startIso.slice(0, 13)}`;
      if (!calByHour.has(hourKey)) {
        calByHour.set(hourKey, { item, sched, texts: [text], evs: [item] });
      } else {
        const g = calByHour.get(hourKey);
        g.texts.push(text);
        if (g.evs.length < 5) g.evs.push(item);
      }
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
    out.push({
      dedupKey: `cal:${item.provider}:${item.chatId}:${sched.startIso.slice(0, 13)}`,
      kind: 'calendar_event',
      confidence: 0.87,
      title: `${item.chatName} · ${lead.slice(0, 36)}`,
      summary: evs.length > 1
        ? `「${item.chatName}」围绕该时段共有 ${evs.length} 条日程讨论，核心要求：${lead.slice(0, 120)}`
        : `识别到来自「${item.chatName}」(${item.senderName}) 的日程安排：${lead.slice(0, 120)}`,
      payload: {
        title: `${item.chatName}：${lead.slice(0, 42)}`,
        startIso: sched.startIso,
        endIso: sched.endIso,
        draftReply: `收到，我已记录日程安排，准时参加。`,
        targetConnector: 'calendar',
      },
      evidence: evs.map((e, idx) => ({
        ref: idx + 1,
        id: e.id,
        provider: e.provider,
        connection: e.connection,
        chatId: e.chatId,
        chatName: e.chatName,
        sender: e.senderName,
        timestamp: e.timestamp,
        text: e.body,
      })),
    });
  }

  for (const [, group] of todoGroups) {
    const sorted = [...group].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    const head = sorted[0];
    const hasMention = sorted.some((x) => x.category === 'mentions');
    const summaryLines = sorted.slice(0, 4).map((x) => `${x.senderName}：${String(x.body || '').slice(0, 72)}`);
    const isQuestion = sorted.some((x) => QUESTION_RE.test(x.body || ''));
    out.push({
      dedupKey: `todogrp:${head.provider}:${head.chatId}:${localDayKey(new Date((head.timestamp || Date.now() / 1000) * 1000))}`,
      kind: isQuestion && sorted.length === 1 ? 'reply_draft' : 'reminder_todo',
      confidence: hasMention ? 0.87 : 0.78,
      title: sorted.length > 1
        ? `处理「${head.chatName}」的 ${sorted.length} 条待确认动态`
        : `跟进「${head.chatName}」：${String(head.body || '').slice(0, 36)}`,
      summary: summaryLines.join('；'),
      payload: {
        title: sorted.length > 1 ? `[${head.chatName}] 跟进 ${sorted.length} 项待确认` : `[${head.chatName}] ${String(head.body || '').slice(0, 46)}`,
        dueIso: new Date(Date.now() + 4 * 3600_000).toISOString(),
        draftReply: isQuestion ? '收到，我刚查阅核对一下具体记录，马上给你准确回复。' : '收到，我记下来了，处理完第一时间在群里同步。',
        targetConnector: 'reminders',
      },
      evidence: sorted.slice(0, 5).map((e, idx) => ({
        ref: idx + 1,
        id: e.id,
        provider: e.provider,
        connection: e.connection,
        chatId: e.chatId,
        chatName: e.chatName,
        sender: e.senderName,
        timestamp: e.timestamp,
        text: e.body,
      })),
    });
  }

  // 3. Documents / Invoices aggregation note proposal
  const docs = radarItems.filter((i) => i.category === 'documents' || DOC_INVOICE_RE.test(i.body || ''));
  if (docs.length >= 2) {
    const dayKey = localDayKey();
    const lines = docs.slice(0, 10).map((d) => `- [${d.provider === 'wechat' ? '微信' : 'WhatsApp'} · ${d.chatName}] ${d.senderName}：${d.body}`);
    out.push({
      dedupKey: `docpack:${dayKey}:${stableHash(docs.slice(0, 6).map((d) => d.id).join('|'))}`,
      kind: 'note_digest',
      confidence: 0.85,
      title: `资料归档：近期收到 ${docs.length} 份文件/发票附件`,
      summary: `已自动整理近期群聊和私聊里的合同、发票及附件清单，可一键存入备忘录或 Markdown 目录。`,
      payload: {
        title: `${dayKey} 聊天收件文件与发票汇总`,
        body: lines.join('\n'),
        targetConnector: 'notes',
      },
      evidence: docs.slice(0, 5).map((d, idx) => ({
        ref: idx + 1,
        id: d.id,
        provider: d.provider,
        connection: d.connection,
        chatId: d.chatId,
        chatName: d.chatName,
        sender: d.senderName,
        timestamp: d.timestamp,
        text: d.body,
      })),
    });
  }

  // 4. Phase 2: Upcoming Calendar Event -> Pre-meeting Chat Briefing
  for (const ev of upcomingEvents || []) {
    const title = String(ev.title || '').trim();
    if (!title) continue;
    const tokens = extractSearchTerms(`${title} ${ev.notes || ''}`);
    if (!tokens.length) continue;
    const matchedEvidence = [];
    for (const thread of threads) {
      for (const m of thread.messages || []) {
        const hay = `${thread.chatName || ''} ${m.senderName || ''} ${m.body || ''}`.toLowerCase();
        if (tokens.some((t) => hay.includes(t.toLowerCase()))) {
          matchedEvidence.push({
            ref: matchedEvidence.length + 1,
            id: m.id,
            provider: thread.provider,
            connection: thread.connection,
            chatId: thread.chatId,
            chatName: thread.chatName,
            sender: m.fromMe ? '我' : (m.senderName || '成员'),
            timestamp: m.timestamp,
            text: String(m.body || '').slice(0, 220),
          });
        }
        if (matchedEvidence.length >= 6) break;
      }
      if (matchedEvidence.length >= 6) break;
    }
    if (matchedEvidence.length) {
      out.push({
        dedupKey: `meet:${ev.uid || stableHash(title)}:${String(ev.startIso || '').slice(0, 13)}`,
        kind: 'meeting_briefing',
        confidence: 0.88,
        title: `会前聊天简报：${title}`,
        summary: `你即将参加「${title}」，已从微信和 WhatsApp 找到 ${matchedEvidence.length} 条近期关联讨论。`,
        payload: {
          title: `会前简报：${title}`,
          body: matchedEvidence.map((e) => `- [${e.chatName}] ${e.sender}：${e.text}`).join('\n'),
          targetConnector: 'notes',
        },
        evidence: matchedEvidence,
      });
    }
  }

  return out;
}

function decodeSynthesisResponse(raw, evidence) {
  let parsed;
  const cleaned = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }
  const allowedKinds = new Set(['calendar_event', 'reminder_todo', 'open_loop', 'reply_draft', 'conflict_alert', 'meeting_briefing', 'note_digest']);
  const proposals = [];
  for (const p of Array.isArray(parsed?.proposals) ? parsed.proposals.slice(0, 15) : []) {
    if (!p || !allowedKinds.has(p.kind) || typeof p.title !== 'string' || !p.title.trim()) continue;
    const refs = [...new Set(Array.isArray(p.refs) ? p.refs : [])]
      .map((n) => Number.isSafeInteger(n) && n >= 1 && n <= evidence.length ? evidence[n - 1] : null)
      .filter(Boolean)
      .slice(0, 6);
    if (!refs.length) continue;
    const anchor = refs[0];
    proposals.push({
      dedupKey: `ai:${p.kind}:${anchor.provider}:${anchor.chatId}:${anchor.id}:${stableHash(p.title)}`,
      kind: p.kind,
      confidence: Math.max(0.4, Math.min(0.98, Number(p.confidence || 0.82))),
      title: p.title.trim().slice(0, 200),
      summary: String(p.summary || '').trim().slice(0, 600),
      payload: p.payload && typeof p.payload === 'object' ? p.payload : {},
      evidence: refs,
    });
  }
  return {
    digestTitle: typeof parsed?.digestTitle === 'string' && parsed.digestTitle.trim() ? parsed.digestTitle.trim().slice(0, 120) : `${localDayKey()} 跨平台智能简报`,
    digestMarkdown: typeof parsed?.digestMarkdown === 'string' ? parsed.digestMarkdown.trim().slice(0, 12000) : '',
    highlights: Array.isArray(parsed?.highlights) ? parsed.highlights.filter((x) => typeof x === 'string' && x.trim()).slice(0, 8) : [],
    proposals,
  };
}

function createProactiveEngine({ assistantStore, connectors, modelStore, searchIndex, getWechat, getWhatsapp, notify }) {
  let inflight = null;
  let timer = null;

  async function collectRecentThreads({ days = 3, maxChats = 14 } = {}) {
    const sinceTs = Math.floor(Date.now() / 1000) - days * 86400;
    const threads = [];
    const wx = getWechat?.();
    if (wx?.service?.ready?.()) {
      try {
        const chatsRes = await wx.service.conversations('all', 0, { includeAvatars: false }).catch(() => null);
        for (const chat of (chatsRes?.chats || []).filter((c) => !c.lastMessageTime || c.lastMessageTime >= sinceTs).slice(0, maxChats)) {
          const res = await wx.service.messages(chat.id, 30, 0, { includeAvatars: false }).catch(() => null);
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
        for (const chat of (chatsRes?.chats || []).filter((c) => !c.lastMessageTime || c.lastMessageTime >= sinceTs).slice(0, maxChats)) {
          const res = await wa.service.readMessages(chat.id, 30, { recentOnly: true }).catch(() => null);
          if (res?.ok && res.messages?.length) {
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

  async function enrichQuestionWithSearch(radarItems, baseEvidence) {
    if (!searchIndex?.searchAcross) return baseEvidence;
    const extraRows = [];
    for (const item of radarItems.filter((r) => !r.fromMe && QUESTION_RE.test(r.body || '')).slice(0, 3)) {
      const terms = extractSearchTerms(item.body);
      for (const term of terms.slice(0, 2)) {
        const hits = await searchIndex.searchAcross({ q: term, limit: 4 }).catch(() => null);
        for (const row of hits?.results || []) {
          if (row.id !== item.id) extraRows.push(row);
        }
      }
    }
    if (!extraRows.length) return baseEvidence;
    return normalizeMessagesToEvidence([...baseEvidence, ...extraRows]);
  }

  async function applyAutoPolicies(proposals = []) {
    const connState = connectors?.status?.()?.connectors || {};
    const autoResults = [];
    for (const prop of proposals) {
      if (prop.status !== 'pending') continue;
      const targetConnector = prop.payload?.targetConnector
        || (prop.kind === 'calendar_event' ? 'calendar' : (prop.kind === 'note_digest' || prop.kind === 'meeting_briefing' || prop.kind === 'conflict_alert') ? 'notes' : 'reminders');
      const policy = connState[targetConnector];
      if (!policy?.enabled || !policy?.authorized || policy?.mode !== 'auto_high_confidence') continue;
      if (prop.confidence < 0.85) continue;
      try {
        const externalRef = await connectors.execute(prop, { connector: targetConnector });
        const updated = await assistantStore.updateProposal(prop.id, { status: 'auto_executed', externalRef });
        autoResults.push(updated);
      } catch {
        // Leave as pending if execution failed
      }
    }
    return autoResults;
  }

  const RESOLVED_ME_RE = /(?:已发|发好了|发过去了|请查收|查收一下|搞定|已处理|已确认|确认好|没问题|ok了|完成啦|sent|done)/i;

  async function autoResolveCompletedProposals(threads = []) {
    const pending = await assistantStore.listProposals({ status: 'pending', limit: 80 });
    if (!pending.length || !threads.length) return [];
    const byChat = new Map(threads.map((t) => [`${t.provider}:${t.chatId}`, t]));
    const resolved = [];
    for (const prop of pending) {
      if (!['open_loop', 'reminder_todo', 'reply_draft'].includes(prop.kind)) continue;
      const anchor = prop.evidence?.[0];
      if (!anchor?.chatId || !anchor?.timestamp) continue;
      const thread = byChat.get(`${anchor.provider}:${anchor.chatId}`);
      if (!thread) continue;
      const maxEvidenceTs = Math.max(...(prop.evidence || []).map((e) => Number(e.timestamp || 0)));
      const hit = (thread.messages || []).find((m) =>
        m.fromMe
        && Number(m.timestamp || 0) > maxEvidenceTs
        && (m.type === 'document' || m.type === 'image' || RESOLVED_ME_RE.test(String(m.body || ''))),
      );
      if (!hit) continue;
      const dt = new Date((hit.timestamp || Date.now() / 1000) * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      const nextPayload = {
        ...(prop.payload || {}),
        resolutionNote: `检测到你在 ${dt} 于「${anchor.chatName || thread.chatName}」发送了确认或文件，已自动闭环`,
      };
      const updated = await assistantStore.updateProposal(prop.id, { status: 'auto_resolved', payload: nextPayload });
      if (updated) resolved.push(updated);
    }
    return resolved;
  }

  async function runCycle({ days = 3, force = false } = {}) {
    if (inflight) return inflight;
    inflight = (async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const dayKey = localDayKey();
      const watermark = await assistantStore.getWatermark('proactive_last_ts');
      const [radar, threads, upcomingEvents] = await Promise.all([
        scanRadar({ days, getWechat, getWhatsapp, maxChats: 18 }),
        collectRecentThreads({ days, maxChats: 14 }),
        connectors?.readUpcomingCalendarEvents?.({ hours: 24 }).catch(() => []) || [],
      ]);

      const openLoops = detectOpenLoopsFromThreads(threads, nowSec);
      const latestItemTs = Math.max(0, ...(radar.items || []).map((i) => i.timestamp || 0));
      const hasNewSignals = force || latestItemTs > watermark || !await assistantStore.getBriefing(dayKey);

      let proposalsToSave = buildRuleProposals({
        radarItems: radar.items || [],
        openLoops,
        upcomingEvents,
        threads,
      });
      let digestTitle = `${dayKey} 跨平台智能简报`;
      let digestMarkdown = '';
      let highlights = [];
      let usedModel = false;

      const modelsInfo = modelStore?.list?.() || { models: [], defaultId: '' };
      const chosen = modelStore?.get?.(modelsInfo.defaultId);
      if (chosen?.tested && hasNewSignals && ((radar.items || []).length || openLoops.length || upcomingEvents.length)) {
        try {
          const baseRows = (radar.items || []).slice(0, 45).map((r) => ({
            id: r.id,
            provider: r.provider,
            chatId: r.chatId,
            chatName: r.chatName,
            connection: r.connection,
            sender: r.senderName,
            fromMe: r.fromMe,
            timestamp: r.timestamp,
            text: `[${r.tag}] ${r.body}`,
          }));
          const enriched = await enrichQuestionWithSearch(radar.items || [], baseRows);
          const promptPayload = {
            today: dayKey,
            upcomingCalendarEvents: upcomingEvents.slice(0, 6),
            openLoopCandidates: openLoops.slice(0, 6).map((l) => ({
              owner: l.loopOwner,
              chat: l.chatName,
              reason: l.reason,
              text: l.message.body,
            })),
            evidence: enriched.map((e) => ({
              ref: e.ref,
              provider: e.provider,
              chat: e.chatName,
              sender: e.sender,
              time: e.time?.slice(0, 16) || '',
              text: e.text,
            })),
          };
          const raw = await askModel(chosen, modelStore.credentials(chosen), SYNTHESIS_INSTRUCTION, promptPayload);
          const aiOut = decodeSynthesisResponse(raw, enriched);
          if (aiOut) {
            usedModel = true;
            digestTitle = aiOut.digestTitle;
            digestMarkdown = aiOut.digestMarkdown;
            highlights = aiOut.highlights;
            if (aiOut.proposals.length) {
              proposalsToSave = [...aiOut.proposals, ...proposalsToSave];
            }
          }
        } catch {
          // Graceful fallback to rule-generated proposals + markdown digest
        }
      }

      if (!digestMarkdown) {
        const items = radar.items || [];
        const focusText = proposalsToSave.length
          ? `重点围绕「${proposalsToSave.slice(0, 2).map((p) => p.title).join('」与「')}」等 ${proposalsToSave.length} 个事项`
          : '暂无紧迫待办事项';
        digestMarkdown = `最近 ${days} 天跨平台共捕捉 ${items.length} 条高信号消息（@我 ${radar.counts?.mentions || 0}、待办 ${radar.counts?.todos || 0}、文件 ${radar.counts?.documents || 0}），并识别出 ${openLoops.length} 项未闭环承诺。当前建议优先处理：${focusText}。${upcomingEvents.length ? ` 未来 24 小时共有 ${upcomingEvents.length} 场日历会议已关联聊天上下文。` : ''}`;
        highlights = proposalsToSave.slice(0, 5).map((p) => p.title);
      }

      const autoResolved = await autoResolveCompletedProposals(threads);
      const { inserted } = await assistantStore.upsertProposals(proposalsToSave);
      const autoExecuted = await applyAutoPolicies(inserted);
      const briefing = await assistantStore.saveBriefing({
        dayKey,
        title: digestTitle,
        digestMarkdown,
        highlights,
        stats: {
          radarTotal: (radar.items || []).length,
          openLoops: openLoops.length,
          upcomingEvents: upcomingEvents.length,
          newProposals: inserted.length,
          autoExecuted: autoExecuted.length,
          autoResolved: autoResolved.length,
          usedModel,
        },
      });
      if (latestItemTs > watermark) await assistantStore.setWatermark('proactive_last_ts', latestItemTs);

      const snapshot = await getWorkspaceState();
      notify?.({ type: 'updated', insertedCount: inserted.length, autoExecutedCount: autoExecuted.length, autoResolvedCount: autoResolved.length, snapshot });
      return { ok: true, usedModel, insertedCount: inserted.length, autoExecutedCount: autoExecuted.length, autoResolvedCount: autoResolved.length, briefing, snapshot };
    })();
    try {
      return await inflight;
    } finally {
      inflight = null;
    }
  }

  async function askAndPersist({ question, modelId, provider, chatId, chatName, messages } = {}) {
    const cleanQ = String(question || '').trim().slice(0, 800);
    if (!cleanQ) throw new Error('请输入要分析的问题。');
    const chosen = modelStore?.get?.(modelId);
    if (!chosen?.tested) throw new Error('请先在设置中测试并选择可用 AI 模型。');

    let rawRows = [];
    if (Array.isArray(messages) && messages.length) {
      rawRows = messages.map((m, idx) => ({ ...m, id: m.id || `sel-${idx + 1}`, provider: provider || m.provider || 'chat', chatId: chatId || m.chatId || '', chatName: chatName || m.chatName || '已选记录' }));
    } else {
      const terms = extractSearchTerms(cleanQ);
      if (searchIndex?.searchAcross) {
        const hits = await searchIndex.searchAcross({ q: terms[0] || cleanQ.slice(0, 24), limit: 60 }).catch(() => null);
        if (hits?.results?.length) rawRows.push(...hits.results);
      }
      const radar = await scanRadar({ days: 7, getWechat, getWhatsapp, maxChats: 14 }).catch(() => ({ items: [] }));
      for (const r of radar.items || []) rawRows.push({ ...r, text: r.body });
    }
    const evidence = normalizeMessagesToEvidence(rawRows);
    if (!evidence.length) throw new Error('未找到与该问题相关的跨平台聊天记录。');

    const instruction = [
      '你是 ChatsHub 的跨会话智能助理。只能依据提供的聊天证据回答问题，不要编造信息。',
      '只返回合法 JSON：{"answer":"完整解答，用[1][2]标注证据编号","citations":[{"claim":"关键结论","refs":[1,2]}]}。',
    ].join('\n');
    const raw = await askModel(chosen, modelStore.credentials(chosen), instruction, {
      question: cleanQ,
      evidence: evidence.map((e) => ({ ref: e.ref, chat: e.chatName, sender: e.sender, time: e.time?.slice(0, 16) || '', text: e.text })),
    });
    const decoded = decodeAssistantReply(raw, evidence);
    const dayKey = localDayKey();
    const record = {
      id: randomUUID(),
      question: cleanQ,
      answer: decoded.answer,
      citations: decoded.citations,
      evidenceCount: evidence.length,
      modelName: chosen.name,
      createdAt: Date.now(),
    };
    const briefing = await assistantStore.appendQaRecord(dayKey, record);
    return { ok: true, record, briefing };
  }

  async function approveProposal(id, overrides = {}) {
    const prop = await assistantStore.getProposal(id);
    if (!prop) throw new Error('找不到该提案。');
    const nextPayload = { ...(prop.payload || {}) };
    if (overrides.title) nextPayload.title = overrides.title;
    if (overrides.startIso) nextPayload.startIso = overrides.startIso;
    if (overrides.endIso) nextPayload.endIso = overrides.endIso;
    if (overrides.dueIso) nextPayload.dueIso = overrides.dueIso;
    if (overrides.draftReply !== undefined) nextPayload.draftReply = overrides.draftReply;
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

  async function updateProposalDetails(id, patch = {}) {
    const prop = await assistantStore.getProposal(id);
    if (!prop) throw new Error('找不到该提案。');
    const nextPayload = { ...(prop.payload || {}) };
    if (typeof patch.title === 'string' && patch.title.trim()) nextPayload.title = patch.title.trim().slice(0, 200);
    if (typeof patch.startIso === 'string') nextPayload.startIso = patch.startIso;
    if (typeof patch.endIso === 'string') nextPayload.endIso = patch.endIso;
    if (typeof patch.dueIso === 'string') nextPayload.dueIso = patch.dueIso;
    if (typeof patch.draftReply === 'string') nextPayload.draftReply = patch.draftReply.slice(0, 2000);
    const updated = await assistantStore.updateProposal(id, {
      ...(typeof patch.status === 'string' ? { status: patch.status } : {}),
      ...(typeof patch.title === 'string' && patch.title.trim() ? { title: patch.title.trim().slice(0, 200) } : {}),
      ...(typeof patch.summary === 'string' ? { summary: patch.summary.slice(0, 1000) } : {}),
      payload: nextPayload,
    });
    notify?.({ type: 'proposal-updated', proposal: updated });
    return { ok: true, proposal: updated };
  }

  async function refineProposalDraft(id, { instruction = '', modelId } = {}) {
    const prop = await assistantStore.getProposal(id);
    if (!prop) throw new Error('找不到该提案。');
    const cleanInst = String(instruction || '').trim().slice(0, 300);
    if (!cleanInst) throw new Error('请输入想要调整或补充的指令。');
    const chosen = modelStore?.get?.(modelId);
    if (!chosen?.tested) throw new Error('请先在「设置 → AI 能力」测试并选择默认模型。');

    let extraHistory = [];
    if (searchIndex?.searchAcross && /历史|上次|报价|合同|之前|查/.test(cleanInst)) {
      const terms = extractSearchTerms(`${prop.title} ${cleanInst}`);
      const hits = await searchIndex.searchAcross({ q: terms[0] || prop.title.slice(0, 12), limit: 8 }).catch(() => null);
      if (hits?.results?.length) extraHistory = hits.results;
    }

    const promptInst = '你是 ChatsHub 个人幕僚。请根据用户的微调要求改写当前事件的回复草稿或标题说明。只返回 JSON：{"title":"优化后标题（可选）","summary":"更新后的背景说明（可选）","draftReply":"可直接复制发送的中文回复草稿"}。绝不编造不存在的数据。';
    const raw = await askModel(chosen, modelStore.credentials(chosen), promptInst, {
      proposal: { kind: prop.kind, title: prop.title, summary: prop.summary, currentDraft: prop.payload?.draftReply || '' },
      evidence: (prop.evidence || []).slice(0, 6),
      extraHistory: extraHistory.slice(0, 6).map((h) => ({ chat: h.chatName, sender: h.sender, text: h.text || h.body })),
      userInstruction: cleanInst,
    });
    let parsed;
    try { parsed = JSON.parse(String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); } catch { parsed = null; }
    if (!parsed?.draftReply && !parsed?.summary) throw new Error('模型未能返回有效改写结果，请重试。');
    return updateProposalDetails(id, {
      ...(typeof parsed.title === 'string' && parsed.title.trim() ? { title: parsed.title.trim() } : {}),
      ...(typeof parsed.summary === 'string' && parsed.summary.trim() ? { summary: parsed.summary.trim() } : {}),
      ...(typeof parsed.draftReply === 'string' ? { draftReply: parsed.draftReply.trim() } : {}),
    });
  }

  async function undoProposal(id) {
    const prop = await assistantStore.getProposal(id);
    if (!prop) throw new Error('找不到该提案。');
    if (prop.externalRef) await connectors.undo(prop.externalRef);
    const updated = await assistantStore.updateProposal(id, { status: 'undone', externalRef: null });
    notify?.({ type: 'proposal-updated', proposal: updated });
    return { ok: true, proposal: updated };
  }

  async function dismissProposal(id) {
    const updated = await assistantStore.updateProposal(id, { status: 'dismissed' });
    if (!updated) throw new Error('找不到该提案。');
    notify?.({ type: 'proposal-updated', proposal: updated });
    return { ok: true, proposal: updated };
  }

  async function getWorkspaceState() {
    const [proposals, briefings] = await Promise.all([
      assistantStore.listProposals({ status: 'all', limit: 120 }),
      assistantStore.listBriefings(14),
    ]);
    return {
      ok: true,
      connectors: connectors.status(),
      proposals,
      briefings,
      counts: {
        pending: proposals.filter((p) => p.status === 'pending').length,
        executed: proposals.filter((p) => p.status === 'approved' || p.status === 'auto_executed' || p.status === 'auto_resolved').length,
        resolved: proposals.filter((p) => p.status === 'auto_resolved').length,
        openLoops: proposals.filter((p) => p.status === 'pending' && p.kind === 'open_loop').length,
        conflicts: proposals.filter((p) => p.status === 'pending' && p.kind === 'conflict_alert').length,
      },
    };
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
  }

  return {
    runCycle,
    askAndPersist,
    approveProposal,
    updateProposalDetails,
    refineProposalDraft,
    undoProposal,
    dismissProposal,
    autoResolveCompletedProposals,
    getWorkspaceState,
    startAutopilot,
    stopAutopilot,
    detectOpenLoopsFromThreads,
    buildRuleProposals,
  };
}

module.exports = {
  localDayKey,
  parseRelativeSchedule,
  detectOpenLoopsFromThreads,
  buildRuleProposals,
  createProactiveEngine,
};
