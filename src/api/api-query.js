'use strict';
const {canonicalConversation}=require('./conversation-directory');
const {sendReaderError}=require('./reader-evidence');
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
    if(inflight>=2)return sendReaderError(res,fail('query_busy',429));
    inflight++;
    try {
      const body=req.body;
      if(idOk(body?.sourceId)&&idOk(body?.conversationId)){
        const conversationId=await canonicalConversation(registry,body.sourceId,body.conversationId);
        await run({...body,conversationId},res);
      }else await run(body,res);
    }
    catch(error) { sendReaderError(res,error); }
    finally { inflight--; }
  });
  const readPage = async (body, opts) => {
    const {sourceId,conversationId}=body;
    const source = registry.list().find((entry)=>entry.id===sourceId);
    if (!source) throw fail('source_not_found',404);
    if (opts.offset && !source.capabilities.messagePagination) throw fail('pagination_unavailable',501);
    const range={from:opts.from,until:opts.until};
    const nativeRange=source.capabilities.nativeTimeRange&&!!(opts.from||opts.until);
    const lease=registry.lease(sourceId,nativeRange?'rangeMessages':'messages');
    const read=async(limit,offset)=>{
      const page=await lease.run(conversationId,limit,offset,...(nativeRange?[range]:[]));
      if(!page?.ok)throw fail(page?.error==='chat_not_found'?'conversation_not_found':page?.error==='source_busy'?'source_busy':'source_read_failed',page?.error==='chat_not_found'?404:page?.error==='source_busy'?429:502);
      return page;
    };
    const records=[];let scanned=0,pages=0,next=opts.offset,title=null,scope,windowEnd;
    // Database adapters can continue beyond the recent UI window. A bounded
    // scan returns a continuation rather than interpreting an empty batch as no match.
    const scan=opts.exactPage?1:source.capabilities.messagePagination?8:1;
    const scanBudget=source.provider==='whatsapp'&&source.mode==='web'?12000:Infinity;
    do{
      const cursor=next;
      const page=await read(opts.limit-records.length,cursor);
      title=typeof page.chat?.name==='string'?page.chat.name:title;
      scope=page.coverage||'latest_available';scanned+=page.messages.length;pages++;
      const matched=page.messages.filter((m)=>(!opts.from||m.timestamp>=opts.from)&&(!opts.until||(m.timestamp>0&&m.timestamp<opts.until))&&
        (opts.direction==='all'||Boolean(m.fromMe)===(opts.direction==='outgoing'))&&opts.messageTypes.includes(typeOf(m))&&
        (!opts.q||[m.body,m.senderName].some(text=>typeof text==='string'&&text.toLocaleLowerCase().includes(opts.q))));
      records.push(...matched);
      next=page.nextOffset>cursor&&page.nextOffset<=100000?page.nextOffset:null;
      windowEnd=page.nextOffset==null&&(page.complete===true||(page.complete===undefined&&source.capabilities.messagePagination));
    }while(next!=null&&records.length<opts.limit&&pages<scan&&scanned<scanBudget);
    const messages=records.sort((a,b)=>(a.timestamp||0)-(b.timestamp||0)).map(row=>publicMessage(row,sourceId,conversationId));
    const filtered=pages>1?'read_pages':'current_page';
    return {sourceId,conversationId,title,messages,nextOffset:next,coverage:{scope,filtered,pages,offset:opts.offset,scanned,returned:messages.length,
      timeRange:nativeRange?'source':'read_pages',state:next!=null?'in_progress':windowEnd?'complete':'partial',sourceWindowExhausted:windowEnd?true:null}};
  };
  const json = (res,data) => {
    if (Buffer.byteLength(JSON.stringify(data)) > 4 * 1024 * 1024) throw fail('response_too_large',413);
    return res.json(auditResult(res,data));
  };
  post('/query/messages',async(body,res)=>json(res,{ok:true,...await readPage(body,options(body,[]))}));
  post('/query/search-all', async (body, res) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('invalid_query');
    if (Object.keys(body).some((k) => !['q', 'provider', 'kind', 'timeRange', 'limit', 'offset'].includes(k))) throw fail('unknown_parameter');
    const q = typeof body.q === 'string' ? body.q.trim() : '';
    const provider = body.provider ?? 'all';
    const kind = body.kind ?? 'messages';
    const limit = body.limit ?? 20;
    const offset = body.offset ?? 0;
    if (!q || q.length > 200 || /[\x00-\x1f]/.test(q) || !['all', 'wechat', 'whatsapp', 'archive'].includes(provider)
      || !['all', 'messages', 'conversation', 'attachment'].includes(kind) || !integer(limit, 1, 100) || !integer(offset, 0, 100000)) {
      throw fail('invalid_query');
    }
    const tr = body.timeRange || {};
    if (!tr || typeof tr !== 'object' || Array.isArray(tr) || Object.keys(tr).some((k) => !['from', 'until'].includes(k))) throw fail('invalid_time_range');
    const range = { ...(tr.from ? { from: tr.from } : {}), ...(tr.until ? { until: tr.until } : {}) };
    const result = await registry.crossSearch({ q, provider, kind, limit, offset, range });
    return json(res, { ok: true, ...result });
  });
  post('/radar', async (body, res) => {
    if (body && (typeof body !== 'object' || Array.isArray(body))) throw fail('invalid_query');
    const input = body || {};
    const mode = input.mode ?? 'signals';
    if (!['signals', 'workbench'].includes(mode)) throw fail('invalid_query');
    if (mode === 'workbench') {
      if (Object.keys(input).some((key) => !['mode', 'status', 'limit', 'offset'].includes(key))) throw fail('unknown_parameter');
      const { status = 'active', limit = 30, offset = 0 } = input;
      if (!['all', 'active', 'pending', 'progressing', 'approved', 'auto_executed', 'auto_resolved', 'dismissed'].includes(status)
        || !integer(limit, 1, 100) || !integer(offset, 0, 100000)) throw fail('invalid_query');
      return json(res, await registry.workbenchRadar({ status, limit, offset }));
    }
    if (Object.keys(input).some((k) => !['mode', 'days', 'since', 'category'].includes(k))) throw fail('unknown_parameter');
    const days = input.days ?? 3;
    const since = input.since ?? 0;
    const category = input.category ?? 'all';
    if (!integer(days, 1, 30) || !integer(since, 0, 253402300799) || !['all', 'mentions', 'todos', 'documents', 'quotes'].includes(category)) {
      throw fail('invalid_query');
    }
    const result = await registry.radar({ days, since, category });
    return json(res, { ...result, mode: 'signals' });
  });
  post('/query/message-context',async(body,res)=>{
    const opts = options(body,['messageId','before','after','timestamp']);
    const {messageId,before=3,after=3}=body;
    if (!idOk(messageId) || !integer(before,0,25) || !integer(after,0,25)) throw fail('invalid_context');
    if(body.timestamp!==undefined){
      if(!integer(body.timestamp,1,253402300799))throw fail('invalid_context');
      const lease=registry.lease(body.sourceId,'readerContext');
      const context=await lease.run(body.conversationId,messageId,body.timestamp,{before,after});
      const rows=Array.isArray(context)?context:context.messages;
      const at=rows.findIndex(row=>row.id===messageId);
      if(at<0)throw fail('message_not_in_page',404);
      const messages=rows.slice(Math.max(0,at-before),at+after+1).map(row=>publicMessage(row,body.sourceId,body.conversationId));
      const cached=context.partial===true;
      return json(res,{ok:true,sourceId:body.sourceId,conversationId:body.conversationId,messageId,messages,coverage:{scope:cached?context.scope:'message_neighborhood',...(cached?{state:'partial'}:{}),returned:messages.length}});
    }
    const page = await readPage(body,{...opts,exactPage:true,limit:body.limit ?? 200,q:'',direction:'all',messageTypes:types,from:0,until:0});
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
    json(res,{ok:true,...page,count:messages.length,first:messages.find((m)=>m.timestamp)?.timestamp ?? null,last:messages.at(-1)?.timestamp ?? null,
      senders:[...senders].map(([name,count])=>({name,count})).sort((a,b)=>b.count-a.count),messageTypes:Object.fromEntries(messageTypes)});
  });
  post('/query/report',async(body,res)=>{
    const opts=options(body,['format','maxPages']);const format=body.format??'markdown', maxPages=body.maxPages??3;
    if(!['markdown','html'].includes(format)||!integer(maxPages,1,5))throw fail('invalid_report_options');
    const lease=registry.lease(body.sourceId,'messages');
    let page=await readPage(body,{...opts,exactPage:true}),pages=1,scanned=page.coverage.scanned;
    const title=page.title||body.conversationId,records=new Map(page.messages.map(m=>[m.id,m]));
    while(page.nextOffset!=null&&pages<maxPages){
      page=await readPage(body,{...opts,exactPage:true,offset:page.nextOffset});pages++;scanned+=page.coverage.scanned;
      for(const message of page.messages)records.set(message.id,message);
    }
    if(!lease.current())throw fail('source_changed',409);
    const messages=[...records.values()].sort((a,b)=>a.timestamp-b.timestamp),senders=new Map(),kinds=new Map();
    for(const row of messages){const who=row.senderName||'未知',kind=typeOf(row);senders.set(who,(senders.get(who)||0)+1);kinds.set(kind,(kinds.get(kind)||0)+1);}
    const {renderEvidenceReport}=require('./reader-report');
    const coverage={...page.coverage,pages,scanned,returned:messages.length,state:page.nextOffset==null&&page.coverage.state==='complete'&&opts.offset===0?'complete':'partial'};
    const markdownOrHtml=renderEvidenceReport({format,title,messages,senders,kinds,coverage,range:{from:opts.from,until:opts.until}});
    if(Buffer.byteLength(markdownOrHtml)>4*1024*1024)throw fail('response_too_large',413);
    auditResult(res,{sourceId:page.sourceId,conversationId:page.conversationId,format,coverage,bytes:Buffer.byteLength(markdownOrHtml)});
    res.set('Content-Disposition',`attachment; filename="evidence.${format==='html'?'html':'md'}"`).set('X-Content-Type-Options','nosniff')
      .set('Content-Security-Policy',"sandbox; default-src 'none'; style-src 'unsafe-inline'").set('X-ChatsHub-Coverage',coverage.state)
      .set('X-ChatsHub-Scanned',String(scanned));
    if(page.nextOffset!=null)res.set('X-ChatsHub-Next-Offset',String(page.nextOffset));
    res.type(format==='html'?'text/html':'text/markdown').send(markdownOrHtml);
  });
  for (const kind of ['conversation','group']) post(`/exports/${kind}`,async(body,res)=>{
    const opts=options(body,['format','maxPages']);
    const format=Object.hasOwn(formats,body.format ?? 'json') && formats[body.format ?? 'json'];
    if (!format) throw fail('invalid_export_format');
    const maxPages=body.maxPages ?? 1;
    if (!integer(maxPages,1,5)) throw fail('invalid_page');
    const lease=registry.lease(body.sourceId,'messages');
    let title;
    if (kind === 'group') {
      const result=await registry.read(body.sourceId,'conversationInfo',body.conversationId);
      if (!result.conversation.isGroup) throw fail('not_a_group',422);
      title=result.conversation.name || '群聊';
    }
    const first=await readPage(body,{...opts,exactPage:true});
    const {messages,title:pageTitle,...page}=first;
    title ||= pageTitle || '会话';
    const seen=new Set(messages.map((m)=>m.id));
    let approxBytes = messages.reduce((sum, m) => sum + (typeof m.body === 'string' ? Buffer.byteLength(m.body) : 0) + 256, 0);
    if (approxBytes > 5 * 1024 * 1024) throw fail('response_too_large', 413);
    let pages=1, next=first.nextOffset;
    while (pages<maxPages && Number.isInteger(next) && next>opts.offset && next<=100000 && !res.destroyed) {
      const batch=await readPage(body,{...opts,exactPage:true,offset:next});
      for (const m of batch.messages) if (!seen.has(m.id)) {
        approxBytes += (typeof m.body === 'string' ? Buffer.byteLength(m.body) : 0) + 256;
        if (approxBytes > 5 * 1024 * 1024) throw fail('response_too_large', 413);
        seen.add(m.id); messages.push(m);
      }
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
    if(!lease.current())throw fail('source_changed',409);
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
