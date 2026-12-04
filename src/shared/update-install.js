'use strict';
const fs=require('node:fs/promises');
const {constants}=require('node:fs');
const path=require('node:path');
const {execFile,spawn}=require('node:child_process');
const {promisify}=require('node:util');
const run=promisify(execFile);
const fail=code=>Object.assign(new Error(code),{code});

// Run outside the app, after Electron and its local readers have shut down.
// Arguments are passed positionally, never interpolated into shell source.
const restartScript=`
set -u
pid=$1 target=$2 replacement=$3 scratch=$4 swap=$5 result=$6
record() { printf '%s\\n' "$1" > "$result"; }
launch() { /usr/bin/open -n "$target"; }
i=0
while kill -0 "$pid" 2>/dev/null; do
  if [ "$i" -ge 120 ]; then record timeout; /bin/rm -rf -- "$scratch"; exit 1; fi
  /bin/sleep 1
  i=$((i+1))
done
if ! "$swap" "$target" "$replacement"; then
  record swap; launch; /bin/rm -rf -- "$scratch"; exit 1
fi
if launch; then /bin/rm -rf -- "$scratch"; exit 0; fi
record launch
if "$swap" "$target" "$replacement"; then launch; /bin/rm -rf -- "$scratch"; fi
exit 1
`;

