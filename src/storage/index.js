'use strict';
const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { SQLITE_BIN, SQLITE_NULL, sqliteInitArgs } = (() => {
  try { return require('../shared/sqlite-bin'); }
  catch {
    const isWin = process.platform === 'win32';
    const nul = isWin ? 'NUL' : '/dev/null';
    return { SQLITE_BIN: isWin ? 'sqlite3.exe' : '/usr/bin/sqlite3', SQLITE_NULL: nul, sqliteInitArgs: () => ['-init', nul] };
  }
})();
const {attachmentKey,attachmentAlias}=require('./files');
const text = (s) => `CAST(X'${Buffer.from(String(s ?? '')).toString('hex')}' AS TEXT)`;
const uint = (n, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n > 0 ? Math.min(max,n) : 0;
const kinds = ['image','video','document','other'];
function sqliteFailure(stderr) {
  if (/database or disk is full|no space left/i.test(stderr)) return 'index_disk_full';
  if (/database is locked|database table is locked|database is busy/i.test(stderr)) return 'index_locked';
  if (/not a database|database disk image is malformed/i.test(stderr)) return 'index_corrupt';
  if (/unable to open database file|readonly database|permission denied/i.test(stderr)) return 'index_access';
  return 'index_failed';
}
const writeTails = new Map();
const {sensitiveTerms}=require('./policy');
const execQuery = (db, sql) => new Promise((resolve, reject) => {
  const child = spawn(SQLITE_BIN, ['-batch', '-bail', '-json', ...sqliteInitArgs(), db], { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', stderr = '', settled = false;
  const finish = (err, data) => { if (settled) return; settled = true; clearTimeout(timer); if (err) reject(new Error(err)); else resolve(data); };
  const timer = setTimeout(() => { child.kill(); finish('index_timeout'); }, 30000);
  timer.unref?.();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (s) => { output += s; if (output.length > 16 * 1024 ** 2) { child.kill(); finish('index_output'); } });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (s) => { if (stderr.length < 2048) stderr += (s.slice(0, 2048 - stderr.length)); });
  child.stdin.on('error', () => {});
  child.on('error', () => finish('index_unavailable'));
  child.on('close', (n) => { try { if (n !== 0) finish(sqliteFailure(stderr)); else finish(null, output.trim() ? JSON.parse(output) : []); } catch { finish('index_response'); } });
  child.stdin.end(`.timeout 5000\n.output ${SQLITE_NULL}\nPRAGMA trusted_schema=OFF;\n.output stdout\n${sql}\n`);
});
const query = (db, sql) => {
  if (!/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|BEGIN)\b/i.test(sql)) return execQuery(db, sql);
  const prev = writeTails.get(db) || Promise.resolve();
  const next = prev.then(() => execQuery(db, sql));
  const tail = next.catch(() => {});
  writeTails.set(db, tail);
  return next.finally(() => { if (writeTails.get(db) === tail) writeTails.delete(db); });
};
const schema = `CREATE TABLE IF NOT EXISTS assets(gen TEXT,id TEXT,rel TEXT,name TEXT,kind TEXT,folder TEXT,chat TEXT,chatName TEXT,preview INTEGER,inventory INTEGER,size INTEGER,allocated INTEGER,time INTEGER,links INTEGER,fingerprint TEXT,physical TEXT,digest TEXT DEFAULT '',PRIMARY KEY(gen,id));
CREATE INDEX IF NOT EXISTS storage_size ON assets(gen,size DESC,id);
CREATE INDEX IF NOT EXISTS storage_time ON assets(gen,time DESC,id);
CREATE INDEX IF NOT EXISTS storage_digest ON assets(gen,digest);
CREATE INDEX IF NOT EXISTS storage_physical ON assets(gen,physical);
CREATE INDEX IF NOT EXISTS storage_rel ON assets(gen,rel);
CREATE TABLE IF NOT EXISTS storage_meta(gen TEXT PRIMARY KEY,finished INTEGER,skipped INTEGER);
CREATE TABLE IF NOT EXISTS kept(rel TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS evidence(rel TEXT PRIMARY KEY,fingerprint TEXT,chat TEXT,chatName TEXT,message TEXT);
CREATE TABLE IF NOT EXISTS storage_refs(gen TEXT, id TEXT,chat TEXT,name TEXT,message TEXT,method TEXT,timestamp INTEGER,PRIMARY KEY(gen,id,chat));
CREATE TABLE IF NOT EXISTS storage_ref_scan(gen TEXT PRIMARY KEY,complete INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS storage_attachment_messages(chat TEXT NOT NULL,id TEXT NOT NULL,title TEXT NOT NULL,titleKey TEXT NOT NULL,chatName TEXT NOT NULL,
 senderId TEXT NOT NULL,sender TEXT NOT NULL,sent INTEGER NOT NULL,size INTEGER NOT NULL,md5 TEXT NOT NULL,PRIMARY KEY(chat,id));
CREATE INDEX IF NOT EXISTS storage_attachment_title ON storage_attachment_messages(titleKey,sent DESC);
CREATE TABLE IF NOT EXISTS storage_attachment_cursor(chat TEXT PRIMARY KEY,start INTEGER NOT NULL,through INTEGER NOT NULL,before INTEGER NOT NULL,skip INTEGER NOT NULL,done INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS storage_attachment_run(id INTEGER PRIMARY KEY CHECK(id=1),complete INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS storage_attachment_names(gen TEXT NOT NULL,id TEXT NOT NULL,titleKey TEXT NOT NULL,alias TEXT NOT NULL,PRIMARY KEY(gen,id));
CREATE TABLE IF NOT EXISTS storage_attachment_names_done(gen TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS storage_attachment_hashes(id TEXT PRIMARY KEY,md5 TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS duplicate_work(gen TEXT,size INTEGER,PRIMARY KEY(gen,size));
CREATE TABLE IF NOT EXISTS inspections(id TEXT PRIMARY KEY,protected INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS unlocked(id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS storage_selection(token TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(token,id));`;
async function init(db) {
  const file = await fs.open(db,'a',0o600); await file.close();
  await query(db,`.output ${SQLITE_NULL}\nPRAGMA journal_mode=WAL;\n.output stdout\n${schema}`);
}
const values = (g,r) => `(${[g,r.id,r.rel,r.name,r.kind,r.folder,r.chat,r.chatName].map(text).join(',')},${[+r.preview,+!!r.inventory,r.size,r.allocated,r.time,r.links].map((v)=>uint(v)).join(',')},${text(r.fingerprint)},${text(r.physical)})`;
const attachmentNameValues=(gen,r)=>{
  const key=attachmentKey(r.name);
  return `(${[gen,r.id,key,attachmentAlias(key)].map(text).join(',')})`;
};
const fileHistory=`FROM storage_attachment_names k JOIN storage_attachment_messages h ON h.titleKey IN (k.titleKey,k.alias)
  WHERE k.gen=a.gen AND k.id=a.id`;
