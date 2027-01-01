// DSH Web local RPC client. Reads the one-time launch URL from DSH_WEB_URL or dsh-web.url
// for the origin/cookie.
// Never prints the token or cookie.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function redactLaunchUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') return '';
  try {
    const url = new URL(text);
    for (const key of [...url.searchParams.keys()]) {
      if (/token|key|secret|auth/i.test(key)) url.searchParams.set(key, '***');
    }
    if (url.hash) {
      url.hash = url.hash.replace(/(token|key|secret|auth)=([^&]+)/gi, '$1=***');
    }
    return url.toString();
  } catch {
    return '<invalid-url>';
  }
}

export function validateLaunchUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') return { ok: false, error: 'launch URL is required' };
  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: 'launch URL is not a valid URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: `launch URL must be http(s); got ${url.protocol}` };
  }
  const queryToken = url.searchParams.get('token');
  const hashMatch = /(?:^|[#&])token=([^&]+)/i.exec(url.hash || '');
  if (!(queryToken && queryToken.trim() !== '') && !(hashMatch && hashMatch[1].trim() !== '')) {
    return { ok: false, error: 'launch URL must include a token (?token=...)' };
  }
  return { ok: true, url: url.toString(), redacted: redactLaunchUrl(url.toString()) };
}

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

// Persisted browser-session cookie cache. Every token exchange mints a fresh
// host-authentication-token device credential (a new row in .credentials.yaml);
// reusing the signed cookie across CLI processes avoids unbounded ledger growth
// (12k+ rows made each exchange take >25s and stalled every authenticated route).
export function resolveCookieFile(env = process.env, urlFile) {
  const explicit = typeof env.DSH_WEB_COOKIE_FILE === 'string' ? env.DSH_WEB_COOKIE_FILE.trim() : '';
  if (explicit !== '') return explicit;
  const file = urlFile || resolveUrlFile(env);
  if (typeof file === 'string' && file !== '') return path.join(path.dirname(file), 'dsh-web.cookie');
  const dshHome = env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'run', 'dsh-web.cookie');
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
  let cookieFile = null;
  let cookieFileResolved = false;

  function getCookieFile() {
    if (cookieFileResolved) return cookieFile;
    cookieFileResolved = true;
    try {
      ensureLaunch();
      cookieFile = resolveCookieFile(env, urlFile);
    } catch {
      cookieFile = null;
    }
    // Only a session cookie minted from the launch URL shares this origin;
    // other origins never reuse the cache.
    return cookieFile;
  }

  function readCachedCookie() {
    const file = getCookieFile();
    if (!file) return '';
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.version === 1
        && parsed.origin === origin && typeof parsed.cookie === 'string' && parsed.cookie !== '') {
        return parsed.cookie;
      }
    } catch {
      /* missing or unreadable cache: fall back to a fresh exchange */
    }
    return '';
  }

  function writeCachedCookie(value) {
    const file = getCookieFile();
    if (!file || typeof value !== 'string' || value === '') return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, origin, cookie: value })}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch {
      /* cache is best-effort; a failed write never breaks the RPC */
    }
  }

  function clearCachedCookie(value) {
    cookieValue = null;
    const file = getCookieFile();
    if (!file) return;
    try {
      // Only drop the file when it still holds the cookie this process rejected,
      // so another process's freshly minted cookie is not discarded.
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!value || parsed?.cookie === value) fs.rmSync(file, { force: true });
    } catch {
      /* ignore */
    }
  }

  function ensureLaunch() {
    if (launchUrl !== null) return;
    const envUrl = typeof env.DSH_WEB_URL === 'string' ? env.DSH_WEB_URL.trim() : '';
    // Only treat DSH_WEB_URL as the launch URL when it actually carries a launch
    // token; a bare base URL (e.g. the GUI URL injected into agent sessions) is
    // ignored so the URL file remains the fallback.
    if (envUrl !== '' && validateLaunchUrl(envUrl).ok) {
      launchUrl = envUrl;
    } else {
      const file = urlFile || resolveUrlFile(env);
      if (!file || !fs.existsSync(file)) {
        throw new Error('dsh-web.url not found; set DSH_WEB_URL or run `dsh-bridge set-url` (is dsh web running?)');
      }
      launchUrl = fs.readFileSync(file, 'utf8').trim();
      if (launchUrl === '') throw new Error('dsh-web.url is empty');
    }
    try {
      origin = new URL(launchUrl).origin;
    } catch {
      throw new Error('invalid DSH web launch URL');
    }
  }

  async function cookie(signal) {
    ensureLaunch();
    if (cookieValue !== null) return cookieValue;
    const cached = readCachedCookie();
    if (cached !== '') {
      cookieValue = cached;
      return cookieValue;
    }
    const response = await doFetch(launchUrl, { redirect: 'manual', signal });
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];
    cookieValue = setCookies.map((line) => line.split(';')[0]).join('; ');
    if (cookieValue === '') throw new Error(`no auth cookie (status ${response.status})`);
    writeCachedCookie(cookieValue);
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
      let response;
      let usedCookie;
      for (let attempt = 0; attempt < 2; attempt++) {
        usedCookie = await cookie(controller.signal);
        response = await doFetch(`${origin}/api/${method}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: usedCookie,
            origin,
            referer: `${origin}/`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (response.status !== 401 && response.status !== 403) break;
        clearCachedCookie(usedCookie);
        if (attempt === 1) break;
        try { await response.text(); } catch { /* drain the rejected body before retrying */ }
      }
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
      let response;
      let usedCookie;
      for (let attempt = 0; attempt < 2; attempt++) {
        usedCookie = await cookie(controller.signal);
        response = await doFetch(`${origin}${pathname}`, {
          method,
          headers: {
            'content-type': 'application/json',
            cookie: usedCookie,
            origin,
            referer: `${origin}/`,
            ...headers,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        if (response.status !== 401 && response.status !== 403) break;
        clearCachedCookie(usedCookie);
        if (attempt === 1) break;
        try { await response.text(); } catch { /* drain the rejected body before retrying */ }
      }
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

export default { createRpc, resolveUrlFile, resolveUrlCandidates, resolveCookieFile, redactLaunchUrl, validateLaunchUrl, SESSION_ADDR };
