/* global $, latestStatus, currentChat, currentChatId, currentChatName, currentMessages, allChats, switchPage, loadMessages, refreshChats, fmtTime, senderLabel, mediaPlaceholder, refreshStatus, currentState, refreshChatsSelection */
'use strict';

let viewerItems = [];
let viewerIndex = 0;
let viewerScope = null;
let viewerRevision = 0, viewerUpgrade = null, upgradingViewer = false;
let zoom = 1;
let viewerDragOffset = { x: 0, y: 0 };
let viewerBox = null;
let viewerPan = { x: 0, y: 0 };
let workspaceRevision = 0;
let searchDays = 0;
let exportDays = 0;
let exportSnapshot = null, exportPreviewKey = null;
let exportSaving = false, exportJobId = null, exportCompletedJobId = null;
let exportResultPath = '';
let exportNameAuto = true;
let openWechatSummary, wechatSummaryScope;
let summarySnapshot = null, summaryOperation = null, summaryMode = '7', activeSummaryModels = [], summarySelectedMessages = [];

function workspaceSourceLabel(st, cached = false) {
  if (st?.source === 'desktop') return 'Desktop · 只读';
  if (cached) return 'Web · 本机缓存';
  return st?.state === 'ready' ? 'Web · 实时' : 'Web · 未连接';
}

function updateWorkspace(st) {
  const desktop = st.source === 'desktop';
  const cache = st.cache || {};
  $('workspaceSource').textContent = workspaceSourceLabel(st);
  const summary = cache.error ? '缓存检查失败，仍可尝试直接读取 Web。'
    : !st.webCacheEnabled ? 'Web 本机缓存已关闭。'
    : !cache.available ? '等待确认当前 Web 账号。'
    : `已缓存 ${cache.chats || 0} 个会话、${cache.messages || 0} 条消息；索引校验：${fmtTime(cache.indexAt)}；最近同步：${fmtTime(cache.lastSyncAt)}；大小：${((cache.bytes || 0) / 1048576).toFixed(2)} MB。`;
  $('workspaceStats').textContent = desktop ? `只读 · 最近读取：${fmtTime(st.desktop?.lastReadAt)}` : summary;
  $('webCacheSettingsState').textContent = desktop ? (st.webCacheEnabled ? '下次连接 Web 时启用缓存。' : 'Web 本机缓存已关闭。') : summary;
  $('chkWebCache').checked = !!st.webCacheEnabled;
  $('btnSyncWorkspace').disabled = st.state !== 'ready';
  $('btnSyncWorkspace').textContent = desktop ? '刷新本机数据库会话' : '立即校验会话';
}

function resetWorkspaceDialogs() {
  workspaceRevision++;
  if (viewerScope?.provider !== 'wechat' && $('imageViewer').open) $('imageViewer').close();
  if ($('workspaceSearchDialog').open) $('workspaceSearchDialog').close();
  if (exportSnapshot?.provider !== 'wechat') {
    exportSnapshot = null;
    if ($('exportDialog').open) $('exportDialog').close();
  }
  invalidateSummaryView('whatsapp');
  $('workspaceResults').replaceChildren();
}

function isPreviewImage(url) {
  return typeof url === 'string' && /^(?:data:image\/(?:jpeg|png|gif|webp|avif);base64,|file:\/\/\/)/i.test(url);
}
function isAvatarPreviewUrl(url) {
  return typeof url === 'string' && /^(?:data:image\/(?:jpeg|png|gif|webp|avif);base64,|file:\/\/\/|https:\/\/)/i.test(url);
}

function resetViewerPosition() {
  viewerDragOffset = { x: 0, y: 0 };
  viewerBox = null;
  viewerPan = { x: 0, y: 0 };
  const dialog = $('imageViewer');
  if (dialog?.style) dialog.style.transform = '';
  const img = $('viewerImage');
  if (img?.style) img.style.transform = '';
}

function showImage(message, scope = null) {
  const items = (scope?.items || currentMessages).filter((m) => m.type === 'image' && isPreviewImage(m.mediaDataUrl || m.mediaUrl));
  let index = items.indexOf(message);
  if (index < 0 && message?.id) index = items.findIndex((item) => item.id === message.id);
  if (index < 0) return;
  viewerScope = scope;
  viewerItems = items;
  viewerIndex = index;
  resetViewerPosition();
  if (!$('imageViewer').open) $('imageViewer').showModal();
  renderViewer();
}

function clampViewerPan(scaledW, scaledH, stageW, stageH) {
  const maxX = Math.max(0, (scaledW - stageW) / 2);
  const maxY = Math.max(0, (scaledH - stageH) / 2);
  viewerPan = {
    x: Math.max(-maxX, Math.min(maxX, viewerPan.x)),
    y: Math.max(-maxY, Math.min(maxY, viewerPan.y)),
  };
  return { maxX, maxY };
}

function applyViewerPanTransform() {
  const img = $('viewerImage'), stage = $('viewerStage');
  if (!img?.style) return { maxX: 0, maxY: 0 };
  const scaledW = parseFloat(img.style.width) || 0;
  const scaledH = parseFloat(img.style.height) || 0;
  const stageW = Math.max(1, (stage?.clientWidth ? stage.clientWidth - 32 : (parseFloat($('imageViewer')?.style?.width) || 440) - 32));
  const stageH = Math.max(1, (stage?.clientHeight ? stage.clientHeight - 32 : (parseFloat(stage?.style?.height) || 238) - 32));
  const limits = clampViewerPan(scaledW, scaledH, stageW, stageH);
  img.style.transform = (viewerPan.x || viewerPan.y)
    ? `translate(${Math.round(viewerPan.x)}px, ${Math.round(viewerPan.y)}px)`
    : '';
  return limits;
}

function sizeImage() {
  const img = $('viewerImage'), stage = $('viewerStage'), dialog = $('imageViewer');
  if (!img?.naturalWidth) return;
  const viewW = (typeof window !== 'undefined' && window.innerWidth) || 1280;
  const viewH = (typeof window !== 'undefined' && window.innerHeight) || 800;
  const pad = 32;
  const headerH = 42;
  const minDialogW = Math.min(440, Math.max(280, viewW - 24));
  const minDialogH = Math.min(280, Math.max(200, viewH - 24));
  let dialogW, dialogH, fitScale;
  if (viewerBox) {
    const maxW = Math.max(minDialogW, viewW - 24);
    const maxH = Math.max(minDialogH, viewH - 24);
    dialogW = Math.max(minDialogW, Math.min(maxW, Math.round(viewerBox.width)));
    dialogH = Math.max(minDialogH, Math.min(maxH, Math.round(viewerBox.height)));
    viewerBox = { width: dialogW, height: dialogH };
    const availW = Math.max(120, dialogW - pad);
    const availH = Math.max(90, dialogH - headerH - pad);
    fitScale = Math.min(availW / img.naturalWidth, availH / img.naturalHeight);
  } else {
    const maxDialogW = Math.min(1080, Math.max(320, viewW - 40));
    const maxDialogH = Math.min(860, Math.max(240, viewH - 40));
    const maxImgW = Math.max(160, maxDialogW - pad);
    const maxImgH = Math.max(120, maxDialogH - headerH - pad);
    fitScale = Math.min(maxImgW / img.naturalWidth, maxImgH / img.naturalHeight, 1);
    const fitW = Math.round(img.naturalWidth * fitScale);
    const fitH = Math.round(img.naturalHeight * fitScale);
    dialogW = Math.max(Math.min(440, maxDialogW), Math.min(maxDialogW, fitW + pad));
    dialogH = Math.max(Math.min(280, maxDialogH), Math.min(maxDialogH, fitH + headerH + pad));
  }
  if (dialog?.style) dialog.style.width = `${dialogW}px`;
  if (stage?.style) stage.style.height = `${dialogH - headerH}px`;
  const scaledW = Math.round(img.naturalWidth * fitScale * zoom);
  const scaledH = Math.round(img.naturalHeight * fitScale * zoom);
  img.style.width = `${scaledW}px`;
  img.style.height = `${scaledH}px`;
  img.style.marginTop = '';
  const stageW = Math.max(1, dialogW - pad);
  const stageH = Math.max(1, dialogH - headerH - pad);
  clampViewerPan(scaledW, scaledH, stageW, stageH);
  img.style.transform = (viewerPan.x || viewerPan.y)
    ? `translate(${Math.round(viewerPan.x)}px, ${Math.round(viewerPan.y)}px)`
    : '';
  const overflows = scaledW > stageW || scaledH > stageH;
  stage?.classList?.toggle?.('is-overflowing', overflows);
  $('btnZoomReset').textContent = zoom === 1 ? '1:1' : `${Math.round(zoom * 100)}%`;
}

