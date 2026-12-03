'use strict';

const fs = require('node:fs');
const path = require('node:path');

function resolveSqliteBin({ platform = process.platform, env = process.env, resourcesPath = process.resourcesPath } = {}) {
  if (env.CHATSHUB_SQLITE_BIN && fs.existsSync(env.CHATSHUB_SQLITE_BIN)) {
    return env.CHATSHUB_SQLITE_BIN;
  }
  if (platform === 'darwin') return '/usr/bin/sqlite3';
  if (platform === 'win32') {
    const candidates = [
      resourcesPath ? path.join(resourcesPath, 'wechat-runtime', 'sqlite3.exe') : null,
      resourcesPath ? path.join(resourcesPath, 'sqlite3.exe') : null,
      path.join(__dirname, '..', '..', 'build', 'wechat-runtime-win', 'sqlite3.exe'),
      path.join(__dirname, '..', '..', 'build', 'sqlite3.exe'),
    ].filter(Boolean);
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {}
    }
    return 'sqlite3.exe';
  }
  return fs.existsSync('/usr/bin/sqlite3') ? '/usr/bin/sqlite3' : 'sqlite3';
}

function sqliteNullDevice(platform = process.platform) {
  return platform === 'win32' ? 'NUL' : '/dev/null';
}

function sqliteInitArgs(platform = process.platform) {
  return ['-init', sqliteNullDevice(platform)];
}

module.exports = {
  resolveSqliteBin,
  sqliteNullDevice,
  sqliteInitArgs,
  SQLITE_BIN: resolveSqliteBin(),
  SQLITE_NULL: sqliteNullDevice(),
};
