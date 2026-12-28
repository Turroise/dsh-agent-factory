// lib/policy.js — dsh-agent-factory policy.json loader / validator / writer.
//
// Single source of truth for identity + cost-gate decisions. Used by the host
// plugin, by bin/agent-identity.mjs (JS/BASH shared evaluator) and by tests.
//
// Path contract (docs/CONTRACTS.md §1):
//   canonical : $DSH_AGENT_IDENTITY_HOME/policy.json  (default $DSH_HOME/agent-identity/policy.json)
//   compat    : $DSH_HOME/cost-gate/policy.json       (read fallback only; install links it)
//   override  : $DSH_AGENT_IDENTITY_POLICY            (explicit file, read + write)
//
// No local machine paths, usernames or secrets are stored in policy.json.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { DEFAULT_BLOCKED_TOOLS } from './delegation.js';

export const POLICY_VERSION = 1;
export const POLICY_FILE_NAME = 'policy.json';
export const DEFAULT_TIMEZONE = 'Asia/Shanghai';
export const DEFAULT_SOFT_WINDOWS = [['08:40', '09:00'], ['13:40', '14:00']];
export const DEFAULT_HARD_WINDOWS = [['09:00', '12:00'], ['14:00', '18:00']];
export const DEFAULT_PEAK_DOWS = [1, 2, 3, 4, 5];

// Models with a peak/off-peak (metered) price schedule. Provider/model pairs not
// matched here (and not matched by a wildcard) have NO schedule => flat price =>
// never gated ("flat 模型永不过闸"). Local providers are always exempt.
// Keys: "<provider>/<model>", "<provider>/*", "*". "schedule":"none" explicitly
// disables gating for a matching provider/model.
export const DEFAULT_PROVIDER_MODEL_OVERRIDES = {
  'deepseek-official/*': { schedule: 'default' },
  'opencode-go/deepseek-v4.1-flash': { schedule: 'default' },
  'magpie-wb-common/workbuddy/deepseek-v4.1-flash': { schedule: 'default' },
};

// v0.0.6 identityMatrix: 16 flat booleans keyed
//   "<role>.<level>.<origin>.<schedule>"
// role main|sub, level project|task, origin user|bridge, schedule scheduled|unscheduled.
// true = this combination is GATED (subject to the cost gate). Default: every
// scheduled combination is gated (including main.project.*.scheduled), every
// unscheduled combination is not gated.
export const IDENTITY_MATRIX_ROLES = ['main', 'sub'];
export const IDENTITY_MATRIX_LEVELS = ['project', 'task'];
export const IDENTITY_MATRIX_ORIGINS = ['user', 'bridge'];
export const IDENTITY_MATRIX_SCHEDULES = ['scheduled', 'unscheduled'];
export const MODEL_GATE_RULES_MAX = 100;

export function identityMatrixKeys() {
  const keys = [];
  for (const role of IDENTITY_MATRIX_ROLES) {
    for (const level of IDENTITY_MATRIX_LEVELS) {
      for (const origin of IDENTITY_MATRIX_ORIGINS) {
        for (const schedule of IDENTITY_MATRIX_SCHEDULES) {
          keys.push(`${role}.${level}.${origin}.${schedule}`);
        }
      }
    }
  }
  return keys;
}

export const IDENTITY_MATRIX_KEYS = identityMatrixKeys();

export function defaultIdentityMatrix() {
  const matrix = {};
  for (const key of IDENTITY_MATRIX_KEYS) matrix[key] = key.endsWith('.scheduled');
  return matrix;
}

