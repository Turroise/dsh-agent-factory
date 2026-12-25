// v0.0.7/v0.0.8 subagent & wrap-up enforcement:
// - wait_agent is hidden/blocked for effective Main sessions when
//   policy.subagents.disableWaitAgent is true (default ON); Sub sessions are unaffected.
// - turn_resident_finish for a resident Main long turn first returns a Review Packet
//   when new tool work happened since the last check (finishReview, default ON), then
//   wraps up active descendant subagents (wrapUpSubagents, default ON) with a steer
//   notice, a grace period and finally interrupt/stop (fail-open).
// - v0.0.8: the same review/wrap-up state machine can be exposed as a host-native
//   `turnResident.registerFinishGuard` callback (normal tool result `{allow:false,...}`)
//   instead of a pre-execute denial, and PTC outer program tools (`run_code` and its
//   aliases) never count as new tool work (nested tools are counted individually).
// Fail-open boundaries: missing/optional services, failed lookups and malformed policy
// data are handled defensively (caught and logged where applicable) so they never crash
// the Host plugin. Policy fallback is deliberately protective, not fail-open: an
// unreadable/malformed policy falls back to the default subagents policy (all four
// protections ON), so wait_agent/finish may still be denied until a valid policy is
// readable. This is intentional fail-safe behavior, not an unintended block.
import { createBridgeUserMessage } from './delivery.js';
import { resolveSubagentsPolicy } from './lead.js';

export const WRAP_UP_GRACE_MS = 60_000;
export const WAIT_AGENT_DENIED_CODE = 'WAIT_AGENT_DISABLED';
export const FINISH_REVIEW_CODE = 'FINISH_REVIEW_REQUIRED';
export const WRAP_UP_NOTIFIED_CODE = 'SUBAGENT_WRAP_UP_NOTIFIED';
export const WRAP_UP_PENDING_CODE = 'SUBAGENT_WRAP_UP_PENDING';

// Outer program-execution tools whose nested tool calls are each dispatched through
// `tools/pre-execute` on their own. The outer call itself must not count as new work:
// otherwise a Review Packet denial for an inner `turn_resident_finish` would be reset
// by the enclosing `run_code` and the next finish would be denied again (PTC loop).
export const PTC_OUTER_TOOL_NAMES = Object.freeze([
  'run_code', // @deepseek-ai/dsh-tools RUN_CODE_NAME (reserved PTC program entry)
  'cua_run_code', // @deepseek-ai/dsh-cua desktop program entry
  'mcp__dsh_cua__cua_run_code', // CUA run_code name as exposed through MCP-style clients
]);

export function isPtcOuterTool(name) {
  if (typeof name !== 'string' || name === '') return false;
  if (PTC_OUTER_TOOL_NAMES.includes(name)) return true;
  // Namespaced forms of the desktop program entry (e.g. `mcp__<server>__cua_run_code`).
  return name.endsWith('__cua_run_code');
}

export const WRAP_UP_MESSAGE =
  '主代理正在收尾本轮，请立即停止开启新工作，保存当前产物并简要回报未完成项，然后结束本轮。';

export const WAIT_AGENT_DENIED_MESSAGE =
  '[wait-agent-disabled] wait_agent is disabled for Main sessions by the dsh-agent-factory setting '
  + 'subagents.disableWaitAgent (ON by default). Do not call wait_agent or poll subagent progress; '
  + 'rely on Sub/team report messages or explicit user messages instead. Sub sessions are unaffected.';

export { resolveSubagentsPolicy };

function serviceOf(ctx, key) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const value = ctx.get(key);
      if (value !== undefined && value !== null) return value;
    }
  } catch {
    /* optional service */
  }
  try {
    return ctx ? ctx[key] : undefined;
  } catch {
    return undefined;
  }
}

export function sessionIdOf(agent) {
  try {
    const session = agent && agent.session;
    if (session && typeof session.id === 'string' && session.id) return session.id;
    const header = session && session.header;
    if (header && typeof header.id === 'string' && header.id) return header.id;
  } catch {
    /* ignore */
  }
  return '';
}

export function headerOfSession(ctx, sessionId) {
  try {
    const sessions = serviceOf(ctx, 'sessions');
    const session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined;
    if (session && session.header && typeof session.header === 'object') return session.header;
  } catch {
    /* ignore */
  }
  return null;
}

