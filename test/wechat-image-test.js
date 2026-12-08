'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createCipheriv, createHash } = require('node:crypto');
const { decodeImage, decodeStoredImage, imageLocator, loadWechatImage, parseImageKeys } = require('../src/wechat/wechat-image');
const { countConversations } = require('../renderer/conversation-list');

async function main() {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ4sAAAAASUVORK5CYII=','base64');
  const want = `data:image/png;base64,${png.toString('base64')}`;
  const keys = parseImageKeys('1234567890123456', '0x40');
  const cipher = createCipheriv('aes-128-ecb', keys.aes, null);
  const header = Buffer.alloc(15);
  Buffer.from('070856320807','hex').copy(header);
  header.writeUInt32LE(18,6); header.writeUInt32LE(6,10);
  const encrypted = Buffer.concat([header,cipher.update(png.subarray(0,18)),cipher.final(),png.subarray(18,-6),Buffer.from(png.subarray(-6).map((x)=>x^keys.xor))]);
  assert.equal(decodeImage(png), want);
  assert.equal(decodeImage(encrypted,keys),want);
  const wxgf=Buffer.concat([Buffer.from('wxgf'),Buffer.alloc(20),png]);
  const wxCipher=createCipheriv('aes-128-ecb',keys.aes,null);
  const encryptedWxgf=Buffer.concat([header,wxCipher.update(wxgf.subarray(0,18)),wxCipher.final(),wxgf.subarray(18,-6),Buffer.from(wxgf.subarray(-6).map(x=>x^keys.xor))]);
  assert.equal(await decodeStoredImage(wxgf),want);
  assert.equal(await decodeStoredImage(encryptedWxgf,keys),want);
  await assert.rejects(decodeStoredImage(encryptedWxgf),{code:'image_key_required'});
  assert.throws(() => decodeImage(encrypted), { code:'image_key_required' });
  assert.throws(() => decodeImage(encrypted,parseImageKeys('1111111111111111','64')), { code:'image_key_invalid' });
  assert.throws(() => decodeImage(encrypted.subarray(0,25),keys), { code:'image_format' });
  assert.throws(() => parseImageKeys('1234567890123456','256'), { code:'image_key_format' });
  assert.deepEqual(countConversations([{id:'test@chatroom'},{id:'gh_placeholder'},{id:'user'}], 'wechat'),{group:1,contact:1,channel:1,other:0});
  assert.deepEqual(countConversations([{id:'x@g.us'},{id:'y@newsletter'},{id:'z@broadcast'},{id:'a@c.us'}], 'whatsapp'),{group:1,contact:1,channel:1,other:1});
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-images-'));
  try {
    const parent = await fs.realpath(tmp), root = path.join(parent,'account');
    const digest = 'a'.repeat(32), timestamp = 1734000000, chatId = 'demo@chatroom';
    const date = new Date(timestamp*1000);
    const month = `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}`;
    const dir = path.join(root,'msg','attach',createHash('md5').update(chatId).digest('hex'),month,'Img');
    await fs.mkdir(dir,{recursive:true});
    const loc = imageLocator({ message_content:`<img md5="${digest}"/>` }, timestamp, chatId);
    assert.equal(loc.digest,digest);
    const image = path.join(dir, digest + '.dat');
    await fs.writeFile(image,encrypted);
    assert.equal(await loadWechatImage(root,loc,()=>null,keys),want);
    await fs.unlink(image);
    const opaque=Buffer.concat([Buffer.from('wxgf'),Buffer.alloc(24,5)]);
    const raw=path.join(dir,digest+'_h.dat');
    await fs.writeFile(raw,opaque);
    const archive=await loadWechatImage(root,loc,()=>null,keys,{original:true,preserveWxgf:true});
    assert.deepEqual(archive,{bytes:opaque,ext:'wxgf',downloadOnly:true});
    await assert.rejects(loadWechatImage(root,loc,()=>null,keys,{original:true}),{code:'image_format'});
    await fs.writeFile(image,png);
    assert.equal(await loadWechatImage(root,loc,()=>null,keys,{original:true,preserveWxgf:true}),want);
    await fs.unlink(raw);await fs.unlink(image);
    const bubble = path.join(root,'cache','2024-10','Message',createHash('md5').update(chatId).digest('hex'),'Bubble');
    await fs.mkdir(bubble, { recursive: true });
    const localId = 'b'.repeat(32);
    const local = imageLocator({ packed_info_data: Buffer.from(`data/${localId}_t_M.dat`).toString('hex') }, timestamp,chatId);
    assert.deepEqual(local.identities,[localId]);
    await fs.writeFile(path.join(bubble,`${localId}_b.dat`),Buffer.concat([Buffer.from('wxgf'),Buffer.alloc(20),png]));
    assert.equal(await loadWechatImage(root,local,()=>null), want);
    const outside = path.join(parent,'outside.png'); await fs.writeFile(outside,png);
    await fs.symlink(outside,image);
    await assert.rejects(loadWechatImage(root,loc,()=>({full_path:outside}),keys),{code:'image_missing'});
    const inside = path.join(dir,'native-candidate.png'); await fs.writeFile(inside,png);
    assert.equal(await loadWechatImage(root,loc,()=>({full_path:inside}),keys),want);
    assert.equal(await loadWechatImage(root,{...loc,inline:png.toString('base64')},()=>null),want);

    // Distinguish preview bytes from local attachments, even when both are available.
    const high = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');
    const highUrl = `data:image/gif;base64,${high.toString('base64')}`;
    const inline = {...loc,inline:png.toString('base64')};
    const hd = path.join(dir,`${digest}_hd.dat`), thumb = path.join(dir,`${digest}_t_M.dat`);
    await fs.unlink(image); // Existing out-of-account symlink must not affect the fixture.
    await fs.writeFile(thumb,png);
    await fs.writeFile(image,encrypted);
    await fs.writeFile(hd,high);
    const original = {original:true,details:true};
    const preview = {preferPreview:true,details:true};
    assert.deepEqual(await loadWechatImage(root,inline,()=>null,keys,preview),{url:want,encrypted:false,via:'inline',quality:'preview'});
    assert.equal((await loadWechatImage(root,loc,()=>null,keys,preview)).quality,'preview');
    assert.deepEqual(await loadWechatImage(root,inline,()=>null,keys,original),{url:highUrl,encrypted:false,via:'attachment',quality:'high'});

    const linkedThumb = path.join(bubble,`${digest}_t.dat`);
    await fs.writeFile(linkedThumb,png);
    const linkedDir = path.join(root,'msg','linked');
    await fs.mkdir(linkedDir,{recursive:true});
    const linked = path.join(linkedDir,`${digest}_t.dat`), linkedHigh = path.join(linkedDir,`${digest}.hd.dat`);
    await fs.writeFile(linked,png);
    await fs.writeFile(linkedHigh,high);
    await fs.writeFile(hd,Buffer.from('invalid image'));
    assert.deepEqual(await loadWechatImage(root,inline,()=>({full_path:linked}),keys,original),{url:highUrl,encrypted:false,via:'hardlink',quality:'high'});
    await fs.unlink(hd);
    assert.equal((await loadWechatImage(root,inline,()=>({full_path:linkedThumb}),keys,original)).quality,'standard');
    await assert.rejects(loadWechatImage(root,inline,()=>null,undefined,original),{code:'image_key_required'});
    await fs.unlink(image);
    await assert.rejects(loadWechatImage(root,inline,()=>({full_path:linkedThumb}),keys,original),{code:'image_missing'});
    await fs.symlink(outside,hd);
    await assert.rejects(loadWechatImage(root,inline,()=>({full_path:outside}),keys,original),{code:'image_missing'});

    // Windows backslash relative paths, uppercase extensions on disk, and group cache subfolders.
    const upperCaseFile = path.join(dir, `${digest.toUpperCase()}_H.DAT`);
    await fs.writeFile(upperCaseFile, high);
    await fs.unlink(thumb);
    assert.equal(await loadWechatImage(root, loc, () => null, keys), highUrl);
    await fs.unlink(upperCaseFile);

    const cacheImgDir = path.join(root, 'cache', '2024-11', 'Message', createHash('md5').update(chatId).digest('hex'), 'Img');
    await fs.mkdir(cacheImgDir, { recursive: true });
    const groupImgId = 'c'.repeat(32);
    await fs.writeFile(path.join(cacheImgDir, `${groupImgId}.dat`), png);
    assert.equal(await loadWechatImage(root, { digest: groupImgId, identities: [groupImgId], timestamp, chatId }, () => null, keys), want);

    const relLinked = path.relative(root, path.join(dir, `${digest}_win.dat`));
    await fs.writeFile(path.join(root, relLinked), png);
    assert.equal(await loadWechatImage(root, loc, () => ({ full_path: relLinked }), keys), want);

    const { readSafe } = require('../src/wechat/wechat-image');
    const origRelative = path.relative;
    try {
      path.relative = (from, to) => origRelative(from, to).replaceAll('/', '\\');
      assert.deepEqual(await readSafe(root, path.join(root, relLinked)), png);
      await assert.rejects(readSafe(root, outside), { code: 'image_path' });
    } finally {
      path.relative = origRelative;
    }
  } finally { await fs.rm(tmp,{recursive:true,force:true}); }
  console.log('WeChat image passed: inline, scoped attachments, WCDB candidate, V4 AES/XOR, invalid keys and confinement.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
