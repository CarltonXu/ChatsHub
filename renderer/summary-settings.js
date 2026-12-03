'use strict';

let modelEditorRecord = null, modelSettingsBusy = false, latestModelResult = null;

function highlightEditingModelRow() {
  const list = $('summaryModelList');
  if (!list?.children) return;
  for (const item of list.children) {
    item.classList?.toggle?.('is-editing', !!modelEditorRecord?.id && item.dataset?.modelId === modelEditorRecord.id);
  }
}

function syncModelEditor() {
  const type = $('modelType').value;
  const address = $('modelBase').value.trim().replace(/\/+$/, '');
  const endpoint = address.match(/\/(chat\/completions|responses)$/)?.[1];
  const base = endpoint ? address.slice(0, -endpoint.length - 1) : address;
  if (type === 'compatible' && endpoint) $('modelProtocol').value = endpoint === 'responses' ? 'openai/responses' : 'openai/chat_completions';
  $('modelProtocolLabel').hidden = type === 'ollama';
  $('modelProtocol').disabled = type === 'ollama' || (type === 'compatible' && !!endpoint);
  const sameTarget = modelEditorRecord?.type === type && (type !== 'compatible' || modelEditorRecord.base === base);
  const hasKey = sameTarget && modelEditorRecord.hasKey;
  $('modelBaseLabel').hidden = type !== 'compatible';
  $('modelBase').disabled = type !== 'compatible';
  $('modelBase').required = type === 'compatible';
  $('modelKeyLabel').hidden = type === 'ollama';
  $('modelKey').disabled = type === 'ollama';
  $('modelKey').placeholder = hasKey ? '已安全保存，留空则保留' : type === 'compatible' ? '无 Key 的服务可留空' : '输入 API Key';
  $('modelClearKeyLabel').hidden = !(hasKey && type === 'compatible');
  if ($('modelClearKeyLabel').hidden) $('modelClearKey').checked = false;
  $('modelTypeHint').textContent = type === 'ollama' ? '连接本机 127.0.0.1:11434。请先安装模型并关闭 Ollama 云功能。'
    : type === 'openai' ? '使用 OpenAI 官方 API；不使用 ChatGPT 或 Codex 的登录凭据。'
      : '按平台文档选择接口协议。可填写 HTTPS 基础地址（通常包含 /v1），也可粘贴完整接口地址，应用会识别协议。';
}

function editSummaryModel(record = null) {
  if (modelSettingsBusy) return;
  const form = $('modelEditor'); form.reset();
  modelEditorRecord = record;
  $('modelEditorTitle').textContent = record ? '编辑连接' : '新增连接';
  $('modelName').value = record?.name || '';
  $('modelType').value = record?.type || 'openai';
  $('modelId').value = record?.model || '';
  $('modelProtocol').value = record?.remote ? record.protocol : 'openai/responses';
  $('modelBase').value = record?.type === 'compatible' ? record.base : '';
  $('modelCatalog').replaceChildren();
  $('modelEditorNote').textContent = '';
  syncModelEditor();
  highlightEditingModelRow();
  form.hidden = false;
  form.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  $('modelName').focus();
}

function renderModelSettings(result) {
  latestModelResult = result;
  const list = $('summaryModelList'), note = $('modelListNote');
  list.replaceChildren();
  if (!result.ok) { note.textContent = result.error || '无法读取模型配置。'; return; }
  note.textContent = result.models.length ? '' : '尚未配置模型。点击上方「新增连接」并通过测试后，即可用于会话摘要。';
  const badge = (text, tone) => {
    const el = document.createElement('span');
    el.className = 'model-badge';
    if (tone) el.dataset.tone = tone;
    el.textContent = text;
    return el;
  };
  for (const record of result.models) {
    const item = document.createElement('li');
    item.dataset.modelId = record.id;
    item.classList?.toggle?.('is-editing', !!modelEditorRecord?.id && modelEditorRecord.id === record.id);
    const info = document.createElement('div'), heading = document.createElement('div'), meta = document.createElement('p'), actions = document.createElement('div');
    info.className = 'model-record-info';
    heading.className = 'model-record-head';
    const name = document.createElement('strong');
    name.textContent = record.name;
    heading.append(name);
    if (record.id === result.defaultId) heading.append(badge('默认模型', 'accent'));
    heading.append(badge(record.tested ? '已验证' : '未测试', record.tested ? 'ok' : 'warn'));
    heading.append(badge(record.remote ? '外部 API' : '本机'));

    meta.className = 'hint model-record-meta';
    const modelCode = document.createElement('code');
    modelCode.textContent = record.model;
    meta.append(modelCode);
    const detail = [record.remote ? record.protocol : null, record.remote ? new URL(record.base).host : 'Ollama 127.0.0.1'].filter(Boolean).join(' · ');
    if (detail) {
      const detailSpan = document.createElement('span');
      detailSpan.textContent = detail;
      meta.append(detailSpan);
    }
    info.append(heading, meta);
    actions.className = 'model-record-actions';
    const button = (label, handler, cls = '') => {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = cls;
      el.textContent = label;
      el.onclick = handler;
      actions.append(el);
    };
    if (record.tested && record.id !== result.defaultId) button('设为默认', () => void doModelSetting(() => window.bridge.defaultSummaryModel(record.id), '已更新默认模型。', note));
    button('编辑', () => editSummaryModel(record));
    button('删除', async () => {
      if (!modelSettingsBusy && await confirmAction({ title: '删除模型连接', message: `删除「${record.name}」的连接和已保存的 Key？`, confirmText: '删除', danger: true })) void doModelSetting(() => window.bridge.deleteSummaryModel(record.id), '连接已删除。', note);
    }, 'danger');
    item.append(info, actions); list.append(item);
  }
  void refreshStorageAiSettings();
}

