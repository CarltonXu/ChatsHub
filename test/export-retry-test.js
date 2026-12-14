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

    const wbFile = path.join(dir, 'ledger.json');
    const wbId = randomUUID();
    const clipId = randomUUID();
    const replay = { taskKind: 'workbench_ledger', format: 'md', includeEvidence: true, scope: 'filtered', filters: { tab: 'pending', source: 'wechat' } };
    writeExportTasks(wbFile, [
      { id: wbId, status: 'done', provider: 'workbench', taskKind: 'workbench_ledger', title: '工作台台账（Markdown）', format: 'md', filterSummary: '待确认 · 仅微信', includeEvidence: true, count: 4, destination: path.join(dir, 'workbench.md'), replay },
      { id: clipId, status: 'done', provider: 'workbench', taskKind: 'workbench_ledger', title: '工作台台账（CSV 剪贴板）', format: 'csv', clipboardOnly: true, filterSummary: '全部事项', includeEvidence: false, count: 7, replay: { ...replay, format: 'csv', includeEvidence: false, scope: 'all' } },
    ]);
    const saved = readExportTasks(wbFile);
    assert.equal(saved.length, 2);
    assert.equal(saved[0].taskKind, 'workbench_ledger');
    assert.equal(saved[0].filterSummary, '待确认 · 仅微信');
    assert.deepEqual(saved[0].replay.filters, { tab: 'pending', source: 'wechat' });
    assert.equal(saved[1].clipboardOnly, true);
    assert.equal(saved[1].destination, undefined);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
