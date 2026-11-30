'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { watchWechatChanges } = require('../src/wechat/wechat-ipc');

const handlers = new Map(), closed = new Set();
let changes = 0;
const stop = watchWechatChanges('/fixture/account/db_storage', () => changes++, (directory, options, callback) => {
  assert.equal(options.persistent, false);
  const name = path.basename(directory);
  assert.equal(directory, `/fixture/account/db_storage/${name}`);
  handlers.set(name, callback);
  const handle = new EventEmitter();
  handle.close = () => closed.add(name);
  return handle;
});
assert.deepEqual([...handlers.keys()], ['message', 'session']);
handlers.get('message')('change', 'message_0.db-wal');
handlers.get('message')('rename', 'message_1.db');
handlers.get('session')('change', 'session.db-wal');
handlers.get('message')('change', null);
handlers.get('message')('change', 'message_0.db-shm');
handlers.get('message')('change', 'media_0.db');
assert.equal(changes, 4);
stop();
assert.deepEqual([...closed], ['message', 'session']);
assert.doesNotThrow(() => watchWechatChanges('/missing', () => {}, () => { throw new Error('unavailable'); })());
console.log('WeChat live watcher: WAL replacement, irrelevant events, unavailable directories and cleanup.');