async function refreshStorageAiSettings(input) {
  if(!window.bridge.storageAiSettings)return;
  const note=$('storageAiNote');
  try{
    const r=await window.bridge.storageAiSettings(input);
    if(!r.ok){note.textContent=r.error||'无法读取能力配置。';return;}
    const rules=$('storageAiRules');
    rules.replaceChildren(new Option('未配置',''),...r.models.map(m=>new Option(`${m.name} · ${m.remote?'外部服务':'本机 Ollama'}`,m.id)));
    rules.value=r.models.some(m=>m.id===r.config.rules)?r.config.rules:'';
    const advice=$('storageAiAdvice');
    advice.replaceChildren(new Option('未配置',''),...r.models.map(m=>new Option(`${m.name} · ${m.remote?'外部服务':'本机 Ollama'}`,m.id)));
    advice.value=r.models.some(m=>m.id===r.config.advice)?r.config.advice:'';
    $('storageAiImages').value=r.config.images;
    $('storageAiOcr').value=r.config.ocr;
    if(input)note.textContent='已保存 AI 能力配置。';
  }catch{note.textContent='无法读取能力配置。';}
}

async function refreshModelSettings() {
  try { renderModelSettings(await window.bridge.summaryModels()); }
  catch { $('modelListNote').textContent = '无法读取摘要模型。'; }
}

async function doModelSetting(action, done, note = $('modelEditorNote')) {
  if (modelSettingsBusy) return;
  modelSettingsBusy = true;
  const editor = $('modelEditor');
  const enabled = [...editor.elements].filter((el) => !el.disabled);
  for (const el of enabled) el.disabled = true;
  try {
    const result = await action();
    if (!result.ok) { note.textContent = result.error; return; }
    if (result.record) {
      modelEditorRecord = result.record;
      $('modelKey').value = '';
      if (result.record.type === 'compatible') $('modelBase').value = result.record.base;
      $('modelClearKey').checked = false;
      $('modelEditorTitle').textContent = '编辑连接';
    }
    if (result.models) renderModelSettings(result);
    if (result.names) {
      $('modelCatalog').replaceChildren(...result.names.map((id) => new Option(id, id)));
      if (result.names.length === 1 && !$('modelId').value) $('modelId').value = result.names[0];
      done = result.names.length ? `找到 ${result.names.length} 个模型，可在模型 ID 输入框选择。` : '未返回模型列表，请手动填写。';
    }
    note.textContent = done;
  } catch { note.textContent = '操作失败，请稍后重试。'; }
  finally { for (const el of enabled) el.disabled = false; modelSettingsBusy = false; syncModelEditor(); }
}

function bindModelSettings() {
  const form = $('modelEditor'), note = $('modelEditorNote');
  const values = () => ({ id: modelEditorRecord?.id, name: $('modelName').value, type: $('modelType').value,
    base: $('modelBase').value, protocol: $('modelProtocol').value, key: $('modelKey').value, model: $('modelId').value, clearKey: $('modelClearKey').checked });
  document.querySelector('[data-setting="models"]').addEventListener('click', () => void refreshModelSettings());
  $('storageAiForm').onsubmit=(e)=>{e.preventDefault();void refreshStorageAiSettings({rules:$('storageAiRules').value,advice:$('storageAiAdvice').value,images:$('storageAiImages').value,ocr:$('storageAiOcr').value});};
  $('btnNewSummaryModel').onclick = () => editSummaryModel();
  $('btnCloseModelEditor').onclick = () => { form.hidden = true; form.reset(); modelEditorRecord = null; highlightEditingModelRow(); };
  $('modelBase').oninput = syncModelEditor;
  $('modelType').onchange = () => {
    $('modelProtocol').value = $('modelType').value === 'openai' ? 'openai/responses' : 'openai/chat_completions';
    $('modelKey').value = '';
    $('modelCatalog').replaceChildren();
    syncModelEditor();
  };
  form.onsubmit = (e) => { e.preventDefault(); const input = values(); void doModelSetting(() => window.bridge.saveSummaryModel(input), '连接已保存。修改连接后需重新测试。'); };
  $('btnModelCatalog').onclick = () => { if (modelSettingsBusy) return; const input = values(); note.textContent = '正在读取模型列表…'; void doModelSetting(() => window.bridge.catalogSummaryModels(input), '模型列表已更新。'); };
  $('btnTestSummaryModel').onclick = () => {
    if (modelSettingsBusy || !form.reportValidity()) return;
    const input = values();
    note.textContent = '正在用虚构对话测试模型，不会读取你的聊天。';
    void doModelSetting(() => window.bridge.testSummaryModel(input), '测试通过，连接已保存。');
  };
}
