// lib/skill-install.js — install / upgrade / uninstall the bundled cost-gate
// skill under $DSH_HOME/skills/cost-gate/SKILL.md with user-edit protection.
//
// Record: $DSH_HOME/agent-identity/skills.installed.json
//   { "version": "0.0.6", "installedAt": "...", "cost-gate": "<sha256 of written bytes>" }
//
// Rules:
//   - missing target                       -> install, record sha
//   - target matches recorded sha          -> upgrade-sync to bundled bytes
//   - target differs from recorded sha     -> user-edited: preserve, warn, no write
//   - target exists with no usable record  -> legacy/unmanaged: back up, replace, record
//   - uninstall: delete only when target matches recorded sha or bundled bytes;
//     an edited file is preserved with a warning.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, rmdirSync, copyFileSync, renameSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDshHome, resolveHome } from './policy.js';

export const SKILL_NAME = 'cost-gate';
const RECORD_FILE = 'skills.installed.json';

export function bundledSkillPath() {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', SKILL_NAME, 'SKILL.md');
}

export function bundledSkillBytes() {
  return readFileSync(bundledSkillPath());
}

function bundledVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function skillPaths({ env = process.env } = {}) {
  const dshHome = resolveDshHome(env);
  return {
    skillPath: join(dshHome, 'skills', SKILL_NAME, 'SKILL.md'),
    skillDir: join(dshHome, 'skills', SKILL_NAME),
    recordPath: join(dshHome, 'agent-identity', RECORD_FILE),
  };
}

function readRecord(path) {
  try {
    if (!existsSync(path)) return { record: {}, valid: true, exists: false };
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { record: {}, valid: false, exists: true };
    return { record: raw, valid: true, exists: true };
  } catch {
    return { record: {}, valid: false, exists: true };
  }
}

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
}

export function skillStatus({ env = process.env } = {}) {
  const paths = skillPaths({ env });
  const bundled = bundledSkillBytes();
  const bundledSha = sha256(bundled);
  const rec = readRecord(paths.recordPath);
  const recordedSha = typeof rec.record[SKILL_NAME] === 'string' && /^[0-9a-f]{64}$/i.test(rec.record[SKILL_NAME])
    ? rec.record[SKILL_NAME].toLowerCase()
    : null;
  let exists = false;
  let currentSha = null;
  try {
    exists = existsSync(paths.skillPath);
    if (exists) currentSha = sha256(readFileSync(paths.skillPath));
  } catch {
    exists = false;
  }
  const matchesBundled = currentSha !== null && currentSha === bundledSha;
  const matchesRecorded = currentSha !== null && recordedSha !== null && currentSha === recordedSha;
  const userEdited = exists && recordedSha !== null && !matchesRecorded;
  return {
    ...paths,
    exists,
    bundledSha,
    recordedSha,
    currentSha,
    matchesBundled,
    matchesRecorded,
    userEdited,
    recordExists: rec.exists,
    recordValid: rec.valid,
    installed: exists,
    version: rec.record.version || null,
  };
}

function backupTarget(target, backupDir, env) {
  const dir = backupDir ? join(backupDir, 'skills', SKILL_NAME) : join(resolveHome(env), 'backup', `skill-${stamp()}`);
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, 'SKILL.md');
  copyFileSync(target, dest);
  return dest;
}

function writeSkillFile(path, bytes) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, bytes);
  // Rename over the target (atomic on the same filesystem).
  renameSync(tmp, path);
}

function saveRecord(path, record) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', 'utf8');
  renameSync(tmp, path);
}

