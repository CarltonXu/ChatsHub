'use strict';
const { auditResult } = require('./api-audit');
const { planExport, renderConversationDocument } = require('../archive/conversation-archive');
const idOk = (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 512 && !/[\x00-\x1f]/.test(v);
const formats = { json:['json','application/json'], markdown:['md','text/markdown'], html:['html','text/html'], csv:['csv','text/csv'] };
const fail = (message,status=400) => Object.assign(new Error(message),{status});
const types = ['text','image','video','audio','document','other'];
const typeOf = ({type}) => ({chat:'text',text:'text',quote:'text',image:'image',video:'video',ptt:'audio',audio:'audio',file:'document',document:'document'})[type] || 'other';
const integer = (value,min,max) => Number.isInteger(value) && value >= min && value <= max;
function options(body, extra) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !idOk(body.sourceId) || !idOk(body.conversationId)) throw fail('invalid_target');
  if (Object.keys(body).some((key)=>!['sourceId','conversationId','timeRange','q','direction','messageTypes','limit','offset',...extra].includes(key))) throw fail('unknown_parameter');
  const { limit=50,offset=0,direction='all',messageTypes=types,timeRange={},q='' } = body;
  if (!integer(limit,1,200) || !integer(offset,0,100000)) throw fail('invalid_page');
  if (!['all','incoming','outgoing'].includes(direction) || !Array.isArray(messageTypes) || !messageTypes.length || messageTypes.length > types.length || messageTypes.some((t)=>!types.includes(t)) || typeof q !== 'string' || q.length > 200) throw fail('invalid_filter');
  if (!timeRange || typeof timeRange !== 'object' || Array.isArray(timeRange) || Object.keys(timeRange).some((key)=>!['from','until'].includes(key))) throw fail('invalid_time_range');
  const {from=0,until=0} = timeRange;
  if (!integer(from,0,253402300799) || !integer(until,0,253402300799) || (until && from >= until)) throw fail('invalid_time_range');
  return {limit,offset,direction,messageTypes,from,until,q:q.trim().toLocaleLowerCase()};
}
function mountQueryRoutes(app,{registry,publicMessage}) {
  let inflight=0;
  const post = (path,run) => app.post(`/api/v2${path}`,async(req,res)=>{
    if (inflight >= 2) return res.status(429).json(auditResult(res,{ok:false,error:'query_busy'}));
    inflight++;
    try { await run(req.body,res); }
    catch(error) { res.status(error.status || 502).json(auditResult(res,{ok:false,error:error.status ? error.message : 'source_read_failed'})); }
    finally { inflight--; }
  });
  const readPage = async (body, opts) => {
    const {sourceId,conversationId}=body;
    const source = registry.list().find((entry)=>entry.id===sourceId);
    if (!source) throw fail('source_not_found',404);
    if (opts.offset && !source.capabilities.messagePagination) throw fail('pagination_unavailable',501);
    const page = await registry.read(sourceId,'messages',conversationId,opts.limit,opts.offset);
    const records = page.messages.filter((m)=>
      (!opts.from || m.timestamp >= opts.from) && (!opts.until || (m.timestamp > 0 && m.timestamp < opts.until)) &&
      (opts.direction === 'all' || Boolean(m.fromMe) === (opts.direction === 'outgoing')) && opts.messageTypes.includes(typeOf(m)) &&
      (!opts.q || [m.body,m.senderName].some((text)=>typeof text === 'string' && text.toLocaleLowerCase().includes(opts.q))))
      .map(publicMessage).sort((a,b)=>(a.timestamp || 0)-(b.timestamp || 0));
    return {sourceId,conversationId,title:typeof page.chat?.name === 'string' ? page.chat.name : null,messages:records,nextOffset:page.nextOffset ?? null,coverage:{ scope:page.coverage || 'latest_available',
      filtered:'current_page',offset:opts.offset,scanned:page.messages.length,returned:records.length,sourceWindowExhausted: page.complete === true ? true : null }};
  };
  const json = (res,data) => {
    if (Buffer.byteLength(JSON.stringify(data)) > 4 * 1024 * 1024) throw fail('response_too_large',413);
    return res.json(auditResult(res,data));
  };
  post('/query/messages',async(body,res)=>json(res,{ok:true,...await readPage(body,options(body,[]))}));
  post('/query/message-context',async(body,res)=>{
    const opts = options(body,['messageId','before','after']);
    const {messageId,before=3,after=3}=body;
    if (!idOk(messageId) || !integer(before,0,25) || !integer(after,0,25)) throw fail('invalid_context');
    const page = await readPage(body,{...opts,limit:body.limit ?? 200});
    const at = page.messages.findIndex((row)=>row.id === messageId);
    if (at < 0) throw fail('message_not_in_page',404);
    const messages=page.messages.slice(Math.max(at-before,0),at+after+1);
    json(res,{ok:true,...page,messageId,messages,coverage:{...page.coverage,matched:page.coverage.returned,returned:messages.length}});
  });
  post('/query/conversation-overview',async(body,res)=>{
    const { messages,...page }=await readPage(body,options(body,[]));
    const senders=new Map(), messageTypes=new Map();
    for (const m of messages) {
      const name = m.senderName || (m.fromMe ? '我' : '未知成员'), kind=typeOf(m);
      senders.set(name,(senders.get(name) || 0)+1); messageTypes.set(kind,(messageTypes.get(kind) || 0)+1);
    }
    res.json(auditResult(res,{ok:true,...page,count:messages.length,first:messages.find((m)=>m.timestamp)?.timestamp ?? null,last:messages.at(-1)?.timestamp ?? null,
      senders:[...senders].map(([name,count])=>({name,count})).sort((a,b)=>b.count-a.count),messageTypes:Object.fromEntries(messageTypes)}));
  });
  for (const kind of ['conversation','group']) post(`/exports/${kind}`,async(body,res)=>{
    const opts=options(body,['format','maxPages']);
    const format=Object.hasOwn(formats,body.format ?? 'json') && formats[body.format ?? 'json'];
    if (!format) throw fail('invalid_export_format');
    const maxPages=body.maxPages ?? 1;
    if (!integer(maxPages,1,5)) throw fail('invalid_page');
    let title;
    if (kind === 'group') {
      const result=await registry.read(body.sourceId,'conversationInfo',body.conversationId);
      if (!result.conversation.isGroup) throw fail('not_a_group',422);
      title=result.conversation.name || '群聊';
    }
    const first=await readPage(body,opts);
    const {messages,title:pageTitle,...page}=first;
    title ||= pageTitle || '会话';
    const seen=new Set(messages.map((m)=>m.id));
    let pages=1, next=first.nextOffset;
    while (pages<maxPages && Number.isInteger(next) && next>opts.offset && next<=100000 && !res.destroyed) {
      const batch=await readPage(body,{...opts,offset:next});
      for (const m of batch.messages) if (!seen.has(m.id)) { seen.add(m.id); messages.push(m); }
      page.coverage.scanned+=batch.coverage.scanned;
      page.coverage.sourceWindowExhausted=batch.coverage.sourceWindowExhausted;
      pages++;
      next=batch.nextOffset > next ? batch.nextOffset : null;
    }
    page.nextOffset=next;
    page.coverage.pages=pages;
    page.coverage.returned=messages.length;
    page.coverage.filtered=pages>1 ? 'read_pages' : 'current_page';
    if (res.destroyed) return;
    if (!messages.length) return res.status(422).json(auditResult(res,{ok:false,error:'empty_export',...page,format:body.format ?? 'json'}));
    let output;
    try {
      const plan=planExport({format:format[0],zip:false,title,messages},'ChatsHub API');
      output=renderConversationDocument(plan,{scope:'api_page',...page});
    } catch(error) { if (error.code === 'text_limit') throw fail('response_too_large',413); throw error; }
    const bytes = Buffer.byteLength(output);
    if (bytes > 4 * 1024 * 1024) throw fail('response_too_large',413);
    auditResult(res,{...page,format:body.format ?? 'json',bytes});
    res.set('Content-Disposition',`attachment; filename="conversation.${format[0]}"`).set('X-Content-Type-Options','nosniff')
      .set('Content-Security-Policy',"sandbox; default-src 'none'")
      .set('X-ChatsHub-Scope',page.coverage.filtered).set('X-ChatsHub-Pages',String(pages)).set('X-ChatsHub-Scanned',String(page.coverage.scanned)).set('X-ChatsHub-Returned',String(messages.length));
    if (page.nextOffset != null) res.set('X-ChatsHub-Next-Offset',String(page.nextOffset));
    res.type(format[1]).send(output);
  });
}
module.exports = { mountQueryRoutes };
