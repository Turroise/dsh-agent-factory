#!/usr/bin/env node
// bin/agent-identity.mjs — shared CLI for dsh-agent-identity (JS + BASH).
//
// Subcommands:
//   eval             evaluate the cost-gate role+model matrix for one session/time
//                    (--json | --shell | --explain; --role --level --provider --model
//                     --session --cwd --at HH:MM --dow 0..6 --no-holidays
//                     --windows "480-720 ..." --peak-dows "1-5" --policy-file PATH)
//   status           session identity + gate decision + prompt block status
//   policy           get | --init | --validate | --set JSON | --patch-file FILE
//   windows          schedule snapshot for lib/window.sh (--shell | --json)
//   clock            gate-clock read-only check (--check)
//   install-prompt   write the cost-gate managed block into $DSH_HOME/AGENTS.md
//                    (--backup-dir DIR places AGENTS.md backup in that dir)
//   uninstall-prompt remove only that managed block
//   prompt-status    report the managed block status (--json)
//   install-prompts  install/upgrade-sync official lead.md/sub.md with edit protection
//   prompts-status   report role prompt files, install record and external overrides
//   install-skill    install/upgrade-sync the bundled cost-gate skill (edit-protected)
//   uninstall-skill  remove the bundled cost-gate skill (preserves user edits)
//   skill-status     report the bundled skill install state
//
// No secrets, machine paths, usernames or session ids are ever printed except
// the caller's own session id when passed explicitly.

import process from 'node:process';
import { existsSync, readFileSync } from 'node:fs';
import {
  defaultPolicy,
  loadPolicy,
  loadPolicyDetailed,
  normalizePolicy,
  resolveHome,
  resolvePolicyPath,
  resolveDshHome,
  savePolicy,
  updatePolicy,
  validatePolicy,
  clonePolicy,
} from '../lib/policy.js';
import {
  gateDecision,
  renderGateLine,
  renderShellEnv,
  scheduleShellSnapshot,
  parseWindowSpec,
  parseDowSpec,
  fmtHM,
  windowsToMinutes,
} from '../lib/gate.js';
import {
  installPromptBlock,
  uninstallPromptBlock,
  promptBlockStatus,
} from '../lib/prompt-block.js';
import { identityForSession } from '../lib/metered-strip.js';
import { checkGateClock } from '../lib/gate-clock.js';
import { applyPrompts, promptsStatus } from '../lib/prompts-install.js';
import { installSkill, uninstallSkill, skillStatus } from '../lib/skill-install.js';

