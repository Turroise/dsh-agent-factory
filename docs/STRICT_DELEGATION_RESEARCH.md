# t14 — strict 委派层与插件设置页接口调研（只读）

- 任务：t14（architect），供 t15（host/core）与 t16（UI/ui）使用
- 日期：2026-12-22
- DSH 版本：`0.3.0-rc.4`
- 边界：只读调研；未改 live `~/.dsh`、未安装/重启服务。最小示例仅落在本地实验目录（不随仓库发布）。
- 共享契约（本文与实现对齐）：
  - `policy.delegation = { strict: boolean 默认 false, strictWorkspaces: string[] 绝对路径, blockedTools: string[] host 只读默认 }`
  - `policy.identity.lead.charterEnabled` 默认 `true`；`policy.identity.toastWarnings` 默认 `true`；`policy.gate.enabled` 已有。

## 0. 结论速览

| 问题 | 结论 | 关键证据 |
| --- | --- | --- |
| 工具调用前拦截 | 用 `ctx.on('tools/pre-execute', handler, { prepend: true })`（waterfall，可 deny/ask/cancel），可叠加 `ctx.tools.guard()` 单调兜底 | `docs/subsystems/tools.zh.md:545-557,965-974,1064-1081`；实测插件 `dsh-pause-resume/index.js:441-458`、`dsh-mnemon/lib/index.js:21004-21028` |
| 拦截失败语义 | 监听器抛错会被归一化为该次工具调用失败（不会崩 loop）；插件必须 try/catch 后 `return next()` 失败开放（fail-open），避免误伤全部工具 | `docs/tool-execution-pipeline.zh.md` 流程图 `pre -.->\|throw\| normalized`；`docs/subsystems/tools.zh.md:659` |
| 设置页 | `settings.section` slot（list/root，owner props `{close}`），注册 `{name:'settings.section', id:'agent-identity', order:50, label:()=>t(...), locale}`；组件可读 GlobalStandardProps（`useWorkspaces`/`useSessions` 等） | `dsh-client-ui-settings/lib/types/client/contract/slots.d.ts:93-107,220-226`；`dsh-client-ui-settings-general/lib/client.js`（`id:'general',order:0`） |
| policy 读写与热生效 | 沿用 `GET /agent-identity/policy`、`POST /agent-identity/policy {patch}`；host 调 `updatePolicy→reloadPolicy→service.refresh`，每次工具调用与下次 `assemble()` 读取新 policy，无需重启 | `plugin/lib/index.js:875-899`、`plugin/lib/policy.js:517-534`；`plugin/lib/delegation.js:164-198` |
| 工作区列表 | host：`ctx.workspaceRegistry.list()`（`Workspace.path` 已是 canonical realpath）+ 会话 `header.cwd` + `strictWorkspaces`，按 realpath 去重；client：`useWorkspaces(s=>s.items)`（`{workspaceId,path,title,sessionIds}`）+ `useSessions(s=>s.items)`（`cwd?`） | `dsh-workspace/lib/types/index.d.ts:224`、`types.d.ts:63-71`；`dsh-api-workspace-controller/lib/types/types.d.ts:13-25`、`client/model.d.ts:9-18`；`dsh-api-session-controller/lib/types/client/sessions/lineage.d.ts:16-39` |
| 路径边界 | realpath + 去尾斜杠；匹配必须 `c === w || c.startsWith(w + path.sep)`（根 `/` 特判），禁止裸 `startsWith` | `plugin/lib/delegation.js:59-101`（已实测 `/a` 不匹配 `/ab`） |
| strict 默认禁止集 | `['write','edit','apply_patch','bash','run_code']`；受保护工具永不拦（`dsh_bridge`/`subagent`/`subagent_fork`/`workflow`/`send_message`/`read`/`grep`/`glob`/`ask_user_question`/`skill`/`todo_write`/`agent_identity_*`/`agent_teams_*`/`task_board_*`/`schedule_*` 等） | `plugin/lib/delegation.js:12-31`；内置工具名见 `docs/tool-catalog.zh.md:29,39` |

## 1. DSH 工具调用前拦截机制

### 1.1 主推荐：`tools/pre-execute` waterfall + `ctx.tools.guard()`

**签名与决策形状**（`docs/subsystems/tools.zh.md:1064-1081`、`:628-659`）：

