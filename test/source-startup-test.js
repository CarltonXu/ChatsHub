'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {decideSourceStartup,sourceStartupState,sourcePermissionDenied,readSourceView}=require('../renderer/source-startup');
const waNew={state:'init',browser:{stage:'awaiting-login'}};
const waRestoring={state:'init',savedSource:true};
const waReady={state:'ready',savedSource:true};
const wxNew={connected:false,restoreState:'idle'};
const wxReady={connected:true,saved:true};
const wxFailed={saved:true,restoreState:'failed'};

test('startup distinguishes a new installation, a saved source, and a disconnection',()=>{
  assert.equal(decideSourceStartup({whatsapp:waNew}),null);
  assert.deepEqual(decideSourceStartup({whatsapp:waNew,wechat:wxNew}),{page:'setup'});
  assert.deepEqual(decideSourceStartup({whatsapp:waNew,wechat:wxNew,preferences:{configured:true,preferred:'whatsapp'}}),{page:'chats',provider:'whatsapp',fallbackFrom:null});
  assert.deepEqual(decideSourceStartup({whatsapp:waRestoring,wechat:wxReady,preferences:{preferred:'whatsapp'}}),{page:'chats',provider:'whatsapp'});
  assert.deepEqual(decideSourceStartup({whatsapp:waReady,wechat:wxFailed,preferences:{preferred:'wechat'}}),{page:'chats',provider:'whatsapp',fallbackFrom:'wechat'});
  assert.equal(sourceStartupState('wechat',{saved:true,restoreState:'idle',restoreQueued:true}),'pending');
  assert.equal(sourceStartupState('wechat',{saved:true,restoreState:'idle',restoreQueued:false}),'unavailable');
  assert.deepEqual(readSourceView({getItem:()=>'{"configured":true,"preferred":"wechat"}'}),{configured:true,onboardingDismissed:false,preferred:'wechat'});
  assert.deepEqual(readSourceView({getItem(){throw Error();}}),{configured:false,onboardingDismissed:false,preferred:null});
});

function controller(preferences={}){
  const main=fs.readFileSync(require.resolve('../renderer/renderer.js'),'utf8');
  const code=main.slice(main.indexOf('function navigationSourceName'),main.indexOf('// ---- 状态'));
  const actions=[], ui=new Map(), panel={hidden:false};
  const $=(id)=>{if(!ui.has(id))ui.set(id,{hidden:id==='wxWorkspace'});return ui.get(id);};
  const ctx=vm.createContext({$,sourceStartupState,sourcePermissionDenied,decideSourceStartup,sourceProviders:['whatsapp','wechat'], sourcePreferences:{...preferences},
    startupMode:'pending',fallbackFrom:null,currentPage:'chats',window:{bridge:{platform:'darwin'}},latestStatus:null,wxNavigationStatus:null,document:{querySelector:()=>panel}});
  ctx.firstSourceWizard={open:()=>actions.push('wizard'),update:({whatsapp})=>actions.push(`wizard:${whatsapp.state}`)};
  ctx.switchPage=(p)=>{ctx.currentPage=p;actions.push(p);};
  ctx.saveSourcePreferences=(p)=>Object.assign(ctx.sourcePreferences,p);
  ctx.selectConversationSource=(p,o)=>{$('wxWorkspace').hidden=p!=='wechat';actions.push(p);if(o?.remember)ctx.sourcePreferences.preferred=p;};
  vm.runInContext(code,ctx);
  return {ctx,$,actions,apply(wa,wx){ctx.latestStatus=wa;ctx.wxNavigationStatus=wx;vm.runInContext('updateSourceStartup()',ctx);}};
}

