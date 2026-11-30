'use strict';
const test=require('node:test');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {nativeCall}=require('../src/storage/native-cleanup');
const {identity}=require('../src/storage/files');

test('native storage helper stages and restores by inherited directories, with confinement and named errors',{
  skip:process.platform!=='darwin',
},async(t)=>{
  const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'chatshub-native-')));
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const bin=path.join(base,'helper');
  execFileSync('/usr/bin/clang',['-arch','arm64','-Wall','-Wextra','-Werror','-Os',path.resolve(__dirname,'../native/wechat-storage.c'),'-o',bin]);
  const call=nativeCall(bin);
  const root=path.join(base,'account'),cap='a'.repeat(32),hold=path.join(base,cap),rel='msg/file/2026-11/中文示例.txt',file=path.join(root,rel);
  const parent=path.dirname(file), alternate=path.join(base,'alternate');
  await fs.mkdir(parent,{recursive:true});await fs.mkdir(hold,{mode:0o700});await fs.writeFile(file,'fixture');
  const full=identity(await fs.stat(file,{bigint:true})),short=full.split(':').filter((_,i)=>i!==4).join(':');
  assert.equal(await call('stage',root,rel,hold,cap,'invalid',short),'file_changed');
  await fs.chmod(hold,0o755);
  assert.equal(await call('stage',root,rel,hold,cap,full,short),'temp_dir_unsafe');
  await fs.chmod(hold,0o700);
  await fs.rename(parent,alternate);await fs.symlink(alternate,parent);
  await assert.rejects(call('stage',root,rel,hold,cap,full,short),{message:'source_dir_changed'});
  assert.equal(await fs.readFile(path.join(alternate,path.basename(rel)),'utf8'),'fixture');
  await fs.unlink(parent);await fs.rename(alternate,parent);
  const writer=await fs.open(file,'a');
  t.after(()=>writer.close());
  assert.equal(await call('stage',root,rel,hold,cap,full,short),'ok');
  const staged=path.join(hold,path.basename(rel));
  assert.equal(await fs.readFile(staged,'utf8'),'fixture');
  await writer.writeFile(' still being written');
  await fs.writeFile(file,'new file');
  assert.equal(await call('restore',root,rel,hold,cap,full,short),'destination_exists');
  assert.equal(await fs.readFile(file,'utf8'),'new file');
  await fs.unlink(file);
  assert.equal(await call('restore',root,rel,hold,cap,full,short),'ok');
  assert.equal(await fs.readFile(file,'utf8'),'fixture still being written');
  const updated=identity(await fs.stat(file,{bigint:true})), updatedShort=updated.split(':').filter((_,i)=>i!==4).join(':');
  assert.equal(await call('stage',root,rel,hold,cap,updated,updatedShort),'ok');
  // Retain the actual inode under another name so a replacement cannot reuse it.
  await fs.rename(staged,path.join(hold,'other'));
  await fs.writeFile(staged,'substitute');
  assert.equal(await call('restore',root,rel,hold,cap,updated,updatedShort),'file_changed');
  await assert.rejects(fs.stat(file),{code:'ENOENT'});
});
