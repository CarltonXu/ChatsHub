'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createWechatStickerService, allowedUrl } = require('../src/wechat/wechat-sticker');

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-sticker-'));
  try {
    const md5 = '0123456789abcdef0123456789abcdef';
    const cache = path.join(root,'stickers');
    await fs.mkdir(cache,{recursive:true});
    const png = Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);
    await fs.writeFile(path.join(cache,`${md5}.png`),png);
    const stickers = createWechatStickerService(path.join(root,'stickers'));
    assert.equal((await stickers.resolve(null,{md5,resolveUrl:()=>{throw new Error('must use cache first');}})).slice(0,22),'data:image/png;base64,');
    assert.equal(allowedUrl('https://emoji.qpic.cn/test.gif').hostname,'emoji.qpic.cn');
    assert.equal(allowedUrl('http://emoji.qpic.cn/test.gif').protocol, 'https:');
    assert.equal(allowedUrl('https://qpic.cn.attacker.test/file'),null);
    console.log('WeChat sticker cache passed.');
  } finally { await fs.rm(root,{recursive:true,force:true}); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
