// dsh-agent-factory host entry: identity service, dynamic Lead/Sub system sections, cost-gate
// context line, DSH tools, HTTP routes for the client and external CLI bridge, shellEnv and
// metered-strip integration. All side effects are fail-soft except tool registration.
import path from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import * as policyMod from './policy.js';
import * as gateMod from './gate.js';
import * as shellEnvMod from './shell-env.js';
import * as meteredStripMod from './metered-strip.js';
import * as gateClockMod from './gate-clock.js';
import * as longTurnMod from './long-turn.js';
import * as gateWakeMod from './gate-wake.js';
import * as leadMod from './lead.js';
import * as finishReviewMod from './finish-review.js';
import * as linksMod from './links.js';
import { createIdentityService } from './registry.js';
import {
  renderLeadSection,
  renderSubSection,
  renderLeadCharter,
  renderSubCharter,
  shouldGrantLead,
  shouldGrantSubPrompt,
  LEAD_REPLACEMENT,
  LEAD_RETIREMENT,
  SUB_REPLACEMENT,
  SUB_RETIREMENT,
  LEAD_CHARTER_REPLACEMENT,
  LEAD_CHARTER_RETIREMENT,
  SUB_CHARTER_REPLACEMENT2,
  SUB_CHARTER_RETIREMENT2,
} from './lead.js';
import { senderFromEffective, externalSender } from './message.js';
import { createRpc } from './rpc.js';
import { dispatchBridge } from './bridge.js';
import { createHostDelivery, toLossless } from './delivery.js';
import * as pendingBridgeMod from './pending-bridge.js';
import {
  createDelegationGuard,
  resolveDelegationPolicy,
  effectiveBlockedTools,
  matchStrictWorkspace,
  normalizeWorkspacePath,
  DEFAULT_BLOCKED_TOOLS,
  PROTECTED_TOOL_NAMES,
} from './delegation.js';

const COORDINATION_REPLACEMENT = leadMod.COORDINATION_REPLACEMENT || 'The agent coordination policy has been updated.';
const COORDINATION_RETIREMENT = leadMod.COORDINATION_RETIREMENT || 'The agent coordination policy no longer applies.';

export const name = 'dsh-agent-factory';
export const inject = ['tools'];

const LOCAL_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

function safeGet(ctx, key) {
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

function sendJson(res, status, payload) {
  try {
    if (res.headersSent === true) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    /* socket may be gone */
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        reject(new Error('body too large'));
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) resolve(parsed);
        else reject(new Error('body must be a JSON object'));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', (error) => reject(error));
  });
}

