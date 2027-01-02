// Strict delegation guard: policy.delegation {strict, strictWorkspaces, blockedTools, advisorOnly}.
// Only an effective Main session whose cwd is inside a configured strict workspace is
// restricted, and only for tools listed in blockedTools that are not protected essentials.
// advisorOnly additionally blocks read/grep/glob for that Main (pure advisor/Lead mode).
// Pure helpers are exported for tests; createDelegationGuard wires the DSH hooks.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rotateLogIfLarge } from './fs-store.js';

// Default blocked set (from the t14 tool-hook research): heavy work a Lead must delegate.
export const DEFAULT_BLOCKED_TOOLS = ['write', 'edit', 'apply_patch', 'bash', 'run_code'];

// Extra tools blocked for a Main when policy.delegation.advisorOnly is true: the Main
// becomes a pure advisor/Lead and must delegate all reading/inspection to a Sub.
export const ADVISOR_BLOCKED_TOOLS = ['read', 'grep', 'glob'];

// Tools a Main must always keep: delegation, communication, reads, identity/policy, team and
// task-board coordination. Even if a user lists them in blockedTools they are never blocked.
export const PROTECTED_TOOL_NAMES = [
  'dsh_bridge', 'subagent', 'subagent_fork', 'workflow', 'send_message', 'list_agents',
  'wait_agent', 'interrupt_agent', 'ask_user_question', 'skill', 'todo_write',
  'read', 'grep', 'glob', 'list', 'status', 'bridge', 'identity', 'settings',
  'agent_identity_status', 'agent_identity_override', 'agent_identity_policy',
  'agent_identity_delegation',
];
const PROTECTED_TOOL_PREFIXES = ['agent_identity_', 'agent_teams_', 'task_board_', 'schedule_'];

