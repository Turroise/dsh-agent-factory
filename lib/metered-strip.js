// lib/metered-strip.js — generalized cost-gate prompt stripping.
//
// Generalizes the legacy metered-strip-local plugin: strips cost-gate prompt
// material for sessions that are exempt by role+model (local providers,
// Main/project, flat/unlisted schedule models, gate disabled), not only for
// local providers.
//
// What is removed (from agent/pre-step + agent/request messages):
//   1. the full dsh-agent-identity:cost-gate managed block (outer markers; name kept for compatibility);
//   2. any remaining dsh:metered-only sentinel region (legacy AGENTS.md block);
//   3. heading-delimited legacy section when sentinels are absent;
//   4. standalone `[cost-gate] ` runtime lines;
//   5. the `- `cost-gate`: ...` line from the skill catalog message.
//
// Safety: fail-open. If the route is unknown, or the identity is unknown, or
// anything throws, messages are returned untouched. Hook handlers are fail-soft.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveHome, loadPolicy } from './policy.js';
import { gateDecision, isLocalProvider } from './gate.js';
import { OUTER_BEGIN, OUTER_END, INNER_BEGIN, INNER_END } from './prompt-block.js';
import { sessionIdOf } from './host-utils.js';
import { stripSentinelRegions, stripRoleLevelRegions, ROLE_LEVEL_MARKERS } from './strip-regions.js';

export { stripSentinelRegions, stripRoleLevelRegions, ROLE_LEVEL_MARKERS };

export const DEFAULTS = {
  outerBeginMarker: OUTER_BEGIN,
  outerEndMarker: OUTER_END,
  beginMarker: INNER_BEGIN,
  endMarker: INNER_END,
  headingPrefixes: ['## 派工与唤醒：避开「梁文峰时间」'],
  linePatterns: ['^\\[cost-gate\\] ', '^- `cost-gate`: [^\\n]*\\n?'],
  localProviders: [],
  localProviderPrefixes: ['local-'],
  skillNames: ['cost-gate'],
  dryRun: false,
};

function isLocalRoute(route, resolved) {
  if (route === null || route === undefined || typeof route.provider !== 'string' || route.provider.length === 0) return false;
  if (isLocalProvider(route.provider)) return true;
  if (Array.isArray(resolved.localProviders) && resolved.localProviders.includes(route.provider)) return true;
  return Array.isArray(resolved.localProviderPrefixes)
    && resolved.localProviderPrefixes.some((prefix) => typeof prefix === 'string' && prefix.length > 0 && route.provider.startsWith(prefix));
}

function stripHeadingRegions(text, headingPrefixes) {
  let out = text;
  let removed = 0;
  for (const prefix of headingPrefixes ?? []) {
    if (typeof prefix !== 'string' || prefix.length === 0) continue;
    for (let guard = 0; guard < 16; guard += 1) {
      let hit = out.indexOf(prefix);
      if (hit < 0) break;
      if (hit !== 0 && out[hit - 1] !== '\n') {
        const next = out.indexOf(`\n${prefix}`, hit);
        if (next < 0) break;
        hit = next + 1;
      }
      const rest = out.slice(hit + prefix.length);
      const nextHeading = rest.indexOf('\n## ');
      out = nextHeading < 0 ? out.slice(0, hit) : out.slice(0, hit) + rest.slice(nextHeading + 1);
      removed += 1;
    }
  }
  return { text: out, removed };
}

function stripLinePatterns(text, patterns) {
  let out = text;
  let removed = 0;
  for (const source of patterns ?? []) {
    let re;
    try {
      re = new RegExp(source, 'gm');
    } catch {
      continue;
    }
    const next = out.replace(re, (match) => {
      removed += 1;
      return '';
    });
    out = next;
  }
  return { text: out, removed };
}

/** One cost-gate strip pass over a text block. */
export function stripText(text, options = {}) {
  if (typeof text !== 'string' || text.length === 0) return { text, removed: 0, bytes: 0 };
  const resolved = { ...DEFAULTS, ...(options || {}) };
  const onUnpaired = typeof resolved.onUnpaired === 'function' ? resolved.onUnpaired : undefined;
  const before = Buffer.byteLength(text, 'utf8');
  let out = text;
  let removed = 0;
  // 1. our outer managed block (code-aware, fail-safe on unpaired markers)
  const outer = stripSentinelRegions(out, resolved.outerBeginMarker, resolved.outerEndMarker, { onUnpaired });
  out = outer.text;
  removed += outer.removed;
  // 2. legacy inner sentinel region(s)
  const inner = stripSentinelRegions(out, resolved.beginMarker, resolved.endMarker, { onUnpaired });
  out = inner.text;
  removed += inner.removed;
  // 3. heading fallback only when no sentinel was present
  if (outer.removed === 0 && inner.removed === 0 && outer.warnings.length === 0 && inner.warnings.length === 0) {
    const heading = stripHeadingRegions(out, resolved.headingPrefixes);
    out = heading.text;
    removed += heading.removed;
  }
  // 4/5. runtime lines + skill catalog entry
  const lines = stripLinePatterns(out, resolved.linePatterns);
  out = lines.text;
  removed += lines.removed;
  if (out === text) return { text, removed: 0, bytes: 0 };
  return { text: out, removed, bytes: before - Buffer.byteLength(out, 'utf8') };
}

