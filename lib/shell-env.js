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
import { safeGet, sessionIdOf as agentSessionId, providerModelForAgent } from './host-utils.js';

export { agentSessionId, providerModelForAgent };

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
  [SHELL_ENV_KEYS.ROLE]: { description: 'Resolved dsh-agent-factory role of this session (main|sub|unknown)' },
  [SHELL_ENV_KEYS.LEVEL]: { description: 'Resolved dsh-agent-factory level of this session (project|task|unknown)' },
  [SHELL_ENV_KEYS.IDENTITY]: { description: 'Resolved dsh-agent-factory identity label (Lead|Member|Unknown)' },
  [SHELL_ENV_KEYS.NAME]: { description: 'Resolved dsh-agent-factory display name of this session' },
  [SHELL_ENV_KEYS.PROVIDER]: { description: 'Provider of the current model route (for cost-gate role+model matrix)' },
  [SHELL_ENV_KEYS.MODEL]: { description: 'Model id of the current model route (for cost-gate role+model matrix)' },
  [SHELL_ENV_KEYS.LONG_TURN]: { description: 'Long-turn (turn-resident) state of this session: resident|auto|off' },
  [SHELL_ENV_KEYS.CREATED_BY]: { description: 'Identity creator of this session (dsh-bridge|user)' },
};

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
  let registry = safeGet(ctx, 'shellEnv') ?? null;
  const direct = registerWith(registry);
  if (direct !== null) return direct;
  // shellEnv may not be ready at apply() time: defer via ctx.inject (same pattern
  // as DSH's own web-runtime contributor).
  try {
    if (ctx && typeof ctx.inject === 'function') {
      let dispose = null;
      let disposeInject = null;
      const unmount = ctx.inject(['shellEnv'], (runtimeCtx) => {
        try {
          const r = safeGet(runtimeCtx, 'shellEnv');
          dispose = registerWith(r);
        } catch {
          dispose = null;
        }
      });
      if (typeof unmount === 'function') disposeInject = unmount;
      return () => {
        for (const fn of [dispose, disposeInject]) {
          try {
            if (typeof fn === 'function') fn();
          } catch {
            /* ignore */
          }
        }
        dispose = null;
        disposeInject = null;
      };
    }
  } catch {
    /* optional service */
  }
  return null;
}

export default { SHELL_ENV_KEYS, registerShellEnv, providerModelForAgent, agentSessionId };
