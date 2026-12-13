'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash, createCipheriv } = require('node:crypto');
const { auditWechatImages, findImageScanTemplate, cacheLocations, inferXorFromSamples, recoverXorForAes } = require('../src/wechat/wechat-image-audit');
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
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(auditWechatImages(own, { ...options, action: 'detect', signal: controller.signal }), { name: 'AbortError' });
    await assert.rejects(findImageScanTemplate(own, controller.signal), { name: 'AbortError' });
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

    const tpl = await findImageScanTemplate(own);
    assert.equal(tpl.ciphertextHex, sample.subarray(15, 31).toString('hex'));
    assert.equal(tpl.sampleCount, 1);

    const jpg = Buffer.concat([Buffer.from('ffd8ffe000104a46494600010101000100010000', 'hex'), Buffer.alloc(16, 0x11), Buffer.from('ffd9', 'hex')]);
    const jpgDat = fixtureDat(jpg, keys.aes, 0x4b);
    const jpgDir = path.join(own, 'msg', 'attach', 'a'.repeat(32), '2025-01', 'Img');
    await fs.mkdir(jpgDir, { recursive: true });
    await fs.writeFile(path.join(jpgDir, 'photo_t.dat'), jpgDat);
    const jpgTpl = await findImageScanTemplate(own);
    assert.equal(jpgTpl.xorHint, 0x4b);

    const macLocs = [...cacheLocations('/Users/demo/Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files/wxid_a_1234', '/Users/demo', { platform: 'darwin' }).keys()];
    assert.ok(macLocs.some((p) => p.endsWith(path.join('Documents', 'app_data', 'net', 'kvcomm'))));
    const verLocs = [...cacheLocations('/Users/demo/Library/Application Support/com.tencent.xinWeChat/4.1.13/xwechat_files/wxid_a_1234', '/Users/demo', { platform: 'darwin' }).keys()];
    assert.ok(verLocs.some((p) => p.includes(path.join('4.1.13', 'net', 'kvcomm'))));
    const winLocs = [...cacheLocations('D:\\WeChat\\xwechat_files\\wxid_a_1234', 'C:\\Users\\Demo', {
      platform: 'win32',
      env: { APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local' },
    }).keys()];
    assert.ok(winLocs.some((p) => p.includes('Roaming') && p.endsWith(path.join('Tencent', 'xwechat', 'net', 'kvcomm'))));
    assert.ok(winLocs.some((p) => p.includes('Local') && p.endsWith(path.join('Tencent', 'WeChat', 'xwechat', 'net', 'kvcomm'))));

    // Old V3 .dat files must not exhaust sampling before newer V4 months.
    const oldDir = path.join(own, 'cache', '2021-01', 'Message', 'legacy', 'Bubble');
    const newDir = path.join(own, 'cache', '2026-12', 'Message', 'recent', 'Bubble');
    await Promise.all([fs.mkdir(oldDir, { recursive: true }), fs.mkdir(newDir, { recursive: true })]);
    await fs.rm(path.join(own, 'cache', '2024-01'), { recursive: true, force: true });
    await fs.rm(path.join(own, 'msg'), { recursive: true, force: true });
    for (let i = 0; i < 70; i++) {
      await fs.writeFile(path.join(oldDir, `old_${i}_t.dat`), Buffer.from('legacy-v3-non-v4-sample-bytes-1234567890'));
    }
    await fs.writeFile(path.join(newDir, 'fresh_t.dat'), sample);
    const v4Found = await auditWechatImages(own, { ...options, action: 'detect' });
    assert.deepEqual(v4Found.keys, { aes: aesText, xor: String(keys.xor) });

    // PNG IEND tail XOR inference & recoverXorForAes when xorSize=2 (neither JPEG nor 4-byte PNG tail matches).
    assert.equal(inferXorFromSamples([sample]), keys.xor);
    const twoTailHdr = Buffer.alloc(15); Buffer.from('070856320807', 'hex').copy(twoTailHdr);
    twoTailHdr.writeUInt32LE(24, 6); twoTailHdr.writeUInt32LE(2, 10);
    const c1 = createCipheriv('aes-128-ecb', keys.aes, null);
    const twoXorSample = Buffer.concat([twoTailHdr, c1.update(png.subarray(0, 24)), c1.final(), png.subarray(24, -2), Buffer.from(png.subarray(-2).map((b) => b ^ 0x2b))]);
    assert.equal(inferXorFromSamples([twoXorSample]), null);
    assert.equal(recoverXorForAes([twoXorSample], aesText), 0x2b);
  } finally { await fs.rm(temp,{recursive:true,force:true}); }
  console.log('WeChat image audit: bounded lookup, cross-account exclusion, full sample verification, unsupported and missing branches.');
}
main().catch((error)=>{console.error(error);process.exitCode=1;});
