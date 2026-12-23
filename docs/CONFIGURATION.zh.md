# 配置与使用细节（中文）

本文件是 [README.md](../README.md) 的详细补充：身份判定、角色提示词、严格委派、成本闸门与 policy、外部 harness 调用。

## 1. 身份判定与覆盖

- **判定优先级**：`globalOverride` > `manual`（UI 手动切换/`agent_identity_override`）> bridge 标记（dsh-bridge 创建默认 Sub；`create --role main` 为显式例外）> runtime（会话头 `origin=subagent` 或 `delegationDepth>0` → Sub；`origin=side|rewind` 继承父会话）> 普通会话（Main）> unknown（managed，fail-open：不授予 Lead，消息身份降级为 External）。
- **project/task 层级**：最近含 `.git` 的祖先目录为 project 根；cwd 等于根 = project，仓库内真子目录 = task；无 git 时，项目根存在 `AGENTS.md` 且 cwd 位于 `tasks/<name>` 则视为 task，否则 project。
- **UI 手动切换**：会话头部 `Main | Sub` 分段开关；徽标显示 `自动` / `手动` / `全局`；`手动` 状态可「恢复自动」；`全局` 状态锁定分段，由 `policy.identity.globalOverride` 优先覆盖。runtime subagent 会话被手动切为 Main 时立即生效并显示 5 秒警告 toast（可「恢复自动」；`identity.toastWarnings=false` 仅关闭该警告）。
- **全局覆盖**：`policy.json` 的 `identity.globalOverride`（`null` 表示未设置）。可用 `agent_identity_policy` 工具或 `agent-identity policy --set/--patch-file` 修改；policy 修改热生效，无需重启。
- **跨会话消息身份**：`dsh_bridge send`/`reply`/`escalate` 在消息前附加可读身份头 `> 来自 **Lead**（主代理 · 项目级）`（子代理显示 `子代理 · 任务级`，外部显示 `外部`）；旧 `<agent-identity .../>` 信封仍可解析；外部 harness 可传 `--from-session` / `--from-name`；未知发送者标为 External。`reply`/`escalate` 通过 `$DSH_HOME/agent-identity/links.json` 的 `lead` / `lastInbound` 或运行时 parent 链解析目标（显式 `sessionId` 覆盖）；`escalate` 在正文前自动加 `[NEED_LEAD_DECISION]`。
- **创建来源 `createdBy`（v0.0.6）**：`user`（用户新建/默认）或 `dsh-bridge`（`dsh_bridge create` 创建；`create --role main` 只改角色不改创建来源）；`resolveIdentity` 输出、registry 持久化（旧条目缺字段时按 `source==='bridge'` 推导）、`status.effective.createdBy` 暴露；手动/全局身份覆盖不改变创建来源；矩阵按它区分 `origin=user|bridge`，`gateDecision.createdBy` 与 shell env `DSH_AGENT_CREATED_BY`、CLI `--created-by` 贯通。
- **消息头与反馈呈现（v0.0.5）**：`identity.messageHeaders` 默认 `{main:true, sub:true}`（主/子消息均可读身份头；设为 `false` 去头）；`identity.subFeedbackStyle` 默认 `request`（Sub→Main 保留可读头 + `source={kind:'dsh-bridge',form:'relay',senderSessionId,senderRole:'sub'}`，UI 显示「收到执行请求」），设为 `bubble` 时 Sub→Main 改用普通用户气泡 `source={kind:'user',form:'user'}`（仅 Main 目标生效，且保留 `messageHeaders.sub` 允许的头）；Main→Sub 恒 `source={kind:'user',form:'user'}`（普通气泡，v0.0.5 起默认保留可读头）；外部/未知目标保持可读头 + `form:'user'`。
- **交互模式与子代理自主测试（v0.0.5）**：`identity.interactionMode` 为 `monitoring`（默认）或 `bidirectional`（互斥、优先级平等）；`identity.subagentAutonomousTesting` 默认 `true`（仅 Sub：ON 作为次级统筹者用 agent-teams/subagent 派子团队做功能回归/A-B/边界异常/性能一致性验证，子团队只回摘要、Sub 独立验收裁决；OFF 不派子团队，直接决策或仅重大闸门上报；两款均保留小闸门自决/重大闸门 `[NEED_LEAD_DECISION]`/至多一条汇总/防双投）。Sub 的测试与结论须基于科学事实与项目假设，并从科学事实、统计与假设层综合选择最终方案；Main 不注入测试细则。动态段 `agent-identity:coordination` 每轮按当前 policy 渲染，切换后下一组装生效（不写历史/`AGENTS.md`）。
- **工具**：`agent_identity_status`、`agent_identity_override`、`agent_identity_policy`、`agent_identity_delegation`、`dsh_bridge`。
- **HTTP 路由（仅本机 Host，写操作要求同源头）**：`GET /agent-identity/session`、`POST /agent-identity/session/override`、`GET|POST /agent-identity/policy`、`GET /agent-identity/settings`、`GET /agent-identity/workspaces`、`POST /agent-identity/bridge/create`、`POST /agent-identity/bridge/send`、`GET /agent-identity/bridge/pending`、`POST /agent-identity/bridge/pending/clear`。
- **其他工具**：`agent-identity eval --explain` 查看闸门判定；`agent-identity status --json` 查看当前身份与闸门；`agent-identity policy --validate` 校验 policy。

