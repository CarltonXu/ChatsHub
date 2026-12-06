'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { readSipStatus } = require('./wechat-preflight');

const execFileAsync = promisify(execFile);

const ARCH_MISMATCH_X64_ON_ARM_ERROR =
  '当前 Mac 使用 Apple 芯片，但 ChatsHub 正在运行 Intel 版本。请安装 Apple Silicon（arm64）版本后重试。';
const SIP_ENABLED_ERROR =
  'macOS 系统完整性保护（SIP）已开启，无法自动获取数据库密钥。请先关闭 SIP，或直接填写已有密钥。';

let cachedArchSnapshot = null;

function resolveMacKeyFlow({ platform, hardwareArch, runtimeArch, underARM64Translation }) {
  if (platform !== 'darwin') return 'unsupported';
  if (runtimeArch === 'arm64') return 'apple-silicon';
  if (runtimeArch !== 'x64') return 'unsupported';
  if (underARM64Translation) return 'arch-mismatch';
  if (hardwareArch === 'arm64') return 'arch-mismatch';
  return 'intel';
}

function readHardwareArch(execSync = execFileSync) {
  try {
    const out = execSync('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64'], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out === '1') return 'arm64';
    if (out === '0') return 'x64';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

function readTranslationFlag(platform) {
  if (platform !== 'darwin') return false;
  try {
    return require('electron')?.app?.runningUnderARM64Translation === true;
  } catch {
    return false;
  }
}

function getMacArchSnapshot({
  platform = process.platform,
  runtimeArch = process.arch,
  underARM64Translation,
  hardwareArch,
  execSync = execFileSync,
  useCache = true,
} = {}) {
  if (useCache && cachedArchSnapshot && platform === process.platform && runtimeArch === process.arch && hardwareArch === undefined && underARM64Translation === undefined) {
    return cachedArchSnapshot;
  }
  const resolvedHardware = hardwareArch !== undefined ? hardwareArch : (platform === 'darwin' ? readHardwareArch(execSync) : 'unknown');
  const resolvedTranslation = underARM64Translation !== undefined ? underARM64Translation : readTranslationFlag(platform);
  const snapshot = {
    platform,
    hardwareArch: resolvedHardware,
    runtimeArch,
    underARM64Translation: resolvedTranslation,
    macKeyFlow: resolveMacKeyFlow({
      platform,
      hardwareArch: resolvedHardware,
      runtimeArch,
      underARM64Translation: resolvedTranslation,
    }),
  };
  if (useCache && platform === process.platform && runtimeArch === process.arch && hardwareArch === undefined && underARM64Translation === undefined) {
    cachedArchSnapshot = snapshot;
  }
  return snapshot;
}

function resolveXkeyHelperMode(wechatVersion = '') {
  return /^4\.1\.13(?:\.|$)/.test(String(wechatVersion).trim()) ? 'wechat-4.1.13' : 'legacy';
}

function buildAppleSiliconXkeyInvocation(wechatVersion, pid, timeoutMs = 60000) {
  const mode = resolveXkeyHelperMode(wechatVersion);
  const isWechat413 = mode === 'wechat-4.1.13';
  const waitMs = Math.max(isWechat413 ? 120000 : 30000, timeoutMs);
  const timeoutSeconds = Math.ceil(waitMs / 1000) + (isWechat413 ? 10 : 30);
  const resourceName = isWechat413 ? 'xkey_helper_4_1_13' : 'xkey_helper';
  const args = isWechat413
    ? [String(pid), String(waitMs), '--profile', 'wechat-4.1.13', '--account']
    : [String(pid), String(waitMs)];
  return {
    mode,
    resourceName,
    args,
    waitMs,
    timeoutSeconds,
    execTimeoutMs: isWechat413 ? timeoutSeconds * 1000 + 5000 : waitMs + 20000,
  };
}

function mapXkeyHelperFailure(rawError = '', fallbackCode = 'helper_failed') {
  const normalizedError = String(rawError).trim().toLowerCase();
  const parsedError = String(rawError).match(/(?:^|[\s"])(?:\\?"?)ERROR:([^:\s"}]+):?([^"}\r\n]*)/i);
  const code = parsedError?.[1]?.toUpperCase();
  const detail = parsedError?.[2]?.trim() || '';

  if (
    code === 'CAPTURE_TIMEOUT' ||
    normalizedError.includes('timeout waiting for breakpoint hit') ||
    normalizedError.includes('timeout waiting for sink hit') ||
    normalizedError.includes('no_breakpoint_hit')
  ) {
    return {
      ok: false,
      code: 'capture_timeout',
      error: '已完成管理员授权，但监听期间微信没有触发账号密钥派生。请先让微信停留在未登录界面，点击「自动获取密钥并连接」，授权后再点击微信「登录」（已有登录凭据时通常无需扫码）。',
    };
  }
  if (code === 'SCAN_FAILED' && detail.toLowerCase().includes('sink pattern not found')) {
    return {
      ok: false,
      code: 'scan_failed',
      error: '内存扫描失败：未匹配到目标函数特征（Sink pattern not found），当前微信版本可能暂未适配（推荐使用微信 4.1.8 或 4.1.13，或改用手动填写密钥）。',
    };
  }
  if (code === 'SCAN_FAILED') {
    return {
      ok: false,
      code: 'scan_failed',
      error: '内存扫描失败：当前微信版本或运行状态暂未适配，可尝试重启微信并停留在未登录界面后重试，或手动填写密钥。',
    };
  }
  if (normalizedError.includes('permission denied') || code === 'PERMISSION_DENIED') {
    return {
      ok: false,
      code: 'permission_denied',
      error: '管理员授权不足或系统限制访问微信进程内存，请确认已关闭 SIP 并完成授权后重试。',
    };
  }
  return {
    ok: false,
    code: code ? code.toLowerCase() : fallbackCode,
    error: code
      ? `密钥工具执行未完成（${code}），请确认微信仍在运行后重试。`
      : '密钥工具未返回有效密钥，请确认微信停留在未登录界面后重试。',
  };
}

function parseXkeyHelperOutput(output) {
  const payloads = [];
  for (const match of String(output || '').matchAll(/\{[^{}]*\}/g)) {
    try { payloads.push(JSON.parse(match[0])); }
    catch { /* Ignore non-JSON helper diagnostics. */ }
  }
  const success = payloads.find((item) => item?.success === true && typeof item.key === 'string');
  const rawKey = typeof success?.key === 'string' ? success.key.trim().replace(/^0x/i, '').toLowerCase() : '';
  if (/^[a-f0-9]{64}$/.test(rawKey)) return { ok: true, key: rawKey };

  const errorPayload = payloads.find((item) => typeof item?.result === 'string');
  return mapXkeyHelperFailure(errorPayload?.result || '');
}

async function detectMacWechatVersion(run = execFileAsync) {
  const candidates = [
    '/Applications/WeChat.app/Contents/Info.plist',
    path.join(os.homedir(), 'Applications/WeChat.app/Contents/Info.plist'),
  ];
  for (const plist of candidates) {
    if (!fs.existsSync(plist)) continue;
    try {
      const { stdout } = await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist], { timeout: 2500 });
      const ver = stdout.trim();
      if (/^\d+(?:\.\d+){0,4}$/.test(ver)) return ver;
    } catch {}
  }
  return '';
}

