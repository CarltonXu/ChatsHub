'use strict';
const source = '/api/v2/sources/:sourceId';
const thread = `${source}/conversations/:conversationId`;
const target = { sourceId:'SOURCE_ID', conversationId:'CONVERSATION_ID' };
const query = { ...target, limit:50, offset:0, timeRange:{}, q:'', direction:'all', messageTypes:['text','image','video','audio','document','other'] };
const catalog = [
  ['health','服务','GET','/health','健康检查','公开；检查服务版本和 Reader 版本。'],
  ['status','服务','GET','/api/v2/status','服务状态','验证 Token，查看已授权来源。'],
  ['sources','服务','GET','/api/v2/sources','数据源','返回当前连接 ID 与能力。'],
  ['capabilities','服务','GET','/api/v2/capabilities','接口能力','返回统一接口目录和参数示例。'],
  ['time','服务','GET','/api/v2/time','本机时间','返回 Unix 秒、时区与 ISO 时间。'],
  ['skill','服务','GET','/api/v2/skill/chatshub-reader','Reader Skill','获取按当前本机访问地址生成的 Markdown、版本与 SHA-256。'],
  ['conversations','会话','GET',`${source}/conversations`,'会话列表','按来源读取会话；limit 1–200，使用 nextOffset 翻页。',{limit:20,offset:0}],
  ['groups','会话','GET',`${source}/groups`,'群聊列表','筛选本页的群聊，可传 q；空页仍可返回 nextOffset。',{limit:20,offset:0,q:''}],
  ['resolve','会话','GET',`${source}/resolve`,'会话解析','按名称或 ID 匹配本页会话，可返回多个候选。',{q:'项目讨论',limit:100,offset:0}],
  ['messages','消息','GET',`${thread}/messages`,'会话消息','现有分页接口；时间与关键词仅筛选当前页。',{limit:20,offset:0,q:'',from:0}],
  ['account-search','消息','GET',`${source}/search`,'跨会话搜索','需 accountSearch；WhatsApp Web 使用本机缓存。',{q:'项目'}],
  ['history-search','消息','GET',`${thread}/search`,'会话历史搜索','需 historySearch；实际范围以 coverage 为准。',{q:'项目'}],
  ['query','消息','POST','/api/v2/query/messages','结构化消息查询','支持 timeRange（Unix 秒，含 from、不含 until）、q、direction、messageTypes、limit、offset；仅筛选当前读取页。',query],
  ['context','消息','POST','/api/v2/query/message-context','消息上下文','用消息 ID 取当前读取窗口内的上下文；可设置 before、after 与 offset。',{...target,messageId:'MESSAGE_ID',before:3,after:3}],
  ['overview','消息','POST','/api/v2/query/conversation-overview','会话概览','返回本批记录的发言人、消息类型统计与时间范围；不调用 AI。',query],
  ['export','导出','POST','/api/v2/exports/conversation','导出会话','format: json / markdown / html / csv。响应是文件正文，不含二进制附件；通过 maxPages（1–5）和下一页偏移分批读取。',{...target,format:'json',limit:100,maxPages:1}],
  ['group-export','导出','POST','/api/v2/exports/group','导出群聊','只接受群聊 ID；format: json / markdown / html / csv，可传 timeRange。',{...target,format:'html',limit:100,maxPages:1,timeRange:{}}],
].map(([id,group,method,path,title,description,example]) => ({id,group,method,path,title,description,example:example || null}));
function buildCatalogRequest(input) {
  const ep = catalog.find(({id})=>id === input?.id);
  if (!ep) throw new Error('未知接口');
  const path = ep.path.replace(/:(sourceId|conversationId)/g,(_,name)=> {
    const value = input.params?.[name];
    if (typeof value !== 'string' || !value.trim() || value.length > 512 || /^\.{1,2}$/.test(value.trim()) || /[\x00-\x1f]/.test(value)) throw new Error(`请填写有效的 ${name}`);
    return encodeURIComponent(value.trim());
  });
  const raw = input.payload || '';
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 16 * 1024) throw new Error('参数不能超过 16 KiB');
  const data = raw.trim() ? JSON.parse(raw) : {};
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('参数必须是 JSON 对象');
  if (ep.method === 'POST') return { method:ep.method, path, body:JSON.stringify(data), public:false };
  const qs = new URLSearchParams();
  for (const [key,value] of Object.entries(data)) {
    if (!Object.hasOwn(ep.example || {},key) && !(ep.id === 'messages' && key === 'until') || !['string','number','boolean'].includes(typeof value)) throw new Error(`不接受查询参数 ${key}`);
    if (key !== 'q' || value !== '' || !['groups','messages'].includes(ep.id)) qs.set(key,String(value));
  }
  return { method:ep.method, path:qs.size ? `${path}?${qs}` : path, public:ep.id === 'health' };
}
module.exports = { catalog, buildCatalogRequest };
