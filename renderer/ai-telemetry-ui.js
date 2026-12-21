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
  let trendSeq = 0;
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
  function renderTooltipHtml(tip, title, rows) {
    if (!tip) return;
    const head = node('strong', '', title);
    const list = rows.map(([label, value, dotColor]) => {
      const row = node('div', 'telemetry-tip-row');
      const left = node('span');
      if (dotColor) {
        const dot = node('i', 'telemetry-tip-dot');
        dot.style.background = dotColor;
        left.append(dot);
      }
      left.append(node('span', '', label));
      row.append(left, node('b', '', value));
      return row;
    });
    tip.replaceChildren(head, ...list);
  }
  function positionTooltip(tip, stage, leftPx, topPx = 6, preferLeft = false) {
    if (!tip || !stage) return;
    tip.hidden = false;
    const stageWidth = stage.clientWidth || 520;
    const tipWidth = tip.offsetWidth || 164;
    const x = preferLeft ? Math.max(6, leftPx - tipWidth - 10) : Math.min(stageWidth - tipWidth - 6, Math.max(6, leftPx + 10));
    tip.style.left = `${Math.round(x)}px`;
    tip.style.top = `${Math.max(4, Math.round(topPx))}px`;
  }
  function hideTooltip(tip) { if (tip) tip.hidden = true; }
  function renderKpis() {
    const totalTokens = data.inputTokens + data.outputTokens;
    const retryShare = totalTokens && data.failedAttemptTokens ? `${(data.failedAttemptTokens / totalTokens * 100).toFixed(1)}%` : '0%';
    const amp = data.totalRequests ? `${(data.totalCalls / data.totalRequests).toFixed(2)}x` : '—';
    const metrics = [
      ['业务请求', compact(data.totalRequests), `单次任务计 1 次 · 放大 ${amp}`, ''],
      ['实际模型调用', compact(data.totalCalls), `直连 ${compact(data.directRequests || 0)} · 熔断直备 ${compact(data.circuitSkippedRequests || 0)}`, 'is-blue'],
      ['最终成功率', data.successRate == null ? '—' : `${data.successRate}%`, `失败 ${data.failedRequests} 个 · 取消不计入`, 'is-ok'],
      ['Token 估算', compact(totalTokens), `入 ${compact(data.inputTokens)} / 出 ${compact(data.outputTokens)} · 重试占 ${retryShare}`, 'is-blue'],
      ['端到端 P95', seconds(data.p95DurationMs), `P50 ${seconds(data.p50DurationMs)} · 切备 +${seconds(data.avgRecoveryMs)}`, ''],
      ['容灾恢复', `${data.rescuedRequests} / ${data.switchedRequests}`, data.switchedRequests ? `恢复率 ${(data.rescuedRequests / data.switchedRequests * 100).toFixed(1)}%` : '尚未触发切备', data.switchedRequests ? 'is-warn' : ''],
    ];
    get('tmKpis').replaceChildren(...metrics.map(([title, value, sub, tone]) => {
      const item = node('article', `telemetry-kpi${tone ? ` ${tone}` : ''}`);
      item.append(node('span', '', title), node('strong', '', value), node('small', 'hint', sub));
      return item;
    }));
    const legacy = data.legacyCalls ? ` 另有 ${compact(data.legacyCalls)} 次旧版调用汇总，未混入请求明细。` : '';
    get('tmNotice').textContent = `当前筛选 ${data.totalRequests} 个请求 / ${data.totalCalls} 次模型调用，切备挽回 ${data.rescuedRequests} 个请求。图表统一基于最近 ${data.retentionDays} 天最多 ${compact(data.retentionLimit)} 条保留明细（本机已保留 ${compact(data.retainedRequests)} 条）。${legacy}`;
  }
  function renderTrend({ series = data.series, mode = metric, host = 'tmTrend', legendHost = 'tmTrendLegend', noteHost = 'tmTrendNote', stageHost = 'tmTrendStage', tipHost = 'tmTrendTip' } = {}) {
    const svg = get(host);
    const stage = get(stageHost);
    const tip = get(tipHost);
    hideTooltip(tip);
    const width = Math.max(300, Math.round(svg.clientWidth) || 680);
    const plotLeft = 48, plotRight = width - 18, plotWidth = Math.max(120, plotRight - plotLeft);
    svg.setAttribute('viewBox', `0 0 ${width} 214`);
    svg.replaceChildren();
    const keys = mode === 'requests' ? ['requests', 'calls']
      : mode === 'tokens' ? ['inputTokens', 'outputTokens']
      : mode === 'latency' ? ['p50DurationMs', 'p95DurationMs']
      : ['failovers', 'failures'];
    const names = mode === 'requests' ? ['业务请求', '实际模型调用']
      : mode === 'tokens' ? ['输入估算', '输出估算']
      : mode === 'latency' ? ['P50', 'P95']
      : ['切备挽回', '最终失败'];
    const seriesColors = mode === 'failover' ? [colors[3], colors[5]] : [colors[0], colors[1]];
    get(legendHost).replaceChildren(...names.map((name, index) => {
      const label = node('span');
      const swatch = node('i');
      swatch.style.background = seriesColors[index];
      label.append(swatch, node('span', '', name));
      return label;
    }));
    const maximum = Math.max(1, ...series.flatMap((point) => keys.map((key) => point[key] || 0))) * 1.15;
    const xAt = (index) => plotLeft + index * plotWidth / Math.max(1, series.length - 1);
    const yAt = (value) => 178 - value / maximum * 159;
    const gradId = `tmGrad_${++trendSeq}`;
    const defs = svgNode('defs');
    const grad = svgNode('linearGradient', { id: gradId, x1: 0, y1: 0, x2: 0, y2: 1 });
    grad.append(
      svgNode('stop', { offset: '0%', 'stop-color': seriesColors[0], 'stop-opacity': 0.2 }),
      svgNode('stop', { offset: '100%', 'stop-color': seriesColors[0], 'stop-opacity': 0 }),
    );
    defs.append(grad);
    svg.append(defs);
    for (let tick = 0; tick <= 3; tick++) {
      const vertical = 178 - tick * 53;
      svg.append(svgNode('line', { x1: plotLeft, x2: plotRight, y1: vertical, y2: vertical, stroke: 'currentColor', 'stroke-opacity': .09 }),
        svgNode('text', { x: 39, y: vertical + 4, 'text-anchor': 'end', fill: 'currentColor', opacity: .62, 'font-size': 10 }, mode === 'latency' ? seconds(maximum * tick / 3) : compact(maximum * tick / 3)));
    }
    if (series.length > 1) {
      let area = '', startX = null, lastX = null;
      series.forEach((point, index) => {
        const val = point[keys[0]];
        if (val == null) return;
        const x = xAt(index), y = yAt(val);
        if (startX == null) { startX = x; area = `M${x},${y}`; }
        else area += ` L${x},${y}`;
        lastX = x;
      });
      if (area && startX != null && lastX != null) {
        svg.append(svgNode('path', { d: `${area} L${lastX},178 L${startX},178 Z`, fill: `url(#${gradId})` }));
      }
    }
    keys.forEach((key, keyIndex) => {
      let path = '', continuous = false;
      series.forEach((point, index) => {
        if (point[key] == null) { continuous = false; return; }
        const horizontal = xAt(index), vertical = yAt(point[key]);
        path += `${continuous ? 'L' : 'M'}${horizontal},${vertical} `;
        continuous = true;
        const dot = svgNode('circle', { cx: horizontal, cy: vertical, r: 2.8, fill: seriesColors[keyIndex] });
        dot.appendChild(svgNode('title', {}, `${point.label} ${names[keyIndex]}：${mode === 'latency' ? seconds(point[key]) : compact(point[key])}`));
        svg.appendChild(dot);
      });
      if (path) svg.append(svgNode('path', { d: path, fill: 'none', stroke: seriesColors[keyIndex], 'stroke-width': 2, 'stroke-linejoin': 'round' }));
    });
    series.forEach((point, index) => {
      if (index === 0 || index === series.length - 1 || index % Math.ceil(series.length / (width < 480 ? 3 : 6)) === 0) svg.appendChild(svgNode('text', {
        x: xAt(index), y: 205,
        'text-anchor': index === 0 ? 'start' : index === series.length - 1 ? 'end' : 'middle', fill: 'currentColor', opacity: .65, 'font-size': 10,
      }, point.label));
    });
    if (series.length && stage && tip) {
      const crosshair = svgNode('line', { x1: plotLeft, x2: plotLeft, y1: 18, y2: 178, stroke: 'currentColor', 'stroke-opacity': 0.35, 'stroke-dasharray': '3 3' });
      crosshair.style.display = 'none';
      const activeGroup = svgNode('g');
      const hitRect = svgNode('rect', { x: plotLeft, y: 12, width: plotWidth, height: 172, fill: 'transparent' });
      hitRect.style.cursor = 'crosshair';
      svg.append(crosshair, activeGroup, hitRect);
      hitRect.addEventListener?.('mousemove', (event) => {
        const rect = svg.getBoundingClientRect?.();
        if (!rect?.width) return;
        const svgX = ((event.clientX - rect.left) / rect.width) * width;
        const idx = series.length === 1 ? 0 : Math.max(0, Math.min(series.length - 1, Math.round((svgX - plotLeft) / plotWidth * (series.length - 1))));
        const point = series[idx];
        const cx = xAt(idx);
        crosshair.setAttribute('x1', cx);
        crosshair.setAttribute('x2', cx);
        crosshair.style.display = '';
        activeGroup.replaceChildren(...keys.map((k, kIdx) => point[k] == null ? null : svgNode('circle', {
          cx, cy: yAt(point[k]), r: 4.5, fill: seriesColors[kIdx], stroke: 'var(--surface, #ffffff)', 'stroke-width': 2,
        })).filter(Boolean));
        const rows = keys.map((k, kIdx) => {
          const v = point[k];
          return [names[kIdx], v == null ? '—' : mode === 'latency' ? seconds(v) : compact(v), seriesColors[kIdx]];
        });
        if (mode !== 'failover' && (point.failovers || point.failures)) {
          rows.push(['切备 / 失败', `${point.failovers || 0} / ${point.failures || 0}`, colors[3]]);
        }
        renderTooltipHtml(tip, point.label, rows);
        positionTooltip(tip, stage, (cx / width) * rect.width, 8, idx > series.length * 0.6);
      });
      hitRect.addEventListener?.('mouseleave', () => {
        crosshair.style.display = 'none';
        activeGroup.replaceChildren();
        hideTooltip(tip);
      });
    }
    get(noteHost).textContent = mode === 'requests' ? '两条线的差值来自同一业务请求的额外模型尝试，不是新的业务请求。'
      : mode === 'tokens' ? '输入包含备用尝试重复发送的上下文；均为文本估算，并非计费 Token。'
      : mode === 'failover' ? '切备挽回与最终失败均按业务请求统计；切备挽回表示主力失败后由备用模型成功返回。'
      : 'P50/P95 按每个时间桶重算；没有完整请求时断开，不把空样本当作 0。';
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
    renderTrend({ series: historical.series, mode: 'tokens', host: 'tmHistoricalTrend', legendHost: 'tmHistoricalLegend', noteHost: 'tmHistoricalNote', stageHost: 'tmHistoricalStage', tipHost: 'tmHistoricalTip' });
    if (data.range === 'all') get('tmHistoricalNote').textContent += ' 历史全部汇总长期累计，此曲线只覆盖最近 14 天。';
  }
  function renderPie() {
    const source = dimension === 'scene' ? data.byScene : dimension === 'model' ? data.byModel : dimension === 'modelType' ? (data.byModelType || []) : data.outcomes;
    const entries = source.map((entry, index) => ({ key: entry.key || entry.id, name: entry.label || entry.name || outcomes[entry.key],
      value: entry[weight] || 0, color: dimension === 'outcome' ? outcomeColors[entry.key] : colors[index % colors.length] }));
    const total = entries.reduce((value, entry) => value + entry.value, 0);
    const svg = get('tmPie');
    const stage = get('tmPieStage');
    const tip = get('tmPieTip');
    hideTooltip(tip);
    svg.replaceChildren(svgNode('circle', { cx: 90, cy: 90, r: 64, fill: 'none', stroke: 'currentColor', 'stroke-opacity': .08, 'stroke-width': 23 }));
    const centerVal = svgNode('text', { x: 90, y: 87, 'text-anchor': 'middle', fill: 'currentColor', 'font-size': 22, 'font-weight': 600 }, compact(total));
    const centerLbl = svgNode('text', { x: 90, y: 108, 'text-anchor': 'middle', fill: 'currentColor', opacity: .65, 'font-size': 10 }, weight === 'tokens' ? '估算 Token' : ['model', 'modelType'].includes(dimension) ? '模型调用' : '业务请求');
    let offset = 0;
    const circumference = 2 * Math.PI * 64;
    const legend = [];
    const arcs = [];
    const focusEntry = (entry, idx, event) => {
      arcs.forEach((a, i) => a.setAttribute('stroke-width', i === idx ? 27 : 23));
      centerVal.textContent = compact(entry.value);
      centerLbl.textContent = entry.name;
      if (tip && stage && event) {
        const pctText = total ? `${(entry.value / total * 100).toFixed(1)}%` : '0%';
        renderTooltipHtml(tip, entry.name, [[weight === 'tokens' ? '估算 Token' : '次数', compact(entry.value), entry.color], ['占比', pctText]]);
        const rect = stage.getBoundingClientRect?.();
        if (rect) positionTooltip(tip, stage, event.clientX - rect.left, Math.max(4, event.clientY - rect.top - 52));
      }
    };
    const blurEntry = () => {
      arcs.forEach((a) => a.setAttribute('stroke-width', 23));
      centerVal.textContent = compact(total);
      centerLbl.textContent = weight === 'tokens' ? '估算 Token' : ['model', 'modelType'].includes(dimension) ? '模型调用' : '业务请求';
      hideTooltip(tip);
    };
    for (const entry of entries.filter((item) => item.value > 0)) {
      const idx = arcs.length;
      const length = entry.value / total * circumference;
      const arc = svgNode('circle', { cx: 90, cy: 90, r: 64, fill: 'none', stroke: entry.color, 'stroke-width': 23,
        'stroke-dasharray': `${length} ${circumference}`, 'stroke-dashoffset': -offset, transform: 'rotate(-90 90 90)' });
      arc.style.cursor = 'pointer';
      arc.appendChild(svgNode('title', {}, `${entry.name}：${compact(entry.value)} / ${(entry.value / total * 100).toFixed(1)}%`));
      arc.addEventListener?.('mousemove', (e) => focusEntry(entry, idx, e));
      arc.addEventListener?.('mouseleave', blurEntry);
      arcs.push(arc);
      svg.appendChild(arc);
      offset += length;
      const item = button('', () => setDrill(dimension, entry.key), '');
      const swatch = node('span', 'telemetry-pie-swatch');
      swatch.style.background = entry.color;
      item.append(swatch, node('span', 'telemetry-pie-name', entry.name), node('strong', '', `${(entry.value / total * 100).toFixed(1)}% (${compact(entry.value)})`));
      item.setAttribute('aria-label', `查看${entry.name}相关请求`);
      item.addEventListener?.('mouseenter', (e) => focusEntry(entry, idx, e));
      item.addEventListener?.('mouseleave', blurEntry);
      legend.push(item);
    }
    svg.append(centerVal, centerLbl);
    get('tmPieLegend').replaceChildren(...(legend.length ? legend : [node('p', 'hint', '当前筛选暂无分布数据。')]));
    get('tmPieNote').textContent = dimension === 'model' ? '按实际模型尝试归属；点击图例保留包含该模型的完整请求。'
      : dimension === 'modelType' ? '对比本地 Ollama 与云端 API 各自承担的调用量与 Token 消耗。'
      : dimension === 'outcome' ? '结果互斥：切备成功不会再次计入最终失败。'
      : '按请求业务场景归属；一次请求只对应一个场景。';
  }
  function renderAnalysis() {
    const svg = get('tmHistogram');
    const histStage = get('tmHistStage');
    const histTip = get('tmHistTip');
    hideTooltip(histTip);
    svg.replaceChildren();
    const maximum = Math.max(1, ...data.histogram.map((bin) => bin.count));
    const totalCompleted = Math.max(0, data.completedRequests || data.histogram.reduce((a, b) => a + b.count, 0));
    const histGuide = svgNode('line', { x1: 0, x2: 0, y1: 12, y2: 126, stroke: 'currentColor', 'stroke-opacity': 0.3, 'stroke-dasharray': '3 3' });
    histGuide.style.display = 'none';
    svg.append(histGuide);
    data.histogram.forEach((bin, index) => {
      const horizontal = 22 + index * 65, height = bin.count / maximum * 108;
      const bar = svgNode('rect', { x: horizontal, y: 123 - height, width: 36, height, rx: 4, fill: index === 4 ? colors[3] : colors[1], opacity: .78 });
      bar.style.cursor = index === 4 ? 'pointer' : 'default';
      bar.appendChild(svgNode('title', {}, `${bin.label}：${bin.count} 个请求`));
      bar.addEventListener?.('mousemove', (event) => {
        const cx = horizontal + 18;
        histGuide.setAttribute('x1', cx); histGuide.setAttribute('x2', cx); histGuide.style.display = '';
        bar.setAttribute('opacity', '1');
        const share = totalCompleted ? `${(bin.count / totalCompleted * 100).toFixed(1)}%` : '0%';
        renderTooltipHtml(histTip, `耗时 ${bin.label}`, [['请求数', `${bin.count} 个`, index === 4 ? colors[3] : colors[1]], ['占比', share]]);
        const rect = histStage?.getBoundingClientRect?.();
        if (rect) positionTooltip(histTip, histStage, event.clientX - rect.left, 4, index >= 3);
      });
      bar.addEventListener?.('mouseleave', () => {
        histGuide.style.display = 'none';
        bar.setAttribute('opacity', '.78');
        hideTooltip(histTip);
      });
      if (index === 4) bar.addEventListener?.('click', () => get('tmSlowLink')?.click?.());
      svg.append(bar, svgNode('text', { x: horizontal + 18, y: 116 - height, 'text-anchor': 'middle', fill: 'currentColor', 'font-size': 10 }, bin.count),
        svgNode('text', { x: horizontal + 18, y: 149, 'text-anchor': 'middle', fill: 'currentColor', opacity: .7, 'font-size': 10 }, bin.label));
    });

    const hourlySvg = get('tmHourly');
    if (hourlySvg) {
      const hourlyStage = get('tmHourlyStage');
      const hourlyTip = get('tmHourlyTip');
      hideTooltip(hourlyTip);
      hourlySvg.replaceChildren();
      const hours = data.hourly || [];
      const hMax = Math.max(1, ...hours.map((h) => h.calls || 0));
      const hGuide = svgNode('line', { x1: 0, x2: 0, y1: 14, y2: 132, stroke: 'currentColor', 'stroke-opacity': 0.3, 'stroke-dasharray': '3 3' });
      hGuide.style.display = 'none';
      hourlySvg.append(hGuide);
      let peakHour = null;
      for (const h of hours) if (!peakHour || h.calls > peakHour.calls) peakHour = h;
      hours.forEach((h, idx) => {
        const x = 14 + idx * 13.5;
        const barH = h.calls ? Math.max(3, h.calls / hMax * 112) : 0;
        const fill = h.failures ? colors[5] : h.failovers ? colors[3] : colors[0];
        const bar = svgNode('rect', { x, y: 130 - barH, width: 9.5, height: barH, rx: 2.5, fill, opacity: h.calls ? 0.82 : 0.15 });
        const hit = svgNode('rect', { x: x - 1.5, y: 14, width: 13, height: 118, fill: 'transparent' });
        hit.style.cursor = 'crosshair';
        hit.addEventListener?.('mousemove', (event) => {
          const cx = x + 4.75;
          hGuide.setAttribute('x1', cx); hGuide.setAttribute('x2', cx); hGuide.style.display = '';
          bar.setAttribute('opacity', '1');
          renderTooltipHtml(hourlyTip, `${String(h.hour).padStart(2, '0')}:00 – ${String(h.hour).padStart(2, '0')}:59`, [
            ['业务请求', `${h.requests} 个`, colors[0]],
            ['模型调用', `${h.calls} 次`, colors[1]],
            ['切备 / 失败', `${h.failovers} / ${h.failures}`, h.failures ? colors[5] : colors[3]],
          ]);
          const rect = hourlyStage?.getBoundingClientRect?.();
          if (rect) positionTooltip(hourlyTip, hourlyStage, event.clientX - rect.left, 4, idx > 14);
        });
        hit.addEventListener?.('mouseleave', () => {
          hGuide.style.display = 'none';
          bar.setAttribute('opacity', h.calls ? '0.82' : '0.15');
          hideTooltip(hourlyTip);
        });
        hourlySvg.append(bar, hit);
        if (idx % 6 === 0) hourlySvg.append(svgNode('text', { x: x + 4.75, y: 150, 'text-anchor': 'middle', fill: 'currentColor', opacity: .65, 'font-size': 9.5 }, h.label));
      });
      if (get('tmHourlyNote')) {
        get('tmHourlyNote').textContent = peakHour?.calls ? `调用高峰：${String(peakHour.hour).padStart(2, '0')}:00 时段（${peakHour.calls} 次尝试）。` : '当前范围暂无分时段调用记录。';
      }
    }

    const archBars = get('tmArchBars');
    if (archBars) {
      const localEntry = (data.byModelType || []).find((m) => m.key === 'local') || { calls: 0 };
      const cloudEntry = (data.byModelType || []).find((m) => m.key === 'cloud') || { calls: 0 };
      const totalArchCalls = Math.max(1, localEntry.calls + cloudEntry.calls);
      const localPct = Math.round(localEntry.calls / totalArchCalls * 100);
      const cloudPct = localEntry.calls + cloudEntry.calls ? 100 - localPct : 0;
      const doneBase = Math.max(1, (data.directRequests || 0) + (data.rescuedRequests || 0) + (data.failedRequests || 0));
      const directPct = Math.round((data.directRequests || 0) / doneBase * 100);
      const rescuedPct = Math.round((data.rescuedRequests || 0) / doneBase * 100);
      const failPct = Math.max(0, 100 - directPct - rescuedPct);
      const makeSplit = (title, valueText, segments) => {
        const row = node('div', 'telemetry-model-row');
        const head = node('div', 'telemetry-model-head');
        head.append(node('strong', '', title), node('span', 'hint', valueText));
        const track = node('div', 'telemetry-split-track');
        for (const [pctVal, color] of segments) {
          if (!pctVal) continue;
          const seg = node('span');
          seg.style.width = `${pctVal}%`;
          seg.style.background = color;
          track.append(seg);
        }
        row.append(head, track);
        return row;
      };
      archBars.replaceChildren(
        makeSplit('本地 vs 云端调用', `${localEntry.calls} 本地 (${localPct}%) · ${cloudEntry.calls} 云端 (${cloudPct}%)`, [[localPct, colors[0]], [cloudPct, colors[1]]]),
        makeSplit('主力直达 / 切备 / 失败', `${data.directRequests || 0} / ${data.rescuedRequests || 0} / ${data.failedRequests || 0}`, [[directPct, colors[0]], [rescuedPct, colors[3]], [failPct, colors[5]]]),
      );
    }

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
    get('tmRecovery').textContent = `切备 ${data.switchedRequests} → 恢复 ${data.rescuedRequests} / 未恢复 ${data.switchedRequests - data.rescuedRequests} · 熔断直备 ${data.circuitSkippedRequests || 0} 次 · 进入切备后平均额外等待 ${seconds(data.avgRecoveryMs)}。`;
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
      if (drilldown.type === 'modelType') return request.attempts.some((attempt) => ((attempt.modelType === 'ollama' || attempt.modelType === 'local') ? 'local' : 'cloud') === drilldown.key);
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