const BOOLEAN_FLAGS = new Set([
  'json', 'shell', 'explain', 'help', 'h', 'init', 'get', 'validate', 'force',
  'check', 'no-holidays', 'holidays-ignore', 'dry-run', 'quiet', 'long-turn',
]);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h') {
      out.help = true;
      continue;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      let key;
      let val;
      if (eq > 0) {
        key = a.slice(2, eq);
        val = a.slice(eq + 1);
      } else {
        key = a.slice(2);
        val = undefined;
      }
      if (val === undefined) {
        if (BOOLEAN_FLAGS.has(key)) {
          out[key] = true;
          continue;
        }
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          out[key] = next;
          i += 1;
        } else {
          out[key] = true;
        }
      } else {
        out[key] = val;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function envWithPolicyFile(args, base = process.env) {
  const env = { ...base };
  if (args['policy-file']) env.DSH_AGENT_IDENTITY_POLICY = String(args['policy-file']);
  if (args.home) env.DSH_AGENT_IDENTITY_HOME = String(args.home);
  return env;
}

function loadPolicyForArgs(args) {
  const env = envWithPolicyFile(args);
  const detailed = loadPolicyDetailed({ env });
  return { env, detailed, policy: detailed.policy };
}

function applyLegacyOverrides(policy, args) {
  const pol = clonePolicy(policy);
  if (args.windows !== undefined) {
    const parsed = parseWindowSpec(String(args.windows));
    if (!parsed) throw new UsageError(`invalid --windows: ${args.windows}`);
    const hm = parsed.map(([a, b]) => [fmtHM(a), fmtHM(b)]);
    for (const name of Object.keys(pol.gate.schedules || {})) {
      pol.gate.schedules[name].softWindows = hm.map((w) => w.slice());
      pol.gate.schedules[name].hardWindows = hm.map((w) => w.slice());
    }
  }
  if (args['peak-dows'] !== undefined) {
    const parsed = parseDowSpec(String(args['peak-dows']));
    if (!parsed) throw new UsageError(`invalid --peak-dows: ${args['peak-dows']}`);
    for (const name of Object.keys(pol.gate.schedules || {})) {
      pol.gate.schedules[name].peakDows = parsed.slice();
    }
  }
  return pol;
}

class UsageError extends Error {}

function resolveEvalContext(args, policy, env) {
  const sessionId = typeof args.session === 'string' && args.session
    ? args.session
    : (env.DSH_SESSION_ID || '');
  const reg = identityForSession(sessionId, env, policy);
  const envRole = typeof env.DSH_AGENT_ROLE === 'string' && env.DSH_AGENT_ROLE ? env.DSH_AGENT_ROLE : '';
  const envLevel = typeof env.DSH_AGENT_LEVEL === 'string' && env.DSH_AGENT_LEVEL ? env.DSH_AGENT_LEVEL : '';
  const explicitRole = typeof args.role === 'string' && args.role ? args.role : '';
  const explicitLevel = typeof args.level === 'string' && args.level ? args.level : '';
  const role = explicitRole || envRole || reg.role || 'unknown';
  const level = explicitLevel || envLevel || reg.level || 'unknown';
  const source = explicitRole || explicitLevel ? 'explicit' : ((envRole || envLevel) ? 'env' : (reg.source || 'unknown'));
  const explicitCreatedByRaw = typeof args['created-by'] === 'string' && args['created-by']
    ? args['created-by'].trim().toLowerCase()
    : '';
  if (explicitCreatedByRaw && !['user', 'bridge', 'dsh-bridge'].includes(explicitCreatedByRaw)) {
    throw new UsageError(`invalid --created-by: ${args['created-by']} (expected user|bridge)`);
  }
  const envCreatedByRaw = typeof env.DSH_AGENT_CREATED_BY === 'string'
    ? env.DSH_AGENT_CREATED_BY.trim().toLowerCase()
    : '';
  let createdBy = explicitCreatedByRaw === 'dsh-bridge' ? 'bridge' : explicitCreatedByRaw;
  if (!createdBy && (envCreatedByRaw === 'bridge' || envCreatedByRaw === 'dsh-bridge')) createdBy = 'bridge';
  if (!createdBy && envCreatedByRaw === 'user') createdBy = 'user';
  if (!createdBy) {
    createdBy = (reg.source === 'bridge' || reg.createdBy === 'dsh-bridge' || reg.createdBy === 'bridge')
      ? 'bridge'
      : 'user';
  }
  const identity = {
    role,
    level,
    source,
    createdBy,
    ...(reg.identity !== undefined ? { identity: reg.identity } : {}),
    ...(reg.name !== undefined ? { name: reg.name } : {}),
  };
  const provider = args.provider !== undefined ? String(args.provider) : (env.DSH_AGENT_PROVIDER || '');
  const model = args.model !== undefined ? String(args.model) : (env.DSH_AGENT_MODEL || '');
  return { sessionId, identity, provider, model };
}

function evaluate(args) {
  const { env: env0, policy: loadedPolicy, detailed } = loadPolicyForArgs(args);
  const policy = applyLegacyOverrides(loadedPolicy, args);
  const ctx = resolveEvalContext(args, policy, env0);
  const env = (args['no-holidays'] || args['holidays-ignore'])
    ? { ...env0, CG_LOW_PRICE_DISABLE: '1' }
    : env0;
  const decision = gateDecision({
    identity: ctx.identity,
    provider: ctx.provider,
    model: ctx.model,
    now: args.now,
    at: args.at,
    dow: args.dow,
    env,
  }, policy);
  return { decision, ctx, policy, env, detailed };
}

function routeText(provider, model) {
  if (!provider && !model) return '(none)';
  return `${provider || '(none)'}/${model || '(none)'}`;
}

function buildExplain({ decision, ctx, policy, detailed, env, longTurn }) {
  const d = decision;
  const lines = [];
  lines.push(`now            : ${d.now.label} 北京 · ${d.now.date} ${d.now.hm} · ${d.now.timezone}`);
  lines.push(`identity       : role=${ctx.identity.role} level=${ctx.identity.level} source=${ctx.identity.source || 'unknown'} createdBy=${ctx.identity.createdBy || d.createdBy || 'user'}${ctx.sessionId ? ' session=' + ctx.sessionId : ''}`);
  lines.push(`route          : ${routeText(ctx.provider, ctx.model)} · local=${d.local} · hasSchedule=${d.hasSchedule}`);
  lines.push(`schedule       : ${d.schedule || 'none'} (${d.scheduleInfo.reason || ''})`);
  lines.push(`policy         : ${detailed.path}${detailed.source === 'defaults' ? ' [defaults fallback]' : ''}`);
  for (const w of detailed.warnings || []) lines.push(`warning        : ${w}`);
  lines.push(`gate.enabled   : ${policy.gate.enabled === true}`);
  lines.push(`gateSource     : ${d.gateSource || 'none'} · scheduled=${Boolean(d.scheduled)} · createdBy=${d.createdBy || 'user'}`);
  lines.push(`matrix         : ${d.matrixKey ? `${d.matrixKey}=${d.matrixGated}` : '(identity unknown)'}`);
  lines.push(`modelRule      : ${d.modelGateRule ? `${d.modelGateRule.provider}/${d.modelGateRule.model} -> gated=${d.modelGateRule.gated}` : '(none)'}`);
  lines.push(`legacy bypass  : ${d.bypassKey ? `${d.bypassKey}=${d.legacyBypass} (ignored)` : '(identity unknown)'}`);
  lines.push(`windows        : soft=${d.windows.softWindows.map((w) => w.join('-')).join(' ') || 'none'} hard=${d.windows.hardWindows.map((w) => w.join('-')).join(' ') || 'none'} peakDows=${(d.peakDows || []).join(',')}`);
  lines.push(`result         : gated=${d.gated} · reason=${d.reason}`);
  lines.push(`price          : ${d.price} · holidays(announced=${d.holidays.announced}, pluginHoliday=${d.holidays.pluginHoliday})`);
  if (d.price !== 'cheap' || d.hasSchedule) {
    lines.push(`boundaries     : nextCheap=${d.nextCheap || '-'}${d.nextCheapLabel && d.nextCheapLabel !== d.nextCheap ? ' (' + d.nextCheapLabel + ')' : ''} waitSeconds=${d.waitSeconds} nextHard=${d.nextHardLabel || d.nextHard || '-'} nextGate=${d.nextGateLabel || d.nextGate || '-'}`);
  }
  lines.push(`line           : ${renderGateLine(d, ctx.identity, { longTurn })}`);
  return lines;
}

function cmdEval(args) {
  const { decision, ctx, policy, env, detailed } = evaluate(args);
  const longTurn = args['long-turn'] === true ? 'resident' : undefined;
  const line = renderGateLine(decision, ctx.identity, { longTurn });
  if (args.shell) {
    process.stdout.write(renderShellEnv(decision, { longTurn }));
    return 0;
  }
  if (args.json) {
    const out = { ...decision, line };
    if (longTurn) out.longTurn = { resident: true };
    if (args.explain) out.explain = buildExplain({ decision, ctx, policy, detailed, env, longTurn });
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    return 0;
  }
  if (args.explain) {
    for (const l of buildExplain({ decision, ctx, policy, detailed, env, longTurn })) process.stdout.write(l + '\n');
    return 0;
  }
  process.stdout.write(line + '\n');
  return 0;
}

function cmdStatus(args) {
  const { env, detailed, policy } = loadPolicyForArgs(args);
  const ctx = resolveEvalContext(args, policy, env);
  const decision = gateDecision({
    identity: ctx.identity,
    provider: ctx.provider,
    model: ctx.model,
    now: args.now,
    at: args.at,
    dow: args.dow,
    env,
  }, policy);
  const clock = checkGateClock({ policy, env });
  const block = promptBlockStatus({ env });
  const skill = skillStatus({ env });
  const out = {
    sessionId: ctx.sessionId || null,
    identity: ctx.identity,
    provider: ctx.provider || null,
    model: ctx.model || null,
    decision,
    line: renderGateLine(decision, ctx.identity),
    policy: { path: detailed.path, source: detailed.source, fallback: detailed.fallback, warnings: detailed.warnings },
    home: resolveHome(env),
    dshHome: resolveDshHome(env),
    promptBlock: block,
    skill: {
      path: skill.skillPath,
      exists: skill.exists,
      installed: skill.installed,
      matchesBundled: skill.matchesBundled,
      userEdited: skill.userEdited,
      recordedSha: skill.recordedSha,
      currentSha: skill.currentSha,
      bundledSha: skill.bundledSha,
    },
    clock: {
      hard: clock.hard,
      price: clock.price,
      autoPause: clock.autoPause,
    },
  };
  if (args.json) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    return 0;
  }
  process.stdout.write(`session        : ${ctx.sessionId || '(none)'}\n`);
  process.stdout.write(`identity       : role=${ctx.identity.role} level=${ctx.identity.level} source=${ctx.identity.source} identity=${ctx.identity.identity || '-'} name=${ctx.identity.name || '-'}\n`);
  process.stdout.write(`route          : ${routeText(ctx.provider, ctx.model)}\n`);
  process.stdout.write(`gated          : ${decision.gated} (${decision.reason})\n`);
  process.stdout.write(`price          : ${decision.price}\n`);
  process.stdout.write(`policy         : ${detailed.path} (${detailed.source})\n`);
  process.stdout.write(`prompt block   : ${block.path} installed=${block.installed} markers=${block.markerStatus}\n`);
  process.stdout.write(`skill          : ${skill.skillPath} installed=${skill.installed} matchesBundled=${skill.matchesBundled} userEdited=${skill.userEdited}\n`);
  process.stdout.write(`gate-clock     : hard=${clock.hard} autoPause=${clock.autoPause.action} (${clock.autoPause.reason})\n`);
  process.stdout.write(`line           : ${out.line}\n`);
  return 0;
}