export function isDescendantOf(ctx, agent, rootSessionId) {
  if (!agent || !rootSessionId) return false;
  try {
    const own = sessionIdOf(agent);
    if (!own || own === rootSessionId) return false;
    const seen = new Set([own]);
    let header = agent.session && agent.session.header;
    while (header && typeof header.parentSession === 'string' && header.parentSession !== '') {
      if (header.parentSession === rootSessionId) return true;
      if (seen.has(header.parentSession)) return false;
      seen.add(header.parentSession);
      header = headerOfSession(ctx, header.parentSession);
    }
  } catch {
    /* fail-open */
  }
  return false;
}

/** True when a turnResident status/state object describes a resident long turn. */
export function isResidentTurnStatus(status) {
  if (!status || typeof status !== 'object') return false;
  if (status.effectiveEnabled === false) return false;
  if (status.enabled === false && status.turnForced !== true && status.turnResident !== true) return false;
  if (status.turnResident === true || status.turnForced === true) return true;
  const phase = typeof status.phase === 'string' ? status.phase : '';
  return phase === 'active' || phase === 'parked' || phase === 'draining' || phase === 'finalizing';
}

export function isResidentMainTurn(status) {
  if (!status || typeof status !== 'object') return false;
  if (status.mainSession !== true) return false;
  return isResidentTurnStatus(status);
}

/**
 * Collect live subagents that belong to this Main: native descendants (parentSession
 * chain) plus bridge-created standalone Sub sessions linked to the Main in links.json
 * (effective role must be 'sub'). A linked/idle Sub is included when turnResident
 * reports a resident long turn (including mainSession=true for bridge Subs).
 */
export function collectActiveDescendants({
  ctx,
  mainAgent,
  getTurnResident,
  getIdentity,
  getLinkedSessionIds,
  getSubagentSessionIds,
} = {}) {
  const mainSid = sessionIdOf(mainAgent);
  if (!mainSid) return [];
  let agentsSvc = null;
  let list = [];
  try {
    agentsSvc = serviceOf(ctx, 'agents');
    const raw = agentsSvc && typeof agentsSvc.list === 'function' ? agentsSvc.list() : [];
    list = Array.isArray(raw) ? raw : (raw && typeof raw[Symbol.iterator] === 'function' ? [...raw] : []);
  } catch {
    list = [];
  }
  const tr = typeof getTurnResident === 'function' ? (() => { try { return getTurnResident(); } catch { return null; } })() : serviceOf(ctx, 'turnResident');
  const idSet = (value) => {
    if (value instanceof Set) return new Set([...value].filter((id) => typeof id === 'string' && id !== ''));
    if (Array.isArray(value)) return new Set(value.filter((id) => typeof id === 'string' && id !== ''));
    if (value && typeof value[Symbol.iterator] === 'function') {
      return new Set([...value].filter((id) => typeof id === 'string' && id !== ''));
    }
    return new Set();
  };
  let linkedIds = new Set();
  try {
    linkedIds = idSet(typeof getLinkedSessionIds === 'function' ? getLinkedSessionIds(mainSid) : null);
  } catch {
    linkedIds = new Set();
  }
  let registrySubIds = new Set();
  try {
    registrySubIds = idSet(typeof getSubagentSessionIds === 'function' ? getSubagentSessionIds(mainSid) : null);
  } catch {
    registrySubIds = new Set();
  }
  const agentBySid = new Map();
  let rawAgents = [];
  for (const agent of list) {
    if (!agent || agent === mainAgent) continue;
    const sid = sessionIdOf(agent);
    if (!sid) continue;
    rawAgents.push({ sid, agent });
    agentBySid.set(sid, agent);
  }
  // Registry/linked Sub sessions may be missing from agents.list (or idle); resolve
  // their live agent via agents.get when possible, otherwise keep a null agent so
  // turnResident.stop can still close them.
  const candidates = new Map(rawAgents.map((item) => [item.sid, item.agent]));
  for (const sid of new Set([...registrySubIds, ...linkedIds])) {
    if (sid === mainSid || candidates.has(sid)) continue;
    let agent = null;
    if (agentsSvc && typeof agentsSvc.get === 'function') {
      try { agent = agentsSvc.get(sid) ?? null; } catch { agent = null; }
    }
    candidates.set(sid, agent);
  }
  const found = [];
  for (const [sid, agent] of candidates) {
    if (sid === mainSid) continue;
    let identity = null;
    try {
      identity = typeof getIdentity === 'function' && agent ? getIdentity(agent) : null;
    } catch {
      identity = null;
    }
    if (!identity && linkedIds.has(sid) && registrySubIds.has(sid)) identity = { role: 'sub' };
    // A Main session is never wrapped up as a subagent.
    if (identity && identity.role === 'main') continue;
    const nativeDescendant = agent ? isDescendantOf(ctx, agent, mainSid) : false;
    const linkedSub = linkedIds.has(sid) && Boolean(identity) && identity.role === 'sub';
    // Standalone Subs are only wrapped up when links.json associates them with this
    // Main; a registry createdBy=dsh-bridge entry alone must not stop another task's Sub.
    if (!nativeDescendant && !linkedSub) continue;
    let trStatus = null;
    if (tr) {
      try {
        if (typeof tr.status === 'function') trStatus = tr.status(sid);
        else if (typeof tr.state === 'function') trStatus = tr.state(sid);
      } catch {
        trStatus = null;
      }
    }
    const isTrActive = isResidentTurnStatus(trStatus);
    const running = Boolean(agent) && agent.status === 'running';
    if (!running && !isTrActive) continue;
    found.push({
      sessionId: sid,
      kind: isTrActive ? 'turn-resident' : 'native',
      status: running ? 'running' : (typeof trStatus?.phase === 'string' ? trStatus.phase : 'active'),
      agent,
    });
  }
  found.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  return found;
}

