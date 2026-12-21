'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');

const maxBytes = 16 * 1024 ** 2;
const metadata = new Set(['monitor-start','names', 'avatars', 'image-path', 'video-path', 'group-names', 'sticker-url']);

// Keep existing row IDs backward compatible while retaining exact 64-bit recall keys.
function parseReaderJSON(text) {
  if(!/"(?:server_id|serverId|svr_id|msg_svr_id|WCDB_CT_server_id)"\s*:\s*-?\d{16,}/.test(text))return JSON.parse(text);
  const exact=text.replace(/"(?:[^"\\]+|\\.)*"(?:\s*:\s*-?\d{16,}(?=\s*[,}]))?/g,token=>{
    const match=/^"(?:server_id|serverId|svr_id|msg_svr_id|WCDB_CT_server_id)"\s*:\s*(-?\d{16,})$/.exec(token);
    return match?`${token},"chatsHubExactServerId":"${match[1]}"`:token;
  });
  return JSON.parse(exact);
}

function readerLaunch(resources, { db = '', account = '', mode = 'worker' } = {}) {
  resources = path.resolve(resources);
  const isWin = process.platform === 'win32';
  const bin = path.join(resources, isWin ? 'wechat-reader.exe' : 'wechat-reader');
  const lib = path.join(resources, isWin ? 'wcdb_api.dll' : 'libwcdb_api.dylib');
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const env = isWin
    ? { SystemRoot: systemRoot, PATH: `${resources};${path.join(systemRoot, 'System32')}` }
    : { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' };
  return { bin, args: [lib, db, mode, '', '0', '0', resources, account],
    options: { stdio: ['pipe', 'pipe', 'pipe'], cwd: resources, env, windowsHide: true } };
}

function readerExitError(code, diag = '') {
  if (/rc=-2003\b/.test(diag)) return 'reader_init_failed';
  return ({ 64: 'invalid_key', 65: 'reader_unavailable', 66: 'db_open_failed',
    68: 'reader_library_load', 69: 'reader_library_abi', 70: 'reader_init_failed',
    [0xc0000135]: 'reader_library_load', [0xc000007b]: 'reader_library_load',
  })[code >>> 0] || 'db_read_failed';
}

// Own one worker per source/credential pair. A crashed or timed-out worker is
// discarded; the next request can reopen the account without reconnecting UI.
function createWechatReader({ resources, db, key, account = '', spawnWorker = spawn }) {
  let worker, stopJob, stopped = false;
  const workers = new Set();
  function fail(state, error, kill = false) {
    if (worker === state) worker = undefined;
    state.finish(error);
    if (kill) state.child.kill('SIGKILL');
  }
  function start() {
    const { bin, args, options } = readerLaunch(resources, { db, account });
    const child = spawnWorker(bin, args, options);
    const state = worker = { child, request: null, closed: false, stderr: '' };
    workers.add(state);
    state.finish = (error, value) => {
      const request = state.request;
      if (!request) return;
      state.request = null;
      clearTimeout(request.timer);
      if (error) request.reject(new Error(error));
      else request.resolve(value);
    };
    child.stderr?.on('data', (chunk) => {
      if (state.stderr.length >= 512) return;
      state.stderr += chunk.toString('utf8').slice(0, 512 - state.stderr.length);
    });
    state.done = new Promise((resolve) => child.once('close', (code) => {
      state.closed = true;
      workers.delete(state);
      const diag = state.stderr.trim();
      if (code && code !== 0) console.warn(`[wechat-reader] process exited code=${code >>> 0}${diag ? ` (${diag})` : ''}`);
      fail(state, readerExitError(code, diag));
      resolve();
    }));
    child.once('error', () => fail(state, 'reader_unavailable'));
    child.stdin.on('error', () => {}); // Exit status or request timeout owns the failure.
    child.stdout.on('data', (data) => {
      const r = state.request;
      if (!r || worker !== state) return;
      if (r.length === undefined) {
        const boundary = data.indexOf(10);
        r.header += data.subarray(0, boundary < 0 ? data.length : boundary).toString('ascii');
        if (!/^\d{0,8}$/.test(r.header)) return fail(state, 'db_read_failed', true);
        if (boundary < 0) return;
        if (!r.header || Number(r.header) > maxBytes) return fail(state, 'reader_limit', true);
        r.length = Number(r.header);
        data = data.subarray(boundary + 1);
      }
      r.bytes += data.length;
      if (r.bytes > r.length) return fail(state, 'db_read_failed', true);
      r.chunks.push(data);
      if (r.bytes !== r.length) return;
      if (!r.length) return state.finish('db_read_failed');
      try {
        const rows = parseReaderJSON(Buffer.concat(r.chunks, r.bytes).toString('utf8'));
        if (r.action === 'archive-next' && typeof rows?.more === 'boolean' && Array.isArray(rows.rows) && rows.rows.every((row)=>row && typeof row === 'object' && !Array.isArray(row))) state.finish(null, rows);
        else if (metadata.has(r.action) && rows && typeof rows === 'object' && !Array.isArray(rows)) state.finish(null, rows);
        else if (Array.isArray(rows)) state.finish(null, rows.filter((row) => row && typeof row === 'object' && !Array.isArray(row)));
        else fail(state, 'db_read_failed', true);
      } catch { fail(state, 'db_read_failed', true); }
    });
    child.stdin.write(`${key}\n`);
    return state;
  }
  return {
    async query(action, id = '', limit = 0, offset = 0, extra = '') {
      if (stopped) throw new Error('source_changed');
      const fields = [action, id, String(limit), String(offset), extra];
      const caps = [31, 512 * 1024 - 1, 15, 15, 1023]; // Darwin PATH_MAX - 1.
      if (fields.some((field, i) => typeof field !== 'string' || field.includes('\0') || Buffer.byteLength(field) > caps[i])) throw new Error('db_read_failed');
      const warm = !!worker;
      const state = worker || start();
      if (state.request) throw new Error('source_busy');
      const startedAt = Date.now();
      try {
        const result = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => fail(state, 'reader_timeout', true), warm && metadata.has(action) ? 3500 : 20000);
          timer.unref?.();
          state.request = { action, resolve, reject, timer, header: '', chunks: [], bytes: 0 };
          state.child.stdin.write(`${fields.join('\0')}\0`);
        });
        if (action !== 'archive-next') console.info(`[wechat-reader] ${action} ${warm ? 'warm' : 'cold'} completed in ${Date.now() - startedAt}ms (${Array.isArray(result) ? result.length : 'metadata'} rows)`);
        return result;
      } catch (error) {
        console.warn(`[wechat-reader] ${action} failed after ${Date.now() - startedAt}ms (${error.message})`);
        throw error;
      }
    },
    stop() {
      if (stopJob) return stopJob;
      stopped = true;
      key = '';
      if (!workers.size) return Promise.resolve();
      const pending = [...workers].map((state) => {
        fail(state, 'source_changed');
        try { state.child.stdin.end(); } catch {}
        const timer = setTimeout(() => { if (!state.closed) state.child.kill('SIGKILL'); }, 500);
        timer.unref?.();
        return state.done.finally(() => clearTimeout(timer));
      });
      stopJob = Promise.all(pending).then(() => {});
      return stopJob;
    },
  };
}

module.exports = { createWechatReader, parseReaderJSON, readerLaunch, readerExitError };