function cmdPolicy(args) {
  const env = envWithPolicyFile(args);
  const action = args._[1] && !args.init && !args.get && !args.validate && args.set === undefined && !args['patch-file']
    ? String(args._[1]).toLowerCase()
    : '';
  if (args.validate || action === 'validate') {
    const path = resolvePolicyPath({ env });
    if (!existsSync(path)) {
      process.stdout.write(JSON.stringify({ ok: false, path, errors: ['policy file missing'] }, null, 2) + '\n');
      return 1;
    }
    let raw;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, path, errors: [`invalid JSON: ${error.message}`] }, null, 2) + '\n');
      return 1;
    }
    const check = validatePolicy(normalizePolicy(raw));
    process.stdout.write(JSON.stringify({ ok: check.ok, path, errors: check.errors }, null, 2) + '\n');
    return check.ok ? 0 : 1;
  }
  if (args.init || action === 'init') {
    const path = resolvePolicyPath({ env });
    if (existsSync(path) && !args.force) {
      process.stdout.write(JSON.stringify({ ok: true, path, created: false, note: 'policy already exists (use --force to overwrite)' }, null, 2) + '\n');
      return 0;
    }
    const saved = savePolicy({ env, policy: defaultPolicy() });
    process.stdout.write(JSON.stringify({ ok: true, path: saved.path, created: true }, null, 2) + '\n');
    return 0;
  }
  if (args.set !== undefined || args['patch-file'] !== undefined || action === 'set') {
    let patchText;
    if (args['patch-file'] !== undefined) {
      patchText = readFileSync(String(args['patch-file']), 'utf8');
    } else if (args.set !== undefined && args.set !== true) {
      patchText = String(args.set);
    } else if (args._[2]) {
      patchText = String(args._[2]);
    } else {
      throw new UsageError('policy set requires --set JSON or --patch-file FILE');
    }
    let patch;
    try {
      patch = JSON.parse(patchText);
    } catch (error) {
      throw new UsageError(`invalid policy patch JSON: ${error.message}`);
    }
    try {
      const res = updatePolicy({ env, patch });
      process.stdout.write(JSON.stringify({ ok: true, changed: res.changed, path: res.path, policy: res.policy }, null, 2) + '\n');
      return 0;
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, error: error.message, errors: error.errors || [] }, null, 2) + '\n');
      return 1;
    }
  }
  // get (default)
  const { policy, detailed } = loadPolicyForArgs(args);
  if (args.json) {
    process.stdout.write(JSON.stringify({ policy, path: detailed.path, source: detailed.source, fallback: detailed.fallback, warnings: detailed.warnings }, null, 2) + '\n');
  } else {
    process.stdout.write(JSON.stringify(policy, null, 2) + '\n');
    for (const w of detailed.warnings || []) process.stderr.write(`warning: ${w}\n`);
  }
  return 0;
}

