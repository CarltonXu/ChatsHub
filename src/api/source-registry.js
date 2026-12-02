'use strict';

const { catalog } = require('./api-catalog');
const {createEvidenceRoutes, sendReaderError}=require('./reader-evidence');
const { mountQueryRoutes } = require('./api-query');
const { auditAuthorized, auditResult } = require('./api-audit');
const { randomUUID, randomBytes, createHmac } = require('node:crypto');
const validId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 512;
const limitOf = (value, fallback) => typeof value === 'string' && /^\d{1,5}$/.test(value) ? Math.max(1, Math.min(200, Number(value))) : fallback;

const offsetOf = (value) => typeof value === 'string' && /^\d{1,6}$/.test(value) && Number(value) <= 100000 ? Number(value) : 0;

function sourceError(code, status) { return Object.assign(new Error(code), { status }); }

const capability = (entry, method) => typeof entry.adapter[method] === 'function' && entry.adapter.supports?.(method) !== false;
function parseRange(query) {
  const get = (name) => {
    const value = query[name];
    if (value === undefined) return null;
    if (typeof value !== 'string' || !/^\d{1,12}$/.test(value) || Number(value) > 253402300799) throw sourceError('invalid_time_range', 400);
    return Number(value);
  };
  const from = get('from'), until = get('until');
  if (from != null && until != null && from >= until) throw sourceError('invalid_time_range', 400);
  return { from, until };
}

function createSourceRegistry({identityKey=randomBytes(32)}={}) {
  const entries = new Map();
  return {
    register({ provider, mode, adapter, account, shared = true }) {
      const key=typeof identityKey==='function'?identityKey():identityKey;
      const stable=!!(key&&typeof account==='string'&&account.trim());
      const id=stable?createHmac('sha256',key).update(JSON.stringify([provider,mode,account])).digest('base64url'):randomUUID();
      const entry = { id, provider, mode, adapter, shared: shared === true, revision: 0, stable };
      entries.set(id, entry);
      const revoke = () => entries.get(id)===entry && entries.delete(id);
      revoke.setShared = (enabled) => {
        const shared = enabled === true;
        if (entries.get(id) === entry && entry.shared !== shared) {
          entry.shared = shared;
          entry.revision++;
        }
      };
      revoke.shared = () => entries.get(id) === entry && entry.shared === true;
      return revoke;
    },
    list: () => [...entries.values()].filter((entry) => entry.shared).map((entry) => {
      const { id, provider, mode, adapter } = entry;
      return { id, provider, mode, identity:entry.stable?'account':'connection', ready: !!adapter.ready(), capabilities: { conversations: capability(entry,'conversations'), messages: capability(entry,'messages'), historySearch: capability(entry,'search'), accountSearch: capability(entry,'searchAccount'), conversationPagination: !!adapter.conversationPagination, messagePagination: !!adapter.messagePagination, nativeTimeRange:capability(entry,'rangeMessages'), groupExport: capability(entry,'conversationInfo'), groupMembers:capability(entry,'groupMembers'), imageRead:capability(entry,'readerImage'), voiceTranscription:capability(entry,'readerVoice'), pagedSearch:capability(entry,'readerSearch'), messageContext:capability(entry,'readerContext') } };
    }),
    describe(id) {
      const entry = entries.get(id);
      if (!entry?.shared) return;
      return entry.provider === 'wechat' ? {provider:'wechat',mode:'local'} : entry.provider === 'whatsapp' ? {provider:'whatsapp',mode:entry.mode==='desktop'?'desktop':'web'} : undefined;
    },
    lease(id,method){
      const entry=entries.get(id);
      if(!entry?.shared)throw sourceError('source_not_found',404);
      if(!entry.adapter.ready())throw sourceError('source_not_ready',503);
      if(!capability(entry,method))throw sourceError('capability_unavailable',501);
      const revision=entry.revision;
      const current=()=>entries.get(id)===entry&&entry.shared&&entry.revision===revision&&entry.adapter.ready();
      return {entry,revision,current,async run(...args){
        if(!current())throw sourceError('source_changed',409);
        let result;
        try { result=await entry.adapter[method](...args); }
        catch(error){
          if(!current())throw sourceError('source_changed',409);
          if(error?.message==='source_busy')throw sourceError('source_busy',429);
          if(error?.message==='chat_not_found')throw sourceError('conversation_not_found',404);
          throw error;
        }
        if(!current())throw sourceError('source_changed',409);
        return result;
      }};
    },
    async read(id,method,...args){
      const result=await this.lease(id,method).run(...args);
      if(!result?.ok){
        const status={chat_not_found:404,source_busy:429,source_not_ready:503,source_changed:409,not_a_group:422,group_snapshot_unavailable:503}[result?.error];
        throw sourceError(result?.error==='chat_not_found'?'conversation_not_found':status?result.error:'source_read_failed',status||502);
      }
      return result;
    },
  };
}

