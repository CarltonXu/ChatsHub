'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');

module.exports = async ({ electronPlatformName, appOutDir, packager }) => {
  if (process.env.CHATSHUB_DEVELOPER_ID==='1') return;
  if (electronPlatformName !== 'darwin' || process.platform !== 'darwin') return;
  const app = path.join(appOutDir, `${packager.appInfo.productFilename}.app`);
  const { signAsync } = require('@electron/osx-sign');
  // Sign nested code before signing the outer application. No keychain or
  // timestamp service is needed; keep the current runtime policy unchanged.
  await signAsync({
    app,
    identity: '-',
    identityValidation: false,
    preAutoEntitlements: false,
    optionsForFile: () => ({ hardenedRuntime: false, timestamp: 'none' }),
  });
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], { stdio: 'inherit' });
  console.log('[build] Verified macOS ad-hoc signature.');
};
