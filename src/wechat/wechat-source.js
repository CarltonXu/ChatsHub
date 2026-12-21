'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { constants } = require('node:fs');
const path = require('node:path');
const { limiter } = require('../archive/media-scheduler');
const { createWechatReader } = require('./wechat-reader');
const { startWechatMonitor } = require('./wechat-monitor');
const {md5:conversationMd5}=require('../api/conversation-directory');
const { searchWechatWorkspace, readWechatSummaryHistory } = require('./wechat-history');
const { locateWechatDocument, locateWechatDocumentForView, canOpenWechatDocument } = require('./wechat-document');
const { videoLocator, createWechatVideoIndex, locateWechatVideo } = require('./wechat-video');
const { auditWechatImages, findImageScanTemplate } = require('./wechat-image-audit');
const { imageMonths, imageLocator, loadWechatImage, parseImageKeys, decodeStoredImage } = require('./wechat-image');
const { parseWechatMessage, messageType } = require('./wechat-message');
const { countConversations } = require('../../renderer/conversation-list');
const { createPlainReader, SESSION_UNREAD_COLUMNS } = require('./wechat-sqlite');
const { nativeUnread } = require('../../renderer/conversation-unread');
const { createHash } = require('node:crypto');
const {voiceDuration,voiceRecord,isVoiceReference,readVoice,decodeVoiceInWorker}=require('./wechat-voice');
const idOk = (x) => typeof x === 'string' && x.length > 0 && x.length <= 512 && !x.includes('\0');
const pick = (row, fields) => fields.map((key) => row[key]).find((v) => typeof v === 'string' && v || typeof v === 'number' && Number.isFinite(v));
const value = (row, fields) => String(pick(row, fields) ?? '');
const epoch = (x) => { const n = Number(x); return Number.isSafeInteger(n) && n > 0 ? (n > 1e11 ? Math.floor(n / 1000) : n) : null; };

const mediaTypes = new Map([[1,'chat'],[3,'image'],[34,'audio'],[43,'video'],[47,'sticker']]);

function localAvatar(hex) {
  if (typeof hex !== 'string' || hex.length < 16 || hex.length > 256 * 1024 || hex.length % 2 || !/^[a-f0-9]+$/i.test(hex)) return null;
  const bytes = Buffer.from(hex, 'hex');
  const mime = bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a' ? 'png'
    : bytes.subarray(0,3).toString('hex') === 'ffd8ff' ? 'jpeg'
      : bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP' ? 'webp' : null;
  return mime ? `data:image/${mime};base64,${bytes.toString('base64')}` : null;
}

const scopedMessageKey=(chat,kind,key)=>/^[1-9]\d{0,24}$/.test(key||'')?createHash('sha256').update(JSON.stringify([chat,kind,key])).digest('hex').slice(0,32):null;
const session = (row) => {
  const id = value(row, ['username','user_name','userName','talker','sessionId','m_nsUsrName']);
  const unreadCount = nativeUnread({ unreadCount:pick(row,SESSION_UNREAD_COLUMNS) });
  const local=value(row,['last_msg_local_id','lastMsgLocalId']),server=value(row,['last_msg_server_id','lastMsgServerId']);
  const lastMessageKey=local||server, lastMessageServerIdentity=scopedMessageKey(id,'server',server);
  const lastMessageIdentity=scopedMessageKey(id,'local',local)||lastMessageServerIdentity;
  const remark=value(row,['remark']),nickname=value(row,['nickname','nickName','displayName','display_name','name']);
  const sessionKind = specialSessionKind(id, remark || nickname);
  const displayName = specialSessionName(sessionKind, id, remark || nickname) || remark || nickname || id;
  return { id, name:displayName,...(remark?{remark}:{}),...(nickname?{nickname}:{}), ...(sessionKind?{sessionKind}:{}),
    ...(unreadCount != null && { unreadCount }), ...(lastMessageKey && { lastMessageKey }), ...(lastMessageIdentity && {lastMessageIdentity}),
    ...(lastMessageServerIdentity && lastMessageServerIdentity !== lastMessageIdentity ? { lastMessageServerIdentity } : {}),
    preview: value(row, ['summary','last_msg_summary','lastMsgSummary','last_message','lastMessage']).slice(0, 250), isGroup: id.endsWith('@chatroom'), lastMessageTime: epoch(pick(row, ['last_timestamp','lastTimestamp','sort_timestamp','sortTimestamp','last_time','lastTime','lastMsgTime','last_msg_time','nTime'])) };
};

function specialSessionKind(id, name = '') {
  const rawId = String(id || '').trim();
  const lowerId = rawId.toLowerCase();
  const trimmedName = String(name || '').trim().toLowerCase();
  if (!lowerId || lowerId.endsWith('@chatroom') || lowerId.startsWith('wxid_')) return '';
  if (/^gh_|^(?:official[_-]?accounts?|mphelper|newsapp)$/.test(lowerId) || /^(?:公众号|订阅号(?:消息)?|official\s*accounts?|subscription\s*accounts?)$/.test(trimmedName)) return 'official_accounts';
  if (/^brandservicesession|^brandsession|^service[_-]?accounts?$/.test(lowerId) || /^(?:服务号|services?\s*accounts?)$/.test(trimmedName)) return 'service_accounts';
  if (/^notification_messages$|^service[_-]?notifications?$|^notifymessage$/.test(lowerId) || /^(?:服务通知|service\s*notifications?)$/.test(trimmedName)) return 'service_notifications';
  if (/^(?:conversation[_-]?box|chatroom_session_box|@placeholder_foldgroup|folded|minimi[sz]ed[_-]?groups?)$/.test(lowerId) || /^(?:折叠的?群聊|minimi[sz]ed\s*groups?|collapsed\s*groups?)$/.test(trimmedName)) return 'minimized_groups';
  return '';
}

function specialSessionName(kind, id, name = '') {
  if (!kind) return '';
  const trimmed = String(name || '').trim();
  const isPlaceholderName = !trimmed || trimmed === id || /^(?:official|subscription|services?|notification|minimi[sz]ed|collapsed)/i.test(trimmed);
  if (!isPlaceholderName) return '';
  // Keep individual gh_<id> official accounts eligible for contact name hydration unless they carry a generic placeholder name.
  if (kind === 'official_accounts' && /^gh_/i.test(id) && (!trimmed || trimmed === id)) return '';
  return { official_accounts: '公众号', service_accounts: '服务号', service_notifications: '服务通知', minimized_groups: '折叠的群聊' }[kind] || '';
}

function specialSessionAliases(id, kind = '') {
  const aliases = new Set([id]);
  if (!kind) return [...aliases];
  if (kind === 'service_accounts') for (const alias of ['brandsession', 'brandservicesession', 'brandsessionholder']) aliases.add(alias);
  if (kind === 'service_notifications') for (const alias of ['notification_messages', 'notifymessage']) aliases.add(alias);
  if (kind === 'minimized_groups') for (const alias of ['conversationbox', 'conversation_box', 'chatroom_session_box', '@placeholder_foldgroup', 'folded', 'minimized_groups']) aliases.add(alias);
  return [...aliases];
}

const messageTime = (row) => epoch(pick(row, ['create_time','createTime','msg_create_time','time','WCDB_CT_create_time']));

function message(row, groupId, names, avatars, parsed, groupNames) {
  const timestamp = messageTime(row);
  const { type, sender, body, fromMe, label } = parsed;
  const display = (id) => groupNames?.get(id) || names.get(id);
  const senderName = display(sender) || value(row, ['sender_name','senderName','senderNickname','displayName']) || sender || null;
  const quoteMeta = parsed.quoteMeta;
  const quote = parsed.quote ? {
    sender: parsed.quote.sender || display(parsed.quote.senderId) || parsed.quote.senderId,
    text: parsed.quote.text,
    ...(quoteMeta?.type ? { type: quoteMeta.type } : {}),
    ...(quoteMeta?.serverId ? { targetServerId: quoteMeta.serverId } : {}),
    ...(quoteMeta?.title ? { title: quoteMeta.title } : {}),
    ...(quoteMeta?.type === 'document' && quoteMeta?.title ? { filename: quoteMeta.title } : {}),
    ...(quoteMeta?.size ? { fileSize: quoteMeta.size } : {}),
    ...(quoteMeta?.hasMedia ? { hasMedia: true } : {}),
  } : null;
  const mentions = parsed.mentions.map((id) => ({ id, name: id === 'notify@all' ? '所有人' : display(id) || '' })).filter(({ name }) => name);
  const server = value(row, ['server_id','serverId','svr_id','msg_svr_id','WCDB_CT_server_id']);
  const local=value(row,['local_id','localId','id','WCDB_CT_local_id']);
  const stable = server && server !== '0' ? server : value(row,['local_id','localId','id']);
  const recallKey=(kind,value)=>scopedMessageKey(groupId,kind,value);
  const {recall,notice}=parsed;
  const target=recall?.server?recallKey('server',recall.server):recallKey('local',recall?.local);
  const identity=recall?null:{server:recallKey('server',value(row,['chatsHubExactServerId'])||server),local:recallKey('local',local)};
  // Improving notice display must not change existing message/backup identities.
  const identityBody=notice?(type===10000&&!parsed.content.startsWith('<')?parsed.content:''):parsed.legacyBody??body;
  const id = createHash('sha256').update(JSON.stringify([groupId, stable, timestamp, sender, identityBody, parsed.legacyType??type])).digest('hex').slice(0,32);
  const document = parsed.document;
  const voiceRef = type === 34 ? voiceRecord(row, groupId, timestamp) : null;
  return { id, timestamp, senderId: recall||notice?'':sender, senderName: recall?(recall.actor||'微信系统'):notice?'微信系统':senderName, fromMe: recall||notice?false:fromMe, type: recall?'revoked':notice?'system':document ? 'document' : mediaTypes.get(type) || (quote ? 'quote' : label ? 'structured' : 'unsupported'),
    ...(notice?.parts&&{noticeParts:notice.parts}),
    ...(recall?{recallTarget:target,recallByServer:!!recall.server}:identity&&(identity.server||identity.local)?{recallIdentity:identity}:{}),
    ...(document && { attachment:{ name:document.title, size:document.size, openable:canOpenWechatDocument(document.title) } }),
    ...(parsed.rich&&{rich:parsed.rich}),
    ...(type===34 && {durationMs:voiceDuration(parsed.content)}),
    ...(voiceRef && isVoiceReference(voiceRef) && { voiceRef }),
    ...(label ? { label } : {}), ...(quote ? { quote } : {}), ...(mentions.length ? { mentions } : {}), ...(avatars ? { avatarUrl: avatars.get(sender) || null } : {}), hasMedia: !!document || type === 3 || type === 34 || type === 43 || type === 47, body };
}

