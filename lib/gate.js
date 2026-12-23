// lib/gate.js — unified cost-gate evaluator (policy.json is the single source of truth).
//
// Contract (docs/CONTRACTS.md §5):
//   gateDecision({ identity, provider, model, now }, policy, holidayData?) -> {
//     gated, reason, schedule, price, windows: { softWindows, hardWindows },
//     nextCheap, nextHard, holidays: { announced, pluginHoliday }, ...
//   }
//
// v0.0.6 matrix (policy.gate.identityMatrix, 16 combinations):
//   key = "<role>.<level>.<createdBy>.<scheduled|unscheduled>"
//   role main|sub, level project|task, createdBy user|bridge,
//   scheduled = provider/model resolves to a schedule.
//   Default: every *.scheduled = true (gated, including main.project.*),
//   every *.unscheduled = false. Legacy gate.bypass is ignored for gating.
//   Custom gate.modelGateRules ({provider, model, gated}, '*' wildcard) take
//   precedence over identityMatrix for matched provider/model routes.
//   gated=false for gate.enabled=false / local provider / unknown identity.
//
// Schedule model: soft windows = dispatch warning (08:40-09:00, 13:40-14:00),
// hard windows = real peak price (09:00-12:00, 14:00-18:00). "price" is one of
// cheap | soft | hard. Announced low-price windows (low-price-windows.txt) and
// dsh-cost-meter peakHolidays override the schedule to cheap (union, fail-soft).
//
// Works in Node >= 18 with no external dependencies. No machine-specific paths.

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import {
  DEFAULT_HARD_WINDOWS,
  DEFAULT_PEAK_DOWS,
  DEFAULT_SOFT_WINDOWS,
  DEFAULT_TIMEZONE,
  defaultPolicy,
  isValidTimezone,
  normalizePolicy,
  resolveDshHome,
} from './policy.js';

export const DOW_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const FIXED_TZ_OFFSETS = new Map([
  ['Asia/Shanghai', 8 * 3600000],
  ['Asia/Chongqing', 8 * 3600000],
  ['PRC', 8 * 3600000],
  ['UTC', 0],
  ['Etc/UTC', 0],
  ['GMT', 0],
  ['UTC+8', 8 * 3600000],
  ['+08:00', 8 * 3600000],
]);

// ---------------------------------------------------------------------------
// time helpers
// ---------------------------------------------------------------------------

export function isLocalProvider(provider) {
  if (typeof provider !== 'string' || provider.length === 0) return false;
  return /^local(?:[-_]|$)/i.test(provider);
}

export function fmtHM(minutes) {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
}

export function parseHM(hm) {
  if (typeof hm !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(hm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export function windowsToMinutes(windows, fallback = []) {
  if (!Array.isArray(windows)) return fallback;
  const out = [];
  for (const w of windows) {
    if (!Array.isArray(w) || w.length !== 2) continue;
    const a = parseHM(w[0]);
    const b = parseHM(w[1]);
    if (a === null || b === null || b <= a) continue;
    out.push([a, b]);
  }
  out.sort((x, y) => x[0] - y[0]);
  return out;
}

export function parseWindowSpec(spec) {
  // Legacy "480-720 820-1080" spec -> [[480,720],[820,1080]]
  if (typeof spec !== 'string') return null;
  const out = [];
  for (const token of spec.trim().split(/\s+/).filter(Boolean)) {
    const m = /^(\d{1,4})-(\d{1,4})$/.exec(token);
    if (!m) return null;
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a >= b || a < 0 || b > 1440) return null;
    out.push([a, b]);
  }
  return out.length ? out.sort((x, y) => x[0] - y[0]) : null;
}

export function parseDowSpec(spec) {
  // Legacy "1-5" / "0-6" / "1,2,3" -> [1,2,3,4,5]
  if (Array.isArray(spec)) return spec;
  if (typeof spec !== 'string') return null;
  const out = new Set();
  for (const token of spec.trim().split(/[\s,]+/).filter(Boolean)) {
    const m = /^([0-6])(?:-([0-6]))?$/.exec(token);
    if (!m) return null;
    const lo = Number(m[1]);
    const hi = m[2] !== undefined ? Number(m[2]) : lo;
    for (let d = lo; d <= hi; d += 1) out.add(d);
  }
  return out.size ? [...out].sort((a, b) => a - b) : null;
}

const _intlCache = new Map();
function intlParts(ms, timezone) {
  let fmt = _intlCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    });
    _intlCache.set(timezone, fmt);
  }
  const parts = {};
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second) || 0,
  };
}

