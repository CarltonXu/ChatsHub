'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const { SQLITE_BIN, sqliteInitArgs } = require('../shared/sqlite-bin');
const execute = promisify(execFile);
const ident = (value) => '"' + value.replaceAll('"','""') + '"';
const sql = async (file, query) => {
  try {
    const { stdout } = await execute(SQLITE_BIN, ['-batch','-bail','-readonly','-json',...sqliteInitArgs(),file,`PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; ${query}`], { timeout: 5000, maxBuffer: 16 * 1024 ** 2 });
    return stdout.trim() ? JSON.parse(stdout) : [];
  } catch { throw new Error('sqlite_schema'); }
};
const columns = async (file, table) => new Set((await sql(file, `PRAGMA table_info(${ident(table)})`)).map((r) => r.name));
const col = (fields, options, alias = 'm') => { const name = options.find((n) => fields.has(n)); return name ? `${alias}.${ident(name)}` : 'NULL'; };
const SESSION_UNREAD_COLUMNS = ['unread_count','unreadCount','unReadCount','un_read_count','unread_message_count','unread','unRead','nUnreadCount','m_nUnreadCount','m_nUnReadCount'];

async function createPlainReader(sessionDb) {
  const fh = await fs.open(sessionDb,'r');
  const head = Buffer.alloc(16);
  try { await fh.read(head); } finally { await fh.close(); }
  if (head.toString('ascii') !== 'SQLite format 3\0') throw new Error('encrypted_snapshot');
  const sessions = await columns(sessionDb,'SessionTable');
  if (!sessions.has('username')) throw new Error('sqlite_schema');
  const directory = path.join(path.dirname(path.dirname(sessionDb)),'message');
  const files = (await fs.readdir(directory).catch(() => [])).filter((n) => /^message_\d+\.db$/i.test(n)).sort();
  if (!files.length || files.length > 32) throw new Error('sqlite_schema');
  const catalog = new Map();
  for (const name of files) {
    const file = path.join(directory,name);
    const tables = await sql(file, "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'Msg_*'");
    for (const { name: table } of tables) {
      if (!/^Msg_[a-f0-9]{32}$/i.test(table)) continue;
      const key = table.toLowerCase();
      const stores = catalog.get(key) || [];
      stores.push({ file, table }); catalog.set(key, stores);
    }
  }
  return async (_resources, _db, _key, action, id, limit, offset) => {
    if (action === 'sessions') return sql(sessionDb, `SELECT m.username, ${col(sessions,['nickname','nick_name','remark'])} nickname, ${col(sessions,['last_timestamp','sort_timestamp'])} last_timestamp, ${col(sessions,SESSION_UNREAD_COLUMNS)} unread_count FROM SessionTable m`);
    const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(500, limit)) : 100;
    const safeOffset = Number.isInteger(offset) ? Math.max(0, Math.min(100000, offset)) : 0;
    const hash = createHash('md5').update(id).digest('hex');
    const rows = [];
    for (const { file, table } of catalog.get(`msg_${hash}`) || []) {
      const fields = await columns(file,table), names = await columns(file,'Name2Id');
      if (!fields.has('create_time') || !fields.has('local_type') || !fields.has('message_content')) throw new Error('sqlite_schema');
      const join = fields.has('real_sender_id') && names.has('user_name');
      rows.push(...await sql(file, `SELECT m.create_time,m.local_type, CASE WHEN typeof(m.message_content)='text' THEN m.message_content ELSE '' END message_content,
        ${col(fields,['server_id'])} server_id, ${col(fields,['local_id','id'])} local_id, ${col(fields,['computed_is_send','is_send'])} is_send,
        ${join ? 'n.user_name' : col(fields,['sender_username'])} sender_username FROM ${ident(table)} m ${join ? 'LEFT JOIN Name2Id n ON n.rowid=m.real_sender_id' : ''}
        ORDER BY m.create_time DESC,m.rowid DESC LIMIT ${safeOffset + safeLimit}`));
    }
    return rows.sort((a,b) => b.create_time - a.create_time).slice(safeOffset, safeOffset + safeLimit);
  };
}
module.exports = { createPlainReader, SESSION_UNREAD_COLUMNS };
