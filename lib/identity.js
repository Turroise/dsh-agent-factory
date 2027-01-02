// Pure identity resolver: runtime header + bridge marker + manual/global overrides + workspace level.
// No I/O besides read-only filesystem checks for git roots; safe to unit test in isolation.
import fs from 'node:fs';
import path from 'node:path';

const GIT_CACHE = new Map();
const GIT_CACHE_MAX = 2048;
export const DEFAULT_GIT_CACHE_TTL_MS = 30_000;

export function clearGitCache() {
  GIT_CACHE.clear();
}

/**
 * Find the nearest ancestor `<projectRoot>` such that `dir` is `<projectRoot>/tasks/<name>(/...)`
 * and `<projectRoot>` contains `AGENTS.md` or `.git`.
 */
export function findTaskAncestor(dir) {
  if (typeof dir !== 'string' || dir === '') return null;
  const parts = dir.split(path.sep);
  for (let i = parts.length - 2; i > 0; i -= 1) {
    if (parts[i] === 'tasks' && i + 1 < parts.length) {
      const candidate = parts.slice(0, i).join(path.sep) || path.sep;
      if (fs.existsSync(path.join(candidate, 'AGENTS.md')) || fs.existsSync(path.join(candidate, '.git'))) {
        return candidate;
      }
    }
  }
  return null;
}

function realDirectory(value) {
  try {
    const stat = fs.statSync(value);
    if (!stat.isDirectory()) return null;
    return fs.realpathSync(value);
  } catch {
    return null;
  }
}

/**
 * Nearest ancestor (including `cwd`) that carries a `.git` entry.
 * `.git` may be a directory or a file (worktree / submodule), so existence is enough.
 */
