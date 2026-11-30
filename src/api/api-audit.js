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
const AUDIT_STATE = Symbol('apiAudit');
const legacy = ['skill/chatshub-reader','current_time','status','qr','chats','chat_messages','contacts','search'];
const routes = [...catalog.map(({ id, method, path }) => ({ id, method, path })),
  ...legacy.map(id => ({ id:`v1-${id.split('/')[0]}`, method:'GET', path:`/api/v1/${id}` }))];
const routeRules = routes.map(r => ({ ...r,
  pattern: new RegExp(`^${r.path.split('/').map(segment => segment.startsWith(':') ? '([^/]+)' : segment.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('/')}/?$`, 'i'),
  keys: [...r.path.matchAll(/:([a-zA-Z]+)/g)].map(x => x[1]),
}));
const events = new Set(['share-enabled','share-disabled','token-rotated','listener-changed']);
const types = new Set(['text','image','video','audio','document','other']);
const formats = new Set(['json','markdown','html','csv']);
const errors = new Set(('unauthorized loopback_required invalid_time_range invalid_query invalid_conversation_id source_not_found source_not_ready capability_unavailable source_changed conversation_not_found source_read_failed json_body_required request_too_large invalid_json invalid_target unknown_parameter invalid_page invalid_filter query_busy pagination_unavailable response_too_large invalid_context message_not_in_page invalid_export_format not_a_group empty_export not_found whatsapp_not_ready login_in_browser qr_not_applicable already_authenticated skill_not_found').split(' '));
const uaFamilies = [ [/\bcurl\//i,'curl','cli'], [/\bWget\//i,'wget','cli'], [/\bHTTPie\//i,'httpie','cli'],[/\bPostmanRuntime\//i,'postman','app'],[/\bInsomnia\//i,'insomnia','app'],[/\b(?:Mozilla|Chrome|Safari|Firefox)\//i,'browser','app'],[/\b(?:node|undici|python-requests|python-httpx|axios)\b/i,'http-library','app'] ];
const clientHints = new Set(['codex','claude-code','openclaw','cli','script','other']);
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
  if ((ip === '127.0.0.1' || ip === '::1') && audit.consumeTicket(key)) return { kind:'debugger', confidence:'verified' };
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
  for (const key of ['limit','offset','maxPages','before','after','chats']) {
    const n = safeUInt(body[key], 1000000);
    if (n !== undefined) out[key] = n;
  }
  if (body.limit === 'all') out.limit = 'all';
  for (const key of ['from','until']) {
    const n = safeUInt(req.method === 'POST' ? body.timeRange?.[key] : body[key],253402300799);
    if (n !== undefined) out[key] = n;
  }
  if (typeof body.q === 'string' && body.q.trim()) out.hasKeyword = true;
  if (formats.has(body.format)) out.format = body.format;
  if (['all','incoming','outgoing'].includes(body.direction)) out.direction = body.direction;
  if (Array.isArray(body.messageTypes)) out.messageTypes = [...new Set(body.messageTypes.slice(0,6).filter(t => types.has(t)))];
  return out;
}
function auditAuthorized(res) { if (res[AUDIT_STATE]) res[AUDIT_STATE].authorized = true; }
function auditResult(res, data) {
  const state = res[AUDIT_STATE];
  if (!state || !data || typeof data !== 'object') return data;
  const coverage = data.coverage || {};
  if (data.ok === false) state.businessFailed = true;
  const counts = ['messages','hits','conversations','chats','contacts','sources'].find(k => Array.isArray(data[k]));
  const result = {
    returned: safeUInt(coverage.returned ?? (counts ? data[counts].length : data.count)),
    scanned: safeUInt(coverage.scanned), pages: safeUInt(coverage.pages),
    ...(Object.hasOwn(data,'nextOffset') ? { hasMore:data.nextOffset != null } : typeof coverage.more === 'boolean' ? { hasMore:coverage.more } : {}),
    ...(errors.has(data.error) && { errorCode:data.error }),
    ...(formats.has(data.format) && { format:data.format }),
    ...(Number.isSafeInteger(data.bytes) && data.bytes >= 0 && { bytes:data.bytes }),
  };
  state.result = Object.fromEntries(Object.entries(result).filter(([,v])=>v!==undefined));
  return data;
}
function createAuditMiddleware(audit, registry, legacyMode) {
  return (req,res,next) => {
    const pathname = req.path;
    const apiVersion = /^\/api\/v[12](?:\/|$)/i.test(pathname) ? Number(pathname[6]) : null;
    if (!apiVersion && !/^\/health\/?$/i.test(pathname)) return next();
    const rule = pathname.length <= 4096 && routeRules.find(r=>r.method===req.method && r.pattern.test(pathname));
    const id = randomUUID(), startedAt = Date.now(), start = performance.now();
    const ip = peerAddress(req.socket.remoteAddress);
    const client = clientIdentity(req,audit,ip);
    const state = res[AUDIT_STATE] = { authorized:false, result:{} };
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
        const sourceId = target?.sourceId;
        const conversationId = apiVersion===1 ? req.query?.chatId : target?.conversationId;
        const source = !state.authorized ? undefined : apiVersion===1 && rule ? { provider:'whatsapp', mode:legacyMode }
          : typeof sourceId==='string' && sourceId.length<=512 ? registry.describe?.(sourceId) : undefined;
        const status = aborted ? undefined : res.statusCode;
        const { result } = state;
        if (!result.errorCode && status >= 400) result.errorCode = status===401 ? 'unauthorized' : status===403 ? 'loopback_required' : status===404 ? 'not_found' : undefined;
        if (result.bytes === undefined) result.bytes = safeUInt(res.getHeader('content-length'), 2**32);
        audit.append({ id, at:startedAt, type:'request', route:rule?.id || 'unknown', method:['GET','POST','HEAD','OPTIONS','PUT','DELETE','PATCH'].includes(req.method)?req.method:'OTHER', apiVersion,
          status, outcome:aborted?'aborted':status>=400||state.businessFailed?'error':'ok', elapsedMs:Math.round(performance.now()-start), ip, client, source,
          ...(state.authorized && rule && { params:requestSummary(req) }), result,
          ...(source && typeof conversationId==='string' && conversationId.length>0 && conversationId.length<=512 ? { conversationRef:audit.reference(`${sourceId || legacyMode}:${conversationId}`) } : {}),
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
      const batch=pending; pending=[]; rows.push(...batch); prune();
      if (!batch.length && !rewrite) return;
      let temp;
      try {
        const text=batch.map(row=>JSON.stringify(row)+'\n').join('');
        if (rewrite || fileBytes+Buffer.byteLength(text)>maxBytes) {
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
        }
        writable=true;
      } catch { writable=false; missed+=batch.length; rewrite=true; }
      finally { if(temp) await fs.unlink(temp).catch(()=>{}); }
    })().finally(()=>{active=null; if(pending.length) schedule();});
    return active;
  }
  function query(options={}) {
    const { days=7, kind, provider, mode, client, outcome, hideHealth=true, requestId, route, before }=options || {};
    const elapsed = safeUInt(options?.minMs,3600000) || 0;
    const span = [1,7,30].includes(days)?days:7;
    const since = now()-span*DAY;
    return ready.then(()=>{
      prune(); if(rewrite) schedule();
      const current=[...pending,...rows].filter(row=>{
        if (requestId) return row.id===requestId;
        return row.at>=since && (!hideHealth || row.route!=='health' || row.outcome!=='ok') && (!kind || row.type===kind) && (!provider || row.source?.provider===provider) && (!mode || row.source?.mode===mode) && (!client || row.client?.kind===client) && (!outcome || row.outcome===outcome) && (!route || row.route===route) && (!elapsed || row.elapsedMs>=elapsed);
      }).sort(order);
      const page=current.filter(row=>!before || !Number.isSafeInteger(before.at) || typeof before.id!=='string' || order(row,before)>0);
      const records=page.slice(0,50), last=records.at(-1);
      return {records,total:current.length,next:page.length>50?{at:last.at,id:last.id}:null,writable,missed,retentionDays:30,maxRows,maxBytes};
    });
  }
  const maintenance=setInterval(()=>{if(!closed)void flush();},DAY); maintenance.unref?.();
  return {
    append(row) { if (closed || pending.length>=2000) { missed++; return; } pending.push(row);schedule(); },
    noteLoss(){missed++;}, query, flush,
    reference:(value)=>createHmac('sha256',key).update(value).digest('hex').slice(0,12),
    ticket(){ if (tickets.size>=128) tickets.delete(tickets.keys().next().value); const ticket=randomUUID();tickets.set(ticket,now()+30000);return ticket; },
    consumeTicket(value){ const expiry = tickets.get(value); tickets.delete(value);return expiry>now(); },
    async close(){closed=true;clearInterval(maintenance);clearTimeout(timer);await flush();},
  };
}

module.exports = { createAuditStore, createAuditMiddleware, auditAuthorized, auditResult, auditEvent, auditRoutes:routes.map(({id,path,method})=>({id,path,method})) };
