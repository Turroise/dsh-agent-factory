// lib/fs-store.js — shared atomic file writes, directory locking, and simple log rotation.
// Used by sidecar stores (registry.json, links.json, pending-bridge.json, delivery-dedup.json,
// prompts-install, delegation.log) so concurrent Host/CLI processes never corrupt or silently
// clobber each other's writes.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_LOCK_TIMEOUT_MS = 1500;
export const DEFAULT_LOCK_STALE_MS = 10_000;
export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* ignore */
  }
}

export function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* best-effort */
  }
}

/**
 * Atomically write UTF-8 text or Buffer to `file` via temp file + rename.
 * Preserves existing file mode when `mode` is omitted; cleans up temp file on error.
 */
export function writeAtomic(file, data, { mode } = {}) {
  ensureDir(path.dirname(file));
  let fileMode = mode;
  if (fileMode === undefined) {
    try {
      fileMode = fs.statSync(file).mode & 0o777;
    } catch {
      fileMode = 0o644;
    }
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, data, { mode: fileMode });
    if (mode !== undefined) {
      try {
        fs.chmodSync(tmp, mode);
      } catch {
        /* ignore */
      }
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw error;
  }
}

/**
 * Acquire a cooperative mkdir lock around `fn(acquired)`.
 * Recovers stale locks older than `staleMs`. Never throws when lock acquisition times out;
 * callers receive `acquired === false` and must skip mutating instead of clobbering.
 */
export function withLock(
  lockPath,
  fn,
  { timeoutMs = DEFAULT_LOCK_TIMEOUT_MS, staleMs = DEFAULT_LOCK_STALE_MS, retryMs = 25 } = {},
) {
  ensureDir(path.dirname(lockPath));
  const start = Date.now();
  let acquired = false;
  while (Date.now() - start < timeoutMs) {
    try {
      fs.mkdirSync(lockPath);
      acquired = true;
      break;
    } catch (error) {
      if (error && error.code !== 'EEXIST') break;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          try {
            fs.rmdirSync(lockPath);
          } catch {
            /* another process removed or took it */
          }
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(retryMs);
    }
  }
  try {
    return fn(acquired);
  } finally {
    if (acquired) {
      try {
        fs.rmdirSync(lockPath);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Rotate a single append-only log file to `<file>.1` once it reaches `maxBytes`.
 * Best-effort and never throws.
 */
export function rotateLogIfLarge(file, { maxBytes = DEFAULT_LOG_MAX_BYTES } = {}) {
  if (typeof file !== 'string' || file === '' || !Number.isFinite(maxBytes) || maxBytes <= 0) return false;
  try {
    const stat = fs.statSync(file);
    if (stat.size < maxBytes) return false;
    const backup = `${file}.1`;
    try {
      fs.rmSync(backup, { force: true });
    } catch {
      /* ignore */
    }
    fs.renameSync(file, backup);
    return true;
  } catch {
    return false;
  }
}

export default {
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOG_MAX_BYTES,
  ensureDir,
  writeAtomic,
  withLock,
  rotateLogIfLarge,
};
