# dsh-agent-factory 工具指南

> 适用版本：0.0.9；运行环境：DeepSeek Harness（DSH）0.3.0-rc.4 / 0.3.0-rc.5。
> 一句话说明：这份文档帮使用 **dsh-agent-factory（DSH 代理身份与成本闸门）** 的主代理、子代理和用户，看懂它提供的 4 个工具、外部命令行入口、自动行为和会用到的其他工具，知道**什么时候用、用完会发生什么、什么时候不该用**。

## 适用范围

- **帮谁**：使用本插件的主代理（Main / Lead）、子代理（Sub / Member）、外部 harness 的调用方，以及想弄清“身份怎么判的、消息为什么长这样、为什么被拦了”的用户。
- **覆盖什么**：本插件新增的 4 个工具（`dsh_bridge`、`agent_identity_status`、`agent_identity_override`、`agent_identity_policy`）、外部命令行入口（`dsh-bridge`、`dsh-brief`、`agent-identity`）、自动发生的事（身份判定、Lead 章程注入、成本闸门、消息身份头、严格委派、`wait_agent` 禁用、长轮次结束前检查与子代理收口）、设置项，以及配合用到的 DSH 原生/其他插件工具。
- **不覆盖什么**：安装、升级、卸载与回滚（见 [README](../README.md) 对应章节）；界面外观；DSH 自带工具或其他插件的完整手册（这里只讲它们和本插件的关系）。

## 怎么读这份文档

- 工具名写成 **中文名**（`真实调用名`）；反引号里的调用名可以直接复制，原文照抄，不要翻译成英文句子。
- **“本插件新增的工具”** 和 **“配合用到的工具”** 分开写。后者由 DSH 或其他插件提供；没有安装可选插件时，相应工具就不会出现。
- **“自动发生的事”** 不需要谁去调用，解释的是“什么情况下会出现、你会看到什么、该做什么”。
- 第一次出现的术语会在括号里解释一次，例如“等待源（hold，让长轮次保持打开的后台事项）”。
- 本文写的是**当前实现**。工具名、默认值和限制以当前运行环境显示的工具列表和插件设置为准；版本变化见文末“版本说明”。

## 工具总表

### 本插件提供

| 中文名 | 调用名 | 谁用 | 一句话作用 |
| --- | --- | --- | --- |
| 跨会话桥接 | `dsh_bridge` | 主代理、子代理、外部调用方 | 列出/读取/发送/汇报/创建会话，消息自动带发送者身份头 |
| 查看身份 | `agent_identity_status` | 主代理、子代理、排查者 | 只读查看某个会话被判成什么身份、层级、依据和覆盖状态 |
| 设置身份覆盖 | `agent_identity_override` | 主代理、子代理 | 手动把某个会话设为主代理/子代理（或改层级、名称），或恢复自动判定 |
| 读取/修改策略 | `agent_identity_policy` | 主代理、子代理 | 读取或按白名单修改 `policy.json`（身份、子代理、成本闸门等设置） |

### 外部命令行入口（人工 / 外部 harness）

| 入口 | 调用名 | 谁用 | 一句话作用 |
| --- | --- | --- | --- |
| 桥接命令行 | `dsh-bridge` | 外部 harness、人工 | 与 `dsh_bridge` 工具同能力的命令行版本（`list`/`read`/`send`/`reply`/`escalate`/`create`/`model`/`status`/`wait`/`raw`/`brief`） |
| 简报命令行 | `dsh-brief` | 外部 harness、人工 | 把某个会话压缩成交接简报（最近消息/事件摘要） |
| 身份命令行 | `agent-identity` | 人工、脚本 | 查询身份判定与成本闸门状态（`eval --explain` 等） |

> 安装后命令行位于 `$DSH_HOME/agent-identity/bin/`（通常 `~/.dsh/agent-identity/bin/`）；把该绝对路径告诉其他 harness 的模型即可调用。完整参数见 `dsh-bridge --help` 与 README。

### 会配合用到