const refCount=`(SELECT count(*) FROM storage_refs s WHERE s.gen=a.gen AND s.id=a.id)`;
const knownSource=`(${refCount}>0 OR e.message IS NOT NULL)`;
const indexFrom=`FROM assets a LEFT JOIN evidence e ON e.rel=a.rel AND e.fingerprint=a.fingerprint
 AND NOT EXISTS(SELECT 1 FROM storage_refs s WHERE s.gen=a.gen AND s.id=a.id LIMIT 1 OFFSET 1)`;
const select = `SELECT a.*,coalesce(e.chat,a.chat) sourceChat,coalesce(e.chatName,a.chatName) sourceName,e.message,
 ${refCount} referenceCount,
 EXISTS(SELECT 1 FROM kept k WHERE k.rel=a.rel) kept,
 coalesce(i.protected,0) inspectedProtected, i.id IS NOT NULL inspected,
 CASE WHEN a.digest <> '' THEN (SELECT count(DISTINCT d.physical) FROM assets d WHERE d.gen=a.gen AND d.digest=a.digest) ELSE 0 END copies
 ${indexFrom} LEFT JOIN inspections i ON i.id=a.id`;
const current = `(SELECT gen FROM storage_meta ORDER BY finished DESC LIMIT 1)`;
const sensitive=`(EXISTS(SELECT 1 FROM inspections i WHERE i.id=a.id AND i.protected=1) OR ${sensitiveTerms.map(term=>`instr(lower(a.name),${text(term)})>0`).join(' OR ')})`;
const kept=`EXISTS(SELECT 1 FROM kept WHERE rel=a.rel)`;
const eligible=`a.links=1 AND a.inventory=0 AND NOT (${kept})`;
const candidate=`a.preview=1 AND ${eligible}`;
const excerpt=(key, condition='')=>`(SELECT h.${key} ${fileHistory} ${condition} ORDER BY h.sent DESC,h.chat,h.id LIMIT 1)`;
const hasHistory=`EXISTS(SELECT 1 ${fileHistory})`;
const historySummary=`, ${excerpt('chatName')} historyChat, ${excerpt('sender')} historySender, ${excerpt('sent')} historySent,
  EXISTS(SELECT 1 ${fileHistory} LIMIT 1 OFFSET 1) historyMultiple,
  ${excerpt('sender','AND EXISTS(SELECT 1 FROM storage_refs r WHERE r.gen=a.gen AND r.id=a.id AND r.chat=h.chat AND r.message=h.id)')} verifiedSender,
  ${excerpt('sent','AND EXISTS(SELECT 1 FROM storage_refs r WHERE r.gen=a.gen AND r.id=a.id AND r.chat=h.chat AND r.message=h.id)')} verifiedSent`;