export function findGitRoot(cwd) {
  const real = realDirectory(cwd);
  if (real === null) return null;
  let dir = real;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Workspace level relative to the project root:
 * - inside a git repository:
 *   - if `gitRoot` itself lives under `<ancestor>/tasks/<name>` and `<ancestor>` has
 *     `AGENTS.md` or `.git`, return `{ level: 'task', projectRoot: ancestor }` (nested git repo)
 *   - otherwise: cwd == root -> "project"; true subdirectory -> "task"
 * - outside git: `<root>/tasks/<name>` with root/AGENTS.md or root/.git -> "task"; otherwise "project"
 * - missing/unreadable cwd -> "unknown"
 */
export function detectWorkspaceLevel(cwd, options = {}) {
  const empty = { level: 'unknown', projectRoot: null };
  if (typeof cwd !== 'string' || cwd.trim() === '') return empty;
  const real = realDirectory(cwd);
  if (real === null) return empty;
  const cache = options.cache instanceof Map ? options.cache : GIT_CACHE;
  const ttlMs = typeof options.cacheTtlMs === 'number' && Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0
    ? options.cacheTtlMs
    : DEFAULT_GIT_CACHE_TTL_MS;
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const cached = cache.get(real);
  if (cached !== undefined) {
    if (cached && typeof cached === 'object' && 'value' in cached && 'expiresAt' in cached) {
      if (ttlMs === 0 || now < cached.expiresAt) return cached.value;
      cache.delete(real);
    } else {
      return cached;
    }
  }

  const gitRoot = findGitRoot(real);
  let result;
  if (gitRoot !== null) {
    const taskAncestor = findTaskAncestor(gitRoot);
    if (taskAncestor !== null) {
      result = { level: 'task', projectRoot: taskAncestor };
    } else {
      const rel = path.relative(gitRoot, real);
      const isProject = rel === '' || rel === '.';
      const outside = rel.startsWith('..') || path.isAbsolute(rel);
      result = { level: isProject || outside ? 'project' : 'task', projectRoot: gitRoot };
    }
  } else {
    const taskAncestor = findTaskAncestor(real);
    result = taskAncestor !== null
      ? { level: 'task', projectRoot: taskAncestor }
      : { level: 'project', projectRoot: real };
  }
  if (cache.size >= GIT_CACHE_MAX) cache.clear();
  cache.set(real, { value: result, expiresAt: now + ttlMs });
  return result;
}

export function renderLeadName(template, sessionId) {
  const short = sessionId ? String(sessionId).slice(0, 8) : '';
  const tpl = typeof template === 'string' && template.trim() !== '' ? template.trim() : 'Lead';
  return tpl.replaceAll('{short}', short || 'unknown');
}

export function defaultNameFor(role, sessionId, identityPolicy = {}) {
  const short = sessionId ? String(sessionId).slice(0, 8) : 'unknown';
  if (role === 'main') return renderLeadName(identityPolicy?.lead?.nameTemplate ?? 'Lead', sessionId);
  if (role === 'sub') return `Sub-${short}`;
  return 'Unknown';
}

function normalizeHeader(header) {
  if (!header || typeof header !== 'object') return { valid: false };
  const origin = header.origin;
  if (origin !== undefined && origin !== null && !['subagent', 'side', 'rewind'].includes(origin)) {
    return { valid: false };
  }
  const depthRaw = header.delegationDepth;
  const depth = typeof depthRaw === 'number' && Number.isFinite(depthRaw) && depthRaw >= 0 ? depthRaw : 0;
  const parentSession = typeof header.parentSession === 'string' && header.parentSession !== ''
    ? header.parentSession
    : undefined;
  return {
    valid: true,
    origin: origin === null || origin === undefined ? undefined : origin,
    delegationDepth: depth,
    parentSession,
  };
}

function identityPolicyOf(policy) {
  if (policy && typeof policy === 'object' && policy.identity && typeof policy.identity === 'object') {
    return policy.identity;
  }
  return policy && typeof policy === 'object' ? policy : {};
}

/**
 * resolveIdentity(input, policy) -> effective identity.
 * Priority: globalOverride > manual > bridge (Sub) > runtime subagent/depth (Sub)
 *           > side/rewind inherit parent > ordinary session (Main) > unknown (managed).
 */
export function resolveIdentity(input = {}, policy = {}) {
  const ip = identityPolicyOf(policy);
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
  const headerCwd = input.header && typeof input.header.cwd === 'string' ? input.header.cwd : undefined;
  const cwd = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : headerCwd;
  const h = normalizeHeader(input.header);
  const bridge = input.bridge === true || input.createdBy === 'dsh-bridge' || input.createdBy === 'bridge';
  const manual = input.manual && typeof input.manual === 'object' ? input.manual : null;
  const globalOverride = ip.globalOverride && typeof ip.globalOverride === 'object' ? ip.globalOverride : null;
  const parent = input.parent && ['main', 'sub'].includes(input.parent.role) ? input.parent : null;

  let role;
  let source;
  let inheritedLevel = null;

  if (bridge) {
    role = 'sub';
    source = 'bridge';
  } else if (!h.valid) {
    role = 'unknown';
    source = 'unknown';
  } else if (h.origin === 'subagent' || h.delegationDepth > 0) {
    role = 'sub';
    source = 'runtime';
  } else if (h.origin === 'side' || h.origin === 'rewind') {
    if (parent !== null) {
      role = parent.role;
      source = 'inherit';
      if (parent.level === 'project' || parent.level === 'task') inheritedLevel = parent.level;
    } else {
      role = 'unknown';
      source = 'inherit';
    }
  } else {
    role = 'main';
    source = 'gui';
  }

  const detected = detectWorkspaceLevel(cwd, { cache: input.cache });
  let level = inheritedLevel ?? detected.level;
  const projectRoot = detected.projectRoot;

  let explicitIdentity = null;
  let explicitName = null;
  const applyOverride = (ov, src) => {
    if (!ov || typeof ov !== 'object') return;
    let touched = false;
    if (ov.role === 'main' || ov.role === 'sub') {
      role = ov.role;
      touched = true;
      if (ov.identity === undefined) explicitIdentity = null;
      if (ov.name === undefined) explicitName = null;
    }
    if (ov.level === 'project' || ov.level === 'task') {
      level = ov.level;
      touched = true;
    }
    if (ov.identity === 'Lead' || ov.identity === 'Member') {
      explicitIdentity = ov.identity;
      touched = true;
    }
    if (typeof ov.name === 'string' && ov.name.trim() !== '') {
      explicitName = ov.name.trim();
      touched = true;
    }
    if (touched) source = src;
  };
  applyOverride(manual, 'manual');
  applyOverride(globalOverride, 'global-override');

  let identity = explicitIdentity;
  if (identity === null) {
    identity = role === 'main' ? 'Lead' : role === 'sub' ? 'Member' : 'Unknown';
  }
  let name = explicitName;
  if (name === null) name = defaultNameFor(role, sessionId, ip);

  const out = {
    sessionId,
    role,
    level,
    source,
    createdBy: bridge ? 'dsh-bridge' : 'user',
    identity,
    name,
    managed: role === 'unknown',
  };
  if (h.valid) {
    if (h.origin !== undefined) out.origin = h.origin;
    out.delegationDepth = h.delegationDepth;
    if (h.parentSession !== undefined) out.parentSession = h.parentSession;
  }
  if (cwd !== undefined) out.cwd = cwd;
  if (projectRoot !== null) out.projectRoot = projectRoot;
  return out;
}

export default {
  resolveIdentity,
  detectWorkspaceLevel,
  findGitRoot,
  findTaskAncestor,
  clearGitCache,
  renderLeadName,
  defaultNameFor,
  DEFAULT_GIT_CACHE_TTL_MS,
};
