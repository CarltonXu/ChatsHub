'use strict';

const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');

const { SQLITE_BIN, sqliteInitArgs } = require('./sqlite-bin');

function createSqliteSession(file, { timeoutMs = 15000, maxBytes = 12 * 1024 * 1024, readonly = false, busyTimeoutMs = 4000, idleMs = 30000 } = {}) {
  let state = null;
  let closed = false;
  let closing = null;
  let tail = Promise.resolve();
  let idleTimer = null;
  let keepAlive = null;
  let inFlight = 0;

  const holdLoop = () => {
    if (++inFlight === 1 && !keepAlive) {
      keepAlive = setInterval(() => {}, 60000);
    }
  };
  const releaseLoop = () => {
    if (inFlight > 0 && --inFlight === 0 && keepAlive) {
      clearInterval(keepAlive);
      keepAlive = null;
    }
  };

  const clearIdle = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  };

  const armIdle = (session) => {
    clearIdle();
    if (!idleMs || idleMs <= 0 || !session || session.exited || session.active) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (state === session && !session.active && !session.exited) {
        state = null;
        try { session.child.stdin.end('.quit\n'); } catch {}
        const killTimer = setTimeout(() => { if (!session.exited) try { session.child.kill('SIGKILL'); } catch {} }, 400);
        killTimer.unref?.();
      }
    }, idleMs);
    idleTimer.unref?.();
  };

  const discard = (target = state, error = null) => {
    clearIdle();
    if (!target) return;
    if (state === target) state = null;
    if (target.active) {
      const job = target.active;
      target.active = null;
      job.abortCleanup?.();
      clearTimeout(job.timer);
      releaseLoop();
      job.reject(error || new Error('索引操作失败'));
    }
    try { target.child.kill('SIGKILL'); } catch {}
  };

  const ensureWorker = () => {
    if (state && !state.exited) return state;
    const args = ['-batch', '-bail', '-json', ...sqliteInitArgs(), ...(readonly ? ['-readonly'] : []), file];
    const child = spawn(SQLITE_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const session = { child, exited: false, active: null, done: null };
    state = session;

    session.done = new Promise((resolve) => {
      child.once('close', (code) => {
        session.exited = true;
        if (session.active) {
          const msg = session.active.stderr.trim() || '本机索引不可读或当前 SQLite 不支持全文索引。';
          discard(session, new Error(code === 0 ? '索引会话已关闭' : msg));
        }
        if (state === session) state = null;
        resolve();
      });
    });

    child.once('error', (error) => {
      session.exited = true;
      discard(session, error);
    });
    child.stdin.on('error', () => {});

    child.stderr.on('data', (chunk) => {
      const job = session.active;
      if (!job) return;
      if (job.stderr.length < 2048) job.stderr += chunk.toString('utf8').slice(0, 2048 - job.stderr.length);
    });

    child.stdout.on('data', (chunk) => {
      const job = session.active;
      if (!job) return;
      const prevBytes = job.bytes;
      job.bytes += chunk.length;
      if (job.bytes > maxBytes) {
        discard(session, new Error('索引响应过大'));
        return;
      }
      job.chunks.push(chunk);
      const prevTail = job.tail;
      const combined = prevTail.length ? Buffer.concat([prevTail, chunk]) : chunk;
      const markerIdx = combined.lastIndexOf(job.marker);
      if (markerIdx < 0) {
        job.tail = Buffer.from(combined.subarray(Math.max(0, combined.length - (job.marker.length + 4))));
        return;
      }
      const globalMarkerPos = (prevBytes - prevTail.length) + markerIdx;
      const beforeMarker = globalMarkerPos === 0 || combined[markerIdx - 1] === 10;
      const afterPos = markerIdx + job.marker.length;
      const atEnd = (afterPos + 1 === combined.length && combined[afterPos] === 10)
        || (afterPos + 2 === combined.length && combined[afterPos] === 13 && combined[afterPos + 1] === 10);
      if (!beforeMarker || !atEnd) {
        job.tail = Buffer.from(combined.subarray(Math.max(0, combined.length - (job.marker.length + 4))));
        return;
      }

      session.active = null;
      job.abortCleanup?.();
      clearTimeout(job.timer);
      releaseLoop();
      armIdle(session);
      if (job.stderr.trim()) {
        // Kill the worker on SQL errors so any partial transaction rolls back cleanly.
        const err = new Error(job.stderr.trim());
        discard(session, err);
        job.reject(err);
        return;
      }
      try {
        const buffer = Buffer.concat(job.chunks, job.bytes);
        const text = buffer.subarray(0, globalMarkerPos).toString('utf8').trim();
        job.resolve(text ? JSON.parse(text) : []);
      } catch (e) {
        discard(session, e);
        job.reject(e);
      }
    });

    child.stdin.write(`.timeout ${busyTimeoutMs}\nPRAGMA temp_store=MEMORY;\n`);
    child.unref?.();
    child.stdin?.unref?.();
    child.stdout?.unref?.();
    child.stderr?.unref?.();
    return session;
  };

  const runStatement = (statement, { signal } = {}) => {
    if (closed) return Promise.reject(new Error('索引会话已关闭'));
    if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('索引操作已取消'));
    clearIdle();
    const session = ensureWorker();
    const sentinel = `__CHATSHUB_SQL_END_${randomBytes(12).toString('hex')}__`;
    const marker = Buffer.from(sentinel, 'utf8');
    holdLoop();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        discard(session, new Error('索引操作超时'));
      }, timeoutMs);
      timer.unref?.();
      const onAbort = () => {
        discard(session, signal.reason instanceof Error ? signal.reason : new Error('索引操作已取消'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      session.active = {
        marker,
        chunks: [],
        tail: Buffer.alloc(0),
        bytes: 0,
        stderr: '',
        timer,
        abortCleanup: () => signal?.removeEventListener('abort', onAbort),
        resolve,
        reject,
      };
      session.child.stdin.write(`${statement}\n.print ${sentinel}\n`);
    });
  };

  return {
    execute(statement, options) {
      if (options?.signal?.aborted) {
        return Promise.reject(options.signal.reason instanceof Error ? options.signal.reason : new Error('索引操作已取消'));
      }
      const next = tail.then(() => runStatement(statement, options));
      tail = next.catch(() => {});
      return next;
    },
    async close({ markClosed = true } = {}) {
      if (markClosed) closed = true;
      if (closing) return closing;
      closing = (async () => {
        await tail;
        clearIdle();
        const current = state;
        if (!current) return;
        state = null;
        holdLoop();
        let timer;
        try {
          try { current.child.stdin.end('.quit\n'); } catch {}
          timer = setTimeout(() => { if (!current.exited) try { current.child.kill('SIGKILL'); } catch {} }, 400);
          timer.unref?.();
          await current.done;
        } finally {
          clearTimeout(timer);
          releaseLoop();
        }
      })();
      try { await closing; }
      finally { closing = null; }
    },
  };
}

module.exports = { createSqliteSession };
