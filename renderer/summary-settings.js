'use strict';

let modelEditorRecord = null, modelSettingsBusy = false, latestModelResult = null, detectedAgentsCache = null;

const AGENT_LABELS = {
  codex: 'Codex CLI',
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
  custom: '自定义 Agent CLI',
};

function isLoopbackHttpUrl(address) {
  try {
    const parsed = new URL(address);
    return parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isPlainHttpUrl(address) {
  return typeof address === 'string' && /^http:\/\//i.test(address.trim());
}

function formatModelHost(rec) {
  if (!rec) return '';
  if (!rec.remote) return 'Ollama · 127.0.0.1';
  if (rec.type === 'agent') return `本地 Agent · ${AGENT_LABELS[rec.agentKind] || rec.agentKind || 'CLI'}`;
  try {
    const u = new URL(rec.base);
    return `${rec.protocol || ''} · ${u.host}${u.protocol === 'http:' ? ' · HTTP 明文' : ''}`;
  } catch {
    return rec.protocol || '外部 API';
  }
}

async function detectLocalAgents(force = false) {
  if (!window.bridge?.discoverSummaryAgents) return [];
  if (detectedAgentsCache && !force) return detectedAgentsCache;
  try {
    const reply = await window.bridge.discoverSummaryAgents();
    if (reply?.ok && Array.isArray(reply.agents)) {
      detectedAgentsCache = reply.agents;
      if ($('modelAgentKind')?.children?.length) {
        const currentKind = $('modelAgentKind').value;
        for (const opt of $('modelAgentKind').children) {
          const hit = reply.agents.find((a) => a.kind === opt.value);
          if (hit) opt.text = `${AGENT_LABELS[hit.kind] || hit.label} (${hit.available ? '已安装' : '未检测到'})`;
        }
        $('modelAgentKind').value = currentKind;
      }
      if ($('modelType')?.value === 'agent') syncModelEditor();
      return detectedAgentsCache;
    }
  } catch {}
  return detectedAgentsCache || [];
}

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
  const endpoint = address.match(/\/(chat\/completions|responses|messages)$/)?.[1];
  const base = endpoint ? address.slice(0, -endpoint.length - 1) : address;
  const isAgent = type === 'agent';
  const agentKind = $('modelAgentKind')?.value || 'codex';
  const anthropic = $('modelAnthropicProtocol');
  if (anthropic) anthropic.hidden = anthropic.disabled = type !== 'compatible';
  if (type === 'compatible' && endpoint) $('modelProtocol').value = endpoint === 'messages' ? 'anthropic/messages' : endpoint === 'responses' ? 'openai/responses' : 'openai/chat_completions';
  if (type === 'openai' && $('modelProtocol').value === 'anthropic/messages') $('modelProtocol').value = 'openai/responses';
  $('modelProtocolLabel').hidden = type === 'ollama' || isAgent;
  $('modelProtocol').disabled = type === 'ollama' || isAgent || (type === 'compatible' && !!endpoint);
  const sameTarget = modelEditorRecord?.type === type && (type !== 'compatible' || modelEditorRecord.base === base);
  const hasKey = sameTarget && modelEditorRecord.hasKey;
  $('modelBaseLabel').hidden = type !== 'compatible';
  $('modelBase').disabled = type !== 'compatible';
  $('modelBase').required = type === 'compatible';
  $('modelKeyLabel').hidden = type === 'ollama' || isAgent;
  $('modelKey').disabled = type === 'ollama' || isAgent;
  $('modelKey').placeholder = hasKey ? '已安全保存，留空则保留' : type === 'compatible' ? '无 Key 的服务可留空' : '输入 API Key';
  $('modelClearKeyLabel').hidden = !(hasKey && type === 'compatible');
  if ($('modelClearKeyLabel').hidden) $('modelClearKey').checked = false;

  if ($('modelAgentFields')) {
    $('modelAgentFields').hidden = !isAgent;
    if ($('modelAgentKind')) $('modelAgentKind').disabled = !isAgent;
    if ($('modelAgentCommand')) {
      $('modelAgentCommand').disabled = !isAgent;
      $('modelAgentCommand').required = isAgent && agentKind === 'custom';
      const detected = detectedAgentsCache?.find((a) => a.kind === agentKind);
      $('modelAgentCommand').placeholder = agentKind === 'custom'
        ? '必填：命令名或完整可执行文件路径'
        : detected?.path ? `已探测：${detected.path}（留空则自动调用）` : `留空将自动查找 ${agentKind}（也可填完整路径）`;
    }
    if ($('modelAgentArgsLabel')) $('modelAgentArgsLabel').hidden = !isAgent || agentKind !== 'custom';
    if ($('modelAgentArgs')) $('modelAgentArgs').disabled = !isAgent || agentKind !== 'custom';
    if ($('modelAgentDetectStatus')) {
      const detected = detectedAgentsCache?.find((a) => a.kind === agentKind);
      $('modelAgentDetectStatus').textContent = !isAgent ? '' : agentKind === 'custom'
        ? '自定义 CLI：将以只读空临时目录作工作区，通过 stdin 传入提示并读取 stdout（不使用 Shell）。'
        : detected
          ? (detected.available ? `已找到：${detected.path}。请测试连接以验证可用性。` : `未在常见 PATH 中检测到「${agentKind}」，请先安装或手动指定完整路径。`)
          : '点击「探测本机」检查本机 Codex / Claude / Gemini 安装状态。';
    }
  }
  if (isAgent && $('modelId')) {
    $('modelId').placeholder = '填 default 使用 CLI 默认模型，或点右侧查看常用模型';
    if (!$('modelId').value.trim()) $('modelId').value = 'default';
  } else if ($('modelId')) {
    $('modelId').placeholder = '填写服务端模型 ID';
  }

  let hintTone = '';
  let hintText = '';
  if (type === 'ollama') {
    hintText = '连接本机 127.0.0.1:11434。请先安装模型并关闭 Ollama 云功能。';
  } else if (type === 'openai') {
    hintText = '使用 OpenAI 官方 API；不使用 ChatGPT 或 Codex 的登录凭据。';
  } else if (isAgent) {
    hintText = '调用本机 Agent CLI（只读空目录、禁用文件写入工具），复用本机终端登录态；推理仍在对应模型云端完成。';
  } else if (isPlainHttpUrl(address)) {
    if (isLoopbackHttpUrl(address)) {
      hintText = '当前为本机 HTTP 中转地址，可直接保存并测试；若为远程节点，请确保处于可信内网。';
    } else {
      hintTone = 'warn';
      hintText = '提醒：当前配置使用 HTTP 明文地址，API Key 与聊天内容将未加密传输，仅建议用于可信内网或本地 Token 中转服务。';
    }
  } else {
    hintText = '基础地址保留服务版本路径（如 /v1）；粘贴以 /chat/completions、/responses 或 /messages 结尾的完整接口地址时会自动识别协议。';
  }
  $('modelTypeHint').textContent = hintText;
  if ($('modelTypeHint').dataset) {
    if (hintTone) $('modelTypeHint').dataset.tone = hintTone;
    else delete $('modelTypeHint').dataset.tone;
  }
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
  if ($('modelAgentKind')) $('modelAgentKind').value = record?.type === 'agent' ? (record.agentKind || 'codex') : 'codex';
  if ($('modelAgentCommand')) $('modelAgentCommand').value = record?.type === 'agent' ? (record.agentCommand || '') : '';
  if ($('modelAgentArgs')) $('modelAgentArgs').value = record?.type === 'agent' ? (record.agentArgs || '') : '';
  $('modelCatalog').replaceChildren();
  $('modelEditorNote').textContent = '';
  syncModelEditor();
  if ($('modelType').value === 'agent') void detectLocalAgents();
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
  const hostOf = (rec) => formatModelHost(rec);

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
  if ($('btnRefreshAiTelemetry')) {
    $('btnRefreshAiTelemetry').onclick = () => void refreshAiTelemetry();
  }
  if ($('btnResetAiTelemetry')) {
    $('btnResetAiTelemetry').onclick = async () => {
      if (!window.bridge?.summaryTelemetryReset) return;
      await window.bridge.summaryTelemetryReset().catch(() => null);
      void refreshAiTelemetry();
    };
  }
  document.querySelectorAll?.('[data-models-tab]')?.forEach((btn) => {
    btn.onclick = () => switchModelsSubtab(btn.dataset.modelsTab);
  });
  document.querySelectorAll?.('[data-telemetry-range]')?.forEach((btn) => {
    btn.onclick = () => {
      telemetryRange = btn.dataset.telemetryRange || '7d';
      document.querySelectorAll?.('[data-telemetry-range]')?.forEach((b) => {
        const active = b === btn;
        b.classList?.toggle('is-active', active);
        b.setAttribute?.('aria-pressed', String(active));
      });
      void refreshAiTelemetry();
    };
  });
  document.querySelectorAll?.('[data-telemetry-metric]')?.forEach((btn) => {
    btn.onclick = () => {
      telemetryMetric = btn.dataset.telemetryMetric || 'calls';
      document.querySelectorAll?.('[data-telemetry-metric]')?.forEach((b) => {
        const active = b === btn;
        b.classList?.toggle('is-active', active);
        b.setAttribute?.('aria-pressed', String(active));
      });
      if (latestTelemetryData) renderTelemetryTrendChart(latestTelemetryData);
    };
  });
  document.querySelectorAll?.('[data-telemetry-pie]')?.forEach((btn) => {
    btn.onclick = () => {
      telemetryPieDim = btn.dataset.telemetryPie || 'scene';
      document.querySelectorAll?.('[data-telemetry-pie]')?.forEach((b) => {
        const active = b === btn;
        b.classList?.toggle('is-active', active);
        b.setAttribute?.('aria-pressed', String(active));
      });
      if (latestTelemetryData) renderTelemetryPieChart(latestTelemetryData);
    };
  });
  document.querySelectorAll?.('[data-telemetry-ev-filter]')?.forEach((btn) => {
    btn.onclick = () => {
      telemetryEventFilter = btn.dataset.telemetryEvFilter || 'all';
      document.querySelectorAll?.('[data-telemetry-ev-filter]')?.forEach((b) => {
        const active = b === btn;
        b.classList?.toggle('is-active', active);
        b.setAttribute?.('aria-pressed', String(active));
      });
      if (latestTelemetryData) renderTelemetryEvents(latestTelemetryData);
    };
  });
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
  if ($('chkAiVoiceCloudFallback')) {
    $('chkAiVoiceCloudFallback').checked = policy.allowVoiceCloudFallback === true;
  }
}

let latestTelemetryData = null;
let telemetryRange = '7d';
let telemetryMetric = 'calls';
let telemetryPieDim = 'scene';
let telemetryEventFilter = 'all';
const TELEMETRY_COLORS = ['#2563eb', '#059669', '#d97706', '#7c3aed', '#db2777', '#0891b2', '#64748b'];

function switchModelsSubtab(tab = 'config') {
  const safeTab = tab === 'telemetry' ? 'telemetry' : 'config';
  document.querySelectorAll?.('[data-models-tab]')?.forEach((btn) => {
    const active = btn.dataset.modelsTab === safeTab;
    btn.classList?.toggle('is-active', active);
    btn.setAttribute?.('aria-selected', String(active));
  });
  document.querySelectorAll?.('[data-models-panel]')?.forEach((panel) => {
    panel.hidden = panel.dataset.modelsPanel !== safeTab;
  });
  if (safeTab === 'telemetry') void refreshAiTelemetry();
}

function fmtCompactNum(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 10_000) return `${(v / 1000).toFixed(1)}K`;
  return v.toLocaleString('zh-CN');
}

