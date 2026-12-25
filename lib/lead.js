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

// Default Lead delegation charter (English, 7 lines, 60-115 words; v0.0.5:
// mode-neutral — follow the active interaction mode injected dynamically by
// plugin settings. Small gates are the Sub's call, [NEED_LEAD_DECISION] only for
// major gates, one final report per task, AgentTeams members must not also send
// the same report through dsh_bridge, long-turn hold/wait until verified and a
// verdict is sent to the Sub).
export const DEFAULT_LEAD_CHARTER = [
  'You are the Lead: decide, plan, delegate, review, and judge.',
  'Must delegate: code, bulk file/table work, transcription, analyses to subagents (dsh_bridge, subagent/subagent_fork, teams).',
  'Do yourself: decisions, planning, acceptance, judgment.',
  'Give goal, inputs, acceptance criteria, evidence; follow the active interaction mode from settings (monitoring/bidirectional).',
  'After dispatch, rely only on Sub/team reports or an explicit user request; do not auto/periodically check progress, poll dsh_bridge list/read/status/brief, sleep-poll, or use watch/sentinel just to watch progress; wait_agent is disabled by default.',
  'Subagent rules follow settings (disableAutoProgressCheck, disableWaitAgent, finishReview, wrapUpSubagents). Before ending a long turn call turn_resident_finish; finishReview first returns a Review Packet: check the turn’s original user request, todos, and unfinished timeline items (plan with todo_write/timeline); continue internal rounds while incomplete, then call finish again; wrapUpSubagents notifies and closes active subagents.',
  'At most one final report per task: if you are an AgentTeams member or the result already went via team/handoff, skip dsh_bridge reply/escalate unless a bridge copy is asked; [NEED_LEAD_DECISION] only for major gates; Verify results before accepting; small gates are the Sub’s call; reply continue or wrap up.',
].join('\n');

// Default Sub charter (t21/t23 + v0.0.5 mode-neutral): follow the active
// interaction mode injected dynamically by plugin settings; final result and
// acceptance evidence go in the handoff file/acceptance marker; at most one
// consolidated reply report (fallback or explicit request); no progress pings
// or --help-style noise; small gates self-decided and recorded; only a major
// gate escalates with [NEED_LEAD_DECISION]; keep the long turn waiting for the
// Lead’s verdict (continue or wrap up). AgentTeams members (or results already
// delivered via the team/handoff path) must NOT also send the same report
// through dsh_bridge reply/escalate unless the Lead explicitly asks for a bridge
// copy. A prompts.sub / prompts/sub.md override still wins.
export const DEFAULT_SUB_CHARTER = [
  'You are a Sub agent working for a Lead in another session.',
  'Follow the active interaction mode injected by plugin settings (monitoring or bidirectional) for how to deliver results: keep your final result and acceptance evidence in the handoff file/acceptance marker, and when done or failed report to the Lead with the dsh_bridge tool, action="reply" once — as a fallback or when explicitly asked — including outcome, artifact/handoff paths, and evidence. Do not leave the report only in a file or in your own turn.',
  'If you are an AgentTeams member or already delivered via the team/handoff path, do not also dsh_bridge reply/escalate unless the Lead explicitly asks for a bridge copy; at most one final report per task. Do not send progress messages, status pings, or --help-style noise; decide small gates yourself and record the reason.',
  'Only for a major gate affecting follow-up work or acceptance, use action="escalate" (prepends [NEED_LEAD_DECISION]) or one reply starting [NEED_LEAD_DECISION], with context, options and recommendation.',
  'Keep your long turn while waiting for the Lead’s verdict: continue if told to continue, wrap up only when accepted or settled; report an unexpected blocker immediately.',
].join('\n');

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

export const COORDINATION_REPLACEMENT = 'The agent coordination policy has been updated.';
export const COORDINATION_RETIREMENT = 'The agent coordination policy no longer applies.';

