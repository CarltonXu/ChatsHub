(function (root) {
  'use strict';

  const source = '/api/v2/sources/:sourceId';
  const thread = `${source}/conversations/:conversationId`;
  const target = { sourceId: 'SOURCE_ID', conversationId: 'CONVERSATION_ID' };
  const query = { ...target, limit: 50, offset: 0, timeRange: {}, q: '', direction: 'all', messageTypes: ['text', 'image', 'video', 'audio', 'document', 'other'] };
  const catalog = [
    ['health', '系统与能力', 'GET', '/health', '健康检查', '公开；检查服务版本和 Reader 版本。'],
    ['status', '系统与能力', 'GET', '/api/v2/status', '服务状态', '验证 Token，查看已授权来源。'],
    ['sources', '系统与能力', 'GET', '/api/v2/sources', '数据源', '返回授权来源的稳定性、就绪状态与能力。'],
    ['capabilities', '系统与能力', 'GET', '/api/v2/capabilities', '接口能力', '返回统一接口目录和参数示例。'],
    ['time', '系统与能力', 'GET', '/api/v2/time', '本机时间', '返回 Unix 秒、时区与 ISO 时间。'],
    ['skill', '系统与能力', 'GET', '/api/v2/skill/chatshub-reader', 'Reader Skill', '获取按当前本机访问地址生成的 Markdown、版本与 SHA-256。'],
    ['recent-chat', '会话与联系人', 'GET', '/api/v2/conversations/recent', '最近活跃会话', '跨已授权来源合并排序，默认最近 50 个；可限定来源，不接收关键词。', { limit: 50, offset: 0 }],
    ['contacts', '会话与联系人', 'GET', '/api/v2/contacts', '查找联系人与群', '按名称、可用备注或标识搜索本机可见会话；先匹配，再分页。', { q: '', type: 'all', limit: 50, offset: 0 }],
    ['groups', '会话与联系人', 'GET', '/api/v2/groups', '查找群聊', '只查群聊；支持关键词和指定来源。', { q: '', limit: 50, offset: 0 }],
    ['resolve', '会话与联系人', 'GET', '/api/v2/conversations/resolve', '解析会话标识', '将名称、原始 ID 或微信 MD5 解析为可读取会话；重名返回候选。', { q: '项目讨论' }],
    ['group-members', '会话与联系人', 'GET', `${thread}/members`, '群成员快照', '读取来源当前可用的群成员快照；需 groupMembers 能力。', { limit: 100, offset: 0 }],
    ['query', '消息与检索', 'POST', '/api/v2/query/messages', '读取消息', '已知会话时，按时间、关键词、方向或消息类型分页读取。', query],
    ['evidence-search', '消息与检索', 'POST', '/api/v2/query/search', '搜索历史', '默认优先查本机索引；用 mode=deep 核对原来源，可限定一个会话。使用 nextCursor 继续。', { sourceId: 'SOURCE_ID', q: '部署', limit: 40, timeRange: {}, mode: 'auto' }],
    ['search-all', '消息与检索', 'POST', '/api/v2/query/search-all', '跨来源全文检索', '在本机 FTS5 全文索引中跨全部已授权微信与 WhatsApp 会话快速搜索（含语音转写与图片 OCR）。', { q: '发布', provider: 'all', kind: 'messages', limit: 20, offset: 0 }],
    ['radar', '消息与检索', 'POST', '/api/v2/radar', '信息雷达简报', '单次拉取近期活跃会话中的 @我、待办确认、文件附件与回复/撤回动态，支持 since 增量时间点。', { days: 3, since: 0, category: 'all' }],
    ['context', '消息与检索', 'POST', '/api/v2/query/message-context', '消息上下文', '查看命中消息前后内容。支持定位的来源可附命中消息的 timestamp。', { ...target, messageId: 'MESSAGE_ID', before: 3, after: 3 }],
    ['image-evidence', '消息与检索', 'GET', '/api/v2/media/:mediaRef', '消息图片', '复制消息返回的 media.url 中的引用；返回图片二进制；实际可用性取决于来源。'],
    ['voice-transcribe', '消息与检索', 'POST', '/api/v2/query/voice-transcribe', '语音转写', '传入最多 20 个消息返回的 messageRef；微信和 WhatsApp 均在本机离线识别；部分格式需本机解码器。', { messageRefs: ['MESSAGE_REF'], force: false }],
    ['overview', '消息与检索', 'POST', '/api/v2/query/conversation-overview', '本批消息统计', '返回本批记录的发言人、消息类型统计与时间范围；不调用 AI。', query],
    ['export', '导出与报告', 'POST', '/api/v2/exports/conversation', '导出会话', 'format: json / markdown / html / csv。响应是文件正文，不含二进制附件；通过 maxPages（1–5）和下一页偏移分批读取。', { ...target, format: 'json', limit: 100, maxPages: 1 }],
    ['group-export', '导出与报告', 'POST', '/api/v2/exports/group', '导出群聊', '只接受群聊 ID；format: json / markdown / html / csv，可传 timeRange。', { ...target, format: 'html', limit: 100, maxPages: 1, timeRange: {} }],
    ['evidence-report', '导出与报告', 'POST', '/api/v2/query/report', '会话证据底稿', '按时间和消息类型汇总可追溯证据，生成 HTML 或 Markdown，不调用模型。', { ...target, timeRange: {}, limit: 100, maxPages: 3, format: 'html' }],
  ].map(([id, group, method, routePath, title, description, example]) => ({
    id, group, method, path: routePath, title, description, example: example || null,
    ...(['recent-chat', 'contacts', 'groups', 'resolve'].includes(id) ? { optionalSource: true } : {}),
  }));

  const utf8Encoder = new TextEncoder();

  function buildCatalogRequest(input) {
    const ep = catalog.find(({ id }) => id === input?.id);
    if (!ep) throw new Error('未知接口');
    const path = ep.path.replace(/:(sourceId|conversationId|mediaRef)/g, (_, name) => {
      const value = input.params?.[name];
      if (typeof value !== 'string' || !value.trim() || value.length > 512 || /^\.{1,2}$/.test(value.trim()) || /[\x00-\x1f]/.test(value)) {
        throw new Error(`请填写有效的 ${name}`);
      }
      return encodeURIComponent(value.trim());
    });
    const raw = input.payload || '';
    if (typeof raw !== 'string' || utf8Encoder.encode(raw).length > 16 * 1024) throw new Error('参数不能超过 16 KiB');
    const data = raw.trim() ? JSON.parse(raw) : {};
    if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('参数必须是 JSON 对象');
    if (ep.method === 'POST') return { method: ep.method, path, body: JSON.stringify(data), public: false };
    const qs = new URLSearchParams();
    if (ep.optionalSource && input.params?.sourceId && !Object.hasOwn(data, 'sourceId')) data.sourceId = input.params.sourceId;
    for (const [key, value] of Object.entries(data)) {
      if (!Object.hasOwn(ep.example || {}, key) && !(ep.optionalSource && key === 'sourceId') || !['string', 'number', 'boolean'].includes(typeof value)) {
        throw new Error(`不接受查询参数 ${key}`);
      }
      if (value !== '' || !['q', 'sourceId'].includes(key)) qs.set(key, String(value));
    }
    return { method: ep.method, path: qs.size ? `${path}?${qs}` : path, public: ep.id === 'health' };
  }

  function archiveFileStem(value) {
    return (typeof value === 'string' ? value.slice(0, 120) : '').replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, ' ')
      .trim().replace(/^[. ]+|[. ]+$/g, '') || 'ChatsHub-会话档案';
  }

  function renderThreadSubtitle(el, { isGroup = false, count = null, label = '' } = {}) {
    if (!el) return;
    if (!isGroup) {
      el.classList.remove('thread-subtitle-group');
      el.textContent = label;
      return;
    }
    const doc = el.ownerDocument;
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(svgNs, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.4');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const [tag, attrs] of [
      ['circle', { cx: '6', cy: '5.2', r: '2.3' }],
      ['path', { d: 'M1.8 13.2a4.4 4.4 0 0 1 8.4 0' }],
      ['path', { d: 'M10.8 4.4a2 2 0 0 1 0 3.6' }],
      ['path', { d: 'M11.6 13.2a3.7 3.7 0 0 0 2.6-3.1c-.1-1.3-.9-2.2-2-2.6' }],
    ]) {
      const node = doc.createElementNS(svgNs, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      svg.appendChild(node);
    }
    const badge = doc.createElement('span');
    badge.className = 'thread-member-badge';
    badge.appendChild(svg);
    const hasCount = Number.isInteger(count) && count > 0;
    if (hasCount) {
      const countSpan = doc.createElement('span');
      countSpan.textContent = `${count} 人`;
      badge.appendChild(countSpan);
    }
    const suffix = doc.createElement('span');
    suffix.textContent = hasCount ? `· ${label}` : label;
    el.classList.add('thread-subtitle-group');
    el.replaceChildren(badge, suffix);
  }

  const exportsObj = { catalog, buildCatalogRequest, archiveFileStem, renderThreadSubtitle };
  if (typeof module !== 'undefined' && module.exports) module.exports = exportsObj;
  if (root) root.chatshubShared = exportsObj;
}(typeof window !== 'undefined' ? window : null));
