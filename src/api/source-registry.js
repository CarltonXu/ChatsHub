'use strict';

const {createConversationDirectory}=require('./conversation-directory');
const { catalog } = require('./api-catalog');
const {createEvidenceRoutes, sendReaderError}=require('./reader-evidence');
const { mountQueryRoutes } = require('./api-query');
const { mountMcpRoutes } = require('./mcp-server');
const { TODO_PROVIDERS, todoOptions, todoError, internalTodoId, publicTodo } = require('./todos');
const { auditAuthorized, auditResult } = require('./api-audit');
const { randomUUID, randomBytes, createHmac, createHash, timingSafeEqual } = require('node:crypto');
const sha256 = (value) => createHash('sha256').update(String(value)).digest();
const tokenMatches = (presented, expected) => typeof presented === 'string' && typeof expected === 'string' && expected.length > 0
  && timingSafeEqual(sha256(presented), sha256(`Bearer ${expected}`));
function sourceError(code, status) { return Object.assign(new Error(code), { status }); }
const capability=(entry,method)=>typeof entry.adapter[method]==='function'&&entry.adapter.supports?.(method)!==false;

function createSourceRegistry({identityKey=randomBytes(32),indexedSearch,crossSearch,radarScan,assistantProposals,assistantBriefing,todoFlow}={}) {
  const entries = new Map();
  function workbenchScope() {
    const shared = [...entries.values()].filter((entry) => entry.shared && entry.adapter.ready() && entry.indexConnection);
    const revisions = new Map(shared.map((entry) => [entry, entry.revision]));
    return {
      sharedSources: shared.map(({ id, provider, indexConnection: connection }) => ({ id, provider, connection })),
      sourceFor: (proof) => shared.find((entry) => entry.provider === proof.provider
        && (proof.sourceId ? entry.id === proof.sourceId : entry.indexConnection === proof.connection)),
      assertCurrent() {
        if (shared.some((entry) => entries.get(entry.id) !== entry || !entry.shared || entry.revision !== revisions.get(entry) || !entry.adapter.ready())) {
          throw sourceError('source_changed', 409);
        }
      },
    };
  }
  function todoCoverage(provider, sharedSources) {
    const providers = Object.fromEntries(TODO_PROVIDERS.filter((name) => name !== 'all' && (provider === 'all' || name === provider)).map((name) => [
      name, sharedSources.some((source) => source.provider === name) ? 'ready'
        : [...entries.values()].some((entry) => entry.provider === name && entry.shared) ? 'not_ready' : 'not_authorized',
    ]));
    return { scope: 'authorized_workbench_items', state: Object.values(providers).every((state) => state === 'ready') ? 'complete' : 'partial', providers };
  }
  return {
    sourceIdForConnection(provider, connection) {
      if (!connection) return undefined;
      return [...entries.values()].find((entry) => entry.provider === provider && entry.indexConnection === connection && entry.adapter.ready())?.id;
    },
    radarCapabilities: () => ({ workbench: typeof assistantProposals === 'function', signals: typeof radarScan === 'function' }),
    async todos(options, publicId) {
      if (typeof todoFlow !== 'function') throw sourceError('assistant_unavailable', 501);
      const { sharedSources, sourceFor, assertCurrent } = workbenchScope();
      const now = Date.now();
      const id = publicId === undefined ? undefined : internalTodoId(publicId);
      const coverage = todoCoverage(options.provider, sharedSources);
      const available = sharedSources.some((entry) => options.provider === 'all' || entry.provider === options.provider);
      const { rows, counts } = available ? await todoFlow({ sharedSources, provider: options.provider, status: options.status,
        sinceMs: Math.round(options.since * 1000), fromMs: now - options.days * 86400_000,
        limit: id ? 1 : options.limit + 1, offset: options.offset, id }) : { rows: [], counts: { open: 0, in_progress: 0, done: 0 } };
      assertCurrent();
      const visible = rows.filter((row) => row.evidence?.length && row.evidence.every(sourceFor));
      if (id) {
        if (!visible.length) throw todoError('todo_not_found', 404);
        return { ok: true, item: publicTodo(visible[0], sourceFor), coverage };
      }
      return { ok: true, generatedAt: Math.floor(now / 1000), counts, items: visible.slice(0, options.limit).map((row) => publicTodo(row, sourceFor)),
        nextOffset: visible.length > options.limit ? options.offset + options.limit : null, coverage };
    },
    async assistantProposals(opts){
      if(typeof assistantProposals!=='function')throw sourceError('assistant_unavailable',501);
      return assistantProposals(opts);
    },
    async assistantBriefing(opts){
      if(typeof assistantBriefing!=='function')throw sourceError('assistant_unavailable',501);
      return assistantBriefing(opts);
    },
    async workbenchRadar({ status, limit, offset }) {
      if (typeof assistantProposals !== 'function') throw sourceError('assistant_unavailable', 501);
      const { sharedSources, sourceFor, assertCurrent } = workbenchScope();
      const rows = sharedSources.length ? await assistantProposals({ status, limit: limit + 1, offset, workspace: { sharedSources } }) : [];
      assertCurrent();
      const visible = rows.filter((row) => row.evidence?.length && row.evidence.every(sourceFor));
      const items = visible.slice(0, limit).map((row) => ({
        id: row.displayId, status: row.status, kind: row.kind, title: row.title, summary: row.summary,
        createdAt: row.createdAt, updatedAt: row.updatedAt,
        evidence: row.evidence.filter((proof) => !proof.localOnly).map((proof) => ({
          sourceId: sourceFor(proof).id, provider: proof.provider, conversationId: proof.chatId, messageId: proof.id,
          conversationName: proof.chatName, timestamp: proof.timestamp, sender: proof.sender, text: proof.text,
        })),
      }));
      return { ok: true, mode: 'workbench', status, items, offset, limit, nextOffset: visible.length > limit ? offset + limit : null };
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
  get('/capabilities', () => ({ apiVersion:2, access, endpoints:catalog, features:{ binaryAttachments:registry.list().some(s=>s.capabilities.imageRead), voiceTranscription:registry.list().some(s=>s.capabilities.voiceTranscription), radar: registry.radarCapabilities?.(), sending:false, automation:false } }));
  get('/todos', (req) => registry.todos(todoOptions(req.query, true)));
  get('/todos/:id', (req) => {
    if (Object.keys(req.query).length) throw todoError('unknown_parameter');
    return registry.todos(todoOptions({ status: 'all' }), req.params.id);
  });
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
