// Cross-session sender identity envelope.
const ENVELOPE_RE = /^<agent-identity\s+([^>]*?)\/>\r?\n?/;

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

export function formatEnvelope(sender) {
  const s = normalizeSender(sender);
  return `<agent-identity sender="${escapeAttr(s.identity)}" name="${escapeAttr(s.name)}" role="${escapeAttr(s.role)}" level="${escapeAttr(s.level)}" session="${escapeAttr(s.sessionId)}"/>`;
}

export function isEnveloped(text) {
  return ENVELOPE_RE.test(String(text ?? ''));
}

export function wrapMessage(text, sender) {
  const body = String(text ?? '');
  if (isEnveloped(body)) return body;
  return `${formatEnvelope(sender)}\n${body}`;
}

export function parseEnvelope(text) {
  const raw = String(text ?? '');
  const m = ENVELOPE_RE.exec(raw);
  if (!m) return null;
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
  };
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
