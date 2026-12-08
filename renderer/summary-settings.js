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

function renderFailoverOverview(result) {
  const models = Array.isArray(result?.models) ? result.models : [];
  const defaultId = result?.defaultId || '';
  const fallbackId = result?.fallbackId || '';
  const policy = result?.policy || { autoFailover: true, lowReasoning: true };
  const routing = result?.routing || { assistantModelId: '', summaryModelId: '' };

  const primary = models.find((m) => m.id === defaultId) || null;
  const backup = models.find((m) => m.id === fallbackId && m.id !== defaultId) || null;
  const hostOf = (rec) => {
    if (!rec) return '';
    if (!rec.remote) return 'Ollama · 127.0.0.1';
    try { return `${rec.protocol || ''} · ${new URL(rec.base).host}`; } catch { return rec.protocol || '外部 API'; }
  };

  if ($('aiPrimaryName')) {
    $('aiPrimaryName').textContent = primary ? primary.name : '尚未设置主模型';
    $('aiPrimaryMeta').textContent = primary ? `${primary.model} · ${hostOf(primary)}` : '请在下方测试并选择一个默认主模型';
    const ps = $('aiPrimaryStatus');
    if (ps) {
      ps.textContent = primary ? (primary.tested ? '已验证' : '待验证') : '未配置';
      ps.dataset.tone = primary ? (primary.tested ? 'ok' : 'warn') : '';
    }
  }
  if ($('aiBackupName')) {
    $('aiBackupName').textContent = backup ? backup.name : '暂未指定备用模型';
    $('aiBackupMeta').textContent = backup ? `${backup.model} · ${hostOf(backup)}` : '建议选另一渠道或本机 Ollama 兜底';
    const bs = $('aiBackupStatus');
    if (bs) {
      bs.textContent = backup ? (backup.tested ? '已就绪' : '待验证') : '未设置';
      bs.dataset.tone = backup ? (backup.tested ? 'ok' : 'warn') : '';
    }
  }
  if ($('aiBackupSelect')) {
    const candidates = models.filter((m) => m.tested && m.id !== defaultId);
    $('aiBackupSelect').replaceChildren(
      new Option(candidates.length ? '不启用备用模型' : '暂无可用备用（需先测试第2个连接）', ''),
      ...candidates.map((m) => new Option(`${m.name} (${m.model})`, m.id)),
    );
    $('aiBackupSelect').value = backup && backup.tested ? backup.id : '';
    $('aiBackupSelect').disabled = !candidates.length;
  }
  if ($('chkAiAutoFailover')) {
    $('chkAiAutoFailover').checked = policy.autoFailover !== false;
  }
  if ($('btnVerifyFailoverChain')) {
    $('btnVerifyFailoverChain').disabled = !primary && !backup;
  }

  const populateSceneSelect = (el, selectedId) => {
    if (!el) return;
    const testedModels = models.filter((m) => m.tested);
    el.replaceChildren(
      new Option(primary ? `跟随默认链路（${primary.name}${backup ? ` → ${backup.name}` : ''}）` : '跟随默认主模型', ''),
      ...testedModels.map((m) => new Option(`${m.name} · ${m.model}`, m.id)),
    );
    el.value = testedModels.some((m) => m.id === selectedId) ? selectedId : '';
  };
  populateSceneSelect($('aiRouteAssistant'), routing.assistantModelId || '');
  populateSceneSelect($('aiRouteSummary'), routing.summaryModelId || '');
  if ($('chkAiLowReasoning')) {
    $('chkAiLowReasoning').checked = policy.lowReasoning !== false;
  }
}

