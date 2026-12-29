// dsh-bridge core: list/read/send/create/model/status/wait/raw/brief plus sender identity envelopes.
// Shared by the `dsh_bridge` DSH tool, the HTTP bridge route and the CLI wrapper.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SESSION_ADDR } from './rpc.js';
import { wrapMessage, normalizeSender, isEnveloped } from './message.js';
import { recordOutbound, recordCreate, resolveReplyTarget } from './links.js';
import { planBridgeMessage, toLossless } from './delivery.js';
import { recordBridgeDelivery } from './pending-bridge.js';

const NEED_LEAD_DECISION_TAG = '[NEED_LEAD_DECISION]';

// ---- EXPERIMENTAL (0.0.4): short-window idempotent delivery for reply/escalate ----
export const DELIVERY_DEDUP_WINDOW_MS = 60_000;

function dedupFilePath(env = process.env) {
  const home = env.DSH_AGENT_IDENTITY_HOME
    || path.join(env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'agent-identity');
  return path.join(home, 'delivery-dedup.json');
}

function dedupKey({ senderSid, target, action, text }) {
  return crypto.createHash('sha256')
    .update(`${senderSid}\u0000${target}\u0000${action}\u0000${text}`)
    .digest('hex');
}

function readDedup(env) {
  try {
    const parsed = JSON.parse(fs.readFileSync(dedupFilePath(env), 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') return parsed.entries;
  } catch {
    /* missing/corrupt -> empty */
  }
  return {};
}

function writeDedup(env, entries) {
  try {
    const file = dedupFilePath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    /* fail-soft: dedup is best-effort */
  }
}

export function checkDeliveryDuplicate({ env = process.env, senderSid = '', target = '', action = '', text = '', now = Date.now(), windowMs = DELIVERY_DEDUP_WINDOW_MS } = {}) {
  const key = dedupKey({ senderSid, target, action, text });
  const entries = readDedup(env);
  const previous = Number(entries[key]);
  if (Number.isFinite(previous) && now - previous >= 0 && now - previous < windowMs) {
    return { duplicate: true, key, previousAt: previous };
  }
  return { duplicate: false, key };
}

export function rememberDelivery({ env = process.env, key, at = Date.now(), windowMs = DELIVERY_DEDUP_WINDOW_MS } = {}) {
  if (!key) return;
  const entries = readDedup(env);
  const cutoff = at - windowMs * 10;
  for (const [k, ts] of Object.entries(entries)) {
    if (!Number.isFinite(Number(ts)) || Number(ts) < cutoff) delete entries[k];
  }
  entries[key] = at;
  writeDedup(env, entries);
}

export function resetDeliveryDedup({ env = process.env } = {}) {
  writeDedup(env, {});
}

export const ERROR_MARKERS = [
  'unknown provider for model', 'API 密钥无效', 'model_not_found', 'TOS_VIOLATION',
  '"code":400', '"code": 400', '403 Forbidden', 'insufficient quota', 'rate limit',
];

export function textOf(value) {
  const payload = value?.payload ?? value?.content ?? value;
  if (typeof payload === 'string') return payload;
  if (Array.isArray(payload)) {
    return payload
      .filter((item) => typeof item === 'string' || (item && item.type === 'text' && typeof item.text === 'string'))
      .map((item) => (typeof item === 'string' ? item : item.text))
      .join('\n');
  }
  if (payload && typeof payload.text === 'string') return payload.text;
  return '';
}

function resultError(result) {
  const error = result?.error;
  return error === undefined ? 'rpc failed' : (typeof error === 'string' ? error : JSON.stringify(error));
}

// session/list serializes every cold session's projections and can be multi-MB on a busy
// Host; give it a longer deadline than ordinary RPCs so list/brief do not hit the 30s cap.
export const SESSION_LIST_TIMEOUT_MS = 120000;
export function sessionListTimeoutMs(env = process.env) {
  const rawValue = env?.DSH_SESSION_LIST_TIMEOUT_MS;
  const parsed = rawValue === undefined || rawValue === '' ? SESSION_LIST_TIMEOUT_MS : Number(rawValue);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export async function listSessions({ rpc, running = false }) {
  const r = await rpc('session/list', { _request: {} }, { timeoutMs: sessionListTimeoutMs() });
  if (r.json?.result?.ok === false) throw new Error(resultError(r.json.result));
  const items = r.json?.result?.value?.items ?? [];
  return items
    .filter((session) => (running ? session.running : true))
    .map((session) => {
      const v = session.projections?.values ?? {};
      const m = v.modelSelection?.next ?? v.modelSelection?.lastUsed ?? {};
      return {
        sessionId: session.sessionId,
        running: Boolean(session.running),
        title: v.title ?? '',
        preset: v.agentPreset ?? '',
        model: m.provider ? `${m.provider}/${m.model}` : '',
        effort: m.reasoningEffort ?? '',
        cwd: session.cwd ?? '',
      };
    })
    .sort((a, b) => (a.title || '').localeCompare(b.title || ''));
}

export function formatListText(rows) {
  const lines = rows.map((row) => [
    row.running ? 'RUN ' : 'idle',
    row.sessionId,
    row.model + (row.effort ? `:${row.effort}` : ''),
    row.title,
  ].join('\t'));
  lines.push(`--- ${rows.length} session(s)`);
  return lines.join('\n');
}

export async function readMessages({ rpc, sessionId, count = 20 }) {
  const limit = Number(count) || 20;
  const r = await rpc('session/events', { request: { address: SESSION_ADDR(sessionId), maxMessages: limit } });
  if (r.json?.result?.ok === false) throw new Error(resultError(r.json.result));
  const val = r.json?.result?.value ?? {};
  const records = val.records ?? [];
  const entries = records.length
    ? records
      .map((record) => record?.event ?? record)
      .filter((event) => event && (event.type === 'user/message' || event.type === 'assistant/message'))
      .map((event) => ({
        role: event.type === 'user/message' ? 'user' : 'assistant',
        seq: event.seq,
        text: textOf(event.type === 'user/message' ? event.data?.content : (event.data?.message?.content ?? event.data?.content)),
      }))
      .filter((message) => message.text.trim() !== '')
      .slice(-limit)
    : (val.messages ?? val.events ?? [])
      .map((message) => ({
        role: message.role ?? message?.payload?.role ?? message?.type ?? '?',
        seq: message.seq,
        text: textOf(message),
      }))
      .filter((message) => message.text.trim() !== '')
      .slice(-limit);
  return entries;
}

export function formatReadText(entries) {
  const blocks = entries.map((message) => {
    const tag = message.seq !== undefined ? `${message.role} seq ${message.seq}` : message.role;
    return `[${tag}] ${message.text.slice(0, 3000)}\n`;
  });
  blocks.push(`--- ${entries.length} message(s)`);
  return blocks.join('\n');
}

export async function getSessionStatus({ rpc, sessionId }) {
  // Per-session reads avoid session/list, which serializes every cold session
  // (multi-MB payload) and can make a single status call exceed shell timeouts.
  // Projections first: a missing session returns null quickly, while session/state
  // on an unknown id waits for a live agent that never appears.
  const projections = await rpc('session/projections', { request: { sessionId } });
  if (projections.json?.result?.ok === false) throw new Error(resultError(projections.json.result));
  const p = projections.json?.result?.value;
  if (!p) throw new Error(`session not found: ${sessionId}`);
  const state = await rpc('session/state', { request: { sessionId } });
  if (state.json?.result?.ok === false) throw new Error(resultError(state.json.result));
  const s = state.json?.result?.value;
  if (!s) throw new Error(`session not found: ${sessionId}`);
  const v = p.values ?? {};
  const m = v.modelSelection?.next ?? v.modelSelection?.lastUsed ?? {};
  return {
    sessionId,
    running: Boolean(s.running),
    title: v.title ?? '',
    model: m.provider ? `${m.provider}/${m.model}` : '',
    effort: m.reasoningEffort ?? '',
    outputTokens: v.tokenUsage?.outputTokens ?? 0,
  };
}

export async function sendPrompt({ rpc, sessionId, text, steer = true, sender, plain = false }) {
  const body = plain ? String(text ?? '') : wrapMessage(text, sender);
  const mode = steer ? 'steer' : 'queue';
  const r = await rpc('session/prompt', {
    request: {
      requestId: crypto.randomUUID(),
      sessionId,
      mode,
      content: [{ type: 'text', text: body }],
      clientTimeZone: 'Asia/Shanghai',
    },
  });
  const result = r.json?.result ?? r.json;
  return {
    ok: result?.ok !== false,
    result,
    message: body,
    enveloped: isEnveloped(body),
    sender: normalizeSender(sender),
    mode,
  };
}

export async function createSession({ rpc, cwd, preset }) {
  const request = {};
  if (typeof cwd === 'string' && cwd !== '') request.cwd = cwd;
  if (typeof preset === 'string' && preset !== '') request.agentPreset = preset;
  const r = await rpc('session/create', { request });
  const result = r.json?.result ?? r.json;
  const ok = result?.ok !== false;
  const sessionId = result?.value?.sessionId ?? result?.sessionId ?? null;
  return {
    ok,
    error: ok ? undefined : resultError(result),
    result,
    sessionId,
    agentPreset: result?.value?.agentPreset ?? null,
  };
}

export async function selectModel({ rpc, sessionId, provider, model, effort }) {
  const request = { sessionId, provider, model };
  if (effort) request.reasoningEffort = effort;
  const r = await rpc('session/selectModel', { request });
  const result = r.json?.result ?? r.json;
  return {
    ok: result?.ok !== false,
    error: result?.ok === false ? resultError(result) : undefined,
    result,
  };
}

export async function rawCall({ rpc, method, args }) {
  if (!method) throw new Error('method is required');
  const r = await rpc(method, args ?? {});
  return { ok: r.json?.result?.ok !== false, status: r.status, json: r.json };
}

export async function waitForSession({ rpc, sessionId, timeoutSec, pollSec = 5, untilFile = '', signal }) {
  const timeoutS = Number(timeoutSec);
  if (!Number.isFinite(timeoutS) || timeoutS <= 0) {
    const error = new Error('wait: timeoutSec is required (positive seconds, no silent default)');
    error.code = 'INVALID_TIMEOUT';
    throw error;
  }
  const poll = Number.isFinite(Number(pollSec)) && Number(pollSec) > 0 ? Number(pollSec) : 5;
  const started = Date.now();
  const exists = await rpc('session/projections', { request: { sessionId } }, { signal });
  if (exists.json?.result?.ok === false) throw new Error(resultError(exists.json.result));
  if (!exists.json?.result?.value) throw new Error(`session not found: ${sessionId}`);
  for (;;) {
    if (signal?.aborted) {
      const error = new Error('wait aborted');
      error.name = 'AbortError';
      throw error;
    }
    const r = await rpc('session/state', { request: { sessionId } }, { signal, timeoutMs: 15000 });
    if (r.json?.result?.ok === false) throw new Error(resultError(r.json.result));
    const state = r.json?.result?.value;
    if (!state) throw new Error(`session not found: ${sessionId}`);
    const running = Boolean(state.running);
    const idle = !running;
    const fileOk = untilFile === '' || fs.existsSync(untilFile);
    const elapsed = Math.round((Date.now() - started) / 1000);
    if (idle && fileOk) {
      return { done: true, sessionId, running: false, file: untilFile || null, waitedSec: elapsed };
    }
    if (elapsed > timeoutS) {
      return { done: false, reason: 'timeout', sessionId, running, file: untilFile || null, waitedSec: elapsed };
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, Math.min(poll * 1000, 60000));
      if (signal) {
        const onAbort = () => {
          clearTimeout(timer);
          const error = new Error('wait aborted');
          error.name = 'AbortError';
          reject(error);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
}

function textOfContent(content) {
  if (!Array.isArray(content)) return '';
  return content.filter((c) => c && c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n');
}

function trimBrief(text, limit) {
  const cleaned = String(text)
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<hindsight_pages>[\s\S]*?<\/hindsight_pages>/g, '')
    .replace(/<hindsight_page_refresh>[\s\S]*?<\/hindsight_page_refresh>/g, '')
    .replace(/<available_skills>[\s\S]*?<\/available_skills>/g, '')
    .replace(/<runtime-memory-file[^>]*>[\s\S]*?<\/runtime-memory-file>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit)} …` : cleaned;
}

const NOISE = [/^\[dsh-sentinel\]/, /^Time sampled while preparing/, /^Elapsed since the preceding/, /^<system-reminder>/];
const isNoise = (text) => NOISE.some((re) => re.test(text.trim()));

export async function buildBrief({ rpc, sessionId, options = {} }) {
  const wantEvents = Number(options.events ?? 4000);
  const maxChars = Number(options.maxChars ?? 700);
  const withErrors = options.withErrors === true;
  const keepUser = Number(options.keepUser ?? 16);
  const keepAssist = Number(options.keepAssist ?? 16);
  const looksLikeError = (text) => !withErrors && ERROR_MARKERS.some((marker) => text.includes(marker));

  const res = await rpc('session/events', { request: { address: SESSION_ADDR(sessionId), maxMessages: wantEvents } });
  if (res.json?.result?.ok === false) throw new Error(resultError(res.json.result));
  const val = res.json?.result?.value ?? {};
  const records = (val.records ?? []).map((record) => record.event).filter(Boolean);

  const users = [];
  const assists = [];
  const tools = [];
  for (const event of records) {
    if (event.type === 'user/message') {
      const text = textOfContent(event.data?.content);
      if (text.trim() !== '' && !isNoise(text)) users.push({ seq: event.seq, text });
    } else if (event.type === 'assistant/message') {
      const text = textOfContent(event.data?.message?.content ?? event.data?.content);
      if (text.trim() !== '') assists.push({ seq: event.seq, text });
    } else if (typeof event.type === 'string' && event.type.startsWith('tool/')) {
      tools.push(event.type);
    }
  }

  const list = await rpc('session/list', { _request: {} }, { timeoutMs: sessionListTimeoutMs() });
  const item = (list.json?.result?.value?.items ?? []).find((entry) => entry.sessionId === sessionId) ?? {};
  const v = item.projections?.values ?? {};
  const cwd = item.cwd ?? '';
  const dirs = [path.join(cwd, 'handoffs'), path.join(cwd, 'state'), path.join(cwd, 'tasks')];
  const files = [];
  for (const dir of dirs) {
    try {
      for (const name of fs.readdirSync(dir).slice(0, 40)) {
        if (name.endsWith('.md') || name.endsWith('.tsv')) files.push(path.join(dir, name));
      }
    } catch {
      /* directory may not exist */
    }
  }
  const model = v.modelSelection?.next ?? v.modelSelection?.lastUsed ?? {};
  const lines = [];
  lines.push('# 会话交接简报', '');
  lines.push('| 项 | 值 |', '| --- | --- |');
  lines.push(`| sessionId | \`${sessionId}\` |`);
  lines.push(`| 标题 | ${v.title ?? '(无)'} |`);
  lines.push(`| 工作目录 | \`${cwd || '(未知)'}\` |`);
  lines.push(`| 预设 / 模型 | ${v.agentPreset ?? '?'} / ${model.provider ?? '?'}/${model.model ?? '?'}${model.reasoningEffort ? `:${model.reasoningEffort}` : ''} |`);
  lines.push(`| 事件数 | ${records.length}（user ${users.length} / assistant ${assists.length} / tool ${tools.length}） |`);
  lines.push(`| 生成时间 | ${new Date().toISOString()} |`, '');
  lines.push('> 这是压缩简报，不是完整 transcript。完整的执行细节留在 DSH 会话里，规划时不要逐条回读。', '');
  lines.push('## 用户指令（按时间顺序）', '');
  for (const u of users.slice(-keepUser)) {
    const text = trimBrief(u.text, maxChars);
    if (text !== '' && !looksLikeError(text)) lines.push(`- **[seq ${u.seq}]** ${text.replace(/\n/g, '\n  ')}`);
  }
  lines.push('', '## 助手实质回复（按时间顺序，截断）', '');
  for (const a of assists.slice(-keepAssist)) {
    const text = trimBrief(a.text, maxChars);
    if (text !== '' && !looksLikeError(text)) lines.push(`- **[seq ${a.seq}]** ${text.replace(/\n/g, '\n  ')}`);
  }
  lines.push('');
  if (files.length > 0) {
    lines.push('## 工作区已有交接 / 状态文件', '');
    for (const file of files.slice(0, 60)) lines.push(`- \`${file}\``);
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Policy check before dispatching into a managed session.
 * Gated sessions (Sub or task-level, with a schedule) are refused in soft/hard windows.
 */
export function checkDispatchGate({ targetStatus, gate, policy, env, provider, model, now = Date.now() }) {
  if (!gate || typeof gate.gateDecision !== 'function' || !policy) return { blocked: false };
  const identity = targetStatus?.effective;
  if (!identity || identity.role === 'unknown') return { blocked: false };
  const resolvedProvider = typeof provider === 'string' ? provider.trim() : '';
  const resolvedModel = typeof model === 'string' ? model.trim() : '';
  if (!resolvedProvider && !resolvedModel) {
    // Fail-open: without a provider/model the gate cannot tell whether a schedule
    // applies. The legacy no-provider branch assumes the default schedule, which
    // would fail-closed on flat targets (e.g. opendesign/* schedule none).
    return {
      blocked: false,
      failOpen: true,
      note: 'cost-gate: dispatch gate skipped (target provider/model unresolved; fail-open)',
    };
  }
  // v0.0.6: make the creation origin explicit for the identityMatrix when the
  // status came from a bridge-created session but only carries source="bridge".
  let gateIdentity = identity;
  if (!identity.createdBy) {
    if (identity.source === 'bridge' || targetStatus?.createdBy === 'dsh-bridge' || targetStatus?.createdBy === 'bridge') {
      gateIdentity = { ...identity, createdBy: 'bridge' };
    } else if (targetStatus?.createdBy) {
      gateIdentity = { ...identity, createdBy: targetStatus.createdBy };
    }
  }
  let decision;
  try {
    const holidayData = typeof gate.holidaySnapshot === 'function'
      ? gate.holidaySnapshot(now, policy, env || process.env)
      : undefined;
    decision = gate.gateDecision({ identity: gateIdentity, provider: resolvedProvider, model: resolvedModel, now }, policy, holidayData);
  } catch {
    return { blocked: false };
  }
  if (!decision?.gated) return { blocked: false, decision };
  if (decision.price === 'cheap') return { blocked: false, decision };
  return {
    blocked: true,
    decision,
    price: decision.price,
    waitUntil: decision.nextCheap ?? decision.nextHard ?? null,
    error: `cost-gate: dispatch blocked for identity ${identity.identity} (${identity.role}/${identity.level}) during ${decision.price}-price window; wait until ${decision.nextCheap ?? decision.nextHard ?? 'the next cheap window'} or bypass via a non-gated session.`,
  };
}

function splitModel(composite) {
  if (typeof composite !== 'string' || composite === '') return {};
  const index = composite.indexOf('/');
  if (index < 0) return { model: composite };
  return { provider: composite.slice(0, index), model: composite.slice(index + 1) };
}

/**
 * Dispatch one bridge action. `ctx`: {rpc, service, policy, gate, env, signal, sender, force?,
 *   deliver?, onPendingChanged?}. Returns a canonical JSON object with `ok`.
 */
async function dispatchBridgeRaw(args = {}, ctx = {}) {
  const action = args.action;
  const rpc = ctx.rpc;
  if (!rpc) return { ok: false, action, error: 'rpc client unavailable' };
  const service = ctx.service;
  const env = ctx.env || process.env;
  try {
    if (action === 'list') {
      const rows = await listSessions({ rpc, running: args.running === true });
      return { ok: true, action, sessions: rows, text: formatListText(rows) };
    }
    if (action === 'read') {
      if (!args.sessionId) return { ok: false, action, error: 'sessionId is required' };
      const entries = await readMessages({ rpc, sessionId: args.sessionId, count: args.count });
      return { ok: true, action, sessionId: args.sessionId, messages: entries, text: formatReadText(entries) };
    }
    if (action === 'send') {
      if (!args.sessionId) return { ok: false, action, error: 'sessionId is required' };
      if (typeof args.text !== 'string' || args.text === '') return { ok: false, action, error: 'text is required' };
      const targetStatus = service?.status ? service.status(args.sessionId) : null;
      let gateResult = { blocked: false };
      let gateNote = '';
      if (targetStatus && !args.force) {
        let provider = typeof args.provider === 'string' ? args.provider.trim() : '';
        let model = typeof args.model === 'string' ? args.model.trim() : '';
        // Prefer the live agent route from the host (agent.model.current() etc.)
        // before falling back to the session projection snapshot.
        if (!provider && !model && typeof ctx.resolveRoute === 'function') {
          try {
            const live = await ctx.resolveRoute(args.sessionId);
            if (live && typeof live === 'object') {
              if (!provider && typeof live.provider === 'string') provider = live.provider.trim();
              if (!model && typeof live.model === 'string') model = live.model.trim();
            }
          } catch {
            /* live route is advisory for the gate check */
          }
        }
        if (!provider && !model) {
          try {
            const st = await getSessionStatus({ rpc, sessionId: args.sessionId });
            const parsed = splitModel(st.model);
            provider = parsed.provider || '';
            model = parsed.model || '';
          } catch {
            /* status is advisory for the gate check */
          }
        }
        gateResult = checkDispatchGate({
          targetStatus,
          gate: ctx.gate,
          policy: ctx.policy,
          env: ctx.env,
          provider,
          model,
          now: ctx.now,
        });
        if (gateResult.note) gateNote = gateResult.note;
      }
      if (gateResult.blocked) {
        return {
          ok: false,
          action,
          sessionId: args.sessionId,
          error: gateResult.error,
          gated: true,
          price: gateResult.price,
          waitUntil: gateResult.waitUntil,
        };
      }
      const sender = normalizeSender(ctx.sender ?? {});
      const targetRole = targetStatus?.effective?.role || null;
      const plan = planBridgeMessage({ sender, targetRole, text: args.text, policy: ctx.policy });
      let sent = null;
      if (typeof ctx.deliver === 'function') {
        const delivered = await ctx.deliver({
          sessionId: args.sessionId,
          text: plan.text,
          steer: true,
          source: plan.source,
        });
        if (delivered && delivered.available) {
          sent = {
            ok: delivered.ok === true,
            result: delivered,
            message: plan.text,
            enveloped: isEnveloped(plan.text),
            sender,
            delivery: 'host',
            mode: delivered.mode || 'steer',
            direction: plan.direction,
            source: plan.source,
            presentation: plan.presentation,
            header: plan.header,
          };
        }
      }
      if (!sent) {
        // RPC fallback always steers too (mode:'steer'); legacy args.steer is ignored.
        const fallback = await sendPrompt({
          rpc, sessionId: args.sessionId, text: plan.text, steer: true, sender, plain: plan.header === false,
        });
        sent = {
          ...fallback,
          delivery: 'rpc',
          mode: fallback.mode || 'steer',
          direction: 'fallback-enveloped',
          presentation: plan.presentation,
          header: plan.header,
        };
      }
      if (sent.ok) {
        recordOutbound({ env, sender, targetSessionId: args.sessionId, targetRole });
        const pending = recordBridgeDelivery({ env, sender, targetSessionId: args.sessionId, targetRole, action: 'send', now: ctx.now });
        if (pending.changed && typeof ctx.onPendingChanged === 'function') {
          for (const sid of pending.touched) {
            try { ctx.onPendingChanged(sid); } catch { /* optional */ }
          }
        }
      }
      return {
        ok: sent.ok,
        action,
        sessionId: args.sessionId,
        sender: sent.sender,
        enveloped: sent.enveloped,
        message: sent.message,
        delivery: sent.delivery,
        mode: sent.mode || 'steer',
        direction: sent.direction,
        source: sent.source,
        presentation: sent.presentation,
        header: sent.header,
        ...(args.force ? { forced: true } : {}),
        ...(gateNote ? { note: gateNote } : {}),
        result: sent.result,
        error: sent.ok ? undefined : resultError(sent.result),
      };
    }
    if (action === 'reply' || action === 'escalate') {
      if (typeof args.text !== 'string' || args.text === '') {
        return { ok: false, action, error: 'text is required' };
      }
      const sender = normalizeSender(ctx.sender ?? {});
      const callerSid = sender.sessionId || (typeof args.fromSession === 'string' ? args.fromSession : '');
      const target = resolveReplyTarget({
        env,
        service,
        callerSessionId: callerSid,
        explicitSessionId: args.sessionId,
      });
      if (!target.ok) {
        return { ok: false, action, error: target.error, callerSessionId: callerSid || null };
      }
      let body = args.text;
      if (action === 'escalate' && !body.trimStart().startsWith(NEED_LEAD_DECISION_TAG)) {
        body = `${NEED_LEAD_DECISION_TAG}\n${body}`;
      }
      const senderKey = sender.sessionId || callerSid || '';
      const dup = checkDeliveryDuplicate({ env, senderSid: senderKey, target: target.sessionId, action, text: body, now: ctx.now });
      if (dup.duplicate) {
        return {
          ok: true,
          action,
          duplicate: true,
          skipped: true,
          mode: 'steer',
          sessionId: target.sessionId,
          target: target.sessionId,
          targetSource: target.source,
          sender,
          message: body,
          note: 'duplicate delivery suppressed (same sender/target/action/text within window) — already delivered',
          previousAt: new Date(dup.previousAt).toISOString(),
        };
      }
      // reply / escalate intentionally skip the dispatch cost gate: a Sub's
      // completion report or a major gate escalation must reach the Lead.
      const targetStatus = service?.status ? service.status(target.sessionId) : null;
      const targetRole = targetStatus?.effective?.role || 'main';
      const plan = planBridgeMessage({ sender, targetRole, text: body, policy: ctx.policy });
      let sent = null;
      if (typeof ctx.deliver === 'function') {
        const delivered = await ctx.deliver({
          sessionId: target.sessionId,
          text: plan.text,
          steer: true,
          source: plan.source,
        });
        if (delivered && delivered.available) {
          sent = {
            ok: delivered.ok === true,
            result: delivered,
            message: plan.text,
            enveloped: isEnveloped(plan.text),
            sender,
            delivery: 'host',
            mode: delivered.mode || 'steer',
            direction: plan.direction,
            source: plan.source,
            presentation: plan.presentation,
            header: plan.header,
          };
        }
      }
      if (!sent) {
        const fallback = await sendPrompt({
          rpc, sessionId: target.sessionId, text: plan.text, steer: true, sender, plain: plan.header === false,
        });
        sent = {
          ...fallback,
          delivery: 'rpc',
          mode: fallback.mode || 'steer',
          direction: 'fallback-enveloped',
          presentation: plan.presentation,
          header: plan.header,
        };
      }
      if (sent.ok) {
        recordOutbound({
          env,
          sender,
          targetSessionId: target.sessionId,
          targetRole,
        });
        rememberDelivery({ env, key: dup.key, at: ctx.now });
        const pending = recordBridgeDelivery({ env, sender, targetSessionId: target.sessionId, targetRole, action, now: ctx.now });
        if (pending.changed && typeof ctx.onPendingChanged === 'function') {
          for (const sid of pending.touched) {
            try { ctx.onPendingChanged(sid); } catch { /* optional */ }
          }
        }
      }
      return {
        ok: sent.ok,
        action,
        sessionId: target.sessionId,
        target: target.sessionId,
        targetSource: target.source,
        sender: sent.sender,
        enveloped: sent.enveloped,
        message: sent.message,
        delivery: sent.delivery,
        mode: sent.mode || 'steer',
        direction: sent.direction,
        source: sent.source,
        presentation: sent.presentation,
        header: sent.header,
        result: sent.result,
        error: sent.ok ? undefined : resultError(sent.result),
      };
    }
    if (action === 'create') {
      const role = args.role === 'main' ? 'main' : 'sub';
      const created = await createSession({ rpc, cwd: args.cwd, preset: args.preset });
      if (!created.ok) return { ok: false, action, error: created.error, result: created.result };
      if (created.sessionId && service) {
        if (role === 'sub') service.markBridge(created.sessionId, { cwd: args.cwd || '', preset: args.preset || '', role: 'sub' });
        else service.observe({ sessionId: created.sessionId, header: { cwd: args.cwd || undefined } });
      }
      if (created.ok && created.sessionId) {
        recordCreate({ env, creator: normalizeSender(ctx.sender ?? {}), createdSessionId: created.sessionId });
      }
      return {
        ok: true,
        action,
        sessionId: created.sessionId,
        role,
        agentPreset: created.agentPreset,
        result: created.result,
      };
    }
    if (action === 'model') {
      if (!args.sessionId || !args.provider || !args.model) {
        return { ok: false, action, error: 'sessionId, provider and model are required' };
      }
      const selected = await selectModel({
        rpc,
        sessionId: args.sessionId,
        provider: args.provider,
        model: args.model,
        effort: args.effort,
      });
      return { ok: selected.ok, action, error: selected.error, result: selected.result };
    }
    if (action === 'status') {
      if (!args.sessionId) return { ok: false, action, error: 'sessionId is required' };
      const st = await getSessionStatus({ rpc, sessionId: args.sessionId });
      const identity = service?.status ? service.status(args.sessionId) : null;
      return { ok: true, action, ...st, identity };
    }
    if (action === 'wait') {
      if (!args.sessionId) return { ok: false, action, error: 'sessionId is required', exitCode: 2 };
      const timeoutSec = Number(args.timeoutSec);
      if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
        return { ok: false, action, error: 'timeoutSec is required (positive seconds)', exitCode: 2 };
      }
      const waited = await waitForSession({
        rpc,
        sessionId: args.sessionId,
        timeoutSec,
        pollSec: Number(args.pollSec) || 5,
        untilFile: args.untilFile || '',
        signal: ctx.signal,
      });
      return { ok: true, action, ...waited, exitCode: waited.done ? 0 : 3 };
    }
    if (action === 'raw') {
      let rawArgs = args.args ?? {};
      if (typeof rawArgs === 'string') rawArgs = JSON.parse(rawArgs);
      const raw = await rawCall({ rpc, method: args.method, args: rawArgs });
      return { ok: raw.ok, action, status: raw.status, json: raw.json };
    }
    if (action === 'brief') {
      if (!args.sessionId) return { ok: false, action, error: 'sessionId is required' };
      const text = await buildBrief({ rpc, sessionId: args.sessionId, options: args });
      return { ok: true, action, sessionId: args.sessionId, text };
    }
    return { ok: false, action, error: `unknown action: ${action}` };
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    return { ok: false, action, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Public entry: every dispatch result is passed through toLossless so tool
 * output never carries `undefined` / non-lossless values (fixes the
 * `returned invalid output: value is not lossless JSON` error after sends).
 */
export async function dispatchBridge(args = {}, ctx = {}) {
  return toLossless(await dispatchBridgeRaw(args, ctx));
}

export default {
  listSessions,
  readMessages,
  sendPrompt,
  createSession,
  selectModel,
  getSessionStatus,
  waitForSession,
  rawCall,
  buildBrief,
  dispatchBridge,
  checkDeliveryDuplicate,
  rememberDelivery,
  resetDeliveryDedup,
  DELIVERY_DEDUP_WINDOW_MS,
  checkDispatchGate,
  formatListText,
  formatReadText,
  textOf,
};
