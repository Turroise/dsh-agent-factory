// lib/shell-env.js — contribute role/level/provider/model to DSH shell calls.
//
// Registers a `ctx.shellEnv` contributor (dsh-shell-env) so every model-facing
// bash execution gets trusted DSH_AGENT_* variables. enter_cheap.sh /
// cost_gate.sh / gated_run.sh read them (or explicit --role/--level/--provider/
// --model flags) to evaluate the role+model matrix.
//
// Keys are per-execution, derived from the calling agent; they are discarded /
// rebuilt by dsh-shell-env for every shell call.

import { loadPolicy } from './policy.js';
import { identityForSession } from './metered-strip.js';
import { longTurnLabelFor } from './long-turn.js';

export const SHELL_ENV_KEYS = {
  ROLE: 'DSH_AGENT_ROLE',
  LEVEL: 'DSH_AGENT_LEVEL',
  IDENTITY: 'DSH_AGENT_IDENTITY',
  NAME: 'DSH_AGENT_NAME',
  PROVIDER: 'DSH_AGENT_PROVIDER',
  MODEL: 'DSH_AGENT_MODEL',
  LONG_TURN: 'DSH_AGENT_LONG_TURN',
  CREATED_BY: 'DSH_AGENT_CREATED_BY',
};

const VARIABLES = {
  [SHELL_ENV_KEYS.ROLE]: { description: 'Resolved dsh-agent-identity role of this session (main|sub|unknown)' },
  [SHELL_ENV_KEYS.LEVEL]: { description: 'Resolved dsh-agent-identity level of this session (project|task|unknown)' },
  [SHELL_ENV_KEYS.IDENTITY]: { description: 'Resolved dsh-agent-identity identity label (Lead|Member|Unknown)' },
  [SHELL_ENV_KEYS.NAME]: { description: 'Resolved dsh-agent-identity display name of this session' },
  [SHELL_ENV_KEYS.PROVIDER]: { description: 'Provider of the current model route (for cost-gate role+model matrix)' },
  [SHELL_ENV_KEYS.MODEL]: { description: 'Model id of the current model route (for cost-gate role+model matrix)' },
  [SHELL_ENV_KEYS.LONG_TURN]: { description: 'Long-turn (turn-resident) state of this session: resident|auto|off' },
  [SHELL_ENV_KEYS.CREATED_BY]: { description: 'Identity creator of this session (dsh-bridge|user)' },
};

export function agentSessionId(agent) {
  const session = agent && agent.session;
  if (!session) return '';
  if (typeof session.id === 'string' && session.id) return session.id;
  if (session.header && typeof session.header.id === 'string') return session.header.id;
  return '';
}

function routeOf(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.provider !== 'string' || value.provider.length === 0) return null;
  return { provider: value.provider, model: typeof value.model === 'string' ? value.model : '' };
}

/**
 * Best-effort live provider/model for one agent.
 * Priority: explicit modelSelection -> agent.model.current() (reflects a pending
 * model switch immediately; requestHeader only shows the last completed request)
 * -> session request header -> agent options.
 */
