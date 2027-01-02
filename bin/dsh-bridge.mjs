#!/usr/bin/env node
// dsh-bridge — CLI bridge between external harnesses and DSH Web, compatible with the legacy
// subcommands and JSON shapes. Shares lib/bridge.js with the `dsh_bridge` DSH tool.
//   list  [--running] [--json]
//   read  <sessionId> [n]
//   send  <sessionId> "<text>" [--force] [--from-session <sid>] [--from-name <name>]
//         (always steer; --steer accepted as no-op; --force skips the dispatch cost-gate check,
//          only when the user explicitly authorized starting work in a high-price window)
//   reply "<text>" [--session <sid>] [--from-session <sid>] [--from-name <name>]   (always steer)
//   escalate "<text>" [--session <sid>] [--from-session <sid>] [--from-name <name>]   (always steer)
//   create (--cwd <dir> | --workspace-id <id>) [--preset <id>] [--role main|sub]
//   model <sessionId> <provider> <model> [effort]
//   status <sessionId>
//   wait  <sessionId> --timeout <sec> [--poll <sec>] [--until-file <path>]
//   raw   <method> '<jsonArgs>'
//   brief <sessionId> [--events N] [--max-chars M] [--with-errors] [--out FILE]
//   set-url [url] [--file PATH]   (URL from argument or stdin; writes $DSH_HOME/run/dsh-web.url 0600)
//   DSH_WEB_URL=<launch url> overrides the URL file for all commands.
import process from 'node:process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRpc, validateLaunchUrl, redactLaunchUrl } from '../lib/rpc.js';
import { loadPolicy, resolveHome } from '../lib/policy.js';
import { createRegistryStore, createIdentityService } from '../lib/registry.js';
import {
  dispatchBridge,
  listSessions,
  readMessages,
  getSessionStatus,
  waitForSession,
  rawCall,
  buildBrief,
  formatListText,
  formatReadText,
  createSession,
  checkDispatchGate,
} from '../lib/bridge.js';
import { senderFromEffective, externalSender } from '../lib/message.js';

const argv = process.argv.slice(2);
const [cmd, ...rest] = argv;

function die(message, code = 2) {
  const error = new Error(message);
  error.dshBridgeDie = true;
  error.exitCode = code;
  throw error;
}

function argOf(name, fallback = '') {
  const index = rest.indexOf(name);
  return index >= 0 ? rest[index + 1] : fallback;
}

function stripFlags(values, flagNames, valueFlags = []) {
  const out = [];
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (flagNames.includes(value)) continue;
    if (valueFlags.includes(value)) {
      i += 1; // skip its value
      continue;
    }
    out.push(value);
  }
  return out;
}

