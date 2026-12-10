(function () {
  'use strict';
  const element = (id) => document.getElementById(`wechatBot${id}`);
  const invoke = (action, data) => window.bridge.wechatBot(action, data);
  const phases = { disconnected: '尚未连接', connecting: '正在连接', scan: '等待扫码', confirm: '等待手机确认', online: '已连接', reconnecting: '正在重连', error: '连接异常' };
  const options = { Push: 'push', Chat: 'chat', Workbench: 'workbench', History: 'history', Cloud: 'allowCloud' };
  const logSources = { connection: '微信连接', access: '接收人与权限', message: '消息处理', push: '待办推送' };
  const deliveryLabels = { queued: '通知排队中', accepted: '平台已接受', failed: '发送失败', unknown: '结果未知' };
  const PAGE_SIZE = 30;
  const MAX_SCOPES = 500;
  const kinds = { group: '群聊', contact: '联系人', channel: '频道', other: '其他' };
  let latest, busy = false, refreshing = false, choices = [], selected = new Set(), lastSettings, revision = 0, scopesLoaded = false;
  let liveRevision = -1, liveMessages = [], logRevision = -1, logEntries = [], scopePage = 0, scopeOnly = false;
  const clock = (at) => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const normal = (value) => String(value || '').normalize('NFKC').trim().toLocaleLowerCase();
  const fuzzy = (query, value) => {
    if (!query || value.includes(query)) return true;
    let offset = 0;
    for (const char of query) { offset = value.indexOf(char, offset); if (offset < 0) return false; offset++; }
    return true;
  };
  function renderTranscript() {
    const transcript = element('Transcript');
    const follow = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 80;
    transcript.replaceChildren();
    if (!liveMessages.length) { const empty = document.createElement('p'); empty.className = 'hint'; empty.textContent = latest?.bound ? '暂无收发记录。请在微信中私聊机器人，或发送测试通知。' : '扫码连接机器人后，这里会显示收发记录。'; transcript.append(empty); return; }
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
      avatar.setAttribute('role', 'img'); avatar.setAttribute('aria-label', incoming ? '个人头像占位' : '机器人头像');
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('viewBox', '0 0 24 24'); icon.setAttribute('aria-hidden', 'true');
      const glyph = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      glyph.setAttribute('d', incoming ? 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM5 21v-2a7 7 0 0 1 14 0v2' : 'M12 3v4M8 7h8a4 4 0 0 1 4 4v5a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4v-5a4 4 0 0 1 4-4Zm1 5h1m4 0h1m-6 4h6');
      icon.append(glyph); avatar.append(icon);
      const body = document.createElement('div'); body.className = 'bot-message-content'; const meta = document.createElement('div'); meta.className = 'bot-message-meta';
      meta.textContent = [incoming ? '你' : '微信机器人', message.at ? clock(message.at).slice(0, 5) : '',
        message.kind === 'notification' ? '待办推送' : message.kind === 'test' ? '测试通知' : '', deliveryLabels[message.delivery]].filter(Boolean).join(' · ');
      const bubble = document.createElement('p'); bubble.className = 'bot-message-text'; bubble.textContent = message.text || (message.kind === 'test' ? '测试通知' : message.kind === 'notification' ? '待办通知' : '回复未确认送达'); body.append(meta, bubble); row.append(avatar, body); transcript.append(row);
    }
    if (follow) transcript.scrollTop = transcript.scrollHeight;
  }
  function renderLogs() {
    const list = element('Logs'), filter = element('LogFilter').value || 'all';
    const follow = list.scrollHeight - list.scrollTop - list.clientHeight < 50;
    const entries = logEntries.filter((entry) => filter === 'all' || entry.source === filter); list.replaceChildren();
    if (!entries.length) { const empty = document.createElement('li'); empty.className = 'hint'; empty.textContent = '暂无运行日志。'; list.append(empty); return; }
    for (const entry of entries) { const row = document.createElement('li'); row.className = 'bot-log-row'; row.dataset.level = entry.level; const time = document.createElement('time'); time.textContent = clock(entry.at); const source = document.createElement('span'); source.className = 'hint'; source.textContent = logSources[entry.source] || '机器人'; const message = document.createElement('span'); message.textContent = entry.message; row.append(time, source, message); list.append(row); }
    if (follow) list.scrollTop = list.scrollHeight;
  }
  function drawScopes() {
    const list = element('Scopes'), search = normal(element('Search').value), source = element('ScopeSource').value, kind = element('ScopeKind').value;
    const catalog = new Map((latest?.settings?.scopes || []).map((item) => [item.key, item]));
    for (const item of choices) catalog.set(item.key, item);
    const filtered = [...catalog.values()].filter((item) => (!scopeOnly || selected.has(item.key)) && (!source || source === 'all' || item.provider === source) && (!kind || kind === 'all' || item.kind === kind) && fuzzy(search, normal(`${item.name} ${item.id || ''}`)));
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE)); scopePage = Math.max(0, Math.min(scopePage, pages - 1)); list.replaceChildren();
    const chips = element('ScopeSelected'); chips.replaceChildren(); chips.hidden = !selected.size;
    for (const key of selected) {
      const item = catalog.get(key); if (!item) continue;
      const chip = document.createElement('button'); chip.type = 'button'; chip.textContent = `${item.name} ×`;
      chip.setAttribute('aria-label', `移除 ${item.name}`); chip.onclick = () => { selected.delete(key); drawScopes(); }; chips.append(chip);
    }
    if (!filtered.length) { const empty = document.createElement('p'); empty.className = 'hint'; empty.textContent = catalog.size ? '没有匹配会话，可清除部分筛选。' : '请刷新会话以读取已连接的数据源。'; list.append(empty); }
    for (const item of filtered.slice(scopePage * PAGE_SIZE, (scopePage + 1) * PAGE_SIZE)) {
      const row = document.createElement('button'); row.type = 'button'; row.className = 'bot-scope-row';
      row.setAttribute('aria-pressed', String(selected.has(item.key))); row.disabled = !selected.has(item.key) && selected.size >= MAX_SCOPES;
      row.onclick = () => { if (selected.has(item.key)) selected.delete(item.key); else if (selected.size < MAX_SCOPES) selected.add(item.key); drawScopes(); };
      const label = document.createElement('span'); label.textContent = item.name;
      const meta = document.createElement('small'); meta.textContent = `${item.provider === 'wechat' ? '微信' : 'WhatsApp'} · ${kinds[item.kind] || '会话'}`;
      const action = document.createElement('strong'); action.textContent = selected.has(item.key) ? '已选' : '加入';
      label.append(meta); row.append(label, action); list.append(row);
    }
    element('ScopeCount').textContent = `匹配 ${filtered.length} 项 · 已选 ${selected.size} 项 · 第 ${scopePage + 1}/${pages} 页`; element('ScopePrev').disabled = scopePage === 0; element('ScopeNext').disabled = scopePage + 1 >= pages;
  }
  function render(result, reset = false) {
    if (!result?.ok) return;
    const bindingChanged = latest?.bound !== result.bound;
    latest = result;
    element('Status').textContent = phases[result.phase] || '状态未知';
    element('Status').dataset.online = String(result.phase === 'online');
    element('Card').dataset.empty = String(!result.connected && !result.loginPending);
    element('ConnectionState').textContent = result.error || (result.bound
      ? (result.recipientReady ? '扫码账号已确认 · 可接收通知' : '扫码账号已确认。请用该微信账号先给机器人发一条普通消息，以启用投递。')
      : result.connected ? '平台未返回可验证的扫码账号。请重新扫码；账号确认前不会开放查询或推送。' : '用微信扫码并在手机上确认。无需绑定码。');
    element('Disconnect').hidden = !result.connected || !!result.loginPending;
    element('Connect').textContent = result.connected ? '重新扫码' : '扫码登录微信机器人';
    element('Connect').hidden = !!result.loginPending;
    element('Resume').hidden = !result.connected || !['error', 'disconnected'].includes(result.phase);
    element('Scan').hidden = !result.loginPending;
    element('Cancel').hidden = !result.loginPending;
    element('Qr').hidden = !result.qr;
    if (result.qr) { if (element('Qr').getAttribute('src') !== result.qr) element('Qr').src = result.qr; }
    else element('Qr').removeAttribute('src');
    element('Test').hidden = !result.bound || !!result.loginPending;
    element('Test').disabled = result.phase !== 'online' || !result.recipientReady;
    element('Policies').hidden = !result.bound || !!result.loginPending;
    element('PolicyLocked').hidden = result.bound && !result.loginPending;
    element('ModelState').hidden = !result.bound || !(result.settings?.chat || result.settings?.history);
    element('ModelState').textContent = result.modelReady ? '对话模型可用' : '暂无获准的对话模型，请检查工作台模型和外部模型权限。';
    if (reset || bindingChanged) { liveMessages = []; liveRevision = -1; renderTranscript(); }
    const fingerprint = JSON.stringify(result.settings); if (reset || fingerprint !== lastSettings) { lastSettings = fingerprint; for (const [id, key] of Object.entries(options)) element(id).checked = result.settings?.[key] === true; selected = new Set((result.settings?.scopes || []).map((item) => item.key)); drawScopes(); }
    const delivery = result.lastDelivery; element('Delivery').textContent = delivery ? deliveryLabels[delivery.status] + (delivery.error ? ` · ${delivery.error}` : '') : '';
  }
  async function refreshTranscript() { if (!latest || latest.transcriptRevision === liveRevision) return; const stamp = revision; const result = await invoke('conversation'); if (!result?.ok || stamp !== revision || result.revision < liveRevision) return; liveRevision = result.revision; liveMessages = result.messages; renderTranscript(); }
  async function refreshLogs() { if (!latest || latest.logRevision === logRevision) return; const stamp = revision; const result = await invoke('logs'); if (!result?.ok || stamp !== revision || result.revision < logRevision) return; logRevision = result.revision; logEntries = result.entries; renderLogs(); }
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
          if (action === 'disconnect') { choices = []; scopesLoaded = false; }
          render(result, action === 'disconnect' || action === 'configure');
          if (action === 'configure') feedback.textContent = '权限已保存。';
          await Promise.all([refreshTranscript(), refreshLogs()]);
        }
      } catch { feedback.textContent = '操作未完成，请重试。'; }
      finally { busy = false; }
    }
    element('Connect').onclick = () => act('connect');
    element('OpenPage').onclick = () => switchPage('api', { accessTab: 'bot' });
    element('Cancel').onclick = () => act('cancel');
    element('Resume').onclick = () => act('resume');
    element('Disconnect').onclick = async () => {
      if (await confirmAction({ title: '断开微信机器人？', message: '将清除本机机器人凭据和权限。', confirmText: '断开并清除', danger: true })) await act('disconnect');
    };
    element('Test').onclick = () => act('test');
    element('LogFilter').onchange = renderLogs;
    element('LoadScopes').onclick = () => act('scopes');
    const resetPage = () => { scopePage = 0; drawScopes(); };
    element('Search').oninput = element('ScopeSource').onchange = element('ScopeKind').onchange = resetPage;
    element('ScopeOnly').onclick = () => { scopeOnly = !scopeOnly; element('ScopeOnly').setAttribute('aria-pressed', String(scopeOnly)); resetPage(); };
    element('ScopePrev').onclick = () => { scopePage--; drawScopes(); element('Scopes').scrollTop = 0; };
    element('ScopeNext').onclick = () => { scopePage++; drawScopes(); element('Scopes').scrollTop = 0; };
    element('Policies').onsubmit = (event) => {
      event.preventDefault();
      void act('configure', { ...Object.fromEntries(Object.entries(options).map(([id, key]) => [key, element(id).checked])), scopes: [...selected] });
    };
    window.refreshWechatBot = async () => {
      if (busy || refreshing || !element('Card').getClientRects().length) return;
      const stamp = revision; refreshing = true;
      try {
        const result = await invoke('status');
        if (stamp !== revision) return;
        render(result);
        await Promise.all([refreshTranscript(), refreshLogs()]);
        if (stamp === revision && latest?.bound && !latest.loginPending && !scopesLoaded) await act('scopes');
      } catch {} finally { refreshing = false; }
    };
    setInterval(window.refreshWechatBot, 1200); drawScopes();
  });
})();
