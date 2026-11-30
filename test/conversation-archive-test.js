'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { locateWechatDocument } = require('../src/wechat/wechat-document');
const { execFileSync } = require('node:child_process');
const { planExport, saveConversationExport, imageFromData, webMediaAsset } = require('../src/archive/conversation-archive');
const viewer = require('../src/archive/chunked-archive-viewer');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ4sAAAAASUVORK5CYII=';
async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-zip-'));
  try {
    const dest = path.join(dir,'result.zip');
    const input = { title:'项目 <消息>', name:'../私有/..'+String.fromCharCode(0), format:'json', zip:true, includeMedia:true, from:100, until:200, types:['text','image','video'], messages:[
      { id:'later',timestamp:200,type:'chat',body:'should not appear' },
      { id:'img',timestamp:110,type:'image',senderName:'陈雨',mediaUrl:'file:///never/put/this/in/zip' },
      { id:'reply',timestamp:100,type:'quote',senderName:'林青',body:'=公式\n<img src="https://invalid.test/a">',quote:{sender:'陈雨',text:'原文'},mentions:[{id:'private-id',name:'陈雨'}] },
      { id:'video',timestamp:105,type:'video' },
      { id:'other',timestamp:101,type:'sticker' },
    ] };
    const plan = planExport(input,'微信本机');
    assert.throws(()=>planExport({...input,format:'both'},'微信本机'),{code:'invalid_export'});
    assert.equal(plan.rows.length,3); assert.ok(!/[\/\\\0]/.test(plan.name));
    const phases = [];
    const resolveAsset = async (row)=>{
      if (row.category === 'image') return imageFromData(`data:image/png;base64,${png}`);
      throw new Error('video_missing');
    };
    const out = await saveConversationExport(plan,dest,{resolveAsset,progress:(e)=>phases.push(e.stage)});
    assert.deepEqual({ok:out.ok,count:out.count,included:out.included,missing:out.missing},{ok:true,count:3,included:1,missing:1});
    assert.deepEqual(phases,['media','media','document','document','compress']);
    const content = (n) => execFileSync('/usr/bin/unzip',['-p',dest,n],{encoding:'utf8'});
    const entries = execFileSync('/usr/bin/unzip',['-Z1',dest],{encoding:'utf8'}).trim().split('\n');
    assert.ok(!entries.some((name)=>name.startsWith('/') || name.includes('..') || name.includes('__MACOSX')));
    assert.ok(entries.includes('manifest.json') && !entries.includes('conversation.md') && entries.includes('conversation.json') && entries.includes('media/m00003.png'));
    const records = JSON.parse(content('conversation.json'));
    assert.deepEqual(records.messages.map((r)=>r.sourceMessageId),['reply','video','img']);
    assert.equal(records.messages[0].quote.text,'原文');
    assert.equal(records.messages[1].asset.reason,'video_missing');
    assert.equal(records.messages[2].asset.path,'media/m00003.png');
    assert.equal(records.messages[2].avatarUrl, undefined);
    assert.equal(JSON.parse(content('manifest.json')).media.included,1);
    assert.deepEqual(JSON.parse(content('manifest.json')).documents,['conversation.json']);
    assert.deepEqual(records.coverage,{complete:false,reason:'',first:100,last:110});
    const stickerZip = path.join(dir, 'sticker.zip');
    const stickerResult = await saveConversationExport(planExport({...input,format:'html',types:['other'],coverage:{complete:false,reason:'仅包含当前来源可读取的记录。'}},'微信本机'),stickerZip,{
      resolveAsset: async (row) => { assert.equal(row.type,'sticker'); return imageFromData(`data:image/png;base64,${png}`); }
    });
    assert.equal(stickerResult.included,1);
    assert.deepEqual(stickerResult.requested,{from:100,until:200,types:['other']});
    assert.deepEqual(stickerResult.coverage,{complete:false,reason:'仅包含当前来源可读取的记录。',first:101,last:101});
    const stickerData = execFileSync('/usr/bin/unzip',['-p',stickerZip,'data/chunk-1.js'],{encoding:'utf8'});
    assert.match(stickerData,/"path":"media\/m00001\.png"/);
    assert.match(stickerData,/"type":"sticker"/);
    const mdZip = path.join(dir,'markdown.zip');
    await saveConversationExport(planExport({...input,format:'md'},'微信本机'),mdZip,{resolveAsset});
    const mdEntries = execFileSync('/usr/bin/unzip',['-Z1',mdZip],{encoding:'utf8'}).trim().split('\n');
    assert.deepEqual(mdEntries.filter((entry)=>entry.startsWith('conversation.')),['conversation.md']);
    const mdText = execFileSync('/usr/bin/unzip',['-p',mdZip,'conversation.md'],{encoding:'utf8'});
    assert.match(mdText,/!\[图片 m00003\]\(media\/m00003\.png\)/);
    assert.doesNotMatch(mdText,/<img src/);
    assert.doesNotMatch(content('conversation.json'),/never\/put|private-id/);
    const csv = path.join(dir,'legacy.csv');
    await saveConversationExport(planExport({...input,format:'csv',zip:false},'微信本机'),csv);
    assert.match(await fs.readFile(csv,'utf8'),/"'=公式/);
    for (const format of ['md','json','csv','html']) {
      const plain = planExport({...input,format,zip:undefined},'微信本机');
      assert.equal(plain.zip,format === 'html');
      assert.equal(plain.includeMedia,format === 'html');
    }
    const ui=await fs.readFile(path.join(__dirname,'../renderer/index.html'),'utf8');
    const options=[...ui.matchAll(/name="archiveFormat" value="([^"]+)"( checked)?/g)];
    assert.deepEqual(options.map((entry)=>entry[1]),['md','json','csv','html']);
    assert.deepEqual(options.filter((entry)=>entry[2]).map((entry)=>entry[1]),['md']);
    const fixtures = path.join(await fs.realpath(dir),'accounts');
    const timestamp = Math.floor(new Date(2026,10,1,12).valueOf() / 1000);
    const month = path.join(fixtures,'msg','file','2026-11');
    await fs.mkdir(month,{recursive:true});
    const pdf = Buffer.from('%PDF-1.7\nfixture\n%%EOF');
    await fs.writeFile(path.join(month,'说明 (2026).pdf'),pdf);
    const doc = { title:'说明 (2026).pdf', size:pdf.length, digest:createHash('md5').update(pdf).digest('hex'), timestamp };
    const matched = await locateWechatDocument(fixtures,doc);
    await fs.writeFile(path.join(month,'说明 (2026)(1).pdf'),pdf);
    assert.deepEqual(await fs.readFile((await locateWechatDocument(fixtures,doc)).file),pdf);
    await assert.rejects(locateWechatDocument(fixtures,{...doc,digest:''}),/document_ambiguous/);
    await fs.unlink(path.join(month,'说明 (2026)(1).pdf'));
    await fs.symlink(path.join(month,'说明 (2026).pdf'),path.join(month,'linked.pdf'));
    await assert.rejects(locateWechatDocument(fixtures,{...doc,title:'linked.pdf'}),/document_missing/);
    assert.throws(()=>webMediaAsset('image',{mimetype:'image/svg+xml',data:'AAAA'}),/media_format/);
    assert.throws(()=>webMediaAsset('image',{mimetype:'application/pdf',data:pdf.toString('base64')}),/media_format/);
    const common = { title:'档案</title><script>alert(1)</script>', includeMedia:true, zip:true, messages:[
      {id:'photo',timestamp,type:'image',senderName:'小林',avatarUrl:`data:image/png;base64,${png}`},
      {id:'pdf',timestamp:timestamp+1,type:'document',body:'=SUM(1)',senderName:'@老王'},
      {id:'missing',timestamp:timestamp+1,type:'document',body:'丢失'},
      {id:'audio',timestamp:timestamp+2,type:'ptt'},
      {id:'bad',timestamp:timestamp+3,type:'document'},
      {id:'video',timestamp:timestamp+4,type:'video',fromMe:true},
    ] };
    const buildOne = async (format) => {
      const zip = path.join(dir,`${format}.zip`);
      const result = await saveConversationExport(planExport({...common,format},'WhatsApp Web'),zip,{resolveAsset:async(row)=>{
        switch(row.sourceMessageId) {
          case 'photo': return imageFromData(`data:image/png;base64,${png}`);
          case 'pdf': return matched;
          case 'audio': return webMediaAsset('audio',{mimetype:'audio/ogg; codecs=opus',data:Buffer.from('OggSfixture').toString('base64')});
          case 'bad': return {...matched,expectedMd5:'0'.repeat(32)};
          case 'video': return webMediaAsset('video',{mimetype:'video/mp4',data:Buffer.from('1111ftypisom').toString('base64')});
          default: throw new Error('document_missing');
        }
      }});
      assert.deepEqual({ok:result.ok,count:result.count,included:result.included,missing:result.missing},{ok:true,count:6,included:4,missing:2});
      const getEntry = (entry) => execFileSync('/usr/bin/unzip',['-p',zip,entry],{encoding:'utf8'});
      const media = ['media/m00001.png','files/m00002.pdf','voices/m00004.ogg','media/m00006.mp4'];
      const entries = execFileSync('/usr/bin/unzip',['-Z1',zip],{encoding:'utf8'}).trim().split('\n');
      if (format === 'html') {
        assert.ok(entries.some((entry)=>/^avatars\/a[a-f0-9]{12}\.png$/.test(entry)));
        assert.ok(entries.includes('data/chunk-1.js') && entries.includes('data/archive-index.js'));
      }
      assert.deepEqual(entries.filter((entry)=>/^(?:media|files|voices)\//.test(entry) && !entry.endsWith('/')).sort(),media.sort());
      const manifest = JSON.parse(getEntry('manifest.json'));
      assert.deepEqual(manifest.documents,[`conversation.${format}`]);
      assert.deepEqual(manifest.media.items.filter((item)=>item.path).map((item)=>item.path).sort(),media);
    assert.equal(getEntry('files/m00002.pdf'),pdf.toString());
      const text = getEntry(`conversation.${format}`);
      assert.doesNotMatch(text,/accounts\/msg/);
      return text;
    };
    const sheet = await buildOne('csv');
    assert.ok(sheet.startsWith('\uFEFF时间,'));
    assert.match(sheet,/附件路径,附件状态,附件说明/);
    assert.match(sheet,/"'@老王","document","'=SUM\(1\)".*"files\/m00002.pdf","included"/);
    assert.match(sheet,/"丢失","m00003","","","","","unavailable","本机未找到匹配文件"/);
    const html = await buildOne('html');
    assert.equal(html,viewer.html,'bounded exports use the same template as streamed WeChat exports');
    assert.match(html,/archive-image-preview/);
    assert.match(viewer.css,/\.search\{display:flex;flex-wrap:nowrap/);
    const htmlZip=path.join(dir,'html.zip');
    const index = execFileSync('/usr/bin/unzip',['-p',htmlZip,'data/archive-index.js'],{encoding:'utf8'});
    assert.ok(index.includes(common.title.replaceAll('<','\\u003c').replaceAll('>','\\u003e')));
    assert.doesNotMatch(index,/<script>/);
    const htmlData = execFileSync('/usr/bin/unzip',['-p',htmlZip,'data/chunk-*.js'],{encoding:'utf8'});
    assert.match(htmlData,/avatars\/a[a-f0-9]{12}\.png/);
    assert.match(htmlData,/files\/m00002\.pdf/);
    assert.match(htmlData,/voices\/m00004\.ogg/);
    assert.match(htmlData,/media\/m00006\.mp4/);
    const offline = path.join(dir,'offline.zip');
    await saveConversationExport(planExport({...common,format:'html',zip:false,includeMedia:false},'fixture'),offline);
    assert.ok(execFileSync('/usr/bin/unzip',['-Z1',offline],{encoding:'utf8'}).includes('conversation.html'));
    if (process.env.TEST_ARCHIVE_HTML) {
      await fs.mkdir(process.env.TEST_ARCHIVE_HTML,{recursive:true});
      execFileSync('/usr/bin/unzip',['-oq',path.join(dir,'html.zip'),'-d',process.env.TEST_ARCHIVE_HTML]);
    }
    const cancelled = new AbortController(); const stopped = path.join(dir,'stopped.zip');
    await assert.rejects(saveConversationExport(plan,stopped,{signal:cancelled.signal,resolveAsset:async()=>{cancelled.abort();throw new Error('stop');}}),{code:'export_canceled'});
    await assert.rejects(fs.stat(stopped),{code:'ENOENT'});
    await assert.rejects(saveConversationExport(plan,stopped,{isCurrent:()=>false}),{code:'source_changed'});
    assert.deepEqual((await fs.readdir(dir)).sort(),['accounts','csv.zip','html.zip','legacy.csv','markdown.zip','offline.zip','result.zip','sticker.zip']);
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
  console.log('Archive export: ZIP/relative assets, JSON references, Markdown escaping, CSV, cancel and source scoping.');
}
main().catch((e)=>{ console.error(e); process.exitCode=1; });