async function prepareDuplicateWork(db,gen) {
  const g=text(gen);
  await query(db,`INSERT INTO duplicate_work SELECT ${g},size FROM assets WHERE gen=${g} GROUP BY size HAVING count(DISTINCT physical)>1 AND size>0;`);
  const [previous]=await query(db,`SELECT gen FROM storage_meta WHERE gen<>${g} ORDER BY finished DESC LIMIT 1;`);
  if(previous){
    // The composite key must constrain BOTH columns. The old join could do a
    // complete table scan for every candidate, including on the first scan.
    await query(db,`UPDATE assets AS a SET digest=coalesce((
      SELECT old.digest FROM assets AS old WHERE old.gen=${text(previous.gen)} AND old.id=a.id
    ),'') WHERE a.gen=${g} AND a.size IN (SELECT size FROM duplicate_work WHERE gen=${g});`);
  }
  const [totals]=await query(db,`SELECT count(*) candidates, count(NULLIF(a.digest,'')) reused FROM assets a
    JOIN duplicate_work d ON a.gen=d.gen AND a.size=d.size WHERE d.gen=${g};`);
  return totals;
}
function filterWhere(f={},basket={}) {
  const filter = [`a.gen=${current}`];
  const chatColumn="coalesce(e.chat,a.chat,'')";
  const verdicts={
    candidate:`(${candidate})`,
    keep:`(${kept})`,
    blocked:`(a.links<>1 OR a.inventory<>0)`,
    check:`(NOT (${kept}) AND a.links=1 AND a.inventory=0 AND a.preview=0)`,
  };
  const multiple=`(${refCount}>1 OR (NOT ${knownSource} AND (SELECT count(DISTINCT h.chat) ${fileHistory})>1))`;
  const sources={verified:`(${knownSource} AND NOT ${multiple})`,history:`(NOT ${knownSource} AND ${hasHistory} AND NOT ${multiple})`,
    multiple,unknown:`(NOT ${knownSource} AND NOT ${hasHistory})`};
  const inBasket=`(a.id IN (${selectionIDs(basket.ids||[])})${basket.token?` OR EXISTS(SELECT 1 FROM storage_selection z WHERE z.token=${text(basket.token)} AND z.id=a.id)`:''})`;
  const states={kept:`(${kept})`,sensitive,basket:inBasket,preview:'a.preview=1',
    unprocessed:`(NOT (${kept}) AND NOT ${inBasket})`,
    duplicate:`a.digest IN (SELECT digest FROM assets WHERE gen=${current} AND digest<>'' GROUP BY digest HAVING count(DISTINCT physical)>1)`};
  const sentFrom=uint(f.sentFrom,2147483647), sentUntil=uint(f.sentUntil,2147483647), sender=typeof f.sender==='string'?attachmentKey(f.sender.slice(0,160)):'';
  const historyLimits=[sender&&`(instr(lower(h.sender),${text(sender)})>0 OR instr(lower(h.senderId),${text(sender)})>0)`,
    sentFrom&&`h.sent>=${sentFrom}`,sentUntil&&`h.sent<${sentUntil}`].filter(Boolean);
  const chatKinds={group:x=>`${x} LIKE '%@chatroom'`,channel:x=>`${x} GLOB 'gh_*'`,contact:x=>`(${x}<>'' AND ${x} NOT LIKE '%@chatroom' AND ${x} NOT GLOB 'gh_*')`};
  const matchKind=Object.hasOwn(chatKinds,f.chatKind)?chatKinds[f.chatKind]:null;
  const historyMatch=clauses=>`EXISTS(SELECT 1 ${fileHistory}${clauses.length?` AND ${clauses.join(' AND ')}`:''})`;
  const filterChat=(chats)=>{
    const named=chats.filter(Boolean), names=selectionIDs(named);
    const test=[];
    if(named.length){
      test.push(`${chatColumn} IN (${names})`);
      if(!f.verifiedChat)test.push(`EXISTS(SELECT 1 FROM storage_refs z WHERE z.gen=a.gen AND z.id=a.id AND z.chat IN (${names}))`,historyMatch([`h.chat IN (${names})`]));
    }
    if(chats.includes(null))test.push(`(${chatColumn}=''${f.verifiedChat?'':` AND NOT ${knownSource} AND NOT ${hasHistory}`})`);
    return `(${test.join(' OR ')})`;
  };
  // Use the same predicates for the visible list and cross-page cleanup selection.
  function facet(spec, max, valid, predicate) {
    if(spec===undefined)return;
    if(!spec||typeof spec.exclude!=='boolean'||!Array.isArray(spec.values)||!spec.values.length||
      spec.values.length>max||!spec.values.every(valid)){filter.push('0');return;}
    const expression=predicate([...new Set(spec.values)]);
    filter.push(`${spec.exclude?'NOT ':''}(${expression})`);
  }
  const allowedKinds=[...kinds,'archive'];
  const kindMatch=k=>k==='archive'?`(${['zip','rar','7z','gz','tar'].map(ext=>`lower(a.name) LIKE ${text(`%.${ext}`)}`).join(' OR ')})`:`a.kind=${text(k)}`;
  if(allowedKinds.includes(f.kind))filter.push(kindMatch(f.kind));
  const chatValid=k=>k===null||typeof k==='string'&&k.length>0&&k.length<=512;
  if(chatValid(f.chat))filter.push(filterChat([f.chat]));
  facet(f.kindSet,allowedKinds.length,k=>allowedKinds.includes(k),v=>v.map(kindMatch).join(' OR '));
  facet(f.chatSet,501,chatValid,filterChat);
  facet(f.verdictSet,Object.keys(verdicts).length,k=>typeof k==='string'&&Object.hasOwn(verdicts,k),v=>v.map(k=>verdicts[k]).join(' OR '));
  for(const [key,map] of [['source',sources],['state',states]]){
    if(Object.hasOwn(map,f[key]))filter.push(`(${map[f[key]]})`);
    facet(f[`${key}Set`],Object.keys(map).length,k=>typeof k==='string'&&Object.hasOwn(map,k),v=>v.map(k=>`(${map[k]})`).join(' OR '));
  }
  if(historyLimits.length){
    const scope=f.chatSet&&!f.chatSet.exclude&&Array.isArray(f.chatSet.values)&&f.chatSet.values.length<=501
      ?f.chatSet.values.filter(k=>k&&chatValid(k)):typeof f.chat==='string'&&chatValid(f.chat)?[f.chat]:[];
    filter.push(historyMatch([...historyLimits,...(scope.length?[`h.chat IN (${selectionIDs(scope)})`]:[]),...(matchKind?[matchKind('h.chat')]:[])]));
  }else if(matchKind)filter.push(`(${matchKind(chatColumn)}${f.verifiedChat?'':` OR EXISTS(SELECT 1 FROM storage_refs z WHERE z.gen=a.gen AND z.id=a.id AND ${matchKind('z.chat')}) OR ${historyMatch([matchKind('h.chat')])}`})`);
  if(typeof f.extension==='string'&&/^[a-z0-9]{1,12}$/i.test(f.extension))filter.push(`lower(a.name) LIKE ${text(`%.${f.extension.toLowerCase()}`)}`);
  if (typeof f.folder === 'string' && f.folder.length <= 24 && f.folder) filter.push(`a.folder=${text(f.folder)}`);
  if (typeof f.q === 'string' && f.q.trim()){
    const needle=text(attachmentKey(f.q.slice(0,200)));
    filter.push(`(instr(lower(a.name),${needle})>0 OR EXISTS(SELECT 1 FROM storage_attachment_names k
      WHERE k.gen=a.gen AND k.id=a.id AND (instr(k.titleKey,${needle})>0 OR instr(k.alias,${needle})>0)))`);
  }
  if (uint(f.min)) filter.push(`a.size>=${uint(f.min)}`);
  if (uint(f.max)) filter.push(`a.size<${uint(f.max)}`);
  if (uint(f.before)) filter.push(`a.time<=${uint(f.before)}`);
  if (uint(f.after)) filter.push(`a.time>=${uint(f.after)}`);
  if (f.keep === 'yes' || f.keep === 'no') filter.push(`${f.keep==='no'?'NOT ':''}EXISTS(SELECT 1 FROM kept WHERE rel=a.rel)`);
  if (f.preview===true) filter.push('a.preview=1');
  if (f.group===true) filter.push("coalesce(e.chat,a.chat) LIKE '%@chatroom'");
  if (f.format==='gif') filter.push("lower(a.name) LIKE '%.gif'");
  if (f.sensitive===true || f.protected===true) filter.push(sensitive);
  if (typeof f.verdict==='string'&&Object.hasOwn(verdicts,f.verdict)) filter.push(verdicts[f.verdict]);
  if (typeof f.ids==='string'||Array.isArray(f.ids)) filter.push(Array.isArray(f.ids)&&f.ids.length?`a.id IN (${f.ids.slice(0,120).map(text).join(',')})`:'0');
  if (f.duplicates) filter.push(`a.digest IN (SELECT digest FROM assets WHERE gen=${current} AND digest<>'' GROUP BY digest HAVING count(DISTINCT physical)>1)`);
  if (f.largeOld && !uint(f.min) && !uint(f.before)) filter.push(`(a.size>=104857600 OR a.time<=${Date.now()-180*86400000})`);
  return filter.join(' AND ');
}
async function list(db,f={},selection,ids=[]) {
  const where=filterWhere(f,{token:selection,ids});
  const order=f.sort==='newest'?'a.time DESC,a.id':f.sort==='oldest'?'a.time,a.id':f.sort==='name'?'a.name COLLATE NOCASE,a.id':f.duplicates?'a.digest,a.size DESC,a.id':'a.size DESC,a.id';
  const [group,rows] = await Promise.all([
    query(db,`WITH hits AS (SELECT a.physical,a.allocated ${indexFrom} WHERE ${where})
      SELECT (SELECT count(*) FROM hits) total,coalesce(sum(allocated),0) bytes FROM (SELECT allocated FROM hits GROUP BY physical);`),
    query(db,`${select.replace('e.message,',`e.message${historySummary},`).replace('SELECT a.*,',selection?`SELECT EXISTS(SELECT 1 FROM storage_selection x WHERE x.token=${text(selection)} AND x.id=a.id) bulkSelected,a.*,`:'SELECT a.*,')} WHERE ${where} ORDER BY ${order} LIMIT 100 OFFSET ${uint(f.offset,1000000)};`),
  ]);
  return {total:group[0]?.total || 0,bytes:group[0]?.bytes||0,rows};
}
const selectionIDs=ids=>ids.length?ids.map(text).join(','):"''";
const reviewSelect=select.replace(
  "CASE WHEN a.digest <> '' THEN (SELECT count(DISTINCT d.physical) FROM assets d WHERE d.gen=a.gen AND d.digest=a.digest) ELSE 0 END copies",
  '0 AS copies');