function eventsOf(agent) {
  try {
    const session = agent && agent.session;
    if (!session) return null;
    for (const key of ['snapshotEvents', 'ownEvents']) {
      if (typeof session[key] === 'function') {
        const value = session[key]();
        if (Array.isArray(value)) return value;
      }
    }
    if (Array.isArray(session.events)) return session.events;
  } catch {
    /* ignore */
  }
  return null;
}

function textOfMessage(value, depth = 0) {
  if (value === null || value === undefined || depth > 4) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => textOfMessage(item, depth + 1)).filter(Boolean).join('\n');
  if (typeof value !== 'object') return '';
  if (typeof value.text === 'string') return value.text;
  if (Array.isArray(value.content)) {
    return value.content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object') {
          if (typeof block.text === 'string') return block.text;
          if (typeof block.content === 'string') return block.content;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (value.message !== undefined) return textOfMessage(value.message, depth + 1);
  if (value.data !== undefined) return textOfMessage(value.data, depth + 1);
  return '';
}

function lastTurnStartIndex(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i] && events[i].type === 'turn/start') return i;
  }
  return -1;
}

/** Extract the original user request for the current/last turn from session events. */
export function extractCurrentTurnRequest(agent, turnState) {
  const events = eventsOf(agent);
  if (!events) {
    return { available: false, turn: turnState && turnState.turn != null ? turnState.turn : null, text: '' };
  }
  const start = lastTurnStartIndex(events);
  let turn = turnState && turnState.turn != null ? turnState.turn : null;
  if (turn === null && start >= 0 && events[start] && events[start].data && events[start].data.turn != null) {
    turn = events[start].data.turn;
  }
  const from = start >= 0 ? start + 1 : 0;
  let text = '';
  for (let i = from; i < events.length; i += 1) {
    const event = events[i];
    if (!event || event.type !== 'user/message') continue;
    const source = event.data && typeof event.data === 'object' ? event.data.source : undefined;
    if (source && typeof source === 'object' && ['runtime-context', 'system'].includes(source.kind)) continue;
    const candidate = textOfMessage(event.data).trim();
    if (candidate) {
      text = candidate;
      break;
    }
  }
  return { available: true, turn, text };
}

