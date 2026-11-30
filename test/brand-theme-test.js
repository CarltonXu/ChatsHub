'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

test('sidebar uses the effective appearance and packages both logo variants', () => {
  const html = read('renderer/index.html');
  assert.match(html, /<picture class="brand-art">\s*<source media="\(prefers-color-scheme: dark\)" srcset="logo-dark\.png">\s*<img[^>]*src="logo\.png"/);
  const builder = require('../electron-builder.config');
  assert.equal(builder.mac.icon, 'build/ChatsHub.icns');
  for (const file of ['dock-light.png', 'dock-dark.png', 'tray.png', 'tray@2x.png']) {
    assert.ok(builder.extraResources.some(({from,to}) => from === `build/${file}` && to === file), file);
  }
});

test('Dock uses theme artwork, while the menu bar icon is tinted by macOS', () => {
  const main = read('main.js');
  const dock = [];
  const nativeTheme = { shouldUseDarkColors: false };
  const context = vm.createContext({ __dirname: root, path, fs,
    process: { resourcesPath: '/no-packaged-resources', platform: 'darwin' },
    nativeTheme, app: { dock: { setIcon: (img) => dock.push(path.basename(img.file)) } },
    nativeImage: { createFromPath: (file) => ({file, isEmpty: () => false, setTemplateImage(on) { this.template = on; }}), createEmpty: () => ({isEmpty: () => true}) },
  });
  vm.runInContext(main.slice(main.indexOf('function loadBrandImage'), main.indexOf('function stateLabel')), context);
  vm.runInContext('syncDockIcon()', context);
  nativeTheme.shouldUseDarkColors = true;
  vm.runInContext('syncDockIcon()', context);
  assert.deepEqual(dock, ['dock-light.png', 'dock-dark.png']);
  const tray = vm.runInContext('getTrayIcon()', context);
  assert.equal(path.basename(tray.file), 'tray.png');
  assert.equal(tray.template, true);
  assert.match(main, /syncDockIcon\(\);\s*nativeTheme\.on\('updated',[\s\S]*?syncDockIcon\(\);/);
});
