'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');

module.exports = async ({ electronPlatformName, appOutDir, packager }) => {
  if (process.env.CHATSHUB_DEVELOPER_ID === '1') return;
  if (electronPlatformName !== 'darwin' || process.platform !== 'darwin') return;
  const app = path.join(appOutDir, `${packager.appInfo.productFilename}.app`);
  const { signAsync } = require('@electron/osx-sign');
  const identity = process.env.MACOS_SIGNING_IDENTITY || '-';
  const keychain = process.env.MACOS_SIGNING_KEYCHAIN || undefined;
  // Sign nested code before signing the outer application. Keep identityValidation
  // disabled so both ad-hoc ('-') and self-signed local identities work without
  // requiring an Apple Developer trust chain or timestamp service.
  await signAsync({
    app,
    identity,
    ...(keychain ? { keychain } : {}),
    identityValidation: false,
    preAutoEntitlements: false,
    optionsForFile: () => ({ hardenedRuntime: false, timestamp: 'none' }),
  });
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], { stdio: 'inherit' });
  console.log(`[build] Verified macOS ${identity === '-' ? 'ad-hoc' : `self-signed (${identity})`} signature.`);
};