export function extractTodos(agent) {
  const events = eventsOf(agent);
  if (!events) return { available: false, todos: null, text: 'unavailable (session event history is not readable)' };
  const start = lastTurnStartIndex(events);
  const from = start >= 0 ? start + 1 : 0;
  let todos = null;
  for (let i = events.length - 1; i >= from; i -= 1) {
    const event = events[i];
    if (event && event.type === 'todo/write' && event.data && Array.isArray(event.data.todos)) {
      todos = event.data.todos;
      break;
    }
  }
  if (todos === null) return { available: true, todos: null, text: 'No todo_write list recorded for this turn (not maintained or unavailable).' };
  if (todos.length === 0) return { available: true, todos, text: 'Todo list is empty (cleared).' };
  const lines = todos.slice(0, 60).map((item, index) => {
    if (!item || typeof item !== 'object') return `${index + 1}. [unknown] ${String(item)}`;
    return `${index + 1}. [${item.status ?? 'unknown'}] ${typeof item.content === 'string' ? item.content : JSON.stringify(item.content ?? '')}`;
  });
  if (todos.length > lines.length) lines.push(`... (${todos.length - lines.length} more todo items)`);
  return { available: true, todos, text: lines.join('\n') };
}

export function formatTimelineState(state) {
  if (!state || typeof state !== 'object') return 'unavailable (timeline state not readable)';
  const trees = Array.isArray(state.trees) ? state.trees : [];
  if (trees.length === 0) return 'No timeline trees (not planned yet).';
  const lines = [];
  const activeId = state.activeTreeId;
  for (const tree of trees.slice(0, 20)) {
    if (!tree || typeof tree !== 'object') continue;
    const mark = tree.id === activeId ? ' (active tree)' : '';
    lines.push(`- Tree "${tree.title ?? 'untitled'}" [${tree.id ?? 'unknown'}]${mark}`);
    const tasks = Array.isArray(tree.tasks) ? tree.tasks : [];
    const unfinished = tasks.filter((task) => task && task.status !== 'done' && task.status !== 'retired');
    if (unfinished.length === 0) lines.push('  (no unfinished tasks)');
    for (const task of unfinished.slice(0, 40)) {
      lines.push(`  - [${task.status ?? 'unknown'}] ${task.title ?? 'untitled'} (${task.id ?? 'unknown'})`);
    }
    if (unfinished.length > 40) lines.push(`  ... (${unfinished.length - 40} more unfinished tasks)`);
  }
  return lines.length > 0 ? lines.join('\n') : 'No timeline trees.';
}

export function readTimeline(agent, getTimeline) {
  let timeline = null;
  try {
    timeline = typeof getTimeline === 'function' ? getTimeline() : null;
  } catch {
    timeline = null;
  }
  if (!timeline || typeof timeline.stateOf !== 'function') {
    return { available: false, state: null, text: 'unavailable (timeline service not available)' };
  }
  try {
    const state = timeline.stateOf(agent.session);
    return { available: true, state, text: formatTimelineState(state) };
  } catch {
    return { available: true, state: null, text: 'unavailable (timeline state read failed)' };
  }
}

function describeActive(active) {
  if (!Array.isArray(active) || active.length === 0) return 'No active descendant subagents.';
  return active.map((item) => `- ${item.kind} ${item.sessionId} (status: ${item.status})`).join('\n');
}

/**
 * Build the Review Packet text returned when a Main resident turn calls
 * turn_resident_finish after new tool work since the last check.
 */
export function buildReviewPacket({
  ctx,
  agent,
  turnState,
  getTimeline,
  getTurnResident,
  getIdentity,
  getLinkedSessionIds,
  getSubagentSessionIds,
  active,
  now,
} = {}) {
  const request = extractCurrentTurnRequest(agent, turnState);
  const todos = extractTodos(agent);
  const timeline = readTimeline(agent, () => (typeof getTimeline === 'function' ? getTimeline() : serviceOf(ctx, 'timeline')));
  const activeList = Array.isArray(active)
    ? active
    : collectActiveDescendants({
      ctx,
      mainAgent: agent,
      getTurnResident,
      getIdentity,
      getLinkedSessionIds,
      getSubagentSessionIds,
    });
  const turn = request.turn ?? (turnState && turnState.turn != null ? turnState.turn : 'unknown');
  const lines = [];
  lines.push(`Pre-finish check — Review Packet: finish review for resident Main turn ${turn}.`);
  lines.push('This is the pre-finish check for a resident Main turn. The turn has NOT ended yet; this check does not consume a turn.');
  lines.push('');
  lines.push('1. Original user request for this turn:');
  lines.push(
    request.available
      ? (request.text || '(no user message found for the current turn)')
      : 'unavailable (session event history is not readable)',
  );
  lines.push('');
  lines.push('2. Current todo list:');
  lines.push(todos.text);
  lines.push('');
  lines.push('3. Timeline (unfinished items):');
  lines.push(timeline.text);
  lines.push('');
  lines.push('4. Active subagent sessions:');
  lines.push(describeActive(activeList));
  lines.push('');
  lines.push('5. Check before finishing:');
  lines.push('- Check the original user request, todo list, timeline and active subagents above; verify every requirement is complete and backed by evidence.');
  lines.push('- Reconcile the todo list and timeline (use todo_write/timeline to plan or update); finish or explicitly report unfinished items.');
  lines.push('- Check active subagents; if their work is still running, wait for their reports or wrap them up.');
  lines.push('- If anything is incomplete: continue internal rounds now, finish the work, and then call turn_resident_finish again.');
  lines.push('- If everything is complete, or a genuine outcome=gate escalation is needed: call turn_resident_finish again; a repeat call with no new tool work is allowed.');
  return {
    text: lines.join('\n'),
    request,
    todos,
    timeline,
    active: activeList.map((item) => ({ sessionId: item.sessionId, kind: item.kind, status: item.status })),
  };
}

