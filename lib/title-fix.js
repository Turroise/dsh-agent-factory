// lib/title-fix.js — keep DSH auto-titles clean when messages carry a dsh-bridge header.
//
// DSH's @deepseek-ai/dsh-session-title reads user/message text verbatim to build the
// fallback title (`source: { kind: 'fallback' }`) and passes raw messages to any optional
// LLM title provider registered via `ctx.sessionTitle.register(provider)`. Without this
// fix, a bridge-delivered prompt produces titles like `> 来自 **External**（外部） ...`.
//
// Zero-core-patch strategy:
//   1. Listen to `session/event` for `session/title` events whose title starts with a
//      dsh-bridge envelope prefix (full or truncated mid-header). For `fallback` titles,
//      derive a clean fallback from the referenced `user/message` body and append a new
//      `session/title` event with `source: { kind: 'fallback' }` (NEVER `user`, so LLM
//      auto-title providers are NOT pinned/blocked). For `provider` titles, strip the
//      prefix while preserving the exact `source` metadata.
//   2. Fail-soft wrap `ctx.sessionTitle.register(provider)` (and any already-registered
//      provider if reachable) so `provider.generate` receives sanitized `messages[i].text`
//      with original `message.seq` values preserved untouched.
import { parseEnvelope } from './message.js';
import { safeGet } from './host-utils.js';

// Full or truncated bridge envelope prefixes at the start of a title or message.
const READABLE_FULL_RE = /^> 来自 \*\*[^*\r\n]+\*\*（[^）\r\n]*）(?:\s+)?/;
const READABLE_TRUNCATED_RE = /^> 来自 \*\*(?:[^*\r\n]*)$|^> 来自 \*\*[^*\r\n]+\*\*(?:（[^）\r\n]*)?$/;
const LEGACY_IDENTITY_FULL_RE = /^<agent-identity\s+[^>]*\/>(?:\s+)?/i;
const LEGACY_IDENTITY_TRUNCATED_RE = /^<agent-identity(?:\s+[^>]*)?$/i;
const LEGACY_BRIDGE_FULL_RE = /^<dsh_agent_message(?:\s+[^>]*)?>[\s\S]*?<\/dsh_agent_message>(?:\s+)?/i;
const LEGACY_BRIDGE_OPEN_RE = /^<dsh_agent_message(?:\s+[^>]*)?>(?:\s+)?/i;
const LEGACY_BRIDGE_TRUNCATED_RE = /^<dsh_agent_message(?:\s+[^>]*)?$/i;

const CONTROL_CHARS_RE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)|(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]|\u001B[@-_]|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]|[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu;

function cleanLine(input) {
  return String(input ?? '').replace(CONTROL_CHARS_RE, '').replace(/\s+/gu, ' ').trim();
}

function truncateUtf8(input, maxBytes) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) return input;
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  let used = 0;
  let out = '';
  for (const ch of input) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return out;
}

/** True when `text` starts with a full or mid-header truncated dsh-bridge envelope. */
export function hasBridgeTitlePrefix(text) {
  if (typeof text !== 'string' || text === '') return false;
  return Boolean(
    parseEnvelope(text)
    || READABLE_FULL_RE.test(text)
    || READABLE_TRUNCATED_RE.test(text)
    || LEGACY_IDENTITY_FULL_RE.test(text)
    || LEGACY_IDENTITY_TRUNCATED_RE.test(text)
    || LEGACY_BRIDGE_FULL_RE.test(text)
    || LEGACY_BRIDGE_OPEN_RE.test(text)
    || LEGACY_BRIDGE_TRUNCATED_RE.test(text),
  );
}

/** Strip readable or legacy dsh-bridge envelope headers from message or title text. */
export function stripBridgeHeader(text) {
  const raw = String(text ?? '');
  if (raw === '') return '';
  const parsed = parseEnvelope(raw);
  if (parsed) return parsed.body;
  if (READABLE_FULL_RE.test(raw)) return raw.replace(READABLE_FULL_RE, '');
  if (LEGACY_IDENTITY_FULL_RE.test(raw)) return raw.replace(LEGACY_IDENTITY_FULL_RE, '');
  if (LEGACY_BRIDGE_FULL_RE.test(raw)) return raw.replace(LEGACY_BRIDGE_FULL_RE, '');
  if (LEGACY_BRIDGE_OPEN_RE.test(raw)) return raw.replace(LEGACY_BRIDGE_OPEN_RE, '');
  if (READABLE_TRUNCATED_RE.test(raw)) return '';
  if (LEGACY_IDENTITY_TRUNCATED_RE.test(raw)) return '';
  if (LEGACY_BRIDGE_TRUNCATED_RE.test(raw)) return '';
  return raw;
}

