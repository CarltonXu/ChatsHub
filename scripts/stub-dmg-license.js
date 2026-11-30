/**
 * stub-dmg-license.js — 仅用于 Linux 上交叉构建 macOS .dmg。
 *
 * 背景：electron-builder 的 dmg-builder 在加载时顶层 require('dmg-license')，
 * 而 dmg-license 依赖的 iconv-corefoundation 含有 macOS 专用原生模块，
 * 在 Linux 上加载会报 "invalid ELF header"，导致 dmg 构建直接失败。
 * 实际上我们没有配置 DMG 许可协议文件，dmg-license 的函数从不会被调用，
 * 只有这行 require 在碍事。
 *
 * 本脚本在非 macOS 机器上把 node_modules/dmg-license 替换为一个同名桩模块
 * （只导出 dmgLicenseFromJSON），让构建得以继续。桩模块不会被打进安装包，
 * 也不影响应用本身。在 Mac 上本脚本什么都不做（原生包可正常加载）。
 */
'use strict';

const fs = require('fs');
const path = require('path');

if (process.platform === 'darwin') {
  console.log('[build] macOS：dmg-license 原生包可用，无需打桩。');
  process.exit(0);
}

const ROOT = path.join(__dirname, '..');
const target = path.join(ROOT, 'node_modules', 'dmg-license');

let loads = false;
try {
  require('dmg-license');
  loads = true;
} catch (e) {
  loads = false;
}

if (loads) {
  console.log('[build] dmg-license 可正常加载，无需打桩。');
  process.exit(0);
}

console.log('[build] dmg-license 在 Linux 上无法加载（macOS 专用原生模块），替换为桩模块（仅用于构建，不影响应用）…');
try {
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(target, 'lib'), { recursive: true });
  fs.writeFileSync(
    path.join(target, 'package.json'),
    JSON.stringify({ name: 'dmg-license', version: '1.0.0-stub', main: 'lib/index.js' }, null, 2)
  );
  fs.writeFileSync(
    path.join(target, 'lib', 'index.js'),
    `'use strict';\n` +
      `// 构建机桩模块：本项目不给 DMG 配许可协议，该函数不会被调用。\n` +
      `async function dmgLicenseFromJSON() {\n` +
      `  throw new Error('dmg-license stub: adding a license is not supported on Linux builds');\n` +
      `}\n` +
      `module.exports = { dmgLicenseFromJSON };\n`
  );
  require('dmg-license');
  console.log('[build] dmg-license 桩模块已就绪。');
} catch (e) {
  console.error(`[build] 打桩失败：${e.message}`);
  process.exit(1);
}