function renderViewer() {
  const message = viewerItems[viewerIndex];
  if (!message) return;
  const revision = ++viewerRevision;
  viewerUpgrade = null;
  zoom = 1;
  viewerBox = null;
  viewerPan = { x: 0, y: 0 };
  $('viewerStage').scrollTo?.(0, 0);
  const image = $('viewerImage');
  image.style.width = image.style.height = image.style.transform = '';
  $('btnZoomReset').textContent = '1:1';
  image.src = message.mediaDataUrl || message.mediaUrl;
  const info = `${viewerIndex + 1} / ${viewerItems.length} · ${viewerScope ? (message.senderName || (message.fromMe ? '我' : viewerScope.name)) : senderLabel(message, currentChatName, !!currentChat?.isGroup)} · ${fmtTime(message.time)}`;
  $('viewerInfo').textContent = info;
  $('viewerInfo').title = '';
  $('btnPreviousImage').disabled = viewerIndex === 0;
  $('btnNextImage').disabled = viewerIndex === viewerItems.length - 1;
  if (image.complete) sizeImage();
  if (viewerScope?.loadOriginal) {
    if (message.imageQuality === 'high') { $('viewerInfo').textContent = `${info} · 高清图`; return; }
    $('viewerInfo').textContent = `${info} · 正在读取高清图…`;
    viewerUpgrade = { revision, message, info, load:viewerScope.loadOriginal };
    void upgradeViewerImage();
  }
}

async function upgradeViewerImage() {
  if (upgradingViewer) return;
  upgradingViewer = true;
  try {
    while (viewerUpgrade) {
      const { revision, message, info, load } = viewerUpgrade;
      viewerUpgrade = null;
      const current = () => revision === viewerRevision && $('imageViewer').open;
      if (!current()) continue;
      let result;
      try {
        result = await load(message);
        if (!current()) continue;
        if (result?.ok && ['high','standard'].includes(result.quality) && isPreviewImage(result.url)) {
          const image = $('viewerImage');
          if (result.url !== image.src) {
            // Verify the new image before replacing the already visible preview.
            const replacement = new Image();
            replacement.src = result.url;
            await replacement.decode();
            if (!current()) continue;
            image.src = result.url;
          }
          $('viewerInfo').textContent = `${info} · ${result.quality === 'high' ? '高清图' : '普通画质（未找到更高清版本）'}`;
          continue;
        }
      } catch { /* Keep the preview if the original cannot be read or displayed. */ }
      if (!current()) continue;
      const preview = message.imageQuality === 'standard' ? '普通画质' : '缩略图';
      const missing = ['image_missing','image_reference_missing'].includes(result?.code);
      $('viewerInfo').textContent = `${info} · ${missing ? `本机仅有可读取的${preview}` : `高清图暂不可用，正在显示${preview}`}`;
      $('viewerInfo').title = result?.error || '';
    }
  } finally { upgradingViewer = false; }
}

function moveViewer(step) {
  const next = viewerIndex + step;
  if (next >= 0 && next < viewerItems.length) { viewerIndex = next; renderViewer(); }
}

function dates(start, end) {
  const a = start ? new Date(`${start}T00:00:00`) : null;
  const b = end ? new Date(`${end}T00:00:00`) : null;
  if (b) b.setDate(b.getDate() + 1);
  const from = a ? a.getTime() / 1000 : 0, until = b ? b.getTime() / 1000 : 0;
  if (!Number.isFinite(from) || !Number.isFinite(until) || from < 0 || until < 0 || (from && until && from >= until)) throw new Error('请选择有效的日期范围。');
  return { from, until };
}

function recentDays(days, now = new Date()) {
  if (!days) return { from: 0, until: 0 };
  const start = new Date(now), end = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - days + 1);
  end.setHours(0, 0, 0, 0);
  end.setDate(end.getDate() + 1);
  return { from: start.getTime() / 1000, until: end.getTime() / 1000 };
}

const localDay = (seconds) => new Date(seconds * 1000).toLocaleDateString('zh-CN');
function recordSpan(messages) {
  let min = Infinity, max = -Infinity;
  for (const { timestamp } of messages) if (Number.isFinite(timestamp) && timestamp > 0) {
    min = Math.min(min, timestamp);
    max = Math.max(max, timestamp);
  }
  return min === Infinity ? '消息日期不可用' : min === max || localDay(min) === localDay(max) ? localDay(min) : `${localDay(min)} — ${localDay(max)}`;
}

const inRange = (m, { from, until }) => (!from || m.timestamp >= from) && (!until || m.timestamp < until);

function summarySelection() {
  if (summaryMode === 'selected') {
    if (!summarySelectedMessages.length) throw new Error('请先在会话中多选需要总结的消息。');
    return { selected: true, messages: summarySelectedMessages.slice(0, 500) };
  }
  if (summaryMode === 'all') return { all: true };
  if (summaryMode !== 'custom') return recentDays(Number(summaryMode));
  if (!$('summaryFrom').value || !$('summaryUntil').value) throw new Error('请选择开始和结束日期。');
  return dates($('summaryFrom').value, $('summaryUntil').value);
}

const preparedSpan = ({ first, last, undated }) => `${first ? (localDay(first) === localDay(last) ? localDay(first) : `${localDay(first)} — ${localDay(last)}`) : '日期不可用'}${undated ? `，${undated} 条无日期` : ''}`;
const summaryMatches = (a,b) => !!(a&&b&&a.provider===b.provider&&a.readyAt===b.readyAt&&a.chat.id===b.chat.id);
const summaryStatus = {reading:'读取会话',prepared:'待确认生成',confirming:'等待确认',running:'生成中',done:'已完成',failed:'失败',canceled:'已取消'};
let summaryHistoryRows=[], summaryHistoryRequest=0, summaryTaskTimer;

function invalidateSummaryView(provider) {
  window.invalidateTaskSummary?.(provider);
  if (summarySnapshot?.provider!==provider || summarySnapshot.valid()) return;
  closeSummaryPane();
  summaryHistoryRequest++;
  summarySnapshot=null; summaryHistoryRows=[];
  $('btnReturnSummary').hidden=true;
  $('summaryResults').replaceChildren();$('summaryResults').hidden=true;
  $('summaryHistorySelect').replaceChildren();$('summaryHistorySelect').disabled=true;
  $('summaryHistoryNote').textContent='原连接已变化，请从对应会话重新打开摘要。';
  $('summaryChat').textContent='连接已变化';$('summaryScope').textContent='';$('summaryNote').textContent='';
  $('btnGenerateSummary').disabled=true;$('btnCancelSummary').hidden=true;
}

function refreshSummaryScope() {
  if (!summarySnapshot) return;
  const pending=summaryMatches(summaryOperation?.snapshot,summarySnapshot)?summaryOperation:null;
  const chosen=activeSummaryModels.find(m=>m.id===$('summaryModel').value);
  const presetEl=$('summaryPreset');
  if(presetEl)$('summaryCustomWrap').hidden=presetEl.value!=='custom';
  $('summaryDates').hidden=summaryMode!=='custom';
  $('btnCancelSummary').hidden=!pending;
  $('btnCancelSummary').disabled=!!pending?.canceling;
  $('btnOpenSummaryModels').disabled=!!pending;
  for(const el of [$('summaryFrom'),$('summaryUntil'),$('summaryModel'),$('summaryPreset'),$('summaryCustomFocus'),...document.querySelectorAll('[data-summary-days]')].filter(Boolean))el.disabled=!!pending;
  const destination = !chosen?.remote ? null
    : chosen.type === 'agent' ? `本地 Agent CLI（${chosen.agentKind || 'CLI'} · 经服务商云端推理）`
      : (() => { try { const u = new URL(chosen.base); return `${u.host}${u.protocol === 'http:' ? '（HTTP 明文）' : ''}`; } catch { return chosen.base; } })();
  $('summaryModelHint').textContent=destination?`外部处理：${destination}。确认后才发送文字，不发送附件原件。`:'仅使用会话文字，不发送附件原件。';
  const button=$('btnGenerateSummary');button.disabled=true;
  button.textContent=pending?.preview ? (pending.preview.scope.partial?'生成部分摘要':'生成摘要') : summaryHistoryRows.length?'检查范围并再生成':'检查可读范围';
  try {
    summarySelection();
    const coverage=pending?.preview?.scope;
    $('summaryScope').textContent=coverage?`${coverage.count} 条文本 · ${preparedSpan(coverage)} · ${coverage.batches} 批。${coverage.boundary||''}${coverage.reason?` ${coverage.reason}`:''}`
      : summaryMode==='selected' ? `已选定 ${summarySelectedMessages.length} 条消息。先确认范围，再在本会话内生成并持久化摘要。`
      : `${summarySnapshot.source}。先检查可读范围，此步骤不调用模型。${summaryMode==='all'?'「全部」以当前来源可提供的历史为准。':''}`;
    button.disabled=!chosen || (summaryOperation && (!pending || pending.busy)) || !summarySnapshot.valid();
  } catch(e){$('summaryScope').textContent=e.message;}
}

function setSummaryMode(mode) {
  summaryMode=mode;
  const selBtn = $('summaryModeSelected');
  if (selBtn) selBtn.hidden = mode !== 'selected' && !summarySelectedMessages.length;
  markChoice('[data-summary-days]',document.querySelector(`[data-summary-days="${mode}"]`));
  refreshSummaryScope();
}

async function refreshSummaryModels(preferred) {
  const snapshot=summarySnapshot, select=$('summaryModel');
  if(!snapshot)return;
  activeSummaryModels=[];select.replaceChildren(new Option('正在读取配置…',''));refreshSummaryScope();
  try {
    const r=await window.bridge.summaryModels();if(snapshot!==summarySnapshot)return;
    activeSummaryModels=(r.models||[]).filter(m=>m.tested);select.replaceChildren(new Option(activeSummaryModels.length?'请选择模型':'还没有通过测试的模型',''));
    for(const item of activeSummaryModels)select.append(new Option(item.id===r.defaultId?`默认：${item.name}`:item.name,item.id));
    select.value=activeSummaryModels.some(item=>item.id===preferred)?preferred:r.defaultId||'';
    if(!r.ok)$('summaryNote').textContent=r.error||'无法读取摘要模型。';
  } catch {if(snapshot===summarySnapshot)$('summaryNote').textContent='无法读取摘要模型。';}
  finally {if(snapshot===summarySnapshot)refreshSummaryScope();}
}

