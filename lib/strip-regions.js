// lib/strip-regions.js — code-aware, fail-safe sentinel-region stripping.
//
// Shared by cost-gate stripping (`dsh:metered-only`, managed outer block) and
// role/level-scoped AGENTS.md stripping:
//   <!-- dsh:lead-only:begin -->    ... <!-- dsh:lead-only:end -->    (stripped for sub)
//   <!-- dsh:sub-only:begin -->     ... <!-- dsh:sub-only:end -->     (stripped for main)
//   <!-- dsh:project-only:begin --> ... <!-- dsh:project-only:end --> (stripped for task)
//   <!-- dsh:task-only:begin -->    ... <!-- dsh:task-only:end -->    (stripped for project)
//
// Safety guarantees:
//   1. Markers inside fenced code blocks (``` / ~~~) or inline backtick spans (`...`) are ignored.
//   2. Unpaired or reversed markers NEVER truncate the remainder of the document: text is left
//      untouched and a warning is returned / reported via `onUnpaired`.
//   3. Unknown role skips role stripping; unknown level skips level stripping (fail-safe).

export const ROLE_LEVEL_MARKERS = Object.freeze({
  leadOnly: Object.freeze({
    begin: '<!-- dsh:lead-only:begin -->',
    end: '<!-- dsh:lead-only:end -->',
    stripFor: { field: 'role', value: 'sub' },
  }),
  subOnly: Object.freeze({
    begin: '<!-- dsh:sub-only:begin -->',
    end: '<!-- dsh:sub-only:end -->',
    stripFor: { field: 'role', value: 'main' },
  }),
  projectOnly: Object.freeze({
    begin: '<!-- dsh:project-only:begin -->',
    end: '<!-- dsh:project-only:end -->',
    stripFor: { field: 'level', value: 'task' },
  }),
  taskOnly: Object.freeze({
    begin: '<!-- dsh:task-only:begin -->',
    end: '<!-- dsh:task-only:end -->',
    stripFor: { field: 'level', value: 'project' },
  }),
});

/**
 * Find index ranges `[start, end)` of fenced code blocks (``` / ~~~) and inline backtick spans.
 * Markers falling inside any returned span must be ignored as documentation examples.
 */
export function findCodeSpans(text) {
  const spans = [];
  if (typeof text !== 'string' || text.length === 0) return spans;
  const len = text.length;
  let i = 0;
  let atLineStart = true;

  while (i < len) {
    if (atLineStart) {
      let j = i;
      let indent = 0;
      while (j < len && indent < 4 && text[j] === ' ') {
        j += 1;
        indent += 1;
      }
      if (indent < 4 && (text[j] === '`' || text[j] === '~')) {
        const ch = text[j];
        let k = j;
        while (k < len && text[k] === ch) k += 1;
        const fenceLen = k - j;
        if (fenceLen >= 3) {
          const fenceStart = i;
          // Move to end of opening fence line
          let lineEnd = text.indexOf('\n', k);
          if (lineEnd < 0) {
            spans.push([fenceStart, len]);
            break;
          }
          let cursor = lineEnd + 1;
          let closed = false;
          while (cursor < len) {
            let m = cursor;
            let ci = 0;
            while (m < len && ci < 4 && text[m] === ' ') {
              m += 1;
              ci += 1;
            }
            if (ci < 4 && text[m] === ch) {
              let n = m;
              while (n < len && text[n] === ch) n += 1;
              const nextNl = text.indexOf('\n', n);
              const tail = text.slice(n, nextNl < 0 ? len : nextNl);
              if (n - m >= fenceLen && tail.trim() === '') {
                const fenceEnd = nextNl < 0 ? len : nextNl + 1;
                spans.push([fenceStart, fenceEnd]);
                i = fenceEnd;
                atLineStart = true;
                closed = true;
                break;
              }
            }
            const nextNl = text.indexOf('\n', cursor);
            if (nextNl < 0) break;
            cursor = nextNl + 1;
          }
          if (!closed) {
            spans.push([fenceStart, len]);
            break;
          }
          continue;
        }
      }
    }

    if (text[i] === '`') {
      let k = i;
      while (k < len && text[k] === '`') k += 1;
      const tickLen = k - i;
      const ticks = '`'.repeat(tickLen);
      let search = k;
      let closeIdx = -1;
      while (search < len) {
        const hit = text.indexOf(ticks, search);
        if (hit < 0) break;
        // Require an exact-length run of backticks.
        const beforeOk = hit === 0 || text[hit - 1] !== '`';
        const afterOk = hit + tickLen >= len || text[hit + tickLen] !== '`';
        if (beforeOk && afterOk) {
          closeIdx = hit;
          break;
        }
        search = hit + 1;
      }
      if (closeIdx >= 0) {
        spans.push([i, closeIdx + tickLen]);
        atLineStart = false;
        i = closeIdx + tickLen;
        continue;
      }
      // Unclosed backtick run: skip the whole run without swallowing the rest of the file.
      atLineStart = false;
      i = k;
      continue;
    }

    atLineStart = text[i] === '\n';
    i += 1;
  }

  return spans;
}