```ts
ctx.on('tools/pre-execute', async (exec, next) => PreToolDecision, { prepend: true })
// PreToolDecision =
//   | { kind: 'allow' }
//   | { kind: 'deny'; reason: string; info?: ToolErrorInfo }   // info={name, code, reason?}
//   | { kind: 'cancel' }
//   | { kind: 'ask'; reason?: string; displayReason?: { en: string; [locale: string]: string } }
// next() 返回下游默认决策（通常为 allow）；可直接短路返回 deny。
```

- `ctx.tools.guard((exec) => string | { reason, info? } | undefined)`：**单调最终拒绝**，没有 allow 返回值，无法被后续监听器撤销（`docs/subsystems/tools.zh.md:545-557,965-974`）。返回 `undefined` 放行。
- 顺序：`tools/pre-execute` waterfall → 审批（`ask`）→ 已注册 guards → `tools/execute` 包装 → 工具体（`docs/tool-execution-pipeline.zh.md` 流程图；`docs/subsystems/tools.zh.md:628-659`）。
- scope 过滤：`tools/pre-execute` 与 `tools/execute` 等按 agent scope 过滤，agent-scoped 监听器只收该 agent 的调用（`docs/subsystems/tools.zh.md:1041-1081`）。
- 异步监听必须观察 `exec.signal`；registry 在监听器 settle 后复查取消（`docs/subsystems/tools.zh.md:1068-1081`）。
- 注册选项 `{ prepend: true }` 在现网插件被实际使用：`dsh-mnemon/lib/index.js:21004-21028`（`ctx.on("tools/pre-execute", async (execution,next)=>{...}, {prepend:true})`，返回 `ask`/`deny`）；`dsh-pause-resume/index.js:441-458`（返回 `{kind:'deny', reason}`，按工具名与 `run_in_background` 拦截）。

**payload 形状**（`ToolExecution`，`docs/subsystems/tools.zh.md:396-427,509-528`）：

| 字段 | 说明 |
| --- | --- |
| `exec.name` | 工具名（string） |
| `exec.arguments` | 已解析、冻结的 JSON 参数（不可改写，`docs/subsystems/tools.zh.md:659`） |
| `exec.agent` | 调用方 Agent（独立服务调用可能缺失） |
| `exec.signal` | 调用方取消信号（AbortSignal） |
| `exec.callId` / `exec.rootCallId` | 调用身份 |
| `exec.parent` | PTC 程序内子调用时存在（存在即表示 program call） |
| `exec.definition` / `exec.host` | 解析到的定义 / 主机目标 |

**取会话 cwd 与有效身份**（host 插件内）：

- 会话 id：`exec.agent?.session?.header?.id ?? exec.agent?.session?.id`（现网 `plugin/lib/index.js:129-131` `callerSessionId`）。
- cwd：`exec.agent?.session?.header?.cwd`（`SessionHeader.cwd` 定义见 `dsh-session/lib/types/types.d.ts:60-75`；现网 `plugin/lib/index.js:209-210` 同源）。
- 有效身份：先 `observeAgent(exec.agent)`（若尚未入 registry），再 `service.status(sid)`；判定取 `effective.role === 'main'`。现网 `plugin/lib/index.js:295-307` 的 `delegationInfo` 与 `plugin/lib/delegation.js:171-195` 的 `evaluate()` 即此路径。

**失败/异常影响**：

- 监听器抛错或返回非法值时，流水线把该次工具调用归一化为失败结果（`pre -.->|throw| normalized`，`docs/tool-execution-pipeline.zh.md`；`docs/subsystems/tools.zh.md:659` 说明拒绝与异常的呈现），不会终止当前回合/loop；但会让**被监听器覆盖的每个工具调用**都失败，因此必须 `try { ... } catch { return next() }` 失败开放。
- 当前实现 `plugin/lib/delegation.js:164-198`：`evaluate()` 全程 try/catch，异常返回 `undefined`（放行）；`preExecute()` 在 `next` 非函数时回 `{kind:'allow'}`；`guard()` 同源复用 `evaluate()`。`plugin/lib/index.js:574-587` 同时注册两者，任一注册失败仅记 warn。

### 1.2 其它机制对比（为何不选）