const IDENTITY_KEYS = [
  'lead', 'subPrompt', 'globalOverride', 'unknownPolicy', 'registryRetentionDays', 'toastWarnings',
  'messageHeaders', 'subFeedbackStyle', 'interactionMode', 'subagentAutonomousTesting',
];
const SUBAGENTS_KEYS = [
  'disableAutoProgressCheck', 'disableWaitAgent', 'finishReview', 'wrapUpSubagents',
];
const GATE_KEYS = [
  'enabled', 'mode', 'bypass', 'identityMatrix', 'modelGateRules', 'schedules', 'providerModelOverrides',
  'holidays', 'autoPause', 'sessionPause', 'prompt',
];
const SCHEDULE_KEYS = ['softWindows', 'hardWindows', 'peakDows', 'timezone'];
const OVERRIDE_KEYS = ['schedule', 'softWindows', 'hardWindows', 'peakDows', 'timezone'];
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function defaultPolicy() {
  return {
    version: POLICY_VERSION,
    prompts: {},
    delegation: {
      strict: false,
      strictWorkspaces: [],
      blockedTools: clone(DEFAULT_BLOCKED_TOOLS),
      advisorOnly: false,
    },
    identity: {
      lead: { enabled: true, nameTemplate: 'Lead', charterEnabled: true },
      subPrompt: { enabled: true },
      globalOverride: null,
      unknownPolicy: 'managed',
      registryRetentionDays: 30,
      toastWarnings: true,
      messageHeaders: { main: true, sub: true },
      subFeedbackStyle: 'request',
      interactionMode: 'monitoring',
      subagentAutonomousTesting: true,
    },
    subagents: {
      disableAutoProgressCheck: true,
      disableWaitAgent: true,
      finishReview: true,
      wrapUpSubagents: true,
    },
    gate: {
      enabled: true,
      mode: 'matrix',
      // Legacy bypass fields are kept only for backward compatibility; they no
      // longer decide gating (identityMatrix is authoritative).
      bypass: { mainProject: false, mainTask: false, subProject: false, subTask: false },
      identityMatrix: defaultIdentityMatrix(),
      modelGateRules: [],
      schedules: {
        default: {
          softWindows: clone(DEFAULT_SOFT_WINDOWS),
          hardWindows: clone(DEFAULT_HARD_WINDOWS),
          peakDows: clone(DEFAULT_PEAK_DOWS),
          timezone: DEFAULT_TIMEZONE,
        },
      },
      providerModelOverrides: clone(DEFAULT_PROVIDER_MODEL_OVERRIDES),
      holidays: {
        lowPriceWindowsFile: '$DSH_HOME/cost-gate/low-price-windows.txt',
        costMeterLedger: '$DSH_HOME/storages/cost-meter/ledger.json',
      },
      autoPause: {
        enabled: false,
        reason: 'session-level pause not yet available; auto pause disabled in v0.0.1',
      },
      sessionPause: { mode: 'disabled' },
      prompt: { contextOrder: 4711, linePrefix: '[cost-gate] ', skipLocalProviders: true },
    },
  };
}

export function resolveDshHome(env = process.env) {
  const raw = env && typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (raw) return raw;
  const home = env && typeof env.HOME === 'string' && env.HOME.trim()
    ? env.HOME.trim()
    : homedir();
  return join(home, '.dsh');
}

export function resolveHome(env = process.env) {
  const raw = env && typeof env.DSH_AGENT_IDENTITY_HOME === 'string'
    ? env.DSH_AGENT_IDENTITY_HOME.trim()
    : '';
  if (raw) return raw;
  return join(resolveDshHome(env), 'agent-identity');
}

/**
 * Path used for reading policy.json. Prefers the canonical sidecar path; falls
 * back to the legacy cost-gate path when that file exists and the canonical one
 * does not. Returns the canonical path when neither exists.
 */
export function resolvePolicyPath({ home, env = process.env } = {}) {
  const override = env && typeof env.DSH_AGENT_IDENTITY_POLICY === 'string'
    ? env.DSH_AGENT_IDENTITY_POLICY.trim()
    : '';
  if (override) return override;
  const canonical = join(home || resolveHome(env), POLICY_FILE_NAME);
  if (existsSync(canonical)) return canonical;
  const compat = join(resolveDshHome(env), 'cost-gate', POLICY_FILE_NAME);
  if (existsSync(compat)) return compat;
  return canonical;
}

/** Path used for writing policy.json (always canonical/override, never compat). */
export function resolvePolicyWritePath({ home, env = process.env, file } = {}) {
  if (file) return file;
  const override = env && typeof env.DSH_AGENT_IDENTITY_POLICY === 'string'
    ? env.DSH_AGENT_IDENTITY_POLICY.trim()
    : '';
  if (override) return override;
  return join(home || resolveHome(env), POLICY_FILE_NAME);
}

export function isValidTimezone(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function validateWindowList(value, label, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${label}: must be an array of ["HH:MM","HH:MM"] windows`);
    return;
  }
  for (let i = 0; i < value.length; i += 1) {
    const w = value[i];
    if (!Array.isArray(w) || w.length !== 2 || !HHMM_RE.test(w[0]) || !HHMM_RE.test(w[1])) {
      errors.push(`${label}[${i}]: must be ["HH:MM","HH:MM"]`);
      continue;
    }
    if (w[0] >= w[1]) errors.push(`${label}[${i}]: start ${w[0]} must be earlier than end ${w[1]}`);
  }
}

function validateDows(value, label, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${label}: must be an array of weekday numbers 0..6`);
    return;
  }
  const seen = new Set();
  for (const d of value) {
    if (!Number.isInteger(d) || d < 0 || d > 6) errors.push(`${label}: weekday must be an integer 0..6`);
    if (seen.has(d)) errors.push(`${label}: duplicate weekday ${d}`);
    seen.add(d);
  }
}

function validateScheduleLike(value, label, errors, { requireAll }) {
  if (!isPlainObject(value)) {
    errors.push(`${label}: must be an object`);
    return;
  }
  const allowed = new Set(SCHEDULE_KEYS);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) errors.push(`${label}: unknown field "${key}"`);
  }
  if (value.softWindows !== undefined || requireAll) validateWindowList(value.softWindows, `${label}.softWindows`, errors);
  if (value.hardWindows !== undefined || requireAll) validateWindowList(value.hardWindows, `${label}.hardWindows`, errors);
  if (value.peakDows !== undefined || requireAll) validateDows(value.peakDows, `${label}.peakDows`, errors);
  if (value.timezone !== undefined || requireAll) {
    if (!isValidTimezone(value.timezone)) errors.push(`${label}.timezone: invalid IANA time zone`);
  }
}