async function createSelection(db,token,filters,exclude=[],basket={}){
  const where=filterWhere(filters,basket), id=text(token);
  const [scope]=await query(db,`BEGIN IMMEDIATE;
    SELECT COUNT(*) total ${indexFrom} WHERE ${where};
    INSERT INTO storage_selection SELECT ${id},a.id ${indexFrom} WHERE ${where} AND ${eligible} AND a.id NOT IN (${selectionIDs(exclude)});
    DELETE FROM storage_selection WHERE token<>${id};COMMIT;`);
  return {...await selectionInfo(db,token),matches:scope.total};
}
async function selectionInfo(db,token){
  const [result]=await query(db,`SELECT count(*) total,coalesce(sum(a.size),0) bytes FROM storage_selection x
    JOIN assets a ON a.id=x.id AND a.gen=${current} WHERE x.token=${text(token)};`);
  return {token,...result};
}
async function patchSelection(db,token,include,exclude){
  const id=text(token);
  await query(db,`BEGIN IMMEDIATE;
    DELETE FROM storage_selection WHERE token=${id} AND id IN (${selectionIDs(exclude)});
    INSERT OR IGNORE INTO storage_selection SELECT ${id},a.id FROM assets a WHERE a.gen=${current} AND ${eligible} AND a.id IN (${selectionIDs(include)});
    COMMIT;`);
  return selectionInfo(db,token);
}
function reviewRows(db,ids){
  return query(db,`${reviewSelect} WHERE a.gen=${current} AND a.id IN (${selectionIDs(ids)});`);
}
function selectedRows(db,token,cursor){
  return query(db,`${reviewSelect} WHERE a.gen=${current} AND a.id IN (SELECT id FROM storage_selection
    WHERE token=${text(token)} AND id>${text(cursor)} ORDER BY id LIMIT 160) ORDER BY a.id;`);
}
function removeFromIndex(db,gen,ids,selection){
  if(!ids.length)return Promise.resolve();
  const filter=`id IN (${selectionIDs(ids)})`;
  return query(db,`BEGIN IMMEDIATE; DELETE FROM assets WHERE gen=${text(gen)} AND ${filter};
    DELETE FROM storage_refs WHERE gen=${text(gen)} AND ${filter};
    DELETE FROM storage_attachment_names WHERE gen=${text(gen)} AND ${filter};
    ${selection?`DELETE FROM storage_selection WHERE token=${text(selection)} AND ${filter};`:''} COMMIT;`);
}
async function stats(db) {
  const definitions=[
    [{kind:'video',group:true},"kind='video' AND chat LIKE '%@chatroom'"],
    [{kind:'image',duplicates:true},"kind='image' AND digest IN (SELECT digest FROM image_dupes)"],
    [{kind:'image',format:'gif'},"kind='image' AND lower(a.name) LIKE '%.gif'"],
    [{kind:'document',min:50*1024**2,olderDays:90},`kind='document' AND size>=52428800 AND time<=${Date.now()-90*86400000}`],
    [{sensitive:true},sensitive],
    [{preview:true,verdict:'candidate'},`(${candidate})`],
  ];
  const [summary, breakdown, chats, folders, groups, categoryRows] = await Promise.all([
    query(db,`SELECT m.*,s.complete refCoverage FROM storage_meta m LEFT JOIN storage_ref_scan s USING(gen) WHERE m.gen=${current}`),
    query(db,`SELECT kind,count(*) count,sum(allocated) bytes FROM (SELECT kind,allocated FROM assets WHERE gen=${current} GROUP BY physical) GROUP BY kind ORDER BY bytes DESC`),
    query(db,`SELECT sourceChat id,max(sourceName) name,sum(allocated) bytes,count(*) count FROM
      (SELECT coalesce(e.chat,a.chat) sourceChat,coalesce(e.chatName,a.chatName) sourceName,allocated ${indexFrom} WHERE a.gen=${current} GROUP BY physical)
      GROUP BY sourceChat ORDER BY bytes DESC,id`),
    query(db,`SELECT folder name,sum(allocated) bytes,count(*) count FROM (SELECT folder,allocated FROM assets WHERE gen=${current} GROUP BY physical) GROUP BY folder ORDER BY bytes DESC`),
    query(db,`WITH a AS (SELECT * FROM assets WHERE gen=${current})
       SELECT count(*) files,
       sum(CASE WHEN ${candidate} THEN a.allocated ELSE 0 END) candidates,
       sum(CASE WHEN ${sensitive} THEN a.allocated ELSE 0 END) sensitive,
       sum(CASE WHEN a.size>=104857600 OR a.time<=${Date.now()-180*86400000} THEN a.allocated ELSE 0 END) large
       FROM (SELECT * FROM a GROUP BY physical) a;`),
    query(db,`WITH source AS (SELECT a.id,a.rel,a.kind,a.name,a.digest,a.preview,a.links,a.inventory,a.size,a.time,a.allocated,a.physical,coalesce(e.chat,a.chat) chat
         ${indexFrom} WHERE a.gen=${current}),
       image_dupes AS (SELECT digest FROM source WHERE digest<>'' GROUP BY digest HAVING count(DISTINCT physical)>1)
       ${definitions.map(([,where],i)=>`SELECT ${i} idx,count(*) total,coalesce(sum(allocated),0) bytes FROM (SELECT allocated FROM source a WHERE ${where} GROUP BY physical)`).join(' UNION ALL ')};`),
  ]);
  return { scan:summary[0] || null,breakdown,chats,folders,groups:groups[0],
    categoryStats:Object.fromEntries(categoryRows.map(r=>[JSON.stringify(definitions[r.idx][0]),{total:r.total,bytes:r.bytes}])) };
}
const get = async (db,id) => (await query(db,`${select} WHERE a.gen=${current} AND a.id=${text(id)};`))[0];
const alternates = (db,row,paths) => query(db,`SELECT * FROM assets WHERE gen=${text(row.gen)} AND rel IN (${paths.map(text).join(',')}) AND id<>${text(row.id)} LIMIT 12;`);
const attributionCandidates=async(db,gen)=>(await Promise.all(['document','image','video'].map(kind=>query(db,`SELECT id,name,rel,kind,size,fingerprint
  FROM assets WHERE gen=${text(gen)} AND kind=${text(kind)} ORDER BY time DESC,id LIMIT 12001;`)))).flat();
