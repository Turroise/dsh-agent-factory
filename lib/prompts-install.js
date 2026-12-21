// lib/prompts-install.js — install/upgrade protection for the user-editable
// Lead/Sub prompt files (<home>/prompts/lead.md, <home>/prompts/sub.md).
//
// Rules (t13):
//   - Default install writes the official package templates into
//     $DSH_HOME/agent-identity/prompts/{lead.md,sub.md} and records the
//     installed official sha256 in prompts/.installed.json
//     ({version, installedAt, lead, sub}; sub.md may be an empty file).
//   - Upgrade:
//       * missing file                        -> (re)create official
//       * current sha == recorded official sha -> unedited: sync to new official
//       * current sha != recorded sha          -> user edited: NEVER overwrite
//       * no record: never overwrite; only when current bytes exactly equal the
//         new official template is a baseline record written.
//   - policy.prompts.lead/sub explicit external paths are NEVER touched by
//     install/upgrade/uninstall (if an explicit path equals the managed default
//     file, that kind is left completely untouched as well).
//   - Runtime priority stays policy.prompts.* > <home>/prompts/<kind>.md >
//     built-in default (see lib/lead.js).
//
// All operations are fail-soft around unreadable files (never overwrite a file
// we could not read) and atomic for writes (tmp + rename).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LEAD_CHARTER, DEFAULT_SUB_CHARTER, resolvePromptFile } from './lead.js';
import { loadPolicyDetailed, resolveDshHome, resolveHome } from './policy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, '..');
export const OFFICIAL_DIR = path.join(PLUGIN_ROOT, 'prompts', 'official');
export const PROMPT_KINDS = ['lead', 'sub'];
export const PROMPT_FILE_NAMES = { lead: 'lead.md', sub: 'sub.md' };
export const RECORD_FILE_NAME = '.installed.json';

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

let cachedVersion = null;
export function pluginVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
    cachedVersion = typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
  } catch {
    cachedVersion = '0.0.0';
  }
  return cachedVersion;
}

export function promptPaths(home) {
  const dir = path.join(home, 'prompts');
  return {
    dir,
    lead: path.join(dir, 'lead.md'),
    sub: path.join(dir, 'sub.md'),
    record: path.join(dir, RECORD_FILE_NAME),
  };
}

/** Official template bytes (package files, with built-in default fallback). */
export function officialPromptBytes(kind, officialOverride) {
  if (officialOverride && officialOverride[kind] !== undefined) {
    const value = officialOverride[kind];
    return Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  }
  const file = path.join(OFFICIAL_DIR, PROMPT_FILE_NAMES[kind]);
  try {
    return fs.readFileSync(file);
  } catch {
    // Fallback: keep content consistent with the built-in default charters.
    return Buffer.from(kind === 'lead' ? `${DEFAULT_LEAD_CHARTER}\n` : DEFAULT_SUB_CHARTER, 'utf8');
  }
}

/** Normalize a parsed .installed.json record; null when shape is unusable. */
export function normalizeInstalledRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {
    version: typeof raw.version === 'string' && raw.version.length > 0 ? raw.version : null,
    installedAt: typeof raw.installedAt === 'string' && raw.installedAt.length > 0 ? raw.installedAt : null,
  };
  for (const kind of PROMPT_KINDS) {
    if (typeof raw[kind] === 'string' && /^[0-9a-f]{64}$/i.test(raw[kind])) out[kind] = raw[kind].toLowerCase();
  }
  return out;
}

export function readInstalledRecord(home) {
  const { record: recordPath } = promptPaths(home);
  if (!fs.existsSync(recordPath)) return { exists: false, record: null, error: null, path: recordPath };
  try {
    const raw = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    const record = normalizeInstalledRecord(raw);
    if (!record) return { exists: true, record: null, error: 'invalid record shape', path: recordPath };
    return { exists: true, record, error: null, path: recordPath };
  } catch (error) {
    return { exists: true, record: null, error: `unreadable/invalid JSON: ${error && error.message ? error.message : String(error)}`, path: recordPath };
  }
}

