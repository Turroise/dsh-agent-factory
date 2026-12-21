// lib/gate-clock.js — policy-driven hard-window clock (replaces the legacy
// ~/.dsh/gate-clock/gate-clock.mjs host plugin).
//
// v0.0.1 behaviour:
//   - hard windows still come from policy.gate.schedules.default.hardWindows
//     (09:00-12:00 / 14:00-18:00 by default) and holidays/announced windows are
//     honoured via gateDecision;
//   - automatic pause is DISABLED by default (policy.gate.autoPause.enabled=false).
//     Even if the flag is flipped, v0.0.1 never performs a GLOBAL pause: it
//     requires a future session-level pause mode, which does not exist yet, so
//     it reports action "refused". Session-level pause is explicitly out of
//     scope for 0.0.1.
//   - `checkGateClock()` / `agent-identity clock --check` remain available as a
//     read-only diagnostic (current price, hard peak, next boundary, state).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadPolicy, normalizePolicy, resolveDshHome, resolveHome } from './policy.js';
import { gateDecision, scheduleShellSnapshot } from './gate.js';

function readJson(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function statePath(env) {
  return join(resolveHome(env), 'state', 'gate-clock.json');
}

function currentPlan(env) {
  const dshHome = resolveDshHome(env);
  const snapshot = readJson(join(dshHome, 'pause-resume', 'snapshot.json'));
  if (snapshot && snapshot.planId) return snapshot;
  const pending = readJson(join(dshHome, 'pause-resume', 'pending.json'));
  if (pending && pending.planId) return pending;
  return null;
}

/** Hard-peak judgement for the default schedule (identity-independent). */
export function hardPeak(nowMs, policy, env = process.env) {
  const pol = normalizePolicy(policy || {});
  const decision = gateDecision(
    { identity: { role: 'sub', level: 'task' }, provider: '', model: '', now: nowMs, env },
    pol,
  );
  return {
    hard: decision.price === 'hard',
    price: decision.price,
    nextCheap: decision.nextCheap,
    nextCheapLabel: decision.nextCheapLabel,
    nextHard: decision.nextHard,
    nextHardLabel: decision.nextHardLabel,
    holidays: decision.holidays,
  };
}

/** Read-only diagnostic used by `--check` and tests. Never sends HTTP requests. */
export function checkGateClock({ policy, env = process.env, now } = {}) {
  const pol = policy || loadPolicy({ env });
  const nowMs = typeof now === 'number' ? now : (now instanceof Date ? now.getTime() : Date.now());
  const hard = hardPeak(nowMs, pol, env);
  const auto = (pol.gate && pol.gate.autoPause) || {};
  const sessionMode = (pol.gate && pol.gate.sessionPause && pol.gate.sessionPause.mode) || 'disabled';
  const enabled = auto.enabled === true;
  const allowed = enabled && sessionMode === 'session';
  let action = 'disabled';
  let reason = enabled
    ? `autoPause.enabled=true but sessionPause.mode=${sessionMode}: global pause is not performed in v0.0.1`
    : (auto.reason || 'autoPause.enabled=false (default in v0.0.1)');
  if (allowed) {
    action = hard.hard ? 'would-pause' : 'idle';
    reason = 'autoPause enabled with session-level pause mode';
  } else if (enabled) {
    action = 'refused';
  }
  const snapshot = scheduleShellSnapshot(pol, env);
  const state = readJson(statePath(env)) || {};
  const plan = currentPlan(env);
  // Never auto-resume a plan we do not own; and do not act at all while disabled.
  return {
    now: { ms: nowMs, iso: new Date(nowMs).toISOString() },
    hard: hard.hard,
    price: hard.price,
    nextCheap: hard.nextCheap,
    nextCheapLabel: hard.nextCheapLabel,
    nextHard: hard.nextHard,
    nextHardLabel: hard.nextHardLabel,
    holidays: hard.holidays,
    autoPause: { enabled, sessionPauseMode: sessionMode, action, reason },
    schedule: {
      hardWindows: snapshot.hardWindows,
      peakDows: snapshot.peakDows,
      timezone: snapshot.timezone,
    },
    statePath: statePath(env),
    state,
    plan: plan ? { planId: plan.planId, source: plan.source } : null,
  };
}

/**
 * One policy-gated clock tick. In v0.0.1 this never POSTs pause/resume: it
 * returns {action:"disabled"|"refused"} unless a future session-level pause
 * mode is configured (which the v0.0.1 schema does not allow).
 */
export async function tickGateClock({ policy, env = process.env, now } = {}) {
  const check = checkGateClock({ policy, env, now });
  if (check.autoPause.action === 'disabled' || check.autoPause.action === 'refused') {
    return { action: check.autoPause.action, reason: check.autoPause.reason, check };
  }
  // Future session-level pause path (not implemented in v0.0.1).
  return { action: 'noop', reason: 'session-level pause is not implemented in v0.0.1', check };
}

/**
 * Host registration helper (optional). Returns a disposer or null. Because the
 * automatic pause is disabled in v0.0.1 this registers nothing that can POST.
 */
export function startGateClock(ctx, { env = process.env, getPolicy } = {}) {
  try {
    let pol = null;
    try {
      pol = getPolicy ? getPolicy() : null;
    } catch {
      pol = null;
    }
    pol = pol || loadPolicy({ env });
    const check = checkGateClock({ policy: pol, env });
    ctx?.logger?.info?.(
      `[agent-identity] gate-clock: autoPause=${check.autoPause.enabled} action=${check.autoPause.action} (${check.autoPause.reason})`,
    );
  } catch {
    /* diagnostics only; never break the host */
  }
  return () => {};
}

export default { checkGateClock, tickGateClock, hardPeak, startGateClock };
