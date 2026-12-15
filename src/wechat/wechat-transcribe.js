'use strict';

const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const run = promisify(execFile);

async function findLocalWhisperBinary(resources, { platform = process.platform, execImpl = run } = {}) {
  const candidates = [];
  if (resources) {
    candidates.push(
      path.join(resources, platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'),
      path.join(resources, platform === 'win32' ? 'whisper.exe' : 'whisper'),
    );
  }
  for (const bin of candidates) {
    if (bin && fsSync.existsSync(bin)) return bin;
  }
  const names = platform === 'win32' ? ['whisper-cli.exe', 'whisper.exe', 'faster-whisper.exe'] : ['whisper-cli', 'whisper', 'faster-whisper'];
  const locator = platform === 'win32' ? 'where' : 'which';
  for (const name of names) {
    try {
      const { stdout } = await execImpl(locator, [name], { timeout: 2500 });
      const resolved = String(stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (resolved) return resolved;
    } catch { /* Try next binary name */ }
  }
  return '';
}

async function runWhisperCli(bin, audioFile, outDir, resources, { execImpl = run } = {}) {
  const baseName = path.basename(bin).toLowerCase();
  let args;
  if (baseName.includes('whisper-cli')) {
    const modelPath = resources ? [
      path.join(resources, 'ggml-base.bin'),
      path.join(resources, 'ggml-small.bin'),
      path.join(resources, 'ggml-tiny.bin'),
    ].find((p) => fsSync.existsSync(p)) : '';
    args = [...(modelPath ? ['-m', modelPath] : []), '-l', 'zh', '-nt', '-f', audioFile];
  } else {
    args = [audioFile, '--language', 'Chinese', '--output_format', 'txt', '--output_dir', outDir];
  }
  const out = await execImpl(bin, args, { timeout: 70000, maxBuffer: 512 * 1024 });
  const txtFile = path.join(outDir, `${path.basename(audioFile, path.extname(audioFile))}.txt`);
  if (fsSync.existsSync(txtFile)) {
    const content = (await fs.readFile(txtFile, 'utf8')).trim();
    if (content) return content;
  }
  return String(out?.stdout || '').trim();
}

async function transcribeWithOpenAiApi(audio, { extension = 'wav', baseUrl, apiKey = '', audioModel = 'whisper-1', fetchImpl = globalThis.fetch } = {}) {
  if (!baseUrl || typeof fetchImpl !== 'function' || typeof FormData === 'undefined' || typeof Blob === 'undefined') {
    throw new Error('voice_transcribe_unavailable');
  }
  const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/audio/transcriptions`;
  const form = new FormData();
  form.append('file', new Blob([audio], { type: extension === 'wav' ? 'audio/wav' : 'application/octet-stream' }), `voice.${extension}`);
  form.append('model', audioModel || 'whisper-1');
  form.append('language', 'zh');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  timer.unref?.();
  try {
    const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const resp = await fetchImpl(endpoint, { method: 'POST', headers, body: form, signal: controller.signal });
    if (!resp.ok) {
      throw new Error(resp.status === 401 || resp.status === 403 ? 'voice_transcribe_permission' : 'voice_transcribe_failed');
    }
    const payload = await resp.json().catch(() => null);
    const text = String(payload?.text || '').trim();
    if (!text) throw new Error('voice_transcribe_failed');
    return text;
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error('voice_transcribe_timeout');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function transcribeWechatVoice(resources, audio, {
  extension = 'wav',
  platform = process.platform,
  allowCloudFallback = false,
  fallbackBaseUrl = '',
  fallbackApiKey = '',
  fallbackAudioModel = 'whisper-1',
  execImpl = run,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!['wav', 'mp3', 'm4a'].includes(extension)) throw new Error('voice_format');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatshub-speech-'));
  try {
    const file = path.join(dir, `audio.${extension}`);
    await fs.writeFile(file, audio, { mode: 0o600, flag: 'wx' });

    if (platform === 'darwin') {
      let output;
      try {
        output = await execImpl(path.join(resources, 'wechat-speech'), [file], { timeout: 70000, maxBuffer: 20000 });
      } catch (e) {
        throw new Error(e.killed ? 'voice_transcribe_timeout' : e.code === 3 ? 'voice_transcribe_permission' : e.code === 4 || e.code === 'ENOENT' ? 'voice_transcribe_unavailable' : 'voice_transcribe_failed');
      }
      const text = String(output?.stdout || '').trim();
      if (!text) throw new Error('voice_transcribe_failed');
      return text;
    }

    // Non-macOS (e.g. Windows): local Whisper CLI first
    const localBin = await findLocalWhisperBinary(resources, { platform, execImpl });
    if (localBin) {
      try {
        const localText = await runWhisperCli(localBin, file, dir, resources, { execImpl });
        if (localText) return localText;
      } catch {
        // Fall through to optional user-approved API fallback if local CLI fails
      }
    }

    if (allowCloudFallback && fallbackBaseUrl) {
      return await transcribeWithOpenAiApi(audio, {
        extension,
        baseUrl: fallbackBaseUrl,
        apiKey: fallbackApiKey,
        audioModel: fallbackAudioModel,
        fetchImpl,
      });
    }

    throw new Error('voice_transcribe_unavailable');
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  findLocalWhisperBinary,
  transcribeWithOpenAiApi,
  transcribeWechatVoice,
};
