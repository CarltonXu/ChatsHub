'use strict';
function bindAppUpdates(){
  if(!window.bridge.getAppUpdateState)return;
  const bridge=window.bridge, check=$('appUpdateCheck'), status=$('appUpdateStatus'), nav=$('appUpdateNav'), details=$('appUpdateDetails');
  const modal=$('appUpdateDialog'), primary=$('appUpdateDownload'), later=$('appUpdateLater'), github=$('appUpdateGithub');
  const bar=$('appUpdateProgress'), progress=$('appUpdateProgressArea'), text=$('appUpdateProgressText'), bytes=$('appUpdateBytes'), percentText=$('appUpdatePercent');
  let pending=false, opening=false, restarting=false, announced='', feed=null, transfer=null, lastNotesVersion='', restartError='';
  const mb=n=>`${(n/1048576).toLocaleString('zh-CN',{maximumFractionDigits:1})} MB`;
  const errors={checksum:'安装包校验失败，文件未保留。',size:'文件大小与 GitHub 发布记录不一致。',timeout:'下载超时，请重试。',
    disk:'无法写入更新，请检查磁盘空间或权限。',location:'当前安装位置不可写。请先将 ChatsHub 放到可写的「应用程序」目录。',
    image:'无法读取安装包，请重试或在 GitHub 查看该版本。',signature:'新版签名与当前安装不兼容，未替换应用。请在 GitHub 查看安装说明。',
    network:'下载失败，请检查网络后重试。',busy:'还有任务在运行。请等任务结束后再重启。',launch:'未能启动更新程序，当前应用未被替换。请重试。'};
  const restartWarnings={timeout:'上次更新等待退出超时，未替换应用。',swap:'上次更新未能替换应用，请检查安装目录权限。',launch:'上次更新未能打开新版，尝试恢复了原应用。'};
  function paint(){
    const update=feed?.update;
    nav.hidden=details.hidden=!update;
    if(!update){if(modal.open)modal.close();return;}
    const current=transfer?.version===update.version?transfer:null;
    const phase=current?.status||'idle', active=['downloading','verifying','preparing'].includes(phase);
    nav.title=phase==='ready'?`v${update.version} 已就绪，等待重启`:`有新版本 v${update.version} 可用`;
    nav.setAttribute('aria-label',nav.title);
    details.textContent=active?'查看更新进度':phase==='ready'?'查看待重启更新':'查看新版';
    $('appUpdateTitle').textContent=`新版本 v${update.version}`;
    $('appUpdateVersion').textContent=`当前版本 v${feed.current} · macOS Apple Silicon`;
    if(lastNotesVersion!==update.version){
      lastNotesVersion=update.version;
      const notes=$('appUpdateNotes');notes.textContent=update.notes||'此版本没有填写更新说明。';notes.scrollTop=0;
    }
    const received=current?.received||0, percent=Math.min(100,Math.floor(received/update.size*100));
    progress.hidden=phase==='idle'&&!!update.checksumUrl&&!feed.restartWarning;
    bar.hidden=!active&&phase!=='ready';bar.value=percent;
    percentText.hidden=phase!=='downloading';percentText.textContent=`${percent}%`;
    bytes.hidden=phase!=='downloading';bytes.textContent=`${mb(received)} / ${mb(update.size)}`;
    const line=restarting?'正在重启 ChatsHub…':restartError||({downloading:'正在下载更新',verifying:'正在校验下载文件',preparing:'正在验证签名并准备安装',ready:'更新已就绪。重启 ChatsHub 后生效。',error:errors[current?.error]||errors.network})[phase]
      ||restartWarnings[feed.restartWarning]||(!update.checksumUrl?'该版本没有校验文件，无法在应用内安全安装。':'');
    if(text.textContent!==line)text.textContent=line;
    primary.textContent=restarting?'正在重启…':phase==='ready'?'重启并更新':active?'正在准备…':phase==='error'?'重试更新':update.checksumUrl?`下载更新 · ${mb(update.size)}`:'前往 GitHub';
    primary.disabled=active||opening||restarting;
    later.textContent=active?'后台继续':phase==='ready'?'稍后重启':'稍后';
  }
  function showState(result,announce=false){
    if(!result)return;
    feed=result;transfer=result.download||transfer;
    const label=`当前版本 v${feed.current}`;
    status.textContent=feed.status==='unsupported'?`${label} · 安装版支持更新。`:feed.update?`${label} · 可更新到 v${feed.update.version}。`
      :feed.status==='error'?`${label} · 暂时无法连接 GitHub，将自动重试。`:feed.status==='idle'?`${label} · 将自动检查更新。`:`${label} · 已是最新版本。`;
    paint();
    if(announce&&feed.update&&feed.update.version!==announced){
      announced=feed.update.version;
      if(!pending&&!modal.open)notifyApp(`ChatsHub v${announced} 已发布，点击左下角升级图标查看。`);
    }
  }
  function openModal(){if(feed?.update&&!modal.open){paint();modal.showModal();}}
  async function open(kind){
    if(!await bridge.openAppUpdate(kind).catch(()=>false))notifyApp('暂时无法打开 GitHub 页面。','error');
  }
  nav.onclick=details.onclick=openModal;
  later.onclick=$('appUpdateClose').onclick=()=>modal.close();
  github.onclick=()=>void open('release');
  primary.onclick=async()=>{
    const update=feed?.update;
    if(!update||opening||restarting)return;
    if(!update.checksumUrl)return open('download');
    restartError='';
    if(transfer?.version===update.version&&transfer.status==='ready'){
      restarting=true;paint();
      const result=await bridge.restartAppUpdate(update.version).catch(()=>null);
      if(!result?.ok){restarting=false;restartError=errors[result?.error]||errors.launch;paint();}
      return;
    }
    opening=true;paint();
    try{
      const result=await bridge.downloadAppUpdate(update.version);
      if(!result)throw new Error();
      transfer=result;
    }catch{transfer={status:'error',version:update.version,error:'network'};}
    finally{opening=false;paint();}
  };
  check.onclick=async()=>{
    if(pending)return;
    pending=true;check.disabled=true;status.textContent='正在检查 GitHub…';
    try{showState(await bridge.checkAppUpdate(true));if(feed?.update)openModal();}
    catch{status.textContent='暂时无法检查更新，请稍后重试。';}
    finally{pending=false;check.disabled=false;}
  };
  bridge.onAppUpdateDownload(result=>{transfer=result;paint();});
  let gotPush=false;
  bridge.onAppUpdateState(result=>{gotPush=true;showState(result,true);});
  void bridge.getAppUpdateState().then(result=>{if(!gotPush)showState(result,true);}).catch(()=>{});
}
