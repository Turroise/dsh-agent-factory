// lib/long-turn.js — integration with dsh-longer-turn (turn-resident).
//
// Goals (t10):
//   1. Cost-gate trigger must NOT end a main agent's resident long turn. The
//      old cost-gate guidance ("立刻结束本回合") would trigger finish-reminders
//      and eventually fail-open/end the long turn, burning extra model calls.
//   2. While a gated long turn is in a soft/hard (non-cheap) window, a
//      `turnResident.registerHoldProbe('cost-gate', ...)` hold keeps the long
//      turn parked with ZERO model requests; when the cheap window begins the
//      probe clears and turn-resident wakes the SAME turn (holds-gone recheck).
//      The probe never promotes a standby turn (only acts when state.turnResident
//      or state.turnForced is already true), so ordinary short turns keep their
//      native single-step behavior.
//   3. Sentinel / watcher wakes are delivered by dsh-longer-turn's watcher via
//      turnResident.deliverEvent into the parked same turn (verified in tests).
//      This module only observes status to render long-turn-safe guidance and
//      env (DSH_AGENT_LONG_TURN).
//
// All hooks are fail-soft: if dsh-longer-turn is not installed/active, every
// helper reports unavailable/off and the plugin behaves as before.

import { loadPolicy } from './policy.js';
import { gateDecision, isLocalProvider } from './gate.js';
import { identityForSession } from './metered-strip.js';

export const LONG_TURN_PROBE_ID = 'cost-gate';
export const LONG_TURN_ENV_KEY = 'DSH_AGENT_LONG_TURN';

function serviceOf(ctx, key) {
  if (!ctx) return null;
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(key);
      if (value !== undefined && value !== null) return value;
    }
  } catch {
    /* service not ready */
  }
  try {
    return ctx[key] ?? null;
  } catch {
    return null;
  }
}

export function getTurnResident(ctx) {
  return serviceOf(ctx, 'turnResident');
}

function routeOf(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.provider !== 'string' || value.provider.length === 0) return null;
  return { provider: value.provider, model: typeof value.model === 'string' ? value.model : '' };
}

/** Route of one agent (live model.current() first, then request header, then options). */
export function routeOfAgent(agent) {
  try {
    const model = agent && agent.model;
    if (model && typeof model.current === 'function') {
      const live = routeOf(model.current());
      if (live) return live;
    }
  } catch {
    /* best-effort */
  }
  try {
    const session = agent && agent.session;
    const header = session && typeof session.requestHeader === 'function' ? session.requestHeader() : null;
    const cfg = header && header.config ? header.config : null;
    const fromHeader = routeOf(cfg);
    if (fromHeader) return fromHeader;
  } catch {
    /* best-effort */
  }
  try {
    const opts = agent && agent.options;
    const fromOpts = routeOf(opts);
    if (fromOpts) return fromOpts;
  } catch {
    /* best-effort */
  }
  return { provider: '', model: '' };
}

/**
 * True when a turnResident status/state object describes a resident long turn
 * (not standby, not off/disabled).
 */
export function isResidentLongTurn(value) {
  if (value === true || value === 'resident') return true;
  if (!value || typeof value !== 'object') return false;
  if (value.effectiveEnabled === false) return false;
  if (value.enabled === false && value.turnForced !== true) return false;
  if (value.resident === true) return true;
  if (value.turnResident === true || value.turnForced === true) return true;
  const phase = typeof value.phase === 'string' ? value.phase : '';
  if (phase === 'active' || phase === 'parked' || phase === 'finalizing' || phase === 'draining') return true;
  if (value.turnAuto === true) return true;
  return false;
}

/**
 * Normalized long-turn status for one session. Never throws.
 * label: 'resident' | 'auto' (enabled main session in standby) | 'off'
 */
export function longTurnStatus(ctx, sessionId) {
  return longTurnStatusWithService(getTurnResident(ctx), sessionId);
}

/** Normalized long-turn status using an explicit turnResident service (may be null). */
export function longTurnStatusWithService(svc, sessionId) {
  const empty = { available: false, resident: false, label: 'off', mode: 'off', phase: 'off', mainSession: false, effectiveEnabled: false };
  if (!svc || typeof svc.status !== 'function' || typeof sessionId !== 'string' || sessionId === '') return empty;
  let st = null;
  try {
    st = svc.status(sessionId);
  } catch {
    return { ...empty, available: true };
  }
  if (!st || typeof st !== 'object') return { ...empty, available: true };
  const mainSession = st.mainSession !== false;
  const effectiveEnabled = st.effectiveEnabled !== undefined
    ? st.effectiveEnabled === true
    : (st.enabled !== false && mainSession);
  const resident = effectiveEnabled && mainSession && isResidentLongTurn(st);
  const label = resident ? 'resident' : (effectiveEnabled && mainSession ? 'auto' : 'off');
  return {
    available: true,
    resident,
    label,
    mode: typeof st.mode === 'string' ? st.mode : 'off',
    phase: typeof st.phase === 'string' ? st.phase : 'off',
    mainSession,
    effectiveEnabled,
    enabled: st.enabled === true,
    turn: st.turn ?? null,
    waiting: st.waiting === true,
    pendingHolds: Array.isArray(st.pendingHolds) ? [...st.pendingHolds] : [],
    finishReminderCount: st.finishReminderCount ?? 0,
  };
}

