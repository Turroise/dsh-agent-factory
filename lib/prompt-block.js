// lib/prompt-block.js — write / remove the plugin-managed prompt blocks in the user's
// own DSH system-prompt file ($DSH_HOME/AGENTS.md).
//
// Contract (docs/CONTRACTS.md §2):
//   rules block:      <!-- dsh-agent-identity:rules:begin --> / ...:end -->
//   cost-gate block:  <!-- dsh-agent-identity:cost-gate:begin --> / ...:end -->
//   inner markers:    <!-- dsh:metered-only:begin --> / <!-- dsh:metered-only:end -->
//   - The rules block holds generic, plugin-related working rules (delegation,
//     reporting to the Lead, framing of the cost gate). It stays visible even
//     when `dsh:metered-only` is stripped.
//   - The cost-gate block holds only the compact cost-gate rules and is wrapped
//     by the inner metered-only markers so exempt sessions can strip it.
//   - No machine paths, usernames, hostnames, tokens/keys, research data or
//     session ids. Placeholders use $DSH_HOME.
//   - Existing `dsh:metered-only` blocks in the file are left untouched (the
//     managed blocks are placed side-by-side).
//   - Unpaired/duplicated markers abort without writing.
//   - Idempotent: identical content is a no-op; writes are preceded by a backup
//     under $DSH_HOME/agent-identity/backup/<timestamp>/AGENTS.md.

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveDshHome, resolveHome } from './policy.js';

export const OUTER_BEGIN = '<!-- dsh-agent-identity:cost-gate:begin -->';
export const OUTER_END = '<!-- dsh-agent-identity:cost-gate:end -->';
export const RULES_BEGIN = '<!-- dsh-agent-identity:rules:begin -->';
export const RULES_END = '<!-- dsh-agent-identity:rules:end -->';
export const INNER_BEGIN = '<!-- dsh:metered-only:begin -->';
export const INNER_END = '<!-- dsh:metered-only:end -->';

const BLOCKS = [
  { key: 'costGate', begin: OUTER_BEGIN, end: OUTER_END },
  { key: 'rules', begin: RULES_BEGIN, end: RULES_END },
];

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

/** Inspect one managed block's markers (defaults to the cost-gate block). */
export function markerStatus(text, beginMarker = OUTER_BEGIN, endMarker = OUTER_END) {
  const t = typeof text === 'string' ? text : '';
  const b = countOccurrences(t, beginMarker);
  const e = countOccurrences(t, endMarker);
  let status = 'missing';
  if (b === 0 && e === 0) status = 'missing';
  else if (b === 1 && e === 1) {
    const bi = t.indexOf(beginMarker);
    const ei = t.indexOf(endMarker);
    status = ei > bi ? 'ok' : 'unpaired';
  } else if (b === 1 && e === 0) status = 'unpaired';
  else if (b === 0 && e === 1) status = 'unpaired';
  else status = 'duplicate';
  return { status, begin: b, end: e };
}

