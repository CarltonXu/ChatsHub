'use strict';

function bindBackupUI(){
  const bridge=window.bridge, dialog=$('backupWizard'), body=$('backupWizardBody'), note=$('backupWizardNote');
  const back=$('backupBack'), next=$('backupNext'), saveOnly=$('backupSaveOnly'), close=$('btnCloseBackupWizard');
  const issueDialog=$('backupIssueDialog'), issueBody=$('backupIssueBody'), issueNote=$('backupIssueNote');
  let issueSeq=0;
  const plans=$('backupPlans'), names={wechat:'微信',whatsapp:'WhatsApp Desktop'}, types={text:'文字',image:'图片',video:'视频',audio:'语音',document:'文档',other:'其他（含表情）'};
  const periods={10:'10 分钟',30:'30 分钟',60:'1 小时',180:'3 小时',480:'8 小时',720:'12 小时',1440:'24 小时'};
  const steps=['归档源','归档范围','保存位置','运行策略','归档预览'];
  const status={done:'已发布',partial:'部分完成',failed:'失败',canceled:'已停止',interrupted:'已中断'};
  let draft=null, step=0, seq=0,busy=false, plansSeq=0, planBusy=false;
  const node=(tag,text,cls)=>{const el=document.createElement(tag);if(text!=null)el.textContent=text;if(cls)el.className=cls;return el;};
  const button=(text,onclick,cls)=>{const b=node('button',text,cls);b.type='button';b.onclick=onclick;return b;};
  const hint=text=>node('p',text,'hint');
  const dateAgo=days=>{const d=new Date();d.setHours(0,0,0,0);d.setDate(d.getDate()-days);return Math.floor(+d/1000);};
  const toDate=ts=>{const d=new Date(ts*1000);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;};
  const label=(title,control)=>{const el=node('label');el.append(node('span',title),control);return el;};
  function select(options,value,onchange){const el=node('select');for(const [v,t] of Object.entries(options))el.append(new Option(t,v));el.value=value;el.onchange=()=>onchange(el.value);return el;}
  function checkbox(text,checked,change){const el=node('input');el.type='checkbox';el.checked=checked;el.onchange=()=>change(el.checked);return label(text,el);}
  function controls(){
    const invalid=step===0?(!draft?.loaded||!draft?.chosen.size):step===1?(!draft?.types.length||!Number.isSafeInteger(draft.from)||draft.from>=Date.now()/1000):step===2?!draft?.directory:step===4?(!draft?.name.trim()||!draft?.ack):false;
    next.disabled=busy||invalid;saveOnly.disabled=next.disabled;saveOnly.hidden=step!==4;back.disabled=busy||step===0;close.disabled=busy;
    next.textContent=step===4?'保存并立即运行':'下一步';
  }
  async function listChats(){
    const token=++seq, original=draft;draft.loaded=false;draft.chats=[];render();note.textContent='正在读取会话…';
    try{const reply=await bridge.backupSource(original.provider);if(draft!==original||token!==seq||!dialog.open)return;
      if(!reply.ok)throw new Error(reply.error);
      original.chats=reply.chats;original.loaded=true;
      const visible=new Set(reply.chats.map(c=>c.id));original.chosen=new Set([...original.chosen].filter(id=>visible.has(id)));
      note.textContent=reply.chats.length?'':'此账号没有可归档的会话。';render();
    }catch(e){if(draft===original&&token===seq)note.textContent=e.message||'暂时无法读取会话。';}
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
  function render(){
    if(!draft)return;
    body.replaceChildren();body.scrollTop=0;
    $('backupWizardStep').textContent=`第 ${step+1} / 5 步 · ${steps[step]}`;
    $('backupWizardTrack').replaceChildren(...steps.map((title,index)=>{
      const item=node('li',null,'backup-step');
      item.dataset.state=index<step?'complete':index===step?'current':'pending';
      if(index===step)item.setAttribute('aria-current','step');
      item.append(node('span',index<step?'✓':String(index+1),'backup-step-number'),node('span',title));
      if(index<step)item.setAttribute('aria-label',`${title}，已完成`);
      return item;
    }));
    switch(step){
      case 0:{
        const source=select(names,draft.provider,value=>{draft.provider=value;draft.chosen.clear();void listChats();});source.disabled=!!draft.id;
        body.append(label('数据源',source),hint('每个计划绑定一个账号。WhatsApp Web 暂不支持自动归档。'));
        const search=node('input');search.type='search';search.placeholder='搜索群聊或联系人';search.setAttribute('aria-label','搜索归档会话');search.value=draft.query;
        const rows=node('div',null,'backup-chat-list'), info=hint(''), bulk=node('div',null,'backup-top backup-source-count');
        const filtered=()=>draft.chats.filter(chat=>{
          const matchesName=chat.name.toLocaleLowerCase().includes(draft.query.trim().toLocaleLowerCase());
          const matchesType=draft.kind==='all'||(draft.kind==='groups'?chat.isGroup:!chat.isGroup);
          return matchesName&&matchesType&&(!draft.selectedOnly||draft.chosen.has(chat.id));
        }).sort((a,b)=>draft.sort==='name'?a.name.localeCompare(b.name,'zh-CN'):(b.lastMessageTime||0)-(a.lastMessageTime||0)||a.name.localeCompare(b.name,'zh-CN'));
        const picked=()=>{info.textContent=`已选 ${draft.chosen.size} / 500 个会话 · 当前 ${filtered().length} 项`;controls();};
        function draw(){
          const matches=filtered();
          rows.replaceChildren();
          for(const isGroup of [true,false]){
            const group=matches.filter(chat=>chat.isGroup===isGroup);
            if(!group.length)continue;
            rows.append(node('h3',`${isGroup?'群聊':'联系人'} · ${group.length}`,'backup-chat-category'));
            for(const chat of group){
              const item=checkbox(chat.name,draft.chosen.has(chat.id),checked=>{
                if(checked&&draft.chosen.size>=500){note.textContent='此计划最多选择 500 个会话。';draw();return;}
                if(checked)draft.chosen.add(chat.id);else draft.chosen.delete(chat.id);
                note.textContent='';
                if(draft.selectedOnly)draw();else picked();
              });
              item.className='backup-chat-row';
              const title=item.firstElementChild;
              title.append(node('small',chat.lastMessageTime?fmtTime(chat.lastMessageTime*1000):'暂无消息时间','hint'));
              rows.append(item);
            }
          }
          if(!matches.length)rows.append(hint(draft.loaded?'没有符合筛选条件的会话。':'待载入会话列表。'));
          picked();
        }
        const filter=node('div',null,'backup-chat-filters');
        filter.append(search,label('类型',select({all:'全部会话',groups:'群聊',people:'联系人'},draft.kind,value=>{draft.kind=value;draw();})),label('排序',select({latest:'最近消息优先',name:'按名称'},draft.sort,value=>{draft.sort=value;draw();})));
        search.oninput=()=>{draft.query=search.value;draw();};
        bulk.append(info,checkbox('只看已选',draft.selectedOnly,value=>{draft.selectedOnly=value;draw();}),button('全选筛选结果',()=>{
          const matches=filtered();
          if(new Set([...draft.chosen,...matches.map(chat=>chat.id)]).size>500){note.textContent='筛选结果超过 500 个，请先缩小范围。';return;}
          for(const chat of matches)draft.chosen.add(chat.id);
          note.textContent='';draw();
        }),button('清空选择',()=>{draft.chosen.clear();note.textContent='';draw();}),button('刷新会话',()=>void listChats()));
        body.append(filter,bulk,rows);draw();break;
      }
      case 1:{
        const range=select({7:'最近 7 天',30:'最近 30 天',90:'最近 90 天',custom:'自定义起始日期',all:'全部本机可读历史'},draft.range,value=>{
          draft.range=value;draft.from=value==='all'?0:value==='custom'?dateAgo(30):dateAgo(Number(value));render();});
        body.append(label('首次历史范围',range),hint('首轮从这里开始回填，后续持续追加新消息；不保证包含手机端完整历史。'));
        if(draft.range==='custom'){
          const date=node('input');date.type='date';date.max=toDate(Math.floor(Date.now()/1000));date.value=Number.isFinite(draft.from)?toDate(draft.from):'';
          date.oninput=()=>{draft.from=Math.floor(new Date(`${date.value}T00:00:00`).getTime()/1000);controls();};body.append(label('起始日期',date));
        }
        body.append(label('归档内容',select({all:'全部类型',text:'仅文本',pictures:'文本与图片',custom:'自定义'},draft.content,value=>{
          draft.content=value;if(value!=='custom'){draft.types=value==='text'?['text']:value==='pictures'?['text','image']:Object.keys(types);draft.media=value!=='text';}render();})));
        if(draft.content==='custom'){
          const group=node('div',null,'backup-type-set');for(const [id,title] of Object.entries(types))group.append(checkbox(title,draft.types.includes(id),checked=>{
            draft.types=checked?[...draft.types,id]:draft.types.filter(t=>t!==id);controls();}));body.append(group);
          body.append(checkbox('尝试保存所选类型的附件原件',draft.media,value=>{draft.media=value;}));
        }
        body.append(hint('部分来源只保留了消息记录。原件不可读取时，档案会标明原因；缩略图不计作原件。'));break;
      }
      case 2:
        body.append(hint(draft.directory||'尚未选择目录'),hint('新计划会在所选目录建立独立的 ChatsHub 文件夹。请选择本机目录或已挂载磁盘。'));
        if(!draft.id)body.append(button('选择归档目录',async()=>{
          busy=true;controls();note.textContent='检查目录写入权限与可用空间…';
          try{const r=await bridge.backupChoose();if(!r.ok)throw new Error(r.error);if(!r.canceled){draft.directory=r.directory;draft.grant=r.grant;draft.available=r.available;}note.textContent='';render();}
          catch(e){note.textContent=e.message||'目录不可用。';}finally{busy=false;controls();}
        }));else body.append(hint('编辑计划不会迁移既有目录。如需换盘，请新建计划。'));
        if(draft.available!=null)body.append(hint(`可用空间约 ${(draft.available/1024**3).toFixed(1)} GiB`));break;
      case 3:
        body.append(label('运行间隔',select(periods,draft.minutes,value=>{draft.minutes=Number(value);})),hint('ChatsHub 运行或驻留菜单栏时按计划执行。睡眠、离线或目录未挂载会等待，恢复后最多补跑一次。'));break;
      case 4:{
        if(!draft.manualName)draft.name=suggestName();
        const name=node('input');name.type='text';name.maxLength=100;name.value=draft.name;name.oninput=()=>{draft.manualName=true;draft.name=name.value;controls();};body.append(label('计划名称',name));
        const card=node('dl',null,'backup-review');
        for(const [key,value] of [
          ['归档来源',names[draft.provider]],['首次历史',draft.from?`${toDate(draft.from)} 起`:'全部本机可读历史'],
          ['内容类型',draft.types.map(t=>types[t]).join('、')],['附件原件',draft.media?'尝试保存可读取的原件':'关闭'],
          ['保存位置',draft.directory],['运行策略',`每 ${periods[draft.minutes]}`],
        ])card.append(node('dt',key),node('dd',value));
        const selection=node('section',null,'backup-review-chats');
        selection.append(node('h3',`已选 ${draft.chosen.size} 个会话`));
        const selected=selectedChats();
        for(const isGroup of [true,false]){
          const chats=selected.filter(chat=>chat.isGroup===isGroup);
          if(!chats.length)continue;
          selection.append(node('h4',isGroup?'群聊':'联系人'));
          const list=node('ul');for(const chat of chats)list.append(node('li',chat.name));selection.append(list);
        }
        body.append(card,selection);
        body.append(hint('档案是明文，获准访问此文件夹的人可以阅读。只读归档不能恢复聊天到微信或 WhatsApp。'));
        if(draft.id)body.append(hint('扩大历史范围或增加类型将补录；修改设置不会删除已经归档的记录。'));
        body.append(checkbox('我了解档案为明文，并确认归档所选会话',draft.ack,value=>{draft.ack=value;controls();}));break;
      }
    }
    controls();
  }
  function open(plan){
    draft={id:plan?.id,provider:plan?.provider||'wechat',chosen:new Set(plan?.chats.map(c=>c.id)||[]),chats:[],loaded:false,query:'',kind:'all',sort:'latest',selectedOnly:false,manualName:!!plan,range:plan?(plan.from?'custom':'all'):'30',from:plan?.from??dateAgo(30),types:plan?.types||Object.keys(types),content:plan?'custom':'all',media:plan?.media??true,minutes:plan?.minutes??60,name:plan?.name||'',directory:plan?.root,ack:false};
    step=0;note.textContent='';$('backupWizardTitle').textContent=plan?'编辑归档计划':'新建自动归档';dialog.showModal();void listChats();
  }
  async function save(run){
    if(busy||next.disabled)return;busy=true;controls();note.textContent='正在保存计划…';
    try{const result=await bridge.backupSave({id:draft.id,provider:draft.provider,name:draft.name,from:draft.from,types:draft.types,media:draft.media,minutes:draft.minutes,chats:[...draft.chosen],grant:draft.grant,ack:draft.ack,run});
      if(!result.ok)throw new Error(result.error);dialog.close();notifyApp(result.queued?'计划已保存，当前任务结束后会开始归档。':'归档计划已保存。');if(run){switchPage('tasks');window.selectBackupTasks?.();}else void refresh();
    }catch(e){note.textContent=e.message||'暂时无法保存。';}finally{busy=false;controls();}
  }
  back.onclick=()=>{if(step>0){step--;note.textContent='';render();}};
  next.onclick=()=>{if(step===4)void save(true);else{step++;note.textContent='';render();}};
  saveOnly.onclick=()=>void save(false);close.onclick=()=>dialog.close();dialog.addEventListener('cancel',e=>{if(busy)e.preventDefault();});
  dialog.addEventListener('close',()=>{draft=null;seq++;});
  async function perform(fn){
    if(planBusy)return;planBusy=true;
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
      const status=result?.ok?`已验证 ${result.messages.toLocaleString('zh-CN')} 条消息，最新 ${newest}；${result.assets} 个附件文件中缺少 ${result.missing} 个、校验失败 ${result.invalid} 个；另有 ${result.unresolved} 条记录的附件未归档。${result.viewerReady?'':' 离线首页缺失。'}${result.chunksMissing?` 缺少 ${result.chunksMissing} 个离线查看分页。`:''}`:result?.error||'未能验证归档。';
      verifications.set(plan.id,status);await refresh();
    }catch{verifications.set(plan.id,'未能验证归档。');await refresh();}
    finally{control.disabled=false;control.textContent='验证归档';}
  }
  async function refresh(){
    const seq=++plansSeq,r=await bridge.backupPlans().catch(()=>null);if(seq!==plansSeq)return;
    $('backupPlanNote').textContent=r?.ok?'':r?.error||'暂时无法读取计划。';if(!r?.ok)return;
    const expanded=new Set([...plans.querySelectorAll('details[data-plan-id][open]')].map(details=>details.dataset.planId));
    const active=document.activeElement, focused=active?.closest('details[data-plan-id]');
    const focusIndex=focused?[...focused.querySelectorAll('summary,button')].indexOf(active):-1;
    const action=(text,fn)=>button(text,()=>void perform(fn),'quiet');
    plans.replaceChildren(...r.plans.map(p=>{
      const row=node('section',null,'card backup-plan'), head=node('div',null,'section-heading'), badge=node('span',r.activePlanId===p.id?'运行中':!p.enabled?'已暂停':p.waiting?'等待条件':'已启用','task-status');
      head.append(node('h3',p.name),badge);row.append(head,hint(`${names[p.provider]} · ${p.chats.length} 个会话 · 每 ${periods[p.minutes]}`),node('p',p.root,'backup-path hint'));
      if(p.waiting&&p.enabled)row.append(hint(p.waiting));
      row.append(hint(`${p.lastAt?`上次：${fmtTime(p.lastAt)} · ${status[p.lastStatus]||p.lastStatus}`:'尚未运行'}${p.enabled&&!p.waiting?` · 下次：${fmtTime(p.nextAt)}`:''}`));
      const a=node('div',null,'actions');
      if(p.publishedAt){
        a.append(action('打开离线档案',()=>bridge.backupOpen({id:p.id})));
        const verify=button('验证归档',()=>void verifyArchive(p,verify),'quiet');a.append(verify);
      }
      if(verifications.has(p.id))row.append(hint(verifications.get(p.id)));
      a.append(action('立即运行',async()=>{const r=await bridge.backupRun(p.id);if(r.ok){switchPage('tasks');window.selectBackupTasks?.();}return r;}),action(p.enabled?'暂停':'恢复',()=>bridge.backupEnable({id:p.id,enabled:!p.enabled})),button('编辑',()=>open(p),'quiet'),action('修复归档',async()=>{const r=await bridge.backupRepair(p.id);if(r.ok){switchPage('tasks');window.selectBackupTasks?.();}return r;}));row.append(a);
      const more=node('details'), summary=node('summary','目录与恢复');
      more.dataset.planId=p.id;more.open=expanded.has(p.id);more.append(summary);
      const extra=node('div',null,'actions');extra.append(action('在 Finder 中打开',()=>bridge.backupOpen({id:p.id,folder:true})),action('从快照恢复',()=>bridge.backupRecover({id:p.id,mode:'restore'})),action('重建缺失目录',()=>bridge.backupRecover({id:p.id,mode:'rebuild'})),action('移除计划',()=>confirm('移除计划并停止后续归档？现有档案会保留。')?bridge.backupRemove(p.id):Promise.resolve({ok:true})));more.append(extra);row.append(more);return row;
    }));
    if(focusIndex>=0){
      const restored=[...plans.querySelectorAll('details[data-plan-id]')].find(details=>details.dataset.planId===focused.dataset.planId);
      restored?.querySelectorAll('summary,button')[focusIndex]?.focus({preventScroll:true});
    }
    if(!r.plans.length)plans.append(hint('还没有归档计划。从选几个重要会话开始。'));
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
