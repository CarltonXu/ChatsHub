'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const main = fs.readFileSync(require.resolve('../main.js'), 'utf8');
const calls = [];
let visible = true, minimized = false;
const processStub = { platform: 'darwin' };
const nativeTheme = { shouldUseDarkColors: false };
class BrowserWindow {
  constructor(options) {
    assert.equal(options.alwaysOnTop, false);
    assert.equal(options.fullscreenable, true);
    assert.equal(options.simpleFullscreen, false);
    if (processStub.platform === 'darwin') {
      assert.equal(options.backgroundColor, '#00000000');
      assert.equal(options.vibrancy, 'sidebar');
      assert.equal(options.visualEffectState, 'followWindow');
      assert.equal(options.titleBarStyle, 'hidden');
      assert.equal(options.trafficLightPosition.x, 9);
      assert.equal(options.trafficLightPosition.y, 10);
    } else {
      assert.equal(options.backgroundColor, nativeTheme.shouldUseDarkColors ? '#1e1e1f' : '#ffffff');
      assert.equal(options.vibrancy, undefined);
      assert.equal(options.titleBarStyle, undefined);
      assert.equal(options.trafficLightPosition, undefined);
    }
    calls.push('create');
  }
  loadFile() {}
  on() {}
  isVisible() { return visible; }
  isMinimized() { return minimized; }
  restore() { minimized = false; calls.push('restore'); }
  show() { visible = true; calls.push('show'); }
  focus() { calls.push('focus'); }
}

const context = vm.createContext({ BrowserWindow, nativeTheme, __dirname, path: require('node:path'), mainWindow: null, isQuitting: false, process: processStub, applyDockVisibility: () => calls.push('dock') });
const windowCode = main.slice(main.indexOf('function createWindow()'), main.indexOf('function getTrayIcon()'));
const run = (expression) => vm.runInContext(expression, context);
run(windowCode + '\nreopenWindowOnActivate();');
assert.deepEqual(calls.splice(0), ['create', 'dock']);
run('reopenWindowOnActivate();');
assert.deepEqual(calls.splice(0), []);
visible = false;
run('reopenWindowOnActivate();');
assert.deepEqual(calls.splice(0), ['show', 'focus', 'dock']);
minimized = true;
run('reopenWindowOnActivate();');
assert.deepEqual(calls.splice(0), ['restore', 'show', 'focus', 'dock']);
run('showWindow();');
assert.deepEqual(calls.splice(0), ['show', 'focus', 'dock']);
visible = false;
run('isQuitting = true; reopenWindowOnActivate();');
assert.deepEqual(calls, []);
nativeTheme.shouldUseDarkColors = true;
processStub.platform = 'win32';
run('isQuitting = false; mainWindow = null; reopenWindowOnActivate();');
assert.deepEqual(calls.splice(0), ['create', 'dock']);
assert.match(main, /app\.on\('activate', reopenWindowOnActivate\)/);
console.log('Window behavior: native fullscreen, no forced focus on activation, restored hidden/minimized windows.');