async function assignReferences(db,gen,rows){
  const g=text(gen), rowsPerBatch=500;
  for(let i=0;i<rows.length;i+=rowsPerBatch){
    const batch=rows.slice(i,i+rowsPerBatch).map(({id,chat,name,message,method,timestamp})=>
      `(${g},${[id,chat,name,message,method].map(text).join(',')},${uint(timestamp)})`);
    await query(db,`INSERT OR REPLACE INTO storage_refs VALUES ${batch.join(',')};`);
  }
  await query(db,`WITH single AS (SELECT id,chat,name FROM storage_refs WHERE gen=${g} GROUP BY id HAVING count(*)=1)
    UPDATE assets AS a SET chat=single.chat,chatName=single.name FROM single WHERE a.gen=${g} AND a.id=single.id;`);
}
const references=(db,id)=>query(db,`SELECT chat,name,message,method,timestamp FROM storage_refs WHERE gen=${current} AND id=${text(id)} ORDER BY timestamp DESC,chat LIMIT 50;`);
async function backfillAttachmentNames(db,stopped=()=>false){
  const [scan]=await query(db,`SELECT gen FROM storage_meta WHERE gen=${current} AND NOT EXISTS(SELECT 1 FROM storage_attachment_names_done d WHERE d.gen=storage_meta.gen);`);
  if(!scan)return;
  let cursor='';
  for(;;){
    if(stopped())return;
    const batch=await query(db,`SELECT id,name FROM assets WHERE gen=${text(scan.gen)} AND id>${text(cursor)} AND rel LIKE 'msg/file/%' ORDER BY id LIMIT 500;`);
    if(!batch.length)break;
    await query(db,`INSERT OR IGNORE INTO storage_attachment_names VALUES ${batch.map(r=>attachmentNameValues(scan.gen,r)).join(',')};`);
    cursor=batch.at(-1).id;
  }
  if(!stopped())await query(db,`INSERT OR IGNORE INTO storage_attachment_names_done SELECT gen FROM storage_meta WHERE gen=${text(scan.gen)};`);
}
const attachmentCursors=db=>query(db,'SELECT * FROM storage_attachment_cursor;');
const attachmentCoverage=async db=>{
  const [state]=await query(db,`SELECT count(*) tracked,coalesce(sum(done),0) finished,(SELECT complete FROM storage_attachment_run WHERE id=1) complete,
    (SELECT count(*) FROM storage_attachment_messages) messages FROM storage_attachment_cursor;`);
  return state;
};
const setAttachmentPass=(db,complete)=>query(db,`INSERT OR REPLACE INTO storage_attachment_run VALUES(1,${Number(!!complete)});`);
async function saveAttachmentPage(db,state,documents=[]){
  const upsert=`INSERT OR REPLACE INTO storage_attachment_cursor VALUES(${text(state.chat)},${[state.start,state.through,state.before,state.skip,+!!state.done].map(v=>uint(v)).join(',')});`;
  const rows=documents.filter(d=>d.chat===state.chat&&d.id&&d.title&&d.timestamp>0).map(d=>
    `(${[d.chat,d.id,d.title,attachmentKey(d.title),d.chatName,d.senderId,d.sender].map(text).join(',')},${uint(d.timestamp)},${uint(d.size)},${text(d.digest)})`);
  await query(db,`BEGIN IMMEDIATE;${rows.length?`INSERT OR REPLACE INTO storage_attachment_messages VALUES ${rows.join(',')};`:''}${upsert}COMMIT;`);
}
const attachmentChats=db=>query(db,`SELECT chat id,max(chatName) name FROM storage_attachment_messages GROUP BY chat ORDER BY name,id;`);
const attachmentRecords=(db,row,offset=0,only=null)=>{
  const key=attachmentKey(row.name), alias=attachmentAlias(key);
  return query(db,`SELECT h.chat,h.id,h.title,h.chatName,h.senderId,h.sender,h.sent,h.size,h.md5,
     (h.md5<>'' AND h.md5=coalesce((SELECT md5 FROM storage_attachment_hashes WHERE id=${text(row.id)}),'')) verified
     FROM storage_attachment_messages h WHERE h.titleKey IN (${text(key)},${text(alias)})
     ${only?`AND h.chat=${text(only.chat)} AND h.id=${text(only.id)}`:''}
     ORDER BY verified DESC,h.sent DESC,h.chat,h.id LIMIT ${only?1:51} OFFSET ${uint(offset,1000000)};`);
};
const attachmentHash=async(db,id)=>(await query(db,`SELECT md5 FROM storage_attachment_hashes WHERE id=${text(id)};`))[0]?.md5;
async function storeAttachmentHash(db,row,digest){
  await query(db,`INSERT OR REPLACE INTO storage_attachment_hashes VALUES(${text(row.id)},${text(digest)});`);
}
async function updateVerifiedAttachments(db,gen,ids=null){
  const scope=ids?` AND a.id IN (${selectionIDs(ids)})`:'';
  const g=text(gen);
  const matches=`SELECT a.gen,a.id,h.chat,h.chatName,h.id message,'message-content-hash' method,h.sent,
    row_number() OVER(PARTITION BY a.id,h.chat ORDER BY h.sent DESC,h.id) AS n
    FROM assets a JOIN storage_attachment_hashes d ON d.id=a.id
    JOIN storage_attachment_names k ON k.gen=a.gen AND k.id=a.id
    JOIN storage_attachment_messages h ON h.titleKey IN(k.titleKey,k.alias) AND h.md5=d.md5
    WHERE a.gen=${g}${scope}`;
  await query(db,`BEGIN IMMEDIATE;
    INSERT OR REPLACE INTO storage_refs SELECT gen,id,chat,chatName,message,method,sent FROM (${matches}) WHERE n=1;
    WITH linked AS(SELECT a.id,CASE WHEN count(r.chat)=1 THEN max(r.chat) ELSE '' END chat,
      CASE WHEN count(r.chat)=1 THEN max(r.name) ELSE '' END name FROM assets a
      JOIN storage_attachment_hashes d ON d.id=a.id LEFT JOIN storage_refs r ON r.gen=a.gen AND r.id=a.id
      WHERE a.gen=${g}${scope} GROUP BY a.id)
    UPDATE assets AS a SET chat=linked.chat,chatName=linked.name FROM linked WHERE a.gen=${g} AND a.id=linked.id;
    COMMIT;`);
}
async function keepScope(db,filters,basket){
  const where=filterWhere(filters,basket);
  const result=await query(db,`CREATE TEMP TABLE keep_result(kept INTEGER);
    BEGIN IMMEDIATE;
    INSERT OR IGNORE INTO kept SELECT a.rel ${indexFrom} WHERE ${where};
    INSERT INTO keep_result VALUES(changes());
    ${basket.token?`DELETE FROM storage_selection WHERE token=${text(basket.token)} AND EXISTS(
       SELECT 1 FROM assets a JOIN kept k ON k.rel=a.rel WHERE a.gen=${current} AND a.id=storage_selection.id);`:''}
    COMMIT; SELECT NULL id,kept FROM keep_result UNION ALL
      SELECT a.id,NULL ${indexFrom} WHERE a.gen=${current} AND a.id IN (${selectionIDs(basket.ids||[])}) AND ${kept};`);
  return {kept:result[0].kept,cleared:result.slice(1).map(r=>r.id),...(basket.token&&{selection:await selectionInfo(db,basket.token)})};
}
async function lensDimensions(db,mode){
  const now=Date.now(), days=(d)=>now-d*86400000;
  const groups=mode==='size'?[
    ['1 GB 及以上',{min:1024**3}],['100 MB–1 GB',{min:100*1024**2,max:1024**3}],
    ['10–100 MB',{min:10*1024**2,max:100*1024**2}],['小于 10 MB',{max:10*1024**2}],
  ]:mode==='age'?[
    ['近 30 天',{after:days(30)}],['30–90 天',{after:days(90),before:days(30)-1}],['90 天以上',{before:days(90)-1}],
  ]:null;
  if(!groups)throw new Error('invalid_request');
  const where=(f)=>[f.min&&`size>=${f.min}`,f.max&&`size<${f.max}`,f.after&&`time>=${f.after}`,f.before&&`time<=${f.before}`].filter(Boolean).join(' AND ');
  const rows=await query(db,`WITH scoped AS (SELECT size,time,allocated FROM assets WHERE gen=${current} GROUP BY physical)
    ${groups.map(([,f],i)=>`SELECT ${i} AS idx,count(*) count,coalesce(sum(allocated),0) bytes FROM scoped WHERE ${where(f)}`).join(' UNION ALL ')};`);
  return rows.map(r=>({...r,label:groups[r.idx][0],filters:groups[r.idx][1]}));
}
async function lens(db,chat){
  const source=chat===null?'':chat;
  return query(db,`WITH scoped AS (SELECT kind,time,allocated ${indexFrom}
    WHERE a.gen=${current} AND coalesce(e.chat,a.chat)=${text(source)} GROUP BY a.physical)
    SELECT kind,count(*) count,sum(allocated) bytes,
      sum(CASE WHEN time>=${Date.now()-30*86400000} THEN allocated ELSE 0 END) recent,
      sum(CASE WHEN time<${Date.now()-30*86400000} AND time>=${Date.now()-90*86400000} THEN allocated ELSE 0 END) middle,
      sum(CASE WHEN time<${Date.now()-90*86400000} THEN allocated ELSE 0 END) old FROM scoped GROUP BY kind ORDER BY bytes DESC;`);
}
module.exports = { query,text,init,values,list,stats,get,alternates,current,select,lens,lensDimensions,attributionCandidates,assignReferences,references,prepareDuplicateWork,sqliteFailure,
  createSelection,selectionInfo,patchSelection,reviewRows,selectedRows,removeFromIndex,attachmentNameValues,backfillAttachmentNames,
  attachmentCursors,attachmentCoverage,setAttachmentPass,saveAttachmentPage,attachmentChats,attachmentRecords,attachmentHash,storeAttachmentHash,updateVerifiedAttachments,keepScope };