## 2. 角色提示词文件（Lead / Sub）

- **默认位置**：`$DSH_HOME/agent-identity/prompts/lead.md` 与 `sub.md`。安装器写入官方模板，并在 `prompts/.installed.json` 记录 `version`、`installedAt`、`lead`、`sub`（官方 sha256）。Lead 默认章程为模式中性：要求派工写明验收标准与证据、按插件设置注入的交互模式（`monitoring`/`bidirectional`）行动、长轮次 hold/wait 到验收并回复 Sub 裁决（继续/收口）、仅重大闸门用 `[NEED_LEAD_DECISION]`，且 AgentTeams 成员/已通过团队或 handoff 路径送达的结果不再重复走 bridge；Sub 默认章程要求结果落盘 handoff/验收标记、一个任务至多一条最终汇报/合并 `reply`（次选/显式要求；若是 AgentTeams 成员或结果已通过团队/handoff 送达，则不再用 `dsh_bridge reply`/`escalate` 重复发送，除非 Lead 明确要求 bridge 副本）、小闸门自决并记录理由、仅重大闸门 `escalate`（`[NEED_LEAD_DECISION]`）、等裁决期间保持长轮次（继续则继续、收口才结束）。
- **读取优先级**：`policy.json` 的 `prompts.lead` / `prompts.sub`（显式外部路径；支持 `$DSH_HOME`、`~`、相对 home 路径）> `$DSH_HOME/agent-identity/prompts/<kind>.md` > 内置默认（Lead/Sub 均非空）。每次组装提示词时热读，编辑后无需重启；文件缺失、不可读或空白时回落内置默认；不写入会话历史 / `AGENTS.md`。
- **自定义**：直接编辑 `lead.md` / `sub.md`，或用 `policy.prompts.*` 指向任意路径（显式外部路径在安装/升级/卸载/`--purge` 中一律不触碰）。
- **升级行为**：未编辑文件（sha 等于安装记录）随官方模板自动同步；**用户编辑过的文件永不覆盖**（输出 `preserve-user-edit` 并保留记录）；缺失文件按官方模板重建；无 `.installed.json` 记录时保守不覆盖，仅当内容恰好等于新版官方模板时补记基线；文件不可读时保留。
- **卸载行为**：`uninstall.sh` 默认保留 `prompts/`（属于数据目录）；仅 `--purge`（真实写入 + 输入 `PURGE` 二次确认）删除，purge 前会把 `prompts/` 快照到 `$DSH_HOME/agent-identity-backup-purge-<stamp>/`。
- **官方模板**：随包提供于 `prompts/official/lead.md`、`prompts/official/sub.md`（可直接下载：`https://raw.githubusercontent.com/Turroise/dsh-agent-identity/main/prompts/official/lead.md` 与 `.../sub.md`）。
- **命令**：`agent-identity install-prompts [--dry-run] [--json]`、`agent-identity prompts-status [--json]`；`install.sh --no-prompt-files` 可跳过写入。
- **`AGENTS.md` 提示词块与备份**：`agent-identity install-prompt [--dry-run] [--json] [--file PATH] [--backup-dir DIR]` 写入两个 managed block；`install.sh` 真实模式自动传 `--backup-dir "$BACKUP"`，把安装前 `AGENTS.md` 原件备份到 `$DSH_HOME/agent-identity/backup/install-<stamp>/AGENTS.md`（与 `Done. Backups:` 打印目录一致）。回滚：`scripts/rollback.sh --list` 列出备份，`scripts/rollback.sh --backup <dir> --allow-real-profile` 从指定目录恢复（目录名以 `--list` 为准，可为 `install-*`/`uninstall-*` 等）。

