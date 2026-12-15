'use strict';

const { decodeSummary } = require('./conversation-summary');
const { askModel, askModelWithFallback, modelList, discoverAgents, testConnection, connectionRoute } = require('./summary-models');
const { summaryScopeKey } = require('./summary-history');
const { getSummaryPreset } = require('./summary-presets');
const MAX_ROWS = 3000;
const MAX_BYTES = 240_000;
const CHUNK_BYTES = 12_000;
const CHUNK_ROWS = 150;
const isId = (s) => typeof s === 'string' && s.length > 0 && s.length <= 512;

function validatedRange(input) {
  if (input?.selected === true) {
    if (!Array.isArray(input.messages) || !input.messages.length) throw new Error('请先选择需要总结的消息。');
    return { selected: true, count: Math.min(input.messages.length, MAX_ROWS), from: 0, until: 0 };
  }
  if (input?.all === true) return { all: true, from: 0, until: 0 };
  const { from, until } = input || {};
  if (!(Number.isSafeInteger(from) && Number.isSafeInteger(until) && from > 0 && until > from && until <= 253402300800)) throw new Error('请选择有效的起止日期。');
  return { all: false, from, until };
}

function prepareEvidence(messages) {
  const seen = new Set(), chunks = [];
  let batch = [], size = 2, total = 0, capped = false, omitted = 0;
  const evidence = [];
  // Under a byte cap, keep a continuous suffix rather than silently dropping arbitrary older records.
  for (const m of [...messages].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))) {
    if (!isId(m.id) || seen.has(m.id) || typeof m.body !== 'string' || !m.body.trim() || m.type === 'revoked') continue;
    seen.add(m.id);
    const timestamp = Number.isSafeInteger(m.timestamp) && m.timestamp > 0 && m.timestamp < 253402300800 ? m.timestamp : null;
    const row = { ref: evidence.length + 1, sender: m.fromMe ? '我' : String(m.senderName || '未知成员').slice(0, 120), time: timestamp ? new Date(timestamp * 1000).toISOString() : null, text: m.body };
    const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes + 2 > CHUNK_BYTES) { omitted++; continue; }
    if (total + bytes > MAX_BYTES || evidence.length >= MAX_ROWS) { capped = true; break; }
    if (size + bytes > CHUNK_BYTES || batch.length >= CHUNK_ROWS) { chunks.push(batch.reverse()); batch = []; size = 2; }
    size += bytes; total += bytes;
    evidence.push({ id: m.id, timestamp, senderName: row.sender, body: m.body, time: row.time, fromMe: !!m.fromMe, type: m.type || 'chat' });
    batch.push(row);
  }
  if (batch.length) chunks.push(batch.reverse());
  return { chunks: chunks.reverse(), evidence, capped, omitted };
}

const scopeOf = (rows) => {
  const dates = rows.map((m) => m.timestamp).filter(Boolean);
  return { count: rows.length, first: dates.length ? Math.min(...dates) : null, last: dates.length ? Math.max(...dates) : null, undated: rows.length - dates.length };
};

async function runBatches(job, ask, progress) {
  const ids = job.evidence.map((m) => m.id);
  const byId = new Map(ids.map((id, i) => [id, i + 1]));
  function verified(raw, allowed) {
    const parsed = decodeSummary(raw, ids.map((id) => allowed.has(id) ? id : null));
    return { conclusions: parsed.conclusions, todos: parsed.todos };
  }
  const groups = [];
  for (const [i, chunk] of job.chunks.entries()) {
    progress('summarize', i, job.chunks.length);
    try {
      const instruction = job.preset?.instruction || '总结这一批真实聊天文本。';
      const raw = await ask(instruction, chunk);
      groups.push(verified(raw, new Set(chunk.map(({ ref }) => ids[ref - 1]))));
    } catch (e) {
      const first = chunk[0]?.time?.slice(0, 10) || '日期未知', last = chunk.at(-1)?.time?.slice(0, 10) || '日期未知';
      throw new Error(`第 ${i + 1}/${job.chunks.length} 批（${first} 至 ${last}）未完成：${e.message}`);
    }
  }
  progress('merge', job.chunks.length, job.chunks.length);
  let level = groups;
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const pair = level.slice(i, i + 2);
      if (pair.length === 1) { next.push(pair[0]); continue; }
      const allowed = new Set();
      const encode = (items) => items.map(({ text, refs }) => ({ text: text.slice(0, 200), refs: refs.map((id) => { allowed.add(id); return byId.get(id); }) }));
      const data = pair.map((part) => ({ conclusions: encode(part.conclusions), todos: encode(part.todos) }));
      if (!allowed.size) { next.push({ conclusions: [], todos: [] }); continue; }
      const raw = await ask('把两段按时间排列的摘要合并，合并重复项，保留重要分歧和明确待办。不添加事实，只引用已有编号。', data);
      const merged = verified(raw, allowed);
      if (!merged.conclusions.length && !merged.todos.length) throw new Error('合并结果丢失原文依据，请缩小范围后重试。');
      next.push(merged);
    }
    level = next;
  }
  return level[0];
}

