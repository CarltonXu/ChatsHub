'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHmac, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');

const CONNECTOR_IDS = ['calendar', 'reminders', 'notes', 'markdown', 'ics', 'webhook'];
const CONNECTOR_MODES = ['approval', 'auto_high_confidence', 'manual'];
const MISSED_REPLY_MODES = ['precision', 'digest', 'whitelist'];
// 黑名单上限：群聊多时 200 远远不够（实测需要三四百），放宽到 9999 基本等于不限。
const MAX_BLACKLIST_ENTRIES = 9999;

const LEGACY_DEFAULT_CUSTOM_PROMPT = '重点关注真实的工作任务、项目排期、合同报价变更、客户跟进、以及需要我本人回复或承诺交付的事项。群内日常闲聊、玩笑、抢红包、拼单、纯表情互动以及寒暄请全部忽略，不要作为待办。';
const DEFAULT_CUSTOM_PROMPT = [
  '1. 个人相关性：仅关注与我直接相关的工作事项（群聊中 @我、我做过应答回复或参与推进的对话、以及我发出的承诺与跟进），其余与我无关的第三方讨论一律忽略；单聊/私聊中的工作诉求默认纳入。',
  '2. 真实待办过滤：重点识别真实的工作任务、项目排期、合同报价变更、客户跟进与交付事项；若我的回复仅仅是礼貌应答或普通聊天（无后续任务价值的“收到/好的/哈哈”及群内寒暄、玩笑、抢红包、拼单、纯表情互动），请忽略不要建卡。',
  '3. 上下文关联与闭环：强烈结合前后多轮聊天上下文分析，只要新消息与已有待办相关（哪怕换了口语表达或跨会话协同），应自动归并补充原待办的时间线并更新进展；沟通已明确收尾、确认定案或无需继续跟进时，及时完结对应待办。',
].join('\n');

const DEFAULT_CONFIG = () => ({
  autopilot: true,
  autoIntervalMinutes: 30,
  initialScanDays: 3,
  desktopNotify: false,
  crossChatCloudAllowed: false,
  customPrompt: DEFAULT_CUSTOM_PROMPT,
  blacklist: [],
  missedReplyRadar: {
    enabled: true,
    mode: 'precision',
    thresholdHours: 2,
    maxAgeHours: 24,
    includeGroupsMentioned: true,
    requirePriorInteraction: true,
    aiVerify: true,
    autoSyncExternal: false,
    mutedChats: [],
    whitelistChats: [],
  },
  briefingSchedule: {
    morningEnabled: false,
    morningTime: '09:00',
    eveningEnabled: false,
    eveningTime: '18:30',
    channels: { desktop: true, wechatBot: true, webhook: false },
    webhookUrl: '',
    webhookFormat: 'auto',
    webhookSecret: '',
  },
  connectors: {
    calendar: { enabled: false, authorized: false, targetName: '', mode: 'approval', lastError: '', verifiedAt: 0 },
    reminders: { enabled: false, authorized: false, targetName: '', mode: 'approval', lastError: '', verifiedAt: 0 },
    notes: { enabled: false, authorized: false, targetName: '', mode: 'approval', lastError: '', verifiedAt: 0 },
    markdown: { enabled: false, authorized: false, targetName: '', mode: 'approval', lastError: '', verifiedAt: 0 },
    ics: { enabled: false, authorized: false, targetName: '', mode: 'approval', lastError: '', verifiedAt: 0 },
    webhook: { enabled: false, authorized: false, targetName: '', mode: 'approval', format: 'auto', secret: '', lastError: '', verifiedAt: 0 },
  },
});

function runOsascriptJxa(script, payload, { timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-l', 'JavaScript', '-e', script];
    if (payload !== undefined) args.push(JSON.stringify(payload));
    execFile(
      '/usr/bin/osascript',
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const raw = `${stderr || ''}\n${err.message || ''}`.trim();
          const denied = /-1743|-10004|not authorized|permission|privacy/i.test(raw);
          const error = new Error(denied
            ? 'macOS 未授予应用访问权限，请前往「系统设置 → 隐私与安全性」允许 ChatsHub 控制对应应用。'
            : (raw || '系统脚本执行失败。'));
          error.code = denied ? 'PERMISSION_DENIED' : 'OSASCRIPT_ERROR';
          error.raw = raw;
          return reject(error);
        }
        const txt = String(stdout || '').trim();
        if (!txt) return resolve(null);
        try {
          resolve(JSON.parse(txt));
        } catch {
          resolve({ raw: txt });
        }
      },
    );
  });
}

// Safely convert plain text into simple escaped HTML paragraphs for Notes.app.
function textToNotesHtml(title, body) {
  const esc = (s) => String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const lines = String(body || '').split(/\r?\n/).map((line) => `<div>${line ? esc(line) : '<br>'}</div>`).join('');
  return `<h1>${esc(title)}</h1>${lines}`;
}

function sanitizeFileSlug(input) {
  const clean = String(input || 'ChatsHub-笔记')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
  return clean || 'ChatsHub-Note';
}

const JXA_PROBE = {
  calendar: `function run() {
    var app = Application('Calendar');
    var names = [];
    var cals = app.calendars();
    for (var i = 0; i < cals.length; i++) {
      try { if (cals[i].writable()) names.push(String(cals[i].name())); } catch (e) {}
    }
    if (!names.length) {
      for (var j = 0; j < cals.length; j++) names.push(String(cals[j].name()));
    }
    return JSON.stringify({ targets: names });
  }`,
  reminders: `function run() {
    var app = Application('Reminders');
    var names = [];
    var lists = app.lists();
    for (var i = 0; i < lists.length; i++) names.push(String(lists[i].name()));
    return JSON.stringify({ targets: names });
  }`,
  notes: `function run() {
    var app = Application('Notes');
    var names = [];
    var folders = app.folders();
    for (var i = 0; i < folders.length; i++) names.push(String(folders[i].name()));
    return JSON.stringify({ targets: names });
  }`,
};

