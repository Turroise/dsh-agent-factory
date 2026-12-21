// Dynamic system prompt sections for the silently granted identity (never static context).
// Also owns the Lead delegation charter: injected only while the effective identity is Main,
// rebuilt on every prompt assembly, and optionally overridden from a prompt file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LEVEL_LABEL = {
  project: 'project',
  task: 'task',
  unknown: 'unknown',
};

function shortId(sessionId) {
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId.slice(0, 8) : 'unknown';
}

export function renderLeadSection(effective) {
  if (!effective || effective.role !== 'main') return '';
  const level = LEVEL_LABEL[effective.level] ?? 'unknown';
  const name = effective.name || 'Lead';
  return `You are ${name}, the Lead agent of this Main session (identity: Lead; role: Main; level: ${level}; session: ${shortId(effective.sessionId)}). Address other sessions by their identity and name, and carry your own identity when delegating or messaging them.`;
}

export function renderSubSection(effective) {
  if (!effective || effective.role !== 'sub') return '';
  const level = LEVEL_LABEL[effective.level] ?? 'unknown';
  const name = effective.name || 'Member';
  return `You are ${name}, a Sub agent (identity: Member; role: Sub; level: ${level}; session: ${shortId(effective.sessionId)}). Follow the Main (Lead) agent's instructions and sign cross-session messages with your identity.`;
}

// Default Lead delegation charter (English, 6 lines, ~120 tokens).
export const DEFAULT_LEAD_CHARTER = [
  'You are the Lead: you decide, plan, delegate, review, and judge.',
  'Must delegate: writing code, bulk file or large-table read/write/cleaning, transcription, analyses or long computations, repetitive searches — hand them to subagents (dsh_bridge sessions, or DSH native subagent / subagent_fork / teams).',
  'Do yourself: decisions, planning, acceptance, scientific judgment, and small reads only when needed to decide or verify.',
  'Every delegation must state the goal, inputs, constraints, acceptance criteria, and the evidence to return.',
  'Verify results before accepting them; never treat "the subagent said it is done" as acceptance.',
].join('\n');

// No extra Sub charter by default: the Sub role sentence plus the native subagent delegation
// context already cover it. A user-supplied prompts.sub / prompts/sub.md still takes effect.
export const DEFAULT_SUB_CHARTER = '';

const PROMPT_FILE_NAMES = { lead: 'lead.md', sub: 'sub.md' };
const CHARTER_REPLACEMENT = 'The Lead delegation charter has been updated.';
const CHARTER_RETIREMENT = 'The Lead delegation charter no longer applies.';
const SUB_CHARTER_REPLACEMENT = 'The Sub execution note has been updated.';
const SUB_CHARTER_RETIREMENT = 'The Sub execution note no longer applies.';

function expandPromptPath(raw, env, home) {
  let value = String(raw ?? '').trim();
  if (value === '') return null;
  const dshHome = env?.DSH_HOME || path.join(os.homedir(), '.dsh');
  value = value.replaceAll('${DSH_HOME}', dshHome).replaceAll('$DSH_HOME', dshHome);
  if (value === '~') value = os.homedir();
  else if (value.startsWith('~/')) value = path.join(os.homedir(), value.slice(2));
  if (path.isAbsolute(value)) return value;
  return home ? path.resolve(home, value) : path.resolve(value);
}

/**
 * Which file would supply the prompt override for `kind` ("lead" | "sub"):
 * - policy.prompts.lead / policy.prompts.sub when it is a non-empty string path
 * - otherwise <home>/prompts/lead.md or <home>/prompts/sub.md
 */
export function resolvePromptFile(kind, { home, policy, env = process.env } = {}) {
  const configured = policy?.prompts?.[kind];
  if (typeof configured === 'string' && configured.trim() !== '') {
    const expanded = expandPromptPath(configured, env, home);
    if (expanded !== null) return { path: expanded, explicit: true };
  }
  if (typeof home === 'string' && home !== '') {
    const name = PROMPT_FILE_NAMES[kind];
    if (name) return { path: path.join(home, 'prompts', name), explicit: false };
  }
  return null;
}

/** Read an override file; missing, unreadable or blank files return null (fail-safe to built-in). */
export function readPromptOverride(kind, options = {}) {
  const target = resolvePromptFile(kind, options);
  if (!target) return null;
  try {
    const text = fs.readFileSync(target.path, 'utf8').replace(/^\uFEFF/, '').trim();
    return text === '' ? null : text;
  } catch {
    return null;
  }
}

/** Effective Lead charter text; called on every prompt assembly so edits apply without restart. */
export function renderLeadCharter(effective, options = {}) {
  if (!effective || effective.role !== 'main') return '';
  const override = readPromptOverride('lead', options);
  return override ?? DEFAULT_LEAD_CHARTER;
}

/** Effective Sub charter text (empty by default; a user override file may supply one). */
export function renderSubCharter(effective, options = {}) {
  if (!effective || effective.role !== 'sub') return '';
  const override = readPromptOverride('sub', options);
  return override ?? DEFAULT_SUB_CHARTER;
}

export function shouldGrantLead(effective, policy = {}) {
  if (!effective || effective.role !== 'main') return false;
  const leadCfg = policy?.identity?.lead;
  return leadCfg?.enabled !== false;
}

export function shouldGrantSubPrompt(effective, policy = {}) {
  if (!effective || effective.role !== 'sub') return false;
  const subCfg = policy?.identity?.subPrompt;
  return subCfg?.enabled !== false;
}

export const LEAD_REPLACEMENT = 'The agent identity/name has been updated.';
export const LEAD_RETIREMENT = 'The agent identity instruction no longer applies.';
export const SUB_REPLACEMENT = 'The agent role instruction has been updated.';
export const SUB_RETIREMENT = 'The agent role instruction no longer applies.';
export const LEAD_CHARTER_REPLACEMENT = CHARTER_REPLACEMENT;
export const LEAD_CHARTER_RETIREMENT = CHARTER_RETIREMENT;
export const SUB_CHARTER_REPLACEMENT2 = SUB_CHARTER_REPLACEMENT;
export const SUB_CHARTER_RETIREMENT2 = SUB_CHARTER_RETIREMENT;

export default {
  renderLeadSection,
  renderSubSection,
  renderLeadCharter,
  renderSubCharter,
  readPromptOverride,
  resolvePromptFile,
  shouldGrantLead,
  shouldGrantSubPrompt,
  LEAD_REPLACEMENT,
  LEAD_RETIREMENT,
  SUB_REPLACEMENT,
  SUB_RETIREMENT,
  DEFAULT_LEAD_CHARTER,
  DEFAULT_SUB_CHARTER,
  LEAD_CHARTER_REPLACEMENT,
  LEAD_CHARTER_RETIREMENT,
};
