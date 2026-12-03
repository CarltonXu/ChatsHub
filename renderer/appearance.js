'use strict';

// Electron's nativeTheme updates prefers-color-scheme, including system changes.
(async () => {
  if (window.bridge?.platform === 'win32') {
    document.documentElement.classList.add('platform-win32');
    for (const kbd of document.querySelectorAll('.kbd-hint')) {
      if (kbd.textContent.includes('⌘')) kbd.textContent = kbd.textContent.replaceAll('⌘', 'Ctrl+');
    }
    for (const el of document.querySelectorAll('[title*="⌘"]')) {
      el.title = el.title.replaceAll('⌘', 'Ctrl+');
    }
    const textUpdates = [
      ['autoLaunchLabel', '登录 Windows 时启动 ChatsHub'],
      ['autoLaunchDescription', '启动后留在系统托盘，不自动打开主窗口'],
      ['storageFinder', '在文件资源管理器中显示'],
    ];
    for (const [id, text] of textUpdates) {
      const node = document.getElementById(id);
      if (node) node.textContent = text;
    }
    const wxSub = document.querySelector('#wxConfig .source-panel-head .hint');
    if (wxSub) wxSub.textContent = '只读这台电脑上的微信数据库';
  }
  const picker = document.getElementById('appearancePicker');
  const note = document.getElementById('appearanceNote');
  const options = [...picker.querySelectorAll('input[type="radio"]')];
  let current = 'system';
  const reflect = () => { for (const option of options) option.checked = option.value === current; };
  try {
    const { mode } = await window.bridge.getAppearance();
    if (options.some((option) => option.value === mode)) current = mode;
  } catch {
    note.textContent = '暂时无法读取外观偏好。';
  }
  reflect();
  picker.disabled = false;
  let saves = Promise.resolve();
  let revision = 0;
  picker.addEventListener('change', (event) => {
    const choice = event.target;
    if (!options.includes(choice) || !choice.checked) return;
    const mode = choice.value;
    const request = ++revision;
    note.textContent = '';
    // Keep keyboard focus on the radios and commit changes in selection order.
    saves = saves.then(async () => {
      try {
        const result = await window.bridge.setAppearance(mode);
        if (!result.ok) throw new Error();
        current = result.mode;
      } catch {
        if (request === revision) note.textContent = '未能保存外观偏好，已保留原设置。';
      } finally {
        if (request === revision) reflect();
      }
    });
  });
})();
