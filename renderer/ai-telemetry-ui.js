'use strict';

window.aiTelemetryDashboard = (() => {
  const get = (id) => document.getElementById(id);
  const outcomes = { direct: '首轮成功', rescued: '切备后成功', failed: '最终失败', cancelled: '已取消', pending: '执行中', interrupted: '未完整结束' };
  const colors = ['#059669', '#537fbc', '#9176b6', '#be963f', '#8a9ba6', '#c66b65'];
  const outcomeColors = { direct: colors[0], rescued: colors[3], failed: colors[5], cancelled: colors[4], pending: colors[1], interrupted: colors[2] };
  let data = null, metric = 'requests', dimension = 'scene', weight = 'tokens', page = 0, drilldown = null, revision = 0;
  let refreshTimer = null;
  let historicalInitialized = false;
  let resizeObserver = null;
  const compact = (value) => value >= 1e6 ? `${(value / 1e6).toFixed(2)}M` : value >= 1000 ? `${(value / 1000).toFixed(1)}K` : Math.round(Number(value || 0)).toLocaleString('zh-CN');
  const seconds = (value) => value == null ? '—' : `${(value / 1000).toFixed(1)}s`;
  const time = (value) => new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const node = (tag, className = '', text = '') => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== '') element.textContent = String(text);
    return element;
  };
  const svgNode = (tag, attributes = {}, text = '') => {
    const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
    if (text !== '') element.textContent = String(text);
    return element;
  };
  function button(text, action, className = 'quiet') {
    const element = node('button', className, text);
    element.type = 'button';
    element.onclick = action;
    return element;
  }
  function group(host, attribute, selected, action) {
    get(host)?.querySelectorAll('button').forEach((element) => {
      const active = element.dataset[attribute] === selected;
      element.classList.toggle('is-active', active);
      element.setAttribute('aria-pressed', String(active));
      element.onclick = () => action(element.dataset[attribute]);
    });
  }
  function fillOptions(id, options, key, name, placeholder) {
    const select = get(id);
    const selected = select.value;
    const previous = [...select.options].find((option) => option.value === selected)?.textContent;
    select.replaceChildren(new Option(placeholder, ''), ...options.map((option) => new Option(option[name], option[key])));
    if (selected && !options.some((option) => option[key] === selected)) select.appendChild(new Option(previous || selected, selected));
    select.value = selected;
  }
  function setDrill(type, key) {
    drilldown = { type, key };
    get('tmSearch').value = '';
    get('tmResult').value = '';
    get('tmSlow').checked = false;
    page = 0;
    renderRequests();
    get('tmRequestsSection').scrollIntoView({ block: 'nearest' });
  }
  function renderKpis() {
    const metrics = [
      ['业务请求', compact(data.totalRequests), '一次任务计一个请求'],
      ['实际模型调用', compact(data.totalCalls), '一次主力或备用尝试计一次'],
      ['最终成功率', data.successRate == null ? '—' : `${data.successRate}%`, `最终失败 ${data.failedRequests} 个；取消不计入`],
      ['Token 估算', compact(data.inputTokens + data.outputTokens), `输入 ${compact(data.inputTokens)} / 输出 ${compact(data.outputTokens)}`],
      ['端到端 P95', seconds(data.p95DurationMs), `P50 ${seconds(data.p50DurationMs)}`],
      ['容灾恢复', `${data.rescuedRequests} / ${data.switchedRequests}`, data.switchedRequests ? `恢复率 ${(data.rescuedRequests / data.switchedRequests * 100).toFixed(1)}%` : '尚未触发切备'],
    ];
    get('tmKpis').replaceChildren(...metrics.map(([title, value, sub]) => {
      const item = node('article', 'telemetry-kpi');
      item.append(node('span', '', title), node('strong', '', value), node('small', 'hint', sub));
      return item;
    }));
    const legacy = data.legacyCalls ? ` 另有 ${compact(data.legacyCalls)} 次旧版调用汇总，未混入请求明细。` : '';
    get('tmNotice').textContent = `当前筛选 ${data.totalRequests} 个请求 / ${data.totalCalls} 次模型调用，切备挽回 ${data.rescuedRequests} 个请求。图表统一基于最近 ${data.retentionDays} 天最多 ${compact(data.retentionLimit)} 条保留明细（本机已保留 ${compact(data.retainedRequests)} 条）。${legacy}`;
  }
  function renderTrend({ series = data.series, mode = metric, host = 'tmTrend', legendHost = 'tmTrendLegend', noteHost = 'tmTrendNote' } = {}) {
    const svg = get(host);
    const width = Math.max(300, Math.round(svg.clientWidth) || 680);
    const plotWidth = width - 66;
    svg.setAttribute('viewBox', `0 0 ${width} 214`);
    svg.replaceChildren();
    const keys = mode === 'requests' ? ['requests', 'calls'] : mode === 'tokens' ? ['inputTokens', 'outputTokens'] : ['p50DurationMs', 'p95DurationMs'];
    const names = mode === 'requests' ? ['业务请求', '实际模型调用'] : mode === 'tokens' ? ['输入估算', '输出估算'] : ['P50', 'P95'];
    get(legendHost).replaceChildren(...names.map((name, index) => {
      const label = node('span');
      const swatch = node('i');
      swatch.style.background = colors[index];
      label.append(swatch, node('span', '', name));
      return label;
    }));
    const maximum = Math.max(1, ...series.flatMap((point) => keys.map((key) => point[key] || 0))) * 1.15;
    for (let tick = 0; tick <= 3; tick++) {
      const vertical = 178 - tick * 53;
      svg.append(svgNode('line', { x1: 48, x2: width - 18, y1: vertical, y2: vertical, stroke: 'currentColor', 'stroke-opacity': .1 }),
        svgNode('text', { x: 39, y: vertical + 4, 'text-anchor': 'end', fill: 'currentColor', 'font-size': 10 }, mode === 'latency' ? seconds(maximum * tick / 3) : compact(maximum * tick / 3)));
    }
    keys.forEach((key, keyIndex) => {
      let path = '', continuous = false;
      series.forEach((point, index) => {
        if (point[key] == null) { continuous = false; return; }
        const horizontal = 48 + index * plotWidth / Math.max(1, series.length - 1);
        const vertical = 178 - point[key] / maximum * 159;
        path += `${continuous ? 'L' : 'M'}${horizontal},${vertical} `;
        continuous = true;
        const dot = svgNode('circle', { cx: horizontal, cy: vertical, r: 3, fill: colors[keyIndex] });
        dot.appendChild(svgNode('title', {}, `${point.label} ${names[keyIndex]}：${mode === 'latency' ? seconds(point[key]) : compact(point[key])}`));
        svg.appendChild(dot);
      });
      svg.appendChild(svgNode('path', { d: path, fill: 'none', stroke: colors[keyIndex], 'stroke-width': 2, 'stroke-linejoin': 'round' }));
    });
    series.forEach((point, index) => {
      if (index === 0 || index === series.length - 1 || index % Math.ceil(series.length / (width < 480 ? 3 : 6)) === 0) svg.appendChild(svgNode('text', {
        x: 48 + index * plotWidth / Math.max(1, series.length - 1), y: 205,
        'text-anchor': index === 0 ? 'start' : index === series.length - 1 ? 'end' : 'middle', fill: 'currentColor', 'font-size': 10,
      }, point.label));
    });
    get(noteHost).textContent = mode === 'requests' ? '两条线的差值来自同一业务请求的额外模型尝试，不是新的业务请求。'
      : mode === 'tokens' ? '输入包含备用尝试重复发送的上下文；均为文本估算，并非计费 Token。' : 'P50/P95 按每个时间桶重算；没有完整请求时断开，不把空样本当作 0。';
  }
  function renderHistorical() {
    get('tmHistorical').hidden = !data.historical;
    if (!data.historical) return;
    if (!historicalInitialized) {
      get('tmHistorical').open = data.totalRequests === 0;
      historicalInitialized = true;
    }
    const historical = data.historical;
    get('tmHistoricalKpis').replaceChildren(...[
      ['模型调用', compact(historical.totalCalls)], ['输入估算', compact(historical.estimatedInputTokens)],
      ['输出估算', compact(historical.estimatedOutputTokens)], ['调用成功率', historical.totalCalls ? `${historical.successRate}%` : '—'],
    ].map(([title, value]) => {
      const item = node('article', 'telemetry-kpi');
      item.append(node('span', '', title), node('strong', '', value));
      return item;
    }));
    renderTrend({ series: historical.series, mode: 'tokens', host: 'tmHistoricalTrend', legendHost: 'tmHistoricalLegend', noteHost: 'tmHistoricalNote' });
    if (data.range === 'all') get('tmHistoricalNote').textContent += ' 历史全部汇总长期累计，此曲线只覆盖最近 14 天。';
  }
  function renderPie() {
    const source = dimension === 'scene' ? data.byScene : dimension === 'model' ? data.byModel : data.outcomes;
    const entries = source.map((entry, index) => ({ key: entry.key || entry.id, name: entry.label || entry.name || outcomes[entry.key],
      value: entry[weight] || 0, color: dimension === 'outcome' ? outcomeColors[entry.key] : colors[index % colors.length] }));
    const total = entries.reduce((value, entry) => value + entry.value, 0);
    const svg = get('tmPie');
    svg.replaceChildren(svgNode('circle', { cx: 90, cy: 90, r: 64, fill: 'none', stroke: 'currentColor', 'stroke-opacity': .08, 'stroke-width': 23 }));
    let offset = 0;
    const circumference = 2 * Math.PI * 64;
    const legend = [];
    for (const entry of entries.filter((item) => item.value > 0)) {
      const length = entry.value / total * circumference;
      const arc = svgNode('circle', { cx: 90, cy: 90, r: 64, fill: 'none', stroke: entry.color, 'stroke-width': 23,
        'stroke-dasharray': `${length} ${circumference}`, 'stroke-dashoffset': -offset, transform: 'rotate(-90 90 90)' });
      arc.appendChild(svgNode('title', {}, `${entry.name}：${compact(entry.value)} / ${(entry.value / total * 100).toFixed(1)}%`));
      svg.appendChild(arc);
      offset += length;
      const item = button('', () => setDrill(dimension, entry.key), '');
      const swatch = node('span', 'telemetry-pie-swatch');
      swatch.style.background = entry.color;
      item.append(swatch, node('span', 'telemetry-pie-name', entry.name), node('strong', '', `${(entry.value / total * 100).toFixed(1)}% (${compact(entry.value)})`));
      item.setAttribute('aria-label', `查看${entry.name}相关请求`);
      legend.push(item);
    }
    svg.append(svgNode('text', { x: 90, y: 87, 'text-anchor': 'middle', fill: 'currentColor', 'font-size': 22, 'font-weight': 600 }, compact(total)),
      svgNode('text', { x: 90, y: 108, 'text-anchor': 'middle', fill: 'currentColor', 'font-size': 10 }, weight === 'tokens' ? '估算 Token' : dimension === 'model' ? '模型调用' : '业务请求'));
    get('tmPieLegend').replaceChildren(...(legend.length ? legend : [node('p', 'hint', '当前筛选暂无分布数据。')]));
    get('tmPieNote').textContent = dimension === 'model' ? '按实际模型尝试归属；点击图例保留包含该模型的完整请求。' : dimension === 'outcome' ? '结果互斥：切备成功不会再次计入最终失败。' : '按请求业务场景归属；一次请求只对应一个场景。';
  }
  function renderAnalysis() {
    const svg = get('tmHistogram');
    svg.replaceChildren();
    const maximum = Math.max(1, ...data.histogram.map((bin) => bin.count));
    data.histogram.forEach((bin, index) => {
      const horizontal = 22 + index * 65, height = bin.count / maximum * 108;
      const bar = svgNode('rect', { x: horizontal, y: 123 - height, width: 36, height, rx: 3, fill: index === 4 ? colors[3] : colors[1], opacity: .7 });
      bar.appendChild(svgNode('title', {}, `${bin.label}：${bin.count} 个请求`));
      svg.append(bar, svgNode('text', { x: horizontal + 18, y: 116 - height, 'text-anchor': 'middle', fill: 'currentColor', 'font-size': 10 }, bin.count),
        svgNode('text', { x: horizontal + 18, y: 149, 'text-anchor': 'middle', fill: 'currentColor', 'font-size': 10 }, bin.label));
    });
    const maximumTokens = Math.max(1, ...data.byModel.map((model) => model.tokens));
    get('tmModelBars').replaceChildren(...(data.byModel.length ? data.byModel.map((model) => {
      const row = node('div', 'telemetry-model-row');
      const heading = node('div', 'telemetry-model-head');
      heading.append(button(model.name, () => setDrill('model', model.id), ''), node('span', 'hint', `${compact(model.tokens)} tok`));
      const track = node('div', 'telemetry-token-track');
      for (const value of [model.inputTokens, model.outputTokens]) {
        const segment = node('span');
        segment.style.width = `${value / maximumTokens * 100}%`;
        track.appendChild(segment);
      }
      row.append(heading, track, node('span', 'hint', `${compact(model.calls)} 次调用 · P95 ${seconds(model.p95DurationMs)} · 失败 ${model.errors} 次${model.cancelledCalls ? ` · 取消 ${model.cancelledCalls} 次` : ''}`));
      return row;
    }) : [node('p', 'hint', '暂无模型调用。')]));
    const maximumErrors = Math.max(1, ...data.errors.map((error) => error.count));
    get('tmErrors').replaceChildren(...(data.errors.length ? data.errors.sort((left, right) => right.count - left.count).map((error) => {
      const row = node('div', 'telemetry-error-row');
      const track = node('div', 'telemetry-token-track');
      const fill = node('span');
      fill.style.width = `${error.count / maximumErrors * 100}%`;
      track.appendChild(fill);
      row.append(button(error.code, () => setDrill('error', error.code), 'quiet'), track, node('span', 'hint', `${error.count} 次`));
      return row;
    }) : [node('p', 'hint', '当前筛选没有失败尝试。')]));
    get('tmRecovery').textContent = `切备 ${data.switchedRequests} → 恢复 ${data.rescuedRequests} / 未恢复 ${data.switchedRequests - data.rescuedRequests}。进入切备后平均额外等待 ${seconds(data.avgRecoveryMs)}。`;
  }
  function matchedRequests() {
    const query = get('tmSearch').value.trim().toLowerCase();
    return data.requests.filter((request) => {
      if (get('tmResult').value && request.outcome !== get('tmResult').value) return false;
      if (get('tmSlow').checked && (!['direct', 'rescued', 'failed'].includes(request.outcome) || request.durationMs < 10000)) return false;
      if (query && ![request.id, request.sceneLabel, ...request.attempts.flatMap((attempt) => [attempt.modelName, attempt.errorCode])].join(' ').toLowerCase().includes(query)) return false;
      if (!drilldown) return true;
      if (drilldown.type === 'scene') return request.scene === drilldown.key;
      if (drilldown.type === 'outcome') return request.outcome === drilldown.key;
      return request.attempts.some((attempt) => (drilldown.type === 'model' ? attempt.modelId : attempt.errorCode) === drilldown.key);
    });
  }
  function badge(outcome) {
    const element = node('span', 'telemetry-outcome', outcomes[outcome] || outcome);
    element.dataset.outcome = outcome;
    return element;
  }
  function renderRequests() {
    if (!data) return;
    const matches = matchedRequests(), pages = Math.max(1, Math.ceil(matches.length / 10));
    page = Math.max(0, Math.min(page, pages - 1));
    get('tmDetailScope').textContent = drilldown ? `图表联动：${outcomes[drilldown.key] || drilldown.key}。仅筛选下方明细，不改变上方统计。` : '上方筛选作用于全部图表；这里的条件只筛选请求明细。';
    const rows = matches.slice(page * 10, page * 10 + 10).map((request) => {
      const row = node('tr');
      const identifier = node('td');
      const link = button(request.id.slice(0, 12), () => openRequest(request), 'telemetry-request-link');
      link.setAttribute('aria-label', `查看请求 ${request.id}`);
      identifier.append(link, node('div', 'hint', time(request.startedAt)));
      const outcome = node('td');
      outcome.appendChild(badge(request.outcome));
      row.append(identifier, node('td', '', request.sceneLabel), node('td', '', request.attempts.map((attempt) => attempt.modelName || attempt.modelId).join(' → ') || '尚未返回'), outcome,
        node('td', 'numeric', request.attempts.length), node('td', 'numeric', ['pending', 'interrupted'].includes(request.outcome) ? '—' : seconds(request.durationMs)),
        node('td', 'numeric', `${compact(request.inputTokens)} / ${compact(request.outputTokens)}`), node('td', '', [...new Set(request.attempts.map((attempt) => attempt.errorCode).filter(Boolean))].join(', ') || '—'));
      return row;
    });
    if (!rows.length) {
      const row = node('tr'), cell = node('td', 'hint', '没有符合条件的请求。请调整筛选；历史汇总不会伪造成新请求。');
      cell.colSpan = 8;
      row.appendChild(cell);
      rows.push(row);
    }
    get('tmRequestRows').replaceChildren(...rows);
    get('tmPageInfo').textContent = `匹配 ${matches.length} / ${data.totalRequests} 个请求 · 第 ${page + 1} / ${pages} 页`;
    get('tmPrevious').disabled = page === 0;
    get('tmNext').disabled = page >= pages - 1;
  }
  function openRequest(request) {
    get('tmRequestDialogTitle').textContent = `请求 ${request.id}`;
    get('tmRequestDialogSub').textContent = `${time(request.startedAt)} · ${request.sceneLabel}`;
    const body = get('tmRequestDialogBody');
    const facts = node('dl', 'telemetry-request-facts');
    for (const [title, value] of [['最终结果', outcomes[request.outcome]], ['端到端耗时', ['pending', 'interrupted'].includes(request.outcome) ? '未完整结束' : seconds(request.durationMs)],
      ['输入 / 输出估算', `${compact(request.inputTokens)} / ${compact(request.outputTokens)} Token`], ['非模型执行间隔', seconds(request.waitMs)]]) {
      const fact = node('div');
      fact.append(node('dt', '', title), node('dd', '', value));
      facts.appendChild(fact);
    }
    body.replaceChildren(facts, node('h4', '', '主备执行链路'));
    if (request.circuitSkippedPrimary) body.appendChild(node('p', 'hint', '主力熔断：先尝试备用模型；未执行的主力调用不计数。'));
    for (const attempt of request.attempts) {
      const item = node('section', 'telemetry-attempt');
      item.append(node('h4', '', `${attempt.index}. ${attempt.modelName || attempt.modelId}（${attempt.role === 'backup' ? '备用' : '主力'}）`),
        node('p', '', `${attempt.ok ? '成功' : '失败'} · ${seconds(attempt.durationMs)} · 开始偏移 ${seconds(Math.max(0, attempt.at - request.startedAt))}`),
        node('p', '', `输入估算 ${compact(attempt.inputTokens)} / 输出估算 ${compact(attempt.outputTokens)} Token`));
      if (request.durationMs > 0) {
        const track = node('div', 'telemetry-token-track');
        const segment = node('span');
        const offset = Math.min(100, Math.max(0, (attempt.at - request.startedAt) / request.durationMs * 100));
        segment.style.marginInlineStart = `${offset}%`;
        segment.style.width = `${Math.min(100 - offset, attempt.durationMs / request.durationMs * 100)}%`;
        segment.style.background = attempt.ok ? 'var(--ui-accent)' : 'var(--amber)';
        track.appendChild(segment);
        item.appendChild(track);
      }
      if (attempt.errorCode) item.appendChild(node('p', '', `错误码：${attempt.errorCode}（不保存供应商原始错误正文）`));
      body.appendChild(item);
    }
    const tabs = node('div', 'telemetry-pill-tabs');
    const payload = node('pre');
    const display = (response) => {
      payload.textContent = JSON.stringify(response ? { requestId: request.id, outcome: request.outcome, durationMs: request.durationMs,
        attemptCount: request.attempts.length, finalModel: request.attempts.at(-1)?.modelName || null, body: '不记录响应正文' }
        : { requestId: request.id, scene: request.scene, startedAt: request.startedAt,
          models: request.attempts.map((attempt) => ({ modelId: attempt.modelId, role: attempt.role })), tokenSource: 'text_estimate', body: '不记录提示词、聊天正文或密钥' }, null, 2);
      for (const control of tabs.children) {
        const selected = control.dataset.response === String(response);
        control.classList.toggle('is-active', selected);
        control.setAttribute('aria-pressed', String(selected));
      }
    };
    for (const [title, response] of [['请求元数据', false], ['响应摘要', true]]) {
      const control = button(title, () => display(response), '');
      control.dataset.response = String(response);
      tabs.appendChild(control);
    }
    body.append(tabs, payload, node('p', 'hint', '仅展示本机保存的脱敏调用元数据，不提供会产生费用的请求重发操作。'));
    display(false);
    if (!get('tmRequestDialog').open) get('tmRequestDialog').showModal();
  }
  async function refresh() {
    if (!get('aiRequestTelemetryCard') || !window.bridge?.summaryTelemetry) return;
    bind();
    clearTimeout(refreshTimer);
    const currentRevision = ++revision;
    const query = { range: get('tmRange').value || '7d', scene: get('tmScene').value, modelId: get('tmModel').value };
    const response = await window.bridge.summaryTelemetry(query).catch(() => null);
    if (currentRevision !== revision) return;
    if (!response?.ok) {
      get('tmNotice').textContent = '无法读取 AI 统计，当前内容可能已过期。请稍后刷新；不会把读取失败显示成零用量。';
    } else {
      data = response;
      fillOptions('tmScene', data.sceneOptions, 'key', 'label', '全部业务场景');
      fillOptions('tmModel', data.modelOptions, 'id', 'name', '全部参与模型');
      renderKpis(); renderHistorical(); renderTrend(); renderPie(); renderAnalysis(); renderRequests();
    }
    scheduleRefresh();
  }
  function scheduleRefresh() {
    if (get('modelsTelemetryPane').hidden || document.hidden) return;
    refreshTimer = setTimeout(() => {
      if (get('modelsTelemetryPane').hidden || document.hidden) return;
      if (get('tmRequestDialog').open || document.activeElement?.closest?.('#tmRequestsSection')) scheduleRefresh();
      else void refresh();
    }, 15000);
  }
  function clearDetails() {
    drilldown = null;
    get('tmSearch').value = '';
    get('tmResult').value = '';
    get('tmSlow').checked = false;
    page = 0;
    renderRequests();
  }
  function bind() {
    if (!get('aiRequestTelemetryCard')) return;
    if (!resizeObserver && window.ResizeObserver) {
      let previousWidth = 0;
      resizeObserver = new window.ResizeObserver((entries) => {
        const width = Math.round(entries[0]?.contentRect.width || 0);
        if (width === previousWidth) return;
        previousWidth = width;
        if (data && !get('modelsTelemetryPane').hidden) { renderTrend(); renderHistorical(); }
      });
      resizeObserver.observe(get('aiRequestTelemetryCard'));
    }
    get('tmHistorical').ontoggle = () => { if (data?.historical && get('tmHistorical').open) renderHistorical(); };
    get('tmRefresh').onclick = () => void refresh();
    get('tmReset').onclick = async () => {
      if (!window.bridge?.summaryTelemetryReset || !await confirmAction({ title: '清空 AI 统计', message: '清空本机 AI 调用汇总和请求明细？此操作无法撤销，不会删除聊天记录或模型配置。', confirmText: '清空统计', danger: true })) return;
      ++revision;
      clearTimeout(refreshTimer);
      const result = await window.bridge.summaryTelemetryReset().catch(() => null);
      if (!result?.ok) { get('tmNotice').textContent = '清空失败，请重试。'; return; }
      get('tmRequestDialog').close();
      clearDetails();
      await refresh();
    };
    for (const id of ['tmRange', 'tmScene', 'tmModel']) get(id).onchange = () => { clearDetails(); void refresh(); };
    get('tmClear').onclick = () => { get('tmRange').value = '7d'; get('tmScene').value = ''; get('tmModel').value = ''; clearDetails(); void refresh(); };
    group('tmTrendControls', 'metric', metric, (value) => { metric = value; bind(); if (data) renderTrend(); });
    group('tmPieControls', 'dimension', dimension, (value) => { dimension = value; bind(); if (data) renderPie(); });
    group('tmWeightControls', 'weight', weight, (value) => { weight = value; bind(); if (data) renderPie(); });
    get('tmSearch').oninput = () => { page = 0; renderRequests(); };
    for (const id of ['tmResult', 'tmSlow']) get(id).onchange = () => { page = 0; renderRequests(); };
    get('tmClearDetail').onclick = clearDetails;
    get('tmSlowLink').onclick = () => { clearDetails(); get('tmSlow').checked = true; renderRequests(); get('tmRequestsSection').scrollIntoView({ block: 'nearest' }); };
    get('tmPrevious').onclick = () => { page--; renderRequests(); };
    get('tmNext').onclick = () => { page++; renderRequests(); };
    get('tmCloseDialog').onclick = () => get('tmRequestDialog').close();
  }
  return { bind, refresh };
})();