export function providerModelForAgent(agent, modelSelection) {
  const explicit = routeOf(modelSelection);
  if (explicit) return explicit;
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
 * Register the shell-env contributor. Returns the disposer, or null when the
 * shellEnv service is unavailable (the plugin still works; scripts fall back to
 * DSH_SESSION_ID + registry lookup).
 *
 * options: { env, getPolicy(), getIdentity(agent) } — getIdentity may be sync.
 */
export function registerShellEnv(ctx, options = {}) {
  const env = options.env || process.env;
  const resolve = (execution) => {
    try {
      const agent = execution && execution.agent ? execution.agent : null;
      const sessionId = agentSessionId(agent);
      const policy = options.getPolicy ? options.getPolicy(agent) : null;
      let pol = policy;
      if (!pol) {
        try {
          pol = loadPolicy({ env });
        } catch {
          pol = null;
        }
      }
      let identity = null;
      if (options.getIdentity) {
        try {
          identity = options.getIdentity(agent);
          if (identity && typeof identity.then === 'function') identity = null;
        } catch {
          identity = null;
        }
      }
      if (!identity) identity = identityForSession(sessionId, env, pol);
      const route = providerModelForAgent(agent);
      const role = identity && typeof identity.role === 'string' ? identity.role : 'unknown';
      const level = identity && typeof identity.level === 'string' ? identity.level : 'unknown';
      const createdBy = identity && typeof identity.createdBy === 'string' && identity.createdBy
        ? identity.createdBy
        : (identity && identity.source === 'bridge' ? 'dsh-bridge' : 'user');
      let longTurn = 'off';
      try {
        if (options.getLongTurn) {
          const value = options.getLongTurn(agent);
          if (typeof value === 'string' && value) longTurn = value;
          else if (value && typeof value === 'object') longTurn = value.label || (value.resident === true ? 'resident' : 'off');
        } else {
          longTurn = longTurnLabelFor(ctx, sessionId);
        }
      } catch {
        longTurn = 'off';
      }
      return {
        [SHELL_ENV_KEYS.ROLE]: role,
        [SHELL_ENV_KEYS.LEVEL]: level,
        [SHELL_ENV_KEYS.IDENTITY]: identity && typeof identity.identity === 'string' ? identity.identity : '',
        [SHELL_ENV_KEYS.NAME]: identity && typeof identity.name === 'string' ? identity.name : '',
        [SHELL_ENV_KEYS.PROVIDER]: route.provider || '',
        [SHELL_ENV_KEYS.MODEL]: route.model || '',
        [SHELL_ENV_KEYS.LONG_TURN]: longTurn,
        [SHELL_ENV_KEYS.CREATED_BY]: createdBy,
      };
    } catch {
      return {
        [SHELL_ENV_KEYS.ROLE]: 'unknown',
        [SHELL_ENV_KEYS.LEVEL]: 'unknown',
        [SHELL_ENV_KEYS.IDENTITY]: '',
        [SHELL_ENV_KEYS.NAME]: '',
        [SHELL_ENV_KEYS.PROVIDER]: '',
        [SHELL_ENV_KEYS.MODEL]: '',
        [SHELL_ENV_KEYS.LONG_TURN]: 'off',
        [SHELL_ENV_KEYS.CREATED_BY]: 'user',
      };
    }
  };
  const contributor = {
    name: 'agent-identity',
    variables: VARIABLES,
    resolve,
  };
  const registerWith = (registry) => {
    if (!registry || typeof registry.register !== 'function') return null;
    try {
      return registry.register(contributor);
    } catch {
      return null;
    }
  };
  let registry = null;
  try {
    registry = ctx && ctx.shellEnv ? ctx.shellEnv : (typeof ctx.get === 'function' ? ctx.get('shellEnv') : null);
  } catch {
    registry = null;
  }
  const direct = registerWith(registry);
  if (direct !== null) return direct;
  // shellEnv may not be ready at apply() time: defer via ctx.inject (same pattern
  // as DSH's own web-runtime contributor).
  try {
    if (ctx && typeof ctx.inject === 'function') {
      let dispose = null;
      ctx.inject(['shellEnv'], (runtimeCtx) => {
        try {
          const r = runtimeCtx && runtimeCtx.shellEnv
            ? runtimeCtx.shellEnv
            : (runtimeCtx && typeof runtimeCtx.get === 'function' ? runtimeCtx.get('shellEnv') : null);
          dispose = registerWith(r);
        } catch {
          dispose = null;
        }
      });
      return () => {
        try {
          if (typeof dispose === 'function') dispose();
        } catch {
          /* ignore */
        }
      };
    }
  } catch {
    /* optional service */
  }
  return null;
}

export default { SHELL_ENV_KEYS, registerShellEnv, providerModelForAgent, agentSessionId };
