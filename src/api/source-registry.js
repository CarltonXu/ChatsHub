'use strict';

const {createConversationDirectory}=require('./conversation-directory');
const { catalog } = require('./api-catalog');
const {createEvidenceRoutes, sendReaderError}=require('./reader-evidence');
const { mountQueryRoutes } = require('./api-query');
const { mountMcpRoutes } = require('./mcp-server');
const { auditAuthorized, auditResult } = require('./api-audit');
const { randomUUID, randomBytes, createHmac, createHash, timingSafeEqual } = require('node:crypto');
const sha256 = (value) => createHash('sha256').update(String(value)).digest();
const tokenMatches = (presented, expected) => typeof presented === 'string' && typeof expected === 'string' && expected.length > 0
  && timingSafeEqual(sha256(presented), sha256(`Bearer ${expected}`));
function sourceError(code, status) { return Object.assign(new Error(code), { status }); }
const capability=(entry,method)=>typeof entry.adapter[method]==='function'&&entry.adapter.supports?.(method)!==false;

function createSourceRegistry({identityKey=randomBytes(32),indexedSearch,crossSearch,radarScan,assistantProposals,assistantBriefing}={}) {
  const entries = new Map();
  return {
    async assistantProposals(opts){
      if(typeof assistantProposals!=='function')throw sourceError('assistant_unavailable',501);
      return assistantProposals(opts);
    },
    async assistantBriefing(opts){
      if(typeof assistantBriefing!=='function')throw sourceError('assistant_unavailable',501);
      return assistantBriefing(opts);
    },
    async radar(opts){
      if(typeof radarScan!=='function')throw sourceError('radar_unavailable',501);
      const sharedProviders=new Set([...entries.values()].filter(e=>e.shared&&e.adapter.ready()).map(e=>e.provider));
      if(!sharedProviders.size)return {ok:true,days:opts?.days||3,since:0,generatedAt:Date.now(),counts:{mentions:0,todos:0,documents:0,quotes:0},items:[]};
      return radarScan({...opts,sharedProviders});
    },
    async crossSearch(opts){
      if(typeof crossSearch!=='function')throw sourceError('search_index_unavailable',501);
      const active=[...entries.values()].filter(e=>e.shared&&e.adapter.ready());
      if(!active.length)return {enabled:true,hits:[],total:0,pageSize:opts?.limit||20,nextOffset:null};
      const result=await crossSearch(opts);
      const allowed=new Set(active.map(e=>`${e.provider}:${e.indexConnection||''}`));
      const byKey=new Map(active.map(e=>[`${e.provider}:${e.indexConnection||''}`,e.id]));
      const hits=(result?.hits||[]).filter(h=>h.sourceKind==='archive'||allowed.has(`${h.provider}:${h.connection||''}`)).map(h=>({
        ...h,
        ...(byKey.has(`${h.provider}:${h.connection||''}`)?{sourceId:byKey.get(`${h.provider}:${h.connection||''}`)}:{}),
      }));
      return {...result,hits};
    },
    async indexedSearch(lease,opts){
      if(!lease?.current()||!lease.entry.indexConnection)return null;
      const {provider,mode,indexConnection}=lease.entry;
      const iterator=await indexedSearch?.({provider,kind:mode,connection:indexConnection},opts);
      if(!lease.current()){await iterator?.return();throw sourceError('source_changed',409);}
      return iterator;
    },
    register({ provider, mode, adapter, account, indexConnection, shared = true }) {
      const key=typeof identityKey==='function'?identityKey():identityKey;
      const stable=!!(key&&typeof account==='string'&&account.trim());
      const id=stable?createHmac('sha256',key).update(JSON.stringify([provider,mode,account])).digest('base64url'):randomUUID();
      const entry = { id, provider, mode, adapter, indexConnection, shared: shared === true, revision: 0, stable };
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
      return { id, provider, mode, identity:entry.stable?'account':'connection', ready: !!adapter.ready(), capabilities: { conversations: capability(entry,'readerConversations'), messages: capability(entry,'messages'), messagePagination: !!adapter.messagePagination, nativeTimeRange:capability(entry,'rangeMessages'), groupExport: capability(entry,'conversationInfo'), groupMembers:capability(entry,'groupMembers'), imageRead:capability(entry,'readerImage'), voiceTranscription:capability(entry,'readerVoice'), pagedSearch:capability(entry,'readerSearch'), messageContext:capability(entry,'readerContext') } };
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
          if(error?.message==='source_changed')throw sourceError('source_changed',409);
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
    if (!expected || !tokenMatches(req.headers.authorization, expected)) return res.status(401).json({ ok: false, error: 'unauthorized' });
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
  if (typeof app.post === 'function') {
    mountQueryRoutes(app,{registry,publicMessage:evidence.message});
    mountMcpRoutes(app,{registry,publicMessage:evidence.message,version});
  }
  const directory=createConversationDirectory(registry);
  get('/conversations/recent',directory('recent'));
  get('/contacts',directory('contacts'));
  get('/groups',directory('groups'));
  get('/conversations/resolve',directory('resolve'));
}

module.exports = { createSourceRegistry, mountSourceRoutes };
