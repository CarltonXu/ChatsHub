'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { randomUUID, createHmac, randomBytes } = require('node:crypto');
const { isIP } = require('node:net');
const { catalog } = require('./api-catalog');
const { apiConnectionInfo } = require('./reader-skill');

const DAY = 86400000;
const MAX_ROWS = 12000;
const MAX_BYTES = 8 * 1024 * 1024;
const PAYLOAD_LIMIT = 128 * 1024;
const AUDIT_STATE = Symbol('apiAudit');
const routes = catalog.map(({ id, method, path, title, group, optionalSource })=>({id,method,path,title,group,optionalSource}));
const routeRules = routes.map(r => ({ ...r,
  pattern: new RegExp(`^${r.path.split('/').map(segment => segment.startsWith(':') ? '([^/]+)' : segment.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('/')}/?$`, 'i'),
  keys: [...r.path.matchAll(/:([a-zA-Z]+)/g)].map(x => x[1]),
}));
const events = new Set(['share-enabled','share-disabled','token-rotated','listener-changed']);
const types = new Set(['text','image','video','audio','document','other']);
const formats = new Set(['json','markdown','html','csv']);
const errors = new Set(('unauthorized loopback_required invalid_time_range invalid_query invalid_conversation_id source_not_found source_not_ready capability_unavailable source_changed conversation_not_found source_read_failed json_body_required request_too_large invalid_json invalid_target unknown_parameter invalid_page invalid_filter query_busy pagination_unavailable response_too_large invalid_context message_not_in_page invalid_export_format not_a_group empty_export not_found whatsapp_not_ready login_in_browser qr_not_applicable already_authenticated skill_not_found invalid_voice_references invalid_cursor voice_busy voice_model_not_ready voice_transcribe_permission reference_expired image_missing image_format image_key_required image_too_large group_snapshot_unavailable search_timeout invalid_report_options conversation_ambiguous conversation_lookup_incomplete source_read_timeout voice_decoder_unavailable voice_too_large').split(' '));
for (const code of ['invalid_todo_id', 'todo_not_found', 'assistant_unavailable']) errors.add(code);
const uaFamilies = [ [/\bcurl\//i,'curl','cli'], [/\bWget\//i,'wget','cli'], [/\bHTTPie\//i,'httpie','cli'],[/\bPostmanRuntime\//i,'postman','app'],[/\bInsomnia\//i,'insomnia','app'],[/\b(?:Mozilla|Chrome|Safari|Firefox)\//i,'browser','app'],[/\b(?:node|undici|python-requests|python-httpx|axios)\b/i,'http-library','app'] ];
const clientHints = new Set(['codex','claude-code','openclaw','gemini','muse','deepseek','grok','cli','script','other']);
function matchesClient(row, filter) {
  if (!filter) return true;
  const kind=row.client?.kind || 'unknown';
  if (filter==='internal') return kind==='app' && row.client.confidence==='verified';
  if (filter==='external-app') return kind==='app' && row.client.confidence!=='verified';
  return kind===filter;
}
const knownMime = new Set(['application/json','text/plain','text/html','text/markdown','text/csv','application/octet-stream','image/jpeg','image/png','image/gif','image/webp','image/avif']);
const mimeType = (value) => {
  const type=typeof value==='string'&&value.length<=256?value.split(';',1)[0].trim().toLowerCase():null;
  return knownMime.has(type)?type:undefined;
};
const safeUInt = (value, max = 1e12) => {
  const n = typeof value === 'string' && /^\d{1,13}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && n >= 0 && n <= max ? n : undefined;
};
function peerAddress(addr) {
  const v = typeof addr === 'string' ? addr.replace(/^::ffff:(?=\d)/i,'') : '';
  return isIP(v) ? v : undefined;
}
function clientIdentity(req, audit, ip) {
  const key = req.headers['x-chatshub-audit-ticket'];
  const trusted=(ip === '127.0.0.1' || ip === '::1') && audit.consumeTicket(key);
  if (trusted) return { kind:trusted, confidence:'verified' };
  const hint = req.headers['x-chatshub-client'];
  const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0,256) : '';
  const known = uaFamilies.find(([re]) => re.test(ua));
  if (clientHints.has(hint)) return { kind:hint === 'cli' ? 'cli' : hint === 'script' ? 'app' : hint === 'other' ? (known?.[2] || 'unknown') : 'agent', label:hint, confidence:'declared', ...(known && { family:known[1] }) };
  return known ? { kind:known[2], family:known[1], confidence:'inferred' } : { kind:'unknown', confidence:'unknown' };
}
function requestSummary(req) {
  const body = req.method === 'POST' ? req.body : req.query;
  if (!body || typeof body !== 'object') return {};
  const out = {};
  for (const key of ['limit','offset','maxPages','before','after','chats','days']) {
    const n = safeUInt(body[key], 1000000);
    if (n !== undefined) out[key] = n;
  }
  if (body.limit === 'all') out.limit = 'all';
  for (const key of ['from','until']) {
    const n = safeUInt(req.method === 'POST' ? body.timeRange?.[key] : body[key],253402300799);
    if (n !== undefined) out[key] = n;
  }
  if(['auto','deep'].includes(body.mode))out.mode=body.mode;
  if (typeof body.q === 'string' && body.q.trim()) out.hasKeyword = true;
  if (formats.has(body.format)) out.format = body.format;
  if (['all','incoming','outgoing'].includes(body.direction)) out.direction = body.direction;
  if (['open','in_progress','done','all'].includes(body.status)) out.status = body.status;
  if (['wechat','whatsapp','all'].includes(body.provider)) out.provider = body.provider;
  if (Array.isArray(body.messageTypes)) out.messageTypes = [...new Set(body.messageTypes.slice(0,6).filter(t => types.has(t)))];
  return out;
}
function auditAuthorized(res) { if (res[AUDIT_STATE]) res[AUDIT_STATE].authorized = true; }
function auditResult(res, data) {
  const state = res[AUDIT_STATE];
  if (!state || !data || typeof data !== 'object') return data;
  const coverage = data.coverage || {};
  if (data.ok === false) state.businessFailed = true;
  const counts = ['messages','hits','conversations','chats','contacts','sources','items','members'].find(k => Array.isArray(data[k]));
  const result = {
    returned: safeUInt(coverage.returned ?? (counts ? data[counts].length : data.count)),
    scanned: safeUInt(coverage.scanned), pages: safeUInt(coverage.pages),
    ...(['index','source'].includes(coverage.engine)?{engine:coverage.engine}:{}),
    ...(Object.hasOwn(data,'nextOffset') ? { hasMore:data.nextOffset != null } : Object.hasOwn(data,'nextCursor') ? { hasMore:data.nextCursor != null } : typeof coverage.more === 'boolean' ? { hasMore:coverage.more } : {}),
    ...(errors.has(data.error) && { errorCode:data.error }),
    ...(formats.has(data.format) && { format:data.format }),
    ...(Number.isSafeInteger(data.bytes) && data.bytes >= 0 && { bytes:data.bytes }),
  };
  state.result = Object.fromEntries(Object.entries(result).filter(([,v])=>v!==undefined));
  return data;
}
function capturePayload(value, format, secret) {
  const redact=text=>{
    if(typeof secret==='string'&&secret.length>=8)text=text.replaceAll(secret,'[已隐藏]');
    return text.replace(/\bBearer[ \t]+[A-Za-z0-9._~+\/=-]+/gi,'Bearer [已隐藏]');
  };
  try {
    const raw=format==='json'?JSON.stringify(value,(key,item)=>{
      if(/(?:authorization|cookie|token|apikey|password|passwd|secret|credential|privatekey)/i.test(key.replace(/[^a-z]/gi,'')))return '[已隐藏]';
      return typeof item==='string'?redact(item):item;
    }):redact(value);
    if(typeof raw!=='string')return undefined;
    if(Buffer.byteLength(raw)>PAYLOAD_LIMIT)return {omitted:'too-large'};
    return {format,text:format==='json'&&typeof secret==='string'&&secret.length>=8?raw.replaceAll(secret,'[已隐藏]'):raw};
  } catch { return {omitted:'unavailable'}; }
}
function captureText(value,type,secret) {
  if(typeof value!=='string'||!type||type==='application/octet-stream')return {omitted:'unavailable'};
  if(Buffer.byteLength(value)>PAYLOAD_LIMIT)return {omitted:'too-large'};
  if(type==='application/json'){
    try{return capturePayload(JSON.parse(value),'json',secret);}catch{return {omitted:'unavailable'};}
  }
  return capturePayload(value,'text',secret);
}
function unmatchedPath(pathname, template) {
  if (template) return template;
  if (pathname === '/') return '/';
  const version = /^\/api\/v[0-9]{1,3}(?=\/|$)/i.exec(pathname)?.[0].toLowerCase();
  const prefix = version || (/^\/api(?:\/|$)/i.test(pathname)?'/api':/^\/health(?:\/|$)/i.test(pathname)?'/health':'');
  return pathname.toLowerCase()===prefix ? prefix||'/' : `${prefix}/…`;
}
function createAuditMiddleware(audit, registry, {capture,secret,proxy=false}={}) {
  return (req,res,next) => {
    const pathname = req.path || '/';
    const apiVersion = /^\/api\/v2(?:\/|$)/i.test(pathname) ? 2 : null;
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const matchedPath = pathname.length <= 4096 ? routeRules.find(r=>r.pattern.test(pathname)) : undefined;
    const rule = matchedPath?.method===method ? matchedPath : undefined;
    const id = randomUUID(), startedAt = Date.now(), start = performance.now();
    const ip = peerAddress(req.socket.remoteAddress);
    const client = clientIdentity(req,audit,ip);
    const state = res[AUDIT_STATE] = { authorized:false, result:{} };
    const captures=!!rule&&apiVersion===2&&req.method!=='HEAD'&&capture?.()===true;
    let response;
    if (captures) {
      const json=res.json, send=res.send;
      res.json=function(value){
        if(state.authorized)response=capturePayload(value,'json',secret?.());
        return json.call(this,value);
      };
      res.send=function(value){
        if(state.authorized&&!response&&value!=null){
          const type=mimeType(this.getHeader('content-type'));
          response=captureText(value,type,secret?.());
        }
        return send.call(this,value);
      };
    }
    res.setHeader('X-ChatsHub-Request-Id',id);
    let done = false;
    const complete = (aborted) => {
      if (done) return;
      done = true;
      try {
        const pathParams = {};
        if (state.authorized && rule?.keys?.length) {
          const match = rule.pattern.exec(pathname);
          rule.keys.forEach((key,i)=>{ try { pathParams[key]=decodeURIComponent(match[i+1]); } catch {} });
        }
        const target = req.method === 'POST' ? req.body : pathParams;
        const sourceId=target?.sourceId||(rule?.optionalSource?req.query?.sourceId:undefined);
        const conversationId = target?.conversationId;
        const source = state.authorized && typeof sourceId==='string' && sourceId.length<=512 ? registry.describe?.(sourceId) : undefined;
        const status = aborted ? undefined : res.statusCode;
        const { result } = state;
        if (!result.errorCode && status >= 400) result.errorCode = status===401 ? 'unauthorized' : status===403 ? 'loopback_required' : status===404 ? 'not_found' : undefined;
        if (result.bytes === undefined) result.bytes = safeUInt(res.getHeader('content-length'), 2**32);
        audit.append({ id, at:startedAt, type:'request', route:rule?.id || 'unknown', method:['GET','POST','HEAD','OPTIONS','PUT','DELETE','PATCH'].includes(req.method)?req.method:'OTHER', apiVersion,
          status, outcome:aborted?'aborted':status>=400||state.businessFailed?'error':'ok', elapsedMs:Math.round(performance.now()-start), ip, client, source,
          ...(!rule&&{pathHint:unmatchedPath(pathname,matchedPath?.path),...(pathname.length<=4096&&{pathRef:audit.reference(pathname)})}),
          ...(proxy&&{proxy:true}),
          ...(state.authorized && rule && { params:requestSummary(req) }), result,
          requestMeta:{auth:rule?.id==='health'?'public':state.authorized?'verified':'unverified',
            contentType:mimeType(req.headers['content-type']),bytes:safeUInt(req.headers['content-length'],2**32)},
          responseMeta:{contentType:mimeType(res.getHeader('content-type'))},
          ...(source && typeof conversationId==='string' && conversationId.length>0 && conversationId.length<=512 ? { conversationRef:audit.reference(`${sourceId}:${conversationId}`) } : {}),
          ...(captures&&capture?.()===true&&state.authorized&&{
            payload:{query:Object.keys(req.query||{}).length?capturePayload(req.query,'json',secret?.()):undefined,
              request:req.method==='POST'&&req.body!==undefined?capturePayload(req.body,'json',secret?.()):undefined,response:aborted?undefined:response},
          }),
        });
      } catch { audit.noteLoss(); }
    };
    res.once('finish',()=>complete(false));
    res.once('close',()=>complete(!res.writableFinished));
    next();
  };
}
function auditEvent(audit, route, details={}) {
  if (!audit || !events.has(route)) return;
  const source = details.provider==='wechat' ? {provider:'wechat',mode:'local'} : details.provider==='whatsapp' ? {provider:'whatsapp',mode:details.mode==='desktop'?'desktop':'web'} : undefined;
  const listener = route==='listener-changed' && isIP(details.host || '') ? apiConnectionInfo(details.host, details.port).listenAddress : undefined;
  audit.append({id:randomUUID(),at:Date.now(),type:'event',route,source,listener,outcome:details.ok===false?'error':'ok',client:{kind:'app',confidence:'verified'}});
}

// Bounded, private local journal. Requests only enqueue a small sanitized record.
function createAuditStore(file, { now = Date.now, maxRows=MAX_ROWS, maxBytes=MAX_BYTES, flushMs=800 } = {}) {
  const key = randomBytes(32), tickets = new Map();
  let rows = [], pending = [], timer, active = null, fileBytes=0, rewrite=false, missed=0, writable=true, closed=false;
  const order = (a,b) => b.at-a.at || b.id.localeCompare(a.id);
  const prune = () => {
    const kept = rows.filter(row=>row.at>=now()-30*DAY).sort(order).slice(0,maxRows);
    if (kept.length!==rows.length) rewrite=true;
    rows=kept;
  };
  const ready = (async()=>{
    let handle;
    try {
      handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      const stat=await handle.stat();
      if (!stat.isFile() || stat.nlink!==1 || stat.size>maxBytes) { missed++; rewrite=true; return; }
      if (stat.mode & 0o077) await handle.chmod(0o600);
      fileBytes=stat.size;
      const buffer=Buffer.alloc(stat.size);
      const {bytesRead}=await handle.read(buffer,0,buffer.length,0);
      const raw=buffer.toString('utf8',0,bytesRead);
      for (const line of raw.split('\n')) if (line.trim()) {
        try {
          const row=JSON.parse(line);
          if (!row || typeof row.id!=='string' || !Number.isSafeInteger(row.at)) throw new Error();
          rows.push(row);
        } catch { missed++; rewrite=true; }
      }
      prune();
    } catch (e) { if (e.code!=='ENOENT') { missed++; writable=false; rewrite=true; } }
    finally { await handle?.close().catch(()=>{}); }
  })();
  function schedule(ms=flushMs) { if (!timer && !closed) { timer=setTimeout(()=>{timer=null; void flush();},ms); timer.unref?.(); } }
  async function flush() {
    if (active) { await active; if (pending.length) return flush(); return; }
    active=(async()=>{
      await ready;
      const batch=pending; pending=[];
      const cutoff = now() - 30 * DAY;
      if (rows.length && (rows.length > maxRows || rows.at(-1).at < cutoff || rewrite)) prune();
      if (!batch.length && !rewrite) return;
      let temp;
      try {
        const text=batch.map(row=>JSON.stringify(row)+'\n').join('');
        if (rewrite || fileBytes+Buffer.byteLength(text)>maxBytes) {
          rows.push(...batch); prune();
          const lines=[]; let bytes=0;
          for (const row of rows) {
            const line=JSON.stringify(row)+'\n', size=Buffer.byteLength(line);
            if (bytes+size>maxBytes) break;
            bytes+=size; lines.push(line);
          }
          rows=rows.slice(0,lines.length);
          temp=path.join(path.dirname(file),`.api-audit-${randomUUID()}.tmp`);
          await fs.writeFile(temp,lines.reverse().join(''),{mode:0o600,flag:'wx'});
          await fs.rename(temp,file); fileBytes=bytes; rewrite=false;
        } else {
          const h=await fs.open(file,constants.O_WRONLY|constants.O_CREAT|constants.O_APPEND|constants.O_NOFOLLOW|constants.O_NONBLOCK,0o600);
          try {
            const stat=await h.stat();
            if (!stat.isFile() || stat.nlink!==1 || stat.size!==fileBytes) throw new Error('audit_file_changed');
            await h.writeFile(text);
          } finally { await h.close(); }
          fileBytes+=Buffer.byteLength(text);
          rows.push(...batch);
          if (rows.length > maxRows) prune();
        }
        writable=true;
      } catch { writable=false; missed+=batch.length; rewrite=true; }
      finally { if(temp) await fs.unlink(temp).catch(()=>{}); }
    })().finally(()=>{active=null; if(pending.length) schedule();});
    return active;
  }
  function query(options={}) {
    const { days=7, kind, provider, mode, client, outcome, hideHealth=true, requestId, route, before, includePayload=false }=options || {};
    const elapsed = safeUInt(options?.minMs,3600000) || 0;
    const span = [1,7,30].includes(days)?days:7;
    const since = now()-span*DAY;
    return ready.then(()=>{
      prune(); if(rewrite) schedule();
      const current=[...pending,...rows].filter(row=>{
        if(row.apiVersion===1 || row.route?.startsWith?.('v1-'))return false;
        if (requestId) return row.id===requestId;
        return row.at>=since && (!hideHealth || row.route!=='health' || row.outcome!=='ok') && (!kind || row.type===kind) && (!provider || row.source?.provider===provider) && (!mode || row.source?.mode===mode) && matchesClient(row,client) && (!outcome || row.outcome===outcome) && (!route || row.route===route) && (!elapsed || row.elapsedMs>=elapsed);
      }).sort(order);
      const page=current.filter(row=>!before || !Number.isSafeInteger(before.at) || typeof before.id!=='string' || order(row,before)>0);
      const records=page.slice(0,50).map(({payload,...row})=>includePayload&&requestId?{...row,payload}:row), last=records.at(-1);
      return {records,total:current.length,next:page.length>50?{at:last.at,id:last.id}:null,writable,missed,retentionDays:30,maxRows,maxBytes};
    });
  }
  const maintenance=setInterval(()=>{if(!closed)void flush();},DAY); maintenance.unref?.();
  return {
    append(row) { if (closed || pending.length>=2000) { missed++; return; } pending.push(row);schedule(); },
    noteLoss(){missed++;}, query, flush,
    reference:(value)=>createHmac('sha256',key).update(value).digest('hex').slice(0,12),
    ticket(kind='debugger'){ if (tickets.size>=128) tickets.delete(tickets.keys().next().value); const ticket=randomUUID();tickets.set(ticket,{expires:now()+30000,kind:kind==='app'?'app':'debugger'});return ticket; },
    consumeTicket(value){ const ticket=tickets.get(value);tickets.delete(value);return ticket?.expires>now()?ticket.kind:null; },
    async close(){closed=true;clearInterval(maintenance);clearTimeout(timer);await flush();},
  };
}

module.exports = { createAuditStore, createAuditMiddleware, auditAuthorized, auditResult, auditEvent, auditRoutes:routes, PAYLOAD_LIMIT };
