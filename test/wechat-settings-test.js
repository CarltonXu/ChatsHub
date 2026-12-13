'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const { createHash,createCipheriv }=require('node:crypto');
const { registerWechat }=require('../src/wechat/wechat-ipc');
const { createWechatSource }=require('../src/wechat/wechat-source');
const { createSourceRegistry }=require('../src/api/source-registry');
const { openWechatCredentials }=require('../src/wechat/wechat-credentials');
const { openWechatMediaCredentials }=require('../src/wechat/wechat-media-credentials');
const { imageLocator }=require('../src/wechat/wechat-image');

async function main() {
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-settings-'));
  try {
    const root=await fs.realpath(temp), dir=path.join(root,'fixture'), session=path.join(dir,'db_storage','session','session.db');
    await fs.mkdir(path.dirname(session),{recursive:true}); await fs.writeFile(session,'fixture');
    await fs.writeFile(path.join(root,'wechat-reader'),'',{mode:0o700});
    await fs.writeFile(path.join(root,'wechat-reader.exe'),'');
    const dbKey='a1'.repeat(32), candidate={aes:'1234567890123456',xor:'64'};
    const ts=1760000000, date=new Date(ts*1000), month=`${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}`;
    const team='team@chatroom', plain='plain', missing='missing', blank='blank';
    const filename='12ab34cd', ordinary='c'.repeat(32), absent='d'.repeat(32);
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ4sAAAAASUVORK5CYII=','base64');
    const dataUrl=`data:image/png;base64,${png.toString('base64')}`;
    const cipher=createCipheriv('aes-128-ecb',Buffer.from(candidate.aes),null), header=Buffer.alloc(15);
    Buffer.from('070856320807','hex').copy(header);
    header.writeUInt32LE(18,6); header.writeUInt32LE(6,10);
    const crypt=Buffer.concat([header,cipher.update(png.subarray(0,18)),cipher.final(),png.subarray(18,-6),Buffer.from(png.subarray(-6).map((v)=>v^64))]);
    const saveImage=async(chat,name,bytes)=>{
      const folder=path.join(dir,'msg','attach',createHash('md5').update(chat).digest('hex'),month,'Img');
      await fs.mkdir(folder,{recursive:true}); await fs.writeFile(path.join(folder,name+'.dat'),bytes);
    };
    await saveImage(team,filename,crypt); await saveImage(plain,ordinary,png);
    const row=(fields)=>({local_type:3,create_time:ts,local_id:1,...fields});
    const reader=async(_r,_db,key,action,id)=>{
      assert.equal(key,dbKey);
      if (action==='sessions') return [team,plain,missing,blank].map((username)=>({username}));
      if (action==='messages') return {
        [team]:[row({packed_info_data:`${filename}_h_M.dat`})], [plain]:[row({message_content:`<img cdnthumbmd5="${ordinary}"/>`})],
        [missing]:[row({message_content:`<img md5="${absent}"/>`})], [blank]:[],
      }[id] || [];
      return {};
    };
    assert.deepEqual(imageLocator(row({message_content:`<img cdnthumbmd5="${ordinary}"/>`}),ts,plain).identities,[ordinary]);
    assert.deepEqual(imageLocator(row({datName:`foo/${filename}.t.dat`}),ts,team).identities,[filename]);
    const storage={isEncryptionAvailable:()=>true,encryptString:(s)=>Buffer.from(s),decryptString:(b)=>b.toString()};
    const credentials=openWechatCredentials(path.join(root,'test-config.json'),storage);
    const media=openWechatMediaCredentials(path.join(root,'keys'),storage);
    credentials.remember(dir,dbKey);
    const create=(auditImages)=>{
      const handlers=new Map(),registry=createSourceRegistry();
      const frame={}, webContents={mainFrame:frame}, event={sender:webContents,senderFrame:frame};
      const app=registerWechat({ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},resources:root,credentials,mediaCredentials:media,registry,
        validateMediaSample:(url)=>url===dataUrl,openSource:async(opts)=>{
          if(opts.key!==dbKey) throw new Error('db_open_failed');
          const live = await createWechatSource({...opts,reader});
          return auditImages ? { ...live, auditImages } : live;
        }, dialog:{},window:()=>({webContents})});
      return { app,registry,call:(name,...args)=>handlers.get('bridge:wx-'+name)(event,...args) };
    };
    const {app,call,registry}=create(); await app.restore();
    try {
      const before=await call('account-status'), connectionId=before.connectionId;
      assert.equal(before.directory,dir); assert.equal(before.account,'fixture');
      assert.equal((await call('account-health')).total,4);
      assert.equal((await call('media-chats',connectionId)).chats.length,4);
      const test=(chatId,keys={})=>call('image-test',{connectionId,chatId,...keys});
      assert.equal((await test(blank)).code,'image_no_message');
      assert.equal((await test(missing)).code,'image_missing');
      assert.equal((await test(team)).code,'image_key_required');
      assert.equal((await test(team,{...candidate,xor:'22'})).code,'image_key_invalid');
      const readable=await test(plain);
      assert.equal(readable.url,dataUrl); assert.equal(readable.encrypted,false); assert.equal(readable.token,undefined);
      assert.equal((await test(plain,candidate)).code,'image_plain_sample');
      const result=await test(team,candidate);
      assert.equal(result.url,dataUrl); assert.equal(result.encrypted,true); assert.equal(result.via,'attachment');
      assert.doesNotMatch(JSON.stringify(result),new RegExp(candidate.aes)); assert.equal(media.saved(dir),false);
      const save=(chatId,token,sessionId=connectionId)=>call('image-save',{connectionId:sessionId,chatId,token});
      assert.equal((await save(plain,result.token)).ok,false); assert.equal((await save(team,result.token,'other')).ok,false);
      assert.equal((await save(team,result.token)).ok,true); assert.equal((await save(team,result.token)).ok,false);
      assert.equal(media.saved(dir),true); assert.equal((await test(team)).encrypted,true);
      const mediaStatus = await call('media-status', connectionId);
      assert.equal(mediaStatus.hasAes, true);
      assert.equal(mediaStatus.xor, candidate.xor);
      assert.doesNotMatch(JSON.stringify(mediaStatus), new RegExp(candidate.aes));
      assert.equal((await call('media-reveal-aes', connectionId)).aes, candidate.aes);
      assert.equal((await call('media-reveal-aes', 'stale')).ok, false);
      assert.equal((await test(team, { keepSavedAes: true, xor: '22' })).ok, false);
      assert.equal(media.read(dir).xor, candidate.xor);
      const xorEdit = await test(team, { keepSavedAes: true, xor: '0x40' });
      assert.ok(xorEdit.token);
      assert.equal((await save(team, xorEdit.token)).ok, true);
      assert.equal(media.read(dir).aes, candidate.aes);
      const rejectedKey = 'b1'.repeat(32);
      const rejected = await call('db-key',{action:'test',key:rejectedKey});
      assert.equal(rejected.ok,false);
      assert.equal(rejected.code,'db_open_failed');
      assert.match(rejected.error,/db_open_failed/);
      assert.ok(!JSON.stringify(rejected).includes(rejectedKey));
      const verified=await call('db-key',{action:'test',key:dbKey});
      assert.equal(verified.ok,true); assert.doesNotMatch(JSON.stringify(verified),new RegExp(dbKey));
      assert.equal((await call('account-status')).connectionId,connectionId,'test must not switch the live source');
      assert.equal((await call('db-key',{action:'save',token:verified.token})).ok,true);
      assert.notEqual((await call('account-status')).connectionId,connectionId);
      assert.deepEqual(registry.list(),[]);
      assert.equal((await call('account-autoconnect',false)).autoConnect,false);

      // Test automatic image key detection (macOS/kvcomm + Windows memory-scan fallback)
      const statDir = path.join(root, 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data', 'Documents', 'app_data', 'net', 'kvcomm');
      await fs.mkdir(statDir, { recursive: true });
      const code = 2048 + 0x40;
      const autoAes = createHash('md5').update(`${code}fixture`).digest('hex').slice(0, 16);
      const autoXor = code & 255;
      const autoCipher = createCipheriv('aes-128-ecb', Buffer.from(autoAes), null);
      const autoHdr = Buffer.alloc(15); Buffer.from('070856320807', 'hex').copy(autoHdr);
      autoHdr.writeUInt32LE(18, 6); autoHdr.writeUInt32LE(6, 10);
      const autoCrypt = Buffer.concat([autoHdr, autoCipher.update(png.subarray(0, 18)), autoCipher.final(), png.subarray(18, -6), Buffer.from(png.subarray(-6).map((v) => v ^ autoXor))]);
      const cacheDir = path.join(dir, 'cache', '2025-02', 'Message', 'auto', 'Bubble');
      await fs.mkdir(cacheDir, { recursive: true });
      const autoFile = path.join(cacheDir, 'auto_t.dat');
      await fs.writeFile(autoFile, autoCrypt);
      // Use a fresh source with no existing media keys
      const media2 = openWechatMediaCredentials(path.join(root, 'keys2'), storage);
      const handlers2 = new Map();
      const frame2 = {}, webContents2 = { mainFrame: frame2 }, event2 = { sender: webContents2, senderFrame: frame2 };
      const winScanCalls = [];
      const app2 = registerWechat({
        ipcMain: { handle: (name, fn) => handlers2.set(name, fn) },
        resources: root,
        credentials,
        mediaCredentials: media2,
        registry: createSourceRegistry(),
        platform: 'win32',
        validateMediaSample: (url) => url === dataUrl,
        winImageKey: ({ ciphertextHex }) => {
          winScanCalls.push(ciphertextHex);
          return { promise: Promise.resolve({ ok: true, aes: autoAes }), cancel() {} };
        },
        openSource: async (opts) => createWechatSource({ ...opts, reader }),
        dialog: {},
        window: () => ({ webContents: webContents2 }),
      });
      try {
        const reconnect2 = await handlers2.get('bridge:wx-reconnect')(event2);
        assert.equal(reconnect2.ok, true, reconnect2.error);
        const { connectionId: cid2 } = reconnect2;
        // Without kvcomm file in Windows default paths, falls back to winImageKey + JPEG/PNG template;
        // first test localOnly: true skips memory scan and fails cleanly:
        const localMiss = await handlers2.get('bridge:wx-media-auto')(event2, { connectionId: cid2, save: true, localOnly: true });
        assert.equal(localMiss.ok, false);
        assert.match(localMiss.code, /^media_(no_hints|unverified)$/);
        assert.equal(winScanCalls.length, 0);

        // Even with a PNG sample (without JPEG 0xFFD9 tail), Windows memory scan + PNG/brute XOR recovery succeeds:
        const pngWinAuto = await handlers2.get('bridge:wx-media-auto')(event2, { connectionId: cid2, save: true });
        assert.equal(pngWinAuto.ok, true, pngWinAuto.error);
        assert.equal(pngWinAuto.saved, true);
        assert.equal(winScanCalls.length, 1);
        assert.equal(media2.read(dir).aes, autoAes);
        assert.equal(media2.read(dir).xor, String(autoXor));
        winScanCalls.length = 0;

        // Now write a valid JPEG _t.dat sample (with SOF0 1x1 dimensions) so xorHint can be inferred from trailing 0xFF 0xD9:
        const jpg = Buffer.from('ffd8ffe000104a46494600010101000100010000ffc0000b080001000101011100ffda0008010100003f00d2cf20ffd9', 'hex');
        const jpgCipher = createCipheriv('aes-128-ecb', Buffer.from(autoAes), null);
        const jpgHdr = Buffer.alloc(15); Buffer.from('070856320807', 'hex').copy(jpgHdr);
        jpgHdr.writeUInt32LE(24, 6); jpgHdr.writeUInt32LE(8, 10);
        const jpgDat = Buffer.concat([jpgHdr, jpgCipher.update(jpg.subarray(0, 24)), jpgCipher.final(), jpg.subarray(24, -8), Buffer.from(jpg.subarray(-8).map((v) => v ^ autoXor))]);
        await fs.writeFile(autoFile, jpgDat);
        const jpgUrl = `data:image/jpeg;base64,${jpg.toString('base64')}`;
        const media3 = openWechatMediaCredentials(path.join(root, 'keys3'), storage);
        const handlers3 = new Map();
        const app3 = registerWechat({
          ipcMain: { handle: (name, fn) => handlers3.set(name, fn) },
          resources: root,
          credentials,
          mediaCredentials: media3,
          registry: createSourceRegistry(),
          platform: 'win32',
          validateMediaSample: (url) => url === jpgUrl,
          winImageKey: ({ ciphertextHex }) => {
            winScanCalls.push(ciphertextHex);
            return { promise: Promise.resolve({ ok: true, aes: autoAes }), cancel() {} };
          },
          openSource: async (opts) => createWechatSource({ ...opts, reader }),
          dialog: {},
          window: () => ({ webContents: webContents2 }),
        });
        try {
          const reconnect3 = await handlers3.get('bridge:wx-reconnect')(event2);
          assert.equal(reconnect3.ok, true, reconnect3.error);
          const { connectionId: cid3 } = reconnect3;
          const winAuto = await handlers3.get('bridge:wx-media-auto')(event2, { connectionId: cid3, save: true });
          assert.equal(winAuto.ok, true, winAuto.error);
          assert.equal(winAuto.saved, true);
          assert.equal(winAuto.url, jpgUrl);
          assert.equal(winScanCalls.length, 1);
          assert.doesNotMatch(JSON.stringify(winAuto), new RegExp(autoAes));
          assert.equal(media3.saved(dir), true);
          const st3 = await handlers3.get('bridge:wx-media-status')(event2, cid3);
          assert.equal(st3.configured, true);
          assert.equal(st3.verified, true);
          assert.equal(st3.hasAes, true);
          assert.equal(st3.xor, String(autoXor));
          assert.doesNotMatch(JSON.stringify(st3), new RegExp(autoAes));
        } finally { await app3.stop(); }
      } finally { await app2.stop(); }
    } finally { await app.stop(); }
    const next=create(); await next.app.restore(); assert.equal((await next.call('account-status')).connected,false);
    await next.app.stop();

    const detectedKeys = { aes: 'FixtureKey123456', xor: '2' };
    let blockedPhase, enterPhase, releasePhase, activeSignal, verifyResult;
    const fixture = create(async (action, _preview, keys, signal) => {
      if (action === 'test') assert.deepEqual(keys, detectedKeys);
      if (action === blockedPhase) {
        activeSignal = signal;
        enterPhase();
        await new Promise((resolve) => { releasePhase = resolve; });
      }
      return action === 'detect' ? { keys: detectedKeys } : verifyResult;
    });
    try {
      const connection = await fixture.call('reconnect');
      assert.equal(connection.ok, true, connection.error);
      const { connectionId } = connection;
      const beforeKeys = media.read(dir);
      verifyResult = { problem: 'media_no_sample' };
      for (const save of [true, false]) {
        const failed = await fixture.call('media-auto', { connectionId, save });
        assert.equal(failed.code, 'media_no_sample');
        assert.equal(failed.draft, undefined);
        assert.deepEqual(media.read(dir), beforeKeys);
      }
      verifyResult = { url: dataUrl };
      for (const phase of ['detect', 'test']) {
        blockedPhase = phase;
        const entered = new Promise((resolve) => { enterPhase = resolve; });
        const running = fixture.call('media-auto', { connectionId });
        await entered;
        assert.equal((await fixture.call('media-auto-cancel', 'old-connection')).ok, false);
        assert.equal(activeSignal.aborted, false);
        assert.equal((await fixture.call('media-auto-cancel', connectionId)).ok, true);
        assert.equal(activeSignal.aborted, true);
        releasePhase();
        assert.equal((await running).code, 'media_canceled');
        assert.deepEqual(media.read(dir), beforeKeys);
      }
      blockedPhase = null;
      const retry = await fixture.call('media-auto', { connectionId });
      assert.equal(retry.verified, true);
      assert.equal(retry.url, dataUrl);
      assert.equal(media.read(dir).aes, detectedKeys.aes);
    } finally { await fixture.app.stop(); }
  } finally { await fs.rm(temp,{recursive:true,force:true}); }
  console.log('WeChat settings: message-scoped media proof, safe save, database validation, restore toggle and no implicit sharing.');
}
main().catch((e)=>{console.error(e);process.exitCode=1;});
