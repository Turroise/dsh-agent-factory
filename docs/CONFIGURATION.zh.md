# 配置与使用细节（中文）

本文件是 [README.md](../README.md) 的详细补充：身份判定、角色提示词、严格委派、成本闸门与 policy、外部 harness 调用。

## 1. 身份判定与覆盖

- **判定优先级**：`globalOverride` > `manual`（UI 手动切换/`agent_identity_override`）> bridge 标记（dsh-bridge 创建默认 Sub；`create --role main` 为显式例外）> runtime（会话头 `origin=subagent` 或 `delegationDepth>0` → Sub；`origin=side|rewind` 继承父会话）> 普通会话（Main）> unknown（managed，fail-open：不授予 Lead，消息身份降级为 External）。
- **project/task 层级**：最近含 `.git` 的祖先目录为 project 根；cwd 等于根 = project，仓库内真子目录 = task；无 git 时，项目根存在 `AGENTS.md` 且 cwd 位于 `tasks/<name>` 则视为 task，否则 project。
- **UI 手动切换**：会话头部 `Main | Sub` 分段开关；徽标显示 `自动` / `手动` / `全局`；`手动` 状态可「恢复自动」；`全局` 状态锁定分段，由 `policy.identity.globalOverride` 优先覆盖。runtime subagent 会话被手动切为 Main 时立即生效并显示 5 秒警告 toast（可「恢复自动」；`identity.toastWarnings=false` 仅关闭该警告）。
- **全局覆盖**：`policy.json` 的 `identity.globalOverride`（`null` 表示未设置）。可用 `agent_identity_policy` 工具或 `agent-identity policy --set/--patch-file` 修改；policy 修改热生效，无需重启。
- **跨会话消息身份**：`dsh_bridge send` 在消息前附加 `<agent-identity sender="Lead|Member|External" name="…" role="Main|Sub|Unknown" level="project|task" session="…"/>`；外部 harness 可传 `--from-session` / `--from-name`；未知发送者标为 External。
- **工具**：`agent_identity_status`、`agent_identity_override`、`agent_identity_policy`、`agent_identity_delegation`、`dsh_bridge`。
- **HTTP 路由（仅本机 Host，写操作要求同源头）**：`GET /agent-identity/session`、`POST /agent-identity/session/override`、`GET|POST /agent-identity/policy`、`GET /agent-identity/settings`、`GET /agent-identity/workspaces`、`POST /agent-identity/bridge/create`。
- **其他工具**：`agent-identity eval --explain` 查看闸门判定；`agent-identity status --json` 查看当前身份与闸门；`agent-identity policy --validate` 校验 policy。

## 2. 角色提示词文件（Lead / Sub）

- **默认位置**：`$DSH_HOME/agent-identity/prompts/lead.md` 与 `sub.md`（`sub.md` 可为空）。安装器写入官方模板，并在 `prompts/.installed.json` 记录 `version`、`installedAt`、`lead`、`sub`（官方 sha256）。
- **读取优先级**：`policy.json` 的 `prompts.lead` / `prompts.sub`（显式外部路径；支持 `$DSH_HOME`、`~`、相对 home 路径）> `$DSH_HOME/agent-identity/prompts/<kind>.md` > 内置默认（Sub 默认空）。每次组装提示词时热读，编辑后无需重启；文件缺失、不可读或空白时回落内置默认；不写入会话历史 / `AGENTS.md`。
- **自定义**：直接编辑 `lead.md` / `sub.md`，或用 `policy.prompts.*` 指向任意路径（显式外部路径在安装/升级/卸载/`--purge` 中一律不触碰）。
- **升级行为**：未编辑文件（sha 等于安装记录）随官方模板自动同步；**用户编辑过的文件永不覆盖**（输出 `preserve-user-edit` 并保留记录）；缺失文件按官方模板重建；无 `.installed.json` 记录时保守不覆盖，仅当内容恰好等于新版官方模板时补记基线；文件不可读时保留。
- **卸载行为**：`uninstall.sh` 默认保留 `prompts/`（属于数据目录）；仅 `--purge`（真实写入 + 输入 `PURGE` 二次确认）删除，purge 前会把 `prompts/` 快照到 `$DSH_HOME/agent-identity-backup-purge-<stamp>/`。
- **官方模板**：随包提供于 `prompts/official/lead.md`、`prompts/official/sub.md`（可直接下载：`https://raw.githubusercontent.com/Turroise/dsh-agent-identity/main/prompts/official/lead.md` 与 `.../sub.md`）。
- **命令**：`agent-identity install-prompts [--dry-run] [--json]`、`agent-identity prompts-status [--json]`；`install.sh --no-prompt-files` 可跳过写入。

## 3. 严格委派（Strict Delegation）与设置页