| 中文名 | 调用名 | 谁用 | 和本插件的关系 | 来源 |
| --- | --- | --- | --- | --- |
| 等待子代理消息 | `wait_agent` | 主代理、子代理 | 默认对主代理**隐藏并拒绝**（`disableWaitAgent` 开）；子代理不受影响 | DSH 自带 |
| 启动子代理 | `subagent`、`subagent_fork` | 主代理 | 派工给原生子代理；运行中的子代理会被计入收尾时的活跃子代理 | DSH 自带 |
| 给子代理/队友发消息 | `send_message` | 主代理、子代理 | 原生消息通道；与 `dsh_bridge` 的跨会话消息互补 | DSH 自带 |
| 查看代理树 | `list_agents` | 主代理、子代理 | 查看子代理/队友的名字与运行状态 | DSH 自带 |
| 向用户提问 | `ask_user_question` | 主代理 | 重大选择时问用户；与身份/闸门无关 | DSH 自带 |
| 写待办 | `todo_write` | 主代理、子代理 | 结束前检查会读取当前待办列表（Review Packet 第 2 项） | DSH 自带 |
| 时间线工具 | `timeline_tree`、`timeline_tasks`、`timeline_pull`、`timeline_read`、`timeline_reply` | 主代理、子代理 | 结束前检查会读取时间线未完成项（Review Packet 第 3 项） | 可选插件 dsh-timeline |
| 结束/等待/查看长轮次 | `turn_resident_finish`、`turn_resident_wait`、`turn_resident_status` | 主代理 | 主代理结束长轮次时触发结束前检查与子代理收口；跨会话待回复会作为等待源保持长轮次 | 可选插件 dsh-longer-turn |
| 加载技能 | `skill` | 主代理、子代理 | 读取 `cost-gate` 等技能说明 | DSH 自带 |
| AgentTeams 协作 | `agent_teams_claim_task`、`agent_teams_update_task`、`agent_teams_send_message`、`agent_teams_status` | 团队成员 | 团队成员属于子会话；团队汇报与 `dsh_bridge reply` 二选一，不要双投 | 可选插件 |
| 任务看板 | `task_board_*` | 主代理、子代理 | 看板任务与子代理收口无关；受保护工具，严格委派下永不拦截 | 可选插件 |

> 只列和本插件有关的工具；完整工具目录以当前环境的工具列表为准。

## 本插件新增的工具

### 1. 跨会话桥接（`dsh_bridge`）

- **它做什么**：在 DSH 会话之间（或外部 harness 与 DSH 之间）做跨会话操作：列出会话、读最近消息、发消息、向 Lead 汇报、上报重大闸门、创建新会话、切换模型、查看状态、等待完成、读取简报。发出的消息会自动带上可读的发送者身份头（例如 `> 来自 **Lead**（主代理 · 项目级）`），让收件方知道是谁在说话。
- **什么时候用**：
  - 主代理要把任务派给另一个会话（`send`），或新建一个子会话（`create`，默认登记为子代理）。
  - 子代理完成任务、失败或需要主代理拍板时，用 `reply` 汇报（`escalate` 会在正文前自动加 `[NEED_LEAD_DECISION]`）。
  - 需要查看某个会话最近说了什么（`read`/`brief`）、是否还在跑（`status`/`list`）、或等它结束（`wait`）。
- **什么时候别用**：
  - 只是同一会话内的普通回复：直接说话即可。
  - 默认设置下，主代理不要为了“看进度”反复 `list`/`read`/`status`/`brief` 或轮询（`disableAutoProgressCheck` 开）；等子代理/团队主动回报或用户明确要求再查。
  - 不要用 `send` 给正在收尾的会话派新活；收尾阶段子代理应停止新工作。
  - 不要用 `reply`/`escalate` 重复发送同一份汇报（60 秒内同发送者/目标/动作/正文会自动去重；团队汇报与 bridge 汇报二选一）。
- **怎么用**：必填 `action`，取值 `list`、`read`、`send`、`reply`、`escalate`、`create`、`model`、`status`、`wait`、`raw`、`brief`。常用组合：
  - `send`：`sessionId` + `text`；可选 `provider`/`model` 指定目标模型用于闸门判定，`force: true` 跳过派工闸门检查（慎用）。
  - `reply` / `escalate`：`text`；目标默认是你的 Lead/创建者或最后联系人，也可显式给 `sessionId`；`fromSession` 默认当前会话。
  - `create`：`cwd`（工作目录）、`preset`（预设）、`role`（默认 `sub`，显式 `main` 才建主代理）。
  - `read`：`sessionId` + `count`（默认 20）；`wait`：`sessionId` + `timeoutSec`（必填正数），可选 `pollSec`、`untilFile`。
  - `model`：`sessionId` + `provider` + `model`（+ `effort`）；`raw`：`method` + `args`。
- **会发生什么**：
  - `send`/`reply`/`escalate` 一律以“插话（steer）”方式投递：目标空闲时开启新回合，正在跑时在它下一个步骤边界插入，**不会等目标回合结束**。优先走宿主原生投递，宿主不可用时回退 RPC。
  - `send` 在投递前按目标会话的身份/层级/模型做成本闸门检查；被闸门拦下时不会投递并返回原因。`reply`/`escalate` 为保障汇报送达**跳过**派工闸门。
  - 消息会按设置加上身份头与呈现方式：主代理→子代理默认普通用户气泡并保留身份头；子代理→主代理默认保留身份头并显示为“收到执行请求”（`subFeedbackStyle` 可改为普通气泡）。
  - 跨会话消息会记录“待回复/待裁决”状态；若目标正在长轮次里，待回复会作为等待源让长轮次保持打开，直到对方回复或超时清理。
  - 失败时返回 `ok: false` 与 `error`，不会抛出中断当前回合（取消信号除外）。