const INTERACTION_MODES = new Set(['monitoring', 'bidirectional']);

/**
 * v0.0.7 subagent & wrap-up settings (policy.subagents, all Main-only).
 * Defaults: disableAutoProgressCheck=true, disableWaitAgent=true,
 * finishReview=true, wrapUpSubagents=true. Older policies without the block
 * resolve to these defaults; changes are read on every prompt assembly.
 */
export const DEFAULT_SUBAGENTS_POLICY = Object.freeze({
  disableAutoProgressCheck: true,
  disableWaitAgent: true,
  finishReview: true,
  wrapUpSubagents: true,
});

export function resolveSubagentsPolicy(policy = {}) {
  const raw = policy && typeof policy === 'object' && policy.subagents && typeof policy.subagents === 'object'
    ? policy.subagents
    : {};
  return {
    disableAutoProgressCheck: raw.disableAutoProgressCheck !== false,
    disableWaitAgent: raw.disableWaitAgent !== false,
    finishReview: raw.finishReview !== false,
    wrapUpSubagents: raw.wrapUpSubagents !== false,
  };
}

function subagentsPolicyLines(policy = {}) {
  const sub = resolveSubagentsPolicy(policy);
  const lines = [];
  if (sub.disableAutoProgressCheck) {
    lines.push('- Progress checks (disableAutoProgressCheck=ON, default): do not automatically or periodically check subagent progress; do not poll dsh_bridge list/read/status/brief, do not sleep-poll with bash, and do not create watch/sentinel just to watch progress. Rely only on subagent/team report messages or an explicit user request; inspect progress only then.');
  }
  if (sub.disableWaitAgent) {
    lines.push('- wait_agent (disableWaitAgent=ON, default): wait_agent is disabled; do not call it (the plugin hides and blocks it). Rely on subagent/team reports or user messages instead.');
  }
  if (sub.finishReview) {
    lines.push('- Long-turn finish (finishReview=ON, default): before ending a long turn call turn_resident_finish after checking the turn’s original user request, the todo list, and unfinished timeline items (use todo_write/timeline to plan). The first call returns a Review Packet and does not finish; continue internal rounds if anything is incomplete, then call turn_resident_finish again when complete or for a genuine outcome=gate escalation.');
  }
  if (sub.wrapUpSubagents) {
    lines.push('- Wrap-up (wrapUpSubagents=ON, default): when the finish check passes, the plugin notifies active subagents to stop starting new work, save artifacts, report unfinished items briefly, and end their turns; wait for their reports or the grace-period interrupt before finish is released. Sub agents do not use this feature.');
  }
  return lines;
}

/**
 * Main-only conditional subagent/finish rules for standalone prompt sections.
 * When using renderCoordinationSection these lines are already included; do not
 * inject both to avoid duplicate text.
 */
export function renderSubagentsPolicySection(effective, policy = {}) {
  if (!effective || effective.role !== 'main') return '';
  const lines = subagentsPolicyLines(policy);
  if (lines.length === 0) return '';
  const sub = resolveSubagentsPolicy(policy);
  return [
    `Subagent & wrap-up policy (disableAutoProgressCheck=${sub.disableAutoProgressCheck ? 'ON' : 'OFF'}, disableWaitAgent=${sub.disableWaitAgent ? 'ON' : 'OFF'}, finishReview=${sub.finishReview ? 'ON' : 'OFF'}, wrapUpSubagents=${sub.wrapUpSubagents ? 'ON' : 'OFF'}):`,
    ...lines,
  ].join('\n');
}

/**
 * Dynamic, mode-neutral coordination rules for the effective role. Called on
 * every prompt assembly so policy changes (interaction mode / autonomous
 * testing switch / subagents & wrap-up switches) take effect without a restart.
 *
 * policy.identity.interactionMode: 'monitoring' (default) | 'bidirectional'
 * policy.identity.subagentAutonomousTesting: !== false (default ON, Sub only)
 * policy.subagents.*: Main-only progress-check / wait_agent / finish-review / wrap-up rules
 * (disableAutoProgressCheck / disableWaitAgent / finishReview / wrapUpSubagents).
 */
