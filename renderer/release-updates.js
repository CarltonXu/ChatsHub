'use strict';
function bindAppUpdates(){
  if(!window.bridge.checkAppUpdate)return;
  const check=$('appUpdateCheck'), notes=$('appUpdateNotes'), download=$('appUpdateDownload'), status=$('appUpdateStatus'), install=$('appUpdateInstall');
  let pending=false, announced='';
  async function refresh(manual=false){
    if(pending)return;
    pending=true;check.disabled=true;
    if(manual)status.textContent='正在检查 GitHub…';
    try{
      const state=await window.bridge.checkAppUpdate(manual);
      if(!state)throw new Error();
      notes.hidden=download.hidden=install.hidden=!state.update;
      const current=`当前版本 v${state.current}`;
      status.textContent=state.status==='unsupported'?`${current} · 请在 macOS arm64 安装版使用更新检查。`
        :state.status==='error'?`${current} · 暂时无法检查 GitHub，请稍后重试。`
        :state.update?`${current} · 新版本 v${state.update.version} 可下载。`
        :`${current} · 暂无可下载的新版本。`;
      if(state.status==='available'&&state.update.version!==announced){
        announced=state.update.version;
        if(!manual)notifyApp(`ChatsHub v${announced} 已发布，可在「设置 → 通用 → 软件更新」下载。`);
      }
    }catch{status.textContent='暂时无法检查更新，请稍后重试。';}
    finally{pending=false;check.disabled=false;}
  }
  const open=kind=>async()=>{
    if(!await window.bridge.openAppUpdate(kind).catch(()=>false))notifyApp('暂时无法打开 GitHub 更新页面。','error');
  };
  check.onclick=()=>void refresh(true);notes.onclick=open('release');download.onclick=open('download');
  setTimeout(()=>void refresh(),15000);
  setInterval(()=>void refresh(),6*60*60*1000);
}
