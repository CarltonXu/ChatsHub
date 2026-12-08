'use strict';

function bindBackupUI(){
  const bridge=window.bridge, dialog=$('backupWizard'), body=$('backupWizardBody'), note=$('backupWizardNote');
  const back=$('backupBack'), next=$('backupNext'), saveOnly=$('backupSaveOnly'), close=$('btnCloseBackupWizard');
  const issueDialog=$('backupIssueDialog'), issueBody=$('backupIssueBody'), issueNote=$('backupIssueNote');
  let issueSeq=0;
  const plans=$('backupPlans');
  const names={wechat:'微信',whatsapp:'WhatsApp Desktop'};
  const sourceMeta={
    wechat:{title:'微信',desc:'读取 Mac 本机微信数据库',icon:'platforms/wechat.png'},
    whatsapp:{title:'WhatsApp Desktop',desc:'读取本地数据库（Web 暂不支持）',icon:'platforms/whatsapp.png'},
  };
  const types={text:'文字',image:'图片',video:'视频',audio:'语音',document:'文档',other:'其他（含表情）'};
  const periods={10:'10 分钟',30:'30 分钟',60:'1 小时',180:'3 小时',480:'8 小时',720:'12 小时',1440:'24 小时'};
  const periodHints={
    10:'适合高频沟通的关键群聊，后台每 10 分钟检查增量更新。',
    30:'较及时地同步最近对话，适合日常活跃工作群。',
    60:'推荐默认频率：兼顾备份及时性与本机能耗。',
    180:'每 3 小时汇总一次增量消息与附件，更省电。',
    480:'适合中低频重要会话，每 8 小时后台增量归档。',
    720:'每日约同步两次，磁盘与后台唤醒频率更低。',
    1440:'每天同步一次，适合长期冷备份与历史留存。',
  };
  const activeFilterOptions={0:'全部活跃度',7:'近 7 天活跃',30:'近 30 天活跃',90:'近 90 天活跃',180:'近半年活跃',365:'近 1 年活跃'};
  const rangeOptions=[['7','最近 7 天'],['30','最近 30 天'],['90','最近 90 天'],['all','全部可读历史'],['custom','自定义日期']];
  const contentOptions=[
    ['all','全部类型','包含文字、图片、视频、语音和文档原件','M4 7l8-4 8 4-8 4-8-4zm0 5l8 4 8-4m-16 5l8 4 8-4'],
    ['pictures','文字与图片','归档聊天文字并保存可读图片原件','M4 5h16v14H4zM8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm11.5 7-5-5-4 4-2-2-5 5'],
    ['text','仅文字','体积最小，适合快速检索和文本存档','M6 4h9l5 5v11H6zM15 4v5h5M9 13h6M9 17h4'],
    ['custom','自定义','自行勾选需要的消息与附件类型','M4 7h6m4 0h6M4 17h8m4 0h4M10 5v4h4V5zm2 10v4h4v-4z'],
  ];
  const makeSvg=(d)=>{
    if(!document.createElementNS)return null;
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('aria-hidden','true');
    const p=document.createElementNS('http://www.w3.org/2000/svg','path');
    p.setAttribute('d',d);
    svg.append(p);
    return svg;
  };
  const steps=['归档源','归档范围','保存位置','运行策略','归档预览'];
  const status={done:'已发布',partial:'部分完成',failed:'失败',canceled:'已停止',interrupted:'已中断'};
  let draft=null, step=0, seq=0, busy=false, plansSeq=0, planBusy=false;
  const node=(tag,text,cls)=>{const el=document.createElement(tag);if(text!=null)el.textContent=text;if(cls)el.className=cls;return el;};
  const button=(text,onclick,cls)=>{const b=node('button',text,cls);b.type='button';b.onclick=onclick;return b;};
  const hint=text=>node('p',text,'hint');
  const dateAgo=days=>{const d=new Date();d.setHours(0,0,0,0);d.setDate(d.getDate()-days);return Math.floor(+d/1000);};
  const toDate=ts=>{const d=new Date(ts*1000);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;};
  const label=(title,control)=>{const el=node('label');el.append(node('span',title),control);return el;};
  function select(options,value,onchange){const el=node('select');for(const [v,t] of Object.entries(options))el.append(new Option(t,v));el.value=value;el.onchange=()=>onchange(el.value);return el;}
  function checkbox(text,checked,change){const el=node('input');el.type='checkbox';el.checked=checked;el.onchange=()=>change(el.checked);return label(text,el);}

  const stepInvalid=idx=>{
    if(!draft)return true;
    if(idx===0)return !draft.loaded||!draft.chosen.size;
    if(idx===1)return !draft.types.length||!Number.isSafeInteger(draft.from)||draft.from>=Date.now()/1000;
    if(idx===2)return !draft.directory;
    if(idx===4)return !draft.name.trim()||!draft.ack;
    return false;
  };
  const maxReachableStep=()=>{
    if(!draft)return 0;
    let limit=0;
    while(limit<4&&!stepInvalid(limit))limit++;
    return limit;
  };
  function controls(){
    const invalid=stepInvalid(step);
    next.disabled=busy||invalid;saveOnly.disabled=next.disabled;saveOnly.hidden=step!==4;back.disabled=busy||step===0;close.disabled=busy;
    next.textContent=step===4?'保存并立即运行':'下一步';
  }

  function rebuildArchivedIndex(targetDraft, plansList){
    const map=new Map();
    for(const p of plansList||[]){
      if(!p||p.id===targetDraft.id||p.provider!==targetDraft.provider)continue;
      for(const c of p.chats||[]){
        if(!c?.id)continue;
        let namesList=map.get(c.id);
        if(!namesList)map.set(c.id,namesList=[]);
        namesList.push(p.name||'其他计划');
      }
    }
    targetDraft.archivedByOther=map;
    for(const id of [...targetDraft.chosen])if(map.has(id))targetDraft.chosen.delete(id);
  }

  async function listChats(){
    const token=++seq, original=draft;original.loaded=false;original.loadError='';original.chats=[];render();note.textContent='正在读取会话…';
    try{
      const [reply,plansReply]=await Promise.all([
        bridge.backupSource(original.provider),
        bridge.backupPlans().catch(()=>null),
      ]);
      if(draft!==original||token!==seq||!dialog.open)return;
      if(plansReply?.ok)original.allPlans=plansReply.plans||[];
      rebuildArchivedIndex(original,original.allPlans);
      if(!reply.ok)throw new Error(reply.error);
      original.chats=reply.chats;original.loaded=true;
      const visible=new Set(reply.chats.map(c=>c.id));
      original.chosen=new Set([...original.chosen].filter(id=>visible.has(id)&&!original.archivedByOther.has(id)));
      note.textContent=reply.chats.length?'':'此账号没有可归档的会话。';
      render();
    }catch(e){
      if(draft===original&&token===seq){
        original.loadError=e.message||'暂时无法读取会话。';
        note.textContent=original.loadError;
        render();
      }
    }
  }

  function selectedChats(){return draft.chats.filter(chat=>draft.chosen.has(chat.id));}
  function suggestName(){
    const selected=selectedChats();
    if(selected.length===1)return `${selected[0].name.slice(0,90)} · 归档`;
    if(!selected.length)return '';
    const groups=selected.filter(chat=>chat.isGroup).length;
    const people=selected.length-groups;
    const scope=[groups?`${groups} 个群聊`:'',people?`${people} 个联系人`:''].filter(Boolean).join(' + ');
    return `${names[draft.provider]} · ${scope} · 归档`;
  }

  function applyChatAvatar(el,chat){
    let url=chat.avatarUrls||chat.avatarUrl||null;
    if(!url&&draft?.provider==='whatsapp'&&typeof window.lookupWaChatAvatar==='function')url=window.lookupWaChatAvatar(chat.id);
    else if(!url&&draft?.provider==='wechat'&&typeof window.lookupWxChatAvatar==='function')url=window.lookupWxChatAvatar(chat.id);
    if(typeof window.setAvatar==='function')window.setAvatar(el,chat.name||chat.id,url,!!chat.isGroup,chat.id||chat.name);
    else el.textContent=(chat.name||chat.id||'·').trim().charAt(0).toUpperCase()||'·';
  }

  function render(){
    if(!draft)return;
    body.replaceChildren();body.scrollTop=0;
    dialog.classList?.toggle?.('is-chat-step',step===0);
    body.classList?.toggle?.('is-chat-step',step===0);
    const reachable=maxReachableStep();
    $('backupWizardStep').textContent=`第 ${step+1} / 5 步 · ${steps[step]}`;
    $('backupWizardTrack').replaceChildren(...steps.map((title,index)=>{
      const item=node('li',null,'backup-step');
      const state=index<step?'complete':index===step?'current':'pending';
      item.dataset.state=state;
      const stepBtn=node('button',null,'backup-step-btn');
      stepBtn.type='button';
      const canJump=!busy&&(index<=step||index<=reachable);
      stepBtn.disabled=!canJump;
      if(index===step)stepBtn.setAttribute('aria-current','step');
      if(index<step)stepBtn.setAttribute('aria-label',`${title}，已完成，点击返回此步`);
      stepBtn.append(node('span',index<step?'✓':String(index+1),'backup-step-number'),node('span',title,'backup-step-label'));
      stepBtn.onclick=()=>{if(!busy&&index!==step&&index<=maxReachableStep()){step=index;note.textContent='';render();}};
      item.append(stepBtn);
      return item;
    }));

    switch(step){
      case 0:{
        const sourceSection=node('section',null,'backup-step-block backup-source-block');
        const sourceHead=node('div',null,'backup-source-block-head');
        sourceHead.append(node('h3','归档数据源','backup-block-title'),hint(draft.id?'编辑计划不可更换数据源':'按本机账号分别建立，WhatsApp Web 暂不支持'));
        const sourceGrid=node('div',null,'backup-source-cards');
        for(const [key,meta] of Object.entries(sourceMeta)){
          const card=node('button',null,'backup-source-card');
          card.type='button';
          card.setAttribute('aria-pressed',String(draft.provider===key));
          card.disabled=!!draft.id;
          const img=node('img');img.src=meta.icon;img.alt='';
          const copy=node('span',null,'backup-source-copy');
          copy.append(node('strong',meta.title),node('small',meta.desc));
          card.append(img,copy);
          if(draft.provider===key)card.append(node('span','已选','backup-source-check'));
          card.onclick=()=>{if(!draft.id&&draft.provider!==key){draft.provider=key;draft.chosen.clear();rebuildArchivedIndex(draft,draft.allPlans);note.textContent='';void listChats();}};
          sourceGrid.append(card);
        }
        sourceSection.append(sourceHead,sourceGrid);
        body.append(sourceSection);

        const chatSection=node('section',null,'backup-step-block backup-step-chat-section');
        const search=node('input');search.type='search';search.placeholder='搜索群聊或联系人名称';search.setAttribute('aria-label','搜索归档会话');search.value=draft.query;
        const rows=node('div',null,'backup-chat-list'), info=node('span','','backup-picked-count'), bulk=node('div',null,'backup-source-bar');
        const archived=chat=>draft.archivedByOther?.get(chat.id)||null;
        const filtered=()=>{
          const cutoff=draft.activeDays>0?(Math.floor(Date.now()/1000)-draft.activeDays*86400):0;
          const q=draft.query.trim().toLocaleLowerCase();
          return draft.chats.filter(chat=>{
            if(q&&!chat.name.toLocaleLowerCase().includes(q))return false;
            if(draft.kind==='groups'&&!chat.isGroup)return false;
            if(draft.kind==='people'&&chat.isGroup)return false;
            if(cutoff&&(!chat.lastMessageTime||chat.lastMessageTime<cutoff))return false;
            if(draft.hideArchived&&archived(chat))return false;
            if(draft.selectedOnly&&!draft.chosen.has(chat.id))return false;
            return true;
          }).sort((a,b)=>draft.sort==='name'?a.name.localeCompare(b.name,'zh-CN'):(b.lastMessageTime||0)-(a.lastMessageTime||0)||a.name.localeCompare(b.name,'zh-CN'));
        };
        let fillTopBtn, currentMatches = [], selectableCount = 0, selectedGroups = 0, page = 0;
        const pageSize = 80;
        const picked=()=>{
          const remaining=Math.max(0,500-draft.chosen.size);
          info.textContent=`已选 ${draft.chosen.size} / 500（群 ${selectedGroups} · 联系人 ${draft.chosen.size-selectedGroups}）· 当前 ${currentMatches.length} 项`;
          if(fillTopBtn){
            if(!selectableCount||remaining===0){
              fillTopBtn.textContent=remaining===0?'已达 500 上限':'全选当前结果';
              fillTopBtn.disabled=true;
            }else if(selectableCount<=remaining){
              fillTopBtn.textContent=`全选当前 (${selectableCount})`;
              fillTopBtn.disabled=false;
            }else{
              fillTopBtn.textContent=`按排序选满 ${remaining} 项`;
              fillTopBtn.disabled=false;
            }
          }
          controls();
        };
        function draw(resetPage=true){
          if(resetPage){
            page=0;
            currentMatches=filtered();
            selectableCount=currentMatches.filter(chat=>!archived(chat)&&!draft.chosen.has(chat.id)).length;
            selectedGroups=selectedChats().filter(chat=>chat.isGroup).length;
          }
          const ordered=[...currentMatches.filter(chat=>chat.isGroup),...currentMatches.filter(chat=>!chat.isGroup)];
          const matches=ordered.slice(page*pageSize,(page+1)*pageSize);
          rows.replaceChildren();
          if(!draft.loaded&&!draft.loadError){
            rows.append(node('div','正在从本机读取可用会话列表…','backup-chat-empty hint'));
            picked();return;
          }
          if(draft.loadError){
            const errBox=node('div',null,'backup-chat-empty');
            errBox.append(node('p',draft.loadError,'err-text'),button('重新读取',()=>void listChats(),'primary'));
            rows.append(errBox);picked();return;
          }
          for(const isGroup of [true,false]){
            const group=matches.filter(chat=>chat.isGroup===isGroup);
            if(!group.length)continue;
            rows.append(node('h3',`${isGroup?'群聊':'联系人'} · ${group.length}`,'backup-chat-category'));
            for(const chat of group){
              const lockPlans=archived(chat);
              const isLocked=!!lockPlans?.length;
              const checked=!isLocked&&draft.chosen.has(chat.id);
              const item=node('label',null,`backup-chat-row${checked?' is-selected':''}${isLocked?' is-archived':''}`);
              const box=node('input');box.type='checkbox';box.checked=checked;box.disabled=isLocked;
              box.onchange=()=>{
                if(isLocked){box.checked=false;return;}
                if(box.checked&&draft.chosen.size>=500){box.checked=false;note.textContent='此计划最多选择 500 个会话。';return;}
                if(box.checked)draft.chosen.add(chat.id);else draft.chosen.delete(chat.id);
                const delta=box.checked?1:-1;
                selectableCount-=delta;
                if(chat.isGroup)selectedGroups+=delta;
                item.classList?.toggle?.('is-selected',box.checked);
                note.textContent='';
                if(draft.selectedOnly){
                  currentMatches=currentMatches.filter(candidate=>candidate.id!==chat.id);
                  selectableCount=0;
                  page=Math.min(page,Math.max(0,Math.ceil(currentMatches.length/pageSize)-1));
                  draw(false);
                }else picked();
              };
              const avatar=node('span',null,'backup-chat-avatar');avatar.setAttribute('aria-hidden','true');
              applyChatAvatar(avatar,chat);
              const title=node('span',null,'backup-chat-copy');
              title.append(node('strong',chat.name),node('small',`${chat.isGroup?'群聊':'单聊'} · ${chat.lastMessageTime?fmtTime(chat.lastMessageTime*1000):'暂无消息时间'}`,'hint'));
              item.append(box,avatar,title);
              if(isLocked){
                const planLabel=lockPlans.length>1?`已在「${lockPlans[0]}」等 ${lockPlans.length} 个计划归档`:`已在「${lockPlans[0]}」归档`;
                const lockBadge=node('span',planLabel,'backup-chat-archived-tag');
                lockBadge.title=lockPlans.join('、');
                item.title=`此会话${planLabel}，不能重复加入新计划`;
                item.append(lockBadge);
              }
              rows.append(item);
            }
          }
          if(!matches.length)rows.append(node('div',draft.hideArchived?'当前筛选下没有未归档的会话。':'没有符合筛选条件的会话。','backup-chat-empty hint'));
          if(ordered.length>pageSize){
            const pages=Math.ceil(ordered.length/pageSize), nav=node('div',null,'backup-source-actions');
            const prev=button('上一页',()=>{if(page>0){page--;draw(false);rows.scrollTop=0;}});
            const nextPage=button('下一页',()=>{if(page+1<pages){page++;draw(false);rows.scrollTop=0;}});
            prev.disabled=page===0;nextPage.disabled=page+1===pages;
            nav.append(prev,node('span',`第 ${page+1} / ${pages} 页`,'hint'),nextPage);
            rows.append(nav);
          }
          picked();
        }
        const filter=node('div',null,'backup-chat-filters');
        filter.append(
          search,
          label('类型',select({all:'全部',groups:'群聊',people:'联系人'},draft.kind,value=>{draft.kind=value;draw();})),
          label('活跃度',select(activeFilterOptions,String(draft.activeDays),value=>{draft.activeDays=Number(value);draw();})),
          label('排序',select({latest:'最近活跃',name:'按名称'},draft.sort,value=>{draft.sort=value;draw();})),
        );
        let searchTimer;
        search.oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>{draft.query=search.value;draw();},120);};
        const hideArchBtn=button('隐藏已归档',()=>{draft.hideArchived=!draft.hideArchived;hideArchBtn.setAttribute('aria-pressed',String(draft.hideArchived));hideArchBtn.classList?.toggle?.('active',draft.hideArchived);draw();},`choice${draft.hideArchived?' active':''}`);
        hideArchBtn.setAttribute('aria-pressed',String(draft.hideArchived));
        const onlyBtn=button('只看已选',()=>{draft.selectedOnly=!draft.selectedOnly;onlyBtn.setAttribute('aria-pressed',String(draft.selectedOnly));onlyBtn.classList?.toggle?.('active',draft.selectedOnly);draw();},`choice${draft.selectedOnly?' active':''}`);
        onlyBtn.setAttribute('aria-pressed',String(draft.selectedOnly));
        fillTopBtn=button('全选当前结果',()=>{
          const matches=currentMatches.filter(c=>!archived(c)&&!draft.chosen.has(c.id));
          const remaining=Math.max(0,500-draft.chosen.size);
          if(!matches.length||remaining<=0)return;
          const taking=matches.slice(0,remaining);
          for(const chat of taking)draft.chosen.add(chat.id);
          note.textContent=matches.length>remaining
            ? `已按当前排序自动选入前 ${taking.length} 个未归档会话（达到 500 个上限，另有 ${matches.length-taking.length} 个未选）。`
            : `已选入当前筛选中的 ${taking.length} 个会话。`;
          draw();
        });
        const bulkActions=node('div',null,'backup-source-actions');
        bulkActions.append(hideArchBtn,onlyBtn,fillTopBtn,button('清空选择',()=>{draft.chosen.clear();note.textContent='';draw();}),button('刷新',()=>void listChats(),'quiet'));
        bulk.append(info,bulkActions);
        chatSection.append(filter,bulk,rows);
        body.append(chatSection);draw();break;
      }
      case 1:{
        const rangeBlock=node('section',null,'backup-step-block');
        rangeBlock.append(node('h3','首次历史范围','backup-block-title'));
        const rangeRow=node('div',null,'choice-row');
        for(const [val,text] of rangeOptions){
          const pill=button(text,()=>{
            draft.range=val;
            draft.from=val==='all'?0:val==='custom'?dateAgo(30):dateAgo(Number(val));
            render();
          },`choice${draft.range===val?' active':''}`);
          pill.setAttribute('aria-pressed',String(draft.range===val));
          rangeRow.append(pill);
        }
        rangeBlock.append(rangeRow,hint('首轮从所选起始日期回填历史，后续只增量追加新消息；不包含设备端未同步的历史。'));
        if(draft.range==='custom'){
          const date=node('input');date.type='date';date.max=toDate(Math.floor(Date.now()/1000));date.value=Number.isFinite(draft.from)?toDate(draft.from):'';
          date.oninput=()=>{draft.from=Math.floor(new Date(`${date.value}T00:00:00`).getTime()/1000);controls();};
          const dateBox=node('div',null,'backup-date-box');dateBox.append(label('起始日期',date));
          rangeBlock.append(dateBox);
        }

        const contentBlock=node('section',null,'backup-step-block');
        contentBlock.append(node('h3','归档内容','backup-block-title'));
        const contentGrid=node('div',null,'backup-content-cards');
        for(const [val,title,desc,iconPath] of contentOptions){
          const card=node('button',null,'backup-content-card');
          card.type='button';
          card.setAttribute('aria-pressed',String(draft.content===val));
          const iconWrap=node('span',null,'backup-content-icon');
          iconWrap.setAttribute('aria-hidden','true');
          const icon=makeSvg(iconPath);
          if(icon)iconWrap.append(icon);
          const copy=node('span',null,'backup-content-copy');
          copy.append(node('strong',title),node('small',desc));
          card.append(iconWrap,copy);
          card.onclick=()=>{
            draft.content=val;
            if(val!=='custom'){draft.types=val==='text'?['text']:val==='pictures'?['text','image']:Object.keys(types);draft.media=val!=='text';}
            render();
          };
          contentGrid.append(card);
        }
        contentBlock.append(contentGrid);
        if(draft.content==='custom'){
          const customBox=node('div',null,'backup-custom-types');
          const group=node('div',null,'choice-row');
          for(const [id,title] of Object.entries(types)){
            const active=draft.types.includes(id);
            const pill=button(title,()=>{
              draft.types=draft.types.includes(id)?draft.types.filter(t=>t!==id):[...draft.types,id];
              render();
            },`choice${active?' active':''}`);
            pill.setAttribute('aria-pressed',String(active));
            group.append(pill);
          }
          customBox.append(group,checkbox('尝试保存所选类型的附件原件',draft.media,value=>{draft.media=value;}));
          contentBlock.append(customBox);
        }
        contentBlock.append(hint('部分来源只保留消息记录；原件缺失时档案会标明原因，缩略图不计作原件。'));
        body.append(rangeBlock,contentBlock);break;
      }
      case 2:{
        const dirBlock=node('section',null,'backup-step-block');
        dirBlock.append(node('h3','离线档案保存位置','backup-block-title'));
        const dirCard=node('div',null,'backup-dir-card');
        const dirPath=node('code',draft.directory||'尚未选择保存目录',draft.directory?'backup-dir-path':'backup-dir-path is-empty');
        const metaRow=node('div',null,'backup-dir-meta');
        if(draft.available!=null)metaRow.append(node('span',`可用空间约 ${(draft.available/1024**3).toFixed(1)} GiB`,'model-badge'));
        if(!draft.id){
          const pickBtn=button(draft.directory?'更换目录':'选择归档目录',async()=>{
            busy=true;controls();note.textContent='检查目录写入权限与可用空间…';
            try{
              const r=await bridge.backupChoose();if(!r.ok)throw new Error(r.error);
              if(!r.canceled){draft.directory=r.directory;draft.grant=r.grant;draft.available=r.available;}
              note.textContent='';render();
            }catch(e){note.textContent=e.message||'目录不可用。';}finally{busy=false;controls();}
          },draft.directory?'':'primary');
          metaRow.append(pickBtn);
        }
        dirCard.append(dirPath,metaRow);
        dirBlock.append(dirCard,hint(draft.id?'编辑已有计划不会迁移既有目录。如需更换磁盘或路径，请新建归档计划。':'新计划会在所选目录内创建独立的 ChatsHub 离线档案目录。建议选择本地硬盘或常驻外接磁盘。'));
        body.append(dirBlock);break;
      }
      case 3:{
        const policyBlock=node('section',null,'backup-step-block');
        policyBlock.append(node('h3','自动运行频率','backup-block-title'));
        const periodStrip=node('div',null,'backup-period-strip');
        periodStrip.setAttribute('role','group');
        periodStrip.setAttribute('aria-label','自动运行间隔');
        for(const [mins,labelText] of Object.entries(periods)){
          const num=Number(mins), selected=draft.minutes===num;
          const pill=button(labelText,()=>{draft.minutes=num;render();},'backup-period-pill');
          pill.setAttribute('aria-pressed',String(selected));
          periodStrip.append(pill);
        }
        const detailCard=node('div',null,'backup-period-detail');
        detailCard.append(
          node('strong',`当前频率：每 ${periods[draft.minutes]}${draft.minutes===60?'（推荐）':''}`),
          hint(periodHints[draft.minutes]||'按选定间隔在后台自动同步新增内容。'),
        );
        policyBlock.append(periodStrip,detailCard,hint('只要 ChatsHub 正在运行或驻留于系统托盘，就会按周期自动增量归档。电脑休眠、源端离线或外接磁盘未挂载时会自动等待，恢复后最多补跑一次。'));
        body.append(policyBlock);break;
      }
      case 4:{
        if(!draft.manualName)draft.name=suggestName();
        const name=node('input');name.type='text';name.maxLength=100;name.value=draft.name;name.oninput=()=>{draft.manualName=true;draft.name=name.value;controls();};
        const nameBlock=node('section',null,'backup-step-block');
        nameBlock.append(label('计划名称',name));
        const card=node('dl',null,'backup-review');
        for(const [key,value] of [
          ['归档来源',names[draft.provider]],['首次历史',draft.from?`${toDate(draft.from)} 起`:'全部本机可读历史'],
          ['内容类型',draft.types.map(t=>types[t]).join('、')],['附件原件',draft.media?'尝试保存可读取的原件':'关闭'],
          ['保存位置',draft.directory],['运行策略',`每 ${periods[draft.minutes]}`],
        ])card.append(node('dt',key),node('dd',value));
        const selection=node('section',null,'backup-review-chats');
        selection.append(node('h3',`已选 ${draft.chosen.size} 个会话`));
        const selected=selectedChats();
        const previewLimit=draft.showAllChats?selected.length:12;
        const shown=selected.slice(0,previewLimit);
        for(const isGroup of [true,false]){
          const chats=shown.filter(chat=>chat.isGroup===isGroup);
          if(!chats.length)continue;
          selection.append(node('h4',isGroup?'群聊':'联系人'));
          const list=node('ul');for(const chat of chats)list.append(node('li',chat.name));selection.append(list);
        }
        if(selected.length>12){
          selection.append(button(draft.showAllChats?'收起会话列表':`展开其余 ${selected.length-12} 个会话`,()=>{draft.showAllChats=!draft.showAllChats;render();},'quiet'));
        }
        body.append(nameBlock,card,selection);
        body.append(hint('离线档案为明文格式，获准访问该目录的人均可阅读；只读归档不会写回微信或 WhatsApp。'));
        if(draft.id)body.append(hint('扩大历史范围或新增内容类型将自动补录；修改计划不会删除已归档的记录。'));
        if(!draft.id)body.append(checkbox('我了解离线档案为明文保存，并确认归档所选会话',draft.ack,value=>{draft.ack=value;controls();}));
        break;
      }
    }
    controls();
  }

  function open(plan){
    draft={id:plan?.id,provider:plan?.provider||'wechat',chosen:new Set(plan?.chats.map(c=>c.id)||[]),chats:[],allPlans:[],archivedByOther:new Map(),loaded:false,loadError:'',query:'',kind:'all',activeDays:0,sort:'latest',hideArchived:false,selectedOnly:false,showAllChats:false,manualName:!!plan,range:plan?(plan.from?'custom':'all'):'30',from:plan?.from??dateAgo(30),types:plan?.types||Object.keys(types),content:plan?'custom':'all',media:plan?.media??true,minutes:plan?.minutes??60,name:plan?.name||'',directory:plan?.root,ack:!!plan};
    step=0;note.textContent='';$('backupWizardTitle').textContent=plan?'编辑归档计划':'新建自动归档';dialog.showModal();void listChats();
  }

  async function save(run){
    if(busy||next.disabled)return;busy=true;controls();note.textContent='正在保存计划…';
    try{
      const result=await bridge.backupSave({id:draft.id,provider:draft.provider,name:draft.name,from:draft.from,types:draft.types,media:draft.media,minutes:draft.minutes,chats:[...draft.chosen],grant:draft.grant,ack:draft.ack,run});
      if(!result.ok)throw new Error(result.error);dialog.close();notifyApp(result.queued?'计划已保存，当前任务结束后会开始归档。':'归档计划已保存。');if(run){switchPage('tasks');window.selectBackupTasks?.();}else void refresh();
    }catch(e){note.textContent=e.message||'暂时无法保存。';}finally{busy=false;controls();}
  }

  back.onclick=()=>{if(step>0){step--;note.textContent='';render();}};
  next.onclick=()=>{if(step===4)void save(true);else{step++;note.textContent='';render();}};
  saveOnly.onclick=()=>void save(false);close.onclick=()=>dialog.close();dialog.addEventListener('cancel',e=>{if(busy)e.preventDefault();});
  dialog.addEventListener('close',()=>{draft=null;seq++;});

  async function perform(fn){
    if(planBusy){notifyApp('上一个归档操作正在执行，请稍候。');return;}
    planBusy=true;
    const buttons=[...plans.querySelectorAll('button')];
    for(const b of buttons)b.disabled=true;
    try{const r=await fn();if(!r?.ok)throw new Error(r?.error||'操作未完成。');}
    catch(e){notifyApp(e.message,'error');}finally{planBusy=false;void refresh();}
  }

  const verifications=new Map();
  async function verifyArchive(plan,control){
    if(control.disabled)return;
    control.disabled=true;control.textContent='正在验证…';
    try{
      const result=await bridge.backupVerify(plan.id);
      const newest=result?.newest?fmtTime(result.newest*1000):'—';
      const line=result?.ok?`已验证 ${result.messages.toLocaleString('zh-CN')} 条消息，最新 ${newest}；${result.assets} 个附件文件中缺少 ${result.missing} 个、校验失败 ${result.invalid} 个；另有 ${result.unresolved} 条记录的附件未归档。${result.viewerReady?'':' 离线首页缺失。'}${result.chunksMissing?` 缺少 ${result.chunksMissing} 个离线查看分页。`:''}`:result?.error||'未能验证归档。';
      verifications.set(plan.id,line);await refresh();
    }catch{verifications.set(plan.id,'未能验证归档。');await refresh();}
    finally{control.disabled=false;control.textContent='验证归档';}
  }

  async function refresh(){
    const seq=++plansSeq,r=await bridge.backupPlans().catch(()=>null);if(seq!==plansSeq)return;
    $('backupPlanNote').textContent=r?.ok?'':r?.error||'暂时无法读取计划。';if(!r?.ok)return;
    const expanded=new Set([...plans.querySelectorAll('details[data-plan-id][open]')].map(details=>details.dataset.planId));
    const active=document.activeElement, focused=active?.closest('details[data-plan-id]');
    const focusIndex=focused?[...focused.querySelectorAll('summary,button')].indexOf(active):-1;
    const action=(text,fn,cls='')=>button(text,()=>void perform(fn),cls);

    plans.replaceChildren(...r.plans.map(p=>{
      const row=node('section',null,'settings-card backup-plan'), head=node('div',null,'section-heading');
      const stateKey=r.activePlanId===p.id?'running':!p.enabled?'paused':p.waiting?'waiting':'enabled';
      const stateLabel=stateKey==='running'?'运行中':stateKey==='paused'?'已暂停':stateKey==='waiting'?'等待条件':'已启用';
      const badge=node('span',stateLabel,'task-status');
      badge.dataset.status=stateKey;
      head.append(node('h3',p.name),badge);

      const meta=node('div',null,'backup-plan-meta');
      meta.append(
        node('span',names[p.provider],'model-badge'),
        node('span',`${p.chats.length} 个会话`,'model-badge'),
        node('span',`每 ${periods[p.minutes]}`,'model-badge'),
      );
      const pathLine=node('code',p.root,'backup-path');
      const scheduleText=`${p.lastAt?`上次：${fmtTime(p.lastAt)} · ${status[p.lastStatus]||p.lastStatus}`:'尚未运行'}${p.enabled&&!p.waiting?` · 下次：${fmtTime(p.nextAt)}`:''}`;
      row.append(head,meta,pathLine);
      if(p.waiting&&p.enabled)row.append(node('p',p.waiting,'hint backup-wait-note'));
      row.append(hint(scheduleText));
      if(verifications.has(p.id))row.append(node('p',verifications.get(p.id),'hint backup-verify-note'));

      const a=node('div',null,'actions');
      if(p.publishedAt){
        a.append(action('打开离线档案',()=>bridge.backupOpen({id:p.id}),'primary'));
        const verify=button('验证归档',()=>void verifyArchive(p,verify));a.append(verify);
      }
      a.append(
        action('立即运行',async()=>{const r=await bridge.backupRun(p.id);if(r.ok){switchPage('tasks');window.selectBackupTasks?.();}return r;}),
        action(p.enabled?'暂停':'恢复',()=>bridge.backupEnable({id:p.id,enabled:!p.enabled})),
        button('编辑',()=>open(p)),
        action('修复归档',async()=>{const r=await bridge.backupRepair(p.id);if(r.ok){switchPage('tasks');window.selectBackupTasks?.();}return r;},'quiet'),
      );
      row.append(a);

      const more=node('details'), summary=node('summary','目录与恢复');
      more.dataset.planId=p.id;more.open=expanded.has(p.id);more.append(summary);
      const extra=node('div',null,'actions');
      extra.append(
        action('在文件夹中打开',()=>bridge.backupOpen({id:p.id,folder:true})),
        action('从快照恢复',()=>bridge.backupRecover({id:p.id,mode:'restore'})),
        action('重建缺失目录',()=>bridge.backupRecover({id:p.id,mode:'rebuild'})),
        action('移除计划',async()=>{
          if(!await confirmAction({title:'移除归档计划',message:'移除计划并停止后续归档？',detail:'现有档案会保留。',confirmText:'移除计划',danger:true}))return {ok:true};
          const r=await bridge.backupRemove(p.id);if(r?.ok)verifications.delete(p.id);return r;
        },'danger'),
      );
      more.append(extra);row.append(more);return row;
    }));

    if(focusIndex>=0){
      const restored=[...plans.querySelectorAll('details[data-plan-id]')].find(details=>details.dataset.planId===focused.dataset.planId);
      restored?.querySelectorAll('summary,button')[focusIndex]?.focus({preventScroll:true});
    }
    if(!r.plans.length){
      const empty=node('div',null,'settings-card backup-empty-card');
      empty.append(node('strong','还没有自动归档计划'),hint('创建后可定时增量备份微信或 WhatsApp Desktop 的重要群聊与联系人，断开连接也能用浏览器离线查看。'),button('立即新建归档计划',()=>open(),'primary'));
      plans.append(empty);
    }
  }

  window.openBackupIssues=(taskId,chat)=>{
    let offset=0;
    const previous=$('backupIssuePrev'), next=$('backupIssueNext');
    $('backupIssueTitle').textContent=`未归档明细 · ${chat.name}`;
    issueDialog.showModal();
    async function load(){
      const sequence=++issueSeq;
      previous.disabled=next.disabled=true;
      issueBody.replaceChildren();issueBody.scrollTop=0;issueNote.textContent='正在读取明细…';
      try{
        const result=await bridge.backupIssues({taskId,chatId:chat.id,offset});
        if(sequence!==issueSeq||!issueDialog.open)return;
        if(!result.ok)throw new Error(result.error);
        for(const item of result.records){
          const row=node('article',null,'backup-child');
          row.append(node('strong',`${types[item.category]||'附件'} · ${item.sender||'未知发送人'}`),hint(item.timestamp?fmtTime(item.timestamp*1000):'时间未知'));
          if(item.text)row.append(node('p',item.text));
          row.append(node('p',item.reason,'err-text'));issueBody.append(row);
        }
        if(!result.records.length)issueBody.append(hint('此页没有仍缺失的附件。'));
        issueNote.textContent=`第 ${offset/25+1} 页`;
        previous.disabled=offset===0;next.disabled=!result.more;
      }catch(e){if(sequence===issueSeq&&issueDialog.open){issueNote.textContent=e.message;previous.disabled=offset===0;}}
    }
    previous.onclick=()=>{offset-=25;void load();};
    next.onclick=()=>{offset+=25;void load();};
    void load();
  };
  issueDialog.addEventListener('close',()=>{issueSeq++;issueBody.replaceChildren();});
  $('btnNewBackup').onclick=()=>open();$('btnBackupTasks').onclick=()=>{switchPage('tasks');window.selectBackupTasks?.();};
  window.refreshBackupPlans=refresh;
  bridge.onBackupChange(()=>{
    if(currentPage==='tasks')void window.refreshBackupTasks?.();
    if(currentPage==='settings'&&!$('backupPlans').closest('[data-settings-panel]').hidden)void refresh();
  });
}