const JXA_EXEC = {
  calendarCreate: `function run(argv) {
    var p = JSON.parse(argv[0]);
    var app = Application('Calendar');
    var cal = null;
    var cals = app.calendars();
    if (p.targetName) {
      for (var i = 0; i < cals.length; i++) {
        if (String(cals[i].name()) === p.targetName) { cal = cals[i]; break; }
      }
    }
    if (!cal) {
      for (var j = 0; j < cals.length; j++) {
        try { if (cals[j].writable()) { cal = cals[j]; break; } } catch (e) {}
      }
    }
    if (!cal && cals.length) cal = cals[0];
    if (!cal) throw new Error('未找到可用的本地日历');
    var start = new Date(p.startIso);
    var end = new Date(p.endIso);
    var ev = app.Event({
      summary: p.title,
      startDate: start,
      endDate: end,
      description: p.notes || '',
      location: p.location || ''
    });
    cal.events.push(ev);
    return JSON.stringify({ externalId: String(ev.uid()), targetName: String(cal.name()) });
  }`,
  calendarDelete: `function run(argv) {
    var p = JSON.parse(argv[0]);
    var app = Application('Calendar');
    var cals = app.calendars();
    for (var i = 0; i < cals.length; i++) {
      var evs = cals[i].events.whose({ uid: p.externalId })();
      if (evs && evs.length) {
        app.delete(evs[0]);
        return JSON.stringify({ removed: true });
      }
    }
    return JSON.stringify({ removed: false });
  }`,
  calendarUpcoming: `function run(argv) {
    var p = JSON.parse(argv[0]);
    var app = Application('Calendar');
    var startMs = p.fromMs, endMs = p.untilMs;
    var out = [];
    var cals = app.calendars();
    for (var i = 0; i < cals.length && out.length < 30; i++) {
      var calName = String(cals[i].name());
      var evs = [];
      try { evs = cals[i].events.whose({ _and: [{ startDate: { _greaterThanEquals: new Date(startMs) } }, { startDate: { _lessThanEquals: new Date(endMs) } }] })(); } catch (e) {}
      for (var j = 0; j < evs.length && out.length < 30; j++) {
        try {
          out.push({
            uid: String(evs[j].uid()),
            title: String(evs[j].summary() || ''),
            calendar: calName,
            startIso: evs[j].startDate().toISOString(),
            endIso: evs[j].endDate().toISOString(),
            notes: String(evs[j].description() || '').slice(0, 300),
            location: String(evs[j].location() || '').slice(0, 120)
          });
        } catch (e) {}
      }
    }
    return JSON.stringify({ events: out });
  }`,
  reminderCreate: `function run(argv) {
    var p = JSON.parse(argv[0]);
    var app = Application('Reminders');
    var list = null;
    var lists = app.lists();
    if (p.targetName) {
      for (var i = 0; i < lists.length; i++) {
        if (String(lists[i].name()) === p.targetName) { list = lists[i]; break; }
      }
    }
    if (!list) {
      try { list = app.defaultList(); } catch (e) {}
    }
    if (!list && lists.length) list = lists[0];
    if (!list) throw new Error('未找到可用的提醒事项列表');
    var props = { name: p.title, body: p.notes || '' };
    if (p.dueIso) props.dueDate = new Date(p.dueIso);
    var item = app.Reminder(props);
    list.reminders.push(item);
    return JSON.stringify({ externalId: String(item.id()), targetName: String(list.name()) });
  }`,
  reminderDelete: `function run(argv) {
    var p = JSON.parse(argv[0]);
    var app = Application('Reminders');
    var lists = app.lists();
    for (var i = 0; i < lists.length; i++) {
      var items = lists[i].reminders.whose({ id: p.externalId })();
      if (items && items.length) {
        app.delete(items[0]);
        return JSON.stringify({ removed: true });
      }
    }
    return JSON.stringify({ removed: false });
  }`,
  noteCreate: `function run(argv) {
    var p = JSON.parse(argv[0]);
    var app = Application('Notes');
    var folder = null;
    var folders = app.folders();
    if (p.targetName) {
      for (var i = 0; i < folders.length; i++) {
        if (String(folders[i].name()) === p.targetName) { folder = folders[i]; break; }
      }
    }
    if (!folder) {
      try { folder = app.defaultAccount().defaultFolder(); } catch (e) {}
    }
    if (!folder && folders.length) folder = folders[0];
    if (!folder) throw new Error('未找到可用的备忘录文件夹');
    var note = app.Note({ body: p.html });
    folder.notes.push(note);
    return JSON.stringify({ externalId: String(note.id()), targetName: String(folder.name()) });
  }`,
  noteDelete: `function run(argv) {
    var p = JSON.parse(argv[0]);
    var app = Application('Notes');
    var folders = app.folders();
    for (var i = 0; i < folders.length; i++) {
      var notes = folders[i].notes.whose({ id: p.externalId })();
      if (notes && notes.length) {
        app.delete(notes[0]);
        return JSON.stringify({ removed: true });
      }
    }
    return JSON.stringify({ removed: false });
  }`,
  reminderAppendNote: `function run(argv) {
    var p = JSON.parse(argv[0]);
    var app = Application('Reminders');
    var lists = app.lists();
    for (var i = 0; i < lists.length; i++) {
      var items = lists[i].reminders.whose({ id: p.externalId })();
      if (items && items.length) {
        var cur = String(items[0].body() || '');
        if (!p.completed || cur.indexOf(p.noteLine) === -1) items[0].body = cur ? (cur + '\\n\\n' + p.noteLine) : p.noteLine;
        if (p.completed && !items[0].completed()) items[0].completed = true;
        return JSON.stringify({ updated: true });
      }
    }
    return JSON.stringify({ updated: false });
  }`,
  calendarAppendNote: `function run(argv) {
    var p = JSON.parse(argv[0]);
    var app = Application('Calendar');
    var cals = app.calendars();
    for (var i = 0; i < cals.length; i++) {
      var evs = cals[i].events.whose({ uid: p.externalId })();
      if (evs && evs.length) {
        var cur = String(evs[0].description() || '');
        if (!p.completed || cur.indexOf(p.noteLine) === -1) evs[0].description = cur ? (cur + '\\n\\n' + p.noteLine) : p.noteLine;
        return JSON.stringify({ updated: true });
      }
    }
    return JSON.stringify({ updated: false });
  }`,
  noteAppendNote: `function run(argv) {
    var p = JSON.parse(argv[0]);
    var folders = Application('Notes').folders();
    for (var i = 0; i < folders.length; i++) {
      var notes = folders[i].notes.whose({ id: p.externalId })();
      if (notes && notes.length) {
        var body = String(notes[0].body() || '');
        if (!p.completed || body.indexOf('[已完成]') === -1) notes[0].body = body + p.html;
        return JSON.stringify({ updated: true });
      }
    }
    return JSON.stringify({ updated: false });
  }`,
  reminderReopen: `function run(argv) {
    var p = JSON.parse(argv[0]);
    var lists = Application('Reminders').lists();
    for (var i = 0; i < lists.length; i++) {
      var items = lists[i].reminders.whose({ id: p.externalId })();
      if (items && items.length) {
        if (items[0].completed()) items[0].completed = false;
        if (p.noteLine) {
          var cur = String(items[0].body() || '');
          items[0].body = cur ? (cur + '\\n\\n' + p.noteLine) : p.noteLine;
        }
        return JSON.stringify({ reopened: true });
      }
    }
    return JSON.stringify({ reopened: false });
  }`,
  reminderReadStates: `function run(argv) {
    var p = JSON.parse(argv[0]);
    var wanted = {};
    for (var k = 0; k < (p.externalIds || []).length; k++) wanted[p.externalIds[k]] = true;
    var states = {};
    var lists = Application('Reminders').lists();
    for (var i = 0; i < lists.length; i++) {
      var items = lists[i].reminders();
      for (var j = 0; j < items.length; j++) {
        var id = String(items[j].id());
        if (wanted[id]) states[id] = !!items[j].completed();
      }
    }
    return JSON.stringify({ states: states });
  }`,
};

