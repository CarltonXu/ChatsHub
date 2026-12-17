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
    document.querySelectorAll('option[data-macos-only]').forEach(option => option.remove());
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
  const THEME_STORAGE_KEY = 'chatshub.themeStyle';
  const validThemeStyles = new Set(['wechat', 'ocean', 'graphite', 'violet']);
  const applyThemeStyle = (style) => {
    const resolved = validThemeStyles.has(style) ? style : 'wechat';
    if (document?.documentElement?.dataset) document.documentElement.dataset.themeStyle = resolved;
    try { localStorage?.setItem(THEME_STORAGE_KEY, resolved); } catch { /* Ignore storage restrictions. */ }
    return resolved;
  };
  try {
    const cachedStyle = localStorage?.getItem(THEME_STORAGE_KEY);
    if (validThemeStyles.has(cachedStyle)) applyThemeStyle(cachedStyle);
  } catch { /* Ignore storage restrictions. */ }

  const stylePicker = document.getElementById('themeStylePicker');
  const styleNote = document.getElementById('themeStyleNote');
  const styleOptions = stylePicker && typeof stylePicker.querySelectorAll === 'function'
    ? [...stylePicker.querySelectorAll('input[type="radio"]')]
    : [];
  if (stylePicker && styleOptions.length) {
    let currentStyle = 'wechat';
    const reflectStyle = () => {
      for (const option of styleOptions) option.checked = option.value === currentStyle;
      applyThemeStyle(currentStyle);
    };
    try {
      if (typeof window.bridge?.getThemeStyle === 'function') {
        const res = await window.bridge.getThemeStyle();
        if (res?.style && styleOptions.some((option) => option.value === res.style)) currentStyle = res.style;
      }
    } catch {
      if (styleNote) styleNote.textContent = '暂时无法读取配色风格。';
    }
    reflectStyle();
    stylePicker.disabled = false;
    let styleSaves = Promise.resolve();
    let styleRevision = 0;
    stylePicker.addEventListener('change', (event) => {
      const choice = event.target;
      if (!styleOptions.includes(choice) || !choice.checked) return;
      const nextStyle = choice.value;
      const request = ++styleRevision;
      if (styleNote) styleNote.textContent = '';
      applyThemeStyle(nextStyle);
      styleSaves = styleSaves.then(async () => {
        try {
          const result = await window.bridge.setThemeStyle(nextStyle);
          if (!result?.ok) throw new Error();
          currentStyle = result.style;
        } catch {
          if (request === styleRevision && styleNote) styleNote.textContent = '未能保存配色风格，已保留原设置。';
        } finally {
          if (request === styleRevision) reflectStyle();
        }
      });
    });
  }
})();
