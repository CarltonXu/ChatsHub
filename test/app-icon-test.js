'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {test}=require('node:test');

test('macOS icon has native non-Retina small representations and Retina PNGs',()=>{
  const file=fs.readFileSync(path.join(__dirname,'../build/ChatsHub.icns'));
  assert.equal(file.subarray(0,4).toString(),'icns');
  assert.equal(file.readUInt32BE(4),file.length);
  const slots=new Map();
  for(let at=8;at<file.length;){
    const size=file.readUInt32BE(at+4);
    assert.ok(size>=8&&at+size<=file.length);
    slots.set(file.subarray(at,at+4).toString(),file.subarray(at+8,at+size));
    at+=size;
  }
  for(const [type,legacy,mask] of [['ic04','is32','s8mk'],['ic05','il32','l8mk']]){
    assert.ok(slots.get(type)?.subarray(0,4).toString()==='ARGB'||
      (slots.get(legacy)?.length&&slots.get(mask)?.length),`${type} should use a native 1× representation`);
  }
  for(const [type,size] of [['ic11',32],['ic12',64],['ic10',1024]]){
    const png=slots.get(type);
    assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16),size);
    assert.equal(png.readUInt32BE(20),size);
  }
});
