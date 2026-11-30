'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const root = path.join(__dirname,'..');
const upstream = process.env.WECHAT_NATIVE_DIR || path.join(root,'vendor','wechat-runtime','macos-arm64');
if (!fs.existsSync(upstream)) {
  throw new Error(`微信原生运行时目录不存在：${upstream}。设置 WECHAT_NATIVE_DIR，或使用 SKIP_WECHAT_RUNTIME=1 构建不含微信读取组件的版本。`);
}
const out = path.join(root,'build','wechat-runtime');
const files = {
  'libWCDB.dylib': '7291a600a802e3b3ffbcb0dce3eeeff6a0833e75c3c6d8680e881903147ec5a5',
  'libwcdb_api.dylib': 'faeab540a24c82abf2bd218302d3333782ed4e04bca4ffd63641e0562a9b53ee',
};
for (const [name, sha] of Object.entries(files)) {
  if (createHash('sha256').update(fs.readFileSync(path.join(upstream,name))).digest('hex') !== sha) throw new Error(`Unexpected WeChat runtime: ${name}`);
}
fs.mkdirSync(out,{ recursive:true });
execFileSync('/usr/bin/clang', ['-arch','arm64','-Wall','-Wextra','-Werror','-Os',path.join(root,'native','wechat-reader.c'),'-o',path.join(out,'wechat-reader')], { stdio:'inherit' });
execFileSync('/usr/bin/clang', ['-arch','arm64','-Wall','-Wextra','-Werror','-Os',path.join(root,'native','wechat-storage.c'),'-o',path.join(out,'wechat-storage')], { stdio:'inherit' });
execFileSync('/usr/bin/clang', ['-arch','arm64','-Wall','-Wextra','-Werror','-Os',path.join(root,'native','storage-vision.c'),'-lobjc','-o',path.join(out,'storage-vision')], { stdio:'inherit' });
execFileSync('/usr/bin/clang', ['-arch','arm64','-fblocks','-Wall','-Wextra','-Werror','-Os',path.join(root,'native','wechat-speech.c'),'-lobjc',
  `-Wl,-sectcreate,__TEXT,__info_plist,${path.join(root,'native','wechat-speech-info.plist')}`,'-o',path.join(out,'wechat-speech')], { stdio:'inherit' });
for (const name of Object.keys(files)) fs.copyFileSync(path.join(upstream,name),path.join(out,name));

execFileSync(path.join(out, 'wechat-reader'), [path.join(out, 'libwcdb_api.dylib'), '', 'probe', '', '0', '0', out, ''], { timeout: 10000 });
console.log('[build] WeChat WCDB initialized without accessing account data.');