function installedBundle(execPath){
  const macos=path.dirname(execPath),contents=path.dirname(macos),bundle=path.dirname(contents);
  if(path.basename(macos)!=='MacOS'||path.basename(contents)!=='Contents'||!bundle.endsWith('.app')||
     /^\/Volumes\//.test(bundle)||bundle.includes('/AppTranslocation/'))throw fail('location');
  return bundle;
}

async function verifyBundle({candidate,current,version,runCommand=run}){
  const plist=key=>runCommand('/usr/libexec/PlistBuddy',['-c',`Print :${key}`,path.join(candidate,'Contents','Info.plist')]);
  try{
    const [id,number,exe]=await Promise.all(['CFBundleIdentifier','CFBundleShortVersionString','CFBundleExecutable'].map(plist));
    if(id.stdout.trim()!=='com.muse.chatshub'||number.stdout.trim()!==version||exe.stdout.trim()!=='ChatsHub')throw fail('signature');
    await runCommand('/usr/bin/codesign',['--verify','--deep','--strict',candidate]);
    const describe=bundle=>runCommand('/usr/bin/codesign',['-d','--verbose=4',bundle]);
    const original=(await describe(current)).stderr;
    const incoming=(await describe(candidate)).stderr;
    const team=original.match(/^TeamIdentifier=([A-Z0-9]{10})$/m)?.[1];
    if(team){
      if(!incoming.split(/\r?\n/).includes(`TeamIdentifier=${team}`))throw fail('signature');
      const {stdout}=await runCommand('/usr/bin/codesign',['-d','-r-',current]);
      const requirement=stdout.match(/^(?:# )?designated => (.+)$/m)?.[1];
      if(!requirement)throw fail('signature');
      await runCommand('/usr/bin/codesign',['--verify','--strict',`-R=${requirement}`,candidate]);
    }else if(/^Signature=adhoc$/m.test(original)){
      if(!/^Signature=adhoc$/m.test(incoming))throw fail('signature');
    }else{
      if(/^Signature=adhoc$/m.test(incoming))throw fail('signature');
      const {stdout}=await runCommand('/usr/bin/codesign',['-d','-r-',current]);
      const requirement=stdout.match(/^(?:# )?designated => (.+)$/m)?.[1];
      if(!requirement)throw fail('signature');
      await runCommand('/usr/bin/codesign',['--verify','--strict',`-R=${requirement}`,candidate]);
    }
  }catch{throw fail('signature');}
}

function createMacUpdateInstaller({execPath,swapPath,resultPath,runCommand=run,startProcess=spawn}){
  let prepared;
  async function preflight(){
    const current=installedBundle(execPath);
    try{
      if(!(await fs.lstat(current)).isDirectory())throw fail('location');
      await fs.access(path.dirname(current),constants.W_OK|constants.X_OK);
    }catch{throw fail('location');}
    return current;
  }
  async function prepare(file,version){
    const current=await preflight(),parent=path.dirname(current);
    let scratch, mounted=false, committed=false;
    try{
      try{scratch=await fs.mkdtemp(path.join(parent,'.chatshub-update-'));}
      catch(error){if(['EPERM','EACCES','EROFS'].includes(error.code))throw fail('location');throw error;}
      const mount=path.join(scratch,'image'), candidate=path.join(scratch,'ChatsHub.app');
      await fs.mkdir(mount);
      try{
        await runCommand('/usr/bin/hdiutil',['attach','-readonly','-nobrowse','-noautoopen','-mountpoint',mount,file],{timeout:90000});
        mounted=true;
        const source=path.join(mount,'ChatsHub.app');
        if(!(await fs.lstat(source)).isDirectory())throw fail('image');
        await runCommand('/usr/bin/ditto',[source,candidate],{timeout:120000});
      }catch(error){if(['ENOSPC','EACCES','EPERM','EROFS'].includes(error.code))throw error;throw fail('image');}
      finally{
        if(mounted){
          try{await runCommand('/usr/bin/hdiutil',['detach',mount],{timeout:30000});mounted=false;}
          catch{
            try{await runCommand('/usr/bin/hdiutil',['detach','-force',mount],{timeout:30000});mounted=false;}
            catch{}
          }
        }
      }
      await verifyBundle({candidate,current,version,runCommand});
      const swap=path.join(scratch,'update-swap');
      await fs.copyFile(swapPath,swap);
      const previous=prepared;
      prepared={version,current,candidate,scratch,swap};committed=true;
      if(previous)await fs.rm(previous.scratch,{recursive:true,force:true}).catch(()=>{});
    }catch(error){
      if(['ENOSPC','EACCES','EPERM','EROFS','ENOENT'].includes(error.code)&&!['disk','location','image','signature'].includes(error.code)){
        if(['EACCES','EPERM','EROFS'].includes(error.code))throw fail('location');
        throw fail(error.code==='ENOSPC'?'disk':'image');
      }
      throw error;
    }finally{
      // Never recursively remove a directory that still contains a mounted image.
      if(scratch&&!committed&&!mounted)await fs.rm(scratch,{recursive:true,force:true}).catch(()=>{});
    }
  }
  async function restart(version){
    if(!prepared||prepared.version!==version)return false;
    const {current,candidate,scratch,swap}=prepared;
    try{
      await verifyBundle({candidate,current,version,runCommand});
      await fs.rm(resultPath,{force:true});
      const child=startProcess('/bin/sh',['-c',restartScript,'chatshub-update',String(process.pid),current,candidate,scratch,swap,resultPath],
        {detached:true,stdio:'ignore'});
      await new Promise((resolve,reject)=>{child.once('error',reject);child.once('spawn',resolve);});
      child.unref();prepared=null;
      return true;
    }catch{await discard();return false;}
  }
  async function discard(){
    const previous=prepared;prepared=null;
    if(previous)await fs.rm(previous.scratch,{recursive:true,force:true}).catch(()=>{});
  }
  return {preflight,prepare,restart,discard};
}

function createWinUpdateInstaller({ execPath, tempDir = require('node:os').tmpdir(), startProcess = spawn } = {}) {
  let prepared = null;
  async function preflight() {
    if (!execPath || /\\Temp\\/i.test(execPath)) throw fail('location');
    return path.dirname(execPath);
  }
  async function prepare(file, version) {
    await preflight();
    if (!file || !file.toLowerCase().endsWith('.exe')) throw fail('image');
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile() || stat.size < 1024) throw fail('image');
    const fh = await fs.open(file, 'r');
    const magic = Buffer.alloc(2);
    try { await fh.read(magic, 0, 2, 0); } finally { await fh.close(); }
    if (magic.toString('ascii') !== 'MZ') throw fail('signature');
    const scratch = await fs.mkdtemp(path.join(tempDir, 'chatshub-win-update-'));
    const staged = path.join(scratch, path.basename(file));
    await fs.copyFile(file, staged);
    const previous = prepared;
    prepared = { version, file: staged, scratch };
    if (previous) await fs.rm(previous.scratch, { recursive: true, force: true }).catch(() => {});
  }
  async function restart(version) {
    if (!prepared || prepared.version !== version) return false;
    const { file } = prepared;
    try {
      const child = startProcess(file, [], { detached: true, stdio: 'ignore' });
      await new Promise((resolve, reject) => { child.once('error', reject); child.once('spawn', resolve); });
      child.unref();
      prepared = null;
      return true;
    } catch {
      await discard();
      return false;
    }
  }
  async function discard() {
    const previous = prepared;
    prepared = null;
    if (previous) await fs.rm(previous.scratch, { recursive: true, force: true }).catch(() => {});
  }
  return { preflight, prepare, restart, discard };
}

module.exports={createMacUpdateInstaller,createWinUpdateInstaller,verifyBundle,installedBundle};