function validateWebhookUrl(rawUrl) {
  const txt = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!txt) return '';
  let parsed;
  try {
    parsed = new URL(txt);
  } catch {
    throw new Error('Webhook 地址格式无效，请填写以 https:// 或 http:// 开头的完整地址。');
  }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.href.length > 512) {
    throw new Error('Webhook 仅支持 http/https 地址，且不能包含内嵌账号凭据。');
  }
  return parsed.href;
}

function detectWebhookFormat(url, explicit = 'auto') {
  if (['feishu', 'dingtalk', 'wecom', 'slack', 'json'].includes(explicit)) return explicit;
  const host = String(url || '').toLowerCase();
  if (host.includes('open.feishu.cn') || host.includes('open.larksuite.com')) return 'feishu';
  if (host.includes('oapi.dingtalk.com')) return 'dingtalk';
  if (host.includes('qyapi.weixin.qq.com')) return 'wecom';
  if (host.includes('hooks.slack.com')) return 'slack';
  return 'json';
}

function mergeChatScopeEntries(existing = [], additions = [], { max = 200, withReason = false, providers = ['wechat', 'whatsapp', 'mail'] } = {}) {
  const list = Array.isArray(existing) ? existing.map((item) => ({ ...item })) : [];
  const keys = new Set(list.map((item) => item.key));
  const batch = Array.isArray(additions) ? additions.slice(0, max) : [additions];
  for (const item of batch) {
    if (list.length >= max) break;
    if (!providers.includes(item?.provider) || typeof item.chatId !== 'string' || !item.chatId || item.chatId.length > 256) continue;
    const key = `${item.provider}:${item.chatId}`;
    if (keys.has(key)) continue;
    keys.add(key);
    list.unshift({
      key,
      provider: item.provider,
      chatId: item.chatId,
      chatName: String(item.chatName || item.chatId).slice(0, 120),
      addedAt: Number(item.addedAt || item.mutedAt || Date.now()),
      ...(withReason && item.reason ? { reason: String(item.reason).slice(0, 160) } : {}),
    });
  }
  return list.slice(0, max);
}

function normalizeMissedReplyRadar(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const mutedChats = mergeChatScopeEntries([], Array.isArray(r.mutedChats) ? [...r.mutedChats].reverse() : [], { max: 300, withReason: true });
  const whitelistChats = mergeChatScopeEntries([], Array.isArray(r.whitelistChats) ? [...r.whitelistChats].reverse() : [], { max: 200 });
  return {
    enabled: r.enabled !== false,
    mode: MISSED_REPLY_MODES.includes(r.mode) ? r.mode : 'precision',
    thresholdHours: Number.isFinite(Number(r.thresholdHours))
      ? Math.max(1, Math.min(72, Math.round(Number(r.thresholdHours))))
      : 2,
    maxAgeHours: Number.isFinite(Number(r.maxAgeHours))
      ? Math.max(6, Math.min(72, Math.round(Number(r.maxAgeHours))))
      : 24,
    includeGroupsMentioned: r.includeGroupsMentioned !== false,
    requirePriorInteraction: r.requirePriorInteraction !== false,
    aiVerify: r.aiVerify !== false,
    autoSyncExternal: r.autoSyncExternal === true,
    mutedChats,
    whitelistChats,
  };
}