function renderTelemetryTrendChart(data) {
  const svg = $('telemetryTrendSvg');
  const tip = $('telemetryTrendTooltip');
  const cap = $('telemetryTrendCaption');
  if (!svg || typeof document.createElementNS !== 'function') return;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const series = Array.isArray(data?.series) ? data.series : [];
  if (cap) {
    cap.textContent = data?.range === 'today' ? '按小时追踪今日 AI 调用、Token 消耗与耗时走势' : '按日追踪调用次数、Token 消耗与平均响应耗时走势';
  }
  svg.replaceChildren();
  if (tip) tip.hidden = true;
  if (!series.length) return;

  const W = 560, H = 196, padL = 42, padR = 14, padT = 16, padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const metric = telemetryMetric;
  const primaryVals = series.map((pt) => metric === 'tokens' ? pt.tokens : metric === 'latency' ? pt.avgDurationMs : pt.calls);
  const secondaryVals = series.map((pt) => metric === 'calls' ? (pt.failedCalls + pt.failovers) : metric === 'tokens' ? pt.outputTokens : 0);
  const maxVal = Math.max(metric === 'latency' ? 200 : 4, ...primaryVals, ...secondaryVals);
  const yTicks = [0, 0.25, 0.5, 0.75, 1];

  const defs = document.createElementNS(SVG_NS, 'defs');
  const grad = document.createElementNS(SVG_NS, 'linearGradient');
  grad.setAttribute('id', 'telemetryAreaGrad');
  grad.setAttribute('x1', '0'); grad.setAttribute('y1', '0');
  grad.setAttribute('x2', '0'); grad.setAttribute('y2', '1');
  const s1 = document.createElementNS(SVG_NS, 'stop');
  s1.setAttribute('offset', '0%'); s1.setAttribute('stop-color', metric === 'tokens' ? '#059669' : metric === 'latency' ? '#7c3aed' : '#2563eb');
  s1.setAttribute('stop-opacity', '0.26');
  const s2 = document.createElementNS(SVG_NS, 'stop');
  s2.setAttribute('offset', '100%'); s2.setAttribute('stop-color', metric === 'tokens' ? '#059669' : metric === 'latency' ? '#7c3aed' : '#2563eb');
  s2.setAttribute('stop-opacity', '0.02');
  grad.append(s1, s2);
  defs.appendChild(grad);
  svg.appendChild(defs);

  const lineColor = metric === 'tokens' ? '#059669' : metric === 'latency' ? '#7c3aed' : '#2563eb';
  for (const r of yTicks) {
    const y = padT + plotH * (1 - r);
    const gl = document.createElementNS(SVG_NS, 'line');
    gl.setAttribute('x1', String(padL)); gl.setAttribute('x2', String(W - padR));
    gl.setAttribute('y1', y.toFixed(1)); gl.setAttribute('y2', y.toFixed(1));
    gl.setAttribute('stroke', 'currentColor'); gl.setAttribute('stroke-opacity', '0.09');
    gl.setAttribute('stroke-dasharray', r === 0 ? '0' : '3 3');
    svg.appendChild(gl);
    const lbl = document.createElementNS(SVG_NS, 'text');
    lbl.setAttribute('x', String(padL - 6)); lbl.setAttribute('y', (y + 3.5).toFixed(1));
    lbl.setAttribute('text-anchor', 'end'); lbl.setAttribute('fill', 'currentColor');
    lbl.setAttribute('fill-opacity', '0.55'); lbl.setAttribute('font-size', '10');
    lbl.textContent = fmtCompactNum(Math.round(maxVal * r));
    svg.appendChild(lbl);
  }

  const pts = series.map((pt, i) => {
    const x = padL + (series.length === 1 ? plotW / 2 : (i / (series.length - 1)) * plotW);
    const y = padT + plotH - (primaryVals[i] / maxVal) * plotH;
    const y2 = padT + plotH - (secondaryVals[i] / maxVal) * plotH;
    return { x, y, y2, pt, i };
  });

  if (pts.length > 1) {
    let areaD = `M ${pts[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    let lineD = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1], cur = pts[i];
      const cx = ((prev.x + cur.x) / 2).toFixed(1);
      const seg = ` C ${cx} ${prev.y.toFixed(1)}, ${cx} ${cur.y.toFixed(1)}, ${cur.x.toFixed(1)} ${cur.y.toFixed(1)}`;
      areaD += seg;
      lineD += seg;
    }
    areaD += ` L ${pts[pts.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;
    const areaPath = document.createElementNS(SVG_NS, 'path');
    areaPath.setAttribute('d', areaD);
    areaPath.setAttribute('fill', 'url(#telemetryAreaGrad)');
    svg.appendChild(areaPath);

    const linePath = document.createElementNS(SVG_NS, 'path');
    linePath.setAttribute('d', lineD);
    linePath.setAttribute('fill', 'none');
    linePath.setAttribute('stroke', lineColor);
    linePath.setAttribute('stroke-width', '2.2');
    linePath.setAttribute('stroke-linecap', 'round');
    svg.appendChild(linePath);

    if (metric === 'calls' && secondaryVals.some((v) => v > 0)) {
      const secD = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y2.toFixed(1)}`).join(' ');
      const secPath = document.createElementNS(SVG_NS, 'path');
      secPath.setAttribute('d', secD);
      secPath.setAttribute('fill', 'none');
      secPath.setAttribute('stroke', '#d97706');
      secPath.setAttribute('stroke-width', '1.6');
      secPath.setAttribute('stroke-dasharray', '4 3');
      svg.appendChild(secPath);
    }
  }

  const step = Math.max(1, Math.ceil(series.length / 7));
  for (const p of pts) {
    if (p.i % step === 0 || p.i === pts.length - 1) {
      const xl = document.createElementNS(SVG_NS, 'text');
      xl.setAttribute('x', p.x.toFixed(1)); xl.setAttribute('y', String(H - 6));
      xl.setAttribute('text-anchor', 'middle'); xl.setAttribute('fill', 'currentColor');
      xl.setAttribute('fill-opacity', '0.58'); xl.setAttribute('font-size', '10');
      xl.textContent = p.pt.label;
      svg.appendChild(xl);
    }
    const dot = document.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('cx', p.x.toFixed(1)); dot.setAttribute('cy', p.y.toFixed(1));
    dot.setAttribute('r', primaryVals[p.i] > 0 ? '3.2' : '2');
    dot.setAttribute('fill', lineColor);
    svg.appendChild(dot);

    const hit = document.createElementNS(SVG_NS, 'circle');
    hit.setAttribute('cx', p.x.toFixed(1)); hit.setAttribute('cy', p.y.toFixed(1));
    hit.setAttribute('r', '10'); hit.setAttribute('fill', 'transparent'); hit.style.cursor = 'pointer';
    hit.onmouseenter = () => {
      if (!tip) return;
      tip.textContent = metric === 'tokens'
        ? `${p.pt.label} · 总 ${fmtCompactNum(p.pt.tokens)} tok（入 ${fmtCompactNum(p.pt.inputTokens)} / 出 ${fmtCompactNum(p.pt.outputTokens)}）`
        : metric === 'latency'
          ? `${p.pt.label} · 平均 ${p.pt.avgDurationMs} ms（${p.pt.calls} 次）`
          : `${p.pt.label} · ${p.pt.calls} 次调用（失败 ${p.pt.failedCalls} · 切备 ${p.pt.failovers}）`;
      tip.style.left = `${Math.min(78, Math.max(6, (p.x / W) * 100 - 15))}%`;
      tip.hidden = false;
    };
    hit.onmouseleave = () => { if (tip) tip.hidden = true; };
    svg.appendChild(hit);
  }
}

function renderTelemetryPieChart(data) {
  const svg = $('telemetryPieSvg');
  const legend = $('telemetryPieLegend');
  const totalEl = $('telemetryPieTotal');
  const labelEl = $('telemetryPieLabel');
  if (!svg || !legend || typeof document.createElementNS !== 'function') return;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  let entries = [];
  let centerTitle = '总调用';
  let centerVal = Number(data?.totalCalls || 0);

  if (telemetryPieDim === 'model') {
    entries = (data?.byModel || []).slice(0, 6).map((m, idx) => ({
      label: m.name || m.id,
      value: Number(m.calls || 0),
      extra: `${fmtCompactNum(m.tokens)} tok`,
      color: TELEMETRY_COLORS[idx % TELEMETRY_COLORS.length],
    }));
    centerTitle = '模型调用';
  } else if (telemetryPieDim === 'status') {
    const directOk = Math.max(0, Number(data?.successCalls || 0) - Number(data?.failoverCount || 0));
    const failovers = Number(data?.failoverCount || 0);
    const failed = Number(data?.failedCalls || 0);
    entries = [
      { label: '主力直通成功', value: directOk, extra: '', color: '#059669' },
      { label: '容灾切备成功', value: failovers, extra: '', color: '#d97706' },
      { label: '调用失败', value: failed, extra: '', color: '#dc2626' },
    ].filter((e) => e.value > 0);
    centerTitle = `${data?.successRate ?? 100}% 成功`;
  } else {
    entries = (data?.byScene || []).slice(0, 6).map((s, idx) => ({
      label: s.label || s.key,
      value: Number(s.calls || 0),
      extra: `${fmtCompactNum(s.tokens)} tok`,
      color: TELEMETRY_COLORS[idx % TELEMETRY_COLORS.length],
    }));
    centerTitle = '分场景';
  }

  const sum = entries.reduce((acc, e) => acc + e.value, 0);
  if (totalEl) totalEl.textContent = fmtCompactNum(centerVal);
  if (labelEl) labelEl.textContent = centerTitle;
  svg.replaceChildren();
  const cx = 90, cy = 90, r = 64, strokeW = 24;
  const circ = 2 * Math.PI * r;

  if (!sum) {
    const ring = document.createElementNS(SVG_NS, 'circle');
    ring.setAttribute('cx', String(cx)); ring.setAttribute('cy', String(cy)); ring.setAttribute('r', String(r));
    ring.setAttribute('fill', 'none'); ring.setAttribute('stroke', 'currentColor'); ring.setAttribute('stroke-opacity', '0.1');
    ring.setAttribute('stroke-width', String(strokeW));
    svg.appendChild(ring);
    const emptyLi = document.createElement('li');
    emptyLi.className = 'hint';
    emptyLi.textContent = '当前周期暂无调用分布数据。';
    legend.replaceChildren(emptyLi);
    return;
  }

  let offset = 0;
  for (const seg of entries) {
    const len = (seg.value / sum) * circ;
    const arc = document.createElementNS(SVG_NS, 'circle');
    arc.setAttribute('cx', String(cx)); arc.setAttribute('cy', String(cy)); arc.setAttribute('r', String(r));
    arc.setAttribute('fill', 'none');
    arc.setAttribute('stroke', seg.color);
    arc.setAttribute('stroke-width', String(strokeW));
    arc.setAttribute('stroke-dasharray', `${Math.max(1.5, len - 1.2).toFixed(2)} ${circ.toFixed(2)}`);
    arc.setAttribute('stroke-dashoffset', (-offset).toFixed(2));
    arc.setAttribute('transform', `rotate(-90 ${cx} ${cy})`);
    svg.appendChild(arc);
    offset += len;
  }

  legend.replaceChildren(...entries.map((seg) => {
    const pct = Math.round((seg.value / sum) * 1000) / 10;
    const li = document.createElement('li');
    li.className = 'telemetry-pie-item';
    const dot = document.createElement('span');
    dot.className = 'telemetry-pie-swatch';
    dot.style.background = seg.color;
    const name = document.createElement('span');
    name.className = 'telemetry-pie-name';
    name.textContent = seg.label;
    const val = document.createElement('strong');
    val.textContent = `${pct}% (${seg.value})`;
    li.append(dot, name, val);
    return li;
  }));
}

function renderTelemetryModelBars(data) {
  const el = $('telemetryModelBars');
  if (!el) return;
  const models = Array.isArray(data?.byModel) ? data.byModel : [];
  if (!models.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = '暂无分模型调用数据。';
    el.replaceChildren(p);
    return;
  }
  const maxCalls = Math.max(1, ...models.map((m) => Number(m.calls || 0)));
  el.replaceChildren(...models.slice(0, 8).map((m, idx) => {
    const wrap = document.createElement('div');
    wrap.className = 'telemetry-model-row';
    const head = document.createElement('div');
    head.className = 'telemetry-model-head';
    const name = document.createElement('strong');
    name.textContent = m.name || m.id;
    const meta = document.createElement('span');
    meta.className = 'hint';
    meta.textContent = `${m.calls} 次 · 成功 ${m.successRate ?? 100}% · ${m.avgDurationMs || 0}ms · ~${fmtCompactNum(m.tokens)} tok${m.failoverHits ? ` · 切备 ${m.failoverHits}` : ''}`;
    head.append(name, meta);
    const track = document.createElement('div');
    track.className = 'telemetry-bar-track';
    const fill = document.createElement('div');
    fill.className = 'telemetry-bar-fill';
    fill.style.width = `${Math.max(4, Math.round((Number(m.calls || 0) / maxCalls) * 100))}%`;
    fill.style.background = TELEMETRY_COLORS[idx % TELEMETRY_COLORS.length];
    track.appendChild(fill);
    wrap.append(head, track);
    return wrap;
  }));
}

function renderTelemetryEvents(data) {
  const eventsEl = $('aiTelemetryEvents');
  if (!eventsEl) return;
  const all = Array.isArray(data?.recentEvents) ? data.recentEvents : [];
  const filtered = telemetryEventFilter === 'issues' ? all.filter((ev) => !ev.ok || ev.failedOver) : all;
  if (!filtered.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = telemetryEventFilter === 'issues' ? '当前时间范围未发生异常或容灾切备。' : '暂无调用记录；工作台、摘要或互译调用模型后会实时汇总在这里。';
    eventsEl.replaceChildren(p);
    return;
  }
  eventsEl.replaceChildren(...filtered.slice(0, 12).map((ev) => {
    const row = document.createElement('div');
    row.className = `telemetry-event-row${ev.ok ? '' : ' is-err'}${ev.failedOver ? ' is-failover' : ''}`;
    const timeStr = ev.at ? new Date(ev.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '';
    row.textContent = `${timeStr} [${ev.sceneLabel}] ${ev.modelName}${ev.failedOver ? `（由 ${ev.fromModelName} 容灾切换）` : ''} · ${ev.durationMs}ms · ~${fmtCompactNum(ev.tokens)} tok${ev.ok ? '' : ` · ✕ ${ev.error}`}`;
    return row;
  }));
}

async function refreshAiTelemetry() {
  if (window.aiTelemetryDashboard) return window.aiTelemetryDashboard.refresh();
  if (!window.bridge?.summaryTelemetry || !$('aiTelemetryCard')) return;
  const data = await window.bridge.summaryTelemetry(telemetryRange).catch(() => null);
  if (!data?.ok) return;
  latestTelemetryData = data;
  const fmtNum = (n) => Number(n || 0).toLocaleString('zh-CN');
  if ($('telemetryTotalCalls')) $('telemetryTotalCalls').textContent = fmtCompactNum(data.totalCalls);
  if ($('telemetryTotalSub')) $('telemetryTotalSub').textContent = `成功率 ${data.successRate ?? 100}% · 失败 ${fmtNum(data.failedCalls)} 次`;
  if ($('telemetryTokens')) $('telemetryTokens').textContent = fmtCompactNum(data.estimatedTotalTokens);
  if ($('telemetryTokensSub')) $('telemetryTokensSub').textContent = `输入 ${fmtCompactNum(data.estimatedInputTokens)} · 输出 ${fmtCompactNum(data.estimatedOutputTokens)}`;
  if ($('telemetryAvgMs')) $('telemetryAvgMs').textContent = `${fmtNum(data.avgDurationMs)} ms`;
  if ($('telemetryLatSub')) $('telemetryLatSub').textContent = `P50 ${fmtNum(data.p50DurationMs)} · P95 ${fmtNum(data.p95DurationMs)} ms`;
  if ($('telemetryFailovers')) $('telemetryFailovers').textContent = fmtNum(data.failoverCount);
  if ($('telemetryFailoverSub')) $('telemetryFailoverSub').textContent = `切备率 ${data.failoverRate ?? 0}%`;
  const topModel = data.byModel?.[0];
  if ($('telemetryTopModel')) $('telemetryTopModel').textContent = topModel ? topModel.name : '—';
  if ($('telemetryTopModelSub')) {
    const share = topModel && data.totalCalls ? Math.round((topModel.calls / data.totalCalls) * 100) : 0;
    $('telemetryTopModelSub').textContent = topModel ? `占比 ${share}% · ${fmtNum(topModel.calls)} 次调用` : '暂无调用分布';
  }
  renderTelemetryTrendChart(data);
  renderTelemetryPieChart(data);
  renderTelemetryModelBars(data);
  renderTelemetryEvents(data);
}

function renderModelSettings(result) {
  latestModelResult = result;
  const list = $('summaryModelList'), note = $('modelListNote');
  list.replaceChildren();
  renderFailoverOverview(result);
  void refreshAiTelemetry();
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
    heading.append(badge(record.type === 'agent' ? '本机 Agent' : record.remote ? '外部 API' : '本机'));
    if (record.type === 'compatible' && isPlainHttpUrl(record.base)) heading.append(badge('HTTP 明文', 'warn'));

    meta.className = 'hint model-record-meta';
    const modelCode = document.createElement('code');
    modelCode.textContent = record.model;
    meta.append(modelCode);
    const detail = record.type === 'agent'
      ? [AGENT_LABELS[record.agentKind] || record.agentKind || 'CLI', record.agentCommand || '自动探测'].filter(Boolean).join(' · ')
      : [record.remote ? record.protocol : null, record.remote ? (() => { try { return new URL(record.base).host; } catch { return record.base; } })() : 'Ollama 127.0.0.1'].filter(Boolean).join(' · ');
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
  const values = () => ({
    id: modelEditorRecord?.id,
    name: $('modelName').value,
    type: $('modelType').value,
    base: $('modelBase').value,
    protocol: $('modelProtocol').value,
    key: $('modelKey').value,
    model: $('modelId').value,
    clearKey: $('modelClearKey').checked,
    ...($('modelAgentKind') ? { agentKind: $('modelAgentKind').value } : {}),
    ...($('modelAgentCommand') ? { agentCommand: $('modelAgentCommand').value } : {}),
    ...($('modelAgentArgs') ? { agentArgs: $('modelAgentArgs').value } : {}),
  });
  document.querySelector('[data-setting="models"]').addEventListener('click', () => void refreshModelSettings());
  $('storageAiForm').onsubmit = async (e) => {
    e.preventDefault();
    await refreshStorageAiSettings({
      rules: $('storageAiRules').value,
      advice: $('storageAiAdvice').value,
      images: $('storageAiImages').value,
      ocr: $('storageAiOcr').value,
    });
    if (window.bridge?.saveAiPolicy && ($('aiRouteAssistant') || $('aiRouteSummary') || $('chkAiLowReasoning') || $('chkAiVoiceCloudFallback'))) {
      await doModelSetting(
        () => window.bridge.saveAiPolicy({
          assistantModelId: $('aiRouteAssistant')?.value || '',
          summaryModelId: $('aiRouteSummary')?.value || '',
          lowReasoning: $('chkAiLowReasoning') ? $('chkAiLowReasoning').checked : true,
          allowVoiceCloudFallback: $('chkAiVoiceCloudFallback') ? $('chkAiVoiceCloudFallback').checked : false,
        }),
        '已保存 AI 能力与场景分配配置。',
        $('storageAiNote'),
      );
    }
  };
  if ($('btnRefreshAiTelemetry')) {
    $('btnRefreshAiTelemetry').onclick = () => void refreshAiTelemetry();
  }
  if ($('btnResetAiTelemetry')) {
    $('btnResetAiTelemetry').onclick = async () => {
      if (!window.bridge?.summaryTelemetryReset) return;
      await window.bridge.summaryTelemetryReset().catch(() => null);
      void refreshAiTelemetry();
    };
  }
  document.querySelectorAll?.('[data-models-tab]')?.forEach((btn) => {
    btn.onclick = () => switchModelsSubtab(btn.dataset.modelsTab);
  });
  document.querySelectorAll?.('[data-telemetry-range]')?.forEach((btn) => {
    btn.onclick = () => {
      telemetryRange = btn.dataset.telemetryRange || '7d';
      document.querySelectorAll?.('[data-telemetry-range]')?.forEach((b) => {
        const active = b === btn;
        b.classList?.toggle('is-active', active);
        b.setAttribute?.('aria-pressed', String(active));
      });
      void refreshAiTelemetry();
    };
  });
  document.querySelectorAll?.('[data-telemetry-metric]')?.forEach((btn) => {
    btn.onclick = () => {
      telemetryMetric = btn.dataset.telemetryMetric || 'calls';
      document.querySelectorAll?.('[data-telemetry-metric]')?.forEach((b) => {
        const active = b === btn;
        b.classList?.toggle('is-active', active);
        b.setAttribute?.('aria-pressed', String(active));
      });
      if (latestTelemetryData) renderTelemetryTrendChart(latestTelemetryData);
    };
  });
  document.querySelectorAll?.('[data-telemetry-pie]')?.forEach((btn) => {
    btn.onclick = () => {
      telemetryPieDim = btn.dataset.telemetryPie || 'scene';
      document.querySelectorAll?.('[data-telemetry-pie]')?.forEach((b) => {
        const active = b === btn;
        b.classList?.toggle('is-active', active);
        b.setAttribute?.('aria-pressed', String(active));
      });
      if (latestTelemetryData) renderTelemetryPieChart(latestTelemetryData);
    };
  });
  document.querySelectorAll?.('[data-telemetry-ev-filter]')?.forEach((btn) => {
    btn.onclick = () => {
      telemetryEventFilter = btn.dataset.telemetryEvFilter || 'all';
      document.querySelectorAll?.('[data-telemetry-ev-filter]')?.forEach((b) => {
        const active = b === btn;
        b.classList?.toggle('is-active', active);
        b.setAttribute?.('aria-pressed', String(active));
      });
      if (latestTelemetryData) renderTelemetryEvents(latestTelemetryData);
    };
  });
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
    const type = $('modelType').value;
    $('modelProtocol').value = type === 'openai' ? 'openai/responses' : 'openai/chat_completions';
    $('modelKey').value = '';
    $('modelCatalog').replaceChildren();
    if (type === 'agent' && !$('modelId').value.trim()) $('modelId').value = 'default';
    else if (type !== 'agent' && $('modelId').value === 'default') $('modelId').value = '';
    syncModelEditor();
    if (type === 'agent') void detectLocalAgents();
  };
  if ($('modelAgentKind')) {
    $('modelAgentKind').onchange = () => {
      $('modelCatalog').replaceChildren();
      syncModelEditor();
    };
  }
  if ($('btnDetectAgents')) {
    $('btnDetectAgents').onclick = async () => {
      const agents = await detectLocalAgents(true);
      const found = agents.filter((a) => a.available).map((a) => a.kind);
      if ($('modelAgentDetectStatus')) {
        $('modelAgentDetectStatus').textContent = found.length
          ? `探测完成，本机已可用：${found.join('、')}`
          : '探测完成：未找到默认 codex / claude / gemini，请确认已安装或填完整路径。';
      }
    };
  }
  window.aiTelemetryDashboard?.bind();
  form.onsubmit = (e) => { e.preventDefault(); const input = values(); void doModelSetting(() => window.bridge.saveSummaryModel(input), '连接已保存。修改连接后需重新测试。'); };
  $('btnModelCatalog').onclick = () => { if (modelSettingsBusy) return; const input = values(); note.textContent = '正在读取模型列表…'; void doModelSetting(() => window.bridge.catalogSummaryModels(input), '模型列表已更新。'); };
  $('btnTestSummaryModel').onclick = () => {
    if (modelSettingsBusy || !form.reportValidity()) return;
    const input = values();
    note.textContent = '正在用虚构对话测试模型，不会读取你的聊天。';
    void doModelSetting(() => window.bridge.testSummaryModel(input), '测试通过，连接已保存。');
  };
}
