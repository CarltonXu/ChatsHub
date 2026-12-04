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
    'WCDB.dll': 'e6c371b728b29ec4aeb2e5fe1297f08e5d01260b3566f14c17bda4a0ecba68e4',
    'wcdb_api.dll': '49188903b902bccfc887629a57fb749ad83e4ac5858e42a8393b6dc7056ed6a9',
    'SDL2.dll': 'de23db1694a3c7a4a735e7ecd3d214b2023cc2267922c6c35d30c7fc7370d677',
    'msvcp140.dll': 'def46aa6a8f72f27bafac0c43334419486a4d1dcdb6c479a8ef7034b3e1fa4cb',
    'msvcp140_1.dll': '2dd670f874562fbdca5b022df1943d70a57ba91fde559280e3a1daebe4db2380',
    'vcruntime140.dll': '184146852727a9db4eea06178716bec3cdbb1015c911f6b0f915b184ad7775b2',
    'vcruntime140_1.dll': 'e6bfb3662ab4b1969a73441dbe35c96d51441b6bff8cf1fe7430bd5b246ca605',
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
  if (process.platform === 'win32') {
    const compilers = [
      ['cl', ['/nologo', '/O2', '/W3', '/D_CRT_SECURE_NO_WARNINGS', '/D_CRT_NONSTDC_NO_DEPRECATE', readerSrc, `/Fe:${readerExe}`]],
      ['clang', ['-Wall', '-Wextra', '-Os', readerSrc, '-o', readerExe]],
      ['gcc', ['-Wall', '-Wextra', '-Os', readerSrc, '-o', readerExe]],
    ];
    let compiled = false;
    for (const [cc, ccArgs] of compilers) {
      try {
        execFileSync(cc, ccArgs, { stdio: 'inherit' });
        compiled = true;
        break;
      } catch {}
    }
    if (!compiled) {
      throw new Error('未能找到可用的 Windows C 编译器（cl / clang / gcc）来编译 native/wechat-reader.c');
    }
    execFileSync(readerExe, [path.join(out, 'wcdb_api.dll'), '', 'probe', '', '0', '0', out, ''], { timeout: 10000 });
    console.log('[build] Windows WeChat WCDB initialized without accessing account data.');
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
      execFileSync(mingw, ['-Wall', '-Wextra', '-Werror', '-Os', readerSrc, '-o', readerExe], { stdio: 'inherit' });
      console.log('[build] Cross-compiled Windows wechat-reader.exe and copied WCDB/SQLite runtimes to build/wechat-runtime-win.');
    } else {
      console.log('[build] Copied Windows WeChat WCDB DLLs & sqlite3.exe to build/wechat-runtime-win (wechat-reader.exe compiles on Windows or with mingw-w64).');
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
  for (const name of Object.keys(files)) fs.copyFileSync(path.join(upstream, name), path.join(out, name));

  const hostClangArch = process.arch === 'x64' ? 'x86_64' : process.arch;
  if (macArches.includes(hostClangArch)) {
    execFileSync(path.join(out, 'wechat-reader'), [path.join(out, 'libwcdb_api.dylib'), '', 'probe', '', '0', '0', out, ''], { timeout: 10000 });
    console.log('[build] WeChat WCDB initialized without accessing account data.');
  } else {
    console.log(`[build] Cross-compiled macOS helpers for ${macArches.join(', ')} (skipping probe on ${process.arch} host).`);
  }
}
