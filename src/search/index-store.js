'use strict';
const fs=require('node:fs/promises');
const {spawn}=require('node:child_process');
const {sql,regular}=require('../backup/store');
const {createSqliteSession}=require('../shared/sqlite-worker');
const {SQLITE_BIN,SQLITE_NULL,sqliteInitArgs}=require('../shared/sqlite-bin');
const schema=`
CREATE TABLE IF NOT EXISTS prefs(key TEXT PRIMARY KEY,value TEXT);
CREATE TABLE IF NOT EXISTS chats(scope TEXT NOT NULL,id TEXT NOT NULL,name TEXT NOT NULL,isGroup INTEGER NOT NULL,stamp INTEGER NOT NULL,PRIMARY KEY(scope,id));
CREATE TABLE IF NOT EXISTS checkpoints(scope TEXT NOT NULL,chat TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,chat));
CREATE TABLE IF NOT EXISTS items(key INTEGER PRIMARY KEY,scope TEXT NOT NULL,chat TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,ts INTEGER NOT NULL,body TEXT NOT NULL,sender TEXT NOT NULL,file TEXT NOT NULL,details TEXT,extra TEXT NOT NULL DEFAULT '',UNIQUE(scope,chat,id,kind));
CREATE INDEX IF NOT EXISTS item_time ON items(scope,kind,ts DESC,key DESC);`;
const ftsSchema=`
CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(body,sender,file,extra,content='items',content_rowid='key',tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS ix_insert AFTER INSERT ON items BEGIN INSERT INTO words(rowid,body,sender,file,extra) VALUES(new.key,new.body,new.sender,new.file,new.extra); END;
CREATE TRIGGER IF NOT EXISTS ix_delete AFTER DELETE ON items BEGIN INSERT INTO words(words,rowid,body,sender,file,extra) VALUES('delete',old.key,old.body,old.sender,old.file,old.extra); END;
CREATE TRIGGER IF NOT EXISTS ix_update AFTER UPDATE OF body,sender,file,extra ON items WHEN new.body<>old.body OR new.sender<>old.sender OR new.file<>old.file OR new.extra<>old.extra BEGIN
 INSERT INTO words(words,rowid,body,sender,file,extra) VALUES('delete',old.key,old.body,old.sender,old.file,old.extra);
 INSERT INTO words(rowid,body,sender,file,extra) VALUES(new.key,new.body,new.sender,new.file,new.extra); END;`;
