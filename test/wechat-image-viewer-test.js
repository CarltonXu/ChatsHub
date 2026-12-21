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

test('viewer resolves stale cloned message objects by id and sizes frame without scrollbars at 1:1 fit', () => {
  const classes = new Set();
  const dialog = { open: false, style: {}, showModal() { this.open = true; } };
  const image = { style: {}, complete: true, naturalWidth: 2400, naturalHeight: 1600 };
  const stage = { style: {}, scrollTo() {}, classList: { toggle: (c, f) => f ? classes.add(c) : classes.delete(c), contains: (c) => classes.has(c) } };
  const info = {};
  const nodes = { imageViewer: dialog, viewerImage: image, viewerStage: stage, viewerInfo: info,
    btnZoomReset: {}, btnPreviousImage: {}, btnNextImage: {} };
  const liveMsg = { id: 'wa-img-1', type: 'image', mediaDataUrl: 'data:image/png;base64,LIVE' };
  const staleMsg = { id: 'wa-img-1', type: 'image', mediaDataUrl: 'data:image/png;base64,LIVE' };
  const ctx = vm.createContext({
    window: { innerWidth: 1280, innerHeight: 800 },
    $: (id) => nodes[id],
    fmtTime: () => '12:00',
    currentMessages: [liveMsg],
    currentChatName: '测试群',
    currentChat: { isGroup: true },
    senderLabel: () => '成员',
  });
  vm.runInContext(script, ctx);
  ctx.showImage(staleMsg);
  assert.equal(dialog.open, true);
  assert.equal(image.src, liveMsg.mediaDataUrl);
  assert.equal(classes.has('is-overflowing'), false);
  const w = parseInt(image.style.width, 10);
  const h = parseInt(image.style.height, 10);
  assert.ok(w <= parseInt(dialog.style.width, 10) - 32);
  assert.ok(h <= parseInt(stage.style.height, 10) - 32);

  // Small image scales up the dialog only to standard minimum bounds without scrollbars.
  image.naturalWidth = 220; image.naturalHeight = 160;
  ctx.sizeImage();
  assert.equal(image.style.width, '220px');
  assert.equal(image.style.height, '160px');
  assert.equal(dialog.style.width, '440px');
  assert.equal(classes.has('is-overflowing'), false);

  // Explicit zoom marks overflowing and clamps panning without scrollbars.
  vm.runInContext('zoom = 3; sizeImage();', ctx);
  assert.equal(classes.has('is-overflowing'), true);
  vm.runInContext('viewerPan = { x: 9999, y: -9999 }; applyViewerPanTransform();', ctx);
  assert.notEqual(image.style.transform, '');
  assert.ok(Math.abs(vm.runInContext('viewerPan.x', ctx)) < 9999);
  assert.ok(Math.abs(vm.runInContext('viewerPan.y', ctx)) < 9999);

  // User window resize scales image proportionally to fill the resized frame without overflow.
  vm.runInContext('zoom = 1; viewerBox = { width: 880, height: 640 }; sizeImage();', ctx);
  assert.equal(dialog.style.width, '880px');
  assert.equal(stage.style.height, '598px');
  assert.ok(parseInt(image.style.width, 10) > 220, 'enlarging the preview window enlarges the image proportionally');
  assert.equal(parseInt(image.style.width, 10), Math.round(parseInt(image.style.height, 10) * (220 / 160)));
  assert.equal(classes.has('is-overflowing'), false);
});