function tzOffsetMs(ms, timezone) {
  if (FIXED_TZ_OFFSETS.has(timezone)) return FIXED_TZ_OFFSETS.get(timezone);
  const p = intlParts(ms, timezone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * Wall-clock parts of `nowMs` in `timezone` (default Asia/Shanghai).
 * Works without OS tzdata: Asia/Shanghai uses a fixed +08:00 offset; other IANA
 * zones go through Node's ICU (Intl.DateTimeFormat).
 */
export function zonedParts(nowMs, timezone = DEFAULT_TIMEZONE) {
  const tz = isValidTimezone(timezone) ? timezone : DEFAULT_TIMEZONE;
  let p;
  if (FIXED_TZ_OFFSETS.has(tz)) {
    const d = new Date(nowMs + FIXED_TZ_OFFSETS.get(tz));
    p = {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
    };
  } else {
    p = intlParts(nowMs, tz);
  }
  const date = new Date(Date.UTC(p.year, p.month - 1, p.day));
  const dow = date.getUTCDay();
  const minutes = p.hour * 60 + p.minute;
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  const hm = `${pad(p.hour)}:${pad(p.minute)}`;
  return {
    timezone: tz,
    year: p.year,
    month: p.month,
    day: p.day,
    hour: p.hour,
    minute: p.minute,
    second: p.second,
    dow,
    dowName: DOW_NAMES[dow] || `周${dow}`,
    minutes,
    hm,
    ymd,
    stamp: `${ymd} ${hm}`,
  };
}

function localMidnightMs(nowMs, timezone) {
  const p = zonedParts(nowMs, timezone);
  const guess = Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0);
  if (FIXED_TZ_OFFSETS.has(p.timezone)) return guess - FIXED_TZ_OFFSETS.get(p.timezone);
  return guess - tzOffsetMs(nowMs, p.timezone);
}

/**
 * Synthetic timestamp for tests: `at` = "HH:MM" in Beijing wall clock, `dow` =
 * 0..6 (0=Sunday, like `date +%w`). Anchored on the week of 2024-01-01 (Monday)
 * so real holiday data never matches synthetic dates.
 */
export function syntheticNow({ at = '12:00', dow = 3 } = {}) {
  const minutes = parseHM(at);
  if (minutes === null) throw new Error(`invalid at: ${at}`);
  const d = Number(dow);
  if (!Number.isInteger(d) || d < 0 || d > 6) throw new Error(`invalid dow: ${dow}`);
  const offsetDays = (d - 1 + 7) % 7; // 2024-01-01 is Monday (dow=1)
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return Date.UTC(2024, 0, 1 + offsetDays, h - 8, m, 0);
}

export function normalizeNow(input = {}) {
  const { now, at, dow } = input;
  if (at !== undefined && at !== null && at !== '') {
    return syntheticNow({ at: String(at), dow: dow === undefined || dow === '' ? 3 : Number(dow) });
  }
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (typeof now === 'string' && now.trim()) {
    const trimmed = now.trim();
    if (/^\d{1,2}:\d{2}$/.test(trimmed)) {
      return syntheticNow({ at: trimmed, dow: dow === undefined || dow === '' ? 3 : Number(dow) });
    }
    if (/^\d{4}-\d{2}-\d{2}[ T]/.test(trimmed)) {
      // Interpret date-time strings without an explicit zone as Beijing time.
      const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(trimmed);
      const parsed = Date.parse(hasZone ? trimmed.replace(' ', 'T') : `${trimmed.replace(' ', 'T')}+08:00`);
      if (Number.isFinite(parsed)) return parsed;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

// ---------------------------------------------------------------------------
// schedule resolution
// ---------------------------------------------------------------------------

function isNoneSchedule(name) {
  return typeof name === 'string' && ['none', 'flat', 'off'].includes(name.trim().toLowerCase());
}

/**
 * Resolve the schedule for a provider/model.
 * Lookup order in gate.providerModelOverrides: exact "<p>/<m>", "<p>/*", "*".
 * An override may reference a named schedule (`schedule: "default"`) and/or
 * override softWindows/hardWindows/peakDows/timezone inline (inheritance).
 * Unlisted provider/model => no schedule (flat price => never gated).
 * Returns { name, schedule, overrideKey, inheritedFrom, fallback, reason } or
 * { schedule: null, reason }.
 */
export function resolveSchedule(policy, provider, model) {
  const pol = normalizePolicy(policy || {});
  const gate = pol.gate;
  const schedules = gate.schedules || {};
  const overrides = gate.providerModelOverrides || {};
  const p = typeof provider === 'string' && provider.trim() ? provider.trim() : '';
  const m = typeof model === 'string' && model.trim() ? model.trim() : '';
  const keys = [];
  if (p && m) keys.push(`${p}/${m}`);
  if (p) keys.push(`${p}/*`);
  keys.push('*');
  let overrideKey = null;
  let override = null;
  if (p || m) {
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(overrides, k)) {
        overrideKey = k;
        override = overrides[k];
        break;
      }
    }
  }
  if (!p && !m) {
    // Legacy calls without a provider/model: keep the historical behaviour and
    // assume the default schedule (the matrix still applies by role/level).
    const base = schedules.default;
    if (!base) return { schedule: null, reason: 'no default schedule' };
    return {
      name: 'default',
      schedule: { ...cloneSchedule(base), fallback: true },
      overrideKey: null,
      inheritedFrom: 'default',
      fallback: true,
      reason: 'provider/model not specified; default schedule assumed',
    };
  }
  if (!override) {
    return {
      schedule: null,
      name: null,
      overrideKey: null,
      fallback: false,
      reason: `no schedule configured for ${p || '*'}/${m || '*'} (flat model)`,
    };
  }
  if (typeof override.schedule === 'string' && isNoneSchedule(override.schedule)) {
    return { schedule: null, name: null, overrideKey, fallback: false, reason: `${p}/${m} explicitly flat (schedule none)` };
  }
  let baseName = typeof override.schedule === 'string' && override.schedule.trim()
    ? override.schedule.trim()
    : 'default';
  let base = schedules[baseName];
  let inheritedFrom = baseName;
  if (!base) {
    return { schedule: null, name: null, overrideKey, fallback: false, reason: `override references unknown schedule "${baseName}"` };
  }
  const merged = cloneSchedule(base);
  if (override.softWindows !== undefined) merged.softWindows = cloneJson(override.softWindows);
  if (override.hardWindows !== undefined) merged.hardWindows = cloneJson(override.hardWindows);
  if (override.peakDows !== undefined) merged.peakDows = cloneJson(override.peakDows);
  if (override.timezone !== undefined) merged.timezone = override.timezone;
  if (!isValidTimezone(merged.timezone)) merged.timezone = DEFAULT_TIMEZONE;
  if (!Array.isArray(merged.peakDows)) merged.peakDows = [...DEFAULT_PEAK_DOWS];
  return {
    name: baseName,
    schedule: merged,
    overrideKey,
    inheritedFrom,
    fallback: false,
    reason: `matched ${overrideKey} -> schedule ${baseName}`,
  };
}

/**
 * Resolve a custom provider/model gate rule from policy.gate.modelGateRules.
 * Specificity: exact provider+model > provider+'+' any-model > any-provider+model > any/any.
 * Returns {provider, model, gated} or null when no rule matches.
 */
export function resolveModelGateRule(policy, provider, model) {
  const pol = normalizePolicy(policy || {});
  const rules = Array.isArray(pol.gate && pol.gate.modelGateRules) ? pol.gate.modelGateRules : [];
  const p = typeof provider === 'string' ? provider.trim() : '';
  const m = typeof model === 'string' ? model.trim() : '';
  if (!p && !m) return null;
  let best = null;
  let bestScore = -1;
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue;
    const rp = typeof rule.provider === 'string' ? rule.provider.trim() : '';
    const rm = typeof rule.model === 'string' ? rule.model.trim() : '';
    if (!rp || !rm) continue;
    let score = -1;
    if (rp === p && rm === m) score = 4;
    else if (rp === p && rm === '*') score = 3;
    else if (rp === '*' && rm === m) score = 2;
    else if (rp === '*' && rm === '*') score = 1;
    if (score > bestScore) {
      bestScore = score;
      best = { provider: rp, model: rm, gated: rule.gated === true };
    }
  }
  return best;
}

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}