async function findMacWechatPid(run = execFileAsync) {
  const commands = [
    ['/usr/bin/pgrep', ['-x', 'WeChat']],
    ['/usr/bin/pgrep', ['-f', 'WeChat.app/Contents/MacOS/WeChat']],
  ];
  for (const [cmd, args] of commands) {
    try {
      const { stdout } = await run(cmd, args, { timeout: 2500 });
      const pids = stdout
        .split(/\r?\n/)
        .map((value) => Number.parseInt(value.trim(), 10))
        .filter((value) => Number.isFinite(value) && value > 0);
      if (pids.length) return Math.max(...pids);
    } catch {}
  }
  return null;
}

function runIntelKeyTool({ helperPath, args, timeoutMs, onStatus = () => {}, spawnTool = spawn }) {
  let child = null;
  let cancelled = false;
  let settled = false;
  const promise = new Promise((resolve) => {
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };
    child = spawnTool(helperPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let pending = '';
    let lastError = '';
    let finalPayload = null;
    const consume = (chunk) => {
      pending += chunk.toString('utf8');
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) {
        try {
          const payload = JSON.parse(line);
          if (payload.type === 'progress' && typeof payload.message === 'string') {
            onStatus(payload.message.replace(/Frida/gi, '连接组件'), { phase: 'hook' });
          }
          if (payload.type === 'result' || payload.type === 'status') finalPayload = payload;
        } catch {}
      }
    };
    child.stdout?.on('data', consume);
    child.stderr?.on('data', (chunk) => {
      lastError = `${lastError}\n${chunk.toString('utf8')}`.trim().slice(-1000);
    });
    child.on('error', (error) => finish({
      type: 'result',
      success: false,
      code: 'key_tool_failed',
      error: `无法启动 Intel Mac 密钥工具：${error.message}`,
    }));
    child.on('close', () => {
      if (pending) consume(Buffer.from('\n'));
      if (cancelled) {
        finish({ type: 'result', success: false, code: 'cancelled', error: '已取消自动获取密钥。' });
        return;
      }
      finish(finalPayload || {
        type: 'result',
        success: false,
        code: 'key_tool_failed',
        error: lastError || 'Intel Mac 密钥工具未返回结果',
      });
    });
    const timer = setTimeout(() => {
      try { child?.kill('SIGTERM'); } catch {}
      finish({
        type: 'result',
        success: false,
        code: 'key_tool_timeout',
        error: 'Intel Mac 密钥获取超时，请让微信回到未登录界面后重试。',
      });
    }, timeoutMs);
    timer.unref?.();
  });
  const cancel = () => {
    cancelled = true;
    try { child?.kill('SIGTERM'); } catch {}
  };
  return { promise, cancel };
}