export function installSkill({ env = process.env, dryRun = false, backupDir = null } = {}) {
  const paths = skillPaths({ env });
  const bundled = bundledSkillBytes();
  const bundledSha = sha256(bundled);
  const status = skillStatus({ env });
  const rec = readRecord(paths.recordPath);
  const actions = [];
  const warnings = [];
  const backupPaths = [];

  if (!status.exists) {
    actions.push({ action: 'install', path: paths.skillPath, message: `[install] ${paths.skillPath}` });
    if (!dryRun) {
      writeSkillFile(paths.skillPath, bundled);
      const next = { ...rec.record, [SKILL_NAME]: bundledSha, version: bundledVersion(), installedAt: new Date().toISOString() };
      saveRecord(paths.recordPath, next);
    }
    return { ok: true, changed: true, applied: !dryRun, dryRun, actions, warnings, backupPaths, ...skillStatus({ env }) };
  }

  if (status.userEdited) {
    warnings.push(`skill ${SKILL_NAME} was edited by the user since install; preserving ${paths.skillPath} (not upgraded)`);
    actions.push({ action: 'skip-user-edited', path: paths.skillPath, message: `[skip] user-edited ${paths.skillPath}` });
    return { ok: true, changed: false, dryRun, actions, warnings, backupPaths, ...status };
  }

  if (status.matchesBundled) {
    // Content already current; make sure the record is coherent (e.g. legacy adopt).
    if (!rec.exists || status.recordedSha !== bundledSha || rec.record.version !== bundledVersion()) {
      actions.push({ action: 'record', path: paths.recordPath, message: `[record] ${paths.recordPath}` });
      if (!dryRun) {
        const next = { ...rec.record, [SKILL_NAME]: bundledSha, version: bundledVersion(), installedAt: rec.record.installedAt || new Date().toISOString() };
        saveRecord(paths.recordPath, next);
      }
      return { ok: true, changed: true, applied: !dryRun, dryRun, actions, warnings, backupPaths, ...skillStatus({ env }) };
    }
    return { ok: true, changed: false, dryRun, actions, warnings, backupPaths, ...status };
  }

  // Either upgrade of an unmodified install, or a legacy/unrecorded file.
  if (status.recordedSha === null) {
    const backupPath = dryRun ? null : backupTarget(paths.skillPath, backupDir, env);
    if (backupPath) backupPaths.push(backupPath);
    actions.push({ action: 'replace-unrecorded', path: paths.skillPath, message: `[replace] unrecorded legacy ${paths.skillPath}` });
    warnings.push(`replaced unrecorded legacy skill ${paths.skillPath}${backupPath ? ' (backup: ' + backupPath + ')' : ''}`);
  } else {
    actions.push({ action: 'upgrade', path: paths.skillPath, message: `[upgrade] ${paths.skillPath}` });
  }
  if (!dryRun) {
    writeSkillFile(paths.skillPath, bundled);
    const next = { ...rec.record, [SKILL_NAME]: bundledSha, version: bundledVersion(), installedAt: rec.record.installedAt || new Date().toISOString(), upgradedAt: new Date().toISOString() };
    saveRecord(paths.recordPath, next);
  }
  return { ok: true, changed: true, applied: !dryRun, dryRun, actions, warnings, backupPaths, ...skillStatus({ env }) };
}

export function uninstallSkill({ env = process.env, dryRun = false } = {}) {
  const paths = skillPaths({ env });
  const status = skillStatus({ env });
  const bundledSha = status.bundledSha;
  const actions = [];
  const warnings = [];
  if (!status.exists) {
    return { ok: true, changed: false, dryRun, actions, warnings, ...status };
  }
  const deletable = status.matchesBundled || status.matchesRecorded;
  if (!deletable) {
    warnings.push(`skill ${SKILL_NAME} was edited by the user; preserving ${paths.skillPath}`);
    actions.push({ action: 'skip-user-edited', path: paths.skillPath, message: `[skip] user-edited ${paths.skillPath}` });
    return { ok: true, changed: false, dryRun, actions, warnings, ...status };
  }
  actions.push({ action: 'remove', path: paths.skillPath, message: `[remove] ${paths.skillPath}` });
  if (!dryRun) {
    unlinkSync(paths.skillPath);
    try {
      if (existsSync(paths.skillDir) && readdirSafe(paths.skillDir).length === 0) rmdirSync(paths.skillDir);
    } catch {
      // best effort
    }
    const rec = readRecord(paths.recordPath);
    if (rec.exists && rec.valid) {
      const next = { ...rec.record };
      delete next[SKILL_NAME];
      if (Object.keys(next).filter((k) => !['version', 'installedAt', 'upgradedAt'].includes(k)).length === 0) {
        try { unlinkSync(paths.recordPath); } catch { /* best effort */ }
      } else {
        saveRecord(paths.recordPath, next);
      }
    }
  }
  return { ok: true, changed: true, applied: !dryRun, dryRun, actions, warnings, ...skillStatus({ env }) };
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export default {
  SKILL_NAME,
  bundledSkillPath,
  bundledSkillBytes,
  skillPaths,
  skillStatus,
  installSkill,
  uninstallSkill,
};
