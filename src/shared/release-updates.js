'use strict';

const repo='CarltonXu/ChatsHub';
const api=`https://api.github.com/repos/${repo}/releases?per_page=20`;
const downloads=`https://github.com/${repo}/releases`;
const versionParts=value=>{
  const match=typeof value==='string'&&/^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.exec(value);
  return match?match.slice(1).map(Number):null;
};
const compare=(a,b)=>a[0]-b[0]||a[1]-b[1]||a[2]-b[2];

function findUpdate(releases,current){
  const installed=versionParts(current);
  if(!installed||!Array.isArray(releases))throw new Error('invalid_release_feed');
  let best=null;
  for(const release of releases){
    const version=versionParts(release?.tag_name);
    if(!version||release.draft!==false||release.prerelease!==false||!release.published_at
        ||compare(version,installed)<=0||best&&compare(version,best.parts)<=0)continue;
    const label=version.join('.'), tag=`v${label}`;
    const name=[`chatshub-${label}-arm64.dmg`,`ChatsHub-${label}-arm64.dmg`].find(candidate=>
      release.assets?.some?.(asset=>asset?.name===candidate&&asset.state==='uploaded'&&asset.size>0));
    if(release.tag_name!==tag||!name)continue;
    best={parts:version,version:label,releaseUrl:`${downloads}/tag/${tag}`,downloadUrl:`${downloads}/download/${tag}/${name}`};
  }
  if(!best)return null;
  const {parts,...update}=best;
  return update;
}

function createUpdateChecker({version,supported,fetcher=fetch,now=Date.now}){
  let pending, lastAttempt=-Infinity, state={status:supported?'idle':'unsupported',current:version,update:null};
  async function check({manual=false}={}){
    if(!supported)return state;
    if(pending)return pending;
    if(now()-lastAttempt<(manual?15000:6*60*60*1000))return state;
    lastAttempt=now();
    pending=(async()=>{
      try{
        const response=await fetcher(api,{headers:{Accept:'application/vnd.github+json','User-Agent':'ChatsHub'},redirect:'error',signal:AbortSignal.timeout(10000)});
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
module.exports={findUpdate,createUpdateChecker};