function run(file,statement,read=false){
  return new Promise((resolve,reject)=>{
    const p=spawn(SQLITE_BIN,['-batch','-bail','-json',...sqliteInitArgs(),...(read?['-readonly']:[]),file],{stdio:['pipe','pipe','ignore']});
    const output=[];let bytes=0,error;
    const limit=setTimeout(()=>{error=new Error('索引操作超时');p.kill();},15000);limit.unref?.();
    p.stdout.on('data',b=>{bytes+=b.length;if(bytes>12*1024*1024){error=new Error('索引响应过大');p.kill();}else output.push(b);});
    p.stdin.on('error',()=>{});p.on('error',e=>{error=e;});
    p.on('close',code=>{clearTimeout(limit);if(error||code!==0)return reject(error||new Error('本机索引不可读或当前 SQLite 不支持全文索引。'));try{const text=Buffer.concat(output).toString().trim();resolve(text?JSON.parse(text):[]);}catch(e){reject(e);}});
    p.stdin.end(`.timeout 4000\nPRAGMA temp_store=MEMORY;\n${statement}`);
  });
}
const text=(v,n)=>typeof v==='string'?v.replaceAll('\0','').slice(0,n):'';
const stamp=v=>Number.isSafeInteger(v)&&v>0?v:0;
const cleanId=v=>typeof v==='string'&&v.length>0&&v.length<=512&&!v.includes('\0');
const upsert=(scope,chat,id,kind,ts,body,sender,file,details)=>`INSERT INTO items(scope,chat,id,kind,ts,body,sender,file,details) VALUES(${[scope,chat,id,kind,stamp(ts),text(body,8192),text(sender,200),text(file,300),details].map(sql).join(',')}) ON CONFLICT(scope,chat,id,kind) DO UPDATE SET ts=excluded.ts,body=excluded.body,sender=excluded.sender,file=excluded.file,details=excluded.details WHERE items.ts<>excluded.ts OR items.body<>excluded.body OR items.sender<>excluded.sender OR items.file<>excluded.file OR items.details IS NOT excluded.details;`;
const featureProbe=`
CREATE TABLE items(key INTEGER PRIMARY KEY,body TEXT);
CREATE VIRTUAL TABLE words USING fts5(body,content='items',content_rowid='key',tokenize='trigram');
CREATE TRIGGER ix AFTER INSERT ON items BEGIN INSERT INTO words(rowid,body) VALUES(new.key,new.body); END;
INSERT INTO items(body) VALUES('本机全文索引');
SELECT count(*) AS matches FROM words WHERE words MATCH '全文索';`;
const removeFTSTriggers=['ix_insert','ix_delete','ix_update'].map(name=>`DROP TRIGGER IF EXISTS ${name};`).join(' ');
async function openSearchIndex(file,{execute:customExecute}={}){
  if(!await regular(file,true))await (await fs.open(file,'wx',0o600)).close();
  await fs.chmod(file,0o600);
  const rwSession=customExecute?null:createSqliteSession(file,{readonly:false});
  const roSession=customExecute?null:createSqliteSession(file,{readonly:true});
  const execute=customExecute||((target,statement,readonly=false,options)=>target===':memory:'?run(target,statement,readonly):(readonly?roSession:rwSession).execute(statement,options));
  const [probe]=await execute(':memory:',featureProbe).catch(()=>[]);
  const trigram=probe?.matches===1;
  await execute(file,`.output ${SQLITE_NULL}\nPRAGMA journal_mode=WAL;\n.output stdout\n${schema}`);
  if(!trigram){
    // Older macOS builds ship a different SQLite. Drop hooks before modifying
    // items; leaving any former FTS tables untouched permits a later upgrade.
    await execute(file,`BEGIN IMMEDIATE; ${removeFTSTriggers} DELETE FROM prefs WHERE key='fts-active'; COMMIT;`);
  }
  if(!(await execute(file,'PRAGMA table_info(items);',true)).some(col=>col.name==='details'))await execute(file,'ALTER TABLE items ADD COLUMN details TEXT;');
  if(!(await execute(file,'PRAGMA table_info(items);',true)).some(col=>col.name==='extra'))await execute(file,"ALTER TABLE items ADD COLUMN extra TEXT NOT NULL DEFAULT '';");
  if(trigram){
    const [active]=await execute(file,"SELECT value FROM prefs WHERE key='fts-active';",true);
    const [version]=await execute(file,"SELECT value FROM prefs WHERE key='fts-version';",true);
    const migrate = active?.value !== '1' || version?.value !== '2';
    await execute(file,`BEGIN IMMEDIATE;
      ${migrate ? `${removeFTSTriggers} DROP TABLE IF EXISTS words;` : ''}
      ${ftsSchema}
      ${migrate ? "INSERT INTO words(words) VALUES('rebuild'); INSERT OR REPLACE INTO prefs VALUES('fts-active','1'); INSERT OR REPLACE INTO prefs VALUES('fts-version','2');" : ''}
      COMMIT;`);
  }
  let tail=Promise.resolve(), compactBarrier=Promise.resolve();
  const write=command=>{const pending=tail.then(()=>execute(file,`BEGIN IMMEDIATE;\n${command}\nCOMMIT;`));tail=pending.catch(()=>{});return pending;};
  const read=async(statement,options)=>{await compactBarrier;return execute(file,statement,true,options);};
  const checkpoint=(scope,chat,data)=>`INSERT OR REPLACE INTO checkpoints VALUES(${[scope,chat,JSON.stringify(data)].map(sql).join(',')});`;
  const statSize=async target=>(await fs.stat(target).catch(()=>null))?.size||0;
  return {
    queryBackend:trigram?'fts5_trigram':'sqlite_scan',
    async fileSize(){return (await statSize(file))+(await statSize(`${file}-wal`));},
    async enabledState(){const [row]=await read("SELECT value FROM prefs WHERE key='enabled';");return row?row.value==='true':null;},
    async enabled(){return (await read("SELECT value FROM prefs WHERE key='enabled';"))[0]?.value==='true';},
    enable:value=>write(`INSERT OR REPLACE INTO prefs VALUES('enabled',${sql(value?'true':'false')});`),
    async catalog(scope,chats,{removeAbsent=false}={}){
      const ids=new Set(), statements=[];
      for(const chat of chats){
        if(!cleanId(chat.id)||ids.has(chat.id))continue;ids.add(chat.id);
        const name=text(chat.name,300)||chat.id;
        statements.push(`INSERT INTO chats VALUES(${[scope,chat.id,name,Number(!!chat.isGroup),stamp(chat.lastMessageTime)].map(sql).join(',')}) ON CONFLICT(scope,id) DO UPDATE SET name=CASE WHEN excluded.name=excluded.id THEN chats.name ELSE excluded.name END,isGroup=excluded.isGroup,stamp=excluded.stamp WHERE chats.name<>excluded.name OR chats.isGroup<>excluded.isGroup OR chats.stamp<>excluded.stamp;`);
        statements.push(`INSERT INTO items(scope,chat,id,kind,ts,body,sender,file) SELECT scope,id,'','conversation',stamp,name,'','' FROM chats WHERE scope=${sql(scope)} AND id=${sql(chat.id)} ON CONFLICT(scope,chat,id,kind) DO UPDATE SET ts=excluded.ts,body=excluded.body WHERE items.ts<>excluded.ts OR items.body<>excluded.body;`);
      }
      if(removeAbsent){
        const missing=await read(`SELECT id FROM chats WHERE scope=${sql(scope)};`);
        const removed=missing.filter(row=>!ids.has(row.id)).map(row=>sql(row.id));
        if(removed.length){
          const filter=`scope=${sql(scope)} AND chat IN (${removed.join(',')})`;
          statements.push(`DELETE FROM items WHERE ${filter}; DELETE FROM checkpoints WHERE ${filter}; DELETE FROM chats WHERE scope=${sql(scope)} AND id IN (${removed.join(',')});`);
        }
      }
      if(statements.length)await write(statements.join('\n'));
    },
    async checkpointRows(scope){const rows=await read(`SELECT chat,data FROM checkpoints WHERE scope=${sql(scope)};`);return new Map(rows.map(x=>[x.chat,JSON.parse(x.data)]));},
    commit(scope,chat,rows,state,key=chat){
      const statements=[];
      for(const row of rows){
        if(!cleanId(row.id))continue;
        const file=text(row.filename,300);
        statements.push(upsert(scope,chat,row.id,file?'attachment':'message',row.timestamp,row.body,row.senderName,file,JSON.stringify({type:text(row.type,40)||null,fromMe:row.fromMe===true,hasMedia:row.hasMedia===true})));
        // A repaired attachment can gain or lose a filename without duplicating the message.
        statements.push(`DELETE FROM items WHERE scope=${sql(scope)} AND chat=${sql(chat)} AND id=${sql(row.id)} AND kind=${sql(file?'message':'attachment')};`);
      }
      statements.push(checkpoint(scope,key,state));return write(statements.join('\n'));
    },
    setExtra(scope, chat, id, extraText) {
      const clean = text(extraText, 4096);
      if (!cleanId(chat) || !cleanId(id) || !clean) return Promise.resolve();
      return write(`UPDATE items SET extra=${sql(clean)} WHERE scope=${sql(scope)} AND chat=${sql(chat)} AND id=${sql(id)} AND extra<>${sql(clean)};`);
    },
    checkpoint:(scope,chat,state)=>write(checkpoint(scope,chat,state)),
    reset:scope=>write(['items','chats','checkpoints'].map(table=>`DELETE FROM ${table}${scope?` WHERE scope=${sql(scope)}`:''};`).join('\n')+(!scope&&trigram?"\nINSERT INTO words(words) VALUES('rebuild');":'')),
    clearNamespace:namespace=>{
      if(!['web','volatile'].includes(namespace))throw new Error('Invalid index namespace');
      const filter=`scope GLOB ${sql(namespace+':*')}`;
      return write(['items','chats','checkpoints'].map(table=>`DELETE FROM ${table} WHERE ${filter};`).join('\n'));
    },
    compact:()=>{let releaseBarrier;const barrier=new Promise(r=>{releaseBarrier=r;});const prev=compactBarrier;compactBarrier=prev.then(()=>barrier);const pending=tail.then(async()=>{await prev;await roSession?.close({markClosed:false});return execute(file,'VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');}).finally(()=>releaseBarrier());tail=pending.catch(()=>{});return pending;},
    async search({q,scopes,kind='all',offset=0,limit=40,chatId,range={},before=null,reader=false,includeTotal=!reader,signal}){
      if(!scopes.length)return {hits:[],...(includeTotal?{total:0,pageSize:Math.max(1,Math.min(100,Number.isInteger(limit)?limit:40))}:{}),nextOffset:null};
      const query=q.trim(), fts=trigram&&[...query].length>=3;
      const phrase=`"${query.replaceAll('"','""')}"`;
      const kinds=kind==='all'?'':kind==='messages'?"AND i.kind IN ('message','attachment')":`AND i.kind=${sql(kind)}`;
      const queryBackend=fts?'fts5_trigram':'sqlite_scan';
      const conditions=fts?`${reader?'{body sender extra} : ':''}${phrase}`:null;
      const match=fts?`words MATCH ${sql(conditions)}`:(reader?['i.body','i.sender','i.extra']:['i.body','i.sender','i.file','i.extra']).map(field=>`instr(lower(${field}),lower(${sql(query)}))>0`).join(' OR ');
      const filters=[chatId?`i.chat=${sql(chatId)}`:null,range.from?`i.ts>=${sql(range.from)}`:null,range.until?`i.ts>0 AND i.ts<${sql(range.until)}`:null,before?`(i.ts,i.key)<(${sql(before.ts)},${sql(before.key)})`:null].filter(Boolean);
      const pageSize=Math.max(1,Math.min(100,Number.isInteger(limit)?limit:40));
      const fromClause=`FROM ${fts?'words JOIN items i ON i.key=words.rowid':'items i'} JOIN chats c ON c.scope=i.scope AND c.id=i.chat
        WHERE i.scope IN (${scopes.map(sql).join(',')}) AND (${match}) ${kinds} ${filters.map(f=>`AND ${f}`).join(' ')}`;
      const rows=await read(`SELECT i.key,i.scope,i.chat,i.id,i.kind,i.ts,${reader?'substr(i.body,1,4096)':'substr(i.body,1,440)'} body,substr(i.extra,1,320) extra,i.sender,i.file,c.name,c.isGroup${reader?',i.details':''} ${fromClause} ORDER BY i.ts DESC,i.key DESC LIMIT ${pageSize+1} OFFSET ${sql(offset)};`,{signal});
      const total=includeTotal?Number((await read(`SELECT count(*) AS total ${fromClause};`,{signal}))[0]?.total||0):null;
      const hits=rows.slice(0,pageSize),more=rows.length>pageSize,last=hits.at(-1);
      return {hits,queryBackend,...(includeTotal?{total,pageSize}:{}),nextOffset:more?offset+pageSize:null,...(reader?{nextKey:more?{ts:last.ts,key:last.key}:null}:{})};
    },
    close:async()=>{await tail;await Promise.all([rwSession?.close(),roSession?.close()]);},
  };
}
module.exports={openSearchIndex,run};