test('first setup stays in the wizard until explicitly completed; fallback preserves preference',()=>{
  const fresh=controller();
  fresh.apply(waNew,wxNew);assert.deepEqual(fresh.actions,['wizard:init','wizard']);
  fresh.apply(waNew,wxReady);assert.deepEqual(fresh.actions,['wizard:init','wizard']);
  assert.equal(fresh.ctx.sourcePreferences.preferred,undefined);
  const saved=controller({configured:true,preferred:'whatsapp'});
  saved.apply(waRestoring,wxReady);assert.deepEqual(saved.actions,['whatsapp']);
  assert.match(saved.$('chatConnectionMessage').textContent,/正在恢复/);
  saved.apply({state:'disconnected',savedSource:true},wxReady);
  assert.deepEqual(saved.actions,['whatsapp','wechat']);assert.equal(saved.ctx.sourcePreferences.preferred,'whatsapp');
  assert.match(saved.$('chatConnectionMessage').textContent,/已切换到 微信/);
  saved.apply(waReady,wxReady);assert.deepEqual(saved.actions,['whatsapp','wechat']);assert.equal(saved.$('chatConnectionBanner').hidden,true);
});

test('an unverified WhatsApp profile can restore, but does not suppress first setup after a failed restore',()=>{
  const profile={...waRestoring,source:'web'};
  const loginRequired={...waNew,savedSource:true,source:'web'};
  const fresh=controller();
  fresh.apply(profile,wxNew);
  assert.deepEqual(fresh.actions,[]);
  fresh.apply(loginRequired,wxNew);
  assert.deepEqual(fresh.actions,['wizard:init','wizard']);
  const restored=controller();
  restored.apply(profile,wxNew);
  restored.apply(waReady,wxNew);
  assert.deepEqual(restored.actions,['whatsapp']);
  assert.equal(decideSourceStartup({whatsapp:loginRequired,wechat:wxFailed}).page,'chats');
  assert.equal(decideSourceStartup({whatsapp:{state:'disconnected',source:'desktop',savedSource:true},wechat:wxNew}).page,'chats');
});

test('manual navigation prevents source updates from taking over the page',()=>{
  const app=controller({configured:true,preferred:'whatsapp'});
  app.apply(waRestoring,wxReady);
  app.ctx.startupMode='done';app.ctx.currentPage='settings';
  app.apply({state:'disconnected',savedSource:true},wxReady);
  assert.equal(app.ctx.currentPage,'settings');assert.deepEqual(app.actions,['whatsapp']);
});


test('a preferred source denied disk access stays visible with a centered recovery state',()=>{
  const app=controller({configured:true,onboardingDismissed:false,preferred:'wechat'});
  const denied={...wxFailed,permissionDenied:true};
  app.apply(waReady,denied);
  assert.deepEqual(app.actions,['wechat']);
  assert.equal(app.$('chatPermissionPanel').hidden,false);
  assert.equal(app.$('chatConnectionBanner').hidden,true);
  assert.match(app.$('chatPermissionTitle').textContent,/微信/);
  assert.match(app.$('btnChatCheckPermission').textContent,/重新检查/);
  app.apply(waReady,wxReady);
  assert.equal(app.$('chatPermissionPanel').hidden,true);
  assert.equal(sourcePermissionDenied('whatsapp',{permissionDenied:true,source:'web'}),false);
  assert.equal(sourcePermissionDenied('whatsapp',{permissionDenied:true,source:'desktop'}),true);
});

test('skip suppresses relaunch without marking a source as configured',()=>{
  const preferences=readSourceView({getItem:()=>'{"onboardingDismissed":true}'});
  assert.equal(preferences.configured,false);
  assert.equal(decideSourceStartup({whatsapp:waNew,wechat:wxNew,preferences}).page,'chats');
});

test('stale configured preference without any saved or active source still opens the onboarding wizard',()=>{
  const stale=controller({configured:true,preferred:'whatsapp'});
  stale.apply(waNew,wxNew);
  assert.deepEqual(stale.actions,['wizard:init','wizard']);
  assert.equal(stale.ctx.sourcePreferences.configured,false);
  assert.equal(stale.ctx.sourcePreferences.preferred,null);
});