function isInsideSpan(index, spans) {
  for (const [start, end] of spans) {
    if (index < start) return false;
    if (index >= start && index < end) return true;
  }
  return false;
}

function findNextOutsideCode(text, marker, fromIndex, spans) {
  let cursor = fromIndex;
  for (;;) {
    const idx = text.indexOf(marker, cursor);
    if (idx < 0) return -1;
    if (!isInsideSpan(idx, spans)) return idx;
    cursor = idx + marker.length;
  }
}

/**
 * Strip all balanced `beginMarker ... endMarker` regions outside code fences/inline backticks.
 * Fail-safe: unpaired or reversed markers leave the text untouched and record a warning.
 */
export function stripSentinelRegions(text, beginMarker, endMarker, { onUnpaired, maxRegions = 64 } = {}) {
  if (typeof text !== 'string' || text.length === 0) return { text, removed: 0, warnings: [] };
  if (typeof beginMarker !== 'string' || beginMarker.length === 0) return { text, removed: 0, warnings: [] };
  if (typeof endMarker !== 'string' || endMarker.length === 0) return { text, removed: 0, warnings: [] };

  const spans = findCodeSpans(text);
  const warnings = [];
  const warn = (reason) => {
    const info = { beginMarker, endMarker, reason };
    warnings.push(info);
    try {
      if (typeof onUnpaired === 'function') onUnpaired(info);
    } catch {
      /* diagnostics must never throw */
    }
  };

  // Validate marker pairing up front outside code spans so any unpaired or reversed marker
  // aborts cleanly without mutating or truncating the document.
  const ranges = [];
  let cursor = 0;
  for (let guard = 0; guard < maxRegions; guard += 1) {
    const begin = findNextOutsideCode(text, beginMarker, cursor, spans);
    const endBefore = findNextOutsideCode(text, endMarker, cursor, spans);
    if (begin < 0 && endBefore < 0) break;
    if (endBefore >= 0 && (begin < 0 || endBefore < begin)) {
      warn('reversed-or-stray-end');
      return { text, removed: 0, warnings };
    }
    const end = findNextOutsideCode(text, endMarker, begin + beginMarker.length, spans);
    if (end < 0) {
      warn('unpaired-begin');
      return { text, removed: 0, warnings };
    }
    const nextBegin = findNextOutsideCode(text, beginMarker, begin + beginMarker.length, spans);
    if (nextBegin >= 0 && nextBegin < end) {
      warn('nested-or-duplicate-begin');
      return { text, removed: 0, warnings };
    }
    ranges.push([begin, end + endMarker.length]);
    cursor = end + endMarker.length;
  }

  if (ranges.length === 0) return { text, removed: 0, warnings };

  let out = '';
  let last = 0;
  for (const [start, finish] of ranges) {
    out += text.slice(last, start);
    last = finish;
  }
  out += text.slice(last);
  return { text: out, removed: ranges.length, warnings };
}

/**
 * Strip role-scoped and level-scoped AGENTS.md sentinel blocks based on effective identity.
 * Fail-safe: unknown role preserves lead-only/sub-only; unknown level preserves project-only/task-only.
 */
export function stripRoleLevelRegions(text, identity, { onUnpaired } = {}) {
  if (typeof text !== 'string' || text.length === 0) return { text, removed: 0, bytes: 0, warnings: [] };
  const role = identity && typeof identity.role === 'string' ? identity.role : 'unknown';
  const level = identity && typeof identity.level === 'string' ? identity.level : 'unknown';
  const validRole = role === 'main' || role === 'sub';
  const validLevel = level === 'project' || level === 'task';
  if (!validRole && !validLevel) return { text, removed: 0, bytes: 0, warnings: [] };

  const before = Buffer.byteLength(text, 'utf8');
  let out = text;
  let removed = 0;
  const warnings = [];
  for (const spec of Object.values(ROLE_LEVEL_MARKERS)) {
    const actual = spec.stripFor.field === 'role' ? role : level;
    if (actual !== spec.stripFor.value) continue;
    const res = stripSentinelRegions(out, spec.begin, spec.end, { onUnpaired });
    out = res.text;
    removed += res.removed;
    if (res.warnings.length > 0) warnings.push(...res.warnings);
  }
  if (out === text) return { text, removed: 0, bytes: 0, warnings };
  return { text: out, removed, bytes: before - Buffer.byteLength(out, 'utf8'), warnings };
}

export default {
  ROLE_LEVEL_MARKERS,
  findCodeSpans,
  stripSentinelRegions,
  stripRoleLevelRegions,
};
