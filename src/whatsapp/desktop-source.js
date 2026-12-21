'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const {groupId,normalizeMembers}=require('./reader-group');
const {documentTypes,sourceIdentity}=require('../archive/attachment-formats');
const {SQLITE_BIN,sqliteInitArgs}=require('../shared/sqlite-bin');
const archiveMediaKinds={jpg:'image',jpeg:'image',png:'image',gif:'image',webp:'image',avif:'image',heic:'image',heif:'image',tif:'image',tiff:'image',mp4:'video',mov:'video',m4a:'audio',wav:'audio',ogg:'audio',opus:'audio',mp3:'audio'};
const archivePlayable=new Set(['jpg','png','gif','webp','avif','mp4','m4a','wav','ogg','mp3']);
const run = promisify(execFile);
const defaultDesktopPath = () => path.join(os.homedir(), 'Library', 'Group Containers', 'group.net.whatsapp.WhatsApp.shared', 'ChatStorage.sqlite');
const epoch = 978307200;
const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
const countLimit = (value, max) => Math.max(1, Math.min(max, Math.trunc(Number(value)) || 1));
const visible = `s.ZCONTACTJID <> '' AND s.ZCONTACTJID NOT LIKE '%@broadcast'`;

// Use the system SQLite in read-only mode, without immutable=1 so committed WAL data is visible.
function createDesktopSource(filename = defaultDesktopPath()) {
  let lastReadAt = null;
  let columns = new Set();
  let sessions = new Set();
  let members = new Set();
  let mediaColumns = new Set();
  let groupInfoColumns = new Set();
  let people = new Map(), contactNames=new Map(), idAliases = new Map();
  let account = null;
  let avatarCache = new Map();
  const root = path.dirname(filename);
  const homeRoot = os.homedir();
  const avatarField = (cols) => ['ZPATH', 'ZFULLPATH', 'ZAVATARPATH', 'ZPROFILEPICTUREPATH', 'ZPROFILEPICPATH', 'ZPICTUREPATH', 'ZPHOTOPATH', 'ZURL', 'ZPROFILEPICTUREURL'].find((key) => cols.has(key));
  const pick = (cols, names) => names.find((key) => cols.has(key));
  const ref = (alias, key) => key ? `${alias}.${key}` : 'NULL';
  const coalesceRef = (alias, cols, names) => {
    const present = names.filter((key) => cols.has(key));
    if (!present.length) return 'NULL';
    if (present.length === 1) return `${alias}.${present[0]}`;
    return `COALESCE(${present.map((key) => `NULLIF(TRIM(${alias}.${key}), '')`).join(', ')})`;
  };
  const normalizeIdentity = (value) => String(value || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  const isHumanNameText = (text) => {
    if (!text || text.length > 80) return false;
    if (/[\u0000-\u001F\u007F\uFFFD]/.test(text)) return false;
    if (/@[\w.]+$/i.test(text)) return false;
    if (['未知成员', '未知联系人', '未提供昵称的成员'].includes(text)) return false;
    if (/^\+?\d{5,}$/.test(text)) return false;
    return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(text);
  };
  const humanName = (value) => {
    const name = typeof value === 'string'
      ? value.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/^\s*~\s*/, '').trim()
      : '';
    if (!name || /@[\w.]+$/i.test(name)) return null;
    // Some Desktop builds serialize push/partner names as base64 or "+" + base64 protobufs.
    // Decode only when it actually round-trips as clean UTF-8 without control characters;
    // reject binary payloads (e.g. "+IAE=", "+CgAQguPA2AYY04C+2AY=").
    const prefixedBase64 = name.startsWith('+');
    const base64Body = prefixedBase64 ? name.slice(1) : name;
    const hasPadding = /=+$/.test(base64Body);
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(base64Body) && (base64Body.length % 4 === 0 && (hasPadding || base64Body.length >= 8)
      || (prefixedBase64 && base64Body.length >= 8 && /[0-9+/]/.test(base64Body)))) {
      try {
        const rawBytes = Buffer.from(base64Body, 'base64');
        const decoded = rawBytes.toString('utf8');
        const cleaned = decoded.replace(/\0/g, '').trim();
        const canonical = rawBytes.toString('base64');
        const matchesInput = canonical === base64Body || (!hasPadding && canonical.replace(/=+$/, '') === base64Body);
        const cleanUtf8 = matchesInput
          && !decoded.includes('\uFFFD')
          && !/[\u0000-\u001F\u007F]/.test(decoded);
        if (hasPadding) {
          return cleanUtf8 && isHumanNameText(cleaned) ? cleaned : null;
        }
        if (cleanUtf8 && /[\s\u0080-\uFFFF]/.test(cleaned) && isHumanNameText(cleaned)) {
          return cleaned;
        }
        if (prefixedBase64 && !cleanUtf8 && /[0-9+/]/.test(base64Body)) return null;
      } catch { /* keep the raw value checks below */ }
    }
    return isHumanNameText(name) ? name : null;
  };
  const extractJid = (value) => {
    let candidate = String(value || '');
    for (let i = 0; i < 3; i++) {
      const match = candidate.match(/(\d{6,}@(c\.us|s\.whatsapp\.net|lid))/i);
      if (match) return match[1];
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(candidate) || candidate.length % 4) break;
      try { candidate = Buffer.from(candidate, 'base64').toString('utf8'); } catch { break; }
    }
    return null;
  };
  const expandLookupKeys = (id) => {
    const raw = normalizeIdentity(id);
    if (!raw) return [];
    const bare = raw.replace(/(?::\d+)?@(c\.us|s\.whatsapp\.net|lid)$/i, '');
    const digits = bare.replace(/^\+/, '');
    const seeds = new Set([raw, bare, `${bare}@c.us`, `${bare}@s.whatsapp.net`, `${bare}@lid`]);
    if (/^\d{4,20}$/.test(digits)) {
      seeds.add(digits);
      seeds.add(`${digits}@c.us`);
      seeds.add(`${digits}@s.whatsapp.net`);
      seeds.add(`${digits}@lid`);
    }
    for (const key of [...seeds]) {
      const linked = idAliases.get(key);
      if (!linked) continue;
      for (const alt of linked) {
        seeds.add(alt);
        const altBare = alt.replace(/@(c\.us|s\.whatsapp\.net|lid)$/i, '');
        seeds.add(altBare);
      }
    }
    return [...seeds];
  };
  const linkAlias = (a, b) => {
    const ka = normalizeIdentity(a);
    const kb = normalizeIdentity(b);
    if (!ka || !kb || ka === kb) return;
    if (!idAliases.has(ka)) idAliases.set(ka, new Set());
    if (!idAliases.has(kb)) idAliases.set(kb, new Set());
    idAliases.get(ka).add(kb);
    idAliases.get(kb).add(ka);
  };
  const lookupPerson = (id) => {
    if (!id) return null;
    let name = null;
    let avatarPath = null;
    for (const key of expandLookupKeys(id)) {
      const entry = people.get(key);
      if (!entry) continue;
      if (!name && entry.name) name = entry.name;
      if (!avatarPath && entry.avatarPath) avatarPath = entry.avatarPath;
      if (name && avatarPath) break;
    }
    return name || avatarPath ? { name, avatarPath } : null;
  };
  const lookupPhone = (id) => {
    if (!id) return null;
    const raw = normalizeIdentity(id);
    const bare = raw.replace(/(?::\d+)?@(c\.us|s\.whatsapp\.net|lid)$/i, '');
    const candidates = [];
    for (const key of [raw, bare, `${bare}@lid`]) {
      const linked = idAliases.get(key);
      if (linked) candidates.push(...linked);
    }
    candidates.push(raw);
    for (const key of candidates) {
      const m = /^(\d{5,20})@(?:c\.us|s\.whatsapp\.net)$/i.exec(key);
      if (m) return m[1];
    }
    return null;
  };
  const pickHumanName = (...values) => {
    for (const val of values) {
      const clean = humanName(val);
      if (clean) return clean;
    }
    return null;
  };
  const resolveMediaFile = (value) => {
    if (!value || typeof value !== 'string') return null;
    const candidates = [
      path.isAbsolute(value) ? value : path.resolve(root, value),
      path.resolve(root, 'Message', value),
    ];
    return candidates.find((candidate) => {
      try { return require('node:fs').existsSync(candidate); } catch { return false; }
    }) || null;
  };
  async function readAvatar(candidate, localOnly=false) {
    if (typeof candidate !== 'string' || !candidate || candidate.includes('\0')) return null;
    if (/^https?:\/\//i.test(candidate)) return localOnly?null:candidate;
    try {
      const base = await fs.realpath(root);
      const value = candidate.replace(/^file:\/\//, '');
      const candidates = [
        path.isAbsolute(value) ? value : path.resolve(root, value),
        path.resolve(root, 'Media', 'Profile', value),
        path.resolve(root, 'Media', 'Avatars', value),
        path.resolve(root, 'Avatars', value),
        path.resolve(root, 'Media', value),
        path.resolve(root, 'Message', value),
        path.resolve(root, 'Message', 'Media', value),
      ];
      let file = null;
      for (const candidatePath of candidates) {
        try {
          file = await fs.realpath(candidatePath);
          break;
        } catch { /* try the next known Desktop media directory */ }
      }
      // ZWAPROFILEPICTUREITEM.ZPATH often omits the ".thumb" suffix.
      if (!file) {
        const parentCandidates = [
          path.dirname(path.resolve(root, value)),
          path.resolve(root, 'Media', 'Profile'),
          path.resolve(root, 'Message', 'Media', path.dirname(value)),
        ];
        const baseName = path.basename(value);
        for (const parent of parentCandidates) {
          try {
            const files = await fs.readdir(parent);
            const match = files.find((entry) => entry === baseName || entry.startsWith(`${baseName}.`));
            if (match) {
              file = await fs.realpath(path.join(parent, match));
              break;
            }
          } catch { /* try the next media directory */ }
        }
      }
      if (!file) return null;
      if (!file.startsWith(base + path.sep) && (localOnly || !file.startsWith(homeRoot + path.sep))) return null;
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > 96 * 1024) return null;
      const data = await fs.readFile(file);
      if (data.length > 96 * 1024) return null;
      const format = data.subarray(0, 3).equals(Buffer.from([255,216,255])) ? 'jpeg'
        : data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'png'
        : data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : null;
      return format ? `data:image/${format};base64,${data.toString('base64')}` : null;
    } catch { return null; }
  }
  async function avatars(targets) {
    // Prioritize recent, distinct referenced avatars; keep history payloads bounded.
    const paths = [...new Set(targets.map((entry) => entry.avatarPath).filter(Boolean).reverse())].slice(0, 40);
    for (let i = 0; i < paths.length; i += 8) {
      await Promise.all(paths.slice(i, i + 8).map(async (image) => {
        if (avatarCache.has(image)) {
          const existing = avatarCache.get(image);
          avatarCache.delete(image);
          avatarCache.set(image, existing);
          return;
        }
        if (avatarCache.size >= 80) avatarCache.delete(avatarCache.keys().next().value);
        const pending = readAvatar(image).then((url) => {
          if (!url && avatarCache.get(image) === pending) avatarCache.delete(image);
          return url;
        });
        avatarCache.set(image, pending);
      }));
    }
    const found = new Map(await Promise.all(paths.map(async (image) => [image, await avatarCache.get(image)])));
    let budget = 6 * 1024 * 1024;
    return [...targets].reverse().map(({ avatarPath, ...entry }) => {
      const url = found.get(avatarPath);
      const avatarUrl = url && url.length <= budget ? url : null;
      budget -= avatarUrl?.length || 0;
      return { ...entry, avatarUrl };
    }).reverse();
  }
  function permissionError(){return Object.assign(new Error('没有权限读取本地数据库。请授权后重新检测，或选择你有权读取的副本。'),{code:'permission_denied'});}
  async function queryFile(targetFile, sql) {
    const { stdout } = await run(SQLITE_BIN, ['-batch', '-bail', '-readonly', '-json', ...sqliteInitArgs(), targetFile, `PRAGMA query_only=ON; ${sql}`], {
      timeout: 8000, maxBuffer: 8 * 1024 * 1024,
    });
    return stdout.trim() ? JSON.parse(stdout) : [];
  }
  async function query(sql) {
    const { stdout } = await run(SQLITE_BIN, ['-batch', '-bail', '-readonly', '-json', ...sqliteInitArgs(), filename, `PRAGMA query_only=ON; ${sql}`], {
      timeout: 12000, maxBuffer: 16 * 1024 * 1024,
    }).catch(async (err) => {
      try { const handle = await fs.open(filename, 'r'); await handle.close(); }
      catch (e) { if (['EACCES', 'EPERM'].includes(e.code)) throw permissionError(); }
      const detail = err?.killed ? '查询超时' : (err?.stderr?.trim() || err?.message || '未知错误');
      console.warn?.(`[desktop-source] SQLite query failed: ${detail}`);
      throw new Error(err?.killed ? 'SQLite 读取超时：请稍后重试。' : 'SQLite 读取失败：请检查数据库访问权限、文件是否可用，或稍后重试。');
    });
    return stdout.trim() ? JSON.parse(stdout) : [];
  }
  const timestamp = (n) => n == null || !Number.isFinite(Number(n)) ? null : Math.floor(Number(n) + epoch);
  const memberCols = ['ZCONTACTNAME', 'ZDISPLAYNAME', 'ZNAME', 'ZFIRSTNAME', 'ZNICKNAME', 'ZPUSHNAME'];
  const nameSelect = (alias, cols, prefix, list) => list.filter((k) => cols.has(k)).map((k, i) => `${alias}.${k} ${prefix}${i}`).join(', ');
  const rowPickedName = (row, prefix, count = 10) => {
    for (let i = 0; i < count; i++) {
      const k = `${prefix}${i}`;
      if (!Object.hasOwn(row, k)) break;
      const clean = humanName(row[k]);
      if (clean) return clean;
    }
    return null;
  };
  function message(row,{localMedia=true}={}) {
    const ts = timestamp(row.date);
    const time = ts === null ? null : new Date(ts * 1000);
    const group = row.id.endsWith('@g.us');
    const senderId = row.memberId || (row.fromId !== row.id ? row.fromId : null) || (!group ? row.id : null);
    const person = lookupPerson(senderId);
    const sender = humanName(person?.name) || rowPickedName(row, 'memberNameCol') || humanName(row.memberName) || humanName(row.sender)
      || (!group ? humanName(row.name) : null);
    const senderNumber = !sender && senderId ? lookupPhone(senderId) : null;
    const ext=path.extname(row.mediaPath||'').slice(1).toLowerCase();
    const type=row.messageType===8?'document':({1:'image',2:'video',3:'audio'})[row.messageType]||(Object.hasOwn(archiveMediaKinds,ext)?archiveMediaKinds[ext]:null)||(row.messageType||row.mediaPath?'media':'chat');
    const resolvedMedia = localMedia?resolveMediaFile(row.mediaPath):null;
    const mediaUrl = resolvedMedia ? pathToFileURL(resolvedMedia).href : null;
    const mentions = [];
    const seenMentions = new Set();
    for (const match of String(row.body || '').matchAll(/@[\u200e\u200f\u202a-\u202e\u2066-\u2069]*(\d{5,})/g)) {
      const mentionId = match[1];
      if (seenMentions.has(mentionId)) continue;
      const mentioned = lookupPerson(mentionId);
      const name = humanName(mentioned?.name);
      if (name) {
        seenMentions.add(mentionId);
        mentions.push({ id: mentionId, name });
      }
    }
    let quote = null;
    if (row.parentMid != null) {
      const pGroup = row.id.endsWith('@g.us');
      const pSenderId = row.parentMemberId || (row.parentFromId !== row.id ? row.parentFromId : null) || (!pGroup ? row.id : null);
      const pPerson = lookupPerson(pSenderId);
      const pSender = row.parentOwn ? '我' : (humanName(pPerson?.name) || humanName(row.parentMemberName) || humanName(row.parentSender)
        || (!pGroup ? humanName(row.name) : null) || '联系人');
      const pPath = row.parentMediaPath || '';
      const pExt = path.extname(pPath).slice(1).toLowerCase();
      const mappedType = ({ 1:'image', 2:'video', 3:'audio', 4:'contact', 5:'location', 7:'link', 8:'document', 15:'sticker' })[row.parentMessageType];
      const qType = mappedType
        || (pExt === 'webp' ? 'sticker' : Object.hasOwn(archiveMediaKinds, pExt) ? archiveMediaKinds[pExt] : null)
        || (documentTypes.has(pExt) ? 'document' : null)
        || (row.parentBody && /^https?:\/\//i.test(String(row.parentBody).trim()) ? 'link' : 'text');
      const qFilename = qType === 'document' ? (row.parentMediaTitle || (pPath ? path.basename(pPath).slice(0, 300) : '')) : '';
      const thumbCandidate = qType === 'video' ? row.parentThumbPath : (row.parentThumbPath || row.parentMediaPath);
      const resolvedThumb = localMedia && thumbCandidate ? resolveMediaFile(thumbCandidate) : null;
      const fallbackImage = !resolvedThumb && localMedia && qType === 'image' && row.parentMediaPath ? resolveMediaFile(row.parentMediaPath) : null;
      const qMediaUrl = (resolvedThumb || fallbackImage) ? pathToFileURL(resolvedThumb || fallbackImage).href : null;
      const qFallbackText = ({ image:'[图片]', video:'[视频]', audio:'[语音]', sticker:'[表情]', document:'[文件]', location:'[位置]', contact:'[名片]', link:'[链接]' })[qType] || '';
      quote = {
        sender: pSender,
        text: String(row.parentBody || qFilename || qFallbackText).slice(0, 600),
        type: qType,
        targetId: String(row.parentMid),
        ...(timestamp(row.parentDate) != null ? { targetTimestamp: timestamp(row.parentDate) } : {}),
        ...(qFilename ? { filename: qFilename } : {}),
        ...(qMediaUrl ? { mediaUrl: qMediaUrl } : {}),
        hasMedia: ['image', 'video', 'sticker'].includes(qType),
      };
    } else if (Number(row.parentRef) > 0) {
      quote = { sender: '引用', type: 'other', text: '原消息已不在本地记录中' };
    }
    return { id: String(row.mid), from: row.fromId || (row.own ? null : row.id), to: null,
      fromMe: !!row.own, author: senderId, ...(senderNumber ? { senderNumber } : {}), senderName: row.own ? '我' : sender,
      avatarPath: row.own ? null : person?.avatarPath || row.memberAvatar || null,
      body: row.body || '', hasMedia: type !== 'chat', type, mediaPath: localMedia?row.mediaPath||null:null, mediaUrl, timestamp: ts,
      ...(quote ? { quote } : {}),
      mentions, time: time && Number.isFinite(time.valueOf()) ? time.toISOString() : null };
  }
  function chatName(row) {
    return humanName(row.name) || humanName(contactNames.get(row.id)) || lookupPerson(row.id)?.name || row.id;
  }
  function summary(row) {
    const unreadCount = row.unread == null ? null : Number(row.unread);
    const lastMessage = row.mid == null ? null : message(row);
    return { id: row.id, name: chatName(row), isGroup: row.id.endsWith('@g.us'),
      ...(Number.isSafeInteger(unreadCount) && unreadCount >= 0 ? { unreadCount } : {}),
      avatarPath: row.chatAvatar || lookupPerson(row.id)?.avatarPath || null, lastMessageTime: timestamp(row.date), lastMessage,
      ...(lastMessage ? { lastMessageId: lastMessage.id } : {}) };
  }
  const memberJoin = () => members.has('Z_PK') && columns.has('ZGROUPMEMBER')
    ? 'LEFT JOIN ZWAGROUPMEMBER g ON g.Z_PK=m.ZGROUPMEMBER' : '';
  const parentCol = () => pick(columns, ['ZPARENTMESSAGE']);
  const parentJoin = () => {
    const col = parentCol();
    if (!col) return '';
    const pg = members.has('Z_PK') && columns.has('ZGROUPMEMBER') ? ' LEFT JOIN ZWAGROUPMEMBER pg ON pg.Z_PK=pm.ZGROUPMEMBER' : '';
    return `LEFT JOIN ZWAMESSAGE pm ON pm.Z_PK=m.${col} AND m.${col}>0${pg}`;
  };
  const mediaJoin = () => mediaColumns.has('ZMESSAGE')
    ? 'LEFT JOIN ZWAMEDIAITEM mi ON mi.ZMESSAGE=m.Z_PK' : '';
  const groupInfoJoin = () => groupInfoColumns.has('ZCHATSESSION')
    ? 'LEFT JOIN ZWAGROUPINFO gi ON gi.ZCHATSESSION=s.Z_PK' : '';
  const messageFields = () => `m.Z_PK mid, m.ZTEXT body, m.ZMESSAGEDATE date, ${ref('m', pick(columns, ['ZPUSHNAME']))} sender,
    ${ref('m', pick(columns, ['ZISFROMME']))} own, ${ref('m', pick(columns, ['ZFROMJID']))} fromId,
    ${memberJoin() ? coalesceRef('g', members, ['ZMEMBERJID', 'ZJID', 'ZMEMBERLID', 'ZLID']) : 'NULL'} memberId,
    ${memberJoin() && nameSelect('g', members, 'memberNameCol', memberCols) ? nameSelect('g', members, 'memberNameCol', memberCols) : 'NULL memberName'},
    ${memberJoin() ? ref('g', avatarField(members)) : 'NULL'} memberAvatar,
    ${ref('m', pick(columns, ['ZMESSAGETYPE']))} messageType,
    ${mediaJoin() ? `COALESCE(${ref('mi',pick(mediaColumns,['ZMEDIALOCALPATH']))}, ${ref('mi',pick(mediaColumns,['ZTHUMBNAILLOCALPATH']))})` : 'NULL'} mediaPath${parentCol() ? `,
    m.${parentCol()} parentRef, pm.Z_PK parentMid, pm.ZTEXT parentBody, pm.ZMESSAGEDATE parentDate,
    ${ref('pm', pick(columns, ['ZPUSHNAME']))} parentSender, ${ref('pm', pick(columns, ['ZISFROMME']))} parentOwn,
    ${ref('pm', pick(columns, ['ZFROMJID']))} parentFromId, ${ref('pm', pick(columns, ['ZMESSAGETYPE']))} parentMessageType,
    ${memberJoin() ? coalesceRef('pg', members, ['ZMEMBERJID', 'ZJID', 'ZMEMBERLID', 'ZLID']) : 'NULL'} parentMemberId,
    ${memberJoin() ? coalesceRef('pg', members, memberCols) : 'NULL'} parentMemberName,
    ${mediaColumns.has('ZMESSAGE') ? `(SELECT COALESCE(${ref('px',pick(mediaColumns,['ZMEDIALOCALPATH']))},${ref('px',pick(mediaColumns,['ZTHUMBNAILLOCALPATH']))}) FROM ZWAMEDIAITEM px WHERE px.ZMESSAGE=pm.Z_PK ORDER BY px.Z_PK LIMIT 1)` : 'NULL'} parentMediaPath,
    ${mediaColumns.has('ZMESSAGE') && mediaColumns.has('ZTHUMBNAILLOCALPATH') ? '(SELECT px.ZTHUMBNAILLOCALPATH FROM ZWAMEDIAITEM px WHERE px.ZMESSAGE=pm.Z_PK ORDER BY px.Z_PK LIMIT 1)' : 'NULL'} parentThumbPath,
    ${mediaColumns.has('ZMESSAGE') && mediaColumns.has('ZTITLE') ? '(SELECT px.ZTITLE FROM ZWAMEDIAITEM px WHERE px.ZMESSAGE=pm.Z_PK ORDER BY px.Z_PK LIMIT 1)' : 'NULL'} parentMediaTitle` : ''}`;
  const chatAvatar = () => `${groupInfoJoin()&&groupInfoColumns.has('ZPICTUREPATH')?'gi.ZPICTUREPATH':'NULL'} chatAvatar`;
  const rosterSupported=()=>members.has('ZCHATSESSION')&&!!pick(members,['ZMEMBERJID','ZJID','ZMEMBERLID','ZLID']);
  async function chatPayload(rows) {
    const items = rows.map(summary);
    const pictures = await avatars(items.flatMap((chat) => chat.lastMessage ? [chat, chat.lastMessage] : [chat]));
    let i = 0;
    return items.map((chat) => {
      const item = pictures[i++];
      if (chat.lastMessage) item.lastMessage = pictures[i++];
      return item;
    });
  }
  function result(data) {
    lastReadAt = new Date().toISOString();
    return { ok: true, source: 'desktop', ...data };
  }
  return {
    getInfo: () => ({ lastReadAt }),
    getAccount: () => account,
    dbPath: () => filename,
    mediaRoot: () => root,
    async conversationExists(id) {return (await query(`SELECT 1 present FROM ZWACHATSESSION s WHERE ${visible} AND s.ZCONTACTJID=${quote(id)} LIMIT 1;`)).length>0;},
    async probe() {
      try {
        const stat = await fs.stat(filename);
        if (!stat.isFile()) throw new Error('not_file');
        const handle=await fs.open(filename,'r');await handle.close();
      } catch (e) {
        if (e.code === 'EACCES' || e.code === 'EPERM') throw permissionError();
        throw new Error('未找到可用的 ChatStorage.sqlite。请先登录 WhatsApp Desktop，或手动选择数据库副本。');
      }
      const tableCols = new Map();
      try {
        const schemaRows = await query("SELECT m.name AS tbl, p.name AS col FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%';");
        for (const row of schemaRows) {
          if (!tableCols.has(row.tbl)) tableCols.set(row.tbl, new Set());
          tableCols.get(row.tbl).add(row.col);
        }
      } catch { /* fallback below if pragma_table_info join is unavailable */ }
      const colsOf = async (table) => tableCols.get(table) || new Set((await query(`PRAGMA table_info(${table});`)).map((r) => r.name));
      columns = await colsOf('ZWAMESSAGE');
      sessions = await colsOf('ZWACHATSESSION');
      mediaColumns = await colsOf('ZWAMEDIAITEM');
      groupInfoColumns = await colsOf('ZWAGROUPINFO');
      if (!['Z_PK', 'ZCHATSESSION', 'ZTEXT', 'ZMESSAGEDATE'].every((x) => columns.has(x)) ||
          !['Z_PK', 'ZCONTACTJID', 'ZPARTNERNAME'].every((x) => sessions.has(x))) {
        throw new Error('此数据库的结构与当前支持的 WhatsApp Desktop 版本不兼容。');
      }
      members = await colsOf('ZWAGROUPMEMBER');
      people = new Map();contactNames=new Map();idAliases = new Map();
      account = null;
      avatarCache = new Map();
      // Only match explicit identifiers; never infer the logged-in user from recent senders.
      const identityTables = [
        ['ZWAGROUPMEMBER', ['ZMEMBERJID', 'ZJID', 'ZMEMBERLID', 'ZLID']],
        ['ZWACONTACT', ['ZJID', 'ZCONTACTJID', 'ZLID', 'ZLIDJID']],
        ['ZWAPROFILEPUSHNAME', ['ZJID', 'ZCONTACTJID', 'ZLID', 'ZLIDJID']],
        ['ZWAPROFILEPICTUREITEM', ['ZJID', 'ZCONTACTJID', 'ZLID', 'ZLIDJID']],
        ['ZWACHATSESSION', ['ZCONTACTJID']],
      ];
      // Table names differ between Desktop releases. Add every table that
      // exposes both an identifier and a human-name-like column.
      const allTables = tableCols.size ? [...tableCols.keys()] : (await query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';")).map((row) => row.name);
      for (const table of allTables) {
        if (identityTables.some(([known]) => known === table)) continue;
        try {
          const cols = await colsOf(table);
          const id = pick(cols, ['ZJID', 'ZCONTACTJID', 'ZMEMBERJID', 'ZFROMJID', 'ZPARTNERJID', 'ZLID', 'ZLIDJID', 'ZMEMBERLID', 'ZIDENTIFIER', 'ZID']);
          const name = pick(cols, ['ZCONTACTNAME', 'ZFULLNAME', 'ZDISPLAYNAME', 'ZPUSHNAME', 'ZPARTNERNAME', 'ZNAME', 'ZFIRSTNAME', 'ZSHORTNAME', 'ZNICKNAME']);
          if (id && name) identityTables.push([table, [id]]);
        } catch { /* optional tables */ }
      }
      // Link LID <-> Phone JID aliases across any table carrying both identifiers.
      for (const table of allTables) {
        try {
          const cols = await colsOf(table);
          const lidCol = pick(cols, ['ZLID', 'ZLIDJID', 'ZMEMBERLID', 'ZPARTNERLID', 'ZCONTACTLID', 'ZACCOUNTLID']);
          const pnCol = pick(cols, ['ZPN', 'ZPNJID', 'ZPHONENUMBER', 'ZPHONE', 'ZJID', 'ZCONTACTJID', 'ZMEMBERJID', 'ZUSERJID']);
          if (!lidCol || !pnCol || lidCol === pnCol) continue;
          const pairRows = await query(`SELECT ${lidCol} lid, ${pnCol} pn FROM ${table} WHERE ${lidCol} IS NOT NULL AND ${pnCol} IS NOT NULL LIMIT 20000;`);
          for (const pair of pairRows) {
            const rawLid = normalizeIdentity(pair.lid);
            const rawPn = normalizeIdentity(pair.pn);
            if (!rawLid || !rawPn) continue;
            const lidId = /^\d{4,25}$/.test(rawLid) ? `${rawLid}@lid` : rawLid;
            const pnDigits = rawPn.replace(/^\+/, '');
            const pnId = /^\d{4,20}$/.test(pnDigits) ? `${pnDigits}@s.whatsapp.net` : rawPn;
            linkAlias(lidId, pnId);
            if (/^\d{4,20}$/.test(pnDigits)) linkAlias(lidId, `${pnDigits}@c.us`);
          }
        } catch { /* optional mapping tables */ }
      }
      const identityNameCols = ['ZCONTACTNAME', 'ZFULLNAME', 'ZDISPLAYNAME', 'ZNAME', 'ZPARTNERNAME', 'ZFIRSTNAME', 'ZNICKNAME', 'ZSHORTNAME', 'ZPUSHNAME'];
      for (const [table, ids] of identityTables) {
        try {
          const cols = await colsOf(table);
          const id = pick(cols, ids);
          if (!id) continue;
          const nameSelectList = nameSelect('p', cols, 'nc', identityNameCols);
          const photo = avatarField(cols) || (table === 'ZWAPROFILEPICTUREITEM' ? pick(cols, ['ZPATH', 'ZLOCALPATH']) : null);
          const self = pick(cols, ['ZISME', 'ZISSELF', 'ZISSELFCHAT']);
          const rows = await query(`SELECT p.${id} id, ${nameSelectList || 'NULL nc0'}, ${ref('p', photo)} avatarPath, ${ref('p', self)} own FROM ${table} p WHERE p.${id} IS NOT NULL LIMIT 20000;`);
          for (const row of rows) {
            const resolved = rowPickedName(row, 'nc', identityNameCols.length);
            if(['ZWACONTACT','ZWAPROFILEPUSHNAME'].includes(table)){
              if(resolved&&typeof row.id==='string'&&!contactNames.has(row.id))contactNames.set(row.id,resolved);
            }
            const previous = people.get(row.id);
            people.set(row.id, { name: resolved || previous?.name, avatarPath: row.avatarPath || previous?.avatarPath });
            if (row.own === 1 && typeof row.id === 'string' && /@(c\.us|s\.whatsapp\.net|lid)$/.test(row.id)) {
              account = { wid: row.id };
            }
          }
        } catch { /* Optional profile tables differ across Desktop builds. */ }
      }
      // Sibling ContactsV2.sqlite carries macOS Address Book contact names and LID/WhatsApp ID links.
      const contactsDb = path.join(root, 'ContactsV2.sqlite');
      try {
        const stat = await fs.stat(contactsDb);
        if (stat.isFile()) {
          const abCols = new Set((await queryFile(contactsDb, "PRAGMA table_info('ZWAADDRESSBOOKCONTACT');")).map((r) => r.name));
          if (abCols.size) {
            const abNameCols = ['ZFULLNAME', 'ZBUSINESSNAME', 'ZHIGHLIGHTEDNAME', 'ZGIVENNAME', 'ZLASTNAME'];
            const abIdCols = ['ZLID', 'ZWHATSAPPID', 'ZIDENTIFIER', 'ZPHONENUMBER', 'ZUSERNAME'].filter((k) => abCols.has(k));
            const abSelect = [...abIdCols, ...abNameCols.filter((k) => abCols.has(k))].map((k) => `c.${k}`).join(', ');
            if (abSelect) {
              const abRows = await queryFile(contactsDb, `SELECT ${abSelect} FROM ZWAADDRESSBOOKCONTACT c LIMIT 20000;`);
              for (const row of abRows) {
                const full = pickHumanName(row.ZFULLNAME, [row.ZGIVENNAME, row.ZLASTNAME].filter(Boolean).join(' '), row.ZBUSINESSNAME, row.ZHIGHLIGHTEDNAME);
                const rawLid = normalizeIdentity(row.ZLID);
                const lidId = rawLid ? (/^\d{4,25}$/.test(rawLid) ? `${rawLid}@lid` : rawLid) : '';
                const rawWa = normalizeIdentity(row.ZWHATSAPPID || row.ZIDENTIFIER);
                const waDigits = rawWa.replace(/^\+/, '').replace(/@(c\.us|s\.whatsapp\.net|lid)$/i, '');
                const waId = rawWa ? (/^\d{4,20}$/.test(waDigits) && !/@/.test(rawWa) ? `${waDigits}@s.whatsapp.net` : rawWa) : '';
                const rawPn = normalizeIdentity(row.ZPHONENUMBER).replace(/^\+/, '').replace(/\D/g, '');
                if (lidId && waId) linkAlias(lidId, waId);
                if (lidId && /^\d{4,20}$/.test(rawPn)) { linkAlias(lidId, `${rawPn}@s.whatsapp.net`); linkAlias(lidId, `${rawPn}@c.us`); }
                if (full) {
                  for (const key of [lidId, waId, ...( /^\d{4,20}$/.test(rawPn) ? [`${rawPn}@s.whatsapp.net`, `${rawPn}@c.us`] : [])].filter(Boolean)) {
                    if (!contactNames.has(key)) contactNames.set(key, full);
                    const prev = people.get(key);
                    if (!prev?.name) people.set(key, { name: full, avatarPath: prev?.avatarPath });
                  }
                }
              }
            }
          }
        }
      } catch { /* ContactsV2.sqlite is optional. */ }
      if (account) {
        const info = people.get(account.wid);
        [account] = await avatars([{ ...account, pushname: info?.name || null, avatarPath: info?.avatarPath }]);
      }
      if (!account && columns.has('ZISFROMME') && columns.has('ZPUSHNAME')) {
        const ownRows = await query('SELECT ZPUSHNAME FROM ZWAMESSAGE WHERE ZISFROMME=1 AND ZPUSHNAME IS NOT NULL ORDER BY ZMESSAGEDATE DESC LIMIT 200;');
        for (const row of ownRows) {
          const wid = extractJid(row.ZPUSHNAME);
          if (!wid) continue;
          const info = lookupPerson(wid);
          [account] = await avatars([{ wid, pushname: info?.name || null, avatarPath: info?.avatarPath }]);
          break;
        }
      }

    },
    supportsGroupMembers:rosterSupported,
    async groupMembers(chatId){
      if(!groupId(chatId))return {ok:false,error:'not_a_group'};
      if(!rosterSupported())return {ok:false,error:'group_snapshot_unavailable'};
      const [chat]=await query(`SELECT s.Z_PK pk FROM ZWACHATSESSION s WHERE ${visible} AND s.ZCONTACTJID=${quote(chatId)} LIMIT 1;`);
      if(!chat)return {ok:false,error:'chat_not_found'};
      if(!Number.isSafeInteger(chat.pk))return {ok:false,error:'group_snapshot_unavailable'};
      const jidExpr = coalesceRef('g', members, ['ZMEMBERJID', 'ZJID', 'ZMEMBERLID', 'ZLID']);
      const gmCols = ['ZCONTACTNAME', 'ZDISPLAYNAME', 'ZNAME', 'ZFIRSTNAME', 'ZNICKNAME', 'ZPUSHNAME'];
      const gmSelect = nameSelect('g', members, 'gn', gmCols);
      const active=members.has('ZISACTIVE')?' AND g.ZISACTIVE=1':'';
      // Only use explicit roster rows for this conversation, not past senders.
      const rows=await query(`SELECT ${jidExpr} id,${gmSelect || 'NULL gn0'} FROM ZWAGROUPMEMBER g WHERE g.ZCHATSESSION=${chat.pk}${active} LIMIT 10001;`);
      if(rows.length>10000)return {ok:false,error:'group_snapshot_unavailable'};
      const roster=normalizeMembers(rows.map((r)=>({id:r.id,name:rowPickedName(r,'gn',gmCols.length)||lookupPerson(r.id)?.name})));
      if(!roster.length)return {ok:false,error:'group_snapshot_unavailable'};
      return {ok:true,scope:members.has('ZISACTIVE')?'desktop_active_group_roster':'desktop_group_roster',members:roster};
    },
    async listChats(limit,{metadataOnly=false,recentOnly=false}={}) {
      const limitClause = limit === 'all' ? '' : `LIMIT ${countLimit(limit, 200)}`;
      if (metadataOnly) {
        const activity=sessions.has('ZLASTMESSAGEDATE')?`COALESCE(MAX(s.ZLASTMESSAGEDATE,m.ZMESSAGEDATE),s.ZLASTMESSAGEDATE,m.ZMESSAGEDATE)`:'m.ZMESSAGEDATE';
        const rows=await query(`SELECT s.ZCONTACTJID id,s.ZPARTNERNAME name,${activity} date,COUNT(*) OVER() total
          FROM ZWACHATSESSION s LEFT JOIN ZWAMESSAGE m ON m.Z_PK=(SELECT x.Z_PK FROM ZWAMESSAGE x WHERE x.ZCHATSESSION=s.Z_PK ORDER BY x.ZMESSAGEDATE DESC,x.Z_PK DESC LIMIT 1)
          WHERE ${visible} ORDER BY date DESC,s.Z_PK DESC ${limitClause};`);
        return result({count:rows.length,total:rows[0]?.total||0,chats:rows.map(row=>{
          const nickname=humanName(contactNames.get(row.id))||lookupPerson(row.id)?.name;
          return {id:row.id,name:chatName(row),...(nickname?{nickname}:{}),isGroup:row.id.endsWith('@g.us'),lastMessageTime:timestamp(row.date)};
        })});
      }
      const unread = ref('s', pick(sessions, ['ZUNREADCOUNT', 'ZUNREADMESSAGECOUNT']));
      const rows = await query(`SELECT s.ZCONTACTJID id, s.ZPARTNERNAME name, ${unread} unread, ${chatAvatar()}, ${messageFields()}, COUNT(*) OVER() total
        FROM ZWACHATSESSION s ${groupInfoJoin()} LEFT JOIN ZWAMESSAGE m ON m.Z_PK = (SELECT x.Z_PK FROM ZWAMESSAGE x
          WHERE x.ZCHATSESSION=s.Z_PK ORDER BY x.ZMESSAGEDATE DESC, x.Z_PK DESC LIMIT 1)
        ${mediaJoin()} ${memberJoin()} ${parentJoin()} WHERE ${visible} ORDER BY m.ZMESSAGEDATE DESC, s.Z_PK DESC ${limitClause};`);
      if(recentOnly) {
        const chats=rows.map(row=>{
          const {avatarPath,lastMessage,...chat}=summary(row);
          if(lastMessage){const {avatarPath,mediaPath,mediaUrl,...preview}=lastMessage;chat.lastMessage=preview;}
          return chat;
        });
        return result({count:chats.length,total:rows[0]?.total || 0,chats});
      }
      return result({ count: rows.length, total: rows[0]?.total || 0, chats: await chatPayload(rows) });
    },
    async getMessages(chatId, limit, { offset = 0, apiPage = false, recentOnly = false, range = {} } = {}) {
      if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw new Error('invalid_offset');
      const [chat] = await query(`SELECT s.ZCONTACTJID id, s.ZPARTNERNAME name, ${chatAvatar()} FROM ZWACHATSESSION s ${groupInfoJoin()} WHERE ${visible} AND s.ZCONTACTJID=${quote(chatId)} LIMIT 1;`);
      if (!chat) return { ok: false, source: 'desktop', error: 'chat_not_found' };
      const max = limit === 'all' ? 5000 : countLimit(limit, 500);
      const rows = await query(`SELECT s.ZCONTACTJID id, s.ZPARTNERNAME name, ${messageFields()} FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK=m.ZCHATSESSION
        ${mediaJoin()} ${memberJoin()} ${parentJoin()} WHERE s.ZCONTACTJID=${quote(chatId)}${Number.isSafeInteger(range.from)&&range.from>0?` AND m.ZMESSAGEDATE>=${range.from-epoch}`:''}${Number.isSafeInteger(range.until)&&range.until>0?` AND m.ZMESSAGEDATE<${range.until-epoch}`:''}${apiPage?' GROUP BY m.Z_PK':''} ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT ${max + 1} OFFSET ${offset};`);
      if (apiPage) return result({ chat: {id:chat.id,name:chatName(chat),isGroup:chat.id.endsWith('@g.us')}, coverage:'desktop_database',
        nextOffset:rows.length > max ? offset+max : null, complete:rows.length <= max,
        messages:rows.slice(0,max).reverse().map(row=>message(row,{localMedia:false})) });
      if (recentOnly) return result({ complete:rows.length<=max, messages:rows.slice(0,max).reverse().map(row=>{const {avatarPath,...item}=message(row);return item;}) });
      return result({ chat: (await chatPayload([chat]))[0], count: Math.min(rows.length, max), requestedLimit: limit,
        complete: rows.length <= max, messages: await avatars(rows.slice(0, max).reverse().map(message)) });
    },
    async countArchiveRows(chatId, {from=0,until=0}={}) {
      const stamp='coalesce(m.ZMESSAGEDATE,-100000000000)';
      const [row]=await query(`SELECT count(*) total FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK=m.ZCHATSESSION
        WHERE ${visible} AND s.ZCONTACTJID=${quote(chatId)}${from?` AND ${stamp}>=${from-epoch}`:''}${until?` AND ${stamp}<${until-epoch}`:''};`);
      return row.total;
    },
    archiveAvatar: (row) => readAvatar(row.archiveAvatarPath,true),
    async archivePage(chatId, {from=0,until=0}={}, cursor=null) {
      const where=[visible,`s.ZCONTACTJID=${quote(chatId)}`];
      const stamp='coalesce(m.ZMESSAGEDATE,-100000000000)';
      if(from)where.push(`${stamp}>=${from-epoch}`);
      if(until)where.push(`${stamp}<${until-epoch}`);
      if(cursor){if(!Number.isFinite(cursor.date)||!Number.isSafeInteger(cursor.mid))throw new Error('无效的归档游标。');where.push(`(${stamp},m.Z_PK)<(${cursor.date},${cursor.mid})`);}
      const original=mediaColumns.has('ZMESSAGE')&&mediaColumns.has('ZMEDIALOCALPATH')
        ? '(SELECT x.ZMEDIALOCALPATH FROM ZWAMEDIAITEM x WHERE x.ZMESSAGE=m.Z_PK AND x.ZMEDIALOCALPATH IS NOT NULL ORDER BY x.Z_PK LIMIT 1)' : 'NULL';
      const stanza=ref('m',pick(columns,['ZSTANZAID','ZMESSAGEID']));
      const rows=await query(`WITH page AS (SELECT m.Z_PK mid,${stamp} cursorDate FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON m.ZCHATSESSION=s.Z_PK WHERE ${where.join(' AND ')} ORDER BY cursorDate DESC,m.Z_PK DESC LIMIT 64)
        SELECT s.ZCONTACTJID id,s.ZPARTNERNAME name,p.cursorDate,${messageFields()},${original} originalPath,${stanza} stableId
        FROM page p JOIN ZWAMESSAGE m ON m.Z_PK=p.mid JOIN ZWACHATSESSION s ON s.Z_PK=m.ZCHATSESSION ${mediaJoin()} ${memberJoin()} ${parentJoin()} GROUP BY p.mid ORDER BY p.cursorDate DESC,p.mid DESC;`);
      const last=rows.at(-1);
      return {cursor:last&&rows.length===64?{date:last.cursorDate,mid:last.mid}:null,messages:rows.map(row=>{
        const m=message({...row,mediaPath:null});
        const ext=path.extname(row.originalPath||row.mediaPath||'').slice(1).toLowerCase();
        const type=row.messageType===8?'document':
          (Object.hasOwn(archiveMediaKinds,ext)?archiveMediaKinds[ext]:null) ||
          (documentTypes.has(ext)?'document':null) || ({1:'image',2:'video',3:'audio'})[row.messageType] ||
          (row.originalPath?'document':m.hasMedia?'media':'chat');
        return {...m,localMessageId:m.id,id:typeof row.stableId==='string'&&row.stableId.trim()?`source:${row.stableId}`:`local:${m.id}`,type,hasMedia:type!=='chat',archiveFile:row.originalPath||null,archiveAvatarPath:m.fromMe?lookupPerson(account?.wid)?.avatarPath||null:m.avatarPath};
      })};
    },
    async archiveMedia(value,{document=false}={}) {
      const candidate=resolveMediaFile(value);if(!candidate)return null;
      const base=await fs.realpath(root),file=await fs.realpath(candidate), rel=path.relative(base,file);
      if(!rel||path.isAbsolute(rel)||rel==='..'||rel.startsWith('..'+path.sep))return null;
      const ext=path.extname(file).toLowerCase().slice(1).replace(/^jpeg$/,'jpg');
      const stat=await fs.lstat(file,{bigint:true});
      if(!stat.isFile())return null;
      const identity=sourceIdentity(stat);
      if(document||!archivePlayable.has(ext)){
        const suffix=documentTypes.has(ext)?ext:'bin';
        return {file,ext:suffix,mime:documentTypes.get(suffix),identity,downloadOnly:true};
      }
      return {file,ext,identity,preserveOriginal:true};
    },
    async summaryPage(chatId, range, cursor, limit) {
      const where = [visible, `s.ZCONTACTJID=${quote(chatId)}`, `m.ZTEXT IS NOT NULL AND length(trim(m.ZTEXT))>0`];
      if (cursor) where.push(`(COALESCE(m.ZMESSAGEDATE,0),m.Z_PK)<(${Number(cursor.date) || 0},${Number(cursor.mid) || 0})`);
      if (range.from) where.push(`m.ZMESSAGEDATE>=${range.from - epoch} AND m.ZMESSAGEDATE<${range.until - epoch}`);
      const rows = await query(`WITH page AS (SELECT m.Z_PK mid,COALESCE(m.ZMESSAGEDATE,0) cursorDate
        FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK=m.ZCHATSESSION WHERE ${where.join(' AND ')}
        ORDER BY cursorDate DESC,m.Z_PK DESC LIMIT ${countLimit(limit, 200)})
        SELECT s.ZCONTACTJID id,s.ZPARTNERNAME name,p.cursorDate,${messageFields()}
        FROM page p JOIN ZWAMESSAGE m ON m.Z_PK=p.mid JOIN ZWACHATSESSION s ON s.Z_PK=m.ZCHATSESSION
        ${mediaJoin()} ${memberJoin()} ${parentJoin()} GROUP BY p.mid ORDER BY p.cursorDate DESC,p.mid DESC;`);
      const last = rows.at(-1);
      return { cursor: last ? { date: last.cursorDate, mid: last.mid } : null, messages: rows.map((row) => {
        const m = message({ ...row, mediaPath: null });
        return { id: m.id, body: m.body, timestamp: m.timestamp, senderName: m.senderName, fromMe: m.fromMe, type: m.type };
      }) };
    },
    async readerMediaFile(chatId,id,kind){
      if(!['image','audio'].includes(kind)||!mediaColumns.has('ZMEDIALOCALPATH')&&!mediaColumns.has('ZTHUMBNAILLOCALPATH')||
         !mediaJoin()||!/^\d{1,16}$/.test(id)||!Number.isSafeInteger(Number(id)))return null;
      const rows=await query(`SELECT ${ref('mi',pick(mediaColumns,['ZMEDIALOCALPATH']))} mediaPath,${ref('mi',pick(mediaColumns,['ZTHUMBNAILLOCALPATH']))} thumb,
        ${ref('m',pick(columns,['ZMESSAGETYPE']))} messageType FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON m.ZCHATSESSION=s.Z_PK ${mediaJoin()}
        WHERE ${visible} AND s.ZCONTACTJID=${quote(chatId)} AND m.Z_PK=${Number(id)} LIMIT 20;`);
      const base=await fs.realpath(root);
      for(const row of rows){
        const accepted=({1:'image',2:'video',3:'audio',8:'document'})[row.messageType];
        if(accepted&&accepted!==kind)continue;
        for(const value of kind==='image'?[row.mediaPath,row.thumb]:[row.mediaPath]){
          const ext=path.extname(value||'').slice(1).toLowerCase();
          if(!accepted&&archiveMediaKinds[ext]!==kind)continue;
          const candidate=resolveMediaFile(value);
          const file=candidate?await fs.realpath(candidate).catch(()=>null):null;
          if(!file)continue;
          const relative=path.relative(base,file);
          if(relative&&!path.isAbsolute(relative)&&!relative.startsWith('..'+path.sep)&&relative!=='..')return file;
        }
      }
      return null;
    },
    async exportImage(chatId,id){return this.readerMediaFile(chatId,id,'image');},
    async dateWindow(chatId, startTs, endTs) {
      if (!Number.isSafeInteger(startTs) || !Number.isSafeInteger(endTs) || startTs < 1 || endTs <= startTs) {
        return { ok: false, error: '请选择有效的日期。' };
      }
      const startD = startTs - epoch, endD = endTs - epoch;
      const inDay = await query(`SELECT m.Z_PK mid FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK=m.ZCHATSESSION
        WHERE ${visible} AND s.ZCONTACTJID=${quote(chatId)} AND m.ZMESSAGEDATE>=${startD} AND m.ZMESSAGEDATE<${endD}
        ORDER BY m.ZMESSAGEDATE ASC, m.Z_PK ASC LIMIT 1;`);
      if (inDay.length) {
        const targetId = String(inDay[0].mid);
        const messages = await this.messageContext(chatId, targetId, { before: 12, after: 24 });
        return { ok: true, messages, targetId, matchedExactDay: true };
      }
      const earlier = await query(`SELECT m.Z_PK mid FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK=m.ZCHATSESSION
        WHERE ${visible} AND s.ZCONTACTJID=${quote(chatId)} AND m.ZMESSAGEDATE<${endD}
        ORDER BY COALESCE(m.ZMESSAGEDATE,-100000000000) DESC, m.Z_PK DESC LIMIT 1;`);
      if (earlier.length) {
        const targetId = String(earlier[0].mid);
        const messages = await this.messageContext(chatId, targetId, { before: 20, after: 12 });
        return { ok: true, messages, targetId, matchedExactDay: false };
      }
      return { ok: false, error: '所选日期及之前暂无本机记录。' };
    },
    async chatMedia(chatId, { category = 'all', limit = 80, offset = 0 } = {}) {
      const max = countLimit(limit, 200), off = Number.isInteger(offset) && offset >= 0 ? offset : 0;
      const mediaType = ref('m', pick(columns, ['ZMESSAGETYPE']));
      const filter = category === 'image' ? `${mediaType}=1`
        : category === 'video' ? `${mediaType}=2`
        : category === 'document' ? `${mediaType}=8`
        : category === 'link' ? `(COALESCE(${mediaType},0)=7 OR instr(lower(COALESCE(m.ZTEXT,'')),'http://')>0 OR instr(lower(COALESCE(m.ZTEXT,'')),'https://')>0)`
        : `(${mediaType} IN (1,2,7,8) OR instr(lower(COALESCE(m.ZTEXT,'')),'http://')>0 OR instr(lower(COALESCE(m.ZTEXT,'')),'https://')>0)`;
      const rows = await query(`SELECT s.ZCONTACTJID id, s.ZPARTNERNAME name, ${messageFields()}
        FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK=m.ZCHATSESSION ${mediaJoin()} ${memberJoin()} ${parentJoin()}
        WHERE ${visible} AND s.ZCONTACTJID=${quote(chatId)} AND ${filter}
        GROUP BY m.Z_PK ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT ${max + 1} OFFSET ${off};`);
      const items = rows.slice(0, max).map((row) => message(row));
      const hasMore = rows.length > max;
      return { ok: true, items, hasMore, nextOffset: hasMore ? off + max : null };
    },
    async messageContext(chatId,id,{before=12,after=12}={}) {
      if (!/^\d{1,16}$/.test(id) || !Number.isSafeInteger(Number(id))) return [];
      const older=Number.isInteger(before)&&before>=0&&before<=25?before+1:13, newer=Number.isInteger(after)&&after>=0&&after<=25?after:12;
      const rows = await query(`WITH anchor AS (SELECT COALESCE(m.ZMESSAGEDATE,0) date,m.Z_PK mid,m.ZCHATSESSION session
          FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK=m.ZCHATSESSION WHERE ${visible} AND s.ZCONTACTJID=${quote(chatId)} AND m.Z_PK=${Number(id)}),
        before AS (SELECT m.Z_PK mid FROM ZWAMESSAGE m,anchor a WHERE m.ZCHATSESSION=a.session AND (COALESCE(m.ZMESSAGEDATE,0),m.Z_PK)<=(a.date,a.mid) ORDER BY COALESCE(m.ZMESSAGEDATE,0) DESC,m.Z_PK DESC LIMIT ${older}),
        after AS (SELECT m.Z_PK mid FROM ZWAMESSAGE m,anchor a WHERE m.ZCHATSESSION=a.session AND (COALESCE(m.ZMESSAGEDATE,0),m.Z_PK)>(a.date,a.mid) ORDER BY COALESCE(m.ZMESSAGEDATE,0),m.Z_PK LIMIT ${newer})
        SELECT s.ZCONTACTJID id,s.ZPARTNERNAME name,${messageFields()}
        FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK=m.ZCHATSESSION ${mediaJoin()} ${memberJoin()} ${parentJoin()}
        WHERE m.Z_PK IN (SELECT mid FROM before UNION ALL SELECT mid FROM after) ORDER BY m.ZMESSAGEDATE,m.Z_PK;`);
      return avatars([...new Map(rows.map((row) => [row.mid, message(row)])).values()]);
    },
    async getContacts(q, limit) {
      const rows = await query(`SELECT s.ZCONTACTJID id, s.ZPARTNERNAME name, COUNT(*) OVER() total FROM ZWACHATSESSION s
        WHERE ${visible} AND (instr(lower(COALESCE(s.ZPARTNERNAME,'')),lower(${quote(q)}))>0 OR instr(s.ZCONTACTJID,${quote(q)})>0 OR ${quote(q)}='')
        ORDER BY s.ZPARTNERNAME, s.Z_PK LIMIT ${countLimit(limit, 500)};`);
      return result({ count: rows.length, total: rows[0]?.total || 0, scope: 'chat_participants', contacts: rows.map((r) => ({ id: r.id, name: chatName(r), number: null, isGroup: r.id.endsWith('@g.us'), isMyContact: null })) });
    },
    async workspaceSearch(f, page) {
      const needle=quote(f.q);
      const fields=f.reader?['m.ZTEXT',ref('m',pick(columns,['ZPUSHNAME'])),ref('m',pick(columns,['ZFROMJID'])),
        ...(memberJoin()?[ref('g',pick(members,['ZCONTACTNAME','ZDISPLAYNAME','ZNAME','ZPUSHNAME'])),ref('g',pick(members,['ZMEMBERJID','ZJID']))]:[])]:['m.ZTEXT','s.ZPARTNERNAME'];
      const match=fields.map(field=>`instr(lower(COALESCE(${field},'')),lower(${needle}))>0`).join(' OR ');
      const where=[visible,`(${match} OR ${needle}='')`];
      if (f.chatId) where.push(`s.ZCONTACTJID=${quote(f.chatId)}`);
      if (f.from) where.push(`m.ZMESSAGEDATE>=${f.from - epoch}`);
      if (f.until) where.push(`m.ZMESSAGEDATE<${f.until - epoch}`);
      if (f.kind !== 'all') where.push(`s.ZCONTACTJID ${f.kind === 'group' ? 'LIKE' : 'NOT LIKE'} '%@g.us'`);
      const mediaType = ref('m', pick(columns, ['ZMESSAGETYPE']));
      if (f.type === 'image') where.push(`${mediaType}=1`);
      else if (f.type === 'video') where.push(`${mediaType}=2`);
      else if (f.type === 'image_video') where.push(`${mediaType} IN (1,2)`);
      else if (f.type === 'audio') where.push(`${mediaType}=3`);
      else if (f.type === 'document') where.push(`${mediaType}=8`);
      else if (f.type === 'link') where.push(`(COALESCE(${mediaType},0)=7 OR instr(lower(COALESCE(m.ZTEXT,'')),'http://')>0 OR instr(lower(COALESCE(m.ZTEXT,'')),'https://')>0)`);
      else if (f.type === 'chat') where.push(`COALESCE(${mediaType},0)=0`);
      else if (f.type === 'media') where.push(`COALESCE(${mediaType},0) NOT IN (0,1)`);
      else if (f.type !== 'all') return { hits: [], more: false };
      const limit=page?countLimit(page.limit,100):100;
      const offset=page&&Number.isInteger(page.offset)&&page.offset>=0?page.offset:0;
      const rows = await query(`SELECT s.ZCONTACTJID id,s.ZPARTNERNAME name,${messageFields()}
        FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK=m.ZCHATSESSION ${mediaJoin()} ${memberJoin()} ${parentJoin()}
        WHERE ${where.join(' AND ')} GROUP BY m.Z_PK ORDER BY m.ZMESSAGEDATE DESC,m.Z_PK DESC LIMIT ${f.sender ? 5001 : limit+1} OFFSET ${offset};`);
      const hits = rows.flatMap((row) => {
        const { avatarPath, mediaPath, mediaUrl, ...item } = message(row);
        if (f.sender && !String(item.senderName || item.author || '').toLowerCase().includes(f.sender.toLowerCase())) return [];
        return [{ chat: { id: row.id, name: chatName(row), isGroup: row.id.endsWith('@g.us') }, message: item }];
      });
      return { hits: hits.slice(0, limit), more: hits.length > limit || (f.sender && rows.length > 5000) };
    },
    async search(q, limit, chatsLimit) {
      const rows = await query(`WITH recent AS (SELECT s.Z_PK FROM ZWACHATSESSION s WHERE ${visible}
        ORDER BY (SELECT MAX(x.ZMESSAGEDATE) FROM ZWAMESSAGE x WHERE x.ZCHATSESSION=s.Z_PK AND x.ZTEXT IS NOT NULL) DESC, s.Z_PK DESC LIMIT ${countLimit(chatsLimit, 50)}),
        ranked AS (SELECT s.ZCONTACTJID id, s.ZPARTNERNAME name, ${chatAvatar()}, ${messageFields()}, ROW_NUMBER() OVER (PARTITION BY s.Z_PK ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC) rn
        FROM recent r JOIN ZWACHATSESSION s ON s.Z_PK=r.Z_PK JOIN ZWAMESSAGE m ON m.ZCHATSESSION=s.Z_PK ${groupInfoJoin()} ${mediaJoin()} ${memberJoin()} ${parentJoin()} WHERE m.ZTEXT IS NOT NULL)
        SELECT * FROM ranked WHERE rn<=50 AND instr(lower(body),lower(${quote(q)}))>0 ORDER BY date DESC, mid DESC LIMIT ${countLimit(limit, 100)};`);
      const chats = await chatPayload(rows);
      return result({ query: q, count: rows.length, hits: chats.map((chat) => ({ chat, message: chat.lastMessage })) });
    },
  };
}
module.exports = { createDesktopSource, defaultDesktopPath };
