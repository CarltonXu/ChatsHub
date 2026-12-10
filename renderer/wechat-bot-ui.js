(function () {
  'use strict';
  const element = (id) => document.getElementById(`wechatBot${id}`);
  const invoke = (action, data) => window.bridge.wechatBot(action, data);
  const phases = { disconnected: '未连接或已暂停', connecting: '正在连接', scan: '请扫码连接', confirm: '请在手机上确认',
    online: '机器人在线', reconnecting: '连接中断，正在重试', error: '机器人连接异常' };
  const options = { Push: 'push', Workbench: 'workbench', History: 'history', Cloud: 'allowCloud' };
  let latest, busy = false, refreshing = false, choices = [], selected = new Set(), lastSettings, revision = 0;

  function render(result, reset = false) {
    if (!result?.ok) return;
    latest = result;
    element('Status').textContent = [phases[result.phase], result.bound ? '接收人已绑定' : '未绑定接收人',
      result.settings?.history ? (result.modelReady ? '问答模型可用' : '暂无获准的问答模型') : '', result.error].filter(Boolean).join(' · ');
    element('Disconnect').hidden = !result.connected && result.phase === 'disconnected';
    element('Connect').textContent = result.connected ? '重新扫码' : '扫码连接';
    element('Connect').disabled = ['connecting', 'scan', 'confirm'].includes(result.phase);
    element('Resume').hidden = !result.connected || !['error', 'disconnected'].includes(result.phase);
    element('Cancel').hidden = !result.loginPending;
    element('Qr').hidden = !result.qr;
    if (result.qr) { if (element('Qr').getAttribute('src') !== result.qr) element('Qr').src = result.qr; }
    else element('Qr').removeAttribute('src');
    element('Pair').hidden = result.phase !== 'online';
    element('Confirm').hidden = !result.pairing?.pending;
    element('PairNote').textContent = result.pairing?.pending ? '已收到正确绑定码。仅当这是你刚刚发送的消息时，在此确认。'
      : result.pairing?.code ? `请用自己的微信私聊机器人发送「绑定 ${result.pairing.code}」，两分钟内有效。` : '';
    element('Policies').hidden = !result.bound;
    const fingerprint = JSON.stringify(result.settings);
    if (reset || fingerprint !== lastSettings) {
      lastSettings = fingerprint;
      for (const [id, key] of Object.entries(options)) element(id).checked = result.settings?.[key] === true;
      selected = new Set((result.settings?.scopes || []).map((item) => item.key));
      if (reset) choices = [];
      drawScopes();
    }
    const delivery = result.lastDelivery;
    element('Delivery').textContent = delivery ? ({ queued: '通知排队中', accepted: '微信平台已接受发送', failed: '发送失败', unknown: '发送结果未知，不会自动重发' })[delivery.status]
      + (delivery.error ? ` · ${delivery.error}` : '') : '';
  }

  function drawScopes() {
    const list = element('Scopes'), search = element('Search');
    const catalog = new Map((latest?.settings?.scopes || []).map((item) => [item.key, item]));
    for (const item of choices) catalog.set(item.key, item);
    list.hidden = search.hidden = !catalog.size;
    const query = search.value.trim().toLocaleLowerCase();
    const matches = [...catalog.values()].filter((item) => !query || item.name.toLocaleLowerCase().includes(query));
    list.replaceChildren();
    const count = document.createElement('p'); count.className = 'hint';
    count.textContent = `已选 ${selected.size} / 30${matches.length > 50 ? ' · 只显示前 50 项，请缩小搜索范围' : ''}`;
    list.append(count);
    for (const item of matches.slice(0, 50)) {
      const row = document.createElement('label'), box = document.createElement('input');
      box.type = 'checkbox'; box.value = item.key; box.checked = selected.has(item.key);
      box.onchange = () => {
        if (!box.checked) selected.delete(item.key);
        else if (selected.size < 30) selected.add(item.key);
        else box.checked = false;
        count.textContent = `已选 ${selected.size} / 30`;
      };
      row.append(box, `${item.provider === 'wechat' ? '微信' : 'WhatsApp'} · ${item.name}`); list.append(row);
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!element('Card') || !window.bridge?.wechatBot) return;
    async function act(action, data) {
      if (busy) return;
      busy = true; revision++; element('Feedback').textContent = '';
      try {
        const result = await invoke(action, data);
        if (!result?.ok) { element('Feedback').textContent = result?.error || '操作未完成，请重试。'; return; }
        if (action === 'scopes') { choices = result.scopes; drawScopes(); if (!choices.length) element('Feedback').textContent = '没有可授权会话，请先连接数据源。'; }
        else render(result, ['confirm', 'disconnect'].includes(action));
        if (action === 'configure') element('Feedback').textContent = '机器人权限已保存。';
      } catch { element('Feedback').textContent = '操作未完成，请重试。'; }
      finally { busy = false; }
    }
    element('Connect').onclick = () => act('connect');
    element('Cancel').onclick = () => act('cancel');
    element('Resume').onclick = () => act('resume');
    element('Disconnect').onclick = async () => {
      if (await confirmAction({ title: '断开微信机器人？', message: '将清除本机的机器人凭据、接收人绑定及查询授权。', confirmText: '断开并清除', danger: true })) await act('disconnect');
    };
    element('Pair').onclick = () => act('pair');
    element('Confirm').onclick = () => act('confirm');
    element('Test').onclick = () => act('test');
    element('LoadScopes').onclick = () => act('scopes');
    element('Search').oninput = drawScopes;
    element('Policies').onsubmit = (event) => {
      event.preventDefault();
      void act('configure', { ...Object.fromEntries(Object.entries(options).map(([id, key]) => [key, element(id).checked])), scopes: [...selected] });
    };
    setInterval(async () => {
      if (busy || refreshing || !element('Card').getClientRects().length) return;
      const requestRevision = revision;
      refreshing = true;
      try { const result = await invoke('status'); if (!busy && revision === requestRevision) render(result); } catch {}
      finally { refreshing = false; }
    }, 1200);
  });
})();
