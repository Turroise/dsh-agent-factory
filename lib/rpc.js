// DSH Web local RPC client. Reads the one-time launch URL from dsh-web.url for the origin/cookie.
// Never prints the token or cookie.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function resolveUrlCandidates(env = process.env) {
  const dshHome = env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const candidates = [
    env.DSH_WEB_URL_FILE,
    path.join(dshHome, 'run', 'dsh-web.url'),
    path.join(os.homedir(), '.dsh', 'run', 'dsh-web.url'),
  ].filter((value) => typeof value === 'string' && value !== '');
  return [...new Set(candidates)];
}

export function resolveUrlFile(env = process.env) {
  const candidates = resolveUrlCandidates(env);
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0] || null;
}

export const SESSION_ADDR = (sessionId) => ({ kind: 'session', sessionId });

export function createRpc({ env = process.env, urlFile, fetchImpl, timeoutMs } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  // A single RPC must never hang the CLI forever (e.g. an overloaded Host).
  // DSH_RPC_TIMEOUT_MS=0 disables the default; callers may override per call.
  const configured = timeoutMs ?? env.DSH_RPC_TIMEOUT_MS;
  const parsed = configured === undefined || configured === '' ? 30000 : Number(configured);
  const defaultTimeoutMs = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  let launchUrl = null;
  let origin = null;
  let cookieValue = null;

  function ensureLaunch() {
    if (launchUrl !== null) return;
    const file = urlFile || resolveUrlFile(env);
    if (!file || !fs.existsSync(file)) {
      throw new Error('dsh-web.url not found; is dsh web running?');
    }
    launchUrl = fs.readFileSync(file, 'utf8').trim();
    if (launchUrl === '') throw new Error('dsh-web.url is empty');
    origin = new URL(launchUrl).origin;
  }

  async function cookie(signal) {
    ensureLaunch();
    if (cookieValue !== null) return cookieValue;
    const response = await doFetch(launchUrl, { redirect: 'manual', signal });
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];
    cookieValue = setCookies.map((line) => line.split(';')[0]).join('; ');
    if (cookieValue === '') throw new Error(`no auth cookie (status ${response.status})`);
    return cookieValue;
  }

  async function rpc(method, args = {}, options = {}) {
    ensureLaunch();
    const callTimeout = options.timeoutMs === undefined
      ? defaultTimeoutMs
      : (Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 0);
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else options.signal.addEventListener('abort', abortFromCaller, { once: true });
    }
    let timer;
    if (callTimeout > 0) {
      timer = setTimeout(() => controller.abort(new Error(`rpc timeout after ${callTimeout}ms: ${method}`)), callTimeout);
    }
    const body = {
      type: 'client-request',
      rpcId: crypto.randomUUID(),
      method,
      payload: { args },
    };
    try {
      const response = await doFetch(`${origin}/api/${method}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: await cookie(controller.signal),
          origin,
          referer: `${origin}/`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text.slice(0, 400) };
      }
      return { status: response.status, json };
    } catch (error) {
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        throw reason instanceof Error ? reason : new Error(`rpc aborted: ${method}`);
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener('abort', abortFromCaller);
    }
  }

  async function request(pathname, { method = 'GET', body, headers = {}, timeoutMs: timeoutOverride, signal: callerSignal } = {}) {
    ensureLaunch();
    // Same default deadline as rpc() (DSH_RPC_TIMEOUT_MS / 30000ms), with a per-call override.
    const callTimeout = timeoutOverride === undefined
      ? defaultTimeoutMs
      : (Number.isFinite(Number(timeoutOverride)) && Number(timeoutOverride) > 0 ? Number(timeoutOverride) : 0);
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort(callerSignal.reason);
      else callerSignal.addEventListener('abort', abortFromCaller, { once: true });
    }
    let timer;
    if (callTimeout > 0) {
      timer = setTimeout(() => controller.abort(new Error(`request timeout after ${callTimeout}ms: ${method} ${pathname}`)), callTimeout);
    }
    try {
      const response = await doFetch(`${origin}${pathname}`, {
        method,
        headers: {
          'content-type': 'application/json',
          cookie: await cookie(controller.signal),
          origin,
          referer: `${origin}/`,
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text.slice(0, 400) };
      }
      return { status: response.status, json };
    } catch (error) {
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        throw reason instanceof Error ? reason : new Error(`request aborted: ${pathname}`);
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      callerSignal?.removeEventListener('abort', abortFromCaller);
    }
  }

  return {
    rpc,
    request,
    cookie,
    getOrigin: () => {
      ensureLaunch();
      return origin;
    },
  };
}

export default { createRpc, resolveUrlFile, resolveUrlCandidates, SESSION_ADDR };
