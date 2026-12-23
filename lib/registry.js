// Sidecar registry store (registry.json, pending-creates.json) and the identity service.
// Atomic writes + directory lock + fail-soft logging; manual/global overrides trigger recompute
// and change listeners so the host can update dynamic prompt sections immediately.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveIdentity, defaultNameFor } from './identity.js';

const stores = new Map();

function iso(now) {
  return new Date(now ?? Date.now()).toISOString();
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* ignore */
  }
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* ignore */
  }
}

function writeAtomic(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function withLock(lockPath, fn, { timeoutMs = 1500, staleMs = 10000 } = {}) {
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
            /* another process holds it */
          }
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(25);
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

function realDirSafe(value) {
  try {
    return fs.realpathSync(value);
  } catch {
    return value ? path.resolve(value) : null;
  }
}

export function createRegistryStore({ home, log } = {}) {
  if (typeof home !== 'string' || home === '') throw new Error('home is required');
  if (stores.has(home)) return stores.get(home);

  const registryPath = path.join(home, 'registry.json');
  const pendingPath = path.join(home, 'pending-creates.json');
  const registryLock = `${registryPath}.lock`;
  const pendingLock = `${pendingPath}.lock`;
  const logDir = path.join(home, 'logs');
  const listeners = new Set();
  let revision = 0;

  const warn = (message, error) => {
    const detail = error ? ` — ${error instanceof Error ? error.message : String(error)}` : '';
    try {
      ensureDir(logDir);
      fs.appendFileSync(path.join(logDir, 'identity.log'), `${iso()} registry: ${message}${detail}\n`);
    } catch {
      /* ignore */
    }
    try {
      log?.(`registry: ${message}${detail}`);
    } catch {
      /* ignore */
    }
  };

  const emptyRegistry = () => ({ version: 1, sessions: {}, pendingCreates: [] });
  const emptyPending = () => ({ version: 1, pending: [], bridgeSessions: {} });

  function readRegistry() {
    try {
      const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
        return {
          version: 1,
          sessions: parsed.sessions,
          pendingCreates: Array.isArray(parsed.pendingCreates) ? parsed.pendingCreates : [],
        };
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') warn('registry read failed; using empty state', error);
    }
    return emptyRegistry();
  }

  function writeRegistry(reg) {
    writeAtomic(registryPath, `${JSON.stringify(reg, null, 2)}\n`);
  }

  function readPending() {
    try {
      const parsed = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          version: 1,
          pending: Array.isArray(parsed.pending) ? parsed.pending : [],
          bridgeSessions: parsed.bridgeSessions && typeof parsed.bridgeSessions === 'object' ? parsed.bridgeSessions : {},
        };
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') warn('pending read failed; using empty state', error);
    }
    return emptyPending();
  }

  function writePending(pending) {
    writeAtomic(pendingPath, `${JSON.stringify(pending, null, 2)}\n`);
  }

  const store = {
    home,
    registryPath,
    pendingPath,

    snapshot() {
      return readRegistry();
    },

    getEntry(sessionId) {
      if (!sessionId) return null;
      const reg = readRegistry();
      return reg.sessions[sessionId] ?? null;
    },

    listEntries() {
      const reg = readRegistry();
      return Object.values(reg.sessions);
    },

    update(mutator) {
      return withLock(registryLock, (acquired) => {
        if (!acquired) warn('registry lock not acquired; writing anyway');
        const reg = readRegistry();
        const result = mutator(reg);
        try {
          writeRegistry(reg);
        } catch (error) {
          warn('registry write failed', error);
        }
        return result;
      });
    },

    getRevision() {
      return revision;
    },

    bumpRevision() {
      revision += 1;
      return revision;
    },

    isBridge(sessionId) {
      if (!sessionId) return false;
      const pending = readPending();
      return Boolean(pending.bridgeSessions[sessionId]);
    },

    getBridgeInfo(sessionId) {
      if (!sessionId) return null;
      const pending = readPending();
      return pending.bridgeSessions[sessionId] ?? null;
    },

    markBridge(sessionId, info = {}) {
      if (!sessionId) return false;
      return withLock(pendingLock, () => {
        const pending = readPending();
        pending.bridgeSessions[sessionId] = {
          cwd: typeof info.cwd === 'string' ? info.cwd : '',
          preset: typeof info.preset === 'string' ? info.preset : '',
          at: iso(info.at ?? Date.now()),
          role: info.role === 'main' ? 'main' : 'sub',
        };
        try {
          writePending(pending);
          return true;
        } catch (error) {
          warn('pending write failed (markBridge)', error);
          return false;
        }
      });
    },

    addPendingCreate({ cwd = '', preset = '' } = {}) {
      return withLock(pendingLock, () => {
        const pending = readPending();
        const item = {
          cwd: String(cwd),
          preset: String(preset),
          at: iso(),
          token: crypto.randomUUID(),
        };
        pending.pending.push(item);
        try {
          writePending(pending);
        } catch (error) {
          warn('pending write failed (addPendingCreate)', error);
        }
        return item;
      });
    },

    consumePendingCreate(cwd) {
      if (!cwd) return false;
      const target = realDirSafe(cwd);
      return withLock(pendingLock, () => {
        const pending = readPending();
        if (pending.pending.length === 0) return false;
        const remaining = [];
        let matched = false;
        for (const item of pending.pending) {
          const itemCwd = realDirSafe(item.cwd);
          const age = Date.now() - Date.parse(item.at || 0);
          if (!matched && itemCwd === target && age >= 0 && age < 15 * 60 * 1000) {
            matched = true;
            continue;
          }
          remaining.push(item);
        }
        if (matched) {
          pending.pending = remaining;
          try {
            writePending(pending);
          } catch (error) {
            warn('pending write failed (consumePendingCreate)', error);
          }
        }
        return matched;
      });
    },

    onChange(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    notify(payload) {
      for (const listener of [...listeners]) {
        try {
          listener(payload);
        } catch (error) {
          warn('change listener failed', error);
        }
      }
    },

    log: warn,
  };
  stores.set(home, store);
  return store;
}

function entryFingerprint(entry) {
  if (!entry) return '';
  return JSON.stringify([
    entry.role,
    entry.level,
    entry.source,
    entry.identity,
    entry.name,
    entry.managed,
    entry.manual ?? null,
    entry.origin ?? null,
    entry.delegationDepth ?? 0,
    entry.parentSession ?? null,
    entry.cwd ?? null,
    entry.projectRoot ?? null,
    entry.createdBy ?? null,
  ]);
}

function createdByOfEntry(entry) {
  if (!entry) return 'user';
  if (entry.createdBy === 'dsh-bridge' || entry.createdBy === 'bridge') return 'dsh-bridge';
  if (entry.createdBy === 'user') return 'user';
  return entry.source === 'bridge' ? 'dsh-bridge' : 'user';
}

function headerFromEntry(entry) {
  if (!entry) return null;
  // A session once classified as unknown (missing header) must stay unknown until observed again.
  if (entry.source === 'unknown' && entry.origin === undefined) return null;
  if (entry.role === 'unknown' && entry.origin === undefined && entry.source !== 'inherit') return null;
  return {
    origin: entry.origin,
    delegationDepth: entry.delegationDepth,
    parentSession: entry.parentSession,
    cwd: entry.cwd,
  };
}

export function createIdentityService({ home, policy = {}, log } = {}) {
  const store = createRegistryStore({ home, log });
  const getPolicy = typeof policy === 'function' ? policy : () => policy;
  const parentCache = new Map();

  function currentPolicy() {
    try {
      return getPolicy() ?? {};
    } catch {
      return {};
    }
  }

  function manualOf(entry) {
    return entry && entry.manual && typeof entry.manual === 'object' ? entry.manual : null;
  }

  function parentIdentity(parentSession) {
    if (!parentSession) return null;
    const cached = parentCache.get(parentSession);
    if (cached) return cached;
    const entry = store.getEntry(parentSession);
    if (entry && (entry.role === 'main' || entry.role === 'sub')) return entry;
    return null;
  }

  function isBridgeFor(sessionId, entry) {
    if (store.isBridge(sessionId)) return true;
    if (entry && (entry.source === 'bridge' || entry.createdBy === 'dsh-bridge')) return true;
    return false;
  }

  function buildEntry(sessionId, input, existing) {
    const bridge = input.bridge === true || isBridgeFor(sessionId, existing);
    const header = input.header !== undefined ? input.header : headerFromEntry(existing);
    const cwd = input.cwd ?? header?.cwd ?? existing?.cwd;
    const parentSid = header?.parentSession ?? existing?.parentSession;
    const parent = parentSid ? parentIdentity(parentSid) : null;
    const effective = resolveIdentity(
      {
        sessionId,
        header,
        cwd,
        createdBy: input.createdBy,
        manual: manualOf(existing),
        bridge,
        parent,
      },
      currentPolicy(),
    );
    const now = iso();
    const entry = {
      sessionId,
      role: effective.role,
      level: effective.level,
      source: effective.source,
      createdBy: effective.createdBy === 'dsh-bridge' ? 'dsh-bridge' : 'user',
      identity: effective.identity,
      name: effective.name,
      manual: existing?.manual ?? null,
      managed: effective.managed,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    if (effective.origin !== undefined) entry.origin = effective.origin;
    if (effective.delegationDepth !== undefined) entry.delegationDepth = effective.delegationDepth;
    if (effective.parentSession !== undefined) entry.parentSession = effective.parentSession;
    if (effective.cwd !== undefined) entry.cwd = effective.cwd;
    if (effective.projectRoot !== undefined && effective.projectRoot !== null) entry.projectRoot = effective.projectRoot;
    return entry;
  }

  function writeEntry(entry, { forceNotify = false } = {}) {
    const existing = store.getEntry(entry.sessionId);
    const prevFp = entryFingerprint(existing);
    const nextFp = entryFingerprint(entry);
    store.update((reg) => {
      reg.sessions[entry.sessionId] = entry;
    });
    if (prevFp !== nextFp || forceNotify) {
      store.bumpRevision();
      store.notify({ sessionId: entry.sessionId, effective: entry, revision: store.getRevision() });
    }
    return entry;
  }

  function observe({ sessionId, header, cwd, createdBy } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    const existing = store.getEntry(sessionId);
    // Reconcile a CLI-created session intent when a matching cwd shows up shortly after.
    const reconcileCwd = cwd ?? header?.cwd ?? existing?.cwd;
    if (!isBridgeFor(sessionId, existing) && reconcileCwd) {
      if (store.consumePendingCreate(reconcileCwd)) store.markBridge(sessionId, { cwd: reconcileCwd, role: 'sub' });
    }
    const entry = buildEntry(sessionId, { header, cwd, createdBy }, existing);
    return writeEntry(entry);
  }

  function recompute(sessionId) {
    const existing = store.getEntry(sessionId);
    if (!existing) return null;
    const entry = buildEntry(sessionId, {}, existing);
    return writeEntry(entry);
  }

  function refresh() {
    const entries = store.listEntries();
    for (const existing of entries) recompute(existing.sessionId);
  }

  function markBridge(sessionId, info = {}) {
    store.markBridge(sessionId, info);
    return observe({ sessionId, cwd: info.cwd, header: undefined });
  }

  function buildStatus(entry) {
    if (!entry) return null;
    const policy = currentPolicy();
    const globalOverride = policy?.identity?.globalOverride ?? null;
    const manual = entry.manual && typeof entry.manual === 'object' ? entry.manual : null;
    const badge = globalOverride && typeof globalOverride === 'object'
      ? 'global'
      : manual ? 'manual' : 'auto';
    const revision = store.getRevision();
    return {
      sessionId: entry.sessionId,
      effective: {
        role: entry.role,
        level: entry.level,
        identity: entry.identity,
        name: entry.name,
        source: entry.source,
        createdBy: createdByOfEntry(entry),
      },
      runtime: {
        origin: entry.origin ?? null,
        delegationDepth: entry.delegationDepth ?? 0,
        parentSession: entry.parentSession ?? null,
      },
      manual,
      globalOverride,
      managed: entry.managed === true,
      badge,
      revision,
      updatedAt: entry.updatedAt,
    };
  }

  function status(sessionId) {
    return buildStatus(store.getEntry(sessionId));
  }

  function list() {
    return store.listEntries();
  }

  function cleanManualPatch(patch = {}) {
    const out = {};
    if (patch.role !== undefined) {
      if (patch.role !== 'main' && patch.role !== 'sub') throw new Error('invalid role');
      out.role = patch.role;
    }
    if (patch.level !== undefined) {
      if (patch.level !== 'project' && patch.level !== 'task') throw new Error('invalid level');
      out.level = patch.level;
    }
    if (patch.name !== undefined) {
      if (typeof patch.name !== 'string' || patch.name.trim() === '' || patch.name.length > 80) {
        throw new Error('invalid name');
      }
      out.name = patch.name.trim();
    }
    if (patch.identity !== undefined) {
      if (patch.identity !== 'Lead' && patch.identity !== 'Member') throw new Error('invalid identity');
      out.identity = patch.identity;
    }
    return out;
  }

  function override(sessionId, patch = {}, { by = 'ui' } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('sessionId is required');
    let existing = store.getEntry(sessionId);
    if (!existing) existing = observe({ sessionId });
    let manual;
    if (patch.clear === true) {
      manual = null;
    } else {
      const clean = cleanManualPatch(patch);
      const base = existing?.manual && typeof existing.manual === 'object' ? existing.manual : null;
      const merged = { ...(base ?? {}), ...clean };
      if (Object.keys(merged).filter((k) => ['role', 'level', 'name', 'identity'].includes(k)).length === 0) {
        manual = null;
      } else {
        manual = {
          ...merged,
          updatedAt: iso(),
          by: typeof by === 'string' && by !== '' ? by : 'ui',
        };
      }
    }
    const staged = { ...(existing ?? { sessionId }), manual };
    const entry = buildEntry(sessionId, {}, staged);
    entry.manual = manual;
    entry.createdAt = existing?.createdAt ?? entry.createdAt;
    writeEntry(entry);
    return buildStatus(entry);
  }

  function prune({ days, keep = [] } = {}) {
    const retention = Number(days);
    if (!Number.isFinite(retention) || retention <= 0) return 0;
    const cutoff = Date.now() - retention * 24 * 60 * 60 * 1000;
    const keepSet = new Set(keep);
    let removed = 0;
    store.update((reg) => {
      for (const [sid, entry] of Object.entries(reg.sessions)) {
        if (keepSet.has(sid)) continue;
        if (entry && entry.manual) continue;
        const ts = Date.parse(entry?.updatedAt || 0);
        if (Number.isFinite(ts) && ts < cutoff) {
          delete reg.sessions[sid];
          removed += 1;
        }
      }
    });
    return removed;
  }

  return {
    home,
    store,
    observe,
    recompute,
    refresh,
    markBridge,
    status,
    list,
    override,
    prune,
    onChange: (fn) => store.onChange(fn),
    getRevision: () => store.getRevision(),
    getEntry: (sid) => store.getEntry(sid),
    defaultNameFor,
  };
}

export { entryFingerprint, headerFromEntry };
export default { createRegistryStore, createIdentityService };
