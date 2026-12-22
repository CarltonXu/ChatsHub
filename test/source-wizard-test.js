'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createSourceWizard}=require('../renderer/source-wizard');

function fixture(platform, overrides={}) {
  const nodes=new Map(), panels=['choose','account','key','scan','done'];
  const sources=['wechat','whatsapp'];
  const events=[], calls=[];
  const document={body:{},getElementById:get,createElement:()=>({})};
  function get(id) {
    if(!nodes.has(id))nodes.set(id,{id,hidden:false,disabled:false,value:'',textContent:'',dataset:{},focus(){document.activeElement=this;},replaceChildren(...options){this.value=options[0]?.value||'';}});
    return nodes.get(id);
  }
  const panelNodes=panels.map(p=>Object.assign(get(p),{dataset:{wizardPanel:p}}));
  const buttons=sources.map(p=>Object.assign(get(p),{dataset:{wizardSource:p}}));
  Object.assign(get('sourceWizard'),{
    open:false,showModal(){this.open=true;},close(){this.open=false;},addEventListener(){},
    querySelectorAll(selector){if(selector.includes('panel'))return panelNodes;if(selector.includes('source'))return buttons;return [...nodes.values()];},
  });
  const bridge={platform,wxDiscover:async()=>({accounts:['账号 A'],hasRuntime:true,secureStorage:true}),wxCheckPermission:async()=>({ok:true}),
    wxOpen:async(...args)=>{calls.push(args);return {ok:true,connected:true};},openFullDiskAccess:async()=>{calls.push('disk');return {ok:true};},
    waOpenLogin:async()=>({ok:true}),...overrides};
  const wizard=createSourceWizard({document,bridge,onFinish:p=>events.push(p),onSkip:()=>events.push('skip')});
  wizard.open();
  return {wizard,get,events,calls};
}

test('Windows WeChat setup supports auto key extraction and fallback manual key verification',async()=>{
  const autoCalls=[];
  const {get,events,calls}=fixture('win32',{
    wxDiscover:async()=>({accounts:['账号 A'],hasRuntime:true,autoKeySupported:true,secureStorage:true}),
    wxAutoKey:async(...args)=>{autoCalls.push(args);return {ok:true,connected:true};},
  });
  get('wechat').onclick();
  await get('wizardDiscover').onclick();
  await get('wizardNext').onclick();
  assert.equal(get('wizardPermission').hidden,true);
  assert.equal(get('wizardAutoKeyBox').hidden,false);
  assert.equal(get('wizardMacGuideBox').hidden,false);
  assert.equal(get('key').hidden,false);
  await get('wizardAutoKeyBtn').onclick();
  assert.deepEqual(autoCalls,[[0,true]]);
  assert.equal(get('done').hidden,false);
  get('wizardFinish').onclick();assert.deepEqual(events,['wechat']);

  let winRunning=false, helperReady=true;
  const winEnv=fixture('win32',{
    wxDiscover:async()=>({accounts:['账号 Win'],hasRuntime:true,autoKeySupported:true,secureStorage:true}),
    wxAutoKey:async()=>({ok:true,connected:true}),
    wxEnvironment:async()=>({
      host:{platform:'win32',clientRunning:winRunning,clientVersion:winRunning?'4.1.8.20':null},
      windowsRuntime:{readerReady:true,keyHelperReady:helperReady,vcRuntimeBundled:true},
    }),
  });
  winEnv.get('wechat').onclick();
  await winEnv.get('wizardDiscover').onclick();
  await winEnv.get('wizardNext').onclick();
  await new Promise((resolve)=>setTimeout(resolve,0));
  assert.equal(winEnv.get('wizardRecheckEnv').hidden,false);
  assert.match(winEnv.get('wizardSipBadge').textContent,/未检测到微信/);
  assert.equal(winEnv.get('wizardAutoKeyBtn').disabled,false);
  assert.match(winEnv.get('wizardGuideStep1Title').textContent,/未登录界面/);

  winRunning=true;
  await winEnv.get('wizardRecheckEnv').onclick();
  await new Promise((resolve)=>setTimeout(resolve,0));
  assert.match(winEnv.get('wizardSipBadge').textContent,/4\.1\.8\.20.*就绪/);

  helperReady=false;
  await winEnv.get('wizardRecheckEnv').onclick();
  await new Promise((resolve)=>setTimeout(resolve,0));
  assert.equal(winEnv.get('wizardAutoKeyBtn').disabled,true);

  const retryCalls=[];
  const elevatedRetry=fixture('win32',{
    wxDiscover:async()=>({accounts:['账号 Win'],hasRuntime:true,autoKeySupported:true,secureStorage:true}),
    wxAutoKey:async(...args)=>{
      retryCalls.push(args);
      if (args.length < 3) return {ok:false,code:'access_denied',canRetryElevated:true,error:'权限不足'};
      return {ok:true,connected:true};
    },
  });
  elevatedRetry.get('wechat').onclick();
  await elevatedRetry.get('wizardDiscover').onclick();
  await elevatedRetry.get('wizardNext').onclick();
  await elevatedRetry.get('wizardAutoKeyBtn').onclick();
  assert.equal(elevatedRetry.get('wizardAutoKeyElevated').hidden,false);
  await elevatedRetry.get('wizardAutoKeyElevated').onclick();
  assert.deepEqual(retryCalls,[[0,true],[0,true,{elevated:true}]]);
  assert.equal(elevatedRetry.get('done').hidden,false);

  const manual=fixture('win32',{wxDiscover:async()=>({accounts:['账号 A'],hasRuntime:true,autoKeySupported:true,secureStorage:true})});
  manual.get('wechat').onclick();
  await manual.get('wizardDiscover').onclick();
  await manual.get('wizardNext').onclick();
  const enter=()=>manual.get('key').onsubmit({preventDefault(){}});
  manual.get('wizardKey').value='invalid';await enter();assert.equal(manual.calls.length,0);
  manual.get('wizardKey').value='a'.repeat(64);manual.get('wizardRemember').checked=true;await enter();
  assert.deepEqual(manual.calls,[[0,'a'.repeat(64),true]]);
  assert.equal(manual.get('wizardKey').value,'');assert.equal(manual.get('done').hidden,false);
  assert.deepEqual(manual.events,[]);manual.get('wizardFinish').onclick();assert.deepEqual(manual.events,['wechat']);
});