async function getIntelEnvironmentStatus({
  resources,
  userDataDir,
  archSnapshot = getMacArchSnapshot(),
  spawnTool = spawn,
} = {}) {
  if (archSnapshot.macKeyFlow !== 'intel') {
    return { sipDisabled: false, pythonAvailable: false, fridaAvailable: false, wechatAdhocSigned: false };
  }
  const helperPath = path.join(resources, 'macos-key-tool', 'intel_mac_key_helper');
  if (!fs.existsSync(helperPath)) {
    return { sipDisabled: false, pythonAvailable: false, fridaAvailable: false, wechatAdhocSigned: false };
  }
  const runtimeDir = path.join(userDataDir || os.tmpdir(), 'key-runtime');
  const { promise } = runIntelKeyTool({ helperPath, args: ['status', '--runtime-dir', runtimeDir], timeoutMs: 15000, spawnTool });
  const payload = await promise;
  return {
    sipDisabled: payload.sipDisabled === true,
    pythonAvailable: payload.pythonAvailable === true,
    fridaAvailable: payload.fridaAvailable === true,
    wechatAdhocSigned: payload.wechatAdhocSigned === true,
  };
}

async function installIntelKeyRuntime({
  resources,
  userDataDir,
  archSnapshot = getMacArchSnapshot(),
  onStatus = () => {},
  spawnTool = spawn,
} = {}) {
  if (archSnapshot.macKeyFlow === 'arch-mismatch') {
    return { ok: false, code: 'arch_mismatch', error: ARCH_MISMATCH_X64_ON_ARM_ERROR };
  }
  if (archSnapshot.macKeyFlow !== 'intel') {
    return { ok: false, code: 'unsupported_platform', error: '仅 Intel Mac 需要准备此连接组件。' };
  }
  const helperPath = path.join(resources, 'macos-key-tool', 'intel_mac_key_helper');
  if (!fs.existsSync(helperPath)) {
    return { ok: false, code: 'helper_missing', error: '当前安装包缺少 Intel Mac 密钥组件。' };
  }
  onStatus('正在准备 Intel 连接组件，请保持网络连接…', { phase: 'preparing' });
  const runtimeDir = path.join(userDataDir || os.tmpdir(), 'key-runtime');
  const { promise } = runIntelKeyTool({ helperPath, args: ['install', runtimeDir], timeoutMs: 5 * 60000, onStatus, spawnTool });
  const payload = await promise;
  return {
    ok: payload.success === true,
    code: typeof payload.code === 'string' ? payload.code : undefined,
    error: typeof payload.error === 'string' ? payload.error : (payload.success ? undefined : 'Intel 连接组件准备失败。'),
  };
}