function showSummaryResult(r,snapshot) {
  const output=$('summaryResults'), details=document.createElement('p');
  output.replaceChildren();output.hidden=false;$('summaryEmpty').hidden=true;
  details.className='hint';
  details.textContent=`依据：${r.scope.count} 条文本 · ${preparedSpan(r.scope)}。${r.scope.partial?`仅覆盖部分记录。${r.scope.reason||''}`:''}${r.refId?'模型生成，请核对原文。':'仅保存摘要，不保存原文片段；原文引用已不可用。'}`;
  output.append(details);
  for(const [label,items] of [['结论',r.conclusions],['待办',r.todos]]){
    const heading=document.createElement('h3');heading.textContent=label;output.append(heading);
    if(!items?.length){const empty=document.createElement('p');empty.className='hint';empty.textContent=`未提取到有原文依据的${label}。`;output.append(empty);continue;}
    const list=document.createElement('ul');
    for(const item of items){
      const row=document.createElement('li'),text=document.createElement('p');text.textContent=item.text;row.append(text);
      if(r.refId)for(const [i,id] of (item.refs||[]).entries()){
        const button=document.createElement('button');button.type='button';button.className='quiet evidence-link';button.textContent=`原文 ${i+1}`;
        button.onclick=()=>{if(snapshot.valid())void snapshot.openEvidence(r.refId,id);};row.append(button);
      }
      list.append(row);
    }
    output.append(list);
  }
}

async function refreshSummaryHistory(focusId) {
  const snapshot=summarySnapshot, seq=++summaryHistoryRequest;
  if(!snapshot?.valid())return;
  const select=$('summaryHistorySelect'), old=select.value;
  $('summaryHistoryNote').textContent='正在读取这段会话的摘要历史…';
  try {
    const r=await window.bridge.summaryHistory({provider:snapshot.provider,chatId:snapshot.chat.id,readyAt:snapshot.readyAt});
    if(seq!==summaryHistoryRequest||snapshot!==summarySnapshot||!snapshot.valid())return;
    if(!r.ok)throw Error(r.error);
    summaryHistoryRows=r.records||[];
    select.replaceChildren(...summaryHistoryRows.map(row=>new Option(`${fmtTime(row.updatedAt)} · ${row.model||'摘要'}${row.persisted?'':' · 未保存'}`,row.id)));
    select.disabled=!summaryHistoryRows.length;
    const selected=summaryHistoryRows.find(row=>row.id===(focusId||old))||summaryHistoryRows[0];
    $('summaryHistoryNote').textContent=r.warning||`${summaryHistoryRows.length} 份摘要 · 仅保存在本机`;
    if(selected){select.value=selected.id;showSummaryResult(selected.result,snapshot);}
    else {$('summaryResults').hidden=true;$('summaryEmpty').hidden=false;}
    if(!summaryOperation&&r.task?.status==='prepared'&&r.task.preview) {
      summaryOperation={id:r.task.id,preview:r.task.preview,snapshot,busy:false};
      $('summaryNote').textContent='已检查范围，等待确认生成。';
    }
    refreshSummaryScope();
  } catch(e) {if(seq===summaryHistoryRequest)$('summaryHistoryNote').textContent=e.message||'未能读取摘要历史。';}
}

function whatsAppSummaryScope(chat,readyAt) {
  const valid=()=>latestStatus?.readyAt===readyAt&&latestStatus?.state==='ready';
  return {provider:'whatsapp',chat,readyAt,source:workspaceSourceLabel(latestStatus,currentThreadCached),valid,
    returnToChat(){selectConversationSource('whatsapp');switchPage('chats');if(valid())openChat(chat);},
    openEvidence(refId,id){selectConversationSource('whatsapp');switchPage('chats');if(valid())openChat(chat,id,refId);}};
}

function isSummaryPaneActive(provider) {
  const pane=$('summaryThreadPane');
  return !pane.hidden && (!provider || pane.dataset.provider===provider);
}
function closeSummaryPane() {
  const pane=$('summaryThreadPane');
  pane.hidden=true;delete pane.dataset.provider;
  for(const [view,messages,button] of [['waThreadViewport','btnThreadMessages','btnSummarizeThread'],['wxThreadViewport','wxThreadMessages','wxSummarize']]){
    $(view).classList.remove('thread-viewport-covered');
    $(view).inert=false;
    $(messages).setAttribute('aria-pressed','true');
    $(button).setAttribute('aria-pressed','false');
  }
}
function showSummaryPane(provider) {
  closeSummaryPane();
  const wx=provider==='wechat',pane=$('summaryThreadPane'),slot=$(wx?'wxSummarySlot':'waSummarySlot');
  if(pane.parentElement!==slot)slot.append(pane);
  pane.dataset.provider=provider;pane.hidden=false;
  const view=$(wx?'wxThreadViewport':'waThreadViewport');
  view.classList.add('thread-viewport-covered');view.inert=true;
  $(wx?'wxThreadMessages':'btnThreadMessages').setAttribute('aria-pressed','false');
  $(wx?'wxSummarize':'btnSummarizeThread').setAttribute('aria-pressed','true');
}
function toggleSummaryPane(snapshot) {
  if(!snapshot?.valid())return;
  if(summaryMatches(summarySnapshot,snapshot)&&isSummaryPaneActive(snapshot.provider))closeSummaryPane();
  else openSummaryPage(snapshot);
}

function openSummaryPage(snapshot,focusId,options={}) {
  if(!snapshot?.valid())return;
  const same=summaryMatches(summarySnapshot,snapshot);
  if(same)snapshot=summarySnapshot;else summarySnapshot=snapshot;
  const selectedRows = Array.isArray(options.selectedMessages) ? options.selectedMessages : [];
  if (selectedRows.length) {
    summarySelectedMessages = selectedRows;
    const selBtn = $('summaryModeSelected');
    if (selBtn) { selBtn.hidden = false; selBtn.textContent = `已选 ${selectedRows.length} 条`; }
  } else if (!same) {
    summarySelectedMessages = [];
    if ($('summaryModeSelected')) $('summaryModeSelected').hidden = true;
  }
  $('summaryChat').textContent=`${snapshot.chat.name||'会话'} · ${snapshot.source}`;
  if(currentPage!=='chats')switchPage('chats');
  showSummaryPane(snapshot.provider);
  if(!same || selectedRows.length){
    summaryHistoryRows=[];$('summaryHistorySelect').replaceChildren();$('summaryHistorySelect').disabled=true;
    $('summaryResults').replaceChildren();$('summaryResults').hidden=true;$('summaryEmpty').hidden=false;
    $('summaryFrom').value=$('summaryUntil').value='';
    const own=summaryMatches(summaryOperation?.snapshot,snapshot)?summaryOperation:null;
    $('summaryNote').textContent=selectedRows.length ? (options.scopeLabel || `已带入 ${selectedRows.length} 条选中消息，可点击下方按钮生成并保存摘要。`) : (own?.note||'');
    if(own?.inputs){$('summaryFrom').value=own.inputs.from;$('summaryUntil').value=own.inputs.until;}
    setSummaryMode(selectedRows.length ? 'selected' : (own?.inputs?.mode||'7'));
    void refreshSummaryModels(own?.inputs?.modelId);
  } else refreshSummaryScope();
  void refreshSummaryHistory(focusId);
}

window.openSelectedMessagesSummary = function openSelectedMessagesSummary({ provider, readyAt, chat, messages, scopeLabel } = {}) {
  if (!chat?.id || !Array.isArray(messages) || !messages.length) return;
  const snapshot = provider === 'wechat'
    ? wechatSummaryScope?.(chat, readyAt)
    : whatsAppSummaryScope(chat, readyAt);
  if (!snapshot?.valid()) return;
  openSummaryPage(snapshot, undefined, { selectedMessages: messages, scopeLabel });
};

