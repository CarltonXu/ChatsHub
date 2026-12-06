/**
 * electron-builder 配置。
 * - macOS：arm64，产出 .dmg + .zip，使用 ad-hoc 签名。
 * - Windows：x64 + arm64，产出 NSIS 安装包 + .zip。
 * - WhatsApp Web 使用用户本机安装的浏览器，不打包 Chromium。
 */
const fs = require('node:fs');
const path = require('node:path');

const targetPlatform = process.env.BUILD_PLATFORM || process.platform;
const extraResources = [
  { from: 'build/tray.png', to: 'tray.png' },
  { from: 'build/tray@2x.png', to: 'tray@2x.png' },
  { from: 'build/ChatsHub.ico', to: 'ChatsHub.ico' },
  { from: 'build/dock-light.png', to: 'dock-light.png' },
  { from: 'build/dock-dark.png', to: 'dock-dark.png' },
  { from: 'skill', to: 'skill', filter: ['chatshub-reader/SKILL.md'] },
];
if (targetPlatform === 'darwin' && process.platform === 'darwin' && process.env.SKIP_WECHAT_RUNTIME !== '1') {
  extraResources.push({ from: 'build/wechat-runtime', to: 'wechat-runtime' },
    { from: 'vendor/wechat-runtime/README.md', to: 'wechat-runtime/NOTICE.md' });
} else if (targetPlatform === 'darwin' && process.platform === 'darwin') {
  extraResources.push({ from: 'build/wechat-runtime/update-swap', to: 'wechat-runtime/update-swap' });
} else if (targetPlatform === 'win32' && process.env.SKIP_WECHAT_RUNTIME === '1') {
  extraResources.push({ from: 'vendor/wechat-runtime/win32-x64/sqlite3.exe', to: 'sqlite3.exe' });
} else if (targetPlatform === 'win32') {
  const winRuntime = path.join(__dirname, 'build', 'wechat-runtime-win');
  if (fs.existsSync(winRuntime)) {
    extraResources.push({ from: 'build/wechat-runtime-win', to: 'wechat-runtime' },
      { from: 'vendor/wechat-runtime/README.md', to: 'wechat-runtime/NOTICE.md' });
  }
}
const developerId=process.env.CHATSHUB_DEVELOPER_ID==='1';
// Linux 交叉构建时只产出 zip（.dmg 需要 macOS 的 hdiutil）；见 scripts/build.js
const macArch = process.env.BUILD_MAC_ARCH ? process.env.BUILD_MAC_ARCH.split(',').filter(Boolean) : ['arm64'];
const macTargets =
  process.env.BUILD_TARGET_OVERRIDE === 'zip'
    ? [{ target: 'zip', arch: macArch }]
    : [{ target: 'dmg', arch: macArch }];
const winArch = process.env.BUILD_WIN_ARCH ? process.env.BUILD_WIN_ARCH.split(',').filter(Boolean) : ['x64'];
const winTargets =
  process.env.BUILD_TARGET_OVERRIDE === 'zip'
    ? [{ target: 'zip', arch: winArch }]
    : [{ target: 'nsis', arch: winArch }];

module.exports = {
  appId: 'com.muse.chatshub',
  productName: 'ChatsHub',
  copyright: 'Copyright © 2026',
  directories: {
    output: 'dist',
  },
  files: ['main.js', 'preload.js', 'src/**/*', 'renderer/**/*', 'vendor/fzstd/**/*', 'vendor/silk-wasm/**/*', 'package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md'],
  extraResources,
  asar: true,
  asarUnpack: ['src/storage/**', 'src/shared/sqlite-bin.js', 'src/wechat/wechat-voice*.js', 'vendor/silk-wasm/**'],
  forceCodeSigning:developerId,
  afterPack: './scripts/sign-macos-adhoc.js',
  mac: {
    extendInfo: { NSSpeechRecognitionUsageDescription: '按需在本机将所选聊天语音转成文字，不使用麦克风。' },
    target: macTargets,
    category: 'public.app-category.utilities',
    icon: 'build/ChatsHub.icns',
    ...(developerId?{hardenedRuntime:true}:{identity:null,hardenedRuntime:false}),
    gatekeeperAssess: false,
  },
  win: {
    target: winTargets,
    icon: 'build/ChatsHub.ico',
    artifactName: 'chatshub-${version}-win-${arch}.${ext}',
    requestedExecutionLevel: 'asInvoker',
  },
  nsis: {
    artifactName: 'ChatsHub-${version}-${arch}.${ext}',
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    deleteAppDataOnUninstall: false,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    installerIcon: 'build/ChatsHub.ico',
    uninstallerIcon: 'build/ChatsHub.ico',
  },
  dmg: {
    artifactName: 'chatshub-${version}-${arch}.${ext}',
    title: 'ChatsHub',
    background: 'build/dmg-background.png',
    iconSize: 90,
    iconTextSize: 12,
    window: { width: 560, height: 330 },
    contents: [
      { x: 140, y: 166, type: 'file' },
      { x: 420, y: 166, type: 'link', path: '/Applications' },
    ],
  },
};
