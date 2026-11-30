'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname,'../renderer/workspace.js'),'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function viewer() {
  const dialog = { open:false, showModal() { this.open = true; } };
  const image = { style:{} }, stage = { scrollTo() {} }, info = {};
  const nodes = { imageViewer:dialog, viewerImage:image, viewerStage:stage, viewerInfo:info,
    btnZoomReset:{}, btnPreviousImage:{}, btnNextImage:{} };
  const ctx = vm.createContext({ window:{}, $:(id) => nodes[id], fmtTime:() => '12:00',
    Image:class { decode() { return this.src.endsWith('CORRUPT') ? Promise.reject(new Error()) : Promise.resolve(); } } });
  vm.runInContext(script,ctx);
  const items = ['A','B','C'].map((id) => ({ id, type:'image', mediaDataUrl:`data:image/png;base64,PREVIEW${id}`, imageQuality:'preview' }));
  const requests = [];
  ctx.items = items;
  ctx.load = (message) => new Promise((resolve) => requests.push({ id:message.id, resolve }));
  const run = (code) => vm.runInContext(code,ctx);
  run("showImage(items[0],{ items, provider:'wechat', name:'Fixture', loadOriginal:load })");
  return { dialog, image, info, items, requests, run };
}
const high = (id) => ({ ok:true, quality:'high', url:`data:image/png;base64,HIGH${id}` });

test('WeChat viewer displays the preview immediately and upgrades the currently selected image only', async () => {
  const { image, info, items, requests, run } = viewer();
  assert.equal(image.src,items[0].mediaDataUrl);
  assert.match(info.textContent,/正在读取高清图/);
  run('moveViewer(1); moveViewer(1)');
  assert.equal(image.src,items[2].mediaDataUrl);
  assert.deepEqual(requests.map(({id})=>id),['A']);
  requests[0].resolve(high('A'));
  await flush();
  assert.equal(image.src,items[2].mediaDataUrl);
  assert.deepEqual(requests.map(({id})=>id),['A','C']);
  requests[1].resolve(high('C'));
  await flush();
  assert.equal(image.src,high('C').url);
  assert.match(info.textContent,/3 \/ 3.*高清图$/);
});

test('WeChat viewer keeps its preview when the original is missing, invalid or finishes after closing', async () => {
  const { dialog, image, info, items, requests, run } = viewer();
  requests[0].resolve({ ok:false, code:'image_missing' });
  await flush();
  assert.equal(image.src,items[0].mediaDataUrl);
  assert.match(info.textContent,/本机仅有可读取的缩略图/);
  run('moveViewer(1)');
  requests[1].resolve(high('CORRUPT'));
  await flush();
  assert.equal(image.src,items[1].mediaDataUrl);
  assert.match(info.textContent,/高清图暂不可用/);
  run('moveViewer(1)');
  dialog.open = false;
  requests[2].resolve(high('C'));
  await flush();
  assert.equal(image.src,items[2].mediaDataUrl);
});