function cloneSchedule(s) {
  return {
    softWindows: cloneJson(Array.isArray(s.softWindows) ? s.softWindows : DEFAULT_SOFT_WINDOWS),
    hardWindows: cloneJson(Array.isArray(s.hardWindows) ? s.hardWindows : DEFAULT_HARD_WINDOWS),
    peakDows: cloneJson(Array.isArray(s.peakDows) ? s.peakDows : DEFAULT_PEAK_DOWS),
    timezone: typeof s.timezone === 'string' && isValidTimezone(s.timezone) ? s.timezone : DEFAULT_TIMEZONE,
  };
}

// ---------------------------------------------------------------------------
// holiday / announced low-price data
// ---------------------------------------------------------------------------

export function resolveDataPath(template, env = process.env) {
  if (typeof template !== 'string' || template.length === 0) return '';
  let out = template;
  const dshHome = resolveDshHome(env);
  out = out.replace(/\$\{DSH_HOME\}/g, dshHome).replace(/\$DSH_HOME/g, dshHome);
  out = out.replace(/\$\{HOME\}/g, env && env.HOME ? env.HOME : homedir()).replace(/^\$\{HOME\}/, env && env.HOME ? env.HOME : homedir());
  if (out.startsWith('~/')) out = join((env && env.HOME) || homedir(), out.slice(2));
  if (!isAbsolute(out)) {
    // Relative paths are resolved against DSH_HOME.
    out = join(dshHome, out);
  }
  return out;
}

function readAnnouncedWindows(policy, env) {
  const template = (policy.gate && policy.gate.holidays && policy.gate.holidays.lowPriceWindowsFile)
    || '$DSH_HOME/cost-gate/low-price-windows.txt';
  // Legacy env override (self_test / fixtures): CG_LOW_PRICE_FILE wins.
  const override = env && typeof env.CG_LOW_PRICE_FILE === 'string' && env.CG_LOW_PRICE_FILE.trim()
    ? env.CG_LOW_PRICE_FILE.trim()
    : '';
  const path = override ? resolveDataPath(override, env) : resolveDataPath(template, env);
  const text = cachedText(path, (p) => readFileSync(p, 'utf8'));
  if (typeof text !== 'string') return [];
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split('|');
    if (parts.length < 2) continue;
    const start = parts[0].trim();
    const end = parts[1].trim();
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(end)) continue;
    if (start >= end) continue;
    out.push({ start, end, note: parts.slice(2).join('|').trim() });
  }
  return out;
}

function readPluginHolidaySet(policy, env) {
  if (env && env.CG_CM_DISABLE === '1') return null;
  const template = (policy.gate && policy.gate.holidays && policy.gate.holidays.costMeterLedger)
    || '$DSH_HOME/storages/cost-meter/ledger.json';
  const override = env && typeof env.CG_CM_LEDGER === 'string' && env.CG_CM_LEDGER.trim()
    ? env.CG_CM_LEDGER.trim()
    : '';
  const path = override ? resolveDataPath(override, env) : resolveDataPath(template, env);
  const doc = cachedParse(path, (p) => JSON.parse(readFileSync(p, 'utf8')));
  if (!doc) return null;
  const c = doc && typeof doc === 'object' ? doc.config : null;
  if (!c || typeof c !== 'object') return null;
  const raw = Array.isArray(c.peakHolidays) ? c.peakHolidays : null;
  if (!raw || raw.length === 0 || raw.length > 400) return null;
  if (!raw.every((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d))) return null;
  const eff = c.peakEffectiveAt ? Date.parse(c.peakEffectiveAt) : 0;
  if (Number.isFinite(eff) && eff > Date.now()) return null;
  return new Set(raw);
}