/** Mirror DSH's fallback title normalization (single line, word cap, UTF-8 byte cap). */
export function deriveFallbackTitle(body, { maxWords = 8, maxBytes = 60 } = {}) {
  const words = cleanLine(body).split(' ').filter(Boolean).slice(0, maxWords).join(' ');
  return truncateUtf8(words, maxBytes).trimEnd();
}

function textOfEventContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function lookupUserMessageText(session, seq) {
  if (!session || typeof seq !== 'number') return '';
  try {
    const events = typeof session.snapshotEvents === 'function'
      ? session.snapshotEvents()
      : (Array.isArray(session.events) ? session.events : null);
    if (!Array.isArray(events)) return '';
    const found = events.find((item) => item && item.type === 'user/message' && item.seq === seq);
    if (!found) return '';
    return textOfEventContent(found.data?.content);
  } catch {
    return '';
  }
}

function copySource(source) {
  if (!source || typeof source !== 'object') return { kind: 'fallback' };
  if (source.kind === 'provider') {
    return {
      kind: 'provider',
      provider: source.provider,
      ...(source.model && typeof source.model === 'object' ? { model: { ...source.model } } : {}),
    };
  }
  return { kind: 'fallback' };
}

/** Sanitize `messages[i].text` for an LLM title provider without dropping or reordering seqs. */
export function sanitizeTitleRequest(request) {
  if (!request || typeof request !== 'object' || !Array.isArray(request.messages)) return request;
  let changed = false;
  const messages = request.messages.map((msg) => {
    if (!msg || typeof msg !== 'object' || typeof msg.text !== 'string') return msg;
    if (!hasBridgeTitlePrefix(msg.text)) return msg;
    const stripped = stripBridgeHeader(msg.text);
    // Keep original text when stripping leaves empty so validateResult never rejects a returned seq.
    if (cleanLine(stripped) === '') return msg;
    changed = true;
    return { ...msg, text: stripped };
  });
  return changed ? { ...request, messages } : request;
}

/**
 * Wrap a title provider object so `generate()` sees bridge-envelope-stripped message texts.
 * Returns `{ provider, restore }`.
 */
export function wrapTitleProvider(provider) {
  if (!provider || typeof provider !== 'object' || typeof provider.generate !== 'function') {
    return { provider, restore: () => {} };
  }
  const origGenerate = provider.generate;
  if (origGenerate.__dshBridgeTitleWrapped === true) {
    return { provider, restore: () => {} };
  }
  const wrapped = function dshBridgeSanitizedGenerate(request) {
    try {
      return origGenerate.call(this, sanitizeTitleRequest(request));
    } catch {
      return origGenerate.call(this, request);
    }
  };
  wrapped.__dshBridgeTitleWrapped = true;
  const mutatedInPlace = (() => {
    try {
      provider.generate = wrapped;
      return provider.generate === wrapped;
    } catch {
      return false;
    }
  })();
  if (mutatedInPlace) {
    return {
      provider,
      restore: () => {
        try {
          if (provider.generate === wrapped) provider.generate = origGenerate;
        } catch {
          /* ignore */
        }
      },
    };
  }
  // Frozen provider object: return a shallow clone with the wrapped generate method.
  const clone = { ...provider, generate: wrapped };
  return { provider: clone, restore: () => {} };
}

/**
 * Register the bridge-title sanitizer on the host plugin context.
 * Returns a disposer that removes the `session/event` listener and restores any
 * wrapped `sessionTitle.register` / active provider `generate`.
 */