/** Generic rules that are injected for every session and are NOT metered-stripped. */
export function renderRulesBlock() {
  return [
    RULES_BEGIN,
    '',
    '## 跨会话身份、派工与汇报（dsh-agent-factory）',
    '',
    '- 会话身份由运行环境自动判定：Main 为 Lead（主代理），Sub 为 Member（子代理）；用 `agent_identity_status` 查看，用 `dsh_bridge` 做跨会话操作。',
    '- **交互模式与反馈呈现以插件设置为准**：消息头、反馈呈现、交互模式（monitoring 监看 / bidirectional 双向消息）与「子代理自主测试决策」开关均以插件设置（`policy.json`）为准，两种交互模式优先级平等、互斥；当前生效的动态协作规则由插件每轮注入（`agent-identity:coordination`），不要假设固定优先级或固定通道。',
    '- 派工写明目标、输入、约束、验收标准与需要返回的证据；使用当前可用的子代理工具（如 `subagent`/`subagent_fork`）。',
    '- **子代理至多一条汇总（不双投）**：按当前交互模式交付最终结果与验收证据（落盘 handoff/验收标记；需要汇报时至多向 Lead 发一条合并汇报，写清产物/交接路径与证据）；若你是 `AgentTeams` 成员或结果已通过团队汇报/handoff 路径送达，不要再用 `dsh_bridge reply`/`escalate` 重复发送同一汇报（除非 Lead 明确要求 bridge 副本）；一个任务至多一条最终汇报；不要连续发多条消息、不要状态 ping、不要 `--help` 类噪声；不要只写文件而完全不通知。',
    '- **重大闸门才 escalate**：只有影响后续工作或验收的重大闸门才用 `dsh_bridge` 的 `escalate`（自动带 `[NEED_LEAD_DECISION]` 标签），或让单条 `reply` 正文以裸 `[NEED_LEAD_DECISION]` 开头（写清上下文/选项/建议）；小闸门子代理自行决定并记录理由。',
    '- **不自动检查进度**：主代理默认禁止自动、定时检查子代理进度：不轮询 `dsh_bridge list/read/status/brief`、不用 `bash sleep` 或 watch/sentinel 仅为看进度；只依赖子代理/团队汇报或用户明确要求时再查；`wait_agent` 默认禁用（以上由插件设置 `disableAutoProgressCheck`/`disableWaitAgent` 控制，默认 `true`=禁止/禁用）。',
    '- **长轮次结束前检查（主代理）**：结束长轮次前必须调用 `turn_resident_finish`；插件会先做结束前检查（Review Packet）：先核对本轮起始用户要求、todo 与 timeline 未完成项，未完成继续内部轮次，完成（或确需 outcome=gate 升级）后再调用；可用 `todo_write`/timeline 规划任务以便检查；收尾会通知并收口活跃子代理；子代理不需要/不启用此功能；以上由设置 `finishReview`/`wrapUpSubagents` 控制。',
    '- **长轮次协作**：Lead 派工后保持可被汇报/异步事件唤醒的长轮次（不轮询进度），按当前交互模式推进，验收并回复 Sub 裁决后才结束；Sub 发出验收/裁决请求后保持长轮次等裁决，收到裁决：继续则继续任务，收口才结束。',
    '- Lead 派工后收到汇报先独立核验证据再接受，不把“已完成”的自述当验收；只依赖子代理/团队汇报或用户明确要求时查进度（不轮询 `dsh_bridge list/read/status/brief`），给 Sub 明确裁决（继续/收口）。',
    '- 外部 harness 通过 `$DSH_HOME/agent-identity/bin/dsh-bridge` 与本机会话通信。',
    '',
    RULES_END,
  ].join('\n');
}

/**
 * The cost-gate managed block body. Deliberately generic: $DSH_HOME placeholders
 * only. Detailed procedures (windows, sentinels, restart recovery, waiting)
 * live in the cost-gate skill installed by the plugin.
 */
