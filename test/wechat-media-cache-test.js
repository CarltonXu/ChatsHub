'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createWechatPreviewCache}=require('../renderer/wechat-media-cache');
test('bounds bytes and keeps most recently used WeChat previews until account cache is cleared',()=>{
  const cache=createWechatPreviewCache(9,3);
  cache.set('a',{url:'aaaa'});cache.set('b',{url:'bbb'});
  assert.equal(cache.get('a').url,'aaaa');
  cache.set('c',{url:'cccc'});assert.equal(cache.get('b'),undefined);assert.equal(cache.get('a').url,'aaaa');
  cache.set('oversize',{url:'oversize-entry'});assert.equal(cache.get('oversize'),undefined);
  cache.clear();assert.equal(cache.get('a'),undefined);
});
