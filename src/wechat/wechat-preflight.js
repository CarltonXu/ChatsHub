'use strict';
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);

function parseSipStatus(stdout = '') {
  const line = stdout.replaceAll('\r', '').split('\n').map((value) => value.trim());
  if (line.includes('System Integrity Protection status: enabled.')) return 'enabled';
  if (line.includes('System Integrity Protection status: disabled.')) return 'disabled';
  if (line.some((value) => /^System Integrity Protection status: unknown \(Custom Configuration\)\.?$/i.test(value))) return 'custom';
  return 'unknown';
}

async function readSipStatus({ platform = process.platform, run = execute } = {}) {
  if (platform !== 'darwin') return 'unavailable';
  try {
    const { stdout } = await run('/usr/bin/csrutil', ['status'], { timeout: 2500, maxBuffer: 8192, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', LANG: 'C' } });
    return parseSipStatus(stdout);
  } catch { return 'unknown'; }
}

async function inspectWechatHost({ platform = process.platform, arch = process.arch, run = execute } = {}) {
  if (platform === 'win32') {
    let clientRunning = null;
    let clientVersion = null;
    const psScript = [
      "$p = Get-Process Weixin,WeChat -ErrorAction SilentlyContinue | Where-Object Path | Select-Object -First 1",
      "$exe = if ($p) { $p.Path } else {",
      "  @($env:ProgramFiles, ${env:ProgramFiles(x86)}, \"$env:LOCALAPPDATA\\\\Programs\") | Where-Object { $_ } |",
      "  ForEach-Object { @((Join-Path $_ 'Tencent\\\\Weixin\\\\Weixin.exe'), (Join-Path $_ 'Tencent\\\\WeChat\\\\WeChat.exe')) } |",
      "  Where-Object { Test-Path $_ } | Select-Object -First 1",
      "}",
      "if ($exe) { (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion }",
    ].join('; ');
    const [taskRes, verRes] = await Promise.allSettled([
      run('tasklist', ['/NH', '/FO', 'CSV'], { timeout: 2500, maxBuffer: 65536, windowsHide: true }),
      run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { timeout: 2500, maxBuffer: 8192, windowsHide: true }),
    ]);
    if (taskRes.status === 'fulfilled' && typeof taskRes.value?.stdout === 'string') {
      clientRunning = /"(?:WeChat|Weixin)\.exe"/i.test(taskRes.value.stdout);
    }
    if (verRes.status === 'fulfilled' && typeof verRes.value?.stdout === 'string') {
      const ver = verRes.value.stdout.trim();
      if (/^\d+(?:\.\d+){1,4}$/.test(ver)) clientVersion = ver;
    }
    return { platform, arch, version: require('node:os').release(), clientVersion, clientRunning };
  }
  if (platform !== 'darwin') return { platform, arch, version: null, clientVersion: null, clientRunning: null };
  const text = async (file, args) => {
    try { const { stdout } = await run(file, args, { timeout: 2500, maxBuffer: 8192 }); return stdout.trim(); }
    catch { return null; }
  };
  const [version, clientVersion, processes] = await Promise.all([
    text('/usr/bin/sw_vers', ['-productVersion']),
    text('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', '/Applications/WeChat.app/Contents/Info.plist']),
    text('/usr/bin/pgrep', ['-x', 'WeChat']),
  ]);
  const number = (value) => /^\d+(?:\.\d+){0,4}$/.test(value || '') ? value : null;
  return { platform, arch, version: number(version), clientVersion: number(clientVersion),
    clientRunning: !!processes?.split('\n').some((line) => /^\d+$/.test(line.trim())) || null };
}

module.exports = { parseSipStatus, readSipStatus, inspectWechatHost };
