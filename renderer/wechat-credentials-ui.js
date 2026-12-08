/* wechat-credentials-ui.js — 微信图片解密与数据库密钥设置 */
'use strict';

window.bindWechatCredentials = ({
  getStatus,
  getLoadedConnection,
  getWxRows,
  getSelected,
  getToRetry,
  onMediaUpdated,
  getMediaBusy,
  setMediaBusy,
  change,
}) => {
  let imageTestRun = 0, imageListRun = 0, imageListConnection, imageChats = [], imageToken, imageSaved = false, imageStorage = false;
  let mediaSettingsRun = 0, autoMediaBusy = false;
  let aesRun = 0, savedAes = false, savedXor = '', editingImageKeys = false;

  function setAesVisibility(visible) {
    $('wxImageAES').type = visible ? 'text' : 'password';
    $('wxMediaRevealAES').setAttribute('aria-label', `${visible ? '隐藏' : '显示'} AES 图片密钥`);
    $('wxMediaRevealAES').setAttribute('aria-pressed', String(visible));
  }
  const concealImageAes = () => {
    aesRun++;
    if (savedAes && !editingImageKeys) $('wxImageAES').value = '****';
    setAesVisibility(false);
  };
  concealWechatImageAes = concealImageAes;

  $('wxMediaRevealAES').onclick = async () => {
    if ($('wxImageAES').type === 'text') { concealImageAes(); return; }
    if (editingImageKeys || !savedAes) { setAesVisibility(true); return; }
    const connectionId = getStatus()?.connectionId, run = ++aesRun;
    if (!connectionId) return;
    try {
      const result = await window.bridge.wxMediaRevealAes(connectionId);
      if (run !== aesRun || getStatus()?.connectionId !== connectionId) return;
      if (!result.ok) throw new Error();
      $('wxImageAES').value = result.aes;
      setAesVisibility(true);
    } catch { if (run === aesRun) $('wxMediaNote').textContent = '无法读取已保存的 AES 图片密钥。'; }
  };

  function renderImageKeyEditor(resetFields = false) {
    const editing = !savedAes || editingImageKeys;
    const busy = getMediaBusy();
    $('wxImageAES').readOnly = $('wxImageXOR').readOnly = !editing || busy;
    const edit = $('wxMediaEditKeys');
    edit.hidden = !savedAes;
    edit.disabled = busy;
    edit.textContent = editingImageKeys ? '取消编辑' : '编辑';
    $('wxImageAES').placeholder = editingImageKeys ? '留空保留已保存的 AES' : '16 个字符';
    $('wxMediaEditHint').textContent = editingImageKeys ? 'AES 留空可保留原值。修改后请先测试图片，再确认保存。'
      : savedAes ? '可直接测试当前配置，或点击「编辑」原位更新。' : '先测试所选会话的图片，验证通过后才能保存。';
    if (resetFields || !editing) {
      $('wxImageAES').value = '';
      $('wxImageXOR').value = savedXor;
      concealImageAes();
    }
  }

  $('wxMediaEditKeys').onclick = () => {
    if (!savedAes || getMediaBusy()) return;
    editingImageKeys = !editingImageKeys;
    resetImageTest();
    renderImageKeyEditor(true);
    if (editingImageKeys) $('wxImageAES').focus();
  };

  function resetImageTest(accountChanged = false) {
    imageTestRun++; imageToken = null;
    $('wxMediaSave').disabled = true;
    const sample = $('wxMediaSample'); sample.hidden = true; sample.removeAttribute('src');
    $('wxMediaResult').textContent = '测试后在此显示结果。';
    if (accountChanged) {
      mediaSettingsRun++; imageListRun++; imageListConnection = null; imageChats = []; imageStorage = imageSaved = savedAes = editingImageKeys = false;
      savedXor = '';
      if ($('wxMediaAutoCancel')) $('wxMediaAutoCancel').hidden = true;
      if ($('wxMediaAutoNote')) $('wxMediaAutoNote').textContent = '';
      $('wxMediaForm').hidden = true;
      renderImageKeyEditor(true);
      $('wxMediaChat').replaceChildren(); $('wxMediaSearch').value = '';
    }
  }

  function drawImageChats(preferred = $('wxMediaChat').value) {
    const query = $('wxMediaSearch').value.trim().toLocaleLowerCase(), kind = $('wxMediaKind').value || 'all';
    const results = imageChats.filter((c) => (kind === 'all' || c.isGroup === (kind === 'group')) &&
      (!query || [c.name, c.id].some((s) => typeof s === 'string' && s.toLocaleLowerCase().includes(query))));
    const list = $('wxMediaChat');
    const visible = results.slice(0, 200);
    const preferredRow = results.find((chat) => chat.id === preferred);
    if (preferredRow && !visible.includes(preferredRow)) visible.splice(0, 1, preferredRow);
    list.replaceChildren(...visible.map((c) => new Option(`${c.name || c.id}${c.isGroup ? ' · 群聊' : ''}`, c.id)));
    const found = [...list.options].find((option) => option.value === preferred);
    list.value = found?.value || results[0]?.id || '';
    if (list.value !== preferred) resetImageTest();
    $('wxMediaListNote').textContent = results.length > 200 ? `匹配 ${results.length} 项，显示前 200 项；可缩小搜索范围。` : results.length ? `匹配 ${results.length} 项` : '没有匹配的会话。';
    $('wxTestMedia').disabled = getMediaBusy() || !list.value;
  }

  async function loadImageChats(quiet = false) {
    const status = getStatus();
    const connectionId = status?.connectionId;
    if (!connectionId || !window.bridge.wxMediaChats) return;
    const preferred = getToRetry()?.chat.id || getSelected()?.id || $('wxMediaChat').value;
    if (getLoadedConnection() === connectionId) {
      imageChats = [...getWxRows().values()]; imageListConnection = connectionId; drawImageChats(preferred); return;
    }
    if (imageListConnection === connectionId) { drawImageChats(preferred); return; }
    const run = ++imageListRun;
    $('wxMediaListNote').textContent = '正在读取会话列表…';
    try {
      const r = await window.bridge.wxMediaChats(connectionId, quiet);
      if (run !== imageListRun || getStatus()?.connectionId !== connectionId) return;
      if (!r.ok) throw new Error(r.error);
      imageListConnection = connectionId; imageChats = r.chats; drawImageChats(preferred);
    } catch { if (run === imageListRun) $('wxMediaListNote').textContent = '会话列表读取失败，请重新打开图片解密页。'; }
  }

  async function refreshMediaSettings(quiet = false) {
    const run = ++mediaSettingsRun, connectionId = getStatus()?.connectionId ?? null;
    $('wxMediaState').textContent = '正在检查当前微信连接…';
    try {
      const r = await window.bridge.wxMediaStatus(connectionId, quiet);
      if (run !== mediaSettingsRun || (getStatus()?.connectionId ?? null) !== connectionId) return;
      if (!r.ok) throw new Error();
      const mediaBusy = getMediaBusy();
      $('wxMediaForm').hidden = !r.connected;
      imageStorage = r.secureStorage; imageSaved = r.saved || r.configured;
      $('wxClearMedia').disabled = !imageSaved || mediaBusy;
      $('wxTestMedia').disabled = mediaBusy || !$('wxMediaChat').value;
      $('wxMediaSave').disabled = !imageStorage || mediaBusy || !imageToken;
      if ($('wxMediaAutoDetect')) $('wxMediaAutoDetect').disabled = mediaBusy || autoMediaBusy || !r.connected || typeof window.bridge.wxMediaAuto !== 'function';
      if ($('wxMediaAutoCancel')) $('wxMediaAutoCancel').hidden = !autoMediaBusy;
      $('wxMediaKeyState').textContent = r.configured ? (r.verified ? '已配置并验证' : '已配置') : r.saved ? '已保存，未加载' : '未配置';
      $('wxMediaKeyState').className = r.configured && r.verified ? 'is-ok' : '';
      $('wxMediaAccount').textContent = r.account || (r.connected ? '当前账号信息不可用' : '微信未连接');
      $('wxMediaAccountRoot').textContent = r.accountRoot || '—';
      $('wxMediaVerifiedAt').textContent = r.verifiedAt ? new Date(r.verifiedAt).toLocaleString('zh-CN') : r.verified ? '已验证，未记录时间' : '尚未验证';
      $('wxMediaRoot').textContent = r.mediaRoot || (r.connected ? '目录信息不可用' : '微信未连接');
      $('wxMediaCacheState').textContent = { readable: '缓存目录可访问', missing: '未找到缓存目录', unreadable: '缓存目录不可访问' }[r.cacheState] || '未连接';
      const savedChanged = savedAes !== !!r.hasAes || savedXor !== (r.xor || '');
      if (!r.statusError) {
        savedAes = !!r.hasAes;
        savedXor = r.xor || '';
        if (savedChanged) editingImageKeys = false;
      }
      renderImageKeyEditor(!r.statusError && savedChanged);
      $('wxMediaState').textContent = r.statusError || (!r.connected ? '请先连接微信。' : r.saved && r.verified ? '当前账号已安全保存经过验证的图片密钥。' : r.configured ? '当前账号有图片配置，可选会话重新测试。' : '当前账号尚未配置图片密钥。');
    } catch {
      if (run !== mediaSettingsRun) return;
      $('wxMediaAccount').textContent = connectionId ? '账号状态读取失败' : '微信未连接';
      $('wxMediaAccountRoot').textContent = '—';
      $('wxMediaRoot').textContent = '—';
      $('wxMediaCacheState').textContent = '暂不可用';
      renderImageKeyEditor();
      concealImageAes();
      $('wxMediaState').textContent = '状态读取失败，请刷新状态或重新连接微信。';
    }
  }

  $('wxMediaRefreshStatus').onclick = () => { void refreshMediaSettings(); void loadImageChats(); };
  $('wxAdvanced').addEventListener('toggle', () => {
    if (!$('wxAdvanced').open) { concealWechatDbKey?.(); concealImageAes(); return; }
    if (currentPage !== 'settings' || $('wxConfig').hidden) return;
    $('wxMediaNote').textContent = '';
    void refreshDbSettings(); void refreshMediaSettings(); void loadImageChats();
  });
  $('wxMediaSearch').oninput = () => drawImageChats();
  $('wxMediaKind').onchange = () => drawImageChats();
  $('wxMediaChat').onchange = () => resetImageTest();
  for (const id of ['wxImageAES', 'wxImageXOR']) $(id).oninput = () => resetImageTest();

  if ($('wxMediaAutoDetect')) {
    $('wxMediaAutoDetect').onclick = async () => {
      const connectionId = getStatus()?.connectionId;
      if (!connectionId || getMediaBusy() || autoMediaBusy || typeof window.bridge.wxMediaAuto !== 'function') return;
      resetImageTest();
      const run = imageTestRun;
      autoMediaBusy = true;
      setMediaBusy(true);
      renderImageKeyEditor();
      $('wxMediaAutoDetect').disabled = true;
      if ($('wxMediaAutoCancel')) $('wxMediaAutoCancel').hidden = false;
      $('wxTestMedia').disabled = $('wxClearMedia').disabled = true;
      const autoNote = $('wxMediaAutoNote');
      if (autoNote) autoNote.textContent = window.bridge.platform === 'win32'
        ? '正在从本机缓存推导图片密钥（若缓存未命中将自动扫描微信内存）…'
        : '正在从本机微信缓存推导并验证图片密钥…';
      const unsubscribe = typeof window.bridge.onWxMediaKeyStatus === 'function'
        ? window.bridge.onWxMediaKeyStatus((ev) => {
            if (autoMediaBusy && getStatus()?.connectionId === connectionId && ev?.connectionId === connectionId && ev.message && autoNote) {
              autoNote.textContent = ev.message;
            }
          })
        : () => {};
      try {
        const r = await window.bridge.wxMediaAuto({ connectionId, save: true });
        if (run !== imageTestRun || getStatus()?.connectionId !== connectionId) return;
        if (r?.ok) {
          editingImageKeys = false;
          renderImageKeyEditor(true);
          if (/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(r.url || '')) {
            $('wxMediaSample').src = r.url;
            $('wxMediaSample').hidden = false;
          }
          $('wxMediaResult').textContent = '自动获取并验证通过 · 本机样本图片解码正常';
          $('wxMediaNote').textContent = r.warning ? `已自动获取并应用图片密钥（${r.warning}）` : '已自动获取、验证并加密保存图片密钥。';
          if (autoNote) autoNote.textContent = r.saved ? '已自动生成、验证并加密保存当前账号图片密钥。' : '已自动生成并验证图片密钥（仅本次会话生效）。';
          onMediaUpdated();
        } else {
          if (autoNote) autoNote.textContent = r?.error || '未能自动获取图片密钥，请先在微信中打开一张图片后重试。';
        }
      } catch {
        if (run === imageTestRun && autoNote) autoNote.textContent = '自动获取图片密钥未完成，请重试。';
      } finally {
        autoMediaBusy = false;
        setMediaBusy(false);
        unsubscribe();
        if ($('wxMediaAutoCancel')) $('wxMediaAutoCancel').hidden = true;
        void refreshMediaSettings();
      }
    };
  }
  if ($('wxMediaAutoCancel')) {
    $('wxMediaAutoCancel').onclick = () => {
      if (autoMediaBusy) void window.bridge.wxMediaAutoCancel?.(getStatus()?.connectionId);
    };
  }

  $('wxMediaForm').onsubmit = async (event) => {
    event.preventDefault();
    const connectionId = getStatus()?.connectionId, chatId = $('wxMediaChat').value;
    if (!connectionId || !chatId || getMediaBusy()) return;
    resetImageTest(); const run = imageTestRun;
    const editing = editingImageKeys || !savedAes;
    const aes = editing ? $('wxImageAES').value.trim() : '';
    const xor = editing ? $('wxImageXOR').value : '';
    const note = $('wxMediaResult'); setMediaBusy(true);
    renderImageKeyEditor();
    $('wxTestMedia').disabled = $('wxClearMedia').disabled = true;
    note.textContent = '正在检查此会话近期图片…';
    try {
      const r = await window.bridge.wxImageTest({ connectionId, chatId, aes, xor, keepSavedAes: editingImageKeys && !aes });
      if (run !== imageTestRun || getStatus()?.connectionId !== connectionId) return;
      if (!r.ok) { note.textContent = r.error || '没有找到可解析的图片。'; return; }
      if (/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(r.url || '')) {
        $('wxMediaSample').src = r.url; $('wxMediaSample').hidden = false;
      }
      imageToken = r.token || null;
      const via = { inline: '消息缩略图', attachment: '本机附件', cache: '本机缓存', hardlink: '数据库附件索引' }[r.via] || '本机资源';
      const outcome = r.token ? (imageStorage ? '密钥验证通过，可以确认保存' : '密钥验证通过，但系统安全存储不可用') : r.encrypted ? '当前配置可解密这张图片' : '普通图片可读取，无需解密';
      note.textContent = `${outcome} · ${via}${r.time ? ' · ' + new Date(r.time * 1000).toLocaleString('zh-CN') : ''}${r.verificationNotSaved ? ' · 未能保存验证时间' : ''}`;
    } catch { if (run === imageTestRun) note.textContent = '图片解析测试未完成，请重试。'; }
    finally { setMediaBusy(false); void refreshMediaSettings(); }
  };

  $('wxMediaSave').onclick = async () => {
    const connectionId = getStatus()?.connectionId, chatId = $('wxMediaChat').value, token = imageToken;
    if (!connectionId || !token || getMediaBusy()) return;
    setMediaBusy(true); $('wxMediaSave').disabled = true;
    renderImageKeyEditor();
    try {
      const r = await window.bridge.wxImageSave({ connectionId, chatId, token });
      if (getStatus()?.connectionId !== connectionId) return;
      $('wxMediaNote').textContent = r.ok ? '已加密保存并应用到当前微信账号。' : r.error || '未能保存配置。';
      if (r.ok) { onMediaUpdated(); editingImageKeys = false; renderImageKeyEditor(true); imageToken = null; }
    } catch { $('wxMediaNote').textContent = '未能保存配置。'; }
    finally { setMediaBusy(false); void refreshMediaSettings(); }
  };

  $('wxClearMedia').onclick = async () => {
    const connectionId = getStatus()?.connectionId;
    if (getMediaBusy() || !connectionId || !await confirmAction({ title: '清除图片解密配置', message: '清除当前账号在 ChatsHub 中的图片解密配置？', detail: '不会删除聊天或图片。', confirmText: '清除配置', danger: true })) return;
    resetImageTest(); concealImageAes();
    try { const r = await window.bridge.wxImageKeys({ connectionId, clear: true }); if (r.ok) { editingImageKeys = false; renderImageKeyEditor(true); onMediaUpdated(); } $('wxMediaNote').textContent = r.ok ? '已清除图片配置。' : r.error; }
    catch { $('wxMediaNote').textContent = '未能清除图片配置。'; }
    finally { void refreshMediaSettings(); }
  };

  let dbToken, dbBusy = false, dbRun = 0, accountRun = 0;
  let dbVisible = false, dbReplacing = false, dbSaved = false, dbStorage = false, revealRun = 0;

  function renderDbEditor() {
    const input = $('wxDbValue'), editing = !dbSaved || dbReplacing;
    input.readOnly = !editing || dbBusy;
    input.type = dbVisible && !editing ? 'text' : 'password';
    if (!editing && !dbVisible) input.value = '•'.repeat(64);
    for (const id of ['wxDbReveal', 'wxDbCopy']) { $(id).hidden = editing; $(id).disabled = dbBusy; }
    $('wxDbReveal').textContent = dbVisible ? '隐藏' : '显示';
    $('wxDbReplace').hidden = !dbSaved;
    $('wxDbReplace').textContent = dbReplacing ? '取消更换' : '更换';
    $('wxDbReplace').disabled = dbBusy;
    $('wxDbForget').disabled = !dbSaved || dbBusy;
    $('wxDbTest').disabled = dbBusy || !editing || !dbStorage;
    $('wxDbSave').disabled = dbBusy || !dbToken;
    $('wxDbAccount').disabled = dbBusy;
  }

  function resetDbProof() { dbRun++; dbToken = null; $('wxDbSave').disabled = true; }
  function resetDbEditor() {
    revealRun++; dbReplacing = dbVisible = false;
    resetDbProof(); $('wxDbValue').value = ''; $('wxDbFieldNote').textContent = ''; renderDbEditor();
  }
  concealWechatDbKey = resetDbEditor;

  async function refreshDbSettings(quiet = false) {
    if (!window.bridge.wxAccountStatus) return;
    const run = ++accountRun;
    try {
      const r = await window.bridge.wxAccountStatus(quiet);
      if (run !== accountRun) return;
      $('wxAccountConnection').textContent = r.connected ? '已连接 · 只读' : r.restoreState === 'connecting' ? '正在恢复' : r.restoreError || '未连接';
      $('wxAccountName').textContent = r.account || '—'; $('wxAccountPath').textContent = r.directory || '—';
      $('wxAccountCheck').disabled = $('wxAccountDisconnect').disabled = !r.connected;
      $('wxAccountAuto').disabled = !r.saved; $('wxAccountAuto').checked = !!r.autoConnect;
      $('wxDbState').textContent = r.saved ? '数据库密钥已加密保存' : '尚未保存数据库密钥';
      $('wxDbSavedState').textContent = r.saved ? '已配置' : '未配置';
      $('wxDbSavedState').className = r.saved ? 'is-ok' : '';
      $('wxDbStorageState').textContent = r.secureStorage ? '系统安全存储' : '不可用';
      $('wxDbSavedAccount').textContent = r.account || '—';
      $('wxDbDatabaseState').textContent = r.connected ? '连接正常' : '未连接';
      if (dbSaved !== !!r.saved) { dbSaved = !!r.saved; resetDbEditor(); }
      dbStorage = !!r.secureStorage;
      renderDbEditor();
      const select = $('wxDbAccount'), previous = select.value;
      select.replaceChildren(new Option(r.connected ? '当前账号 · ' + r.account : '请检测或选择账号目录', ''), ...r.accounts.map((label, i) => new Option(label, String(i))));
      if (!previous && !r.connected && r.accounts.length === 1) select.value = '0';
      else if ([...select.options].some((item) => item.value === previous)) select.value = previous;
    } catch { $('wxAccountConnection').textContent = '无法读取连接状态'; }
  }

  $('wxAccountSwitch').onclick = () => { resetDbProof(); $('wxDbKeySettingsTitle').focus(); };
  $('wxAccountCheck').onclick = async () => {
    const btn = $('wxAccountCheck'), note = $('wxAccountHealthNote');
    btn.disabled = true; note.textContent = '正在检查文件与会话读取…';
    try { const r = await window.bridge.wxAccountHealth(); note.textContent = r.ok && r.readable ? `数据库可读 · ${r.total ?? 0} 个会话` : r.error || '未能读取会话。'; }
    catch { note.textContent = '连接检查未完成。'; }
    finally { void refreshDbSettings(); }
  };
  $('wxAccountDisconnect').onclick = async () => { await change(() => window.bridge.wxDisconnect(), '正在断开…'); void refreshDbSettings(); };
  $('wxAccountAuto').onchange = async () => {
    const field = $('wxAccountAuto'); field.disabled = true;
    try { const r = await window.bridge.wxAccountAutoConnect(field.checked); $('wxAccountAutoNote').textContent = r.ok ? '启动选项已更新。' : r.error; }
    catch { $('wxAccountAutoNote').textContent = '未能保存启动选项。'; }
    finally { void refreshDbSettings(); }
  };

  for (const [id, method] of [['wxDbDiscover', 'wxDiscover'], ['wxDbChoose', 'wxSelect']]) $(id).onclick = async () => {
    if (dbBusy) return;
    resetDbProof(); const r = await change(() => window.bridge[method](), '正在查找微信账号…');
    if (r) $('wxDbNote').textContent = r.error || (!r.canceled ? `找到 ${r.accounts.length} 个账号。` : '');
    void refreshDbSettings();
  };
  $('wxDbValue').oninput = $('wxDbAccount').onchange = () => {
    resetDbProof(); $('wxDbFieldNote').textContent = ''; $('wxDbNote').textContent = '';
  };
  $('wxDbReveal').onclick = async () => {
    if (!dbSaved || dbReplacing) return;
    const run = ++revealRun;
    if (dbVisible) { dbVisible = false; renderDbEditor(); return; }
    const note = $('wxDbFieldNote');
    try {
      const r = await window.bridge.wxDbReveal();
      if (run !== revealRun) return;
      if (r.ok) { dbVisible = true; $('wxDbValue').value = r.key; renderDbEditor(); note.textContent = ''; }
      else note.textContent = r.error || '无法显示密钥。';
    } catch { if (run === revealRun) note.textContent = '无法显示密钥。'; }
  };
  $('wxDbCopy').onclick = async () => {
    const note = $('wxDbFieldNote'), run = revealRun;
    try {
      const r = await window.bridge.wxDbCopy();
      if (run === revealRun) note.textContent = r.ok ? '数据库密钥已复制到剪贴板' : r.error || '复制失败。';
    } catch { if (run === revealRun) note.textContent = '复制失败，请重试。'; }
  };
  $('wxDbReplace').onclick = () => {
    if (dbBusy || !dbSaved) return;
    if (dbReplacing) { resetDbEditor(); $('wxDbNote').textContent = ''; return; }
    revealRun++; dbVisible = false; dbReplacing = true;
    resetDbProof(); $('wxDbValue').value = ''; $('wxDbNote').textContent = '';
    $('wxDbFieldNote').textContent = '输入新密钥后先验证，原密钥在保存前不会更改';
    renderDbEditor(); $('wxDbValue').focus();
  };
  $('wxDbForm').onsubmit = async (event) => {
    event.preventDefault(); if (dbBusy || (dbSaved && !dbReplacing)) return;
    resetDbProof(); const run = dbRun;
    const select = $('wxDbAccount').value, key = $('wxDbValue').value;
    dbBusy = true; renderDbEditor(); $('wxDbNote').textContent = '正在验证数据库密钥…';
    try {
      const r = await window.bridge.wxDbKey({ action: 'test', index: select === '' ? null : Number(select), key });
      if (run !== dbRun) return;
      if (r.ok) dbToken = r.token;
      $('wxDbNote').textContent = r.ok ? '验证通过。确认后才会保存密钥并连接此账号。' : r.error || '验证失败。';
    } catch { if (run === dbRun) $('wxDbNote').textContent = '未能验证数据库密钥。'; }
    finally { dbBusy = false; renderDbEditor(); void refreshDbSettings(); }
  };
  $('wxDbSave').onclick = async () => {
    if (dbBusy || !dbToken) return;
    const token = dbToken; resetDbProof(); dbBusy = true; renderDbEditor(); $('wxDbNote').textContent = '正在保存并连接…';
    try { const r = await change(() => window.bridge.wxDbKey({ action: 'save', token }), '正在保存并连接…'); $('wxDbNote').textContent = r?.ok ? r.warning || '已加密保存并连接。' : r?.error || '未能保存。'; }
    finally { dbBusy = false; renderDbEditor(); void refreshDbSettings(); }
  };
  $('wxDbForget').onclick = async () => {
    if (!await confirmAction({ title: '忘记数据库密钥', message: '忘记已保存的数据库密钥？', detail: '当前连接不会断开，也不会删除微信原始数据。', confirmText: '忘记密钥', danger: true })) return;
    resetDbEditor(); const r = await change(() => window.bridge.wxForget(), '正在忘记保存的密钥…'); if (r && !r.saved && typeof onWechatForgotten === 'function') onWechatForgotten(); $('wxDbNote').textContent = r?.error || '已忘记保存的密钥。'; void refreshDbSettings();
  };

  return {
    resetImageTest,
    resetDbEditor,
    refreshMediaSettings,
    refreshDbSettings,
    loadImageChats,
  };
};