function deny(reason, info) {
  return { kind: 'deny', reason, info };
}

function safeLog(log, message) {
  try {
    if (typeof log === 'function') log(message);
  } catch {
    /* optional */
  }
}

/**
 * Create the combined wait_agent + turn_resident_finish policy guard.
 * Returns { preExecute, guard, dispose, reset, getState }.
 */
export function createToolPolicyGuard({
  ctx,
  getPolicy,
  getIdentity,
  getLinkedSessionIds,
  getSubagentSessionIds,
  getTurnResident,
  getTimeline,
  isHostFinishGuardActive,
  log,
  now = () => Date.now(),
  graceMs = WRAP_UP_GRACE_MS,
} = {}) {
  const states = new Map();
  const turnResident = () => {
    try {
      if (typeof getTurnResident === 'function') {
        const svc = getTurnResident();
        if (svc) return svc;
      }
    } catch {
      /* fall through */
    }
    return serviceOf(ctx, 'turnResident');
  };
  const timeline = () => {
    try {
      if (typeof getTimeline === 'function') {
        const svc = getTimeline();
        if (svc) return svc;
      }
    } catch {
      /* fall through */
    }
    return serviceOf(ctx, 'timeline');
  };
  const readPolicy = () => {
    try {
      const raw = typeof getPolicy === 'function' ? getPolicy() : null;
      return resolveSubagentsPolicy(raw ?? {});
    } catch {
      return resolveSubagentsPolicy({});
    }
  };
  const readIdentity = (agent, sid) => {
    try {
      return typeof getIdentity === 'function' ? getIdentity(agent, sid) : null;
    } catch {
      return null;
    }
  };
  const stateFor = (sid) => {
    let state = states.get(sid);
    if (!state) {
      state = { needsReview: true, notified: new Map() };
      states.set(sid, state);
    }
    return state;
  };
  const reset = (sid) => {
    states.delete(sid);
  };

  function turnStatusFor(sid) {
    const tr = turnResident();
    if (!tr) return null;
    try {
      if (typeof tr.status === 'function') return tr.status(sid);
      if (typeof tr.state === 'function') return tr.state(sid);
    } catch {
      return null;
    }
    return null;
  }

  function activeDescendants(mainAgent) {
    return collectActiveDescendants({
      ctx,
      mainAgent,
      getTurnResident: turnResident,
      getIdentity,
      getLinkedSessionIds,
      getSubagentSessionIds,
    });
  }

  function deliverWrapUp(item) {
    try {
      const message = createBridgeUserMessage({
        text: WRAP_UP_MESSAGE,
        source: { kind: 'user', form: 'user' },
      });
      if (item.agent && typeof item.agent.steer === 'function') {
        item.agent.steer(message);
        return true;
      }
      if (item.agent && typeof item.agent.followup === 'function') {
        item.agent.followup(message);
        return true;
      }
    } catch (error) {
      safeLog(log, `wrap-up notify failed for ${item.sessionId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return false;
  }

  function forceClose(item, mainAgent) {
    try {
      const short = item.sessionId.slice(0, 8);
      const acceptedOf = (result) => {
        if (result && typeof result === 'object') return result.accepted === true;
        return result !== false;
      };
      const reasonOf = (result) => {
        if (result && typeof result === 'object' && typeof result.reason === 'string') return result.reason;
        return result === false ? 'declined' : 'unknown';
      };
      if (item.kind === 'turn-resident') {
        const tr = turnResident();
        if (tr && typeof tr.stop === 'function') {
          let result;
          let threw = false;
          try {
            result = tr.stop(item.sessionId, 'force');
          } catch (error) {
            threw = true;
            safeLog(log, `turnResident.stop(force) threw for ${short}: ${error instanceof Error ? error.message : String(error)}`);
          }
          if (!threw && acceptedOf(result)) {
            const after = turnStatusFor(item.sessionId);
            if (!after || !isResidentTurnStatus(after)) return 'turnResident.stop(force)';
            // Accepted but the resident turn is still active: re-issue force once.
            let retry;
            let retryThrew = false;
            try {
              retry = tr.stop(item.sessionId, 'force');
            } catch (error) {
              retryThrew = true;
              safeLog(log, `turnResident.stop(force) retry threw for ${short}: ${error instanceof Error ? error.message : String(error)}`);
            }
            if (!retryThrew && acceptedOf(retry)) {
              const afterRetry = turnStatusFor(item.sessionId);
              if (!afterRetry || !isResidentTurnStatus(afterRetry)) return 'turnResident.stop(force)';
              safeLog(log, `turnResident.stop(force) accepted but session ${short} still active (phase=${afterRetry.phase ?? 'unknown'}); falling back to native interrupt`);
            } else if (!retryThrew) {
              safeLog(log, `turnResident.stop(force) retry not accepted for ${short}: ${reasonOf(retry)}; falling back to native interrupt`);
            }
          } else if (!threw) {
            safeLog(log, `turnResident.stop(force) not accepted for ${short}: ${reasonOf(result)}; falling back to native interrupt`);
          }
        }
      }
      const subagents = serviceOf(ctx, 'subagents');
      if (subagents && typeof subagents.interrupt === 'function') {
        try {
          subagents.interrupt(item.sessionId, { kind: 'ancestor', agent: mainAgent });
          return 'subagents.interrupt';
        } catch (error) {
          safeLog(log, `wrap-up force close failed for ${short} (native interrupt): ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error) {
      safeLog(log, `wrap-up force close failed for ${item.sessionId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return '';
  }

  function describeItems(items) {
    return items.map((item) => `${item.kind}:${item.sessionId}`).join(', ');
  }

  function waitDenial() {
    return deny(WAIT_AGENT_DENIED_MESSAGE, { name: 'WaitAgentDisabledError', code: WAIT_AGENT_DENIED_CODE });
  }

  /**
   * Shared finish review / wrap-up state machine.
   * Returns null when finishing is allowed, otherwise a decision:
   *   { code, message, retryAfterMs, info: {name, code, ...}, review? }
   * Used by preExecute (deny reason/info) and finishGuard (host-native result).
   */
  function evaluateFinish(agent, sid, pol, turnState, extra = {}) {
    const nowMs = now();
    const state = stateFor(sid);
    const effectiveTurnState = turnState && typeof turnState === 'object' && extra.turn != null && turnState.turn == null
      ? { ...turnState, turn: extra.turn }
      : turnState;
    if (pol.finishReview && state.needsReview) {
      const packet = buildReviewPacket({
        ctx,
        agent,
        turnState: effectiveTurnState,
        getTimeline: timeline,
        getTurnResident: turnResident,
        getIdentity,
        getLinkedSessionIds,
        getSubagentSessionIds,
        now: nowMs,
      });
      state.needsReview = false;
      const turn = packet.request.turn ?? (effectiveTurnState && effectiveTurnState.turn != null ? effectiveTurnState.turn : null);
      return {
        code: FINISH_REVIEW_CODE,
        message: packet.text,
        retryAfterMs: 0,
        review: { turn, activeSubagents: packet.active },
        info: {
          name: 'FinishReviewRequired',
          code: FINISH_REVIEW_CODE,
          turn,
          packet: packet.text,
          activeSubagents: packet.active,
          retryAfterMs: 0,
        },
      };
    }
    if (pol.wrapUpSubagents) {
      const active = activeDescendants(agent);
      if (active.length > 0) {
        const activeIds = new Set(active.map((item) => item.sessionId));
        for (const key of [...state.notified.keys()]) {
          if (!activeIds.has(key)) state.notified.delete(key);
        }
        const newlyNotified = [];
        for (const item of active) {
          if (state.notified.has(item.sessionId)) continue;
          deliverWrapUp(item);
          state.notified.set(item.sessionId, nowMs);
          newlyNotified.push(item);
        }
        const remainingGraceMs = (items) => {
          let max = 0;
          for (const item of items) {
            const notifiedAt = state.notified.get(item.sessionId);
            if (typeof notifiedAt !== 'number') continue;
            const remaining = notifiedAt + graceMs - nowMs;
            if (remaining > max) max = remaining;
          }
          return Math.max(0, Math.ceil(max));
        };
        if (newlyNotified.length > 0) {
          const retryAfterMs = remainingGraceMs(active);
          return {
            code: WRAP_UP_NOTIFIED_CODE,
            message: `[wrap-up] Finish deferred: notified active subagent(s) to wrap up: ${describeItems(newlyNotified)}. `
              + `Still active: ${describeItems(active)}. Wait for their reports/end of turn (grace ${Math.round(graceMs / 1000)}s), then call turn_resident_finish again.`,
            retryAfterMs,
            info: {
              name: 'SubagentWrapUpNotified',
              code: WRAP_UP_NOTIFIED_CODE,
              notified: newlyNotified.map((item) => item.sessionId),
              active: active.map((item) => item.sessionId),
              graceMs,
              retryAfterMs,
            },
          };
        }
        const waiting = active.filter((item) => nowMs - state.notified.get(item.sessionId) < graceMs);
        if (waiting.length > 0) {
          const retryAfterMs = remainingGraceMs(waiting);
          const details = active
            .map((item) => `${item.sessionId} (${Math.max(0, Math.round((nowMs - state.notified.get(item.sessionId)) / 1000))}s/${Math.round(graceMs / 1000)}s)`)
            .join(', ');
          return {
            code: WRAP_UP_PENDING_CODE,
            message: `[wrap-up] Still waiting for active subagent(s) to finish: ${details}. `
              + 'Wait for their reports or end of turns, then call turn_resident_finish again.',
            retryAfterMs,
            info: {
              name: 'SubagentWrapUpPending',
              code: WRAP_UP_PENDING_CODE,
              active: active.map((item) => item.sessionId),
              graceMs,
              retryAfterMs,
            },
          };
        }
        // Grace exceeded: force close every remaining active descendant, then allow (fail-open).
        const closed = [];
        for (const item of active) {
          const how = forceClose(item, agent);
          closed.push({ sessionId: item.sessionId, kind: item.kind, how });
        }
        safeLog(log, `wrap-up grace exceeded; force-closed active subagents: ${JSON.stringify(closed)}`);
        reset(sid);
        return null;
      }
    }
    reset(sid);
    return null;
  }

  function hostFinishGuardActive() {
    try {
      return typeof isHostFinishGuardActive === 'function' && isHostFinishGuardActive() === true;
    } catch {
      return false;
    }
  }

  /**
   * Host-native turnResident.registerFinishGuard callback.
   * Only effective Main sessions with a resident Main turn are subject to review/wrap-up;
   * Sub, standby, non-resident and unknown sessions always return { allow: true }.
   * Fail-open: any unexpected error returns { allow: true }.
   */
  function finishGuard(payload) {
    try {
      const p = payload && typeof payload === 'object' ? payload : {};
      let agent = p.agent && typeof p.agent === 'object' ? p.agent : null;
      const sid = typeof p.sessionId === 'string' && p.sessionId !== ''
        ? p.sessionId
        : (agent ? sessionIdOf(agent) : '');
      if (!sid) return { allow: true };
      if (!agent) {
        try {
          const agentsSvc = serviceOf(ctx, 'agents');
          agent = agentsSvc && typeof agentsSvc.get === 'function' ? (agentsSvc.get(sid) ?? null) : null;
        } catch {
          agent = null;
        }
      }
      const identity = readIdentity(agent, sid);
      if (!identity || identity.role !== 'main') return { allow: true };
      const turnState = turnStatusFor(sid);
      if (!isResidentMainTurn(turnState)) return { allow: true };
      const pol = readPolicy();
      if (!pol.finishReview && !pol.wrapUpSubagents) {
        reset(sid);
        return { allow: true };
      }
      const decision = evaluateFinish(agent, sid, pol, turnState, { turn: p.turn });
      if (!decision) return { allow: true };
      const result = {
        allow: false,
        code: decision.code,
        message: decision.message,
        retryAfterMs: decision.retryAfterMs,
      };
      if (decision.review !== undefined) result.review = decision.review;
      return result;
    } catch (error) {
      safeLog(log, `finish guard failed-open: ${error instanceof Error ? error.message : String(error)}`);
      return { allow: true };
    }
  }

  function markProgress(sid) {
    try {
      const state = states.get(sid);
      if (state) state.needsReview = true;
    } catch {
      /* ignore */
    }
  }

  async function nextOf(next) {
    return typeof next === 'function' ? next() : { kind: 'allow' };
  }

  async function preExecute(exec, next) {
    try {
      const tool = exec && exec.name;
      const agent = exec && exec.agent;
      if (typeof tool !== 'string' || tool === '' || !agent) return nextOf(next);
      const identity = readIdentity(agent);
      if (!identity || identity.role !== 'main') return nextOf(next);
      const sid = sessionIdOf(agent);
      if (!sid) return nextOf(next);
      const pol = readPolicy();
      if (tool === 'wait_agent') {
        if (pol.disableWaitAgent) return waitDenial();
        const result = await nextOf(next);
        if (!(result && result.kind === 'deny')) markProgress(sid);
        return result;
      }
      if (tool === 'turn_resident_finish') {
        const turnState = turnStatusFor(sid);
        if (!isResidentMainTurn(turnState)) return nextOf(next);
        // A host-native finish guard validates inside the single finish call as a normal
        // tool result; pre-execute must not deny (or consume review state) in that mode.
        if (hostFinishGuardActive()) return nextOf(next);
        if (pol.finishReview || pol.wrapUpSubagents) {
          const decision = evaluateFinish(agent, sid, pol, turnState);
          if (decision) return deny(decision.message, decision.info);
        } else {
          reset(sid);
        }
        return nextOf(next);
      }
      if (isPtcOuterTool(tool)) return nextOf(next);
      const result = await nextOf(next);
      if (!(result && result.kind === 'deny')) markProgress(sid);
      return result;
    } catch (error) {
      safeLog(log, `tool policy guard failed-open: ${error instanceof Error ? error.message : String(error)}`);
      return nextOf(next);
    }
  }

  function guard(exec) {
    try {
      if (!exec || exec.name !== 'wait_agent') return undefined;
      const identity = readIdentity(exec.agent);
      if (!identity || identity.role !== 'main') return undefined;
      const pol = readPolicy();
      if (!pol.disableWaitAgent) return undefined;
      return { reason: WAIT_AGENT_DENIED_MESSAGE, info: { name: 'WaitAgentDisabledError', code: WAIT_AGENT_DENIED_CODE } };
    } catch {
      return undefined;
    }
  }

  function dispose(sid) {
    if (typeof sid === 'string') states.delete(sid);
    else states.clear();
  }

  return {
    preExecute,
    guard,
    finishGuard,
    dispose,
    reset,
    getState: (sid) => {
      const state = states.get(sid);
      return state ? { needsReview: state.needsReview, notified: [...state.notified.entries()] } : null;
    },
  };
}

export default {
  WRAP_UP_GRACE_MS,
  WAIT_AGENT_DENIED_CODE,
  FINISH_REVIEW_CODE,
  WRAP_UP_NOTIFIED_CODE,
  WRAP_UP_PENDING_CODE,
  WRAP_UP_MESSAGE,
  WAIT_AGENT_DENIED_MESSAGE,
  PTC_OUTER_TOOL_NAMES,
  isPtcOuterTool,
  resolveSubagentsPolicy,
  sessionIdOf,
  isDescendantOf,
  isResidentTurnStatus,
  isResidentMainTurn,
  collectActiveDescendants,
  extractCurrentTurnRequest,
  extractTodos,
  formatTimelineState,
  readTimeline,
  buildReviewPacket,
  createToolPolicyGuard,
};