- **会得到什么**：`ok`、`action`；`send`/`reply`/`escalate` 返回目标 `sessionId`、实际发送的 `message`、`sender`、`delivery`（`host`/`rpc`）、`mode`（`steer`）、`source`（消息来源元数据）、`duplicate`（是否被去重跳过）；`list` 返回 `sessions` 与可读 `text`；`read` 返回 `messages` 与 `text`；`create` 返回新会话 `sessionId` 与 `role`；`status` 返回运行状态、模型与身份；`wait` 返回是否完成与 `exitCode`（0 完成 / 3 超时）。原始 JSON 字段可忽略，挑用户关心的说。
- **例子**：
  > 主代理派工：`dsh_bridge`，`action: "send"`，`sessionId: "<子会话编号>"`，`text: "请核对这份清单并回报差异"`。  
  > 子代理汇报：`dsh_bridge`，`action: "reply"`，`text: "已完成，产物与验收证据见交接文件。"`  
  > 子代理遇到重大闸门：`dsh_bridge`，`action: "escalate"`，`text: "需要决定是否删除旧数据：选项 A… 建议 A，因为…"`。  
  > 新建子会话：`dsh_bridge`，`action: "create"`，`cwd: "<工作区路径>"`。
- **和其他工具的关系**：`subagent`/`subagent_fork` 是原生派工；`dsh_bridge` 用于跨会话（含外部 harness、独立子会话、主↔主）。`agent_identity_status` 可查目标身份；`agent_identity_override` 可改目标身份；`agent_identity_policy` 可改闸门与子代理设置。`reply`/`escalate` 与团队消息工具二选一，不要双投。
- **常见误解与边界**：
  - `steer` 参数只是兼容旧调用，传不传都一样：所有发送都是插话，不会排队等回合结束。
  - `reply`/`escalate` 不经过成本闸门，不代表可以滥用；它们只用于汇报与重大闸门。
  - `create` 默认把新会话登记为子代理；只有显式 `role: "main"` 才是主代理例外。
  - 外部 harness 用命令行时，`reply`/`escalate` 需要 `--from-session` 或环境变量 `DSH_SESSION_ID` 才能自动解析目标。
  - 宿主原生投递失败时不会重复回退 RPC；RPC 也不可用时返回错误。
  - 待回复状态有 12 小时有效期，启动时会清理过期或已不存在的会话记录。
- **谁可以用、是否自动触发**：主代理、子代理、外部调用方手动调用；不会自动触发。工具本身始终可用（除非插件被卸载或严格委派配置误把受保护工具列入——受保护工具永不拦截）。
- **相关链接**：[README](../README.md)「核心能力与边界」「外部 harness 与工程建议」。

### 2. 查看身份（`agent_identity_status`）

- **它做什么**：只读查看某个会话当前被判成什么身份（主代理 Lead / 子代理 Member）、工作区层级（项目级/任务级）、运行时依据（是否 subagent、委派深度）、手动或全局覆盖状态，以及当前严格委派统计。
- **什么时候用**：想知道“这个会话现在算主代理还是子代理”“为什么它被当成子代理”“手动覆盖有没有生效”“层级是项目级还是任务级”。
- **什么时候别用**：不要用它改身份（用 `agent_identity_override`）；不要用它查别的插件的状态。
- **怎么用**：可选 `sessionId`；不填就是当前会话。
- **会发生什么**：纯读取，不改变任何状态；如果该会话还没登记，会尝试从会话/代理列表补登记后再返回。
- **会得到什么**：`ok`、`sessionId`、`effective`（`role`/`level`/`identity`/`name`/`source`）、`runtime`（`origin`/`delegationDepth`/`parentSession`）、`manual`、`globalOverride`、`managed`、`badge`（`auto`/`manual`/`global`）、`revision`、`updatedAt`，以及 `delegation`（严格委派统计）。`source` 说明判定依据：运行时、bridge 创建、用户新建、手动、全局覆盖、继承、未知。
- **例子**：
  > 子代理开工前确认自己身份：调用 `agent_identity_status`，看到 `effective.role: "sub"`、`badge: "auto"` → 按子代理规则工作。  
  > 用户问“为什么这个会话显示主代理？”：查看返回的 `source` 与 `runtime.origin`，用日常语言解释是手动覆盖还是运行时判定。