function homeOf() {
  try {
    return resolveHome(process.env);
  } catch {
    return process.env.DSH_AGENT_IDENTITY_HOME || '';
  }
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

function writeLaunchUrlFile(file, url) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, `${url}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

async function runSetUrl(values) {
  let file = '';
  let url = '';
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (value === '--file') {
      file = values[i + 1] || '';
      i += 1;
      continue;
    }
    if (value.startsWith('--file=')) {
      file = value.slice('--file='.length);
      continue;
    }
    if (value.startsWith('--')) die(`set-url: unknown flag ${value}`, 2);
    if (url !== '') die('usage: set-url [url] [--file PATH]', 2);
    url = value;
  }
  if (url === '') {
    if (process.stdin.isTTY) die('usage: set-url [url] [--file PATH]  (or pipe the URL on stdin)', 2);
    url = (await readStdin()).trim();
  }
  const checked = validateLaunchUrl(url);
  if (!checked.ok) die(`set-url: ${checked.error}`, 2);
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const target = file || process.env.DSH_WEB_URL_FILE || path.join(dshHome, 'run', 'dsh-web.url');
  writeLaunchUrlFile(target, checked.url);
  console.log(JSON.stringify({ ok: true, action: 'set-url', file: target, url: redactLaunchUrl(checked.url) }));
  return 0;
}

function policyOf() {
  try {
    return loadPolicy({ home: homeOf(), env: process.env });
  } catch {
    return {};
  }
}

async function senderFor({ fromSession, fromName, client }) {
  const sid = fromSession || process.env.DSH_SESSION_ID || '';
  if (sid) {
    // Prefer the live plugin's resolved identity (respects manual/global overrides).
    try {
      const response = await client.request(`/agent-identity/session?sessionId=${encodeURIComponent(sid)}`, {
        method: 'GET',
        headers: { 'x-dsh-agent-identity': '1' },
      });
      if (response.status === 200 && response.json?.effective) {
        return senderFromEffective(response.json.effective, sid);
      }
    } catch {
      /* fall through to the sidecar registry */
    }
    try {
      const home = homeOf();
      if (home) {
        const store = createRegistryStore({ home });
        const entry = store.getEntry(sid);
        if (entry) return senderFromEffective(entry, sid);
      }
    } catch {
      /* external fallback */
    }
  }
  return externalSender(fromName, sid);
}

// EXPERIMENTAL (0.0.4): prefer the live plugin's delivery route (host-native Agent delivery +
// source metadata + pending hold probe). Returns null when the route is unavailable so the
// legacy direct-RPC path below keeps working unchanged.
async function tryHostBridge(client, payload) {
  try {
    const response = await client.request('/agent-identity/bridge/send', {
      method: 'POST',
      headers: { 'x-dsh-agent-identity': '1' },
      body: payload,
    });
    if (response.status === 200 && response.json && typeof response.json === 'object' && typeof response.json.ok === 'boolean') {
      return response.json;
    }
  } catch {
    /* route unavailable -> fallback */
  }
  return null;
}

async function loadGate() {
  try {
    const mod = await import('../lib/gate.js');
    return { gateDecision: mod.gateDecision, holidaySnapshot: mod.holidaySnapshot };
  } catch {
    return null;
  }
}

function createIdentitySvc(home, policy) {
  if (!home) return null;
  try {
    return createIdentityService({ home, policy: () => policy });
  } catch {
    return null;
  }
}

async function main() {
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    console.log('usage: dsh-bridge list|read|send|reply|escalate|create|model|status|wait|raw|brief|set-url ...');
    console.log('  send <sessionId> <text> [--force] [--from-session <sid>] [--from-name <name>]');
    console.log('       --force: skip the dispatch cost-gate check (only when the user explicitly authorized)');
    console.log('  set-url [url] [--file PATH]: write the DSH web launch URL (arg or stdin) to $DSH_HOME/run/dsh-web.url (0600)');
    console.log('  env DSH_WEB_URL=<launch url>: use this URL directly instead of the URL file');
    return 0;
  }
  if (cmd === 'set-url') {
    return runSetUrl(rest);
  }
  const client = createRpc({ env: process.env });
  const rpc = client.rpc;
  const home = homeOf();
  const policy = policyOf();
  const service = createIdentitySvc(home, policy);

  if (cmd === 'list') {
    const rows = await listSessions({ rpc, running: rest.includes('--running') });
    if (rest.includes('--json')) console.log(JSON.stringify(rows, null, 2));
    else console.log(formatListText(rows));
    return 0;
  }
  if (cmd === 'read') {
    const entries = await readMessages({ rpc, sessionId: rest[0], count: rest[1] });
    console.log(formatReadText(entries));
    return 0;
  }
  if (cmd === 'send') {
    const sid = rest[0];
    if (!sid) die('usage: send <sessionId> <text> [--force] [--from-session <sid>] [--from-name <name>]  (always steer; --steer accepted as no-op)');
    const force = rest.includes('--force');
    const text = stripFlags(rest.slice(1), ['--steer', '--force'], ['--from-session', '--from-name']).join(' ');
    if (!text) die('usage: send <sessionId> <text>');
    const hostResult = await tryHostBridge(client, {
      action: 'send',
      sessionId: sid,
      text,
      steer: true,
      ...(force ? { force: true } : {}),
      fromSession: argOf('--from-session') || process.env.DSH_SESSION_ID || '',
      fromName: argOf('--from-name'),
    });
    if (hostResult) {
      console.log(JSON.stringify(hostResult));
      return hostResult.ok ? 0 : 1;
    }
    const sender = await senderFor({ fromSession: argOf('--from-session'), fromName: argOf('--from-name'), client });
    let targetStatus = service?.status(sid) ?? null;
    if (targetStatus && !force) {
      let provider;
      let model;
      try {
        const st = await getSessionStatus({ rpc, sessionId: sid });
        const index = st.model.indexOf('/');
        if (index > 0) {
          provider = st.model.slice(0, index);
          model = st.model.slice(index + 1);
        }
      } catch {
        /* advisory */
      }
      const check = checkDispatchGate({ targetStatus, gate: await loadGate(), policy, env: process.env, provider, model });
      if (check.blocked) {
        console.log(JSON.stringify({ ok: false, sessionId: sid, error: check.error, gated: true, price: check.price, waitUntil: check.waitUntil }));
        return 1;
      }
    }
    const result = await dispatchBridge(
      { action: 'send', sessionId: sid, text, steer: true, ...(force ? { force: true } : {}) },
      { rpc, service, policy, gate: await loadGate(), env: process.env, sender },
    );
    console.log(JSON.stringify(result));
    return result.ok ? 0 : 1;
  }
  if (cmd === 'reply' || cmd === 'escalate') {
    const text = stripFlags(rest, ['--steer'], ['--from-session', '--from-name', '--session']).join(' ');
    if (!text) die(`usage: ${cmd} "<text>" [--session <sid>] [--from-session <sid>] [--from-name <name>]`);
    const explicit = argOf('--session');
    const hostResult = await tryHostBridge(client, {
      action: cmd,
      sessionId: explicit || undefined,
      text,
      steer: true,
      fromSession: argOf('--from-session') || process.env.DSH_SESSION_ID || '',
      fromName: argOf('--from-name'),
    });
    if (hostResult) {
      console.log(JSON.stringify(hostResult));
      return hostResult.ok ? 0 : 1;
    }
    const sender = await senderFor({
      fromSession: argOf('--from-session'),
      fromName: argOf('--from-name'),
      client,
    });
    const result = await dispatchBridge(
      { action: cmd, sessionId: explicit || undefined, text, steer: true },
      { rpc, service, policy, env: process.env, sender },
    );
    console.log(JSON.stringify(result));
    return result.ok ? 0 : 1;
  }
  if (cmd === 'create') {
    const cwd = argOf('--cwd');
    const workspaceId = argOf('--workspace-id');
    const preset = argOf('--preset');
    const role = argOf('--role', 'sub') === 'main' ? 'main' : 'sub';
    // Prefer the live plugin route so the registry is updated in-process immediately.
    try {
      const response = await client.request('/agent-identity/bridge/create', {
        method: 'POST',
        headers: { 'x-dsh-agent-identity': '1' },
        body: {
          cwd,
          ...(workspaceId ? { workspaceId } : {}),
          preset,
          role,
          fromSession: process.env.DSH_SESSION_ID || '',
        },
      });
      if (response.status === 200 && response.json && typeof response.json === 'object') {
        console.log(JSON.stringify(response.json));
        return response.json.ok === true ? 0 : 1;
      }
    } catch {
      /* direct RPC fallback below */
    }
    // Fallback: direct RPC; record the create intent (reconciled by cwd) and the bridge marker.
    const store = createRegistryStore({ home });
    if (cwd) store.addPendingCreate({ cwd, preset });
    const created = await createSession({ rpc, cwd, workspaceId, preset });
    if (!created.ok) {
      console.log(JSON.stringify({ ok: false, error: created.error, result: created.result }));
      return 1;
    }
    if (created.sessionId && role === 'sub') {
      store.markBridge(created.sessionId, { cwd, preset, role: 'sub' });
    } else if (cwd) {
      store.consumePendingCreate(cwd);
    }
    console.log(JSON.stringify({
      ok: true,
      action: 'create',
      sessionId: created.sessionId,
      role,
      agentPreset: created.agentPreset,
      ...(created.workspaceId ? { workspaceId: created.workspaceId } : {}),
      result: created.result,
    }));
    return 0;
  }
  if (cmd === 'model') {
    const [sid, provider, model, effort] = rest;
    if (!sid || !provider || !model) die('usage: model <sessionId> <provider> <model> [effort]');
    const result = await dispatchBridge(
      { action: 'model', sessionId: sid, provider, model, effort },
      { rpc, service, policy },
    );
    console.log(JSON.stringify(result.result ?? result));
    return result.ok ? 0 : 1;
  }
  if (cmd === 'status') {
    if (!rest[0]) die('usage: status <sessionId>');
    const status = await getSessionStatus({ rpc, sessionId: rest[0] });
    console.log(JSON.stringify(status, null, 1));
    return 0;
  }
  if (cmd === 'wait') {
    const sid = rest[0];
    if (!sid) die('usage: wait <sessionId> --timeout <sec> [--poll <sec>] [--until-file <path>]');
    const timeoutRaw = argOf('--timeout', '');
    if (!timeoutRaw) {
      console.error(
        'dsh-bridge wait: --timeout is required (no silent default).\n' +
        '  mode A  short phases (/plan, approvals):  --timeout 1800 --poll 15\n' +
        '  mode B  single-step batch + --until-file:  --timeout 3600 --poll 15\n' +
        '  mode C  long compute: do NOT wait here; use the local 0-token watchdog.',
      );
      return 2;
    }
    const timeoutS = Number(timeoutRaw);
    if (!Number.isFinite(timeoutS) || timeoutS <= 0) {
      console.error(`dsh-bridge wait: --timeout must be a positive number of seconds, got: ${timeoutRaw}`);
      return 2;
    }
    const file = argOf('--until-file', '');
    const pollS = Number(argOf('--poll', '5'));
    const controller = new AbortController();
    process.once('SIGINT', () => controller.abort());
    process.once('SIGTERM', () => controller.abort());
    try {
      const result = await waitForSession({ rpc, sessionId: sid, timeoutSec: timeoutS, pollSec: pollS, untilFile: file, signal: controller.signal });
      console.log(JSON.stringify(result));
      return result.done ? 0 : 3;
    } catch (error) {
      if (error?.name === 'AbortError') return 130;
      throw error;
    }
  }
  if (cmd === 'raw') {
    let args = {};
    try {
      args = JSON.parse(rest[1] || '{}');
    } catch {
      die('raw: arguments must be valid JSON');
    }
    const result = await rawCall({ rpc, method: rest[0], args });
    let out = JSON.stringify(result.json ?? null);
    // Default: emit the complete JSON response (never a half-cut document). DSH_RAW_MAX_CHARS>0
    // is an explicit opt-in cap for callers that only need a prefix.
    const maxRaw = process.env.DSH_RAW_MAX_CHARS;
    const maxChars = maxRaw === undefined || maxRaw === '' ? 0 : Number(maxRaw);
    if (Number.isFinite(maxChars) && maxChars > 0 && out.length > maxChars) {
      console.error(`dsh-bridge: raw output truncated to ${maxChars} chars (DSH_RAW_MAX_CHARS)`);
      out = out.slice(0, maxChars);
    }
    console.log(out);
    const httpFailed = typeof result.status === 'number' && result.status >= 400;
    return result.ok === false || httpFailed ? 1 : 0;
  }
  if (cmd === 'brief') {
    const sid = rest[0];
    if (!sid) die('usage: brief <sessionId> [--out FILE] [--events N] [--max-chars M] [--with-errors]');
    const text = await buildBrief({
      rpc,
      sessionId: sid,
      options: {
        events: argOf('--events', '4000'),
        maxChars: argOf('--max-chars', '700'),
        withErrors: rest.includes('--with-errors'),
        keepUser: argOf('--keep-user', '16'),
        keepAssist: argOf('--keep-assist', '16'),
      },
    });
    const out = argOf('--out', '');
    if (out) {
      fs.writeFileSync(out, text);
      console.error(`written: ${out} (${text.length} chars)`);
    } else {
      process.stdout.write(text);
    }
    return 0;
  }
  die(`unknown command: ${cmd}`);
  return 2;
}

main().then((code) => {
  // Setting exitCode instead of calling process.exit() lets Node drain async
  // stdout pipe writes (large `raw` responses) before exiting.
  if (typeof code === 'number') process.exitCode = code;
}, (error) => {
  console.error(`dsh-bridge: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = error && error.dshBridgeDie ? (error.exitCode ?? 2) : 1;
});
