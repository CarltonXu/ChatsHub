'use strict';

const socketStates = new Set(['OPENING','UNLAUNCHED','PAIRING','UNPAIRED','UNPAIRED_IDLE','CONNECTED','TIMEOUT','CONFLICT','DEPRECATED_VERSION','PROXYBLOCK','TOS_BLOCK','SMB_TOS_BLOCK','DISCONNECTED']);

// Runs inside the page. Never read DOM text, QR payload, cookies, or storage.
function probeWebPage() {
  const onLogin = /^\/login(?:\/|$)/.test(location.pathname);
  // Check element presence only; do not consume QR payloads, images or refs.
  const qrVisible = onLogin && !!document.querySelector('[data-ref] canvas, [data-testid*="qr" i] canvas, canvas[aria-label*="QR" i], img[alt*="QR" i], svg[aria-label*="QR" i]');
  return {dom:document.readyState,version:window.Debug?.VERSION,loader:typeof window.require === 'function',injected:typeof window.WWebJS !== 'undefined',qrVisible};
}
function safePageProbe(raw) {
  return {
    dom:['loading','interactive','complete'].includes(raw?.dom) ? raw.dom : null,
    version:typeof raw?.version === 'string' && /^\d+(?:\.\d+){1,5}$/.test(raw.version) && raw.version.length <= 40 ? raw.version : null,
    loader:raw?.loader === true, qrVisible:raw?.qrVisible === true,
    ...(Object.hasOwn(raw || {},'socket') ? {socket:socketStates.has(raw.socket) ? raw.socket : raw.socket ? 'UNKNOWN' : null} : {}),
    injected:raw?.injected === true,
  };
}
function webPhase(info) {
  if (!info?.browserStarted) return 'launch';
  if (info.ready) return 'ready';
  if (info.authorized) return 'sync';
  if (info.officialLogin) return 'browser-login';
  if (info.needsPairing) return 'scan';
  if (info.browserHandoff) return 'browser-handoff';
  if (!info.httpStatus || info.httpStatus >= 400 || !info.dom || info.dom === 'loading') return 'page';
  if (!info.version) return 'version';
  if (!info.socket || ['OPENING','UNLAUNCHED','PAIRING','UNKNOWN','TIMEOUT','CONFLICT','DEPRECATED_VERSION','PROXYBLOCK','TOS_BLOCK','SMB_TOS_BLOCK','DISCONNECTED'].includes(info.socket)) return 'socket';
  return info.socket === 'CONNECTED' ? 'session' : 'qr';
}
const phaseLabel = {'browser-login':'在官方网页扫码','browser-handoff':'浏览器登录后接入会话',launch:'启动浏览器',page:'载入官方网页',version:'等待网页版本对象',socket:'等待 WhatsApp 内部连接',qr:'等待生成二维码',scan:'等待手机扫码',session:'恢复已保存的网页登录资料',sync:'同步账号并初始化客户端',ready:'会话读取已就绪'};
function diagnosticsLine(info) {
  return `${phaseLabel[webPhase(info)]} · Chrome ${info.chromeVersion || '—'} · HTTP ${info.httpStatus ?? '—'} · DOM ${info.dom || '—'} · Web ${info.version || '—'} · 模块加载器 ${info.loader ? '就绪' : '未确认'} · 连接 ${info.socket || '—'} · 网页二维码 ${info.officialLogin ? info.qrVisible ? '已检测到' : '等待识别' : '不适用'} · ${info.needsPairing || info.officialLogin ? '请在浏览器扫码' : '未收到配对提示'} · 请求失败 ${info.failedRequests || 0} · 资源 HTTP 错误 ${info.httpErrors || 0} · 页面异常 ${info.jsErrors || 0}`;
}
module.exports = {probeWebPage,safePageProbe,webPhase,phaseLabel,diagnosticsLine};