| 机制 | 能力 | 局限 / 结论 |
| --- | --- | --- |
| `tools/execute` waterfall（`docs/subsystems/tools.zh.md:1017-1032`） | 环绕分发，可替换 signal、做超时/重试/指标 | 语义是包装执行；虽可不调 `next()` 直接返回失败结果，但属于执行层而非策略层，不能 `ask`/走审批；不推荐作为主拦截点 |
| `tools/post-execute`（`:1041-1057`） | 执行后 accept/replace/block | 工具已执行，副作用已发生；仅可补救，不适合 strict 禁止 |
| `ctx.tools.restrict({ allow, deny })`（`:240-256,868-877`） | 按作用域隐藏继承工具（模型看不到、不可调用） | 作用域级、静态且不可 `run_code`；工具集在每步 `ToolStep` 捕获（`:309`），按会话动态切换与恢复需重建作用域，且用户可能在 strict 切换后仍看不到工具，误伤面大；不推荐 |
| 权限预设 `ctx.permissionPresets`（`docs/subsystems/permission-presets.zh.md`） | 捆绑 sandbox 模式 + approval 策略 | 没有按工具名的 deny 语义；不适用 |
| Hook bridge（`PreToolUse`/`PostToolUse`，`docs/subsystems/session.md:1064`） | 外部 hook 桥接记录 `hook/invoked`/`hook/result` | 当前安装无 `dsh-hook-protocol` 包（`ls .../node_modules/@deepseek-ai | grep hook` 无结果）；非插件 API，不采用 |
| PTC `run_code`（`docs/tool-catalog.zh.md:29,844-886`） | 程序内子调用进入同一受守卫流水线 | strict 必须把 `run_code` 列入 blockedTools，否则 Main 可在程序内绕过直接调用 write/bash；子调用同样经 `tools/pre-execute` 拦截 |

### 1.3 当前实现位置（t15 已落地，供复核）

- `plugin/lib/delegation.js`
  - 常量：`DEFAULT_BLOCKED_TOOLS`（:12）、`PROTECTED_TOOL_NAMES`/`PROTECTED_TOOL_PREFIXES`（:16-29）。
  - 纯函数：`resolveDelegationPolicy`（:30-44）、`effectiveBlockedTools`（:47-50）、`normalizeWorkspacePath`（:53-67）、`isPathWithin`（:80-86）、`matchStrictWorkspace`（:89-100）、`decideDelegation`（:112-124）、`createDelegationGuard`（:127-223）。
  - 拒绝形状：`{ kind:'deny', reason: decision.message, info:{ name:'StrictDelegationError', code:'STRICT_DELEGATION_DENIED' } }`（:196-201）；记录 `delegation.log`（:152-160）。
- `plugin/lib/index.js:285-307` 构造 guard 与 `delegationInfo`；`:574-587` 注册 `tools/pre-execute`（prepend）+ `ctx.tools.guard()`；`:661-679` `agent_identity_status` 附带 delegation 信息。
- `plugin/lib/policy.js:56-62` 默认 `delegation`；`:227-260` 校验；`:518-547` patch 白名单（`blockedTools` 只读）。

## 2. 插件设置页扩展方式

### 2.1 `settings.section` slot（推荐）

- 声明与契约：`dsh-client-ui-settings/lib/types/client/contract/slots.d.ts:93-107`（`'settings.section'`: `kind:'list'`, `scope:'root'`, owner `SettingsSectionOwnerProps`），`:220-226`（owner props `{ close: () => void }`）。
- 渲染路径：外壳 `ui-settings-general` 注册 `settings.section.view` 工厂（`dsh-client-ui-settings/README.zh.md:45`），设置面板和插件页都经它渲染；按 `id` 匹配，传入 `close`。
- 注册形状（参考内置 `general`：`dsh-client-ui-settings-general/lib/client.js`，`{name:'settings.section', id:'general', order:0, label:()=>t(...), locale:NS}`；内置另有 `models` order 10、`agent-presets` order 20）：

```js
ctx.slots.inject('settings.section', () => ctx.slots.register({
  name: 'settings.section',
  id: 'agent-identity',
  order: 50,
  label: () => t('settingsTitle'),   // thunk，随 locale 重算
  locale: NS,
}, AgentIdentitySettingsSection));
```