function cmdWindows(args) {
  const { env, policy } = loadPolicyForArgs(args);
  const snap = scheduleShellSnapshot(policy, env);
  if (args.json || !args.shell) {
    process.stdout.write(JSON.stringify(snap, null, 2) + '\n');
    return 0;
  }
  const vars = {
    CG_POLICY_SNAPSHOT: '1',
    CG_PEAK_WINDOWS_DEFAULT: snap.peakWindows,
    CG_HARD_WINDOWS_DEFAULT: snap.hardWindows,
    CG_PEAK_DOWS_DEFAULT: snap.peakDows,
    CG_LOW_PRICE_FILE: snap.lowPriceFile,
    CG_CM_LEDGER: snap.cmLedger,
    CG_TZ_NAME: snap.timezone,
    CG_AUTO_PAUSE_ENABLED: snap.autoPauseEnabled ? 'true' : 'false',
  };
  process.stdout.write(Object.entries(vars).map(([k, v]) => `${k}=${shQuote(v)}`).join('\n') + '\n');
  return 0;
}

function cmdClock(args) {
  const { env, policy } = loadPolicyForArgs(args);
  const check = checkGateClock({ policy, env, now: args.now });
  if (args.json || !args.check) {
    process.stdout.write(JSON.stringify(check, null, 2) + '\n');
    return 0;
  }
  process.stdout.write(`hard            : ${check.hard} (price=${check.price})\n`);
  process.stdout.write(`autoPause       : enabled=${check.autoPause.enabled} action=${check.autoPause.action} (${check.autoPause.reason})\n`);
  process.stdout.write(`next            : nextHard=${check.nextHardLabel || check.nextHard || '-'} nextCheap=${check.nextCheapLabel || check.nextCheap || '-'}\n`);
  process.stdout.write(`state           : ${check.statePath} plan=${check.plan ? check.plan.planId + '/' + check.plan.source : '-'}\n`);
  return 0;
}

