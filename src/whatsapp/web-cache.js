'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');

const literal = (s) => `CAST(X'${Buffer.from(String(s)).toString('hex')}' AS TEXT)`;
const stamp = (value) => Math.max(0, Math.trunc(Number(value)) || 0);
const packed = (value) => literal(JSON.stringify(value));
const groupKind = (id) => id.endsWith('@g.us') ? 1 : 0;
const { SQLITE_BIN: sqlite, SQLITE_NULL, sqliteInitArgs } = require('../shared/sqlite-bin');

function execute(filename, sql, { write = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(sqlite, ['-batch', '-bail', '-json', ...sqliteInitArgs(), filename], { stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '', bytes = 0;
    const timer = setTimeout(() => { child.kill(); reject(new Error('cache_timeout')); }, 15000);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 64 * 1024 * 1024) { child.kill(); reject(new Error('cache_response_too_large')); }
      else output += chunk;
    });
    child.stdin.on('error', () => {});
    child.on('error', () => { clearTimeout(timer); reject(new Error('cache_unavailable')); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error('cache_query_failed'));
      try { resolve(output.trim() ? JSON.parse(output) : []); } catch { reject(new Error('cache_response_invalid')); }
    });
    const secure = write ? 'PRAGMA secure_delete=ON;\n' : '';
    child.stdin.end(`.timeout 4000\n.output ${SQLITE_NULL}\n${secure}.output stdout\n${sql}\n`);
  });
}

const chatRecord = (chat) => ({ id: chat.id, name: chat.name || null, isGroup: !!chat.isGroup,
  unreadCount: chat.unreadCount || 0, lastMessageTime: chat.lastMessageTime || null, lastMessageId: chat.lastMessageId || null,
  lastMessage: chat.lastMessage ? { body: chat.lastMessage.body || '', type: chat.lastMessage.type, fromMe: !!chat.lastMessage.fromMe,
    senderName: chat.lastMessage.senderName || null, author: chat.lastMessage.author || null } : null });

function messageRecord(m) {
  const { id, body, type, timestamp, time, senderName, from, author, fromMe, hasMedia, mentions, filename, quote } = m;
  const compactQuote = quote && typeof quote === 'object' ? {
    sender: quote.sender,
    text: quote.text,
    ...(quote.type ? { type: quote.type } : {}),
    ...(quote.targetId ? { targetId: quote.targetId } : {}),
    ...(quote.stanzaId ? { stanzaId: quote.stanzaId } : {}),
    ...(quote.filename ? { filename: quote.filename } : {}),
    ...(quote.durationMs ? { durationMs: quote.durationMs } : {}),
    ...(quote.hasMedia ? { hasMedia: true } : {}),
    ...(typeof quote.mediaUrl === 'string' && quote.mediaUrl.length <= 16384 ? { mediaUrl: quote.mediaUrl } : {}),
  } : undefined;
  return { id, body, type, timestamp, time, senderName, from, author, fromMe, hasMedia, mentions,
    ...(typeof filename==='string'?{filename:filename.slice(0,300)}:{}),
    ...(compactQuote ? { quote: compactQuote } : {}) };
}

