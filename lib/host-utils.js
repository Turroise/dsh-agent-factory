// lib/host-utils.js — shared Cordis/DSH host helpers reused across plugin modules.
// Keeps service lookups, agent/session id extraction, live route resolution, shell quoting,
// and LIFO disposer tracking in one place.

export function safeGet(ctx, key) {
  if (!ctx || typeof key !== 'string' || key === '') return undefined;
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(key);
      if (value !== undefined && value !== null) return value;
    }
  } catch {
    /* service not ready */
  }
  try {
    return ctx[key];
  } catch {
    return undefined;
  }
}

export const serviceOf = safeGet;

export function sessionIdOf(agent) {
  try {
    const session = agent && agent.session;
    if (!session) return '';
    if (typeof session.id === 'string' && session.id !== '') return session.id;
    const header = session.header;
    if (header && typeof header.id === 'string' && header.id !== '') return header.id;
  } catch {
    /* ignore */
  }
  return '';
}

export function routeOf(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.provider !== 'string' || value.provider.length === 0) return null;
  return { provider: value.provider, model: typeof value.model === 'string' ? value.model : '' };
}

/**
 * Best-effort live provider/model for one agent.
 * Priority: explicit modelSelection -> agent.model.current() -> session request header -> agent options.
 */
export function providerModelForAgent(agent, modelSelection) {
  const explicit = routeOf(modelSelection);
  if (explicit) return explicit;
  try {
    const model = agent && agent.model;
    if (model && typeof model.current === 'function') {
      const live = routeOf(model.current());
      if (live) return live;
    }
  } catch {
    /* best-effort */
  }
  try {
    const session = agent && agent.session;
    const header = session && typeof session.requestHeader === 'function' ? session.requestHeader() : null;
    const cfg = header && header.config ? header.config : null;
    const fromHeader = routeOf(cfg);
    if (fromHeader) return fromHeader;
  } catch {
    /* best-effort */
  }
  try {
    const opts = agent && agent.options;
    const fromOpts = routeOf(opts);
    if (fromOpts) return fromOpts;
  } catch {
    /* best-effort */
  }
  return { provider: '', model: '' };
}

export function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** Collect disposer callbacks (or objects with `.dispose()`) and invoke them LIFO, fail-soft. */
export function createDisposerBag() {
  const items = [];
  let disposed = false;
  return {
    add(target) {
      if (disposed) {
        try {
          if (typeof target === 'function') target();
          else if (target && typeof target.dispose === 'function') target.dispose();
        } catch {
          /* ignore */
        }
        return target;
      }
      if (typeof target === 'function' || (target && typeof target.dispose === 'function')) {
        items.push(target);
      }
      return target;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const target of items.reverse()) {
        try {
          if (typeof target === 'function') target();
          else if (target && typeof target.dispose === 'function') target.dispose();
        } catch {
          /* best-effort */
        }
      }
      items.length = 0;
    },
    get size() {
      return items.length;
    },
  };
}

export default {
  safeGet,
  serviceOf,
  sessionIdOf,
  routeOf,
  providerModelForAgent,
  shQuote,
  createDisposerBag,
};
