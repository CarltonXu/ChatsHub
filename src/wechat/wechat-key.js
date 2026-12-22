'use strict';

const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SKIPPED_WIN_DIRS = new Set([
  '$recycle.bin',
  'system volume information',
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'recovery',
]);
const MAX_VISITED_DIRS_PER_DRIVE = 20000;

function getWindowsDrives({ existsSync = fs.existsSync } = {}) {
  const drives = [];
  for (let code = 67; code <= 90; code += 1) {
    const root = `${String.fromCharCode(code)}:\\`;
    if (existsSync(root)) drives.push(root);
  }
  return drives;
}

function scanWindowsDbRoots(driveRoots, maxDepth = 3, { readdirSync = fs.readdirSync } = {}) {
  const results = [];
  const seen = new Set();
  for (const driveRoot of driveRoots) {
    const queue = [{ directory: driveRoot, depth: 0 }];
    let visited = 0;
    while (queue.length > 0 && visited < MAX_VISITED_DIRS_PER_DRIVE) {
      const current = queue.shift();
      if (!current || current.depth >= maxDepth) continue;
      let entries;
      try { entries = readdirSync(current.directory, { withFileTypes: true }); }
      catch { continue; }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink?.()) continue;
        const lowered = entry.name.toLowerCase();
        const fullPath = path.win32.join(current.directory, entry.name);
        const depth = current.depth + 1;
        visited += 1;
        if (lowered === 'xwechat_files') {
          const norm = path.win32.normalize(fullPath);
          if (!seen.has(norm.toLowerCase())) {
            seen.add(norm.toLowerCase());
            results.push(norm);
          }
          continue;
        }
        if (depth < maxDepth && !SKIPPED_WIN_DIRS.has(lowered)) {
          queue.push({ directory: fullPath, depth });
        }
        if (visited >= MAX_VISITED_DIRS_PER_DRIVE) break;
      }
    }
  }
  return results;
}

function getWindowsRootCandidates({ documentsDir, homeDir = os.homedir() } = {}) {
  const raw = [
    documentsDir ? path.win32.join(documentsDir, 'xwechat_files') : '',
    path.win32.join(homeDir, 'Documents', 'xwechat_files'),
    path.win32.join(homeDir, 'AppData', 'Roaming', 'Tencent', 'xwechat_files'),
  ].filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const norm = path.win32.normalize(item);
    const key = norm.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(norm);
    }
  }
  return out;
}

function formatKeyStatus(event) {
  if (event?.message) return event.message;
  const pidText = event?.pid ? ` (PID: ${event.pid})` : '';
  switch (event?.phase) {
    case 'searching': return '正在查找微信进程…';
    case 'preparing': return `检测到微信窗口${pidText}，正在检测界面组件…`;
    case 'waiting_login': return `已连接微信进程${pidText}。如微信停在登录页，请在微信客户端点击「登录」…`;
    case 'waiting_restart': return '检测到微信已退出，已清理 Hook，等待重新打开微信…';
    case 'success': return '密钥获取成功，正在验证所选账号数据库…';
    default: return '正在自动获取数据库密钥…';
  }
}

function formatKeyFailure(code, detail = '', { elevated = false } = {}) {
  switch (code) {
    case 'not_found':
      return '未找到微信进程，请先启动微信后再重试。';
    case 'uac_cancelled':
      return '已取消管理员权限授权。若微信正在以普通权限运行，可直接重试；若仍提示权限不足，请在弹窗中允许管理员权限或临时关闭安全软件后重试。';
    case 'access_denied':
      if (elevated) {
        return '已以管理员权限运行，仍无法访问微信进程（0xC0000022）。这通常是因为安全软件或系统内核防护拦截了跨进程读取：\n\n1. 临时关闭或将 ChatsHub 加入白名单：360、火绒、腾讯电脑管家、Windows 安全中心（实时保护 / 内存完整性）\n2. 确认无企业级防注入/终端安全策略限制\n3. 若受管控无法关闭，可点击下方「改用已有密钥」手动填写密钥连接';
      }
      return '权限不足：无法访问微信进程（微信刚安装/更新完可能正以管理员权限运行，或系统限制了跨进程读取）。\n\n解决方法：\n1. 点击下方「以管理员身份重试获取」按钮授权重试\n2. 或从系统托盘彻底退出微信后，普通重新打开微信再试\n3. 若仍失败，请临时关闭可能拦截的安全软件（如 360、火绒、Windows 安全中心等）';
    case 'login_required':
      return '未捕获到登录密钥：微信可能已经处于已登录状态，或尚未完成登录触发。请退出当前微信账号（保持在未登录界面），点击「自动获取密钥并连接」后再在微信客户端点击登录。';
    case 'cancelled':
      return '已取消自动获取密钥。';
    case 'library_load':
      return '无法加载微信取钥组件（wx_key.dll）或其依赖。请确认安装包完整，必要时安装 Microsoft Visual C++ 2015-2022 x64 运行库后重试。';
    case 'library_abi':
      return '微信取钥组件版本不匹配，请重新安装完整版本。';
    case 'init_failed':
      return detail || '自动取钥初始化失败，请确认微信版本受支持后重试。';
    case 'helper_missing':
      return '当前安装包缺少 Windows 自动取钥助手，请使用完整安装包或手动填写密钥。';
    case 'timeout':
    default:
      return '获取密钥超时：请确认微信已停在未登录界面，点击「自动获取密钥并连接」后再点击微信登录；如持续失败，可尝试以管理员身份运行 ChatsHub 或手动填写密钥。';
  }
}