test('macOS WeChat setup guides SIP status, rechecks environment, and runs Intel runtime / auto key',async()=>{
  let sip='enabled';
  const autoCalls=[];
  const {get,events}=fixture('darwin',{
    wxDiscover:async()=>({accounts:['账号 Mac'],hasRuntime:true,autoKeySupported:true,secureStorage:true}),
    wxEnvironment:async()=>({platform:'darwin',sipStatus:sip,macKeyFlow:'apple-silicon'}),
    wxAutoKey:async(...args)=>{autoCalls.push(args);return {ok:true,connected:true};},
  });
  get('wechat').onclick();
  await get('wizardDiscover').onclick();
  await get('wizardNext').onclick();
  await new Promise((resolve)=>setTimeout(resolve,0));
  assert.equal(get('wizardAutoKeyBox').hidden,false);
  assert.equal(get('wizardAutoKeyBtn').disabled,true);
  assert.equal(get('wizardRecheckEnv').hidden,false);
  assert.equal(get('wizardMacGuideBox').hidden,false);
  assert.match(get('wizardAutoKeyDesc').textContent,/SIP/);

  sip='disabled';
  await get('wizardRecheckEnv').onclick();
  await new Promise((resolve)=>setTimeout(resolve,0));
  assert.equal(get('wizardAutoKeyBtn').disabled,false);
  await get('wizardAutoKeyBtn').onclick();
  assert.deepEqual(autoCalls,[[0,true]]);
  assert.equal(get('done').hidden,false);
  get('wizardFinish').onclick();
  assert.deepEqual(events,['wechat']);

  let runtimeReady=false;
  const installCalls=[];
  const intel=fixture('darwin',{
    wxDiscover:async()=>({accounts:['账号 Intel'],hasRuntime:true,autoKeySupported:true,secureStorage:true}),
    wxEnvironment:async()=>({platform:'darwin',sipStatus:'disabled',macKeyFlow:'intel',intelRuntime:{pythonAvailable:true,fridaAvailable:runtimeReady}}),
    wxInstallIntelRuntime:async()=>{installCalls.push(true);runtimeReady=true;return {ok:true};},
    wxAutoKey:async()=>({ok:true,connected:true}),
  });
  intel.get('wechat').onclick();
  await intel.get('wizardDiscover').onclick();
  await intel.get('wizardNext').onclick();
  await new Promise((resolve)=>setTimeout(resolve,0));
  assert.equal(intel.get('wizardPrepareIntelBtn').hidden,false);
  assert.equal(intel.get('wizardAutoKeyBtn').disabled,true);
  await intel.get('wizardPrepareIntelBtn').onclick();
  assert.equal(installCalls.length,1);
  assert.equal(intel.get('wizardPrepareIntelBtn').hidden,true);
  assert.equal(intel.get('wizardAutoKeyBtn').disabled,false);

  intel.get('wizardTabManual').onclick();
  assert.equal(intel.get('wizardAutoKeyBox').hidden,true);
  assert.equal(intel.get('wizardManualPane').hidden,false);
  intel.get('wizardTabAuto').onclick();
  assert.equal(intel.get('wizardAutoKeyBox').hidden,false);
  assert.equal(intel.get('wizardManualPane').hidden,true);
  assert.equal(intel.get('wizardDiagOs').textContent,'macOS');
  assert.match(intel.get('wizardDiagAccounts').textContent,/1 个账号/);
});

