// EXPERIMENTAL (0.0.4) — pending-wait sidecar for dsh-bridge cross-session traffic
// and the optional turnResident hold probe.
//
// Sidecar: $DSH_HOME/agent-identity/pending-bridge.json (atomic write, fail-soft)
//   { "version": 1,
//     "pending": {
//       "<sessionId>": { "sessionId", "state": "await-feedback"|"await-ack"|"await-decision",
//                        "peer": "<sessionId>", "peerRole": "sub"|"main",
//                        "action": "send"|"reply"|"escalate", "since", "updatedAt" } } }
//
// Lifecycle:
//   Lead(Main) -> Sub send            : Lead pending await-feedback(peer=Sub)
//   Sub -> Lead reply/escalate/send   : Sub  pending await-decision(peer=Lead)
//   Lead receives Sub feedback        : Lead await-feedback -> await-ack
//   Lead -> Sub verdict/acceptance    : Lead await-ack cleared; Sub await-decision cleared
//   Sub receives Lead message         : Sub await-decision cleared
//
// Hold probe: registered on optional service turnResident as probe id "dsh-bridge"
// (never imports dsh-longer-turn). Returns `wait:<peer>` while pending exists.
import fs from 'node:fs';
import path from 'node:path';
import { resolveHome } from './policy.js';
import { writeAtomic, withLock } from './fs-store.js';
import { safeGet } from './host-utils.js';

export const BRIDGE_HOLD_PROBE_ID = 'dsh-bridge';
export const BRIDGE_WAKE_SOURCE_KIND = 'dsh-bridge';
export const PENDING_STATES = ['await-feedback', 'await-ack', 'await-decision'];
// Stale-pending protection: entries untouched for longer than this are ignored/pruned,
// and apply() clears records left behind by a previous dsh web process (pid change).
export const DEFAULT_PENDING_TTL_MS = 12 * 60 * 60 * 1000;

export function resolvePendingTtlMs({ env = process.env, pendingTtlMs } = {}) {
  if (typeof pendingTtlMs === 'number' && Number.isFinite(pendingTtlMs) && pendingTtlMs > 0) return pendingTtlMs;
  const raw = Number(env?.DSH_AGENT_IDENTITY_PENDING_TTL_MS);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return DEFAULT_PENDING_TTL_MS;
}

function recordIsExpired(record, now, ttlMs) {
  if (!record || typeof record !== 'object') return true;
  const ts = Date.parse(typeof record.updatedAt === 'string' ? record.updatedAt : (typeof record.since === 'string' ? record.since : ''));
  if (!Number.isFinite(ts)) return true;
  if (ttlMs === Number.POSITIVE_INFINITY) return false;
  if (!Number.isFinite(ttlMs)) return true;
  return now - ts > ttlMs;
}

export function pendingFilePath({ env = process.env } = {}) {
  return path.join(resolveHome(env), 'pending-bridge.json');
}

export function readPendingStore({ env = process.env, now = Date.now(), pendingTtlMs } = {}) {
  const file = pendingFilePath({ env });
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const pending = raw && typeof raw === 'object' && raw.pending && typeof raw.pending === 'object' && !Array.isArray(raw.pending)
      ? raw.pending
      : {};
    const ttlMs = resolvePendingTtlMs({ env, pendingTtlMs });
    const kept = {};
    let expired = 0;
    for (const [sid, record] of Object.entries(pending)) {
      if (recordIsExpired(record, now, ttlMs)) expired += 1;
      else kept[sid] = record;
    }
    return {
      file,
      data: { version: 1, pending: kept },
      expired,
      rawPid: raw && typeof raw.pid === 'number' ? raw.pid : null,
    };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { file, data: { version: 1, pending: {} }, expired: 0, rawPid: null };
    return {
      file,
      data: { version: 1, pending: {} },
      expired: 0,
      rawPid: null,
      warning: error instanceof Error ? error.message : String(error),
      corrupt: true,
    };
  }
}

function writePendingStore({ env, data }) {
  const file = pendingFilePath({ env });
  try {
    writeAtomic(file, JSON.stringify({ version: 1, pid: process.pid, pending: data.pending ?? {} }, null, 2) + '\n');
    return { ok: true, path: file };
  } catch (error) {
    return { ok: false, path: file, error: error instanceof Error ? error.message : String(error) };
  }
}