function validateOverride(value, label, errors) {
  if (!isPlainObject(value)) {
    errors.push(`${label}: must be an object`);
    return;
  }
  const allowed = new Set(OVERRIDE_KEYS);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) errors.push(`${label}: unknown field "${key}"`);
  }
  if (value.schedule !== undefined && (typeof value.schedule !== 'string' || value.schedule.trim().length === 0)) {
    errors.push(`${label}.schedule: must be a non-empty schedule name`);
  }
  if (value.softWindows !== undefined) validateWindowList(value.softWindows, `${label}.softWindows`, errors);
  if (value.hardWindows !== undefined) validateWindowList(value.hardWindows, `${label}.hardWindows`, errors);
  if (value.peakDows !== undefined) validateDows(value.peakDows, `${label}.peakDows`, errors);
  if (value.timezone !== undefined && !isValidTimezone(value.timezone)) {
    errors.push(`${label}.timezone: invalid IANA time zone`);
  }
}

/**
 * Validate a policy object. Returns { ok, errors } — never throws.
 */
export function validatePolicy(policy) {
  const errors = [];
  if (!isPlainObject(policy)) return { ok: false, errors: ['policy: must be an object'] };
  for (const key of Object.keys(policy)) {
    if (!['version', 'prompts', 'delegation', 'identity', 'subagents', 'gate'].includes(key)) errors.push(`policy: unknown field "${key}"`);
  }
  if (policy.version !== POLICY_VERSION) errors.push(`version: must be ${POLICY_VERSION}`);

  if (policy.delegation !== undefined) {
    const del = policy.delegation;
    if (!isPlainObject(del)) {
      errors.push('delegation: must be an object');
    } else {
      for (const key of Object.keys(del)) {
        if (!['strict', 'strictWorkspaces', 'blockedTools', 'advisorOnly'].includes(key)) errors.push(`delegation: unknown field "${key}"`);
      }
      if (del.strict !== undefined && typeof del.strict !== 'boolean') {
        errors.push('delegation.strict: must be boolean');
      }
      if (del.advisorOnly !== undefined && typeof del.advisorOnly !== 'boolean') {
        errors.push('delegation.advisorOnly: must be boolean');
      }
      if (del.strictWorkspaces !== undefined) {
        if (!Array.isArray(del.strictWorkspaces)) {
          errors.push('delegation.strictWorkspaces: must be an array of absolute paths');
        } else {
          for (const value of del.strictWorkspaces) {
            if (typeof value !== 'string' || value.trim() === '') {
              errors.push('delegation.strictWorkspaces: entries must be non-empty strings');
            } else if (!isAbsolute(value) && value !== '~' && !value.startsWith('~/')) {
              errors.push(`delegation.strictWorkspaces: "${value}" must be an absolute path`);
            }
          }
        }
      }
      if (del.blockedTools !== undefined) {
        if (!Array.isArray(del.blockedTools)) {
          errors.push('delegation.blockedTools: must be an array of tool names');
        } else {
          for (const value of del.blockedTools) {
            if (typeof value !== 'string' || value.trim() === '') {
              errors.push('delegation.blockedTools: entries must be non-empty tool names');
            }
          }
        }
      }
    }
  }

  if (policy.prompts !== undefined) {
    if (!isPlainObject(policy.prompts)) {
      errors.push('prompts: must be an object');
    } else {
      for (const key of Object.keys(policy.prompts)) {
        if (!['lead', 'sub'].includes(key)) errors.push(`prompts: unknown field "${key}"`);
        else if (typeof policy.prompts[key] !== 'string' || policy.prompts[key].trim() === '') {
          errors.push(`prompts.${key}: must be a non-empty file path string`);
        }
      }
    }
  }

  const identity = policy.identity;
  if (!isPlainObject(identity)) {
    errors.push('identity: must be an object');
  } else {
    for (const key of Object.keys(identity)) {
      if (!IDENTITY_KEYS.includes(key)) errors.push(`identity: unknown field "${key}"`);
    }
    if (identity.lead !== undefined) {
      if (!isPlainObject(identity.lead)) errors.push('identity.lead: must be an object');
      else {
        for (const key of Object.keys(identity.lead)) {
          if (!['enabled', 'nameTemplate', 'charterEnabled'].includes(key)) errors.push(`identity.lead: unknown field "${key}"`);
        }
        if (identity.lead.enabled !== undefined && typeof identity.lead.enabled !== 'boolean') {
          errors.push('identity.lead.enabled: must be boolean');
        }
        if (identity.lead.charterEnabled !== undefined && typeof identity.lead.charterEnabled !== 'boolean') {
          errors.push('identity.lead.charterEnabled: must be boolean');
        }
        if (identity.lead.nameTemplate !== undefined
          && (typeof identity.lead.nameTemplate !== 'string' || identity.lead.nameTemplate.trim().length === 0)) {
          errors.push('identity.lead.nameTemplate: must be a non-empty string');
        }
      }
    }
    if (identity.toastWarnings !== undefined && typeof identity.toastWarnings !== 'boolean') {
      errors.push('identity.toastWarnings: must be boolean');
    }
    if (identity.subPrompt !== undefined) {
      if (!isPlainObject(identity.subPrompt)) errors.push('identity.subPrompt: must be an object');
      else {
        for (const key of Object.keys(identity.subPrompt)) {
          if (key !== 'enabled') errors.push(`identity.subPrompt: unknown field "${key}"`);
        }
        if (identity.subPrompt.enabled !== undefined && typeof identity.subPrompt.enabled !== 'boolean') {
          errors.push('identity.subPrompt.enabled: must be boolean');
        }
      }
    }
    if (identity.globalOverride !== undefined && identity.globalOverride !== null) {
      const g = identity.globalOverride;
      if (!isPlainObject(g)) errors.push('identity.globalOverride: must be null or an object');
      else {
        for (const key of Object.keys(g)) {
          if (!['role', 'level', 'identity', 'name'].includes(key)) errors.push(`identity.globalOverride: unknown field "${key}"`);
        }
        if (g.role !== undefined && !['main', 'sub'].includes(g.role)) errors.push('identity.globalOverride.role: must be "main" or "sub"');
        if (g.level !== undefined && !['project', 'task'].includes(g.level)) errors.push('identity.globalOverride.level: must be "project" or "task"');
        if (g.identity !== undefined && !['Lead', 'Member'].includes(g.identity)) errors.push('identity.globalOverride.identity: must be "Lead" or "Member"');
        if (g.name !== undefined && (typeof g.name !== 'string' || g.name.length === 0)) errors.push('identity.globalOverride.name: must be a non-empty string');
      }
    }
    if (identity.unknownPolicy !== undefined && identity.unknownPolicy !== 'managed') {
      errors.push('identity.unknownPolicy: must be "managed"');
    }
    if (identity.registryRetentionDays !== undefined
      && (!Number.isInteger(identity.registryRetentionDays) || identity.registryRetentionDays < 1)) {
      errors.push('identity.registryRetentionDays: must be an integer >= 1');
    }
    if (identity.messageHeaders !== undefined) {
      if (!isPlainObject(identity.messageHeaders)) errors.push('identity.messageHeaders: must be an object');
      else {
        for (const key of Object.keys(identity.messageHeaders)) {
          if (!['main', 'sub'].includes(key)) errors.push(`identity.messageHeaders: unknown field "${key}"`);
          else if (typeof identity.messageHeaders[key] !== 'boolean') {
            errors.push(`identity.messageHeaders.${key}: must be boolean`);
          }
        }
      }
    }
    if (identity.subFeedbackStyle !== undefined && !['request', 'bubble'].includes(identity.subFeedbackStyle)) {
      errors.push('identity.subFeedbackStyle: must be "request" or "bubble"');
    }
    if (identity.interactionMode !== undefined && !['monitoring', 'bidirectional'].includes(identity.interactionMode)) {
      errors.push('identity.interactionMode: must be "monitoring" or "bidirectional"');
    }
    if (identity.subagentAutonomousTesting !== undefined && typeof identity.subagentAutonomousTesting !== 'boolean') {
      errors.push('identity.subagentAutonomousTesting: must be boolean');
    }
  }

  if (policy.subagents !== undefined) {
    const subagents = policy.subagents;
    if (!isPlainObject(subagents)) {
      errors.push('subagents: must be an object');
    } else {
      for (const key of Object.keys(subagents)) {
        if (!SUBAGENTS_KEYS.includes(key)) errors.push(`subagents: unknown field "${key}"`);
        else if (typeof subagents[key] !== 'boolean') errors.push(`subagents.${key}: must be boolean`);
      }
    }
  }

  const gate = policy.gate;
  if (!isPlainObject(gate)) {
    errors.push('gate: must be an object');
    return { ok: errors.length === 0, errors };
  }
  for (const key of Object.keys(gate)) {
    if (!GATE_KEYS.includes(key)) errors.push(`gate: unknown field "${key}"`);
  }
  if (typeof gate.enabled !== 'boolean') errors.push('gate.enabled: must be boolean (required)');
  if (gate.mode !== undefined && gate.mode !== 'matrix') errors.push('gate.mode: must be "matrix"');
  // Legacy bypass: allowed (old policy files may still set it) but ignored by
  // gateDecision; only shape is validated.
  if (gate.bypass !== undefined) {
    if (!isPlainObject(gate.bypass)) {
      errors.push('gate.bypass: must be an object');
    } else {
      for (const [key, value] of Object.entries(gate.bypass)) {
        if (!['mainProject', 'mainTask', 'subProject', 'subTask'].includes(key)) {
          errors.push(`gate.bypass: unknown field "${key}"`);
        } else if (typeof value !== 'boolean') {
          errors.push(`gate.bypass.${key}: must be boolean`);
        }
      }
    }
  }
  if (gate.identityMatrix !== undefined) {
    if (!isPlainObject(gate.identityMatrix)) {
      errors.push('gate.identityMatrix: must be an object');
    } else {
      const allowed = new Set(IDENTITY_MATRIX_KEYS);
      for (const [key, value] of Object.entries(gate.identityMatrix)) {
        if (!allowed.has(key)) errors.push(`gate.identityMatrix: unknown key "${key}"`);
        else if (typeof value !== 'boolean') errors.push(`gate.identityMatrix.${key}: must be boolean`);
      }
    }
  }
  if (gate.modelGateRules !== undefined) {
    if (!Array.isArray(gate.modelGateRules)) {
      errors.push('gate.modelGateRules: must be an array');
    } else {
      if (gate.modelGateRules.length > MODEL_GATE_RULES_MAX) {
        errors.push(`gate.modelGateRules: at most ${MODEL_GATE_RULES_MAX} entries`);
      }
      const seen = new Set();
      gate.modelGateRules.forEach((rule, index) => {
        const label = `gate.modelGateRules[${index}]`;
        if (!isPlainObject(rule)) {
          errors.push(`${label}: must be an object`);
          return;
        }
        for (const key of Object.keys(rule)) {
          if (!['provider', 'model', 'gated'].includes(key)) errors.push(`${label}: unknown field "${key}"`);
        }
        if (typeof rule.provider !== 'string' || rule.provider.trim() === '') {
          errors.push(`${label}.provider: must be a non-empty string`);
        }
        if (typeof rule.model !== 'string' || rule.model.trim() === '') {
          errors.push(`${label}.model: must be a non-empty string`);
        }
        if (typeof rule.gated !== 'boolean') errors.push(`${label}.gated: must be boolean`);
        if (typeof rule.provider === 'string' && rule.provider.trim() !== ''
          && typeof rule.model === 'string' && rule.model.trim() !== '') {
          const combo = `${rule.provider.trim()}\u0000${rule.model.trim()}`;
          if (seen.has(combo)) errors.push(`${label}: duplicate provider/model "${rule.provider.trim()}/${rule.model.trim()}"`);
          else seen.add(combo);
        }
      });
    }
  }
  if (!isPlainObject(gate.schedules) || !isPlainObject(gate.schedules.default)) {
    errors.push('gate.schedules.default: required');
  } else {
    for (const [name, schedule] of Object.entries(gate.schedules)) {
      validateScheduleLike(schedule, `gate.schedules.${name}`, errors, { requireAll: true });
    }
  }
  if (gate.providerModelOverrides !== undefined) {
    if (!isPlainObject(gate.providerModelOverrides)) {
      errors.push('gate.providerModelOverrides: must be an object');
    } else {
      for (const [key, override] of Object.entries(gate.providerModelOverrides)) {
        validateOverride(override, `gate.providerModelOverrides["${key}"]`, errors);
        if (isPlainObject(override) && typeof override.schedule === 'string'
          && !['none', 'flat', 'off'].includes(override.schedule.toLowerCase())
          && !(isPlainObject(gate.schedules) && override.schedule in gate.schedules)) {
          errors.push(`gate.providerModelOverrides["${key}"].schedule: unknown schedule "${override.schedule}"`);
        }
      }
    }
  }
  if (gate.holidays !== undefined) {
    if (!isPlainObject(gate.holidays)) errors.push('gate.holidays: must be an object');
    else {
      for (const key of Object.keys(gate.holidays)) {
        if (!['lowPriceWindowsFile', 'costMeterLedger'].includes(key)) errors.push(`gate.holidays: unknown field "${key}"`);
        else if (typeof gate.holidays[key] !== 'string' || gate.holidays[key].trim().length === 0) {
          errors.push(`gate.holidays.${key}: must be a non-empty string`);
        }
      }
    }
  }
  if (gate.autoPause !== undefined) {
    if (!isPlainObject(gate.autoPause)) errors.push('gate.autoPause: must be an object');
    else {
      for (const key of Object.keys(gate.autoPause)) {
        if (!['enabled', 'reason'].includes(key)) errors.push(`gate.autoPause: unknown field "${key}"`);
      }
      if (gate.autoPause.enabled !== undefined && typeof gate.autoPause.enabled !== 'boolean') {
        errors.push('gate.autoPause.enabled: must be boolean');
      }
      if (gate.autoPause.reason !== undefined && typeof gate.autoPause.reason !== 'string') {
        errors.push('gate.autoPause.reason: must be string');
      }
    }
  }
  if (gate.sessionPause !== undefined) {
    if (!isPlainObject(gate.sessionPause)) errors.push('gate.sessionPause: must be an object');
    else {
      for (const key of Object.keys(gate.sessionPause)) {
        if (key !== 'mode') errors.push(`gate.sessionPause: unknown field "${key}"`);
      }
      if (gate.sessionPause.mode !== undefined && gate.sessionPause.mode !== 'disabled') {
        errors.push('gate.sessionPause.mode: must be "disabled" in v0.0.1');
      }
    }
  }
  if (gate.prompt !== undefined) {
    if (!isPlainObject(gate.prompt)) errors.push('gate.prompt: must be an object');
    else {
      for (const key of Object.keys(gate.prompt)) {
        if (!['contextOrder', 'linePrefix', 'skipLocalProviders'].includes(key)) errors.push(`gate.prompt: unknown field "${key}"`);
      }
      if (gate.prompt.contextOrder !== undefined && !Number.isInteger(gate.prompt.contextOrder)) {
        errors.push('gate.prompt.contextOrder: must be an integer');
      }
      if (gate.prompt.linePrefix !== undefined && typeof gate.prompt.linePrefix !== 'string') {
        errors.push('gate.prompt.linePrefix: must be string');
      }
      if (gate.prompt.skipLocalProviders !== undefined && typeof gate.prompt.skipLocalProviders !== 'boolean') {
        errors.push('gate.prompt.skipLocalProviders: must be boolean');
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function mergeDeep(base, extra) {
  if (!isPlainObject(base) || !isPlainObject(extra)) return extra === undefined ? clone(base) : clone(extra);
  const out = clone(base);
  for (const [key, value] of Object.entries(extra)) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = mergeDeep(out[key], value);
    else out[key] = clone(value);
  }
  return out;
}

/** Merge defaults beneath a partial policy (arrays and scalars replaced). */
export function normalizePolicy(raw) {
  const defaults = defaultPolicy();
  if (!isPlainObject(raw)) return defaults;
  return mergeDeep(defaults, raw);
}

/**
 * Load policy with diagnostics. Missing/corrupt/invalid files never throw:
 * they fall back to defaultPolicy() and report warnings.
 * @returns {{policy:object,path:string,exists:boolean,source:'file'|'defaults',fallback:boolean,warnings:string[]}}
 */
export function loadPolicyDetailed({ home, env = process.env, file } = {}) {
  const path = resolvePolicyWritePath({ home, env, file });
  const readPath = file || resolvePolicyPath({ home, env });
  let exists = false;
  try {
    exists = existsSync(readPath);
  } catch {
    exists = false;
  }
  if (!exists) {
    const warnings = [`policy file missing (${readPath}); using defaults`];
    return { policy: defaultPolicy(), path: readPath, exists: false, source: 'defaults', fallback: true, warnings };
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(readPath, 'utf8'));
  } catch (error) {
    const warnings = [`policy file unreadable or invalid JSON (${readPath}): ${error && error.message ? error.message : String(error)}; using defaults`];
    return { policy: defaultPolicy(), path: readPath, exists: true, source: 'defaults', fallback: true, warnings };
  }
  if (!isPlainObject(raw)) {
    const warnings = [`policy file is not a JSON object (${readPath}); using defaults`];
    return { policy: defaultPolicy(), path: readPath, exists: true, source: 'defaults', fallback: true, warnings };
  }
  // Validate the raw file's shape first (after filling defaults for omitted
  // required-ish sections) so a typo cannot silently alter the matrix.
  const candidate = normalizePolicy(raw);
  const check = validatePolicy(candidate);
  if (!check.ok) {
    const warnings = [`policy invalid (${readPath}): ${check.errors.join('; ')}; using defaults`];
    return { policy: defaultPolicy(), path: readPath, exists: true, source: 'defaults', fallback: true, warnings };
  }
  return { policy: candidate, path: readPath, exists: true, source: 'file', fallback: false, warnings: [] };
}

/** Convenience wrapper: returns the merged policy object (never throws). */
export function loadPolicy({ home, env = process.env, file } = {}) {
  return loadPolicyDetailed({ home, env, file }).policy;
}

/** Validate + atomically write policy.json. Throws on validation/IO errors. */
export function savePolicy({ home, env = process.env, file, policy } = {}) {
  const check = validatePolicy(policy);
  if (!check.ok) {
    const error = new Error(`invalid policy: ${check.errors.join('; ')}`);
    error.code = 'POLICY_INVALID';
    error.errors = check.errors;
    throw error;
  }
  const path = resolvePolicyWritePath({ home, env, file });
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(policy, null, 2) + '\n', 'utf8');
  renameSync(tmp, path);
  return { ok: true, path, policy };
}

function assertAllowedPatch(patch) {
  if (!isPlainObject(patch)) throw new Error('policy patch must be a JSON object');
  const topAllowed = new Set(['prompts', 'delegation', 'identity', 'subagents', 'gate']);
  for (const key of Object.keys(patch)) {
    if (!topAllowed.has(key)) throw new Error(`policy patch: field "${key}" is not writable`);
  }
  if (patch.delegation !== undefined) {
    if (!isPlainObject(patch.delegation)) throw new Error('policy patch: delegation must be an object');
    for (const key of Object.keys(patch.delegation)) {
      if (key === 'blockedTools') throw new Error('policy patch: delegation.blockedTools is read-only');
      if (!['strict', 'strictWorkspaces', 'advisorOnly'].includes(key)) {
        throw new Error(`policy patch: delegation.${key} is not writable`);
      }
    }
    if (patch.delegation.strict !== undefined && typeof patch.delegation.strict !== 'boolean') {
      throw new Error('policy patch: delegation.strict must be boolean');
    }
    if (patch.delegation.advisorOnly !== undefined && typeof patch.delegation.advisorOnly !== 'boolean') {
      throw new Error('policy patch: delegation.advisorOnly must be boolean');
    }
    if (patch.delegation.strictWorkspaces !== undefined) {
      if (!Array.isArray(patch.delegation.strictWorkspaces)) {
        throw new Error('policy patch: delegation.strictWorkspaces must be an array of absolute paths');
      }
      for (const value of patch.delegation.strictWorkspaces) {
        if (typeof value !== 'string' || value.trim() === '') {
          throw new Error('policy patch: delegation.strictWorkspaces entries must be non-empty paths');
        }
        if (!isAbsolute(value) && value !== '~' && !value.startsWith('~/')) {
          throw new Error(`policy patch: delegation.strictWorkspaces entry "${value}" must be an absolute path`);
        }
      }
    }
  }
  if (patch.prompts !== undefined) {
    if (!isPlainObject(patch.prompts)) throw new Error('policy patch: prompts must be an object');
    for (const key of Object.keys(patch.prompts)) {
      if (!['lead', 'sub'].includes(key)) throw new Error(`policy patch: prompts.${key} is not writable`);
      const value = patch.prompts[key];
      if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`policy patch: prompts.${key} must be a non-empty path string`);
      }
    }
  }
  if (patch.identity !== undefined) {
    if (!isPlainObject(patch.identity)) throw new Error('policy patch: identity must be an object');
    const allowed = new Set([
      'lead', 'subPrompt', 'globalOverride', 'registryRetentionDays', 'toastWarnings',
      'messageHeaders', 'subFeedbackStyle', 'interactionMode', 'subagentAutonomousTesting',
    ]);
    for (const key of Object.keys(patch.identity)) {
      if (!allowed.has(key)) throw new Error(`policy patch: identity.${key} is not writable`);
    }
    if (patch.identity.lead !== undefined) {
      if (!isPlainObject(patch.identity.lead)) throw new Error('policy patch: identity.lead must be an object');
      for (const key of Object.keys(patch.identity.lead)) {
        if (!['enabled', 'nameTemplate', 'charterEnabled'].includes(key)) throw new Error(`policy patch: identity.lead.${key} is not writable`);
      }
    }
    if (patch.identity.toastWarnings !== undefined && typeof patch.identity.toastWarnings !== 'boolean') {
      throw new Error('policy patch: identity.toastWarnings must be boolean');
    }
    if (patch.identity.subPrompt !== undefined) {
      if (!isPlainObject(patch.identity.subPrompt)) throw new Error('policy patch: identity.subPrompt must be an object');
      for (const key of Object.keys(patch.identity.subPrompt)) {
        if (key !== 'enabled') throw new Error(`policy patch: identity.subPrompt.${key} is not writable`);
      }
    }
    if (patch.identity.messageHeaders !== undefined) {
      if (!isPlainObject(patch.identity.messageHeaders)) throw new Error('policy patch: identity.messageHeaders must be an object');
      for (const key of Object.keys(patch.identity.messageHeaders)) {
        if (!['main', 'sub'].includes(key)) throw new Error(`policy patch: identity.messageHeaders.${key} is not writable`);
        if (typeof patch.identity.messageHeaders[key] !== 'boolean') {
          throw new Error(`policy patch: identity.messageHeaders.${key} must be boolean`);
        }
      }
    }
    if (patch.identity.subFeedbackStyle !== undefined
      && !['request', 'bubble'].includes(patch.identity.subFeedbackStyle)) {
      throw new Error('policy patch: identity.subFeedbackStyle must be "request" or "bubble"');
    }
    if (patch.identity.interactionMode !== undefined
      && !['monitoring', 'bidirectional'].includes(patch.identity.interactionMode)) {
      throw new Error('policy patch: identity.interactionMode must be "monitoring" or "bidirectional"');
    }
    if (patch.identity.subagentAutonomousTesting !== undefined
      && typeof patch.identity.subagentAutonomousTesting !== 'boolean') {
      throw new Error('policy patch: identity.subagentAutonomousTesting must be boolean');
    }
  }
  if (patch.subagents !== undefined) {
    if (!isPlainObject(patch.subagents)) throw new Error('policy patch: subagents must be an object');
    for (const key of Object.keys(patch.subagents)) {
      if (!SUBAGENTS_KEYS.includes(key)) throw new Error(`policy patch: subagents.${key} is not writable`);
      if (typeof patch.subagents[key] !== 'boolean') throw new Error(`policy patch: subagents.${key} must be boolean`);
    }
  }
  if (patch.gate !== undefined) {
    if (!isPlainObject(patch.gate)) throw new Error('policy patch: gate must be an object');
    const allowed = new Set([
      'enabled', 'bypass', 'identityMatrix', 'modelGateRules', 'schedules', 'providerModelOverrides',
      'holidays', 'autoPause', 'sessionPause', 'prompt',
    ]);
    for (const key of Object.keys(patch.gate)) {
      if (!allowed.has(key)) throw new Error(`policy patch: gate.${key} is not writable`);
    }
    if (patch.gate.identityMatrix !== undefined) {
      if (!isPlainObject(patch.gate.identityMatrix)) {
        throw new Error('policy patch: gate.identityMatrix must be an object');
      }
      const matrixKeys = new Set(IDENTITY_MATRIX_KEYS);
      for (const [key, value] of Object.entries(patch.gate.identityMatrix)) {
        if (!matrixKeys.has(key)) throw new Error(`policy patch: gate.identityMatrix.${key} is not a valid matrix key`);
        if (typeof value !== 'boolean') throw new Error(`policy patch: gate.identityMatrix.${key} must be boolean`);
      }
    }
    if (patch.gate.modelGateRules !== undefined) {
      if (!Array.isArray(patch.gate.modelGateRules)) {
        throw new Error('policy patch: gate.modelGateRules must be an array');
      }
      if (patch.gate.modelGateRules.length > MODEL_GATE_RULES_MAX) {
        throw new Error(`policy patch: gate.modelGateRules allows at most ${MODEL_GATE_RULES_MAX} entries`);
      }
      const seen = new Set();
      patch.gate.modelGateRules.forEach((rule, index) => {
        const label = `policy patch: gate.modelGateRules[${index}]`;
        if (!isPlainObject(rule)) throw new Error(`${label} must be an object`);
        for (const key of Object.keys(rule)) {
          if (!['provider', 'model', 'gated'].includes(key)) throw new Error(`${label}.${key} is not writable`);
        }
        if (typeof rule.provider !== 'string' || rule.provider.trim() === '') {
          throw new Error(`${label}.provider must be a non-empty string`);
        }
        if (typeof rule.model !== 'string' || rule.model.trim() === '') {
          throw new Error(`${label}.model must be a non-empty string`);
        }
        if (typeof rule.gated !== 'boolean') throw new Error(`${label}.gated must be boolean`);
        const combo = `${rule.provider.trim()}\u0000${rule.model.trim()}`;
        if (seen.has(combo)) throw new Error(`${label}: duplicate provider/model "${rule.provider.trim()}/${rule.model.trim()}"`);
        seen.add(combo);
      });
    }
  }
}

