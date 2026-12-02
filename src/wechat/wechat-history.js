'use strict';
const PAGE = 150;
const SEARCH_CAP = 1500;
const VISIT_CAP = 3000;
const SEARCH_RESULT_BYTES = 2 * 1024 * 1024;

const ACCOUNT_CONVERSATIONS = 30;
const ACCOUNT_MESSAGES = 4500;
const matchesText = (m, q) => [m.body, m.senderName].some((x) => typeof x === 'string' && x.toLowerCase().includes(q));

// Retain the most recent matches under an IPC/HTTP size budget.
function collector() {
  const rows = [];
  let bytes = 0, matches = 0;
  return {
    add(row, timestamp) {
      matches++;
      const size = Buffer.byteLength(JSON.stringify(row));
      if (size > SEARCH_RESULT_BYTES) return;
      rows.push({ row, size, timestamp });
      bytes += size;
      rows.sort((a,b) => (b.timestamp || 0) - (a.timestamp || 0));
      while (rows.length > 100 || bytes > SEARCH_RESULT_BYTES) bytes -= rows.pop().size;
    },
    result: () => ({ rows: rows.map(({ row }) => row), matches }),
  };
}

function searchQuery(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > 200) throw new Error('请输入 1 至 200 字的搜索词。');
  return input.trim().toLowerCase();
}

// Desktop-only search. One result page is kept at a time; the reader stays
// parked at the exact scan position until the next page is requested.
async function* searchWechatWorkspace({ chats, readPages, input, signal, progress=()=>{}, pageSize=40, account=true,range={},checkpointMs=0 }) {
  const q=searchQuery(input), hits=[];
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
    if(account&&[conversation.name,conversation.id].some(x=>x.toLowerCase().includes(q))){
      add({kind:'conversation',conversation});
      if(hits.length>=pageSize){report(true);yield page(true);check();}
    }
    try{
      for await(const rows of readPages(chat.id)){
        check();
        for(const m of rows){
          coverage.scanned++;
          if(!m?.id||(range.from&&!(m.timestamp>=range.from))||(range.until&&!(m.timestamp>0&&m.timestamp<range.until)))continue;
          const contains=x=>typeof x==='string'&&x.toLowerCase().includes(q);
          const matchedText=[m.body,m.rich?.description,...(m.rich?.articles||[]).flatMap(x=>[x.title,x.description])].find(contains);
          if(!matchedText&&![m.senderName,m.contactName,m.senderId,m.fromMe?'我':''].some(contains))continue;
          const text=matchedText||m.body||'', start=matchedText?Math.max(0,text.toLowerCase().indexOf(q)-64):0;
          add({kind:'message',conversation,message:{id:m.id,timestamp:m.timestamp,senderId:m.senderId,senderName:m.senderName,fromMe:m.fromMe,type:m.type,hasMedia:m.hasMedia,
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

function messageContext(page, index) {
  return page.slice(Math.max(0,index-3),index+4).map(({id, timestamp, senderName, fromMe, body}) => ({id,timestamp,senderName,fromMe,body:typeof body === 'string' ? body.slice(0,1600) : ''})).sort((a,b) => (a.timestamp || 0) - (b.timestamp || 0));
}
async function searchWechatHistory(read, chatId, input, signal, range = {}) {
  const q = searchQuery(input);
  const out = collector();
  const coverage = await walkHistory({ read, chatId, range, cap: range.from || range.until ? 6000 : SEARCH_CAP, signal, visit(m, page, index) {
    if (matchesText(m, q)) out.add({message:m, context:messageContext(page,index)}, m.timestamp);
  } });
  const { rows, matches } = out.result();
  return { ok: true, messages: rows.map(({message})=>message), contexts:Object.fromEntries(rows.map(({message,context})=>[message.id,context])), coverage: { ...coverage, matches } };
}

async function searchWechatAccount(list, read, input, signal, progress = () => {}, timeout = 28000) {
  const q = searchQuery(input), started = Date.now();
  const check = () => { if (signal?.aborted) throw new Error('操作已取消。'); };
  check();
  const catalog = await list(ACCOUNT_CONVERSATIONS, 0);
  check();
  if (!catalog?.ok || !Array.isArray(catalog.chats)) throw new Error('未能读取微信会话列表。');
  const chats = catalog.chats.slice(0, ACCOUNT_CONVERSATIONS);
  const queue = chats.map((chat) => ({ chat, offset: 0, anchor: null, seen: new Set() }));
  const out = collector();
  let scanned = 0, first = null, last = null, checked = 0, finished = 0, failed = 0, stopped = '';
  while (queue.length) {
    check();
    if (scanned >= ACCOUNT_MESSAGES) { stopped = '达到 4,500 条记录的读取上限。'; break; }
    if (Date.now() - started >= timeout) { stopped = '达到本次读取时限。'; break; }
    const task = queue.shift();
    const { chat, offset, anchor, seen } = task;
    const size = Math.min(PAGE, ACCOUNT_MESSAGES - scanned);
    let result;
    try { result = await read(chat.id, size, offset, {anchor}); }
    catch (error) {
      check();
      // A busy or revoked connection is not a missing chat.
      if (['source_busy', 'source_changed'].includes(error?.message)) throw error;
    }
    check();
    if (offset === 0 && result?.ok && Array.isArray(result.messages)) checked++;
    if (!result?.ok || !Array.isArray(result.messages)) { failed++; progress({ checked, scanned }); continue; }
    const page = result.messages.slice(0, size);
    scanned += page.length;
    for (const [index,m] of page.entries()) {
      if (!m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      if (Number.isFinite(m.timestamp) && m.timestamp > 0) {
        first = first == null ? m.timestamp : Math.min(first, m.timestamp);
        last = last == null ? m.timestamp : Math.max(last, m.timestamp);
      }
      if (matchesText(m, q)) out.add({ conversation: { id: chat.id, name: chat.name, isGroup: !!chat.isGroup }, message: m, context:messageContext(page,index) }, m.timestamp);
    }
    if (result.nextOffset == null) finished++;
    else if (!page.length || !Number.isSafeInteger(result.nextOffset) || result.nextOffset <= offset) failed++;
    else queue.push({ chat, offset: result.nextOffset, anchor:result.nextAnchor || null, seen });
    progress({ checked, scanned });
  }
  const total = Number.isSafeInteger(catalog.total) ? Math.max(catalog.total, chats.length) : chats.length;
  const reason = [total > chats.length || catalog.nextOffset != null ? '只选择最近的最多 30 个会话。' : '', stopped,
    failed ? `${failed} 个会话未能完整读取。` : ''].filter(Boolean).join(' ');
  const { rows, matches } = out.result();
  return { ok: true, hits: rows, coverage: { scope: 'wechat_account', totalConversations: total, checkedConversations: checked,
    finishedConversations: finished, failedConversations: failed, scanned, first, last, matches,
    exhausted: !reason && finished === total, reason } };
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
module.exports = { searchWechatHistory, searchWechatAccount, searchWechatWorkspace, readWechatSummaryHistory };
