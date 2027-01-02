// lib/routes.js — loopback-guarded HTTP routes mounted on DSH `webServer`.
// Each path is registered once and dispatches by HTTP method (DSH 0.4 rejects duplicate exact paths).
import * as policyMod from './policy.js';
import * as gateMod from './gate.js';
import * as pendingBridgeMod from './pending-bridge.js';
import { dispatchBridge } from './bridge.js';
import { senderFromEffective, externalSender } from './message.js';
import { safeGet } from './host-utils.js';
import {
  resolveDelegationPolicy,
  effectiveBlockedTools,
  DEFAULT_BLOCKED_TOOLS,
  PROTECTED_TOOL_NAMES,
} from './delegation.js';

const LOCAL_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

function sendJson(res, status, payload) {
  try {
    if (res.headersSent === true) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    /* socket may be gone */
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        reject(new Error('body too large'));
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) resolve(parsed);
        else reject(new Error('body must be a JSON object'));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', (error) => reject(error));
  });
}

function readGuard(req) {
  const host = String(req?.headers?.host ?? '').trim().toLowerCase();
  if (!LOCAL_HOST.test(host)) return false;
  const origin = typeof req?.headers?.origin === 'string' ? req.headers.origin.trim().toLowerCase() : '';
  if (origin === 'null') return false;
  if (origin === '') return true;
  try {
    return new URL(origin).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function writeGuard(req) {
  if (!readGuard(req)) return false;
  const header = req?.headers?.['x-dsh-agent-identity'];
  return typeof header === 'string' && header !== '';
}

export function mountRoutes({
  ctx,
  ready,
  env,
  home,
  service,
  currentPolicy,
  reloadPolicy,
  ensureObserved,
  subagentsPolicyOf,
  listWorkspaces,
  getRpc,
  resolveSessionRoute,
  hostDelivery,
  onPendingChanged,
  logWarn,
}) {
  const routeDisposers = [];

  const mount = (scope) => {
    const server = safeGet(scope, 'webServer');
    if (!server || typeof server.register !== 'function') return;
    const guard = (handler) => (req, res) => {
      try {
        const answer = handler(req, res);
        if (answer && typeof answer.then === 'function') {
          return answer.then(undefined, (error) => {
            sendJson(res, 500, { status: 'error', error: error instanceof Error ? error.message : String(error) });
          });
        }
      } catch (error) {
        sendJson(res, 500, { status: 'error', error: error instanceof Error ? error.message : String(error) });
      }
      return undefined;
    };
    const routes = [
      ['/agent-identity/session', 'GET', guard(async (req, res) => {
        if (!readGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        const sid = url.searchParams.get('sessionId');
        if (!sid) return sendJson(res, 400, { status: 'error', error: 'sessionId is required' });
        const status = service.status(sid) ?? await ensureObserved(sid);
        if (!status) return sendJson(res, 404, { status: 'error', error: 'session not found', sessionId: sid });
        return sendJson(res, 200, status);
      })],
      ['/agent-identity/session/override', 'POST', guard(async (req, res) => {
        if (!writeGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          return sendJson(res, 400, { status: 'error', error: error.message });
        }
        const sid = body.sessionId;
        if (typeof sid !== 'string' || sid === '') return sendJson(res, 400, { status: 'error', error: 'sessionId is required' });
        if (!service.status(sid)) await ensureObserved(sid);
        const patch = {};
        for (const key of ['role', 'level', 'name', 'identity']) {
          if (body[key] !== undefined) patch[key] = body[key];
        }
        if (body.clear === true) patch.clear = true;
        try {
          const status = service.override(sid, patch, { by: 'ui' });
          return sendJson(res, 200, status);
        } catch (error) {
          return sendJson(res, 400, { status: 'error', error: error instanceof Error ? error.message : String(error) });
        }
      })],
      ['/agent-identity/policy', 'GET', guard(async (req, res) => {
        if (!readGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        return sendJson(res, 200, { ok: true, policy: currentPolicy() });
      })],
      ['/agent-identity/policy', 'POST', guard(async (req, res) => {
        if (!writeGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          return sendJson(res, 400, { status: 'error', error: error.message });
        }
        if (body.action === 'get') return sendJson(res, 200, { ok: true, policy: currentPolicy() });
        if (!body.patch || typeof body.patch !== 'object') return sendJson(res, 400, { status: 'error', error: 'patch object is required' });
        try {
          policyMod.updatePolicy({ home, env, patch: body.patch });
          reloadPolicy();
          service.refresh();
          return sendJson(res, 200, { ok: true, policy: currentPolicy() });
        } catch (error) {
          return sendJson(res, 400, { status: 'error', error: error instanceof Error ? error.message : String(error) });
        }
      })],
      ['/agent-identity/workspaces', 'GET', guard(async (req, res) => {
        if (!readGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        const workspaces = await listWorkspaces();
        return sendJson(res, 200, { ok: true, workspaces: workspaces.map((item) => item.path) });
      })],
      ['/agent-identity/settings', 'GET', guard(async (req, res) => {
        if (!readGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        const pol = currentPolicy();
        const del = resolveDelegationPolicy(pol);
        const workspaces = await listWorkspaces();
        const leadCfg = pol?.identity?.lead ?? {};
        return sendJson(res, 200, {
          ok: true,
          policy: pol,
          blockedTools: effectiveBlockedTools(pol),
          defaultBlockedTools: [...DEFAULT_BLOCKED_TOOLS],
          protectedTools: [...PROTECTED_TOOL_NAMES],
          workspaces,
          effective: {
            strict: del.strict,
            strictWorkspaces: del.strictWorkspaces,
            advisorOnly: del.advisorOnly,
            charterEnabled: leadCfg.charterEnabled !== undefined ? leadCfg.charterEnabled : leadCfg.enabled !== false,
            toastWarnings: pol?.identity?.toastWarnings !== false,
            gateEnabled: pol?.gate?.enabled !== false,
            messageHeaders: {
              main: pol?.identity?.messageHeaders?.main !== false,
              sub: pol?.identity?.messageHeaders?.sub !== false,
            },
            subFeedbackStyle: pol?.identity?.subFeedbackStyle === 'bubble' ? 'bubble' : 'request',
            interactionMode: pol?.identity?.interactionMode === 'bidirectional' ? 'bidirectional' : 'monitoring',
            subagentAutonomousTesting: pol?.identity?.subagentAutonomousTesting !== false,
            subagents: subagentsPolicyOf(pol),
          },
        });
      })],
      ['/agent-identity/bridge/create', 'POST', guard(async (req, res) => {
        if (!writeGuard(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        await ready;
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          return sendJson(res, 400, { ok: false, action: 'create', error: error.message });
        }
        const fromSession = typeof body.fromSession === 'string' ? body.fromSession : '';
        let sender = externalSender(body.fromName, fromSession);
        if (fromSession) {
          const status = service.status(fromSession);
          if (status) sender = senderFromEffective(status.effective, fromSession);
        }
        const result = await dispatchBridge({
          action: 'create',
          cwd: body.cwd,
          workspaceId: body.workspaceId,
          preset: body.preset,
          role: body.role,
        }, {
          rpc: getRpc().rpc,
          service,
          policy: currentPolicy(),
          gate: gateMod,
          env,
          sender,
        });
        return sendJson(res, 200, result);
      })],
      ['/agent-identity/bridge/send', 'POST', guard(async (req, res) => {
        if (!writeGuard(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        await ready;
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          return sendJson(res, 400, { ok: false, action: 'send', error: error.message });
        }
        const action = body.action === 'reply' || body.action === 'escalate' ? body.action : 'send';
        const fromSession = typeof body.fromSession === 'string' ? body.fromSession : '';
        let sender = externalSender(body.fromName, fromSession);
        if (fromSession) {
          let status = service.status(fromSession);
          if (!status) await ensureObserved(fromSession);
          status = status ?? service.status(fromSession);
          if (status) sender = senderFromEffective(status.effective, fromSession);
        }
        const result = await dispatchBridge({
          action,
          sessionId: body.sessionId,
          text: body.text,
          steer: true,
          force: body.force === true,
          provider: body.provider,
          model: body.model,
        }, {
          rpc: getRpc().rpc,
          service,
          policy: currentPolicy(),
          gate: gateMod,
          env,
          sender,
          resolveRoute: resolveSessionRoute,
          deliver: hostDelivery,
          onPendingChanged,
          now: Date.now(),
        });
        return sendJson(res, 200, result);
      })],
      ['/agent-identity/bridge/pending', 'GET', guard(async (req, res) => {
        if (!readGuard(req)) return sendJson(res, 403, { status: 'error', error: 'forbidden' });
        await ready;
        const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        const sid = url.searchParams.get('sessionId');
        if (sid) {
          return sendJson(res, 200, { ok: true, sessionId: sid, pending: pendingBridgeMod.getPending({ env, sessionId: sid }) });
        }
        return sendJson(res, 200, { ok: true, pending: pendingBridgeMod.listPending({ env }) });
      })],
      ['/agent-identity/bridge/pending/clear', 'POST', guard(async (req, res) => {
        if (!writeGuard(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        await ready;
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: error.message });
        }
        if (typeof body.sessionId === 'string' && body.sessionId !== '') {
          const result = pendingBridgeMod.clearPending({ env, sessionId: body.sessionId });
          if (result.changed) onPendingChanged(body.sessionId);
          return sendJson(res, 200, { ok: true, sessionId: body.sessionId, cleared: result.changed ? 1 : 0 });
        }
        const result = pendingBridgeMod.clearAllPending({ env });
        return sendJson(res, 200, { ok: true, cleared: result.cleared });
      })],
    ];
    const routesByPath = new Map();
    for (const [routePath, method, handler] of routes) {
      if (!routesByPath.has(routePath)) routesByPath.set(routePath, {});
      routesByPath.get(routePath)[method] = handler;
    }
    for (const [routePath, methods] of routesByPath) {
      try {
        const wrapped = (req, res) => {
          const actual = String(req?.method ?? 'GET').toUpperCase();
          const method = actual === 'HEAD' && typeof methods.GET === 'function' ? 'GET' : actual;
          const handler = methods[method];
          if (typeof handler !== 'function') {
            return sendJson(res, 405, { status: 'error', error: 'method not allowed' });
          }
          return handler(req, res);
        };
        const dispose = server.register({ kind: 'exact', path: routePath, handler: wrapped });
        if (typeof dispose === 'function') routeDisposers.push(dispose);
      } catch (error) {
        logWarn(`route ${routePath} registration failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  try {
    if (typeof ctx.inject === 'function') {
      const unmount = ctx.inject(['webServer'], mount);
      if (typeof unmount === 'function') routeDisposers.push(unmount);
    } else {
      mount(ctx);
    }
  } catch (error) {
    logWarn(`webServer injection failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  return () => {
    for (const dispose of routeDisposers.reverse()) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* ignore */
      }
    }
    routeDisposers.length = 0;
  };
}

export default { mountRoutes };