function isAsciiPath(value) {
  return /^[\x20-\x7e]+$/.test(value);
}

function cleanAccountName(dirName) {
  const trimmed = String(dirName || '').trim();
  if (/^wxid_/i.test(trimmed)) {
    const match = /^(wxid_[^_]+)/i.exec(trimmed);
    if (match) return match[1];
  }
  return trimmed.replace(/_[a-zA-Z0-9]{4}$/, '');
}

function resolveWindowsNativeAccountRoot(accountRoot, { platform = process.platform, publicRoot } = {}) {
  if (platform !== 'win32' || isAsciiPath(accountRoot)) return accountRoot;
  const candidatePublic = [
    publicRoot,
    process.env.PUBLIC,
    path.join(process.env.SystemDrive || 'C:', 'Users', 'Public'),
  ].map((candidate) => String(candidate || '').trim()).find((candidate) => candidate && isAsciiPath(candidate));
  if (!candidatePublic) return accountRoot;
  const canonicalAccount = fsSync.realpathSync.native ? fsSync.realpathSync.native(accountRoot) : fsSync.realpathSync(accountRoot);
  const bridgeId = createHash('sha256').update(path.resolve(accountRoot).toLowerCase()).digest('hex').slice(0, 24);
  const bridgeRoot = path.join(candidatePublic, 'ChatsHub', 'path-bridges');
  const bridgePath = path.join(bridgeRoot, bridgeId);
  try {
    fsSync.mkdirSync(bridgeRoot, { recursive: true });
    if (fsSync.existsSync(bridgePath)) {
      try {
        const existingTarget = fsSync.realpathSync.native ? fsSync.realpathSync.native(bridgePath) : fsSync.realpathSync(bridgePath);
        if (path.resolve(existingTarget).toLowerCase() === path.resolve(canonicalAccount).toLowerCase()) return bridgePath;
      } catch {}
      fsSync.rmSync(bridgePath, { recursive: true, force: true });
    }
    fsSync.symlinkSync(path.resolve(accountRoot), bridgePath, 'junction');
    return bridgePath;
  } catch (error) {
    console.warn('[wechat] 无法为非 ASCII 数据目录建立 native 路径别名:', error?.message || error);
    return accountRoot;
  }
}

async function resolveSessionDbRelative(root) {
  const candidates = [
    path.join('db_storage', 'session', 'session.db'),
    path.join('db_storage', 'session.db'),
  ];
  for (const rel of candidates) {
    const full = path.join(root, rel);
    try {
      if ((await fs.stat(full)).isFile()) {
        await fs.access(full, constants.R_OK);
        return { db: full, rel };
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) throw error;
    }
  }
  throw new Error('account_directory');
}

async function accountDatabase(directory, options = {}) {
  const resolved = await fs.realpath(directory);
  const root = path.basename(resolved) === 'db_storage' ? path.dirname(resolved) : resolved;
  const { db, rel } = await resolveSessionDbRelative(root);
  const nativeRoot = resolveWindowsNativeAccountRoot(root, options);
  const nativeDb = nativeRoot === root ? db : path.join(nativeRoot, rel);
  const account = cleanAccountName(path.basename(root));
  return { db, nativeDb, account, root, nativeRoot };
}

async function listWechatAccounts(directory) {
  const resolved = await fs.realpath(directory);
  try { await accountDatabase(resolved); return [{ directory: resolved, label: path.basename(path.basename(resolved) === 'db_storage' ? path.dirname(resolved) : resolved) }]; }
  catch (error) { if (error.code !== 'ENOENT' && error.message !== 'account_directory') throw error; }
  const entries = await fs.readdir(resolved, { withFileTypes: true });
  const accounts = [];
  for (const entry of entries.slice(0, 256)) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(resolved, entry.name);
    try { await accountDatabase(candidate); accounts.push({ directory: candidate, label: entry.name }); }
    catch (error) { if (!['ENOENT','ENOTDIR'].includes(error.code) && error.message !== 'account_directory') throw error; }
  }
  if (!accounts.length) throw new Error('account_directory');
  return accounts.sort((a,b) => a.label.localeCompare(b.label));
}

async function stageSnapshot(directory, dest) {
  directory = await fs.realpath(directory);
  if (directory.includes('/Containers/com.tencent.xinWeChat/') || directory.includes('/Group Containers/') && /wechat|xinwechat/i.test(directory)) throw new Error('live_directory');
  const root = path.basename(directory) === 'db_storage' ? directory : path.join(directory, 'db_storage');
  const staged = path.join(dest, 'db_storage');
  let bytes = 0, files = 0;
  async function copy(dir, output, depth) {
    if (depth > 6) throw new Error('snapshot_format');
    await fs.mkdir(output, { recursive: true, mode: 0o700 });
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const src = path.join(dir, entry.name), dst = path.join(output, entry.name);
      if (entry.isDirectory()) await copy(src, dst, depth + 1);
      else if (entry.isFile() && /\.db(?:-wal)?$/i.test(entry.name)) {
        const st = await fs.lstat(src);
        if (!st.isFile() || ++files > 2000 || (bytes += st.size) > 2 * 1024 ** 3) throw new Error('snapshot_limit');
        await fs.copyFile(src, dst);
        await fs.chmod(dst, 0o600);
      }
    }
  }
  const filename = path.join(root, 'session', 'session.db');
  for (const item of [root, path.dirname(filename), filename]) {
    if ((await fs.lstat(item)).isSymbolicLink()) throw new Error('snapshot_format');
  }
  await copy(root, staged, 0);
  return path.join(staged, 'session', 'session.db');
}

