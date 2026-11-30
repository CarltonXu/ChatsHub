'use strict';

function classifyWebRoute(value) {
  try {
    const url = new URL(value);
    if (url.origin !== 'https://web.whatsapp.com' || url.username || url.password) return 'other';
    return /^\/login(?:\/|$)/.test(url.pathname) ? 'login' : 'app';
  } catch { return 'other'; }
}

// Keep the library's normal injection for the chat app. Its initialize() and
// top-frame navigation handler both call this instance's inject() method.
function installWebLoginGate(client, {active, onLogin, onHandoff, onFailure}) {
  if (typeof client.inject !== 'function') return;
  const inject = client.inject.bind(client);
  let loginSeen = false, parked = false, inFlight;
  client.inject = async (...args) => {
    if (!active()) return;
    const route = classifyWebRoute(client.pupPage?.url?.());
    if (route === 'login') {
      loginSeen = true; parked = true;
      client._injectAbort?.abort();
      onLogin();
      return;
    }
    if (route !== 'app') return;
    if (!loginSeen) return inject(...args);
    if (inFlight) return inFlight;
    if (parked) { parked = false; onHandoff(); }
    const page = client.pupPage;
    const job = (async () => {
      try {
        // The navigation callback can run before the new document is ready.
        // Wait without evaluating the private module on the login document.
        await page.waitForFunction?.(() => document.readyState === 'complete', {timeout:15000,polling:250});
        if (!active() || classifyWebRoute(page.url()) !== 'app') return;
        await inject(...args);
      } catch (error) {
        if (active() && classifyWebRoute(page.url()) === 'app') onFailure(error);
      }
    })();
    inFlight = job;
    try { await job; } finally { if (inFlight === job) inFlight = null; }
  };
}

module.exports = { classifyWebRoute, installWebLoginGate };