function keyHelperLaunch(resources, timeoutMs = 60000, { elevated = false } = {}) {
  const dir = path.resolve(resources);
  const bin = path.join(dir, 'wechat-key.exe');
  const dll = path.join(dir, 'wx_key.dll');
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const env = { SystemRoot: systemRoot, PATH: `${dir};${path.join(systemRoot, 'System32')}` };
  return {
    bin,
    dll,
    args: elevated ? ['--elevated', dll, String(timeoutMs)] : [dll, String(timeoutMs)],
    options: { stdio: ['pipe', 'pipe', 'ignore'], cwd: dir, env, windowsHide: true },
  };
}

function startWindowsAutoKey({ resources, timeoutMs = 60000, elevated = false, onStatus = () => {}, spawnHelper = spawn } = {}) {
  const { bin, dll, args, options } = keyHelperLaunch(resources, timeoutMs, { elevated });
  let child = null;
  let cancelled = false;
  let settled = false;

  const promise = (async () => {
    try {
      await fsPromises.access(bin, fs.constants.F_OK);
      await fsPromises.access(dll, fs.constants.F_OK);
    } catch {
      return { ok: false, code: 'helper_missing', error: formatKeyFailure('helper_missing') };
    }

    return new Promise((resolve) => {
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      child = spawnHelper(bin, args, options);
      let buffer = '';
      let finalResult = null;

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed;
        try { parsed = JSON.parse(trimmed); }
        catch { return; }
        if (parsed.type === 'status') {
          onStatus(formatKeyStatus(parsed), parsed);
        } else if (parsed.type === 'result') {
          finalResult = parsed;
        }
      };

      child.stdout?.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let idx = buffer.indexOf('\n');
        while (idx >= 0) {
          handleLine(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf('\n');
        }
      });

      child.once('error', () => {
        finish({ ok: false, code: 'helper_missing', error: formatKeyFailure('helper_missing') });
      });

      child.once('close', (code) => {
        if (buffer.trim()) handleLine(buffer);
        if (cancelled) {
          finish({ ok: false, code: 'cancelled', error: formatKeyFailure('cancelled') });
          return;
        }
        if (finalResult?.ok && /^[a-f0-9]{64}$/i.test(finalResult.key || '')) {
          finish({ ok: true, key: finalResult.key });
          return;
        }
        if (finalResult && finalResult.ok === false) {
          const errCode = finalResult.code || 'timeout';
          const wasElevated = elevated === true || finalResult.elevated === true;
          const canRetryElevated = errCode === 'access_denied' && !wasElevated;
          finish({
            ok: false,
            code: errCode,
            elevated: wasElevated,
            canRetryElevated,
            error: formatKeyFailure(errCode, finalResult.detail, { elevated: wasElevated }),
          });
          return;
        }
        if (code === 68) {
          finish({ ok: false, code: 'library_load', error: formatKeyFailure('library_load') });
          return;
        }
        if (code === 69) {
          finish({ ok: false, code: 'library_abi', error: formatKeyFailure('library_abi') });
          return;
        }
        finish({ ok: false, code: 'timeout', error: formatKeyFailure('timeout') });
      });
    });
  })();

  const cancel = () => {
    cancelled = true;
    if (!child || settled) return;
    try { child.stdin?.write('cancel\n'); } catch {}
    const timer = setTimeout(() => {
      if (!settled) {
        try { child.kill(); } catch {}
      }
    }, 500);
    timer.unref?.();
  };

  return { promise, cancel };
}

function formatImageKeyStatus(event) {
  if (event?.message) return event.message;
  const pidText = event?.pid ? ` (PID: ${event.pid})` : '';
  switch (event?.phase) {
    case 'searching': return '正在查找微信进程…';
    case 'scanning_image': return `第 ${event.level || 1} 次扫描微信内存${pidText}，请在微信中打开图片大图…`;
    case 'success': return '已捕获图片 AES 密钥，正在验证本机图片…';
    default: return '正在扫描微信内存获取图片密钥…';
  }
}

