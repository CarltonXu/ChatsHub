'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const preview=require('../src/archive/offline-image-preview');
const viewer=require('../src/archive/chunked-archive-viewer');
const {entry}=require('../src/backup/viewer');

test('both offline readers package one dialog and open a thumbnail without navigation',()=>{
  for(const html of [viewer.html,entry({title:'示例',chats:[]})]){
    assert.equal((html.match(/id="archive-image-preview"/g)||[]).length,1);
    assert.match(html,/aria-label="关闭预览" autofocus/);
  }
  const events=()=>({listeners:{},addEventListener(key,fn){this.listeners[key]=fn;}});
  const root=events(), dialog={...events(),open:false,showModal(){this.open=true;},close(){this.open=false;this.listeners.close();}};
  const photo={src:'',removeAttribute(name){delete this[name];}}, close=events();
  const nodes={'archive-image-preview':dialog,'archive-preview-photo':photo,'archive-preview-close':close};
  const document={getElementById:id=>nodes[id]};
  vm.runInNewContext(`(${preview.bindOfflineImagePreview.toString()})(root)`,{document,root});
  let focused=false;
  const button={isConnected:true,focus(){focused=true;},querySelector:()=>({getAttribute:()=> 'media/a1.png',alt:'原图'})};
  root.listeners.click({target:{closest:()=>button}});
  assert.equal(dialog.open,true);assert.equal(photo.src,'media/a1.png');assert.equal(photo.alt,'原图');
  close.listeners.click();assert.equal(dialog.open,false);assert.equal(photo.src,undefined);assert.equal(focused,true);
});