- 组件 props：`{ close, useWorkspaces, useSessions, usePanelInfo, useResource, useContextMenu, useRemoteAccess, useSessionRetainInfo, useSessionAccess, ... }`（`close` 来自 owner props；其余为 GlobalStandardProps：`dsh-client-ui-workspace/lib/types/client/index.d.ts:52`、`dsh-client-ui-session/lib/types/client/index.d.ts:59-65`、`dsh-client-ui-layout/lib/types/client/index.d.ts:30-33`、`dsh-client-ui-conversation/lib/types/client/contract/slots.d.ts:510-513`）。
- 可选导航图标：`ctx.slots.inject('settings.section.icon', ...)`，注册 id 必须等于 section id（`slots.d.ts:110-116`；`README.zh.md:47`）。
- 托管 disposer：`ctx.effect(() => dispose)`（参考 `dsh-later/lib/client.js:7134-7138`）。

**为什么不走 Config schema 表单**：Cordis Config + `ctx.settings`/ConfigEditor（`docs/subsystems/settings.zh.md`、`docs/cookbook/adding-a-settings-card.zh.md`）会把值写进 profile patch 层，与本插件「`policy.json` 单一真源」冲突，形成第二真源；因此设置页只做 UI，读写仍走插件自己的 HTTP 路由与 `policy.json`。

### 2.2 读写 policy 与热生效

- 路由（`plugin/lib/index.js`）：
  - `GET /agent-identity/policy` → `{ok:true, policy}`（:875-879）
  - `POST /agent-identity/policy` `{patch:{...}}` → 校验白名单 → `updatePolicy` → `reloadPolicy()` → `service.refresh()` → `{ok:true, policy}`（:880-899）
  - `GET /agent-identity/workspaces` → `{ok:true, workspaces:[path]}`（:900-905）
  - `GET /agent-identity/settings` → `{ok:true, policy, blockedTools, defaultBlockedTools, protectedTools, workspaces:[{id,path,title}], effective:{strict,strictWorkspaces,charterEnabled,toastWarnings,gateEnabled}}`（:906-928）
- 写实现：`policy.js:517-534` `updatePolicy`（`assertAllowedPatch` → `mergeDeep` → `validatePolicy` → `savePolicy`）；深合并 `mergeDeep` 规则：对象递归合并，数组与标量整体替换（`policy.js:388-403`）。
- 热生效：guard 每次工具调用 `readPolicy()`（`delegation.js:146-154` 调 `reloadPolicy`）；Lead 章程 `text` 回调每次 `assemble()` 读当前 policy（`index.js:445-447`）；客户端设置页保存后回显响应里的 `policy`，身份开关轮询 `revision` 生效。
- 最小示例（仅临时目录，`node --check` 通过）：`experiments/t14-settings-example/client-settings-section.js`、`experiments/t14-settings-example/host-settings-payload.js`。

### 2.3 设置页应暴露的开关（最终契约）

| UI 项 | policy 字段 | 默认 | patch 白名单 | 说明 |
| --- | --- | --- | --- | --- |
| strict 委派总开关 | `delegation.strict` | `false` | 可写 | true 时对 strictWorkspaces 内 effective Main 生效 |
| strict 工作区 | `delegation.strictWorkspaces` | `[]` | 可写（绝对路径，`~` 可） | 支持父目录覆盖子目录（边界安全） |
| 禁止工具集 | `delegation.blockedTools` | `['write','edit','apply_patch','bash','run_code']` | **只读**（提交即 400） | host 只读默认；受保护工具永不拦 |
| Lead 委派章程 | `identity.lead.charterEnabled` | `true` | 可写 | 兼容旧 `identity.lead.enabled`（`charterEnabled ?? enabled ?? true`） |
| 身份切换 warning toast | `identity.toastWarnings` | `true` | 可写 | runtime-subagent→Main 手动切换的 5s toast |
| 成本闸门 master | `gate.enabled` | `true` | 可写（已有） | 闸门总开关 |
| （只读展示）自动暂停 | `gate.autoPause.enabled` | `false` | 可写但建议只读 | v0.0.1 默认停用 |

## 3. 工作区列表来源与父子路径树规范

### 3.1 来源

