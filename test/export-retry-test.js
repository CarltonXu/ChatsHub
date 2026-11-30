'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { exportRetryOptions, writeExportTasks, readExportTasks } = require('../src/archive/export-task-history');
test('export retry persists only account-bound filters, not message or connection data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'chatshub-retry-'));
  try {
    const input = { provider:'wechat', chatId:'fixture', accountKey:'a'.repeat(64), title:'Fixture', name:'Fixture', format:'html', zip:true, includeMedia:true, from:100, until:200, types:['other'], readyAt:'old-connection', messages:[{body:'private contents'}] };
    assert.equal(exportRetryOptions({...input, loadAll:false}),undefined);
    assert.equal(exportRetryOptions({...input, accountKey:''}),undefined);
    assert.equal(exportRetryOptions({...input, from:300}),undefined);
    const file = path.join(dir,'history.json');
    const retry = exportRetryOptions(input);
    writeExportTasks(file,[{id:randomUUID(),status:'running',provider:'wechat',destination:path.join(dir,'output.zip'),from:10,until:20,retry}]);
    assert.doesNotMatch(fs.readFileSync(file,'utf8'),/old-connection|private contents/);
    const [entry] = readExportTasks(file);
    assert.deepEqual([entry.from, entry.until], [10, 20]);
    assert.deepEqual(entry.retry,retry);
    assert.equal(entry.status,'interrupted');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