// mtime+size keyed cache: the host plugin calls gateDecision on every model
// assembly; re-reading the ~1 MB cost-meter ledger each time is wasteful.
const _fileCache = new Map();
function cachedParse(path, parse) {
  let key;
  try {
    const st = statSync(path);
    key = `${st.mtimeMs}:${st.size}`;
  } catch {
    _fileCache.delete(path);
    return null;
  }
  const hit = _fileCache.get(path);
  if (hit && hit.key === key) return hit.value;
  let value = null;
  try {
    value = parse(path);
  } catch {
    value = null;
  }
  if (_fileCache.size > 32) _fileCache.clear();
  _fileCache.set(path, { key, value });
  return value;
}

function cachedText(path, read) {
  return cachedParse(path, read);
}

function buildHolidayContext({ policy, env = process.env, nowMs, explicit }) {
  const disabled = (env && env.CG_LOW_PRICE_DISABLE === '1')
    || (explicit && explicit.disable === true);
  let announcedWindows = [];
  let pluginSet = null;
  if (!disabled) {
    announcedWindows = readAnnouncedWindows(policy, env);
    pluginSet = readPluginHolidaySet(policy, env);
  }
  const forcedAnnounced = explicit && typeof explicit.announced === 'boolean' ? explicit.announced : null;
  const forcedPlugin = explicit && typeof explicit.pluginHoliday === 'boolean' ? explicit.pluginHoliday : null;
  const hasForced = forcedAnnounced !== null || forcedPlugin !== null;
  const isForcedMoment = (ms) => hasForced && Math.floor(ms / 60000) === Math.floor(nowMs / 60000);
  const announcedWindowAt = (ms) => {
    const stamp = zonedParts(ms, DEFAULT_TIMEZONE).stamp;
    for (const w of announcedWindows) {
      if (stamp >= w.start && stamp < w.end) return w;
    }
    return null;
  };
  const pluginHolidayAt = (ms) => {
    if (!pluginSet) return false;
    const ymd = zonedParts(ms, DEFAULT_TIMEZONE).ymd;
    return pluginSet.has(ymd);
  };
  return {
    disabled,
    announcedWindowAt,
    pluginHolidayAt,
    announcedAt(ms) {
      if (isForcedMoment(ms) && forcedAnnounced !== null) return forcedAnnounced;
      return announcedWindowAt(ms) !== null;
    },
    pluginAt(ms) {
      if (isForcedMoment(ms) && forcedPlugin !== null) return forcedPlugin;
      return pluginHolidayAt(ms);
    },
    detailAt(ms) {
      if (isForcedMoment(ms) && forcedAnnounced === true) {
        return explicit && explicit.announcedWindow ? explicit.announcedWindow : { start: zonedParts(ms, DEFAULT_TIMEZONE).stamp, end: zonedParts(ms, DEFAULT_TIMEZONE).stamp };
      }
      return announcedWindowAt(ms);
    },
  };
}

export function holidaySnapshot(nowMs, policy, env = process.env) {
  const pol = normalizePolicy(policy || {});
  const ctx = buildHolidayContext({ policy: pol, env, nowMs });
  const win = ctx.detailAt(nowMs);
  return {
    announced: ctx.announcedAt(nowMs),
    announcedWindow: win || null,
    pluginHoliday: ctx.pluginAt(nowMs),
    disabled: ctx.disabled,
  };
}

// ---------------------------------------------------------------------------
// price / boundary computation
// ---------------------------------------------------------------------------

function inWindows(windowsMin, minutes) {
  for (const [a, b] of windowsMin) {
    if (minutes >= a && minutes < b) return true;
  }
  return false;
}

function scheduleUsable(schedule) {
  return schedule && Array.isArray(schedule.softWindows) && Array.isArray(schedule.hardWindows);
}

function priceAtMs(ms, schedule, hctx) {
  const tz = schedule.timezone || DEFAULT_TIMEZONE;
  const parts = zonedParts(ms, tz);
  if (hctx.announcedAt(ms) || hctx.pluginAt(ms)) return 'cheap';
  if (!Array.isArray(schedule.peakDows) || !schedule.peakDows.includes(parts.dow)) return 'cheap';
  const hard = windowsToMinutes(schedule.hardWindows);
  if (inWindows(hard, parts.minutes)) return 'hard';
  const soft = windowsToMinutes(schedule.softWindows);
  if (inWindows(soft, parts.minutes)) return 'soft';
  return 'cheap';
}

function boundaryMinutes(windowsMin) {
  const set = new Set([0, 1440]);
  for (const [a, b] of windowsMin) {
    set.add(a);
    set.add(b);
  }
  return [...set].sort((x, y) => x - y);
}

function candidateMs(nowMs, tz, dayOffset, minute) {
  return localMidnightMs(nowMs, tz) + dayOffset * 86400000 + minute * 60000;
}

function nextCheapLookahead({ nowMs, schedule, hctx, softMin, hardMin, nowMinutes }) {
  const tz = schedule.timezone || DEFAULT_TIMEZONE;
  const ends = new Set([1440]);
  for (const [, b] of softMin) ends.add(b);
  for (const [, b] of hardMin) ends.add(b);
  const sortedEnds = [...ends].sort((x, y) => x - y);
  const all = boundaryMinutes([...softMin, ...hardMin]);
  for (let day = 0; day <= 8; day += 1) {
    const candidates = day === 0
      ? sortedEnds.filter((m) => m > nowMinutes)
      : all;
    for (const minute of candidates) {
      const ms = candidateMs(nowMs, tz, day, minute);
      if (ms <= nowMs) continue;
      if (priceAtMs(ms, schedule, hctx) === 'cheap') {
        return { dayOffset: day, minute, ms };
      }
    }
    // Consider midnight of the following day even when no window end is cheap.
    const nextMid = candidateMs(nowMs, tz, day + 1, 0);
    if (priceAtMs(nextMid, schedule, hctx) === 'cheap') {
      return { dayOffset: day + 1, minute: 0, ms: nextMid };
    }
  }
  return null;
}

