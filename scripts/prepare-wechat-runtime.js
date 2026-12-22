'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const isWinTarget = process.argv.includes('--win') || process.env.BUILD_PLATFORM === 'win32';

function verifyFiles(upstream, files) {
  for (const [name, sha] of Object.entries(files)) {
    const filePath = path.join(upstream, name);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing WeChat runtime file: ${filePath}`);
    }
    if (createHash('sha256').update(fs.readFileSync(filePath)).digest('hex') !== sha) {
      throw new Error(`Unexpected WeChat runtime: ${name}`);
    }
  }
}

if (isWinTarget) {
  const upstream = process.env.WECHAT_NATIVE_DIR || path.join(root, 'vendor', 'wechat-runtime', 'win32-x64');
  if (!fs.existsSync(upstream)) {
    throw new Error(`微信 Windows 原生运行时目录不存在：${upstream}。设置 WECHAT_NATIVE_DIR，或使用 SKIP_WECHAT_RUNTIME=1 构建不含微信读取组件的版本。`);
  }
  const files = {
    'WCDB.dll': '1d5c7e92add00d986b98823340b4d5dd06dfb3a8c400dcae3caab4e447c9e3dc',
    'wcdb_api.dll': '98c7c5e984aaf0317cbc974e212f3395a4c4f29248e46b9b54d92e59955e352e',
    'SDL2.dll': 'de23db1694a3c7a4a735e7ecd3d214b2023cc2267922c6c35d30c7fc7370d677',
    'msvcp140.dll': 'def46aa6a8f72f27bafac0c43334419486a4d1dcdb6c479a8ef7034b3e1fa4cb',
    'msvcp140_1.dll': '2dd670f874562fbdca5b022df1943d70a57ba91fde559280e3a1daebe4db2380',
    'vcruntime140.dll': '184146852727a9db4eea06178716bec3cdbb1015c911f6b0f915b184ad7775b2',
    'vcruntime140_1.dll': 'e6bfb3662ab4b1969a73441dbe35c96d51441b6bff8cf1fe7430bd5b246ca605',
    'wx_key.dll': '9a2f2c6a09a3219afa4748a5e7e513d99c607173c3112c5afcc888996b98248c',
    'sqlite3.exe': '3627c4ce2632949ee6d795c92e0a33f68fb30235f0a55a7719f0636414d8e1d3',
  };
  verifyFiles(upstream, files);
  const out = path.join(root, 'build', 'wechat-runtime-win');
  fs.mkdirSync(out, { recursive: true });
  for (const name of Object.keys(files)) {
    fs.copyFileSync(path.join(upstream, name), path.join(out, name));
  }
  const readerSrc = path.join(root, 'native', 'wechat-reader.c');
  const readerExe = path.join(out, 'wechat-reader.exe');
  const keySrc = path.join(root, 'native', 'wechat-key-win.c');
  const keyExe = path.join(out, 'wechat-key.exe');
  if (process.platform === 'win32') {
    const compilers = [
      ['cl', (src, exe, libs = []) => ['/nologo', '/MT', '/O2', '/W3', '/D_CRT_SECURE_NO_WARNINGS', '/D_CRT_NONSTDC_NO_DEPRECATE', src, `/Fe:${exe}`, ...libs]],
      ['clang', (src, exe, libs = []) => ['-municode', '-Wall', '-Wextra', '-Os', src, '-o', exe, ...libs]],
      ['gcc', (src, exe, libs = []) => ['-municode', '-Wall', '-Wextra', '-Os', src, '-o', exe, ...libs]],
    ];
    let compiled = false;
    for (const [cc, makeArgs] of compilers) {
      try {
        execFileSync(cc, makeArgs(readerSrc, readerExe), { stdio: 'inherit' });
        execFileSync(cc, makeArgs(keySrc, keyExe, cc === 'cl' ? ['user32.lib', 'shell32.lib', 'advapi32.lib'] : ['-luser32', '-lshell32', '-ladvapi32']), { stdio: 'inherit' });
        compiled = true;
        break;
      } catch {}
    }
    if (!compiled) {
      throw new Error('未能找到可用的 Windows C 编译器（cl / clang / gcc）来编译 native/wechat-reader.c 和 native/wechat-key-win.c');
    }
    const { bin, args, options } = require('../src/wechat/wechat-reader').readerLaunch(out, { mode: 'probe' });
    execFileSync(bin, args, { ...options, timeout: 10000 });
    execFileSync(keyExe, [path.join(out, 'wx_key.dll'), 'probe'], { cwd: out, windowsHide: true, timeout: 10000 });
    console.log('[build] Windows WeChat WCDB and key helper initialized without accessing account data.');
  } else {
    const mingwCandidates = ['x86_64-w64-mingw32-gcc', '/opt/homebrew/bin/x86_64-w64-mingw32-gcc', '/usr/local/bin/x86_64-w64-mingw32-gcc'];
    const mingw = mingwCandidates.find((cc) => {
      try {
        execFileSync(cc, ['--version'], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    });
    if (mingw) {
      execFileSync(mingw, ['-municode', '-Wall', '-Wextra', '-Werror', '-Os', readerSrc, '-o', readerExe], { stdio: 'inherit' });
      execFileSync(mingw, ['-municode', '-Wall', '-Wextra', '-Werror', '-Os', keySrc, '-o', keyExe, '-luser32', '-lshell32', '-ladvapi32'], { stdio: 'inherit' });
      console.log('[build] Cross-compiled Windows wechat-reader.exe and wechat-key.exe to build/wechat-runtime-win.');
    } else {
      throw new Error('未找到 Windows x64 交叉编译器 x86_64-w64-mingw32-gcc。');
    }
  }
} else {
  const upstream = process.env.WECHAT_NATIVE_DIR || path.join(root, 'vendor', 'wechat-runtime', 'macos-arm64');
  if (!fs.existsSync(upstream)) {
    throw new Error(`微信原生运行时目录不存在：${upstream}。设置 WECHAT_NATIVE_DIR，或使用 SKIP_WECHAT_RUNTIME=1 构建不含微信读取组件的版本。`);
  }
  const out = path.join(root, 'build', 'wechat-runtime');
  const files = {
    'libWCDB.dylib': '7291a600a802e3b3ffbcb0dce3eeeff6a0833e75c3c6d8680e881903147ec5a5',
    'libwcdb_api.dylib': 'faeab540a24c82abf2bd218302d3333782ed4e04bca4ffd63641e0562a9b53ee',
    'xkey_helper': '20abbda52eda95766f23ee5f11458e9e5a903958790bedc8155dd1d8d0da5077',
    'xkey_helper_4_1_13': 'a35d3fa67387e049cc30bc073f9e65b077aa1db9c5c2b183125dec695fa013b9',
  };
  verifyFiles(upstream, files);
  fs.mkdirSync(out, { recursive: true });
  const macArches = (process.env.BUILD_MAC_ARCH || (process.argv.includes('--arch') ? process.argv[process.argv.indexOf('--arch') + 1] : '') || 'arm64')
    .split(',')
    .map((a) => (a === 'x64' ? 'x86_64' : a))
    .filter(Boolean);
  const archFlags = macArches.flatMap((a) => ['-arch', a]);
  execFileSync('/usr/bin/clang', [...archFlags, '-Wall', '-Wextra', '-Werror', '-Os', path.join(root, 'native', 'wechat-reader.c'), '-o', path.join(out, 'wechat-reader')], { stdio: 'inherit' });
  execFileSync('/usr/bin/clang', [...archFlags, '-Wall', '-Wextra', '-Werror', '-Os', path.join(root, 'native', 'wechat-storage.c'), '-o', path.join(out, 'wechat-storage')], { stdio: 'inherit' });
  execFileSync('/usr/bin/clang', [...archFlags, '-Wall', '-Wextra', '-Werror', '-Os', path.join(root, 'native', 'storage-vision.c'), '-lobjc', '-o', path.join(out, 'storage-vision')], { stdio: 'inherit' });
  execFileSync('/usr/bin/clang', [...archFlags, '-fblocks', '-Wall', '-Wextra', '-Werror', '-Os', path.join(root, 'native', 'wechat-speech.c'), '-lobjc',
    `-Wl,-sectcreate,__TEXT,__info_plist,${path.join(root, 'native', 'wechat-speech-info.plist')}`, '-o', path.join(out, 'wechat-speech')], { stdio: 'inherit' });
  for (const name of Object.keys(files)) {
    const dest = path.join(out, name);
    fs.copyFileSync(path.join(upstream, name), dest);
    if (name.startsWith('xkey_helper')) fs.chmodSync(dest, 0o755);
  }
  const intelToolOut = path.join(out, 'macos-key-tool');
  if (macArches.includes('x86_64')) {
    const intelDir = process.env.WECHAT_MAC_X64_DIR || path.join(root, 'vendor', 'wechat-runtime', 'macos-x64');
    const intelFiles = {
      'intel_mac_key_helper': 'ff1cdd691e305f9bc78e0d260ced77d18544dd5cd049cbdf73fd0119f79a8d71',
    };
    verifyFiles(intelDir, intelFiles);
    fs.mkdirSync(intelToolOut, { recursive: true });
    const intelDst = path.join(intelToolOut, 'intel_mac_key_helper');
    fs.copyFileSync(path.join(intelDir, 'intel_mac_key_helper'), intelDst);
    fs.chmodSync(intelDst, 0o755);
  } else {
    fs.rmSync(intelToolOut, { recursive: true, force: true });
  }

  const hostClangArch = process.arch === 'x64' ? 'x86_64' : process.arch;
  if (macArches.includes(hostClangArch)) {
    execFileSync(path.join(out, 'wechat-reader'), [path.join(out, 'libwcdb_api.dylib'), '', 'probe', '', '0', '0', out, ''], { timeout: 10000 });
    console.log('[build] WeChat WCDB initialized without accessing account data.');
  } else {
    console.log(`[build] Cross-compiled macOS helpers for ${macArches.join(', ')} (skipping probe on ${process.arch} host).`);
  }
}
