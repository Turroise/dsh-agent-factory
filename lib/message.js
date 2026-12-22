// Cross-session sender identity envelope.
//
// Current readable format (rendered as a blockquote in the message stream):
//   > 来自 **Lead**（主代理 · 项目级）
//
//   <body>
//
// Legacy XML envelopes (<agent-identity .../>) remain accepted/parsed so old
// transcripts and clients keep working.

const NEW_ENVELOPE_RE = /^> 来自 \*\*([^*\r\n]+)\*\*（([^）\r\n]*)）(?:\r?\n(?:\r?\n)?)?/;
const LEGACY_ENVELOPE_RE = /^<agent-identity\s+([^>]*?)\/>\r?\n?/;

const ROLE_LABELS = { main: '主代理', sub: '子代理', external: '外部' };
const LEVEL_LABELS = { project: '项目级', task: '任务级' };

function escapeAttr(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function unescapeAttr(value) {
  return String(value ?? '')
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function cleanName(value) {
  return String(value ?? '').trim().replace(/[\r\n]+/g, ' ');
}

export function normalizeSender(sender = {}) {
  const role = sender.role === 'main' || sender.role === 'sub' ? sender.role : 'external';
  const level = sender.level === 'project' || sender.level === 'task' ? sender.level : 'external';
  let identity = sender.identity;
  if (role === 'main') identity = identity || 'Lead';
  else if (role === 'sub') identity = identity || 'Member';
  else identity = 'external';
  const name = typeof sender.name === 'string' && sender.name.trim() !== ''
    ? sender.name.trim()
    : identity === 'external' ? 'External' : identity;
  return {
    identity,
    name,
    role,
    level,
    sessionId: typeof sender.sessionId === 'string' ? sender.sessionId : '',
  };
}

/** Readable envelope header line (no session id / raw XML). */
export function formatEnvelope(sender) {
  const s = normalizeSender(sender);
  const roleLabel = ROLE_LABELS[s.role] || ROLE_LABELS.external;
  const levelLabel = LEVEL_LABELS[s.level];
  const descriptor = levelLabel ? `${roleLabel} · ${levelLabel}` : roleLabel;
  return `> 来自 **${cleanName(s.name)}**（${descriptor}）`;
}

export function isEnveloped(text) {
  const raw = String(text ?? '');
  return NEW_ENVELOPE_RE.test(raw) || LEGACY_ENVELOPE_RE.test(raw);
}

export function wrapMessage(text, sender) {
  const body = String(text ?? '');
  if (isEnveloped(body)) return body;
  return `${formatEnvelope(sender)}\n\n${body}`;
}

function parseLegacy(raw, m) {
  const attrs = {};
  const attrRe = /([a-zA-Z][\w-]*)="([^"]*)"/g;
  let am;
  while ((am = attrRe.exec(m[1])) !== null) attrs[am[1]] = unescapeAttr(am[2]);
  return {
    sender: normalizeSender({
      identity: attrs.sender,
      name: attrs.name,
      role: attrs.role,
      level: attrs.level,
      sessionId: attrs.session ?? '',
    }),
    raw: m[0],
    body: raw.slice(m[0].length),
    legacy: true,
  };
}

function parseReadable(raw, m) {
  const name = cleanName(m[1]);
  const parts = String(m[2] || '').split(/\s*·\s*/).filter(Boolean);
  const role = parts.includes('主代理') ? 'main' : parts.includes('子代理') ? 'sub' : 'external';
  const level = parts.includes('项目级') ? 'project' : parts.includes('任务级') ? 'task' : 'external';
  const identity = role === 'main' ? 'Lead' : role === 'sub' ? 'Member' : 'external';
  return {
    sender: normalizeSender({ identity, name, role, level, sessionId: '' }),
    raw: m[0],
    body: raw.slice(m[0].length),
  };
}

export function parseEnvelope(text) {
  const raw = String(text ?? '');
  const readable = NEW_ENVELOPE_RE.exec(raw);
  if (readable) return parseReadable(raw, readable);
  const legacy = LEGACY_ENVELOPE_RE.exec(raw);
  if (legacy) return parseLegacy(raw, legacy);
  return null;
}

export function senderFromEffective(effective, sessionId) {
  if (effective && (effective.role === 'main' || effective.role === 'sub')) {
    return normalizeSender({
      identity: effective.identity,
      name: effective.name,
      role: effective.role,
      level: effective.level === 'project' || effective.level === 'task' ? effective.level : 'project',
      sessionId: effective.sessionId || sessionId || '',
    });
  }
  return externalSender(undefined, sessionId);
}

export function externalSender(fromName, sessionId = '') {
  return normalizeSender({
    identity: 'external',
    name: fromName && String(fromName).trim() !== '' ? String(fromName).trim() : 'External',
    role: 'external',
    level: 'external',
    sessionId: sessionId || '',
  });
}

export default {
  normalizeSender,
  formatEnvelope,
  isEnveloped,
  wrapMessage,
  parseEnvelope,
  senderFromEffective,
  externalSender,
};