export function renderCoordinationSection(effective, policy = {}) {
  if (!effective || (effective.role !== 'main' && effective.role !== 'sub')) return '';
  const identity = policy && typeof policy === 'object' && policy.identity && typeof policy.identity === 'object'
    ? policy.identity
    : {};
  const mode = INTERACTION_MODES.has(identity.interactionMode) ? identity.interactionMode : 'monitoring';
  const autonomousTesting = identity.subagentAutonomousTesting !== false;
  const isMain = effective.role === 'main';
  const lines = [];
  lines.push(`Coordination policy (active interaction mode: ${mode}; role: ${isMain ? 'Lead/Main' : 'Sub/Member'}):`);
  lines.push('- Small gates: the Sub decides local questions and records the reason; only a major gate affecting follow-up work or acceptance uses [NEED_LEAD_DECISION] / dsh_bridge escalate.');
  lines.push('- One final report per task: at most one consolidated summary; an AgentTeams member, or a result already delivered via the team/handoff path, must not also send the same report through dsh_bridge reply/escalate unless a bridge copy is explicitly asked.');
  if (isMain) {
    lines.push('- After dispatch, keep your long turn available until you verify the Sub’s artifacts and reply with a verdict (continue or wrap up), advancing along the active mode’s feedback path; do not poll progress.');
  } else {
    lines.push('- After requesting acceptance or a verdict, keep your long turn until the Lead replies: continue if told to continue, wrap up only when accepted or settled.');
  }
  if (mode === 'monitoring') {
    if (isMain) {
      lines.push('- Monitoring mode (Lead): the Sub puts the final result and acceptance evidence in the handoff file/acceptance marker; rely on Sub/team reports or an explicit user request instead of watching or polling progress, and do not treat repeated progress messages as the main path.');
    } else {
      lines.push('- Monitoring mode (Sub): put the final result and acceptance evidence in the handoff file/acceptance marker; use [NEED_LEAD_DECISION] only for major gates; do not treat repeated progress messages as the main path.');
    }
  } else if (isMain) {
    lines.push('- Bidirectional mode (Lead): message the Sub directly with dsh_bridge (default steer) and reply to its reports; keep exchanges concise and avoid duplicate reports.');
  } else {
    lines.push('- Bidirectional mode (Sub): message the Lead directly with dsh_bridge (default steer); on completion or failure send one consolidated report (reply; escalate only for major gates); do not spam progress updates.');
  }
  if (isMain) {
    lines.push(...subagentsPolicyLines(policy));
  }
  if (!isMain) {
    if (autonomousTesting) {
      lines.push('- Subagent autonomous testing (ON): you remain a Sub (secondary coordinator); for local details or small questions, use agent-teams or subagent tools to spin up your own sub-team for branch verification; choose as needed among functional regression, A/B comparison, boundary/exception checks, and performance/consistency checks; the sub-team returns concise summaries only (pass/fail, differences, risks); verify independently, decide, and continue the main task.');
    } else {
      lines.push('- Subagent autonomous testing (OFF): do not spin up a sub-team; decide local details or small questions directly (or escalate only major gates as above) and continue the main task.');
    }
    lines.push('- Research-task analysis (applies to every test type — functional regression, A/B comparison, boundary/exception, performance/consistency): design the test plan from scientific facts and the project hypothesis; after testing, conclude and choose the final approach from scientific facts, statistics, and the hypothesis level — not from a software-engineering perspective alone.');
  }
  return lines.join('\n');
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
  renderCoordinationSection,
  renderSubagentsPolicySection,
  resolveSubagentsPolicy,
  DEFAULT_SUBAGENTS_POLICY,
  COORDINATION_REPLACEMENT,
  COORDINATION_RETIREMENT,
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
