'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { constants } = require('node:fs');
const {archivedExtensions}=require('../archive/attachment-formats');
const { SQLITE_BIN: sqlite, sqliteInitArgs } = require('../shared/sqlite-bin');
const hash = data => createHash('sha256').update(data).digest('hex');
const sql = value => value == null ? 'NULL' : Number.isSafeInteger(value) ? String(value) : `CAST(X'${Buffer.from(String(value)).toString('hex')}' AS TEXT)`;
const schema = `
CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY,name TEXT NOT NULL,covered INTEGER,first INTEGER,last INTEGER,note TEXT);
CREATE TABLE IF NOT EXISTS messages(chat TEXT NOT NULL,id TEXT NOT NULL,ts INTEGER,day TEXT NOT NULL,digest TEXT NOT NULL,payload TEXT NOT NULL,asset TEXT,assetkey TEXT,reason TEXT,retry INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(chat,id));
CREATE INDEX IF NOT EXISTS by_day ON messages(chat,day,ts,id);
CREATE INDEX IF NOT EXISTS by_asset ON messages(asset) WHERE asset IS NOT NULL;
CREATE INDEX IF NOT EXISTS by_retry ON messages(retry) WHERE reason IS NOT NULL;
CREATE TABLE IF NOT EXISTS dirty(chat TEXT NOT NULL,day TEXT NOT NULL,PRIMARY KEY(chat,day));
CREATE TABLE IF NOT EXISTS pieces(chat TEXT NOT NULL,day TEXT NOT NULL,parts TEXT NOT NULL,PRIMARY KEY(chat,day));
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
PRAGMA user_version=1;`;
async function atomic(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = await fs.open(temp,'wx',0o600);
    try { await fd.writeFile(data); await fd.sync(); } finally { await fd.close(); }
    await fs.rename(temp,file);
  } finally { await fs.unlink(temp).catch(()=>{}); }
}
async function regular(file, optional = false) {
  let stat;
  try { stat = await fs.lstat(file); } catch(e) { if(optional&&e.code==='ENOENT')return null;throw e; }
  if(!stat.isFile()||stat.nlink!==1)throw new Error('档案文件不是独立的普通文件。');
  return stat;
}
const samePath = (a, b) => Boolean(a && b) && (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : a === b);
async function safeDirectory(dir, create = false) {
  if(create)await fs.mkdir(dir,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
  if(!samePath(await fs.realpath(dir).catch(()=>null),dir) || !(await fs.lstat(dir)).isDirectory())throw new Error('目录不可用或包含符号链接。');
}
async function marker(root,id) {
  await safeDirectory(root);
  const file=path.join(root,'.chatshub-archive');await regular(file);
  if((await fs.readFile(file,'utf8')).trim()!==id)throw new Error('目录不是此计划的原档案。');
}
async function sqlRun(file, command, {read=false,signal}={}) {
  signal?.throwIfAborted();
  if(read)await regular(file);
  return new Promise((resolve,reject)=>{
    const child=spawn(sqlite,['-batch','-bail',...sqliteInitArgs(),'-json',...(read?['-readonly']:[]),file],{signal});
    const chunks=[];let size=0,stderr='',error;
    child.on('error',e=>{error=e;});child.stdin.on('error',()=>{});
    child.stdout.on('data',b=>{size+=b.length;if(size>64*1024**2){error=new Error('归档查询结果超过安全上限。');child.kill();}else chunks.push(b);});
    child.stderr.on('data',b=>{if(stderr.length<1024)stderr+=b;});
    const timer=setTimeout(()=>{error=new Error('归档数据库操作超时。');child.kill();},60000);timer.unref?.();
    child.on('close',code=>{clearTimeout(timer);if(error||code!==0)return reject(error||new Error(/full/i.test(stderr)?'目标磁盘空间不足。':'归档数据库不可读或写入失败。'));try{const output=Buffer.concat(chunks).toString().trim();resolve(output?JSON.parse(output):[]);}catch{reject(new Error('归档数据库返回了无效结果。'));}});
    child.stdin.end(`.timeout 5000\nPRAGMA trusted_schema=OFF;\n${read?'':'PRAGMA synchronous=FULL;\n'}${command}\n`);
  });
}
const assetFolders=['media','files','voices'];
const assetFolder=category=>category==='document'?'files':category==='audio'?'voices':'media';
const assetPattern=new RegExp(`^(?:(?:media|files|voices)/)?[a-f0-9]{64}\\.(?:${archivedExtensions})$`);
const assetRelativePath=asset=>typeof asset==='string'&&assetPattern.test(asset)?(/^(?:media|files|voices)\//.test(asset)?asset:`media/${asset}`):null;
const assetSha256=asset=>{const rel=assetRelativePath(asset);return rel?path.posix.basename(rel).slice(0,64):null;};
async function fileHash(file,signal){
  const st=await regular(file); const fd=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try { const digest=createHash('sha256'); for await(const chunk of fd.createReadStream({autoClose:false})){signal?.throwIfAborted();digest.update(chunk);}return {sha256:digest.digest('hex'),bytes:st.size}; }
  finally{await fd.close().catch(()=>{});}
}
async function openStore(root,id,{create=false,signal}={}) {
  await marker(root,id);
  await safeDirectory(path.join(root,'data'),create);
  for(const name of ['media','files','voices','viewer','snapshots','avatars'])await safeDirectory(path.join(root,name),true);
  const file=path.join(root,'data','archive.sqlite');
  for(const suffix of ['-journal','-wal','-shm'])await regular(file+suffix,true);
  if(!await regular(file,true)){
    if(!create)throw new Error('主库缺失，请从快照恢复或确认重建。');
    await (await fs.open(file,'wx',0o600)).close();
    await sqlRun(file,`BEGIN IMMEDIATE; ${schema}\nINSERT INTO meta VALUES ('archive',${sql(id)}); COMMIT;`,{signal});
  }
  const q=async command=>{await marker(root,id);return sqlRun(file,command,{read:true,signal});};
  const write=async command=>{await marker(root,id);await regular(file);return sqlRun(file,`BEGIN IMMEDIATE;\n${command}\nCOMMIT;`,{signal});};
  const [[version],[identity]]=await Promise.all([q('PRAGMA user_version;'),q("SELECT value FROM meta WHERE key='archive';")]);
  if(version?.user_version!==1||identity?.value!==id)throw new Error('归档版本或档案身份不匹配。');
  return {root,id,file,q,write};
}
async function openReadOnlyArchive(root,id){
  await marker(root,id);await safeDirectory(path.join(root,'data'));
  const file=path.join(root,'data','archive.sqlite');const info=await regular(file);
  for(const suffix of ['-journal','-wal','-shm'])await regular(file+suffix,true);
  const q=command=>sqlRun(file,command,{read:true});
  const [row]=await q("SELECT value FROM meta WHERE key='archive';");
  if(row?.value!==id)throw new Error('归档身份不匹配。');
  return {q,root,file,generation:`${info.dev}:${info.ino}`};
}
async function snapshots(root) {
  const directory=path.join(root,'snapshots');await safeDirectory(directory);
  return (await fs.readdir(directory)).filter(s=>/^\d{13}\.sqlite$/.test(s)).sort().reverse();
}
async function verifySnapshot(file,id){
  const [integrity,identity]=await Promise.all([sqlRun(file,'PRAGMA quick_check;',{read:true}),sqlRun(file,"SELECT value FROM meta WHERE key='archive';",{read:true})]);
  if(integrity.length!==1||integrity[0].quick_check!=='ok'||identity[0]?.value!==id)throw new Error('归档数据库校验失败。');
}
async function snapshot(store, now=Date.now(), signal) {
  const names=await snapshots(store.root);
  if(names[0] && now-Number(names[0].slice(0,13))<86400000)return;
  const dir=path.join(store.root,'snapshots'), temporary=path.join(dir,`${randomUUID()}.tmp`);
  // VACUUM INTO writes a consistent SQLite snapshot, without copying a live journal.
  try{await sqlRun(store.file,`VACUUM INTO ${sql(temporary)};`,{signal});await verifySnapshot(temporary,store.id);signal?.throwIfAborted();await fs.rename(temporary,path.join(dir,`${now}.sqlite`));}
  finally{await fs.unlink(temporary).catch(()=>{});}
  for(const name of names.slice(1)){const file=path.join(dir,name);await regular(file);await fs.unlink(file);}
}
async function restore(root,id) {
  await marker(root,id);await safeDirectory(path.join(root,'data'),true);
  const file=path.join(root,'data','archive.sqlite');
  for(const name of await snapshots(root).catch(error=>{if(error.code==='ENOENT')return [];throw error;})){
    const candidate=path.join(root,'snapshots',name);
    try{await verifySnapshot(candidate,id);}catch{continue;}
    const suffix=`.damaged-${randomUUID()}`;
    // Keep the original files for diagnosis; do not mix their sidecars with the restored database.
    const moved=[];
    const temp=`${file}.restore-${randomUUID()}`;
    try{
      await fs.copyFile(candidate,temp,constants.COPYFILE_EXCL);await verifySnapshot(temp,id);
      for(const ext of ['-journal','-wal','-shm',''])if(await regular(file+ext,true)){await fs.rename(file+ext,file+ext+suffix);moved.push(ext);}
      await fs.rename(temp,file);
    }catch(e){for(const ext of moved.reverse())await fs.rename(file+ext+suffix,file+ext).catch(()=>{});throw e;}
    finally{await fs.unlink(temp).catch(()=>{});}
    return name;
  }
  throw Object.assign(new Error('没有可用的校验快照。'),{code:'archive_no_snapshot'});
}
// A missing primary is recoverable only inside the directory already bound to this plan.
// Never turn an unmounted disk, unsafe file type, or corrupt-but-present DB into an empty archive.
async function openRecoverableStore(root,id,{signal,mayRebuild=()=>false}={}) {
  await marker(root,id);
  const directory=path.join(root,'data');
  try{await safeDirectory(directory);}catch(error){if(error.code!=='ENOENT')throw error;}
  const file=path.join(directory,'archive.sqlite');
  if(await regular(file,true))return {store:await openStore(root,id,{signal})};
  signal?.throwIfAborted();
  try {
    const name=await restore(root,id);
    return {store:await openStore(root,id,{signal}),recovery:{kind:'snapshot',at:Number(name.slice(0,13))}};
  } catch(error) {if(error.code!=='archive_no_snapshot')throw error;}
  signal?.throwIfAborted();
  if(!mayRebuild())throw new Error('主库缺失且没有可用快照；连接原账号后会自动从可读记录重建。');
  for(const suffix of ['-journal','-wal','-shm']){
    if(await regular(file+suffix,true))await fs.rename(file+suffix,`${file+suffix}.orphan-${randomUUID()}`);
  }
  return {store:await openStore(root,id,{create:true,signal}),recovery:{kind:'rebuild'}};
}
module.exports={atomic,assetFolder,assetFolders,assetPattern,assetRelativePath,assetSha256,fileHash,hash,marker,openStore,openReadOnlyArchive,openRecoverableStore,regular,restore,safeDirectory,snapshot,sql,verifySnapshot};
