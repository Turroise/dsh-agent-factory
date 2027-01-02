// dsh-agent-factory host entry: thin orchestrator wiring the identity service,
// dynamic prompt sections, role/level + cost-gate stripping, title-fix sanitizer,
// shellEnv, turn-resident probes/finish-guard/wake-source, DSH tools, and HTTP routes.
// Every listener/probe/hook/disposer is collected in a disposer bag and cleaned up on unload.
import path from 'node:path';
import * as policyMod from './policy.js';
import * as shellEnvMod from './shell-env.js';
import * as meteredStripMod from './metered-strip.js';
import * as gateClockMod from './gate-clock.js';
import * as longTurnMod from './long-turn.js';
import * as leadMod from './lead.js';
import * as finishReviewMod from './finish-review.js';
import * as linksMod from './links.js';
import * as pendingBridgeMod from './pending-bridge.js';
import * as titleFixMod from './title-fix.js';
import { createIdentityService } from './registry.js';
import { clearGitCache } from './identity.js';
import { createRpc } from './rpc.js';
import { createHostDelivery } from './delivery.js';
import {
  createDelegationGuard,
  resolveDelegationPolicy,
  effectiveBlockedTools,
  matchStrictWorkspace,
  normalizeWorkspacePath,
} from './delegation.js';
import { safeGet, providerModelForAgent, createDisposerBag } from './host-utils.js';
import { createSectionManager } from './sections.js';
import { registerTools } from './tools.js';
import { mountRoutes } from './routes.js';