function isSid(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function mutate({ env, fn, now, pendingTtlMs }) {
  const lockPath = `${pendingFilePath({ env })}.lock`;
  return withLock(lockPath, (acquired) => {
    if (!acquired) return { ok: false, changed: false, error: 'pending-bridge lock not acquired', pruned: 0 };
    const { data, expired } = readPendingStore({ env, now, pendingTtlMs });
    const before = JSON.stringify(data);
    const result = fn(data);
    if (JSON.stringify(data) === before && expired === 0) return { ok: true, changed: false, result, pruned: 0 };
    const written = writePendingStore({ env, data });
    return { ...written, changed: written.ok, result, pruned: expired };
  });
}

export function getPending({ env = process.env, sessionId, now = Date.now(), pendingTtlMs } = {}) {
  if (!isSid(sessionId)) return null;
  const { data } = readPendingStore({ env, now, pendingTtlMs });
  const record = data.pending[sessionId];
  return record && typeof record === 'object' ? { ...record } : null;
}

export function listPending({ env = process.env, now = Date.now(), pendingTtlMs } = {}) {
  const { data } = readPendingStore({ env, now, pendingTtlMs });
  return Object.values(data.pending).filter((record) => record && typeof record === 'object').map((record) => ({ ...record }));
}

export function setPending({ env = process.env, sessionId, state, peer, peerRole = null, action = null, now = Date.now() } = {}) {
  if (!isSid(sessionId) || !PENDING_STATES.includes(state)) return { ok: false, error: 'invalid pending arguments' };
  const at = new Date(now).toISOString();
  return mutate({
    env,
    now,
    fn: (data) => {
      const existing = data.pending[sessionId];
      const record = {
        sessionId,
        state,
        peer: isSid(peer) ? peer : (existing && isSid(existing.peer) ? existing.peer : ''),
        peerRole: peerRole === 'sub' || peerRole === 'main' ? peerRole : (existing && existing.peerRole) || null,
        action: typeof action === 'string' ? action : (existing && existing.action) || null,
        since: existing && existing.state === state && existing.peer === peer && existing.since ? existing.since : at,
        updatedAt: at,
      };
      data.pending[sessionId] = record;
      return record;
    },
  });
}

export function clearPending({ env = process.env, sessionId } = {}) {
  if (!isSid(sessionId)) return { ok: false, changed: false, error: 'sessionId is required' };
  return mutate({
    env,
    fn: (data) => {
      if (data.pending[sessionId] !== undefined) delete data.pending[sessionId];
    },
  });
}

export function clearAllPending({ env = process.env } = {}) {
  const lockPath = `${pendingFilePath({ env })}.lock`;
  return withLock(lockPath, (acquired) => {
    if (!acquired) return { ok: false, changed: false, cleared: 0, error: 'pending-bridge lock not acquired' };
    const { data } = readPendingStore({ env, pendingTtlMs: Number.POSITIVE_INFINITY });
    const count = Object.keys(data.pending).length;
    if (count === 0) return { ok: true, changed: false, cleared: 0 };
    const written = writePendingStore({ env, data: { version: 1, pending: {} } });
    return { ...written, changed: written.ok, cleared: written.ok ? count : 0 };
  });
}

/** Remove expired entries from disk (TTL fallback). Returns { ok, pruned, remaining }. */
export function pruneExpiredPending({ env = process.env, now = Date.now(), pendingTtlMs } = {}) {
  const { data, expired } = readPendingStore({ env, now, pendingTtlMs });
  if (expired === 0) return { ok: true, pruned: 0, remaining: Object.keys(data.pending).length };
  const written = writePendingStore({ env, data });
  return { ...written, pruned: written.ok ? expired : 0, remaining: Object.keys(data.pending).length };
}

/**
 * Startup/hot-reload guard: clear pending records left by a PREVIOUS process.
 * The sidecar stores the owner pid on every write; if it differs from `pid`
 * (dsh web restarted) the records are stale and are cleared. A hot reload in
 * the same process keeps them. Returns { ok, changed, cleared, reason }.
 */
export function clearStaleOnStartup({ env = process.env, pid = process.pid, now = Date.now() } = {}) {
  const file = pendingFilePath({ env });
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, changed: false, cleared: 0, reason: 'no-file' };
    const written = writePendingStore({ env, data: { version: 1, pending: {} } });
    return { ...written, changed: written.ok, cleared: 0, reason: 'corrupt' };
  }
  const rawPid = raw && typeof raw.pid === 'number' ? raw.pid : null;
  if (rawPid === pid) return { ok: true, changed: false, cleared: 0, reason: 'same-process' };
  const pending = raw && raw.pending && typeof raw.pending === 'object' && !Array.isArray(raw.pending) ? raw.pending : {};
  const cleared = Object.keys(pending).length;
  // Drop expired records too; records without a timestamp cannot be trusted after a restart.
  let valid = cleared;
  if (cleared > 0) {
    const ttlMs = resolvePendingTtlMs({ env });
    valid = Object.values(pending).filter((record) => !recordIsExpired(record, now, ttlMs)).length;
  }
  const written = writePendingStore({ env, data: { version: 1, pending: {} } });
  return {
    ...written,
    changed: written.ok,
    cleared: written.ok ? cleared : 0,
    reason: rawPid === null ? 'missing-pid' : 'pid-changed',
    expiredSkipped: cleared - valid,
  };
}

