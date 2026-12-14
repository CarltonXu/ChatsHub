(function () {
  'use strict';
  const element = (id) => document.getElementById(`wechatBot${id}`);
  const invoke = (action, data) => window.bridge.wechatBot(action, data);
  const phases = { disconnected: '尚未连接', connecting: '正在连接', scan: '等待扫码', confirm: '等待手机确认', online: '已连接', reconnecting: '正在重连', error: '连接异常' };
  const options = { Push: 'push', Workbench: 'workbench', History: 'history' };
  const logSources = { connection: '微信连接', access: '接收人与权限', message: '消息处理', push: '待办推送' };
  const stages = { inbound: '接收与排队', route: '识别意图', access: '权限', workbench: '工作台', action: '待办操作', plan: '查询计划', lookup: '检索', model: '模型生成', result: '结果', delivery: '投递', connection: '微信连接', push: '待办推送' };
  const outcomes = { queued: '排队', running: '处理中', ok: '成功', empty: '无结果', blocked: '已跳过', error: '失败', unknown: '状态未知', partial: '部分完成' };
  const deliveryLabels = { queued: '通知排队中', accepted: '平台已接受', failed: '发送失败', unknown: '结果未知' };
  const PAGE_SIZE = 30;
  const MAX_SCOPES = 500;
  const kinds = { group: '群聊', contact: '联系人', channel: '频道', other: '其他' };
  const activityDate = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric' });
  let latest, busy = false, refreshing = false, choices = [], selected = new Set(), lastSettings, revision = 0, scopesLoaded = false;
  let liveRevision = -1, liveMessages = [], logRevision = -1, logEntries = [], scopePage = 0, scopeOnly = false, scopeMode = 'all';
  let requestEntries = [], flowEntries = [];
  let ownerProfile = { name: '', avatarUrl: null }, ownerFetchPromise = null, ownerFetchedKey = null;
  let loginFlowActive = false, successHoldUntil = 0, successDismissed = false, successHideTimer = null;
  const expandedRequests = new Set();
  const expandedFlows = new Set();
  const expandedSteps = new Set();
  const clock = (at) => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const normal = (value) => String(value || '').normalize('NFKC').trim().toLocaleLowerCase();
  function tag(label, tone) {
    const badge = document.createElement('span'); badge.className = 'bot-tag'; badge.dataset.tone = tone; badge.textContent = label; return badge;
  }
  const fuzzy = (query, value) => {
    if (!query || value.includes(query)) return true;
    let offset = 0;
    for (const char of query) { offset = value.indexOf(char, offset); if (offset < 0) return false; offset++; }
    return true;
  };
  function syncOwnerIdentity() {
    const wxAccount = typeof window.wechatSidebarAccount === 'function' ? window.wechatSidebarAccount() : null;
    const sidebarProfile = wxAccount?.profile;
    const contactAvatar = latest?.ownerId && typeof window.lookupWxChatAvatar === 'function' ? window.lookupWxChatAvatar(latest.ownerId) : null;
    const nextName = sidebarProfile?.name || latest?.ownerName || ownerProfile.name || '';
    const nextAvatar = sidebarProfile?.avatarUrl || contactAvatar || latest?.ownerAvatar || ownerProfile.avatarUrl || null;
    const changed = nextName !== ownerProfile.name || nextAvatar !== ownerProfile.avatarUrl;
    if (changed) ownerProfile = { name: nextName, avatarUrl: nextAvatar };
    return ownerProfile;
  }
  function applyAvatarImage(target, name, avatarUrl, id) {
    const label = String(name || '你').trim() || '你';
    target.setAttribute('role', 'img');
    target.setAttribute('aria-label', `${label}头像`);
    if (typeof window.setAvatar === 'function' && target.classList) {
      window.setAvatar(target, label, avatarUrl || null, false, id || label);
      return;
    }
    const source = Array.isArray(avatarUrl) ? avatarUrl.find(Boolean) : avatarUrl;
    if (source) {
      target.textContent = '';
      const photo = document.createElement('img');
      photo.alt = '';
      photo.src = source;
      if (typeof photo.addEventListener === 'function') {
        photo.addEventListener('error', () => {
          photo.remove?.();
          target.textContent = Array.from(label)[0] || '你';
        }, { once: true });
      }
      target.append(photo);
      return;
    }
    target.textContent = Array.from(label)[0] || '你';
  }
  function applyBotAvatar(target) {
    target.setAttribute('role', 'img');
    target.setAttribute('aria-label', '微信机器人头像');
    target.textContent = '';
    const picture = document.createElement('picture');
    const darkSource = document.createElement('source');
    darkSource.media = '(prefers-color-scheme: dark)';
    darkSource.srcset = 'logo-dark.png';
    const photo = document.createElement('img');
    photo.alt = '';
    photo.src = 'logo.png';
    if (typeof photo.addEventListener === 'function') {
      photo.addEventListener('error', () => {
        picture.remove?.();
        target.textContent = '机';
      }, { once: true });
    }
    picture.append(darkSource, photo);
    target.append(picture);
  }
  function renderOwnerBadge() {
    const chip = element('Owner');
    if (!chip) return;
    const { name, avatarUrl } = syncOwnerIdentity();
    const visible = !!latest?.bound && !latest?.loginPending && !!(name || avatarUrl);
    chip.hidden = !visible;
    if (!visible) return;
    const avatar = element('OwnerAvatar');
    const label = element('OwnerName');
    if (avatar) applyAvatarImage(avatar, name || '已绑定微信账号', avatarUrl, latest?.ownerId || name);
    if (label) label.textContent = name || '已绑定微信账号';
  }
  async function ensureOwnerIdentity() {
    const current = syncOwnerIdentity();
    const lookupKey = latest?.ownerId || (latest?.bound ? 'bound' : 'default');
    if ((current.avatarUrl && current.name) || ownerFetchedKey === lookupKey || ownerFetchPromise) return;
    if (!window.bridge?.wxStatus || !window.bridge?.wxProfile) return;
    ownerFetchPromise = (async () => {
      try {
        const wxState = await window.bridge.wxStatus();
        if (!wxState?.connectionId) return;
        const prof = await window.bridge.wxProfile(wxState.connectionId);
        ownerFetchedKey = lookupKey;
        if (!prof?.ok) return;
        const nextName = prof.name || ownerProfile.name || '';
        const nextAvatar = prof.avatarUrl || ownerProfile.avatarUrl || null;
        if (nextName !== ownerProfile.name || nextAvatar !== ownerProfile.avatarUrl) {
          ownerProfile = { name: nextName, avatarUrl: nextAvatar };
          renderOwnerBadge();
          if (liveMessages.length) renderTranscript();
        }
      } catch {
        ownerFetchedKey = lookupKey;
      } finally {
        ownerFetchPromise = null;
      }
    })();
  }
  function renderTranscript() {
    const transcript = element('Transcript');
    const follow = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 80;
    const { name: ownerName, avatarUrl: ownerAvatarUrl } = syncOwnerIdentity();
    transcript.replaceChildren();
    if (!liveMessages.length) {
      const box = document.createElement('div'); box.className = 'bot-transcript-empty';
      const mark = document.createElement('span'); mark.className = 'bot-transcript-empty-mark'; mark.setAttribute('aria-hidden', 'true');
      const title = document.createElement('strong'); title.textContent = '暂无收发记录';
      const detail = document.createElement('p'); detail.className = 'hint';
      detail.textContent = latest?.bound ? '请在微信中私聊机器人，或点击上方「发送测试通知」。' : '扫码连接微信机器人后，实时对话与推送记录会显示在这里。';
      box.append(mark, title, detail); transcript.append(box); return;
    }
    let day;
    for (const message of liveMessages) {
      if (message.at) {
        const date = new Date(message.at).toLocaleDateString('zh-CN');
        if (date !== day) {
          const divider = document.createElement('span'); divider.className = 'bot-record-day';
          divider.textContent = date === new Date().toLocaleDateString('zh-CN') ? '今天' : date;
          transcript.append(divider); day = date;
        }
      }
      const incoming = message.direction === 'in'; const row = document.createElement('article'); row.className = `bot-message${incoming ? ' is-owner' : ''}`;
      const avatar = document.createElement('span'); avatar.className = 'bot-message-avatar';
      if (incoming) applyAvatarImage(avatar, ownerName || '你', ownerAvatarUrl, latest?.ownerId || 'owner');
      else applyBotAvatar(avatar);
      const body = document.createElement('div'); body.className = 'bot-message-content'; const meta = document.createElement('div'); meta.className = 'bot-message-meta';
      const sender = document.createElement('strong'); sender.className = 'bot-message-sender';
      sender.textContent = incoming ? (ownerName || '你') : '微信机器人';
      meta.append(sender);
      if (message.at) {
        const atTime = document.createElement('time');
        atTime.className = 'bot-message-time';
        atTime.textContent = clock(message.at).slice(0, 5);
        meta.append(atTime);
      }
      const kindLabel = message.kind === 'notification' ? '待办/订阅推送' : message.kind === 'test' ? '测试通知' : message.kind === 'voice' ? '语音指令' : '';
      if (kindLabel) meta.append(tag(kindLabel, message.kind === 'notification' ? 'push' : message.kind === 'voice' ? 'model' : 'connection'));
      if (deliveryLabels[message.delivery]) {
        const deliveryTone = message.delivery === 'accepted' ? 'ok' : message.delivery === 'failed' ? 'error' : message.delivery === 'queued' ? 'running' : 'unknown';
        meta.append(tag(deliveryLabels[message.delivery], deliveryTone));
      }
      const bubble = document.createElement('p'); bubble.className = 'bot-message-text'; bubble.textContent = message.text || (message.kind === 'test' ? '测试通知' : message.kind === 'notification' ? '待办通知' : '回复未确认送达'); body.append(meta, bubble); row.append(avatar, body); transcript.append(row);
    }
    if (follow) transcript.scrollTop = transcript.scrollHeight;
  }
  function renderLogs() {
    const list = element('Logs'), filter = element('LogFilter').value || 'all';
    const follow = list.scrollHeight - list.scrollTop - list.clientHeight < 50;
    const flows = flowEntries.filter((entry) => filter === 'all' || entry.source === filter);
    const grouped = new Set(flowEntries.map((entry) => entry.id));
    const entries = logEntries.filter((entry) => !grouped.has(entry.flowId) && (filter === 'all' || entry.source === filter));
    list.replaceChildren();
    if (!entries.length && !flows.length) { const empty = document.createElement('li'); empty.className = 'hint'; empty.textContent = '暂无运行日志。'; list.append(empty); return; }
    const timeline = [...entries, ...flows].sort((left, right) => left.at - right.at);
    for (const entry of timeline) {
      if (entry.steps) {
        const item = document.createElement('li'); item.className = 'bot-request';
        const details = expandable(entry.id, expandedFlows);
        const summary = document.createElement('summary');
        const time = document.createElement('time'); time.textContent = clock(entry.at);
        const title = document.createElement('span'); title.textContent = entry.title;
        summary.append(time, tag(logSources[entry.source], entry.source), tag(outcomes[entry.status], entry.status), title);
        appendDuration(summary, entry.duration);
        const content = document.createElement('div'); content.className = 'bot-request-content';
        content.append(renderSteps(entry)); details.append(summary, content); item.append(details); list.append(item); continue;
      }
      const row = document.createElement('li'); row.className = 'bot-log-row'; row.dataset.level = entry.level;
      const time = document.createElement('time'); time.textContent = clock(entry.at);
      const message = document.createElement('span'); message.textContent = entry.message;
      row.append(time, tag(logSources[entry.source] || '机器人', entry.source), message);
      if (entry.level !== 'info') row.append(tag(entry.level === 'warn' ? '警告' : '错误', entry.level));
      list.append(row);
    }
    if (follow) list.scrollTop = list.scrollHeight;
  }
  function expandable(id, set) {
    const details = document.createElement('details'); details.open = set.has(id);
    details.addEventListener('toggle', () => { if (details.open) set.add(id); else set.delete(id); });
    return details;
  }
  function appendDuration(parent, duration) {
    if (duration == null) return;
    const label = document.createElement('small'); label.className = 'hint'; label.textContent = ` · ${duration} ms`; parent.append(label);
  }
  function requestOutcome(request) {
    const delivery = request.steps.findLast((step) => step.stage === 'delivery');
    const issue = request.steps.findLast((step) => !['delivery', 'result'].includes(step.stage) && ['blocked', 'error'].includes(step.status));
    const workbench = request.steps.findLast((step) => step.stage === 'workbench' && ['ok', 'empty'].includes(step.status));
    const empty = request.steps.findLast((step) => step.stage !== 'result' && step.status === 'empty');
    const result = request.steps.findLast((step) => step.stage === 'result');
    const receipt = { ok: '微信平台已接受，不代表手机已送达', unknown: '微信投递未确认', error: '微信投递失败', blocked: '未发送', running: '正在提交给微信' }[delivery?.status];
    const action = request.steps.findLast((step) => step.stage === 'action')?.message;
    const summary = request.status === 'queued' ? '等待处理' : action || workbench?.message
      || (request.status !== 'ok' && request.status !== 'running' && (issue?.message || empty?.message))
      || (result?.status === 'empty' ? '查询未返回结果' : result?.status === 'error' ? '处理失败' : request.reply ? '回复已生成' :
        request.status === 'running' ? '正在处理请求' : request.status === 'blocked' ? '请求已停止' : request.status === 'error' ? '处理失败' : '请求已完成');
    return `${summary.replace(/[。；]$/, '')}${receipt ? `；${receipt}` : ''}。`;
  }
  function renderDiagnostics(request) {
    const list = document.createElement('ul'); list.className = 'bot-request-diagnostics';
    const seen = new Set();
    for (const step of request.steps) {
      const facts = (step.facts || []).filter(([label, value]) => label !== '实际分支' && (label !== '队列等待' || value !== '0 ms'));
      if (step.stage === 'inbound' && step.status === 'ok' && !facts.length) continue;
      if (step.status === 'running' && !facts.length) continue;
      if (step.stage === 'result' && ['ok', 'empty', 'blocked'].includes(step.status)) continue;
      const key = JSON.stringify([step.stage, step.status, step.message, facts]);
      if (seen.has(key)) continue;
      seen.add(key);
      const row = document.createElement('li');
      const label = document.createElement('strong'); label.textContent = stages[step.stage] || '处理';
      const body = document.createElement('div');
      const message = document.createElement('span'); message.textContent = step.message;
      body.append(message);
      if (step.duration > 0) appendDuration(body, step.duration);
      if (facts.length) {
        const metadata = document.createElement('dl'); metadata.className = 'bot-step-facts';
        for (const [name, value] of facts) {
          const term = document.createElement('dt'); term.textContent = name;
          const desc = document.createElement('dd'); desc.textContent = value; metadata.append(term, desc);
        }
        body.append(metadata);
      }
      row.append(label, body); list.append(row);
    }
    return list;
  }
  function renderSteps(request) {
    const list = document.createElement('ol'); list.className = 'bot-request-steps';
    for (const [index, step] of request.steps.entries()) {
      const line = document.createElement('li');
      const branch = document.createElement(step.facts?.length ? 'summary' : 'div');
      const message = document.createElement('span'); message.textContent = `${step.message}${step.duration == null ? '' : ` · ${step.duration} ms`}`;
      branch.append(tag(stages[step.stage] || '处理', step.stage), tag(outcomes[step.status] || '待核对', step.status), message);
      if (step.facts?.length) {
        const details = expandable(`${request.id}:${index}:${step.at}`, expandedSteps);
        const facts = document.createElement('dl'); facts.className = 'bot-step-facts';
        for (const [label, value] of step.facts) {
          const term = document.createElement('dt'); term.textContent = label;
          const desc = document.createElement('dd'); desc.textContent = value; facts.append(term, desc);
        }
        details.append(branch, facts); line.append(details);
      } else line.append(...(branch.childNodes || branch.children));
      list.append(line);
    }
    return list;
  }
  function renderRequests() {
    const list = element('Requests');
    const ids = new Set(requestEntries.map((item) => item.id));
    for (const id of expandedRequests) if (!ids.has(id)) expandedRequests.delete(id);
    const position = list.scrollTop;
    list.replaceChildren();
    if (!requestEntries.length) {
      const empty = document.createElement('li'); empty.className = 'hint';
      empty.textContent = '收到微信消息后，可在这里查看每次请求的处理步骤。'; list.append(empty); return;
    }
    for (const request of [...requestEntries].reverse()) {
      const item = document.createElement('li'); item.className = 'bot-request'; item.dataset.status = request.status || 'unknown';
      const header = document.createElement('div'); header.className = 'bot-request-header';
      const time = document.createElement('time'); time.textContent = clock(request.at);
      const preview = document.createElement('span'); preview.className = 'bot-request-question'; preview.textContent = request.question;
      header.append(tag(outcomes[request.status] || '待核对', request.status), preview, time);
      const outcome = document.createElement('p'); outcome.className = 'bot-request-outcome'; outcome.textContent = requestOutcome(request);
      const details = expandable(request.id, expandedRequests); details.className = 'bot-request-details';
      const detailSummary = document.createElement('summary'); detailSummary.textContent = '回复与诊断';
      const content = document.createElement('div'); content.className = 'bot-request-content';
      if (request.reply) {
        const reply = document.createElement('div'); reply.className = 'bot-request-reply';
        const label = document.createElement('strong'); label.textContent = '回复正文';
        const message = document.createElement('p'); message.textContent = request.reply;
        reply.append(label, message); content.append(reply);
      }
      const diagnostics = renderDiagnostics(request);
      if (diagnostics.children.length) content.append(diagnostics);
      item.append(header, outcome);
      if (content.children.length) { details.append(detailSummary, content); item.append(details); }
      list.append(item);
    }
    list.scrollTop = position;
  }
  function drawScopes() {
    const list = element('Scopes'), search = normal(element('Search').value), source = element('ScopeSource').value, kind = element('ScopeKind').value;
    const days = Number(element('ScopeActivity').value), cutoff = Date.now() / 1000 - days * 86400;
    const catalog = new Map((latest?.settings?.scopes || []).map((item) => [item.key, item]));
    for (const item of choices) catalog.set(item.key, item);
    const filtered = [...catalog.values()].filter((item) => (!scopeOnly || selected.has(item.key)) && (!source || source === 'all' || item.provider === source)
      && (!kind || kind === 'all' || item.kind === kind) && (!days || item.lastMessageTime >= cutoff)
      && fuzzy(search, normal(`${item.name} ${item.id || ''}`)))
      .sort((left, right) => (right.lastMessageTime || 0) - (left.lastMessageTime || 0));
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE)); scopePage = Math.max(0, Math.min(scopePage, pages - 1)); list.replaceChildren();
    const visible = filtered.slice(scopePage * PAGE_SIZE, (scopePage + 1) * PAGE_SIZE);
    const bindSelection = (control, items) => {
      const button = element(control), added = items.filter((item) => !selected.has(item.key));
      const exceedsLimit = selected.size + added.length > MAX_SCOPES;
      button.disabled = !added.length || exceedsLimit;
      button.title = exceedsLimit ? '最多授权 500 个会话，请缩小筛选范围或减少已选会话。' : '';
      button.onclick = () => { if (!button.disabled) { for (const item of added) selected.add(item.key); drawScopes(); } };
      return exceedsLimit;
    };
    bindSelection('ScopeSelectPage', visible);
    const exceedsLimit = bindSelection('ScopeSelectAll', filtered);
    const clear = element('ScopeClearMatched');
    clear.disabled = !filtered.some((item) => selected.has(item.key));
    clear.onclick = () => { for (const item of filtered) selected.delete(item.key); drawScopes(); };
    const chips = element('ScopeSelected'); chips.replaceChildren(); chips.hidden = !selected.size;
    for (const key of selected) {
      const item = catalog.get(key); if (!item) continue;
      const chip = document.createElement('button'); chip.type = 'button'; chip.textContent = `${item.name} ×`;
      chip.setAttribute('aria-label', `移除 ${item.name}`); chip.onclick = () => { selected.delete(key); drawScopes(); }; chips.append(chip);
    }
    if (!filtered.length) { const empty = document.createElement('p'); empty.className = 'hint'; empty.textContent = catalog.size ? '没有匹配会话，可清除部分筛选。' : '请刷新会话以读取已连接的数据源。'; list.append(empty); }
    for (const item of visible) {
      const row = document.createElement('button'); row.type = 'button'; row.className = 'bot-scope-row';
      row.setAttribute('aria-pressed', String(selected.has(item.key))); row.disabled = !selected.has(item.key) && selected.size >= MAX_SCOPES;
      row.onclick = () => { if (selected.has(item.key)) selected.delete(item.key); else if (selected.size < MAX_SCOPES) selected.add(item.key); drawScopes(); };
      const label = document.createElement('span'); label.textContent = item.name;
      const activity = item.lastMessageTime ? `最近消息 ${activityDate.format(item.lastMessageTime * 1000)}` : '无活跃记录';
      const meta = document.createElement('small'); meta.textContent = `${item.provider === 'wechat' ? '微信' : 'WhatsApp'} · ${kinds[item.kind] || '会话'} · ${activity}`;
      const action = document.createElement('strong'); action.textContent = selected.has(item.key) ? '已选' : '加入';
      label.append(meta); row.append(label, action); list.append(row);
    }
    element('ScopeCount').textContent = `匹配 ${filtered.length} 项 · 已选 ${selected.size}/${MAX_SCOPES} 项 · 第 ${scopePage + 1}/${pages} 页${exceedsLimit ? '。全选超出上限，请缩小筛选范围。' : ''}`;
    const summary = element('ScopeSummary');
    if (summary) {
      summary.textContent = scopeMode === 'selected' ? `已选 ${selected.size}/${MAX_SCOPES} 项（按最近活跃排序）` : '已启用全部会话模式';
    }
    element('ScopePrev').disabled = scopePage === 0; element('ScopeNext').disabled = scopePage + 1 >= pages;
  }
  function syncScopeDrawer({ force = false } = {}) {
    const modeAll = element('ScopeModeAll'), modeSelected = element('ScopeModeSelected');
    const selectedMode = scopeMode === 'selected';
    if (modeAll) modeAll.setAttribute('aria-pressed', String(!selectedMode));
    if (modeSelected) modeSelected.setAttribute('aria-pressed', String(selectedMode));
    const hint = element('ScopeModeHint');
    if (hint) {
      hint.textContent = selectedMode
        ? '仅允许机器人访问下方勾选的会话（勾选完成后点击「保存指定会话」生效）。'
        : '默认包含所有未在「设置」中屏蔽的微信与 WhatsApp 会话（无需手动勾选即可使用）。';
    }
    const drawer = element('ScopeDrawer');
    if (drawer) {
      drawer.hidden = !selectedMode;
      if (force) drawer.open = selectedMode;
      drawer.dataset.enabled = String(selectedMode);
    }
    const policyActions = element('PolicyActions');
    if (policyActions) policyActions.hidden = !selectedMode;
    const summary = element('ScopeSummary');
    if (summary) summary.textContent = selectedMode ? `已选 ${selected.size}/${MAX_SCOPES} 项（按最近活跃排序）` : '已启用全部会话模式';
  }
  function clearSuccessHold(dismissed = false) {
    successHoldUntil = 0;
    successDismissed = dismissed;
    if (successHideTimer && typeof clearTimeout === 'function') clearTimeout(successHideTimer);
    successHideTimer = null;
  }
  function setStageSteps(states) {
    const container = element('StageSteps');
    const nodes = container?.children || [];
    for (let index = 0; index < nodes.length; index++) {
      const node = nodes[index];
      const state = states[index] || 'idle';
      if (node.dataset) node.dataset.state = state;
      const dot = node.children?.[0];
      if (dot) dot.textContent = state === 'done' ? '✓' : String(index + 1);
    }
  }
  function renderConnectionStage(result) {
    const scanEl = element('Scan');
    if (!scanEl) return;
    if (result?.loginPending || result?.phase === 'connecting') {
      loginFlowActive = true;
      clearSuccessHold();
    } else if (result?.phase === 'online' && loginFlowActive) {
      loginFlowActive = false;
      successDismissed = false;
      successHoldUntil = Date.now() + 3600;
      if (successHideTimer && typeof clearTimeout === 'function') clearTimeout(successHideTimer);
      if (typeof setTimeout === 'function') {
        successHideTimer = setTimeout(() => {
          successHideTimer = null;
          if (latest) renderConnectionStage(latest);
        }, 3650);
        successHideTimer.unref?.();
      }
    } else if ((!result?.connected && !result?.loginPending) || result?.phase === 'error') {
      loginFlowActive = false;
      clearSuccessHold();
    }

    const preparingQr = !!result?.loginPending && !result?.qr;
    const waitingQr = !!result?.loginPending && !!result?.qr;
    const isConnectingChannel = !result?.loginPending && (result?.phase === 'connecting' || (result?.connected && result?.phase === 'reconnecting' && loginFlowActive));
    const showSuccess = !result?.loginPending && result?.phase === 'online' && !successDismissed && Date.now() < successHoldUntil;
    const showStage = !!result?.loginPending || isConnectingChannel || showSuccess;

    scanEl.hidden = !showStage;
    if (!showStage) {
      if (scanEl.dataset) scanEl.dataset.stage = 'hidden';
      element('Cancel').hidden = true;
      element('Qr').hidden = true;
      element('Qr').removeAttribute('src');
      return;
    }

    const qrView = element('QrView');
    const qrWrap = element('QrWrap');
    const overlay = element('ScanOverlay');
    const progressEl = element('StageProgress');
    const successEl = element('StageSuccess');
    const isConfirm = waitingQr && result.phase === 'confirm';

    if (waitingQr) {
      if (scanEl.dataset) scanEl.dataset.stage = isConfirm ? 'confirm' : 'scan';
      setStageSteps(['active', 'idle', 'idle']);
      if (qrView) qrView.hidden = false;
      if (progressEl) progressEl.hidden = true;
      if (successEl) successEl.hidden = true;
      if (qrWrap?.dataset) qrWrap.dataset.scanned = String(isConfirm);
      if (overlay) overlay.hidden = !isConfirm;
      const scanTitle = element('ScanTitle');
      const scanHint = element('ScanHint');
      if (scanTitle) scanTitle.textContent = isConfirm ? '已在微信扫码，请在手机确认' : '请使用微信扫一扫';
      if (scanHint) scanHint.textContent = isConfirm ? '检测到二维码已被扫描，请在手机微信点击「确认登录」。' : '打开手机微信扫描二维码，并在手机上点击确认登录。';
      element('Cancel').textContent = isConfirm ? '取消登录' : '取消扫码';
      element('Cancel').hidden = false;
      element('Qr').hidden = false;
      if (element('Qr').getAttribute('src') !== result.qr) element('Qr').src = result.qr;
      return;
    }

    element('Qr').hidden = true;
    element('Qr').removeAttribute('src');
    if (qrView) qrView.hidden = true;
    if (overlay) overlay.hidden = true;
    if (qrWrap?.dataset) qrWrap.dataset.scanned = 'false';

    if (preparingQr || isConnectingChannel) {
      if (scanEl.dataset) scanEl.dataset.stage = preparingQr ? 'prepare' : 'connecting';
      setStageSteps(preparingQr ? ['active', 'idle', 'idle'] : ['done', 'active', 'idle']);
      if (progressEl) progressEl.hidden = false;
      if (successEl) successEl.hidden = true;
      const progressTitle = element('ProgressTitle');
      const progressHint = element('ProgressHint');
      if (progressTitle) progressTitle.textContent = preparingQr ? '正在获取微信登录二维码…' : '正在建立微信消息通道…';
      if (progressHint) progressHint.textContent = preparingQr ? '正在请求平台分配扫码会话，请稍候。' : '扫码确认已通过，正在同步账号信息与消息游标，通常只需 1–3 秒。';
      element('Cancel').textContent = '取消扫码';
      element('Cancel').hidden = !result?.loginPending;
      return;
    }

    if (scanEl.dataset) scanEl.dataset.stage = 'online';
    setStageSteps(['done', 'done', 'done']);
    if (progressEl) progressEl.hidden = true;
    if (successEl) successEl.hidden = false;
    element('Cancel').hidden = true;
    const successHint = element('SuccessHint');
    if (successHint) {
      successHint.textContent = result.recipientReady
        ? '通道与账号已就绪，可在右侧配置权限，或直接向微信机器人发消息。'
        : '连接已建立。请在微信私聊机器人发送任意一句话（如「我的待办」），即可启用通知推送。';
    }
    const stageTest = element('StageTest');
    if (stageTest) stageTest.hidden = !result.bound || !result.recipientReady;
  }
  function renderCapabilities(result) {
    const modelReady = !!result?.modelReady;
    const modelStatus = result?.modelStatus || (modelReady ? 'ready' : 'unconfigured');
    const modelName = result?.modelName || '';
    const banner = element('AiBanner');
    const titleEl = element('AiTitle');
    const pathEl = element('AiPath');
    const stateEl = element('ModelState');
    const goAiBtn = element('GoAi');

    if (stateEl) {
      stateEl.hidden = false;
      if (modelReady) {
        stateEl.textContent = '对话与总结模型已就绪，可执行自由对话、聊天汇总与本地待办操作。';
      } else if (modelStatus === 'unsupported') {
        stateEl.textContent = '当前尚未配置可用 AI 模型（当前场景主用模型为本地 Agent 或非 HTTPS 地址，暂不支持机器人调用）；请前往「设置 → AI 能力」配置 HTTPS 模型或 Ollama。';
      } else {
        stateEl.textContent = '当前尚未配置可用 AI 模型：自由对话与群聊总结暂不可用，但「推送新待办」「查询工作台待办」与「帮助」仍可本地运行。';
      }
    }
    if (banner?.dataset) {
      banner.dataset.state = modelReady ? 'ready' : 'warn';
    }
    if (titleEl) {
      titleEl.textContent = modelReady
        ? (modelName ? `AI 模型已就绪 · ${modelName}` : 'AI 模型已就绪')
        : modelStatus === 'unsupported'
          ? '当前 AI 模型暂不支持机器人调用'
          : '尚未配置 AI 能力模型';
    }
    if (pathEl) pathEl.textContent = '设置 → AI 能力';
    if (goAiBtn) {
      goAiBtn.hidden = false;
      goAiBtn.textContent = modelReady ? '管理模型' : '前往配置 AI 模型 →';
      goAiBtn.className = modelReady ? 'quiet' : 'primary';
    }
    const aiGroups = document.querySelectorAll?.('#wechatBotCapGroups .bot-cap-ai-group') || [];
    for (const group of aiGroups) {
      if (group.dataset) group.dataset.aiLocked = String(!modelReady);
      const badge = group.querySelector?.('[data-ai-badge]');
      if (badge) {
        badge.textContent = modelReady ? 'AI 驱动 · 已就绪' : '需先配置 AI';
      }
    }
  }
  function openAiModelSettings() {
    if (typeof window.openSummaryModelSettings === 'function') {
      window.openSummaryModelSettings();
      return;
    }
    if (typeof switchPage === 'function') switchPage('settings');
    document.querySelector?.('[data-setting="models"]')?.click?.();
  }
  function render(result, { reset = false, keepDraft = false } = {}) {
    if (!result?.ok) return;
    const bindingChanged = latest?.bound !== result.bound;
    latest = result;
    element('Status').textContent = phases[result.phase] || '状态未知';
    element('Status').dataset.online = String(result.phase === 'online');
    element('Card').dataset.empty = String(!result.connected && !result.loginPending);
    element('ConnectionState').textContent = result.error || (result.bound
      ? (result.recipientReady ? '扫码账号已确认 · 可接收通知与处理指令' : '扫码账号已确认 · 基础能力已默认开启。因微信协议限制，请先用该微信向机器人发一条消息（如「你好」），即可解锁测试通知与推送。')
      : result.connected ? '平台未返回可验证的扫码账号。请重新扫码；账号确认前不会开放查询或推送。' : '用微信扫码并在手机上确认。无需绑定码。');
    element('Disconnect').hidden = !result.connected || !!result.loginPending;
    element('Connect').textContent = result.connected ? '重新扫码' : '扫码登录微信机器人';
    element('Connect').hidden = !!result.loginPending;
    element('Resume').hidden = !result.connected || !['error', 'disconnected'].includes(result.phase);
    renderConnectionStage(result);
    element('Test').hidden = !result.bound || !!result.loginPending;
    element('Test').disabled = result.phase !== 'online' || !result.recipientReady;
    element('Test').title = !result.recipientReady
      ? '微信协议机制限制：扫码后需先用手机向机器人发送任意消息，微信才会下发可推送凭证'
      : '';
    element('Policies').hidden = !result.bound || !!result.loginPending;
    element('PolicyLocked').hidden = result.bound && !result.loginPending;
    renderCapabilities(result);
    renderOwnerBadge();
    void ensureOwnerIdentity();
    if (reset || bindingChanged) { liveMessages = []; liveRevision = -1; renderTranscript(); }
    const fingerprint = JSON.stringify(result.settings);
    if (reset || bindingChanged || fingerprint !== lastSettings) {
      lastSettings = fingerprint;
      if (!keepDraft) {
        for (const [id, key] of Object.entries(options)) element(id).checked = result.settings?.[key] === true;
        selected = new Set((result.settings?.scopes || []).map((item) => item.key));
        const hasLegacyWhitelist = (result.settings?.scopes?.length || 0) > 0;
        scopeMode = result.settings?.scopeMode || (hasLegacyWhitelist ? 'selected' : 'all');
        syncScopeDrawer({ force: true });
      }
      drawScopes();
    }
    const delivery = result.lastDelivery; element('Delivery').textContent = delivery ? deliveryLabels[delivery.status] + (delivery.error ? ` · ${delivery.error}` : '') : '';
  }
  function renderSubscriptions(items = []) {
    const list = element('SubList');
    if (!list) return;
    list.replaceChildren();
    if (!items.length) {
      const empty = document.createElement('li');
      empty.className = 'hint';
      empty.textContent = '暂无订阅规则。添加关键词后，命中授权会话新消息将自动提醒。';
      list.append(empty);
      return;
    }
    for (const item of items) {
      const row = document.createElement('li');
      row.className = 'bot-sub-row';
      const info = document.createElement('div');
      info.className = 'bot-sub-info';
      const title = document.createElement('span');
      title.className = 'bot-sub-title';
      title.textContent = item.kind === 'chat' ? `会话：${item.chatName || item.chatId}` : `关键词：「${item.keyword}」`;
      const meta = document.createElement('span');
      meta.className = 'bot-sub-meta';
      meta.textContent = `${item.enabled ? '已开启' : '已暂停'} · 命中 ${item.hitCount || 0} 次`;
      info.append(title, meta);

      const actions = document.createElement('div');
      actions.className = 'bot-sub-actions';
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'quiet';
      toggleBtn.textContent = item.enabled ? '暂停' : '开启';
      toggleBtn.onclick = async () => {
        const res = await window.bridge?.assistantSubscriptionToggle?.(item.id, !item.enabled);
        if (res?.ok && Array.isArray(res.subscriptions)) renderSubscriptions(res.subscriptions);
      };
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'quiet danger';
      delBtn.textContent = '移除';
      delBtn.onclick = async () => {
        const res = await window.bridge?.assistantSubscriptionDelete?.(item.id);
        if (res?.ok && Array.isArray(res.subscriptions)) renderSubscriptions(res.subscriptions);
      };
      actions.append(toggleBtn, delBtn);
      row.append(info, actions);
      list.append(row);
    }
  }
  async function refreshSubscriptions() {
    if (!element('SubList') || !window.bridge?.assistantSubscriptions) return;
    try {
      const res = await window.bridge.assistantSubscriptions();
      if (res?.ok && Array.isArray(res.subscriptions)) renderSubscriptions(res.subscriptions);
    } catch {}
  }
  async function refreshTranscript() { if (!latest || latest.transcriptRevision === liveRevision) return; const stamp = revision; const result = await invoke('conversation'); if (!result?.ok || stamp !== revision || result.revision < liveRevision) return; liveRevision = result.revision; liveMessages = result.messages; renderTranscript(); }
  async function refreshLogs() { if (!latest || latest.logRevision === logRevision) return; const stamp = revision; const result = await invoke('logs'); if (!result?.ok || stamp !== revision || result.revision < logRevision) return; logRevision = result.revision; logEntries = result.entries; requestEntries = result.requests || []; flowEntries = result.flows || [];
    const active = new Set([...requestEntries, ...flowEntries].map(({ id }) => id));
    for (const id of expandedSteps) if (!active.has(id.split(':')[0])) expandedSteps.delete(id);
    for (const id of expandedFlows) if (!active.has(id)) expandedFlows.delete(id);
    renderLogs(); renderRequests(); }
  document.addEventListener('DOMContentLoaded', () => {
    if (!element('Card') || !window.bridge?.wechatBot) return;
    async function act(action, data) {
      if (busy) return;
      busy = true; revision++;
      const feedback = action === 'configure' || action === 'scopes' ? element('Feedback') : element('Delivery');
      feedback.textContent = '';
      try {
        const result = await invoke(action, data);
        if (!result?.ok) { feedback.textContent = result?.error || '操作未完成，请重试。'; return; }
        if (action === 'scopes') {
          scopesLoaded = true; choices = result.scopes || []; drawScopes();
          if (!choices.length) feedback.textContent = '没有可授权会话，请检查数据源后刷新。';
        } else {
          if (action === 'connect' || action === 'resume') loginFlowActive = true;
          if (action === 'disconnect' || action === 'cancel') {
            loginFlowActive = false;
            clearSuccessHold();
          }
          if (action === 'disconnect') {
            choices = [];
            scopesLoaded = false;
            ownerProfile = { name: '', avatarUrl: null };
            ownerFetchedKey = null;
          }
          render(result, { reset: action === 'disconnect', keepDraft: action === 'configure' });
          if (action === 'configure') feedback.textContent = '配置已保存。';
          await Promise.all([refreshTranscript(), refreshLogs()]);
        }
      } catch { feedback.textContent = '操作未完成，请重试。'; }
      finally { busy = false; }
    }
    function collectPolicyPayload() {
      const push = !!element('Push')?.checked;
      const workbench = !!element('Workbench')?.checked;
      const history = !!element('History')?.checked;
      return {
        push,
        chat: true,
        workbench,
        workbenchWrite: workbench,
        history,
        allowCloud: true,
        scopeMode,
        scopes: scopeMode === 'selected' ? [...selected] : [],
      };
    }
    element('Connect').onclick = () => act('connect');
    element('OpenPage').onclick = () => switchPage('api', { accessTab: 'bot' });
    element('Cancel').onclick = () => act('cancel');
    element('Resume').onclick = () => act('resume');
    if (element('StageDismiss')) element('StageDismiss').onclick = () => {
      clearSuccessHold(true);
      if (latest) renderConnectionStage(latest);
    };
    if (element('StageTest')) element('StageTest').onclick = () => act('test');
    if (element('GoAi')) element('GoAi').onclick = openAiModelSettings;
    element('Disconnect').onclick = async () => {
      if (await confirmAction({ title: '断开微信机器人？', message: '将清除本机机器人凭据和权限。', confirmText: '断开并清除', danger: true })) await act('disconnect');
    };
    element('Test').onclick = () => act('test');
    renderCapabilities(null);
    void refreshSubscriptions();
    if (element('SubForm')) {
      element('SubForm').onsubmit = async (event) => {
        event.preventDefault();
        const input = element('SubInput');
        const keyword = String(input?.value || '').trim();
        if (!keyword || !window.bridge?.assistantSubscriptionUpsert) return;
        const res = await window.bridge.assistantSubscriptionUpsert({ kind: 'keyword', keyword, provider: 'all', enabled: true });
        if (res?.ok) {
          if (input) input.value = '';
          if (Array.isArray(res.subscriptions)) renderSubscriptions(res.subscriptions);
        }
      };
    }
    window.bridge?.onAssistantUpdated?.((ev) => {
      if (ev?.type === 'subscriptions-updated') void refreshSubscriptions();
    });
    element('LogFilter').onchange = renderLogs;
    function monitorMode(events) {
      element('RequestsMode').setAttribute('aria-pressed', String(!events));
      element('EventsMode').setAttribute('aria-pressed', String(events));
      element('Requests').hidden = events; element('Events').hidden = !events; element('LogFilterWrap').hidden = !events;
    }
    element('RequestsMode').onclick = () => monitorMode(false);
    element('EventsMode').onclick = () => monitorMode(true);
    element('LoadScopes').onclick = () => act('scopes');
    const resetPage = () => { scopePage = 0; drawScopes(); };
    element('Search').oninput = element('ScopeSource').onchange = element('ScopeKind').onchange = element('ScopeActivity').onchange = resetPage;
    element('ScopeOnly').onclick = () => { scopeOnly = !scopeOnly; element('ScopeOnly').setAttribute('aria-pressed', String(scopeOnly)); resetPage(); };
    element('ScopePrev').onclick = () => { scopePage--; drawScopes(); element('Scopes').scrollTop = 0; };
    element('ScopeNext').onclick = () => { scopePage++; drawScopes(); element('Scopes').scrollTop = 0; };
    const autoSavePolicy = () => {
      if (!latest?.bound || latest?.loginPending) return;
      if (scopeMode === 'selected' && element('History')?.checked && !selected.size) {
        if (element('Feedback')) element('Feedback').textContent = '请在下方勾选至少一个会话并点击「保存指定会话」。';
        return;
      }
      void act('configure', collectPolicyPayload());
    };
    for (const id of Object.keys(options)) {
      const control = element(id);
      if (control) control.onchange = autoSavePolicy;
    }
    if (element('ScopeModeAll')) element('ScopeModeAll').onclick = () => {
      scopeMode = 'all';
      syncScopeDrawer({ force: true });
      autoSavePolicy();
    };
    if (element('ScopeModeSelected')) element('ScopeModeSelected').onclick = () => {
      scopeMode = 'selected';
      syncScopeDrawer({ force: true });
      if (!scopesLoaded && latest?.bound && !latest?.loginPending) void act('scopes');
      if (element('Feedback') && !selected.size) element('Feedback').textContent = '请勾选要开放的会话，然后点击「保存指定会话」。';
    };
    element('Policies').onsubmit = (event) => {
      event.preventDefault();
      void act('configure', collectPolicyPayload());
    };
    window.refreshWechatBot = async () => {
      if (busy || refreshing || !element('Card').getClientRects().length) return;
      const stamp = revision; refreshing = true;
      try {
        const result = await invoke('status');
        if (stamp !== revision) return;
        render(result);
        await Promise.all([refreshTranscript(), refreshLogs(), refreshSubscriptions()]);
        if (stamp === revision && latest?.bound && !latest.loginPending && !scopesLoaded) await act('scopes');
      } catch {} finally { refreshing = false; }
    };
    setInterval(window.refreshWechatBot, 1200); drawScopes();
  });
})();