function nextStartLookahead({ nowMs, schedule, hctx, kind, nowMinutes }) {
  const tz = schedule.timezone || DEFAULT_TIMEZONE;
  const softMin = windowsToMinutes(schedule.softWindows);
  const hardMin = windowsToMinutes(schedule.hardWindows);
  const starts = new Set();
  if (kind === 'hard') {
    for (const [a] of hardMin) starts.add(a);
  } else {
    for (const [a] of softMin) starts.add(a);
    for (const [a] of hardMin) starts.add(a);
  }
  const sortedStarts = [...starts].sort((x, y) => x - y);
  for (let day = 0; day <= 8; day += 1) {
    for (const minute of sortedStarts) {
      if (day === 0 && minute <= nowMinutes) continue;
      const ms = candidateMs(nowMs, tz, day, minute);
      if (ms <= nowMs) continue;
      // priceAtMs returns the current price at that boundary; for a hard start
      // it must be 'hard'; for any gate start it must be non-cheap.
      const price = priceAtMs(ms, schedule, hctx);
      if (kind === 'hard') {
        if (price === 'hard') return { dayOffset: day, minute, ms };
      } else if (price === 'soft' || price === 'hard') {
        return { dayOffset: day, minute, ms };
      }
    }
  }
  return null;
}

function boundaryLabel(hit, tzNowMs, timezone, kind) {
  if (!hit) return null;
  const hm = fmtHM(hit.minute);
  if (hit.dayOffset === 0) return hm;
  if (hit.dayOffset === 1) return kind === 'cheap' ? `次日 ${hm}` : (fnDow(tzNowMs + 86400000, timezone) + ' ' + hm);
  return fnDow(candidateMs(tzNowMs, timezone, hit.dayOffset, hit.minute), timezone) + ' ' + hm;
}

function fnDow(ms, timezone) {
  return zonedParts(ms, timezone).dowName;
}

// ---------------------------------------------------------------------------
// gateDecision
// ---------------------------------------------------------------------------

/**
 * Evaluate the cost gate for one session/model/time.
 * @param {{identity?:object, provider?:string, model?:string, now?:any, at?:string, dow?:number, env?:object}} input
 * @param {object} [policy] policy object (defaults fill missing fields)
 * @param {object} [holidayData] optional explicit holidays {announced, pluginHoliday, disable}
 */