## 3. 严格委派（Strict Delegation）与设置页

- **配置**：`policy.delegation = { strict:false, strictWorkspaces:[], blockedTools:[…] }`；默认 `strict=false`，`blockedTools` 默认 `['write','edit','apply_patch','bash','run_code']`（只读，不可经设置页提交）。
- **受保护工具（永不拦截）**：`dsh_bridge`、`subagent`、`subagent_fork`、`workflow`、`send_message`、`list_agents`、`wait_agent`、`interrupt_agent`、`ask_user_question`、`skill`、`todo_write`、`read`、`grep`、`glob`、`list`、`status`、`bridge`、`identity`、`settings`，以及所有 `agent_identity_*`、`agent_teams_*`、`task_board_*`、`schedule_*`；实际生效列表可由 `GET /agent-identity/settings` 读取。
- **作用范围**：仅影响有效 Main；Sub 免疫；工作区路径按 realpath 子树匹配（`/a` 不误中 `/ab`）；每次工具调用重读 policy，热生效无需重启。
- **拒绝语义**：返回 `StrictDelegationError` / `STRICT_DELEGATION_DENIED`，计数并写 `logs/delegation.log`。
- **已知局限**：strict 下 Main 不能运行 `bash`（无法静态判定只读命令）；若该工作区主代理需要 `bash`，请关闭 strict 或交由子代理/外部完成。
- **设置页（`settings.section`，id=`agent-identity`）字段**：`identity.lead.charterEnabled`、`identity.toastWarnings`、`identity.messageHeaders.{main,sub}`（主/子消息头开关）、`identity.subFeedbackStyle`（`request`/`bubble`，互斥选项；说明文案：子代理向主代理反馈时，在主代理消息流中的呈现方式，二选一）、`identity.interactionMode`（`monitoring`/`bidirectional`，互斥选项）、`identity.subagentAutonomousTesting`（开关）、`gate.enabled`、`gate.identityMatrix`（v0.0.6：8 行 × 2 列共 16 个开关，保存写完整 16 键且不写 `bypass`）、`gate.modelGateRules`（v0.0.6：规则列表，可添加/删除/编辑 provider/model/gated，空行 invalid 禁存不发 POST）。`delegation.strict`、`delegation.strictWorkspaces` 仍为设置页字段。
- **调研文档**：[STRICT_DELEGATION_RESEARCH.md](STRICT_DELEGATION_RESEARCH.md)。

## 4. 成本闸门与 policy.json

- **单一真源**：`$DSH_HOME/agent-identity/policy.json`（`DSH_AGENT_IDENTITY_HOME` / `DSH_AGENT_IDENTITY_POLICY` 可覆盖；`$DSH_HOME/cost-gate/policy.json` 是安装器生成的兼容软链，指向 `../agent-identity/policy.json`）。缺失/损坏/非法时回落默认并给出警告；`policy --init` 初始化。
- **实时模型路由（v0.0.6）**：provider/model 解析按 `assembleContext.modelSelection`（显式选择，provider 非空才采用）→ `agent.model.current()`（运行时实时选择）→ `session.requestHeader().config` → `agent.options`；修复请求头残留旧 provider 时把无 schedule 的当前模型（如 `opendesign/deepseek-v4.1-flash-eco-1214`）误判过闸；无 schedule 且未命中强制规则/矩阵 → 不过闸（`price=cheap`）、不注入成本闸门行。无 provider 的宿主上下文不注入（fail-safe）。
- **16 组合判定矩阵（v0.0.6 默认）**：`gate.identityMatrix` 为 16 个布尔键 `<role>.<level>.<origin>.<schedule>`：`role=main|sub`、`level=project|task`、`origin=user|bridge`（createdBy）、`schedule=scheduled|unscheduled`（路由是否解析到 schedule）；`true`=过闸、`false`=不过闸。默认 **所有 `*.scheduled=true`（含 `main.project.*`）与所有 `*.unscheduled=false`**；旧 `gate.bypass` 仅保留兼容（可写并校验布尔，但判定忽略）；旧 policy 缺矩阵时归一化默认，部分 patch 深合并。判定顺序：`gate.enabled=false` / `local-*` / 角色或层级 unknown → 不过闸（fail-open）；命中 `gate.modelGateRules` → 按规则；否则按 `identityMatrix[matrixKey]`。

