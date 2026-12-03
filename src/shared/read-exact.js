'use strict';

/**
 * Read up to `size` bytes from `handle` at `position`, looping on short reads.
 * Returns `null` when EOF is reached before `size` bytes unless `allowShort` is true.
 */
async function readExact(handle, size, { position = 0, allowShort = false } = {}) {
  const buffer = Buffer.alloc(size);
  let total = 0;
  while (total < size) {
    const { bytesRead } = await handle.read(buffer, total, size - total, position + total);
    if (!bytesRead) return allowShort ? buffer.subarray(0, total) : null;
    total += bytesRead;
  }
  return buffer;
}

module.exports = { readExact };
