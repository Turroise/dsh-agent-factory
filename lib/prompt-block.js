// lib/prompt-block.js — write / remove the cost-gate managed block in the user's
// own DSH system-prompt file ($DSH_HOME/AGENTS.md).
//
// Contract (docs/CONTRACTS.md §2):
//   outer markers: <!-- dsh-agent-identity:cost-gate:begin --> / ...:end -->
//   inner markers: <!-- dsh:metered-only:begin --> / <!-- dsh:metered-only:end -->
//   - Only cost-gate related rules are written. No machine paths, usernames,
//     hostnames, tokens/keys, research data or session ids.
//   - Existing `dsh:metered-only` blocks in the file are left untouched (the
//     new managed block is placed side-by-side).
//   - Unpaired/duplicated markers abort without writing.
//   - Idempotent: identical content is a no-op; writes are preceded by a backup
//     under $DSH_HOME/agent-identity/backup/<timestamp>/AGENTS.md.

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveDshHome, resolveHome } from './policy.js';

export const OUTER_BEGIN = '<!-- dsh-agent-identity:cost-gate:begin -->';
export const OUTER_END = '<!-- dsh-agent-identity:cost-gate:end -->';
export const INNER_BEGIN = '<!-- dsh:metered-only:begin -->';
export const INNER_END = '<!-- dsh:metered-only:end -->';

export function resolveAgentsFile(env = process.env, file) {
  if (file) return file;
  return join(resolveDshHome(env), 'AGENTS.md');
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    count += 1;
    from = idx + needle.length;
  }
  return count;
}

/** Inspect the managed block markers (outer only). */
export function markerStatus(text) {
  const t = typeof text === 'string' ? text : '';
  const b = countOccurrences(t, OUTER_BEGIN);
  const e = countOccurrences(t, OUTER_END);
  let status = 'missing';
  if (b === 0 && e === 0) status = 'missing';
  else if (b === 1 && e === 1) {
    const bi = t.indexOf(OUTER_BEGIN);
    const ei = t.indexOf(OUTER_END);
    status = ei > bi ? 'ok' : 'unpaired';
  } else if (b === 1 && e === 0) status = 'unpaired';
  else if (b === 0 && e === 1) status = 'unpaired';
  else status = 'duplicate';
  return { status, begin: b, end: e };
}

/**
 * The managed block body. Deliberately generic: $DSH_HOME placeholders only.
 */