test('access denial shows system settings only on macOS and Windows can pick another folder',async()=>{
  for(const platform of ['win32','darwin']){
    const {get,calls}=fixture(platform,{
      wxDiscover:async()=>({ok:false,hasRuntime:true,code:'permission_denied'}),
      wxSelect:async()=>({accounts:['账号 B'],hasRuntime:true}),
    });
    get('wechat').onclick();await get('wizardDiscover').onclick();
    assert.equal(get('wizardPermission').hidden,platform!=='darwin');
    await get('wizardPermission').onclick();assert.deepEqual(calls,platform==='darwin'?['disk']:[]);
    await get('wizardChooseDirectory').onclick();await get('wizardNext').onclick();
    assert.equal(get('key').hidden,false);
  }
});

test('WhatsApp waits for Web connection, then requires confirmation; user may also skip',async()=>{
  const {wizard,get,events}=fixture('win32');
  get('whatsapp').onclick();await get('wizardScan').onclick();
  wizard.update({whatsapp:{state:'ready',source:'desktop'}});assert.equal(get('done').hidden,true);
  wizard.update({whatsapp:{state:'ready',source:'web'}});assert.equal(get('done').hidden,false);
  get('wizardFinish').onclick();assert.deepEqual(events,['whatsapp']);
  wizard.open();get('wizardSkip').onclick();assert.deepEqual(events,['whatsapp','skip']);
});

test('reopening setup on either platform recognizes an existing Web connection', () => {
  for (const platform of ['darwin', 'win32']) {
    const {wizard,get,events}=fixture(platform);
    wizard.update({whatsapp:{state:'ready',source:'web'}});
    get('whatsapp').onclick();
    assert.equal(get('done').hidden,false);
    get('wizardFinish').onclick();
    assert.deepEqual(events,['whatsapp']);
  }
});

function richFixture(platform, overrides={}) {
  const nodes=new Map(), panels=['choose','account','key','scan','done'];
  const sources=['wechat','whatsapp'];
  const events=[], calls=[];
  const document={body:{},getElementById:get,createElement:()=>({})};
  function makeNode(id) {
    const classes=new Set();
    const attrs={};
    return {
      id,hidden:false,disabled:false,value:'',textContent:'',dataset:{},style:{width:''},
      attributes:attrs,classes,
      classList:{
        toggle(cls,force){const next=force===undefined?!classes.has(cls):Boolean(force);if(next)classes.add(cls);else classes.delete(cls);return next;},
        contains(cls){return classes.has(cls);},
      },
      setAttribute(name,value){attrs[name]=String(value);},
      getAttribute(name){return attrs[name]??null;},
      focus(){document.activeElement=this;},
      replaceChildren(...options){this.value=options[0]?.value||'';},
      querySelectorAll(selector){if(selector==='li')return ['1','2','3','4'].map(n=>get(`wizardWaStepLi${n}`));return [];},
    };
  }
  function get(id) {
    if(!nodes.has(id))nodes.set(id,makeNode(id));
    return nodes.get(id);
  }
  ['1','2','3','4'].forEach(n=>{
    const li=get(`wizardWaStepLi${n}`);
    const dot=get(`wizardWaStepDot${n}`);
    li.querySelector=sel=>sel==='.tm-step-dot'?dot:null;
  });
  const panelNodes=panels.map(p=>Object.assign(get(p),{dataset:{wizardPanel:p}}));
  const buttons=sources.map(p=>Object.assign(get(p),{dataset:{wizardSource:p}}));
  Object.assign(get('sourceWizard'),{
    open:false,showModal(){this.open=true;},close(){this.open=false;},addEventListener(){},
    querySelectorAll(selector){if(selector.includes('panel'))return panelNodes;if(selector.includes('source'))return buttons;return [...nodes.values()];},
  });
  const bridge={
    platform,
    wxDiscover:async()=>({accounts:['账号 A'],hasRuntime:true,secureStorage:true}),
    wxCheckPermission:async()=>({ok:true}),
    wxOpen:async()=>({ok:true,connected:true}),
    openFullDiskAccess:async()=>{calls.push('disk');return {ok:true};},
    waOpenLogin:async()=>{calls.push('waOpenLogin');return {ok:true};},
    waFocusLogin:async()=>{calls.push('waFocusLogin');return {ok:true};},
    ...overrides,
  };
  const wizard=createSourceWizard({document,bridge,onFinish:p=>events.push(p),onSkip:()=>events.push('skip')});
  wizard.open();
  return {wizard,get,events,calls};
}