- **和其他工具的关系**：`agent_identity_override` 改身份，`agent_identity_status` 看结果；`dsh_bridge` 发消息时也会参考身份决定身份头与呈现。
- **常见误解与边界**：
  - 身份由运行时、工作区层级、创建来源、手动覆盖共同决定；`badge` 为 `manual` 表示手动覆盖生效，`global` 表示全局覆盖生效（此时手动开关被锁定）。
  - 未知身份按受管处理，不会随意当成主代理。
  - 只读工具，不会触发任何通知或模型调用。
- **谁可以用、是否自动触发**：主代理、子代理、排查者手动调用；不会自动触发。
- **相关链接**：[README](../README.md)「身份判定」；[docs/CONFIGURATION.zh.md](CONFIGURATION.zh.md)。

### 3. 设置身份覆盖（`agent_identity_override`）

- **它做什么**：手动把某个会话设为主代理或子代理，或改它的层级、显示名称、身份标签；也可以清除手动覆盖、恢复自动判定。效果与界面头部栏的两段式开关一致。
- **什么时候用**：自动判定不符合实际（例如你明确要把一个会话当主代理用）；需要临时改层级或名称；想撤销手动覆盖回到自动。
- **什么时候别用**：不要用它绕过严格委派或成本闸门（覆盖只改身份，不关闸门）；不要给别人的会话随意改身份；全局覆盖请用 `agent_identity_policy` 或设置页，而不是这个工具。
- **怎么用**：可选 `sessionId`（默认当前会话）；给出要改的字段：`role`（`main`/`sub`）、`level`（`project`/`task`）、`name`、`identity`（`Lead`/`Member`）；或 `clear: true` 恢复自动。
- **会发生什么**：立即写入会话身份注册表并返回最新状态；下一次提示词组装、消息身份头、严格委派与闸门判定都会按新身份生效。把运行时子代理手动设为主代理时，界面会弹出 5 秒警告提示（可在设置里关闭），不弹确认框，手动覆盖保留直到恢复自动。
- **会得到什么**：`ok` 与最新状态（同 `agent_identity_status` 的字段）。
- **例子**：
  > 把当前会话设为主代理：`agent_identity_override`，`role: "main"`。  
  > 恢复自动：`agent_identity_override`，`clear: true`。  
  > 给某会话改名：`agent_identity_override`，`sessionId: "<会话编号>"`，`name: "审阅者"`。
- **和其他工具的关系**：与界面头部开关等价；`agent_identity_status` 查看结果；`agent_identity_policy` 设置全局覆盖（优先级最高）。
- **常见误解与边界**：
  - 全局覆盖（`identity.globalOverride`）优先级高于手动覆盖；全局覆盖生效时手动设置会被锁定，需先改策略。
  - 手动覆盖不会自动过期，直到你恢复自动或改全局覆盖。
  - 覆盖只影响身份判定，不改变会话里已经写下的历史消息。
- **谁可以用、是否自动触发**：主代理、子代理手动调用；不会自动触发。
- **相关链接**：[README](../README.md)「身份判定」；[docs/CONFIGURATION.zh.md](CONFIGURATION.zh.md)。

### 4. 读取/修改策略（`agent_identity_policy`）

- **它做什么**：读取当前 `policy.json`（身份、子代理、成本闸门等设置），或按白名单提交部分修改。`policy.json` 是身份与成本闸门的唯一真源。
- **什么时候用**：需要查看当前闸门/子代理/身份设置；需要批量改设置（例如切换严格委派、调整闸门矩阵、关闭某个子代理开关）而不打开设置页。
- **什么时候别用**：不要用它提交未列入白名单的字段（会被拒绝）；不要用它改 `blockedTools`（只读，不可经设置页/工具提交）；不要用它绕过用户对成本闸门的决定。
- **怎么用**：必填 `action`：`get` 读取；`set` 需要 `patch` 对象（只写要改的字段，按对象深合并、数组整体替换）。常见顶层键：`identity`、`subagents`、`delegation`、`gate`、`prompts`。
- **会发生什么**：`set` 会校验并写回 `policy.json`，随后立即重新加载策略并刷新身份服务；设置页、提示词注入、闸门判定、严格委派与 `wait_agent` 拦截在下一轮/下一次调用生效，无需重启。
- **会得到什么**：`ok` 与完整 `policy`；失败时 `ok: false` 与 `error`（例如字段不可写、校验失败）。
- **例子**：
  > 查看当前策略：`agent_identity_policy`，`action: "get"`。  
  > 关闭 `wait_agent` 禁用（允许主代理使用）：`agent_identity_policy`，`action: "set"`，`patch: { subagents: { disableWaitAgent: false } }`。  
  > 关闭成本闸门总开关：`agent_identity_policy`，`action: "set"`，`patch: { gate: { enabled: false } }`。
