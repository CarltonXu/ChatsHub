/**
 * build.js — 统一构建入口。
 *
 *   node scripts/build.js
 *
 * 用 electron-builder 打 macOS arm64 包（配置见 electron-builder.config.js）。
 * - 在 Mac 上：产出 .dmg + .zip。
 * - 在 Linux 上交叉构建：只产出 .zip。.dmg 需要 macOS 专用的 hdiutil，
 *   Linux 上没有，electron-builder 会报 "spawn hdiutil ENOENT"，
 *   这是环境限制，不是配置问题。在 Mac 上跑同一条命令即可产出 .dmg。
 */
'use strict';

const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const builder = path.join(ROOT, 'node_modules', '.bin', 'electron-builder');

const env = { ...process.env };
if (process.platform !== 'darwin') {
  console.log('[build] Linux 交叉构建：只产出 .zip（.dmg 需要 macOS 的 hdiutil，Linux 上无法生成；在 Mac 上跑同一条命令可产出 .dmg）。');
  env.BUILD_TARGET_OVERRIDE = 'zip';
}

try {
  if(process.platform==='darwin'){
    const runtime=path.join(ROOT,'build','wechat-runtime');
    fs.mkdirSync(runtime,{recursive:true});
    execFileSync('/usr/bin/clang',['-arch','arm64','-Wall','-Wextra','-Werror','-Os',path.join(ROOT,'native','update-swap.c'),'-o',path.join(runtime,'update-swap')],{stdio:'inherit'});
  }
  if (process.platform === 'darwin' && env.SKIP_WECHAT_RUNTIME !== '1') {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts/prepare-wechat-runtime.js')], { cwd: ROOT, stdio: 'inherit', env });
  } else if (process.platform === 'darwin') {
    console.log('[build] SKIP_WECHAT_RUNTIME=1：构建不包含微信原生读取运行时。');
  }
  // Packaging never publishes, even on a CI tag. The release job publishes
  // only after the packages have been verified.
  execFileSync(builder, ['--config', 'electron-builder.config.js', '--mac', '--arm64', '--publish', 'never'], {
    cwd: ROOT,
    stdio: 'inherit',
    env,
  });
  console.log('[build] 构建完成，产物在 dist/ 目录。');
} catch (e) {
  console.error(`[build] 构建失败：${e.message}`);
  process.exit(1);
}
