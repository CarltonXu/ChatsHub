'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');

async function resolveFfmpegBin({ platform = process.platform, env = process.env, resourcesPath = process.resourcesPath } = {}) {
  if (env.FFMPEG_PATH) {
    try { await fs.access(env.FFMPEG_PATH, platform === 'win32' ? constants.F_OK : constants.X_OK); return env.FFMPEG_PATH; } catch {}
  }
  if (platform === 'win32') {
    const pathEntries = (env.PATH || '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, 'ffmpeg.exe'));
    const candidates = [
      resourcesPath ? path.join(resourcesPath, 'wechat-runtime', 'ffmpeg.exe') : null,
      resourcesPath ? path.join(resourcesPath, 'ffmpeg.exe') : null,
      ...pathEntries,
    ].filter(Boolean);
    for (const file of candidates) {
      try { await fs.access(file, constants.F_OK); return file; } catch {}
    }
    return null;
  }
  for (const file of ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']) {
    try { await fs.access(file, constants.X_OK); return file; } catch {}
  }
  return null;
}

module.exports = { resolveFfmpegBin };
