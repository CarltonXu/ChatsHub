/**
 * build.js — 统一构建入口。
 *
 *   node scripts/build.js          # 默认构建当前平台（macOS arm64 / Windows x64+arm64）
 *   node scripts/build.js --mac    # 构建 macOS arm64 (.dmg + .zip)
 *   node scripts/build.js --win    # 构建 Windows x64/arm64 (NSIS + .zip)
 *   node scripts/build.js --win --arch x64
 */
'use strict';

const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const builder = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder');

const args = process.argv.slice(2);
const hasFlag = (flag) => args.includes(flag);
const flagValue = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : null;
};

let targetPlatform = process.env.BUILD_PLATFORM || (process.platform === 'win32' ? 'win32' : 'darwin');
if (hasFlag('--win')) targetPlatform = 'win32';
if (hasFlag('--mac')) targetPlatform = 'darwin';

const requestedArch = flagValue('--arch');
const env = { ...process.env, BUILD_PLATFORM: targetPlatform };
if (targetPlatform === 'darwin' && process.platform !== 'darwin') {
  console.log('[build] 非 macOS 宿主机交叉构建：只产出 .zip（.dmg 需要 macOS 的 hdiutil）。');
  env.BUILD_TARGET_OVERRIDE = 'zip';
}
if (targetPlatform === 'win32' && requestedArch) {
  env.BUILD_WIN_ARCH = requestedArch;
}
if (targetPlatform === 'darwin' && requestedArch) {
  env.BUILD_MAC_ARCH = requestedArch;
}

try {
  if (targetPlatform === 'darwin' && process.platform === 'darwin') {
    const runtime = path.join(ROOT, 'build', 'wechat-runtime');
    fs.mkdirSync(runtime, { recursive: true });
    const macArches = (env.BUILD_MAC_ARCH || 'arm64').split(',').map((a) => (a === 'x64' ? 'x86_64' : a)).filter(Boolean);
    const archFlags = macArches.flatMap((a) => ['-arch', a]);
    execFileSync('/usr/bin/clang', [...archFlags, '-Wall', '-Wextra', '-Werror', '-Os', path.join(ROOT, 'native', 'update-swap.c'), '-o', path.join(runtime, 'update-swap')], { stdio: 'inherit' });
    if (env.SKIP_WECHAT_RUNTIME !== '1') {
      execFileSync(process.execPath, [path.join(ROOT, 'scripts/prepare-wechat-runtime.js')], { cwd: ROOT, stdio: 'inherit', env });
    } else {
      console.log('[build] SKIP_WECHAT_RUNTIME=1：构建不包含微信原生读取运行时。');
    }
  } else if (targetPlatform === 'win32') {
    if (env.SKIP_WECHAT_RUNTIME !== '1') {
      const winPrep = path.join(ROOT, 'scripts', 'prepare-wechat-runtime.js');
      if (fs.existsSync(winPrep)) {
        try {
          execFileSync(process.execPath, [winPrep, '--win'], { cwd: ROOT, stdio: 'inherit', env });
        } catch (err) {
          console.warn(`[build] Windows 微信原生运行时准备跳过：${err.message}`);
        }
      }
    } else {
      console.log('[build] SKIP_WECHAT_RUNTIME=1：构建不包含微信原生读取运行时。');
    }
  }

  const builderArgs = ['--config', 'electron-builder.config.js', '--publish', 'never'];
  if (targetPlatform === 'win32') {
    builderArgs.push('--win');
    const arches = (env.BUILD_WIN_ARCH || 'x64,arm64').split(',').filter(Boolean);
    for (const a of arches) builderArgs.push(`--${a}`);
  } else {
    builderArgs.push('--mac');
    const arches = (env.BUILD_MAC_ARCH || 'arm64').split(',').filter(Boolean);
    for (const a of arches) builderArgs.push(`--${a}`);
  }

  // Packaging never publishes, even on a CI tag. The release job publishes
  // only after the packages have been verified.
  execFileSync(builder, builderArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    env,
    shell: process.platform === 'win32',
  });
  console.log('[build] 构建完成，产物在 dist/ 目录。');
} catch (e) {
  console.error(`[build] 构建失败：${e.message}`);
  process.exit(1);
}