/**
 * Preferred mount-time prune (captain/architect review):
 * - remove records past the TTL (default 12h, env DSH_AGENT_IDENTITY_PENDING_TTL_MS);
 * - remove records whose session has no live agent/session, using the caller's
 *   synchronous `isLive(sessionId)` probe. When no liveness services exist the
 *   caller returns true (fail-open) so live pending records survive hot reload.
 * Never blindly clears active pending records.
 */
export function prunePendingOnStartup({ env = process.env, now = Date.now(), pendingTtlMs, isLive } = {}) {
  const ttlMs = resolvePendingTtlMs({ env, pendingTtlMs });
  const file = pendingFilePath({ env });
  return withLock(`${file}.lock`, (acquired) => {
    if (!acquired) {
      return { ok: false, changed: false, kept: 0, removed: 0, removedExpired: 0, removedDead: 0, error: 'pending-bridge lock not acquired' };
    }
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return { ok: true, changed: false, kept: 0, removed: 0, removedExpired: 0, removedDead: 0 };
      }
      return { ok: true, changed: false, kept: 0, removed: 0, removedExpired: 0, removedDead: 0, corrupt: true };
    }
    const pending = raw && raw.pending && typeof raw.pending === 'object' && !Array.isArray(raw.pending) ? raw.pending : {};
    const total = Object.keys(pending).length;
    if (total === 0) return { ok: true, changed: false, kept: 0, removed: 0, removedExpired: 0, removedDead: 0 };
    const keptPending = {};
    let removedExpired = 0;
    let removedDead = 0;
    for (const [sid, record] of Object.entries(pending)) {
      if (recordIsExpired(record, now, ttlMs)) {
        removedExpired += 1;
        continue;
      }
      let live = true;
      if (typeof isLive === 'function') {
        try {
          live = isLive(sid) !== false;
        } catch {
          live = true; // fail-open: never drop pending on probe failure
        }
      }
      if (!live) {
        removedDead += 1;
        continue;
      }
      keptPending[sid] = record;
    }
    const removed = removedExpired + removedDead;
    if (removed === 0) return { ok: true, changed: false, kept: total, removed: 0, removedExpired: 0, removedDead: 0 };
    const written = writePendingStore({ env, data: { version: 1, pending: keptPending } });
    return {
      ...written,
      changed: written.ok,
      kept: Object.keys(keptPending).length,
      removed: written.ok ? removed : 0,
      removedExpired: written.ok ? removedExpired : 0,
      removedDead: written.ok ? removedDead : 0,
    };
  });
}

/** Hold value for a session: `wait:<peer>` while pending exists, otherwise null. */
export function bridgeHoldValue({ env = process.env, sessionId, now = Date.now(), pendingTtlMs } = {}) {
  const record = getPending({ env, sessionId, now, pendingTtlMs });
  if (!record || !isSid(record.sessionId)) return null;
  return `wait:${isSid(record.peer) ? record.peer : record.state}`;
}

/**
 * Apply pending transitions for one delivered bridge message.
 * Returns { ok, changed, touched: string[] } where touched lists session ids whose
 * pending record changed (for optional turnResident.notifyHoldChanged).
 */
export function recordBridgeDelivery({ env = process.env, sender, targetSessionId, targetRole = null, action = 'send', now = Date.now() } = {}) {
  const from = sender && isSid(sender.sessionId) ? sender.sessionId : null;
  const to = isSid(targetSessionId) ? targetSessionId : null;
  const role = sender && (sender.role === 'main' || sender.role === 'sub') ? sender.role : 'external';
  if (!from || !to || from === to || role === 'external') return { ok: true, changed: false, touched: [] };
  const at = new Date(now).toISOString();
  const touched = [];
  const res = mutate({
    env,
    now,
    fn: (data) => {
      const set = (sid, patch) => {
        const existing = data.pending[sid];
        data.pending[sid] = {
          sessionId: sid,
          ...existing,
          ...patch,
          since: existing && patch.state && existing.state === patch.state && existing.peer === patch.peer ? existing.since : at,
          updatedAt: at,
        };
        touched.push(sid);
      };
      const remove = (sid) => {
        if (data.pending[sid] !== undefined) {
          delete data.pending[sid];
          touched.push(sid);
        }
      };
      if (role === 'main') {
        // Sender (Lead) side.
        const own = data.pending[from];
        if (targetRole === 'sub' || targetRole === null) {
          if (own && own.state === 'await-ack' && own.peer === to) {
            // Lead sends acceptance/verdict -> pending cleared.
            remove(from);
          } else if (!own || own.state !== 'await-ack') {
            set(from, { state: 'await-feedback', peer: to, peerRole: 'sub', action });
          }
        }
        // Receiver (Sub) side: a message from Lead clears Sub's await-decision.
        const peer = data.pending[to];
        if (peer && peer.state === 'await-decision' && peer.peer === from) remove(to);
      } else if (role === 'sub') {
        // Sender (Sub) side: report/escalation waits for a Lead decision.
        if (targetRole === 'main' || targetRole === null || action === 'reply' || action === 'escalate') {
          set(from, { state: 'await-decision', peer: to, peerRole: 'main', action });
        }
        // Receiver (Lead) side: feedback arrived -> await-ack.
        const leadPending = data.pending[to];
        if (leadPending && leadPending.state === 'await-feedback' && leadPending.peer === from) {
          set(to, { state: 'await-ack', peer: from, peerRole: 'sub' });
        }
      }
    },
  });
  return { ok: res.ok, changed: res.changed, touched: res.changed ? [...new Set(touched)] : [] };
}

