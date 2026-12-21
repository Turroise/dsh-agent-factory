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

export function createRpc({ env = process.env, urlFile, fetchImpl } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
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

  async function cookie() {
    ensureLaunch();
    if (cookieValue !== null) return cookieValue;
    const response = await doFetch(launchUrl, { redirect: 'manual' });
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];
    cookieValue = setCookies.map((line) => line.split(';')[0]).join('; ');
    if (cookieValue === '') throw new Error(`no auth cookie (status ${response.status})`);
    return cookieValue;
  }

  async function rpc(method, args = {}) {
    ensureLaunch();
    const body = {
      type: 'client-request',
      rpcId: crypto.randomUUID(),
      method,
      payload: { args },
    };
    const response = await doFetch(`${origin}/api/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: await cookie(),
        origin,
        referer: `${origin}/`,
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text.slice(0, 400) };
    }
    return { status: response.status, json };
  }

  async function request(pathname, { method = 'GET', body, headers = {} } = {}) {
    ensureLaunch();
    const response = await doFetch(`${origin}${pathname}`, {
      method,
      headers: {
        'content-type': 'application/json',
        cookie: await cookie(),
        origin,
        referer: `${origin}/`,
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text.slice(0, 400) };
    }
    return { status: response.status, json };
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