function startMacAutoKey({
  resources,
  accountRoot,
  userDataDir,
  logDir,
  timeoutMs = 60000,
  onStatus = () => {},
  archSnapshot = getMacArchSnapshot(),
  readSip = readSipStatus,
  detectVersion = detectMacWechatVersion,
  findPid = findMacWechatPid,
  spawnHelper = spawn,
  existsSync = fs.existsSync,
} = {}) {
  let cancelled = false;
  let activeCancel = null;

  const promise = (async () => {
    if (archSnapshot.platform !== 'darwin') {
      return { ok: false, code: 'unsupported', error: '当前流程仅支持 macOS。' };
    }
    if (archSnapshot.macKeyFlow === 'arch-mismatch') {
      return { ok: false, code: 'arch_mismatch', error: ARCH_MISMATCH_X64_ON_ARM_ERROR };
    }
    if (archSnapshot.macKeyFlow === 'unsupported') {
      return { ok: false, code: 'unsupported', error: '当前 Mac 架构暂不支持自动获取密钥。' };
    }

    onStatus('正在检查系统完整性保护（SIP）状态…', { phase: 'checking_sip' });
    const sip = await readSip();
    if (cancelled) return { ok: false, code: 'cancelled', error: '已取消自动获取密钥。' };
    if (sip === 'enabled') {
      return { ok: false, code: 'sip_enabled', error: SIP_ENABLED_ERROR };
    }

    if (archSnapshot.macKeyFlow === 'intel') {
      const selectedRoot = String(accountRoot || '').trim();
      if (!selectedRoot) return { ok: false, code: 'account_required', error: '请先选择微信账号。' };
      const helperPath = path.join(resources, 'macos-key-tool', 'intel_mac_key_helper');
      if (!existsSync(helperPath)) {
        return { ok: false, code: 'helper_missing', error: '当前安装包缺少 Intel Mac 密钥工具。' };
      }
      onStatus('Intel Mac 将通过连接组件获取微信主密钥，请让微信停留在未登录界面…', { phase: 'waiting_login' });
      const waitMs = Math.max(30000, timeoutMs);
      const runtimeDir = path.join(userDataDir || os.tmpdir(), 'key-runtime');
      const diagLog = path.join(logDir || userDataDir || os.tmpdir(), 'mac-key-diagnostic.log');
      const job = runIntelKeyTool({
        helperPath,
        args: ['capture', '--account-root', selectedRoot, '--runtime-dir', runtimeDir, '--diagnostic-log', diagLog, '--timeout-ms', String(waitMs)],
        timeoutMs: waitMs + 15000,
        onStatus,
        spawnTool: spawnHelper,
      });
      activeCancel = job.cancel;
      const payload = await job.promise;
      activeCancel = null;
      const key = typeof payload.key === 'string' ? payload.key.trim().replace(/^0x/i, '').toLowerCase() : '';
      if (payload.success === true && /^[a-f0-9]{64}$/.test(key)) return { ok: true, key };
      return {
        ok: false,
        code: typeof payload.code === 'string' ? payload.code.toLowerCase() : 'key_tool_failed',
        error: typeof payload.error === 'string' ? payload.error : '未捕获到微信数据库密钥。',
      };
    }

    onStatus('正在查找微信进程…', { phase: 'searching' });
    const pid = await findPid();
    if (cancelled) return { ok: false, code: 'cancelled', error: '已取消自动获取密钥。' };
    if (!pid) {
      return { ok: false, code: 'wechat_not_running', error: '未找到微信主进程，请先启动微信并停留在未登录界面。' };
    }

    const wechatVersion = await detectVersion();
    const invocation = buildAppleSiliconXkeyInvocation(wechatVersion, pid, timeoutMs);
    const helperPath = path.join(resources, invocation.resourceName);
    if (!existsSync(helperPath)) {
      return { ok: false, code: 'helper_missing', error: `当前安装包缺少 macOS 取钥组件（${invocation.resourceName}）。` };
    }

    onStatus('正在请求管理员授权…', { phase: 'authorizing' });
    const isWechat413 = invocation.mode === 'wechat-4.1.13';
    const scriptLines = [
      `set helperPath to ${JSON.stringify(helperPath)}`,
      `set cmd to quoted form of helperPath & " ${invocation.args.join(' ')}"`,
      `set timeoutSec to ${invocation.timeoutSeconds}`,
      'try',
      'with timeout of timeoutSec seconds',
      'set outText to do shell script cmd with administrator privileges',
      'end timeout',
      'return "OK::" & outText',
      'on error errMsg number errNum',
      'return "ERR::" & errNum & "::" & errMsg',
      'end try',
    ];
    onStatus(
      isWechat413
        ? '请在系统弹窗中授权；授权后回到微信点击「登录」（已有登录凭据时通常无需扫码）…'
        : '请在系统弹窗中授权；授权后回到微信登录界面点击「登录」…',
      { phase: 'waiting_login' }
    );

    return await new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeCancel = null;
        resolve(result);
      };
      const child = spawnHelper('/usr/bin/osascript', scriptLines.flatMap((line) => ['-e', line]), {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      activeCancel = () => {
        try { child.kill('SIGTERM'); } catch {}
      };
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
      child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
      child.on('error', () => finish({ ok: false, code: 'helper_exec_failed', error: '无法启动系统授权弹窗，请重试。' }));
      child.on('close', () => {
        if (cancelled) {
          finish({ ok: false, code: 'cancelled', error: '已取消自动获取密钥。' });
          return;
        }
        const out = stdout.trim();
        if (out.startsWith('ERR::-128')) {
          finish({ ok: false, code: 'cancelled', error: '已取消管理员授权。' });
          return;
        }
        if (out.startsWith('ERR::')) {
          const [, errorNumber = 'UNKNOWN', ...errorParts] = out.split('::');
          finish(mapXkeyHelperFailure(errorParts.join('::'), `osascript_${errorNumber.toLowerCase()}`));
          return;
        }
        if (!out && stderr.trim()) {
          finish(mapXkeyHelperFailure(stderr.trim(), 'helper_exec_failed'));
          return;
        }
        finish(parseXkeyHelperOutput(out.startsWith('OK::') ? out.slice(4) : out));
      });
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch {}
        finish({ ok: false, code: 'auth_timeout', error: '管理员授权或等待登录超时，请点击「自动获取密钥并连接」后及时完成授权并点击微信登录。' });
      }, invocation.execTimeoutMs);
      timer.unref?.();
    });
  })();

  const cancel = () => {
    cancelled = true;
    activeCancel?.();
  };

  return { promise, cancel };
}

module.exports = {
  ARCH_MISMATCH_X64_ON_ARM_ERROR,
  SIP_ENABLED_ERROR,
  resolveMacKeyFlow,
  getMacArchSnapshot,
  resolveXkeyHelperMode,
  buildAppleSiliconXkeyInvocation,
  mapXkeyHelperFailure,
  parseXkeyHelperOutput,
  detectMacWechatVersion,
  findMacWechatPid,
  getIntelEnvironmentStatus,
  installIntelKeyRuntime,
  startMacAutoKey,
};