- **和其他工具的关系**：设置页读写同一份策略；`agent_identity_status` 看身份结果；`dsh_bridge send` 的闸门判定读取同一份策略。
- **常见误解与边界**：
  - 不是所有字段都能写：`delegation.blockedTools`、`identity.globalOverride` 等有各自规则；写错字段会被拒绝而不是静默忽略。
  - 修改立即生效，但没有“撤销”按钮；改前建议先 `get` 记下原值，或备份 `policy.json`。
  - 策略文件损坏或校验失败时会回落到默认策略并记录警告，不会让插件崩溃。
- **谁可以用、是否自动触发**：主代理、子代理手动调用；不会自动触发。
- **相关链接**：[docs/CONFIGURATION.zh.md](CONFIGURATION.zh.md)；[README](../README.md)「设置与开关」。

## 外部命令行入口（人工 / 外部 harness）

### `dsh-bridge` — 桥接命令行

- **它做什么**：与 `dsh_bridge` 工具同能力的命令行版本，供外部 harness 或人工调用：`list`、`read`、`send`、`reply`、`escalate`、`create`、`model`、`status`、`wait`、`raw`、`brief`。
- **什么时候用 / 别用**：外部 harness 需要与本机 DSH 会话通信时用；DSH 会话内部优先用 `dsh_bridge` 工具。不要用它做高频轮询。
- **怎么写**：`dsh-bridge list --json`、`dsh-bridge send <会话编号> "消息"`、`dsh-bridge reply "汇报"`、`dsh-bridge escalate "需要决定的事"`、`dsh-bridge create --cwd <工作区路径>`（默认 Sub）、`dsh-bridge wait <会话编号> --timeout <秒>`、`dsh-bridge brief <会话编号>`。`reply`/`escalate` 需要 `--from-session` 或环境变量 `DSH_SESSION_ID` 才能自动解析目标。
- **会发生什么**：优先调用宿主路由 `/agent-identity/bridge/send`（带发送者身份与呈现），路由不可用时回退直连 RPC；`send` 仍按目标会话执行成本闸门检查，`reply`/`escalate` 跳过闸门。
- **边界**：卸载插件后命令行入口被移除，外部 harness 需停用；重装可恢复。完整参数见 `dsh-bridge --help`。

### `dsh-brief` — 简报命令行

- **它做什么**：把某个会话压缩成交接简报（最近消息/事件摘要），适合外部 harness 快速了解会话在做什么。
- **什么时候用 / 别用**：需要快速摘要时用；不要用它替代完整读取或高频轮询。
- **怎么写**：`dsh-brief <会话编号>`（可选参数见 `--help`）。
- **边界**：只读；依赖本机 DSH Web 运行。

### `agent-identity` — 身份与闸门命令行

- **它做什么**：查询身份判定与成本闸门状态；`eval --explain` 可解释某会话/模型当前是否过闸及原因。
- **什么时候用 / 别用**：排查“为什么被闸门拦了/为什么不过闸”时用；不要用它改策略（改策略用 `agent_identity_policy` 或设置页）。
- **怎么写**：`agent-identity eval --explain`（其余子命令见 `--help`）。
- **边界**：只读查询；判定以当前 `policy.json` 与时间窗为准。

## 会配合用到的其他工具

> 这些工具由 DSH 或其他插件提供；这里只写它们和 dsh-agent-factory 的关系，完整说明看各自文档。

### DSH 自带工具

| 中文名 | 调用名 | 谁用 | 和 dsh-agent-factory 的关系 |
| --- | --- | --- | --- |
| 等待子代理消息 | `wait_agent` | 主代理、子代理 | 默认对主代理隐藏并拒绝（`disableWaitAgent` 开）；子代理不受影响 |
| 启动子代理 | `subagent`、`subagent_fork` | 主代理 | 原生派工；运行中的子代理会被计入收尾时的活跃子代理 |
| 给子代理/队友发消息 | `send_message` | 主代理、子代理 | 原生消息通道；与 `dsh_bridge` 互补，不要重复发送同一内容 |
| 查看代理树 | `list_agents` | 主代理、子代理 | 查看子代理/队友状态；收尾时插件也会枚举活跃子代理 |
| 向用户提问 | `ask_user_question` | 主代理 | 重大选择时问用户；与身份/闸门无关 |
| 写待办 | `todo_write` | 主代理、子代理 | 结束前检查读取当前待办列表（Review Packet 第 2 项） |
| 加载技能 | `skill` | 主代理、子代理 | 读取 `cost-gate` 等技能说明 |