function normalizeClockString(raw, fallback) {
  const m = String(raw || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallback;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

async function sendWebhookMessage({ url, format = 'auto', secret = '', title = 'ChatsHub 通知', markdown = '', fetchImpl = globalThis.fetch } = {}) {
  const validUrl = validateWebhookUrl(url);
  if (!validUrl) throw new Error('尚未配置有效的 Webhook 地址。');
  if (typeof fetchImpl !== 'function') throw new Error('当前运行环境缺少 HTTP 请求能力。');
  const resolvedFormat = detectWebhookFormat(validUrl, format);
  let postUrl = validUrl;
  const cleanTitle = String(title || 'ChatsHub 通知').slice(0, 120);
  const cleanMd = String(markdown || '').slice(0, 6000);
  let body;
  if (resolvedFormat === 'feishu') {
    const payload = {
      msg_type: 'interactive',
      card: {
        header: { title: { tag: 'plain_text', content: cleanTitle }, template: 'green' },
        elements: [{ tag: 'markdown', content: cleanMd || cleanTitle }],
      },
    };
    if (secret) {
      const ts = String(Math.floor(Date.now() / 1000));
      payload.timestamp = ts;
      payload.sign = createHmac('sha256', `${ts}\n${secret}`).update('').digest('base64');
    }
    body = JSON.stringify(payload);
  } else if (resolvedFormat === 'dingtalk') {
    if (secret) {
      const ts = Date.now();
      const sign = encodeURIComponent(createHmac('sha256', secret).update(`${ts}\n${secret}`).digest('base64'));
      const sep = postUrl.includes('?') ? '&' : '?';
      postUrl = `${postUrl}${sep}timestamp=${ts}&sign=${sign}`;
    }
    body = JSON.stringify({
      msgtype: 'markdown',
      markdown: { title: cleanTitle, text: `### ${cleanTitle}\n\n${cleanMd}` },
    });
  } else if (resolvedFormat === 'wecom') {
    body = JSON.stringify({
      msgtype: 'markdown',
      markdown: { content: `### ${cleanTitle}\n${cleanMd}` },
    });
  } else if (resolvedFormat === 'slack') {
    body = JSON.stringify({ text: `*${cleanTitle}*\n${cleanMd}` });
  } else {
    body = JSON.stringify({ source: 'ChatsHub', title: cleanTitle, markdown: cleanMd, sentAt: new Date().toISOString() });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  timer.unref?.();
  try {
    const resp = await fetchImpl(postUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body,
      signal: controller.signal,
    });
    if (!resp.ok) {
      const detail = await resp.text().catch(() => '');
      throw new Error(`Webhook 返回 HTTP ${resp.status}${detail ? `：${detail.slice(0, 120)}` : ''}`);
    }
    return { ok: true, format: resolvedFormat, status: resp.status };
  } finally {
    clearTimeout(timer);
  }
}

function createConnectorManager(configFile, { platform = process.platform, runScript = runOsascriptJxa, fetchImpl } = {}) {
  let state = DEFAULT_CONFIG();

  function normalizeState(raw) {
    const base = DEFAULT_CONFIG();
    if (!raw || typeof raw !== 'object') return base;
    base.autopilot = raw.autopilot !== false;
    base.autoIntervalMinutes = Number.isInteger(raw.autoIntervalMinutes) ? Math.max(10, Math.min(240, raw.autoIntervalMinutes)) : 30;
    base.initialScanDays = Number.isInteger(raw.initialScanDays) ? Math.max(1, Math.min(30, raw.initialScanDays)) : 3;
    base.desktopNotify = raw.desktopNotify === true;
    base.crossChatCloudAllowed = raw.crossChatCloudAllowed === true;
    const rawPrompt = typeof raw.customPrompt === 'string' ? raw.customPrompt.trim().slice(0, 1200) : '';
    base.customPrompt = !rawPrompt || rawPrompt === LEGACY_DEFAULT_CUSTOM_PROMPT
      ? DEFAULT_CUSTOM_PROMPT
      : rawPrompt;
    if (Array.isArray(raw.blacklist)) {
      const seen = new Set();
      for (const b of raw.blacklist.slice(0, MAX_BLACKLIST_ENTRIES)) {
        if (!b || !b.provider || !b.chatId) continue;
        const key = `${b.provider}:${b.chatId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        base.blacklist.push({
          key,
          provider: String(b.provider).slice(0, 24),
          chatId: String(b.chatId).slice(0, 256),
          chatName: String(b.chatName || b.chatId).slice(0, 120),
          addedAt: Number(b.addedAt || Date.now()),
        });
      }
    }
    for (const id of CONNECTOR_IDS) {
      const src = raw.connectors?.[id];
      if (!src || typeof src !== 'object') continue;
      base.connectors[id] = {
        enabled: src.enabled === true,
        authorized: src.authorized === true,
        targetName: typeof src.targetName === 'string' ? src.targetName.slice(0, 512) : '',
        mode: CONNECTOR_MODES.includes(src.mode) ? src.mode : 'approval',
        ...(id === 'webhook' ? {
          format: ['auto', 'feishu', 'dingtalk', 'wecom', 'slack', 'json'].includes(src.format) ? src.format : 'auto',
          secret: typeof src.secret === 'string' ? src.secret.slice(0, 240) : '',
        } : {}),
        lastError: typeof src.lastError === 'string' ? src.lastError.slice(0, 300) : '',
        verifiedAt: Number.isFinite(src.verifiedAt) ? src.verifiedAt : 0,
      };
    }
    if (raw.missedReplyRadar && typeof raw.missedReplyRadar === 'object') {
      base.missedReplyRadar = normalizeMissedReplyRadar(raw.missedReplyRadar);
    }
    if (raw.briefingSchedule && typeof raw.briefingSchedule === 'object') {
      const bs = raw.briefingSchedule;
      let webhookUrl = '';
      try { webhookUrl = validateWebhookUrl(bs.webhookUrl || ''); } catch { webhookUrl = ''; }
      base.briefingSchedule = {
        morningEnabled: bs.morningEnabled === true,
        morningTime: normalizeClockString(bs.morningTime, '09:00'),
        eveningEnabled: bs.eveningEnabled === true,
        eveningTime: normalizeClockString(bs.eveningTime, '18:30'),
        channels: {
          desktop: bs.channels?.desktop !== false,
          wechatBot: bs.channels?.wechatBot !== false,
          webhook: bs.channels?.webhook === true,
        },
        webhookUrl,
        webhookFormat: ['auto', 'feishu', 'dingtalk', 'wecom', 'slack', 'json'].includes(bs.webhookFormat) ? bs.webhookFormat : 'auto',
        webhookSecret: typeof bs.webhookSecret === 'string' ? bs.webhookSecret.slice(0, 240) : '',
      };
    }
    return base;
  }

  if (configFile && fs.existsSync(configFile)) {
    try {
      state = normalizeState(JSON.parse(fs.readFileSync(configFile, 'utf8')));
    } catch {
      state = DEFAULT_CONFIG();
    }
  }

  function save() {
    if (!configFile) return;
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    const temp = `${configFile}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, configFile);
    } catch (e) {
      try { fs.unlinkSync(temp); } catch { /* ignore */ }
      throw e;
    }
  }

  const isMac = platform === 'darwin';

  function status() {
    return {
      ok: true,
      platform,
      autopilot: state.autopilot,
      autoIntervalMinutes: state.autoIntervalMinutes,
      initialScanDays: state.initialScanDays,
      desktopNotify: state.desktopNotify,
      crossChatCloudAllowed: state.crossChatCloudAllowed,
      customPrompt: state.customPrompt,
      defaultCustomPrompt: DEFAULT_CUSTOM_PROMPT,
      blacklist: state.blacklist,
      missedReplyRadar: {
        ...state.missedReplyRadar,
        mutedChats: (state.missedReplyRadar.mutedChats || []).map((x) => ({ ...x })),
        whitelistChats: (state.missedReplyRadar.whitelistChats || []).map((x) => ({ ...x })),
      },
      briefingSchedule: {
        ...state.briefingSchedule,
        channels: { ...state.briefingSchedule.channels },
        hasWebhookSecret: !!state.briefingSchedule.webhookSecret,
        webhookSecret: '',
      },
      connectors: Object.fromEntries(CONNECTOR_IDS.map((id) => {
        const c = state.connectors[id];
        const macOnly = ['calendar', 'reminders', 'notes'].includes(id);
        const supported = !macOnly || isMac;
        if (id === 'webhook') {
          return [id, { ...c, hasSecret: !!c.secret, secret: '', supported }];
        }
        return [id, { ...c, supported }];
      })),
    };
  }

  function isBlacklisted(provider, chatId) {
    const key = `${provider}:${chatId}`;
    return state.blacklist.some((b) => b.key === key);
  }

  function updatePreferences(patch = {}) {
    if (typeof patch.autopilot === 'boolean') state.autopilot = patch.autopilot;
    if (Number.isInteger(patch.autoIntervalMinutes)) {
      state.autoIntervalMinutes = Math.max(10, Math.min(240, patch.autoIntervalMinutes));
    }
    if (Number.isInteger(patch.initialScanDays)) state.initialScanDays = Math.max(1, Math.min(30, patch.initialScanDays));
    if (typeof patch.desktopNotify === 'boolean') state.desktopNotify = patch.desktopNotify;
    if (typeof patch.crossChatCloudAllowed === 'boolean') state.crossChatCloudAllowed = patch.crossChatCloudAllowed;
    if (typeof patch.customPrompt === 'string') {
      state.customPrompt = patch.customPrompt.trim().slice(0, 1200) || DEFAULT_CUSTOM_PROMPT;
    }
    const blAdditions = Array.isArray(patch.blacklistAdd) ? patch.blacklistAdd : (patch.blacklistAdd ? [patch.blacklistAdd] : []);
    if (blAdditions.length) {
      state.blacklist = mergeChatScopeEntries(state.blacklist, blAdditions, { max: MAX_BLACKLIST_ENTRIES, providers: ['wechat', 'whatsapp'] });
    }
    if (typeof patch.blacklistRemoveKey === 'string') {
      state.blacklist = state.blacklist.filter((b) => b.key !== patch.blacklistRemoveKey);
    }
    if (patch.connector && CONNECTOR_IDS.includes(patch.connector)) {
      const c = state.connectors[patch.connector];
      if (typeof patch.enabled === 'boolean') c.enabled = patch.enabled;
      if (typeof patch.targetName === 'string') c.targetName = patch.targetName.slice(0, 512);
      if (CONNECTOR_MODES.includes(patch.mode)) c.mode = patch.mode;
      if (patch.connector === 'webhook') {
        if (['auto', 'feishu', 'dingtalk', 'wecom', 'slack', 'json'].includes(patch.format)) c.format = patch.format;
        if (typeof patch.secret === 'string' && patch.secret.trim()) c.secret = patch.secret.trim().slice(0, 240);
        if (patch.clearSecret === true) c.secret = '';
      }
    }
    if (patch.missedReplyRadar && typeof patch.missedReplyRadar === 'object') {
      const r = patch.missedReplyRadar;
      if (typeof r.enabled === 'boolean') state.missedReplyRadar.enabled = r.enabled;
      if (MISSED_REPLY_MODES.includes(r.mode)) state.missedReplyRadar.mode = r.mode;
      if (Number.isFinite(Number(r.thresholdHours))) {
        state.missedReplyRadar.thresholdHours = Math.max(1, Math.min(72, Math.round(Number(r.thresholdHours))));
      }
      if (Number.isFinite(Number(r.maxAgeHours))) {
        state.missedReplyRadar.maxAgeHours = Math.max(6, Math.min(72, Math.round(Number(r.maxAgeHours))));
      }
      if (typeof r.includeGroupsMentioned === 'boolean') state.missedReplyRadar.includeGroupsMentioned = r.includeGroupsMentioned;
      if (typeof r.requirePriorInteraction === 'boolean') state.missedReplyRadar.requirePriorInteraction = r.requirePriorInteraction;
      if (typeof r.aiVerify === 'boolean') state.missedReplyRadar.aiVerify = r.aiVerify;
      if (typeof r.autoSyncExternal === 'boolean') state.missedReplyRadar.autoSyncExternal = r.autoSyncExternal;
      if (Array.isArray(r.mutedChats)) {
        state.missedReplyRadar.mutedChats = normalizeMissedReplyRadar({ mutedChats: r.mutedChats }).mutedChats;
      }
      if (r.muteAdd) {
        state.missedReplyRadar.mutedChats = mergeChatScopeEntries(state.missedReplyRadar.mutedChats, r.muteAdd, { max: 300, withReason: true });
      }
      if (typeof r.muteRemoveKey === 'string') {
        state.missedReplyRadar.mutedChats = (state.missedReplyRadar.mutedChats || []).filter((item) => item.key !== r.muteRemoveKey);
      }
      if (Array.isArray(r.whitelistChats)) {
        state.missedReplyRadar.whitelistChats = normalizeMissedReplyRadar({ whitelistChats: r.whitelistChats }).whitelistChats;
      }
      if (r.whitelistAdd) {
        state.missedReplyRadar.whitelistChats = mergeChatScopeEntries(state.missedReplyRadar.whitelistChats, r.whitelistAdd, { max: 200 });
      }
      if (typeof r.whitelistRemoveKey === 'string') {
        state.missedReplyRadar.whitelistChats = (state.missedReplyRadar.whitelistChats || []).filter((item) => item.key !== r.whitelistRemoveKey);
      }
    }
    if (patch.briefingSchedule && typeof patch.briefingSchedule === 'object') {
      const bs = patch.briefingSchedule;
      if (typeof bs.morningEnabled === 'boolean') state.briefingSchedule.morningEnabled = bs.morningEnabled;
      if (typeof bs.morningTime === 'string') state.briefingSchedule.morningTime = normalizeClockString(bs.morningTime, state.briefingSchedule.morningTime);
      if (typeof bs.eveningEnabled === 'boolean') state.briefingSchedule.eveningEnabled = bs.eveningEnabled;
      if (typeof bs.eveningTime === 'string') state.briefingSchedule.eveningTime = normalizeClockString(bs.eveningTime, state.briefingSchedule.eveningTime);
      if (bs.channels && typeof bs.channels === 'object') {
        if (typeof bs.channels.desktop === 'boolean') state.briefingSchedule.channels.desktop = bs.channels.desktop;
        if (typeof bs.channels.wechatBot === 'boolean') state.briefingSchedule.channels.wechatBot = bs.channels.wechatBot;
        if (typeof bs.channels.webhook === 'boolean') state.briefingSchedule.channels.webhook = bs.channels.webhook;
      }
      if (typeof bs.webhookUrl === 'string') state.briefingSchedule.webhookUrl = validateWebhookUrl(bs.webhookUrl);
      if (['auto', 'feishu', 'dingtalk', 'wecom', 'slack', 'json'].includes(bs.webhookFormat)) state.briefingSchedule.webhookFormat = bs.webhookFormat;
      if (typeof bs.webhookSecret === 'string' && bs.webhookSecret.trim()) state.briefingSchedule.webhookSecret = bs.webhookSecret.trim().slice(0, 240);
      if (bs.clearWebhookSecret === true) state.briefingSchedule.webhookSecret = '';
    }
    save();
    return status();
  }

  async function authorize(connectorId, { folderPath, targetName, format, secret, testSend } = {}) {
    if (!CONNECTOR_IDS.includes(connectorId)) throw new Error('不支持的外部联动类型。');
    const c = state.connectors[connectorId];
    if (connectorId === 'markdown' || connectorId === 'ics') {
      const dir = String(folderPath || c.targetName || '').trim();
      if (!dir) throw new Error(connectorId === 'ics' ? '请选择 .ics 日历文件保存目录。' : '请选择本地 Markdown / Obsidian 目录。');
      const stat = await fsp.stat(dir).catch(() => null);
      if (!stat?.isDirectory()) throw new Error('所选路径不是有效文件夹。');
      await fsp.access(dir, fs.constants.W_OK);
      c.authorized = true;
      c.enabled = true;
      c.targetName = dir;
      c.lastError = '';
      c.verifiedAt = Date.now();
      save();
      return { ...status(), targets: [dir], connectorId };
    }
    if (connectorId === 'webhook') {
      const url = validateWebhookUrl(targetName || c.targetName || '');
      if (!url) throw new Error('请输入有效的 HTTP / HTTPS Webhook 地址。');
      const nextFormat = ['auto', 'feishu', 'dingtalk', 'wecom', 'slack', 'json'].includes(format) ? format : (c.format || 'auto');
      const nextSecret = typeof secret === 'string' && secret.trim() ? secret.trim().slice(0, 240) : (c.secret || '');
      if (testSend !== false) {
        await sendWebhookMessage({
          url,
          format: nextFormat,
          secret: nextSecret,
          title: 'ChatsHub 外部联动授权验证',
          markdown: '已成功连通外部 Webhook 通道，后续工作台待办可推送至此处。',
          fetchImpl,
        });
      }
      c.authorized = true;
      c.enabled = true;
      c.targetName = url;
      c.format = nextFormat;
      c.secret = nextSecret;
      c.lastError = '';
      c.verifiedAt = Date.now();
      save();
      return { ...status(), targets: [url], connectorId };
    }
    if (!isMac) throw new Error('Apple 原生应用联动仅支持 macOS；请使用本地 Markdown、.ics 日历导出或 Webhook。');
    try {
      const res = await runScript(JXA_PROBE[connectorId]);
      const targets = Array.isArray(res?.targets) ? res.targets : [];
      c.authorized = true;
      c.enabled = true;
      if (!c.targetName && targets[0]) c.targetName = targets[0];
      c.lastError = '';
      c.verifiedAt = Date.now();
      save();
      return { ...status(), targets, connectorId };
    } catch (e) {
      c.authorized = false;
      c.lastError = e.message;
      save();
      const err = new Error(e.message);
      err.needsSystemPrivacy = e.code === 'PERMISSION_DENIED';
      throw err;
    }
  }

  function validateDelivery(proposal, overrides = {}) {
    const payload = proposal?.payload || {};
    const targetConnector = CONNECTOR_IDS.includes(overrides.connector)
      ? overrides.connector
      : CONNECTOR_IDS.includes(payload.targetConnector)
        ? payload.targetConnector
        : (proposal?.kind === 'calendar_event' ? 'calendar' : (proposal?.kind === 'note_digest' || proposal?.kind === 'meeting_briefing') ? 'notes' : 'reminders');
    const c = state.connectors[targetConnector];
    if (!c?.authorized || !c?.enabled) {
      throw new Error(`请先在「设置 → 外部联动」中授权并启用「${connectorLabel(targetConnector)}」。`);
    }
    const targetName = overrides.targetName || c.targetName || '';
    if (targetConnector === 'markdown' && !targetName) throw new Error('尚未选择本地 Markdown 归档目录。');
    if (targetConnector === 'ics' && !targetName) throw new Error('尚未选择 .ics 日历文件保存目录。');
    if (targetConnector === 'webhook' && !targetName) throw new Error('尚未填写 Webhook 地址。');
    if (['calendar', 'reminders', 'notes'].includes(targetConnector) && !isMac) throw new Error('当前平台不支持执行 macOS 应用联动。');
    return { targetConnector, targetName };
  }

  const icsUtcStamp = (ms) => {
    const d = new Date(ms);
    return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}T${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}${String(d.getUTCSeconds()).padStart(2, '0')}Z`;
  };
  const icsEscape = (txt) => String(txt || '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');

  async function execute(proposal, overrides = {}) {
    const { targetConnector, targetName } = validateDelivery(proposal, overrides);
    const payload = proposal?.payload || {};

    const title = String(overrides.title || payload.title || proposal.title || 'ChatsHub 待办').trim().slice(0, 200);
    const notesParts = [
      String(overrides.summary || proposal.summary || '').trim(),
      payload.body ? `\n${String(payload.body).trim()}` : '',
    ];
    const shareableEvidence = (proposal.evidence || []).filter((entry) => !entry.localOnly);
    if (shareableEvidence.length) {
      const refs = shareableEvidence.slice(0, 4).map((ev) => {
        const dt = ev.timestamp ? new Date(ev.timestamp * 1000).toLocaleString('zh-CN', { hour12: false }) : '';
        return `- [${ev.chatName || '会话'}] ${ev.sender || ''}${dt ? ` (${dt})` : ''}：${ev.text || ''}`;
      }).join('\n');
      notesParts.push(`\n来源依据：\n${refs}`);
    }
    const fullNotes = notesParts.filter(Boolean).join('\n').trim();

    if (targetConnector === 'markdown') {
      const day = new Date().toISOString().slice(0, 10);
      const file = path.join(targetName, `${day}-${sanitizeFileSlug(title)}-${String(proposal.id || randomUUID()).slice(0, 6)}.md`);
      const md = [
        '---',
        `source: ChatsHub`,
        `kind: ${proposal.kind || 'note_digest'}`,
        `createdAt: ${new Date().toISOString()}`,
        '---',
        '',
        `# ${title}`,
        '',
        fullNotes,
        '',
      ].join('\n');
      await fsp.writeFile(file, md, { encoding: 'utf8', mode: 0o600 });
      return { connector: 'markdown', targetName, externalId: file, filePath: file };
    }

    if (targetConnector === 'ics') {
      const uid = `${String(proposal.id || randomUUID())}@chatshub.local`;
      const day = new Date().toISOString().slice(0, 10);
      const file = path.join(targetName, `${day}-${sanitizeFileSlug(title)}-${String(proposal.id || randomUUID()).slice(0, 6)}.ics`);
      const isEvent = proposal.kind === 'calendar_event' || !!(overrides.startIso || payload.startIso);
      const startMs = Date.parse(overrides.startIso || payload.startIso || overrides.dueIso || payload.dueIso || '') || (Date.now() + 3600_000);
      const endMs = Date.parse(overrides.endIso || payload.endIso || '') || (startMs + 3600_000);
      const lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//ChatsHub//Workbench//CN',
        'CALSCALE:GREGORIAN',
        isEvent ? 'BEGIN:VEVENT' : 'BEGIN:VTODO',
        `UID:${uid}`,
        `DTSTAMP:${icsUtcStamp(Date.now())}`,
        isEvent ? `DTSTART:${icsUtcStamp(startMs)}` : `DUE:${icsUtcStamp(startMs)}`,
        ...(isEvent ? [`DTEND:${icsUtcStamp(Math.max(endMs, startMs + 900_000))}`] : []),
        `SUMMARY:${icsEscape(title)}`,
        `DESCRIPTION:${icsEscape(fullNotes)}`,
        ...(payload.location ? [`LOCATION:${icsEscape(payload.location)}`] : []),
        ...(isEvent ? ['STATUS:CONFIRMED'] : ['STATUS:NEEDS-ACTION']),
        isEvent ? 'END:VEVENT' : 'END:VTODO',
        'END:VCALENDAR',
        '',
      ];
      await fsp.writeFile(file, lines.join('\r\n'), { encoding: 'utf8', mode: 0o600 });
      return { connector: 'ics', targetName, externalId: file, filePath: file };
    }

    if (targetConnector === 'webhook') {
      const c = state.connectors.webhook;
      const sendRes = await sendWebhookMessage({
        url: targetName,
        format: c?.format || 'auto',
        secret: c?.secret || '',
        title: `📌 ${title}`,
        markdown: fullNotes,
        fetchImpl,
      });
      return { connector: 'webhook', targetName, externalId: `${sendRes.format}:${Date.now()}` };
    }


    if (targetConnector === 'calendar') {
      const startMs = Date.parse(overrides.startIso || payload.startIso || '') || (Date.now() + 3600_000);
      const endMs = Date.parse(overrides.endIso || payload.endIso || '') || (startMs + 3600_000);
      const res = await runScript(JXA_EXEC.calendarCreate, {
        title,
        targetName,
        startIso: new Date(startMs).toISOString(),
        endIso: new Date(Math.max(endMs, startMs + 900_000)).toISOString(),
        notes: fullNotes,
        location: String(payload.location || '').slice(0, 140),
      });
      return { connector: 'calendar', targetName: res?.targetName || targetName, externalId: res?.externalId || '' };
    }

    if (targetConnector === 'reminders') {
      const dueMs = Date.parse(overrides.dueIso || payload.dueIso || '');
      const res = await runScript(JXA_EXEC.reminderCreate, {
        title,
        targetName,
        dueIso: Number.isFinite(dueMs) ? new Date(dueMs).toISOString() : '',
        notes: fullNotes,
      });
      return { connector: 'reminders', targetName: res?.targetName || targetName, externalId: res?.externalId || '' };
    }

    const res = await runScript(JXA_EXEC.noteCreate, {
      title,
      targetName,
      html: textToNotesHtml(title, fullNotes),
    });
    return { connector: 'notes', targetName: res?.targetName || targetName, externalId: res?.externalId || '' };
  }

  async function undo(externalRef) {
    if (!externalRef || !externalRef.connector) return { removed: false };
    if ((externalRef.connector === 'markdown' || externalRef.connector === 'ics') && externalRef.filePath) {
      await fsp.unlink(externalRef.filePath).catch(() => {});
      return { removed: true };
    }
    if (externalRef.connector === 'webhook') {
      return { removed: true };
    }
    if (!isMac || !externalRef.externalId) return { removed: false };
    const script = externalRef.connector === 'calendar'
      ? JXA_EXEC.calendarDelete
      : externalRef.connector === 'reminders'
        ? JXA_EXEC.reminderDelete
        : JXA_EXEC.noteDelete;
    const res = await runScript(script, { externalId: externalRef.externalId });
    return { removed: !!res?.removed };
  }

  async function readUpcomingCalendarEvents({ hours = 24 } = {}) {
    const c = state.connectors.calendar;
    if (!isMac || !c?.authorized || !c?.enabled) return [];
    const now = Date.now();
    try {
      const res = await runScript(JXA_EXEC.calendarUpcoming, {
        fromMs: now - 30 * 60_000,
        untilMs: now + Math.max(1, hours) * 3600_000,
      });
      return Array.isArray(res?.events) ? res.events : [];
    } catch {
      return [];
    }
  }

  async function appendOutcomeNote(externalRef, noteLine, { completed = false } = {}) {
    if (!externalRef || !noteLine) return { updated: false };
    const line = String(noteLine).slice(0, 400);
    if (externalRef.connector === 'markdown' && externalRef.filePath) {
      try {
        if (!completed || !(await fsp.readFile(externalRef.filePath, 'utf8')).includes(line))
          await fsp.appendFile(externalRef.filePath, `\n\n> ${line}\n`, 'utf8');
        return { updated: true };
      } catch {
        return { updated: false };
      }
    }
    if (externalRef.connector === 'ics' && externalRef.filePath) {
      try {
        let content = await fsp.readFile(externalRef.filePath, 'utf8');
        if (!content.includes(icsEscape(line))) {
          content = content.replace(/^DESCRIPTION:(.*)$/m, (_, cur) => `DESCRIPTION:${cur}\\n\\n${icsEscape(line)}`);
        }
        if (completed) {
          content = content.replace(/^STATUS:NEEDS-ACTION$/m, 'STATUS:COMPLETED');
        }
        await fsp.writeFile(externalRef.filePath, content, 'utf8');
        return { updated: true };
      } catch {
        return { updated: false };
      }
    }
    if (externalRef.connector === 'webhook' && externalRef.targetName) {
      const c = state.connectors.webhook;
      if (!c?.authorized || !c?.enabled) return { updated: false };
      try {
        await sendWebhookMessage({
          url: externalRef.targetName,
          format: c.format || 'auto',
          secret: c.secret || '',
          title: completed ? '✅ ChatsHub 事项已完结' : '📝 ChatsHub 事项进展更新',
          markdown: line,
          fetchImpl,
        });
        return { updated: true };
      } catch {
        return { updated: false };
      }
    }
    if (!isMac || !externalRef.externalId) return { updated: false };
    const script = externalRef.connector === 'calendar'
      ? JXA_EXEC.calendarAppendNote
      : externalRef.connector === 'reminders'
        ? JXA_EXEC.reminderAppendNote
        : externalRef.connector === 'notes' ? JXA_EXEC.noteAppendNote : null;
    if (!script) return { updated: false };
    try {
      const html = textToNotesHtml('', line).replace(/^<h1><\/h1>/, '');
      const res = await runScript(script, { externalId: externalRef.externalId, noteLine: line, html, completed });
      return { updated: !!res?.updated };
    } catch {
      return { updated: false };
    }
  }

  async function reopenExternal(externalRef, noteLine = '') {
    if (!externalRef) return { reopened: false };
    const line = noteLine ? String(noteLine).slice(0, 300) : '';
    if (externalRef.connector === 'markdown' && externalRef.filePath) {
      try {
        const text = await fsp.readFile(externalRef.filePath, 'utf8');
        let next = text.replace(/^- \[x\]/m, '- [ ]');
        if (line) next += `\n\n> [重新打开] ${line}\n`;
        await fsp.writeFile(externalRef.filePath, next, 'utf8');
        return { reopened: true };
      } catch {
        return { reopened: false };
      }
    }
    if (externalRef.connector === 'ics' && externalRef.filePath) {
      try {
        let content = await fsp.readFile(externalRef.filePath, 'utf8');
        content = content.replace(/^STATUS:COMPLETED$/m, 'STATUS:NEEDS-ACTION');
        if (line) content = content.replace(/^DESCRIPTION:(.*)$/m, (_, cur) => `DESCRIPTION:${cur}\\n\\n${icsEscape(`[重新打开] ${line}`)}`);
        await fsp.writeFile(externalRef.filePath, content, 'utf8');
        return { reopened: true };
      } catch {
        return { reopened: false };
      }
    }
    if (externalRef.connector === 'webhook' && externalRef.targetName) {
      return { reopened: true };
    }
    if (!isMac || !externalRef.externalId) return { reopened: false };
    if (externalRef.connector === 'reminders') {
      try {
        const res = await runScript(JXA_EXEC.reminderReopen, { externalId: externalRef.externalId, noteLine: line });
        return { reopened: !!res?.reopened };
      } catch {
        return { reopened: false };
      }
    }
    if (line) {
      const updated = await appendOutcomeNote(externalRef, `[重新打开] ${line}`, { completed: false });
      return { reopened: !!updated?.updated };
    }
    return { reopened: false };
  }

  async function readExternalCompletionStates(refs = []) {
    if (!isMac || !state.connectors.reminders?.enabled || !state.connectors.reminders?.authorized) return {};
    const externalIds = [...new Set((Array.isArray(refs) ? refs : [])
      .filter((ref) => ref?.connector === 'reminders' && typeof ref.externalId === 'string' && ref.externalId)
      .map((ref) => ref.externalId))];
    if (!externalIds.length) return {};
    try {
      const res = await runScript(JXA_EXEC.reminderReadStates, { externalIds });
      return res?.states && typeof res.states === 'object' ? res.states : {};
    } catch {
      return {};
    }
  }

  return {
    status,
    isBlacklisted,
    isMissedReplyMuted: (provider, chatId) => (state.missedReplyRadar.mutedChats || []).some((b) => b.key === `${provider}:${chatId}`),
    isMissedReplyWhitelisted: (provider, chatId) => (state.missedReplyRadar.whitelistChats || []).some((b) => b.key === `${provider}:${chatId}`),
    updatePreferences,
    authorize,
    execute,
    validateDelivery,
    undo,
    appendOutcomeNote,
    reopenExternal,
    readExternalCompletionStates,
    readUpcomingCalendarEvents,
    sendBriefingWebhook: ({ title, markdown }) => sendWebhookMessage({
      url: state.briefingSchedule.webhookUrl,
      format: state.briefingSchedule.webhookFormat,
      secret: state.briefingSchedule.webhookSecret,
      title,
      markdown,
      fetchImpl,
    }),
    testWebhook: ({ url, format, secret, title, markdown }) => sendWebhookMessage({
      url: url || state.briefingSchedule.webhookUrl,
      format: format || state.briefingSchedule.webhookFormat,
      secret: secret || state.briefingSchedule.webhookSecret,
      title: title || 'ChatsHub 联动测试通知',
      markdown: markdown || '如果你能看到这条消息，说明 ChatsHub 外部 Webhook 通道已配置成功。',
      fetchImpl,
    }),
  };
}

function connectorLabel(id) {
  return {
    calendar: 'Apple 日历',
    reminders: 'Apple 提醒事项',
    notes: 'Apple 备忘录',
    markdown: '本地 Markdown 目录',
    ics: '标准 .ics 日历文件',
    webhook: 'Webhook 机器人联动',
  }[id] || id;
}

module.exports = {
  CONNECTOR_IDS,
  CONNECTOR_MODES,
  MISSED_REPLY_MODES,
  DEFAULT_CUSTOM_PROMPT,
  connectorLabel,
  textToNotesHtml,
  validateWebhookUrl,
  detectWebhookFormat,
  sendWebhookMessage,
  createConnectorManager,
};