async function openWebCache(root, account) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const filename = path.join(root, `${createHash('sha256').update(account).digest('hex')}.sqlite`);
  await (await fs.open(filename, 'a', 0o600)).close();
  await fs.chmod(filename, 0o600);
  let tail = Promise.resolve();
  const run = (sql, options) => {
    const work = tail.then(() => execute(filename, sql, options));
    tail = work.catch(() => {});
    return work;
  };
  await run(`.output ${SQLITE_NULL}\nPRAGMA journal_mode=WAL;\n.output stdout\nCREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, ts INTEGER, data TEXT);
    CREATE TABLE IF NOT EXISTS messages (chat TEXT, id TEXT, ts INTEGER, kind INTEGER, body TEXT, sender TEXT, type TEXT, data TEXT, PRIMARY KEY(chat,id));
    CREATE INDEX IF NOT EXISTS messages_time ON messages(ts DESC);
    CREATE INDEX IF NOT EXISTS messages_thread ON messages(chat,ts DESC);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);`, { write: true });
  const putMessages = (chatId, messages) => messages.filter((m) => typeof m.id === 'string' && m.id).map((m) => `INSERT OR REPLACE INTO messages VALUES (${literal(chatId)},${literal(m.id)},${stamp(m.timestamp)},${groupKind(chatId)},${literal(m.body || '')},${literal(m.fromMe ? '我' : m.senderName || m.author || m.from || '')},${literal(m.type || 'chat')},${packed(messageRecord(m))});`).join('\n');
  const putChat = (chat) => `INSERT OR REPLACE INTO chats VALUES (${literal(chat.id)},${stamp(chat.lastMessageTime)},${packed(chatRecord(chat))});`;
  const transaction = (statements) => `BEGIN IMMEDIATE;\n${statements}\nCOMMIT;`;
  return {
    idle: () => tail,
    replaceChats: (chats) => run(transaction(`DELETE FROM chats;\n${chats.filter((c) => c.id).map(putChat).join('\n')}\nINSERT OR REPLACE INTO meta VALUES ('indexAt',${literal(new Date().toISOString())});`), { write: true }),
    listChats: async () => (await run('SELECT data FROM chats ORDER BY ts DESC,id;')).map((r) => JSON.parse(r.data)),
    hasIndex: async () => !!(await run("SELECT value FROM meta WHERE key='indexAt';"))[0],
    writeMessages: (chatId, messages) => run(transaction(putMessages(chatId, messages)), { write: true }),
    async record(chat, message, removeId = null) {
      if (!chat.id || !message.id) return;
      return run(transaction(`${putChat(chat)}\n${removeId ? `DELETE FROM messages WHERE chat=${literal(chat.id)} AND id=${literal(removeId)};` : ''}\n${putMessages(chat.id, [message])}`), { write: true });
    },
    removeChat: (id) => run(transaction(`DELETE FROM chats WHERE id=${literal(id)}; DELETE FROM messages WHERE chat=${literal(id)};`), { write: true }),
    async activeThreads() {
      return (await run('SELECT m.chat FROM messages m JOIN chats c ON c.id=m.chat GROUP BY m.chat ORDER BY max(m.ts) DESC LIMIT 8;')).map((r) => r.chat);
    },
    async indexPage(chatId,{from=0,until=0,cursor}={}){
      const where=[`chat=${literal(chatId)}`];
      if(from)where.push(`ts>=${stamp(from)}`);
      if(until)where.push(`ts<${stamp(until)}`);
      if(cursor)where.push(`(ts,id)<(${stamp(cursor.ts)},${literal(cursor.id)})`);
      const rows=await run(`SELECT ts,id,data FROM messages WHERE ${where.join(' AND ')} ORDER BY ts DESC,id DESC LIMIT 65;`);
      const last=rows[63];return {rows:rows.slice(0,64).map(r=>JSON.parse(r.data)),cursor:rows.length>64?{ts:last.ts,id:last.id}:null};
    },
    async thread(id) {
      return (await run(`SELECT data FROM messages WHERE chat=${literal(id)} ORDER BY ts DESC,id DESC LIMIT 200;`)).map((r) => JSON.parse(r.data)).reverse();
    },
    async dateContext(chatId, startTs, endTs) {
      const inDay = await run(`SELECT id FROM messages WHERE chat=${literal(chatId)} AND ts>=${stamp(startTs)} AND ts<${stamp(endTs)} ORDER BY ts ASC, id ASC LIMIT 1;`);
      if (inDay.length) {
        const targetId = inDay[0].id;
        return { ok: true, targetId, matchedExactDay: true, messages: await this.messageContext(chatId, targetId, { before: 12, after: 24 }) };
      }
      const earlier = await run(`SELECT id FROM messages WHERE chat=${literal(chatId)} AND ts>0 AND ts<${stamp(endTs)} ORDER BY ts DESC, id DESC LIMIT 1;`);
      if (earlier.length) {
        const targetId = earlier[0].id;
        return { ok: true, targetId, matchedExactDay: false, messages: await this.messageContext(chatId, targetId, { before: 20, after: 12 }) };
      }
      return null;
    },
    async chatMedia(chatId, { category = 'all', limit = 80, offset = 0 } = {}) {
      const max = Math.max(1, Math.min(200, Number(limit) || 80));
      const off = Math.max(0, Number.isInteger(offset) ? offset : 0);
      const filter = category === 'image' ? `type='image'`
        : category === 'video' ? `type='video'`
        : category === 'document' ? `type='document'`
        : category === 'link' ? `(instr(lower(body),'http://')>0 OR instr(lower(body),'https://')>0)`
        : `(type IN ('image','video','document') OR instr(lower(body),'http://')>0 OR instr(lower(body),'https://')>0)`;
      const rows = await run(`SELECT data FROM messages WHERE chat=${literal(chatId)} AND ${filter} ORDER BY ts DESC, id DESC LIMIT ${max + 1} OFFSET ${off};`);
      const items = rows.slice(0, max).map((r) => JSON.parse(r.data));
      const hasMore = rows.length > max;
      return { ok: true, items, hasMore, nextOffset: hasMore ? off + max : null };
    },
    async messageContext(chatId,id,{before=12,after=12}={}) {
      const older=Number.isInteger(before)&&before>=0&&before<=25?before+1:13, newer=Number.isInteger(after)&&after>=0&&after<=25?after:12;
      const stanza = typeof id === 'string' && id.startsWith('stanza:') ? id.slice(7) : '';
      const anchorWhere = stanza
        ? `chat=${literal(chatId)} AND (id=${literal(stanza)} OR id LIKE ${literal('%_' + stanza)} OR instr(id,${literal('_' + stanza + '_')})>0) ORDER BY ts DESC, id DESC LIMIT 1`
        : `chat=${literal(chatId)} AND id=${literal(id)}`;
      const rows = await run(`WITH anchor AS (SELECT ts,id FROM messages WHERE ${anchorWhere}),
        before AS (SELECT m.ts,m.id,m.data FROM messages m,anchor a WHERE m.chat=${literal(chatId)} AND (m.ts,m.id)<=(a.ts,a.id) ORDER BY m.ts DESC,m.id DESC LIMIT ${older}),
        after AS (SELECT m.ts,m.id,m.data FROM messages m,anchor a WHERE m.chat=${literal(chatId)} AND (m.ts,m.id)>(a.ts,a.id) ORDER BY m.ts,m.id LIMIT ${newer})
        SELECT * FROM before UNION ALL SELECT * FROM after ORDER BY ts,id;`);
      return rows.map((r) => JSON.parse(r.data));
    },
    async search(f,page) {
      const field=f.reader?'m.sender':"json_extract(c.data,'$.name')";
      const where=[];
      if (f.q) where.push(`instr(lower(m.body),lower(${literal(f.q)}))>0 OR instr(lower(COALESCE(${field},'')),lower(${literal(f.q)}))>0`);
      if(f.chatId)where.push(`m.chat=${literal(f.chatId)}`);
      if (f.sender) where.push(`instr(lower(m.sender),lower(${literal(f.sender)}))>0`);
      if (f.from) where.push(`m.ts>=${stamp(f.from)}`);
      if (f.until) where.push(`m.ts<${stamp(f.until)}`);
      if (f.kind !== 'all') where.push(`m.kind=${f.kind === 'group' ? 1 : 0}`);
      if (f.type === 'image_video') where.push("m.type IN ('image','video')");
      else if (f.type === 'link') where.push("instr(lower(m.body),'http://')>0 OR instr(lower(m.body),'https://')>0");
      else if (f.type === 'media') where.push("m.type NOT IN ('chat','image','revoked') AND json_extract(m.data,'$.hasMedia')=1");
      else if (f.type !== 'all') where.push(`m.type=${literal(f.type)}`);
      if (!where.length) where.push('1=1');
      const limit=Number.isInteger(page?.limit)?Math.min(100,Math.max(1,page.limit)):100;
      const offset=Number.isSafeInteger(page?.offset)&&page.offset>=0?page.offset:0;
      const rows = await run(`SELECT c.data chat,m.data message FROM messages m JOIN chats c ON c.id=m.chat WHERE ${where.map((s) => `(${s})`).join(' AND ')} ORDER BY m.ts DESC,m.id DESC LIMIT ${limit+1} OFFSET ${offset};`);
      const [coverage] = await run('SELECT COUNT(*) count,MIN(NULLIF(m.ts,0)) first,MAX(NULLIF(m.ts,0)) last FROM messages m JOIN chats c ON c.id=m.chat;');
      return { coverage, hits: rows.slice(0, limit).map((r) => ({ chat: JSON.parse(r.chat), message: JSON.parse(r.message) })), more: rows.length > limit };
    },
    async stats() {
      const [r] = await run("SELECT (SELECT COUNT(*) FROM chats) chats,(SELECT COUNT(*) FROM messages) messages,(SELECT value FROM meta WHERE key='indexAt') indexAt;");
      return { ...r, bytes: (await fs.stat(filename)).size };
    },
  };
}

module.exports = { openWebCache };