function cmdInstallPrompt(args, install) {
  const env = envWithPolicyFile(args);
  const backupDir = install && args['backup-dir'] !== undefined && args['backup-dir'] !== true
    ? String(args['backup-dir'])
    : undefined;
  const res = install
    ? installPromptBlock({ env, file: args.file, dryRun: Boolean(args['dry-run']), backupDir })
    : uninstallPromptBlock({ env, file: args.file, dryRun: Boolean(args['dry-run']) });
  if (args.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else if (!res.ok) {
    process.stderr.write(`error: ${res.error}\n`);
  } else {
    const verb = install ? 'installed' : 'uninstalled';
    if (res.changed) process.stdout.write(`${verb} managed block: ${res.path}${res.removedFile ? ' (removed empty file)' : ''}${res.backupPath ? ' (backup: ' + res.backupPath + ')' : ''}${res.dryRun ? ' [dry-run]' : ''}\n`);
    else process.stdout.write(`no change (${res.path}${res.note ? '; ' + res.note : ''})\n`);
  }
  return res.ok ? 0 : 1;
}

function cmdPromptStatus(args) {
  const env = envWithPolicyFile(args);
  const res = promptBlockStatus({ env, file: args.file });
  if (args.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    process.stdout.write(`path=${res.path} exists=${res.exists} installed=${res.installed} markers=${res.markerStatus} rulesMarkers=${res.rulesMarkerStatus} innerMetered=${res.hasInnerMeteredBlock}\n`);
  }
  return 0;
}

function cmdInstallSkill(args, install) {
  const env = envWithPolicyFile(args);
  const backupDir = args['backup-dir'] !== undefined && args['backup-dir'] !== true ? String(args['backup-dir']) : null;
  const res = install
    ? installSkill({ env, dryRun: Boolean(args['dry-run']), backupDir })
    : uninstallSkill({ env, dryRun: Boolean(args['dry-run']) });
  if (args.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return res.ok ? 0 : 1;
  }
  for (const action of res.actions || []) process.stdout.write(`${action.message || `[${action.action}] ${action.path}`}\n`);
  for (const warning of res.warnings || []) process.stdout.write(`warning: ${warning}\n`);
  process.stdout.write(`skill: ${res.skillPath} exists=${res.exists} matchesBundled=${res.matchesBundled} userEdited=${res.userEdited} changed=${res.changed}${res.dryRun ? ' [dry-run]' : ''}\n`);
  return res.ok ? 0 : 1;
}

function cmdSkillStatus(args) {
  const env = envWithPolicyFile(args);
  const res = skillStatus({ env });
  if (args.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return 0;
  }
  process.stdout.write(`skill          : ${res.skillPath}\n`);
  process.stdout.write(`exists         : ${res.exists} matchesBundled=${res.matchesBundled} matchesRecorded=${res.matchesRecorded} userEdited=${res.userEdited}\n`);
  process.stdout.write(`record         : ${res.recordPath} exists=${res.recordExists} valid=${res.recordValid} version=${res.version || '-'} recordedSha=${res.recordedSha || '-'}\n`);
  process.stdout.write(`sha            : current=${res.currentSha || '-'} bundled=${res.bundledSha}\n`);
  return 0;
}

function cmdInstallPrompts(args) {
  const env = envWithPolicyFile(args);
  const home = resolveHome(env);
  const res = applyPrompts({
    env,
    home,
    dryRun: Boolean(args['dry-run']),
    backupDir: args['backup-dir'] !== undefined && args['backup-dir'] !== true ? String(args['backup-dir']) : null,
    version: args.version !== undefined && args.version !== true ? String(args.version) : undefined,
  });
  if (args.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return 0;
  }
  for (const action of res.actions || []) {
    process.stdout.write(`${action.message || `[${action.action}] ${action.path}`}\n`);
  }
  for (const warning of res.warnings || []) {
    if (res.actions && res.actions.some((action) => action.message === warning)) continue;
    process.stdout.write(`warning: ${warning}\n`);
  }
  process.stdout.write(`prompts: ${res.promptsDir} record=${res.recordPath} changed=${res.changed}${res.dryRun ? ' [dry-run]' : ''}\n`);
  return 0;
}

function cmdPromptsStatus(args) {
  const env = envWithPolicyFile(args);
  const home = resolveHome(env);
  const res = promptsStatus({ env, home });
  if (args.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return 0;
  }
  process.stdout.write(`prompts dir    : ${res.promptsDir}\n`);
  process.stdout.write(`record         : ${res.recordPath} exists=${res.recordExists}${res.recordError ? ` error=${res.recordError}` : ''} version=${res.record?.version || '-'} installedAt=${res.record?.installedAt || '-'}\n`);
  for (const file of res.files) {
    process.stdout.write(`${file.kind.padEnd(14)}: ${file.path} exists=${file.exists} sessionSha=${file.sha256 || '-'} recorded=${file.recordedSha || '-'} matchesOfficial=${file.matchesOfficial} userEdited=${file.userEdited}${file.externalProtected ? ' externalProtected=true' : ''}\n`);
  }
  const ext = res.externals && res.externals.length > 0
    ? res.externals.map((entry) => `${entry.kind}=${entry.path}${entry.sameAsManaged ? ' (same as managed default; untouched)' : ''}`).join('; ')
    : 'none';
  process.stdout.write(`external       : ${ext}\n`);
  return 0;
}

function printHelp() {
  process.stdout.write(`usage: agent-identity <command> [options]

commands:
  eval [--json|--shell|--explain] [--role main|sub] [--level project|task]
       [--provider P] [--model M] [--session SID] [--cwd DIR]
       [--created-by user|bridge]
       [--at HH:MM] [--dow 0..6] [--now ISO] [--no-holidays]
       [--windows "520-720 820-1080"] [--peak-dows "1-5"]
       [--policy-file PATH] [--home DIR]
  status [--session SID] [--json]
  policy [--get] | --init [--force] | --validate | --set '<json>' | --patch-file FILE
  windows [--shell|--json]
  clock [--check] [--json]
  install-prompt [--dry-run] [--json] [--file PATH] [--backup-dir DIR]
  uninstall-prompt [--dry-run] [--json] [--file PATH]
  prompt-status [--json] [--file PATH]
  install-prompts [--dry-run] [--json] [--backup-dir DIR] [--version V]
  prompts-status [--json]
  install-skill [--dry-run] [--json] [--backup-dir DIR]
  uninstall-skill [--dry-run] [--json]
  skill-status [--json]
`);
}

function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'help';
  const rest = command === 'help' ? argv : argv.slice(1);
  const args = parseArgs(rest);
  if (command === 'help' || args.help) {
    printHelp();
    return 0;
  }
  try {
    switch (command) {
      case 'eval': return cmdEval(args);
      case 'status': return cmdStatus(args);
      case 'policy': return cmdPolicy(args);
      case 'windows': return cmdWindows(args);
      case 'clock': return cmdClock(args);
      case 'install-prompt': return cmdInstallPrompt(args, true);
      case 'uninstall-prompt': return cmdInstallPrompt(args, false);
      case 'prompt-status': return cmdPromptStatus(args);
      case 'install-prompts': return cmdInstallPrompts(args);
      case 'prompts-status': return cmdPromptsStatus(args);
      case 'install-skill': return cmdInstallSkill(args, true);
      case 'uninstall-skill': return cmdInstallSkill(args, false);
      case 'skill-status': return cmdSkillStatus(args);
      default:
        process.stderr.write(`agent-identity: unknown command "${command}"\n`);
        printHelp();
        return 2;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`agent-identity: ${error.message}\n`);
      return 2;
    }
    process.stderr.write(`agent-identity: ${error && error.message ? error.message : String(error)}\n`);
    return 1;
  }
}

process.exitCode = main();