- **配置**：`policy.delegation = { strict:false, strictWorkspaces:[], blockedTools:[…] }`；默认 `strict=false`，`blockedTools` 默认 `['write','edit','apply_patch','bash','run_code']`（只读，不可经设置页提交）。
- **受保护工具（永不拦截）**：`dsh_bridge`、`subagent`、`subagent_fork`、`workflow`、`send_message`、`list_agents`、`wait_agent`、`interrupt_agent`、`ask_user_question`、`skill`、`todo_write`、`read`、`grep`、`glob`、`list`、`status`、`bridge`、`identity`、`settings`，以及所有 `agent_identity_*`、`agent_teams_*`、`task_board_*`、`schedule_*`；实际生效列表可由 `GET /agent-identity/settings` 读取。
- **作用范围**：仅影响有效 Main；Sub 免疫；工作区路径按 realpath 子树匹配（`/a` 不误中 `/ab`）；每次工具调用重读 policy，热生效无需重启。
- **拒绝语义**：返回 `StrictDelegationError` / `STRICT_DELEGATION_DENIED`，计数并写 `logs/delegation.log`。
- **已知局限**：strict 下 Main 不能运行 `bash`（无法静态判定只读命令）；若该工作区主代理需要 `bash`，请关闭 strict 或交由子代理/外部完成。
- **设置页（`settings.section`，id=`agent-identity`）字段**：`identity.lead.charterEnabled`、`identity.toastWarnings`、`gate.enabled`、`delegation.strict`、`delegation.strictWorkspaces`。
- **调研文档**：[STRICT_DELEGATION_RESEARCH.md](STRICT_DELEGATION_RESEARCH.md)。

## 4. 成本闸门与 policy.json

- **单一真源**：`$DSH_HOME/agent-identity/policy.json`（`DSH_AGENT_IDENTITY_HOME` / `DSH_AGENT_IDENTITY_POLICY` 可覆盖；`$DSH_HOME/cost-gate/policy.json` 是安装器生成的兼容软链，指向 `../agent-identity/policy.json`）。缺失/损坏/非法时回落默认并给出警告；`policy --init` 初始化。
- **8 项判定矩阵**（`gated = gate.enabled && hasSchedule(provider/model) && !local && !bypass[role+level]`）：

| 案例 | 身份 | 层级 | schedule | 过闸 |
| --- | --- | --- | --- | --- |
| a | Main | project | 无 | 否 |
| b | Main | project | 有 | 否（主项目豁免） |
| c | Main | task | 有 | 是 |
| d | Main | task | 无 | 否 |
| e | Sub | project | 有 | 是 |
| f | Sub | project | 无 | 否 |
| g | Sub | task | 有 | 是 |
| h | Sub | task | 无 | 否 |

- **窗口**（北京时间，仅周一至周五）：软窗（只停新派工）**08:40–09:00 / 13:40–14:00**；硬窗（真实高价）**09:00–12:00 / 14:00–18:00**；周末全天低价。窗口值以 `policy.json` 的 schedule 为准。
- **默认 schedule**：`providerModelOverrides` 覆盖 `deepseek-official/*`、`opencode-go/deepseek-v4.1-flash`、`magpie-wb-common/workbuddy/deepseek-v4.1-flash` → `default`；`schedule:"none"|"flat"|"off"` 或未命中表示无 schedule（不过闸）；`local-*` 永不闸。override 可引用命名 schedule 并内联覆盖窗口/时区。
- **节假日/公告低价**：`$DSH_HOME/cost-gate/low-price-windows.txt`（每行 `<开始 YYYY-MM-DD HH:MM> | <结束 YYYY-MM-DD HH:MM> | <说明>`，开始闭/结束开）与 `dsh-cost-meter` 的 `config.peakHolidays`（`$DSH_HOME/storages/cost-meter/ledger.json`）取并集；读不到/格式异常即整层回落；命中即低价。
- **注入行**：每轮注入 `[cost-gate] ` 开头的判定行（含身份、是否过闸、价格与下一低价边界）；不过闸/本地会话不注入；`policy.gate.prompt.contextOrder=4711`、`linePrefix='[cost-gate] '`。
- **提示词块**：`$DSH_HOME/AGENTS.md` 中 `<!-- dsh-agent-identity:cost-gate:begin/end -->` 外层块（内含 `dsh:metered-only` 兼容标记），只写成本闸门规则（`$DSH_HOME` 占位，无本机路径/隐私）；卸载只删外层块；旧 `dsh:metered-only` 块不归本插件管理。
- **脚本**：安装到 `$DSH_HOME/cost-gate/bin/{enter_cheap.sh,cost_gate.sh,gated_run.sh,cost_gate_status.sh,self_test.sh}` 与 `lib/{window.sh,gate-eval.sh}`；常用参数 `--role/--level/--provider/--model/--session/--at/--dow/--probe/--force/--dry-run`。
  - 前门：`bash $DSH_HOME/cost-gate/bin/enter_cheap.sh --reason "…"`（不过闸立即返回；过闸在高价阻塞到低价边界）
  - 收工：`bash $DSH_HOME/cost-gate/bin/cost_gate.sh --reason "…"`；长任务包装：`gated_run.sh --reason "…" -- <命令>`
  - 状态/取回：`bash $DSH_HOME/cost-gate/bin/cost_gate_status.sh [now|list|take|count]`
