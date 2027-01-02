// lib/links.js — cross-session contact book for dsh_bridge reply / escalate.
//
// Stored at $DSH_HOME/agent-identity/links.json (resolveHome(env)/links.json),
// written atomically and fail-soft: a broken sidecar must never break messaging.
//
// Shape:
//   { "version": 1,
//     "links": {
//       "<sessionId>": { "lead": "<sessionId>|null",
//                        "lastInbound": "<sessionId>|null",
//                        "updatedAt": "<iso>" } } }

import fs from 'node:fs';
import path from 'node:path';
import { resolveHome } from './policy.js';
import { writeAtomic, withLock } from './fs-store.js';

export function linksFilePath({ env = process.env } = {}) {
  return path.join(resolveHome(env), 'links.json');
}

export function readLinks({ env = process.env } = {}) {
  const file = linksFilePath({ env });
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const links = raw && typeof raw === 'object' && raw.links && typeof raw.links === 'object' && !Array.isArray(raw.links)
      ? raw.links
      : {};
    return { file, data: { version: 1, links }, warning: undefined };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { file, data: { version: 1, links: {} } };
    return { file, data: { version: 1, links: {} }, warning: error instanceof Error ? error.message : String(error) };
  }
}

function writeLinks({ env, data }) {
  const file = linksFilePath({ env });
  try {
    writeAtomic(file, JSON.stringify(data, null, 2) + '\n');
    return { ok: true, path: file };
  } catch (error) {
    return { ok: false, path: file, error: error instanceof Error ? error.message : String(error) };
  }
}

function isSid(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function linkOf(data, sessionId) {
  if (!isSid(sessionId)) return null;
  const existing = data.links[sessionId];
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) return existing;
  return null;
}

export function getLink({ env = process.env, sessionId }) {
  const { data, warning } = readLinks({ env });
  const link = linkOf(data, sessionId);
  return {
    lead: link && isSid(link.lead) ? link.lead : null,
    lastInbound: link && isSid(link.lastInbound) ? link.lastInbound : null,
    updatedAt: link && typeof link.updatedAt === 'string' ? link.updatedAt : null,
    warning,
  };
}

function mutate({ env, fn }) {
  const lockPath = `${linksFilePath({ env })}.lock`;
  return withLock(lockPath, (acquired) => {
    if (!acquired) return { ok: false, changed: false, error: 'links lock not acquired' };
    const { data, warning } = readLinks({ env });
    const before = JSON.stringify(data);
    fn(data);
    if (JSON.stringify(data) === before) return { ok: true, changed: false, warning };
    const res = writeLinks({ env, data });
    return { ...res, changed: res.ok, warning };
  });
}

function touch(data, sessionId) {
  const link = linkOf(data, sessionId) || {};
  const next = { ...link, updatedAt: new Date().toISOString() };
  data.links[sessionId] = next;
  return next;
}

function setField(data, sessionId, field, value) {
  if (!isSid(sessionId) || !isSid(value) || sessionId === value) return;
  const link = touch(data, sessionId);
  link[field] = value;
}

function setIfEmpty(data, sessionId, field, value) {
  if (!isSid(sessionId) || !isSid(value) || sessionId === value) return;
  const existing = linkOf(data, sessionId);
  if (existing && isSid(existing[field])) return;
  const link = touch(data, sessionId);
  link[field] = value;
}

/**
 * Record an outbound message so the recipient can reply to its last contact
 * and a main sender is remembered as the recipient's Lead.
 * sender: normalized sender {sessionId, role}; targetRole: optional role of target.
 */
export function recordOutbound({ env = process.env, sender, targetSessionId, targetRole = null } = {}) {
  const from = sender && isSid(sender.sessionId) ? sender.sessionId : null;
  const to = isSid(targetSessionId) ? targetSessionId : null;
  if (!from || !to || from === to) return { ok: true, changed: false };
  const role = sender && sender.role === 'main' ? 'main' : sender && sender.role === 'sub' ? 'sub' : 'external';
  return mutate({
    env,
    fn: (data) => {
      setField(data, to, 'lastInbound', from);
      if (role === 'main') setField(data, to, 'lead', from);
      if (targetRole === 'main' && role !== 'main') {
        setIfEmpty(data, from, 'lead', to);
      }
    },
  });
}

/** A newly created session replies to its creator by default. */
export function recordCreate({ env = process.env, creator, createdSessionId } = {}) {
  const from = creator && isSid(creator.sessionId) ? creator.sessionId : null;
  const to = isSid(createdSessionId) ? createdSessionId : null;
  if (!from || !to || from === to) return { ok: true, changed: false };
  return mutate({
    env,
    fn: (data) => {
      setField(data, to, 'lead', from);
      setField(data, to, 'lastInbound', from);
    },
  });
}

function statusOf(service, sessionId) {
  if (!service || typeof service.status !== 'function' || !isSid(sessionId)) return null;
  try {
    return service.status(sessionId) || null;
  } catch {
    return null;
  }
}

/**
 * Resolve the Lead / creator for a session:
 *   1. sidecar links.lead
 *   2. runtime parent chain: first Main ancestor, else the immediate parent
 * Returns {ok, sessionId, source} or {ok:false, error}.
 */
export function resolveLead({ env = process.env, service, sessionId } = {}) {
  if (!isSid(sessionId)) return { ok: false, error: 'caller session id is unknown; pass sessionId explicitly' };
  const link = getLink({ env, sessionId });
  if (link.lead && link.lead !== sessionId) {
    return { ok: true, sessionId: link.lead, source: 'sidecar-lead' };
  }
  const selfStatus = statusOf(service, sessionId);
  const parent = selfStatus && selfStatus.runtime && isSid(selfStatus.runtime.parentSession)
    ? selfStatus.runtime.parentSession
    : null;
  if (!parent || parent === sessionId) return { ok: false, error: 'no Lead recorded for this session; pass sessionId explicitly' };
  const seen = new Set([sessionId]);
  let current = parent;
  let firstParent = parent;
  while (current && !seen.has(current)) {
    seen.add(current);
    const st = statusOf(service, current);
    const role = st && st.effective && st.effective.role;
    if (role === 'main') return { ok: true, sessionId: current, source: 'parent-main' };
    const next = st && st.runtime && isSid(st.runtime.parentSession) ? st.runtime.parentSession : null;
    if (!next || seen.has(next)) break;
    current = next;
  }
  return { ok: true, sessionId: firstParent, source: 'parent' };
}

/**
 * Resolve the target of `reply` / `escalate`:
 *   explicit sessionId > Lead/creator > sidecar lastInbound > error.
 */
export function resolveReplyTarget({ env = process.env, service, callerSessionId, explicitSessionId } = {}) {
  if (isSid(explicitSessionId)) return { ok: true, sessionId: explicitSessionId, source: 'explicit' };
  const lead = resolveLead({ env, service, sessionId: callerSessionId });
  if (lead.ok) return lead;
  const link = callerSessionId ? getLink({ env, sessionId: callerSessionId }) : { lastInbound: null };
  if (link.lastInbound && link.lastInbound !== callerSessionId) {
    return { ok: true, sessionId: link.lastInbound, source: 'sidecar-lastInbound' };
  }
  return { ok: false, error: lead.error || 'no Lead or last contact found; pass sessionId explicitly' };
}

export default {
  linksFilePath,
  readLinks,
  getLink,
  recordOutbound,
  recordCreate,
  resolveLead,
  resolveReplyTarget,
};
