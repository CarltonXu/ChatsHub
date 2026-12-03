'use strict';
const PAGE = 150;
const VISIT_CAP = 3000;

const WX_CATEGORIES = new Set(['all', 'files', 'media', 'links', 'music', 'miniPrograms', 'channels']);

function searchQuery(input, hasFilters = false) {
  if (typeof input !== 'string' || input.length > 200 || (!input.trim() && !hasFilters)) {
    throw new Error('请输入 1 至 200 字的搜索词。');
  }
  return input.trim().toLowerCase();
}

function matchesWechatCategory(m, category) {
  if (!category || category === 'all') return true;
  if (category === 'files') return m.type === 'document' || !!m.attachment;
  if (category === 'media') return m.type === 'image' || m.type === 'video';
  if (category === 'links') {
    return m.rich?.kind === 'share'
      || (!m.rich && !m.attachment && m.type === 'chat' && typeof m.body === 'string' && /https?:\/\/\S+/i.test(m.body));
  }
  if (category === 'music') return m.rich?.kind === 'music' || m.label === '音乐';
  if (category === 'miniPrograms') return m.rich?.kind === 'miniProgram' || m.label === '小程序';
  if (category === 'channels') return m.rich?.kind === 'channel' || m.label === '视频号';
  return true;
}

function matchesWechatMember(m, filters = {}) {
  const memberId = typeof filters.memberId === 'string' ? filters.memberId : '';
  const memberName = typeof filters.memberName === 'string' ? filters.memberName.trim().toLowerCase() : '';
  if (filters.memberMe && !memberId) return !!m.fromMe;
  if (!memberId && !memberName) return true;
  if (memberId) {
    if (memberId === '__me__') return !!m.fromMe;
    if (m.senderId && m.senderId === memberId) return true;
    if (filters.memberMe && m.fromMe) return true;
  }
  if (memberName) {
    const names = [m.senderName, m.contactName, m.fromMe ? '我' : '']
      .filter((v) => typeof v === 'string' && v.trim())
      .map((v) => v.toLowerCase());
    if (names.some((name) => name.includes(memberName))) return true;
  }
  return false;
}

// Shared desktop and Reader search. One result page is kept at a time; the reader stays
// parked at the exact scan position until the next page is requested.
async function* searchWechatWorkspace({ chats, readPages, input, signal, progress=()=>{}, pageSize=40, account=true, range={}, filters={}, checkpointMs=0 }) {
  const category = WX_CATEGORIES.has(filters?.category) ? filters.category : 'all';
  const hasFilters = Boolean(category !== 'all' || filters?.memberId || filters?.memberName || filters?.memberMe || range?.from || range?.until);
  const q=searchQuery(input, hasFilters), hits=[];
  const coverage={totalConversations:chats.length,checkedConversations:0,finishedConversations:0,failedConversations:0,scanned:0,matches:0};
  let lastReport=0;
  const check=()=>signal?.throwIfAborted();
  const report=(force=false)=>{
    if(force||Date.now()-lastReport>=250){
      lastReport=Date.now();progress({...coverage,preview:hits.slice()});
    }
  };
  const add=hit=>{hits.push(hit);coverage.matches++;};
  let sliceStart=Date.now(),sliceRows=0;
  const page=hasMore=>{sliceStart=Date.now();sliceRows=coverage.scanned;return {ok:true,hits:hits.splice(0),coverage:{...coverage},hasMore};};
  const checkpoint=()=>checkpointMs&&(Date.now()-sliceStart>=checkpointMs||coverage.scanned-sliceRows>=3000);
  report(true);
  for(const chat of chats){
    check();
    coverage.checkedConversations++;
    const conversation={id:chat.id,name:chat.name||chat.id,isGroup:!!chat.isGroup};
    if(q&&account&&!hasFilters&&[conversation.name,conversation.id].some(x=>x.toLowerCase().includes(q))){
      add({kind:'conversation',conversation});
      if(hits.length>=pageSize){report(true);yield page(true);check();}
    }
    try{
      for await(const rows of readPages(chat.id)){
        check();
        for(const m of rows){
          coverage.scanned++;
          if(!m?.id||(range.from&&!(m.timestamp>=range.from))||(range.until&&!(m.timestamp>0&&m.timestamp<range.until)))continue;
          if(!matchesWechatCategory(m, category))continue;
          if(!matchesWechatMember(m, filters))continue;
          let text=m.body||m.attachment?.name||m.rich?.title||'';
          let start=0;
          if(q){
            const contains=x=>typeof x==='string'&&x.toLowerCase().includes(q);
            const matchedText=[m.body,m.attachment?.name,m.rich?.title,m.rich?.description,m.rich?.publisher,...(m.rich?.articles||[]).flatMap(x=>[x.title,x.description])].find(contains);
            if(!matchedText&&![m.senderName,m.contactName,m.senderId,m.fromMe?'我':''].some(contains))continue;
            text=matchedText||text;
            start=matchedText?Math.max(0,text.toLowerCase().indexOf(q)-64):0;
          }
          const richMeta=m.rich?{kind:m.rich.kind,label:m.rich.label,title:m.rich.title,description:m.rich.description,publisher:m.rich.publisher,
            ...(m.rich.url||m.rich.articles?.[0]?.url?{url:m.rich.url||m.rich.articles[0].url}:{})}:null;
          add({kind:'message',conversation,message:{id:m.id,timestamp:m.timestamp,senderId:m.senderId,senderName:m.senderName,fromMe:m.fromMe,type:m.type,hasMedia:m.hasMedia,
            ...(m.attachment?{attachment:m.attachment}:{}),...(richMeta?{rich:richMeta}:{}),
            body:typeof text==='string'?`${start?'…':''}${text.slice(start,start+320)}${text.length>start+320?'…':''}`:'',label:m.label}});
          if(hits.length>=pageSize){report(true);yield page(true);check();}
        }
        report();
        if(checkpoint()){yield page(true);check();}
        // Yield even for readers that complete synchronously (fixture and
        // snapshot readers), so search cancellation remains responsive.
        await new Promise(resolve=>setImmediate(resolve));
      }
      coverage.finishedConversations++;
    }catch(error){
      check();
      if(error?.message==='source_changed')throw error;
      coverage.failedConversations++;
    }
    report();
    if(checkpoint()){yield page(true);check();}
  }
  check();report(true);yield page(false);
}

