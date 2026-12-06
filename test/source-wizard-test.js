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
