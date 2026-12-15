'use strict';
let ensureWechatStorage;
function bindWechatStorage(){
  const bridge=window.bridge;
  if(!bridge.wxStorage)return;
  const windows = bridge.platform === 'win32';
  const by=(key)=>$('storage'+key), detail=by('Detail'),review=by('ReviewDialog');
  const labels={image:'图片',video:'视频',document:'文档',other:'其他'};
  const reason={kept:'已保留',hardlink:'共享硬链接，不可清理',unknown_format:'格式未纳入清理范围',changed:'文件已改变或不可读取',preview:'已验证预览，可移入废纸篓',needs_backup:'需先备份',backed:'备份已校验',backup_failed:'备份失败，已拦截',trashed:'已移入废纸篓',skipped:'已跳过',failed:'失败',file_changed:'文件已改变，请重新扫描',different_volume:'暂存区与微信文件不在同一磁盘，已跳过',source_changed:'微信账号已切换，请重新打开「空间」。',busy:'已有扫描、备份或清理在运行，请稍后再试。',backup_location:'备份目录必须在微信目录之外。',backup_verify:'备份已改变或未通过校验',destination_exists:'原位置已有文件，不会覆盖。',recovery_needed:'需要恢复，请回到「空间」查看。',review_expired:'审核已过期，请重新审核清单。',nothing_ready:'没有可移入废纸篓的文件。',choose_chat:'请选择要核验的微信会话。',message_not_found:'这次未在该会话最近 100 条消息中核验到唯一来源。',unsupported_preview:'无法在这里预览此文件，可在文件夹中查看。',preview_too_large:'图片超过预览上限，请在文件夹中查看。',image_key_required:'图片尚不能解密，请先检查微信图片密钥。',image_key_invalid:'微信图片密钥无法解码此文件。',unsafe_directory:'存储索引目录的权限不安全，未执行操作。'};
  Object.assign(reason,{
    needs_backup:'请先备份，或在清理篮标记为不备份。',
    history_unavailable:'此连接暂不支持读取微信历史附件。',
    file_missing:'本机已找不到这项文件。请重新扫描。',
    file_access:'无法访问原文件。请检查 ChatsHub 的磁盘访问权限。',
    file_unreadable:'原文件无法读取。请先在文件夹或微信里检查该附件。',
    path_changed:'文件路径或类型已变化。请重新扫描。',
    stage_access:'无法移动到暂存区。请检查 ChatsHub 的磁盘访问权限。',
    stage_readonly:'文件位于只读位置，未移动。',
    stage_busy:'系统报告文件正被占用。请关闭该文件的预览或等待下载完成，再重试此项。',
    stage_disk_full:'磁盘空间不足，无法记录清理操作。请先腾出少量空间。',
    journal_failed:'无法写入恢复记录，未移动文件。',
    move_failed:'系统未能移动文件到暂存区。请重新扫描或检查权限。',
    source_dir_missing:'原文件夹已不存在。请重新扫描。',
    source_dir_access:'ChatsHub 无法打开原文件夹，请检查磁盘访问权限。',
    source_dir_changed:'原文件夹已变化或经由链接，出于安全考虑未移动。',
    temp_dir_missing:'ChatsHub 的清理暂存目录已不存在，请重新打开应用后重试。',
    temp_dir_access:'ChatsHub 无法访问清理暂存目录，请检查磁盘访问权限。',
    temp_dir_changed:'清理暂存目录已变化，未移动文件。请重新打开应用。',
    temp_dir_unsafe:'清理暂存目录的权限或归属不安全，未移动文件。',
    file_type_changed:'原文件已不是可清理的普通文件，未移动。',
    cleanup_helper_timeout:'清理辅助组件未及时返回，请检查暂存恢复提示和诊断编号。',
    cleanup_helper_failed:'清理辅助组件未能完成操作，请查看诊断编号。',
    backup_verify:'备份已改变或未通过校验。请重新备份后重试。',
    trash_access:'macOS 拒绝访问废纸篓。请检查 ChatsHub 的磁盘访问权限。',
    trash_rejected:'macOS 未能将文件移入废纸篓。',
    trash_state_unknown:'无法确认文件最终位置，请先检查系统废纸篓及原文件夹，再重新扫描。',
    cleanup_failed:'文件没有完成移动。可凭诊断编号查「日志」。',
  });
  const size=(n)=>{ const k=Number(n)||0,units=['B','KB','MB','GB','TB']; const i=Math.max(0,Math.min(4,Math.floor(Math.log(Math.max(1,k))/Math.log(1024))));return `${(k/1024**i).toLocaleString('zh-CN',{maximumFractionDigits:i?1:0})} ${units[i]}`; };
  Object.assign(reason,{backup_no_space:'备份磁盘空间不足，已拦截',backup_format:'无法生成可独立打开的副本，已拦截',
    model_unavailable:'请先在「设置 → AI 能力」选择文本模型。',model_failed:'模型未能处理这条描述，请检查连接或缩短描述。',
    model_no_filters:'没有识别出可用的条件，可尝试描述文件类型、大小或日期。',vision_disabled:'该能力已关闭，可在「AI 能力」开启。',vision_failed:'本机无法分析所选图片。',vision_unavailable:'此 Mac 暂无法使用本机图像能力。',invalid_prompt:'请输入不超过 400 字的筛选描述。'});
  Object.assign(reason,{image_format:'此文件的图片数据不完整，或不是当前支持的微信编码。',
    image_wxgf:'此图片使用微信 WXGF 编码，当前无法完成转换。可在微信中查看原图。',invalid_preview:'图片数据已读取，但无法生成可显示的预览。',
    image_key_required:'这是微信加密图片。请先为当前账号配置并验证图片密钥，再重试。',image_key_invalid:'无法用当前账号的图片密钥解码，请重新验证密钥。',
    message_not_found:'在该会话的最近消息和可检查的缓存月份内，未核验到唯一的关联消息。',
    video_incomplete:'本机文件不是完整的视频容器。可能只保留了封面，或视频没有下载完整。',
    system_open_failed:'系统默认应用未能打开文件，可在文件夹中定位后选择其他应用。',
    selection_changed:'筛选快照已失效，请重新选择。',
    advice_model_unavailable:'请在「模型设置 → 文件分析模型」选一个已测试的模型；本机 Ollama 模型需要已下载。',
    advice_failed:'模型分析未完成。请检查模型连接后重试。',
    advice_response:'模型没有返回可用的逐项建议，未生成判定。'});
  const scanSteps={
    prepare:['准备','正在准备扫描','检查微信账号和索引。扫描只读，不改动微信文件。'],
    scan:['盘点文件','正在盘点微信文件','识别图片、视频和文档，记录大小和修改日期。'],
    hash:['核对重复','正在核对重复文件','对可能重复的文件核验内容，不只比较文件名。'],
    attribute:['关联数据库','正在关联微信本地数据库','读取本机媒体消息和可用的资源索引，将数据库引用与磁盘文件核对。'],
    publish:['整理结果','正在整理结果','正在提交完整索引。完成后会自动打开存储清单。'],
  };
  const scanErrors={
    index_timeout:'索引计算超时。可以重试；若仍超时，可把下方诊断编号发给我。',
    index_locked:'本机索引暂时被占用。请稍等一会儿再试。',
    index_disk_full:'索引所在磁盘空间不足。腾出系统磁盘空间后再试。',
    index_corrupt:'本机索引无法读取。不要删除微信目录；可先在「日志」查看诊断。',
    index_access:'无法读写 ChatsHub 的本机索引目录，请检查 macOS 权限。',
    index_failed:'本机索引写入或查询失败。请查看「日志」中的扫描阶段和编号。',
    scan_permission:'读取不到微信文件。请检查「数据源 → 微信」中的磁盘访问权限。',
    scan_worker:'扫描组件没有正常启动或意外退出。请重新启动 ChatsHub 后再试。',
    scan_worker_dependency:'扫描组件缺少运行文件。请重新解压完整安装包。',
    scan_worker_start:'扫描组件未能启动，请检查安装包。',
    scan_worker_exit:'扫描组件意外退出，已保留上次结果。',
    source_changed:'扫描期间微信连接发生变化，请重新连接后再试。',
    busy:'已有扫描或清理任务，请稍后重试。',
  };
  const date=(n,full=false)=>n?(full?new Date(n).toLocaleString('zh-CN'):new Date(n).toLocaleDateString('zh-CN')):'—';
  const text=(node,value)=>{node.textContent=value;return node;};
  const el=(tag,value='',cls='')=>{const e=document.createElement(tag);if(cls)e.className=cls;if(value)e.textContent=value;return e;};
  const button=(value,handler,cls='')=>{const b=el('button',value,cls);b.type='button';b.onclick=handler;return b;};
  let connection=null, summary=null, view='overview', parentView='overview', extra={}, folder='', offset=0, rows=[],total=0, progress=null, busy=false, item=null, plan=null, evidence=null, searching, showingPrevious=false, canceling=false;
  let reference=null, referenceId=null, refEpoch=0, thumbEpoch=0, similarBusy=false, mode='exclude', matchedBytes=0, similarEngine=null, similarRows=[], similarOffset=0, similarTotal=0, lensSeq=0, lensChat=null, pickingReference=false;
  let lensMode='chat', lensBucket=null, lensPage=0, lensDetailRow=null, lensDetailSummary=null;
  const lensPageSize=8, lensKindLabels={group:'群聊',contact:'联系人',channel:'公众号',unknown:'来源未确认'};
  const lensKindOf=id=>!id?'unknown':id.endsWith('@chatroom')?'group':id.startsWith('gh_')?'channel':'contact';
  const normalizeLens=value=>String(value??'').normalize('NFKC').toLocaleLowerCase().trim();
  let adviceNext=null, adviceRun=0, adviceRows=[];
  let trashRun=null;
  const facetNames={kind:'文件类型',chat:'会话',verdict:'清理状态',source:'关联状态',state:'管理状态'};
  const facets=new Map();
  const verdictLabels={candidate:'可复核',check:'需确认',keep:'手动保留',blocked:'仅盘点 / 不可移动'};
  const sourceLabels={verified:'副本已验证',history:'发送记录已找到',multiple:'多会话引用或候选',unknown:'来源待查'};
  const stateLabels={unprocessed:'未处理',kept:'已手动保留',sensitive:'疑似敏感',basket:'已加入清理篮',duplicate:'完全重复',preview:'缩略图'};
  let attachmentIndex=null, attachmentChats=[], attachmentRefreshAt=0, attachmentDetailSeq=0, sendingOffset=0;
  const detailFilterFields=['Keyword','Size','Age','Keep','Sort','Sender','Extension','SentFrom','SentUntil','MaxSize','ChangedFrom','ChangedUntil','FileChatKind'];
  let compareRun=0, directionAnimation=null;
  let loadedScope=null;
  let checkingConnection=true, historyError='', statusEpoch=0, statsRead=null;
  const selected=new Map();let listSeq=0, refreshSeq=0, detailSeq=0,debounce,basketResult=false,bulk=null,reviewTick=0,reviewPending=false;
  const call=async (action,payload={},quiet=false)=>{const id=connection;if(!id)return {ok:false,code:'source_changed'};
    const r=await bridge.wxStorage(action,{...payload,connectionId:id},quiet).catch(()=>({ok:false,code:'operation_failed'}));
    return id===connection?r:{ok:false,code:'source_changed'};
  };
  const message=(r)=>reason[r?.code]||'操作未完成，请重新扫描或稍后重试。';
  const status=(value='')=>text(by('Status'),value);
  const scanLabel=scan=>scan?`上次扫描 ${date(scan.finished,true)}${scan.refCoverage===null?' · 旧索引，建议重新扫描':scan.refCoverage===0?' · 数据库关联未覆盖全部记录':''}`:'仅在本机扫描';
  const running=()=>!!scanSteps[progress?.phase];
  const sourceName=(r)=>r.sourceKind==='multiple'?`${count(r.referenceCount)} 个会话引用`:r.nameOfChat ||
    (r.history?.multiple?'多条发送记录':r.history?.chat?`${r.history.chat} · 候选`:r.sourceKind==='unmatched'?'会话未匹配':r.sourceKind==='shared'?'微信共享缓存':'未关联会话');
  const selectable=(r)=>!windows&&!r.kept&&!r.inventory&&r.links===1;
  const blockedLabel=(r)=>r.kept?'已手动保留':r.links>1?'共享硬链接':'仅盘点';
  const picked=(r)=>bulk?!!r.bulkSelected:selected.has(r.id);
  const pickedCount=()=>bulk?.total??selected.size;
  const thumbCapable=(r)=>r.kind==='image'||r.kind==='video'||r.kind==='document'&&r.openable;
  const extension=(r)=>/\.([a-z0-9]{1,8})$/i.exec(r.name||'')?.[1]?.toUpperCase();
  function presentation(r){
    const ext=extension(r);
    if(r.kind==='image')return [ext==='DAT'?'图片':ext||'图片','photo'];
    if(r.kind==='video')return [ext||'视频','movie'];
    if(ext==='PDF')return [ext,'pdf'];
    if(['XLS','XLSX','CSV','TSV','NUMBERS','ODS'].includes(ext))return [ext,'sheet'];
    if(['PPT','PPTX','KEY','ODP'].includes(ext))return [ext,'slides'];
    return [ext||labels[r.kind]||'附件',r.kind==='document'?'doc':'other'];
  }
  const tag=(label,tone)=>el('span',label,`storage-file-tag tone-${tone}`);
  function toneThumb(r,cls='f-thumb storage-file-thumb'){
    const [label,tone]=presentation(r), box=el('span','',cls), fallback=glyph(r.kind,'storage-thumb-glyph'), img=el('img');
    box.dataset.tone=tone;img.alt='';img.hidden=true;img.decoding='async';
    fallback.style.background='';fallback.style.color='';
    box.append(fallback,el('span',label,'storage-thumb-type'),img);
    box.setAttribute('aria-hidden','true');
    return {box,img};
  }
  function fileTags(r){
    const [label,tone]=presentation(r), tags=[tag(label,tone)];
    if(r.imageVariant==='high')tags.push(tag('高清','neutral'));
    if(r.preview)tags.push(tag('缩略图','neutral'));
    tags.push(tag(sourceName(r),r.chat||r.sourceKind==='multiple'?'source':'neutral'));
    if(r.sourceKind==='legacy')tags.push(tag('旧关联 · 待核验','check'));
    else if(['message','database'].includes(r.sourceKind))tags.push(tag('副本已验证','source'));
    else if(r.history&&r.sourceKind!=='multiple')tags.push(tag('副本未验证','check'));
    const sender=r.verifiedSender||(!r.history?.multiple&&!r.chat?r.history?.sender:'');
    const sent=r.verifiedSent||(!r.history?.multiple&&!r.chat?r.history?.sent:0);
    if(sender)tags.push(tag(sender,'source'));
    if(sent)tags.push(tag(`发送于 ${date(sent*1000)}`,'neutral'));
    else if(r.time)tags.push(tag(`修改于 ${date(r.time)}`,'neutral'));
    if(r.duplicate)tags.push(tag('重复文件','check'));
    if(r.kept)tags.push(tag('已手动保留','protect'));
    if(r.sensitive)tags.push(tag('疑似敏感 · 建议复核','check'));
    return tags;
  }
  function fileIdentity(r,action,compact=false){
    const info=el('div','',compact?'lf-body':'fbody'), open=button(r.name,action,compact?'lf-name':'fname');
    open.title=r.name;
    const meta=el('div','','fmeta storage-file-tags');meta.append(...fileTags(r));info.append(open,meta);
    const thumb=toneThumb(r), hit=button('',action,'storage-thumb-hit');
    hit.setAttribute('aria-label',`查看文件：${r.name}`);hit.append(thumb.box);
    attachHover(hit,r);attachHover(open,r);
    return {info,hit,img:thumb.img};
  }
  function paintTrash(p){
    const host=by('TrashProgress'), bar=by('TrashProgressBar');
    host.hidden=!p;
    if(!p)return;
    text(by('TrashProgressTitle'),p.stopping?'正在停止 · 等待当前文件处理完毕':p.total==null?'等待确认移入废纸篓…'
      :p.remaining===0?'正在更新清理结果…':'正在移入废纸篓…');
    bar.hidden=p.total==null;
    if(p.total==null){text(by('TrashProgressCounts'),'');return;}
    bar.max=p.total;bar.value=p.count;
    text(by('TrashProgressCounts'),`共 ${count(p.total)} 项 · 已移入 ${count(p.moved)} 项 · 未移动 ${count(p.failed)} 项 · 剩余 ${count(p.remaining)} 项`);
  }
  function setConnection(s){
    const id=s?.connected?s.connectionId:null;
    if(id!==connection){
      connection=id;summary=null;rows=[];total=0;progress=null;busy=false;trashRun=null;paintTrash(null);view=parentView='overview';extra={};folder='';offset=0;item=null;plan=null;bulk=null;evidence=null;showingPrevious=canceling=basketResult=reviewPending=false;selected.clear();reviewTick++;listSeq++;detailSeq++;
      refreshSeq++;statsRead=null;historyError='';
      attachmentIndex=null;attachmentChats=[];attachmentRefreshAt=0;attachmentDetailSeq++;paintAttachmentIndex();
      lensPage=0;lensDetailRow=lensDetailSummary=null;by('LensQuery').value=by('LensKind').value='';
      adviceRun++;resetAdvice();
      reference=referenceId=similarEngine=null;indexedRefs=[];imagesById.clear();largeThumbs.clear();stopListPreviews();by('RefThumb').hidden=true;by('RefThumb').removeAttribute('src');refEpoch++;thumbEpoch++;compareRun++;similarBusy=false;mode='exclude';similarRows=[];similarOffset=similarTotal=0;lensSeq++;lensChat=lensBucket=null;lensMode='chat';pickingReference=false;resetFacets();
      if(detail.open)detail.close();setBasket(false);by('Filters').reset();by('Pending').hidden=true;by('Pending').replaceChildren();by('Distribution').hidden=true;by('FilePanel').hidden=false;status();
      switchView('overview');drawSimilar();
      updateFooter();
    }
    by('Connect').hidden=!!connection;
    text(by('Account'),connection?`当前微信账号 · ${scanLabel(summary?.scan)}`:'连接账号后只扫描该账号的已识别微信文件。');
    paintScanner();
  }
  function paintScanner(){
    const p=progress, active=running(), failed=p?.phase==='error', hasPrevious=!!summary?.scan;
    const history=!active&&(checkingConnection||!!connection&&!summary||!!historyError&&!connection);
    const stage=scanSteps[failed?p.step:p?.phase], showDesk=!history&&(active||(failed&&!showingPrevious)||!hasPrevious);
    const count=(n)=>(Number(n)||0).toLocaleString('zh-CN');
    by('HistoryState').hidden=!history;
    by('HistoryRetry').hidden=!historyError;
    by('HistorySpinner').hidden=!!historyError;
    text(by('HistoryTitle'),historyError?'暂时无法读取扫描记录':'正在读取上次扫描记录…');
    text(by('HistoryHint'),historyError||'读取本机索引，不会重新扫描文件。');
    by('Workbench').hidden=showDesk||history;by('Intro').hidden=!showDesk;
    if(showDesk&&!by('Hover').hidden)stopHover();
    document.querySelectorAll('[data-storage-view]').forEach(b=>{b.disabled=showDesk||history;});
    by('BasketBar').disabled=false;
    by('Scan').hidden=!connection||showDesk||history;by('Scan').disabled=busy||active;
    by('Cancel').hidden=!showDesk||!active||p.phase==='publish';by('Cancel').disabled=canceling;
    by('ScanPrimary').hidden=!connection||!showDesk||active;by('ScanPrimary').disabled=busy;
    by('ScanPrimary').textContent=failed?'重新扫描':'开始扫描';
    by('ScanLast').hidden=!(failed&&hasPrevious&&showDesk);
    by('RetryReview').disabled=busy||active||!pickedCount();
    by('Intro').dataset.phase=failed?'error':p?.phase||'idle';
    by('Intro').dataset.active=String(active&&!canceling);
    by('Intro').setAttribute('aria-busy',String(active));
    text(by('ScanTag'),failed?'扫描诊断':active?'本机扫描中':'本机索引');
    text(by('ScanTitle'),failed?`${stage?.[0]||'扫描'}未完成`:canceling?'正在取消扫描…':stage?.[1]||'把微信文件盘点一遍');
    const waiting=p?.phase==='hash'&&Number.isSafeInteger(p.candidates);
    const hashDetail=waiting?`${count(p.checked)} / ${count(p.candidates)} 个候选已核验${p.reused?`，其中 ${count(p.reused)} 个复用上次结果`:''}。`:'';
    text(by('ScanDescription'),failed?(scanErrors[p.code]||'扫描未正常完成。文件没有被清理。'):
      canceling?'本次扫描不会覆盖上次完成的结果。':hashDetail||stage?.[2]||'找出最占空间的图片、视频和附件。只读取，不修改微信文件。');
    by('ScanSteps').hidden=!active&&!failed;by('ScanMetrics').hidden=!active&&!failed;
    const keys=Object.keys(scanSteps),position=keys.indexOf(failed?p.step:p?.phase);
    for(const node of by('ScanSteps').children){
      const index=keys.indexOf(node.dataset.scanStep);
      node.dataset.state=index===position?'active':index<position?'done':'pending';
      if(index===position)node.setAttribute('aria-current','step');else node.removeAttribute('aria-current');
    }
    text(by('ScanFiles'),count(p?.count));text(by('ScanBytes'),size(p?.bytes));text(by('ScanSkipped'),count(p?.skipped));
    by('ScanDiagnostic').hidden=!failed;
    text(by('ScanDiagnostic'),failed?`${hasPrevious?'上次完整结果还在。':'尚无完整扫描结果。'}${p.code?`诊断编号：${p.code}`:''}`:'');
  }
  function showProgress(p){
    if(p.phase==='trash'||p.phase==='trash-result'){
      if(!trashRun||p.phase==='trash-result')return;
      Object.assign(trashRun,p);paintTrash(trashRun);
      text(by('Trash'),p.remaining===0?'正在收尾…':'正在移入废纸篓…');
      by('StopTrash').hidden=p.remaining===0;
      return;
    }
    if(p.phase==='backup'){
      text(by('ReviewNote'),`正在复制并校验备份 ${count(p.count||0)} / ${count(p.total)}`);
      by('StopTrash').hidden=false;
      return;
    }
    const changed=progress?.phase!==p.phase;
    progress=p;
    if(!running())canceling=false;
    paintScanner();
    if(changed&&running()&&!canceling)status(scanSteps[p.phase][1]);
  }
  const count=(n)=>(Number(n)||0).toLocaleString('zh-CN');
  const chroma={image:['#b3541e','#fdf3e3'],video:['#e4572e','#fdeee7'],document:['#2f6fb2','#e4eef8'],other:['#5b7a68','#e9f0ea'],protect:['#c93b2e','#fbe7e3']};
  const badge=(label,tone)=>el('span',label,`verdict sp-${tone}`);
  function glyph(kind,cls){
    const g=el('span','',cls), [color,bg]=chroma[kind]||chroma.other;
    g.style.background=bg;g.style.color=color;g.setAttribute('aria-hidden','true');
    if(document.createElementNS){const svg=document.createElementNS('http://www.w3.org/2000/svg','svg'), use=document.createElementNS('http://www.w3.org/2000/svg','use');
      use.setAttribute('href',`#storageGlyph${kind==='video'?'Video':kind==='image'?'Photo':'Doc'}`);svg.setAttribute('viewBox','0 0 24 24');svg.append(use);g.append(svg);
    }else g.textContent=labels[kind]||'文件';
    return g;
  }
  const metric=(key,value,cls='')=>{const x=el('div','',cls);x.append(el('span',key,'ds-k'),el('b',value));return x;};
  const scanBytes=()=> (summary?.breakdown||[]).reduce((n,x)=>n+(x.bytes||0),0);
  function setBasket(open){
    review.hidden=!open;review.classList?.toggle('open',open);by('BasketBar').setAttribute('aria-expanded',String(open));
    text(by('BasketToggle'),open?'收起 ↓':'查看清单 ↑');
    if(open&&!plan&&!basketResult)drawBasket();
    if(open)queueReview();
  }
  function drawBasket(){
    text(by('Trash'),'移入废纸篓');
    const host=by('ReviewBody');host.replaceChildren();
    text(by('ReviewTitle'),'清理篮');text(by('ReviewSummary'),'');text(by('ReviewNote'),pickedCount()?'正在检查所选文件…':'');
    by('RetryReview').hidden=by('Backup').hidden=by('BackupChoices').hidden=by('Trash').hidden=by('StopTrash').hidden=true;by('BasketTotal').hidden=!pickedCount();
    text(by('RetryReview'),'重新检查');
    if(!pickedCount())host.append(el('div','清理篮是空的。去「AI 建议」或文件明细，把想清理的内容加进来。','basket-empty'));
    if(bulk?.total)host.append(el('div',`已选中当前筛选范围内的 ${count(bulk.total)} 个文件（跨页）。`,'basket-empty'));
    for(const r of selected.values()){
      const line=el('div','','b-row'), info=el('div');info.append(el('div',r.name,'nm'),el('div',`微信 · ${sourceName(r)}`,'ds'));
      line.append(info,el('span',size(r.size),'sz'),button('移除',()=>void changeSelection([r],false),'rm'));host.append(line);
    }
  }
  function updateFooter(){
    const n=pickedCount(), amount=bulk?.bytes??[...selected.values()].reduce((sum,r)=>sum+r.size,0);
    text(by('Selected'),n?`已选 ${count(n)} 项 · ${size(amount)}`:'还没有选任何文件');text(by('BasketBytes'),size(amount));
    by('Clear').disabled=!n||busy||reviewPending;by('RetryReview').disabled=!n||busy||reviewPending||running();
    if(!review.hidden&&!plan&&!busy&&!basketResult)drawBasket();
  }
  function repaintSelection(){
    updateFooter();if(view==='all')showTable();if(view==='similar')drawSimilar();if(item)drawDetail();queueReview();
  }
  function queueReview(){
    if(review.hidden||!pickedCount()||plan||busy||basketResult||reviewPending||running())return;
    const tick=++reviewTick, conn=connection;
    reviewPending=true;updateFooter();
    void (async()=>{
      const r=await call('review',{ids:[...selected.keys()],...(bulk&&{bulkToken:bulk.token})});
      if(tick!==reviewTick||conn!==connection)return;
      reviewPending=false;updateFooter();
      if(r.ok)renderPlan(r);
      else{by('RetryReview').hidden=false;text(by('ReviewNote'),message(r));}
    })();
  }
  async function changeSelection(items,on){
    if(busy||reviewPending||running())return;
    const wanted=items.filter(r=>!on||selectable(r));
    if(!wanted.length)return;
    plan=null;basketResult=false;
    if(bulk){
      reviewBusy(true);
      const ids=wanted.map(r=>r.id), r=await call('bulk-patch',{token:bulk.token,[on?'include':'exclude']:ids});
      reviewBusy(false);
      if(!r.ok){status(message(r));return;}
      bulk=r.selection;
      if(!on)for(const row of [...rows,...similarRows])if(ids.includes(row.id))row.bulkSelected=false;
      if(item&&ids.includes(item.id))item.bulkSelected=on;
      if(view==='all')await load();else if(on)for(const row of wanted)row.bulkSelected=true;
    }else{
      for(const r of wanted){
        if(!on){selected.delete(r.id);continue;}
        if(selected.size>=200&&!selected.has(r.id)){status('手动选择最多 200 项。需要处理更多时，可用「全选当前筛选结果」。');break;}
        selected.set(r.id,r);
      }
    }
    repaintSelection();
  }
  async function selectAll(){
    if(busy||reviewPending||pickingReference||running()||!loadedScope)return;
    const scope=loadedScope, conn=connection;
    reviewBusy(true);const r=await call('bulk-select',{filters:scope,selected:bulk?[]:[...selected.keys()]});reviewBusy(false);
    if(conn!==connection)return;
    if(!r.ok){status(message(r));return;}
    bulk=r.selection;selected.clear();plan=null;basketResult=false;
    status(`已选 ${count(bulk.total)} 项 · 不符合条件的 ${count((bulk.matches||0)-bulk.total)} 项未选入`);
    await load();repaintSelection();setBasket(true);
  }
  async function toggleFileKeep(row){
    if(busy||reviewPending||running())return;
    const conn=connection, keep=!row.kept;
    reviewBusy(true);
    const result=await call('keep',{id:row.id,keep});
    if(conn!==connection)return;
    reviewBusy(false);
    if(!result.ok){status(message(result));if(item?.id===row.id)text(by('DetailNote'),message(result));return;}
    if(result.selection&&bulk?.token===result.selection.token)bulk=result.selection;
    if(keep)selected.delete(row.id);
    plan=null;basketResult=false;
    if(item?.id===row.id){item={...item,kept:keep,bulkSelected:keep?false:item.bulkSelected};drawDetail();}
    status(keep?'已标记保留。':'已解除保留。');await load(true);updateFooter();queueReview();
  }
  async function keepFiltered(){
    if(!loadedScope||busy||reviewPending||running())return;
    const conn=connection;
    reviewBusy(true);
    const r=await call('keep-scope',{filters:loadedScope,selected:bulk?[]:[...selected.keys()]},true);
    if(conn!==connection)return;
    reviewBusy(false);
    if(!r.ok){status(message(r));return;}if(r.canceled)return;
    for(const id of r.cleared||[])selected.delete(id);
    if(r.selection&&bulk?.token===r.selection.token)bulk=r.selection;
    plan=null;basketResult=false;status(`新增保留 ${count(r.kept)} 项 · 未移动文件`);
    await load(true);updateFooter();queueReview();
  }
  function updateHeader(){
    paintScanner();
    by('Scan').textContent=summary?.scan?'重新扫描':'开始扫描';
    text(by('Account'),connection?`当前微信账号 · ${scanLabel(summary?.scan)}`:'连接账号后只扫描该账号的已识别微信文件。');
    const tally=summary?.breakdown||[], bytes=scanBytes();
    text(by('Total'),size(bytes));text(by('SourceWx'),summary?.scan?size(bytes):'—');text(by('WxMeta'),summary?.scan?`微信本机库 · 已盘点 ${size(bytes)}`:'等待首次扫描');
    text(by('CandidateBytes'),summary?.groups?size(summary.groups.candidates):'—');text(by('FileCount'),count(tally.reduce((n,r)=>n+r.count,0)));
    text(by('TotalMeta'),tally.map(r=>`${labels[r.kind]} ${count(r.count)}`).join(' · '));
    text(by('LargeBytes'),summary?.groups?size(summary.groups.large||0):'—');
    const documents=summary?.folders?.find(r=>r.name==='文档附件');
    text(by('Documents'),documents?`文档与附件 · ${count(documents.count)}`:'文档与附件');
    const disk=summary?.disk,meter=el('div','','disk-track'),legend=el('div','','legend');
    text(by('DiskTotal'),disk?.total?`微信所在磁盘 · ${size(disk.total)}`:'微信所在磁盘 · 不可读取');text(by('DiskAvailable'),disk?.total?`可用 ${size(disk.available)}`:'—');
    const occupied=Math.max(0,(disk?.total||0)-(disk?.available||0)), wx=Math.min(bytes,occupied);
    for(const [label,n,color,note] of [['其他占用（含系统与应用）',Math.max(0,occupied-wx),'#5b7a68'],['微信缓存',wx,'#e4572e'],['可用空间',disk?.available,'#e8ece8','不可读取']]){
      if(disk?.total&&n){const part=el('div');part.style.background=color;part.style.flexGrow=String(n);part.title=`${label} ${size(n)}`;meter.append(part);}
      const item=el('span'), swatch=el('i');swatch.style.background=color;item.append(swatch,el('span',`${label} ${n==null?note:size(n)}`));legend.append(item);
    }
    by('Meter').replaceChildren(meter,legend);
    syncFacets();
    const pending=by('Pending');pending.replaceChildren();pending.hidden=!summary?.pending?.length;
    if(!pending.hidden){pending.append(el('strong',windows?'发现未完成的清理 · 此版本不会移动或恢复文件':'发现未完成的清理 · 不会自动继续'));if(!windows)for(const r of summary.pending) pending.append(button(`恢复 ${r.name}`,async()=>{const reply=await call('restore',{id:r.id});status(reply.ok?(reply.restored?'文件已恢复。':'已取消恢复。'):message(reply));await refresh();}));}
    drawBars();drawOverview();
  }
  function facetOptions(key){
    if(key==='kind')return [...Object.entries(labels),['archive','压缩包']];
    if(key==='verdict')return Object.entries(verdictLabels);
    if(key==='source')return Object.entries(sourceLabels);
    if(key==='state')return Object.entries(stateLabels);
    const options=new Map([[null,'未关联会话'],...(summary?.chats||[]).filter(r=>r.id).map(r=>[r.id,r.name||r.id])]);
    for(const row of attachmentChats)if(!options.has(row.id))options.set(row.id,row.name||row.id);
    for(const id of facets.get(key)?.values||[])if(!options.has(id))options.set(id,id);
    return [...options];
  }
  function resetFacets(){
    for(const facet of facets.values()){facet.values.clear();facet.exclude=false;}
    syncFacets();
  }
  function syncFacets(){
    for(const [key,facet] of facets){
      const options=facetOptions(key), signature=JSON.stringify(options);
      if(signature!==facet.signature){
        facet.signature=signature;facet.inputs.clear();
        const choices=options.map(([value,name])=>{
          const input=el('input'), label=el('label');
          input.type='checkbox';facet.inputs.set(value,input);
          input.onchange=()=>{
            if(input.checked)facet.values.add(value);else facet.values.delete(value);
            applyFacets();
          };
          label.append(input,el('span',name));return label;
        });
        facet.choices.replaceChildren(...choices);
        if(facet.search?.value)facet.search.oninput();
      }
      for(const [value,input] of facet.inputs)input.checked=facet.values.has(value);
      facet.reverse.checked=facet.exclude;
      facet.clear.disabled=!facet.values.size&&!facet.exclude;
      text(facet.label,`${facetNames[key]} · ${facet.values.size?`${facet.exclude?'排除':'包含'} ${facet.values.size} 项`:'不限'}`);
    }
  }
  function applyFacets(){
    syncFacets();drawChips();offset=0;void load();
  }
  function filters(){
    const age=Number(by('Age').value);
    const day=(value,next=false)=>{if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return 0;const d=new Date(`${value}T00:00:00`);if(next)d.setDate(d.getDate()+1);return Math.floor(d.getTime()/1000)||0;};
    const changedFrom=day(by('ChangedFrom').value), changedUntil=day(by('ChangedUntil').value,true);
    const before=Math.min(age?Date.now()-age*86400000:Infinity,changedUntil?changedUntil*1000-1:Infinity);
    const selectedFacets={};
    for(const [key,{values,exclude}] of facets){
      if(!values.size)continue;
      if(values.size===1&&!exclude)selectedFacets[key]=values.values().next().value;
      else selectedFacets[`${key}Set`]={values:[...values],exclude};
    }
    return {q:by('Keyword').value,folder,sender:by('Sender').value,extension:by('Extension').value.trim().replace(/^\./,''),chatKind:by('FileChatKind').value,
      sentFrom:day(by('SentFrom').value),sentUntil:day(by('SentUntil').value,true),
      min:Number(by('Size').value)*1024**2,before:Number.isFinite(before)?before:0,after:changedFrom*1000,keep:by('Keep').value,
      sort:by('Sort').value,...(Number(by('MaxSize').value)>0&&{max:Number(by('MaxSize').value)*1024**2}),...extra,...selectedFacets,offset};
  }
  function pickDuplicateKeeper(items){
    return [...items].sort((a,b)=>{
      if(Boolean(b.kept)!==Boolean(a.kept))return b.kept?1:-1;
      const aShared=a.links>1?1:0, bShared=b.links>1?1:0;
      if(bShared!==aShared)return bShared-aShared;
      const aChat=a.chat?1:0, bChat=b.chat?1:0;
      if(bChat!==aChat)return bChat-aChat;
      if((b.time||0)!==(a.time||0))return (b.time||0)-(a.time||0);
      return (b.size||0)-(a.size||0);
    })[0];
  }
  function showTable(){
    stopListPreviews();
    const body=by('Rows');body.replaceChildren();
    const previews=[];
    const buildRow=(r)=>{
      const row=el('div','','file-row'), action=el('div','','fact');
      const {info,hit,img}=fileIdentity(r,()=>pickingReference?void setReference(r.id):showDetail(r));
      if(thumbCapable(r))previews.push({row,r,img});
      row.append(hit);
      const kept=!selectable(r), checked=picked(r);
      const b=button(pickingReference?'用作参考图':kept?blockedLabel(r):checked?'移出清理篮':'加入清理篮',()=>{if(pickingReference){void setReference(r.id);return;}void changeSelection([r],!picked(r));},`add-btn${kept&&!pickingReference?' locked':checked?' added':''}`);
      b.disabled=!pickingReference&&kept&&!checked;if(!windows||pickingReference)action.append(b);
      if(!pickingReference){const keep=button(r.kept?'解除保留':'保留',()=>void toggleFileKeep(r),'quiet storage-row-keep');keep.setAttribute('aria-label',`${r.kept?'解除保留':'保留'}：${r.name}`);action.append(keep);}
      row.append(info,badge(windows?(r.kept?'已保留':'仅浏览'):kept?blockedLabel(r):r.preview?'可复核':'需确认',windows||kept?'keep':r.preview?'candidate':'check'),el('span',size(r.size),'fsize'),action);
      return row;
    };
    const isDupMode=!pickingReference&&Boolean(loadedScope?.duplicates);
    const totalExtras=[];
    let multiGroupCount=0, totalExtraBytes=0;
    if(isDupMode&&rows.length){
      const grouped=new Map(), order=[];
      for(const r of rows){
        if(!r.digest){order.push([null,[r]]);continue;}
        if(!grouped.has(r.digest)){const bucket=[];grouped.set(r.digest,bucket);order.push([r.digest,bucket]);}
        grouped.get(r.digest).push(r);
      }
      for(const [digest,items] of order){
        if(digest&&items.length>=2){
          multiGroupCount+=1;
          const keeper=pickDuplicateKeeper(items);
          const extras=items.filter(item=>item!==keeper&&selectable(item)&&!picked(item));
          totalExtras.push(...extras);
          for(const item of extras)totalExtraBytes+=Number(item.allocated||item.size||0);
          const head=el('div','','dup-group-head');
          const summarySpan=el('span');
          summarySpan.append(el('strong',`相同图片内容 · ${items.length} 份`),el('span',` · 建议保留「${keeper.name}」`));
          head.append(summarySpan);
          if(!windows&&extras.length)head.append(button(`选出其余 ${extras.length} 份`,()=>void changeSelection(extras,true),'quiet'));
          body.append(head);
        }
        for(const item of items)body.append(buildRow(item));
      }
      by('DupBar').hidden=multiGroupCount===0;
      text(by('DupNote'),multiGroupCount?`当前页共 ${count(multiGroupCount)} 组重复图片${!windows&&totalExtras.length?`（保留每组最优副本后，其余 ${count(totalExtras.length)} 份约 ${size(totalExtraBytes)} 可加入清理篮）`:''}`:'');
      by('DupSelectExtras').disabled=windows||!totalExtras.length;
      by('DupSelectExtras').onclick=()=>void changeSelection(totalExtras,true);
    }else{
      by('DupBar').hidden=true;
      for(const r of rows)body.append(buildRow(r));
    }
    by('ExportList').disabled=!rows.length;
    observeListPreviews(previews);
    if(!rows.length)body.append(el('div','当前筛选下没有文件。去掉上面某个筛选项，或换个条件试试。','basket-empty'));
    const totals=el('div','','ds-stats');totals.append(metric('范围总量',size(scanBytes())),metric('筛选后命中',`${count(total)} 个文件 · ${size(matchedBytes)}`));
    const available=rows.filter(r=>selectable(r)&&!picked(r));
    const actions=el('div','','storage-actions bulk');
    const page=button(`加入本页（${available.length}）`,()=>void changeSelection(available,true),'btn btn-ghost');
    const all=button('全选当前筛选结果',()=>void selectAll(),'btn btn-primary');
    all.title='跨页选中当前筛选范围内符合条件的候选，替换已有选择。';
    page.disabled=!available.length||pickingReference;all.disabled=!total||pickingReference;
    const protect=button('保留筛选结果',()=>void keepFiltered(),'btn btn-ghost');protect.disabled=!total||pickingReference;
    if(!windows)actions.append(page,all);actions.append(protect);by('DetailSummary').replaceChildren(totals,actions);
    text(by('PageInfo'),total?`${offset+1}–${offset+rows.length} / ${count(total)}`:'0 项');
    syncListActions();
    const scope=loadedScope, historyFilter=scope&&!scope.verifiedChat&&
      (scope.chat!==undefined||scope.chatSet||scope.chatKind||scope.sender||scope.sentFrom||scope.sentUntil||scope.source||scope.sourceSet);
    text(by('FilterNote'),pickingReference?'点击一张图片，将其用作相似比对的参考图。':
      historyFilter&&summary?.historySupported&&attachmentIndex?.state!=='complete'
        ?'附件历史尚未完全索引；会话和发送人筛选只反映已读取的记录，批量清理前请复核。'
        :extra.duplicates?'仅显示逐字节一致、存为不同物理文件的副本。':'');
    drawChips();updateFooter();
  }
  async function load(quiet=false){
    if(!summary?.scan||view!=='all')return;
    invalidateList();
    const seq=listSeq,scope=filters(),r=await call('list',{filters:scope,...(!bulk&&selected.size&&{selected:[...selected.keys()]})},quiet);if(seq!==listSeq)return;
    if(!r.ok){status(message(r));text(by('FilterNote'),'筛选未更新，当前显示的是上次结果。请重新应用条件。');return;}rows=r.rows;total=r.total;matchedBytes=r.bytes||0;
    if(!rows.length&&offset){offset=Math.max(0,Math.floor((total-1)/100)*100);return load(quiet);}
    loadedScope=scope;showTable();
  }
  function invalidateList(){
    loadedScope=null;listSeq++;syncListActions();
  }
  function syncListActions(){
    by('Rows').inert=by('DetailSummary').inert=!loadedScope;
    by('Prev').disabled=!loadedScope||offset===0;
    by('Next').disabled=!loadedScope||offset+100>=total;
  }
  async function refresh(quiet=false,reuse=false){
    if(!connection)return;
    if(reuse&&statsRead)return statsRead;
    if(!summary){historyError='';paintScanner();}
    const seq=++refreshSeq;
    const request=statsRead=(async()=>{
      const r=await call('stats',{},quiet);
      if(seq!==refreshSeq||!connection)return;
      if(!r.ok){
        const note=scanErrors[r.code]||message(r);
        if(summary)status(note);else {historyError=note;paintScanner();}
        return;
      }
      historyError='';summary=r;
      if(!progress && (r.progress||r.lastScan))showProgress(r.progress||r.lastScan);
      updateHeader();await load(quiet);
      if(r.scan&&r.historySupported&&!attachmentIndex&&currentPage==='storage')void refreshAttachmentIndex(true);
    })();
    try{await request;}finally{if(statsRead===request)statsRead=null;}
  }
  function syncLensAttachHint(){
    const p=attachmentIndex;
    const hasUnknown=(summary?.chats||[]).some(r=>!r.id);
    const showHint=Boolean(lensMode==='chat'&&summary?.historySupported&&summary?.scan&&p?.state!=='complete'&&hasUnknown);
    by('LensAttachHint').hidden=!showHint;
    const btn=by('LensAttachBtn');
    btn.disabled=p?.state==='pausing';
    btn.textContent=by('AttachmentIndexAction').textContent;
  }
  function paintAttachmentIndex(){
    const p=attachmentIndex;
    by('AttachmentIndex').hidden=!summary?.historySupported||!summary?.scan;
    const action=by('AttachmentIndexAction');
    action.disabled=p?.state==='pausing';
    action.textContent=p?.state==='running'?'暂停':p?.state==='pausing'?'正在暂停…':p?.state==='complete'?'更新索引':p?.state==='idle'||!p?'建立附件索引':'继续索引';
    const states={
      running:`正在读取本机附件消息 · ${count(p?.finished||0)} / ${count(p?.total||0)} 个会话 · 本轮读取 ${count(p?.scanned||0)} 条消息`,
      complete:`已建立本机索引 · ${count(p?.messages||0)} 条附件发送记录`,
      paused:'索引已暂停。已读取的记录仍可查找，继续后从上次进度读取。',
      pausing:'正在保存进度…',partial:`有 ${count(p?.failed||0)} 个会话未完整读取。已找到的记录仍可查看。`,
      error:'暂时无法继续读取微信历史。可重试，已读取的记录仍保留。',
      idle:'查找历史文件的发送人和会话，不需要重新扫描磁盘。',
    };
    text(by('AttachmentIndexNote'),states[p?.state]||states.idle);
    syncLensAttachHint();
  }
  async function refreshAttachmentIndex(auto=false){
    if(!summary?.historySupported||!summary?.scan)return;
    const conn=connection;
    const r=await call(auto?'attachment-history-start':'attachment-history-state',auto?{auto:true}:{},true);
    if(conn!==connection||!r.ok)return;
    attachmentIndex={...attachmentIndex,...r};paintAttachmentIndex();void updateAttachmentChats(conn);
  }
  async function updateAttachmentChats(conn){
    const result=await call('attachment-history-chats',{},true);
    if(conn===connection&&result.ok){attachmentChats=result.rows||[];syncFacets();}
  }
  async function startSendingSearch(){
    const conn=connection;
    const r=await call('attachment-history-start',{},true);
    if(conn!==connection)return;
    if(!r.ok){status(message(r));if(item?.historyEligible)text(by('SendingNote'),message(r));return;}
    attachmentIndex={...attachmentIndex,...r};paintAttachmentIndex();
    if(item?.historyEligible)void showSendingRecords(item,{verify:true});
  }
  function switchView(next){
    stopListPreviews();
    if(view==='space'&&next!=='space'){lensSeq++;lensDetailRow=lensDetailSummary=null;}
    if(debounce!=null){clearTimeout(debounce);debounce=null;}
    view=next;offset=0;invalidateList();
    document.querySelectorAll('[data-storage-view]').forEach(b=>{const active=b.dataset.storageView===(view==='all'?parentView:view);b.setAttribute('aria-pressed',String(active));b.classList?.toggle('active',active);});
    for(const [key,value] of Object.entries({OverviewPanel:'overview',Distribution:'space',Advice:'advice',Similar:'similar',FilePanel:'all'}))by(key).hidden=view!==value;
    if(view==='space')drawBars();else if(view==='all'){syncSegments();void load();}else if(view==='similar'){void drawReferences();}
  }
  function openFiles(context={},choose=false){
    if(view!=='all')parentView=view;
    by('Filters').reset();for(const key of detailFilterFields)by(key).value='';
    extra={...context};folder='';pickingReference=choose;
    resetFacets();
    for(const [key,facet] of facets)if(extra[key]!==undefined){facet.values.add(extra[key]);delete extra[key];}
    syncFacets();drawChips();
    if(extra.q){by('Keyword').value=extra.q;delete extra.q;}
    if(extra.keep){by('Keep').value=extra.keep;delete extra.keep;}
    switchView('all');
  }
  function drill(key,r){openFiles(key==='breakdown'?{kind:r.kind}:key==='chats'?{chat:r.id||null,verifiedChat:true}:{folder:r.name});}
  function drawChips(){
    const f=filters(), chips=[];
    const add=(label,remove)=>{const chip=el('span','','chip');const x=button('×',()=>{remove();syncSegments();applyFacets();});x.setAttribute('aria-label',`移除${label}条件`);chip.append(el('span',label),x);chips.push(chip);};
    for(const [key,field,label] of [['keyword','Keyword',f.q],
      ['min','Size',f.min&&`≥ ${size(f.min)}`],['before','Age',f.before&&`修改于 ${date(f.before)} 前`],['keep','Keep',f.keep==='yes'?'已保留':f.keep==='no'?'未手动保留':'']])
      if(label)add(label,()=>{by(field).value='';if(key==='before')by('ChangedUntil').value='';delete extra[key==='keyword'?'q':key];});
    if(f.folder)add(f.folder,()=>{folder='';delete extra.folder;});
    if(f.max)add(`< ${size(f.max)}`,()=>{by('MaxSize').value='';delete extra.max;});
    if(f.after)add(`修改于 ${date(f.after)} 后`,()=>{by('ChangedFrom').value='';delete extra.after;});
    if(f.sender)add(`发送人：${f.sender}`,()=>{by('Sender').value='';});
    if(f.extension)add(`扩展名：${f.extension}`,()=>{by('Extension').value='';});
    if(f.sentFrom)add(`发送从 ${date(f.sentFrom*1000)}`,()=>{by('SentFrom').value='';});
    if(f.sentUntil)add(`发送至 ${date((f.sentUntil-1)*1000)}`,()=>{by('SentUntil').value='';});
    if(f.chatKind)add(lensKindLabels[f.chatKind],()=>{by('FileChatKind').value='';});
    if(f.verifiedChat)add('仅透镜占用范围',()=>delete extra.verifiedChat);
    for(const [key,label] of [['duplicates','完全重复'],['largeOld','大型或旧文件'],['preview','预览缓存'],['sensitive','疑似敏感资料'],['ids','相似度结果']])if(f[key])add(label,()=>delete extra[key]);
    for(const [key,facet] of facets)if(facet.values.size){
      const options=new Map(facetOptions(key)), names=[...facet.values].map(value=>options.get(value)||value);
      add(`${facet.exclude?'排除：':''}${names.slice(0,2).join('、')}${names.length>2?` 等 ${names.length} 项`:''}`,()=>{facet.values.clear();facet.exclude=false;});
    }
    by('Chips').replaceChildren(el('span','当前筛选','cb-label'),...(chips.length?chips:[el('span','全部文件','chip none')]));
  }
  const categories=[
    ['群聊视频','按会话归属和视频类型查找；是否播放、收藏未知。','video',{kind:'video',group:true},'建议确认','check'],
    ['重复 / 相似图片','查看已核验的完全重复图片；其他近似内容在「找相似」中查看。','image',{kind:'image',duplicates:true},'核对副本','candidate'],
    ['表情包与动图','仅列出已识别的 GIF，不推断发送次数。','image',{kind:'image',format:'gif'},'建议确认','check'],
    ['大型旧附件','大于等于 50 MB 且修改于 90 天前的附件。','document',{kind:'document',min:50*1024**2,olderDays:90},'建议确认','check'],
    ['截图','没有可靠的截图标签；查看图片或逐张运行本机 OCR。','image',{kind:'image'},'截图类型未识别','check'],
    ['证件 · 合同 · 发票','文件名或本机 OCR 命中敏感关键词；只提示，不改变保留或清理状态。','protect',{sensitive:true},'建议复核','check'],
  ];
  const resolveFilters=(f)=>{const {olderDays,...rest}=f;return olderDays?{...rest,before:Date.now()-olderDays*86400000}:rest;};
  const countsFor=(f)=>{const key=JSON.stringify(f);return summary?.categoryStats?.[key];};
  function drawOverview(){
    const host=by('Categories'), advice=by('AdviceCards');host.replaceChildren();advice.replaceChildren();
    for(const [title,note,kind,f,tag,tone] of categories){
      const action=button('',()=>openFiles(resolveFilters(f)),'cat'), top=el('div','','top');
      top.append(glyph(kind,'ic'),el('span',title,'nm'),el('span',countsFor(f)?size(countsFor(f).bytes):'—','sz'));
      action.append(top,el('div',note,'ds'),badge(tag,tone),el('span','查看文件明细 →','go'));host.append(action);
    }
    const groups=[['建议复核','基于可验证的本机索引','candidate',[
      ['核对重复图片','只依据内容校验；请先确保保留一份需要的副本。','image',{kind:'image',duplicates:true}],
      ['复核缩略图和气泡预览','来自已识别的预览缓存；执行前仍需验证格式。','image',{preview:true,verdict:'candidate'}]]],
      ['建议逐项确认','不能推断文件的重要程度','check',[
      ['检查大型旧附件','基于文件大小和修改日期，不代表从未打开。','document',{kind:'document',min:50*1024**2,olderDays:90}],
      ['核对群聊视频','可以回到具体会话核对；是否播放或收藏不可读取。','video',{kind:'video',group:true}]]],
      ['敏感提示','仅供参考','check',[
      ['证件、合同与发票','文件名或本机 OCR 命中敏感关键词。是否保留由你决定。','protect',{sensitive:true}]]]];
    for(const [heading,label,tone,items] of groups){
      const tier=el('div','','tier-label');tier.append(el('span',heading),badge(label,tone));advice.append(tier);
      for(const [title,note,kind,f] of items){
        const row=el('div','','sug'), body=el('div','','body'), meta=el('div','','meta'), act=el('div','','act'), stat=countsFor(f);
        meta.append(el('span',stat?`${count(stat.total)} 项`:'范围未统计'),el('span','本机规则 · 未调用模型'));
        body.append(el('h4',title),el('p',note),meta);
        const open=button('查看文件明细',()=>openFiles(resolveFilters(f)),'detail-btn');
        act.append(el('span',stat?size(stat.bytes):'—','size'),open);row.append(glyph(kind,'thumb'),body,act);advice.append(row);
      }
    }
  }
  function updateAdviceBatchBar(){
    const keepItems=adviceRows.filter(f=>f.analysis?.decision==='keep'&&!f.kept);
    const reviewItems=adviceRows.filter(f=>f.analysis?.decision==='review'&&selectable(f)&&!picked(f));
    const hasActions=keepItems.length>0||(!windows&&reviewItems.length>0);
    by('AdviceBatch').hidden=!adviceRows.length||!hasActions;
    if(by('AdviceBatch').hidden)return;
    text(by('AdviceBatchNote'),`本批结果：${count(keepItems.length)} 项建议保留 · ${count(reviewItems.length)} 项建议人工复核`);
    by('AdviceKeepAll').hidden=!keepItems.length;
    by('AdviceQueueReview').hidden=windows||!reviewItems.length;
  }
  function resetAdvice(){
    adviceNext=null;adviceRows=[];by('RunAdvice').disabled=false;by('AdviceNext').hidden=true;by('AdviceNext').disabled=false;
    by('AdviceKind').disabled=by('AdviceOrder').disabled=false;by('AdviceResults').replaceChildren();
    by('AdviceBatch').hidden=true;by('AiSettings').classList?.toggle('is-accent',true);
    text(by('AdviceStatus'),'未运行模型。可先在「模型设置」选择文件分析模型。');
  }
  async function runAdvice(offset){
    if(!connection||by('RunAdvice').disabled)return;
    const old=connection, stamp=++adviceRun;
    by('RunAdvice').disabled=by('AdviceNext').disabled=by('AdviceKind').disabled=by('AdviceOrder').disabled=true;
    text(by('AdviceStatus'),'正在准备文件信息并请求模型…');
    const r=await call('intelligence-advice',{kind:by('AdviceKind').value,order:by('AdviceOrder').value,offset});
    if(old!==connection||stamp!==adviceRun)return;
    by('RunAdvice').disabled=by('AdviceNext').disabled=by('AdviceKind').disabled=by('AdviceOrder').disabled=false;
    if(!r.ok||r.canceled){
      if(r.code==='advice_model_unavailable')by('AiSettings').classList?.toggle('is-accent',true);
      text(by('AdviceStatus'),r.canceled?'已取消，未发送文件信息。':message(r));
      return;
    }
    adviceNext=r.nextOffset;by('AdviceNext').hidden=adviceNext==null;
    const host=by('AdviceResults');host.replaceChildren();
    if(!r.sent){adviceRows=[];updateAdviceBatchBar();text(by('AdviceStatus'),r.available?`本批没有可分析文件 · 跳过 ${count(r.skipped)} 项`:'这个范围内没有文件。');return;}
    adviceRows=r.rows||[];
    by('AiSettings').classList?.toggle('is-accent',false);
    text(by('AdviceStatus'),`${r.model} · ${r.local?'本机':'外部服务'} · 本批 ${count(r.analyzed)} / ${count(r.sent)} 项获得建议${r.skipped?` · 跳过 ${count(r.skipped)} 项`:''} · 当前范围共 ${count(r.available)} 项`);
    for(const file of adviceRows){
      const result=file.analysis, name={keep:'建议保留',review:'人工复核',unknown:'无法判断'}[result?.decision]||'未分析';
      const tone=result?.decision==='keep'?'keep':'check';
      const row=el('div','','sug'), body=el('div','','body'), meta=el('div','','meta'), act=el('div','','act');
      body.append(el('h4',file.name),el('p',result?.reason||'模型没有为这一项返回有效建议。'));
      meta.append(el('span',`依据：${file.basis}`),el('span',result?.category||'未分类'));body.append(meta);
      act.append(badge(name,tone),button('查看详情',()=>showDetail(file),'detail-btn'));
      row.append(glyph(file.kind,'thumb'),body,act);host.append(row);
    }
    updateAdviceBatchBar();
  }
  function drawBars(){
    if(!summary||view!=='space')return;
    syncLensAttachHint();
    for(const b of by('LensModes').children){const active=b.dataset.lensMode===lensMode;b.classList?.toggle('on',active);b.setAttribute('aria-pressed',String(active));}
    by('LensSearchTools').hidden=by('LensPager').hidden=lensMode!=='chat';
    if(lensMode!=='chat'){lensDetailRow=lensDetailSummary=null;void drawGlobalLens();return;}
    const host=by('Bars'), values=summary.chats||[], known=values.filter(x=>x.id), top=known.slice(0,5).reduce((n,r)=>n+(r.bytes||0),0), bytes=scanBytes();
    host.replaceChildren();
    const ls=by('LensSummary'), split=el('div','','lens-split'), track=el('div','','track'), fill=el('div'), labels=el('div','','lbls');
    fill.style.width='100%';fill.style.background='var(--sp-source-chart)';track.append(fill);labels.append(el('span',`微信本机 ${size(bytes)}`),el('span','占比 100%'));
    split.append(el('span','按来源分布','ls-k'),track,labels);
    ls.replaceChildren(metric('已关联会话',`${count(known.length)} 个`),metric('前 5 个会话占比',`${bytes?Math.round(top*100/bytes):0}% · ${size(top)}`),metric('候选预览估算',summary.groups?size(summary.groups.candidates):'—'),split);
    [...ls.children].slice(0,3).forEach(node=>node.children[0].className='ls-k');
    const terms=normalizeLens(by('LensQuery').value).split(/\s+/u).filter(Boolean), kind=by('LensKind').value;
    const filtered=values.filter(r=>(!kind||kind===lensKindOf(r.id))&&terms.every(term=>normalizeLens(`${r.name||lensKindLabels.unknown} ${r.id||''}`).includes(term)));
    const pages=Math.ceil(filtered.length/lensPageSize);
    lensPage=Math.max(0,Math.min(lensPage,pages-1));
    const start=lensPage*lensPageSize, page=filtered.slice(start,start+lensPageSize);
    by('LensPrev').disabled=lensPage===0;by('LensNext').disabled=lensPage+1>=pages;
    text(by('LensPage'),pages?`第 ${count(lensPage+1)} / ${count(pages)} 页 · ${count(filtered.length)} 项`:'0 项');
    const selectedRow=page.find(r=>r.id===lensChat)||page[0];
    const max=values.reduce((n,r)=>Math.max(n,r.bytes||0),1);
    for(const [i,r] of page.entries()){
      const line=button('',()=>{lensChat=r.id;drawBars();},`lens-row lens-chat-row${r===selectedRow?' sel':''}`), header=el('div','','lr-top'), bar=el('div','','lr-bar'), value=el('i'), meta=el('div','','lr-meta');
      const title=el('span',r.name||r.id||'来源未确认','lr-name');title.title=title.textContent;
      line.setAttribute('aria-pressed',String(r===selectedRow));
      header.append(el('span',String(start+i+1),'rank'),title,el('span',size(r.bytes),'lr-size'));
      value.style.width=`${(r.bytes||0)*100/max}%`;bar.append(value);meta.append(el('span',`${count(r.count)} 个文件`),el('span',r.id?lensKindLabels[lensKindOf(r.id)]:'未关联或被多个会话引用'));line.append(header,bar,meta);host.append(line);
    }
    if(!selectedRow){
      lensSeq++;lensDetailRow=lensDetailSummary=null;stopHover();
      host.append(el('div',values.length?'没有匹配的会话。试试其他关键词或筛选。':'没有已索引的文件。','lens-empty'));
      by('LensDetail').replaceChildren(el('p','没有可查看的会话。','hint'));return;
    }
    if(lensDetailRow!==selectedRow||lensDetailSummary!==summary){
      lensDetailRow=selectedRow;lensDetailSummary=summary;void drawLens(selectedRow);
    }
  }
  async function drawGlobalLens(){
    stopHover();
    const dimension=lensMode, seq=++lensSeq, host=by('Bars'), panel=by('LensDetail');
    const behavior={size:'全局文件大小',type:'文件类型',age:'文件修改时间'}[dimension];
    host.replaceChildren(el('div','正在读取分布…','lens-empty'));panel.replaceChildren();
    const reply=dimension==='type'?{ok:true,rows:(summary.breakdown||[]).map(r=>({idx:r.kind,label:labels[r.kind],count:r.count,bytes:r.bytes,filters:{kind:r.kind}}))}
      :await call('lens-dimension',{dimension});
    if(seq!==lensSeq||dimension!==lensMode||view!=='space')return;
    if(!reply.ok){host.replaceChildren(el('div',message(reply),'lens-empty'));return;}
    const rows=reply.rows||[], total=rows.reduce((n,r)=>n+r.count,0), bytes=rows.reduce((n,r)=>n+r.bytes,0);
    by('LensSummary').replaceChildren(metric('当前维度',behavior),metric('索引内占用',size(bytes)),metric('独立文件',count(total)));
    const max=Math.max(1,...rows.map(r=>r.bytes));host.replaceChildren();
    if(dimension==='size')host.append(button('查看全局最大文件 →',()=>openFiles(), 'detail-btn'));
    const display=async(row)=>{
      stopHover();
      lensBucket=row.idx;const id=++lensSeq;
      for(const node of host.children)if(node.dataset.bucket!==undefined)node.classList?.toggle('sel',node.dataset.bucket===String(row.idx));
      const intro=el('div','','ld-head'), title=el('div'), amount=el('div','','ld-total');
      title.append(el('h4',row.label),el('p',`${behavior} · 全部微信会话`,'ld-sub'));
      amount.append(el('div',size(row.bytes),'big'),el('div',`${count(row.count)} 个文件`,'cap'));intro.append(title,amount);
      const files=el('div','','ld-sec');
      files.append(el('h5','范围内最大的文件'),el('p','正在读取文件…','hint'));
      panel.replaceChildren(intro,button('查看全部文件明细',()=>openFiles(row.filters),'btn btn-ghost'),files);
      const result=await call('list',{filters:row.filters});
      const current=()=>id===lensSeq&&view==='space'&&dimension===lensMode;
      if(!current())return;
      files.replaceChildren(el('h5','范围内最大的文件'));
      drawLensFiles(files,result,8,current);
      if(dimension==='size')panel.append(el('p','按文件标称大小分段，空间条按实际磁盘占用估算。','hint'));
      if(dimension==='age')panel.append(el('p','日期是文件修改时间，不是最后打开时间。','hint'));
    };
    for(const row of rows){
      const btn=button('',()=>void display(row),'lens-row'), header=el('div','','lr-top'), bar=el('div','','lr-bar'), fill=el('i');
      btn.dataset.bucket=String(row.idx);header.append(el('span',row.label,'lr-name'),el('span',size(row.bytes),'lr-size'));
      fill.style.width=`${row.bytes*100/max}%`;bar.append(fill);
      btn.append(header,bar,el('div',`${count(row.count)} 个文件`,'lr-meta'));host.append(btn);
    }
    if(rows.length)void display(rows.find(r=>r.idx===lensBucket)||rows[0]);
    else host.append(el('div','没有可统计的文件。','lens-empty'));
  }
  function drawLensFiles(host,result,limit,current){
    if(!result.ok){host.append(el('p',message(result),'hint'));return;}
    const files=(result.rows||[]).slice(0,limit), previews=[], targets=new Map();
    if(!files.length)host.append(el('p','这个范围内没有文件。','hint'));
    for(const file of files){
      const line=el('div','','ld-file storage-lens-file');
      const {info,hit,img}=fileIdentity(file,()=>showDetail(file),true);
      if(thumbCapable(file)){previews.push(file);targets.set(file.id,img);}
      line.append(hit,info,el('span',size(file.size),'lf-size'));host.append(line);
    }
    void loadThumbnails(previews,targets,current);
  }
  async function drawLens(r){
    stopHover();
    lensChat=r.id;const seq=++lensSeq, panel=by('LensDetail'), chat=r.id||null;
    const header=el('div','','ld-head'), details=el('div'), value=el('div','','ld-total');
    details.append(el('h4',r.name||r.id||'来源未确认'),el('div',`微信 · ${r.id?lensKindLabels[lensKindOf(r.id)]:'未关联或被多个会话引用，不重复计入各会话'}`,'ld-sub'));value.append(el('div',size(r.bytes),'big'),el('div','已盘点文件','cap'));header.append(details,value);
    panel.replaceChildren(header,el('p','正在读取构成…','hint'));
    const [result,list]=await Promise.all([call('lens',{chat}),call('list',{filters:{chat,verifiedChat:true}})]);
    if(seq!==lensSeq||view!=='space')return;
    if(!result.ok){panel.append(el('p',message(result),'hint'));return;}
    panel.replaceChildren(header);
    const kpis=el('div','','ld-kpis');for(const [key,v] of [['缓存文件',`${count(r.count)} 个`],['最后打开','不可读取'],['从未打开','不可读取']]){
      const k=el('div','','ld-kpi');k.append(el('div',key,'k'),el('div',v,'v'));kpis.append(k);
    }panel.append(kpis);
    const section=(name)=>{const x=el('div','','ld-sec');x.append(el('h5',name));panel.append(x);return x;};
    const comp=section('文件构成');
    for(const item of result.rows){const line=button('',()=>openFiles({kind:item.kind,chat,verifiedChat:true}),'comp-row drill'), label=el('span','','cl'), dot=el('i'), track=el('span','','cb'), fill=el('i');
      const c=chroma[item.kind]?.[0]||'#5b7a68';dot.style.background=fill.style.background=c;fill.style.width=`${item.bytes*100/Math.max(1,r.bytes)}%`;label.append(dot,el('span',labels[item.kind]));track.append(fill);line.append(label,track,el('span',size(item.bytes),'cv'));comp.append(line);}
    const ages=section('新旧分布（按修改日期）'), strip=el('div','','age-track'), key=el('div','','age-legend');
    for(const [k,label,color] of [['recent','近 30 天','var(--sp-age-recent)'],['middle','30–90 天','var(--sp-age-middle)'],['old','90 天以上','var(--sp-age-old)']]){
      const bytes=result.rows.reduce((n,x)=>n+(x[k]||0),0), fill=el('div'), labelEl=el('span'), dot=el('i');fill.style.flexGrow=String(bytes);dot.style.background=fill.style.background=color;strip.append(fill);labelEl.append(dot,el('span',`${label} ${size(bytes)}`));key.append(labelEl);}
    ages.append(strip,key);
    const verdict=section('清理状态汇总'), bucket=el('div','','ld-verdict');
    for(const [v,name,tone] of [['candidate','可复核','candidate'],['check','需确认','check'],['keep','手动保留','keep'],['blocked','仅盘点 / 不可移动','keep']]){
      const x=el('div','','sp-'+tone);x.append(el('b','—'),button(name,()=>openFiles({chat,verdict:v,verifiedChat:true}),'quiet'));bucket.append(x);
      void call('list',{filters:{chat,verdict:v,verifiedChat:true}},true).then(stat=>{if(seq===lensSeq&&stat.ok)x.children[0].textContent=size(stat.bytes);});
    }verdict.append(bucket);
    const biggest=section('占用最大的文件');
    drawLensFiles(biggest,list,3,()=>seq===lensSeq&&view==='space'&&lensMode==='chat');
    const actions=el('div','','ld-actions');actions.append(button(r.id?'查看此会话全部文件':'查看未确认来源的文件',()=>drill('chats',r),'btn btn-ghost'));panel.append(actions);
  }
  function syncSegments(){
    for(const [key,value] of [['Order',by('Sort').value||''],['Origin',extra.origin||'all']])
      for(const b of by(key).children){if(b.dataset.v===undefined)continue;b.classList?.toggle('on',b.dataset.v===value);b.setAttribute('aria-pressed',String(b.dataset.v===value));}
  }
  let indexedRefs=[], imagesById=new Map(), largeThumbs=new Map(), thumbnailPending=new Map();
  let hoverTimer=null, hoverAnchor=null, hoverVersion=0, listPreviewObserver=null, listPreviewVersion=0;
  function stopHover(){
    if(hoverTimer!==null)clearTimeout(hoverTimer);
    hoverTimer=null;hoverAnchor=null;hoverVersion++;
    by('Hover').hidden=true;by('HoverArt').replaceChildren();
  }
  function stopListPreviews(){listPreviewObserver?.disconnect();listPreviewObserver=null;listPreviewVersion++;stopHover();}
  function applyThumb(node,entry){
    if(!entry?.url)return;
    node.onerror=()=>{node.hidden=true;};
    node.src=entry.url;node.hidden=false;
  }
  async function getThumbnails(ids,mode='list'){
    const cache=mode==='detail'?largeThumbs:imagesById, cap=mode==='detail'?12:150, now=Date.now();
    const key=(id)=>`${connection}:${mode}:${id}`;
    const prior=ids.map(id=>thumbnailPending.get(key(id))).filter(Boolean);
    const missing=ids.filter(id=>!thumbnailPending.has(key(id))&&(!cache.has(id)||cache.get(id).until<=now));
    if(missing.length){
      const conn=connection;
      const work=(async()=>{
        const r=await call('thumbnails',{ids:missing,mode});
        if(!r.ok||conn!==connection)return;
        const values=new Map((r.results||[]).filter(x=>/^data:image\/png;base64,/.test(x.url)).map(x=>[x.id,x]));
        for(const id of missing){
          const entry=values.get(id);cache.delete(id);cache.set(id,{...entry,until:Date.now()+(entry?600000:15000)});
          while(cache.size>cap)cache.delete(cache.keys().next().value);
        }
      })().finally(()=>{for(const id of missing){const k=`${conn}:${mode}:${id}`;if(thumbnailPending.get(k)===work)thumbnailPending.delete(k);}});
      for(const id of missing)thumbnailPending.set(key(id),work);
      prior.push(work);
    }
    await Promise.all(prior);
    return ids.map(id=>cache.get(id));
  }
  function attachHover(anchor,r){
    const start=()=>{
      stopHover();hoverAnchor=anchor;const seq=hoverVersion, openedView=view;
      hoverTimer=setTimeout(async()=>{
        hoverTimer=null;if(seq!==hoverVersion||detail.open||currentPage!=='storage'||view!==openedView)return;
        const area=anchor.getBoundingClientRect?.();if(!area)return;
        const pop=by('Hover'), art=by('HoverArt'), {box,img}=toneThumb(r,'storage-hero-thumb');
        const [label,tone]=presentation(r);
        text(by('HoverName'),r.name);by('HoverTags').replaceChildren(tag(label,tone),tag(sourceName(r),r.chat?'source':'neutral'));
        text(by('HoverHint'),thumbCapable(r)?'正在读取本机预览…':`${size(r.size)} · 点击查看文件详情。`);art.replaceChildren(box);pop.hidden=false;
        const place=()=>{
          if(seq!==hoverVersion)return;
          const width=pop.offsetWidth||320,height=pop.offsetHeight||245,w=window.innerWidth||800,h=window.innerHeight||600;
          const beside=area.right+10+width<=w-12;
          pop.style.left=`${Math.max(12,Math.min(w-width-12,beside?area.right+10:area.left))}px`;
          pop.style.top=`${Math.max(12,Math.min(h-height-12,beside?area.top:area.bottom+8))}px`;
        };
        const small=imagesById.get(r.id);if(small?.url)applyThumb(img,small);
        place();
        if(!thumbCapable(r))return;
        const [large]=await getThumbnails([r.id],'detail');
        if(seq!==hoverVersion||detail.open||view!==openedView)return;
        if(large?.url)applyThumb(img,large);
        text(by('HoverHint'),(large?.url||small?.url)?`${r.kind==='video'?'视频封面':r.kind==='document'?'文档缩略预览':'本机图片预览'}${(large?.fallback||small?.fallback)?' · 非原图':''}`:'暂无缩略图，点击查看详情。');
        place();
      },260);
    };
    const stop=()=>{if(hoverAnchor===anchor)stopHover();};
    anchor.onmouseenter=start;anchor.onmouseleave=stop;
    anchor.onfocus=()=>{if(anchor.matches?.(':focus-visible'))start();};anchor.onblur=stop;
    anchor.onkeydown=e=>{if(e.key==='Escape'&&hoverAnchor===anchor)stopHover();};
  }
  function observeListPreviews(entries){
    if(!entries.length||typeof IntersectionObserver!=='function')return;
    const seq=listPreviewVersion, targets=new Map(entries.map(x=>[x.row,x])), queue=[];
    let busy=false;
    const current=()=>seq===listPreviewVersion&&view==='all'&&!running();
    const pump=async()=>{
      if(busy)return;busy=true;
      try{
        while(queue.length&&current()){
          const batch=queue.splice(0,6), results=await getThumbnails(batch.map(x=>x.r.id));
          if(current())for(const [i,entry] of results.entries())applyThumb(batch[i].img,entry);
        }
      }finally{busy=false;}
    };
    const observer=new IntersectionObserver(items=>{
      for(const e of items)if(e.isIntersecting&&targets.has(e.target)){
        queue.push(targets.get(e.target));targets.delete(e.target);observer.unobserve(e.target);
      }
      void pump();
    },{root:document.querySelector?.('#page-storage .app-main')||null,rootMargin:'110px 0px'});
    listPreviewObserver=observer;for(const e of entries)observer.observe(e.row);
  }
  async function loadThumbnails(rows,targets,current){
    for(let i=0;i<rows.length;i+=12){
      if(!current())return;
      const ids=rows.slice(i,i+12).map(r=>r.id), entries=await getThumbnails(ids);
      if(!current())return;
      for(const [i,entry] of entries.entries()){const node=targets.get(ids[i]);if(node)applyThumb(node,entry);}
    }
  }
  async function drawReferences(){
    const current=connection, r=await call('list',{filters:{kind:'image',sort:'newest'}});
    if(current!==connection||view!=='similar'||!r.ok)return;
    indexedRefs=r.rows.slice(0,4);const cards=by('RefCards');cards.replaceChildren();const targets=new Map();
    for(const file of indexedRefs){const b=button('',()=>void setReference(file.id),`face-ref${file.id===referenceId?' sel':''}`), {box,img}=toneThumb(file,'base-thumb storage-file-thumb'), info=el('span');
      targets.set(file.id,img);info.append(el('span',file.name,'fn'),el('span',sourceName(file),'fd'));b.append(box,info);attachHover(b,file);cards.append(b);}
    void loadThumbnails(indexedRefs,targets,()=>current===connection&&view==='similar');
  }
  async function setReference(id){
    if(similarBusy)return;
    const seq=++refEpoch, r=await call('reference',id?{id}:{});if(seq!==refEpoch)return;
    if(!r.ok){if(view==='similar')text(by('SimilarNote'),message(r));else status(message(r));return;}
    if(r.canceled)return;
    reference=r.name;referenceId=r.id||null;similarEngine=null;similarRows=[];similarOffset=similarTotal=0;similarBusy=false;
    const img=by('RefThumb');
    img.hidden=!r.url;if(r.url)img.src=r.url;else img.removeAttribute('src');
    if(detail.open)detail.close();switchView('similar');drawSimilar();void runSimilar(0);
  }
  const similarCandidates=()=>mode==='exclude'?similarRows.filter(r=>r.status==='different'&&selectable(r)):[];
  const matchesDirection=(r)=>mode==='only'?r.status==='similar':r.status!=='similar';
  function drawSimilar(){
    const seq=++thumbEpoch, wall=by('FaceWall');wall.replaceChildren();const targets=new Map();
    for(const [name,direction] of [['Exclude','exclude'],['Only','only']]){
      by(name).classList?.toggle('on',mode===direction);by(name).setAttribute('aria-pressed',String(mode===direction));
    }
    by('PickReference').disabled=by('ChooseIndexed').disabled=similarBusy;
    wall.inert=similarBusy;wall.setAttribute('aria-busy',String(similarBusy));
    by('RunSimilar').disabled=!reference||similarBusy;by('SimilarPrev').disabled=!reference||!similarOffset||similarBusy;by('SimilarNext').disabled=!reference||similarOffset+100>=similarTotal||similarBusy;
    by('SimilarResults').disabled=similarBusy||!similarRows.some(r=>r.status===(mode==='exclude'?'different':'similar'));
    by('FaceBulk').hidden=mode==='only';by('FaceBulk').disabled=similarBusy||!similarCandidates().some(r=>!picked(r));
    text(by('SimilarActionHint'),windows?'Windows 此处仅比较和查看图片。':mode==='only'?'仅筛选相似结果，不改变清理篮和保留状态。':'无法判断的图片仅供查看，不加入清理篮。');
    text(by('SimilarPage'),`第 ${1+similarOffset/100} 批`);
    const tally=(status)=>similarRows.filter(r=>r.status===status).length;
    text(by('SimilarNote'),similarBusy?'正在本机比对…':reference?`基准：${reference} · ${similarEngine==='hash'?'近似副本模式 · ':''}相似 ${tally('similar')} · 未匹配 ${tally('different')} · 无法判断 ${tally('unknown')}`:'先选择一张基准图。');
    const visible=similarRows.filter(matchesDirection);
    if(!visible.length&&similarEngine&&!similarBusy)wall.append(el('p','这一批没有符合当前方向的图片。','similar-empty'));
    for(const r of visible){
      const chosen=picked(r), keep=r.status==='similar'&&mode==='only', blocked=r.status!=='different'||!selectable(r);
      const lbl=keep?'与基准相似':r.status==='similar'?'可能相似':r.status==='different'?'未发现相似':'无法判断';
      const tile=button('',()=>{if(blocked)showDetail(r);else void changeSelection([r],!chosen);},`ftile${chosen?' picked':''}${keep?' kept':''}${r.status==='similar'&&!keep?' dim':''}${!selectable(r)?' locked':''}`);
      const {box,img}=toneThumb(r,'storage-file-thumb storage-tile-thumb');targets.set(r.id,img);const cap=el('span','','cap');cap.append(el('span',r.name),el('span',sourceName(r),'who'));
      tile.setAttribute('aria-label',`${lbl}：${r.name}`);tile.append(box,cap,el('span',lbl,'fbadge'));attachHover(tile,r);wall.append(tile);
    }
    if(visible.length&&!similarBusy)void loadThumbnails(visible,targets,()=>seq===thumbEpoch&&view==='similar');
  }
  async function runSimilar(at){
    if(!reference||similarBusy)return;
    similarBusy=true;drawSimilar();
    const run=++compareRun, r=await call('similar',{filters:{offset:at}});
    if(run!==compareRun)return;
    similarBusy=false;
    if(!r.ok){drawSimilar();text(by('SimilarNote'),message(r));return;}
    similarRows=r.results;similarEngine=r.engine;similarOffset=at;similarTotal=r.total;
    updateFooter();drawSimilar();
  }
  function changeDirection(next){
    if(mode===next)return;
    stopHover();mode=next;
    drawSimilar();
    // Both directions use the same batch. Show the result change, not another comparison.
    directionAnimation?.cancel();
    if(!similarBusy&&similarEngine&&!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
      directionAnimation=by('FaceWall').animate?.(
        [{opacity:.45,transform:'translateY(4px)'},{opacity:1,transform:'translateY(0)'}],
        {duration:240,easing:'ease-out'});
  }
  function drawDetail(){
    const r=item;if(!r)return;
    text(by('DetailName'),r.name);text(by('DetailMeta'),`${size(r.size)} · ${r.time?`修改于 ${date(r.time,true)}`:'修改日期未知'}`);
    by('DetailTags').replaceChildren(...fileTags(r));
    text(by('DetailNote'),[r.folder,r.nameOfChat?`${r.message?'已核验消息':r.sourceKind==='database'?'微信数据库引用':'旧版会话关联，重新扫描后核验'}：${r.nameOfChat}`:sourceName(r),r.kept?'已手动保留':r.links>1?'共享硬链接：多个本机文件名指向同一份磁盘数据，移除这一条通常不释放空间。ChatsHub 不移动这类文件。':windows||r.inventory?'此文件仅供盘点':r.preview?'预览文件，执行前会再校验':'原始附件，可在清理篮选择是否备份',r.sensitive?'疑似敏感资料，是否保留由你决定':''].filter(Boolean).join(' · '));
    by('Inspect').hidden=by('UseReference').hidden=r.kind!=='image';
    by('ToggleKeep').textContent=r.kept?'解除保留':'标记保留';by('ToggleItem').textContent=picked(r)?'从清单移除':'加入清单';by('ToggleItem').disabled=!selectable(r)&&!picked(r);
    by('PreviewButton').hidden=true;
    by('PreviewButton').textContent=r.kind==='document'?'打开原文件':'重试预览';
    if(r.kind==='document')by('PreviewButton').hidden=!r.openable;
    by('SystemVideo').hidden=r.kind!=='video';
    by('Match').textContent=evidence?'查看原消息':'查找引用消息';
  }
  async function lookup(){
    const seq=detailSeq,r=await call('chat-options',{q:by('LookupQuery').value});if(seq!==detailSeq||!item)return;
    const menu=by('LookupChat');menu.replaceChildren(new Option('选择会话',''),...(r.chats||[]).map(c=>new Option(c.name||c.id,c.id)));
  }
  function showDetail(r){
    stopHover();item=r;evidence=null;detailSeq++;by('OcrText').hidden=true;text(by('OcrText'),'');
    by('Lookup').open=false;by('Match').disabled=false;
    by('LookupQuery').value='';by('LookupQuery').hidden=by('LookupChat').hidden=!!r.chat;by('LookupChat').replaceChildren();
    text(by('SourceNote'),r.sourceKind==='shared'?'该文件存放在微信共享目录，目录本身不包含聊天归属。可选择会话核验消息。':r.referenceCount?'已找到本机数据库引用。可继续查找聊天中的对应消息。':'按文件引用核验近期消息及缓存对应月份；没有证据不会猜测来源。');
    by('ImageSettings').hidden=true;by('PreviewButton').disabled=false;
    sendingOffset=0;attachmentDetailSeq++;
    by('SendingHistory').hidden=!r.historyEligible||!summary?.historySupported;
    by('SendingRows').replaceChildren();by('SendingMore').hidden=true;by('SearchSending').disabled=false;
    drawDetail();detail.showModal();void detailPreview();void showReferences(r,detailSeq);
    if(!by('SendingHistory').hidden)void showSendingRecords(r,{verify:true});
  }
  async function showSendingRecords(row,{verify=false,offset=0,quiet=false}={}){
    if(!row?.historyEligible||!summary?.historySupported)return;
    const seq=++attachmentDetailSeq, host=by('SendingRows');
    if(!quiet)text(by('SendingNote'),offset?'正在读取更多发送记录…':'正在查找本机附件索引…');
    const r=await call('attachment-history-file',{id:row.id,offset,verify},true);
    if(seq!==attachmentDetailSeq||item?.id!==row.id||!detail.open)return;
    if(!r.ok){text(by('SendingNote'),message(r));return;}
    const verified=r.rows.some(hit=>hit.verified);
    if(!offset)host.replaceChildren();
    sendingOffset=offset+r.rows.length;
    by('SendingMore').hidden=!r.more;
    for(const hit of r.rows){
      const line=el('li','','storage-sending-row'), info=el('div');
      info.append(el('strong',hit.chatName||hit.chat),el('span',`${hit.sender||'发送人未解析'} · ${date(hit.sent*1000,true)}`,'hint'));
      const label=hit.verified?'副本已验证':hit.sizeMatches===false?'同名 · 文件大小不同':'发送记录 · 副本未验证';
      line.append(info,tag(label,hit.verified?'source':'check'),button('查看原消息',async()=>{
        const current=detailSeq;
        const proof=await call('attachment-history-context',{id:row.id,chat:hit.chat,message:hit.id},true);
        if(current!==detailSeq||!detail.open)return;
        if(!proof.ok){text(by('SendingNote'),'该条发送记录仍可查看，但原消息暂未能在微信本机记录中打开。');return;}
        detail.close();showWechatStorageEvidence?.(connection,proof.chat,proof.messages,proof.messageId);
      },'quiet'));
      host.append(line);
    }
    const complete=r.history?.state==='complete';
    text(by('SendingNote'),sendingOffset
      ?`${complete?'':'历史索引尚未完成，以下为已读取的记录。'}${verified?'已核对本机副本。':'命中的是消息里的附件名，不能单凭名称确认本机副本。'}`
      :complete?'已索引的本机历史里未找到同名附件。':'尚未覆盖全部本机历史；可继续索引，不用重新扫描磁盘。');
    if(verify&&verified&&!row.verifiedSent)void refresh(true,true);
  }
  async function showReferences(row,seq){
    const host=by('ReferenceRows');by('References').hidden=!row.referenceCount;
    host.replaceChildren();
    if(!row.referenceCount)return;
    host.append(el('p','正在读取已关联的会话…','hint'));
    const r=await call('references',{id:row.id},true);
    if(seq!==detailSeq)return;
    if(!r.ok||!r.rows?.length){host.replaceChildren(el('p','暂时无法读取已关联的会话。','hint'));return;}
    const methods={'message-content-hash':'附件内容校验','message-resource-id':'消息资源标识','wechat-resource-db':'微信资源索引'};
    const list=el('ul');
    for(const entry of r.rows){
      const line=el('li');
      line.append(el('strong',entry.name||entry.chat),el('span',`${methods[entry.method]||'数据库引用'}${entry.timestamp?` · ${date(entry.timestamp*1000)}`:''}`,'hint'));
      list.append(line);
    }
    host.replaceChildren(list);
    if(row.referenceCount>r.rows.length)host.append(el('p',`显示 ${count(r.rows.length)} / ${count(row.referenceCount)} 个会话。`,'hint'));
  }
  async function detailPreview(){
    if(!item)return;
    const seq=detailSeq, row=item, stage=by('Preview'), {box,img}=toneThumb(row,'storage-hero-thumb');
    const showMessage=(value)=>{text(by('PreviewStatus'),value);by('PreviewStatus').hidden=!value;};
    stage.replaceChildren(box);stage.hidden=false;
    showMessage(thumbCapable(row)?'正在读取本机预览…':'此格式仅显示文件信息，可在文件夹中查看。');
    const cached=imagesById.get(row.id);if(cached?.url)applyThumb(img,cached);
    if(row.kind==='document'&&row.openable){
      const [cover]=await getThumbnails([row.id],'detail');if(seq!==detailSeq)return;
      if(cover?.url)applyThumb(img,cover);
      showMessage(cover?.url?'文档缩略预览 · 完整内容请打开原文件。':'本机未生成文档缩略图，可以直接打开原文件。');return;
    }
    if(!['image','video'].includes(row.kind))return;
    const r=await call('preview',{id:row.id});if(seq!==detailSeq)return;
    if(!r.ok){
      showMessage(message(r));by('PreviewButton').hidden=false;
      by('ImageSettings').hidden=!['image_key_required','image_key_invalid'].includes(r.code);return;
    }
    if(r.kind==='video'){
      const video=el('video');video.controls=true;video.preload='metadata';video.hidden=true;
      if(cached?.url)video.poster=cached.url;
      video.onloadedmetadata=()=>{if(seq!==detailSeq)return;box.hidden=true;video.hidden=false;showMessage('');};
      video.onerror=()=>{if(seq!==detailSeq)return;video.hidden=true;box.hidden=false;by('PreviewButton').hidden=false;
        showMessage('内置播放器无法解码此视频，可以用系统播放器打开。');};
      stage.append(video);video.src=r.url;
      void getThumbnails([row.id],'detail').then(([poster])=>{if(seq!==detailSeq||!poster?.url)return;applyThumb(img,poster);video.poster=poster.url;});
    }else{
      const full=el('img');full.alt=row.name;full.hidden=true;
      full.onload=()=>{if(seq!==detailSeq)return;box.hidden=true;full.hidden=false;
        showMessage(r.fallback?`正在显示${r.fallback==='preview'?'缩略图':'普通画质缓存'}，不是原图。`:'');};
      full.onerror=()=>{if(seq!==detailSeq)return;by('PreviewButton').hidden=false;showMessage('图片无法显示。可重试预览或在文件夹中定位。');};
      if(r.fallback)by('ImageSettings').hidden=!['image_key_required','image_key_invalid'].includes(r.originalCode);
      stage.append(full);full.src=r.url;
    }
  }
  function renderPlan(p){
    text(by('Trash'),'移入废纸篓');
    plan=p;
    const ready=p.items.filter(r=>['preview','backed','no_backup'].includes(r.state)), needs=p.items.filter(r=>needsChoice(r.state));
    const stats=p.summary||{total:p.items.length,ready:ready.length,needs:needs.length,blocked:p.items.length-ready.length-needs.length,readyBytes:ready.reduce((n,r)=>n+(r.allocated||0),0),noBackup:ready.filter(r=>r.state==='no_backup').length};
    text(by('ReviewSummary'),`${count(stats.total)} 项 · ${count(stats.ready)} 项可处理${stats.noBackup?`（${count(stats.noBackup)} 项不备份）`:''} · ${count(stats.needs)} 项待选择备份方式${stats.blocked?` · ${count(stats.blocked)} 项跳过`:''}`);
    by('BackupChoices').hidden=!stats.needs&&!stats.noBackup;
    by('SkipBackupAll').hidden=!stats.needs;by('UndoSkipBackupAll').hidden=!stats.noBackup;
    const body=by('ReviewBody');body.replaceChildren();
    for(const r of p.items){
      const row=el('div','','storage-review-line');
      const info=el('div','','storage-review-file'), controls=el('div','','storage-actions storage-review-actions');
      info.append(el('strong',r.name),el('span',size(r.size),'hint'));
      const label=r.state==='no_backup'?'已标记不备份':r.state==='needs_backup'?'待选择备份方式':p.quick&&r.state==='preview'?'预览候选 · 移动前检查':reason[r.reason]||reason[r.state]||r.state;
      info.append(el('span',label,`storage-review-state${r.state==='no_backup'?' is-no-backup':''}`));
      if(needsChoice(r.state)||r.state==='no_backup')controls.append(button(r.state==='no_backup'?'恢复备份':'不备份',()=>setBackupChoice(r.state!=='no_backup',r.id),'quiet'));
      controls.append(button('移除',()=>void changeSelection([r],false),'quiet'));row.append(info,controls);
      body.append(row);
    }
    if(stats.total>p.items.length)body.append(el('p',`显示前 ${p.items.length} 项；操作覆盖全部 ${count(stats.total)} 个所选文件。可在文件列表逐项取消。`,'hint'));
    by('ReviewStep1').classList?.toggle('is-active',stats.needs>0);
    by('ReviewStep1').classList?.toggle('is-done',stats.needs===0&&stats.total>0);
    by('ReviewStep2').classList?.toggle('is-active',stats.ready>0);
    text(by('ReviewNote'),stats.ready?`本次可处理 ${count(stats.ready)} 项 · ${size(stats.readyBytes)}${stats.needs?'。尚未选择备份方式的文件不会处理。':''}`:stats.needs?'第 1 步尚未完成：请点击「选择备份位置」备份后清理，或点击「剩余项全部不备份」解锁「移入废纸篓」。':'没有符合处理条件的文件。');
    if(p.backupStopped||p.sameDisk)by('ReviewNote').textContent+=p.backupStopped?' 已停止备份，已完成的备份仍可使用。':' 备份在同一磁盘，可能抵消节省的空间。';
    by('Backup').hidden=!stats.needs;by('Trash').hidden=!stats.ready;by('RetryReview').hidden=true;
  }
  const needsChoice=state=>['needs_backup','backup_failed'].includes(state);
  async function setBackupChoice(skip,id){
    if(!plan||busy)return;
    const current=plan, conn=connection;
    reviewBusy(true);
    try{
      const r=await call('backup-choice',{token:current.token,skip,...(id!==undefined&&{id})},true);
      if(plan!==current)return;
      if(r.ok)renderPlan(r);
      else if(r.code==='review_expired'){plan=null;drawBasket();}
      else text(by('ReviewNote'),message(r));
    }finally{if(conn===connection){reviewBusy(false);queueReview();}}
  }
  function reviewBusy(on){busy=on;for(const key of ['Backup','Trash','Scan','ScanPrimary','SkipBackupAll','UndoSkipBackupAll'])by(key).disabled=on;
    by('ReviewBody').inert=on;updateFooter();}
  by('Connect').onclick=()=>openSourceSettings('wechat');
  by('Scan').onclick=by('ScanPrimary').onclick=async()=>{
    if(running()||busy||reviewPending)return;
    const previous=connection;
    showingPrevious=canceling=false;if(summary?.scan)switchView('overview');showProgress({phase:'prepare'});
    const r=await call('start');
    if(previous!==connection)return;
    if(!r.ok&&running()){showProgress({phase:'error',step:'prepare',code:r.code});status('准备扫描失败。');}
  };
  by('Cancel').onclick=async()=>{
    if(!running()||canceling||progress.phase==='publish')return;
    canceling=true;paintScanner();status('正在取消扫描…');
    const r=await call('cancel');if(!r.ok&&running()){canceling=false;paintScanner();status(message(r));}
  };
  by('ScanLast').onclick=()=>{showingPrevious=true;paintScanner();void load();};
  by('Filters').onsubmit=(e)=>{e.preventDefault();offset=0;void load();};
  by('Filters').onchange=(e)=>{if(e.target===by('Size'))delete extra.min;if(e.target===by('MaxSize'))delete extra.max;
    if(e.target===by('Age')||e.target===by('ChangedUntil'))delete extra.before;if(e.target===by('ChangedFrom'))delete extra.after;offset=0;void load();};
  by('Keyword').oninput=()=>{clearTimeout(debounce);invalidateList();debounce=setTimeout(()=>{debounce=null;offset=0;void load();},200);};
  by('Reset').onclick=()=>{by('Filters').reset();for(const key of detailFilterFields)by(key).value='';
    extra={};folder='';resetFacets();syncSegments();applyFacets();};
  document.querySelectorAll('[data-storage-view]').forEach(b=>{b.onclick=()=>{folder='';switchView(b.dataset.storageView);};});
  document.querySelectorAll('[data-lens-source]').forEach(b=>{b.onclick=()=>{document.querySelectorAll('[data-lens-source]').forEach(x=>x.classList?.toggle('on',x===b));};});
  by('AllFiles').onclick=()=>openFiles();
  by('Documents').onclick=()=>openFiles({folder:'文档附件'});
  for(const b of by('LensModes').children)if(b.dataset.lensMode)b.onclick=()=>{lensMode=b.dataset.lensMode;lensBucket=null;drawBars();};
  let lensDebounce;
  by('LensQuery').oninput=()=>{
    if(typeof clearTimeout==='function')clearTimeout(lensDebounce);
    if(typeof setTimeout==='function'&&lensRows.length>200){lensDebounce=setTimeout(()=>{lensPage=0;drawBars();},120);return;}
    lensPage=0;drawBars();
  };
  by('LensKind').onchange=()=>{if(typeof clearTimeout==='function')clearTimeout(lensDebounce);lensPage=0;drawBars();};
  by('LensPrev').onclick=()=>{lensPage--;drawBars();};
  by('LensNext').onclick=()=>{lensPage++;drawBars();};
  by('BackView').onclick=()=>switchView(parentView);
  by('AiSettings').onclick=()=>{switchPage('settings');document.querySelector('[data-setting="models"]').click();};
  by('RunAdvice').onclick=()=>void runAdvice(0);
  by('AdviceNext').onclick=()=>{if(adviceNext!=null)void runAdvice(adviceNext);};
  by('AdviceKeepAll').onclick=async()=>{
    const ids=adviceRows.filter(f=>f.analysis?.decision==='keep'&&!f.kept).map(f=>f.id);
    if(!ids.length||busy||reviewPending)return;
    const conn=connection;reviewBusy(true);
    const r=await call('keep-scope',{filters:{ids},selected:[]},true);
    if(conn!==connection)return;
    reviewBusy(false);
    if(!r.ok){status(message(r));return;}
    for(const f of adviceRows)if(ids.includes(f.id))f.kept=true;
    updateAdviceBatchBar();
    status(`已将 AI 建议的 ${count(r.kept)} 项设为安全保留`);
    await refresh(true);
  };
  by('AdviceQueueReview').onclick=async()=>{
    const items=adviceRows.filter(f=>f.analysis?.decision==='review'&&selectable(f)&&!picked(f));
    if(!items.length||windows)return;
    await changeSelection(items,true);
    updateAdviceBatchBar();
    status(`已将 ${count(items.length)} 项待复核文件加入清理篮`);
  };
  by('LensAttachBtn').onclick=()=>by('AttachmentIndexAction').onclick();
  by('ExportList').onclick=async()=>{
    if(!rows.length)return;
    const lines=['文件名\t类型\t大小\t修改时间\t归属会话\t状态',
      ...rows.map(r=>[r.name,labels[r.kind]||r.kind,size(r.size),date(r.time),sourceName(r),r.kept?'已保留':r.preview?'候选':'待确认'].join('\t'))];
    const report=`# ChatsHub 空间文件清单（本页 ${rows.length} / 共 ${total} 项）\n${lines.join('\n')}`;
    try{await bridge.copyText?.(report);status(`已复制本页 ${count(rows.length)} 项文件清单（可粘贴至表格或排查）。`);}
    catch{status('未能复制文件清单，请重试。');}
  };
  by('AdviceKind').onchange=by('AdviceOrder').onchange=resetAdvice;
  by('RunRule').onclick=async()=>{
    const b=by('RunRule');b.disabled=true;text(by('RuleNote'),'正在生成可编辑的筛选条件…');
    const previous=connection, r=await call('intelligence-rules',{prompt:by('RulePrompt').value});b.disabled=false;
    if(previous!==connection)return;
    text(by('RuleNote'),r.canceled?'已取消。':r.ok?'筛选条件已生成，请检查明细上方的条件。':message(r));
    if(r.ok&&!r.canceled)openFiles(r.filters);
  };
  by('RunInspect').onclick=async()=>{
    const b=by('RunInspect');b.disabled=true;text(by('InspectNote'),'正在本机分析，最多识别 12 张尚未检查的图片…');
    const old=connection,r=await call('inspect-batch',{});b.disabled=false;if(old!==connection)return;
    text(by('InspectNote'),r.ok?`已核验 ${r.checked} 张 · ${r.sensitiveIds.length} 张有敏感提示 · 跳过 ${r.skipped} 张。未修改清理篮或保留状态。`:message(r));
  };
  const showRefMode=(upload)=>{by('ExistingBase').hidden=upload;by('UploadBase').hidden=!upload;by('RefExisting').classList?.toggle('on',!upload);by('RefUpload').classList?.toggle('on',upload);};
  by('RefExisting').onclick=()=>showRefMode(false);by('RefUpload').onclick=()=>showRefMode(true);
  by('PickReference').onclick=()=>void setReference();
  by('ChooseIndexed').onclick=()=>openFiles({kind:'image'},true);
  by('RunSimilar').onclick=()=>void runSimilar(similarOffset);
  by('SimilarPrev').onclick=()=>void runSimilar(Math.max(0,similarOffset-100));
  by('SimilarNext').onclick=()=>void runSimilar(similarOffset+100);
  by('Exclude').onclick=()=>changeDirection('exclude');
  by('Only').onclick=()=>changeDirection('only');
  by('FaceBulk').onclick=()=>void changeSelection(similarCandidates(),true);
  by('SimilarResults').onclick=()=>openFiles({kind:'image',ids:similarRows.filter(r=>r.status===(mode==='exclude'?'different':'similar')).map(r=>r.id)});
  by('DetailSimilarity').onclick=()=>switchView('similar');
  for(const [key,host,label] of [['kind',by('KindFacet'),by('KindFacetLabel')],['chat',by('ChatFacet'),by('ChatFacetLabel')],['verdict',by('VerdictFacet'),by('VerdictFacetLabel')],
    ['source',by('SourceFacet'),by('SourceFacetLabel')],['state',by('StateFacet'),by('StateFacetLabel')]]){
    const toolbar=el('div','','facet-toolbar'), toggle=el('label'), reverse=el('input'), choices=el('div','','facet-choices');
    const values=new Set(), clear=button('清除此组',()=>{values.clear();reverse.checked=false;facet.exclude=false;applyFacets();},'quiet');
    const facet={label,values,exclude:false,choices,reverse,clear,inputs:new Map()};
    facets.set(key,facet);reverse.type='checkbox';
    reverse.onchange=()=>{facet.exclude=reverse.checked;applyFacets();};
    toggle.append(reverse,el('span','排除所选（反选）'));toolbar.append(toggle,clear);
    host.append(toolbar);
    if(key==='chat'){
      const search=el('input'); search.type='search';search.placeholder='查找会话';search.setAttribute('aria-label','查找可筛选的会话');
      search.oninput=()=>{const q=search.value.trim().toLocaleLowerCase();for(const [,input] of facet.inputs){
        const row=input.parentElement;row.hidden=!row.textContent.toLocaleLowerCase().includes(q);
      }};
      facet.search=search;host.append(search);
    }
    host.append(choices);
  }
  syncFacets();
  for(const [group,apply] of [['Order',(v)=>{by('Sort').value=v;}],['Origin',(v)=>{extra.origin=v;}]])
    for(const b of by(group).children)if(b.dataset.v!==undefined)b.onclick=()=>{apply(b.dataset.v);syncSegments();offset=0;void load();};
  by('Prev').onclick=()=>{offset=Math.max(0,offset-100);void load();};by('Next').onclick=()=>{offset+=100;void load();};
  by('Clear').onclick=async()=>{
    if(busy||reviewPending)return;
    if(bulk){
      reviewBusy(true);const r=await call('bulk-clear',{token:bulk.token});reviewBusy(false);
      if(!r.ok&&r.code!=='selection_changed'){status(message(r));return;}
    }
    plan=null;bulk=null;basketResult=false;selected.clear();repaintSelection();
  };
  by('BasketBar').onclick=()=>{if(!busy)setBasket(review.hidden);};
  by('CloseDetail').onclick=()=>detail.close();detail.onclose=()=>{detailSeq++;item=null;by('Preview').replaceChildren();by('OcrText').hidden=true;text(by('OcrText'),'');};
  by('Finder').onclick=async()=>{if(!item)return;const seq=detailSeq,r=await call('reveal',{id:item.id});if(seq===detailSeq&&!r.ok)text(by('DetailNote'),message(r));};
  by('ImageSettings').onclick=()=>{detail.close();openSourceSettings('wechat',{advanced:true,focusId:'wxMediaSettingsTitle'});};
  by('PreviewButton').onclick=async()=>{
    if(!item||by('PreviewButton').disabled)return;
    const seq=detailSeq;
    if(item.kind!=='document'){by('PreviewButton').hidden=true;by('ImageSettings').hidden=true;await detailPreview();return;}
    by('PreviewButton').disabled=true;const r=await call('open-document',{id:item.id});if(seq!==detailSeq)return;
    by('PreviewButton').disabled=false;
    if(!r.ok)text(by('DetailNote'),message(r));
  };
  by('SystemVideo').onclick=async()=>{if(item?.kind!=='video')return;const seq=detailSeq,r=await call('open-video',{id:item.id});if(seq===detailSeq&&!r.ok)text(by('DetailNote'),message(r));};
  by('ToggleItem').onclick=()=>{if(item)void changeSelection([item],!picked(item));};
  by('Inspect').onclick=async()=>{const row=item,seq=detailSeq;if(!row)return;
    by('Inspect').disabled=true;text(by('DetailNote'),'正在本机识别图片文字…');
    try{
      const r=await call('inspect',{id:row.id});
      if(seq!==detailSeq||item!==row)return;
      if(!r.ok){text(by('DetailNote'),message(r));return;}
      item={...row,sensitive:r.sensitive,inspected:true};drawDetail();
      if(!r.sensitive)text(by('DetailNote'),`${by('DetailNote').textContent} · 未识别到敏感关键词，不代表可以清理。`);
      by('OcrText').hidden=!r.text;text(by('OcrText'),r.text||'');
      if(view==='all')await load();
    }finally{if(seq===detailSeq)by('Inspect').disabled=false;}};
  by('UseReference').onclick=()=>{if(item)void setReference(item.id);};
  by('ToggleKeep').onclick=()=>item&&toggleFileKeep(item);
  by('AttachmentIndexAction').onclick=async()=>{
    if(attachmentIndex?.state==='running'){
      const conn=connection;const r=await call('attachment-history-pause',{},true);
      if(conn===connection&&!r.ok)status(message(r));
    }else void startSendingSearch();
  };
  by('SearchSending').onclick=()=>startSendingSearch();
  by('SendingMore').onclick=()=>item&&showSendingRecords(item,{offset:sendingOffset});
  by('Lookup').ontoggle=()=>{if(by('Lookup').open&&item&&!item.chat&&by('LookupChat').children.length===0)void lookup();};
  by('LookupQuery').oninput=()=>{clearTimeout(searching);searching=setTimeout(lookup,180);};
  const storageScrollHost=document.querySelector?.('#page-storage .app-main')||window;
  storageScrollHost.addEventListener?.('scroll',()=>{if(hoverAnchor)stopHover();},true);
  window.addEventListener?.('resize',()=>{if(hoverAnchor)stopHover();});
  by('Match').onclick=async()=>{
    if(!item)return;
    if(evidence){const r=evidence;detail.close();showWechatStorageEvidence?.(connection,r.chat,r.messages,r.messageId);return;}
    const seq=detailSeq;by('Match').disabled=true;text(by('SourceNote'),'正在核验最近消息…');const r=await call('match',{id:item.id,chat:by('LookupChat').value});by('Match').disabled=false;
    if(seq!==detailSeq)return;if(!r.ok){text(by('SourceNote'),message(r));return;}
    evidence=r;item={...item,chat:r.chat.id,nameOfChat:r.chat.name,message:true,sourceKind:'message'};by('LookupQuery').hidden=by('LookupChat').hidden=true;drawDetail();text(by('SourceNote'),'已核验到一条引用此文件的消息。');await refresh();
  };
  by('RetryReview').onclick=()=>{basketResult=false;plan=null;drawBasket();queueReview();};
  by('SkipBackupAll').onclick=()=>setBackupChoice(true);
  by('UndoSkipBackupAll').onclick=()=>setBackupChoice(false);
  by('Backup').onclick=async()=>{if(!plan||busy)return;const current=plan,conn=connection,tick=reviewTick;by('StopTrash').disabled=false;reviewBusy(true);const r=await call('backup',{token:plan.token});if(connection!==conn||reviewTick!==tick||plan!==current){if(!review.hidden)reviewBusy(false);return;}reviewBusy(false);by('StopTrash').hidden=true;if(review.hidden)return;if(r.ok)renderPlan(r);else text(by('ReviewNote'),message(r));};
  by('Trash').onclick=async()=>{if(!plan||busy)return;
    const run=trashRun={};paintTrash(run);
    by('StopTrash').disabled=false;text(by('Trash'),'等待确认…');reviewBusy(true);
    const r=await call('trash',{token:plan.token},true);
    if(trashRun!==run)return;
    trashRun=null;paintTrash(null);reviewBusy(false);
    text(by('Trash'),'移入废纸篓');by('StopTrash').hidden=true;
    if(!r.ok){
      if(r.code==='review_expired'){plan=null;drawBasket();queueReview();return;}
      text(by('ReviewNote'),message(r));return;
    }
    if(r.canceled)return;
    plan=null;basketResult=true;if(bulk&&r.bulk)bulk=r.bulk;
    by('Backup').hidden=by('BackupChoices').hidden=by('Trash').hidden=true;const moved=r.results.filter(row=>row.status==='trashed');
    const totals=r.totals||{moved:moved.length,bytes:moved.reduce((n,row)=>n+row.bytes,0),failed:r.results.length-moved.length,unprocessed:0};
    text(by('ReviewTitle'),totals.moved?'清理结果':'没有完成文件移动');
    text(by('ReviewSummary'),`已移入废纸篓 ${count(totals.moved)} 项（${size(totals.bytes)}）${totals.failed?` · ${count(totals.failed)} 项未移动`:''}${totals.unprocessed?` · ${count(totals.unprocessed)} 项未执行`:''}`);
    const body=by('ReviewBody');body.replaceChildren();
    const failure=r.failureSummary||[];
    if(failure.length){
      const notice=el('div','','storage-trash-gate');notice.append(el('strong','未移动的原因'));
      for(const f of failure.slice(0,5))notice.append(el('p',`${message({code:f.reason})}（${count(f.count)} 项）`));
      body.append(notice);
    }
    for(const row of r.results){
      const line=el('div','','storage-review-line');
      const detail=row.status==='trashed'?'已移入废纸篓':message({code:row.reason});
      line.append(el('span',row.name),el('span',detail+(row.restored?' 已放回原位置，重新扫描后可重试。':'')));
      body.append(line);if(row.status==='trashed')selected.delete(row.id);
    }
    const note=r.indexNeedsScan?'部分索引未及时刷新，可重新扫描。':r.stopped==='user'?'已停止，未执行的文件仍在清理篮。':totals.moved?'清空系统废纸篓后释放空间。':failure.length?'':'没有已确认移入废纸篓的文件。';
    text(by('ReviewNote'),[note,totals.failed&&r.diagnosticId?`诊断编号：${r.diagnosticId}`:''].filter(Boolean).join(' '));
    if(pickedCount()){by('RetryReview').hidden=false;text(by('RetryReview'),'继续处理剩余项');}
    updateFooter();by('BasketTotal').hidden=!pickedCount();await refresh();};
  by('StopTrash').onclick=async()=>{by('StopTrash').disabled=true;text(by('ReviewNote'),'正在停止，当前文件处理完后不再继续。');if(trashRun){trashRun.stopping=true;paintTrash(trashRun);}await call('cleanup-stop',{},!!trashRun);};
  bridge.onWxStatus(s=>{statusEpoch++;checkingConnection=false;historyError='';setConnection(s);
    if(currentPage==='storage'&&!summary)void refresh(true,true);});
  bridge.onWxStorageProgress(p=>{if(p.connectionId!==connection)return;
    if(p.phase==='attachment-history'){
      attachmentIndex={...attachmentIndex,...p};paintAttachmentIndex();
      if(currentPage==='storage'&&(p.state!=='running'||Date.now()-attachmentRefreshAt>2200)){
        attachmentRefreshAt=Date.now();void updateAttachmentChats(connection);
        if(p.state==='complete')void refresh(true,true);else if(view==='all'&&!busy&&!reviewPending)void load(true);
        if(detail.open&&item?.historyEligible&&sendingOffset<=50)void showSendingRecords(item,{quiet:true,verify:p.state==='complete'});
      }
      return;
    }
    showProgress(p);if(['done','canceled','error'].includes(p.phase)){
    status(p.phase==='done'?`扫描完成 · ${count(p.count)} 项 · 跳过 ${count(p.skipped)} 项${p.assetsLinked?` · ${count(p.assetsLinked)} 项找到数据库引用`:''}${p.referencesPartial?' · 数据库核验未覆盖全部记录':''}`:
      p.phase==='canceled'?(summary?.scan?'已取消扫描，保留上次完整结果。':'已取消扫描。'):
        `${scanSteps[p.step]?.[0]||'扫描'}未完成 · ${p.code||'scan_failed'}`);
    if(p.phase==='done'){selected.clear();bulk=null;plan=null;basketResult=false;reviewTick++;reviewPending=false;updateFooter();}void refresh(true);}});
  ensureWechatStorage=async()=>{
    const epoch=statusEpoch;
    if(!connection&&!summary){checkingConnection=true;historyError='';paintScanner();}
    const s=await bridge.wxStatus().catch(()=>null);
    if(epoch===statusEpoch){
      checkingConnection=false;
      if(s)setConnection(s);
      else if(!connection){historyError='无法确认微信连接状态，请重新读取。';paintScanner();return;}
    }
    await refresh(true,true);
    if(attachmentIndex&&attachmentIndex.state!=='running')void refreshAttachmentIndex(true);
    void bridge.storageWaCacheSummary?.().then((wa)=>{
      const el=by('SourceWa');
      if(el&&wa?.ok)el.textContent=wa.totalBytes?size(wa.totalBytes):(wa.webCacheEnabled?'0 B':'未缓存');
    }).catch(()=>{});
  };
  bridge.onWxDataChanged?.(event=>{
    if(currentPage==='storage'&&event.connectionId===connection&&attachmentIndex?.state==='complete')void refreshAttachmentIndex(true);
  });
  by('HistoryRetry').onclick=()=>ensureWechatStorage();
}
