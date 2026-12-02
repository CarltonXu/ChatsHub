/**
 * electron-builder 配置。
 * - 目标：macOS arm64，产出 .dmg + .zip，使用 ad-hoc 签名。
 * - WhatsApp Web 使用用户本机安装的浏览器，不打包 Chromium。
 */
const extraResources = [
  { from: 'build/tray.png', to: 'tray.png' },
  { from: 'build/tray@2x.png', to: 'tray@2x.png' },
  { from: 'build/dock-light.png', to: 'dock-light.png' },
  { from: 'build/dock-dark.png', to: 'dock-dark.png' },
  { from: 'skill', to: 'skill', filter: ['chatshub-reader/SKILL.md'] },
];
if (process.platform === 'darwin' && process.env.SKIP_WECHAT_RUNTIME !== '1') {
  extraResources.push({ from: 'build/wechat-runtime', to: 'wechat-runtime' },
    { from: 'vendor/wechat-runtime/README.md', to: 'wechat-runtime/NOTICE.md' });
} else if (process.platform==='darwin') {
  extraResources.push({ from:'build/wechat-runtime/update-swap', to:'wechat-runtime/update-swap' });
}
const developerId=process.env.CHATSHUB_DEVELOPER_ID==='1';
// Linux 交叉构建时只产出 zip（.dmg 需要 macOS 的 hdiutil）；见 scripts/build.js
const macTargets =
  process.env.BUILD_TARGET_OVERRIDE === 'zip'
    ? [{ target: 'zip', arch: ['arm64'] }]
    : [
        { target: 'dmg', arch: ['arm64'] },
        { target: 'zip', arch: ['arm64'] },
      ];

module.exports = {
  appId: 'com.muse.chatshub',
  productName: 'ChatsHub',
  copyright: 'Copyright © 2026',
  directories: {
    output: 'dist',
  },
  files: ['main.js', 'preload.js', 'src/**/*', '!src/archive/conversation-archive-tracememo.js', 'renderer/**/*', 'vendor/fzstd/**/*', 'vendor/silk-wasm/**/*', 'package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md'],
  extraResources,
  asar: true,
  asarUnpack: ['src/storage/**', 'src/wechat/wechat-voice*.js', 'vendor/silk-wasm/**'],
  forceCodeSigning:developerId,
  afterPack: './scripts/sign-macos-adhoc.js',
  mac: {
    extendInfo: { NSSpeechRecognitionUsageDescription: '按需在本机将所选微信语音转成文字，不使用麦克风。' },
    target: macTargets,
    category: 'public.app-category.utilities',
    icon: 'build/ChatsHub.icns',
    ...(developerId?{hardenedRuntime:true}:{identity:null,hardenedRuntime:false}),
    gatekeeperAssess: false,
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