async function createWechatSource({ directory, resources, staging, key, reader, direct = false }) {
  key = key || '';
  if ((direct || key) && (typeof key !== 'string' || !/^[a-f\d]{64}$/i.test(key))) throw new Error('invalid_key');
  let temp, nativeReader, active = true, running = null, foreground;
  const background = [];
  const exportReaders = new Set();
  function pump() {
    if (running || !active) return;
    const job = foreground || background.shift();
    foreground = undefined;
    if (!job) return;
    running = Promise.resolve().then(() => { if (!active) throw new Error('source_changed'); return job.fn(); })
      .then(job.resolve, job.reject).finally(() => { running = null; pump(); });
  }
  const read = (fn, interactive = false) => new Promise((resolve, reject) => {
    if (!active) return reject(new Error('source_changed'));
    const job = { fn, resolve, reject };
    if (interactive) {
      foreground?.reject(new Error('source_changed'));
      foreground = job;
    } else {
      if (background.length >= 3) return reject(new Error('source_busy'));
      background.push(job);
    }
    pump();
  });
  let imageKeys, imageVerified = false;
  const images = new Map(), videos = new Map(), documents = new Map(), stickers = new Map(), voices = new Map();
  const stop = async () => { active = false; await Promise.allSettled([...exportReaders].map((worker) => worker.stop())); for (const job of [foreground, ...background]) job?.reject(new Error('source_changed')); foreground = undefined; background.length = 0; await nativeReader?.stop(); await running; key = ''; imageKeys?.aes.fill(0); imageKeys = undefined; images.clear(); videos.clear(); documents.clear(); stickers.clear(); voices.clear(); if (temp) await fs.rm(temp, { recursive: true, force: true }); };
  try {
    let db, nativeDb, account, root, nativeRoot;
    if (direct) ({ db, nativeDb, account, root, nativeRoot } = await accountDatabase(directory));
    else {
      await fs.mkdir(staging, { recursive: true, mode: 0o700 });
      temp = await fs.mkdtemp(path.join(staging, 'snapshot-'));
      db = nativeDb = await stageSnapshot(directory, temp);
    }
    if (!reader && key) nativeReader = createWechatReader({ resources, db: nativeDb, key, account });
    const query = reader || (nativeReader
      ? (_resources, _db, _key, action, id, limit, offset, _account, extra) => nativeReader.query(action, id, limit, offset, extra)
      : await createPlainReader(db));
    const videoIndex=direct?createWechatVideoIndex(root):null;
    const videoHardlinks=new Map();
    const videoHardlinkDb=direct?path.join(root,'db_storage','hardlink','hardlink.db'):null;
    const nativeHardlinkDb=direct?path.join(nativeRoot,'db_storage','hardlink','hardlink.db'):null;
    const hasVideoHardlinks=async()=>!!videoHardlinkDb&&await fs.realpath(videoHardlinkDb).catch(()=>null)===videoHardlinkDb;
    async function resolveVideoMapping(digest){
      if(videoHardlinks.has(digest))return videoHardlinks.get(digest);
      if(!await hasVideoHardlinks())return null;
      const record=await read(()=>query(resources,nativeDb,key,'video-path',digest,0,0,account,nativeHardlinkDb));
      if(/^[a-f0-9]{32}$/i.test(record?.resolved_md5||'')){
        videoHardlinks.set(digest,record);
        if(videoHardlinks.size>1024)videoHardlinks.delete(videoHardlinks.keys().next().value);
      }
      return record;
    }
    const serverMessages = new Map(), missingQuotes = new Set();
    const quoteTypeOf = (item) => item.type === 'chat' ? 'text'
      : ['image','video','audio','sticker','document','quote'].includes(item.type) ? item.type
      : item.rich?.kind === 'contact' ? 'contact'
      : item.rich?.kind === 'location' ? 'location'
      : item.rich ? 'link'
      : 'other';
    const recordServerMessage = (chatId, row, item) => {
      const raw = value(row, ['chatsHubExactServerId']) || value(row, ['server_id','serverId','svr_id','msg_svr_id','WCDB_CT_server_id']);
      if (!/^[1-9]\d{0,24}$/.test(raw)) return;
      const key = `${chatId}:${raw}`;
      const text = item.body || item.attachment?.name || item.rich?.title || '';
      serverMessages.set(key, {
        id: item.id,
        timestamp: item.timestamp,
        type: quoteTypeOf(item),
        ...(text ? { text: text.slice(0, 600) } : {}),
        ...(item.attachment?.name ? { filename: item.attachment.name } : {}),
        ...(item.attachment?.size ? { fileSize: item.attachment.size } : {}),
        ...(item.durationMs ? { durationMs: item.durationMs } : {}),
        ...(item.type === 'image' || item.type === 'video' || item.type === 'sticker' ? { hasMedia: true } : {}),
      });
      missingQuotes.delete(key);
      if (serverMessages.size > 4000) serverMessages.delete(serverMessages.keys().next().value);
    };
    const enrichQuoteTarget = (chatId, item) => {
      if (!item.quote?.targetServerId) return;
      const hit = serverMessages.get(`${chatId}:${item.quote.targetServerId}`);
      if (hit) {
        item.quote.targetId = hit.id;
        item.quote.targetTimestamp = hit.timestamp;
        if (hit.type && hit.type !== 'other') item.quote.type = hit.type;
        if (hit.text && (!item.quote.text || /^\[(?:分享消息|引用消息|链接)\]$/.test(item.quote.text))) item.quote.text = hit.text;
        if (hit.filename) item.quote.filename = hit.filename;
        if (hit.fileSize) item.quote.fileSize = hit.fileSize;
        if (hit.durationMs) item.quote.durationMs = hit.durationMs;
        if (hit.hasMedia) item.quote.hasMedia = true;
      } else if (item.timestamp && !item.quote.maxTimestamp) {
        item.quote.maxTimestamp = item.timestamp;
      }
    };
    let chats, ids;
    const names = new Map();
    const hydrate = async (usernames, lookup = query, store=names, strict=false) => {
      if (!direct) return;
      // Secondary metadata is bounded and optional; failure must not hide readable messages.
      const batch = [...new Set(usernames.filter((id) => idOk(id) && !store.has(id)))].slice(0, 120);
      if (!batch.length) return;
      while (store.size + batch.length > 4096) store.delete(store.keys().next().value);
      try {
        const raw = await lookup(resources, db, key, 'names', JSON.stringify(batch), 0, 0, account);
        const entries = Array.isArray(raw) ? raw.map((r) => [session(r).id, value(r, ['remark','nickname','displayName','display_name','name'])]) : Object.entries(raw || {});
        const result = new Map(entries);
        for (const id of batch) {
          const name = result.get(id);
          store.set(id, typeof name === 'string' ? name.trim().slice(0, 256) : '');
        }
      } catch(error) { if(strict)throw error;for (const id of batch) store.set(id, ''); }
    };
    const groupCache = new Map();
    const readGroupNames = async (id, lookup = query, store=groupCache) => {
      if (!direct || !id.endsWith('@chatroom')) return null;
      if (store.has(id)) return store.get(id);
      const names = new Map();
      try {
        const raw = await lookup(resources, db, key, 'group-names', id, 0, 0, account);
        const pairs = Array.isArray(raw) ? raw.map((r) => [session(r).id, value(r, ['groupNickname','group_nickname','nickname','nickName','displayName','name'])]) : Object.entries(raw || {});
        for (const [user, name] of pairs.slice(0, 5000)) if (idOk(user) && typeof name === 'string' && name.trim()) names.set(user, name.trim().slice(0,256));
      } catch { /* Fallback to account contact names. */ }
      store.set(id, names);
      if (store.size > 10) store.delete(store.keys().next().value);
      return names;
    };
    const avatars = new Map(), missingAvatars = new Map();
    const hydrateAvatars = async (usernames) => {
      if (!direct) return;
      const batch = [...new Set(usernames.filter((id) => idOk(id) && !avatars.has(id) && (missingAvatars.get(id)||0)<=Date.now()))].slice(0, 40);
      if (!batch.length) return;
      try {
        const raw = await query(resources, db, key, 'avatars', JSON.stringify(batch), 0, 0, account);
        for(const id of batch){
          const photo=localAvatar(Object.hasOwn(raw||{},id)?raw[id]:null);
          if(photo){avatars.set(id,photo);missingAvatars.delete(id);}else missingAvatars.set(id,Date.now()+30000);
        }
        while(missingAvatars.size>512)missingAvatars.delete(missingAvatars.keys().next().value);
        while (avatars.size > 128) avatars.delete(avatars.keys().next().value);
      } catch { /* Keep placeholders when the local avatar store is unavailable. */ }
    };
    function avatarBudget() {
      let bytes = 8 * 1024 * 1024;
      return { get(id) { const url = avatars.get(id); if (!url || url.length > bytes) return null; bytes -= url.length; return url; } };
    }
    let conversationsLoaded = false;
    const refresh = async () => {
      const rows = await query(resources, db, key, 'sessions', '', 50, 0, account);
      chats = [...new Map(rows.map(session).filter((s) => idOk(s.id)).map((s) => [s.id, s])).values()].sort((a,b) => (b.lastMessageTime || 0) - (a.lastMessageTime || 0));
      ids = new Set(chats.map((c) => c.id));
      conversationsLoaded = true;
    };
    await refresh();
    const readMessages = async (id, limit, offset = 0, { includeAvatars = false, retainMedia = false, interactive = false, anchor = null, range = null, ascending=false } = {}) => {
      if (!ids.has(id)) return { ok: false, error: 'chat_not_found' };
      return read(async () => {
        const currentChat = chats.find((chat) => chat.id === id);
        const queryIds = specialSessionAliases(id, currentChat?.sessionKind);
        const ranged = direct && !!(anchor || range?.from || range?.until);
        const until = range?.until ? Math.min(range.until - 1,2147483647) : 0;
        const end = anchor ? (until ? Math.min(until, anchor.before) : anchor.before) : until;
        let rows = [], readSucceeded = false, lastReadError = null;
        for (const queryId of queryIds) {
          try {
            rows = await query(resources, db, key, ranged ? (ascending?'messages-forward':'messages-range') : 'messages', queryId, limit + 1,
              anchor ? anchor.skip : offset, account, ranged ? `${Math.min(range?.from||0,2147483647)}:${end}` : undefined);
            readSucceeded = true;
            if (rows.length) break;
          } catch (error) {
            if (queryIds.length === 1 || error?.message !== 'db_read_failed') throw error;
            lastReadError = error;
          }
        }
        if (!readSucceeded && lastReadError) throw lastReadError;
        const page = rows.slice(0, limit);
        const parsed = page.map((row) => parseWechatMessage(row, id.endsWith('@chatroom'), account));
        const groupNames = await readGroupNames(id);
        await hydrate([...parsed.flatMap((m) => [m.sender, ...m.mentions, m.quote?.senderId]).filter((user) => !groupNames?.has(user)), ...(includeAvatars && account ? [account] : [])]);
        if (includeAvatars) await hydrateAvatars(parsed.map((m) => m.fromMe ? account : m.sender));
        const photos = includeAvatars ? avatarBudget() : null;
        const messages = page.map((row, index) => {
          const item = message(row, id, names, photos, parsed[index], groupNames);
          if (!item.fromMe && account && parsed[index].mentions.includes(account)) item.mentionedMe = true;
          if (item.fromMe && includeAvatars && account) { item.senderName = groupNames?.get(account) || names.get(account) || '我'; item.avatarUrl ||= photos?.get(account); }
          if (direct && parsed[index].document) {
            documents.set(item.id, { ...parsed[index].document, timestamp:item.timestamp, chatId:id });
            if (!retainMedia) while (documents.size > 800) documents.delete(documents.keys().next().value);
          }
          if (direct && item.type === 'audio') {
            const ref = item.voiceRef || voiceRecord(row, id, item.timestamp);
            if (ref) {
              voices.set(item.id, ref);
              while (voices.size > 1000) voices.delete(voices.keys().next().value);
            }
          }
          if (direct && item.type === 'video') {
            videos.set(item.id, videoLocator(parsed[index].content, item.timestamp, id));
            if (!retainMedia) while (videos.size > 800) videos.delete(videos.keys().next().value);
          }
          if (direct && item.type === 'image') {
            images.set(item.id, imageLocator(row, item.timestamp, id, parsed[index].content));
            if (!retainMedia) while (images.size > 800) images.delete(images.keys().next().value);
          }
          if (direct && item.type === 'sticker' && parsed[index].sticker) {
            stickers.set(item.id, { ...parsed[index].sticker, chatId: id });
            if (!retainMedia) while (stickers.size > 800) stickers.delete(stickers.keys().next().value);
          }
          recordServerMessage(id, row, item);
          return item;
        }).sort((a,b) => (a.timestamp || 0) - (b.timestamp || 0));
        for (const item of messages) enrichQuoteTarget(id, item);
        const hasMore = rows.length > limit;
        const oldest = page.length ? messageTime(page.at(-1)) : null;
        // WCDB's descending range is inclusive; only skip messages tied on the
        // boundary second, rather than replaying every newer page from the start.
        const seekable = !ascending && direct && hasMore && oldest > 0 && oldest <= 2147483647 && page.every((row) => (messageTime(row) || 0) >= oldest);
        let nextAnchor = seekable ? { before: oldest, skip: (anchor?.before === oldest ? anchor.skip : 0) + page.filter((row) => messageTime(row) === oldest).length } : null;
        if (anchor && hasMore && !nextAnchor) throw new Error('db_read_failed');
        const selfName = account && groupNames?.get(account);
        return { ok: true, chat: { id, name: names.get(id) || chats.find((c)=>c.id===id)?.name, isGroup:id.endsWith('@chatroom'),
          ...(selfName ? { selfName } : {}) }, coverage: direct ? 'local_account_page' : 'local_snapshot_page', messages, nextOffset: hasMore ? offset + limit : null, nextAnchor };
      }, interactive);
    };
    async function* workspaceSearch(input,{chatId,signal,progress,range={},filters={},pageSize,checkpointMs}){
      const check=()=>{signal.throwIfAborted();if(!active)throw new Error('source_changed');};
      check();
      const worker=nativeReader?createWechatReader({resources,db,key,account}):null;
      const stop=()=>{void worker?.stop();};
      if(worker)exportReaders.add(worker);
      signal.addEventListener('abort',stop,{once:true});
      const lookup=worker?(_r,_db,_key,action,id,limit,offset,_account,extra)=>worker.query(action,id,limit,offset,extra):query;
      const searchNames=new Map(), searchGroups=new Map();
      try{
        if(chatId&&!ids.has(chatId)&&direct)await readConversations(1,0,{refresh:true});
        const raw=chatId?null:worker?await worker.query('sessions'):null;
        const all=raw?[...new Map(raw.map(session).filter(c=>idOk(c.id)).map(c=>[c.id,c])).values()]
          :chatId?chats:(await readConversations('all',0,{refresh:true})).chats;
        const catalog=(chatId?all.filter(c=>c.id===chatId):all.slice().sort((a,b)=>(b.lastMessageTime||0)-(a.lastMessageTime||0))).map(c=>({...c}));
        if(chatId&&!catalog.length)throw new Error('chat_not_found');
        const unresolved=catalog.filter(c=>c.name===c.id);
        for(let i=0;i<unresolved.length;i+=120){
          check();
          const part=unresolved.slice(i,i+120);
          await hydrate(part.map(c=>c.id),lookup,searchNames);
          for(const c of part){if(searchNames.get(c.id))c.name=searchNames.get(c.id);}
        }
        async function* readPages(id){
          if(!worker){
            let anchor=null, offset=0;
            for(;;){
              check();
              const res=await readMessages(id,64,offset,{anchor,range});
              if(!res.ok)throw new Error('db_read_failed');
              yield [...res.messages].reverse();
              if(res.nextOffset==null)break;
              if(!res.messages.length||res.nextOffset<=offset)throw new Error('db_read_failed');
              offset=res.nextOffset;anchor=res.nextAnchor;
            }
            return;
          }
          const grouped=await readGroupNames(id,lookup,searchGroups);
          check();
          await worker.query('search-open',id,48,0,`${Math.min(range.from||0,2147483647)}:${range.until?Math.min(range.until-1,2147483647):0}`);
          try{
            for(;;){
              check();
              const {rows,more}=await worker.query('archive-next');
              if(more&&!rows.length)throw new Error('db_read_failed');
              const parsed=rows.map(row=>parseWechatMessage(row,id.endsWith('@chatroom'),account));
              await hydrate(parsed.map(m=>m.fromMe?account:m.sender),lookup,searchNames);
              check();
              yield rows.map((row,i)=>{
                const m=message(row,id,searchNames,null,parsed[i],grouped);
                if (direct && m.type === 'image') {
                  images.set(m.id, imageLocator(row, m.timestamp, id, parsed[i].content));
                  while (images.size > 1200) images.delete(images.keys().next().value);
                }
                if (direct && m.type === 'video') {
                  videos.set(m.id, videoLocator(parsed[i].content, m.timestamp, id));
                  while (videos.size > 1200) videos.delete(videos.keys().next().value);
                }
                if (direct && parsed[i].document) {
                  documents.set(m.id, { ...parsed[i].document, timestamp: m.timestamp, chatId: id });
                  while (documents.size > 1200) documents.delete(documents.keys().next().value);
                }
                return {...m,contactName:searchNames.get(m.fromMe?account:m.senderId)};
              });
              if(!more)break;
            }
          }finally{if(!signal.aborted)await worker.query('archive-close').catch(()=>{});}
        }
        check();
        yield* searchWechatWorkspace({chats:catalog,readPages,input,filters,signal,progress,account:!chatId,range,pageSize,checkpointMs});
      }finally{
        signal.removeEventListener('abort',stop);
        if(worker){exportReaders.delete(worker);await worker.stop();}
      }
    }
    async function messageWindow(chatId,timestamp,id,includeAvatars=true) {
      if(!direct||!Number.isSafeInteger(timestamp)||timestamp<1||timestamp>=2147483647)return {ok:false,error:'无法按时间定位这条消息。'};
      if(!ids.has(chatId))await readConversations('all',0,{refresh:true});
      let offset=0, anchor=null, newerSame=[];
      for(;;){
        const older=await readMessages(chatId,40,offset,{range:{until:timestamp+1},anchor,includeAvatars});
        if(!older.ok)return older;
        const present=older.messages.find(m=>m.id===id&&m.timestamp===timestamp);
        if(present){
          const newer=await readMessages(chatId,24,0,{range:{from:timestamp+1},ascending:true,includeAvatars}).catch(()=>null);
          const messages=[...new Map([...older.messages,...newerSame,...(newer?.ok?newer.messages:[])].map(m=>[m.id,m])).values()]
            .sort((a,b)=>(a.timestamp||0)-(b.timestamp||0));
          return {ok:true,messages,chat:older.chat,nextAnchor:older.nextAnchor,targetId:id};
        }
        if(older.nextOffset==null||older.nextOffset<=offset||older.nextAnchor?.before!==timestamp)break;
        newerSame=older.messages.filter(m=>m.timestamp===timestamp).slice(-24);
        offset=older.nextOffset;anchor=older.nextAnchor;
      }
      return {ok:false,error:'原消息已不存在，或本机暂时无法定位。'};
    }
    function openExport(chatId, { from = 0, until = 0, signal, includeMedia = false, backup = false } = {}) {
      // A saved archive plan was validated at creation; its session can briefly leave
      // the conversation list after the source is cleared, then receive messages again.
      if (!active || !direct || !(backup ? idOk(chatId) : ids.has(chatId))) throw new Error('chat_not_found');
      const worker = createWechatReader({ resources, db, key, account });
      exportReaders.add(worker);
      const abort = () => { void worker.stop(); };
      signal?.addEventListener('abort', abort, { once: true });
      const check = () => {
        if (signal?.aborted) throw new Error('export_canceled');
        if (!active) throw new Error('source_changed');
      };
      const lookup = (_resources,_db,_key,action,id,limit,offset,_account,extra) => worker.query(action,id,limit,offset,extra);
      const inGroup = chatId.endsWith('@chatroom');
      const bounds = `${from}:${until ? until-1 : 0}`;
      const directoryCache = new Map(), pendingDirectories = new Map(), monthCache = new Map(), dbCache = new Map(), videoHashes = new Map();
      let cachedNames = 0;
      const serial = limiter(1), heavy = limiter(1), assetTimings = {assetDirectoryMs:0,assetDatabaseMs:0,imageDiskMs:0,imageDecodeMs:0,stickerDownloadMs:0};
      const timing = (key,ms) => {assetTimings[key]+=ms;};
      function archiveMonths(dir) {
        let found=monthCache.get(dir);
        if (!found) { found=imageMonths(dir); monthCache.set(dir,found); }
        return found;
      }
      async function archiveDirectory(dir) {
        const old = directoryCache.get(dir);
        if (old) { directoryCache.delete(dir); directoryCache.set(dir,old); return old; }
        if (pendingDirectories.has(dir)) return pendingDirectories.get(dir);
        const request=(async()=>{
          const before=performance.now();
          const names = new Set(await fs.readdir(dir).catch(()=>[]));
          timing('assetDirectoryMs',performance.now()-before);
          if (names.size > 50000) return names;
          while (directoryCache.size >= 160 || cachedNames + names.size > 180000) {
            const first = directoryCache.keys().next().value;
            cachedNames -= directoryCache.get(first).size; directoryCache.delete(first);
          }
          directoryCache.set(dir,names); cachedNames += names.size;
          return names;
        })().finally(()=>pendingDirectories.delete(dir));
        pendingDirectories.set(dir,request);
        return request;
      }
      async function memoVideoHash(id,read) {
        if (videoHashes.has(id)) return videoHashes.get(id);
        const result=await read();
        if (result) {
          videoHashes.set(id,result);
          if (videoHashes.size>1024) videoHashes.delete(videoHashes.keys().next().value);
        }
        return result;
      }
      function lookupAsset(action,id,extra) {
        const key=`${action}:${id}`;
        if (dbCache.has(key)) return dbCache.get(key);
        const request=serial(async()=>{
          check();
          const before=performance.now();
          try {return await worker.query(action,id,0,0,extra);}
          finally {timing('assetDatabaseMs',performance.now()-before);}
        });
        dbCache.set(key,request);
        if (dbCache.size>2048) dbCache.delete(dbCache.keys().next().value);
        void request.catch(()=>{if(dbCache.get(key)===request)dbCache.delete(key);});
        return request;
      }
      let cursorBatches = 0, cursorMs = 0;
      const unknownCoverage = (reason) => ({complete:false,reason});
      return {
        async *pages() {
          check();
          let opened = false;
          try {
            // A small wire batch also bounds unpacking of compressed large rows.
            await worker.query('archive-open',chatId,64,0,bounds);
            opened = true;
            let groupNames;
            do {
              check();
              const batchStarted = performance.now();
              const { rows, more } = await worker.query('archive-next');
              cursorMs += performance.now()-batchStarted; cursorBatches++;
              check();
              if (!rows.length && more) throw new Error('db_read_failed');
              if (groupNames === undefined) groupNames = await readGroupNames(chatId, lookup);
              const parsed = rows.map((row) => parseWechatMessage(row, inGroup, account));
              await hydrate(parsed.flatMap((m) => [m.fromMe ? account : m.sender, ...m.mentions, m.quote?.senderId]).filter((id) => !groupNames?.has(id)), lookup);
              const records = rows.map((row, index) => {
                const decoded = parsed[index], item = message(row, chatId, names, null, decoded, groupNames);
                if (item.fromMe) { item.senderId = account; item.senderName = groupNames?.get(account) || names.get(account) || '我'; }
                if (includeMedia) {
                  if (decoded.document) item.exportAsset = { ...decoded.document,timestamp:item.timestamp,chatId };
                  else if (item.type === 'image') item.exportAsset = imageLocator(row,item.timestamp,chatId,decoded.content);
                  else if (item.type === 'video') item.exportAsset = videoLocator(decoded.content,item.timestamp,chatId);
                  else if (item.type === 'sticker') item.exportAsset = decoded.sticker;
                  else if (item.type === 'audio') item.exportAsset = voiceRecord(row,chatId,item.timestamp);
                }
                return item;
              });
              yield records;
              if (!more) break;
            } while (true);
          } finally { if (opened && !signal?.aborted && active) await worker.query('archive-close').catch(() => {}); }
        },
        async countArchiveRows() {
          check();
          const scanRoot = path.join(root,'db_storage','message');
          const pattern = chatId.startsWith('gh_') ? /^biz_message(?:_\d+)?\.db$/i : /^message(?:_\d+)?\.db$/i;
          const selector = `${createHash('md5').update(chatId).digest('hex')}:${bounds}`;
          try {
            const entries = (await fs.readdir(scanRoot,{withFileTypes:true})).filter((entry)=>pattern.test(entry.name));
            if (!entries.length || entries.length > 128 || entries.some((entry)=>!entry.isFile())) throw new Error();
            let expected = 0, found = 0;
            for (const entry of entries) {
              check();
              const file = path.join(scanRoot,entry.name);
              if (await fs.realpath(file) !== file) throw new Error();
              const nativeFile = nativeRoot === root ? file : path.join(nativeRoot, 'db_storage', 'message', entry.name);
              const table = await worker.query('archive-has-table',selector,0,0,nativeFile);
              if (!table.length) continue;
              if (table.length !== 1 || Number(table[0].found) !== 1) throw new Error();
              const rows = await worker.query('archive-count',selector,0,0,nativeFile);
              const count = Number(rows[0]?.count);
              if (rows.length !== 1 || !Number.isSafeInteger(count) || count < 0) throw new Error();
              expected += count; found++;
            }
            if (!found) throw new Error();
            return expected;
          } catch {
            check();
            return null;
          }
        },
        async checkCoverage({scanned}) {
          const expected=await this.countArchiveRows();
          if(expected===null)return unknownCoverage('当前未能独立核对微信历史分片。');
          return expected === scanned ? {complete:true,reason:''} : unknownCoverage('本机游标与消息分片计数不同，无法确认全部历史。');
        },
        async avatarsFor(ids) {
          check();
          const batch = ids.filter(idOk).slice(0,40);
          if (!batch.length) return {};
          const rows = await worker.query('avatars',JSON.stringify(batch)).catch(() => null);
          return Object.fromEntries(batch.map((id)=>[id,localAvatar(Object.hasOwn(rows || {},id) ? rows[id] : null)]));
        },
        async media(row, stickers) {
          check();
          const record = row.exportAsset;
          if (!record) throw new Error(({sticker:'sticker_reference_missing',image:'image_reference_missing',video:'video_reference_missing',document:'document_reference_missing',audio:'voice_reference_missing'})[row.type] || 'media_unsupported');
          if (row.category === 'audio') {
            const raw = await readVoice(root, record, (action, chat, time, local, extra) => {
              if (action === 'voice-shard' && nativeRoot && nativeRoot !== root && typeof extra === 'string') {
                const sep = extra.indexOf(':');
                if (sep > 0) {
                  const file = extra.slice(sep + 1);
                  const rel = path.relative(root, file);
                  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) extra = `${extra.slice(0, sep)}:${path.join(nativeRoot, rel)}`;
                }
              }
              return serial(() => {
                check();
                return worker.query(action, chat, time, local, extra);
              });
            });
            const decoded = await heavy(() => decodeVoiceInWorker(raw));
            return { bytes: decoded.wav, ext: 'wav', mime: 'audio/wav' };
          }
          if (row.type === 'sticker') {
            if (!stickers) throw new Error('media_unsupported');
            return {dataUrl:await stickers.resolve(root,{ ...record, resolveUrl:async () => (await lookupAsset('sticker-url',record.md5,nativeRoot))?.url || '', signal,timing })};
          }
          if (row.category === 'document') return locateWechatDocument(root,record,{current:()=>active&&!signal?.aborted,readDirectory:archiveDirectory});
          if (row.category === 'image') {
            const image=await loadWechatImage(root,record, (id) => lookupAsset('image-path',id,nativeRoot), imageKeys,{original:backup,preserveWxgf:backup,readDirectory:archiveDirectory,readMonths:archiveMonths,heavy,timing,signal});
            return typeof image==='string'?{dataUrl:image}:image;
          }
          if (row.category === 'video') {
            const hasMapping=await hasVideoHardlinks();
            const v = await locateWechatVideo(root,record, (id) => hasMapping?lookupAsset('video-path',id,nativeHardlinkDb):null,signal,{index:videoIndex,memoHash:memoVideoHash,heavy});
            return {file:v.file,ext:'mp4',mime:'video/mp4'};
          }
          return null;
        },
        async metrics() {
          const [usage] = await worker.query('archive-metrics').catch(()=>[]);
          return {cursorBatches,cursorMs:Math.round(cursorMs),...Object.fromEntries(Object.entries(assetTimings).map(([key,ms])=>[key,Math.round(ms)])),...usage};
        },
        async close() {
          signal?.removeEventListener('abort',abort);
          exportReaders.delete(worker);
          await worker.stop();
        },
      };
    }
    const readConversations = async (limit, offset = 0, { includeAvatars = false, refresh: forceRefresh = false } = {}) => read(async () => {
      if (direct && offset === 0 && (!conversationsLoaded || forceRefresh)) await refresh();
      const page = limit === 'all' ? chats : chats.slice(offset, offset + limit);
      await hydrate(page.filter((c) => c.name === c.id).map((c) => c.id));
      if (includeAvatars) await hydrateAvatars(page.map((c) => c.id));
      const photos = includeAvatars ? avatarBudget() : null;
      return { ok: true, total: chats.length, categoryCounts: countConversations(chats, 'wechat'), chats: page.map((c) => ({ ...c, name: c.name === c.id ? names.get(c.id) || c.name : c.name, ...(photos ? { avatarUrl: photos.get(c.id) } : {}) })), nextOffset: limit !== 'all' && offset + limit < chats.length ? offset + limit : null };
    });
    return {
      ready: () => active,
      monitorChanges: process.platform !== 'win32' && direct && nativeReader ? notify=>startWechatMonitor({resources,db,key,account},notify) : undefined,
      conversationPagination: true,
      messagePagination: true,
      workspaceSearch,
      messageWindow,
      conversations: readConversations,
      readerConversations:({names:withNames,kind='all',through=50}={})=>read(async()=>{
        if(direct)await refresh();
        const selected=chats.filter(chat=>kind==='all'||chat.isGroup===(kind==='group'));
        // Filter-by-name requests must hydrate the full eligible catalog before paging.
        const needed=withNames?selected:[...selected].sort((a,b)=>(b.lastMessageTime||0)-(a.lastMessageTime||0)||(a.id<b.id?-1:a.id>b.id?1:0)).slice(0,through);
        const lookups=new Map(),unresolved=needed.filter(chat=>chat.name===chat.id&&!names.get(chat.id));
        const resolved=new Map();let partial=false;
        for(let i=0;i<unresolved.length;i+=120){
          const batch=unresolved.slice(i,i+120);
          try{await hydrate(batch.map(chat=>chat.id),query,lookups,true);}catch{partial=true;}
          for(const chat of batch)if(lookups.get(chat.id))resolved.set(chat.id,lookups.get(chat.id));
        }
        return {ok:true,partial,chats:selected.map(chat=>({...chat,name:resolved.get(chat.id)||names.get(chat.id)||chat.name}))};
      }),
      resolveConversation:input=>read(async()=>{
        if(ids.has(input))return input;
        let matches=chats.filter(chat=>conversationMd5(chat.id)===input.toLowerCase());
        if(!matches.length&&direct){await refresh();matches=chats.filter(chat=>conversationMd5(chat.id)===input.toLowerCase());}
        if(matches.length>1)throw new Error('conversation_ambiguous');
        if(!matches.length)throw new Error('chat_not_found');
        return matches[0].id;
      }),
      conversationInfo: async (id) => read(async()=>{
        const chat=chats.find((row)=>row.id===id);
        if (!chat) return {ok:false,error:'chat_not_found'};
        await hydrate([id]);
        return {ok:true,conversation:{...chat,name:chat.name === id ? names.get(id) || id : chat.name}};
      }),
      messages: readMessages,
      rangeMessages:direct?(id,limit,offset,range)=>readMessages(id,limit,offset,{range}):undefined,
      readerSearch:direct?workspaceSearch:undefined,
      readerContext:direct?async(chat,id,timestamp)=>(await messageWindow(chat,timestamp,id,false)).messages||[]:undefined,
      async groupMembers(id){
        if(!direct)return {ok:false,error:'group_snapshot_unavailable'};
        if(!ids.has(id))return {ok:false,error:'chat_not_found'};
        if(!id.endsWith('@chatroom'))return {ok:false,error:'not_a_group'};
        return read(async()=>{
          let raw;
          try{raw=await query(resources,db,key,'group-members',id,0,0,account);}catch{return {ok:false,error:'group_snapshot_unavailable'};}
          if(!Array.isArray(raw)||raw.length>10000)return {ok:false,error:'group_snapshot_unavailable'};
          const users=new Map();
          for(const row of raw){if(!row||typeof row!=='object')continue;const user=value(row,['m_nsUsrName','userName','username','user_name','member_username','wxid','UserName']);if(idOk(user))users.set(user,value(row,['nickname','nickName','m_nsNickName','groupNickname','group_nickname','displayName','display_name']));}
          if(raw.length&&!users.size)return {ok:false,error:'group_snapshot_unavailable'};
          const nick=await readGroupNames(id,query,new Map());
          const contact=new Map();let list=[...users.keys()];
          for(let i=0;i<list.length;i+=120)await hydrate(list.slice(i,i+120),query,contact);
          return {ok:true,members:list.map(id=>({id,name:(nick?.get(id)||contact.get(id)||users.get(id)||id).slice(0,256)}))};
        });
      },
      openExport, supportsArchive: direct,
      profile: () => read(async () => {
        if (!direct || !account) return { name: null, avatarUrl: null };
        await hydrate([account]);
        await hydrateAvatars([account]);
        const name = names.get(account);
        return { name: name && name !== account ? name : null, avatarUrl: avatars.get(account) || null };
      }),
      clearImageKeys() { imageKeys?.aes.fill(0); imageKeys = undefined; imageVerified = false; },
      imageVerified: () => imageVerified,
      hasImageKeys: () => !!imageKeys,
      mediaAccount: () => root,
      decodeStorageImage(bytes) {
        if (!active) throw new Error('source_changed');
        return decodeStoredImage(bytes,imageKeys);
      },
      supportsStorageHistory:direct,
      async openStorageHistory(signal){
        if(!direct||!active||signal.aborted)throw new Error('source_changed');
        const worker=nativeReader?createWechatReader({resources,db,key,account}):null;
        if(worker)exportReaders.add(worker);
        const stop=()=>{void worker?.stop();};
        signal.addEventListener('abort',stop,{once:true});
        const ask=(action,id,limit,offset,extra)=>worker?worker.query(action,id,limit,offset,extra):query(resources,db,key,action,id,limit,offset,account,extra);
        const lookup=(_r,_db,_key,action,id,limit,offset,_account,extra)=>ask(action,id,limit,offset,extra);
        return {
          async catalog(){
            signal.throwIfAborted();
            const rows=await ask('sessions','',0,0,'');
            if(!Array.isArray(rows))throw new Error('db_read_failed');
            return [...new Map(rows.map(session).filter(c=>idOk(c.id)).map(c=>[c.id,c])).values()];
          },
          async page(chat,from,before,skip){
            signal.throwIfAborted();
            const size=64, rows=await ask('messages-range',chat.id,size+1,skip,`${from}:${before}`);
            if(!Array.isArray(rows))throw new Error('db_read_failed');
            const page=rows.slice(0,size), more=rows.length>size;
            let next=null;
            if(more){
              const oldest=messageTime(page.at(-1));
              if(!oldest||oldest<from||oldest>before||page.some((row,i)=>i&&(!messageTime(row)||messageTime(row)>messageTime(page[i-1]))))throw new Error('history_cursor');
              next={before:oldest,skip:(before===oldest?skip:0)+page.filter(row=>messageTime(row)===oldest).length};
              if(next.skip>2147483647)throw new Error('history_cursor');
            }
            const docs=[];
            for(const row of page){
              if(messageType(row)!==49)continue;
              const parsed=parseWechatMessage(row,chat.isGroup,account);
              if(parsed.document)docs.push({row,parsed});
            }
            let groupNames;
            if(docs.length){
              groupNames=await readGroupNames(chat.id,lookup);
              await hydrate([chat.id,...docs.map(({parsed})=>parsed.fromMe?account:parsed.sender).filter(id=>!groupNames?.has(id))],lookup);
            }
            signal.throwIfAborted();
            return {scanned:page.length,next,documents:docs.map(({row,parsed})=>{
              const item=message(row,chat.id,names,null,parsed,groupNames);
              return {...parsed.document,id:item.id,chat:chat.id,chatName:chat.name===chat.id?names.get(chat.id)||chat.id:chat.name,
                senderId:item.fromMe?account:item.senderId,sender:item.fromMe?'我':item.senderName||'',timestamp:item.timestamp||0};
            })};
          },
          async close(){signal.removeEventListener('abort',stop);if(worker){exportReaders.delete(worker);await worker.stop();}},
        };
      },
      async storageHistoryContext(chatId,timestamp,messageId){
        if(direct&&!ids.has(chatId))await readConversations('all',0,{refresh:true});
        if(!ids.has(chatId)||!Number.isSafeInteger(timestamp)||timestamp<1||timestamp>=2147483647)return null;
        for(let offset=0;offset<400;offset+=100){
          const page=await readMessages(chatId,100,offset,{range:{from:timestamp,until:timestamp+1}});
          if(!page?.ok)return null;
          const i=page.messages.findIndex(row=>row.id===messageId);
          if(i>=0)return {chat:page.chat,messages:page.messages.slice(Math.max(0,i-3),i+4),messageId};
          if(page.nextOffset==null)break;
        }
        return null;
      },
      async storageMediaReferences({from,until,signal,kinds,visit}) {
        if(!direct||!active||!from||until<=from||until>2147483647||signal.aborted)return false;
        // Use one isolated reader; attribution must not hold up the chat view.
        const worker=nativeReader?createWechatReader({resources,db,key,account}):null;
        if(worker)exportReaders.add(worker);
        const stop=()=>{void worker?.stop();};
        signal.addEventListener('abort',stop,{once:true});
        const queue=chats.filter(c=>!c.lastMessageTime||c.lastMessageTime>=from).map(c=>({c,offset:0}));
        let requests=0, complete=true, lookupBudget=64;
        const resolutions=new Map();
        const ask=(action,id,limit,offset,extra)=>worker?worker.query(action,id,limit,offset,extra):query(resources,db,key,action,id,limit,offset,account,extra);
        const resolve=async(kind,ids)=>{
          const action=kind==='image'?'image-path':'video-path';
          const mediaRoot=nativeRoot||root;
          const extra=kind==='image'?mediaRoot:path.join(mediaRoot,'db_storage','hardlink','hardlink.db');
          const field=kind==='image'?'full_path':'resolved_md5';
          for(const id of ids.filter(id=>/^[a-f0-9]{32}$/.test(id)).slice(0,2)){
            if(signal.aborted||!active)return null;
            const key=`${action}:${id}`;
            if(!resolutions.has(key)){
              if(lookupBudget<=0){complete=false;return null;}
              lookupBudget--;
              resolutions.set(key,(await ask(action,id,0,0,extra).catch(()=>null))?.[field]||null);
            }
            if(resolutions.get(key))return resolutions.get(key);
          }
          return null;
        };
        try{
          for(let i=0;i<queue.length&&i<180;i++){
            if(signal.aborted||!active)return false;
            const {c,offset}=queue[i];
            let rows;
            try{
              requests++;
              const bounds=`${from}:${until-1}`;
              rows=await ask('messages-range',c.id,64,offset,bounds);
            }catch{complete=false;continue;}
            if(!Array.isArray(rows)){complete=false;continue;}
            for(const row of rows){
              if(signal.aborted||!active)return false;
              const timestamp=messageTime(row);
              const kind=({49:'document',3:'image',43:'video'})[messageType(row)];
              if(timestamp<from||timestamp>=until||!kinds.has(kind))continue;
              const parsed=parseWechatMessage(row,c.isGroup,account);
              const loc=kind==='document'?parsed.document:kind==='image'
                ?{ids:imageLocator(row,timestamp,c.id,parsed.content).resourceIds}
                :{ids:videoLocator(parsed.content,timestamp,c.id).ids};
              if(loc&&(kind==='document'||loc.ids.length)){
                const messageId=message(row,c.id,names,null,parsed,null).id;
                await visit({...loc,kind,timestamp,chat:c.id,name:c.name===c.id?names.get(c.id)||c.name:c.name,message:messageId},resolve);
              }
            }
            if(rows.length===64&&offset<448)queue.push({c,offset:offset+64});
            else if(rows.length===64)complete=false;
          }
          return complete&&requests===queue.length&&!signal.aborted&&active;
        }finally{signal.removeEventListener('abort',stop);if(worker){exportReaders.delete(worker);await worker.stop();}}
      },
      async matchStorageAsset(chatId, row) {
        if (!direct || !ids.has(chatId)) return null;
        const recent = await readMessages(chatId,100);
        if (!recent.ok) return null;
        const pages=[recent];
        // The cache month is only a search hint. Never use it as proof of attribution.
        const cacheMonth=/(?:^|\/)(\d{4})-(0[1-9]|1[0-2])\//.exec(row.rel);
        if(cacheMonth){
          const year=Number(cacheMonth[1]), month=Number(cacheMonth[2])-1;
          const from=Math.floor(new Date(year,month,1).getTime()/1000),until=Math.floor(new Date(year,month+1,1).getTime()/1000);
          const oldest=recent.messages.find(m=>m.timestamp>0)?.timestamp;
          if(from>0&&until<2147483647&&recent.nextOffset!=null&&(!oldest||oldest>=from)){
            for(let offset=0;offset<300;offset+=100){
              const page=await readMessages(chatId,100,offset,{range:{from,until}});
              if(!page.ok)break;
              pages.push(page);if(page.nextOffset==null)break;
            }
          }
        }
        const name = path.basename(row.rel);
        const stem = /^([a-f0-9]{16,64})(?=[_.])/i.exec(name)?.[1]?.toLowerCase();
        const folderHash = row.rel.split('/')[row.rel.startsWith('cache/') ? 3 : 2];
        const matches = [];
        for (const m of new Map(pages.flatMap(p=>p.messages).map(m=>[m.id,m])).values()) {
          if (m.type === 'image' && row.kind === 'image' && stem
            && folderHash?.toLowerCase() === createHash('md5').update(chatId).digest('hex')
            && images.get(m.id)?.resourceIds.includes(stem)) matches.push(m);
          if (m.type === 'video' && row.kind === 'video' && stem && row.rel.startsWith('msg/video/')
            && videos.get(m.id)?.ids?.includes(stem)) matches.push(m);
          const doc = documents.get(m.id);
          if (doc?.digest && (!doc.size || doc.size===row.size) && row.rel.startsWith('msg/file/')) {
            const ext=path.extname(doc.title), expected=doc.title.slice(0,doc.title.length-ext.length).normalize('NFC').toLowerCase();
            const actual=path.basename(name,path.extname(name)).replace(/ ?\(\d+\)$/,'').normalize('NFC').toLowerCase();
            if(ext.toLowerCase()===path.extname(name).toLowerCase()&&(actual===expected||name.normalize('NFC').toLowerCase()===doc.title.normalize('NFC').toLowerCase())){
              const asset = await locateWechatDocumentForView(root,doc,{current:()=>active}).catch(()=>null);
              if (asset === path.join(root,row.rel)) matches.push(m);
            }
          }
        }
        if (matches.length !== 1) return null;
        const page=pages.find(p=>p.messages.some(m=>m.id===matches[0].id));
        const at = page.messages.indexOf(matches[0]);
        return {id:matches[0].id,chatName:page.chat.name || chats.find(c=>c.id===chatId)?.name || chatId,
          messages:page.messages.slice(Math.max(0,at-3),at+4)};
      },
      setImageKeys(aes, xor, verified = false) {
        if (!active) throw new Error('source_changed');
        const next = parseImageKeys(aes, xor);
        imageKeys?.aes.fill(0);
        imageKeys = next; imageVerified = verified === true;
      },
      auditImages(action, isPreviewable, candidateKeys, signal) {
        return read(async () => {
          if (!root) throw new Error('media_no_sample');
          const saved = imageKeys;
          const parsedCandidate = candidateKeys ? parseImageKeys(candidateKeys.aes, candidateKeys.xor) : null;
          const keys = parsedCandidate || (saved && { aes: Buffer.from(saved.aes), xor: saved.xor });
          try {
            const result = await auditWechatImages(root, { account, home: require('node:os').homedir(), action, keys, isPreviewable, signal });
            if (action === 'test' && !parsedCandidate && result.url && active && imageKeys === saved) imageVerified = true;
            return result;
          } finally { keys?.aes.fill(0); }
        });
      },
      findImageScanTemplate(signal) {
        return read(async () => {
          if (!root) throw new Error('media_no_sample');
          return findImageScanTemplate(root, signal);
        });
      },
      async testConversationImage(chatId, candidate, validate) {
        if (!ids.has(chatId) || !root) throw new Error('chat_not_found');
        return read(async () => {
          const rows = await query(resources, db, key, 'messages', chatId, 300, 0, account);
          const recent = rows.map((row) => ({ row, parsed: parseWechatMessage(row,chatId.endsWith('@chatroom'),account),
            time: epoch(pick(row,['create_time','createTime','msg_create_time','time','WCDB_CT_create_time'])) }))
            .filter(({parsed})=>parsed.type===3).sort((a,b)=>(b.time || 0)-(a.time || 0));
          if (!recent.length) throw new Error('image_no_message');
          const trial = candidate ? parseImageKeys(candidate.aes,candidate.xor) : undefined;
          const reasons = new Set();
          try {
            const deadline = Date.now()+15000;
            for (const {row,parsed,time} of recent.slice(0,4)) {
              if (Date.now() > deadline) break;
              try {
                const asset = await loadWechatImage(root,imageLocator(row,time,chatId,parsed.content),
                  (digest)=>query(resources,db,key,'image-path',digest,0,0,account,nativeRoot || root),trial || imageKeys,
                  {details:true,requireEncrypted:!!candidate,validate});
                return {...asset,time,scanned:rows.length};
              } catch (error) { reasons.add(error.code || error.message); }
            }
            const reason = ['image_key_invalid','image_key_required','image_wxgf','image_plain_sample','image_format','image_too_large','image_missing','image_reference_missing'].find((code)=>reasons.has(code));
            throw new Error(reason || 'image_missing');
          } finally { trial?.aes.fill(0); }
        });
      },
      async image(id, chatId, original = false, timestamp) {
        if(!images.has(id)&&direct&&ids.has(chatId)&&Number.isInteger(timestamp)&&timestamp>0&&timestamp<2147483647)
          await readMessages(chatId,100,0,{range:{from:timestamp,until:timestamp+1}});
        const record = images.get(id);
        if (!record || record.chatId !== chatId) throw new Error('image_not_loaded');
        return loadWechatImage(root, record, (digest) => read(() => query(resources, db, key, 'image-path', digest, 0, 0, account, nativeRoot || root)),
          imageKeys, { original, preferPreview:!original, details:true });
      },
      async messageAvatars(id, usernames) {
        if (!ids.has(id) || !Array.isArray(usernames) || usernames.length > 100) throw new Error('chat_not_found');
        return read(async () => {
          await hydrateAvatars(usernames.filter(idOk));
          return Object.fromEntries([...new Set(usernames.filter(idOk))].map((user) => [user, avatars.get(user)]).filter(([, avatar]) => avatar));
        });
      },
      async chatAvatars(requested) {
        const selected=[...new Set(requested)].filter(id=>ids.has(id));
        return read(async()=>{
          await hydrateAvatars(selected);
          return Object.fromEntries(selected.filter(id=>avatars.has(id)).map(id=>[id,[avatars.get(id)]]));
        }).then(async result=>{
          // A real group photo takes priority; synthesize a local mosaic only if it is absent.
          for(const id of selected){
            if(Object.hasOwn(result,id)||!id.endsWith('@chatroom'))continue;
            const photos=await read(async()=>{
              const members=await readGroupNames(id), users=[...members.keys()].slice(0,8);
              await hydrateAvatars(users);
              return users.map(user=>avatars.get(user)).filter(Boolean).slice(0,4);
            });
            if(photos.length)Object.defineProperty(result,id,{value:photos,enumerable:true});
          }
          return result;
        });
      },
      sticker(id, chatId) {
        const record = stickers.get(id);
        if (!record || record.chatId !== chatId) throw new Error('image_not_loaded');
        return {
          ...record,
          resolveUrl: async () => {
            if (!record.md5) return '';
            const result = await read(() => query(resources, db, key, 'sticker-url', record.md5, 0, 0, account, nativeRoot || root));
            return result?.url || '';
          },
        };
      },
      async ensureSticker(id, chatId, timestamp) {
        if (!stickers.has(id) && direct && ids.has(chatId) && Number.isInteger(timestamp) && timestamp > 0 && timestamp < 2147483647) {
          await readMessages(chatId, 100, 0, { range: { from: timestamp, until: timestamp + 1 } });
        }
        return this.sticker(id, chatId);
      },
      document(id, chatId) {
        const record = documents.get(id);
        if (!record || record.chatId !== chatId) throw new Error('document_reference_missing');
        return read(() => locateWechatDocument(root,record,{current:()=>active}));
      },
      async viewDocument(id, chatId, timestamp) {
        let record = documents.get(id);
        if (!record && direct && ids.has(chatId) && Number.isInteger(timestamp) && timestamp>0 && timestamp<2147483647) {
          await readMessages(chatId,100,0,{range:{from:timestamp,until:timestamp+1}});
          record=documents.get(id);
        }
        if (!active || !record || record.chatId!==chatId) throw new Error('document_reference_missing');
        return locateWechatDocumentForView(root,record,{current:()=>active});
      },
      async voice(id,chatId,timestamp,voiceRef){
        const validRef = isVoiceReference(voiceRef) && voiceRef.chatId === chatId ? voiceRef : null;
        if (validRef) {
          voices.set(id, validRef);
          while (voices.size > 1000) voices.delete(voices.keys().next().value);
        }
        let record = validRef || voices.get(id);
        if (!record && direct && ids.has(chatId) && Number.isInteger(timestamp) && timestamp>0 && timestamp<2147483647) {
          await readMessages(chatId,100,0,{range:{from:timestamp,until:timestamp+1}});
          record = voices.get(id);
        }
        if(!active||!record||record.chatId!==chatId)throw new Error('voice_reference_missing');
        const runVoiceQuery = (candidate) => readVoice(root, candidate, (action,chat,time,local,extra)=>{
          if (action === 'voice-shard' && nativeRoot && nativeRoot !== root && typeof extra === 'string') {
            const sep = extra.indexOf(':');
            if (sep > 0) {
              const file = extra.slice(sep + 1);
              const rel = path.relative(root, file);
              if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) extra = `${extra.slice(0, sep)}:${path.join(nativeRoot, rel)}`;
            }
          }
          return read(()=>query(resources,db,key,action,chat,time,local,account,extra));
        });
        try {
          return await runVoiceQuery(record);
        } catch (error) {
          if (error.message !== 'voice_missing') throw error;
          const aliases = specialSessionAliases(chatId, chats.find((chat) => chat.id === chatId)?.sessionKind).slice(1);
          for (const alias of aliases) {
            try { return await runVoiceQuery({ ...record, chatId: alias }); }
            catch (aliasError) { if (aliasError.message !== 'voice_missing') throw aliasError; }
          }
          throw error;
        }
      },
      async video(id, chatId, { refresh=false, timestamp }={}) {
        if(direct && !videos.has(id) && ids.has(chatId) && Number.isInteger(timestamp) && timestamp>0 && timestamp<2147483647)
          await readMessages(chatId,100,0,{range:{from:timestamp,until:timestamp+1}});
        const record = videos.get(id);
        if (!active || !direct || !record || record.chatId !== chatId) throw new Error('video_reference_missing');
        if(refresh)for(const digest of record.ids)videoHardlinks.delete(digest);
        return locateWechatVideo(root,record,resolveVideoMapping,undefined,{index:videoIndex,refresh,maxCandidates:3});
      },
      async resolveQuote(chatId, serverId, maxTimestamp) {
        if (!ids.has(chatId)) await readConversations('all', 0, { refresh: true }).catch(() => {});
        if (!ids.has(chatId) || !/^[1-9]\d{0,24}$/.test(serverId || '')) return { ok: true, found: false };
        const cacheKey = `${chatId}:${serverId}`;
        if (serverMessages.has(cacheKey)) return { ok: true, found: true, ...serverMessages.get(cacheKey) };
        if (missingQuotes.has(cacheKey)) return { ok: true, found: false };
        const upper = Number.isSafeInteger(maxTimestamp) && maxTimestamp > 0 && maxTimestamp < 2147483647 ? maxTimestamp : 0;
        let offset = 0, anchor = null;
        const maxSteps = direct ? 30 : 2;
        for (let step = 0; step < maxSteps; step++) {
          const opts = direct
            ? { includeAvatars: false, anchor, ...(upper ? { range: { until: upper + 1 } } : {}) }
            : { includeAvatars: false };
          const page = await readMessages(chatId, 100, offset, opts);
          if (!page?.ok) break;
          if (serverMessages.has(cacheKey)) return { ok: true, found: true, ...serverMessages.get(cacheKey) };
          if (page.nextOffset == null || page.nextOffset <= offset) break;
          if (direct && anchor && page.nextAnchor && page.nextAnchor.before === anchor.before && page.nextAnchor.skip <= anchor.skip) break;
          offset = page.nextOffset;
          anchor = page.nextAnchor || null;
          if (direct && !anchor) break;
        }
        missingQuotes.add(cacheKey);
        if (missingQuotes.size > 1000) missingQuotes.delete(missingQuotes.values().next().value);
        return { ok: true, found: false };
      },
      async dateWindow(chatId, startTs, endTs) {
        if (!ids.has(chatId)) await readConversations('all', 0, { refresh: true }).catch(() => {});
        if (!ids.has(chatId) || !Number.isSafeInteger(startTs) || !Number.isSafeInteger(endTs) || startTs < 1 || endTs <= startTs) {
          return { ok: false, error: '请选择有效的日期。' };
        }
        if (direct) {
          const day = await readMessages(chatId, 40, 0, { range: { from: startTs, until: endTs }, ascending: true, includeAvatars: true });
          if (!day?.ok) return day || { ok: false, error: '未能按日期定位消息。' };
          if (day.messages.length) {
            const firstTarget = day.messages[0];
            const prev = await readMessages(chatId, 20, 0, { range: { until: startTs }, includeAvatars: true }).catch(() => null);
            const merged = [...new Map([...(prev?.ok ? prev.messages : []), ...day.messages].map((m) => [m.id, m])).values()]
              .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
            return { ok: true, chat: day.chat, messages: merged, targetId: firstTarget.id, nextAnchor: prev?.nextAnchor || null, matchedExactDay: true };
          }
          const earlier = await readMessages(chatId, 40, 0, { range: { until: endTs }, includeAvatars: true });
          if (!earlier?.ok) return earlier || { ok: false, error: '未能按日期定位消息。' };
          if (earlier.messages.length) {
            return { ok: true, chat: earlier.chat, messages: earlier.messages, targetId: earlier.messages.at(-1).id, nextAnchor: earlier.nextAnchor || null, matchedExactDay: false };
          }
          return { ok: false, error: '所选日期及之前暂无本机记录。' };
        }
        const recent = await readMessages(chatId, 200, 0, { includeAvatars: false });
        if (!recent?.ok || !recent.messages.length) return { ok: false, error: '当前快照暂无该日期记录。' };
        const hit = recent.messages.find((m) => m.timestamp >= startTs && m.timestamp < endTs)
          || [...recent.messages].reverse().find((m) => m.timestamp && m.timestamp < endTs);
        return hit
          ? { ok: true, chat: recent.chat, messages: recent.messages, targetId: hit.id, matchedExactDay: hit.timestamp >= startTs && hit.timestamp < endTs }
          : { ok: false, error: '当前快照暂无所选日期及之前的记录。' };
      },
      async chatMedia(chatId, { category = 'all', limit = 80, cursor = null } = {}) {
        if (!ids.has(chatId)) await readConversations('all', 0, { refresh: true }).catch(() => {});
        if (!ids.has(chatId)) return { ok: false, error: 'chat_not_found' };
        const maxItems = Math.max(1, Math.min(200, Number(limit) || 80));
        const accept = (m) => {
          if (category === 'image') return m.type === 'image';
          if (category === 'video') return m.type === 'video';
          if (category === 'document') return m.type === 'document';
          if (category === 'link') return m.rich?.kind === 'share' || m.rich?.kind === 'channel' || /https?:\/\/\S+/i.test(m.body || '');
          return ['image', 'video', 'document'].includes(m.type) || m.rich?.kind === 'share' || /https?:\/\/\S+/i.test(m.body || '');
        };
        const items = [];
        let offset = Number.isInteger(cursor?.offset) ? cursor.offset : 0;
        let anchor = cursor?.anchor || null;
        let hasMore = false;
        const maxPages = direct ? 6 : 1;
        for (let i = 0; i < maxPages && items.length < maxItems; i++) {
          const page = await readMessages(chatId, 100, offset, { includeAvatars: false, ...(direct && anchor ? { anchor } : {}) });
          if (!page?.ok) return page || { ok: false, error: 'db_read_failed' };
          for (let j = page.messages.length - 1; j >= 0; j--) {
            const m = page.messages[j];
            if (accept(m)) items.push(m);
            if (items.length >= maxItems) break;
          }
          if (page.nextOffset == null || (direct && !page.nextAnchor)) { hasMore = false; anchor = null; offset = 0; break; }
          hasMore = true;
          offset = page.nextOffset;
          anchor = page.nextAnchor || null;
        }
        return { ok: true, items, hasMore, nextCursor: hasMore ? { offset, anchor } : null };
      },
      readSummaryHistory: (id, range, cap, progress, signal) => readWechatSummaryHistory(readMessages, id, range, cap, progress, signal),
      stop,
    };
  } catch (error) { await stop(); throw error; }
}
async function probeWechatAccount(directory) {
  const { db } = await accountDatabase(directory);
  // Open the selected database read-only. No key, contents or file path are returned.
  const file = await fs.open(db, 'r');
  await file.close();
}

module.exports = { createWechatSource, listWechatAccounts, probeWechatAccount, resolveWindowsNativeAccountRoot, cleanAccountName };