| 角色 | 层级 | 创建来源 | 具备区间（scheduled，默认） | 不具备区间（unscheduled，默认） |
| --- | --- | --- | --- | --- |
| Main | project | user | 过闸 | 不过闸 |
| Main | project | bridge | 过闸 | 不过闸 |
| Main | task | user | 过闸 | 不过闸 |
| Main | task | bridge | 过闸 | 不过闸 |
| Sub | project | user | 过闸 | 不过闸 |
| Sub | project | bridge | 过闸 | 不过闸 |
| Sub | task | user | 过闸 | 不过闸 |
| Sub | task | bridge | 过闸 | 不过闸 |

- **窗口**（北京时间，仅周一至周五）：软窗（只停新派工）**08:40–09:00 / 13:40–14:00**；硬窗（真实高价）**09:00–12:00 / 14:00–18:00**；周末全天低价。窗口值以 `policy.json` 的 schedule 为准。
- **默认 schedule / 自定义 provider-model 规则**：`providerModelOverrides` 覆盖 `deepseek-official/*`、`opencode-go/deepseek-v4.1-flash`、`magpie-wb-common/workbuddy/deepseek-v4.1-flash` → `default`；`schedule:"none"|"flat"|"off"` 或未命中表示无 schedule（`unscheduled`，默认不过闸）；`local-*` 永不闸。override 可引用命名 schedule 并内联覆盖窗口/时区。`gate.modelGateRules`（v0.0.6，≤100 条）每项 `{provider, model, gated}`：provider/model 非空、trim 后精确匹配且区分大小写、支持 `*`；优先级 exact provider+model > `provider/*` > `*/model` > `*/*`；命中规则优先于矩阵（`gateSource="model-rule"`）：`gated=true` 强制过闸——即使该路由无内置 schedule，也按 `default` schedule 计算价格/下一低价/等待（synthetic），`gated=false` 永不过闸。无 schedule 且被矩阵 `unscheduled=true` 或规则强制过闸时同样按 `default` schedule 计价；未命中规则走矩阵。无效/重复 provider+model 被 policy 校验拒绝。
- **节假日/公告低价**：`$DSH_HOME/cost-gate/low-price-windows.txt`（每行 `<开始 YYYY-MM-DD HH:MM> | <结束 YYYY-MM-DD HH:MM> | <说明>`，开始闭/结束开）与 `dsh-cost-meter` 的 `config.peakHolidays`（`$DSH_HOME/storages/cost-meter/ledger.json`）取并集；读不到/格式异常即整层回落；命中即低价。
- **注入行与自动低价唤醒（v0.0.6）**：每轮注入 `[cost-gate] ` 开头的判定行（含身份、createdBy、是否过闸、gateSource/matrixKey、价格与下一低价边界）；不过闸/本地会话不注入；`policy.gate.prompt.contextOrder=4711`、`linePrefix='[cost-gate] '`。每次组装 `agent-identity:cost-gate` 时若判定 `gated=true` 且 `price!=='cheap'` 且 `waitSeconds>0`，fire-and-forget 调 `ensureLowPriceWake`：经可选 `ctx.get('watchers')`（turn-watcher 服务）注册/复用 `{kind:'time', name:'cost-gate-low-price', maxFires:1}` 到下一低价边界；同目标复用，不同目标的旧 active auto watch 先 cancel（reason `cost-gate-reschedule`），并发 in-flight 只注册一次，无服务/异常 fail-soft（不抛错、不阻塞注入）；不 sleep、不 `--force`、不依赖 `dsh-longer-turn`；真实 Host watcher 点火尚待真机观察。
- **提示词块**：`$DSH_HOME/AGENTS.md` 中两个受管块：`<!-- dsh-agent-identity:cost-gate:begin/end -->`（内含 `dsh:metered-only` 兼容标记，只写精简成本闸门规则与 skill 指针）与 `<!-- dsh-agent-identity:rules:begin/end -->`（通用身份/派工规则：消息头/反馈呈现/交互模式/子代理自主测试以插件设置为准（两种交互模式互斥、优先级平等），动态规则由 `agent-identity:coordination` 每轮注入；一个任务至多一条最终汇报、AgentTeams 成员/已由团队或 handoff 送达的结果不再用 `dsh_bridge reply`/`escalate` 双投（除非 Lead 明确要求 bridge 副本）、重大闸门才 `[NEED_LEAD_DECISION]`、长轮次裁决语义；不参与 metered-strip）。两块都只用 `$DSH_HOME` 占位，无本机路径/隐私/写死时间窗/本地模型/暂停细节；卸载同时删除两块；旧 `dsh:metered-only` 块不归本插件管理。
- **成本闸门 skill**：随包 `skills/cost-gate/SKILL.md` 安装到 `$DSH_HOME/skills/cost-gate/SKILL.md`（`skills.installed.json` 记录 sha；未编辑随升级同步，用户编辑保留并告警，卸载保留用户编辑）；列出窗口/等待/哨兵/长轮次/跨重启与排查细节，`AGENTS.md` 仅按需指向它。命令：`agent-identity install-skill|uninstall-skill|skill-status [--json] [--dry-run]`。
- **脚本**：安装到 `$DSH_HOME/cost-gate/bin/{enter_cheap.sh,cost_gate.sh,gated_run.sh,cost_gate_status.sh,self_test.sh}` 与 `lib/{window.sh,gate-eval.sh}`；常用参数 `--role/--level/--provider/--model/--session/--at/--dow/--probe/--force/--dry-run`；v0.0.6 起支持 `--created-by user|bridge|dsh-bridge` 并读取 `DSH_AGENT_CREATED_BY`，`gate-eval.sh` 将其传给 CLI，`cost_gate.sh`/`enter_cheap.sh`/`gated_run.sh` 透传；`CG_REASON` 形如 `<role>.<level>.<createdBy>.scheduled`（bridge 显示为 `*.bridge.scheduled`）。`agent-identity eval --explain` 输出 createdBy/gateSource/matrixKey/模型规则/legacy bypass(ignored)。
  - 前门：`bash $DSH_HOME/cost-gate/bin/enter_cheap.sh --reason "…"`（不过闸立即返回；过闸在高价阻塞到低价边界）
  - 收工：`bash $DSH_HOME/cost-gate/bin/cost_gate.sh --reason "…"`；长任务包装：`gated_run.sh --reason "…" -- <命令>`
  - 状态/取回：`bash $DSH_HOME/cost-gate/bin/cost_gate_status.sh [now|list|take|count]`
