'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const controls = [
  ['system-chrome','Google Chrome','com.google.Chrome'],
  ['system-edge','Microsoft Edge','com.microsoft.edgemac'],
  ['system-brave','Brave Browser','com.brave.Browser'],
  ['system-chromium','Chromium','org.chromium.Chromium'],
];
const modes = new Set(['auto',...controls.map(([mode])=>mode)]);
function executable(file) {
  try { fs.accessSync(file,fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
}
let defaultBrowserLookup;
function getSystemBrowser() {
  if (process.platform !== 'darwin') return null;
  if (defaultBrowserLookup && Date.now() < defaultBrowserLookup.until) return defaultBrowserLookup.browser;
  const script = `ObjC.import('AppKit');
const url=$.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString('https://web.whatsapp.com/'));
let info=null;
if (url && !url.isNil()) {const bundle=$.NSBundle.bundleWithURL(url); if (bundle && !bundle.isNil()) info={id:ObjC.unwrap(bundle.bundleIdentifier), executable:ObjC.unwrap(bundle.executablePath)};}
JSON.stringify(info);`;
  let browser = null;
  try { browser=JSON.parse(execFileSync('/usr/bin/osascript',['-l','JavaScript','-e',script],{encoding:'utf8',timeout:1800,maxBuffer:8192,stdio:['ignore','pipe','ignore']})); } catch { /* Finder/Launch Services may be unavailable under sandbox. */ }
  defaultBrowserLookup={browser,until:Date.now()+30000};
  return browser;
}
function findBrowsers({home=os.homedir(), canRun=executable, systemDefault=getSystemBrowser()} = {}) {
  const installed = controls.flatMap(([mode,label,id]) => {
    const defaultFile = systemDefault?.id === id && typeof systemDefault.executable === 'string' && path.isAbsolute(systemDefault.executable) ? systemDefault.executable : null;
    const file = [defaultFile,...['/Applications',path.join(home,'Applications')].map((base)=>path.join(base,`${label}.app`,'Contents','MacOS',label))].filter(Boolean).find(canRun);
    return file ? [{mode,label,executablePath:file,systemDefault:file === defaultFile}] : [];
  });
  return {installed,hasIncompatibleDefault:!!systemDefault?.id && !controls.some((row)=>row[2]===systemDefault.id)};
}
function browserCandidates(preference, available) {
  return preference === 'auto' ? [...available.installed].sort((a,b)=>Number(!!b.systemDefault)-Number(!!a.systemDefault)) : available.installed.filter(({mode})=>mode === preference);
}
function publicBrowserChoices(available) {
  const found = new Map(available.installed.map((browser)=>[browser.mode,browser]));
  return [{mode:'auto',label:'自动（优先兼容的系统默认浏览器）',available:true},
    ...controls.map(([mode,label])=>({mode,label:found.get(mode)?.systemDefault ? `${label}（系统默认）` : label,available:found.has(mode)}))];
}
function startupFailure(error, client, pageInfo = {}) {
  const text = typeof error === 'string' ? error : error?.message || '';
  if (/Singleton|profile.*in use|user data directory.*in use/i.test(text)) return {code:'profile_in_use',retry:false,message:'ChatsHub 的独立网页登录资料正被占用。请退出其他 ChatsHub 实例后重试。'};
  if (!client?.pupBrowser) return {code:'browser_launch_failed',retry:true,message:'浏览器进程未能启动。'};
  if (pageInfo.httpStatus >= 400 || /net::ERR_|Navigation timeout/i.test(text)) return {code:'web_page_failed',retry:true,message:'浏览器已启动，但未能载入 WhatsApp Web。请检查网络或代理。'};
  if (/timeout|exceeded|timed out/i.test(text)) return {code:'web_init_timeout',retry:true,message:'浏览器已启动，但 WhatsApp Web 登录初始化超时。'};
  return {code:'web_init_failed',retry:true,message:'浏览器已启动，但 WhatsApp Web 初始化未完成。'};
}
function browserReadError(error) {
  const message = typeof error === 'string' ? error : error?.message || '';
  return /detached\s*frame|frame.*detached|target closed|session closed|execution context was destroyed|connection closed/i.test(message)
    ? 'WhatsApp Web 会话正在重连或已关闭，请等连接就绪后重试。' : message;
}
module.exports = {browserReadError,modes,findBrowsers,browserCandidates,publicBrowserChoices,startupFailure};
