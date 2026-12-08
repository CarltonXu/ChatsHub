'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { renderHtml } = require('./conversation-archive-html');
const viewer = require('./chunked-archive-viewer');
const {documentTypes,sourceIdentity}=require('./attachment-formats');
const { archiveFileStem } = require('../shared/workspace-tools');
const { createZipArchive } = require('./platform-archive-tools');
const TYPES = ['text','image','video','audio','document','other'];
const LIMIT = 512 * 1024 * 1024, ASSET_LIMIT = 128 * 1024 * 1024;
const fail = (code) => Object.assign(new Error(code), { code });
const samePath = (a, b) => Boolean(a && b) && (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : a === b);
const short = (str, limit) => typeof str === 'string' ? str.slice(0,limit) : '';
const timestamp = (n) => Number.isSafeInteger(n) && n > 0 && n <= 253402300799 ? n : null;
function category(row) {
  return { chat:'text',text:'text',quote:'text',image:'image',video:'video',audio:'audio',ptt:'audio',document:'document',file:'document' }[row.type] || 'other';
}
function exportOptions(input, provider) {
  if (!input || !['json','md','csv','html'].includes(input.format)) throw fail('invalid_export');
  const { from = 0, until = 0 } = input;
  if (![from, until].every((n)=>Number.isSafeInteger(n) && n >= 0 && n <= 253402300800) || (from && until && from >= until)) throw fail('invalid_export');
  if (input.types !== undefined && (!Array.isArray(input.types) || input.types.length > TYPES.length || input.types.some((t)=>!TYPES.includes(t)))) throw fail('invalid_export');
  const zip = input.format === 'html' || input.zip === true;
  return { provider, title: short(input.title,200).trim() || '会话', from, until, types: input.types ?? TYPES,
    format: input.format, zip, includeMedia: zip && input.includeMedia === true, name: archiveFileStem(input.name) };
}
function exportRecord(m, { from, until, types }, inlineAvatar = false) {
  if (!m || typeof m !== 'object' || !types.includes(category(m))) return null;
  const ts = timestamp(m.timestamp);
  if ((from && (ts == null || ts < from)) || (until && (ts == null || ts >= until))) return null;
  return {
    sourceMessageId: short(m.id,512) || null, timestamp: ts, time: ts ? new Date(ts*1000).toISOString() : null,
    sender: short(m.senderName,200) || (m.fromMe ? '我' : '未知成员'), fromMe: m.fromMe === true,
    type: short(m.type,40) || 'other', category: category(m), text: inlineAvatar ? short(m.body,500000) : (typeof m.body === 'string' ? m.body : ''),
    ...(inlineAvatar && typeof m.avatarUrl === 'string' && m.avatarUrl.length <= 512 * 1024 ? { avatarUrl: m.avatarUrl } : {}),
    ...(m.quote && typeof m.quote === 'object' ? { quote: { sender: short(m.quote.sender,200), text: short(m.quote.text,8000) } } : {}),
    ...(Array.isArray(m.mentions) ? { mentions: m.mentions.slice(0,64).map((v)=>short(v?.name,120)).filter(Boolean) } : {}),
  };
}
function planExport(input, provider) {
  const options = exportOptions(input, provider);
  if (!Array.isArray(input.messages) || input.messages.length > 250000) throw fail('invalid_export');
  const rows = [];
  let bytes = 0;
  for (const m of input.messages) {
    const row = exportRecord(m,options,true);
    if (!row) continue;
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes > 128 * 1024 ** 2) throw fail('text_limit');
    rows.push(row);
  }
  if (!rows.length) throw fail('empty_export');
  rows.sort((a,b)=>(a.timestamp || 0) - (b.timestamp || 0));
  return { ...options, rows,
    coverage: { complete: input.coverage?.complete === true, reason: short(input.coverage?.reason,300), first: rows.find((row)=>row.timestamp)?.timestamp || null, last: rows.at(-1)?.timestamp || null },
    scope: ['all_available_messages', 'selected_time_range'].includes(input.scope) ? input.scope : 'loaded_messages' };
}
const mediaReasons = new Set(['image_key_required','image_key_invalid','image_format','image_wxgf','image_not_loaded','image_missing','image_reference_missing','image_too_large','video_missing','video_reference_missing','media_too_large','media_format','media_unsupported','media_budget','document_missing','document_reference_missing','document_ambiguous','sticker_missing','sticker_http','sticker_reference_missing','sticker_url','voice_unsupported','voice_missing','voice_reference_missing','voice_format','voice_decode_failed','voice_decode_timeout']);
const reasonText = { voice_unsupported:'微信本机语音文件暂不支持导出', voice_missing:'本机未找到该语音数据', voice_reference_missing:'缺少可用于查找语音的引用', voice_format:'语音格式暂不支持解码', voice_decode_failed:'语音解码失败', voice_decode_timeout:'语音解码超时', sticker_reference_missing:'缺少可用于查找表情的引用', sticker_url:'表情地址不可用', video_reference_missing:'缺少可用于查找视频的引用', image_reference_missing:'缺少可用于查找图片的引用', sticker_missing:'本机没有缓存该表情', sticker_http:'表情资源无法下载', image_key_required:'需要图片密钥', image_key_invalid:'图片密钥校验失败', image_missing:'本机未找到图片', document_missing:'本机未找到匹配文件', document_reference_missing:'缺少可核对的文件信息', document_ambiguous:'存在同名文件，无法确认应导出哪个', video_missing:'本机未找到视频', image_not_loaded:'图片引用已失效', media_unsupported:'该来源或类型暂不支持文件导出', media_budget:'达到本次附件处理上限', media_too_large:'附件超过大小限制', image_format:'图片格式未支持', media_format:'文件格式未支持', image_wxgf:'本机未能转换该图片格式' };
const describeMediaReason = (reason) => reasonText[reason] || '附件当前不可读取';
mediaReasons.add('video_incomplete');
reasonText.video_incomplete='本机视频缓存不完整或无法读取';
for(const [code,message] of Object.entries({document_mismatch:'本机同名文件与消息记录不一致',document_changed:'本机文件在归档时发生变化',document_verify_limit:'同名文件超过本次校验上限',
  media_reference_missing:'消息没有记录本机原件路径，现有缩略图不能代替原件',media_file_missing:'本机未找到可读取的附件原件'})){
  mediaReasons.add(code);reasonText[code]=message;
}
const md = (text) => String(text || '').replace(/[&<>]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])).replace(/[\\`*_~#\[\]()!|+\-]/g,'\\$&');
function markdownHeader(info, count) {
  const scopeLabel = info.scope === 'all_available_messages' ? '全部可读取历史' : info.scope === 'selected_time_range' ? '所选时间范围' : info.scope === 'api_page' ? 'API 读取范围' : '当前已加载记录';
  return [`# ${md(info.title)}`, '', `来源：${md(info.source)} · ${count} 条 · ${scopeLabel}`, '', ...(info.coverage?.reason ? [`覆盖提示：${md(info.coverage.reason)}`, ''] : []), info.scope === 'api_page' ? '此导出不含二进制附件。' : '解压后请保持本文件与 media 文件夹的相对位置。', ''].join('\n');
}
function markdownRow(row) {
  const lines = [];
    lines.push(`### ${row.id} · ${md(row.sender)}`, '', `${row.time || '时间未知'} · ${md(row.type)}`, '');
    if (row.quote) lines.push(...`${row.quote.sender || '引用'}：${row.quote.text}`.split(/\r?\n/).map((s)=>`> ${md(s)}`),'');
    if (row.mentions?.length) lines.push(`提及：${row.mentions.map((name)=>'@'+md(name)).join(' ')}`, '');
    const quoteText = row.text.replace(/\r\n?/g,'\n');
    if (quoteText) lines.push(...quoteText.split('\n').map((s) => `> ${md(s)}`),'');
    if (row.asset?.status === 'included') lines.push((row.category === 'image' || row.type === 'sticker') ? `![图片 ${row.id}](${row.asset.path})` : `[下载附件 ${row.id}](${row.asset.path})`, '');
    else if (row.asset) lines.push(`附件未包含：${md(describeMediaReason(row.asset.reason))}`, '');
  return lines.join('\n');
}
function markdown(info, messages) { return [markdownHeader(info,messages.length), ...messages.map(markdownRow)].join('\n'); }
function csvRow(r) {
  const cell = (v) => { const s = String(v ?? ''); return `"${(/^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(s) ? "'"+s : s).replaceAll('"','""')}"`; };
  return [r.time, r.sender, r.type, r.text, r.id, r.quote?.sender, r.quote?.text, r.mentions?.join('、'),
    r.asset?.status === 'included' ? r.asset.path : '', r.asset?.status, r.asset?.status === 'unavailable' ? describeMediaReason(r.asset.reason) : ''].map(cell).join(',');
}
const csvHeader = '\uFEFF时间,发送者,类型,消息,档案消息ID,引用发送者,引用内容,提及,附件路径,附件状态,附件说明\r\n';
function toCsv(_info, records) { return csvHeader + records.map(csvRow).join('\r\n'); }
// Only recognize inert raster formats, supported playback formats, and a small
// download-only document allowlist. Never use remote names as archive paths.
const webMediaTypes = {
  'image/jpeg':['image','jpg'], 'image/png':['image','png'], 'image/gif':['image','gif'], 'image/webp':['image','webp'], 'image/avif':['image','avif'],
  'video/mp4':['video','mp4'], 'audio/ogg':['audio','ogg'], 'audio/mpeg':['audio','mp3'], 'audio/wav':['audio','wav'], 'audio/mp4':['audio','m4a'],
  'application/pdf':['document','pdf'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':['document','docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':['document','xlsx'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation':['document','pptx'],
};
function webMediaAsset(category, media) {
  const mime = typeof media?.mimetype === 'string' ? media.mimetype.split(';',1)[0].trim().toLowerCase() : '';
  const spec = Object.hasOwn(webMediaTypes,mime) && webMediaTypes[mime];
  const data = media?.data;
  if (!spec || spec[0] !== category || typeof data !== 'string') throw fail('media_format');
  if (data.length > 16 * 1024 ** 2) throw fail('media_too_large');
  const bytes = Buffer.from(data,'base64');
  if (bytes.toString('base64') !== data) throw fail('media_format');
  return { ext:spec[1],mime,bytes };
}
const zipSignature = (b) => b.length >= 4 && b.readUInt32LE(0) === 0x04034b50;
const signatures = {
  png: (b)=>b.subarray(0,8).toString('hex') === '89504e470d0a1a0a', jpg: (b)=>b.subarray(0,3).toString('hex') === 'ffd8ff',
  gif: (b)=>/^GIF8[79]a$/.test(b.toString('ascii',0,6)), webp: (b)=>b.toString('ascii',0,4)==='RIFF' && b.toString('ascii',8,12)==='WEBP',
  avif: (b)=>b.toString('ascii',4,8)==='ftyp' && /^(avif|avis)$/.test(b.toString('ascii',8,12)), mp4: (b)=>b.toString('ascii',4,8)==='ftyp',
  m4a: (b)=>b.toString('ascii',4,8)==='ftyp', ogg: (b)=>b.toString('ascii',0,4)==='OggS',
  mp3: (b)=>b.toString('ascii',0,3)==='ID3' || (b[0]===0xff && (b[1]&0xe0)===0xe0),
  wav: (b)=>b.toString('ascii',0,4)==='RIFF' && b.toString('ascii',8,12)==='WAVE',
  pdf: (b)=>b.toString('ascii',0,5)==='%PDF-', docx:zipSignature, xlsx:zipSignature, pptx:zipSignature,
};
function imageFromData(url) {
  const match = typeof url === 'string' && url.length <= 12 * 1024 ** 2 && /^data:image\/(jpeg|png|gif|webp|avif);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(url);
  return match ? { ext: match[1] === 'jpeg' ? 'jpg' : match[1], bytes: Buffer.from(match[2],'base64'), mime: `image/${match[1]}` } : null;
}
async function writeAsset(root, id, asset, allowed, signal, folder = 'media') {
  if (!asset) throw fail('media_unsupported');
  const media = path.join(root, folder);
  let file, handle;
  try {
    let ext = asset.ext, mime = asset.mime;
    if (asset.file) {
      let download=asset.downloadOnly===true&&documentTypes.has(ext);
      const verifiedLocal=download||asset.preserveOriginal===true;
      if(asset.downloadOnly&&!download)throw fail('media_format');
      if(verifiedLocal&&!samePath(await fs.realpath(asset.file).catch(()=>null),asset.file))throw fail('document_changed');
      handle = await fs.open(asset.file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await handle.stat();
      const sourceStamp=async()=>sourceIdentity(await handle.stat({bigint:true}));
      if(verifiedLocal){
        if(!stat.isFile()||!asset.identity||await sourceStamp()!==asset.identity)throw fail('document_changed');
        if(asset.expectedSize&&stat.size!==asset.expectedSize)throw fail('document_mismatch');
      }
      if(!download){
        const first = Buffer.alloc(12); await handle.read(first,0,12,0);
        if (!ext) { ext = ['png','jpg','gif','webp','avif'].find((e)=>signatures[e](first)); mime = ext ? `image/${ext === 'jpg' ? 'jpeg' : ext}` : null; }
        if (!stat.isFile() || (asset.expectedSize && stat.size !== asset.expectedSize)) throw fail('media_format');
        if (!Object.hasOwn(signatures,ext || '') || !signatures[ext](first)) {
          if(!asset.preserveOriginal)throw fail('media_format');
          download=true;ext='bin';
        }
      }
      if(download)mime=documentTypes.get(ext);
      if (stat.size > allowed || stat.size > ASSET_LIMIT) throw fail('media_too_large');
      file = path.join(media,`${id}.${ext}`);
      const output = await fs.open(file,'wx',0o600);
      try {
        const digest = createHash('sha256'), sourceDigest = asset.expectedMd5 ? createHash('md5') : null;
        let bytes = 0;
        if(stat.size)await pipeline(handle.createReadStream({ start:0, end:stat.size-1,autoClose:false }), new Transform({ transform(chunk,_encoding,callback){ bytes += chunk.length; digest.update(chunk); sourceDigest?.update(chunk); callback(null,chunk); } }), output.createWriteStream(), { signal });
        if(verifiedLocal&&(bytes!==stat.size||await sourceStamp()!==asset.identity))throw fail('document_changed');
        if (bytes !== stat.size || (sourceDigest && sourceDigest.digest('hex') !== asset.expectedMd5)) throw fail(download?'document_mismatch':'media_format');
        return { status:'included', path:`${folder}/${id}.${ext}`, mime, bytes, sha256:digest.digest('hex') };
      } finally { await output.close().catch(() => {}); }
    }
    const data = asset.bytes;
    if (!Buffer.isBuffer(data)) throw fail('media_format');
    if (asset.downloadOnly) {
      if (!documentTypes.has(ext)) throw fail('media_format');
      mime=documentTypes.get(ext);
    } else if (!Object.hasOwn(signatures,ext || '') || !signatures[ext](data)) throw fail('media_format');
    if (data.length > allowed || data.length > ASSET_LIMIT) throw fail('media_too_large');
    file = path.join(media,`${id}.${ext}`);
    await fs.writeFile(file,data,{ mode:0o600, flag:'wx' });
    return { status:'included', path:`${folder}/${id}.${ext}`, mime, bytes:data.length, sha256:createHash('sha256').update(data).digest('hex') };
  } catch (e) { if (file) await fs.unlink(file).catch(()=>{}); if((asset.downloadOnly||asset.preserveOriginal)&&!file&&['ENOENT','ELOOP','ENOTDIR'].includes(e.code))throw fail('document_changed');throw e; }
  finally { await handle?.close().catch(()=>{}); }
}
function serializeDocument(format, info, records) {
  const serialize = { json: () => JSON.stringify({...info,messages:records},null,2)+'\n', md: () => markdown(info,records),
    html: () => renderHtml(info,records,describeMediaReason), csv: () => toCsv(info,records) };
  return serialize[format]();
}
// Bounded exports use the same viewer and shard format as streamed exports.
async function writeTimeline(root,name,info,records,media,check) {
  const chunks=[];
  const date=new Intl.DateTimeFormat('sv-SE',{timeZone:info.timezone,year:'numeric',month:'2-digit',day:'2-digit'});
  const write=(file,text)=>fs.writeFile(path.join(root,file),text,{mode:0o600});
  const js=value=>JSON.stringify(value).replace(/[<>&\u2028\u2029]/g,c=>`\\u${c.charCodeAt(0).toString(16).padStart(4,'0')}`);
  let batch=[],size=0,day='',first=null,last=null,kinds=new Set();
  async function flush(){
    if(!batch.length)return;
    check();const index=chunks.length;
    await write(`data/chunk-${index+1}.js`,`window.__CHATSHUB_PAGE__={"index":${index},"rows":[${batch.join(',')}]};\n`);
    chunks.push({day,count:batch.length,first,last,kinds:[...kinds]});batch=[];size=0;first=last=null;kinds.clear();
  }
  for(const row of records){
    check();
    const {avatarUrl,...record}=row;
    if(record.asset?.status==='unavailable')record.asset={...record.asset,message:describeMediaReason(record.asset.reason)};
    const text=js(record), bytes=Buffer.byteLength(text), label=row.timestamp?date.format(row.timestamp*1000):'';
    if(batch.length&&(day!==label||batch.length>=400||size+bytes>1024*1024))await flush();
    day=label;batch.push(text);size+=bytes;kinds.add(row.type==='sticker'?'sticker':row.category);
    if(row.timestamp){first??=row.timestamp;last=row.timestamp;}
  }
  await flush();
  await Promise.all([write(name,viewer.html),write('data/archive.css',viewer.css),write('data/archive-viewer.js',viewer.script),
    write('data/archive-index.js',`window.__CHATSHUB_ARCHIVE__=${js({...info,version:4,media,chunks})};\n`)]);
}

async function stageConversationExport(plan, root, { resolveAsset, check, signal, progress = () => {} }) {
  let included = 0, missing = 0, bytes = 0;
  const info = { schemaVersion: 1, title: plan.title, source: plan.provider, scope: plan.scope || 'loaded_messages', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    exportedAt: new Date().toISOString(), filters: { from: plan.from || null, until: plan.until || null, types: plan.types }, count: plan.rows.length, coverage: plan.coverage };
  const records = plan.rows.map((row,i) => ({ ...row,id:`m${String(i+1).padStart(5,'0')}` }));
  const htmlPackage = plan.format === 'html';
  await Promise.all((htmlPackage ? ['avatars','data','files','media','voices'] : ['files','media','voices'])
    .map((folder) => fs.mkdir(path.join(root,folder),{recursive:true,mode:0o700})));
  const avatarItems = [];
  if (htmlPackage) {
    const avatarPaths = new Map();
    for (const row of records) {
      const source = imageFromData(row.avatarUrl);
      if (!source) continue;
      const key = createHash('sha256').update(source.bytes).digest('hex').slice(0, 12);
      let asset = avatarPaths.get(key);
      if (!asset) {
        try { asset = await writeAsset(root, `a${key}`, source, 2 * 1024 * 1024, signal, 'avatars'); }
        catch(error){check();if(!['media_format','media_too_large'].includes(error.code))throw error;continue;}
        avatarPaths.set(key, asset);
        avatarItems.push({ sourceMessageId: row.sourceMessageId, ...asset });
      }
      row.avatarPath = asset.path;
      delete row.avatarUrl;
    }
  }
  const eligible = plan.includeMedia ? records.filter((row)=>['image','video','audio','document'].includes(row.category) || row.type === 'sticker') : [];
  const names = [];
  const mediaStartedAt = Date.now();
  for (const [i,row] of eligible.entries()) {
    check();
    try {
      if (i >= 250 || bytes >= LIMIT || Date.now() - mediaStartedAt >= 120000) throw fail('media_budget');
      const folder = row.category === 'document' ? 'files' : row.category === 'audio' ? 'voices' : 'media';
      row.asset = await writeAsset(root,row.id,await resolveAsset?.(row),LIMIT-bytes,signal,folder);
      included++; bytes += row.asset.bytes; names.push({ messageId:row.id,...row.asset });
    } catch (e) {
      check(); missing++;
      const reason = mediaReasons.has(e.code || e.message) ? e.code || e.message : 'media_unavailable';
      row.asset = { status:'unavailable', reason }; names.push({messageId:row.id,...row.asset});
    }
    progress({ stage:'media', phase:'media', processed:i+1, done:i+1, total:eligible.length,
      percent:20 + Math.round(((i+1) / Math.max(eligible.length, 1)) * 70) });
  }
  const name = `conversation.${plan.format}`;
  progress({ stage:'document', phase:'writing', processed:0, done:0, total:records.length, percent:92, detail:'正在生成档案文件' });
  const dataFile = htmlPackage ? 'data/archive-index.js' : null;
  if (htmlPackage) {
    await writeTimeline(root,name,info,records,{requested:plan.includeMedia,included,missing},check);
  } else {
    await fs.writeFile(path.join(root,name),serializeDocument(plan.format,info,records),{mode:0o600});
  }
  await fs.writeFile(path.join(root,'manifest.json'),JSON.stringify({ ...info, documents:[name], data:dataFile, ...(htmlPackage?{layout:'timeline-v4'}:{}), avatars:htmlPackage ? { included:avatarItems.length, items:avatarItems } : undefined, media:{ requested:plan.includeMedia,included,missing,bytes,items:names } },null,2)+'\n',{mode:0o600});
  progress({ stage:'document', phase:'writing', processed:records.length, done:records.length, total:records.length, percent:92, detail:'档案文件已生成' });
  return { info, count: records.length, included, missing };
}

async function saveConversationExport(plan, destination, { resolveAsset, isCurrent = () => true, signal, progress = () => {} }={}) {
  const check = () => { if (signal?.aborted) throw fail('export_canceled'); if (!isCurrent()) throw fail('source_changed'); };
  check();
  const staging = await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-archive-'));
  const root = path.join(staging,'archive');
  const tmp = path.join(path.dirname(destination),`.chatshub-export-${randomUUID()}.tmp`);
  let included = 0, missing = 0, count = 0, info;
  try {
    if (plan.zip) {
      ({ info, count, included, missing } = await stageConversationExport(plan, root, { resolveAsset, check, signal, progress }));
      progress({ stage:'compress', phase:'compressing', processed:count, total:count, percent:96, detail:'正在压缩 ZIP' }); check();
      const archive = path.join(staging,'out.zip');
      await createZipArchive(root, archive, { timeout: 120000, signal });
      check();
      await fs.chmod(archive,0o600);
      await fs.copyFile(archive,tmp,constants.COPYFILE_EXCL);
    } else {
      info = { schemaVersion: 1, title: plan.title, source: plan.provider, scope: plan.scope || 'loaded_messages', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        exportedAt: new Date().toISOString(), filters: { from: plan.from || null, until: plan.until || null, types: plan.types }, count: plan.rows.length, coverage: plan.coverage };
      const records = plan.rows.map((row,i) => ({ ...row,id:`m${String(i+1).padStart(5,'0')}` }));
      count = records.length;
      progress({ stage:'document', phase:'writing', processed:0, done:0, total:records.length, percent:90, detail:'正在生成档案文件' });
      const data = serializeDocument(plan.format,info,records);
      await fs.writeFile(tmp,data,{flag:'wx',mode:0o600});
      progress({ stage:'document', phase:'writing', processed:records.length, done:records.length, total:records.length, percent:90, detail:'档案文件已生成' });
    }
    check();
    await fs.rename(tmp,destination);
    return { ok:true,count,included,missing,mediaRequested:plan.includeMedia,outputPath:destination,coverage:info.coverage,requested:info.filters };
  } finally { await fs.unlink(tmp).catch(()=>{}); await fs.rm(staging,{recursive:true,force:true}).catch(()=>{}); }
}
async function saveBatchConversationExport(jobs, destination, { resolveAsset, isCurrent = () => true, signal, progress = () => {} } = {}) {
  if (!Array.isArray(jobs) || !jobs.length || jobs.length > 500) throw fail('invalid_batch');
  const check = () => { if (signal?.aborted) throw fail('export_canceled'); if (!isCurrent()) throw fail('source_changed'); };
  check();
  const staging = await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-batch-'));
  const root = path.join(staging,'archive'), tmp = path.join(path.dirname(destination),`.chatshub-batch-${randomUUID()}.tmp`);
  const manifest = { schemaVersion:1, kind:'batch_export', exportedAt:new Date().toISOString(), count:jobs.length, documents:[] };
  let completed=0, included=0, missing=0;
  try {
    await fs.mkdir(root,{recursive:true,mode:0o700});
    for (let index=0; index<jobs.length; index++) {
      check(); const job=jobs[index];
      const safe = archiveFileStem(job.title || `会话-${index+1}`).slice(0,80) || `会话-${index+1}`;
      const folder = path.join(root,`${String(index+1).padStart(3,'0')}-${safe}`);
      await fs.mkdir(folder,{recursive:true,mode:0o700});
      const plan = planExport({...job,zip:true,name:'conversation'},job.provider || 'ChatsHub');
      const result = await stageConversationExport(plan,folder,{signal,check,resolveAsset: (row)=>resolveAsset?.(job,row),progress:(event)=>progress({stage:event.stage,conversation:index+1,totalConversations:jobs.length,done:event.done,total:event.total})});
      included += result.included; missing += result.missing;
      manifest.documents.push({folder:path.basename(folder),title:job.title,count:plan.rows.length,format:plan.format,media:{included:result.included,missing:result.missing}});
      completed++; progress({stage:'conversation',done:completed,total:jobs.length,conversation:index+1,conversationTitle:job.title});
    }
    await fs.writeFile(path.join(root,'manifest.json'),JSON.stringify({...manifest,media:{included,missing}},null,2)+'\n',{mode:0o600});
    const formats = [...new Set(manifest.documents.map((d) => `conversation.${d.format}`))];
    await fs.writeFile(path.join(root,'README.txt'),`ChatsHub 批量导出\n会话数：${jobs.length}\n请按各会话目录内的 ${formats.join(' / ')}（详见 manifest.json）阅读。\n`,{mode:0o600});
    progress({stage:'compress'}); check();
    const archive=path.join(staging,'out.zip');
    await createZipArchive(root, archive, { timeout: 120000, signal });
    await fs.chmod(archive,0o600); await fs.copyFile(archive,tmp,constants.COPYFILE_EXCL); check(); await fs.rename(tmp,destination);
    return {ok:true,count:jobs.length,completed,included,missing};
  } finally { await fs.unlink(tmp).catch(()=>{}); await fs.rm(staging,{recursive:true,force:true}).catch(()=>{}); }
}

function renderConversationDocument(plan, extras = {}) {
  const records = plan.rows.map((row,i)=>({...row,id:`m${String(i+1).padStart(5,'0')}`}));
  const info = { schemaVersion:1, title:plan.title, source:plan.provider, timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,
    exportedAt:new Date().toISOString(), count:records.length, scope:'loaded_messages', ...extras };
  return serializeDocument(plan.format,info,records);
}
module.exports = { exportOptions, exportRecord, writeAsset, markdownHeader, markdownRow, csvHeader, csvRow, describeMediaReason, mediaReasons, LIMIT, planExport, saveConversationExport, saveBatchConversationExport, imageFromData, webMediaAsset, renderConversationDocument };
