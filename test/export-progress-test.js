'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { phaseProgress,estimateArchiveBytes } = require('../src/archive/export-progress');
const fs = require('node:fs');
const vm = require('node:vm');

test('derive only measured stage percent and defer ETA before a reliable sample', () => {
  assert.deepEqual(phaseProgress(100,0,0,20000),{phasePercent:null,remainingMs:null});
  assert.deepEqual(phaseProgress(2,20,0,4000),{phasePercent:10,remainingMs:null});
  assert.deepEqual(phaseProgress(8,20,1000,5000),{phasePercent:40,remainingMs:6000});
  assert.deepEqual(phaseProgress(20,20,1000,5000),{phasePercent:100,remainingMs:0});
});
test('do not predict zero future attachment bytes from a missing prefix', () => {
  assert.deepEqual(estimateArchiveBytes({text:null}),{estimatedBytes:null,estimatePartial:false});
  assert.deepEqual(estimateArchiveBytes({text:100,generated:20,hasMedia:true,processed:50,total:100,included:0,mediaBytes:0}),{estimatedBytes:120,estimatePartial:true});
  assert.deepEqual(estimateArchiveBytes({text:100,generated:120,hasMedia:true,processed:50,total:100,included:10,mediaBytes:100}),{estimatedBytes:320,estimatePartial:false});
  assert.deepEqual(estimateArchiveBytes({text:100,generated:20,hasMedia:true,processed:100,total:100,included:0,mediaBytes:0}),{estimatedBytes:120,estimatePartial:false});
});
test('export UI distinguishes staging, estimated unpacked size and actual ZIP', () => {
  const source = fs.readFileSync(require.resolve('../renderer/workspace.js'),'utf8');
  const context = vm.createContext({});
  vm.runInContext(source.slice(source.indexOf('function formatArchiveBytes('),source.indexOf('function setExportRunStage(')), context);
  const reading = context.exportMetricRows({stage:'messages',stagedBytes:1024,zip:true});
  assert.deepEqual(Array.from(reading[0]), ['已暂存大小','1.0 KB']);
  assert.deepEqual(Array.from(reading[1]), ['预计大小（未压缩）','暂不可估算']);
  const done = context.exportMetricRows({status:'done',zip:true,outputBytes:1024**2*18,durationMs:72000});
  assert.deepEqual(Array.from(done[0]), ['ZIP 大小','18 MB']);
  assert.equal(done[2][1], '1 分 12 秒');
});