- **`wait_agent`**：它做什么——短暂等待子代理或队友的下一条消息。与本插件的关系——`disableWaitAgent` 开启（默认）时，插件对有效主代理隐藏并拒绝它（返回 `WAIT_AGENT_DISABLED`），子代理不受影响。注意点——关闭该设置后主代理才能使用；不要用它做常驻等待或轮询。
- **`subagent` / `subagent_fork`**：它做什么——启动原生子代理。与本插件的关系——主代理收尾时会把仍在运行的原生子代理（以及 bridge 创建并关联的独立子代理）计入活跃子代理并通知收口。注意点——子代理不需要结束前检查与收口功能。
- **`todo_write`**：它做什么——维护当前会话待办列表。与本插件的关系——主代理结束长轮次时，Review Packet 会列出当前待办，帮助核对是否还有未完成项。注意点——没有待办时会显示“无待办”，不代表任务一定完成。
- **`send_message` / `list_agents` / `ask_user_question` / `skill`**：与插件无强制耦合；`skill` 可加载 `cost-gate` 技能了解闸门等待与哨兵规则。

### 其他可选插件

| 提供方 | 工具/入口 | 和 dsh-agent-factory 的关系 |
| --- | --- | --- |
| dsh-longer-turn（长任务常驻） | `turn_resident_finish`、`turn_resident_wait`、`turn_resident_status` | 主代理调用 `turn_resident_finish` 时触发结束前检查与子代理收口；跨会话待回复会作为等待源保持长轮次；未安装时长轮次相关自动行为自动跳过（fail-open）；v0.0.8 修复 `run_code` 内结束前检查循环；与 dsh-longer-turn v0.1.4+ 的 `registerFinishGuard` 普通结果配合（0.1.1 走 pre-execute 兜底） |
| dsh-timeline（时间线） | `timeline_tree`、`timeline_tasks`、`timeline_pull`、`timeline_read`、`timeline_reply` | 结束前检查读取时间线未完成项（Review Packet 第 3 项）；未安装时该项显示不可用 |
| AgentTeams | `agent_teams_*` | 团队成员属于子会话；团队汇报与 `dsh_bridge reply` 二选一，不要双投 |
| 任务看板 | `task_board_*` | 受保护工具，严格委派下永不拦截；与身份/闸门无直接关系 |
| dsh-pause-resume | 头部暂停/恢复按钮 | 本插件不依赖、不自动调用；其手动暂停/恢复独立生效 |

## 自动发生的事（不需要调用工具）

1. **身份判定与 Lead 授予**：每个会话创建/被发现时，插件按运行时来源（是否 subagent、委派深度）、工作区层级（git 根=项目级，子目录=任务级）、创建来源（bridge 创建默认子代理，用户新建默认主代理）、手动覆盖与全局覆盖判定身份。有效主代理会在后台静默获得 Lead 身份与名称，并动态注入 Lead 委派章程与协作规则（不写进对话历史或静态提示词）；手动切换身份后，下一次提示词组装静默更新，不产生额外模型调用。
2. **成本闸门**：每轮注入一行 `[cost-gate]` 判定（当前时间、低价/高价、是否过闸）；过闸会话开工前需过前门、收工接闸门。派工消息（`dsh_bridge send`）在投递前按目标会话身份/层级/来源与模型是否有价格区间判定是否放行；`reply`/`escalate` 跳过闸门。闸门默认不自动暂停会话（`gate.autoPause.enabled` 默认关）；节假日/公告低价按数据文件与成本计量记录判定。
3. **消息身份头与呈现**：跨会话消息自动加可读身份头（如 `> 来自 **Lead**（主代理 · 项目级）`）；主代理→子代理默认普通用户气泡并保留身份头；子代理→主代理默认保留身份头并显示为“收到执行请求”（可在设置里改为普通气泡，但普通气泡与真人输入不可区分，重要场景不建议）。`reply`/`escalate` 60 秒内同内容自动去重。
4. **待回复与长轮次保持**：跨会话消息会记录“待回复/待裁决”；若目标正在长轮次里，待回复会作为等待源（hold，让长轮次保持打开的后台事项）让长轮次保持打开，对方回复或超时清理后解除；启动时清理过期或已不存在会话的记录。
5. **严格委派（默认关）**：开启后，对选中工作区（含子目录）内的有效主代理拦截 `write`、`edit`、`apply_patch`、`bash`、`run_code`（默认集）；受保护工具（委派、通信、读取、身份、团队、看板、日程等）永不拦截；子代理免疫；策略修改后下一次工具调用即生效。
6. **`wait_agent` 禁用（默认开）**：对有效主代理隐藏并拒绝 `wait_agent`（返回 `WAIT_AGENT_DISABLED`），子代理不受影响；关闭设置后恢复可用。
7. **主代理结束前检查（默认开，仅主代理）**：主代理在长轮次里调用 `turn_resident_finish` 时，若自上次检查后有新的工具工作，插件**不直接结束**，而是返回一份 Review Packet（本轮起始用户要求、当前待办、时间线未完成项、活跃子代理、核对清单），要求主代理核对；未完成则继续内部轮次，完成后再调用一次即可放行。没有新工具工作时重复调用直接放行。子代理不需要这项检查。v0.0.8 修复 `run_code` 内结束前检查循环（外层 `run_code`/`cua_run_code` 不计入新工具工作）；与 `dsh-longer-turn` v0.1.4+ 的 `registerFinishGuard` 普通结果配合（以 `{accepted:false, code, message, retryAfterMs?}` 返回 Review Packet/收口等待），0.1.1 走 pre-execute 兼容兜底。
8. **子代理收口（默认开，仅主代理）**：结束前检查通过后，若仍有活跃子代理，插件先通知它们停止新工作、保存产物并简要回报，等待其结束或宽限期（默认 60 秒）后放行；宽限期满仍未结束的会被强制收口（先尝试长轮次停止，再回退原生中断），失败时放行不阻塞主代理。子代理不需要这项功能。
9. **失败或关闭时**：任何自动行为都是 fail-open——缺少可选服务（长轮次/时间线/子代理服务）、策略格式异常或钩子抛错时，不会阻塞工具调用，也不会意外结束主代理回合；对应设置关闭后，该行为不再发生。