- **host 权威**：`ctx.workspaceRegistry.list()` → `Workspace[]`（`dsh-workspace/lib/types/index.d.ts:217-224`）；`Workspace` 字段 `{id, path, title, createdAt, updatedAt, ...}`，`path` 是创建时 `fs.realpath` 的 canonical 目录（`dsh-workspace/lib/types/types.d.ts:63-71`）；`resolveByPath(path)` 可只读解析（`:327-333`）。
- **host 补充**：`ctx.sessions` 的会话 `header.cwd`（`dsh-session/lib/types/types.d.ts:75`）与 identity registry 里记录的 `cwd`；当前 `listWorkspaces()`（`plugin/lib/index.js:316-363`）合并 registry + registry entries + sessions + strictWorkspaces，经 `normalizeWorkspacePath` 去重。
- **client**：`useWorkspaces(s => s.items)` 返回 `WorkspaceView[]` `{workspaceId, path, title, sessionIds, createdAt, updatedAt}`（`dsh-api-workspace-controller/lib/types/types.d.ts:13-25`；快照 `WorkspaceSnapshot{items, archivedSessionIds, pinnedSessionIds, state, phase, error}`，`client/model.d.ts:9-18`）；`useSessions(s => s.items)` 返回 `SessionListEntry[]`，含 `cwd?`（`dsh-api-session-controller/lib/types/client/sessions/lineage.d.ts:16-39`）。`path` 已 canonical，可直接作为 strictWorkspaces 候选。
- 设置页建议：优先 `useWorkspaces`（+ `useSessions` 的 cwd 补充），不可用时回落 `GET /agent-identity/settings` 的 `workspaces`。

### 3.2 规范化与父子路径树规范

1. `trim`；`~` / `~/…` 展开到 `$HOME`；只接受绝对路径（相对路径拒绝）。
2. `path.resolve` 后用 `fs.realpathSync`（目录不存在时回落 resolved 值并去尾斜杠）；根 `/` 保留。
3. 去重键 = 规范化后的路径字符串（POSIX 大小写敏感；Windows 盘符需按平台 `path.sep`，当前环境为 POSIX）。
4. 父子判定（**边界安全**）：`w === '/' ? c.startsWith('/') : (c === w || c.startsWith(w + path.sep))`；禁止 `c.startsWith(w)`（防 `/a` 匹配 `/ab`）。现网 `delegation.js:80-100` 已实现；实测：`isPathWithin('/a','/ab') === false`、`isPathWithin('/a','/a') === true`、`isPathWithin('/a/b','/a') === true`。
5. 树生成：按路径段排序；节点 = 工作区/会话 cwd 规范化路径；选中父节点即覆盖其所有后代（不需要逐个加入 strictWorkspaces）；显示上父节点缩进子节点；同路径只出现一次。
6. 已消失目录：保留已记录值但 UI 标注「目录不存在」；匹配时 realpath 失败回落 resolved 字符串仍可前缀比较。

## 4. strict 模式下建议禁止的工具集合与误伤分析

### 4.1 默认禁止（`DEFAULT_BLOCKED_TOOLS`）

| 工具 | 实际注册名证据 | 禁止理由 |
| --- | --- | --- |
| `write` | `dsh-tool-fs`（`docs/tool-catalog.zh.md:39`） | 直接写文件，重活应委派 |
| `edit` | 同上 | 直接改文件 |
| `apply_patch` | 同上（`applyPatch` 未设时跟随 `edit`） | 批量补丁修改 |
| `bash` | shell 工具（POSIX `bash` / Windows `pwsh`；见 `dsh-pause-resume/index.js:448-454` 注释） | 任意命令执行，可写文件/跑计算，且无法静态区分只读命令 |
| `run_code` | PTC 根注册表唯一直接工具（`docs/tool-catalog.zh.md:29,844-886`） | 程序内可绑定并调用其他工具；不拦则可绕过以上限制 |

### 4.2 保留给主代理（受保护，永不拦，见 `delegation.js:16-31`）

- 读/查：`read`、`read_image`、`grep`、`glob`、`list`、`status`、`bridge`。
- 委派/通信：`dsh_bridge`、`subagent`、`subagent_fork`、`workflow`、`send_message`、`list_agents`、`wait_agent`、`interrupt_agent`、`agent_teams_*`、`task_board_*`。
- 决策/计划：`ask_user_question`、`skill`、`todo_write`、`schedule_*`。
- 身份/策略：`agent_identity_status`、`agent_identity_override`、`agent_identity_policy`、`agent_identity_delegation`。

### 4.3 误伤分析（用户要求先确认并验证误伤）