- **自动暂停**：本插件默认停用（`gate.autoPause.enabled=false`，`gate.sessionPause.mode="disabled"`），不执行全局 pause/resume。外部 `dsh-pause-resume` 插件仍可独立处于激活状态（其手动暂停/恢复不受本插件影响）；本插件不依赖、不自动调用它，其停用或保留由用户/Lead 另行决定。
- **长轮次（`dsh-longer-turn`）**：过闸会话在软/硬窗触发时不要结束长轮次，由 cost-gate hold probe 将长轮次 park 到低价边界；哨兵/watch 唤醒进入同一长轮次（未安装时自动降级）；另有 `dsh-bridge` pending hold probe（见 §5）。

## 5. 外部 harness（dsh-bridge）与项目/任务管理

- **DSH 工具**：`dsh_bridge`，参数 `action`（`list`/`read`/`send`/`reply`/`escalate`/`create`/`model`/`status`/`wait`/`raw`/`brief`）及其他字段（`sessionId`、`text`、`steer`、`cwd`、`preset`、`role`、`provider`、`model`、`effort`、`timeoutSec`、`pollSec`、`untilFile`、`method`、`args`、`fromSession`、`fromName`、`events`、`maxChars`、`withErrors`、`force` 等）。`send` 自动加可读发送者身份头；`create` 默认注册为 Sub（`role:"main"` 显式例外）；`send` 按目标会话身份与模型执行成本闸门检查（`force` 可跳过）；`reply`/`escalate` 解析 Lead/创建者/最后联系人并跳过派工闸门，`escalate` 自动在正文前加 `[NEED_LEAD_DECISION]`（已有则不重复）。`send`/`create` 会写入 `links.json` 以便后续 `reply`。`steer` 默认 `true`（所有跨会话消息默认插话）；`--steer`/`steer:true` 仅保留兼容旧调用。
- **原生投递与消息呈现（v0.0.4 起；v0.0.5 可配呈现）**：`dsh_bridge` 的 `send`/`reply`/`escalate` 优先经 Host 原生投递（`ctx.agents.get`，失败/冷会话用 `sessionController.resolveAgent`）；**所有跨会话消息（Main→Sub、Main→Main、Sub→Main 反馈）默认调用 `agent.steer()` 插话**，不等待目标轮次结束；仅当 Host agent 没有 `steer` 方法时回退 `agent.followup`。服务不可用时回落 RPC `session/prompt`（始终 `mode:'steer'`）；Host 可用但投递失败时不重复回退。v0.0.5 默认呈现：**Main→Sub 为普通用户气泡（`source={kind:'user',form:'user'}`）并保留可读身份头**（`identity.messageHeaders.main`，默认 `true`，关=去头）；**Sub→Main 保留可读身份头**（`identity.messageHeaders.sub`，默认 `true`）并用 `source={kind:'dsh-bridge',form:'relay',senderSessionId,senderRole:'sub'}`（UI 未知 kind 默认显示「收到执行请求」并标注来自会话）；`identity.subFeedbackStyle='bubble'` 时 Sub→Main 改 `source={kind:'user',form:'user'}`（仅 Main 目标）。**bubble 已知边界**：`source.kind='user'` 与真人输入不可区分，整句「结束本轮/收尾吧/wrap up」等可能触发 natural-end，`/long-turn` 无文本 arm 可能被消费；默认 `request` 安全，重要场景不建议 bubble。CLI 的 `send`/`reply`/`escalate` 先尝试 `POST /agent-identity/bridge/send`，路由不可用才回落直连 RPC。
- **去重与 pending hold（v0.0.4 实验性）**：`reply`/`escalate` 在 60 秒窗口内按 `sha256(sender|target|action|text)` 幂等去重（sidecar `$DSH_HOME/agent-identity/delivery-dedup.json`；`send` 不去重；重复被跳过时返回 `duplicate:true, skipped:true`）。`pending-bridge.json` 记录待回复/待裁决（默认 12h TTL，环境变量 `DSH_AGENT_IDENTITY_PENDING_TTL_MS` 可调；启动时清理过期或非存活会话记录），并经 `turnResident.registerHoldProbe('dsh-bridge')` 在长轮次中保持；`turnResident.notifyHoldChanged(sessionId)` 若存在则用于即时重检/唤醒（可选）。`dsh-longer-turn` 0.1.1 将 `dsh-bridge` 纳入异步唤醒 source 白名单并把 `probe:dsh-bridge` 视为 owned hold；0.1.0 无 notify 与白名单，清空后最多等待 30 秒 recheck 或下一次投递解除。
- **动态协作规则与自主测试（v0.0.5）**：`agent-identity:coordination` 段在每次组装时按当前 policy 渲染（`renderCoordinationSection`）：两种交互模式（`monitoring`/`bidirectional`）优先级平等、互斥，均含小闸门自决、重大闸门 `[NEED_LEAD_DECISION]`/`escalate`、一个任务至多一条汇总、AgentTeams/已送达不双投、长轮次 hold/wait 到裁决；Sub 的 `subagentAutonomousTesting` ON 时作为次级统筹者派子团队做四类验证（功能回归、A/B、边界/异常、性能/一致性），仅回摘要并由 Sub 独立验收裁决；OFF 时直接决策/上报；Sub 所有测试/决策须以科学事实与项目假设为设计依据，并从科学事实、统计、假设层综合定结论；Main 不注入测试细则。修改 `policy.json` 后热生效，下一组装应用。
- **CLI 安装路径**：**`$DSH_HOME/agent-identity/bin/dsh-bridge`**（通常 `~/.dsh/agent-identity/bin/dsh-bridge`，由 `install.sh` 生成的 wrapper，执行包内 `bin/dsh-bridge.mjs`）；同目录还有 `dsh-brief` 与 `agent-identity`。**告诉其他 harness 里的模型**时给出这个绝对路径与用法，例如：运行 `~/.dsh/agent-identity/bin/dsh-bridge list --json`；`... send <sessionId> "提示词"`（默认插话；`--steer` 仅兼容旧调用）；`... reply "汇报"` / `... escalate "待拍板问题"`（需 `--from-session` 或 `DSH_SESSION_ID`，可用 `--session <sid>` 显式指定目标）；`... create --cwd <dir> [--preset <id>] [--role main|sub]`；`... read <sid> 20`；`... model <sid> <provider> <model> [effort]`；`... wait <sid> --timeout 600`；`... brief <sid>`。
- **兼容的旧子命令**：`list [--running] [--json]`、`read <sid> [n]`、`send <sid> "<text>" [--steer]`（`--steer` 仅为兼容，默认已插话）、`create --cwd <dir> [--preset <id>]`、`model <sid> <provider> <model> [effort]`、`status <sid>`、`wait <sid> --timeout <sec> [--poll <sec>] [--until-file <path>]`、`raw <method> '<json>'`、`brief ...`。
- **旧独立 dsh-bridge 退役**：原独立 dsh-rpc 包由本插件承接；外部 harness 改用 `$DSH_HOME/agent-identity/bin/dsh-bridge`。卸载会移除 wrapper 与 `dsh_bridge` 工具（需 `--remove-plugin` 移除插件包/身份 UI），外部 harness 卸载后须停用；重装可恢复。
- **项目/任务管理建议**：用 `.git` 管理 project/task（`git init` 在项目根）——git 根=project、真子目录=task，同时是 DSH 指令加载的 project 根标记；工作区路径与实际目录一一对应（不要软链/多拼写混用）：strict 委派按 realpath 子树匹配，层级判定依赖 cwd 与 git 根。

