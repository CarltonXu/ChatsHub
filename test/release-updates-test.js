'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {findUpdate,isNewerVersion,createUpdateChecker}=require('../src/shared/release-updates');

const release=(version,overrides={})=>({tag_name:`v${version}`,draft:false,prerelease:false,published_at:'2026-12-01T00:00:00Z',
  assets:[{name:`ChatsHub-${version}-arm64.dmg`,state:'uploaded',size:100,browser_download_url:'https://untrusted.test/file'}],...overrides});

test('offers only the newest published stable full arm64 release, using fixed GitHub URLs',()=>{
  const updates=[release('2.0.8'),release('2.0.10'),release('2.0.11',{draft:true}),release('2.0.12',{prerelease:true}),
    release('2.0.13',{assets:[{name:'ChatsHub-2.0.13-arm64-no-wechat.dmg',state:'uploaded',size:100}]}),release('2.0.14-beta.1')];
  assert.deepEqual(findUpdate(updates,'2.0.9'),{version:'2.0.10',
    releaseUrl:'https://github.com/CarltonXu/ChatsHub/releases/tag/v2.0.10',
    downloadUrl:'https://github.com/CarltonXu/ChatsHub/releases/download/v2.0.10/ChatsHub-2.0.10-arm64.dmg',
    filename:'ChatsHub-2.0.10-arm64.dmg',size:100,notes:'',checksumUrl:null});
  assert.equal(findUpdate(updates,'2.0.10'),null);
});

test('retains release notes as plain data and derives the fixed checksum address',()=>{
  const r=release('2.1.0',{body:'  ## 更新\n<script>text only</script>  '});
  r.assets.push({name:'SHA256SUMS.txt',state:'uploaded',size:120,browser_download_url:'https://untrusted.test/sums'});
  const update=findUpdate([r],'2.0.42');
  assert.equal(update.notes,'## 更新\n<script>text only</script>');
  assert.equal(update.checksumUrl,'https://github.com/CarltonXu/ChatsHub/releases/download/v2.1.0/SHA256SUMS.txt');
});

test('uses the new lowercase DMG name and prefers it when both names exist',()=>{
  const latest=release('2.0.42');
  latest.assets.push({name:'chatshub-2.0.42-arm64.dmg',state:'uploaded',size:100});
  assert.equal(findUpdate([latest],'2.0.41').downloadUrl,
    'https://github.com/CarltonXu/ChatsHub/releases/download/v2.0.42/chatshub-2.0.42-arm64.dmg');
});

test('deduplicates checks, rate-limits retry and keeps the last known download during outages',async()=>{
  let time=0,calls=0, online=true;
  const fetcher=async(url,options)=>{
    calls++;
    assert.match(url,/^https:\/\/api\.github\.com\/repos\/CarltonXu\/ChatsHub\/releases\?/);
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,undefined);
    if(!online)throw new Error('offline');
    return {ok:true,json:async()=>[release('2.1.0')]};
  };
  const checker=createUpdateChecker({version:'2.0.0',supported:true,fetcher,now:()=>time});
  await Promise.all([checker.check(),checker.check({manual:true})]);
  assert.equal(calls,1);assert.equal(checker.state().status,'available');
  time=16000;online=false;
  assert.equal((await checker.check()).status,'available');
  assert.equal((await checker.check({manual:true})).status,'error');
  assert.equal(checker.state().update.version,'2.1.0');
  assert.equal((await createUpdateChecker({version:'2.0.0',supported:false,fetcher}).check()).status,'unsupported');
  assert.equal(calls,2);
});


test('foreground checks can discover a newly published release before the periodic cooldown',async()=>{
  let time=0,feed=[],calls=0;
  const update=createUpdateChecker({version:'2.0.0',supported:true,now:()=>time,fetcher:async(_url,options)=>{
    calls++;assert.equal(options.cache,'no-cache');return {ok:true,json:async()=>feed};
  }});
  assert.equal((await update.check()).status,'current');
  feed=[release('2.1.0')];time=59000;assert.equal((await update.check({foreground:true})).status,'current');
  time=60000;assert.equal((await update.check()).status,'current');
  assert.equal((await update.check({foreground:true})).update.version,'2.1.0');
  time+=15*60*1000;await update.check();assert.equal(calls,3);
});

test('always picks the newest release across skipped intermediate versions regardless of feed order',()=>{
  const updates=[release('2.3.0'),release('2.3.1'),release('2.3.2')];
  assert.equal(findUpdate(updates,'2.3.0').version,'2.3.2');
  assert.equal(isNewerVersion('2.3.2','2.3.1'),true);
  assert.equal(isNewerVersion('2.3.1','2.3.2'),false);
});
