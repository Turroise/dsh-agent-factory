// lib/gate-wake.js — automatic low-price wake for a gated session in a high-price window.
//
// Optional integration with the Host `watchers` service (turn-watcher). No hard
// dependency: when the service is absent or rejects, callers stay fail-soft.
// Never sleeps, never forces (`--force`), never touches turn-resident state.

export const AUTO_WAKE_WATCH_NAME = 'cost-gate-low-price';
export const AUTO_WAKE_CANCEL_REASON = 'cost-gate-reschedule';

/** Per session+target in-flight dedupe (concurrent assemblies register once). */
const inFlight = new Map();

function routeMs(value) {
  const ms = Number(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Plan one low-price wake from a cost-gate decision.
 * Requires gated===true, price !== 'cheap', and a positive waitSeconds.
 * Uses decision.now.ms as the reference time (falls back to options.nowMs/Date.now()).
 * Returns { sessionId, targetMs, targetIso, note } or null when no wake is needed.
 */
export function planLowPriceWake(decision, options = {}) {
  try {
    if (!decision || typeof decision !== 'object') return null;
    if (decision.gated !== true) return null;
    if (decision.price === 'cheap') return null;
    const waitSeconds = Number(decision.waitSeconds);
    if (!Number.isFinite(waitSeconds) || waitSeconds <= 0) return null;
    const decisionNow = decision.now && typeof decision.now === 'object' ? routeMs(decision.now.ms) : null;
    const optNow = routeMs(options.nowMs);
    const nowMs = optNow !== null ? optNow : (decisionNow !== null ? decisionNow : Date.now());
    const targetMs = Math.round(nowMs + waitSeconds * 1000);
    if (!Number.isFinite(targetMs)) return null;
    const targetIso = new Date(targetMs).toISOString();
    const sessionId = typeof options.sessionId === 'string' && options.sessionId
      ? options.sessionId
      : (typeof decision.sessionId === 'string' ? decision.sessionId : '');
    const waitLabel = decision.nextCheap || decision.nextCheapLabel || targetIso;
    const note = `[cost-gate] 自动低价唤醒：当前 ${decision.price || 'high'} 价，等待到 ${waitLabel}（${targetIso}）后于低价窗口继续。`;
    return { sessionId, targetMs, targetIso, note };
  } catch {
    return null;
  }
}

function watcherServiceOf(ctx) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const svc = ctx.get('watchers');
      if (svc) return svc;
    }
  } catch {
    /* optional service */
  }
  try {
    return ctx && ctx.watchers ? ctx.watchers : null;
  } catch {
    return null;
  }
}

function isActiveAutoWatch(watch) {
  return Boolean(
    watch
      && watch.kind === 'time'
      && watch.name === AUTO_WAKE_WATCH_NAME
      && watch.status === 'active',
  );
}

function watchDueMs(watch) {
  if (!watch || typeof watch !== 'object') return null;
  const due = routeMs(watch.dueAt);
  if (due !== null) return due;
  if (typeof watch.target === 'string' && watch.target) {
    const parsed = Date.parse(watch.target);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function emptyResult(reason, targetIso = null) {
  return { scheduled: false, reused: false, pending: false, reason, watchId: null, targetIso };
}

/**
 * Ensure exactly one active time watch will wake this session at the next low
 * price. Never throws; returns structure:
 * { scheduled, reused, pending, reason, watchId, targetIso }
 */
export async function ensureLowPriceWake(ctx, { sessionId, decision, log, nowMs } = {}) {
  const plan = planLowPriceWake(decision, { sessionId, nowMs });
  if (!plan) return emptyResult('not-needed');
  if (!plan.sessionId) return emptyResult('no-session', plan.targetIso);
  const svc = watcherServiceOf(ctx);
  if (!svc || typeof svc.register !== 'function') return emptyResult('no-watchers', plan.targetIso);

  const key = `${plan.sessionId}\u0000${plan.targetIso}`;
  if (inFlight.has(key)) {
    return { scheduled: false, reused: false, pending: true, reason: 'in-flight', watchId: null, targetIso: plan.targetIso };
  }
  inFlight.set(key, true);
  try {
    let watches = [];
    if (typeof svc.list === 'function') {
      const listed = svc.list(plan.sessionId);
      watches = Array.isArray(listed) ? listed : [];
    }
    const activeAuto = watches.filter(isActiveAutoWatch);
    const same = activeAuto.find((watch) => {
      const due = watchDueMs(watch);
      return due === plan.targetMs || watch.target === plan.targetIso || watch.target === String(plan.targetMs);
    });
    if (same) {
      // Drop any extra/older auto watches; keep one matching active watch.
      for (const watch of activeAuto) {
        if (watch === same || !watch.id) continue;
        try {
          if (typeof svc.cancel === 'function') svc.cancel(plan.sessionId, watch.id, AUTO_WAKE_CANCEL_REASON);
        } catch {
          /* best-effort cleanup */
        }
      }
      return {
        scheduled: false,
        reused: true,
        pending: false,
        reason: 'reused',
        watchId: same.id ?? null,
        targetIso: plan.targetIso,
      };
    }
    // Remove stale active auto watches pointing at another target before registering.
    for (const watch of activeAuto) {
      if (!watch.id) continue;
      try {
        if (typeof svc.cancel === 'function') svc.cancel(plan.sessionId, watch.id, AUTO_WAKE_CANCEL_REASON);
      } catch {
        /* best-effort cleanup */
      }
    }
    const watch = await svc.register(plan.sessionId, {
      kind: 'time',
      target: plan.targetIso,
      name: AUTO_WAKE_WATCH_NAME,
      note: plan.note,
      maxFires: 1,
    });
    return {
      scheduled: true,
      reused: false,
      pending: false,
      reason: 'scheduled',
      watchId: watch && watch.id !== undefined ? watch.id : null,
      targetIso: plan.targetIso,
    };
  } catch (error) {
    try {
      if (typeof log === 'function') {
        log(`auto low-price wake failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } catch {
      /* ignore */
    }
    return {
      ...emptyResult('error', plan.targetIso),
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    inFlight.delete(key);
  }
}

export default { AUTO_WAKE_WATCH_NAME, AUTO_WAKE_CANCEL_REASON, planLowPriceWake, ensureLowPriceWake };
