'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('appearance IPC defaults to System, persists the choice, and rolls back on write failure', () => {
  const js = read('main.js');
  const handlers = new Map();
  const config = { autoLaunch: true, appearance: 'invalid' };
  const nativeTheme = { themeSource: 'system' };
  let saved, fail = false;
  const ipcMain = { handle: (name, handler) => handlers.set(name, handler) };
  const saveConfig = (strict) => {
    assert.equal(strict, true);
    if (fail) throw new Error('write failed');
    saved = { ...config };
  };
  vm.runInNewContext(js.slice(js.indexOf('const appearanceModes ='), js.indexOf('const validApiPort =')) +
    js.slice(js.indexOf("  ipcMain.handle('bridge:get-appearance'"), js.indexOf("  ipcMain.handle('bridge:get-auto-launch'")),
  { config, ipcMain, nativeTheme, saveConfig });
  const get = handlers.get('bridge:get-appearance');
  const set = (mode) => handlers.get('bridge:set-appearance')(null, mode);
  assert.equal(get().mode, 'system');
  assert.equal(set({ mode: 'dark' }).ok, false);
  assert.equal(set('dark').ok, true);
  assert.deepEqual(saved, { autoLaunch: true, appearance: 'dark' });
  assert.equal(nativeTheme.themeSource, 'dark');
  fail = true;
  assert.equal(set('light').ok, false);
  assert.equal(get().mode, 'dark');
  assert.equal(nativeTheme.themeSource, 'dark');
  fail = false;
  assert.equal(set('system').ok, true);
  assert.equal(saved.appearance, 'system');
  assert.equal(nativeTheme.themeSource, 'system');
  assert.match(js, /loadConfig\(\);[\s\S]*?nativeTheme\.themeSource = appearanceMode\(\);[\s\S]*?createWindow\(\);/);
});

test('Windows theme changes update the background without calling the disabled title bar overlay', () => {
  const js = read('main.js');
  const colors = [];
  let listener, dockUpdates = 0, destroyed = false;
  const nativeTheme = { shouldUseDarkColors: true, on(event, callback) {
    assert.equal(event, 'updated');
    listener = callback;
  } };
  const mainWindow = {
    isDestroyed: () => destroyed,
    setBackgroundColor: color => colors.push(color),
    setTitleBarOverlay() { throw new Error('Titlebar overlay is not enabled'); },
  };
  vm.runInNewContext(js.slice(js.indexOf("  nativeTheme.on('updated'"), js.indexOf('  logLine(`[app] ChatsHub v')),
    { nativeTheme, mainWindow, process: { platform: 'win32' }, syncDockIcon: () => { dockUpdates++; } });
  listener();
  nativeTheme.shouldUseDarkColors = false;
  listener();
  destroyed = true;
  listener();
  assert.deepEqual(colors, ['#181b1b', '#ffffff']);
  assert.equal(dockUpdates, 3);
});

test('appearance panel restores selection, handles keyboard-paced changes, and recovers from a failed save', async () => {
  const html = read('renderer/index.html');
  assert.match(html, /data-setting="general"[^\n]*<strong>通用<\/strong>/);
  assert.match(html, /data-settings-panel="general"[\s\S]+?id="appearancePicker"[\s\S]+?id="chkAutoLaunch"/);
  const options = [...html.matchAll(/name="appearance" value="([^"]+)"/g)].map(([, value]) => ({ value, checked: false }));
  assert.deepEqual(options.map(({value}) => value), ['system','light','dark']);
  let change;
  const picker = { disabled: true, querySelectorAll: () => options, addEventListener: (_, listener) => { change = listener; } };
  const note = { textContent: '' };
  const calls = [];
  let finishFirst;
  const first = new Promise((resolve) => { finishFirst = resolve; });
  const bridge = {
    getAppearance: async () => ({ mode: 'dark' }),
    setAppearance: async (mode) => { calls.push(mode); return mode === 'system' ? first : { ok: false }; },
  };
  await vm.runInNewContext(read('renderer/appearance.js'), { document: { getElementById: (id) => id === 'appearancePicker' ? picker : note }, window: {bridge} });
  const checked = () => options.find((option) => option.checked)?.value;
  const select = (mode) => { for (const option of options) option.checked = option.value === mode; change({ target: options.find((option) => option.checked) }); };
  assert.equal(picker.disabled, false);
  assert.equal(checked(), 'dark');
  select('system');
  select('light');
  await tick();
  assert.deepEqual(calls, ['system']);
  assert.equal(checked(), 'light');
  finishFirst({ok:true,mode:'system'});
  await tick();
  assert.deepEqual(calls, ['system','light']);
  assert.equal(checked(), 'system');
  assert.match(note.textContent, /未能保存/);
});