/** Strip role/level-scoped blocks from every text block of one message; undefined when untouched. */
export function stripRoleMessage(message, identity, options = {}) {
  if (message === null || typeof message !== 'object') return undefined;
  const content = message.content;
  if (!Array.isArray(content)) return undefined;
  let changed = false;
  let removed = 0;
  let bytes = 0;
  const warnings = [];
  const nextContent = content.map((block) => {
    if (block === null || typeof block !== 'object') return block;
    if (block.type !== 'text' || typeof block.text !== 'string') return block;
    const result = stripRoleLevelRegions(block.text, identity, options);
    if (result.warnings.length > 0) warnings.push(...result.warnings);
    if (result.removed === 0) return block;
    changed = true;
    removed += result.removed;
    bytes += result.bytes;
    return { ...block, text: result.text };
  });
  if (!changed) return warnings.length > 0 ? { message, removed: 0, bytes: 0, warnings } : undefined;
  return { message: { ...message, content: nextContent }, removed, bytes, warnings };
}

/** Strip every text block of one message; undefined when untouched. */
export function stripMessage(message, options = {}) {
  if (message === null || typeof message !== 'object') return undefined;
  const content = message.content;
  if (!Array.isArray(content)) return undefined;
  let changed = false;
  let removed = 0;
  let bytes = 0;
  const nextContent = content.map((block) => {
    if (block === null || typeof block !== 'object') return block;
    if (block.type !== 'text' || typeof block.text !== 'string') return block;
    const result = stripText(block.text, options);
    if (result.removed === 0) return block;
    changed = true;
    removed += result.removed;
    bytes += result.bytes;
    return { ...block, text: result.text };
  });
  if (!changed) return undefined;
  return { message: { ...message, content: nextContent }, removed, bytes };
}

/** Read identity entry from registry.json (fallback when host does not inject one). */
export function identityForSession(sessionId, env = process.env, policy) {
  let entry = null;
  try {
    const file = join(resolveHome(env), 'registry.json');
    if (existsSync(file)) {
      const doc = JSON.parse(readFileSync(file, 'utf8'));
      entry = doc && doc.sessions && sessionId ? doc.sessions[sessionId] : null;
    }
  } catch {
    entry = null;
  }
  const globalOverride = policy && policy.identity ? policy.identity.globalOverride : null;
  const createdBy = entry
    ? (entry.createdBy === 'dsh-bridge' || entry.createdBy === 'bridge'
      ? 'dsh-bridge'
      : entry.createdBy === 'user'
        ? 'user'
        : (entry.source === 'bridge' ? 'dsh-bridge' : 'user'))
    : 'user';
  const base = entry
    ? { role: entry.role, level: entry.level, source: entry.source, createdBy, identity: entry.identity, name: entry.name }
    : { role: 'unknown', level: 'unknown', source: 'unknown', createdBy };
  const effective = { ...base };
  if (entry && entry.manual && typeof entry.manual === 'object') {
    if (entry.manual.role) effective.role = entry.manual.role;
    if (entry.manual.level) effective.level = entry.manual.level;
    if (entry.manual.identity) effective.identity = entry.manual.identity;
    if (entry.manual.name) effective.name = entry.manual.name;
  }
  if (globalOverride && typeof globalOverride === 'object') {
    if (globalOverride.role) effective.role = globalOverride.role;
    if (globalOverride.level) effective.level = globalOverride.level;
    if (globalOverride.identity) effective.identity = globalOverride.identity;
    if (globalOverride.name) effective.name = globalOverride.name;
  }
  return effective;
}

/**
 * Decide whether cost-gate material should be stripped for a known route+identity.
 * Returns {strip:boolean, reason:string, decision?:object}.
 */