export function renderPromptBlock() {
  return [
    OUTER_BEGIN,
    INNER_BEGIN,
    '',
    '## 成本闸门（按身份与模型自动判定）',
    '',
    '本节只对「按量计费且按策略判定为过闸」的会话生效；是否过闸由 `$DSH_HOME/agent-identity/policy.json` 与当前会话身份/模型共同决定（`node $DSH_HOME/agent-identity/bin/agent-identity.mjs eval --explain` 可查看判定）。判定为不过闸（Main 项目级、flat/未配置 schedule 的模型、本地 `local-*` 模型、身份未知）时：不跑前门、不接闸门、不判时间，直接执行任务即可。',
    '',
    '- **窗口（北京时间）**：软窗（只停新派工）08:40–09:00、13:40–14:00；硬窗（真实高价）09:00–12:00、14:00–18:00；仅周一至周五；周末全天低价。窗口值以 `policy.json` 的 schedule 为准。',
    '- **节假日/公告低价**：数据真源为 `$DSH_HOME/cost-gate/low-price-windows.txt`（每行 `<开始 YYYY-MM-DD HH:MM> | <结束 YYYY-MM-DD HH:MM> | <说明>`，结束开区间）与 `dsh-cost-meter` 的 `config.peakHolidays`（并集，读不到即回落）。命中即低价；注入行报低价就照做，不要凭「今天周几、现在几点」反驳。',
    '- **前门**：开工前第一条命令过前门 `bash $DSH_HOME/cost-gate/bin/enter_cheap.sh --reason "<这轮要干什么>"`。低价立即返回；高价阻塞到低价边界（等待期不产生 API 调用；前台调用给足 timeout_ms）。用户明确要求立即执行 / 安全或数据完整性紧急 / 外部截止可例外；软窗内只允许 `--force --reason` 放行能在硬窗前完成的任务。',
    '- **收工闸门**：结果交付或后台任务完成后接 `bash $DSH_HOME/cost-gate/bin/cost_gate.sh --reason "…"`，或用 `gated_run.sh --reason "…" -- <命令>` 包装长任务。过闸且高价时挂起到下一个低价边界；不过闸会话立即放行。',
    '- **注入行**：每轮注入以 `[cost-gate] ` 开头的当前判定行（含身份、是否过闸、当前价格与下一低价边界）。官方调价公告 → 追加一行到 `$DSH_HOME/cost-gate/low-price-windows.txt` 并用 `enter_cheap.sh --probe` 复核。',
    '- **等待纪律**：普通会话/短回合：已挂起或已派工后立刻结束回合，不轮询、不 sleep、不反复读取后台任务输出；由任务结束的 settle 唤醒。长轮次会话（turn-resident / 长轮次模式）：成本闸门在软/硬窗触发时**不要结束长轮次、不要调用 turn_resident_finish**；停止工具调用并简短说明等待即可（cost-gate hold 会让宿主 park 本长轮次，等待期零模型请求），或调用 turn_resident_wait 绑定 timeoutMs / sources:["probe:cost-gate"]；低价窗口到期后在同一个长轮次内唤醒继续。哨兵/watch 触发会把唤醒消息直接投递进正在保持的长轮次（同一 turn），不要另起新会话。',
    '- **唤醒后**：后台任务退出或哨兵触发会唤醒付费会话；收到唤醒先看闸门，处在高价就继续等待低价边界（长轮次用上述 park 方式，不空转、不反复唤醒）。',
    '- **硬闸门自动暂停**：v0.0.1 默认停用（`policy.json` 的 `gate.autoPause.enabled=false`）；不要执行全局 pause。',
    '- **身份与角色**：Main 项目级豁免；Main 任务级与 Sub（子代理 / dsh-bridge 创建）在配置了 schedule 的计费模型上过闸；以注入行与 `agent-identity eval` 为准。',
    '',
    INNER_END,
    OUTER_END,
  ].join('\n');
}