function registerSummary({ ipcMain, window, store, history, currentSource, confirm, notify, extraTasks, removeExtraTask, clearExtraTasks }) {
  let job = null, references = null, modelBusy = false;
  const tasks = new Map();
  const isAllowed = (event) => {
    const win = window?.();
    return !!win && !win.isDestroyed?.() && event?.sender === win.webContents && !!event?.senderFrame && event.senderFrame === win.webContents.mainFrame;
  };
  const wrap = (callback) => async (event, data) => {
    if (!isAllowed(event)) return { ok: false, error: '此操作不可用。' };
    try { return { ok: true, ...await callback(data) }; } catch (e) { return { ok: false, error: e.message }; }
  };
  const setTask = (j,status,extra={}) => {
    const task=tasks.get(j.id);
    if(task) Object.assign(task,{status,updatedAt:Date.now()},extra);
    notify({id:j.id,stage:'task',status});
  };
  const send = (id, stage, count, total) => {
    const task=tasks.get(id);
    if(task) task.progress={stage,count,total};
    notify({ id, stage, count, total });
  };
  const release = (j) => { clearTimeout(j.timer); if(job===j)job=null; };
  const cancel = (status='canceled',error) => {
    if (!job) return;
    const j=job;
    j.controller.abort(); release(j); setTask(j,status,{error});
  };
  const clearReferences = () => { clearTimeout(references?.timer); references = null; };
  const sourceMatches = (bound) => {
    const now = currentSource(bound.provider);
    return !!now.service && now.service === bound.service && now.readyAt === bound.readyAt && now.account === bound.account;
  };
  const getBound = (provider) => ({...currentSource(provider),provider});
  const visibleTask = (task,bound) => bound.service && task.provider===bound.provider &&
    (task.accountKey ? summaryScopeKey(bound)===task.accountKey : task.readyAt===bound.readyAt);
  const publicRecord = (entry) => {
    const { accountKey, result, ...record }=entry;
    return record;
  };
  const activeStatus = new Set(['reading','prepared','confirming','running']);
  const connectedBounds=()=>['wechat','whatsapp'].map(getBound).filter(bound=>bound.service);
  ipcMain.handle('bridge:summary-history',wrap(async(input)=>{
    if(!['wechat','whatsapp'].includes(input?.provider)||!isId(input.chatId)) throw new Error('无效的会话。');
    const bound=getBound(input.provider);
    if(!bound.service||bound.readyAt!==input.readyAt)throw new Error('会话来源已变更，请重新打开摘要。');
    const key=summaryScopeKey(bound);
    let saved=[], warning='';
    if(history&&key) try {saved=await history.list([key],input.chatId);} catch(e){warning=e.message;}
    if(!sourceMatches(bound))throw new Error('会话来源已变更，请重新打开摘要。');
    const recent=[...tasks.values()].filter(t=>visibleTask(t,bound)&&t.chat.id===input.chatId);
    const unsaved=recent.filter(t=>t.result&&!saved.some(r=>r.id===t.id));
    const records=[...unsaved,...saved].sort((a,b)=>b.updatedAt-a.updatedAt).map(r=>({
      ...publicRecord(r), persisted:!unsaved.includes(r), result:{...r.result,refId:references && references.id===r.id && sourceMatches(references.bound) ? r.id : null},
    }));
    const active=recent.find(t=>activeStatus.has(t.status));
    return {records,task:active ? publicRecord(active) : null,warning};
  }));
  ipcMain.handle('bridge:summary-tasks',wrap(async()=>{
    const bounds=connectedBounds(), keys=bounds.map(summaryScopeKey).filter(Boolean);
    let saved=[];
    if(history&&keys.length) try {saved=await history.list(keys);} catch {}
    const current=connectedBounds();
    const recent=[...tasks.values()];
    const all=[...recent,...saved.filter(r=>!tasks.has(r.id))];
    const local=all.filter(t=>current.some(b=>visibleTask(t,b))).map(publicRecord);
    const external=typeof extraTasks==='function'?await extraTasks().catch(()=>[]):[];
    return {tasks:[...local,...(Array.isArray(external)?external:[])].sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0)).slice(0,60)};
  }));
  ipcMain.handle('bridge:summary-task-remove',wrap(async(id)=>{
    if(!isId(id))throw new Error('无效的任务编号。');
    if(tasks.has(id)){
      const entry=tasks.get(id);
      if(activeStatus.has(entry.status))throw new Error('进行中的总结任务不能移除。');
      tasks.delete(id);
      return {removed:true};
    }
    if(typeof removeExtraTask==='function' && await removeExtraTask(id)) return {removed:true};
    throw new Error('该记录不可移除或正在运行中。');
  }));
  ipcMain.handle('bridge:summary-tasks-clear',wrap(async()=>{
    for(const [id,entry] of [...tasks]) if(!activeStatus.has(entry.status)) tasks.delete(id);
    if(typeof clearExtraTasks==='function') await clearExtraTasks();
    return {cleared:true};
  }));
  ipcMain.handle('bridge:summary-task-target',wrap(async(id)=>{
    if(!isId(id))throw new Error('任务不可用。');
    let entry=tasks.get(id);
    if(!entry&&history){
      const keys=connectedBounds().map(summaryScopeKey).filter(Boolean);
      if(keys.length)entry=(await history.list(keys)).find(r=>r.id===id);
    }
    const bound=entry && getBound(entry.provider);
    if(!entry||!visibleTask(entry,bound))throw new Error('请连接原账号后再查看该摘要。');
    return {provider:entry.provider,chat:entry.chat,readyAt:bound.readyAt};
  }));
  const ensureCurrent = (j) => {
    if (job !== j || j.controller.signal.aborted) throw new Error('操作已取消。');
    if (!sourceMatches(j.bound) || store.get(j.model.id) !== j.model) throw new Error('数据来源或模型配置已改变，请重新准备摘要。');
  };
  const recordFor = (input, listing = false) => store.draft(listing && !input?.model ? { ...input, model: 'local-placeholder' } : input);
  const modelAction = async (action) => {
    if (modelBusy) throw new Error('另一项模型设置操作尚未完成。');
    modelBusy = true;
    try { return await action(); } finally { modelBusy = false; }
  };
  ipcMain.handle('bridge:summary-models', wrap(() => store.list()));
  ipcMain.handle('bridge:summary-model-agents', wrap(() => ({ agents: discoverAgents() })));
  ipcMain.handle('bridge:summary-model-save', wrap((input) => modelAction(() => ({ record: store.put(recordFor(input)), ...store.list() }))));
  ipcMain.handle('bridge:summary-model-delete', wrap((id) => modelAction(() => { store.remove(id); return store.list(); })));
  ipcMain.handle('bridge:summary-model-default', wrap((id) => modelAction(() => { store.setDefault(id); return store.list(); })));
  ipcMain.handle('bridge:summary-model-fallback', wrap((id) => modelAction(() => { store.setFallback?.(id); return store.list(); })));
  ipcMain.handle('bridge:summary-model-policy', wrap((input) => modelAction(() => { store.setPolicy?.(input); return store.list(); })));
  ipcMain.handle('bridge:summary-model-test-id', wrap((id) => modelAction(async () => {
    const existing = store.get(id);
    if (!existing) throw new Error('找不到该模型连接。');
    const tested = await testConnection(existing, store.credentials(existing));
    return { record: store.put({ ...existing, ...tested, tested: true }), ...store.list() };
  })));
  ipcMain.handle('bridge:summary-model-catalog', wrap((input) => modelAction(async () => {
    const record = recordFor(input, true);
    return { names: (await modelList(record, store.credentials(record))).slice(0, 500) };
  })));
  ipcMain.handle('bridge:summary-model-test', wrap((input) => modelAction(async () => {
    const record = recordFor(input);
    const tested = await testConnection(record, store.credentials(record));
    return { record: store.put({ ...record, ...tested, tested: true }), ...store.list() };
  })));
  ipcMain.handle('bridge:summary-prepare', wrap(async (input) => {
    const range = validatedRange(input);
    const provider = input?.provider ?? 'whatsapp';
    if (provider !== 'whatsapp' && provider !== 'wechat') throw new Error('不支持的数据来源。');
    const bound = getBound(provider);
    const resolved = store.resolveScene?.('summary', input?.modelId);
    const model = input?.modelId ? store.get(input.modelId) : (resolved?.primary || store.get(''));
    if (!bound.service || bound.readyAt !== input?.readyAt || !isId(input.chatId) || !isId(input.operationId)) throw new Error('会话来源已变更，请重新打开。');
    if (!model?.tested) throw new Error('请先测试并选择摘要模型。');
    if(job&&!sourceMatches(job.bound))cancel('failed','数据来源已改变。');
    if(job)throw new Error('已有摘要任务，请在任务页继续或取消。');
    if(tasks.has(input.operationId))throw new Error('该任务已存在，请重新生成。');
    const preset = getSummaryPreset(input?.presetId, input?.customFocus);
    const backup = resolved?.backup && resolved.backup.id !== model.id ? resolved.backup : null;
    const j = job = { id: input.operationId, model, backup, bound, chatId: input.chatId, refId: input.operationId, preset, controller: new AbortController(), phase: 'reading' };
    const now=Date.now();
    tasks.set(j.id,{id:j.id,provider,accountKey:summaryScopeKey(bound),readyAt:bound.readyAt,chat:{id:j.chatId,name:typeof input.chatName==='string'?input.chatName.slice(0,180):'会话',isGroup:input.isGroup===true},model:model.name,range,createdAt:now,updatedAt:now,status:'reading'});
    while(tasks.size>60) tasks.delete(tasks.keys().next().value);
    setTask(j,'reading');
    j.timer = setTimeout(() => { if (job === j) cancel('failed','摘要任务超时。'); }, 15 * 60_000);
    j.timer.unref?.();
    try {
      const raw = range.selected
        ? {
            boundary: `已选 ${range.count} 条消息`,
            messages: input.messages.slice(0, MAX_ROWS).map((m, idx) => ({
              id: isId(m?.id) ? m.id : `sel-${idx + 1}`,
              timestamp: Number.isSafeInteger(m?.timestamp) && m.timestamp > 0 ? m.timestamp : null,
              senderName: m?.senderName || m?.sender || '',
              body: typeof m?.body === 'string' && m.body.trim()
                ? m.body
                : (m?.attachment?.name ? `[文件] ${m.attachment.name}` : (m?.filename ? `[文件] ${m.filename}` : '')),
              fromMe: !!m?.fromMe,
              type: m?.type || 'chat',
            })),
          }
        : await bound.service.readSummaryHistory(j.chatId, range, MAX_ROWS, (count) => { ensureCurrent(j); send(j.id, 'read', count); }, j.controller.signal);
      ensureCurrent(j);
      Object.assign(j, prepareEvidence(raw.messages));
      if (!j.evidence.length) throw new Error('选定范围内没有可供总结的文本。');
      j.phase = 'prepared';
      j.scope = { ...scopeOf(j.evidence), batches: j.chunks.length, omitted: j.omitted, partial: !!raw.reason || j.capped || !!j.omitted, reason: [raw.reason, j.capped ? '达到单次文本预算，较早文本未纳入。' : '', j.omitted ? `${j.omitted} 条文本过长，未纳入。` : ''].filter(Boolean).join(' '), boundary: raw.boundary };
      const preview={ scope: j.scope, remote: model.type !== 'ollama', target: connectionRoute(model).base, model: model.model, name: model.name };
      setTask(j,'prepared',{preview});
      return preview;
    } catch (e) { if (job === j) cancel('failed',e.message); throw e; }
  }));
  ipcMain.handle('bridge:summary-run', wrap(async (id) => {
    const j = job;
    if (!j || j.id !== id || j.phase !== 'prepared') throw new Error('请重新准备摘要。');
    try {
      ensureCurrent(j);
      j.phase = 'confirming';setTask(j,'confirming');
      if (j.model.type !== 'ollama' || j.scope.partial) {
        const approved = await confirm(j);
        ensureCurrent(j);
        if (!approved) { j.phase = 'prepared';setTask(j,'prepared'); return { canceled: true }; }
      }
      j.phase = 'running';setTask(j,'running');
      const key = store.credentials(j.model);
      const opts = { signal: j.controller.signal, stream: true };
      const checkLocalAvailable = async (rec, recKey) => rec.type !== 'ollama' || (await modelList(rec, recKey, undefined, opts.signal)).includes(rec.model);
      if (j.model.type === 'ollama' && !(await checkLocalAvailable(j.model, key))) {
        const localBackup = j.backup && (j.backup.type === 'ollama' || j.model.type !== 'ollama') ? j.backup : null;
        if (!localBackup) throw new Error('本机模型已不可用，请在设置中重新测试。');
      }
      const result = await runBatches(j, async (instruction, data) => {
        ensureCurrent(j);
        const backup = j.backup && (j.backup.type === 'ollama' || j.model.type !== 'ollama') ? j.backup : null;
        const callRes = await askModelWithFallback({
          primary: j.model,
          backup,
          getKey: (rec) => rec.id === j.model.id ? key : store.credentials(rec),
          instruction,
          data,
          options: { ...opts, scene: 'summary' },
          allowRemoteFailover: j.model.type !== 'ollama',
        });
        return callRes.text;
      }, (stage, count, total) => send(j.id, stage, count, total));
      ensureCurrent(j);
      clearReferences();
      const records = [...j.evidence].reverse();
      const ref = references = { id: j.refId, bound: j.bound, chatId: j.chatId, records };
      ref.timer = setTimeout(() => { if (references === ref) clearReferences(); }, 30 * 60_000);
      ref.timer.unref?.();
      const output={...result,scope:j.scope};
      j.phase='saving';
      clearTimeout(j.timer);
      const task=tasks.get(j.id);
      let warning='';
      if(history&&task.accountKey) {
        const {preview,progress,readyAt,...metadata}=task;
        try {await history.add({...metadata,updatedAt:Date.now(),status:'done',result:output});}
        catch(e){warning=e.message||'未能保存摘要历史。';}
      } else if(history) warning='无法确认当前账号，摘要仅在本次运行中保留。';
      setTask(j,'done',{result:output,warning});
      return { ...output, refId: j.refId, warning };
    } catch(e) {
      if(job===j)cancel('failed',e.message);
      throw e;
    } finally { if (job === j && j.phase !== 'prepared') release(j); }
  }));
  ipcMain.handle('bridge:summary-cancel', wrap((id) => {
    if(job?.id===id) {
      if(job.phase==='saving')throw new Error('结果已生成，正在保存。');
      cancel();
    }
    return {};
  }));
  return {
    isRunning: () => !!job && ['reading','running'].includes(tasks.get(job.id)?.status),
    invalidate() { if (job && job.phase !== 'saving') cancel(); clearReferences(); },
    context(refId, chatId, id, provider = 'whatsapp') {
      if (!references || references.bound.provider !== provider || references.id !== refId || references.chatId !== chatId || !sourceMatches(references.bound)) return null;
      const at = references.records.findIndex((m) => m.id === id);
      return at < 0 ? null : { ok: true, messages: references.records.slice(Math.max(0, at - 12), at + 13), cached: false, evidence: true };
    },
  };
}

module.exports = { validatedRange, prepareEvidence, runBatches, registerSummary };