test('dark mode separates menu rail, conversation list and reading pane with WeChat-inspired dark surfaces and green accents', () => {
  const css=read('renderer/styles.css');
  const tokens=block=>Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[\da-f]{6});/gi)].map(([,k,v])=>[k,v]));
  const darkBlock=css.match(/@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]+)\}/)[1];
  const dark=tokens(darkBlock);
  for(const name of ['dark-rail','dark-inbox','dark-inbox-head','chat-canvas','paper','surface','raised','selected-surface','selected-ink','wx-green','sent-surface','sent-ink','primary-fill','ui-accent-wash']) {
    assert.match(dark[name],/^#[\da-f]{6}$/i,name);
  }
  assert.equal(dark['dark-rail'],'#1c1c1e');
  assert.equal(dark['dark-inbox'],'#252527');
  assert.equal(dark['chat-canvas'],'#19191b');
  assert.equal(dark.surface,'#202022');
  assert.equal(dark['wx-green'],'#28c468');
  assert.equal(dark['selected-surface'],dark['wx-green']);
  assert.equal(dark['selected-ink'],'#0a170f');
  assert.equal(dark['sent-surface'],dark['wx-green']);
  assert.equal(dark['sent-ink'],'#0a170f');
  assert.notEqual(dark['selected-surface'],dark['dark-inbox']);
  assert.notEqual(dark['chat-canvas'],dark['dark-inbox']);
  const luminance=hex=>[0.2126,0.7152,0.0722].reduce((sum,weight,i)=>{
    const c=parseInt(hex.slice(1+2*i,3+2*i),16)/255;
    return sum+weight*(c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4);
  },0);
  for(const [fg,bg] of [[dark.ink,dark.surface],[dark.ink,dark['chat-canvas']],[dark['ink-faint'],dark['dark-inbox']],[dark['selected-ink'],dark['selected-surface']],[dark['sent-ink'],dark['sent-surface']],['#ffffff',dark['primary-fill']],['#ffffff',dark['primary-hover']]]) {
    const [lo,hi]=[luminance(fg),luminance(bg)].sort((a,b)=>a-b);
    assert.ok((hi+0.05)/(lo+0.05)>=4.5,`${fg} on ${bg}`);
  }
  assert.match(css,/#sidebar \{ background: var\(--dark-rail\)/);
  assert.match(css,/#sidebar \.nav-item\.active \{ color: var\(--wx-green\); \}/);
  assert.match(css,/\.inbox-pane, \.inbox-foot \{ background: var\(--dark-inbox\)/);
  assert.match(css,/\.thread-pane, \.thread-header, \.message-list, \.thread-foot \{ background: var\(--chat-canvas\); \}/);
  assert.match(css,/--ui-accent: var\(--brand-green\);/,'light theme shares unified brand green accent');
  assert.match(css,/--brand-green: #03c376;/,'light theme uses #03c376 brand green');
  assert.match(css,/--light-rail: #e3e3e7;/,'light theme uses #e3e3e7 left rail');
  assert.match(css,/--light-inbox: #eeeef0;/,'light theme uses #eeeef0 conversation pane');
  assert.match(css,/--chat-canvas: #fafafa;/,'light theme uses #fafafa chat canvas');
  assert.match(css,/\.nav-badge \{[^}]*background:#fa5252;/,'sidebar icon count badge uses #fa5252 red');
  assert.match(css,/--selected-surface: var\(--brand-green\);/,'light theme uses unified brand green on selected green controls and rows');
  assert.match(css,/--selected-ink: #ffffff;/,'light theme uses white text on green selected items');
  assert.match(css,/--sent-ink: #ffffff;/,'light theme uses white text in green sent message bubbles');
  assert.match(css,/html\.integrated-titlebar:not\(\.platform-win32\) #sidebar \{[\s\S]*?color-mix\(in srgb, var\(--light-rail\) 62%, transparent\)/,'macOS light sidebar uses translucent tinted vibrancy');
  assert.match(css,/\.conversation-list \.chat-row \{[^}]*transition:\s*none;/,'chat row switches cleanly without white text transition flash');
  const storageCss=read('renderer/storage-prototype.css');
  assert.match(storageCss,/--sp-select: var\(--ui-accent\);/);
  assert.match(storageCss,/@media \(prefers-color-scheme: dark\)[\s\S]*?--sp-select: var\(--primary-fill\)/);
});

test('themeStyle IPC and General settings panel support 4 switchable presets with safe persistence rollback', async () => {
  const js = read('main.js');
  const html = read('renderer/index.html');
  const css = read('renderer/styles.css');
  const handlers = new Map();
  const config = { autoLaunch: false, themeStyle: 'unknown' };
  const nativeTheme = { themeSource: 'system' };
  let saved, fail = false;
  const ipcMain = { handle: (name, handler) => handlers.set(name, handler) };
  const saveConfig = (strict) => {
    assert.equal(strict, true);
    if (fail) throw new Error('disk full');
    saved = { ...config };
  };
  vm.runInNewContext(js.slice(js.indexOf('const appearanceModes ='), js.indexOf('const validApiPort =')) +
    js.slice(js.indexOf("  ipcMain.handle('bridge:get-appearance'"), js.indexOf("  ipcMain.handle('bridge:get-auto-launch'")),
  { config, ipcMain, nativeTheme, saveConfig });

  const getStyle = handlers.get('bridge:get-theme-style');
  const setStyle = (style) => handlers.get('bridge:set-theme-style')(null, style);
  assert.equal(getStyle().style, 'wechat');
  assert.equal(setStyle('invalid').ok, false);
  assert.equal(setStyle('ocean').ok, true);
  assert.deepEqual(saved.themeStyle, 'ocean');
  fail = true;
  assert.equal(setStyle('violet').ok, false);
  assert.equal(getStyle().style, 'ocean');

  const styleValues = [...html.matchAll(/name="themeStyle" value="([^"]+)"/g)].map(([, v]) => v);
  assert.deepEqual(styleValues, ['wechat', 'ocean', 'graphite', 'violet']);
  for (const s of ['ocean', 'graphite', 'violet']) {
    assert.match(css, new RegExp(`html\\[data-theme-style='${s}'\\]`));
  }

  const appOptions = [...html.matchAll(/name="appearance" value="([^"]+)"/g)].map(([, value]) => ({ value, checked: false }));
  const themeOptions = styleValues.map((value) => ({ value, checked: false }));
  const appPicker = { disabled: true, querySelectorAll: () => appOptions, addEventListener() {} };
  const themePicker = { disabled: true, querySelectorAll: () => themeOptions, addEventListener: (_, fn) => { themePicker._onChange = fn; } };
  const note = { textContent: '' };
  const styleNote = { textContent: '' };
  const docEl = { dataset: {} };
  const storageMap = new Map();
  let setCalls = [];
  await vm.runInNewContext(read('renderer/appearance.js'), {
    document: {
      documentElement: docEl,
      getElementById: (id) => ({ appearancePicker: appPicker, appearanceNote: note, themeStylePicker: themePicker, themeStyleNote: styleNote }[id]),
    },
    localStorage: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
    window: {
      bridge: {
        getAppearance: async () => ({ mode: 'light' }),
        setAppearance: async (mode) => ({ ok: true, mode }),
        getThemeStyle: async () => ({ style: 'graphite' }),
        setThemeStyle: async (style) => { setCalls.push(style); return { ok: true, style }; },
      },
    },
  });
  assert.equal(themePicker.disabled, false);
  assert.equal(docEl.dataset.themeStyle, 'graphite');
  assert.equal(themeOptions.find((o) => o.checked)?.value, 'graphite');
  for (const opt of themeOptions) opt.checked = opt.value === 'violet';
  themePicker._onChange({ target: themeOptions.find((o) => o.checked) });
  await tick();
  assert.deepEqual(setCalls, ['violet']);
  assert.equal(docEl.dataset.themeStyle, 'violet');
  assert.equal(storageMap.get('chatshub.themeStyle'), 'violet');
});
