'use strict';

const { auditResult } = require('./api-audit');
const { sendReaderError } = require('./reader-evidence');
const { TODO_INPUT_SCHEMA, todoOptions } = require('./todos');

const PROTOCOL_VERSION = '2024-11-05';
const idOk = (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 512 && !/[\x00-\x1f]/.test(v);

const TOOLS = [
  {
    name: 'list_sources',
    description: '列出当前已连接且开放 API 权限的 ChatsHub 聊天数据源（微信 / WhatsApp）及其能力。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'search_messages',
    description: '在本机全文索引中跨所有已授权微信与 WhatsApp 会话高速搜索历史消息（包含语音转写文本与图片 OCR 提取文字）。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '搜索关键词（1-200 字符）' },
        provider: { type: 'string', enum: ['all', 'wechat', 'whatsapp', 'archive'], description: '可选：限定来源平台，默认 all' },
        kind: { type: 'string', enum: ['all', 'messages', 'conversation', 'attachment'], description: '可选：匹配类型，默认 messages' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数，默认 20' },
        offset: { type: 'integer', minimum: 0, description: '分页偏移量，默认 0' },
      },
      required: ['q'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_conversations',
    description: '获取跨已授权来源合并排序的最近活跃会话列表（包含群聊与单聊）。',
    inputSchema: {
      type: 'object',
      properties: {
        sourceId: { type: 'string', description: '可选：仅列出指定数据源的会话' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回条数，默认 30' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_messages',
    description: '分页读取指定数据源与会话中的聊天记录，支持关键词和方向筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        sourceId: { type: 'string', description: '数据源 ID（由 list_sources 返回）' },
        conversationId: { type: 'string', description: '会话 ID' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '读取条数，默认 40' },
        offset: { type: 'integer', minimum: 0, description: '分页偏移量，默认 0' },
        q: { type: 'string', description: '可选：本批消息关键词过滤' },
        from: { type: 'integer', description: '可选：起始 Unix 秒时间戳' },
        until: { type: 'integer', description: '可选：结束 Unix 秒时间戳' },
      },
      required: ['sourceId', 'conversationId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_message_context',
    description: '围绕指定消息 ID 读取前后上下文对话。',
    inputSchema: {
      type: 'object',
      properties: {
        sourceId: { type: 'string', description: '数据源 ID' },
        conversationId: { type: 'string', description: '会话 ID' },
        messageId: { type: 'string', description: '目标消息 ID' },
        timestamp: { type: 'integer', description: '可选：目标消息 Unix 秒时间戳（微信跨页定位推荐传入）' },
        before: { type: 'integer', minimum: 0, maximum: 25, description: '向前读取条数，默认 6' },
        after: { type: 'integer', minimum: 0, maximum: 25, description: '向后读取条数，默认 6' },
      },
      required: ['sourceId', 'conversationId', 'messageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_todos',
    description: '优先使用：只读分页查询智能工作台已保存的待办事件、真实状态及授权原文引用；不扫描聊天，不调用 AI。',
    inputSchema: TODO_INPUT_SCHEMA,
  },
  {
    name: 'get_radar_briefing',
    description: '读取已授权会话中的原始消息级雷达信号（@我、待办线索、附件、回复/撤回），不返回已汇总事项；事项列表用 get_todos。',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 1, maximum: 30, description: '扫描最近几天内的消息，默认 3 天' },
        since: { type: 'integer', minimum: 0, description: '可选：增量截止 Unix 秒时间戳（只返回此时间后的新动态）' },
        category: { type: 'string', enum: ['all', 'mentions', 'todos', 'documents', 'quotes'], description: '可选：过滤分类，默认 all' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_assistant_proposals',
    description: '读取 ChatsHub 主动幕僚生成的跨平台行动提案（包含待确认日程、未闭环承诺 open_loop、跨群冲突预警 conflict_alert、代拟回复草稿 reply_draft、会前简报及已自动写入日历/提醒事项的记录）。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['all', 'pending', 'approved', 'auto_executed', 'dismissed'], description: '可选：按提案状态筛选，默认 pending' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回条数，默认 30' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_assistant_briefing',
    description: '获取指定日期或最新的跨平台智能工作台每日简报（包含 Markdown 摘要、核心要点及持久化的问答历史）。',
    inputSchema: {
      type: 'object',
      properties: {
        dayKey: { type: 'string', description: '可选：YYYY-MM-DD 日期，不传返回最新一份简报' },
      },
      additionalProperties: false,
    },
  },
];

async function executeMcpTool(name, args = {}, { registry, publicMessage }) {
  const sharedSources = registry.list();
  if (name === 'list_sources') {
    return { sources: sharedSources };
  }
  if (name === 'get_todos') return registry.todos(todoOptions(args));
  if (name === 'get_radar_briefing') {
    if (typeof registry.radar !== 'function') throw Object.assign(new Error('radar_unavailable'), { status: 501 });
    const days = Number.isInteger(args.days) ? Math.max(1, Math.min(30, args.days)) : 3;
    const since = Number.isInteger(args.since) && args.since > 0 ? args.since : 0;
    const category = ['all', 'mentions', 'todos', 'documents', 'quotes'].includes(args.category) ? args.category : 'all';
    return registry.radar({ days, since, category });
  }
  if (name === 'search_messages') {
    const q = typeof args.q === 'string' ? args.q.trim() : '';
    if (!q || q.length > 200 || q.includes('\0')) throw Object.assign(new Error('invalid_query'), { status: 400 });
    const provider = ['all', 'wechat', 'whatsapp', 'archive'].includes(args.provider) ? args.provider : 'all';
    const kind = ['all', 'messages', 'conversation', 'attachment'].includes(args.kind) ? args.kind : 'messages';
    const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(50, args.limit)) : 20;
    const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    if (typeof registry.crossSearch !== 'function') throw Object.assign(new Error('search_index_unavailable'), { status: 501 });
    return registry.crossSearch({ q, provider, kind, limit, offset });
  }
  if (name === 'list_assistant_proposals') {
    if (typeof registry.assistantProposals !== 'function') throw Object.assign(new Error('assistant_unavailable'), { status: 501 });
    const status = ['all', 'pending', 'approved', 'auto_executed', 'dismissed'].includes(args.status) ? args.status : 'pending';
    const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 30;
    return { proposals: await registry.assistantProposals({ status, limit }) };
  }
  if (name === 'get_assistant_briefing') {
    if (typeof registry.assistantBriefing !== 'function') throw Object.assign(new Error('assistant_unavailable'), { status: 501 });
    const dayKey = typeof args.dayKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.dayKey) ? args.dayKey : '';
    return { briefing: await registry.assistantBriefing({ dayKey }) };
  }
  if (name === 'list_conversations') {
    const targets = idOk(args.sourceId) ? sharedSources.filter((s) => s.id === args.sourceId) : sharedSources;
    if (idOk(args.sourceId) && !targets.length) throw Object.assign(new Error('source_not_found'), { status: 404 });
    const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 30;
    const merged = [];
    for (const src of targets.filter((s) => s.ready && s.capabilities.conversations)) {
      try {
        const res = await registry.read(src.id, 'readerConversations', { names: true, through: limit });
        for (const c of (res?.chats || []).slice(0, limit)) {
          merged.push({ sourceId: src.id, provider: src.provider, mode: src.mode, id: c.id, name: c.name || c.id, isGroup: !!c.isGroup, lastMessageTime: c.lastMessageTime || null });
        }
      } catch { /* skip temporarily unavailable source */ }
    }
    merged.sort((a, b) => (b.lastMessageTime || 0) - (a.lastMessageTime || 0));
    return { conversations: merged.slice(0, limit), totalSources: targets.length };
  }
  if (name === 'get_messages') {
    if (!idOk(args.sourceId) || !idOk(args.conversationId)) throw Object.assign(new Error('invalid_target'), { status: 400 });
    const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 40;
    const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    const range = {};
    if (Number.isInteger(args.from) && args.from > 0) range.from = args.from;
    if (Number.isInteger(args.until) && args.until > 0) range.until = args.until;
    const useRange = !!(range.from || range.until);
    const lease = registry.lease(args.sourceId, useRange && sharedSources.find((s) => s.id === args.sourceId)?.capabilities.nativeTimeRange ? 'rangeMessages' : 'messages');
    const page = await lease.run(args.conversationId, limit, offset, ...(useRange ? [range] : []));
    if (!page?.ok) throw Object.assign(new Error(page?.error || 'source_read_failed'), { status: 502 });
    const q = typeof args.q === 'string' ? args.q.trim().toLowerCase() : '';
    const rows = (page.messages || [])
      .filter((m) => !q || [m.body, m.senderName].some((v) => typeof v === 'string' && v.toLowerCase().includes(q)))
      .map((m) => publicMessage(m, args.sourceId, args.conversationId));
    return { sourceId: args.sourceId, conversationId: args.conversationId, chat: page.chat, messages: rows, nextOffset: page.nextOffset ?? null };
  }
  if (name === 'get_message_context') {
    if (!idOk(args.sourceId) || !idOk(args.conversationId) || !idOk(args.messageId)) throw Object.assign(new Error('invalid_target'), { status: 400 });
    const before = Number.isInteger(args.before) ? Math.max(0, Math.min(25, args.before)) : 6;
    const after = Number.isInteger(args.after) ? Math.max(0, Math.min(25, args.after)) : 6;
    const ts = Number.isInteger(args.timestamp) && args.timestamp > 0 ? args.timestamp : 0;
    const lease = registry.lease(args.sourceId, ts ? 'readerContext' : 'messages');
    if (ts) {
      const ctx = await lease.run(args.conversationId, args.messageId, ts, { before, after });
      const rows = Array.isArray(ctx) ? ctx : (ctx?.messages || []);
      const idx = rows.findIndex((r) => r.id === args.messageId);
      if (idx < 0) throw Object.assign(new Error('message_not_in_page'), { status: 404 });
      return { sourceId: args.sourceId, conversationId: args.conversationId, messageId: args.messageId, messages: rows.slice(Math.max(0, idx - before), idx + after + 1).map((m) => publicMessage(m, args.sourceId, args.conversationId)) };
    }
    const page = await lease.run(args.conversationId, 100, 0);
    const rows = page?.messages || [];
    const idx = rows.findIndex((r) => r.id === args.messageId);
    if (idx < 0) throw Object.assign(new Error('message_not_in_page'), { status: 404 });
    return { sourceId: args.sourceId, conversationId: args.conversationId, messageId: args.messageId, messages: rows.slice(Math.max(0, idx - before), idx + after + 1).map((m) => publicMessage(m, args.sourceId, args.conversationId)) };
  }
  throw Object.assign(new Error(`unknown_tool:${name}`), { status: 404 });
}

function mountMcpRoutes(app, { registry, publicMessage, version }) {
  if (typeof app.post !== 'function') return;
  app.post('/api/v2/mcp', async (req, res) => {
    const payload = req.body;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
      return res.status(400).json(auditResult(res, { jsonrpc: '2.0', id: payload?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC Request' } }));
    }
    const id = payload.id ?? null;
    try {
      let result;
      if (payload.method === 'initialize') {
        result = {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'chatshub-mcp', version: version || '2.3.10' },
        };
      } else if (payload.method === 'notifications/initialized' || payload.method === 'ping') {
        result = {};
      } else if (payload.method === 'tools/list') {
        result = { tools: TOOLS };
      } else if (payload.method === 'tools/call') {
        const toolName = payload.params?.name;
        const args = payload.params?.arguments || {};
        if (typeof toolName !== 'string') throw Object.assign(new Error('invalid_tool_name'), { status: 400 });
        const data = await executeMcpTool(toolName, args, { registry, publicMessage });
        result = { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError: false };
      } else {
        return res.json(auditResult(res, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${payload.method}` } }));
      }
      return res.json(auditResult(res, { jsonrpc: '2.0', id, result }));
    } catch (error) {
      if (id === null) return sendReaderError(res, error);
      return res.json(auditResult(res, {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify({ error: error.message || 'tool_failed' }) }], isError: true },
      }));
    }
  });
}

module.exports = { TOOLS, executeMcpTool, mountMcpRoutes };