export const name = 'dsh-agent-factory';
export const inject = ['tools'];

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

  const disposers = createDisposerBag();

  let policy = {};
  try {
    const detailed = policyMod.loadPolicyDetailed({ home, env });
    policy = detailed.policy;
    for (const warning of detailed.warnings || []) logWarn(warning);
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
  let finishGuardMissingWarned = false;
  let finishGuardWarnTimer = null;
  const waitMasks = new Map();

  const reloadPolicy = () => {
    try {
      const detailed = policyMod.loadPolicyDetailed({ home, env });
      policy = detailed.policy;
      for (const warning of detailed.warnings || []) logWarn(warning);
    } catch (error) {
      logWarn(`reloadPolicy failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      clearGitCache();
    } catch {
      /* ignore */
    }
    try {
      refreshWaitMasks();
    } catch {
      /* optional */
    }
    return policy;
  };

  const service = createIdentityService({ home, policy: currentPolicy, log: logWarn });
  disposers.add(service.onChange((payload) => {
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
  }));

  let rpcClient = null;
  const getRpc = () => {
    if (rpcClient === null) rpcClient = createRpc({ env });
    return rpcClient;
  };
  disposers.add(() => {
    try {
      rpcClient?.invalidate?.();
    } catch {
      /* ignore */
    }
    rpcClient = null;
  });

  const hostDelivery = createHostDelivery({ ctx, log: logWarn });

  function isSessionLiveForPending(sessionId) {
    try {
      const agents = safeGet(ctx, 'agents');
      const sessions = safeGet(ctx, 'sessions');
      const hasAgents = Boolean(agents && typeof agents.get === 'function');
      const hasSessions = Boolean(sessions && typeof sessions.get === 'function');
      if (!hasAgents && !hasSessions) return true;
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

  try {
    const pruned = pendingBridgeMod.prunePendingOnStartup({ env, isLive: isSessionLiveForPending });
    if (pruned.removed > 0) {
      logWarn(`pending-bridge: pruned ${pruned.removed} stale pending record(s) (expired=${pruned.removedExpired}, dead=${pruned.removedDead}, kept=${pruned.kept})`);
    }
  } catch {
    /* fail-soft */
  }
  const holdProbe = pendingBridgeMod.registerBridgeHoldProbe(ctx, { env, log: logWarn });
  disposers.add(() => holdProbe.dispose());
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

  let syntheticHeaderWarned = false;
  async function ensureObserved(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    let status = observeLiveSession(sessionId);
    if (status) return status;
    try {
      const sessionQuery = safeGet(ctx, 'sessionQuery');
      if (sessionQuery && typeof sessionQuery.listSessions === 'function') {
        const records = await sessionQuery.listSessions();
        if (Array.isArray(records)) {
          const record = records.find((item) => item?.header?.id === sessionId);
          if (record?.header) {
            service.observe({ sessionId, header: record.header, cwd: record.header.cwd });
            status = service.status(sessionId);
            if (status) return status;
          }
        }
      }
    } catch {
      /* fall through to synthetic header */
    }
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
  disposers.add(() => {
    for (const sid of [...waitMasks.keys()]) disposeWaitMask(sid);
  });

  function resolveSessionRoute(sessionId) {
    try {
      const agents = safeGet(ctx, 'agents');
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
      if (!agent) return { provider: '', model: '' };
      return providerModelForAgent(agent);
    } catch {
      return { provider: '', model: '' };
    }
  }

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
  disposers.add(() => toolPolicyGuard.dispose());

  const combinedPreExecute = (exec, next) => delegationGuard.preExecute(exec, () => toolPolicyGuard.preExecute(exec, next));

  function finishGuardServiceOf(targetCtx) {
    return safeGet(targetCtx || ctx, 'turnResident') || safeGet(ctx, 'turnResident') || longTurnService || null;
  }

  function warnFinishGuardMissingOnce() {
    if (finishGuardMissingWarned || hostFinishGuardActive) return;
    finishGuardMissingWarned = true;
    logWarn('turnResident.registerFinishGuard unavailable (no dsh-longer-turn/turnResident service); keeping pre-execute finish fallback');
  }

  function detachFinishGuard(targetService) {
    const svc = targetService || hostFinishGuardService || finishGuardServiceOf(ctx);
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
          /* fallback below */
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
        registration.then(() => {}, () => {});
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
  disposers.add(() => detachFinishGuard());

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
          if ((typeof workspacePath !== 'string' || workspacePath.trim() === '')
            && item && typeof item === 'object' && item.defaultEnvironmentId !== undefined && environments) {
            try {
              if (typeof environments.mainDirectory === 'function') {
                const mainDirectory = environments.mainDirectory(item.defaultEnvironmentId);
                if (typeof mainDirectory === 'string' && mainDirectory.trim() !== '') workspacePath = mainDirectory;
              }
            } catch {
              /* try resource fallback */
            }
            if ((typeof workspacePath !== 'string' || workspacePath.trim() === '')
              && typeof environments.require === 'function') {
              try {
                const environment = environments.require(item.defaultEnvironmentId);
                const resource = Array.isArray(environment?.resources) ? environment.resources[0] : undefined;
                if (typeof resource?.path === 'string' && resource.path.trim() !== '') workspacePath = resource.path;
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

  const sections = createSectionManager({
    ctx,
    service,
    home,
    env,
    currentPolicy,
    pickIdentity,
    resolveProviderModel: providerModelForAgent,
    getLongTurnService: () => longTurnService,
    logWarn,
  });
  disposers.add(() => sections.disposeAll());

  // ---- Lifecycle hooks -----------------------------------------------------------------
  try {
    disposers.add(ctx.on('agent/created', ({ agent }) => {
      try {
        observeAgent(agent);
        sections.installSections(agent);
        refreshWaitMasks();
        tryAttachFinishGuard();
      } catch (error) {
        logWarn(`agent/created failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }));
  } catch (error) {
    logWarn(`agent/created hook unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    disposers.add(ctx.on('agent/disposed', ({ agent }) => {
      const sid = agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id;
      if (typeof sid === 'string') {
        sections.disposeSections(sid);
        disposeWaitMask(sid);
        toolPolicyGuard.dispose(sid);
      }
    }));
  } catch {
    /* optional */
  }

  // Hot-reload existing live agents.
  try {
    const agents = safeGet(ctx, 'agents');
    const live = agents && typeof agents.list === 'function' ? agents.list() : [];
    for (const agent of live) {
      observeAgent(agent);
      sections.installSections(agent);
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

  // ---- Integrations (every disposer tracked) -------------------------------------------
  try {
    disposers.add(shellEnvMod.registerShellEnv?.(ctx, {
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
    }));
  } catch (error) {
    logWarn(`shellEnv registration failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const stripHandle = meteredStripMod.registerMeteredStrip?.(ctx, {
      env,
      getPolicy: () => currentPolicy(),
      getIdentity: (agent) => getIdentityFor(agent),
      report: (entry) => {
        if (entry && entry.event === 'unpaired-marker') {
          logWarn(`strip skipped due to unpaired marker (${entry.reason}): ${entry.beginMarker}`);
        }
      },
    });
    if (stripHandle && typeof stripHandle.dispose === 'function') disposers.add(() => stripHandle.dispose());
  } catch (error) {
    logWarn(`meteredStrip registration failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    disposers.add(titleFixMod.registerTitleFix?.(ctx, { log: logWarn }));
  } catch (error) {
    logWarn(`titleFix registration failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    disposers.add(longTurnMod.registerCostGateHoldProbe?.(ctx, {
      env,
      getPolicy: () => currentPolicy(),
      getIdentity: (agent) => getIdentityFor(agent),
      log: logWarn,
      onService: (svc) => {
        longTurnService = svc;
        tryAttachFinishGuard();
      },
    }));
  } catch (error) {
    logWarn(`longTurn hold probe registration failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  tryAttachFinishGuard(ctx);
  try {
    finishGuardWarnTimer = setTimeout(() => {
      try {
        if (hostFinishGuardActive) return;
        const svc = finishGuardServiceOf(ctx);
        if (svc && typeof svc.registerFinishGuard === 'function') return;
        warnFinishGuardMissingOnce();
      } catch {
        /* ignore */
      }
    }, 100);
    if (typeof finishGuardWarnTimer.unref === 'function') finishGuardWarnTimer.unref();
    disposers.add(() => {
      if (finishGuardWarnTimer !== null) {
        clearTimeout(finishGuardWarnTimer);
        finishGuardWarnTimer = null;
      }
    });
  } catch {
    /* ignore */
  }
  try {
    if (typeof ctx.inject === 'function') {
      disposers.add(ctx.inject(['turnResident'], (runtimeCtx) => {
        try {
          if (!tryAttachFinishGuard(runtimeCtx)) warnFinishGuardMissingOnce();
        } catch {
          /* optional service */
        }
      }));
    }
  } catch (error) {
    logWarn(`turnResident injection for finish guard failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    disposers.add(gateClockMod.startGateClock?.(ctx, { env, getPolicy: () => currentPolicy() }));
  } catch (error) {
    logWarn(`gateClock start failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    if (typeof ctx.on === 'function') {
      disposers.add(ctx.on('tools/pre-execute', combinedPreExecute, { prepend: true }));
    }
  } catch (error) {
    logWarn(`tools/pre-execute hook unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    if (ctx.tools && typeof ctx.tools.guard === 'function') {
      disposers.add(ctx.tools.guard(delegationGuard.guard));
      disposers.add(ctx.tools.guard(toolPolicyGuard.guard));
    }
  } catch (error) {
    logWarn(`tools.guard hook unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }

  registerTools({
    ctx,
    env,
    home,
    service,
    currentPolicy,
    reloadPolicy,
    observeAgent,
    ensureObserved,
    getRpc,
    hostDelivery,
    resolveSessionRoute,
    onPendingChanged,
    delegationInfo,
    logWarn,
  });

  let releaseReady = () => {};
  const ready = new Promise((resolve) => {
    releaseReady = resolve;
  });
  disposers.add(mountRoutes({
    ctx,
    ready,
    env,
    home,
    service,
    currentPolicy,
    reloadPolicy,
    ensureObserved,
    subagentsPolicyOf,
    listWorkspaces,
    getRpc,
    resolveSessionRoute,
    hostDelivery,
    onPendingChanged,
    logWarn,
  }));

  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => disposers.dispose());
    }
  } catch {
    /* optional */
  }
  releaseReady();
}

export default { name, inject, apply };