export function isProtectedTool(name) {
  if (typeof name !== 'string' || name === '') return false;
  if (PROTECTED_TOOL_NAMES.includes(name)) return true;
  return PROTECTED_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** Resolve the delegation policy block with backward-compatible defaults (missing block = off). */
export function resolveDelegationPolicy(policy) {
  const raw = policy && typeof policy === 'object' && policy.delegation && typeof policy.delegation === 'object'
    ? policy.delegation
    : {};
  const strict = raw.strict === true;
  const strictWorkspaces = Array.isArray(raw.strictWorkspaces)
    ? raw.strictWorkspaces.filter((value) => typeof value === 'string' && value.trim() !== '')
    : [];
  const blockedTools = Array.isArray(raw.blockedTools)
    ? raw.blockedTools.filter((value) => typeof value === 'string' && value.trim() !== '')
    : [...DEFAULT_BLOCKED_TOOLS];
  const advisorOnly = raw.advisorOnly === true;
  return { strict, strictWorkspaces, blockedTools, advisorOnly };
}

/**
 * Blocked tools after removing protected essentials (duplicates collapsed).
 * With advisorOnly on, the read tools are added on top of the normal blocked set.
 */
export function effectiveBlockedTools(policy) {
  const { blockedTools, advisorOnly } = resolveDelegationPolicy(policy);
  const base = blockedTools.filter((name) => !isProtectedTool(name));
  return [...new Set(advisorOnly ? [...base, ...ADVISOR_BLOCKED_TOOLS] : base)];
}

/** Expand ~, resolve, and realpath an existing directory; returns null for non-absolute/invalid input. */
export function normalizeWorkspacePath(input, env = process.env) {
  if (typeof input !== 'string') return null;
  let value = input.trim();
  if (value === '') return null;
  const home = env?.HOME || os.homedir();
  if (value === '~') value = home;
  else if (value.startsWith('~/')) value = path.join(home, value.slice(2));
  if (!path.isAbsolute(value)) return null;
  const resolved = path.resolve(value);
  try {
    const real = fs.realpathSync(resolved);
    return stripTrailing(real);
  } catch {
    return stripTrailing(resolved);
  }
}

function stripTrailing(value) {
  if (value === '/') return '/';
  return value.replace(/\/+$/, '');
}

/**
 * True when `cwd` equals `workspace` or is a descendant of it.
 * Boundary-safe: `/a` matches `/a` and `/a/b`, never `/ab`.
 */
export function isPathWithin(cwd, workspace, env = process.env) {
  const c = normalizeWorkspacePath(cwd, env);
  const w = normalizeWorkspacePath(workspace, env);
  if (c === null || w === null) return false;
  if (w === '/') return c.startsWith('/');
  return c === w || c.startsWith(`${w}${path.sep}`);
}

/** Return the first strict workspace containing cwd (normalized), or null. */
export function matchStrictWorkspace(cwd, workspaces, env = process.env) {
  if (!Array.isArray(workspaces) || workspaces.length === 0) return null;
  const c = normalizeWorkspacePath(cwd, env);
  if (c === null) return null;
  for (const raw of workspaces) {
    const w = normalizeWorkspacePath(raw, env);
    if (w === null) continue;
    if (w === '/' ? c.startsWith('/') : (c === w || c.startsWith(`${w}${path.sep}`))) return w;
  }
  return null;
}

export function strictDenialMessage(tool, workspace) {
  return `[strict-delegation] Strict delegation is enabled in this workspace (${workspace}), so a Main session cannot call "${tool}" directly. Delegate this work to a subagent (dsh_bridge / subagent / subagent_fork), or ask the user to disable strict delegation in Settings; keep decisions, planning, acceptance, and small reads (read/glob/grep) for yourself.`;
}

export function advisorDenialMessage(tool, workspace) {
  return `[advisor-only] Advisor-only mode is enabled in this workspace (${workspace}), so a Main session cannot call "${tool}" directly. The Main acts only as advisor/Lead: delegate reading and all hands-on work to a subagent (dsh_bridge / subagent / subagent_fork), or ask the user to disable advisor-only mode in Settings. dsh_bridge, subagent and agent_identity_* tools stay available.`;
}

/**
 * Pure decision for one tool call.
 * @returns {{blocked:boolean, reason:string, tool?:string, workspace?:string, message?:string}}
 */
export function decideDelegation({ tool, identity, cwd, policy, env = process.env } = {}) {
  if (typeof tool !== 'string' || tool === '') return { blocked: false, reason: 'no-tool' };
  const del = resolveDelegationPolicy(policy);
  if (!del.strict) return { blocked: false, reason: 'advisory' };
  const advisorTool = del.advisorOnly && ADVISOR_BLOCKED_TOOLS.includes(tool);
  if (!advisorTool && isProtectedTool(tool)) return { blocked: false, reason: 'protected' };
  const blocked = effectiveBlockedTools(policy);
  if (!blocked.includes(tool)) return { blocked: false, reason: 'not-blocked' };
  if (!identity || identity.role !== 'main') return { blocked: false, reason: 'not-main' };
  const workspace = matchStrictWorkspace(cwd, del.strictWorkspaces, env);
  if (workspace === null) return { blocked: false, reason: 'outside-strict-workspace' };
  if (advisorTool) {
    return {
      blocked: true,
      reason: 'advisor-only',
      tool,
      workspace,
      message: advisorDenialMessage(tool, workspace),
    };
  }
  return { blocked: true, reason: 'strict-delegation', tool, workspace, message: strictDenialMessage(tool, workspace) };
}

/**
 * Build the host-side guard used by both `tools/pre-execute` and `ctx.tools.guard()`.
 * getPolicy/reloadPolicy is called per tool call so policy.json edits apply without a restart.
 */
export function createDelegationGuard({ getPolicy, reloadPolicy, getIdentity, env = process.env, home = '', log } = {}) {
  const stats = { total: 0, byTool: {}, last: null };
  const logDir = home ? path.join(home, 'logs') : '';

  function readPolicy() {
    try {
      if (typeof reloadPolicy === 'function') return reloadPolicy() ?? {};
    } catch {
      /* fall through to cached policy */
    }
    try {
      return typeof getPolicy === 'function' ? getPolicy() ?? {} : {};
    } catch {
      return {};
    }
  }

  function record(exec, decision, cwd) {
    const sid = exec?.agent?.session?.header?.id ?? exec?.agent?.session?.id ?? '';
    const at = new Date().toISOString();
    stats.total += 1;
    stats.byTool[decision.tool] = (stats.byTool[decision.tool] ?? 0) + 1;
    stats.last = {
      tool: decision.tool,
      workspace: decision.workspace,
      cwd: cwd ?? null,
      sessionId: sid,
      at,
    };
    if (logDir) {
      try {
        fs.mkdirSync(logDir, { recursive: true });
        const logFile = path.join(logDir, 'delegation.log');
        rotateLogIfLarge(logFile);
        fs.appendFileSync(
          logFile,
          `${JSON.stringify({ at, event: 'strict-delegation-denied', tool: decision.tool, workspace: decision.workspace, cwd: cwd ?? null, sessionId: sid })}\n`,
        );
      } catch {
        /* fail-soft */
      }
    }
    try {
      log?.(`strict delegation denied "${decision.tool}" for session ${sid.slice(0, 8)} in ${decision.workspace}`);
    } catch {
      /* ignore */
    }
  }

  /** Evaluate one call; returns undefined when allowed, or a guard denial object. */
  function evaluate(exec) {
    try {
      const tool = exec?.name;
      if (typeof tool !== 'string' || tool === '') return undefined;
      const policy = readPolicy();
      const del = resolveDelegationPolicy(policy);
      if (!del.strict) return undefined;
      const advisorTool = del.advisorOnly && ADVISOR_BLOCKED_TOOLS.includes(tool);
      if (!advisorTool && isProtectedTool(tool)) return undefined;
      if (!effectiveBlockedTools(policy).includes(tool)) return undefined;
      let identity = null;
      try {
        identity = typeof getIdentity === 'function' ? getIdentity(exec?.agent) ?? null : null;
      } catch {
        identity = null;
      }
      if (!identity || identity.role !== 'main') return undefined;
      const cwd = exec?.agent?.session?.header?.cwd;
      const decision = decideDelegation({ tool, identity, cwd, policy, env });
      if (!decision.blocked) return undefined;
      record(exec, decision, cwd);
      return {
        reason: decision.message,
        info: { name: 'StrictDelegationError', code: 'STRICT_DELEGATION_DENIED' },
      };
    } catch {
      return undefined; // fail-open: never break tool dispatch because of this guard
    }
  }

  /** tools/pre-execute waterfall listener (prepend:true). */
  async function preExecute(exec, next) {
    const denial = evaluate(exec);
    if (denial) return { kind: 'deny', reason: denial.reason, info: denial.info };
    return typeof next === 'function' ? next() : { kind: 'allow' };
  }

  /** ctx.tools.guard() monotonic fallback. */
  function guard(exec) {
    return evaluate(exec);
  }

  function getStats() {
    return { total: stats.total, byTool: { ...stats.byTool }, last: stats.last ? { ...stats.last } : null };
  }

  function resetStats() {
    stats.total = 0;
    for (const key of Object.keys(stats.byTool)) delete stats.byTool[key];
    stats.last = null;
  }

  return { evaluate, preExecute, guard, getStats, resetStats };
}

export default {
  DEFAULT_BLOCKED_TOOLS,
  ADVISOR_BLOCKED_TOOLS,
  PROTECTED_TOOL_NAMES,
  isProtectedTool,
  resolveDelegationPolicy,
  effectiveBlockedTools,
  normalizeWorkspacePath,
  isPathWithin,
  matchStrictWorkspace,
  strictDenialMessage,
  advisorDenialMessage,
  decideDelegation,
  createDelegationGuard,
};