> 自动行为不额外消耗模型调用（身份/提示词注入、闸门判定、消息头、拦截与检查均为本地逻辑）；Review Packet 与收口通知会让主代理/子代理多走一轮，这是设计内的检查成本。

## 设置项与开关

| 设置项 | 默认 | 作用范围 | 打开会怎样 | 关闭会怎样 |
| --- | --- | --- | --- | --- |
| 主代理委派章程（`identity.lead.charterEnabled`） | 开 | 仅主代理 | 动态注入 Lead 委派章程 | 不再注入 |
| 身份切换警告提示（`identity.toastWarnings`） | 开 | 界面 | 运行时子代理被手动切为主代理时弹 5 秒警告与“恢复自动” | 不弹提示，手动覆盖仍生效 |
| 主/子消息身份头（`identity.messageHeaders.main` / `.sub`） | 开 / 开 | 跨会话消息 | 消息开头带可读身份头 | 去掉对应方向的身份头 |
| 子代理反馈呈现（`identity.subFeedbackStyle`） | `request` | 子代理→主代理 | `request`：显示“收到执行请求”并标来源；`bubble`：普通用户气泡 | 二选一互斥 |
| 交互模式（`identity.interactionMode`） | `monitoring` | 主代理与子代理协作 | `monitoring`：结果落盘、不自动盯盘；`bidirectional`：主↔子直接消息 | 二选一互斥 |
| 子代理自主测试（`identity.subagentAutonomousTesting`） | 开 | 仅子代理 | 子代理可派子团队做验证并独立裁决 | 不派子团队，直接决策或上报重大闸门 |
| 禁止自动检查子代理进度（`subagents.disableAutoProgressCheck`） | 开 | 仅主代理 | 不主动/定时检查子代理进度，不轮询、不 sleep 轮询、不为此建 watch/sentinel | 允许主代理主动/定时检查进度 |
| 禁用 `wait_agent`（`subagents.disableWaitAgent`） | 开 | 仅主代理 | 隐藏并拒绝 `wait_agent` | 主代理可用 `wait_agent` |
| 长轮次结束前检查（`subagents.finishReview`） | 开 | 仅主代理 | `turn_resident_finish` 先返回 Review Packet，核对后再放行 | 直接放行结束 |
| 收尾时收口活跃子代理（`subagents.wrapUpSubagents`） | 开 | 仅主代理 | 通知活跃子代理收口，等待/宽限期后放行 | 不通知、不等待子代理 |
| 严格委派（`delegation.strict`） | 关 | 选中工作区内的主代理 | 拦截 `blockedTools`（默认 `write`/`edit`/`apply_patch`/`bash`/`run_code`） | 仅注入委派指引，不拦截 |
| 严格委派工作区（`delegation.strictWorkspaces`） | 空 | 主代理 | 仅这些路径及其子目录生效 | 未选工作区时严格委派不生效 |
| 成本闸门总开关（`gate.enabled`） | 开 | 全局 | 按身份/层级/来源与模型价格区间判定是否过闸 | 所有会话直接放行（本地模型始终不过闸） |
| 身份与区间矩阵（`gate.identityMatrix`） | 有区间全开、无区间全关 | 全局 | 16 个开关分别控制各组合是否过闸 | 关闭的组合直接放行 |
| 自定义模型规则（`gate.modelGateRules`） | 空 | 全局 | 按 provider/model 指定是否过闸 | 回落到矩阵判定 |
| 自动暂停（`gate.autoPause.enabled`） | 关 | 全局 | 默认停用；当前版本不自动暂停会话 | 不自动暂停 |
| 会话注册表保留天数（`identity.registryRetentionDays`） | 30 | 全局 | 超过天数的旧登记会被清理 | 数值越大保留越久 |