function bindSummary() {
  const note=$('summaryNote');
  openWechatSummary=toggleSummaryPane;
  $('btnSummarizeThread').onclick=()=>{if(currentChat&&latestStatus?.state==='ready')toggleSummaryPane(whatsAppSummaryScope(currentChat,latestStatus.readyAt));};
  const returnToMessages=()=>{
    const provider=$('summaryThreadPane').dataset.provider;
    if(!provider)return;
    closeSummaryPane();
    $(provider==='wechat'?'wxThreadMessages':'btnThreadMessages').focus({preventScroll:true});
  };
  $('btnThreadMessages').onclick=$('wxThreadMessages').onclick=$('btnBackFromSummary').onclick=returnToMessages;
  $('summaryThreadPane').addEventListener('keydown',event=>{
    if(event.key==='Escape'&&!event.isComposing&&!event.defaultPrevented&&isSummaryPaneActive()){
      event.preventDefault();returnToMessages();
    }
  });
  window.openSummaryModelSettings=()=>{switchPage('settings');document.querySelector('[data-setting="models"]')?.click();};
  $('btnOpenSummaryModels').onclick=()=>{$('btnReturnSummary').hidden=false;window.openSummaryModelSettings();};
  $('btnReturnSummary').onclick=()=>{$('btnReturnSummary').hidden=true;if(summarySnapshot?.valid()){openSummaryPage(summarySnapshot);void refreshSummaryModels($('summaryModel').value);}};
  $('summaryHistorySelect').onchange=()=>{const row=summaryHistoryRows.find(r=>r.id===$('summaryHistorySelect').value);if(row&&summarySnapshot?.valid())showSummaryResult(row.result,summarySnapshot);};
  $('btnCancelSummary').onclick=async()=>{
    const pending=summaryOperation;if(!summaryMatches(pending?.snapshot,summarySnapshot)||pending.canceling)return;
    pending.canceling=true;refreshSummaryScope();
    const r=await window.bridge.cancelSummary(pending.id).catch(()=>null);
    if(summaryOperation!==pending)return;
    if(r?.ok){summaryOperation=null;note.textContent='已取消。已经发送的请求无法撤回。';}
    else {pending.canceling=false;note.textContent=r?.error||'暂时无法取消，请重试。';}
    refreshSummaryScope();
  };
  $('summaryModel').onchange=refreshSummaryScope;
  if ($('summaryPreset')) $('summaryPreset').onchange=refreshSummaryScope;
  if ($('summaryCustomFocus')) $('summaryCustomFocus').oninput=refreshSummaryScope;
  for(const input of [$('summaryFrom'),$('summaryUntil')])input.oninput=()=>setSummaryMode('custom');
  for(const button of document.querySelectorAll('[data-summary-days]'))button.onclick=()=>setSummaryMode(button.dataset.summaryDays);
  window.bridge.onSummaryProgress(({id,stage,count,total,status})=>{
    if(currentPage==='tasks'){clearTimeout(summaryTaskTimer);summaryTaskTimer=setTimeout(()=>void window.refreshSummaryTasks?.(true),100);}
    const pending=summaryOperation;if(!pending||pending.id!==id)return;
    if(stage==='task'){
      if(!pending.busy&&!pending.canceling&&['failed','canceled'].includes(status)){summaryOperation=null;refreshSummaryScope();}
      return;
    }
    pending.note=stage==='read'?`正在读取记录，已找到 ${count} 条文本…`:stage==='summarize'?`正在总结第 ${count+1} / ${total} 批…`:'正在合并结果并核对原文引用…';
    if(summaryMatches(pending.snapshot,summarySnapshot))note.textContent=pending.note;
  });
  $('summaryForm').onsubmit=async(e)=>{
    e.preventDefault();const snapshot=summarySnapshot;if(!snapshot?.valid()||$('btnGenerateSummary').disabled)return;
    const pending=summaryOperation||{id:globalThis.crypto.randomUUID(),snapshot,inputs:{mode:summaryMode,from:$('summaryFrom').value,until:$('summaryUntil').value,modelId:$('summaryModel').value}};
    summaryOperation=pending;pending.busy=true;const prepared=!!pending.preview;
    const onView=()=>summaryMatches(snapshot,summarySnapshot)&&summarySnapshot.valid();
    const setNote=(text)=>{pending.note=text;if(onView())note.textContent=text;};
    setNote(prepared?'等待生成确认…':'正在读取所选范围…');refreshSummaryScope();
    try {
      const r=prepared?await window.bridge.runSummary(pending.id):await window.bridge.prepareSummary({ ...summarySelection(),provider:snapshot.provider,readyAt:snapshot.readyAt,chatId:snapshot.chat.id,chatName:snapshot.chat.name,isGroup:snapshot.chat.isGroup===true,modelId:pending.inputs.modelId,presetId:$('summaryPreset')?.value||'general',customFocus:$('summaryCustomFocus')?.value||'',operationId:pending.id });
      if(summaryOperation!==pending)return;
      if(!r.ok){summaryOperation=null;setNote(r.error||'摘要任务失败。');}
      else if(r.canceled)setNote('未发送，可再次确认或取消任务。');
      else if(!prepared){pending.preview=r;setNote(r.scope.partial?'只能读取部分记录。可生成部分摘要，或取消后调整范围。':'范围已确认，点击生成开始处理。');}
      else {
        summaryOperation=null;setNote(r.warning?`摘要已生成。${r.warning}`:'摘要已生成，已保存到该会话的历史。');
        if(onView()){showSummaryResult(r,summarySnapshot);void refreshSummaryHistory(pending.id);}
        if(currentPage!=='chats'||!isSummaryPaneActive(snapshot.provider)||!onView())notifyApp('摘要已生成，可在任务页查看。');
      }
    } catch {if(summaryOperation===pending){summaryOperation=null;setNote('操作失败，请到任务页检查状态。');}}
    finally {pending.busy=false;refreshSummaryScope();}
  };
}

function markChoice(selector, active) {
  for (const item of document.querySelectorAll(selector)) {
    item.classList.toggle('active', item === active);
    item.setAttribute('aria-pressed', String(item === active));
  }
}

