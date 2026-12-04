'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {execFileSync}=require('node:child_process');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {createMacUpdateInstaller,verifyBundle,installedBundle}=require('../src/shared/update-install');
const fixture=async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-install-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return dir;
};
const verifyFixture=({original='Signature=adhoc',incoming=original,version='2.2.2'}={})=>async(bin,args)=>{
  if(bin.endsWith('PlistBuddy'))return {stdout:{'Print :CFBundleIdentifier':'com.muse.chatshub','Print :CFBundleShortVersionString':version,'Print :CFBundleExecutable':'ChatsHub'}[args[1]]};
  if(args.includes('-r-'))return {stdout:'# designated => identifier "com.muse.chatshub" and anchor apple generic\n'};
  if(args[0]==='-d')return {stderr:args.at(-1).includes('old')?original:incoming};
  return {};
};
test('accepts installed bundles only and validates version and designated signing requirement',async()=>{
  assert.equal(installedBundle('/Applications/Renamed.app/Contents/MacOS/ChatsHub'),'/Applications/Renamed.app');
  assert.throws(()=>installedBundle('/Volumes/ChatsHub/ChatsHub.app/Contents/MacOS/ChatsHub'),{code:'location'});
  assert.throws(()=>installedBundle('/private/var/folders/AppTranslocation/x/d/ChatsHub.app/Contents/MacOS/ChatsHub'),{code:'location'});
  const target={current:'/old.app',candidate:'/new.app',version:'2.2.2'};
  await verifyBundle({...target,runCommand:verifyFixture()});
  await assert.rejects(verifyBundle({...target,runCommand:verifyFixture({version:'2.2.1'})}),{code:'signature'});
  await assert.rejects(verifyBundle({...target,runCommand:verifyFixture({incoming:'TeamIdentifier=AAAAAAAAAA'})}),{code:'signature'});
  const matching=verifyFixture({original:'TeamIdentifier=AAAAAAAAAA'});let checked=false;
  await verifyBundle({...target,runCommand:async(bin,args)=>{
    if(args.includes('-R=identifier "com.muse.chatshub" and anchor apple generic'))checked=true;
    return matching(bin,args);
  }});
  assert.equal(checked,true);

  const selfSigned=verifyFixture({original:'Authority=ChatsHub Local Signing\nTeamIdentifier=not set'});
  let selfSignedChecked=false;
  await verifyBundle({...target,runCommand:async(bin,args)=>{
    if(args.includes('-R=identifier "com.muse.chatshub" and anchor apple generic'))selfSignedChecked=true;
    return selfSigned(bin,args);
  }});
  assert.equal(selfSignedChecked,true);
  await assert.rejects(verifyBundle({...target,runCommand:verifyFixture({original:'Authority=ChatsHub Local Signing\nTeamIdentifier=not set',incoming:'Signature=adhoc'})}),{code:'signature'});
  await assert.rejects(verifyBundle({...target,runCommand:verifyFixture({original:'Signature=adhoc',incoming:'Authority=ChatsHub Local Signing\nTeamIdentifier=not set'})}),{code:'signature'});
});

test('prepares a private same-volume app candidate and launches the restart helper only on request',async t=>{
  const parent=await fixture(t),current=path.join(parent,'old.app'),swapPath=path.join(parent,'helper'),resultPath=path.join(parent,'result');
  await fs.mkdir(current);await fs.writeFile(swapPath,'helper',{mode:0o755});
  const calls=[], description=verifyFixture();let helper;
  const installer=createMacUpdateInstaller({execPath:path.join(current,'Contents/MacOS/ChatsHub'),swapPath,resultPath,
    runCommand:async(bin,args)=>{
      calls.push([bin,args]);
      if(args[0]==='attach')return fs.mkdir(path.join(args.at(-2),'ChatsHub.app'));
      if(args[0]==='detach')return fs.rmdir(path.join(args[1],'ChatsHub.app'));
      if(bin.endsWith('ditto'))return fs.mkdir(args[1]);
      return description(bin,args);
    },startProcess:(bin,args,opts)=>{
      helper={bin,args,opts};const child=new EventEmitter();child.unref=()=>{};queueMicrotask(()=>child.emit('spawn'));return child;
    }});
  assert.equal(await installer.restart('2.2.2'),false);
  await installer.prepare('/tmp/download.dmg','2.2.2');
  assert.equal(helper,undefined);
  assert.ok(calls.some(([,args])=>args.includes('-readonly')));
  assert.ok(calls.some(([,args])=>args[0]==='detach'));
  const scratch=(await fs.readdir(parent)).find(name=>name.startsWith('.chatshub-update-'));
  assert.ok(scratch);
  assert.equal((await fs.stat(path.join(parent,scratch))).mode & 0o777,0o700);
  assert.equal(await installer.restart('2.2.1'),false);
  assert.equal(await installer.restart('2.2.2'),true);
  assert.equal(helper.bin,'/bin/sh');assert.equal(helper.opts.detached,true);
  assert.equal(helper.args.at(-5),current);
  assert.equal(path.dirname(path.dirname(helper.args.at(-4))),parent);
  assert.equal(await installer.restart('2.2.2'),false);
});

test('macOS swap helper switches complete directories without changing the installed path',{skip:process.platform!=='darwin'},async t=>{
  const dir=await fixture(t),first=path.join(dir,'installed.app'),second=path.join(dir,'staged.app'),helper=path.join(dir,'swap');
  await Promise.all([fs.mkdir(first),fs.mkdir(second)]);
  await fs.writeFile(path.join(first,'old'),'old');await fs.writeFile(path.join(second,'new'),'new');
  execFileSync('/usr/bin/clang',[path.join(__dirname,'../native/update-swap.c'),'-o',helper]);
  execFileSync(helper,[first,second]);
  assert.deepEqual(await fs.readdir(first),['new']);assert.deepEqual(await fs.readdir(second),['old']);
  execFileSync(helper,[first,second]);
  assert.deepEqual(await fs.readdir(first),['old']);
});