- 修改何时生效：保存后立即生效，无需重启（设置页、`agent_identity_policy` 工具或直接改 `policy.json` 都一样）。
- 在哪里改：侧栏设置 →「代理身份」下的 5 个页面——「身份与提示词」「子代理与交互」「长轮次收尾」「成本闸门」「注册与维护」；或调用 `agent_identity_policy`。
- 不知道某项作用时，先看默认值，不要盲目打开。严格委派下主代理不能运行 `bash`（无法静态判定只读命令），需要时请关闭严格委派或交给子代理。

## 常见问题

**问：为什么主代理调用 `wait_agent` 被拒绝了？**  
答：默认开启 `subagents.disableWaitAgent`，主代理的 `wait_agent` 被隐藏并拒绝（返回 `WAIT_AGENT_DISABLED`），请等子代理/团队主动回报或用户消息；需要恢复可在「子代理与交互」页关闭该设置。

**问：主代理调用 `turn_resident_finish` 为什么没有结束，反而返回一大段检查清单？**  
答：这是「长轮次结束前检查」（`subagents.finishReview`，默认开）：Review Packet 列出本轮起始用户要求、待办、时间线未完成项和活跃子代理。核对并补齐未完成项后，再次调用 `turn_resident_finish` 即可放行；没有新工具工作时重复调用直接放行。

**问：子代理需要做结束前检查或收口吗？**  
答：不需要。结束前检查与子代理收口都只对主代理生效；子代理按自己的任务完成并回报即可。

**问：为什么我的消息显示成“收到执行请求”？**  
答：子代理→主代理默认用 `request` 呈现（`identity.subFeedbackStyle`），保留身份头并显示为执行请求；想改成普通用户气泡可在「子代理与交互」页切换为 `bubble`，但普通气泡与真人输入不可区分，重要场景不建议。

**问：为什么某个会话不过闸/被闸门拦了？**  
答：闸门按 `gate.enabled`、身份/层级/创建来源与模型是否有价格区间（矩阵 + 自定义规则）判定；可用 `agent-identity eval --explain` 查看原因，或在「成本闸门」页调整。`reply`/`escalate` 为保障汇报送达会跳过闸门。

**问：严格委派开启后主代理还能读文件吗？**  
答：可以。严格委派只拦截 `write`、`edit`、`apply_patch`、`bash`、`run_code` 等默认集；`read`、`grep`、`glob`、`dsh_bridge`、`subagent`、`agent_identity_*` 等受保护工具永不拦截。需要写文件或执行命令时交给子代理。

## 相关链接

- 插件首页：[`README.md`](../README.md)（中文）/ [`README.en.md`](../README.en.md)（English）
- 配置与字段说明：[`docs/CONFIGURATION.zh.md`](CONFIGURATION.zh.md) / [`docs/CONFIGURATION.md`](CONFIGURATION.md)
- 发布说明：[`docs/releases/`](releases/) 或 GitHub Releases
- 严格委派调研：[`docs/STRICT_DELEGATION_RESEARCH.md`](STRICT_DELEGATION_RESEARCH.md)
- 安装、升级与回滚：见 README 对应章节

## 版本说明

| 版本 | 工具文档变化 |
| --- | --- |
| 0.0.1 | 初版：`dsh_bridge`、`agent_identity_status`、`agent_identity_override`、`agent_identity_policy`；身份判定、Lead 授予、消息身份头、成本闸门 |
| 0.0.4 | 跨会话原生投递（默认插话）、待回复 hold probe、外部 CLI 优先走宿主路由 |
| 0.0.5 | 消息呈现可配（身份头开关、`subFeedbackStyle`、`interactionMode`、子代理自主测试） |
| 0.0.6 | 成本闸门 16 组合矩阵、自定义模型规则、自动低价唤醒；严格委派设置页字段 |
| 0.0.7 | 包名/仓库改为 `dsh-agent-factory`（工具名、数据目录、提示词标记保持兼容）；新增 4 个子代理/收尾设置（`disableAutoProgressCheck`、`disableWaitAgent`、`finishReview`、`wrapUpSubagents`，默认均开）、主代理结束前检查（Review Packet）与子代理收口、设置页拆分为 5 个分组；新增本工具指南 |
| 0.0.8 | 兼容 DSH 0.3.0-rc.5：浏览器客户端模块注册 id/`PLUGIN_ID` 改为包名 `dsh-agent-factory`（修复 `client-modules` 加载后未注册）；路由、头、托管块、设置 id、事件/DOM 属性、locale 与工具名保持兼容不变 |
| 0.0.9 | 修复旧会话（未加载到 live 会话列表的历史会话）身份徽标 404 显示「身份不可用」：经 `ctx.sessionQuery.listSessions()` 读取持久化会话记录还原 header，仍不可得时兜底合成 auto Main header |