function exportCategory(row) {
  return { chat:'text',text:'text',quote:'text',image:'image',video:'video',audio:'audio',ptt:'audio',document:'document',file:'document' }[row.type] || 'other';
}
function exportControls() {
  const form = $('exportForm');
  const format = form.querySelector('input[name="archiveFormat"]:checked').value;
  const zip = $('exportZip').checked;
  const types = [...form.querySelectorAll('input[name="archiveType"]:checked')].map((el)=>el.value);
  const range = exportDays === 'custom' ? dates($('exportFrom').value,$('exportUntil').value) : recentDays(exportDays);
  return { format, zip, types, ...range, loadAll:true, name:$('exportName').value, includeMedia:zip && $('exportMedia').checked };
}
function formatExportDay(seconds) {
  const d = seconds ? new Date(seconds * 1000) : new Date();
  const pad = (n) => String(n).padStart(2,'0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
}
function exportRangeLabel() {
  if (exportDays === 'custom') {
    const from = $('exportFrom').value, until = $('exportUntil').value;
    return from && until ? `${from}至${until}` : '自定义范围';
  }
  if (!exportDays) return `全部截至${formatExportDay(Date.now()/1000)}`;
  const range = recentDays(Number(exportDays));
  return exportDays === 1 ? `今天_${formatExportDay(range.from)}` : `最近${exportDays}天_${formatExportDay(range.from)}至${formatExportDay(range.until - 86400)}`;
}
function exportDefaultName(title) { return `${title || '会话'}_聊天档案_${exportRangeLabel()}`.slice(0,120); }
function selectedExportHasMedia() {
  return [...document.querySelectorAll('input[name="archiveType"]:checked')].some((input) => ['image','video','audio','document'].includes(input.value));
}
function refreshExportSummary() {
  if (!exportSnapshot || exportSaving) return;
  const preview = $('exportPreviewList'), action = $('btnSaveExport');
  const controls = exportControlsSafe();
  const format = $('exportForm').querySelector('input[name="archiveFormat"]:checked').value;
  const hasMedia = selectedExportHasMedia();
  const htmlPackage = format === 'html';
  if (hasMedia) { $('exportZip').checked = true; $('exportMedia').checked = true; }
  if (htmlPackage) $('exportZip').checked = true;
  const zip = $('exportZip').checked;
  $('exportZip').disabled = hasMedia || htmlPackage || exportSaving;
  $('exportMedia').disabled = !zip || exportSaving;
  $('exportDates').hidden = exportDays !== 'custom';
  const capabilities = exportSnapshot.provider === 'wechat' ? '微信支持可读图片、MP4 和可核对的 PDF / Office 文件；语音仅保留记录。'
    : exportSnapshot.mode === 'desktop' ? 'WhatsApp Desktop 仅打包可读图片；其他附件只保留记录。'
      : 'WhatsApp Web 会尝试读取图片、MP4、常见语音和 PDF / Office 文件。';
  const mediaNotes = format === 'csv' ? 'CSV 中的附件路径相对于解压目录。' : format === 'html' ? '解压后打开 HTML 即可预览本地附件。' : '';
  const packaging = htmlPackage ? 'HTML 会自动生成离线 ZIP，头像存放在 avatars，图片和视频在 media，文件在 files，语音在 voices，消息数据在 data。'
    : zip ? ($('exportMedia').checked ? `${capabilities}${mediaNotes}` : 'ZIP 只包含所选格式的记录。') : '默认保存单文件；打包为 ZIP 后可加入附件。';
  $('exportMediaHint').textContent = packaging;
  const fileStem = (window.bridge?.archiveFileStem || window.chatshubShared?.archiveFileStem)($('exportName').value);
  const file = `${fileStem}.${zip ? 'zip' : format}`;
  $('exportFilePreview').textContent = file;
  $('exportFilePreview').title = file;

  const selection = controls ? JSON.stringify([controls.from,controls.until,controls.types]) : 'invalid-date';
  if (exportPreviewKey === selection) return;
  exportPreviewKey = selection;
  preview.replaceChildren();
  const empty = (message) => {
    const row = document.createElement('li'); row.className = 'archive-preview-empty'; row.textContent = message; preview.append(row);
  };
  if (!controls) {
    $('exportRecordCount').textContent = '—';
    $('exportPreviewStats').textContent = '日期范围未完成'; $('exportPreviewMessageCount').textContent='—'; $('exportPreviewMediaCount').textContent='—'; $('exportPreviewTextSize').textContent='—';
    empty('请选择有效的开始日期和结束日期。');
    action.disabled = true;
    return;
  }
  const hits = exportSnapshot.messages.filter((m) => {
    const ts = Number.isSafeInteger(m.timestamp) && m.timestamp > 0 && m.timestamp <= 253402300799 ? m.timestamp : null;
    return (!controls.from || ts !== null && ts >= controls.from) && (!controls.until || ts !== null && ts < controls.until) && controls.types.includes(exportCategory(m));
  });
  const latest = hits.slice().sort((a,b)=>(a.timestamp || 0)-(b.timestamp || 0)).slice(-20);
  $('exportRecordCount').textContent = `入选 ${hits.length.toLocaleString('zh-CN')} 条`;
  const mediaCount = hits.filter((m)=>['image','video','audio','document'].includes(exportCategory(m))).length;
  const textBytes = hits.reduce((total,m)=>total + String(m.body||'').length,0);
  const sizeText = textBytes >= 1024*1024 ? `${(textBytes/1024/1024).toFixed(2)} MB` : `${Math.max(0,textBytes/1024).toFixed(1)} KB`;
  $('exportPreviewStats').textContent = hits.length ? `最近 ${latest.length} 条预览 · ${recordSpan(hits)}` : '没有入选记录';
  $('exportPreviewMessageCount').textContent = `${hits.length.toLocaleString('zh-CN')} 条`;
  $('exportPreviewMediaCount').textContent = `${mediaCount.toLocaleString('zh-CN')} 条`;
  $('exportPreviewTextSize').textContent = sizeText;
  if (!hits.length) empty('调整日期范围或消息类型后再试。');
  for (const row of latest) {
    const li = document.createElement('li'), rowBody = document.createElement('div'), avatar = document.createElement('span'), bubble = document.createElement('div'), meta = document.createElement('div'), who = document.createElement('strong'), time = document.createElement('time'), text = document.createElement('p');
    li.className = row.fromMe ? 'mine' : '';
    rowBody.className = 'archive-preview-row'; avatar.className = 'archive-preview-avatar'; bubble.className = 'archive-preview-bubble'; meta.className = 'archive-preview-meta';
    const name = row.senderName || (row.fromMe ? '我' : '未知成员');
    const avatarUrl = isAvatarPreviewUrl(row.avatarUrl) ? row.avatarUrl : '';
    if (avatarUrl) {
      const image = document.createElement('img');
      image.alt = '';
      image.loading = 'lazy';
      image.src = avatarUrl;
      image.onerror = () => { image.remove(); avatar.textContent = name.trim().replace(/^~/,'').trim().charAt(0).toUpperCase() || '·'; };
      avatar.append(image);
    } else {
      avatar.textContent = name.trim().replace(/^~/,'').trim().charAt(0).toUpperCase() || '·';
    }
    who.textContent = name;
    const sent = new Date(row.time || (row.timestamp ? row.timestamp * 1000 : NaN));
    if (Number.isFinite(sent.getTime())) { time.dateTime = sent.toISOString(); time.textContent = fmtTime(sent); } else time.textContent = '时间未知';
    text.textContent = (row.body || row.label || ({ image:'[图片]', video:'[视频]', audio:'[语音]', document:'[文件]' })[exportCategory(row)] || '[无正文]').slice(0,400);
    meta.append(who,time); bubble.append(meta,text); rowBody.append(avatar,bubble); li.append(rowBody); preview.append(li);
  }
  preview.scrollTop = 0;
  action.disabled = !hits.length;
}
function exportControlsSafe() { try { return exportControls(); } catch { return null; } }
function formatArchiveBytes(value) {
  if (!Number.isFinite(value) || value < 0) return '—';
  const units = ['B','KB','MB','GB','TB'];
  let unit = 0;
  while (value >= 1024 && unit < units.length-1) { value /= 1024; unit++; }
  return `${unit ? value.toFixed(value < 10 ? 1 : 0) : Math.floor(value)} ${units[unit]}`;
}
function formatArchiveDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const seconds = Math.floor(ms/1000), min = Math.floor(seconds/60)%60, hours = Math.floor(seconds/3600);
  return hours ? `${hours} 小时 ${min} 分钟` : min ? `${min} 分 ${seconds%60} 秒` : `${seconds} 秒`;
}
function exportMetricRows(entry) {
  const live = ['running','canceling'].includes(entry.status) || !entry.status && entry.stage !== 'complete';
  const reading = ['messages','reading'].includes(entry.stage);
  const haveOutput = Number.isFinite(entry.outputBytes);
  const haveArchive = Number.isFinite(entry.archiveBytes) && entry.archiveBytes > 0;
  const size = haveOutput ? entry.outputBytes : reading && Number.isFinite(entry.stagedBytes) ? entry.stagedBytes : haveArchive ? entry.archiveBytes : null;
  let estimate = '暂不可估算';
  if (Number.isFinite(entry.estimatedBytes)) estimate = `约 ${formatArchiveBytes(entry.estimatedBytes)}${entry.estimatePartial ? '（正文及已找到的附件）' : ''}`;
  const started = Date.parse(entry.runStartedAt || entry.startedAt || '');
  return [
    [haveOutput ? (entry.zip ? 'ZIP 大小' : '文件大小') : reading && Number.isFinite(entry.stagedBytes) ? '已暂存大小' : haveArchive ? (entry.zip ? '已生成大小（未压缩）' : '已生成大小') : '当前大小',formatArchiveBytes(size)],
    [entry.zip ? '预计大小（未压缩）' : '预计大小',estimate],
    ['已用时', formatArchiveDuration(live && Number.isFinite(started) ? Math.max(0,Date.now()-started) : entry.durationMs),live && Number.isFinite(started) ? started : null],
    ['本阶段剩余',Number.isFinite(entry.remainingMs) ? (entry.remainingMs === 0 ? '本阶段完成' : `约 ${formatArchiveDuration(entry.remainingMs)}`) : '暂不可估算'],
  ];
}
function paintExportRunMetrics(entry = {}) {
  const rows = exportMetricRows(entry);
  for (const [index,labelId,valueId] of [[0,'exportRunSizeLabel','exportRunSize'],[1,'exportRunEstimateLabel','exportRunEstimate'],[2,null,'exportRunElapsed'],[3,null,'exportRunRemaining']]) {
    const [label,value,clock] = rows[index], el = $(valueId);
    if (labelId) $(labelId).textContent = label;
    el.textContent = value;
    if (clock != null) el.dataset.exportClock=String(clock); else delete el.dataset.exportClock;
  }
}
function tickExportClocks() {
  const now=Date.now();
  for (const el of document.querySelectorAll('[data-export-clock]')) el.textContent = formatArchiveDuration(Math.max(0,now-Number(el.dataset.exportClock)));
}

function setExportRunStage(stage, detail = '', resource = '—', percent = null) {
  const order = ['messages', 'parse', 'media', 'document', 'compress'];
  const normalized = { reading: 'messages', parsing: 'parse', writing: 'document', compressing: 'compress' }[stage] || stage;
  document.querySelectorAll('.archive-run-steps li').forEach((item) => {
    const index = order.indexOf(item.dataset.runStage);
    const current = order.indexOf(normalized);
    const done = normalized === 'complete' || index < current;
    item.classList.toggle('done', done);
    item.classList.toggle('active', item.dataset.runStage === normalized && normalized !== 'complete');
    const mark = item.querySelector('span');
    if (mark) mark.textContent = done ? '✓' : item.dataset.runStage === normalized ? '●' : '○';
  });
  $('exportRunProgressLabel').textContent = detail || '处理中';
  $('exportRunResource').textContent = resource;
  if (percent !== null) $('exportRunProgressBar').style.width = `${percent}%`;
}
function showExportRun(show) {
  $('exportDialog').dataset.exportScreen = show ? 'running' : 'setup';
  $('exportForm').hidden = false;
  $('exportInlineProgress').hidden = !show;
  $('exportInlineComplete').hidden = true;
  $('exportPreviewList').hidden = show;
  $('exportPreviewMetrics').hidden = show;
  $('btnCancelExport').hidden = show;
  $('btnCancelExportRun').hidden = !show;
}
function showExportComplete(show, result = null) {
  $('exportDialog').dataset.exportScreen = show ? 'complete' : 'setup';
  $('exportForm').hidden = show;
  $('exportInlineProgress').hidden = true;
  $('exportInlineComplete').hidden = !show;
  $('exportPreviewList').hidden = show;
  $('exportPreviewMetrics').hidden = show;
  $('btnCancelExport').hidden = show;
  $('btnCancelExportRun').hidden = true;
  if (!show) return;
  $('exportCompleteCount').textContent = (result?.count || 0).toLocaleString('zh-CN');
  const date = (value) => value ? new Date(value*1000).toLocaleString('zh-CN') : '—';
  const requested = result?.requested, actual = result?.coverage;
  $('exportCompleteMedia').textContent = result?.mediaRequested ? `${result.included} 个已包含 · ${result.missing} 个未包含` : '未请求附件';
  const issues = $('exportMediaIssues');
  issues.textContent = result?.mediaRequested && result.missing ? (result.mediaFailureSummary || '详细原因见档案清单。') : '';
  issues.hidden = !issues.textContent;
  $('exportRequestedRange').textContent = requested?.from || requested?.until ? `${date(requested.from)} 至 ${date(requested.until)}（不含结束时刻）` : '全部时间';
  $('exportActualRange').textContent = actual?.first ? `${date(actual.first)} 至 ${date(actual.last)}` : '记录时间未知';
  $('exportCoverageState').textContent = actual?.complete ? '已覆盖当前来源的请求范围' : (actual?.reason || '无法确认完整范围');
  $('exportCompleteLocation').textContent = result?.outputPath || '已保存';
  $('exportCompleteSize').textContent = formatArchiveBytes(result?.outputBytes);
  $('exportCompleteElapsed').textContent = formatArchiveDuration(result?.durationMs);
  $('exportCompleteScroll').scrollTop = 0;
  if ($('exportDialog').open) $('exportCompleteTitle').focus({preventScroll:true});
}
function openArchiveExport(snapshot) {
  if (!snapshot?.messages?.length) return;
  if (exportSaving) { notifyApp('已有导出任务正在运行，请先等待完成或前往“任务”页查看。'); return; }
  exportSnapshot = { ...snapshot, messages: snapshot.messages.map(({ id,timestamp,time,senderName,fromMe,type,body,quote,mentions,label,avatarUrl }) => ({ id,timestamp,time,senderName,fromMe,type,body,quote,mentions,label,avatarUrl })) };
  exportDays = 0;
  $('exportForm').reset();
  exportNameAuto = true;
  $('exportName').value = exportDefaultName(snapshot.title);
  exportPreviewKey = null;
  $('exportScope').textContent = `${snapshot.title || '会话'} · ${snapshot.source} · 当前已加载 ${snapshot.messages.length.toLocaleString('zh-CN')} 条，全部时间导出时会自动补齐历史`;
  $('exportScope').title = $('exportScope').textContent;
  $('exportNote').textContent = '导出时会自动读取当前会话全部可读取历史';
  exportResultPath = '';
  exportCompletedJobId = null;
  markChoice('[data-export-days]',document.querySelector('[data-export-days="0"]'));
  refreshExportSummary();
  showExportRun(false);
  $('btnCloseExportRun').hidden = true;
  $('exportDialog').showModal();
  $('exportBody').scrollTop = $('exportForm').querySelector('.archive-options').scrollTop = 0;
}