function atomicWriteFile(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  let mode = 0o644;
  try {
    const st = fs.statSync(file);
    mode = st.mode & 0o777;
  } catch {
    /* new file */
  }
  fs.writeFileSync(tmp, bytes, { mode });
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

function backupPathFor(backupDir, targetPath, env, home) {
  if (!backupDir) return null;
  const dshHome = resolveDshHome(env);
  let rel = path.relative(dshHome, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) rel = path.join('agent-identity', 'prompts', path.basename(targetPath));
  return path.join(backupDir, rel);
}

function backupExistingFile(targetPath, backupDir, env, home) {
  if (!backupDir || !fs.existsSync(targetPath)) return null;
  const dest = backupPathFor(backupDir, targetPath, env, home);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(targetPath, dest);
  return dest;
}

/** Explicit policy.prompts.* paths (external, user managed; never touched). */
export function explicitPromptPaths({ home, env = process.env, policy } = {}) {
  const resolvedHome = home || resolveHome(env);
  const pol = policy || loadPolicyDetailed({ env }).policy;
  const managed = promptPaths(resolvedHome);
  const list = [];
  for (const kind of PROMPT_KINDS) {
    const configured = pol && pol.prompts ? pol.prompts[kind] : undefined;
    if (typeof configured !== 'string' || configured.trim() === '') continue;
    const target = resolvePromptFile(kind, { home: resolvedHome, policy: pol, env });
    if (!target || !target.explicit) continue;
    const managedPath = managed[kind];
    const sameAsManaged = path.resolve(target.path) === path.resolve(managedPath);
    list.push({
      kind,
      configured,
      path: target.path,
      managedPath,
      sameAsManaged,
      insideHome: (() => {
        const rel = path.relative(resolvedHome, target.path);
        return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
      })(),
    });
  }
  return list;
}

/**
 * Install/upgrade the managed official prompt files with edit protection.
 *
 * options: { env, home, policy, version, official: {lead,sub}, dryRun,
 *            backupDir, now }
 * Returns a report; never throws for expected file states.
 */
export function applyPrompts(options = {}) {
  const env = options.env || process.env;
  const home = options.home || resolveHome(env);
  const prompts = promptPaths(home);
  const version = options.version || pluginVersion();
  const dryRun = Boolean(options.dryRun);
  const backupDir = options.backupDir || null;
  const now = options.now !== undefined ? options.now : Date.now();
  const nowIso = typeof now === 'string' ? now : new Date(now).toISOString();
  const policyInfo = options.policy
    ? { policy: options.policy, warnings: [] }
    : loadPolicyDetailed({ env });
  const policy = policyInfo.policy || {};
  const warnings = [...(policyInfo.warnings || [])];
  const actions = [];
  const externals = explicitPromptPaths({ home, env, policy, resolvedHome: home });

  const recordInfo = readInstalledRecord(home);
  if (recordInfo.error) warnings.push(`[warn] ${prompts.record}: ${recordInfo.error}; treating as no install record (conservative: no overwrite)`);
  const record = recordInfo.record ? { ...recordInfo.record } : {};
  const next = {
    version: record.version || null,
    installedAt: record.installedAt || null,
  };
  let fileWrites = 0;
  let recordDirty = false;
  let fileTouched = false;

  for (const kind of PROMPT_KINDS) {
    const name = PROMPT_FILE_NAMES[kind];
    const targetPath = prompts[kind];
    const external = externals.find((entry) => entry.kind === kind);
    const officialBytes = officialPromptBytes(kind, options.official);
    const officialSha = sha256(officialBytes);
    const base = { kind, name, path: targetPath, officialSha, external: external || null };

    if (external && external.sameAsManaged) {
      // Explicit policy path points at the managed default file: treat as an
      // external user-managed file and do not touch it for install/upgrade.
      if (record[kind]) next[kind] = record[kind];
      actions.push({
        ...base,
        action: 'external-protected',
        wrote: false,
        wouldWrite: false,
        backupPath: null,
        currentSha: safeFileSha(targetPath),
        recordedSha: record[kind] || null,
        message: `[keep] policy.prompts.${kind} explicitly points to ${targetPath}; left untouched`,
      });
      continue;
    }

    let exists = false;
    let currentBytes = null;
    let readError = null;
    try {
      exists = fs.existsSync(targetPath);
      if (exists) currentBytes = fs.readFileSync(targetPath);
    } catch (error) {
      readError = error && error.message ? error.message : String(error);
    }
    const currentSha = currentBytes ? sha256(currentBytes) : null;
    const recordedSha = record[kind] || null;

    if (readError) {
      const message = `[keep] ${name} could not be read (${readError}); preserved, not overwritten`;
      warnings.push(message);
      if (recordedSha) next[kind] = recordedSha;
      actions.push({ ...base, action: 'preserve-unreadable', wrote: false, wouldWrite: false, backupPath: null, currentSha, recordedSha, message });
      continue;
    }

    if (!exists) {
      const recreated = Boolean(recordedSha);
      let backupPath = null;
      if (!dryRun) {
        atomicWriteFile(targetPath, officialBytes);
        fileWrites += 1;
        fileTouched = true;
      }
      next[kind] = officialSha;
      recordDirty = true;
      const message = recreated
        ? `[apply] ${name} missing; recreated from official template`
        : `[apply] ${name} installed from official template`;
      actions.push({ ...base, action: 'create', recreated, wrote: !dryRun, wouldWrite: true, backupPath, currentSha: null, recordedSha, message });
      continue;
    }

    if (recordedSha && currentSha === recordedSha) {
      if (currentSha !== officialSha) {
        let backupPath = null;
        if (!dryRun) {
          backupPath = backupExistingFile(targetPath, backupDir, env, home);
          atomicWriteFile(targetPath, officialBytes);
          fileWrites += 1;
          fileTouched = true;
        }
        next[kind] = officialSha;
        recordDirty = true;
        actions.push({
          ...base, action: 'upgrade-sync', wrote: !dryRun, wouldWrite: true, backupPath,
          currentSha, recordedSha, message: `[apply] ${name} was unedited; synced to new official template`,
        });
      } else {
        next[kind] = officialSha;
        actions.push({
          ...base, action: 'unchanged', wrote: false, wouldWrite: false, backupPath: null,
          currentSha, recordedSha, message: `[ok] ${name} unchanged (matches installed official)`,
        });
      }
      continue;
    }

    if (!recordedSha) {
      if (currentSha === officialSha) {
        next[kind] = officialSha;
        recordDirty = true;
        actions.push({
          ...base, action: 'baseline-record', wrote: false, wouldWrite: false, backupPath: null,
          currentSha, recordedSha: null, message: `[ok] ${name} equals the new official template; baseline recorded`,
        });
      } else {
        const message = `[keep] ${name} user-edited (no install record; content differs from new official); preserved, not overwritten`;
        warnings.push(message);
        actions.push({ ...base, action: 'preserve-unrecorded', wrote: false, wouldWrite: false, backupPath: null, currentSha, recordedSha: null, message });
      }
      continue;
    }

    // Recorded sha exists but the current file differs: user edited it.
    const message = `[keep] ${name} was edited by the user (sha ${currentSha.slice(0, 12)} != recorded official ${recordedSha.slice(0, 12)}); preserved, not overwritten`;
    warnings.push(message);
    next[kind] = recordedSha;
    actions.push({ ...base, action: 'preserve-user-edit', wrote: false, wouldWrite: false, backupPath: null, currentSha, recordedSha, message });
  }

  // ---- record (.installed.json) --------------------------------------------
  const recordedFields = {};
  for (const kind of PROMPT_KINDS) if (next[kind]) recordedFields[kind] = next[kind];
  const hasAnyRecorded = Object.keys(recordedFields).length > 0;
  const candidate = hasAnyRecorded
    ? { version, installedAt: fileTouched || !record.installedAt ? nowIso : record.installedAt, ...recordedFields }
    : null;
  const existingComparable = recordInfo.record
    ? {
      version: recordInfo.record.version,
      installedAt: recordInfo.record.installedAt,
      ...Object.fromEntries(PROMPT_KINDS.filter((k) => recordInfo.record[k]).map((k) => [k, recordInfo.record[k]])),
    }
    : null;
  const recordWouldChange = candidate !== null && (
    !recordInfo.exists
    || recordInfo.error !== null
    || JSON.stringify(candidate) !== JSON.stringify(existingComparable)
    || recordDirty
  );
  let recordWrote = false;
  let recordBackupPath = null;
  if (recordWouldChange && !dryRun) {
    recordBackupPath = backupExistingFile(prompts.record, backupDir, env, home);
    atomicWriteFile(prompts.record, `${JSON.stringify(candidate, null, 2)}\n`);
    recordWrote = true;
  }

  const wouldChange = actions.some((action) => action.wouldWrite) || recordWouldChange;
  const result = {
    ok: true,
    version,
    home,
    promptsDir: prompts.dir,
    recordPath: prompts.record,
    dryRun,
    changed: wouldChange,
    applied: !dryRun && (fileWrites > 0 || recordWrote),
    actions,
    warnings,
    externals,
    record: {
      path: prompts.record,
      exists: recordInfo.exists,
      error: recordInfo.error,
      before: recordInfo.record,
      after: candidate,
      changed: recordWouldChange,
      wrote: recordWrote,
      backupPath: recordBackupPath,
    },
    backupDir,
  };
  return result;
}

function safeFileSha(file) {
  try {
    return fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null;
  } catch {
    return null;
  }
}

/** Read-only status for prompts files, record and policy overrides. */
export function promptsStatus({ home, env = process.env, policy, official } = {}) {
  const resolvedHome = home || resolveHome(env);
  const prompts = promptPaths(resolvedHome);
  const policyInfo = policy ? { policy, warnings: [] } : loadPolicyDetailed({ env });
  const pol = policyInfo.policy || {};
  const recordInfo = readInstalledRecord(resolvedHome);
  const record = recordInfo.record || {};
  const externals = explicitPromptPaths({ home: resolvedHome, env, policy: pol });
  const files = [];
  for (const kind of PROMPT_KINDS) {
    const targetPath = prompts[kind];
    const officialBytes = officialPromptBytes(kind, official);
    const officialSha = sha256(officialBytes);
    const exists = fs.existsSync(targetPath);
    const currentSha = exists ? safeFileSha(targetPath) : null;
    const recordedSha = record[kind] || null;
    const external = externals.find((entry) => entry.kind === kind) || null;
    files.push({
      kind,
      name: PROMPT_FILE_NAMES[kind],
      path: targetPath,
      exists,
      sha256: currentSha,
      recordedSha,
      officialSha,
      matchesOfficial: currentSha !== null && currentSha === officialSha,
      matchesRecorded: currentSha !== null && recordedSha !== null && currentSha === recordedSha,
      userEdited: currentSha !== null && recordedSha !== null && currentSha !== recordedSha,
      externalProtected: Boolean(external && external.sameAsManaged),
    });
  }
  return {
    ok: true,
    version: pluginVersion(),
    home: resolvedHome,
    promptsDir: prompts.dir,
    recordPath: prompts.record,
    recordExists: recordInfo.exists,
    record: recordInfo.record,
    recordError: recordInfo.error,
    policyWarnings: policyInfo.warnings || [],
    externals,
    files,
  };
}

export default {
  PLUGIN_ROOT,
  OFFICIAL_DIR,
  PROMPT_KINDS,
  PROMPT_FILE_NAMES,
  RECORD_FILE_NAME,
  promptPaths,
  officialPromptBytes,
  readInstalledRecord,
  explicitPromptPaths,
  applyPrompts,
  promptsStatus,
  pluginVersion,
  sha256,
};