test('WhatsApp Web onboarding reflects live QR, handoff/authenticated sync progress, and completion', async () => {
  const {wizard,get,events,calls}=richFixture('win32',{setSource:async()=>({ok:true})});
  get('whatsapp').onclick();
  assert.equal(get('wizardWaTabs').hidden,true);
  assert.equal(get('wizardWaBadgeText').textContent,'待开启');

  await get('wizardScan').onclick();
  assert.deepEqual(calls,['waOpenLogin']);
  assert.equal(get('wizardWaProgressTrack').classList.contains('is-running'),true);

  wizard.update({whatsapp:{source:'web',state:'qr',browser:{stage:'qr',visible:true,diagnostics:{officialLogin:true,qrVisible:true}}}});
  assert.match(get('wizardWaBadgeText').textContent,/二维码已就绪/);
  assert.equal(get('wizardWaFocus').hidden,false);
  assert.equal(get('wizardWaProgressTrack').getAttribute('aria-valuenow'),'45');

  await get('wizardWaFocus').onclick();
  assert.deepEqual(calls,['waOpenLogin','waFocusLogin']);

  wizard.update({whatsapp:{source:'web',state:'authenticated',progress:{message:'WhatsApp 页面加载：82%（不代表会话读取进度）'},browser:{stage:'handoff-background',visible:false,diagnostics:{authorized:true,browserHandoff:true}}}});
  assert.equal(get('wizardWaBadge').classList.contains('is-live'),true);
  assert.equal(get('wizardWaBadgeText').textContent,'切换后台同步中');
  assert.equal(get('wizardWaStepLi2').classList.contains('is-done'),true);
  assert.equal(get('wizardWaStepLi3').classList.contains('is-active'),true);
  assert.equal(get('wizardScan').disabled,true);
  assert.equal(get('wizardWaFocus').hidden,true);
  assert.equal(get('done').hidden,true);

  wizard.update({whatsapp:{source:'web',state:'ready'}});
  assert.equal(get('done').hidden,false);
  get('wizardFinish').onclick();
  assert.deepEqual(events,['whatsapp']);
});

test('WhatsApp Desktop onboarding is available on macOS without decryption and handles permissions / custom DB', async () => {
  let status={source:'web',state:'init'};
  const calls=[];
  const {wizard,get,events}=richFixture('darwin',{
    getStatus:async()=>status,
    setSource:async(src)=>{
      calls.push(['setSource',src]);
      status={source:src,state:'disconnected',permissionDenied:true,error:'权限不足',desktop:{dbPath:'/Users/demo/ChatStorage.sqlite',customDb:false}};
      return {ok:true};
    },
    probeDesktop:async()=>{
      calls.push(['probeDesktop']);
      status={source:'desktop',state:'ready',desktop:{dbPath:'/Users/demo/ChatStorage.sqlite',customDb:false}};
      return {ok:true};
    },
    chooseDesktopDb:async()=>{
      calls.push(['chooseDesktopDb']);
      status={source:'desktop',state:'disconnected',permissionDenied:false,desktop:{dbPath:'/tmp/custom.sqlite',customDb:true}};
      return {ok:true};
    },
    useDefaultDesktopDb:async()=>{
      calls.push(['useDefaultDesktopDb']);
      status={source:'desktop',state:'ready',desktop:{dbPath:'/Users/demo/ChatStorage.sqlite',customDb:false}};
      return {ok:true};
    },
    openFullDiskAccess:async()=>{calls.push(['disk']);return {ok:true};},
  });

  get('whatsapp').onclick();
  assert.equal(get('wizardWaTabs').hidden,false);
  get('wizardWaTabDesktop').onclick();
  assert.equal(get('wizardWaDesktopPane').hidden,false);
  assert.equal(get('wizardWaWebPane').hidden,true);

  await get('wizardWaDesktopConnect').onclick();
  assert.equal(get('wizardWaDesktopAccess').hidden,false);
  assert.equal(get('done').hidden,true);
  await get('wizardWaDesktopAccess').onclick();
  await get('wizardWaDesktopChoose').onclick();
  assert.equal(get('wizardWaDesktopPath').textContent,'/tmp/custom.sqlite');
  assert.equal(get('wizardWaDesktopDefault').hidden,false);

  await get('wizardWaDesktopConnect').onclick();
  assert.equal(get('done').hidden,false);
  get('wizardFinish').onclick();
  assert.deepEqual(events,['whatsapp']);
  assert.deepEqual(calls,[['setSource','desktop'],['disk'],['chooseDesktopDb'],['probeDesktop']]);
});

