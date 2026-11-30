'use strict';

// Electron's nativeTheme updates prefers-color-scheme, including system changes.
(async () => {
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
