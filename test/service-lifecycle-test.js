'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const entry = path.join(__dirname, '../main.js');
const load = createRequire(entry);
const source = fs.readFileSync(entry, 'utf8');
const taken = () => Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });

function fixture(blocked, { occupied, failing } = {}) {
  const attempts = [], persisted = [];
  const handle = {
    getInfo: () => ({ state: 'ready', startedAt: 'fixture' }), getState: () => 'ready',
    stop: async () => attempts.push('stop'),
  };
  const app = { getPath: () => '/unused', requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), on() {} };
  const ctx = { __dirname: path.dirname(entry), console: { log() {} }, fixtureService: handle, require(specifier) {
    if (specifier === 'electron') return { app };
    if (specifier === 'fs') return { writeFileSync: (_, value) => persisted.push(JSON.parse(value)) };
    if (specifier === 'net') return { createServer() {
      let onError;
      return {
        once(_event, callback) { onError = callback; },
        listen({port}, ready) { if (occupied === port) onError(taken()); else ready(); },
        close(callback) { callback(); },
      };
    } };
    if (specifier === './src/whatsapp/wa-service') return { async startService(options) {
      attempts.push(options.source);
      if (blocked.includes(options.source) || failing === options.port) throw taken();
      return { ...handle, getInfo: () => ({ ...handle.getInfo(), listenHost: options.listenHost || '127.0.0.1', listenPort: options.port }) };
    } };
    return load(specifier);
  } };
  const lifecycle = vm.runInNewContext(`${source}\nconfig.source = 'desktop'; service = fixtureService; serviceState = 'ready'; ({ switchDataSource, statusSnapshot, changeApiListener })`, ctx);
  return { ...lifecycle, attempts, persisted };
}

async function main() {
  const recovered = fixture(['web']);
  const result = await recovered.switchDataSource('web');
  assert.equal(result.ok, false);
  assert.match(result.error, /6132.*已切回原数据来源/);
  assert.deepEqual(recovered.attempts, ['stop', 'web', 'desktop']);
  assert.equal(recovered.statusSnapshot().source, 'desktop');
  assert.equal(recovered.statusSnapshot().state, 'ready');
  assert.equal(recovered.persisted.length, 0);
  const blocked = fixture(['web', 'desktop']);
  assert.match((await blocked.switchDataSource('web')).error, /已保留原数据来源设置/);
  assert.equal(blocked.statusSnapshot().state, 'disconnected');
  assert.equal(blocked.statusSnapshot().health.ok, false);
  assert.equal(blocked.persisted.length, 0);
  const success = fixture([]);
  await success.switchDataSource('web');
  assert.equal(success.persisted[0].source, 'web');
  const ports = fixture([], { occupied: 6133, failing: 6134 });
  assert.equal((await ports.changeApiListener('127.0.0.1', 65536)).ok, false);
  assert.match((await ports.changeApiListener('127.0.0.1', 6133)).error, /已被占用/);
  assert.equal(ports.attempts.length, 0, 'a failed preflight leaves the running service alone');
  assert.equal((await ports.changeApiListener('127.0.0.1', 6134)).ok, false);
  assert.equal(ports.statusSnapshot().listenPort, 6132);
  assert.equal(ports.persisted.length, 0);
  assert.equal((await ports.changeApiListener('0.0.0.0', 6135)).ok, true);
  assert.equal(ports.statusSnapshot().apiBaseUrl,'http://127.0.0.1:6135');
  assert.equal(ports.persisted[0].apiPort, 6135);
  console.log('Service lifecycle passed: conflict guidance, rollback, failed recovery, successful switch.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