function formatImageKeyFailure(code, detail = '', { elevated = false } = {}) {
  switch (code) {
    case 'not_found':
      return '未找到运行中的微信进程。请先打开并登录微信客户端，再重试。';
    case 'uac_cancelled':
      return '已取消管理员权限授权。请允许管理员权限或临时关闭安全软件后重试。';
    case 'access_denied':
      return elevated
        ? '已以管理员身份运行，但仍无法读取微信进程内存，请关闭或加白名单 360、火绒、Windows 安全中心等防护软件后重试。'
        : '权限不足：无法读取微信进程内存。请以管理员身份运行 ChatsHub，或先在微信中打开图片后重试。';
    case 'cancelled':
      return '已取消自动获取图片密钥。';
    case 'helper_missing':
      return '当前安装包缺少 Windows 取钥助手（wechat-key.exe），请使用完整安装包或手动填写图片密钥。';
    case 'invalid_template':
      return '未找到有效的 V4 加密图片模板，请先在微信中查看一张图片后再试。';
    case 'timeout':
    default:
      return detail || '60 秒内未扫描到图片密钥。请确保已在微信中打开 2-3 张不同图片大图后再试。';
  }
}

function imageKeyScanLaunch(resources, ciphertextHex, timeoutMs = 60000, { elevated = false } = {}) {
  const dir = path.resolve(resources);
  const bin = path.join(dir, 'wechat-key.exe');
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const env = { SystemRoot: systemRoot, PATH: `${dir};${path.join(systemRoot, 'System32')}` };
  const baseArgs = ['scan-image', String(ciphertextHex || '').toLowerCase(), String(timeoutMs)];
  return {
    bin,
    args: elevated ? ['--elevated', ...baseArgs] : baseArgs,
    options: { stdio: ['pipe', 'pipe', 'ignore'], cwd: dir, env, windowsHide: true },
  };
}

function startWindowsImageKeyScan({ resources, ciphertextHex, timeoutMs = 60000, elevated = false, onStatus = () => {}, spawnHelper = spawn } = {}) {
  let child = null;
  let cancelled = false;
  let settled = false;

  const promise = (async () => {
    if (!/^[a-f0-9]{32}$/i.test(String(ciphertextHex || ''))) {
      return { ok: false, code: 'invalid_template', error: formatImageKeyFailure('invalid_template') };
    }
    const { bin, args, options } = imageKeyScanLaunch(resources, ciphertextHex, timeoutMs, { elevated });
    try {
      await fsPromises.access(bin, fs.constants.F_OK);
    } catch {
      return { ok: false, code: 'helper_missing', error: formatImageKeyFailure('helper_missing') };
    }

    return new Promise((resolve) => {
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      child = spawnHelper(bin, args, options);
      let buffer = '';
      let finalResult = null;

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed;
        try { parsed = JSON.parse(trimmed); }
        catch { return; }
        if (parsed.type === 'status') {
          onStatus(formatImageKeyStatus(parsed), parsed);
        } else if (parsed.type === 'result') {
          finalResult = parsed;
        }
      };

      child.stdout?.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let idx = buffer.indexOf('\n');
        while (idx >= 0) {
          handleLine(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf('\n');
        }
      });

      child.once('error', () => {
        finish({ ok: false, code: 'helper_missing', error: formatImageKeyFailure('helper_missing') });
      });

      child.once('close', () => {
        if (buffer.trim()) handleLine(buffer);
        if (cancelled) {
          finish({ ok: false, code: 'cancelled', error: formatImageKeyFailure('cancelled') });
          return;
        }
        if (finalResult?.ok && /^[\x21-\x7e]{16}$/.test(finalResult.aes || '')) {
          finish({ ok: true, aes: finalResult.aes });
          return;
        }
        if (finalResult && finalResult.ok === false) {
          const errCode = finalResult.code || 'timeout';
          const wasElevated = elevated === true || finalResult.elevated === true;
          const canRetryElevated = errCode === 'access_denied' && !wasElevated;
          finish({
            ok: false,
            code: errCode,
            elevated: wasElevated,
            canRetryElevated,
            error: formatImageKeyFailure(errCode, finalResult.detail, { elevated: wasElevated }),
          });
          return;
        }
        finish({ ok: false, code: 'timeout', error: formatImageKeyFailure('timeout') });
      });
    });
  })();

  const cancel = () => {
    cancelled = true;
    if (!child || settled) return;
    try { child.stdin?.write('cancel\n'); } catch {}
    const timer = setTimeout(() => {
      if (!settled) {
        try { child.kill(); } catch {}
      }
    }, 500);
    timer.unref?.();
  };

  return { promise, cancel };
}

function inspectWindowsKeyEnvironment({ resources, existsSync = fs.existsSync } = {}) {
  const dir = resources ? path.resolve(resources) : '';
  const has = (name) => !!dir && existsSync(path.join(dir, name));
  const readerReady = has('wechat-reader.exe') && has('WCDB.dll');
  const keyHelperReady = has('wechat-key.exe') && has('wx_key.dll');
  const vcRuntimeBundled = has('vcruntime140.dll') && has('msvcp140.dll');
  return {
    readerReady,
    keyHelperReady,
    vcRuntimeBundled,
  };
}

module.exports = {
  getWindowsDrives,
  scanWindowsDbRoots,
  getWindowsRootCandidates,
  inspectWindowsKeyEnvironment,
  formatKeyStatus,
  formatKeyFailure,
  keyHelperLaunch,
  startWindowsAutoKey,
  formatImageKeyStatus,
  formatImageKeyFailure,
  imageKeyScanLaunch,
  startWindowsImageKeyScan,
};
