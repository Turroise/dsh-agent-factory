// lib/tools.js — DSH tool registrations for dsh-agent-factory:
//   dsh_bridge, agent_identity_status, agent_identity_override, agent_identity_policy.
import { defineTool } from '@deepseek-ai/dsh-tools';
import * as policyMod from './policy.js';
import * as gateMod from './gate.js';
import { dispatchBridge } from './bridge.js';
import { toLossless } from './delivery.js';
import { senderFromEffective, externalSender } from './message.js';

function present(title, kind, rawInput) {
  return {
    card: 'generic',
    title,
    kind,
    ...(rawInput === undefined ? {} : { rawInput }),
  };
}

function renderJsonText(_args, value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return [{ type: 'text', text: text ?? '' }];
}

// Tool output must be lossless JSON (drops `undefined` fields; the DSH registry rejects
// values that do not survive a JSON round-trip).
function cleanExecute(fn) {
  return async (args, exec) => toLossless(await fn(args, exec));
}

function callerSessionId(exec) {
  return exec?.agent?.session?.header?.id ?? exec?.agent?.session?.id ?? '';
}

export function registerTools({
  ctx,
  env,
  home,
  service,
  currentPolicy,
  reloadPolicy,
  observeAgent,
  ensureObserved,
  getRpc,
  hostDelivery,
  resolveSessionRoute,
  onPendingChanged,
  delegationInfo,
  logWarn,
}) {
  try {
    ctx.tools.register(defineTool({
      name: 'dsh_bridge',
      description: 'Bridge to DSH sessions (list/read/send/reply/escalate/create/model/status/wait/raw/brief). Outgoing messages begin with a readable sender header ("> 来自 **Lead**（主代理 · 项目级）"); legacy XML envelopes are still parsed. send/reply/escalate always deliver by steer (interject into the target at its next step: Main→Sub, Main→Main, Sub→Main), never waiting for the target turn to end; the legacy steer flag is accepted but ignored. reply sends to your Lead/creator or last contact; escalate does the same and prepends [NEED_LEAD_DECISION] to the body. reply/escalate bypass the dispatch cost gate so reports and major gates reach the Lead. create registers the new session as Sub by default (role="main" for an explicit Main exception) and accepts optional workspaceId (preferred over cwd on DSH 0.4).',
      parameters: {
        action: { type: 'string', required: true, description: 'list | read | send | reply | escalate | create | model | status | wait | raw | brief' },
        sessionId: { type: 'string', description: 'target session (explicit override for reply/escalate; source session for status)' },
        count: { type: 'number', description: 'read: number of recent messages (default 20)' },
        text: { type: 'string', description: 'send/reply/escalate: message body' },
        steer: { type: 'boolean', description: 'legacy compatibility field; accepted but ignored — all send/reply/escalate deliveries always steer (interject)' },
        cwd: { type: 'string', description: 'create: working directory' },
        workspaceId: { type: 'string', description: 'create: DSH workspace id (preferred over cwd on DSH 0.4)' },
        preset: { type: 'string', description: 'create: agent preset id' },
        role: { type: 'string', description: 'create: "sub" (default) or "main"' },
        provider: { type: 'string', description: 'model: provider id; send: optional gate route' },
        model: { type: 'string', description: 'model: model id; send: optional gate route' },
        effort: { type: 'string', description: 'model: reasoning effort' },
        timeoutSec: { type: 'number', description: 'wait: required positive timeout in seconds' },
        pollSec: { type: 'number', description: 'wait: poll interval in seconds' },
        untilFile: { type: 'string', description: 'wait: also require this file to exist' },
        method: { type: 'string', description: 'raw: RPC method' },
        args: { type: 'object', additionalProperties: true, description: 'raw: RPC args' },
        fromSession: { type: 'string', description: 'send/reply/escalate: sender session id (defaults to the calling session)' },
        fromName: { type: 'string', description: 'send/reply/escalate: sender display name when the sender is external' },
        events: { type: 'number', description: 'brief: max events' },
        maxChars: { type: 'number', description: 'brief: per-message truncation' },
        withErrors: { type: 'boolean', description: 'brief: keep error-like lines' },
        keepUser: { type: 'number', description: 'brief: keep last N user messages' },
        keepAssist: { type: 'number', description: 'brief: keep last N assistant messages' },
        force: { type: 'boolean', description: 'send: skip the dispatch cost-gate check' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJsonText,
      },
      execute: cleanExecute(async (args, exec) => {
        try {
          const caller = callerSessionId(exec);
          if (exec?.agent) observeAgent(exec.agent);
          const senderSid = args.fromSession || caller || '';
          let sender;
          if (senderSid) {
            let status = service.status(senderSid);
            if (!status && senderSid === caller && exec?.agent) {
              observeAgent(exec.agent);
              status = service.status(senderSid);
            }
            sender = status ? senderFromEffective(status.effective, senderSid) : externalSender(args.fromName, senderSid);
          } else {
            sender = externalSender(args.fromName);
          }
          return await dispatchBridge(args, {
            rpc: getRpc().rpc,
            service,
            policy: currentPolicy(),
            gate: gateMod,
            env,
            signal: exec?.signal,
            sender,
            resolveRoute: resolveSessionRoute,
            deliver: hostDelivery,
            onPendingChanged,
            now: Date.now(),
          });
        } catch (error) {
          if (error?.name === 'AbortError') throw error;
          return { ok: false, action: args.action, error: error instanceof Error ? error.message : String(error) };
        }
      }),
      presentCall: (args) => present(`dsh_bridge: ${args.action ?? ''}`, 'other', args.sessionId ?? args.cwd ?? args.text),
    }));

    ctx.tools.register(defineTool({
      name: 'agent_identity_status',
      description: 'Show the resolved identity (Main/Lead or Sub/Member), workspace level, runtime origin/delegationDepth, manual/global overrides and badge for a session (defaults to the calling session).',
      parameters: {
        sessionId: { type: 'string', description: 'session id; omitted = calling session' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJsonText,
      },
      execute: cleanExecute(async (args, exec) => {
        try {
          const caller = callerSessionId(exec);
          if (exec?.agent) observeAgent(exec.agent);
          const sid = args.sessionId || caller;
          if (!sid) return { ok: false, error: 'sessionId is required' };
          const status = service.status(sid) ?? await ensureObserved(sid);
          if (!status) return { ok: false, sessionId: sid, error: 'session not found in identity registry' };
          return { ok: true, ...status, delegation: delegationInfo(exec?.agent) };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }),
      presentCall: (args) => present('agent_identity_status', 'read', args.sessionId),
    }));

    ctx.tools.register(defineTool({
      name: 'agent_identity_override',
      description: 'Set or clear a manual identity override for a session (role main|sub, level project|task, name, identity Lead|Member; clear=true restores automatic resolution).',
      parameters: {
        sessionId: { type: 'string', description: 'session id; omitted = calling session' },
        role: { type: 'string', description: 'main | sub' },
        level: { type: 'string', description: 'project | task' },
        name: { type: 'string', description: 'display name' },
        identity: { type: 'string', description: 'Lead | Member' },
        clear: { type: 'boolean', description: 'clear the manual override and restore automatic resolution' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJsonText,
      },
      execute: cleanExecute(async (args, exec) => {
        try {
          const caller = callerSessionId(exec);
          if (exec?.agent) observeAgent(exec.agent);
          const sid = args.sessionId || caller;
          if (!sid) return { ok: false, error: 'sessionId is required' };
          if (!service.status(sid)) await ensureObserved(sid);
          const patch = {};
          for (const key of ['role', 'level', 'name', 'identity']) {
            if (args[key] !== undefined) patch[key] = args[key];
          }
          if (args.clear === true) patch.clear = true;
          const status = service.override(sid, patch, { by: 'tool' });
          return { ok: true, ...status };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }),
      presentCall: (args) => present('agent_identity_override', 'other', args.sessionId ?? args.role),
    }));

    ctx.tools.register(defineTool({
      name: 'agent_identity_policy',
      description: 'Read or update the dsh-agent-factory policy (single source of truth: identity/lead/globalOverride, delegation, subagents, gate schedules/identityMatrix/modelGateRules/enabled). action=get returns it; action=set applies a whitelisted patch.',
      parameters: {
        action: { type: 'string', required: true, description: 'get | set' },
        patch: { type: 'object', additionalProperties: true, description: 'set: partial policy patch (whitelisted fields)' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderJsonText,
      },
      execute: cleanExecute(async (args) => {
        try {
          if (args.action === 'set') {
            if (!args.patch || typeof args.patch !== 'object') return { ok: false, error: 'patch object is required' };
            if (typeof policyMod.updatePolicy === 'function') {
              policyMod.updatePolicy({ home, env, patch: args.patch });
            } else {
              return { ok: false, error: 'updatePolicy unavailable' };
            }
            reloadPolicy();
            try {
              service.refresh();
            } catch {
              /* best-effort */
            }
            return { ok: true, policy: currentPolicy() };
          }
          if (args.action !== 'get') return { ok: false, error: `unknown action: ${args.action}` };
          return { ok: true, policy: currentPolicy() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }),
      presentCall: (args) => present('agent_identity_policy', 'read', args.action),
    }));
  } catch (error) {
    logWarn(`tool registration failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export default { registerTools };