/**
 * Apply a whitelisted partial update (deep merge) to the stored policy.
 * Only identity.*, delegation.*, prompts.* and gate.* (including
 * gate.identityMatrix partial updates and gate.modelGateRules array replacement)
 * are writable. Returns {ok, changed, path, policy}; throws on invalid input.
 */
export function updatePolicy({ home, env = process.env, file, patch } = {}) {
  assertAllowedPatch(patch);
  const loaded = loadPolicyDetailed({ home, env, file });
  let effectivePatch = patch;
  if (patch.delegation && Array.isArray(patch.delegation.strictWorkspaces)) {
    const seen = new Set();
    const cleaned = [];
    for (const rawValue of patch.delegation.strictWorkspaces) {
      let value = rawValue.trim();
      if (value === '~') value = homedir();
      else if (value.startsWith('~/')) value = join(homedir(), value.slice(2));
      const normalizedPath = normalize(value).replace(/\/+$/, '') || '/';
      if (!seen.has(normalizedPath)) {
        seen.add(normalizedPath);
        cleaned.push(normalizedPath);
      }
    }
    effectivePatch = { ...patch, delegation: { ...patch.delegation, strictWorkspaces: cleaned } };
  }
  const candidate = normalizePolicy(mergeDeep(loaded.policy, effectivePatch));
  const check = validatePolicy(candidate);
  if (!check.ok) {
    const error = new Error(`invalid policy patch result: ${check.errors.join('; ')}`);
    error.code = 'POLICY_INVALID';
    error.errors = check.errors;
    throw error;
  }
  const changed = JSON.stringify(candidate) !== JSON.stringify(loaded.policy);
  if (!changed && existsSync(loaded.path)) {
    return { ok: true, changed: false, path: loaded.path, policy: candidate };
  }
  const saved = savePolicy({ home, env, file, policy: candidate });
  return { ok: true, changed: true, path: saved.path, policy: saved.policy };
}

export { clone as clonePolicy, mergeDeep as mergePolicy };