export function renderPromptBlock() {
  return [
    OUTER_BEGIN,
    INNER_BEGIN,
    '',
    '## 成本闸门（按身份与模型自动判定）',
    '',
    '- 判定以每轮 `[cost-gate]` 行和 `$DSH_HOME/agent-identity/policy.json` 为准（`$DSH_HOME/agent-identity/bin/agent-identity eval --explain` 可查）；注入行报低价或不过闸时直接工作。',
    '- 过闸会话：开工前过前门 `bash $DSH_HOME/cost-gate/bin/enter_cheap.sh --reason "<这轮要干什么>"`；结果交付或后台任务完成后接 `bash $DSH_HOME/cost-gate/bin/cost_gate.sh --reason "<任务>"`；前台调用给足 timeout。',
    '- 时间窗、节假日/公告低价、哨兵、跨重启、等待纪律与排查细节：按需调用 skill `cost-gate`（所有会话可读；接近高价区或需要挂哨兵前先读）。',
    '- 闸门只做成本约束与等待，不会在进入高价区时强制停止正在运行的会话；优先级：安全/数据完整性/用户明确要求 > 任务正确性 > 外部截止 > 成本优化。',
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

function backupFile(file, env, backupDir) {
  try {
    // Explicit backupDir (e.g. install.sh's backup/install-<stamp>) puts the
    // AGENTS.md copy in the same directory as every other install backup so
    // `rollback.sh --backup <dir>` restores it together. Without backupDir the
    // legacy backup/<timestamp>/AGENTS.md layout is preserved.
    const dir = typeof backupDir === 'string' && backupDir !== ''
      ? backupDir
      : join(resolveHome(env), 'backup', stampForBackup());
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
  const costMarkers = markerStatus(text, OUTER_BEGIN, OUTER_END);
  const rulesMarkers = markerStatus(text, RULES_BEGIN, RULES_END);
  const hasInner = countOccurrences(text, INNER_BEGIN) > 0 && countOccurrences(text, INNER_END) > 0;
  const costBytes = Buffer.byteLength(renderPromptBlock(), 'utf8');
  const rulesBytes = Buffer.byteLength(renderRulesBlock(), 'utf8');
  return {
    path,
    exists,
    installed: costMarkers.status === 'ok' && rulesMarkers.status === 'ok',
    markerStatus: costMarkers.status,
    rulesMarkerStatus: rulesMarkers.status,
    rulesInstalled: rulesMarkers.status === 'ok',
    beginMarkers: costMarkers.begin,
    endMarkers: costMarkers.end,
    hasInnerMeteredBlock: hasInner,
    blockBytes: costBytes + rulesBytes,
    costGateBlockBytes: costBytes,
    rulesBlockBytes: rulesBytes,
  };
}

function locateBlock(text, beginMarker, endMarker) {
  const status = markerStatus(text, beginMarker, endMarker);
  if (status.status === 'unpaired') {
    return { ok: false, error: `unpaired or out-of-order ${beginMarker} markers; refusing to edit` };
  }
  if (status.status === 'duplicate') {
    return { ok: false, error: `multiple ${beginMarker} blocks found; refusing to edit` };
  }
  if (status.status === 'missing') return { ok: true, present: false };
  const begin = text.indexOf(beginMarker);
  const end = text.indexOf(endMarker, begin + beginMarker.length);
  if (end < 0) return { ok: false, error: 'out-of-order markers; refusing to edit' };
  return { ok: true, present: true, begin, end: end + endMarker.length };
}

function appendBlock(text, block) {
  return text.length === 0 ? `${block}\n` : `${text}\n${block}\n`;
}

function installOne(text, beginMarker, endMarker, block) {
  const loc = locateBlock(text, beginMarker, endMarker);
  if (!loc.ok) return { ok: false, changed: false, error: loc.error, text };
  if (loc.present) {
    const next = text.slice(0, loc.begin) + block + text.slice(loc.end);
    return { ok: true, changed: next !== text, text: next };
  }
  return { ok: true, changed: true, text: appendBlock(text, block) };
}

/**
 * Install (or refresh) both managed blocks. Returns
 * {ok, changed, path, backupPath, error?}.
 */
export function installPromptBlock({ env = process.env, file, dryRun = false, backupDir } = {}) {
  const path = resolveAgentsFile(env, file);
  let exists = existsSync(path);
  let text = '';
  if (exists) {
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      return { ok: false, changed: false, path, error: `cannot read ${path}: ${error && error.message ? error.message : String(error)}` };
    }
  }
  let next = text;
  for (const spec of [
    { begin: OUTER_BEGIN, end: OUTER_END, block: renderPromptBlock() },
    { begin: RULES_BEGIN, end: RULES_END, block: renderRulesBlock() },
  ]) {
    const res = installOne(next, spec.begin, spec.end, spec.block);
    if (!res.ok) return { ok: false, changed: false, path, error: res.error };
    next = res.text;
  }
  if (next === text) {
    return { ok: true, changed: false, path, backupPath: null };
  }
  if (dryRun) {
    return { ok: true, changed: true, dryRun: true, path, backupPath: null };
  }
  let backupPath = null;
  if (exists) {
    const b = backupFile(path, env, backupDir);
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
 * Remove only this plugin's managed blocks. Returns
 * {ok, changed, path, backupPath, error?}.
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
  // Validate both marker pairs before touching anything.
  for (const spec of BLOCKS) {
    const st = markerStatus(text, spec.begin, spec.end);
    if (st.status === 'unpaired' || st.status === 'duplicate') {
      return { ok: false, changed: false, path, error: `invalid ${spec.begin} markers; refusing to edit` };
    }
  }
  let next = text;
  // Remove the last block first so the earlier block's newline handling stays exact.
  for (const spec of [BLOCKS[1], BLOCKS[0]]) {
    const loc = locateBlock(next, spec.begin, spec.end);
    if (!loc.ok) return { ok: false, changed: false, path, error: loc.error };
    if (!loc.present) continue;
    let pre = next.slice(0, loc.begin);
    let post = next.slice(loc.end);
    if (pre.endsWith('\n')) pre = pre.slice(0, -1);
    if (post.startsWith('\n')) post = post.slice(1);
    next = pre + post;
  }
  if (next === text) return { ok: true, changed: false, path, backupPath: null };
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
  RULES_BEGIN,
  RULES_END,
  INNER_BEGIN,
  INNER_END,
  renderPromptBlock,
  renderRulesBlock,
  installPromptBlock,
  uninstallPromptBlock,
  promptBlockStatus,
  markerStatus,
};