export function shouldStrip({ provider, model, identity, policy, env = process.env, now } = {}) {
  const routeKnown = typeof provider === 'string' && provider.trim().length > 0;
  if (!routeKnown) return { strip: false, reason: 'route unknown (fail-open)' };
  const pol = policy || loadPolicy({ env });
  if (isLocalRoute({ provider, model }, { ...DEFAULTS })) {
    return { strip: true, reason: `local provider ${provider}` };
  }
  const role = identity && typeof identity.role === 'string' ? identity.role : 'unknown';
  const level = identity && typeof identity.level === 'string' ? identity.level : 'unknown';
  if (!['main', 'sub'].includes(role) || !['project', 'task'].includes(level)) {
    return { strip: false, reason: 'identity unknown (fail-open)' };
  }
  const decision = gateDecision({ identity, provider, model, now, env }, pol);
  if (!decision.gated) {
    return { strip: true, reason: `gate exempt: ${decision.reason}`, decision };
  }
  return { strip: false, reason: `gated: ${decision.reason}`, decision };
}

function sessionOf(agent) {
  const sid = sessionIdOf(agent);
  return sid === '' ? null : sid;
}

/**
 * Register the role/level + generalized cost-gate strip hooks on the host plugin context.
 * Role/level stripping runs FIRST and independently of route/cost-gate status.
 * Returns `{ resolved, dispose }`.
 * Options:
 *   env                 process env override
 *   config              DEFAULTS overrides
 *   getPolicy(agent)    optional (sync/async) policy provider
 *   getIdentity(agent)  optional (sync/async) identity provider ({role, level, ...})
 *   report(entry)       optional diagnostics sink (never throws)
 */