1. **只读 shell 命令被禁**：`bash` 是单一工具名，无法按 `git status`/`ls` 等只读命令放行；strict 下 Main 的只读检查须用 `read`/`glob`/`grep`。属于设计取舍，必须在设置页/README 明示。
2. **收工成本闸门 `cost_gate.sh`**：用户级规则要求主代理收工接 `bash ~/.dsh/cost-gate/bin/cost_gate.sh`，strict 下 `bash` 被禁会阻断该收尾。缓解：strict 只在用户显式加入 `strictWorkspaces` 的工作区生效（默认关闭）；需要收尾时由 Sub 执行或用户关闭 strict；拒绝消息明确提示「delegate or disable strict in Settings」（`delegation.js:103-106`）。
3. **不拦子代理**：判定仅 `effective.role === 'main'`（`delegation.js:121`），Sub 可正常 `bash`/`write`；被委派的子会话保留其工具。
4. **身份未知/未入 registry**：`getIdentity` 返回空 → 不拦（fail-open）。风险：strict 下未判定身份的主会话可绕过；缓解：strict 默认关闭 + 仅对已知 Main 生效；可后续在 strict 模式下把 unknown 视作受管（需另行裁定）。
5. **工具改名/平台差异**：`pwsh`（Windows）或 MCP/自定义同名之外的工具不在默认集；当前 POSIX 环境 shell 为 `bash`。若部署使用 `pwsh`，建议把 `pwsh` 加入 `blockedTools`（host 只读默认，需改代码默认集）。
6. **拦截器自身故障**：`evaluate()` try/catch fail-open，不会因插件异常卡死工具；若 `tools/pre-execute` 注册失败仅 warn（`index.js:577-583`），`ctx.tools.guard` 仍兜底。
7. **PTC 子调用**：程序内子调用也走流水线（`docs/subsystems/tools.zh.md:628-659`），且 `run_code` 本身被拦，双保险。
8. **验证方式**：单测覆盖 `decideDelegation`（advisory/strict、protected、not-main、outside workspace、`/a` vs `/ab`）；新会话端到端（≤3 个测试会话复用）确认 Main 在 strict 工作区调用 `bash`/`write` 被拒且 `read`/`dsh_bridge` 可用，Sub 不受影响。

## 5. 设置页与 t15/t16 交接

- **t15（host/core）**：保持 `delegation {strict, strictWorkspaces, blockedTools}` 默认与白名单（`blockedTools` 只读）；`identity.lead.charterEnabled` 与 `identity.toastWarnings` 校验/默认/patch 白名单；`GET /agent-identity/settings`、`/workspaces` 已加；`tools/pre-execute`+`guard` fail-open；`listWorkspaces` realpath 去重。
- **t16（UI）**：`settings.section` 注册（`id:'agent-identity'`, `order:50`）；字段见 §2.3；保存走 `POST /agent-identity/policy {patch}`（只 patch `delegation.strict`、`delegation.strictWorkspaces`、`identity.lead.charterEnabled`、`identity.toastWarnings`、`gate.enabled`）；`blockedTools` 只读展示；工作区候选来自 `useWorkspaces(s=>s.items)` + `useSessions` 的 cwd，按 realpath 去重、父路径覆盖子路径。

## 6. 验证记录

- `node --check experiments/t14-settings-example/client-settings-section.js` → exit 0
- `node --check experiments/t14-settings-example/host-settings-payload.js` → exit 0
- `node --input-type=module -e` 导入 `plugin/lib/delegation.js`：`DEFAULT_BLOCKED_TOOLS` 输出 `["write","edit","apply_patch","bash","run_code"]`；`isPathWithin('/a','/ab')=false`、`isPathWithin('/a','/a')=true`、`isPathWithin('/a/b','/a')=true`；Main+bash+strict 命中 blocked、Sub 不拦（`not-main`）。
- 只读：未写 `~/.dsh`、未安装/重启；live 下 `~/.dsh/agent-identity` 不存在（t1 验证）。

## 7. 风险与未决

- `identity.lead.enabled` 与 `charterEnabled` 并存：需保持兼容读（当前 `index.js:445` 已 `charterEnabled ?? enabled`）。
- strict 默认关闭，用户需在设置页显式选工作区；`blockedTools` 只读（用户不能自定义禁止集，如需放宽只能改代码/关闭 strict）。
- `pwsh` 平台默认集未含；当前环境无影响。
- 未知身份 fail-open 是已记录风险。
