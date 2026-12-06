'use strict';

const repo='CarltonXu/ChatsHub';
const api=`https://api.github.com/repos/${repo}/releases?per_page=100`;
const downloads=`https://github.com/${repo}/releases`;
const maxDmgBytes=512*1024*1024;
const versionParts=value=>{
  const match=typeof value==='string'&&/^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.exec(value);
  return match?match.slice(1).map(Number):null;
};
const compare=(a,b)=>a[0]-b[0]||a[1]-b[1]||a[2]-b[2];

function updateAssetCandidates(label, { platform = process.platform, arch = process.arch } = {}) {
  if (platform === 'win32') {
    return [
      `ChatsHub-${label}-${arch}.exe`,
      `chatshub-${label}-${arch}.exe`,
      `ChatsHub-Setup-${label}-${arch}.exe`,
      `ChatsHub-Setup-${label}.exe`,
      `chatshub-${label}-win-${arch}.exe`,
      `chatshub-${label}-win-${arch}.zip`,
    ];
  }
  return [`chatshub-${label}-${arch}.dmg`, `ChatsHub-${label}-${arch}.dmg`];
}

function findUpdate(releases, current, target = {}) {
  const installed=versionParts(current);
  if(!installed||!Array.isArray(releases))throw new Error('invalid_release_feed');
  let best=null;
  for(const release of releases){
    const version=versionParts(release?.tag_name);
    if(!version||release.draft!==false||release.prerelease!==false||!release.published_at
        ||compare(version,installed)<=0||best&&compare(version,best.parts)<=0)continue;
    const label=version.join('.'), tag=`v${label}`;
    const assets=Array.isArray(release.assets)?release.assets:[];
    const asset=updateAssetCandidates(label, target).map(candidate=>
      assets.find(a=>a?.name===candidate&&a.state==='uploaded'&&Number.isSafeInteger(a.size)&&a.size>0&&a.size<=maxDmgBytes)).find(Boolean);
    if(release.tag_name!==tag||!asset)continue;
    const base=`${downloads}/download/${tag}`;
    best={parts:version,version:label,releaseUrl:`${downloads}/tag/${tag}`,downloadUrl:`${base}/${asset.name}`,
      filename:asset.name,size:asset.size,notes:typeof release.body==='string'?release.body.trim().slice(0,12000):'',
      checksumUrl:assets.some(a=>a?.name==='SHA256SUMS.txt'&&a.state==='uploaded'&&a.size>0&&a.size<=65536)?`${base}/SHA256SUMS.txt`:null};
  }
  if(!best)return null;
  const {parts,...update}=best;
  return update;
}

function isNewerVersion(candidate, current) {
  const next = versionParts(candidate);
  const base = versionParts(current);
  return !!next && !!base && compare(next, base) > 0;
}

function createUpdateChecker({version,supported,fetcher=fetch,now=Date.now}){
  let pending, lastAttempt=-Infinity, state={status:supported?'idle':'unsupported',current:version,update:null};
  async function check({manual=false,foreground=false}={}){
    if(!supported)return state;
    if(pending)return pending;
    const cooldown=manual?2000:foreground?60000:state.status==='error'?5*60*1000:15*60*1000;
    if(now()-lastAttempt<cooldown)return state;
    lastAttempt=now();
    pending=(async()=>{
      try{
        const response=await fetcher(api,{headers:{Accept:'application/vnd.github+json','User-Agent':'ChatsHub','Cache-Control':'no-cache'},cache:'no-cache',redirect:'error',signal:AbortSignal.timeout(10000)});
        if(!response.ok)throw new Error('release_feed_unavailable');
        const update=findUpdate(await response.json(),version);
        state={status:update?'available':'current',current:version,update};
      }catch{state={...state,status:'error'};}
      return state;
    })();
    try{return await pending;}finally{pending=null;}
  }
  return {check,state:()=>state};
}
module.exports={findUpdate,isNewerVersion,createUpdateChecker,updateAssetCandidates,maxDmgBytes};