export function registerTitleFix(ctx, { log, maxWords = 8, maxBytes = 60 } = {}) {
  const seen = new Map(); // sessionId -> Set<title>
  const restoreFns = [];
  let closed = false;

  const rememberTitle = (sid, title) => {
    if (!sid) return;
    let bucket = seen.get(sid);
    if (!bucket) {
      bucket = new Set();
      seen.set(sid, bucket);
    }
    bucket.add(title);
    if (bucket.size > 32) {
      const first = bucket.values().next().value;
      bucket.delete(first);
    }
  };

  const handleSessionEvent = (session, event) => {
    if (closed || !session || !event || event.type !== 'session/title') return;
    try {
      const data = event.data;
      if (!data || typeof data.title !== 'string') return;
      const kind = data.source?.kind;
      // Never touch explicit user-pinned titles.
      if (kind !== 'fallback' && kind !== 'provider') return;
      if (!hasBridgeTitlePrefix(data.title)) return;
      const sid = typeof session.id === 'string' ? session.id : '';
      const messageSeqs = Array.isArray(data.messageSeqs) ? [...data.messageSeqs] : [];
      let cleanTitle = '';
      if (kind === 'fallback' && messageSeqs.length > 0) {
        const rawMsg = lookupUserMessageText(session, messageSeqs[0]);
        if (rawMsg) cleanTitle = deriveFallbackTitle(stripBridgeHeader(rawMsg), { maxWords, maxBytes });
      }
      if (!cleanTitle) {
        cleanTitle = deriveFallbackTitle(stripBridgeHeader(data.title), { maxWords, maxBytes });
      }
      if (!cleanTitle || cleanTitle === data.title) return;
      if (sid && seen.get(sid)?.has(`${event.seq}:${cleanTitle}`)) return;
      if (typeof session.append !== 'function') return;
      rememberTitle(sid, `${event.seq}:${cleanTitle}`);
      session.append('session/title', {
        title: cleanTitle,
        messageSeqs,
        source: copySource(data.source),
      });
    } catch (error) {
      try {
        log?.(`title-fix failed-open: ${error instanceof Error ? error.message : String(error)}`);
      } catch {
        /* ignore */
      }
    }
  };

  if (ctx && typeof ctx.on === 'function') {
    try {
      const off = ctx.on('session/event', handleSessionEvent);
      if (typeof off === 'function') restoreFns.push(off);
    } catch (error) {
      try {
        log?.(`title-fix session/event hook unavailable: ${error instanceof Error ? error.message : String(error)}`);
      } catch {
        /* ignore */
      }
    }
  }

  const attachSessionTitle = (scope) => {
    const svc = safeGet(scope, 'sessionTitle') || safeGet(ctx, 'sessionTitle');
    if (!svc || typeof svc !== 'object') return false;
    if (svc.register && typeof svc.register === 'function' && svc.register.__dshBridgeTitleWrapped !== true) {
      const origRegister = svc.register;
      const wrappedRegister = function wrappedSessionTitleRegister(provider) {
        const wrapped = wrapTitleProvider(provider);
        restoreFns.push(wrapped.restore);
        return origRegister.call(this, wrapped.provider);
      };
      wrappedRegister.__dshBridgeTitleWrapped = true;
      try {
        svc.register = wrappedRegister;
        restoreFns.push(() => {
          try {
            if (svc.register === wrappedRegister) svc.register = origRegister;
          } catch {
            /* ignore */
          }
        });
      } catch {
        /* service object may be frozen; session/event rewrite still covers it */
      }
    }
    try {
      const activeProvider = svc.registration && svc.registration.provider;
      if (activeProvider) {
        const wrapped = wrapTitleProvider(activeProvider);
        restoreFns.push(wrapped.restore);
      }
    } catch {
      /* private field or unavailable */
    }
    return true;
  };

  try {
    if (!attachSessionTitle(ctx) && ctx && typeof ctx.inject === 'function') {
      const unmount = ctx.inject(['sessionTitle'], (runtimeCtx) => {
        if (!closed) attachSessionTitle(runtimeCtx);
      });
      if (typeof unmount === 'function') restoreFns.push(unmount);
    }
  } catch {
    /* optional service */
  }

  return () => {
    if (closed) return;
    closed = true;
    seen.clear();
    for (const restore of restoreFns.reverse()) {
      try {
        if (typeof restore === 'function') restore();
      } catch {
        /* ignore */
      }
    }
    restoreFns.length = 0;
  };
}

export default {
  hasBridgeTitlePrefix,
  stripBridgeHeader,
  deriveFallbackTitle,
  sanitizeTitleRequest,
  wrapTitleProvider,
  registerTitleFix,
};