## 6. 卸载与数据处理边界（摘要）

- 默认卸载保留 `$DSH_HOME/agent-identity/`（policy/registry/links/logs/backups/用户自定义 prompts）与 `$DSH_HOME/cost-gate/` 脚本/数据；仅显式 `--purge`（输入 `PURGE` 确认）删除数据目录；`--purge` 前自动快照到 `$DSH_HOME/agent-identity-backup-purge-<stamp>/`。
- v0.0.4 运行态 sidecar（v0.0.5/v0.0.6 未新增 sidecar；v0.0.6 自动低价唤醒只使用可选 Host watchers 服务运行时注册，不落盘本插件 sidecar）（`pending-bridge.json`、`delivery-dedup.json`）同属数据目录：默认卸载保留，`--purge` 删除；手工删除后下次启动按需重建。
- 卸载移除本插件写入的两个 `AGENTS.md` managed block、`agent-identity`/`dsh-bridge`/`dsh-brief` wrappers、`policy.json` 兼容软链、legacy-disable 块与未编辑的 `$DSH_HOME/skills/cost-gate/SKILL.md`（用户编辑的保留并告警）；`--remove-plugin` 同时 `dsh plugin --profile web remove dsh-agent-identity`（移除身份 UI 与 `dsh_bridge` 工具）。
- 旧 `<!-- dsh:metered-only -->` 块不在本插件管理范围（后续单独清理）。
- 安装器备份与回滚：`install.sh` 真实模式把本次安装前的文件（含 `$DSH_HOME/AGENTS.md` 原件）统一备份到 `$DSH_HOME/agent-identity/backup/install-<stamp>/`，并打印该目录；`rollback.sh --list --dsh-home "$HOME/.dsh"` 列出可用备份，`rollback.sh --backup <dir> --dsh-home "$HOME/.dsh" --allow-real-profile` 从指定目录恢复（目录名以 `--list` 为准）。
