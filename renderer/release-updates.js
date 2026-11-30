'use strict';
function bindAppUpdates(){
  if(!window.bridge.checkAppUpdate)return;
  const bridge=window.bridge, check=$('appUpdateCheck'), status=$('appUpdateStatus'), nav=$('appUpdateNav'), details=$('appUpdateDetails');
  const modal=$('appUpdateDialog'), primary=$('appUpdateDownload'), later=$('appUpdateLater'), github=$('appUpdateGithub');
  const bar=$('appUpdateProgress'), progress=$('appUpdateProgressArea'), text=$('appUpdateProgressText'), bytes=$('appUpdateBytes');
  let pending=false, opening=false, announced='', feed=null, transfer=null, lastNotesVersion='';
  const mb=n=>`${(n/1048576).toLocaleString('zh-CN',{maximumFractionDigits:1})} MB`;
  const errors={checksum:'安装包校验失败，文件未保留。',size:'文件大小与 GitHub 发布记录不一致。',timeout:'下载超时，请重试。',disk:'无法写入安装包，请检查磁盘空间或权限。',changed:'安装包已被移动或修改，请重新下载。',network:'下载失败，请检查网络后重试。'};
  function paint(){
    const update=feed?.update;
    nav.hidden=details.hidden=!update;
    if(!update){if(modal.open)modal.close();return;}
    const currentTransfer=transfer?.version===update.version?transfer:null;
    const phase=currentTransfer?.status||'idle', active=phase==='downloading'||phase==='verifying';
    nav.title=phase==='ready'?`v${update.version} 已下载`:`有新版本 v${update.version} 可用`;
    nav.setAttribute('aria-label',nav.title);
    details.textContent=active?'查看下载进度':phase==='ready'?'打开更新详情':'查看新版';
    $('appUpdateTitle').textContent=`新版本 v${update.version}`;
    $('appUpdateVersion').textContent=`当前版本 v${feed.current} · macOS Apple Silicon`;
    if(lastNotesVersion!==update.version){
      lastNotesVersion=update.version;
      const notes=$('appUpdateNotes');notes.textContent=update.notes||'此版本没有填写更新说明。';notes.scrollTop=0;
    }
    const received=currentTransfer?.received||0, percent=Math.min(100,Math.floor(received/update.size*100));
    progress.hidden=phase==='idle'&&!!update.checksumUrl;
    bar.hidden=!active;bar.value=percent;
    bytes.hidden=!active;bytes.textContent=`${percent}% · ${mb(received)} / ${mb(update.size)}`;
    const line=phase==='verifying'?'正在校验安装包…':phase==='downloading'?'正在下载更新…':phase==='ready'
      ?'下载并校验完成。打开安装包后，请退出 ChatsHub，再拖入「应用程序」替换旧版。'
      :phase==='error'?(errors[currentTransfer.error]||errors.network):!update.checksumUrl?'该版本未提供校验文件，请从 GitHub 手动下载。':'';
    if(text.textContent!==line)text.textContent=line;
    primary.textContent=phase==='ready'?'打开安装包':active?'正在处理…':phase==='error'?'重试下载':update.checksumUrl?`下载更新 · ${mb(update.size)}`:'从 GitHub 下载';
    primary.disabled=active||opening;
    github.textContent=phase==='error'?'从 GitHub 下载':'在 GitHub 查看';
    later.textContent=active?'后台继续':phase==='ready'?'关闭':'稍后';
  }
  async function refresh(manual=false){
    if(pending)return;
    pending=true;check.disabled=true;
    if(manual)status.textContent='正在检查 GitHub…';
    try{
      const result=await bridge.checkAppUpdate(manual);
      if(!result)throw new Error();
      feed=result;
      // The push event may have advanced the download while this check was pending.
      transfer=transfer||result.download;
      const current=`当前版本 v${feed.current}`;
      status.textContent=feed.status==='unsupported'?`${current} · 请在 macOS arm64 安装版使用更新检查。`
        :feed.status==='error'?`${current} · 暂时无法检查 GitHub，请稍后重试。`
        :feed.update?`${current} · 新版本 v${feed.update.version} 可下载。`
        :`${current} · 暂无可下载的新版本。`;
      paint();
      if(feed.status==='available'&&feed.update.version!==announced){
        announced=feed.update.version;
        if(!manual&&!modal.open)notifyApp(`ChatsHub v${announced} 已发布，点击左侧更新图标查看。`);
      }
    }catch{status.textContent='暂时无法检查更新，请稍后重试。';}
    finally{pending=false;check.disabled=false;}
  }
  const open=kind=>async()=>{
    if(!await bridge.openAppUpdate(kind).catch(()=>false))notifyApp('暂时无法打开更新文件或 GitHub 页面。','error');
  };
  nav.onclick=details.onclick=()=>{if(feed?.update&&!modal.open){paint();modal.showModal();}};
  later.onclick=$('appUpdateClose').onclick=()=>modal.close();
  github.onclick=async()=>open(transfer?.version===feed?.update?.version&&transfer?.status==='error'?'download':'release')();
  primary.onclick=async()=>{
    const update=feed?.update;
    if(!update||opening)return;
    if(!update.checksumUrl)return open('download')();
    if(transfer?.version===update.version&&transfer.status==='ready')return open('installer')();
    opening=true;paint();
    try{
      const result=await bridge.downloadAppUpdate(update.version);
      if(!result)throw new Error();
      transfer=result;
    }catch{transfer={status:'error',version:update.version,error:'network'};}
    finally{opening=false;paint();}
  };
  bridge.onAppUpdateDownload(result=>{transfer=result;paint();});
  check.onclick=()=>void refresh(true);
  setTimeout(()=>void refresh(),15000);
  setInterval(()=>void refresh(),6*60*60*1000);
}