/** 'resident' | 'auto' | 'off' (for DSH_AGENT_LONG_TURN and scripts). */
export function longTurnLabelFor(ctx, sessionId) {
  try {
    return longTurnStatus(ctx, sessionId).label;
  } catch {
    return 'off';
  }
}

/**
 * Cost-gate hold probe decision for one payload ({agent, sessionId, state}).
 * Returns 'hard' | 'soft' | false. Exported for unit tests.
 */
export function costGateHoldValue(payload, options = {}) {
  try {
    const env = options.env || process.env;
    const state = payload && payload.state ? payload.state : null;
    // Never promote a standby turn: only act inside an already-resident/forced
    // long turn (stdby native pass-through must keep zero overhead).
    if (!state) return false;
    if (state.turnResident !== true && state.turnForced !== true) return false;
    if (state.draining === true) return false;
    const agent = payload && payload.agent ? payload.agent : null;
    if (!agent) return false;
    const sessionId = payload.sessionId || (agent.session && agent.session.id) || (agent.session && agent.session.header && agent.session.header.id) || state.sessionId || '';
    let policy = null;
    try {
      policy = options.getPolicy ? options.getPolicy(agent) : null;
    } catch {
      policy = null;
    }
    if (!policy) policy = loadPolicy({ env });
    let identity = null;
    try {
      identity = options.getIdentity ? options.getIdentity(agent) : null;
    } catch {
      identity = null;
    }
    if (!identity) identity = identityForSession(sessionId, env, policy);
    const role = identity && typeof identity.role === 'string' ? identity.role : 'unknown';
    const level = identity && typeof identity.level === 'string' ? identity.level : 'unknown';
    if (!['main', 'sub'].includes(role) || !['project', 'task'].includes(level)) return false;
    const route = routeOfAgent(agent);
    if (!route.provider) return false; // unknown route: fail-open (do not hold)
    if (isLocalProvider(route.provider)) return false;
    const decision = gateDecision({
      identity,
      provider: route.provider,
      model: route.model,
      now: options.now, // test hook; undefined => Date.now()
      env,
    }, policy);
    if (!decision.gated) return false;
    if (decision.price === 'cheap') return false;
    return decision.price; // 'soft' | 'hard'
  } catch {
    return false;
  }
}

/**
 * Register the cost-gate hold probe with turnResident (deferred via ctx.inject
 * when the service is not yet available). Returns a disposer.
 *
 * options: { env, getPolicy(), getIdentity(agent), log(msg), now? }
 */
export function registerCostGateHoldProbe(ctx, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  const id = options.id || LONG_TURN_PROBE_ID;
  let dispose = null;
  let disposed = false;
  const attach = (targetCtx) => {
    const svc = serviceOf(targetCtx, 'turnResident') || serviceOf(ctx, 'turnResident');
    if (!svc || typeof svc.registerHoldProbe !== 'function') return false;
    try {
      if (typeof options.onService === 'function') {
        try { options.onService(svc); } catch { /* optional */ }
      }
      const d = svc.registerHoldProbe(id, (payload) => {
        if (disposed) return false;
        return costGateHoldValue(payload, options);
      });
      if (typeof d === 'function') dispose = d;
      return true;
    } catch (error) {
      log(`cost-gate hold probe registration failed: ${error && error.message ? error.message : String(error)}`);
      return false;
    }
  };
  const attached = attach(ctx);
  if (!attached) {
    try {
      if (ctx && typeof ctx.inject === 'function') {
        ctx.inject(['turnResident'], (runtimeCtx) => {
          if (disposed) return;
          attach(runtimeCtx);
        });
      }
    } catch {
      /* optional service */
    }
  }
  return () => {
    disposed = true;
    try {
      if (typeof dispose === 'function') dispose();
    } catch {
      /* ignore */
    }
  };
}

export default {
  LONG_TURN_PROBE_ID,
  LONG_TURN_ENV_KEY,
  getTurnResident,
  isResidentLongTurn,
  longTurnStatus,
  longTurnStatusWithService,
  longTurnLabelFor,
  routeOfAgent,
  costGateHoldValue,
  registerCostGateHoldProbe,
};