test('WeChat onboarding runs automatic image key step, supports retry and skip on macOS and Windows', async () => {
  for (const platform of ['darwin', 'win32']) {
    let mediaAttempts = 0;
    const mediaCalls = [];
    const { get, events } = richFixture(platform, {
      wxDiscover: async () => ({ accounts: ['账号 A'], hasRuntime: true, autoKeySupported: true, secureStorage: true }),
      wxEnvironment: async () => platform === 'darwin'
        ? ({ host: { platform: 'darwin', clientRunning: true }, sipStatus: 'disabled', macKeyFlow: 'apple-silicon' })
        : ({ host: { platform: 'win32', clientRunning: true }, windowsRuntime: { readerReady: true, keyHelperReady: true } }),
      wxAutoKey: async () => ({ ok: true, connected: true, connectionId: 'cid-1' }),
      wxMediaStatus: async () => ({ ok: true, connected: true, configured: false, verified: false }),
      wxMediaAuto: async (input) => {
        mediaCalls.push(input);
        mediaAttempts += 1;
        if (mediaAttempts === 1) {
          return { ok: false, code: 'media_no_sample', error: '请先在微信中打开一张图片' };
        }
        return { ok: true, verified: true, saved: true, url: 'data:image/png;base64,iVBORw0KGgo=' };
      },
    });
    get('wechat').onclick();
    await get('wizardDiscover').onclick();
    await get('wizardNext').onclick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await get('wizardAutoKeyBtn').onclick();
    assert.equal(get('media').hidden, false);
    assert.equal(get('wizardMediaRetry').hidden, false);
    assert.equal(get('wizardMediaSkip').hidden, false);
    assert.equal(get('done').hidden, true);
    assert.equal(mediaCalls.length, 1);

    await get('wizardMediaRetry').onclick();
    assert.equal(mediaCalls.length, 2);
    assert.equal(get('wizardMediaNext').hidden, false);
    assert.equal(get('wizardMediaSample').hidden, false);
    get('wizardMediaNext').onclick();
    assert.equal(get('done').hidden, false);
    assert.match(get('wizardDoneText').textContent, /图片解密密钥已自动配置/);
    get('wizardFinish').onclick();
    assert.deepEqual(events, ['wechat']);
  }

  let canceled = false;
  const skipFlow = richFixture('win32', {
    wxDiscover: async () => ({ accounts: ['账号 B'], hasRuntime: true, autoKeySupported: true, secureStorage: true }),
    wxAutoKey: async () => ({ ok: true, connected: true, connectionId: 'cid-2' }),
    wxMediaStatus: async () => ({ ok: true, connected: true, configured: false, verified: false }),
    wxMediaAuto: async () => ({ ok: false, code: 'media_no_hints', error: '未命中缓存' }),
    wxMediaAutoCancel: async () => { canceled = true; return { ok: true }; },
  });
  skipFlow.get('wechat').onclick();
  await skipFlow.get('wizardDiscover').onclick();
  await skipFlow.get('wizardNext').onclick();
  await skipFlow.get('wizardAutoKeyBtn').onclick();
  assert.equal(skipFlow.get('media').hidden, false);
  skipFlow.get('wizardMediaSkip').onclick();
  assert.equal(canceled, false);
  assert.equal(skipFlow.get('done').hidden, false);
  assert.match(skipFlow.get('wizardDoneText').textContent, /图片解密暂未配置/);
});