export function gateDecision(input = {}, policy, holidayData) {
  const pol = normalizePolicy(policy || defaultPolicy());
  const env = (input && input.env) || process.env;
  const nowMs = normalizeNow(input || {});
  const identity = input && input.identity && typeof input.identity === 'object' ? input.identity : {};
  const role = typeof identity.role === 'string' ? identity.role.toLowerCase() : 'unknown';
  const level = typeof identity.level === 'string' ? identity.level.toLowerCase() : 'unknown';
  const provider = typeof input.provider === 'string' ? input.provider.trim() : '';
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  const gate = pol.gate;
  const gateEnabled = gate.enabled !== false;
  const local = isLocalProvider(provider);

  const scheduleInfo = resolveSchedule(pol, provider, model);
  const schedule = scheduleInfo.schedule || null;
  const hasSchedule = Boolean(schedule);

  const knownRole = role === 'main' || role === 'sub';
  const knownLevel = level === 'project' || level === 'task';
  // Creation origin: dsh-bridge-created sessions are "bridge", everything else
  // (including unknown / user-created) is "user".
  const createdBy = (identity.createdBy === 'dsh-bridge' || identity.createdBy === 'bridge'
    || identity.source === 'bridge' || identity.bridge === true) ? 'bridge' : 'user';
  const modelGateRule = resolveModelGateRule(pol, provider, model);
  const matrixKey = knownRole && knownLevel
    ? `${role}.${level}.${createdBy}.${hasSchedule ? 'scheduled' : 'unscheduled'}`
    : null;
  const matrixMap = gate.identityMatrix && typeof gate.identityMatrix === 'object' ? gate.identityMatrix : {};
  const matrixGated = matrixKey !== null && matrixMap[matrixKey] === true;

  // Legacy bypass fields are retained for output compatibility only; they never
  // decide gated anymore.
  const bypassKeyByRoleLevel = {
    main: { project: 'mainProject', task: 'mainTask' },
    sub: { project: 'subProject', task: 'subTask' },
  };
  const bypassKey = knownRole && knownLevel ? bypassKeyByRoleLevel[role][level] : null;
  const legacyBypass = bypassKey !== null && (gate.bypass || {})[bypassKey] === true;
  const bypassed = knownRole && knownLevel ? !matrixGated : false;

  let gated = false;
  let reason;
  let gateSource = 'none';
  if (!gateEnabled) {
    reason = 'gate disabled (gate.enabled=false)';
  } else if (local) {
    reason = `local provider "${provider}" (free, never gated)`;
  } else if (!knownRole || !knownLevel) {
    reason = `identity unknown (role=${role}, level=${level}); fail-open`;
  } else if (modelGateRule) {
    gateSource = 'model-rule';
    gated = modelGateRule.gated === true;
    const label = `${modelGateRule.provider}/${modelGateRule.model}`;
    reason = gated
      ? `custom model rule ${label}: gated`
      : `custom model rule ${label}: not gated (skipped)`;
  } else {
    gateSource = 'identityMatrix';
    gated = matrixGated;
    reason = gated
      ? `identityMatrix ${matrixKey}: gated`
      : `identityMatrix ${matrixKey}: not gated (legacy bypass ignored)`;
  }

  // Effective schedule for price display: resolved schedule, else default.
  const defaultSchedule = cloneSchedule((gate.schedules && gate.schedules.default) || {
    softWindows: DEFAULT_SOFT_WINDOWS,
    hardWindows: DEFAULT_HARD_WINDOWS,
    peakDows: DEFAULT_PEAK_DOWS,
    timezone: DEFAULT_TIMEZONE,
  });
  const syntheticSchedule = !hasSchedule && gated;
  const priceSchedule = schedule || defaultSchedule;
  const tz = priceSchedule.timezone || DEFAULT_TIMEZONE;
  const parts = zonedParts(nowMs, tz);
  const hardMin = windowsToMinutes(priceSchedule.hardWindows);
  const softMin = windowsToMinutes(priceSchedule.softWindows);
  const hctx = buildHolidayContext({ policy: pol, env, nowMs, explicit: holidayData });

  let price;
  let nextCheap = null;
  let nextCheapLabel = null;
  let nextCheapDayOffset = null;
  let waitSeconds = 0;
  let nextHard = null;
  let nextHardLabel = null;
  let nextGate = null;
  let nextGateLabel = null;

  if (!hasSchedule && !gated) {
    // Flat / unlisted model that is not gated: no peak pricing at all.
    price = 'cheap';
  } else {
    price = priceAtMs(nowMs, priceSchedule, hctx);
    if (price !== 'cheap') {
      const hit = nextCheapLookahead({
        nowMs, schedule: priceSchedule, hctx, softMin, hardMin, nowMinutes: parts.minutes,
      });
      if (hit) {
        nextCheap = fmtHM(hit.minute);
        nextCheapLabel = boundaryLabel(hit, nowMs, tz, 'cheap');
        nextCheapDayOffset = hit.dayOffset;
        waitSeconds = Math.max(1, Math.round((hit.ms - nowMs) / 1000));
        // Keep minute parity with the legacy shell scripts: boundary - now minute.
        const byMinutes = (hit.dayOffset * 1440 + hit.minute - parts.minutes) * 60;
        if (byMinutes > 0) waitSeconds = byMinutes;
      }
    }
    if (price === 'hard') {
      nextHard = null;
      nextHardLabel = '现在';
    } else {
      const hitHard = nextStartLookahead({
        nowMs, schedule: priceSchedule, hctx, kind: 'hard', nowMinutes: parts.minutes,
      });
      if (hitHard) {
        nextHard = fmtHM(hitHard.minute);
        nextHardLabel = boundaryLabel(hitHard, nowMs, tz, 'hard');
      }
    }
    const hitGate = nextStartLookahead({
      nowMs, schedule: priceSchedule, hctx, kind: 'any', nowMinutes: parts.minutes,
    });
    if (hitGate) {
      nextGate = fmtHM(hitGate.minute);
      nextGateLabel = boundaryLabel(hitGate, nowMs, tz, 'gate');
    }
  }

  const announced = hctx.announcedAt(nowMs);
  const pluginHoliday = hctx.pluginAt(nowMs);
  const announcedWindow = announced ? (hctx.detailAt(nowMs) || null) : null;

  const result = {
    gated,
    reason,
    schedule: hasSchedule ? scheduleInfo.name : null,
    price,
    windows: {
      softWindows: cloneJson(priceSchedule.softWindows),
      hardWindows: cloneJson(priceSchedule.hardWindows),
    },
    nextCheap: gated || hasSchedule ? nextCheap : null,
    nextHard: hasSchedule || gated ? nextHard : null,
    holidays: { announced, pluginHoliday },
    // ---- supplementary fields (not part of the minimal contract) ----
    announcedWindow,
    nextCheapLabel,
    nextCheapDayOffset,
    nextHardLabel,
    nextGate,
    nextGateLabel,
    waitSeconds,
    identity: {
      role,
      level,
      ...(identity.source !== undefined ? { source: identity.source } : {}),
      ...(identity.identity !== undefined ? { identity: identity.identity } : {}),
      ...(identity.name !== undefined ? { name: identity.name } : {}),
    },
    createdBy,
    scheduled: hasSchedule,
    matrixKey,
    matrixGated,
    modelGateRule,
    gateSource,
    bypassKey,
    bypassed,
    legacyBypass,
    hasSchedule,
    local,
    scheduleInfo: {
      name: hasSchedule ? scheduleInfo.name : null,
      overrideKey: scheduleInfo.overrideKey || null,
      inheritedFrom: scheduleInfo.inheritedFrom || null,
      fallback: Boolean(scheduleInfo.fallback),
      synthetic: syntheticSchedule,
      reason: scheduleInfo.reason || null,
    },
    peakDows: cloneJson(priceSchedule.peakDows || []),
    windowsMinutes: { soft: softMin, hard: hardMin },
    linePrefix: (gate.prompt && gate.prompt.linePrefix) || '[cost-gate] ',
    now: {
      ms: nowMs,
      iso: new Date(nowMs).toISOString(),
      date: parts.ymd,
      hm: parts.hm,
      minutes: parts.minutes,
      dow: parts.dow,
      dowName: parts.dowName,
      label: `${parts.dowName} ${parts.hm}`,
      timezone: tz,
    },
  };
  return result;
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

/**
 * Resolved identity label (Lead|Member|Unknown) for shell status output.
 * Uses decision.identity.identity when present; otherwise derives the default
 * label from the resolved role so explicit --role/--level calls still report it.
 */
export function identityLabelOf(identity) {
  if (!identity || typeof identity !== 'object') return 'Unknown';
  if (typeof identity.identity === 'string' && identity.identity !== '') return identity.identity;
  const role = typeof identity.role === 'string' ? identity.role.toLowerCase() : '';
  if (role === 'main') return 'Lead';
  if (role === 'sub') return 'Member';
  return 'Unknown';
}

function identitySuffix(identity) {
  if (!identity || typeof identity !== 'object') return '';
  const role = typeof identity.role === 'string' ? identity.role : '';
  const level = typeof identity.level === 'string' ? identity.level : '';
  if (!role || !level) return '';
  const roleLabel = role === 'main' ? 'Main' : role === 'sub' ? 'Sub' : role;
  const levelLabel = level === 'project' ? '项目级' : level === 'task' ? '任务级' : level;
  return `（身份 ${roleLabel}/${levelLabel}`;
}

/**
 * True when the long-turn argument/decision describes a resident main-agent
 * long turn (turn-resident). Accepts boolean/string/status object.
 */
function longTurnResidentOf(value) {
  if (value === true || value === 'resident' || value === 'auto') return true;
  if (!value || typeof value !== 'object') return false;
  if (value.resident === true || value.label === 'resident' || value.label === 'auto') return true;
  if (value.turnResident === true || value.turnForced === true || value.turnAuto === true) return true;
  const phase = typeof value.phase === 'string' ? value.phase : '';
  // Enabled main session in standby: use conditional long-turn-safe wording so
  // a forced/long turn is safe even if the context snapshot precedes promotion.
  if (value.effectiveEnabled === true && value.mainSession !== false && phase === 'standby') return true;
  return phase === 'active' || phase === 'parked' || phase === 'finalizing' || phase === 'draining';
}

/**
 * Render the dynamic prompt line with the policy linePrefix ("[cost-gate] ").
 * `identity` is optional (defaults to decision.identity).
 * `options.longTurn` (boolean or longTurnStatus object) switches hard-window
 * guidance to long-turn-safe wording: never end the resident long turn / never
 * call turn_resident_finish for a cost-gate wait; let the cost-gate hold park it.
 */
export function renderGateLine(decision, identity, options = {}) {
  if (!decision || typeof decision !== 'object') return '';
  const prefix = decision.linePrefix || '[cost-gate] ';
  const id = identity || decision.identity;
  const longTurnResident = longTurnResidentOf(options && options.longTurn) || longTurnResidentOf(decision.longTurn);
  const suffix = decision.gated ? identitySuffix(id) + ' · 过闸）' : '';
  const label = decision.now && decision.now.label ? decision.now.label : '';
  const nextTail = decision.nextGateLabel ? `；下一派工闸门 ${decision.nextGateLabel}` : '';
  if (decision.price === 'cheap') {
    const why = decision.holidays && decision.holidays.announced
      ? `（官方公告低价窗口${decision.announcedWindow ? ' ' + decision.announcedWindow.start + ' → ' + decision.announcedWindow.end : ''}，覆盖峰谷规则）`
      : (decision.holidays && decision.holidays.pluginHoliday ? '（dsh-cost-meter 节假日 · 全天谷价）' : '');
    if (!decision.gated) {
      return `${prefix}现在 ${label} 北京 = 梁文谷时间（低价）${why}，可以正常干活${nextTail}；本会话不过闸（${decision.reason}）。`;
    }
    return `${prefix}现在 ${label} 北京 = 梁文谷时间（低价）${why}，可以正常干活${nextTail}${suffix}。`;
  }
  if (decision.price === 'soft') {
    const hard = decision.nextHardLabel || decision.nextHard || '09:00/14:00';
    const resume = decision.nextCheapLabel || decision.nextCheap || '12:00/18:00';
    return `${prefix}现在 ${label} 北京 = 派工闸门预警（${hard} 前为冗余时段）。停止派新任务；在跑任务可继续到 ${hard} 硬闸门，${resume} 恢复低价；仅当估算能在 ${hard} 前完成时，才可用 enter_cheap.sh --force 例外放行${suffix}。`;
  }
  const resume = decision.nextCheapLabel || decision.nextCheap || '下一个低价窗口';
  if (longTurnResident) {
    const waitMs = Math.max(1, Number(decision.waitSeconds) || 0) * 1000;
    return `${prefix}现在 ${label} 北京 = 梁文峰时间（真实高价）。本轮默认**不要执行任务**。当前会话启用了长轮次（turn-resident）：若本回合已进入常驻长轮次（/long-turn、有后台 job/子代理/watcher/sentinel 持有源或已被唤醒），**不要结束长轮次、不要调用 turn_resident_finish**；停止工具调用并简短说明等待即可（cost-gate hold 会让宿主 park 本长轮次，等待期零模型请求；到 ${resume} 低价后在同一长轮次内唤醒继续），也可显式调用 turn_resident_wait({timeoutMs: ${waitMs}, reason:"cost-gate wait until ${resume}"}) 或绑定 sources:["probe:cost-gate"]；若只是普通 standby 短回合，正常简短回复结束本回合即可（不要调用 turn_resident_finish）。（见 $DSH_HOME/AGENTS.md 成本闸门规则；仅在用户明确要求立即执行 / 安全紧急 / 外部截止时才例外）${suffix}。`;
  }
  return `${prefix}现在 ${label} 北京 = 梁文峰时间（真实高价）。本轮默认**不要执行任务**：把工作挂起到 ${resume} 之后再继续（见 $DSH_HOME/AGENTS.md 的成本闸门规则；仅在用户明确要求立即执行 / 安全紧急 / 外部截止时才例外）${suffix}。`;
}

/**
 * Convenience for the host plugin: returns { decision, line } where line is
 * null when the session is exempt (must not be injected).
 */
export function evaluateGateTurn({ identity, provider, model, now, at, dow, env, policy, holidayData, longTurn } = {}) {
  const decision = gateDecision({ identity, provider, model, now, at, dow, env }, policy, holidayData);
  if (longTurnResidentOf(longTurn)) decision.longTurn = { resident: true };
  const line = decision.gated ? renderGateLine(decision, identity, { longTurn }) : null;
  return { decision, line };
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** Shell assignments for enter_cheap.sh / cost_gate.sh / gated_run.sh. */
export function renderShellEnv(decision, options = {}) {
  const d = decision || {};
  const windowsSpec = (list) => {
    const nums = windowsToMinutes(list);
    return nums.map(([a, b]) => `${a}-${b}`).join(' ');
  };
  const vars = {
    CG_GATED: d.gated === true ? 'true' : 'false',
    CG_REASON: d.reason || '',
    CG_PRICE: d.price || 'cheap',
    CG_SCHEDULE: d.schedule || '',
    CG_ROLE: (d.identity && d.identity.role) || 'unknown',
    CG_LEVEL: (d.identity && d.identity.level) || 'unknown',
    CG_IDENTITY: identityLabelOf(d.identity),
    CG_WAIT_SECONDS: String(Number.isFinite(d.waitSeconds) ? d.waitSeconds : 0),
    CG_NEXT_CHEAP: d.nextCheap || '',
    CG_NEXT_CHEAP_LABEL: d.nextCheapLabel || '',
    CG_NEXT_HARD: d.nextHard || '',
    CG_NEXT_HARD_LABEL: d.nextHardLabel || '',
    CG_NEXT_GATE: d.nextGate || '',
    CG_NEXT_GATE_LABEL: d.nextGateLabel || '',
    CG_ANNOUNCED: d.holidays && d.holidays.announced ? '1' : '0',
    CG_PLUGIN_HOLIDAY: d.holidays && d.holidays.pluginHoliday ? '1' : '0',
    CG_SOFT_WINDOWS: windowsSpec(d.windows && d.windows.softWindows),
    CG_HARD_WINDOWS: windowsSpec(d.windows && d.windows.hardWindows),
    CG_PEAK_DOWS: (d.peakDows || []).join(','),
    CG_NOW_LABEL: (d.now && d.now.label) || '',
    CG_NOW_HM: (d.now && d.now.hm) || '',
    CG_NOW_DATE: (d.now && d.now.date) || '',
    CG_LINE: renderGateLine(d, undefined, options),
  };
  return Object.entries(vars).map(([k, v]) => `${k}=${shQuote(v)}`).join('\n') + '\n';
}

/**
 * Schedule window summary for lib/window.sh (derived from policy schedules.default).
 * Returns the union of soft+hard windows as legacy "peak" windows so the
 * existing bash helpers (cg_in_peak/cg_next_cheap) stay consistent with policy.
 */
export function scheduleShellSnapshot(policy, env = process.env) {
  const pol = normalizePolicy(policy || {});
  const def = (pol.gate.schedules && pol.gate.schedules.default) || {
    softWindows: DEFAULT_SOFT_WINDOWS,
    hardWindows: DEFAULT_HARD_WINDOWS,
    peakDows: DEFAULT_PEAK_DOWS,
    timezone: DEFAULT_TIMEZONE,
  };
  const merged = mergeIntervals([...windowsToMinutes(def.softWindows), ...windowsToMinutes(def.hardWindows)]);
  const fmt = (list) => list.map(([a, b]) => `${a}-${b}`).join(' ');
  const holidays = pol.gate.holidays || {};
  const dshHome = resolveDshHome(env);
  const resolve = (t, tail) => (typeof t === 'string' && t ? resolveDataPath(t, env) : join(dshHome, tail));
  return {
    peakWindows: fmt(merged),
    hardWindows: fmt(windowsToMinutes(def.hardWindows)),
    peakDows: dowsToRangeSpec(def.peakDows || DEFAULT_PEAK_DOWS),
    timezone: def.timezone || DEFAULT_TIMEZONE,
    lowPriceFile: resolve(holidays.lowPriceWindowsFile, 'cost-gate/low-price-windows.txt'),
    cmLedger: resolve(holidays.costMeterLedger, 'storages/cost-meter/ledger.json'),
    autoPauseEnabled: pol.gate.autoPause && pol.gate.autoPause.enabled === true,
  };
}

function mergeIntervals(list) {
  const sorted = list.slice().sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function dowsToRangeSpec(dows) {
  // "1,2,3,4,5" -> "1-5" style spec consumed by window.sh's cg_dow_is_peak.
  const sorted = [...new Set(dows)].sort((a, b) => a - b);
  const ranges = [];
  let start = null;
  let prev = null;
  for (const d of sorted) {
    if (start === null) {
      start = d;
      prev = d;
      continue;
    }
    if (d === prev + 1) {
      prev = d;
      continue;
    }
    ranges.push(start === prev ? String(start) : `${start}-${prev}`);
    start = d;
    prev = d;
  }
  if (start !== null) ranges.push(start === prev ? String(start) : `${start}-${prev}`);
  return ranges.join(' ');
}

export default {
  gateDecision,
  renderGateLine,
  evaluateGateTurn,
  renderShellEnv,
  resolveSchedule,
  holidaySnapshot,
  scheduleShellSnapshot,
};
