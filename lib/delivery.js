// EXPERIMENTAL (0.0.4) — host-native cross-session delivery + source metadata.
//
// Goal: deliver dsh-bridge messages through the live DSH Agent
// (agents.get / sessionController.resolveAgent + agent.steer, always "interject"
// so a cross-session message lands at the target's next step instead of waiting
// for its current turn to end; followup is only a legacy fallback when the agent
// has no steer method) with a
// proper UserMessage source instead of always round-tripping through the HTTP
// RPC session/prompt path. RPC remains the fallback when no host service is
// available (CLI without plugin route, tests, hosts without the service).
//
// Source contract (confirmed with the longer-turn developer):
//   Main/Lead -> Sub : { kind: 'user', form: 'user' }             (plain user bubble, envelope header stripped)
//   Sub -> Main/Lead : { kind: 'dsh-bridge', form: 'relay',
//                        senderSessionId, senderRole: 'sub' }      (keeps readable header; unknown kind -> request bubble)
//
// Rollback: delete this file, remove the `deliver`/`onPendingChanged`
// wiring in lib/index.js and the planBridgeMessage branch in lib/bridge.js.
// RPC fallback keeps the old behaviour for every caller.
import crypto from 'node:crypto';
import { normalizeSender, wrapMessage, isEnveloped, parseEnvelope } from './message.js';

export const BRIDGE_SOURCE_KIND = 'dsh-bridge';
export const BRIDGE_SOURCE_FORM = 'relay';

/** A JSON-safe copy of `value`: drops undefined object fields (tool output must be lossless JSON). */
export function toLossless(value) {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

/**
 * Decide the delivered text and UserMessage source for one outgoing bridge message.
 * targetRole is the effective role of the target session ('main' | 'sub' | other/null).
 * policy.identity.messageHeaders (main/sub, default true) controls whether the
 * readable identity header is kept/added; identity.subFeedbackStyle ('request'
 * default, or 'bubble') also selects how a Sub→Main message is presented.
 */
export function planBridgeMessage({ sender, targetRole = null, text, policy } = {}) {
  const s = normalizeSender(sender ?? {});
  const raw = String(text ?? '');
  const headers = policy?.identity?.messageHeaders;
  const mainHeader = headers?.main !== false;
  const subHeader = headers?.sub !== false;
  const feedbackStyle = policy?.identity?.subFeedbackStyle === 'bubble' ? 'bubble' : 'request';
  const parsed = parseEnvelope(raw);
  const body = parsed ? parsed.body : raw;
  if (s.role === 'main') {
    // Main messages always present as an ordinary user bubble; the readable
    // identity header is kept/added by default (restored in v0.0.5).
    return {
      direction: targetRole === 'sub' ? 'main-to-sub' : 'other',
      text: mainHeader ? wrapMessage(raw, s) : body,
      source: { kind: 'user', form: 'user' },
      presentation: 'bubble',
      header: mainHeader,
      stripped: Boolean(parsed) && !mainHeader,
    };
  }
  if (s.role === 'sub') {
    // Sub messages keep the readable/legacy relay bubble by default; an
    // explicitly selected bubble feedback style applies only to Main targets.
    const presentation = targetRole === 'main' && feedbackStyle === 'bubble' ? 'bubble' : 'request';
    return {
      direction: 'sub-to-main',
      text: subHeader ? wrapMessage(raw, s) : body,
      source: presentation === 'bubble'
        ? { kind: 'user', form: 'user' }
        : {
          kind: BRIDGE_SOURCE_KIND,
          form: BRIDGE_SOURCE_FORM,
          senderSessionId: s.sessionId,
          senderRole: 'sub',
        },
      presentation,
      header: subHeader,
      stripped: Boolean(parsed) && !subHeader,
    };
  }
  return {
    direction: 'other',
    text: wrapMessage(raw, s),
    source: { kind: 'user', form: 'user' },
    presentation: 'bubble',
    header: true,
    stripped: false,
  };
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/**
 * Build an identified, frozen user message with the same shape as
 * @deepseek-ai/dsh-llm's createUserMessage({ content, source }) — kept local so
 * this module has no hard package dependency and remains unit-testable.
 */
export function createBridgeUserMessage({ text, content, source } = {}) {
  const blocks = Array.isArray(content) ? content : [{ type: 'text', text: String(text ?? '') }];
  const message = {
    id: crypto.randomUUID(),
    role: 'user',
    content: blocks,
    source: source && typeof source === 'object' ? source : { kind: 'user' },
  };
  return deepFreeze(structuredClone(message));
}

function serviceOf(ctx, key) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const value = ctx.get(key);
      if (value !== undefined && value !== null) return value;
    }
  } catch {
    /* service not ready */
  }
  try {
    return ctx?.[key];
  } catch {
    return undefined;
  }
}

async function resolveLiveAgent(ctx, sessionId) {
  const agents = serviceOf(ctx, 'agents');
  if (agents && typeof agents.get === 'function') {
    try {
      const live = agents.get(sessionId);
      if (live) return live;
    } catch {
      /* fall through */
    }
  }
  const controller = serviceOf(ctx, 'sessionController');
  if (controller && typeof controller.resolveAgent === 'function') {
    try {
      const resolved = await controller.resolveAgent(sessionId);
      // resolveAgent may return a bare Agent (steer-only or legacy followup), { agent },
      // or throw a RemoteError.
      if (resolved && (typeof resolved.steer === 'function' || typeof resolved.followup === 'function')) return resolved;
      if (resolved && resolved.agent) return resolved.agent;
    } catch {
      /* fall through */
    }
  }
  return null;
}

/**
 * Host-native delivery: resolve the live (or resumable) Agent and hand it a
 * created UserMessage via steer (always, "插话"). The legacy `steer` option is
 * accepted for compatibility but ignored. Only an agent without `steer` falls
 * back to `followup`. Never throws; returns
 * { ok, available, via:'host', mode:'steer'|'followup', messageId } or
 * { ok:false, available:false }.
 */
export function createHostDelivery({ ctx, log } = {}) {
  return async function deliver({ sessionId, text, content, steer: _legacySteer, source } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { ok: false, available: false, reason: 'missing-session-id' };
    }
    let agent = null;
    try {
      agent = await resolveLiveAgent(ctx, sessionId);
    } catch (error) {
      try { log?.(`delivery: resolveAgent failed: ${error && error.message ? error.message : String(error)}`); } catch { /* ignore */ }
      return { ok: false, available: false, reason: 'resolve-failed' };
    }
    if (!agent || (typeof agent.followup !== 'function' && typeof agent.steer !== 'function')) {
      return { ok: false, available: false, reason: 'no-live-agent' };
    }
    try {
      const message = createBridgeUserMessage({ text, content, source });
      let mode;
      if (typeof agent.steer === 'function') {
        agent.steer(message);
        mode = 'steer';
      } else if (typeof agent.followup === 'function') {
        agent.followup(message);
        mode = 'followup';
      } else {
        return { ok: false, available: false, reason: 'no-delivery-method' };
      }
      return { ok: true, available: true, via: 'host', mode, messageId: message.id };
    } catch (error) {
      try { log?.(`delivery: host delivery failed: ${error && error.message ? error.message : String(error)}`); } catch { /* ignore */ }
      return {
        ok: false,
        available: true,
        via: 'host',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };
}

export function messageHasEnvelope(text) {
  return isEnveloped(text);
}

export default {
  BRIDGE_SOURCE_KIND,
  BRIDGE_SOURCE_FORM,
  toLossless,
  planBridgeMessage,
  createBridgeUserMessage,
  createHostDelivery,
};
