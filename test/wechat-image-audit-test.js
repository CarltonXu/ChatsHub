'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash, createCipheriv } = require('node:crypto');
const { auditWechatImages } = require('../src/wechat/wechat-image-audit');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ4sAAAAASUVORK5CYII=', 'base64');

function fixtureDat(data, aes, xor) {
  const prefix = data.subarray(0, 24), tail = data.subarray(-12);
  const hdr = Buffer.alloc(15); Buffer.from('070856320807', 'hex').copy(hdr);
  hdr.writeUInt32LE(prefix.length,6); hdr.writeUInt32LE(tail.length,10);
  const c = createCipheriv('aes-128-ecb',aes,null);
  return Buffer.concat([hdr,c.update(prefix),c.final(),data.subarray(prefix.length,-tail.length),Buffer.from(tail.map((v)=>v^xor))]);
}

async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-audit-'));
  try {
    const root = await fs.realpath(temp), account = 'wxid_fixture';
    const base = path.join(root,'Documents'), own = path.join(base,'xwechat_files',`${account}_abcd`);
    const other = path.join(base,'xwechat_files','wxid_else_abcd');
    const dir = path.join(own,'cache','2024-01','Message','sample','Bubble');
    const outside = path.join(other,'msg','attach');
    await Promise.all([fs.mkdir(dir,{recursive:true}), fs.mkdir(outside,{recursive:true})]);
    const stat = path.join(base,'app_data','net','kvcomm'); await fs.mkdir(stat,{recursive:true});
    const options = { account, home:root };
    const code = 1088, aesText = createHash('md5').update(`${code}${account}`).digest('hex').slice(0,16);
    const keys = { aes:Buffer.from(aesText),xor:code&255 };
    const sample = fixtureDat(png,keys.aes,keys.xor);
    await fs.writeFile(path.join(outside,'outside_t.dat'),sample);
    await fs.symlink(path.join(outside,'outside_t.dat'),path.join(dir,'ignored_t.dat'));
    const empty = await auditWechatImages(own,{...options,action:'detect'});
    assert.equal(empty.problem,'media_no_hints');
    await fs.writeFile(path.join(stat,`key_${code}_fixture.statistic`),'contents not needed');
    assert.equal((await auditWechatImages(own,{...options,action:'detect'})).problem,'media_no_sample');
    const file = path.join(dir,'fixture_t.dat'); await fs.writeFile(file,sample);
    const inspected = await auditWechatImages(own,{...options,action:'inspect'});
    assert.deepEqual(inspected,{resources:{attachments:false,cache:true,hintCount:1,sampleCount:1}});
    const hit = await auditWechatImages(own,{...options,action:'detect'});
    assert.deepEqual(hit.keys,{aes:aesText,xor:String(keys.xor)});
    assert.equal(hit.url,undefined,'detection does not expose a preview by default');
    const tried = await auditWechatImages(own,{...options,action:'test',keys});
    assert.equal(tried.url,`data:image/png;base64,${png.toString('base64')}`);
    const bad = await auditWechatImages(own,{...options,action:'test',keys:{...keys,xor:0xff}});
    assert.equal(bad.problem,'media_unverified','correct AES alone cannot pass a wrongly decoded trailing segment');
    const rejected = await auditWechatImages(own,{...options,action:'detect',isPreviewable:()=>false});
    assert.equal(rejected.problem,'media_unverified');
    assert.equal(rejected.keys,undefined);
    assert.deepEqual(await fs.readFile(file),sample);
  } finally { await fs.rm(temp,{recursive:true,force:true}); }
  console.log('WeChat image audit: bounded lookup, cross-account exclusion, full sample verification, unsupported and missing branches.');
}
main().catch((error)=>{console.error(error);process.exitCode=1;});