function renderModelSettings(result) {
  latestModelResult = result;
  const list = $('summaryModelList'), note = $('modelListNote');
  list.replaceChildren();
  renderFailoverOverview(result);
  if (!result.ok) { note.textContent = result.error || '无法读取模型配置。'; return; }
  note.textContent = result.models.length ? '' : '尚未配置模型。点击上方「新增连接」并通过测试后，即可用于会话摘要。';
  const badge = (text, tone) => {
    const el = document.createElement('span');
    el.className = 'model-badge';
    if (tone) el.dataset.tone = tone;
    el.textContent = text;
    return el;
  };
  const fallbackId = result.fallbackId || '';
  for (const record of result.models) {
    const isDefault = record.id === result.defaultId;
    const isFallback = !!fallbackId && record.id === fallbackId && !isDefault;
    const item = document.createElement('li');
    item.dataset.modelId = record.id;
    item.classList?.toggle?.('is-default-card', isDefault);
    item.classList?.toggle?.('is-fallback-card', isFallback);
    item.classList?.toggle?.('is-editing', !!modelEditorRecord?.id && modelEditorRecord.id === record.id);
    const info = document.createElement('div'), heading = document.createElement('div'), meta = document.createElement('p'), actions = document.createElement('div');
    info.className = 'model-record-info';
    heading.className = 'model-record-head';
    const name = document.createElement('strong');
    name.textContent = record.name;
    heading.append(name);
    if (isDefault) heading.append(badge('主用', 'accent'));
    if (isFallback) heading.append(badge('容灾备用', 'shield'));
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
    if (record.tested && !isDefault) button('设为主用', () => void doModelSetting(() => window.bridge.defaultSummaryModel(record.id), '已更新默认主模型。', note));
    if (record.tested && !isDefault && window.bridge?.fallbackSummaryModel) {
      button(isFallback ? '取消备用' : '设为备用', () => void doModelSetting(
        () => window.bridge.fallbackSummaryModel(isFallback ? '' : record.id),
        isFallback ? '已移除备用模型绑定。' : '已设为容灾备用模型。',
        note,
      ));
    }
    if (window.bridge?.testSavedSummaryModel) {
      button('测试', () => {
        note.textContent = `正在验证「${record.name}」连通性…`;
        void doModelSetting(() => window.bridge.testSavedSummaryModel(record.id), `「${record.name}」连接验证通过。`, note);
      });
    }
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
  $('storageAiForm').onsubmit = async (e) => {
    e.preventDefault();
    await refreshStorageAiSettings({
      rules: $('storageAiRules').value,
      advice: $('storageAiAdvice').value,
      images: $('storageAiImages').value,
      ocr: $('storageAiOcr').value,
    });
    if (window.bridge?.saveAiPolicy && ($('aiRouteAssistant') || $('aiRouteSummary') || $('chkAiLowReasoning'))) {
      await doModelSetting(
        () => window.bridge.saveAiPolicy({
          assistantModelId: $('aiRouteAssistant')?.value || '',
          summaryModelId: $('aiRouteSummary')?.value || '',
          lowReasoning: $('chkAiLowReasoning') ? $('chkAiLowReasoning').checked : true,
        }),
        '已保存 AI 能力与场景分配配置。',
        $('storageAiNote'),
      );
    }
  };
  if ($('aiBackupSelect')) {
    $('aiBackupSelect').onchange = () => {
      if (!window.bridge?.fallbackSummaryModel) return;
      const val = $('aiBackupSelect').value;
      void doModelSetting(
        () => window.bridge.fallbackSummaryModel(val),
        val ? '已更新容灾备用模型。' : '已取消备用模型。',
        $('aiChainNote') || $('modelListNote'),
      );
    };
  }
  if ($('chkAiAutoFailover')) {
    $('chkAiAutoFailover').onchange = () => {
      if (!window.bridge?.saveAiPolicy) return;
      const enabled = $('chkAiAutoFailover').checked;
      void doModelSetting(
        () => window.bridge.saveAiPolicy({ autoFailover: enabled }),
        enabled ? '已启用异常自动切备与熔断保护。' : '已关闭自动容灾切换。',
        $('aiChainNote') || $('modelListNote'),
      );
    };
  }
  if ($('btnVerifyFailoverChain')) {
    $('btnVerifyFailoverChain').onclick = async () => {
      if (modelSettingsBusy || !window.bridge?.testSavedSummaryModel) return;
      const chainNote = $('aiChainNote') || $('modelListNote');
      const models = latestModelResult?.models || [];
      const primary = models.find((m) => m.id === latestModelResult?.defaultId);
      const backup = models.find((m) => m.id === latestModelResult?.fallbackId && m.id !== primary?.id);
      if (!primary && !backup) { chainNote.textContent = '请先配置主模型或备用模型。'; return; }
      const targets = [primary ? { label: '主力模型', rec: primary } : null, backup ? { label: '备用模型', rec: backup } : null].filter(Boolean);
      const results = [];
      for (const item of targets) {
        chainNote.textContent = `正在验证${item.label}「${item.rec.name}」…`;
        const res = await window.bridge.testSavedSummaryModel(item.rec.id).catch((err) => ({ ok: false, error: err?.message || '验证失败' }));
        if (res?.models) renderModelSettings(res);
        results.push(`${item.label}「${item.rec.name}」${res?.ok ? '✓ 正常' : `✕ ${res?.error || '失败'}`}`);
      }
      chainNote.textContent = `链路自检完成：${results.join(' ｜ ')}`;
    };
  }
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