// Walk the read adapter, not the renderer buffer. Progress and limits count source rows, not hits.
async function walkHistory({ read, chatId, range = {}, cap = VISIT_CAP, signal, progress = () => {}, visit, timeout = 28000 }) {
  const started = Date.now();
  const seen = new Set();
  let anchor = null, offset = 0, scanned = 0, first = null, last = null, reason = '', exhausted = false;
  function check() { if (signal?.aborted) throw new Error('操作已取消。'); }
  while (scanned < cap) {
    check();
    if (Date.now() - started >= timeout) { reason = '达到本次读取时限，未读取更早记录。'; break; }
    const size = Math.min(PAGE, cap - scanned);
    let result;
    try { result = await read(chatId, size, offset, {range, anchor}); }
    catch (error) {
      check();
      if (!scanned) throw error;
      reason = '部分微信记录读取失败，以下只覆盖已读取的范围。'; break;
    }
    check();
    if (!result?.ok || !Array.isArray(result.messages)) {
      if (!scanned) throw new Error('未能读取此微信会话，请检查连接。');
      reason = '部分微信记录读取失败，以下只覆盖已读取的范围。'; break;
    }
    const rows = result.messages.slice(0, size).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    scanned += rows.length;
    for (const [index,m] of rows.entries()) {
      const ts = m.timestamp;
      if (Number.isFinite(ts) && ts > 0) { first = first == null ? ts : Math.min(first, ts); last = last == null ? ts : Math.max(last, ts); }
      if (!m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      if ((range.from && !(ts >= range.from)) || (range.until && !(ts > 0 && ts < range.until))) continue;
      visit(m, rows, index);
    }
    progress(scanned);
    if (result.nextOffset == null || (range.from && rows.some((m) => m.timestamp > 0 && m.timestamp < range.from))) { exhausted = true; break; }
    if (!rows.length || !Number.isSafeInteger(result.nextOffset) || result.nextOffset <= offset) {
      reason = '分页未能继续，无法确认更早记录。'; break;
    }
    anchor = result.nextAnchor || null;
    offset = result.nextOffset;
  }
  if (!exhausted && !reason) reason = `达到单次 ${cap.toLocaleString('zh-CN')} 条读取上限，未扫描更早记录。`;
  return { scanned, first, last, exhausted, reason };
}

async function readWechatSummaryHistory(read, chatId, range, cap, progress, signal) {
  const messages = [];
  let bytes = 0, truncated = false;
  const coverage = await walkHistory({ read, chatId, range, cap: Math.min(VISIT_CAP, cap), signal, progress: () => progress(messages.length), visit(m) {
    if (typeof m.body !== 'string' || !m.body.trim() || m.type === 'revoked') return;
    if (truncated || (bytes += Buffer.byteLength(m.body)) > 500000) { truncated = true; return; }
    messages.push(m);
  } });
  return { messages, reason: [coverage.reason, truncated ? '达到文本准备上限，部分记录未纳入。' : ''].filter(Boolean).join(' '), boundary: `微信本机 · 已检查 ${coverage.scanned} 条记录` };
}
module.exports = { searchWechatWorkspace, readWechatSummaryHistory };
