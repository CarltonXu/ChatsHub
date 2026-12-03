'use strict';

const fs = require('node:fs/promises');
const { createReadStream, createWriteStream } = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execute = promisify(execFile);

async function createZipArchive(sourceDir, zipFile, { timeout = 120000, signal, platform = process.platform, run = execute } = {}) {
  if (platform === 'darwin') {
    await run('/usr/bin/ditto', ['-c', '-k', '--norsrc', sourceDir, zipFile], { timeout, signal });
    return;
  }
  if (platform === 'win32') {
    await run('tar.exe', ['-a', '-c', '-f', zipFile, '-C', sourceDir, '.'], { timeout, signal });
    return;
  }
  await run('zip', ['-r', '-q', zipFile, '.'], { cwd: sourceDir, timeout, signal });
}

async function verifyZipArchive(zipFile, { timeout = 120000, signal, platform = process.platform, run = execute } = {}) {
  if (platform === 'darwin' || platform === 'linux') {
    const bin = platform === 'darwin' ? '/usr/bin/unzip' : 'unzip';
    await run(bin, ['-tq', zipFile], { timeout, signal });
    return;
  }
  if (platform === 'win32') {
    await run('tar.exe', ['-tf', zipFile], { timeout, signal, maxBuffer: 16 * 1024 * 1024 });
  }
}

function parseSortKeySpec(keys = []) {
  // Supports specs like ['-k1,1n', '-k2,2'] or ['-k1,1n', '-k2,2n']
  return keys
    .filter((k) => /^-k\d+,\d+n?$/.test(k))
    .map((k) => {
      const numeric = k.endsWith('n');
      const col = Number(k.slice(2).split(',')[0]) - 1;
      return { col, numeric };
    });
}

function compareTabLines(a, b, specs) {
  const colsA = a.split('\t');
  const colsB = b.split('\t');
  for (const { col, numeric } of specs) {
    const va = colsA[col] ?? '';
    const vb = colsB[col] ?? '';
    if (numeric) {
      const na = Number(va) || 0;
      const nb = Number(vb) || 0;
      if (na !== nb) return na - nb;
    } else if (va !== vb) {
      return va < vb ? -1 : 1;
    }
  }
  return 0;
}

async function externalMergeSortTabFile(inputFile, outputFile, { staging, keys = ['-k1,1n', '-k2,2'], signal, chunkBytes = 16 * 1024 * 1024 } = {}) {
  const specs = parseSortKeySpec(keys);
  const chunkFiles = [];
  const writeChunk = async (lines) => {
    lines.sort((a, b) => compareTabLines(a, b, specs));
    const chunkPath = path.join(staging, `sort-chunk-${chunkFiles.length}.tmp`);
    await fs.writeFile(chunkPath, lines.length ? `${lines.join('\n')}\n` : '', 'utf8');
    chunkFiles.push(chunkPath);
  };

  try {
    let lines = [];
    let bytes = 0;
    const rl = readline.createInterface({ input: createReadStream(inputFile, { encoding: 'utf8' }), crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        signal?.throwIfAborted();
        lines.push(line);
        bytes += Buffer.byteLength(line) + 1;
        if (bytes >= chunkBytes) {
          await writeChunk(lines);
          lines = [];
          bytes = 0;
        }
      }
    } finally {
      rl.close();
    }
    if (lines.length || !chunkFiles.length) {
      await writeChunk(lines);
    }
    if (chunkFiles.length === 1) {
      await fs.rename(chunkFiles[0], outputFile);
      chunkFiles.length = 0;
      return;
    }

    // K-way merge of sorted chunk files
    const readers = chunkFiles.map((file) => {
      const stream = createReadStream(file, { encoding: 'utf8' });
      const iface = readline.createInterface({ input: stream, crlfDelay: Infinity });
      const iter = iface[Symbol.asyncIterator]();
      return { iter, iface, current: null, done: false };
    });
    const advance = async (reader) => {
      const next = await reader.iter.next();
      if (next.done) {
        reader.done = true;
        reader.current = null;
      } else {
        reader.current = next.value;
      }
    };
    const out = createWriteStream(outputFile, { encoding: 'utf8' });
    try {
      await Promise.all(readers.map(advance));
      while (true) {
        signal?.throwIfAborted();
        let best = null;
        for (const r of readers) {
          if (!r.done && (best === null || compareTabLines(r.current, best.current, specs) < 0)) {
            best = r;
          }
        }
        if (!best) break;
        if (!out.write(`${best.current}\n`)) {
          await new Promise((resolve) => out.once('drain', resolve));
        }
        await advance(best);
      }
      await new Promise((resolve, reject) => {
        out.end(resolve);
        out.on('error', reject);
      });
    } finally {
      for (const r of readers) r.iface.close();
      out.destroy();
    }
  } finally {
    await Promise.all(chunkFiles.map((f) => fs.unlink(f).catch(() => {})));
  }
}

async function sortTabFile(inputFile, outputFile, { staging, keys = ['-k1,1n', '-k2,2'], signal, timeout = 1800000, platform = process.platform, run = execute } = {}) {
  if (platform !== 'win32') {
    await run('/usr/bin/sort', ['-s', '-S', '32M', '--parallel', '1', '-T', staging, '-t', '\t', ...keys, '-o', outputFile, inputFile], {
      env: { ...process.env, LC_ALL: 'C' },
      signal,
      timeout,
    });
    return;
  }
  await externalMergeSortTabFile(inputFile, outputFile, { staging, keys, signal });
}

module.exports = {
  createZipArchive,
  verifyZipArchive,
  sortTabFile,
  externalMergeSortTabFile,
  compareTabLines,
  parseSortKeySpec,
};
