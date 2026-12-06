'use strict';

const SOURCE_VIEW_KEY = 'chatshub.source-view.v1';
const sourceProviders = ['whatsapp', 'wechat'];
function sourcePermissionDenied(provider,status){
  return status?.permissionDenied===true&&(provider==='wechat'||status.source==='desktop');
}
function sourceStartupState(provider, status) {
  if (!status) return 'unknown';
  if (provider === 'wechat') {
    if (status.connected) return 'ready';
    if (status.restoreQueued || status.restoreState === 'connecting') return 'pending';
    return 'unavailable';
  }
  if (status.state === 'ready') return 'ready';
  if (status.startFailure || ['disconnected','auth_failure','qr'].includes(status.state) || status.browser?.stage === 'awaiting-login') return 'unavailable';
  return status.savedSource && ['init','authenticated'].includes(status.state) ? 'pending' : 'unavailable';
}
function decideSourceStartup({ whatsapp, wechat, preferences = {}, wait = true }) {
  if (wait && (!whatsapp || !wechat)) return null;
  const states = { whatsapp:sourceStartupState('whatsapp',whatsapp), wechat:sourceStartupState('wechat',wechat) };
  const configured = preferences.configured || wechat?.saved || (whatsapp?.source === 'desktop' && whatsapp.savedSource) || sourceProviders.some(p=>states[p]==='ready');
  if (!configured && !preferences.onboardingDismissed && whatsapp && wechat) {
    if (states.whatsapp === 'pending') return null;
    return { page:'setup' };
  }
  const preferred = sourceProviders.includes(preferences.preferred) ? preferences.preferred : null;
  const available = sourceProviders.find(p=>states[p]==='ready');
  const pending = sourceProviders.find(p=>states[p]==='pending');
  if(preferred&&sourcePermissionDenied(preferred,preferred==='wechat'?wechat:whatsapp))return {page:'chats',provider:preferred};
  if (preferred && (states[preferred]==='ready' || states[preferred]==='pending')) return { page:'chats', provider:preferred };
  const provider = available || pending || preferred || (wechat?.saved ? 'wechat' : 'whatsapp');
  return { page:'chats', provider, fallbackFrom: preferred && available && provider!==preferred ? preferred : null };
}
function readSourceView(storage) {
  try {
    const parsed=JSON.parse(storage.getItem(SOURCE_VIEW_KEY)||'{}');
    return { configured:parsed?.configured===true, onboardingDismissed:parsed?.onboardingDismissed===true, preferred:sourceProviders.includes(parsed?.preferred)?parsed.preferred:null };
  } catch { return {configured:false,onboardingDismissed:false,preferred:null}; }
}

if (typeof module !== 'undefined') module.exports = { sourcePermissionDenied, sourceStartupState, decideSourceStartup, readSourceView };
