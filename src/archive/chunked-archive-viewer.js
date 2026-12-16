'use strict';
const imagePreview = require('./offline-image-preview');
const {archivedExtensions}=require('./attachment-formats');

// Serialized into an offline page. Message strings become text nodes, never HTML.
function bootArchive(info, options = {}) {
  const backupAsset=new RegExp(`^(?:(?:media|files|voices)\\/)?[a-f0-9]{64}\\.(?:${options.extensions})$`);
  const archiveAsset=new RegExp(`^(?:(?:avatars|media|files|voices)\\/[am][0-9a-f]+|(?:media|files|voices)\\/[0-9a-f]{64})\\.(?:${options.extensions})$`);
  const $ = (id) => document.getElementById(id);
  const list=$('messages'), status=$('status'), pane=$('reader');
  list.replaceChildren();$('timeline').replaceChildren();$('kind').replaceChildren();
  $('query').value='';$('clear').hidden=$('older').hidden=$('newer').hidden=$('searchNavigation').hidden=true;
  $('latest').disabled=!info?.chunks?.length;
  $('title').textContent=info?.title||'ChatsHub 会话档案';
  $('coverage').textContent=info?.coverage?.reason||'';
  if(!info?.chunks?.length){
    $('query').disabled=$('kind').disabled=true;
    $('searchForm').onsubmit=event=>event.preventDefault();$('query').oninput=$('kind').onchange=null;
    status.textContent=options.loadChunk?'该会话暂没有已发布的记录。':'没有找到档案索引。请完整解压 ZIP 后再打开。';return;
  }
  $('query').disabled=$('kind').disabled=false;
  const listeners=new AbortController();
  const names = {text:'文字 / 引用',image:'图片',video:'视频',audio:'语音',document:'文件',sticker:'表情',other:'其他'};
  const media = info.media?.requested ? ` · 附件 ${info.media.included.toLocaleString()} 个已包含 / ${info.media.missing.toLocaleString()} 个未包含` : '';
  $('coverage').textContent = [Number.isSafeInteger(info.count)?`${info.count.toLocaleString()} 条消息${media}`:'',info.coverage?.reason].filter(Boolean).join(' · ');
  let dateFormat;
  try { dateFormat = new Intl.DateTimeFormat('zh-CN',{timeZone:info.timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}); }
  catch { dateFormat = new Intl.DateTimeFormat('zh-CN',{dateStyle:'medium',timeStyle:'medium'}); }
  const dayOf = (index) => info.chunks[index]?.day || '时间未知';
  const dayButtons = new Map(), dayNavigation = new Map(), branch = new Map(), cache = new Map();
  let chain = Promise.resolve(), generation = 0, mode = 'browse', working = false, lastTop = 0, searchTimer, resultStart = 0;
  let range = {first:0,last:0};
  const WINDOW = 6, MATCH_LIMIT = 150;
  for (const type of ['all',...Object.keys(names)]) $('kind').add(new Option(type === 'all' ? '全部类型' : names[type],type));
  function text(parent, tag, value) { const node = document.createElement(tag); node.textContent = value; parent.append(node); return node; }
  function button(parent,label,action) { const el=text(parent,'button',label); el.type='button'; el.addEventListener('click',action); return el; }
  function branchFor(parent, key, label) {
    if (!branch.has(key)) {
      const node=document.createElement('details'); text(node,'summary',label); parent.append(node); branch.set(key,node);
    }
    return branch.get(key);
  }
  for (const [i,chunk] of info.chunks.entries()) {
    const day=dayOf(i), known=/^\d{4,}-\d\d-\d\d$/.test(day);
    if (dayNavigation.has(day)) { const item=dayNavigation.get(day);item.count=Number.isSafeInteger(item.count)&&Number.isSafeInteger(chunk.count)?item.count+chunk.count:null;continue; }
    const [year,month,num]=day.split('-');
    const top=known ? branchFor($('timeline'),year,`${year} 年`) : $('timeline');
    const group=known ? branchFor(top,`${year}-${month}`,`${Number(month)} 月`) : top;
    const el=button(group,known ? `${Number(num)} 日` : day,()=>void openTimeline(i));
    el.className='timeline-day'; el.dataset.day=day;
    dayButtons.set(day,el); dayNavigation.set(day,{top,group,count:chunk.count});
  }
  for (const [day,{count}] of dayNavigation) if(Number.isSafeInteger(count))dayButtons.get(day).append(Object.assign(document.createElement('small'),{textContent:count.toLocaleString()}));
  function activeDay(day) {
    if (activeDay.day === day) return;
    dayButtons.get(activeDay.day)?.removeAttribute('aria-current');
    activeDay.day=day;
    const current=dayButtons.get(day), nodes=dayNavigation.get(day);
    if (current) {
      current.setAttribute('aria-current','date');
      if (nodes.top.tagName==='DETAILS') nodes.top.open=true;
      if (nodes.group.tagName==='DETAILS') nodes.group.open=true;
    }
  }
  function getChunk(index) {
    if (cache.has(index)) {
      const data=cache.get(index); cache.delete(index); cache.set(index,data); return Promise.resolve(data);
    }
    if(options.loadChunk){
      return options.loadChunk(info.chunks[index]).then(rows=>{
        const data=rows.map((row,offset)=>{
          const {asset,reason,...record}=row;
          const path=typeof asset==='string'&&backupAsset.test(asset)?(/^(?:media|files|voices)\//.test(asset)?asset:`media/${asset}`):null;
          return {...record,id:`archive-row-${index}-${offset}`,asset:path?{status:'included',path}:reason||row.mediaOmitted?{status:'unavailable',message:reason||'计划未启用附件保存'}:null};
        });
        cache.set(index,data);if(cache.size>WINDOW)cache.delete(cache.keys().next().value);
        return data;
      });
    }
    const job=chain.then(()=>new Promise((resolve,reject)=>{
      if (cache.has(index)) return resolve(cache.get(index));
      window.__CHATSHUB_PAGE__=null;
      const script=document.createElement('script'); script.src=`data/chunk-${index+1}.js`;
      const clean=()=>{script.remove();window.__CHATSHUB_PAGE__=null;};
      script.onload=()=>{
        const data=window.__CHATSHUB_PAGE__; clean();
        if (data?.index!==index || !Array.isArray(data.rows)) return reject(new Error('chunk'));
        cache.set(index,data.rows);
        if (cache.size>WINDOW) cache.delete(cache.keys().next().value);
        resolve(data.rows);
      };
      script.onerror=()=>{clean();reject(new Error('chunk'));};
      document.head.append(script);
    }));
    chain=job.catch(()=>{});
    return job;
  }
  const assetPath = (path) => typeof path === 'string' && archiveAsset.test(path) ? path : null;
  const category = (row) => row.type === 'sticker' ? 'sticker' : row.category;
  const messageDate = (row) => row.timestamp ? dateFormat.format(new Date(row.timestamp*1000)) : '时间未知';
  function message(row, foundAt) {
    const bubble=document.createElement('article'); bubble.id=row.id;
    if (row.fromMe) bubble.className='mine';
    const heading=document.createElement('header'); bubble.append(heading);
    const avatar=text(heading,'span',Array.from(row.sender||'未知')[0]);avatar.className='avatar';avatar.setAttribute('aria-hidden','true');
    const photo=typeof row.avatarPath==='string'&&/^avatars\/a[0-9a-f]+\.(png|jpg|gif|webp|avif)$/.test(row.avatarPath)?row.avatarPath:null;
    if(photo){const img=document.createElement('img');img.src=photo;img.alt='';img.loading='lazy';img.onerror=()=>img.remove();avatar.append(img);}
    text(heading,'strong',row.sender || '未知成员'); text(heading,'time',messageDate(row));
    if (foundAt != null) {
      const locate=button(heading,'定位原文',()=>void openTimeline(foundAt,row.id)); locate.className='locate';
    }
    if (row.quote) text(bubble,'blockquote',`${row.quote.sender || '引用'}：${row.quote.text}`);
    if (row.text) text(bubble,'p',row.text);
    else if (!row.asset || foundAt != null) text(bubble,'p',names[category(row)] || '其他消息');
    if (row.mentions?.length) text(bubble,'small',`提及：${row.mentions.join('、')}`);
    if (foundAt != null) return bubble;
    const asset=assetPath(row.asset?.path);
    if (asset) {
      if (row.category==='video' && /\.mp4$/.test(asset) || row.category==='audio' && /\.(?:ogg|mp3|wav|m4a|opus)$/.test(asset)) {
        const player=document.createElement(row.category);player.controls=true;player.preload='none';player.src=asset;bubble.append(player);
      } else {
        if ((row.category==='image' || row.type==='sticker') && /\.(?:png|jpg|gif|webp|avif)$/.test(asset)) {
          const open=document.createElement('button');open.type='button';open.className='archive-image-button';open.dataset.archiveImage='';open.setAttribute('aria-label','放大图片');
          const img=document.createElement('img');img.className='attachment';img.src=asset;img.alt=names[category(row)];img.loading='lazy';img.onerror=()=>open.replaceWith(Object.assign(document.createElement('small'),{textContent:'图片文件不可用'}));open.append(img);bubble.append(open);
        } else {
          const link=document.createElement('a');link.href=asset;link.download=row.attachment?.name||'';link.textContent=/\.wxgf$/.test(asset)?'下载图片原件（WXGF，无法预览）':'下载附件原件';bubble.append(link);
        }
      }
    } else if (row.asset?.status==='unavailable') text(bubble,'small',`${names[category(row)] || '附件'}未包含：${row.asset.message || '不可用'}`);
    return bubble;
  }
  function section(index, rows) {
    const group=document.createElement('section'); group.dataset.day=dayOf(index); group.dataset.index=String(index);
    text(group,'h2',dayOf(index));
    for (const row of rows) group.append(message(row));
    return group;
  }
  function markDayHeaders() {
    let prior;
    for (const group of list.children) {group.firstElementChild.hidden=group.dataset.day===prior;prior=group.dataset.day;}
  }
  function browseStatus() {
    status.textContent='按日期定位，滚动可继续阅读较早或较新的消息。';
    $('older').hidden=range.first===0; $('newer').hidden=range.last===info.chunks.length-1;
  }
  async function openTimeline(index,id) {
    const run=++generation; clearTimeout(searchTimer); working=true;mode='browse';
    $('query').value=''; $('kind').value='all'; $('clear').hidden=true; $('searchNavigation').hidden=true;
    $('older').hidden=$('newer').hidden=true; list.replaceChildren(); status.textContent='正在打开该日期…'; activeDay(dayOf(index));
    try {
      const data=await getChunk(index);
      if (run!==generation) return;
      list.append(section(index,data)); range={first:index,last:index};
      // Fill a sparse initial viewport before attaching normal edge navigation.
      for (let fill=0; fill<3 && pane.scrollHeight <= pane.clientHeight+20; fill++) {
        const prev=range.first-1, next=range.last+1;
        const target=prev>=0 ? prev : next<info.chunks.length ? next : null;
        if (target==null) break;
        const rows=await getChunk(target);
        if (run!==generation) return;
        if (target===prev) {list.prepend(section(target,rows));range.first=target;}
        else {list.append(section(target,rows));range.last=target;}
      }
      markDayHeaders();
      const anchor=id ? document.getElementById(id) : list.querySelector(`[data-index="${index}"]`);
      if (id && anchor) {anchor.classList.add('hit');anchor.scrollIntoView({block:'center'});}
      else if (index===info.chunks.length-1) pane.scrollTop=pane.scrollHeight;
      else anchor?.scrollIntoView({block:'start'});
      lastTop=pane.scrollTop; browseStatus();
    } catch {if (run===generation) status.textContent='这段记录无法打开。请确认档案已完整解压。';}
    finally {if (run===generation) working=false;}
  }
  async function extend(direction) {
    if (working || mode!=='browse') return;
    const index=direction<0 ? range.first-1 : range.last+1;
    if (index<0 || index>=info.chunks.length) return;
    const run=generation; working=true;
    try {
      const rows=await getChunk(index);
      if (run!==generation) return;
      const top=pane.getBoundingClientRect().top;
      const anchor=[...list.children].find((el)=>el.getBoundingClientRect().bottom>top);
      const old=anchor?.getBoundingClientRect().top;
      if (direction<0) {list.prepend(section(index,rows));range.first=index;}
      else {list.append(section(index,rows));range.last=index;}
      if (list.children.length>WINDOW) {
        const trim=direction<0 ? list.lastElementChild : list.firstElementChild;
        if (trim!==anchor) {trim.remove();if(direction<0) range.last--;else range.first++;}
      }
      markDayHeaders();
      if (anchor?.isConnected) pane.scrollTop+=anchor.getBoundingClientRect().top-old;
      lastTop=pane.scrollTop;
      browseStatus();
    } catch {if(run===generation) status.textContent='相邻记录未找到。可从左侧跳到其他日期。';}
    finally {if(run===generation) working=false;}
  }
  pane.addEventListener('scroll',()=>{
    if (working || mode!=='browse') return;
    const top=pane.scrollTop, direction=top<lastTop ? -1 : top>lastTop ? 1 : 0; lastTop=top;
    const visible=[...list.children].find((group)=>group.getBoundingClientRect().bottom>pane.getBoundingClientRect().top+8);
    if (visible) activeDay(visible.dataset.day);
    if (direction<0 && top<100) void extend(-1);
    else if (direction>0 && pane.scrollHeight-pane.clientHeight-top<100) void extend(1);
  },{passive:true,signal:listeners.signal});
  pane.addEventListener('wheel',(event)=>{
    if (event.deltaY<0 && pane.scrollTop<30) void extend(-1);
    else if (event.deltaY>0 && pane.scrollHeight-pane.clientHeight-pane.scrollTop<30) void extend(1);
  },{passive:true,signal:listeners.signal});
  $('older').onclick=()=>void extend(-1); $('newer').onclick=()=>void extend(1);
  $('latest').onclick=()=>void openTimeline(info.chunks.length-1);
  $('clear').onclick=()=>void openTimeline(range.last);
  async function search(start) {
    const term=$('query').value.trim().toLowerCase(), kind=$('kind').value;
    if (!term && kind==='all') return openTimeline(range.last);
    const run=++generation; clearTimeout(searchTimer); mode='search';working=false; resultStart=start;
    $('clear').hidden=false; $('older').hidden=$('newer').hidden=true;
    $('searchNavigation').hidden=true; list.replaceChildren(); pane.scrollTop=0;
    let found=0, shown=0, failed=0;
    for (let i=info.chunks.length-1; i>=0; i--) {
      if (run!==generation) return;
      if (i===info.chunks.length-1 || i%10===0) status.textContent=`正在搜索整份档案 · 已检查 ${info.chunks.length-i} / ${info.chunks.length} 段 · 匹配 ${found.toLocaleString()} 条`;
      if (kind!=='all' && info.chunks[i].kinds && !info.chunks[i].kinds.includes(kind)) continue;
      let rows;
      try {rows=await getChunk(i);} catch {failed++;continue;}
      if (run!==generation) return;
      for (let j=rows.length-1; j>=0; j--) {
        const row=rows[j];
        if (kind!=='all' && kind!==category(row)) continue;
        if (term && ![row.text,row.sender,row.quote?.sender,row.quote?.text,...(row.mentions||[])].some((field)=>String(field||'').toLowerCase().includes(term))) continue;
        if (found++>=start && shown<MATCH_LIMIT) {list.append(message(row,i));shown++;}
      }
    }
    if (run!==generation) return;
    status.textContent=`全档匹配 ${found.toLocaleString()} 条${shown ? ` · 显示 ${start+1}–${start+shown} 条` : ''}${failed ? ` · ${failed} 段无法读取，结果不完整` : ''}`;
    if (!shown) text(list,'p',failed ? '已读取范围没有匹配记录。' : '没有匹配记录，可试试其他关键词或类型。');
    $('searchNavigation').hidden=start===0 && found<=MATCH_LIMIT;
    $('olderResults').disabled=start===0; $('newerResults').disabled=start+MATCH_LIMIT>=found;
  }
  $('olderResults').onclick=()=>void search(Math.max(0,resultStart-MATCH_LIMIT));
  $('newerResults').onclick=()=>void search(resultStart+MATCH_LIMIT);
  $('searchForm').onsubmit=(event)=>{event.preventDefault();void search(0);};
  $('query').oninput=()=>{generation++; clearTimeout(searchTimer); searchTimer=setTimeout(()=>void search(0),270);};
  $('kind').onchange=()=>void search(0);
  const targetIndex=options.initial?.chunk?info.chunks.findIndex(c=>c.key===options.initial.chunk):-1;
  if(targetIndex<0)void openTimeline(info.chunks.length-1);
  else void getChunk(targetIndex).then(rows=>openTimeline(targetIndex,rows.find(row=>row.sourceMessageId===options.initial.message)?.id),()=>openTimeline(targetIndex));
  return ()=>{generation++;clearTimeout(searchTimer);listeners.abort();};
}

const shell = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' file:; style-src 'self' file:; img-src 'self' file:; media-src 'self' file:; base-uri 'none'; form-action 'none'"><title>ChatsHub 会话档案</title><!--archive-resources--></head><body><header class="masthead"><div><h1 id="title">ChatsHub 会话档案</h1><p id="coverage"></p></div><form id="searchForm" class="search"><label><input id="query" type="search" aria-label="全档搜索" placeholder="搜索全档消息、发言人或引用"></label><select id="kind" aria-label="按消息类型筛选"></select><button id="clear" type="button" hidden>返回时间轴</button></form></header><div class="layout"><aside class="side"><div class="side-head"><h2>时间轴</h2><button id="latest" type="button">最新</button></div><div class="archive-conversation" id="conversationPicker" hidden><div class="archive-conversation-head"><label for="archiveConversation">归档会话</label><span id="conversationCount" class="archive-conversation-count"></span></div><input id="conversationQuery" type="search" placeholder="搜索群聊或联系人（支持模糊匹配）" aria-label="搜索归档会话" hidden><select id="archiveConversation" aria-label="选择归档会话"></select></div><nav id="timeline" aria-label="按年月日定位"></nav></aside><section class="content" aria-label="聊天记录"><div class="state"><span id="status" role="status"></span><div id="searchNavigation" hidden><button id="olderResults" type="button">上一批结果</button><button id="newerResults" type="button">更多结果</button></div></div><main id="reader" tabindex="0" aria-label="可滚动聊天记录"><div class="edge"><button id="older" type="button" hidden>继续读取较早记录</button></div><div id="messages"></div><div class="edge"><button id="newer" type="button" hidden>继续读取较新记录</button></div></main></section></div>${imagePreview.markup}</body></html>\n`;
const css = `:root{color-scheme:light dark;--canvas:#f5f7f5;--panel:#fff;--ink:#1c2823;--soft:#51635a;--line:#d7dfda;--own:#e6f3eb;--accent:#1c7657}@media(prefers-color-scheme:dark){:root{--canvas:#181b1a;--panel:#202624;--ink:#edf1ef;--soft:#b6c0bb;--line:#424d47;--own:#263c32;--accent:#8ad6b7}}*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;height:100dvh;display:flex;flex-direction:column;overflow:hidden;background:var(--canvas);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,sans-serif}.masthead>div{min-width:0}.masthead{display:flex;gap:12px;align-items:center;justify-content:space-between;padding:14px 22px;background:var(--panel);border-bottom:1px solid var(--line)}h1{font-size:20px;margin:0;overflow-wrap:anywhere}h2{font-size:13px;margin:0}.masthead p{color:var(--soft);margin:4px 0 0;font-size:12px}.search{display:flex;flex-wrap:nowrap;gap:6px;align-items:center}.search{flex:0 1 470px;min-width:0}.search label{flex:1;min-width:0}.search select,.search button{flex:none}.search input{width:100%}.layout{display:grid;grid-template-columns:clamp(146px,21%,255px) minmax(0,1fr);flex:1;min-height:0}.side{display:flex;flex-direction:column;background:var(--panel);border-right:1px solid var(--line);min-height:0}.side-head{display:flex;align-items:center;justify-content:space-between;padding:10px 14px;border-bottom:1px solid var(--line)}#timeline{overflow:auto;padding:8px 10px;scrollbar-width:thin}details{margin:4px 0}details details{margin-inline-start:12px}summary{cursor:pointer;padding:5px;border-radius:5px;font-weight:600}button,input,select{min-height:30px;max-width:100%;border:1px solid var(--line);border-radius:6px;background:var(--panel);color:var(--ink);padding:4px 8px;font:inherit}button{cursor:pointer}button:disabled{opacity:.45;cursor:default}button:hover:not(:disabled){border-color:var(--accent)}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.timeline-day{display:flex;align-items:center;justify-content:space-between;margin:2px 0;width:100%;padding-inline:8px;border-color:transparent}.timeline-day[aria-current=date]{background:var(--own);border-color:var(--accent)}.timeline-day small{color:var(--soft)}.content{display:flex;flex-direction:column;min-height:0;min-width:0}.state{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px;min-height:38px;background:var(--panel);padding:5px 16px;border-bottom:1px solid var(--line);color:var(--soft);font-size:12px}main{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;overflow-anchor:none;padding:8px clamp(10px,4vw,48px) 16px}.edge{text-align:center}.edge button{font-size:12px;color:var(--soft);margin:6px 0}#messages,#messages section{display:grid;gap:8px;max-width:1040px;margin:auto}#messages section{width:100%}#messages h2{justify-self:center;color:var(--soft);padding:7px 0}article{max-width:min(92%,720px);justify-self:start;min-width:0;background:var(--panel);border:1px solid var(--line);border-radius:9px;padding:9px 12px;overflow-wrap:anywhere}article.mine{justify-self:end;background:var(--own)}article.hit{outline:2px solid var(--accent)}article header{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px}article header strong{font-weight:600}.locate{font-size:11px;color:var(--accent)}time,small{font-size:11px;color:var(--soft)}p,blockquote{white-space:pre-wrap;margin:5px 0 0}blockquote{border-inline-start:2px solid var(--line);padding-inline-start:8px;color:var(--soft)}.attachment,video,audio{display:block;max-width:100%;max-height:360px;margin-top:6px}.attachment{cursor:zoom-in}.avatar{position:relative;display:grid;place-items:center;flex:0 0 30px;height:30px;border-radius:7px;overflow:hidden;background:var(--own);color:var(--ink);font-size:12px}.avatar img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}a{color:var(--accent)}@media(max-width:680px){.masthead{display:block;padding:9px 12px}.search{margin-top:7px}.search button{font-size:12px}.layout{grid-template-columns:minmax(95px,25%) minmax(0,1fr)}.side-head,#timeline{padding-inline:5px}.state{padding-inline:8px}details details{margin-inline-start:5px}}`;
function mountArchive(boot,bindPreview,catalog,extensions) {
  const $=id=>document.getElementById(id);
  bindPreview($('messages'));
  if(!catalog){boot(window.__CHATSHUB_ARCHIVE__,{extensions});return;}
  const picker=$('archiveConversation'), convQuery=$('conversationQuery'), convCount=$('conversationCount');
  const multi=catalog.chats.length>1;
  $('conversationPicker').hidden=catalog.chats.length===0;
  convQuery.hidden=!multi;
  const requests=new Map();
  window.chatshubArchiveChunk=(key,rows)=>requests.get(key)?.resolve(rows);
  function loadChunk({key}){
    if(!/^[a-f0-9]{64}\.js$/.test(key))return Promise.reject(new Error('shard'));
    if(requests.has(key))return requests.get(key).promise;
    let resolve,reject;
    const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});
    const script=document.createElement('script');script.src=`viewer/${key}`;
    const finish=()=>{clearTimeout(timer);requests.delete(key);script.remove();};
    const fail=()=>{finish();reject(new Error('shard'));};
    const timer=setTimeout(fail,10000);
    requests.set(key,{promise,resolve:rows=>{if(!Array.isArray(rows))return fail();finish();resolve(rows);}});
    script.onerror=fail;
    script.onload=()=>{if(requests.get(key)?.promise===promise)fail();};
    document.head.append(script);
    return promise;
  }
  const fragment=new URLSearchParams(location.hash.slice(1));
  const selected=catalog.chats.findIndex(c=>c.id===fragment.get('chat'));
  let activeIndex=selected>=0?selected:0;
  let dispose, initial=selected<0?null:{chunk:fragment.get('chunk'),message:fragment.get('message')};
  function fuzzyTerm(term,target){
    const exact=target.indexOf(term);
    if(exact>=0)return (exact===0?0:100)+exact;
    let pos=0,first=-1,gaps=0;
    for(const ch of term){
      const hit=target.indexOf(ch,pos);
      if(hit<0)return -1;
      if(first<0)first=hit;else gaps+=hit-pos;
      pos=hit+1;
    }
    return 1000+first+gaps*4;
  }
  function scoreChat(chat,terms){
    if(!terms.length)return 0;
    const name=String(chat.name||'').toLowerCase(), id=String(chat.id||'').toLowerCase();
    let total=0;
    for(const term of terms){
      const s=fuzzyTerm(term,name);
      if(s>=0){total+=s;continue;}
      const sid=id?fuzzyTerm(term,id):-1;
      if(sid>=0){total+=2000+sid;continue;}
      return -1;
    }
    return total;
  }
  function open(){
    const idx=Number(picker.value);
    if(picker.value===''||!Number.isInteger(idx)||!catalog.chats[idx])return;
    activeIndex=idx;
    dispose?.();
    const chat=catalog.chats[idx];
    dispose=boot({title:catalog.title,timezone:catalog.timezone,coverage:{reason:[chat?.note,'离线归档 · 刷新查看最近已发布批次'].filter(Boolean).join(' · ')},
      chunks:(chat?.days||[]).flatMap(([day,keys])=>keys.map(key=>({key,day})))},{loadChunk,extensions,initial});
    initial=null;
  }
  function renderOptions(selectFirst=false){
    const raw=(convQuery.value||'').trim().toLowerCase();
    const terms=raw?raw.split(/\s+/).filter(Boolean):[];
    const entries=catalog.chats.map((chat,index)=>({chat,index,score:scoreChat(chat,terms)})).filter(x=>x.score>=0);
    if(terms.length)entries.sort((a,b)=>(a.score-b.score)||(a.index-b.index));
    picker.replaceChildren();
    for(const {chat,index} of entries)picker.add(new Option(chat.name,String(index)));
    if(!entries.length){
      const empty=new Option('无匹配会话','');
      empty.disabled=true;
      picker.add(empty);
    }
    convCount.textContent=multi?(terms.length?`${entries.length} / ${catalog.chats.length}`:`共 ${catalog.chats.length} 个`):'';
    if(entries.length){
      const keep=!selectFirst&&entries.some(e=>e.index===activeIndex);
      picker.value=String(keep?activeIndex:entries[0].index);
      if(selectFirst&&entries[0].index!==activeIndex)open();
    }
  }
  convQuery.oninput=()=>renderOptions(false);
  convQuery.onkeydown=e=>{if(e?.key==='Enter'){e.preventDefault?.();renderOptions(true);}};
  renderOptions(false);
  picker.onchange=open;
  open();
}
const commonCss=css+imagePreview.css+'.archive-conversation{padding:8px 10px;border-bottom:1px solid var(--line);display:grid;gap:6px;font-size:12px;color:var(--soft)}.archive-conversation-head{display:flex;align-items:center;justify-content:space-between;gap:6px}.archive-conversation-count{font-size:11px;color:var(--soft)}.archive-conversation input,.archive-conversation select{min-width:0;width:100%;font-size:12px}';
const scriptFor = catalog => `(${mountArchive.toString()})(${bootArchive.toString()},${imagePreview.bindOfflineImagePreview.toString()},${catalog},${JSON.stringify(archivedExtensions)});\n`;
const html=shell.replace('<!--archive-resources-->','<link rel="stylesheet" href="data/archive.css"><script src="data/archive-index.js" defer></script><script src="data/archive-viewer.js" defer></script>');
function rollingHtml(catalogJson){
  const {createHash}=require('node:crypto');
  const hash=text=>createHash('sha256').update(text).digest('base64');
  const script=scriptFor(`JSON.parse(document.getElementById('catalog').textContent)`);
  return shell.replace("script-src 'self' file:; style-src 'self' file:;", `script-src 'self' file: 'sha256-${hash(script)}'; style-src 'sha256-${hash(commonCss)}';`)
    .replace('<!--archive-resources-->',`<style>${commonCss}</style>`)
    .replace('</body>',()=>`<script id="catalog" type="application/json">${catalogJson}</script><script>${script}</script></body>`);
}
module.exports = { html, css:commonCss, script:scriptFor('null'), rollingHtml };
