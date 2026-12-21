'use strict';
const { decompress } = require('../../vendor/fzstd');
const { appHeader, parseRichMessage } = require('./wechat-rich');
const MAX = 1024 * 1024;
const fields = (row, names) => names.map((name) => row[name]).filter((v) => v !== undefined && v !== null && v !== '');
const primary = ['message_content','messageContent','content','msg_content','msgContent','WCDB_CT_message_content'];
const compressed = ['compress_content','compressContent','compressed_content','msg_compress_content','WCDB_CT_compress_content','WCDB_CT_compressContent'];

function binary(value) {
  if (Buffer.isBuffer(value)) return value.length <= MAX ? value : null;
  const v = Array.isArray(value) ? value : value && Array.isArray(value.data) ? value.data : null;
  if (v) return v.length <= MAX && v.every((n) => Number.isInteger(n) && n >= 0 && n < 256) ? Buffer.from(v) : null;
  if (typeof value !== 'string' || value.length > MAX * 2) return null;
  if (value.length >= 8 && value.length % 2 === 0 && /^[0-9a-f]+$/i.test(value)) return Buffer.from(value,'hex');
  return value.length >= 8 && /^[a-z0-9+/]+={0,2}$/i.test(value) ? Buffer.from(value,'base64') : null;
}

// Validate one complete frame before decoding; bound both declared size and decoder window.
function frameAllowed(data) {
  if (data.length < 8 || data.length > MAX || data.readUInt32LE(0) !== 0xfd2fb528) return false;
  const flags = data[4], single = !!(flags & 32), sizeFlag = flags >> 6, dictFlag = flags & 3;
  if ((flags & 8) || dictFlag) return false;
  let at = 5;
  let windowSize;
  if (!single) { const desc = data[at++]; const base = 2 ** (10 + (desc >> 3)); windowSize = base + (base / 8) * (desc & 7); }
  const width = sizeFlag ? 2 ** sizeFlag : single ? 1 : 0;
  if (!width || at + width > data.length) return false;
  const declared = width === 8 ? Number(data.readBigUInt64LE(at)) : data.readUIntLE(at,width) + (sizeFlag === 1 ? 256 : 0);
  if (declared < 1 || declared > MAX || (windowSize || declared) > MAX) return false;
  at += width;
  for (;;) {
    if (at + 3 > data.length) return false;
    const block = data.readUIntLE(at,3), kind = (block >> 1) & 3;
    if (kind === 3 || (block >> 3) > 131072) return false;
    at += 3 + (kind === 1 ? 1 : block >> 3);
    if (block & 1) return at + ((flags & 4) ? 4 : 0) === data.length ? declared : 0;
  }
}
function decoded(value, allowPlain) {
  const bytes = binary(value);
  if (bytes?.length >= 4 && bytes.readUInt32LE(0) === 0xfd2fb528) {
    const size = frameAllowed(bytes);
    if (!size) return '';
    try { return Buffer.from(decompress(bytes, new Uint8Array(size))).toString('utf8').replace(/\0+$/, '').trim(); } catch { return ''; }
  }
  if (typeof value === 'string' && allowPlain) return value.slice(0, MAX);
  if (bytes && typeof value !== 'string') {
    const text = bytes.toString('utf8');
    if (!/[\ufffd\x00-\x08]/.test(text)) return text;
  }
  return '';
}
function messageContent(row) {
  return fields(row, compressed).map((v) => decoded(v,false)).find(Boolean)
    || fields(row, primary).map((v) => decoded(v,true)).find(Boolean) || '';
}
function messageType(row) {
  const raw = fields(row,['local_type','localType','message_type','messageType','type','WCDB_CT_local_type'])[0];
  try { return Number(BigInt(raw) & 0xffffffffn); } catch { return 0; }
}
function xmlText(input) {
  return input.replace(/^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/, '$1').replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (all, token) => {
    if (token[0] !== '#') return ({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"})[token.toLowerCase()];
    const n = token[1].toLowerCase() === 'x' ? parseInt(token.slice(2),16) : Number(token.slice(1));
    return n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : all;
  }).trim();
}
function parseSticker(content, row) {
  const directMd5 = fields(row, ['emoji_md5','emojiMd5','md5'])[0] || '';
  const directUrl = fields(row, ['emoji_cdn_url','emojiCdnUrl','cdnurl','emoji_url','emojiUrl'])[0] || '';
  // TraceMemo reads the typed columns and supplemental payload as well as XML.
  const supplemental = fields(row, ['packed_info_data','packed_info','packedInfoData','packedInfo','PackedInfoData','PackedInfo','WCDB_CT_packed_info_data','WCDB_CT_packed_info','reserved0','Reserved0','WCDB_CT_reserved0']);
  content = [content, ...supplemental.map((value) => {
    const plain = decoded(value, true);
    if (/<|https?:/i.test(plain)) return plain;
    return binary(value)?.toString('utf8').slice(0, MAX) || plain;
  })].join('\n');
  if (/&lt;(?:emoji|sticker|emoticon)\b/i.test(content) && !/<(?:emoji|sticker|emoticon)\b/i.test(content)) content = xmlText(content);
  const decode = (value) => xmlText(value || '').replace(/&amp;/gi, '&');
  const tag = /<(?:emoji|sticker|emoticon)\b[^>]*>/i.exec(content)?.[0] || '';
  const attr = (name) => new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)`, 'i').exec(tag)?.[1] || '';
  const value = (name) => new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`, 'i').exec(content)?.[1] || '';
  const md5 = [attr('md5'), value('md5'), String(directMd5), /(?:emoji|sticker|md5)[^a-f\d]{0,32}([a-f\d]{32})/i.exec(content)?.[1]].map(decode).find((item) => /^[a-f\d]{32}$/i.test(item)) || '';
  const urls = [value('url'), attr('cdnurl'), attr('url'), String(directUrl), value('cdnurl'), attr('thumburl'), value('thumburl')].map(decode).filter((item) => /^https?:\/\//i.test(item));
  const url = urls[0] || '';
  return md5 || url ? { md5: md5.toLowerCase(), url, ...(urls.length > 1 ? { fallbackUrls: [...new Set(urls.slice(1))] } : {}) } : null;
}
const tag = (s, key) => new RegExp(`<${key}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${key}>`, 'i').exec(s)?.[1] || '';
const recallId = value => /^[1-9]\d{0,24}$/.test(value) ? value : null;
function recallNotice(type,content) {
  if(![10000,10002].includes(type))return null;
  const xml=content.startsWith('&lt;')?xmlText(content):content;
  const recall=tag(xml,'revokemsg');
  if(recall||/<revokemsg\b/i.test(xml)){
    const replacement=xmlText(tag(recall,'replacemsg')||tag(recall,'content')).replace(/<[^>]+>/g,'').trim();
    const actor=/^["“](.+?)["”]\s*(?:撤回|recalled\b)/i.exec(replacement)?.[1];
    return {body:replacement.slice(0,500)||'撤回了一条消息',actor,server:recallId(xmlText(tag(recall,'newmsgid'))),local:recallId(xmlText(tag(recall,'msgid')))};
  }
  const text=content.trim();
  if(!text.startsWith('<')&&/^(?:(?:你|我|.+?)\s*撤回了一条消息|(?:You|.+?) recalled a message)[。.!！]?$/iu.test(text))return {body:text.slice(0,500)};
  return null;
}
const validId = (value) => /^[\w@.-]{1,128}$/u.test(value);
const systemText = (xml,key) => xmlText(tag(xml,key));
function systemNotice(content) {
  const text=content.trim();
  const xml=/^&lt;(?:sysmsg\b|\?xml)/i.test(text)?xmlText(text):text;
  if(!xml.startsWith('<'))return {body:text.slice(0,4000)};
  const template=tag(xml,'content_template');
  const visible=xml.replace(/<link_list\b[^>]*>[\s\S]*?(?:<\/link_list>|$)/gi,'');
  const plain=['plain','text','replacemsg','content','title'].map(key=>systemText(visible,key))
    .find(value=>value&&!/^</.test(value));
  const note=systemText(visible,'note');
  const pattern=systemText(template,'template');
  if(pattern&&pattern.length<=4000){
    const links=new Map();
    for(const [,attrs,value] of tag(template,'link_list').matchAll(/<link\b([^>]*)>([\s\S]*?)<\/link>/gi)){
      const name=/(?:^|\s)name\s*=\s*["']([\w-]+)["']/i.exec(attrs)?.[1];
      if(!name)continue;
      const hidden=/(?:^|\s)hidden\s*=\s*["']1["']/i.test(attrs);
      const members=[...tag(value,'memberlist').matchAll(/<member\b[^>]*>([\s\S]*?)<\/member>/gi)]
        .map(([,member])=>systemText(member,'nickname')||systemText(member,'displayname')).filter(Boolean);
      const separator=tag(value,'separator');
      const joiner=separator?xmlText(separator)||(/\s/.test(separator)?' ':'、'):/[\u3400-\u9fff]/u.test(pattern)?'、':', ';
      links.set(name,{text:hidden?'':members.join(joiner)||systemText(value,'title')||systemText(value,'text')||systemText(value,'nickname'),name:!hidden&&(members.length>0||/(?:^|\s)type\s*=\s*["']link_profile["']/i.test(attrs)),hidden});
    }
    const parts=[];
    let end=0, complete=true, length=0;
    for(const match of pattern.matchAll(/\$([\w-]+)\$/g)){
      const link=links.get(match[1]);
      if(!link||!link.hidden&&!link.text){complete=false;break;}
      length+=match.index-end+link.text.length;
      if(length>4000){complete=false;break;}
      parts.push({text:pattern.slice(end,match.index)});
      if(link.text)parts.push({text:link.text,...(link.name&&{name:true})});
      end=match.index+match[0].length;
    }
    if(complete){
      parts.push({text:pattern.slice(end)});
      parts[0].text=parts[0].text.trimStart();
      parts.at(-1).text=parts.at(-1).text.trimEnd();
      const body=parts.map(part=>part.text).join('').trim();
      if(body&&body.length<=4000){
        if(note&&!body.includes(note)&&body.length<3999)parts.push({text:`\n${note.slice(0,3999-body.length)}`});
        return {body:parts.map(part=>part.text).join('').trim(),parts:parts.filter(part=>part.text)};
      }
    }
  }
  return {body:[plain,note&&(!plain||!plain.includes(note))?note:null].filter(Boolean).join('\n').slice(0,4000)};
}
const types = { 3:'图片',34:'语音',42:'名片',43:'视频',47:'表情',48:'位置',49:'分享消息',50:'通话',10000:'系统消息' };
function parseWechatMessage(row, isGroup, account = '') {
  let type = messageType(row);
  const raw = messageContent(row);
  const group = isGroup && /^([\w@.-]{1,128}):\r?\n/u.exec(raw);
  const content = group ? raw.slice(group[0].length) : raw;
  const sender = fields(row,['sender_username','senderUsername','sender','fromUsername','from_username','WCDB_CT_sender_username']).find((v) => typeof v === 'string' && validId(v)) || group?.[1] || '';
  const explicit = fields(row,['computed_is_send','computedIsSend','is_send','isSend','fromMe','is_sender','WCDB_CT_is_send'])[0];
  const fromMe = explicit === undefined ? !!account && sender === account : [true, 1, '1', 'true'].includes(explicit);
  const recall=recallNotice(type,content);
  if(recall)return {type,content,sender,fromMe,body:recall.body,recall,mentions:[],quote:null,label:'撤回通知'};
  if(type===10000||type===10002){
    const notice=systemNotice(content);
    return {type,content,sender,fromMe,body:notice.body,notice,mentions:[],quote:null,label:'系统消息'};
  }
  // Preserve the historical identity digest when raw text is reclassified
  // as a rich card or when a newly parsed title differs from the old snippet.
  const oldRefer = type===49?tag(content,'refermsg'):'';
  const oldApp = type===49&&!oldRefer?tag(content.slice(0,65536),'appmsg'):'';
  const legacyType = type===49&&!oldRefer&&(tag(oldApp,'type').trim()==='47'||/<(?:emoji|sticker|emoticon)\b/i.test(oldApp))?47:type;
  const legacyBody = legacyType===1?content:legacyType===49?xmlText(tag(content.split(/<refermsg\b/i,1)[0],'title')).slice(0,2000):'';
  const markup=content.slice(0,256*1024).trimStart();
  const xml=/^&lt;(?:\?xml|msg\b|appmsg\b|mmreader\b|refermsg\b|card\b|location\b|voipmsg\b)/i.test(markup)?xmlText(markup):markup;
  const rooted=xml.replace(/^<\?xml\b[^>]*>\s*/i,'');
  const embeddedApp=/^<(?:msg|appmsg|mmreader|refermsg)\b/i.test(rooted)&&/<(?:appmsg|mmreader|refermsg|template_detail)\b/i.test(rooted);
  const inferType=type===1||!Object.hasOwn(types,type);
  if(inferType){
    if(embeddedApp)type=49;
    else if(/^<(?:msg|location)\b/i.test(rooted)&&/<location\b/i.test(rooted))type=48;
    else if(/^<(?:msg|card)\b/i.test(rooted)&&
      /(?:<card\b|<msg\b[^>]+\s(?:nickname|username)\s*=|<cardUsername\b)/i.test(rooted))type=42;
  }
  const app = type===49?tag(xml,'appmsg'):'';
  const subtype=tag(appHeader(app),'type').trim();
  const refer = type===49&&!['6','19','33','36','47','74','2000','2001'].includes(subtype)?tag(xml,'refermsg'):'';
  const referType = refer && Number(tag(refer,'type'));
  const referRawContent = refer ? xmlText(tag(refer,'content')) : '';
  const referXml = referRawContent && /^&lt;(?:\?xml|msg\b|appmsg\b|mmreader\b)/i.test(referRawContent.trim())
    ? xmlText(referRawContent) : referRawContent;
  const referSvrid = refer ? recallId(xmlText(tag(refer,'svrid'))) : null;
  const referApp = refer && referType === 49 ? (tag(referXml,'appmsg') || referXml) : '';
  const referSubtype = referApp ? tag(appHeader(referApp),'type').trim() : '';
  const referTitle = referApp ? xmlText(tag(appHeader(referApp),'title') || tag(referApp,'title')).slice(0,240) : '';
  const referDocSizeRaw = referApp && ['6','74'].includes(referSubtype) ? Number(tag(referApp,'totallen')) : 0;
  const referDocSize = Number.isSafeInteger(referDocSizeRaw) && referDocSizeRaw > 0 ? referDocSizeRaw : null;
  const referKind = !refer ? null
    : referType === 1 ? 'text'
    : referType === 3 ? 'image'
    : referType === 34 ? 'audio'
    : referType === 42 ? 'contact'
    : referType === 43 ? 'video'
    : referType === 47 ? 'sticker'
    : referType === 48 ? 'location'
    : referType === 49 ? (['6','74'].includes(referSubtype) ? 'document' : referSubtype === '57' ? 'quote' : ['3','5','33','36','51','76'].includes(referSubtype) ? 'link' : referSubtype === '19' ? 'quote' : 'other')
    : 'other';
  const referDisplayText = !refer ? ''
    : referType === 49 && referTitle ? referTitle
    : types[referType] ? `[${types[referType]}]`
    : referRawContent.trim().startsWith('<') ? '[引用消息]'
    : referRawContent;
  const quote = refer ? {
    sender: xmlText(tag(refer,'displayname')).slice(0,160), senderId: [tag(refer,'chatusr'),tag(refer,'fromusr')].map(xmlText).find(validId) || '',
    text: referDisplayText.slice(0,600),
  } : null;
  const quoteMeta = refer ? {
    type: referKind || 'other',
    referType: Number.isFinite(referType) ? referType : null,
    ...(referSvrid && { serverId: referSvrid }),
    ...(referTitle && { title: referTitle }),
    ...(referDocSize && { size: referDocSize }),
    hasMedia: ['image','video','sticker'].includes(referKind),
  } : null;
  const source = fields(row,['msg_source','msgSource','message_source','messageSource','WCDB_CT_msg_source','WCDB_CT_message_source'])[0];
  const mentions = [...new Set(xmlText(tag(decoded(source,true) || content,'atuserlist')).split(/[,;\s]+/u).filter(validId))].slice(0,64);
  if (type === 49 && !refer && (subtype === '47' || !['6','19','33','36','74'].includes(subtype)&&/<(?:emoji|sticker|emoticon)\b/i.test(app))) type = 47;
  const attach = app && tag(app,'appattach');
  const document = app && (subtype==='6'||subtype==='74') ? {
    title: xmlText(tag(app,'title')).slice(0,255),
    size: /^\d{1,13}$/.test(tag(attach || '', 'totallen').trim()) ? Number(tag(attach,'totallen')) : 0,
    digest: [tag(attach || '','filemd5'),tag(app,'md5')].map((value) => value.trim().toLowerCase()).find((value) => /^[a-f\d]{32}$/.test(value)) || '',
  } : null;
  const rich=!refer&&!document?parseRichMessage(type,xml,{app,subtype,tag,decode:xmlText}):null;
  if(inferType&&type!==47&&!quote&&!document&&!rich)type=legacyType;
  const label = rich?.label || (type === 49 ? (refer ? '引用消息' : document ? '文件' : '分享消息') : types[type] || '');
  const body = type===1?content:rich?.title||(type===49?xmlText(tag(xml.split(/<refermsg\b/i,1)[0],'title')).slice(0,2000):'');
  return { type, content, sender, fromMe, quote, quoteMeta, mentions, label, body, document, rich, legacyType, legacyBody,
    sticker:type===47?parseSticker(xml,row):null };
}
module.exports = { parseWechatMessage, messageContent, messageType, binary };