function stampForBackup() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-${p(d.getUTCMilliseconds(), 3)}-${Math.random().toString(36).slice(2, 6)}`;
}

function backupFile(file, env) {
  try {
    const dir = join(resolveHome(env), 'backup', stampForBackup());
    mkdirSync(dir, { recursive: true });
    const dest = join(dir, 'AGENTS.md');
    copyFileSync(file, dest);
    return dest;
  } catch (error) {
    return { error: error && error.message ? error.message : String(error) };
  }
}

export function promptBlockStatus({ env = process.env, file } = {}) {
  const path = resolveAgentsFile(env, file);
  let exists = false;
  let text = '';
  try {
    exists = existsSync(path);
    if (exists) text = readFileSync(path, 'utf8');
  } catch {
    exists = false;
  }
  const markers = markerStatus(text);
  const hasInner = countOccurrences(text, INNER_BEGIN) > 0 && countOccurrences(text, INNER_END) > 0;
  return {
    path,
    exists,
    installed: markers.status === 'ok',
    markerStatus: markers.status,
    beginMarkers: markers.begin,
    endMarkers: markers.end,
    hasInnerMeteredBlock: hasInner,
    blockBytes: Buffer.byteLength(renderPromptBlock(), 'utf8'),
  };
}

function locateOuterBlock(text) {
  const status = markerStatus(text);
  if (status.status === 'unpaired') {
    return { ok: false, error: 'unpaired or out-of-order dsh-agent-identity:cost-gate markers; refusing to edit' };
  }
  if (status.status === 'duplicate') {
    return { ok: false, error: 'multiple dsh-agent-identity:cost-gate blocks found; refusing to edit' };
  }
  if (status.status === 'missing') return { ok: true, present: false };
  const begin = text.indexOf(OUTER_BEGIN);
  const end = text.indexOf(OUTER_END, begin + OUTER_BEGIN.length);
  if (end < 0) return { ok: false, error: 'out-of-order markers; refusing to edit' };
  return { ok: true, present: true, begin, end: end + OUTER_END.length };
}

/**
 * Install (or refresh) the managed block. Returns {ok, changed, path, backupPath, error?}.
 */
export function installPromptBlock({ env = process.env, file, dryRun = false } = {}) {
  const path = resolveAgentsFile(env, file);
  const block = renderPromptBlock();
  let exists = existsSync(path);
  let text = '';
  if (exists) {
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      return { ok: false, changed: false, path, error: `cannot read ${path}: ${error && error.message ? error.message : String(error)}` };
    }
  }
  const loc = locateOuterBlock(text);
  if (!loc.ok) return { ok: false, changed: false, path, error: loc.error };

  let next;
  if (loc.present) {
    next = text.slice(0, loc.begin) + block + text.slice(loc.end);
  } else {
    // Append after the user's existing content (side-by-side; never touch other blocks).
    next = text.length === 0 ? block + '\n' : text + '\n' + block + '\n';
  }
  if (next === text) {
    return { ok: true, changed: false, path, backupPath: null };
  }
  if (dryRun) {
    return { ok: true, changed: true, dryRun: true, path, backupPath: null };
  }
  let backupPath = null;
  if (exists) {
    const b = backupFile(path, env);
    if (typeof b === 'string') backupPath = b;
    else return { ok: false, changed: false, path, error: `backup failed: ${b.error || 'unknown'}` };
  }
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, next, 'utf8');
  } catch (error) {
    return { ok: false, changed: false, path, error: `write failed: ${error && error.message ? error.message : String(error)}` };
  }
  return { ok: true, changed: true, path, backupPath };
}

/**
 * Remove only this plugin's managed block. Returns {ok, changed, path, backupPath, error?}.
 */
export function uninstallPromptBlock({ env = process.env, file, dryRun = false } = {}) {
  const path = resolveAgentsFile(env, file);
  if (!existsSync(path)) return { ok: true, changed: false, path, backupPath: null, note: 'AGENTS.md not present' };
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return { ok: false, changed: false, path, error: `cannot read ${path}: ${error && error.message ? error.message : String(error)}` };
  }
  const loc = locateOuterBlock(text);
  if (!loc.ok) return { ok: false, changed: false, path, error: loc.error };
  if (!loc.present) return { ok: true, changed: false, path, backupPath: null };
  let pre = text.slice(0, loc.begin);
  let post = text.slice(loc.end);
  // Remove exactly the one separator newline we added on install (if present),
  // and the trailing newline that followed the block.
  if (pre.endsWith('\n')) pre = pre.slice(0, -1);
  if (post.startsWith('\n')) post = post.slice(1);
  const next = pre + post;
  if (next === text) return { ok: true, changed: false, path, backupPath: null };
  // Restore the pre-install state: if removing the managed block leaves the
  // file empty (there was no AGENTS.md before install), remove the file
  // instead of leaving a 0-byte AGENTS.md behind.
  const removeEmpty = next === '';
  if (dryRun) return { ok: true, changed: true, dryRun: true, path, backupPath: null, ...(removeEmpty ? { removedFile: true } : {}) };
  const b = backupFile(path, env);
  if (typeof b !== 'string') return { ok: false, changed: false, path, error: `backup failed: ${b.error || 'unknown'}` };
  try {
    if (removeEmpty) unlinkSync(path);
    else writeFileSync(path, next, 'utf8');
  } catch (error) {
    return { ok: false, changed: false, path, error: `${removeEmpty ? 'remove' : 'write'} failed: ${error && error.message ? error.message : String(error)}` };
  }
  return { ok: true, changed: true, path, backupPath: b, ...(removeEmpty ? { removedFile: true } : {}) };
}

export default {
  OUTER_BEGIN,
  OUTER_END,
  INNER_BEGIN,
  INNER_END,
  renderPromptBlock,
  installPromptBlock,
  uninstallPromptBlock,
  promptBlockStatus,
};