/**
 * Register the `dsh-bridge` hold probe (`{ alwaysOwned: true }`) and wake source
 * (`'dsh-bridge'`, guarded with optional chaining) on the optional turnResident service.
 * Never imports dsh-longer-turn; attaches via ctx.inject when the service is not
 * ready yet. Returns { dispose(), getService(), notify(sessionId) }.
 */
export function registerBridgeHoldProbe(ctx, { env = process.env, log } = {}) {
  let disposeProbe = null;
  let disposeWake = null;
  let disposeInject = null;
  let disposed = false;
  let service = null;
  const attach = (targetCtx) => {
    const svc = safeGet(targetCtx, 'turnResident') || safeGet(ctx, 'turnResident');
    if (!svc || typeof svc.registerHoldProbe !== 'function') return false;
    if (service === svc && disposeProbe !== null) return true;
    service = svc;
    try {
      const disposer = svc.registerHoldProbe(BRIDGE_HOLD_PROBE_ID, (payload) => {
        if (disposed) return null;
        // Never promote a standby/short turn: only act inside an already-resident or
        // forced long turn, and never while draining/finishing.
        const state = payload && payload.state ? payload.state : null;
        if (!state) return null;
        if (state.turnResident !== true && state.turnForced !== true) return null;
        if (state.draining === true) return null;
        const sid = payload?.sessionId
          || state.sessionId
          || payload?.session?.header?.id
          || payload?.session?.id
          || payload?.agent?.session?.id
          || payload?.agent?.session?.header?.id
          || '';
        if (!sid) return null;
        return bridgeHoldValue({ env, sessionId: sid });
      }, { alwaysOwned: true });
      if (typeof disposer === 'function') disposeProbe = disposer;
      if (typeof svc.registerWakeSource === 'function') {
        try {
          const wakeDisposer = svc.registerWakeSource(BRIDGE_WAKE_SOURCE_KIND);
          if (typeof wakeDisposer === 'function') disposeWake = wakeDisposer;
        } catch (wakeError) {
          try { log?.(`dsh-bridge wake source registration failed: ${wakeError instanceof Error ? wakeError.message : String(wakeError)}`); } catch { /* ignore */ }
        }
      }
      return true;
    } catch (error) {
      try { log?.(`dsh-bridge hold probe registration failed: ${error instanceof Error ? error.message : String(error)}`); } catch { /* ignore */ }
      return false;
    }
  };
  const attached = attach(ctx);
  if (!attached) {
    try {
      if (ctx && typeof ctx.inject === 'function') {
        const unmount = ctx.inject(['turnResident'], (runtimeCtx) => {
          if (!disposed) attach(runtimeCtx);
        });
        if (typeof unmount === 'function') disposeInject = unmount;
      }
    } catch {
      /* optional service */
    }
  }
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const fn of [disposeWake, disposeProbe, disposeInject]) {
        try {
          if (typeof fn === 'function') fn();
        } catch {
          /* ignore */
        }
      }
      disposeWake = null;
      disposeProbe = null;
      disposeInject = null;
    },
    getService: () => service,
    notify(sessionId) {
      try {
        if (service && typeof service.notifyHoldChanged === 'function') service.notifyHoldChanged(sessionId);
      } catch {
        /* optional */
      }
    },
  };
}

export default {
  BRIDGE_HOLD_PROBE_ID,
  BRIDGE_WAKE_SOURCE_KIND,
  PENDING_STATES,
  pendingFilePath,
  readPendingStore,
  getPending,
  listPending,
  setPending,
  clearPending,
  clearAllPending,
  pruneExpiredPending,
  clearStaleOnStartup,
  prunePendingOnStartup,
  resolvePendingTtlMs,
  DEFAULT_PENDING_TTL_MS,
  bridgeHoldValue,
  recordBridgeDelivery,
  registerBridgeHoldProbe,
};