- **自动暂停**：v0.0.1 默认停用（`gate.autoPause.enabled=false`，`gate.sessionPause.mode="disabled"`）；不执行全局 pause/resume；`dsh-pause-resume` 的手动暂停不受影响。
- **长轮次（`dsh-longer-turn`）**：过闸会话在软/硬窗触发时不要结束长轮次，由 cost-gate hold probe 将长轮次 park 到低价边界；哨兵/watch 唤醒进入同一长轮次（未安装时自动降级）。

## 5. 外部 harness（dsh-bridge）与项目/任务管理

- **DSH 工具**：`dsh_bridge`，参数 `action`（`list`/`read`/`send`/`create`/`model`/`status`/`wait`/`raw`/`brief`）及其他字段（`sessionId`、`text`、`steer`、`cwd`、`preset`、`role`、`provider`、`model`、`effort`、`timeoutSec`、`pollSec`、`untilFile`、`method`、`args`、`fromSession`、`fromName`、`events`、`maxChars`、`withErrors`、`force` 等）。`send` 自动加发送者身份信封；`create` 默认注册为 Sub（`role:"main"` 显式例外）；发送按目标会话身份与模型执行成本闸门检查（`force` 可跳过）。
- **CLI 安装路径**：**`$DSH_HOME/agent-identity/bin/dsh-bridge`**（通常 `~/.dsh/agent-identity/bin/dsh-bridge`，由 `install.sh` 生成的 wrapper，执行包内 `bin/dsh-bridge.mjs`）；同目录还有 `dsh-brief` 与 `agent-identity`。**告诉其他 harness 里的模型**时给出这个绝对路径与用法，例如：运行 `~/.dsh/agent-identity/bin/dsh-bridge list --json`；`... send <sessionId> "提示词"`（`--steer` 打断、`--force` 跳过闸门）；`... create --cwd <dir> [--preset <id>] [--role main|sub]`；`... read <sid> 20`；`... model <sid> <provider> <model> [effort]`；`... wait <sid> --timeout 600`；`... brief <sid>`。
- **兼容的旧子命令**：`list [--running] [--json]`、`read <sid> [n]`、`send <sid> "<text>" [--steer]`、`create --cwd <dir> [--preset <id>]`、`model <sid> <provider> <model> [effort]`、`status <sid>`、`wait <sid> --timeout <sec> [--poll <sec>] [--until-file <path>]`、`raw <method> '<json>'`、`brief ...`。
- **旧独立 dsh-bridge 退役**：原独立 dsh-rpc 包由本插件承接；外部 harness 改用 `$DSH_HOME/agent-identity/bin/dsh-bridge`。卸载会移除 wrapper 与 `dsh_bridge` 工具（需 `--remove-plugin` 移除插件包/身份 UI），外部 harness 卸载后须停用；重装可恢复。
- **项目/任务管理建议**：用 `.git` 管理 project/task（`git init` 在项目根）——git 根=project、真子目录=task，同时是 DSH 指令加载的 project 根标记；工作区路径与实际目录一一对应（不要软链/多拼写混用）：strict 委派按 realpath 子树匹配，层级判定依赖 cwd 与 git 根。

## 6. 卸载与数据处理边界（摘要）

- 默认卸载保留 `$DSH_HOME/agent-identity/`（policy/registry/logs/backups/用户自定义 prompts）与 `$DSH_HOME/cost-gate/` 脚本/数据；仅显式 `--purge`（输入 `PURGE` 确认）删除数据目录；`--purge` 前自动快照到 `$DSH_HOME/agent-identity-backup-purge-<stamp>/`。
- 卸载移除本插件写入的 `AGENTS.md` managed block、`agent-identity`/`dsh-bridge`/`dsh-brief` wrappers、`policy.json` 兼容软链与 legacy-disable 块；`--remove-plugin` 同时 `dsh plugin --profile web remove dsh-agent-identity`（移除身份 UI 与 `dsh_bridge` 工具）。
- 旧 `<!-- dsh:metered-only -->` 块不在本插件管理范围（后续单独清理）。
