'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const browsers = require('../src/whatsapp/browser-options');
const edgeDefault = {mode:'system-edge',label:'Microsoft Edge',executablePath:'/fixture/edge',systemDefault:true};
const chrome = {mode:'system-chrome',label:'Google Chrome',executablePath:'/fixture/chrome'};
const catalog = {installed:[chrome,edgeDefault]};

test('prioritizes compatible system defaults and falls back from Safari', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'chatshub-browser-'));
  try {
    const edge = path.join(dir,'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    const chromeFile = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const canRun = (file)=>[edge,chromeFile].includes(file);
    const compatible = browsers.findBrowsers({home:dir,canRun,systemDefault:{id:'com.microsoft.edgemac',executable:edge}});
    assert.deepEqual(browsers.browserCandidates('auto',compatible).map(({mode})=>mode),['system-edge','system-chrome']);
    const incompatible = browsers.findBrowsers({home:dir,canRun,systemDefault:{id:'com.apple.Safari'}});
    assert.equal(incompatible.hasIncompatibleDefault,true);
    assert.deepEqual(browsers.browserCandidates('auto',incompatible).map(({mode})=>mode),['system-chrome','system-edge']);
    assert.ok(browsers.publicBrowserChoices(compatible).every((option)=>!Object.hasOwn(option,'executablePath')));
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

async function startFixture(preference, failure, {saved=false,open=true} = {}) {
  const entry = require.resolve('../src/whatsapp/wa-service');
  const realRequire = createRequire(entry);
  const steps = [], statuses = [], logs = [], headless = [];
  let settle;
  const done = new Promise((resolve)=>{settle=resolve;});
  class Client extends EventEmitter {
    constructor(opts) {
      super(); this.opts = opts; this.authStrategy = opts.authStrategy;
      assert.equal(opts.authStrategy.settings.dataPath,'/fixture/profile/.wwebjs_auth');
      assert.equal(opts.webVersionCache.type,'none');
    }
    async inject() { if (failure === 'official-login' || failure === 'close-after-scan') {
      steps.push('library inject'); this.emit('authenticated'); this.emit('ready');
    } }
    async initialize() {
      const file = this.opts.puppeteer.executablePath;
      steps.push(`start ${file}`); headless.push(this.opts.puppeteer.headless);
      if (file === edgeDefault.executablePath && failure === 'profile') throw Error('ProcessSingleton: profile in use');
      if (file === edgeDefault.executablePath && failure === 'launch') throw Error('Failed to launch browser process');
      this.pupBrowser = new EventEmitter(); this.pupBrowser.userAgent=async()=> 'Mozilla HeadlessChrome/146.0';
      this.pupPage = new EventEmitter(); this.pupPage.setUserAgent = async (ua)=>assert.match(ua,/ Mozilla |^Mozilla Chrome\//);
      const mainFrame = {};
      this.pupPage.mainFrame = () => mainFrame;
      this.pupPage.evaluate = async () => ({dom:'complete',version:'2.3000.123',loader:true,socket:'OPENING',injected:false, private:'fixture-secret'});
      await this.authStrategy.afterBrowserInitialized();
      this.pupPage.emit('response',{status:()=>200,request:()=>({isNavigationRequest:()=>true,frame:()=>mainFrame})});
      this.pupPage.emit('pageerror',new Error('secret-page-error'));
      if (file === edgeDefault.executablePath) throw Error('Waiting failed: 30000ms exceeded');
      if (failure === 'official-login' || failure === 'close-after-scan' || failure === 'saved-session-expired') {
        let url='https://web.whatsapp.com/login/';
        this.pupPage.url=()=>url;
        this.pupPage.waitForFunction=async()=>{};
        this.pupPage.bringToFront=async()=>{steps.push('focus login');};
        if (this.opts.puppeteer.headless && failure !== 'saved-session-expired') {
          url='https://web.whatsapp.com/'; this.emit('ready'); return;
        }
        await this.inject();
        assert.equal(steps.includes('library inject'),false);
        if (failure === 'saved-session-expired') return;
        if (failure === 'close-after-scan') { this.emit('authenticated'); this.pupBrowser.emit('disconnected'); return; }
        url='https://web.whatsapp.com/';
        await this.inject();
      } else this.emit('qr','fixture-code');
    }
    async destroy() { steps.push(`close ${this.opts.puppeteer.executablePath}`); }
  }
  class LocalAuth { constructor(settings) { this.settings=settings; } }
  const context = vm.createContext({__dirname:path.dirname(entry),module:{exports:{}},setTimeout,clearTimeout,setInterval,clearInterval,process:{env:{}},console,
    require(spec) {
      if (spec === 'whatsapp-web.js') return {Client,LocalAuth};
      if (spec === 'fs') return {...fs,existsSync:(file)=>String(file).endsWith('/Default/IndexedDB') ? saved : fs.existsSync(file)};
      if (spec === './browser-options') return {...browsers,findBrowsers:()=>catalog};
      if (spec === 'http') return {createServer(){const server=new EventEmitter();server.listen=(_port,_host,cb)=>cb();server.close=(cb)=>cb();return server;}};
      if (spec === 'qrcode-terminal') return {generate(){}};
      return realRequire(spec);
    }});
  vm.runInContext(fs.readFileSync(entry,'utf8'),context);
  const service = await context.module.exports.startService({port:6140,token:'fixture',source:'web',browserPreference:preference,userDataPath:'/fixture/profile',log(line){logs.push(line);},onUpdate(info){
    statuses.push(info); if (info.state==='qr' || info.state==='ready' || (info.state==='disconnected' && info.browser.stage==='failed') || (saved && info.browser.stage==='awaiting-login')) settle();
  }});
  try {
    if (!saved) assert.deepEqual(steps,[],'cold startup must not launch a browser');
    if (open && !saved) assert.equal((await service.openWebLogin()).ok,true);
    if (open || saved) await done;
    return {steps:[...steps],statuses:[...statuses],logs:[...logs],headless:[...headless]};
  }
  finally { await service.stop(); }
}

test('automatic mode closes failed default browser page before starting installed Chrome', async () => {
  const {steps,statuses} = await startFixture('auto');
  assert.deepEqual(steps,['start /fixture/edge','close /fixture/edge','start /fixture/chrome']);
  assert.equal(statuses.at(-1).state,'qr');
  assert.equal(statuses.at(-1).browser.previousError,'web_init_timeout');
  assert.equal(statuses.at(-1).browser.fallback,true);
});
test('explicit choice does not fall back, and a profile lock is not retried', async () => {
  const explicit = await startFixture('system-edge');
  assert.deepEqual(explicit.steps,['start /fixture/edge','close /fixture/edge']);
  assert.equal(explicit.statuses.at(-1).browser.errorCode,'web_init_timeout');
  assert.equal(explicit.statuses.at(-1).browser.diagnostics.phase,'socket');
  assert.equal(explicit.statuses.at(-1).browser.diagnostics.jsErrors,1);
  assert.match(explicit.statuses.at(-1).error,/等待 WhatsApp 内部连接/);
  assert.match(explicit.logs.join('\n'),/HTTP 200.*Web 2\.3000\.123.*连接 OPENING/);
  assert.doesNotMatch(explicit.logs.join('\n'),/secret-page-error|fixture-secret|fixture-code/);
  const locked = await startFixture('auto','profile');
  assert.deepEqual(locked.steps,['start /fixture/edge','close /fixture/edge']);
  assert.equal(locked.statuses.at(-1).browser.errorCode,'profile_in_use');
});

test('automatic mode falls back even when the default browser executable cannot start', async () => {
  const {steps,statuses} = await startFixture('auto','launch');
  assert.deepEqual(steps,['start /fixture/edge','close /fixture/edge','start /fixture/chrome']);
  assert.equal(statuses.at(-1).browser.previousError,'browser_launch_failed');
});


test('login uses a visible installed browser and preserve the app-specific profile', async () => {
  const {steps,statuses,headless,logs} = await startFixture('system-chrome');
  assert.deepEqual(steps,['start /fixture/chrome']);
  assert.deepEqual(headless,[false]);
  assert.equal(statuses.at(-1).browser.visible,true);
  assert.equal(statuses.at(-1).browser.diagnostics.phase,'scan');
  assert.doesNotMatch(logs.join('\n'),/fixture-code/);
});


test('official browser login parks the client without a QR event and connects after handoff', async () => {
  const {steps,statuses,logs,headless} = await startFixture('system-chrome','official-login');
  assert.deepEqual(steps,['start /fixture/chrome','library inject','close /fixture/chrome','start /fixture/chrome']);
  assert.deepEqual(headless,[false,true]);
  assert.equal(statuses.at(-1).browser.visible,false);
  assert.ok(statuses.some((item)=>item.state==='init' && item.browser.diagnostics?.phase==='browser-login'));
  assert.ok(statuses.some((item)=>item.browser.diagnostics?.phase==='browser-handoff'));
  assert.ok(statuses.some((item)=>item.state==='authenticated'));
  assert.equal(statuses.at(-1).state,'ready');
  assert.equal(statuses.some((item)=>item.state==='qr'),false);
  assert.doesNotMatch(logs.join('\n'),/fixture-code/);
});


test('cold boot only checks prerequisites; no browser opens without an explicit action',async()=>{
  const cold=await startFixture('auto',null,{open:false});
  assert.deepEqual(cold.steps,[]);
  assert.equal(cold.statuses.at(-1).browser.stage,'awaiting-login');
});
test('saved authorization restores in the background without opening a window',async()=>{
  const saved=await startFixture('system-chrome','official-login',{saved:true});
  assert.deepEqual(saved.headless,[true]);
  assert.equal(saved.statuses.at(-1).state,'ready');
  const expired=await startFixture('system-chrome','saved-session-expired',{saved:true});
  assert.deepEqual(expired.headless,[true]);
  assert.equal(expired.statuses.at(-1).browser.stage,'awaiting-login');
});
test('closing an authorized visible window resumes a headless session and detached-frame errors are human-readable',async()=>{
  const result=await startFixture('system-chrome','close-after-scan');
  assert.deepEqual(result.headless,[false,true]);
  assert.equal(result.statuses.at(-1).state,'ready');
  assert.doesNotMatch(browsers.browserReadError(new Error("Attempted to use detached Frame 'private'")),/Frame|private/);
});