function bindWorkspace() {
  bindSummary();
  bindModelSettings();
  for (const button of document.querySelectorAll('[data-close-dialog]')) button.onclick = () => $(button.dataset.closeDialog).close();
  $('btnCloseViewer').onclick = () => $('imageViewer').close();
  $('viewerImage').onload = sizeImage;
  $('viewerImage').onerror = () => { if ($('imageViewer').open) $('viewerInfo').textContent = '图片无法读取。'; };
  $('imageViewer').onclose = () => {
    if ($('imageViewer').open) return;
    viewerRevision++; viewerUpgrade = null;
    resetViewerPosition();
    if ($('imageViewer').style) $('imageViewer').style.width = '';
    if ($('viewerStage')?.style) $('viewerStage').style.height = '';
    $('viewerStage')?.classList?.remove?.('is-overflowing');
    $('viewerImage').removeAttribute('src'); viewerItems = []; viewerScope = null;
  };
  const viewerDialog = $('imageViewer');
  const viewerHeader = viewerDialog?.querySelector?.('.viewer-header');
  if (viewerHeader) {
    viewerHeader.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target?.closest?.('button, a, input, select')) return;
      if (!viewerDialog?.open || !viewerDialog.style) return;
      e.preventDefault();
      const startX = e.clientX, startY = e.clientY;
      const originX = viewerDragOffset.x, originY = viewerDragOffset.y;
      const rect = viewerDialog.getBoundingClientRect();
      const minDx = -(rect.left - originX) + 16;
      const maxDx = (window.innerWidth - (rect.right - originX)) - 16;
      const minDy = -(rect.top - originY) + 16;
      const maxDy = (window.innerHeight - (rect.bottom - originY)) - 16;
      viewerHeader.classList.add('is-dragging');
      const onMove = (ev) => {
        const dx = Math.max(minDx, Math.min(maxDx, originX + ev.clientX - startX));
        const dy = Math.max(minDy, Math.min(maxDy, originY + ev.clientY - startY));
        viewerDragOffset = { x: dx, y: dy };
        viewerDialog.style.transform = `translate(${Math.round(dx)}px, ${Math.round(dy)}px)`;
      };
      const onUp = () => {
        viewerHeader.classList.remove('is-dragging');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  }
  const resizeHandles = viewerDialog?.querySelectorAll?.('[data-resize]') || [];
  for (const handle of resizeHandles) {
    handle.addEventListener('pointerdown', (e) => {
      const dir = handle.dataset?.resize;
      if (!dir || e.button !== 0 || !viewerDialog?.open || !viewerDialog.style) return;
      e.preventDefault();
      const rect = viewerDialog.getBoundingClientRect();
      const startX = e.clientX, startY = e.clientY;
      const startW = rect.width, startH = rect.height;
      const originDx = viewerDragOffset.x, originDy = viewerDragOffset.y;
      const viewW = window.innerWidth || 1280;
      const viewH = window.innerHeight || 800;
      const minW = Math.min(440, Math.max(280, viewW - 24));
      const minH = Math.min(280, Math.max(200, viewH - 24));
      const maxW = Math.max(minW, viewW - 24);
      const maxH = Math.max(minH, viewH - 24);
      const onMove = (ev) => {
        const dxMouse = ev.clientX - startX;
        const dyMouse = ev.clientY - startY;
        let nextW = startW;
        let nextH = startH;
        if (dir.includes('e')) nextW = startW + dxMouse;
        if (dir.includes('w')) nextW = startW - dxMouse;
        if (dir.includes('s')) nextH = startH + dyMouse;
        if (dir.includes('n')) nextH = startH - dyMouse;
        nextW = Math.max(minW, Math.min(maxW, nextW));
        nextH = Math.max(minH, Math.min(maxH, nextH));
        const dw = nextW - startW;
        const dh = nextH - startH;
        let nextDx = originDx;
        let nextDy = originDy;
        if (dir.includes('e')) nextDx += dw / 2;
        if (dir.includes('w')) nextDx -= dw / 2;
        if (dir.includes('s')) nextDy += dh / 2;
        if (dir.includes('n')) nextDy -= dh / 2;
        viewerBox = { width: nextW, height: nextH };
        viewerDragOffset = { x: nextDx, y: nextDy };
        viewerDialog.style.transform = (nextDx || nextDy)
          ? `translate(${Math.round(nextDx)}px, ${Math.round(nextDy)}px)`
          : '';
        sizeImage();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  }
  const viewerStage = $('viewerStage');
  if (viewerStage) {
    viewerStage.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !viewerDialog?.open) return;
      if (!viewerStage.classList?.contains('is-overflowing')) return;
      e.preventDefault();
      const startX = e.clientX, startY = e.clientY;
      const originX = viewerPan.x, originY = viewerPan.y;
      viewerStage.classList?.add('is-panning');
      const onMove = (ev) => {
        viewerPan = { x: originX + (ev.clientX - startX), y: originY + (ev.clientY - startY) };
        applyViewerPanTransform();
      };
      const onUp = () => {
        viewerStage.classList?.remove('is-panning');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  }
  $('btnPreviousImage').onclick = () => moveViewer(-1);
  $('btnNextImage').onclick = () => moveViewer(1);
  const adjust = (value) => { zoom = Math.min(5, Math.max(.5, value)); sizeImage(); };
  $('btnZoomOut').onclick = () => adjust(zoom / 1.25);
  $('btnZoomIn').onclick = () => adjust(zoom * 1.25);
  $('btnZoomReset').onclick = () => { viewerBox = null; viewerPan = { x: 0, y: 0 }; adjust(1); };
  $('viewerImage').ondblclick = () => adjust(zoom === 1 ? 2 : 1);
  $('imageViewer').addEventListener('keydown', (e) => { if (e.key === 'ArrowLeft') moveViewer(-1); if (e.key === 'ArrowRight') moveViewer(1); });
  $('viewerStage').addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault(); adjust(zoom * (e.deltaY > 0 ? .9 : 1.1));
  }, { passive: false });
  window.addEventListener('resize', () => { if ($('imageViewer').open) sizeImage(); });
  $('btnWorkspaceSettings').onclick = () => openSourceSettings('whatsapp',{advanced:true,focusId:'waCacheSettingsTitle'});
  $('btnSyncWorkspace').onclick = async () => { await refreshChats(true); };
  const changeCache = async (action) => {
    $('chkWebCache').disabled = $('btnClearWebCache').disabled = true;
    try {
      const r = await window.bridge.webCache(action);
      await refreshStatus();
      if (r.ok && currentState === 'ready') await refreshChats(true);
      $('webCacheNote').textContent = r.ok ? (action === 'clear' ? '缓存已清除并关闭，不影响 WhatsApp 原记录。' : '已更新缓存设置。') : r.error;
    } catch { $('webCacheNote').textContent = '无法更新缓存设置。'; }
    finally { $('chkWebCache').disabled = $('btnClearWebCache').disabled = false; }
  };
  $('chkWebCache').onchange = (e) => void changeCache(e.target.checked ? 'enable' : 'disable');
  $('btnClearWebCache').onclick = async () => { if (await confirmAction({ title: '清除 Web 缓存', message: '清除这台 Mac 上所有 Web 账号的 ChatsHub 缓存并关闭缓存？', detail: '不会清除 WhatsApp 原记录或已导出的文件。', confirmText: '清除并关闭', danger: true })) void changeCache('clear'); };
  let workspaceSearchChat = null;
  let waSearchState = null;
  function appendWorkspaceResultRows(list, hits) {
    for (const { chat, message } of hits) {
      const li = document.createElement('li'), title = document.createElement('button'), detail = document.createElement('small'), body = document.createElement('span');
      title.className = 'workspace-result';
      title.type = 'button';
      const heading = document.createElement('strong');
      heading.textContent = chat.name || '打开会话';
      title.setAttribute('aria-label', `定位原文：${heading.textContent}`);
      title.onclick = () => {
        $('workspaceSearchDialog').close();
        selectConversationSource('whatsapp');
        switchPage('chats');
        if (currentChatId === chat.id && message?.id && typeof jumpToLoadedWaMessage === 'function' && jumpToLoadedWaMessage(message.id)) return;
        openChat(allChats.find((c) => c.id === chat.id) || chat, message.id);
      };
      detail.textContent = `${senderLabel(message, chat.name, chat.isGroup)} · ${fmtTime(message.time)}${message.type && message.type !== 'chat' ? ` · ${({ image: '图片', video: '视频', document: '文件', audio: '语音', media: '媒体' })[message.type] || message.type}` : ''}`;
      body.textContent = message.body?.slice(0, 300) || (message.hasMedia ? mediaPlaceholder(message) : '无文本内容');
      title.append(heading, detail, body); li.append(title); list.append(li);
    }
  }
  async function loadMoreWorkspaceSearch() {
    const state = waSearchState;
    if (!state || state.busy || !state.more || state.revision !== workspaceRevision) return;
    state.busy = true;
    const note = $('workspaceSearchNote'), list = $('workspaceResults');
    note.textContent = `已显示 ${state.count} 条 · 正在加载更多…`;
    try {
      const r = await window.bridge.workspaceSearch({ ...state.payload, offset: state.count });
      if (!r?.ok || state.revision !== workspaceRevision) return;
      state.more = !!r.more;
      if (r.hits?.length) {
        state.count += r.hits.length;
        appendWorkspaceResultRows(list, r.hits);
      }
      note.textContent = state.more ? `已显示 ${state.count} 条（向下滚动加载更多）` : `共 ${state.count} 条结果`;
    } catch { /* keep loaded results */ }
    finally { state.busy = false; }
  }
  $('workspaceResults')?.addEventListener?.('scroll', () => {
    const list = $('workspaceResults');
    if (!list || !waSearchState || waSearchState.busy || !waSearchState.more) return;
    if (list.scrollHeight - list.clientHeight - list.scrollTop <= 140) void loadMoreWorkspaceSearch();
  }, { passive: true });
  async function loadWaGroupMemberChips(chat) {
    const block = $('waMemberQuickBlock'), box = $('waMemberList');
    if (!block || !box) return;
    if (!chat?.isGroup || typeof window.bridge.waGroupMembers !== 'function') {
      block.hidden = true;
      box.replaceChildren();
      return;
    }
    block.hidden = false;
    const renderMembers = (list) => {
      if (workspaceSearchChat?.id !== chat.id) return;
      const entries = [{ label: '全部成员', sender: '' }, { label: '我', sender: '我' }, ...list.slice(0, 40).map((m) => ({ label: m.name || m.id, sender: m.name || m.id }))];
      box.replaceChildren(...entries.map((item) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'choice';
        btn.textContent = item.label;
        if (($('workspaceSender')?.value || '') === item.sender) btn.classList.add('active');
        btn.onclick = () => {
          if ($('workspaceSender')) $('workspaceSender').value = item.sender;
          for (const child of box.children) child.classList.toggle('active', child === btn);
          void $('workspaceSearchForm').onsubmit({ preventDefault() {} });
        };
        return btn;
      }));
    };
    renderMembers([]);
    const res = await window.bridge.waGroupMembers(chat.id).catch(() => null);
    if (res?.ok && Array.isArray(res.members)) renderMembers(res.members);
  }
  $('workspaceSearchDialog').onclose = () => { workspaceRevision++; workspaceSearchChat = null; waSearchState = null; if ($('waMemberQuickBlock')) $('waMemberQuickBlock').hidden = true; $('workspaceResults').replaceChildren(); };
  const openDirectWorkspaceSearch = () => {
    workspaceSearchChat = null;
    if ($('workspaceSearchTitle')) $('workspaceSearchTitle').textContent = '跨会话搜索';
    if ($('workspaceKindFilter')) $('workspaceKindFilter').hidden = false;
    if ($('waMemberQuickBlock')) $('waMemberQuickBlock').hidden = true;
    $('workspaceSearchNote').textContent = '输入关键词，或设置筛选条件';
    $('workspaceSearchScope').textContent = latestStatus?.source === 'desktop' ? '仅搜索当前 Desktop 本机数据库可读的消息。' : '仅搜索当前 Web 账号已缓存的消息；未缓存的历史不在范围内。';
    $('workspaceSearchDialog').showModal();
  };
  window.openWhatsAppChatSearch = (chat, initialQuery = '') => {
    if (!chat?.id) return;
    workspaceSearchChat = chat;
    if ($('workspaceSearchTitle')) $('workspaceSearchTitle').textContent = '搜索会话历史';
    if ($('workspaceKindFilter')) $('workspaceKindFilter').hidden = true;
    const query = String(initialQuery || '').trim();
    if ($('workspaceQuery')) $('workspaceQuery').value = query;
    if ($('workspaceSender')) $('workspaceSender').value = '';
    $('workspaceResults').replaceChildren();
    $('workspaceSearchNote').textContent = query ? '正在搜索…' : '输入关键词，或直接点击分类 / 群成员筛选';
    $('workspaceSearchScope').textContent = latestStatus?.source === 'desktop'
      ? `${chatLabel(chat)} · 仅搜索当前 Desktop 本机数据库可读的消息。`
      : `${chatLabel(chat)} · 仅搜索当前 Web 缓存与当前会话已加载消息。`;
    void loadWaGroupMemberChips(chat);
    $('workspaceSearchDialog').showModal();
    if (query) void $('workspaceSearchForm').onsubmit({ preventDefault() {} });
    else $('workspaceQuery')?.focus?.();
  };
  $('btnWorkspaceSearch').onclick=()=>typeof window.openUnifiedSearch==='function'?window.openUnifiedSearch('whatsapp',openDirectWorkspaceSearch):openDirectWorkspaceSearch();
  $('workspaceSearchForm').onsubmit = async (e) => {
    e.preventDefault();
    const revision = ++workspaceRevision;
    const targetChat = workspaceSearchChat;
    const button = $('btnRunSearch'), note = $('workspaceSearchNote'), list = $('workspaceResults');
    waSearchState = null;
    button.disabled = true; list.replaceChildren(); note.textContent = '正在搜索…';
    try {
      const range = recentDays(searchDays);
      const q = $('workspaceQuery').value, sender = $('workspaceSender').value;
      const kind = targetChat ? 'all' : $('workspaceKind').value, type = $('workspaceType').value;
      const payload = { q, sender, kind, type, ...range, ...(targetChat ? { chatId: targetChat.id } : {}) };
      let r = await window.bridge.workspaceSearch(payload);
      if (revision !== workspaceRevision) return;
      let scopeText = '';
      if (!r.ok && targetChat) {
        const trimmedQ = String(q || '').trim();
        const extraFilters = Boolean(String(sender || '').trim() || (type && type !== 'all') || range.from || range.until);
        let indexHits = [];
        if (trimmedQ && !extraFilters && typeof window.bridge.searchIndexQuery === 'function') {
          const idx = await window.bridge.searchIndexQuery({ q: trimmedQ, scopes: ['whatsapp'], kind: 'message', chatId: targetChat.id, offset: 0 }).catch(() => null);
          if (revision !== workspaceRevision) return;
          if (idx?.ok && Array.isArray(idx.hits)) {
            indexHits = idx.hits
              .filter((hit) => hit.messageId)
              .map((hit) => ({
                chat: targetChat,
                message: {
                  id: hit.messageId,
                  body: hit.body || '',
                  senderName: hit.sender || '',
                  time: hit.ts ? new Date(hit.ts * 1000).toISOString() : '',
                  timestamp: hit.ts || 0,
                },
              }));
          }
        }
        const loadedHits = typeof searchLoadedWaMessages === 'function'
          ? searchLoadedWaMessages({ q, sender, type, ...range })
          : [];
        const byId = new Map();
        for (const item of [...indexHits, ...loadedHits]) {
          if (item?.message?.id && !byId.has(item.message.id)) byId.set(item.message.id, item);
        }
        r = { ok: true, hits: [...byId.values()], more: false };
        scopeText = indexHits.length
          ? `${chatLabel(targetChat)} · 来自本机索引与当前已加载消息（Web 缓存未开启）。`
          : `${chatLabel(targetChat)} · 当前 Web 缓存未开启，仅检索当前已加载消息。`;
      }
      if (!r.ok) { note.textContent = r.error; return; }
      if (scopeText) $('workspaceSearchScope').textContent = scopeText;
      else if (r.coverage) $('workspaceSearchScope').textContent = targetChat
        ? `${chatLabel(targetChat)} · 当前 Web 本机缓存：${r.coverage.count} 条可检索记录${r.coverage.count ? ` · ${recordSpan([{ timestamp: r.coverage.first }, { timestamp: r.coverage.last }])}` : ''}。`
        : `当前 Web 本机缓存：${r.coverage.count} 条可检索记录${r.coverage.count ? ` · ${recordSpan([{ timestamp: r.coverage.first }, { timestamp: r.coverage.last }])}` : ''}。未缓存的历史不在范围内。`;
      waSearchState = { revision, payload, count: r.hits.length, more: !!r.more, busy: false };
      note.textContent = r.hits.length
        ? (r.more ? `已显示 ${r.hits.length} 条（向下滚动加载更多）` : `共 ${r.hits.length} 条结果`)
        : '在当前检索范围内没有匹配记录。';
      appendWorkspaceResultRows(list, r.hits);
    } catch (err) { if (revision === workspaceRevision) note.textContent = err.message || '搜索失败'; }
    finally { button.disabled = false; }
  };
  $('exportDialog').onclose = () => {
    if ($('exportDialog').open) return;
    // Closing this window only hides the monitor. The export itself belongs to
    // the task center and must continue in the main process.
    exportSnapshot = null;
    showExportRun(false);
    if (typeof window.refreshExportTasks === 'function') void window.refreshExportTasks(true);
  };
  $('btnExportThread').onclick = () => {
    if (!currentChatId) return;
    openArchiveExport({ provider:'whatsapp', mode:latestStatus?.source, chatId:currentChatId, title:currentChatName, readyAt:latestStatus?.readyAt, source:workspaceSourceLabel(latestStatus,currentThreadCached), messages:currentMessages });
  };
  $('exportName').addEventListener('input', () => { exportNameAuto = false; });
  for (const id of ['exportFrom','exportUntil']) $(id).addEventListener('input', () => {
    if (exportNameAuto && exportSnapshot) $('exportName').value = exportDefaultName(exportSnapshot.title);
    refreshExportSummary();
  });
  $('exportForm').addEventListener('input',() => {
    if (!exportSaving) $('exportNote').textContent = exportDays === 0
      ? '导出时会自动读取当前会话全部可读取历史'
      : '只导出所选时间范围内的可读取记录';
    refreshExportSummary();
  });
  $('btnCancelExport').onclick = () => {
    if (!exportJobId) { $('exportDialog').close(); return; }
    $('btnCancelExport').disabled = true;
    $('btnCancelExportRun').disabled = true;
    $('exportRunProgressLabel').textContent = '正在取消导出';
    $('exportNote').textContent = '正在取消导出…';
    void window.bridge.cancelExport(exportJobId).catch(()=>{});
  };
  $('btnCancelExportRun').onclick = () => $('btnCancelExport').click();
  $('btnCloseExportRun').onclick = $('btnCloseExportComplete').onclick = () => $('exportDialog').close();
  $('btnOpenExportFile').onclick = async () => {
    if (!exportCompletedJobId) return;
    try {
      const r = await window.bridge.openExportTask(exportCompletedJobId);
      if (r && !r.ok) notifyApp(r.error || '无法打开导出文件。', 'error');
    } catch { notifyApp('无法打开导出文件。', 'error'); }
  };
  $('btnRevealExportFile').onclick = async () => {
    if (!exportCompletedJobId) return;
    try {
      const r = await window.bridge.showExportTask(exportCompletedJobId);
      if (r && !r.ok) notifyApp(r.error || '无法在文件夹中显示导出文件。', 'error');
    } catch { notifyApp('无法在文件夹中显示导出文件。', 'error'); }
  };
  window.bridge.onExportProgress?.((event) => {
    const {id,stage,phase,done,processed,total,percent,phasePercent,detail,indeterminate: unknown} = event;
    if (exportJobId === id && $('exportDialog').open && !$('btnCancelExport').disabled) {
      const runStage = phase || ({ reading: 'messages', parsing: 'parse', writing: 'document', compressing: 'compress' }[stage] || stage);
      const current = Number.isFinite(phasePercent) ? phasePercent : Number.isFinite(percent) ? percent : 0;
      const count = Number.isFinite(processed) ? processed : (done || 0);
      const indeterminate = unknown === true || ((runStage === 'reading' || runStage === 'messages') && !total);
      const label = detail || (runStage === 'messages' ? '正在读取消息' : runStage === 'media' ? '正在处理媒体资源' : runStage === 'compress' ? '正在压缩 ZIP' : runStage === 'parse' ? '正在解析消息内容' : '正在生成档案');
      const progressLabel = indeterminate ? label : `${label} · ${Number.isFinite(phasePercent) ? '本阶段 ' : ''}${current}%`;
      paintExportRunMetrics(event);
      const resource = total ? `${count} / ${total}` : count && (runStage === 'reading' || runStage === 'messages') ? `已读 ${count.toLocaleString('zh-CN')} 条` : '—';
      setExportRunStage(runStage, progressLabel, resource, current);
      $('exportRunProgressBar').classList.toggle('is-indeterminate', indeterminate);
      $('exportRunProgressBar').style.width = indeterminate ? '38%' : `${current}%`;
      $('exportProgressBar').style.width = `${current}%`;
      $('exportProgressLabel').textContent = progressLabel;
      $('exportProgressResource').textContent = resource;
      $('exportNote').textContent = label;
    }
    if (currentPage === 'tasks' && typeof window.refreshExportTasks === 'function') void window.refreshExportTasks(true);
  });
  $('exportForm').onsubmit = async (event) => {
    event.preventDefault();
    const input = exportControlsSafe(), snapshot = exportSnapshot;
    if (!snapshot || !input || exportSaving || $('btnSaveExport').disabled) return;
    const jobId = exportJobId = globalThis.crypto.randomUUID();
    exportCompletedJobId = jobId;
    exportResultPath = '';
    exportSaving = true;
    showExportRun(true);
    paintExportRunMetrics({zip:input.zip});
    setExportRunStage('messages', '正在读取消息', '读取中', 0);
    $('exportRunProgressBar').classList.remove('is-indeterminate');
    const controls = [...$('exportForm').querySelectorAll('input, .choice')].filter((el)=>!el.disabled);
    for (const el of controls) el.disabled = true;
    $('btnSaveExport').disabled = true;
    $('exportNote').textContent = '请选择保存位置…'; $('exportProgressBar').style.width='0%'; $('exportProgressLabel').textContent='等待开始'; $('exportProgressResource').textContent='—';
    let exportResult = null;
    try {
      const { messages, ...source } = snapshot;
      const r = await window.bridge.exportThread({ ...source,...input, ...(input.loadAll === false ? {messages} : {}), jobId });
      exportResult = r;
      exportResultPath = r.outputPath || '';
      if (exportSnapshot !== snapshot) return;
      $('exportNote').textContent = r.ok ? `已保存 ${r.count} 条记录${input.includeMedia ? `，包含 ${r.included} 个附件${r.missing ? `，${r.missing} 个未能包含（见档案清单）` : ''}` : ''}。` : r.canceled ? '已取消，未保存档案。' : r.error;
    } catch { if (exportSnapshot === snapshot) $('exportNote').textContent = '导出失败，请重试。'; }
    finally {
      exportSaving = false; exportJobId = null; $('btnCancelExport').disabled = false;
      for (const el of controls) el.disabled = false;
      if (exportSnapshot === snapshot) {
        $('btnSaveExport').disabled = false;
        $('exportProgressBar').style.width = exportResult?.ok ? '100%' : '0%';
        $('exportProgressLabel').textContent = exportResult?.ok ? '已完成' : '未完成';
        $('exportProgressResource').textContent = exportResult?.ok ? '完成' : '—';
        if (exportResult?.ok) showExportComplete(true, exportResult);
        else setExportRunStage('messages', '导出未完成', '—', 0);
        $('btnCancelExportRun').hidden = true;
        $('btnCloseExportRun').hidden = false;
      }
      refreshExportSummary();
    }
  };
  for (const row of document.querySelectorAll('[data-choice-target]')) {
    for (const button of row.querySelectorAll('.choice')) button.onclick = () => {
      for (const item of row.querySelectorAll('.choice')) {
        item.classList.toggle('active', item === button);
        item.setAttribute('aria-pressed', String(item === button));
      }
      $(row.dataset.choiceTarget).value = button.dataset.value;
      if (workspaceSearchChat && $('workspaceSearchDialog')?.open && row.dataset.choiceTarget === 'workspaceType') {
        void $('workspaceSearchForm').onsubmit({ preventDefault() {} });
      }
    };
  }
  for (const button of document.querySelectorAll('.date-choices .choice')) button.onclick = () => {
    searchDays = Number(button.dataset.days);
    markChoice('.date-choices .choice', button);
    if (workspaceSearchChat && $('workspaceSearchDialog')?.open) {
      void $('workspaceSearchForm').onsubmit({ preventDefault() {} });
    }
  };
  for (const button of document.querySelectorAll('[data-export-days]')) button.onclick = () => {
    exportDays = button.dataset.exportDays === 'custom' ? 'custom' : Number(button.dataset.exportDays);
    markChoice('[data-export-days]', button);
    if (exportDays !== 'custom') $('exportFrom').value = $('exportUntil').value = '';
    if (exportNameAuto && exportSnapshot) $('exportName').value = exportDefaultName(exportSnapshot.title);
    $('exportNote').textContent = exportDays === 0
      ? '导出全部可读取历史'
      : exportDays === 'custom'
        ? '导出自定义时间范围内的记录'
        : `导出最近 ${exportDays} 天的记录`;
    refreshExportSummary();
  };
  for (const button of document.querySelectorAll('.choice')) button.setAttribute('aria-pressed', String(button.classList.contains('active')));
}