function readGuard(req) {
  const host = String(req?.headers?.host ?? '').trim().toLowerCase();
  if (!LOCAL_HOST.test(host)) return false;
  const origin = typeof req?.headers?.origin === 'string' ? req.headers.origin.trim().toLowerCase() : '';
  if (origin === 'null') return false;
  if (origin === '') return true;
  try {
    return new URL(origin).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function writeGuard(req) {
  if (!readGuard(req)) return false;
  const header = req?.headers?.['x-dsh-agent-identity'];
  return typeof header === 'string' && header !== '';
}

function present(title, kind, rawInput) {
  return {
    card: 'generic',
    title,
    kind,
    ...(rawInput === undefined ? {} : { rawInput }),
  };
}

function renderJsonText(_args, value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return [{ type: 'text', text: text ?? '' }];
}

// Tool output must be lossless JSON (drops `undefined` fields; the DSH registry rejects
// values that do not survive a JSON round-trip).
function cleanExecute(fn) {
  return async (args, exec) => toLossless(await fn(args, exec));
}

function callerSessionId(exec) {
  return exec?.agent?.session?.header?.id ?? exec?.agent?.session?.id ?? '';
}

function pickIdentity(status) {
  if (!status) return null;
  if (status.effective) return { ...status.effective, sessionId: status.sessionId };
  return { ...status };
}

export function apply(ctx, config = {}) {
  const env = process.env;
  let home;
  try {
    home = typeof config?.home === 'string' && config.home !== ''
      ? config.home
      : policyMod.resolveHome(env);
  } catch {
    home = env.DSH_AGENT_IDENTITY_HOME || '';
  }
  if (!home) {
    try {
      ctx.logger?.warn?.('agent-identity: cannot resolve sidecar home; host parts disabled');
    } catch {
      /* ignore */
    }
    return;
  }

  const logWarn = (message) => {
    try {
      ctx.logger?.warn?.(`agent-identity: ${message}`);
    } catch {
      /* ignore */
    }
  };

  let policy = {};
  try {
    policy = policyMod.loadPolicy({ home, env });
  } catch (error) {
    logWarn(`loadPolicy failed: ${error instanceof Error ? error.message : String(error)}`);
    try {
      policy = policyMod.defaultPolicy();
    } catch {
      policy = {};
    }
  }
  const currentPolicy = () => policy;
  let longTurnService = null;
  const FINISH_GUARD_ID = 'dsh-agent-factory-finish-review';
  let hostFinishGuardActive = false;
  let hostFinishGuardService = null;
  let hostFinishGuardDispose = null;
  let hostFinishGuardFailedService = null;
  let finishGuardInjectDispose = null;
  let finishGuardMissingWarned = false;
  const waitMasks = new Map();
  const reloadPolicy = () => {
    try {
      policy = policyMod.loadPolicy({ home, env });
    } catch (error) {
      logWarn(`reloadPolicy failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      refreshWaitMasks();
    } catch {
      /* optional */
    }
    return policy;
  };

  const service = createIdentityService({ home, policy: currentPolicy, log: logWarn });
  service.onChange((payload) => {
    // Dynamic prompt sections read the current effective identity on the next assemble();
    // change notifications only matter to hosts that poll revision.
    try {
      ctx.emit?.('agent-identity/changed', payload);
    } catch {
      /* optional event */
    }
    try {
      refreshWaitMasks();
    } catch {
      /* optional */
    }
  });

  let rpcClient = null;
  const getRpc = () => {
    if (rpcClient === null) rpcClient = createRpc({ env });
    return rpcClient;
  };
  // EXPERIMENTAL (0.0.4): host-native delivery + pending hold probe (optional services).
  const hostDelivery = createHostDelivery({ ctx, log: logWarn });
  // Liveness only checks in-process agents/sessions: on hot reload, a cold (not loaded)
  // session's pending record is pruned as dead; cold sessions have no resident turn/probe,
  // so the only effect is losing the pending marker until that session is resumed.
  function isSessionLiveForPending(sessionId) {
    try {
      const agents = safeGet(ctx, 'agents');
      const sessions = safeGet(ctx, 'sessions');
      const hasAgents = Boolean(agents && typeof agents.get === 'function');
      const hasSessions = Boolean(sessions && typeof sessions.get === 'function');
      if (!hasAgents && !hasSessions) return true; // no liveness service -> fail-open, keep
      if (hasAgents) {
        try { if (agents.get(sessionId)) return true; } catch { /* ignore */ }
      }
      if (hasSessions) {
        try { if (sessions.get(sessionId)) return true; } catch { /* ignore */ }
      }
      return false;
    } catch {
      return true;
    }
  }
  // Mount-time stale prune: drop expired records and records with no live agent/session,
  // keeping active pending records across hot reloads (never a blind clearAll).
  try {
    const pruned = pendingBridgeMod.prunePendingOnStartup({ env, isLive: isSessionLiveForPending });
    if (pruned.removed > 0) {
      logWarn(`pending-bridge: pruned ${pruned.removed} stale pending record(s) (expired=${pruned.removedExpired}, dead=${pruned.removedDead}, kept=${pruned.kept})`);
    }
  } catch {
    /* fail-soft */
  }
  const holdProbe = pendingBridgeMod.registerBridgeHoldProbe(ctx, { env, log: logWarn });
  const onPendingChanged = (sid) => {
    try { holdProbe.notify(sid); } catch { /* optional */ }
  };

  function observeAgent(agent) {
    try {
      const header = agent?.session?.header;
      if (!header || typeof header.id !== 'string' || header.id === '') return null;
      const cwd = typeof header.cwd === 'string' ? header.cwd : undefined;
      return service.observe({ sessionId: header.id, header, cwd });
    } catch (error) {
      logWarn(`observeAgent failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  function getIdentityFor(agent, sessionIdHint) {
    try {
      const header = agent?.session?.header;
      const sid = (typeof header?.id === 'string' && header.id !== '')
        ? header.id
        : (typeof sessionIdHint === 'string' && sessionIdHint !== '' ? sessionIdHint : '');
      if (typeof sid !== 'string' || sid === '') return null;
      let status = service.status(sid);
      if (!status) {
        if (agent) observeAgent(agent);
        else observeLiveSession(sid);
        status = service.status(sid);
      }
      return status ? pickIdentity(status) : null;
    } catch {
      return null;
    }
  }

  // Synchronous observation from live in-memory services only (no I/O).
  function observeLiveSession(sessionId) {
    let status = service.status(sessionId);
    if (status) return status;
    try {
      const sessions = safeGet(ctx, 'sessions');
      const session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined;
      if (session?.header?.id === sessionId) {
        service.observe({ sessionId, header: session.header, cwd: session.header.cwd });
        status = service.status(sessionId);
        if (status) return status;
      }
    } catch {
      /* fall through to agents */
    }
    try {
      const agents = safeGet(ctx, 'agents');
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
      if (agent) {
        observeAgent(agent);
        status = service.status(sessionId);
        if (status) return status;
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  let syntheticHeaderWarned = false;
  async function ensureObserved(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    // Fast paths: existing registry entry or live session/agent.
    let status = observeLiveSession(sessionId);
    if (status) return status;
    // Persisted / never-opened sessions live only in the unified session-history query.
    try {
      const sessionQuery = safeGet(ctx, 'sessionQuery');
      if (sessionQuery && typeof sessionQuery.listSessions === 'function') {
        const records = await sessionQuery.listSessions();
        if (Array.isArray(records)) {
          const record = records.find((item) => item?.header?.id === sessionId);
          if (record?.header) {
            service.observe({
              sessionId,
              header: record.header,
              cwd: record.header.cwd,
            });
            status = service.status(sessionId);
            if (status) return status;
          }
        }
      }
    } catch {
      /* session history unavailable; fall through to synthetic header */
    }
    // Final fallback: synthesize a minimal header so cold/special sessions still resolve
    // as auto Main instead of "Identity unavailable".
    try {
      service.observe({ sessionId, header: { id: sessionId }, cwd: '' });
      status = service.status(sessionId);
      if (status) {
        if (!syntheticHeaderWarned) {
          syntheticHeaderWarned = true;
          logWarn(`identity header unavailable for ${sessionId}; using synthetic auto header`);
        }
        return status;
      }
    } catch (error) {
      logWarn(`synthetic observe failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return null;
  }

  function subagentsPolicyOf(pol) {
    try {
      if (typeof leadMod.resolveSubagentsPolicy === 'function') return leadMod.resolveSubagentsPolicy(pol);
    } catch {
      /* fall through */
    }
    const raw = pol && typeof pol === 'object' && pol.subagents && typeof pol.subagents === 'object' ? pol.subagents : {};
    return {
      disableAutoProgressCheck: raw.disableAutoProgressCheck !== false,
      disableWaitAgent: raw.disableWaitAgent !== false,
      finishReview: raw.finishReview !== false,
      wrapUpSubagents: raw.wrapUpSubagents !== false,
    };
  }

  /** Session ids whose links.json entry points at this Main (lead or lastInbound). */
  function linkedSessionIdsFor(mainSid) {
    try {
      const read = linksMod.readLinks ? linksMod.readLinks({ env }) : null;
      const links = read && read.data && read.data.links && typeof read.data.links === 'object' ? read.data.links : {};
      const out = new Set();
      for (const [sid, link] of Object.entries(links)) {
        if (!sid || sid === mainSid || !link || typeof link !== 'object') continue;
        if (link.lead === mainSid || link.lastInbound === mainSid) out.add(sid);
      }
      return out;
    } catch {
      return new Set();
    }
  }

  /**
   * Registry Sub sessions associated with this Main: createdBy=dsh-bridge, or
   * linked/recent contact via links.json. Used by finish-review wrap-up so idle
   * standalone bridge Subs with resident long turns are closed too.
   */
  function subagentSessionIdsFor(mainSid) {
    try {
      const linked = linkedSessionIdsFor(mainSid);
      const ids = new Set();
      const entries = typeof service.list === 'function' ? service.list() : [];
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || typeof entry.sessionId !== 'string' || entry.sessionId === mainSid) continue;
        if (!linked.has(entry.sessionId)) continue;
        if (entry.role !== 'sub') continue;
        ids.add(entry.sessionId);
      }
      for (const sid of linked) {
        if (sid === mainSid || ids.has(sid)) continue;
        let role = null;
        try {
          role = service.status(sid)?.effective?.role ?? null;
        } catch {
          role = null;
        }
        if (role === 'sub') ids.add(sid);
      }
      return ids;
    } catch {
      return new Set();
    }
  }

  function disposeWaitMask(sid) {
    const dispose = waitMasks.get(sid);
    waitMasks.delete(sid);
    try {
      if (typeof dispose === 'function') dispose();
    } catch {
      /* ignore */
    }
  }

  /**
   * Keep a per-Main-agent scoped tool restriction hiding wait_agent while
   * policy.subagents.disableWaitAgent is ON (default). Called on agent/created,
   * policy reloads and identity changes so hot updates take effect without restart.
   */
  function refreshWaitMasks() {
    let disabled = true;
    try {
      disabled = subagentsPolicyOf(currentPolicy()).disableWaitAgent !== false;
    } catch {
      disabled = true;
    }
    let live = [];
    try {
      const agents = safeGet(ctx, 'agents');
      const raw = agents && typeof agents.list === 'function' ? agents.list() : [];
      live = Array.isArray(raw) ? raw : (raw && typeof raw[Symbol.iterator] === 'function' ? [...raw] : []);
    } catch {
      live = [];
    }
    const seen = new Set();
    for (const agent of live) {
      if (!agent) continue;
      const sid = agent?.session?.header?.id ?? agent?.session?.id ?? '';
      if (typeof sid !== 'string' || sid === '') continue;
      seen.add(sid);
      if (!disabled) {
        disposeWaitMask(sid);
        continue;
      }
      let identity = null;
      try {
        identity = getIdentityFor(agent);
      } catch {
        identity = null;
      }
      if (!identity || identity.role !== 'main') {
        disposeWaitMask(sid);
        continue;
      }
      if (waitMasks.has(sid)) continue;
      try {
        const tools = agent?.ctx?.tools;
        if (!tools || typeof tools.restrict !== 'function') continue;
        const dispose = tools.restrict({ deny: ['wait_agent'] });
        if (typeof dispose === 'function') waitMasks.set(sid, dispose);
      } catch (error) {
        logWarn(`wait_agent restrict mask failed for ${sid.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const sid of [...waitMasks.keys()]) {
      if (!seen.has(sid)) disposeWaitMask(sid);
    }
  }

  function resolveProviderModel(agent, modelSelection) {
    try {
      if (shellEnvMod.providerModelForAgent) {
        const route = shellEnvMod.providerModelForAgent(agent, modelSelection);
        if (route && typeof route.provider === 'string' && route.provider.length > 0) return route;
      }
    } catch {
      /* fall through */
    }
    try {
      if (modelSelection && typeof modelSelection.provider === 'string' && modelSelection.provider.length > 0) {
        return { provider: modelSelection.provider, model: typeof modelSelection.model === 'string' ? modelSelection.model : '' };
      }
      const live = agent?.model && typeof agent.model.current === 'function' ? agent.model.current() : null;
      if (live && typeof live.provider === 'string' && live.provider.length > 0) {
        return { provider: live.provider, model: typeof live.model === 'string' ? live.model : '' };
      }
      const header = agent?.session?.requestHeader?.();
      const cfg = header?.config;
      if (cfg?.provider) return { provider: cfg.provider, model: cfg.model || '' };
      const opts = agent?.options;
      if (opts?.provider) return { provider: opts.provider, model: opts.model || '' };
    } catch {
      /* ignore */
    }
    return { provider: '', model: '' };
  }

  // Live agent route for a target session (used by the dispatch cost gate to
  // resolve the current provider/model without relying on the projection snapshot).
  function resolveSessionRoute(sessionId) {
    try {
      const agents = safeGet(ctx, 'agents');
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
      if (!agent) return { provider: '', model: '' };
      return resolveProviderModel(agent);
    } catch {
      return { provider: '', model: '' };
    }
  }

  // ---- Strict delegation guard (policy.delegation; hot-reloaded per tool call) -----------
  const delegationGuard = createDelegationGuard({
    getPolicy: () => currentPolicy(),
    reloadPolicy: () => reloadPolicy(),
    getIdentity: (agent) => getIdentityFor(agent),
    env,
    home,
    log: logWarn,
  });
  const toolPolicyGuard = finishReviewMod.createToolPolicyGuard({
    ctx,
    getPolicy: () => {
      try {
        reloadPolicy();
      } catch {
        /* use cached policy */
      }
      return currentPolicy();
    },
    getIdentity: (agent) => getIdentityFor(agent),
    getLinkedSessionIds: (mainSid) => linkedSessionIdsFor(mainSid),
    getSubagentSessionIds: (mainSid) => subagentSessionIdsFor(mainSid),
    getTurnResident: () => longTurnService || safeGet(ctx, 'turnResident'),
    getTimeline: () => safeGet(ctx, 'timeline'),
    isHostFinishGuardActive: () => hostFinishGuardActive,
    log: logWarn,
  });
  // Single tools/pre-execute listener: strict delegation first, then the v0.0.7
  // subagent/wrap-up policy (both fail-open; one listener keeps ordering explicit).
  const combinedPreExecute = (exec, next) => delegationGuard.preExecute(exec, () => toolPolicyGuard.preExecute(exec, next));

  // v0.0.8: host-native finish guard integration (dsh-longer-turn registerFinishGuard).
  // When the host provides it, turn_resident_finish is validated inside the single call
  // and returns a normal tool result instead of a pre-execute denial; preExecute skips
  // its finish check. Hosts without the API keep the pre-execute Review Packet fallback.
  function finishGuardServiceOf(targetCtx) {
    try {
      const fromTarget = safeGet(targetCtx || ctx, 'turnResident');
      if (fromTarget) return fromTarget;
    } catch {
      /* ignore */
    }
    try {
      const fromCtx = safeGet(ctx, 'turnResident');
      if (fromCtx) return fromCtx;
    } catch {
      /* ignore */
    }
    return longTurnService || null;
  }

  function warnFinishGuardMissingOnce() {
    if (finishGuardMissingWarned || hostFinishGuardActive) return;
    finishGuardMissingWarned = true;
    logWarn('turnResident.registerFinishGuard unavailable (no dsh-longer-turn/turnResident service); keeping pre-execute finish fallback');
  }

  function scheduleFinishGuardMissingWarn() {
    try {
      const timer = setTimeout(() => {
        try {
          if (hostFinishGuardActive) return;
          const svc = finishGuardServiceOf(ctx);
          if (svc && typeof svc.registerFinishGuard === 'function') return;
          warnFinishGuardMissingOnce();
        } catch {
          /* ignore */
        }
      }, 100);
      if (typeof timer.unref === 'function') timer.unref();
    } catch {
      /* ignore */
    }
  }

  function detachFinishGuard(service) {
    const svc = service || hostFinishGuardService || finishGuardServiceOf(ctx);
    const dispose = hostFinishGuardDispose;
    hostFinishGuardDispose = null;
    hostFinishGuardService = null;
    hostFinishGuardActive = false;
    hostFinishGuardFailedService = null;
    if (typeof dispose === 'function') {
      try {
        dispose();
      } catch (error) {
        logWarn(`finish guard dispose failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (svc && typeof svc.unregisterFinishGuard === 'function') {
      try {
        svc.unregisterFinishGuard(FINISH_GUARD_ID);
      } catch (error) {
        logWarn(`finish guard unregister failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  function tryAttachFinishGuard(targetCtx) {
    try {
      const svc = finishGuardServiceOf(targetCtx);
      if (!svc || typeof svc.registerFinishGuard !== 'function') return false;
      if (hostFinishGuardActive && hostFinishGuardService === svc) return true;
      if (hostFinishGuardFailedService === svc) return false;
      if (hostFinishGuardService && hostFinishGuardService !== svc) detachFinishGuard(hostFinishGuardService);
      if (typeof svc.unregisterFinishGuard === 'function') {
        try {
          svc.unregisterFinishGuard(FINISH_GUARD_ID);
        } catch {
          /* same-id replace below is the fallback */
        }
      }
      let registration;
      try {
        registration = svc.registerFinishGuard(FINISH_GUARD_ID, (payload) => toolPolicyGuard.finishGuard(payload));
      } catch (error) {
        hostFinishGuardFailedService = svc;
        logWarn(`finish guard registration failed; keeping pre-execute fallback: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
      if (registration && typeof registration.then === 'function') {
        hostFinishGuardFailedService = svc;
        try {
          registration.then(() => {}, () => {});
        } catch {
          /* ignore */
        }
        logWarn('turnResident.registerFinishGuard returned a Promise; keeping pre-execute finish fallback');
        return false;
      }
      hostFinishGuardService = svc;
      hostFinishGuardDispose = typeof registration === 'function' ? registration : null;
      hostFinishGuardActive = true;
      return true;
    } catch (error) {
      logWarn(`finish guard attach failed-open: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  function delegationInfo(agent) {
    try {
      const pol = currentPolicy();
      const del = resolveDelegationPolicy(pol);
      const cwd = agent?.session?.header?.cwd;
      return {
        strict: del.strict,
        strictWorkspaces: del.strictWorkspaces,
        advisorOnly: del.advisorOnly,
        blockedTools: effectiveBlockedTools(pol),
        inStrictWorkspace: Boolean(matchStrictWorkspace(cwd, del.strictWorkspaces, env)),
        stats: delegationGuard.getStats(),
      };
    } catch {
      return null;
    }
  }

  /** Local workspace list for the settings page: registry + sessions + strict workspaces (deduped). */
  async function listWorkspaces() {
    const found = new Map();
    const add = (rawPath, title) => {
      if (typeof rawPath !== 'string' || rawPath.trim() === '') return;
      const normalized = normalizeWorkspacePath(rawPath, env);
      if (!normalized) return;
      if (!found.has(normalized)) {
        found.set(normalized, {
          id: normalized,
          path: normalized,
          title: typeof title === 'string' && title.trim() !== '' ? title.trim() : (path.basename(normalized) || normalized),
        });
      }
    };
    try {
      const registry = safeGet(ctx, 'workspaceRegistry');
      if (registry && typeof registry.list === 'function') {
        const listed = await registry.list();
        const environments = registry.environments;
        for (const item of Array.isArray(listed) ? listed : []) {
          let workspacePath = item?.path ?? (typeof item === 'string' ? item : undefined);
          // DSH 0.4: Workspace entities name no directory of their own; the default
          // environment's mainDirectory is the workspace directory.
          if ((typeof workspacePath !== 'string' || workspacePath.trim() === '')
            && item && typeof item === 'object' && item.defaultEnvironmentId !== undefined && environments) {
            try {
              if (typeof environments.mainDirectory === 'function') {
                const mainDirectory = environments.mainDirectory(item.defaultEnvironmentId);
                if (typeof mainDirectory === 'string' && mainDirectory.trim() !== '') workspacePath = mainDirectory;
              }
            } catch {
              /* try the environment resource fallback below */
            }
            if ((typeof workspacePath !== 'string' || workspacePath.trim() === '')
              && typeof environments.require === 'function') {
              try {
                const environment = environments.require(item.defaultEnvironmentId);
                const resource = Array.isArray(environment?.resources) ? environment.resources[0] : undefined;
                const directory = resource?.kind === 'dir' ? resource.path : resource?.path;
                if (typeof directory === 'string' && directory.trim() !== '') workspacePath = directory;
              } catch {
                /* ignore */
              }
            }
          }
          add(workspacePath, item?.title);
        }
      }
    } catch {
      /* optional service */
    }
    try {
      for (const entry of service.list()) if (entry?.cwd) add(entry.cwd);
    } catch {
      /* ignore */
    }
    try {
      const sessions = safeGet(ctx, 'sessions');
      if (sessions && typeof sessions.list === 'function') {
        const listed = sessions.list();
        for (const session of Array.isArray(listed) ? listed : []) {
          if (session?.header?.cwd) add(session.header.cwd);
        }
      }
    } catch {
      /* ignore */
    }
    try {
      const del = resolveDelegationPolicy(currentPolicy());
      for (const workspace of del.strictWorkspaces) add(workspace);
    } catch {
      /* ignore */
    }
    return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  // ---- Dynamic system sections per agent ------------------------------------------------
  const sectionDisposers = new Map();

  function installSections(agent) {
    const sid = agent?.session?.header?.id;
    if (typeof sid !== 'string' || sid === '') return;
    if (sectionDisposers.has(sid)) return;
    const prompt = agent?.ctx?.systemPrompt;
    if (!prompt || typeof prompt.section !== 'function') {
      logWarn(`agent ${sid.slice(0, 8)} has no systemPrompt.section; identity section skipped`);
      return;
    }
    const disposers = [];
    const baseOrder = (() => {
      try {
        const value = prompt.getSectionOrder?.('PERSONA_SUFFIX_SECTION');
        return typeof value === 'number' && Number.isFinite(value) ? value : 150;
      } catch {
        return 150;
      }
    })();
    try {
      disposers.push(prompt.section({
        name: 'agent-identity:lead',
        order: baseOrder,
        interpolate: false,
        replacement: LEAD_REPLACEMENT,
        retirement: LEAD_RETIREMENT,
        text: () => {
          try {
            const status = service.status(sid);
            const eff = pickIdentity(status);
            if (!eff || !shouldGrantLead(eff, currentPolicy())) return '';
            return renderLeadSection(eff);
          } catch {
            return '';
          }
        },
      }));
    } catch (error) {
      logWarn(`lead section registration failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      disposers.push(prompt.section({
        name: 'agent-identity:role',
        order: baseOrder + 1,
        interpolate: false,
        replacement: SUB_REPLACEMENT,
        retirement: SUB_RETIREMENT,
        text: () => {
          try {
            const status = service.status(sid);
            const eff = pickIdentity(status);
            if (!eff || !shouldGrantSubPrompt(eff, currentPolicy())) return '';
            return renderSubSection(eff);
          } catch {
            return '';
          }
        },
      }));
    } catch (error) {
      logWarn(`role section registration failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Lead delegation charter: only present while the effective identity is Main; the text
    // callback re-reads the optional prompt file on every assembly (hot reload, no restart).
    try {
      disposers.push(prompt.section({
        name: 'agent-identity:lead-charter',
        order: baseOrder + 2,
        interpolate: false,
        replacement: LEAD_CHARTER_REPLACEMENT,
        retirement: LEAD_CHARTER_RETIREMENT,
        text: () => {
          try {
            const status = service.status(sid);
            const eff = pickIdentity(status);
            if (!eff || eff.role !== 'main') return '';
            const leadCfg = currentPolicy()?.identity?.lead ?? {};
            const charterEnabled = leadCfg.charterEnabled !== undefined ? leadCfg.charterEnabled : leadCfg.enabled;
            if (charterEnabled === false) return '';
            return renderLeadCharter(eff, { home, policy: currentPolicy(), env });
          } catch {
            return '';
          }
        },
      }));
    } catch (error) {
      logWarn(`lead charter section registration failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Optional Sub execution note: empty unless the user supplies prompts.sub / prompts/sub.md.
    try {
      disposers.push(prompt.section({
        name: 'agent-identity:sub-charter',
        order: baseOrder + 3,
        interpolate: false,
        replacement: SUB_CHARTER_REPLACEMENT2,
        retirement: SUB_CHARTER_RETIREMENT2,
        text: () => {
          try {
            const status = service.status(sid);
            const eff = pickIdentity(status);
            if (!eff || eff.role !== 'sub') return '';
            return renderSubCharter(eff, { home, policy: currentPolicy(), env });
          } catch {
            return '';
          }
        },
      }));
    } catch (error) {
      logWarn(`sub charter section registration failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Coordination policy section (dynamic; rendered by lib/lead.js once the gate
    // implementation is present). Rebuilt on every prompt assembly so policy
    // patches take effect without a restart.
    try {
      disposers.push(prompt.section({
        name: 'agent-identity:coordination',
        order: baseOrder + 4,
        interpolate: false,
        replacement: COORDINATION_REPLACEMENT,
        retirement: COORDINATION_RETIREMENT,
        text: () => {
          try {
            const status = service.status(sid);
            const eff = pickIdentity(status);
            if (!eff || (eff.role !== 'main' && eff.role !== 'sub')) return '';
            if (typeof leadMod.renderCoordinationSection !== 'function') return '';
            return leadMod.renderCoordinationSection(eff, currentPolicy());
          } catch {
            return '';
          }
        },
      }));
    } catch (error) {
      logWarn(`coordination section registration failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (prompt && typeof prompt.context === 'function') {
      try {
        const order = Number.isFinite(currentPolicy()?.gate?.prompt?.contextOrder)
          ? currentPolicy().gate.prompt.contextOrder
          : 4711;
        disposers.push(prompt.context({
          name: 'agent-identity:cost-gate',
          order,
          text: (assembleContext) => renderGateContext(sid, agent, assembleContext),
        }));
      } catch (error) {
        logWarn(`cost-gate context registration failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    sectionDisposers.set(sid, disposers);
  }

  function disposeSections(sid) {
    const disposers = sectionDisposers.get(sid);
    if (!disposers) return;
    sectionDisposers.delete(sid);
    for (const dispose of disposers.reverse()) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* ignore */
      }
    }
  }

  function renderGateContext(sid, agent, assembleContext) {
    try {
      if (!gateMod.evaluateGateTurn) return '';
      const pol = currentPolicy();
      const status = service.status(sid);
      const eff = pickIdentity(status);
      if (!eff) return '';
      // DSH 0.4 removed modelSelection from the documented AssembleContext type; keep using
      // it when the runtime still supplies it, otherwise fall back explicitly to the agent route.
      const selection = assembleContext && typeof assembleContext === 'object' ? assembleContext.modelSelection : undefined;
      let route = resolveProviderModel(agent, selection);
      if (!route.provider) route = resolveProviderModel(agent);
      if (pol?.gate?.prompt?.skipLocalProviders !== false && route.provider
        && typeof gateMod.isLocalProvider === 'function' && gateMod.isLocalProvider(route.provider, pol)) {
        return '';
      }
      if (!route.provider) {
        // Without a provider the gate cannot know whether a schedule applies; do not inject.
        return '';
      }
      const now = Date.now();
      const holidayData = typeof gateMod.holidaySnapshot === 'function'
        ? gateMod.holidaySnapshot(now, pol, env)
        : undefined;
      const longTurn = (longTurnMod.longTurnStatusWithService && longTurnService)
        ? longTurnMod.longTurnStatusWithService(longTurnService, sid)
        : longTurnMod.longTurnStatus?.(ctx, sid);
      const { decision, line } = gateMod.evaluateGateTurn({
        identity: eff,
        provider: route.provider,
        model: route.model,
        now,
        policy: pol,
        holidayData,
        longTurn,
      });
      if (decision && decision.gated === true && decision.price !== 'cheap') {
        try {
          const wake = gateWakeMod.ensureLowPriceWake(ctx, { sessionId: sid, decision, log: logWarn });
          if (wake && typeof wake.then === 'function') wake.catch(() => {});
        } catch {
          /* optional watcher integration must never block prompt assembly */
        }
      }
      return typeof line === 'string' ? line : '';
    } catch {
      return '';
    }
  }

  // ---- Lifecycle hooks -----------------------------------------------------------------
  try {
    ctx.on('agent/created', ({ agent }) => {
      try {
        observeAgent(agent);
        installSections(agent);
        refreshWaitMasks();
        tryAttachFinishGuard();
      } catch (error) {
        logWarn(`agent/created failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  } catch (error) {
    logWarn(`agent/created hook unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    ctx.on('agent/disposed', ({ agent }) => {
      const sid = agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id;
      if (typeof sid === 'string') {
        disposeSections(sid);
        disposeWaitMask(sid);
        toolPolicyGuard.dispose(sid);
      }
    });
  } catch {
    /* optional */
  }
  // Existing live agents (plugin hot reload without a host restart): install sections now.
  try {
    const agents = safeGet(ctx, 'agents');
    const live = agents && typeof agents.list === 'function' ? agents.list() : [];
    for (const agent of live) {
      observeAgent(agent);
      installSections(agent);
    }
    refreshWaitMasks();
    tryAttachFinishGuard();
  } catch (error) {
    logWarn(`existing agents scan failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const maxAge = Number(currentPolicy()?.identity?.registryRetentionDays ?? 30);
    service.prune({ days: maxAge });
  } catch {
    /* best-effort */
  }

  // ---- Shell env / metered strip / gate clock integration ------------------------------
  try {
    shellEnvMod.registerShellEnv?.(ctx, {
      env,
      getPolicy: () => currentPolicy(),
      getIdentity: (agent) => getIdentityFor(agent),
      getLongTurn: (agent) => {
        try {
          if (!longTurnMod.longTurnStatusWithService) return 'off';
          const agSid = agent?.session?.header?.id ?? agent?.session?.id ?? '';
          return longTurnMod.longTurnStatusWithService(longTurnService, agSid).label;
        } catch {
          return 'off';
        }
      },
    });
  } catch (error) {
    logWarn(`shellEnv registration failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    meteredStripMod.registerMeteredStrip?.(ctx, {
      env,
      getPolicy: () => currentPolicy(),
      getIdentity: (agent) => getIdentityFor(agent),
    });
  } catch (error) {
    logWarn(`meteredStrip registration failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Cost-gate hold probe: keeps a resident long turn (dsh-longer-turn) parked
  // through soft/hard windows with zero model requests, and wakes the SAME turn
  // when the window turns cheap. Never promotes a standby turn.
  try {
    longTurnMod.registerCostGateHoldProbe?.(ctx, {
      env,
      getPolicy: () => currentPolicy(),
      getIdentity: (agent) => getIdentityFor(agent),
      log: logWarn,
      onService: (svc) => { longTurnService = svc; tryAttachFinishGuard(); },
    });
  } catch (error) {
    logWarn(`longTurn hold probe registration failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Register the host-native finish guard once now, and again when turnResident
  // becomes available; tryAttachFinishGuard is idempotent per service instance.
  tryAttachFinishGuard(ctx);
  scheduleFinishGuardMissingWarn();
  try {
    if (typeof ctx.inject === 'function') {
      const unmount = ctx.inject(['turnResident'], (runtimeCtx) => {
        try {
          if (!tryAttachFinishGuard(runtimeCtx)) warnFinishGuardMissingOnce();
        } catch {
          /* optional service */
        }
      });
      if (typeof unmount === 'function') finishGuardInjectDispose = unmount;
    }
  } catch (error) {
    logWarn(`turnResident injection for finish guard failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    gateClockMod.startGateClock?.(ctx, { env, getPolicy: () => currentPolicy() });
  } catch (error) {
    logWarn(`gateClock start failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Strict delegation: extensible pre-execute gate (prepend) plus a monotonic guard fallback.
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('tools/pre-execute', combinedPreExecute, { prepend: true });
    }
  } catch (error) {
    logWarn(`tools/pre-execute hook unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    if (ctx.tools && typeof ctx.tools.guard === 'function') {
      ctx.tools.guard(delegationGuard.guard);
    }
  } catch (error) {
    logWarn(`tools.guard hook unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  // v0.0.7 subagent & wrap-up policy guard fallback (wait_agent only; finish review
  // uses the pre-execute listener above because it needs async service access).
  try {
    if (ctx.tools && typeof ctx.tools.guard === 'function') {
      ctx.tools.guard(toolPolicyGuard.guard);
    }
  } catch (error) {
    logWarn(`tools.guard subagent policy hook unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }

  // ---- Tools ---------------------------------------------------------------------------
  try {
    ctx.tools.register(defineTool({
      name: 'dsh_bridge',
      description: 'Bridge to DSH sessions (list/read/send/reply/escalate/create/model/status/wait/raw/brief). Outgoing messages begin with a readable sender header ("> 来自 **Lead**（主代理 · 项目级）"); legacy XML envelopes are still parsed. send/reply/escalate always deliver by steer (interject into the target at its next step: Main→Sub, Main→Main, Sub→Main), never waiting for the target turn to end; the legacy steer flag is accepted but ignored. reply sends to your Lead/creator or last contact; escalate does the same and prepends [NEED_LEAD_DECISION] to the body. reply/escalate bypass the dispatch cost gate so reports and major gates reach the Lead. create registers the new session as Sub by default (role="main" for an explicit Main exception).',
      parameters: {
        action: { type: 'string', required: true, description: 'list | read | send | reply | escalate | create | model | status | wait | raw | brief' },
        sessionId: { type: 'string', description: 'target session (explicit override for reply/escalate; source session for status)' },
        count: { type: 'number', description: 'read: number of recent messages (default 20)' },
        text: { type: 'string', description: 'send/reply/escalate: message body' },
        steer: { type: 'boolean', description: 'legacy compatibility field; accepted but ignored — all send/reply/escalate deliveries always steer (interject)' },
        cwd: { type: 'string', description: 'create: working directory' },
        preset: { type: 'string', description: 'create: agent preset id' },
        role: { type: 'string', description: 'create: "sub" (default) or "main"' },
        provider: { type: 'string', description: 'model: provider id; send: optional gate route' },
        model: { type: 'string', description: 'model: model id; send: optional gate route' },
        effort: { type: 'string', description: 'model: reasoning effort' },
        timeoutSec: { type: 'number', description: 'wait: required positive timeout in seconds' },
        pollSec: { type: 'number', description: 'wait: poll interval in seconds' },
        untilFile: { type: 'string', description: 'wait: also require this file to exist' },
        method: { type: 'string', description: 'raw: RPC method' },
        args: { type: 'object', additionalProperties: true, description: 'raw: RPC args' },
        fromSession: { type: 'string', description: 'send/reply/escalate: sender session id (defaults to the calling session)' },
        fromName: { type: 'string', description: 'send/reply/escalate: sender display name when the sender is external' },
        events: { type: 'number', description: 'brief: max events' },
        maxChars: { type: 'number', description: 'brief: per-message truncation' },
        withErrors: { type: 'boolean', description: 'brief: keep error-like lines' },
        keepUser: { type: 'number', description: 'brief: keep last N user messages' },
        keepAssist: { type: 'number', description: 'brief: keep last N assistant messages' },
        force: { type: 'boolean', description: 'send: skip the dispatch cost-gate check' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJsonText,
      },
      execute: cleanExecute(async (args, exec) => {
        try {
          const caller = callerSessionId(exec);
          if (exec?.agent) observeAgent(exec.agent);
          const senderSid = args.fromSession || caller || '';
          let sender;
          if (senderSid) {
            let status = service.status(senderSid);
            if (!status && senderSid === caller && exec?.agent) {
              observeAgent(exec.agent);
              status = service.status(senderSid);
            }
            sender = status ? senderFromEffective(status.effective, senderSid) : externalSender(args.fromName, senderSid);
          } else {
            sender = externalSender(args.fromName);
          }
          return await dispatchBridge(args, {
            rpc: getRpc().rpc,
            service,
            policy: currentPolicy(),
            gate: gateMod,
            env,
            signal: exec?.signal,
            sender,
            resolveRoute: resolveSessionRoute,
            deliver: hostDelivery,
            onPendingChanged,
            now: Date.now(),
          });
        } catch (error) {
          if (error?.name === 'AbortError') throw error;
          return { ok: false, action: args.action, error: error instanceof Error ? error.message : String(error) };
        }
      }),
      presentCall: (args) => present(`dsh_bridge: ${args.action ?? ''}`, 'other', args.sessionId ?? args.cwd ?? args.text),
    }));

    ctx.tools.register(defineTool({
      name: 'agent_identity_status',
      description: 'Show the resolved identity (Main/Lead or Sub/Member), workspace level, runtime origin/delegationDepth, manual/global overrides and badge for a session (defaults to the calling session).',
      parameters: {
        sessionId: { type: 'string', description: 'session id; omitted = calling session' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJsonText,
      },
      execute: cleanExecute(async (args, exec) => {
        try {
          const caller = callerSessionId(exec);
          if (exec?.agent) observeAgent(exec.agent);
          const sid = args.sessionId || caller;
          if (!sid) return { ok: false, error: 'sessionId is required' };
          const status = service.status(sid) ?? await ensureObserved(sid);
          if (!status) return { ok: false, sessionId: sid, error: 'session not found in identity registry' };
          return { ok: true, ...status, delegation: delegationInfo(exec?.agent) };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }),
      presentCall: (args) => present('agent_identity_status', 'read', args.sessionId),
    }));

    ctx.tools.register(defineTool({
      name: 'agent_identity_override',
      description: 'Set or clear a manual identity override for a session (role main|sub, level project|task, name, identity Lead|Member; clear=true restores automatic resolution).',
      parameters: {
        sessionId: { type: 'string', description: 'session id; omitted = calling session' },
        role: { type: 'string', description: 'main | sub' },
        level: { type: 'string', description: 'project | task' },
        name: { type: 'string', description: 'display name' },
        identity: { type: 'string', description: 'Lead | Member' },
        clear: { type: 'boolean', description: 'clear the manual override and restore automatic resolution' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJsonText,
      },
      execute: cleanExecute(async (args, exec) => {
        try {
          const caller = callerSessionId(exec);
          if (exec?.agent) observeAgent(exec.agent);
          const sid = args.sessionId || caller;
          if (!sid) return { ok: false, error: 'sessionId is required' };
          if (!service.status(sid)) await ensureObserved(sid);
          const patch = {};
          for (const key of ['role', 'level', 'name', 'identity']) {
            if (args[key] !== undefined) patch[key] = args[key];
          }
          if (args.clear === true) patch.clear = true;
          const status = service.override(sid, patch, { by: 'tool' });
          return { ok: true, ...status };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }),
      presentCall: (args) => present('agent_identity_override', 'other', args.sessionId ?? args.role),
    }));

    ctx.tools.register(defineTool({
      name: 'agent_identity_policy',
      description: 'Read or update the dsh-agent-factory policy (single source of truth: identity/lead/globalOverride, gate schedules/bypass/enabled). action=get returns it; action=set applies a whitelisted patch.',
      parameters: {
        action: { type: 'string', required: true, description: 'get | set' },
        patch: { type: 'object', additionalProperties: true, description: 'set: partial policy patch (whitelisted fields)' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJsonText,
      },
      execute: cleanExecute(async (args) => {
        try {
          if (args.action === 'set') {
            if (!args.patch || typeof args.patch !== 'object') return { ok: false, error: 'patch object is required' };
            if (typeof policyMod.updatePolicy === 'function') {
              policyMod.updatePolicy({ home, env, patch: args.patch });
            } else {
              return { ok: false, error: 'updatePolicy unavailable' };
            }
            reloadPolicy();
            try {
              service.refresh();
            } catch {
              /* best-effort */
            }
            return { ok: true, policy: currentPolicy() };
          }
          if (args.action !== 'get') return { ok: false, error: `unknown action: ${args.action}` };
          return { ok: true, policy: currentPolicy() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }),
      presentCall: (args) => present('agent_identity_policy', 'read', args.action),
    }));
  } catch (error) {
    logWarn(`tool registration failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // ---- HTTP routes ---------------------------------------------------------------------
  let releaseReady = () => {};
  const ready = new Promise((resolve) => {
    releaseReady = resolve;
  });
  const routeDisposers = [];
  const mount = (scope) => {
    const server = safeGet(scope, 'webServer');
    if (!server || typeof server.register !== 'function') return;
    const guard = (handler) => (req, res) => {
      try {
        const answer = handler(req, res);
        if (answer && typeof answer.then === 'function') {
          answer.then(undefined, (error) => {
            sendJson(res, 500, { status: 'error', error: error instanceof Error ? error.message : String(error) });
          });
        }
      } catch (error) {
        sendJson(res, 500, { status: 'error', error: error instanceof Error ? error.message : String(error) });
      }
    };
    const routes = [
      ['/agent-identity/session', 'GET', guard(async (req, res) => {
        if (!readGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        const sid = url.searchParams.get('sessionId');
        if (!sid) return sendJson(res, 400, { status: 'error', error: 'sessionId is required' });
        const status = service.status(sid) ?? await ensureObserved(sid);
        if (!status) return sendJson(res, 404, { status: 'error', error: 'session not found', sessionId: sid });
        return sendJson(res, 200, status);
      })],
      ['/agent-identity/session/override', 'POST', guard(async (req, res) => {
        if (!writeGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          return sendJson(res, 400, { status: 'error', error: error.message });
        }
        const sid = body.sessionId;
        if (typeof sid !== 'string' || sid === '') return sendJson(res, 400, { status: 'error', error: 'sessionId is required' });
        if (!service.status(sid)) await ensureObserved(sid);
        const patch = {};
        for (const key of ['role', 'level', 'name', 'identity']) {
          if (body[key] !== undefined) patch[key] = body[key];
        }
        if (body.clear === true) patch.clear = true;
        try {
          const status = service.override(sid, patch, { by: 'ui' });
          return sendJson(res, 200, status);
        } catch (error) {
          return sendJson(res, 400, { status: 'error', error: error instanceof Error ? error.message : String(error) });
        }
      })],
      ['/agent-identity/policy', 'GET', guard(async (req, res) => {
        if (!readGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        return sendJson(res, 200, { ok: true, policy: currentPolicy() });
      })],
      ['/agent-identity/policy', 'POST', guard(async (req, res) => {
        if (!writeGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          return sendJson(res, 400, { status: 'error', error: error.message });
        }
        if (body.action === 'get') return sendJson(res, 200, { ok: true, policy: currentPolicy() });
        if (!body.patch || typeof body.patch !== 'object') return sendJson(res, 400, { status: 'error', error: 'patch object is required' });
        try {
          policyMod.updatePolicy({ home, env, patch: body.patch });
          reloadPolicy();
          service.refresh();
          return sendJson(res, 200, { ok: true, policy: currentPolicy() });
        } catch (error) {
          return sendJson(res, 400, { status: 'error', error: error instanceof Error ? error.message : String(error) });
        }
      })],
      ['/agent-identity/workspaces', 'GET', guard(async (req, res) => {
        if (!readGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        const workspaces = await listWorkspaces();
        return sendJson(res, 200, { ok: true, workspaces: workspaces.map((item) => item.path) });
      })],
      ['/agent-identity/settings', 'GET', guard(async (req, res) => {
        if (!readGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        const pol = currentPolicy();
        const del = resolveDelegationPolicy(pol);
        const workspaces = await listWorkspaces();
        const leadCfg = pol?.identity?.lead ?? {};
        return sendJson(res, 200, {
          ok: true,
          policy: pol,
          blockedTools: effectiveBlockedTools(pol),
          defaultBlockedTools: [...DEFAULT_BLOCKED_TOOLS],
          protectedTools: [...PROTECTED_TOOL_NAMES],
          workspaces,
          effective: {
            strict: del.strict,
            strictWorkspaces: del.strictWorkspaces,
            advisorOnly: del.advisorOnly,
            charterEnabled: leadCfg.charterEnabled !== undefined ? leadCfg.charterEnabled : leadCfg.enabled !== false,
            toastWarnings: pol?.identity?.toastWarnings !== false,
            gateEnabled: pol?.gate?.enabled !== false,
            messageHeaders: {
              main: pol?.identity?.messageHeaders?.main !== false,
              sub: pol?.identity?.messageHeaders?.sub !== false,
            },
            subFeedbackStyle: pol?.identity?.subFeedbackStyle === 'bubble' ? 'bubble' : 'request',
            interactionMode: pol?.identity?.interactionMode === 'bidirectional' ? 'bidirectional' : 'monitoring',
            subagentAutonomousTesting: pol?.identity?.subagentAutonomousTesting !== false,
            subagents: subagentsPolicyOf(pol),
          },
        });
      })],
      ['/agent-identity/bridge/create', 'POST', guard(async (req, res) => {
        if (!writeGuard(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        await ready;
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          return sendJson(res, 200, { ok: false, action: 'create', error: error.message });
        }
        let sender = externalSender(body.fromName, body.fromSession || '');
        if (body.fromSession) {
          const status = service.status(body.fromSession);
          if (status) sender = senderFromEffective(status.effective, body.fromSession);
        }
        const result = await dispatchBridge({
          action: 'create',
          cwd: body.cwd,
          preset: body.preset,
          role: body.role,
        }, {
          rpc: getRpc().rpc,
          service,
          policy: currentPolicy(),
          gate: gateMod,
          env,
          sender,
        });
        return sendJson(res, 200, result);
      })],
      // EXPERIMENTAL (0.0.4): same delivery layer as the dsh_bridge tool (host-native with RPC fallback).
      ['/agent-identity/bridge/send', 'POST', guard(async (req, res) => {
        if (!writeGuard(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        await ready;
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          return sendJson(res, 400, { ok: false, action: 'send', error: error.message });
        }
        const action = body.action === 'reply' || body.action === 'escalate' ? body.action : 'send';
        const fromSession = typeof body.fromSession === 'string' && body.fromSession !== ''
          ? body.fromSession
          : (env.DSH_SESSION_ID || '');
        let sender = externalSender(body.fromName, fromSession);
        if (fromSession) {
          let status = service.status(fromSession);
          if (!status) await ensureObserved(fromSession);
          status = status ?? service.status(fromSession);
          if (status) sender = senderFromEffective(status.effective, fromSession);
        }
        const result = await dispatchBridge({
          action,
          sessionId: body.sessionId,
          text: body.text,
          steer: true,
          force: body.force === true,
          provider: body.provider,
          model: body.model,
        }, {
          rpc: getRpc().rpc,
          service,
          policy: currentPolicy(),
          gate: gateMod,
          env,
          sender,
          resolveRoute: resolveSessionRoute,
          deliver: hostDelivery,
          onPendingChanged,
          now: Date.now(),
        });
        return sendJson(res, 200, result);
      })],
      ['/agent-identity/bridge/pending', 'GET', guard(async (req, res) => {
        if (!readGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        const sid = url.searchParams.get('sessionId');
        if (sid) {
          return sendJson(res, 200, { ok: true, sessionId: sid, pending: pendingBridgeMod.getPending({ env, sessionId: sid }) });
        }
        return sendJson(res, 200, { ok: true, pending: pendingBridgeMod.listPending({ env }) });
      })],
      ['/agent-identity/bridge/pending/clear', 'POST', guard(async (req, res) => {
        if (!writeGuard(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        await ready;
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: error.message });
        }
        if (typeof body.sessionId === 'string' && body.sessionId !== '') {
          const result = pendingBridgeMod.clearPending({ env, sessionId: body.sessionId });
          if (result.changed) onPendingChanged(body.sessionId);
          return sendJson(res, 200, { ok: true, sessionId: body.sessionId, cleared: result.changed ? 1 : 0 });
        }
        const result = pendingBridgeMod.clearAllPending({ env });
        return sendJson(res, 200, { ok: true, cleared: result.cleared });
      })],
    ];
    const routesByPath = new Map();
    for (const [path, method, handler] of routes) {
      if (!routesByPath.has(path)) routesByPath.set(path, {});
      routesByPath.get(path)[method] = handler;
    }
    for (const [path, methods] of routesByPath) {
      try {
        const wrapped = (req, res) => {
          const actual = String(req?.method ?? 'GET').toUpperCase();
          const method = actual === 'HEAD' && typeof methods.GET === 'function' ? 'GET' : actual;
          const handler = methods[method];
          if (typeof handler !== 'function') {
            return sendJson(res, 405, { status: 'error', error: 'method not allowed' });
          }
          return handler(req, res);
        };
        // DSH 0.4 rejects a second exact route for the same path ("webserver: duplicate exact route"),
        // so each path is registered once and dispatches by HTTP method.
        const dispose = server.register({ kind: 'exact', path, handler: wrapped });
        if (typeof dispose === 'function') routeDisposers.push(dispose);
      } catch (error) {
        logWarn(`route ${path} registration failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  try {
    if (typeof ctx.inject === 'function') {
      const unmount = ctx.inject(['webServer'], mount);
      if (typeof unmount === 'function') routeDisposers.push(unmount);
    } else {
      mount(ctx);
    }
  } catch (error) {
    logWarn(`webServer injection failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        for (const sid of [...sectionDisposers.keys()]) disposeSections(sid);
        for (const sid of [...waitMasks.keys()]) disposeWaitMask(sid);
        try {
          detachFinishGuard();
        } catch {
          /* ignore */
        }
        if (typeof finishGuardInjectDispose === 'function') {
          try {
            finishGuardInjectDispose();
          } catch {
            /* ignore */
          }
          finishGuardInjectDispose = null;
        }
        try {
          toolPolicyGuard.dispose();
        } catch {
          /* ignore */
        }
        for (const dispose of routeDisposers.reverse()) {
          try {
            if (typeof dispose === 'function') dispose();
          } catch {
            /* ignore */
          }
        }
      });
    }
  } catch {
    /* optional */
  }
  releaseReady();
}

export default { name, inject, apply };