export function registerMeteredStrip(ctx, options = {}) {
  const env = options.env || process.env;
  const resolved = { ...DEFAULTS, ...(options.config || {}) };
  const routes = new Map();
  const disposers = [];
  let closed = false;
  const report = (entry) => {
    try {
      if (typeof options.report === 'function') options.report(entry);
    } catch {
      /* diagnostics must never break the host */
    }
  };
  const onUnpaired = (info) => {
    report({ event: 'unpaired-marker', ...info });
  };
  const stripOpts = { ...resolved, onUnpaired };
  const dispose = () => {
    if (closed) return;
    closed = true;
    routes.clear();
    for (const off of disposers.reverse()) {
      try {
        if (typeof off === 'function') off();
      } catch {
        /* ignore */
      }
    }
    disposers.length = 0;
  };
  if (ctx && typeof ctx.effect === 'function') {
    try {
      const offEffect = ctx.effect(() => dispose);
      if (typeof offEffect === 'function') disposers.push(offEffect);
    } catch {
      /* effect is best-effort */
    }
  }
  const rememberRoute = (sessionId, route, source) => {
    if (sessionId === undefined || sessionId === null || !route || typeof route.provider !== 'string') return;
    const key = String(sessionId);
    const prev = routes.get(key);
    if (prev && prev.provider === route.provider && prev.model === route.model) return;
    routes.set(key, { provider: route.provider, model: route.model, source });
  };
  const resolveRoute = (agent, fallback) => {
    const session = agent && agent.session;
    const sid = sessionOf(agent);
    try {
      const header = session && typeof session.requestHeader === 'function' ? session.requestHeader() : null;
      const cfg = header && header.config ? header.config : null;
      if (cfg && typeof cfg.provider === 'string' && cfg.provider.length > 0) {
        const route = { provider: cfg.provider, model: cfg.model };
        rememberRoute(sid, route, 'request-header');
        return route;
      }
    } catch {
      /* best-effort */
    }
    try {
      const declared = agent && agent.options;
      if (declared && typeof declared.provider === 'string' && declared.provider.length > 0) {
        const route = { provider: declared.provider, model: declared.model };
        rememberRoute(sid, route, 'agent-options');
        return route;
      }
    } catch {
      /* best-effort */
    }
    if (fallback && typeof fallback.provider === 'string' && fallback.provider.length > 0) {
      const route = { provider: fallback.provider, model: fallback.model };
      rememberRoute(sid, route, 'request-result');
      return route;
    }
    const learned = sid ? routes.get(sid) : undefined;
    return learned ? { provider: learned.provider, model: learned.model } : null;
  };
  const readContext = async (agent) => {
    let policy = null;
    try {
      policy = options.getPolicy ? await options.getPolicy(agent) : null;
    } catch {
      policy = null;
    }
    if (!policy) policy = loadPolicy({ env });
    let identity = null;
    try {
      identity = options.getIdentity ? await options.getIdentity(agent) : null;
    } catch {
      identity = null;
    }
    if (!identity) identity = identityForSession(sessionOf(agent), env, policy);
    return { policy, identity };
  };
  const applyRoleStrip = (messages, identity) => {
    if (!Array.isArray(messages)) return { messages, strippedMessages: 0, strippedBytes: 0 };
    let strippedMessages = 0;
    let strippedBytes = 0;
    const next = messages.map((message) => {
      const res = stripRoleMessage(message, identity, { onUnpaired });
      if (res === undefined || res.removed === 0) return message;
      strippedMessages += 1;
      strippedBytes += res.bytes;
      return res.message;
    });
    return { messages: next, strippedMessages, strippedBytes };
  };
  const applyToMessages = (messages) => {
    if (!Array.isArray(messages)) return { messages, strippedMessages: 0, strippedBytes: 0 };
    let strippedMessages = 0;
    let strippedBytes = 0;
    const next = messages.map((message) => {
      const res = stripMessage(message, stripOpts);
      if (res === undefined) return message;
      strippedMessages += 1;
      strippedBytes += res.bytes;
      return res.message;
    });
    return { messages: next, strippedMessages, strippedBytes };
  };

  const processMessages = async (event, agent, messages, fallbackRoute) => {
    if (!Array.isArray(messages) || messages.length === 0) return null;
    const { policy, identity } = await readContext(agent);
    // 1. Role & level stripping ALWAYS runs independently of model route / cost-gate.
    const roleStripped = applyRoleStrip(messages, identity);
    let working = roleStripped.messages;
    let totalMessages = roleStripped.strippedMessages;
    let totalBytes = roleStripped.strippedBytes;
    if (roleStripped.strippedMessages > 0) {
      report({
        event: `${event}:role`,
        session: sessionOf(agent),
        identity: { role: identity?.role, level: identity?.level },
        strippedMessages: roleStripped.strippedMessages,
        strippedBytes: roleStripped.strippedBytes,
      });
    }
    // 2. Cost-gate stripping depends on known route + gateDecision.
    const route = resolveRoute(agent, fallbackRoute);
    if (route) {
      const decision = shouldStrip({ provider: route.provider, model: route.model, identity, policy, env });
      if (decision.strip) {
        const gateStripped = applyToMessages(working);
        working = gateStripped.messages;
        totalMessages += gateStripped.strippedMessages;
        totalBytes += gateStripped.strippedBytes;
        report({
          event,
          session: sessionOf(agent),
          route,
          strip: true,
          reason: decision.reason,
          strippedMessages: gateStripped.strippedMessages,
          strippedBytes: gateStripped.strippedBytes,
        });
      }
    }
    if (totalMessages === 0 || resolved.dryRun) return null;
    return working;
  };

  if (ctx && typeof ctx.on === 'function') {
    try {
      const off = ctx.on('agent/request', async (payload, next) => {
        const result = await next();
        if (closed) return result;
        try {
          const agent = payload && (payload.agent || payload);
          const provider = typeof result?.provider === 'string' ? result.provider : undefined;
          const model = typeof result?.model === 'string' ? result.model : undefined;
          const nextMessages = await processMessages(
            'agent/request',
            agent,
            result && Array.isArray(result.messages) ? result.messages : [],
            provider !== undefined ? { provider, model } : null,
          );
          if (!nextMessages) return result;
          return { ...result, messages: nextMessages };
        } catch (error) {
          report({ event: 'request-strip-failed', error: String(error?.message ?? error) });
          return result;
        }
      }, { prepend: true });
      if (typeof off === 'function') disposers.push(off);
    } catch (error) {
      report({ event: 'request-hook-failed', error: String(error?.message ?? error) });
    }
    try {
      const off = ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next();
        if (closed) return decision;
        if (decision && decision.kind === 'reject') return decision;
        try {
          const agent = payload && payload.agent;
          const nextMessages = await processMessages(
            'agent/pre-step',
            agent,
            decision && Array.isArray(decision.messages) ? decision.messages : [],
            null,
          );
          if (!nextMessages) return decision;
          return { ...decision, messages: nextMessages };
        } catch (error) {
          report({ event: 'pre-step-strip-failed', error: String(error?.message ?? error) });
          return decision;
        }
      }, { prepend: true });
      if (typeof off === 'function') disposers.push(off);
    } catch (error) {
      report({ event: 'pre-step-hook-failed', error: String(error?.message ?? error) });
    }
  }
  return { resolved, dispose };
}

export default {
  DEFAULTS,
  ROLE_LEVEL_MARKERS,
  stripSentinelRegions,
  stripRoleLevelRegions,
  stripText,
  stripMessage,
  stripRoleMessage,
  shouldStrip,
  registerMeteredStrip,
};