const publicMessage = (row) => ({ id: row.id, body: row.body, timestamp: row.timestamp, senderName: row.senderName, fromMe: !!row.fromMe, type: row.type, hasMedia: !!row.hasMedia, ...(row.label ? { label: row.label } : {}), ...(row.quote ? { quote: { sender: row.quote.sender, text: row.quote.text } } : {}), ...(row.mentions?.length ? { mentions: row.mentions.map(({name})=>({name})) } : {}) });

function mountSourceRoutes(app, { token, registry, reader, version, baseUrl = reader?.baseUrl, jsonParser, loopbackOnly=true, access=loopbackOnly?'loopback_read_only':'network_read_only' }) {
  app.use('/api/v2', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (loopbackOnly && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return res.status(403).json({ ok: false, error: 'loopback_required' });
    const expected=typeof token==='function'?token():token;
    if (!expected || req.headers.authorization !== `Bearer ${expected}`) return res.status(401).json({ ok: false, error: 'unauthorized' });
    auditAuthorized(res);
    next();
  });
  if (jsonParser) app.use('/api/v2', (req,res,next)=>{
    if (req.method !== 'POST') return next();
    if (!req.is('application/json')) return res.status(415).json(auditResult(res,{ok:false,error:'json_body_required'}));
    jsonParser(req,res,(error)=>error ? res.status(error.status === 413 ? 413 : 400).json(auditResult(res,{ok:false,error:error.status === 413 ? 'request_too_large' : 'invalid_json'})) : next());
  });
  const evidence=createEvidenceRoutes(app,{registry,publicMessage});
  const get = (path, fn) => app.get(`/api/v2${path}`, async (req, res) => {
    try { res.json(auditResult(res,{ ok: true, ...await fn(req) })); }
    catch (error) { sendReaderError(res,error); }
  });
  get('/status', () => {
    const sources = registry.list();
    return { service: 'chatshub', apiVersion: 2, version, skill: reader?.manifest, baseUrl, sources, readySources: sources.filter((s) => s.ready).length };
  });
  get('/time', () => ({ time: new Date().toISOString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, unix: Math.floor(Date.now() / 1000) }));
  get('/skill/:name', (req) => {
    if (!reader || req.params.name !== reader.manifest.name) throw sourceError('skill_not_found', 404);
    return { ...reader.manifest, baseUrl: reader.baseUrl, markdown: reader.markdown };
  });
  get('/sources', () => ({ sources: registry.list() }));
  get('/capabilities', () => ({ apiVersion:2, access, endpoints:catalog, features:{ binaryAttachments:registry.list().some(s=>s.capabilities.imageRead), voiceTranscription:registry.list().some(s=>s.capabilities.voiceTranscription), sending:false, automation:false } }));
  if (typeof app.post === 'function') mountQueryRoutes(app,{registry,publicMessage:evidence.message});
  for (const [path,groups] of [['groups',true],['resolve',false]]) get(`/sources/:sourceId/${path}`,async(req)=>{
    const {sourceId}=req.params;
    const {q}=req.query;
    if ((q !== undefined || !groups) && (typeof q !== 'string' || !q.trim() || q.length > 200)) throw sourceError('invalid_query',400);
    const offset=offsetOf(req.query.offset), limit=limitOf(req.query.limit,50);
    const {chats,nextOffset,total}=await registry.read(sourceId,'conversations',limit,offset);
    const needle=q?.trim().toLocaleLowerCase();
    const list=chats.filter((row)=>(!groups || row.isGroup) && (!needle || [row.name,row.id].some((s)=>typeof s === 'string' && s.toLocaleLowerCase().includes(needle))))
      .map(({id,name,isGroup,lastMessageTime})=>({id,name,isGroup:!!isGroup,lastMessageTime:lastMessageTime || null}));
    return {sourceId,conversations:list,nextOffset:nextOffset ?? null,coverage:{scope:'current_page',scanned:chats.length,offset,total:total ?? null}};
  });
  get('/sources/:sourceId/conversations', async (req) => {
    const sourceId = req.params.sourceId;
    const limit = limitOf(req.query.limit, 50), offset = offsetOf(req.query.offset);
    const result = await registry.read(sourceId, 'conversations', limit, offset);
    return { sourceId, total: result.total ?? result.chats.length, nextOffset: result.nextOffset ?? null, conversations: result.chats.map((row) => ({ id: row.id, name: row.name, isGroup: !!row.isGroup, lastMessageTime: row.lastMessageTime || null })) };
  });
  get('/sources/:sourceId/search', async (req) => {
    const { sourceId } = req.params, q = req.query.q;
    if (typeof q !== 'string' || !q.trim() || q.length > 200) throw sourceError('invalid_query', 400);
    const result = await registry.read(sourceId, 'searchAccount', q);
    return { sourceId, coverage: result.coverage, hits: result.hits.map(({ conversation, message }) => ({
      conversation: { id: conversation.id, name: conversation.name, isGroup: !!conversation.isGroup }, message: evidence.message(message,sourceId,conversation.id),
    })) };
  });
  get('/sources/:sourceId/conversations/:conversationId/search', async (req) => {
    const { sourceId, conversationId } = req.params;
    const q = req.query.q;
    if (!validId(conversationId) || typeof q !== 'string' || !q.trim() || q.length > 200) throw sourceError('invalid_query', 400);
    const result = await registry.read(sourceId, 'search', conversationId, q);
    return { sourceId, conversationId, coverage: result.coverage, messages: result.messages.map(row=>evidence.message(row,sourceId,conversationId)) };
  });
  get('/sources/:sourceId/conversations/:conversationId/messages', async (req) => {
    const { sourceId, conversationId } = req.params;
    if (!validId(conversationId)) throw sourceError('invalid_conversation_id', 400);
    if (req.query.q !== undefined && (typeof req.query.q !== 'string' || req.query.q.length > 200)) throw sourceError('invalid_query', 400);
    const q = (req.query.q || '').trim().toLocaleLowerCase();
    const range = parseRange(req.query);
    const filtered = !!q || range.from != null || range.until != null;
    const nativeRange=(range.from!=null||range.until!=null)&&registry.list().some(s=>s.id===sourceId&&s.capabilities.nativeTimeRange);
    const result = await registry.read(sourceId,nativeRange?'rangeMessages':'messages',conversationId,limitOf(req.query.limit,50),offsetOf(req.query.offset),...(nativeRange?[range]:[]));
    const messages = !filtered ? result.messages : result.messages.filter((row) => {
      if (range.from != null && !(Number.isFinite(row.timestamp) && row.timestamp >= range.from)) return false;
      if (range.until != null && !(Number.isFinite(row.timestamp) && row.timestamp < range.until)) return false;
      return !q || [row.body, row.senderName].some((v) => typeof v === 'string' && v.toLocaleLowerCase().includes(q));
    });
    const coverage = { scope: result.coverage || 'latest_available', returned: messages.length, ...(filtered ? { scanned: result.messages.length, filtered: nativeRange&&!q?'source_time_range':'current_page', ...(nativeRange?{timeRange:'source'}:{}) } : {}) };
    return { sourceId, conversationId, nextOffset: result.nextOffset ?? null, coverage, messages: messages.map(row=>evidence.message(row,sourceId,conversationId)) };
  });
}

module.exports = { createSourceRegistry, mountSourceRoutes };
