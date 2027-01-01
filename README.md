[简体中文](README.md) | [English](README.en.md)

# dsh-agent-factory（DSH 代理身份与成本闸门）

为 DeepSeek Harness（DSH 0.3.0-rc.4 / 0.3.0-rc.5 / 0.4.0-rc.1 / 0.4.0-rc.2）提供会话身份判定（Main/Sub、Lead/Member）、Lead 身份与委派章程动态授予、跨会话派工消息身份信封、`dsh_bridge` 工具/CLI，以及由 `policy.json` 单一真源驱动的成本闸门。

> **当前发布版本：v0.1.2**（2027-01-01）；本版新增主代理「仅作顾问」模式（`delegation.advisorOnly`，开启后拦截 `read`/`grep`/`glob`，需先开启严格委派并选择工作区）；`dsh-bridge` 补齐 `send --force` 显式跳过派工成本闸门、目标模型路由无法解析时 fail-open、`set-url`/`DSH_WEB_URL` 提供 0.4 launch URL、`raw` 完整输出（可用 `DSH_RAW_MAX_CHARS` 截断）、`session/list` 默认 120 秒超时与 HTTP 请求超时；详见 [docs/releases/v0.1.2.md](docs/releases/v0.1.2.md)。

> **v0.1.1 发布**（2026-12-27）；版本号按十进制进位重定（`0.0.10` 归为 `0.1.0`，本版 `0.0.11` 重定为 `0.1.1`）；本版适配 DSH 0.4.0-rc.1（继续兼容 0.3.0-rc.4 / 0.3.0-rc.5）：`engines.dsh` 与 `@deepseek-ai/dsh-tools` peer 范围放宽为 `>=0.3.0-rc.4 <0.5.0`；Host 修复 0.4 Workspace 实体无 `path` 的目录回退、`/agent-identity/policy` 重复 exact 路由（0.4 抛 `duplicate exact route`）导致的 POST 405、`assembleContext.modelSelection` 缺失回退与 finish guard 缺失时的显式降级；客户端修复头部身份徽标真实鼠标点击被 focus+click 反向关闭的问题，详见 [docs/releases/v0.1.1.md](docs/releases/v0.1.1.md)。各版本说明只在 [GitHub Releases](https://github.com/Turroise/dsh-agent-factory/releases) 维护；本仓库不嵌入 changelog（归档见 `docs/releases/`）。0.0.7 起包名/仓库名改为 **dsh-agent-factory**（旧 `dsh-agent-identity` 保留历史版本，见 §7）；0.0.8 修复 DSH 0.3.0-rc.5 下浏览器客户端模块注册 id（改为包名 `dsh-agent-factory`）以及 PTC `run_code` 内结束前检查循环（优先 `turnResident.registerFinishGuard` 普通结果，需 `dsh-longer-turn` v0.1.3+；旧版保留 pre-execute 兜底），兼容标识不变，见 [docs/releases/v0.0.8.md](docs/releases/v0.0.8.md)。

> **v0.0.10 发布**：将 `dsh-bridge status` 从全量 `session/list` 改为按会话读取 `projections` + `state` 并增加默认 30 秒 RPC 超时，修复多会话状态查询超时卡死，详见 [docs/releases/v0.0.10.md](docs/releases/v0.0.10.md)。

> **v0.0.9 修复**：打开历史旧会话时会话头身份徽标显示「身份不可用 / Identity unavailable」、`GET /agent-identity/session?sessionId=...` 返回 404。根因是旧会话不在 live sessions/agents 列表，`ensureObserved` 仅查 live 会话/注册表而返回 null。现改为 async：先走 live 快路径；未命中时经 `ctx.sessionQuery.listSessions()` 读取持久化会话记录并 `observe()`（保留 origin/delegationDepth/parentSession/title，旧 subagent/child 不被误判为 Main）；仍找不到时合成最小 header 兜底为 auto Main（首次仅 `logWarn` 一次）；所有异步调用点已补 `await`。升级需**重启 `dsh web`** 加载新 Host 代码（客户端无改动）；无数据/policy/配置迁移，见 [docs/releases/v0.0.9.md](docs/releases/v0.0.9.md)。

## 缘起

开发这个插件，最初是因为把 agy（Antigravity）里的 Gemini 反代进 DSH 使用，结果约 5 小时后账号被封，只能回到原版 agy 里使用 Gemini。但完全用 Gemini 跑任务成本太高，于是想到让 Gemini 作为主代理，调用 DSH 中的 Flash 模型作为「子代理会话」，用「大模型 + 小模型」的组合降低费用。

同时，也很佩服各位 bot 插件开发者在工作流上的创新。不过个人的复杂工作流往往需要大量审阅和核对子代理的任务过程，我还是更习惯把一个会话直接当作主代理，再让这个主代理去调用一个团队的工作流。这个插件就是基于这些想法做出来的。

## 使用方法

本节说明本插件的日常使用入口：在 DSH 中原生使用、外部 agent/harness 使用、子代理完成时的交接，以及设置页与成本闸门。

### 1. 在 DSH 中原生使用

安装并启用后，直接把你（用户）的需求发给作为主代理的会话——不论主代理背后是大模型还是小模型。主代理会依据插件动态注入的系统提示词（Lead 身份与委派章程、每轮协作规则）自行做任务规划、拆分、派发与验收：

- 把重活、批量操作与具体执行交给子代理（原生 `subagent` / `subagent_fork`，或用 `dsh_bridge create` 新建子代理会话，也可配合 AgentTeams、任务看板等）；主代理保留决策、派工、核验证据与收尾，**默认不亲自执行重活**。
- 身份自动判定：会话头部显示 Main/Sub 徽标，可点击切换或恢复自动。默认按 `.git` 工作区分两级——git 根为 **project 级（项目级）**、真子目录为 **task 级（任务级）**；bridge 创建的会话默认 Sub，用户新建默认 Main。建议用 `.git` 固定 project/task 两级工作区，并分别为两级写入 `AGENTS.md`（DSH 按「用户级 → 当前工作区」顺序读取），这样项目级主代理新建的任务级会话会自动获得子代理身份与任务级提示词。
- 界面默认适配 DSH 主题，并额外适配 [dsh-claude-style](https://github.com/Nwflower/dsh-claude-style)；推荐搭配 [AgentTeams](https://github.com/NanmiCoder/dsh-agent-teams)（子代理可继续拆分任务）和可选的 `dsh-longer-turn`（长轮次）。

若希望在工具层强制主代理只做 Lead，打开设置页「身份与提示词 → 严格委派（Strict delegation）」，开启严格委派并选择生效工作区：

- **仅严格委派（默认关闭）**：对生效工作区及子目录内的有效 Main 拦截 `write`、`edit`、`apply_patch`、`bash`、`run_code`；受保护工具（委派/通信/身份/团队/看板/日程等）永不拦截，**读取工具 `read`、`grep`、`glob` 默认仍允许**。仅有效 Main 受限，Sub 免疫，保存后热生效；未选择工作区时严格委派不生效。
- **主代理仅作顾问（禁止读取工具）**（`delegation.advisorOnly`，默认关）：需先开启严格委派并选择至少一个生效工作区才会实际生效（未开严格委派时设置页中该开关锁定）。开启后在严格委派基础上额外禁止主代理调用 `read`、`grep`、`glob`，让主代理只当 advisor / 纯 Lead，阅读、检索与执行全部交给子代理；`dsh_bridge`、`subagent`、`agent_identity_*` 等委派与通信工具仍可用。理论上可减少主代理直接读取的 token 消耗、降低费用；但**主代理不再能直接读取结果与证据，只能依赖子代理回报，可能导致任务质量下降或目标偏差**。是否开启由用户自行决定，插件不承担开启该模式后的任何后果；如要开启，建议同时配好任务交接与验收要求（以及可再拆分子任务的 AgentTeams 等机制）。

#### 交互模式与子代理交接

子代理完成时的交接有三条路径：

1. **落盘的 Markdown 文件（handoff / 验收证据）**：默认监看模式（`monitoring`）的主通道。子代理把结论、产物路径、已执行的命令与通过/失败结果写成交接文件或验收标记；主代理随后独立核验证据，不把“已完成”的自述当验收。
2. **`dsh_bridge` 消息（仅限 DSH 内）**：DSH 会话之间可用。子代理用 `reply` 向 Lead/创建者或最后联系人发汇总（60 秒同内容去重），主代理用 `send` 派工；`create` 默认登记为 Sub。每个任务至多一条最终汇报；结果已通过 AgentTeams 或 handoff 路径送达的，不要再用 `reply`/`escalate` 重复发送。
3. **重大闸门 `[NEED_LEAD_DECISION]`**：只有影响后续工作或验收的重大决策才用 `escalate`（自动在正文前加 `[NEED_LEAD_DECISION]`）或以裸 `[NEED_LEAD_DECISION]` 开头的 `reply`，写清上下文、选项与建议；小闸门由子代理自行决定并记录理由。收到闸门后 Lead 给出裁决（继续/收口），子代理在等待裁决期间保持长轮次。

两种交互模式互斥、优先级平等，由设置页「子代理与交互 → 交互模式」切换，保存后下一轮生效：

- **监看模式（`monitoring`，默认）**：子代理把结果落盘 handoff/验收标记并至多发一条汇总，主代理默认不自动/定时检查子代理进度（`disableAutoProgressCheck` 默认开：不轮询、不 sleep、不为此挂 watch/sentinel，只依赖子代理/团队汇报或用户明确要求再查），`wait_agent` 默认对主代理禁用。
- **双向模式（`bidirectional`）**：主代理与子代理通过 `dsh_bridge` 直接互发消息（默认插话/steer），子代理反馈默认以「收到执行请求」呈现（可改为普通气泡）；两种模式都保留小闸门自决、重大闸门 `[NEED_LEAD_DECISION]` 与至多一条最终汇报。

### 2. 外部 agent / harness 使用

先在 DSH 中安装并启用本插件，再在外部 agent/harness 里对作为主代理的模型发送下面这条完整指令：

> 请你读取本地dsh安装的插件dsh-agent-factory的dsh-bridge工具，后续和dsh的子代理团队进行沟通时可以用这个工具。

外部 harness 使用命令行入口 `$DSH_HOME/agent-identity/bin/dsh-bridge`（通常为 `~/.dsh/agent-identity/bin/dsh-bridge`，同目录还有 `dsh-brief`、`agent-identity`）；把该路径告诉外部模型即可。常用动作：`list`、`read`、`send`、`reply`、`escalate`、`create`（默认 Sub）、`wait`、`brief`、`set-url`；`reply`/`escalate` 可用 `--session <sid>` 直接指定目标；省略时按 `--from-session` / `DSH_SESSION_ID` 自动解析（Lead/创建者，再回退最近来信会话）。`send` 仍按目标会话执行成本闸门检查：解析不到目标 provider/model 时 fail-open（不拦截，结果附 `note`）；仅在用户明确授权高价区开工时用 `--force` 显式跳过闸门。`reply`/`escalate` 跳过闸门。0.4 的 launch URL（含 token）可用 `dsh-bridge set-url [url] [--file PATH]`（参数或 stdin）写入 `$DSH_HOME/run/dsh-web.url`（0600，输出打码 URL），或经 `DSH_WEB_URL` 环境变量直接提供。卸载插件后 CLI 会被移除，外部 harness 需停用。

**运行前提与 launch URL**：

- **依赖**：Node.js ≥ 22、运行中的 DSH Web，以及它本次启动的 launch URL（含 launch token）。`dsh web --no-open` 的启动输出里有一行 `dsh web: http://127.0.0.1:3080/?token=...`；token 每次重启刷新，勿写进日志、仓库或共享记录。
- **提供 URL（任选其一）**：
  - 运行 `dsh-bridge set-url 'http://127.0.0.1:3080/?token=...'`（也支持 `echo 'URL' | dsh-bridge set-url` 或 `--file <path>`）：校验 http(s) 且含 token，原子写入 `$DSH_HOME/run/dsh-web.url`（默认 0600；`DSH_WEB_URL_FILE` 或 `--file` 可改目标），输出打码 URL；
  - 环境变量 `DSH_WEB_URL=<完整 launch URL>`（须含 token；不带 token 的裸 base URL 会被忽略并回退 URL 文件）；
  - 环境变量 `DSH_WEB_URL_FILE=<URL 文件路径>` 指定 URL 文件。
- **Cookie 缓存**：首次换到的会话 cookie 以 0600 缓存在 URL 文件同目录的 `dsh-web.cookie`（默认 `$DSH_HOME/run/dsh-web.cookie`，可用 `DSH_WEB_COOKIE_FILE` 改路径），后续 CLI/请求复用它而不重复用 launch token 交换；只有收到 401/403 或缓存 origin 不匹配时才重新交换一次。这样每次调用不会在 DSH 的 `host-authentication-token` 设备凭据账本里新增一条记录（长期累积会让每次交换重写整个 `.credentials.yaml` 而变慢）。
- **与 `dsh_web` 脚本的关系**：本插件不依赖 `dsh_web` 脚本本身；该脚本只是本机宿主启动包装，负责在启动时写 `run/dsh-web.url`。插件/CLI 只经上述环境变量或文件读取 URL。
- **Host 路由与 CLI fallback**：`send`/`reply`/`escalate` 优先走 `POST /agent-identity/bridge/send`（Host 原生投递、实时模型路由），该路由要求 `dsh web` 加载了本插件；未加载（或路由不可用）时 CLI 自动回落直连 RPC，`list`/`read`/`send` 等仍可用（dispatch 闸门改由 CLI 侧按会话投影评估）。

> [!NOTE]
> 让 **agy** 作为主代理调用 DSH 子代理时，请在 agy 会话中显式声明：**禁止 DSH 会话调用 `agy -p` 或 `agy acp`**。据社区反馈，`agy -p` / `agy acp` 有小概率触发 Google 风控封号；推荐由 agy 作为主代理，通过 `dsh-bridge` CLI 与 DSH 子代理团队沟通

### 3. 设置页各分区与设置项

设置页位于侧栏「代理身份」，分为五个一级页面；每页有独立保存/重置入口，**保存后立即生效，无需重启**（也可用 `agent_identity_policy` 工具或直接编辑 `policy.json`）。

**身份与提示词**

| 设置项 | 默认 | 作用 |
| --- | --- | --- |
| 严格委派 `delegation.strict` | 关 | 开启后仅对生效工作区内的有效 Main 拦截被禁止工具；关闭时为建议模式（仅注入委派指引） |
| 生效工作区 `delegation.strictWorkspaces` | 空 | 严格委派与仅作顾问模式生效的工作区及其子目录；为空时严格委派不在任何工作区生效 |
| 被禁止工具 `delegation.blockedTools` | `write`/`edit`/`apply_patch`/`bash`/`run_code` | 严格模式下主代理无法调用的工具（只读展示；受保护工具永不拦截） |
| 主代理仅作顾问（禁止读取工具）`delegation.advisorOnly` | 关 | 需先开启严格委派并选择工作区；额外禁止主代理调用 `read`/`grep`/`glob`；未开严格委派时锁定 |
| 主代理委派章程 `identity.lead.charterEnabled` | 开 | 为 Main 动态注入 Lead 委派章程（不写入历史或静态提示词） |
| 子代理自主测试决策 `identity.subagentAutonomousTesting` | 开 | 子代理遇局部细节/小问题可派子团队做功能回归、A/B、边界异常、性能一致性验证并独立验收后裁决；关闭则直接决策或上报 |

**子代理与交互**

| 设置项 | 默认 | 作用 |
| --- | --- | --- |
| 交互模式 `identity.interactionMode` | `monitoring` | 监看 + handoff / `[NEED_LEAD_DECISION]`，或主↔子双向消息；二选一 |
| 子代理反馈呈现 `identity.subFeedbackStyle` | `request` | 子代理→主代理的呈现：`request`（显示「收到执行请求」）或 `bubble`（普通气泡）；仅双向模式可编辑，监看模式下冻结且保存不提交 |
| 主代理消息保留身份头 `identity.messageHeaders.main` | 开 | 主代理发出的消息保留 Lead 身份头；关闭后只留正文 |
| 子代理消息保留身份头 `identity.messageHeaders.sub` | 开 | 子代理发出的消息保留 Sub 身份头；关闭后只留正文 |
| 禁止自动检查子代理进度 `subagents.disableAutoProgressCheck` | 开 | 主代理不主动/定时检查子代理进度，不轮询、不 sleep、不为此建 watch/sentinel；关闭则允许 |
| 禁用 `wait_agent` 工具 `subagents.disableWaitAgent` | 开 | 对主代理隐藏并拒绝 `wait_agent`（Sub 不受影响）；关闭则允许主代理使用 |
| 身份切换警告提示 `identity.toastWarnings` | 开 | 运行时子代理被手动切为主代理时弹出 5 秒警告与「恢复自动」入口 |

**长轮次收尾**（仅对长轮次中的主代理生效，子代理不启用）

| 设置项 | 默认 | 作用 |
| --- | --- | --- |
| 长轮次结束前检查 `subagents.finishReview` | 开 | 主代理调用 `turn_resident_finish` 前先返回 Review Packet，核对本轮用户要求、todo 与时间线未完成项，未完成则继续；无新工具工作时再次调用放行 |
| 收尾时收口活跃子代理 `subagents.wrapUpSubagents` | 开 | 主代理结束长轮次前通知活跃子代理停止新工作、保存产物并简要回报，等待或 60 秒宽限后放行；异常 fail-open |

**成本闸门**

| 设置项 | 默认 | 作用 |
| --- | --- | --- |
| 成本闸门总开关 `gate.enabled` | 开 | 关闭后所有会话直接放行；开启时按矩阵与自定义规则判定（本地模型始终不过闸） |
| 身份与区间矩阵 `gate.identityMatrix` | `*.scheduled=true`、`*.unscheduled=false` | 16 组合矩阵（见下文「4. 成本闸门」）；开启 = 该组合下对应价格区间类型的模型走成本闸门，关闭 = 直接放行 |
| 自定义 provider/模型规则 `gate.modelGateRules` | 空 | 按 provider + model 覆盖矩阵与内置区间：「过成本闸门」开 = 该路线所有价格区间都走闸门，关 = 直接放行；支持 `*` 通配 |

**注册与维护**

| 设置项 | 默认 | 作用 |
| --- | --- | --- |
| 会话注册表保留天数 `identity.registryRetentionDays` | 30 | 旧会话登记的保留天数（整数，至少 1） |

### 4. 成本闸门

**背景**：部分国产模型（如 DeepSeek，社区戏称「梁文峰/梁文谷」时间）按北京时间区分峰谷定价：高价时段费用显著更高，低价时段便宜。成本闸门是一个可选的费用兜底：在过闸会话里判断当前是否处于高价区，把开工与派工推迟到低价窗口，避免无意间用高价额度跑重活。

**总开关与兜底性质**：`gate.enabled` 默认开启。它只是成本兜底，不是强制停跑——不差钱的用户可以直接关闭总开关（所有会话直接放行）；能接受高价区少量提示词额外费用的人也可以保持开启，并在高价区任意安排工作，到低价区自动执行。闸门**不会**强制停止正在运行的会话，当前也**没有自动暂停/恢复**（`gate.autoPause.enabled` 默认 `false`）。

**判定逻辑**：

- 每轮向过闸会话注入一行 `[cost-gate]` 判定（当前北京时间、低价/高价、是否过闸与下一派工闸门）；不过闸或本地会话不注入。低价行写「梁文谷时间（低价）」，软窗写「派工闸门预警」，硬窗写「梁文峰时间（真实高价）」。
- **16 组合矩阵** `gate.identityMatrix`：键为 `<role>.<level>.<origin>.<schedule>`，即 `main|sub` × `project|task` × `user|bridge`（创建来源 `createdBy`）× `scheduled|unscheduled`（模型是否具备峰谷区间）。默认所有 `*.scheduled` 为 `true`（过闸，含 `main.project.*.scheduled`）、所有 `*.unscheduled` 为 `false`（放行）。
- **`gate.modelGateRules` 优先于矩阵**：命中规则时按其 `gated` 判定；优先级 精确 `provider+model` > `provider/*` > `*/model` > `*/*`。`gated=true` 强制过闸，`gated=false` 永不过闸。
- **fail-open**：本地 provider（`local-*`）始终不过闸；身份未知（role/level 未知）fail-open；`gate.enabled=false` 全部放行。
- **派工闸门评估目标会话的模型路由**：`dsh-bridge send` / `dsh_bridge send` 投递前按目标会话的 provider/model 判定闸门（Host 侧优先取 live agent 的当前模型路由，CLI fallback 取会话投影的 `model`）。目标 provider/model 无法解析时 **fail-open**（不拦截，结果附 `note`），不再因取不到模型而按默认时间窗误拦。
- **默认时间窗**（`Asia/Shanghai`，周一至周五 `peakDows=[1,2,3,4,5]`；其余时间与周末为低价）：
  - 软窗（soft，派工闸门预警，只停新派工，在跑任务可继续到硬闸门）：`08:40–09:00`、`13:40–14:00`；
  - 硬窗（hard，真实高价）：`09:00–12:00`、`14:00–18:00`。
- **节假日/公告低价**（命中即按低价，覆盖峰谷规则）：`$DSH_HOME/cost-gate/low-price-windows.txt`（每行 `<开始 YYYY-MM-DD HH:MM> | <结束 YYYY-MM-DD HH:MM> | <说明>`，北京时间，结束开区间）与 `dsh-cost-meter` 的节假日配置（`$DSH_HOME/storages/cost-meter/ledger.json`）取并集。官方发布调价公告时追加一行到该文件，再用 `enter_cheap.sh --probe` 复核。
- **内置带区间（scheduled）的路线**：`gate.providerModelOverrides` 默认 `deepseek-official/*`、`opencode-go/deepseek-v4.1-flash`、`magpie-wb-common/workbuddy/deepseek-v4.1-flash` → `default` schedule。未列出的 provider/model 无内置 schedule（`unscheduled`，默认不过闸）；若被规则或矩阵强制过闸，仍按 `default` schedule 计算价格与下一低价。

**使用方法**：

- 每轮先看注入的 `[cost-gate]` 行：报低价或不过闸直接干活；报高价时不要开工，把工作挂起/等待低价，或仅在用户明确要求立即执行、安全/数据完整性紧急、外部截止等例外下开工并说明理由。换言之，用户在梁文谷时间发送提示词会直接开始执行；在梁文峰时间发送提示词，则先执行最小化、低消耗的挂起/等待操作，等进入低价区后再继续（本插件不强制暂停已运行会话）。
- **`send` 显式豁免**：`dsh-bridge send <sessionId> "<text>" --force`（`dsh_bridge` 工具传 `force: true`）是官方显式豁免参数，跳过本次 dispatch 的成本闸门检查（结果带 `forced:true`）；仅在用户明确授权高价区开工时使用。`reply`/`escalate` 本就不做 dispatch 闸门检查；`enter_cheap.sh`/`cost_gate.sh` 的 `--force` 是另一层脚本参数，不能代替用户授权。
- 过闸会话开工前先过前门（低价秒回，高价阻塞到低价边界，等待期零 API 调用）：`bash $DSH_HOME/cost-gate/bin/enter_cheap.sh --reason "<这轮要干什么>"`；结果交付或后台任务完成后接收工闸门：`bash $DSH_HOME/cost-gate/bin/cost_gate.sh --reason "<任务名>"`。也可用 `gated_run.sh --reason "…" -- <命令>` 先过闸再执行。
- **推荐搭配**：用 `sentinel` 哨兵（任务完成且当前低价才触发）把唤醒推迟到低价区；或搭配 [dsh-longer-turn](https://github.com/Turroise/dsh-longer-turn)：长轮次在高价时不要调用 `turn_resident_finish`，停止工具调用等待 cost-gate hold 把长轮次 park 到低价边界（也可 `turn_resident_wait` 到下一低价）后在同一长轮次继续。后台 job 完成或 sentinel 触发会唤醒新回合/长轮次，醒来先看当轮 `[cost-gate]` 行。此外，当宿主提供 `watchers` 服务时，插件会为被闸门挡住且处于非低价窗口的会话注册/复用一个指向下一低价边界的时间 watch `cost-gate-low-price`（缺失该服务时 fail-soft）。
- 排查与状态：注入行与 `node $DSH_HOME/agent-identity/bin/agent-identity eval --explain` 同源，输出 `gated`、`price`、`nextCheap`、`schedule`、`gateSource` 等；`agent-identity status --json` 查看会话身份与闸门判定；`bash $DSH_HOME/cost-gate/bin/cost_gate.sh --print-status` 只读打印当前状态 JSON（`enter_cheap.sh --probe` 在高价时返回退出码 3）。完整操作手册见安装后的 `cost-gate` skill（`$DSH_HOME/skills/cost-gate/SKILL.md`）。

**添加自定义供应商/模型**：

- **设置页**：打开「成本闸门 → 自定义 provider/模型规则」，点击「添加 provider/模型规则」，填写 `provider` 与 `model`（可填 `*` 通配，如 model 填 `*` 表示该 provider 全部模型），再打开/关闭「过成本闸门」开关并保存（最多 100 条；`provider`/`model` 不能为空、trim 后精确匹配且区分大小写；空行标为 invalid 并禁用保存）。
- **`policy.json` 示例**（`gate.modelGateRules` 与 `providerModelOverrides`）：

```json
{
  "gate": {
    "modelGateRules": [
      { "provider": "my-provider", "model": "deepseek-v4.1-flash", "gated": true },
      { "provider": "my-provider", "model": "*", "gated": false }
    ],
    "providerModelOverrides": {
      "my-provider/*": { "schedule": "default" }
    }
  }
}
```

  `modelGateRules` 的 `provider`/`model` 非空，按 trim 后精确匹配、区分大小写（`*` 为通配）；`providerModelOverrides` 的键按 `<provider>/<model>`、`<provider>/*`、`*` 顺序查找，`schedule: "default"` 引用默认时间窗（也可写 `"none"` 表示无区间，或内联覆盖 `softWindows`/`hardWindows`/`peakDows`/`timezone`，或引用自定义命名 schedule）。修改保存后热生效。要让某 provider/model **无条件不过闸**（即使身份矩阵判为过闸或该路由有 schedule），用 `gate.modelGateRules` 加一条 `{ "provider": "...", "model": "...", "gated": false }`；`providerModelOverrides` 的 `schedule: "none"` 只是让路由成为 unscheduled（默认按矩阵不过闸），不会覆盖 `gated:true` 规则或 `unscheduled=true` 矩阵项。

## 速览

| 项目 | 值 |
| --- | --- |
| DSH 基线 | **0.3.0-rc.4 / 0.3.0-rc.5 / 0.4.0-rc.1**；不替换/不补丁任何官方包（纯 bundle：`dsh.bundle.patch` + `dsh.client` UI） |
| 侵入级别 | 写 `$DSH_HOME/AGENTS.md` 成本闸门块 + 通用身份/派工/汇报规则块、`$DSH_HOME/agent-identity/`（policy/prompts/links/skills 记录/bin/logs/backup）、`$DSH_HOME/skills/cost-gate/SKILL.md` 与 `$DSH_HOME/cost-gate/{bin,lib,policy.json 软链}`；`--install-plugin` 加入 profile bundle；不改全局 DSH 安装；可逆 |
| 隔离试用 | `bash scripts/install.sh --dsh-home /tmp/agent-identity-trial --allow-real-profile`（独立 `DSH_HOME`，不碰真实 profile；默认仅 dry-run） |
| 可逆性 | 备份 `$DSH_HOME/agent-identity/backup/`；回滚先 `bash scripts/rollback.sh --list --dsh-home "$HOME/.dsh"` 查目录，再 `bash scripts/rollback.sh --backup "$HOME/.dsh/agent-identity/backup/install-<stamp>" --dsh-home "$HOME/.dsh" --allow-real-profile`（实际目录名以 `--list` 为准，可为 `install-*`/`uninstall-*` 等）；卸载 `bash scripts/uninstall.sh --allow-real-profile --remove-plugin`；重启 `dsh web` 由用户执行 |

## Before / After

| 维度 | Before（原生 DSH） | After（本插件） |
| --- | --- | --- |
| 身份判定 | 无 Main/Sub 概念 | 自动判定 Main/Sub 与 project/task（git 根=project、真子目录=task；runtime `origin=subagent`/`delegationDepth>0`→Sub；bridge 创建默认 Sub；用户新建默认 Main）；UI 手动切换 + 全局覆盖 |
| Lead 身份 | 所有会话同一提示词 | 仅有效 Main 动态获得 Lead 身份/名称/委派章程；不写历史/`AGENTS.md`/header；手动切换后静默更新 |
| 跨会话消息 | 纯文本 | `dsh_bridge send`/`reply`/`escalate` 带可读身份头 `> 来自 **Lead**（主代理 · 项目级）`（旧 XML 信封仍可解析） |
| 外部 harness | 独立 dsh-bridge CLI | DSH 工具 `dsh_bridge` + 稳定 CLI `$DSH_HOME/agent-identity/bin/dsh-bridge`（及 `dsh-brief`） |
| 成本闸门 | 分散脚本/旧 `cost-gate-now`、`gate-clock` | `policy.json` 单一真源：16 组合矩阵 + 自定义 provider/模型规则、实时模型路由、创建来源 `createdBy`、软/硬窗、节假日与自动低价唤醒；默认停用自动 pause；每轮注入 `[cost-gate]` 行 |
| 关闭 / 卸载后 | 原生行为 | 移除 `dsh-bridge` 工具/CLI、身份 UI、成本闸门提示词块；默认保留数据（`--purge` 才删）；回到原生行为 |

## 核心能力与边界

**能力**
- **身份与切换**：按 runtime 头、git 层级、bridge 标记、手动/全局覆盖判定；头部 UI 显示徽标，可手动切换/恢复自动。
- **动态 Lead 授予**：仅有效 Main 每次组装动态加入身份/名称段与 Lead 章程；不写静态上下文；可用 `prompts/lead.md` 自定义。
- **跨会话协作与汇报（降噪优先）**：按插件设置的交互模式（`monitoring` 默认：Sub 结果落盘 handoff/完成标记、Lead 依赖子代理/团队汇报或用户明确请求，不自动盯盘轮询；`bidirectional`：主↔子直接 `dsh_bridge` 消息）协作；Sub 完成时把结果落盘 handoff/验收标记并至多发一条汇总（`reply` 为次选/显式要求时），小闸门自决并记录理由，只有影响后续的重大闸门才 `escalate`（`[NEED_LEAD_DECISION]`），不要连续多消息/状态 ping/`--help` 类噪声；**若你是 AgentTeams 成员或结果已通过团队汇报/handoff 路径送达，不要再用 `dsh_bridge reply`/`escalate` 重复发送同一汇报（除非 Lead 明确要求 bridge 副本）；一个任务至多一条最终汇报**；主代理默认禁止自动/定时检查子代理进度（`disableAutoProgressCheck` 默认 true），不轮询 `dsh_bridge list/read/status/brief`、不用 `bash sleep`/watch/sentinel 仅为看进度，`wait_agent` 默认禁用（`disableWaitAgent` 默认 true）（由 `policy.subagents.{disableAutoProgressCheck,disableWaitAgent,finishReview,wrapUpSubagents}` 控制，均可在设置中开启/关闭）；结束长轮次前调用 `turn_resident_finish`，启用结束前检查（`finishReview`，默认开）时插件先返回 Review Packet，核对本轮起始用户要求、todo、timeline 未完成项，未完成继续内部轮次后再调用；启用 `wrapUpSubagents`（默认开）时收尾会通知并收口活跃子代理（子代理不启用该功能）；Sub 等裁决期间保持长轮次（继续则继续、收口才结束）。`dsh_bridge` 工具/CLI（list/read/send/reply/escalate/create/model/status/wait/raw/brief）带可读发送者身份头；`reply` 向 Lead/创建者或最后联系人汇报，`escalate` 自动在正文前加 `[NEED_LEAD_DECISION]`；二者为保障汇报送达跳过派工闸门。`send` 仍按目标会话执行闸门检查。侧车 `$DSH_HOME/agent-identity/links.json` 记录 `lead`/`lastInbound`（原子写、失败不阻断消息）。
- **子代理收口与长轮次收尾（v0.0.7）**：`policy.subagents` 四开关默认全 `true`：`disableAutoProgressCheck`（主代理不自动/定时检查子代理进度，不轮询 `dsh_bridge list/read/status/brief`、不 sleep 轮询、不为此建 watch/sentinel；仅依赖子代理/团队汇报或用户明确要求）、`disableWaitAgent`（对有效 Main 隐藏并拒绝 `wait_agent`；Sub 不受影响）、`finishReview`（长轮次首次 `turn_resident_finish` 返回 Review Packet：本轮起始用户请求、todo、未完成 timeline、活跃子代理；未完成继续内部轮次后再调用）、`wrapUpSubagents`（收口活跃子代理：native 后代 + 经 `links.json` 关联的 bridge 独立 Sub；通知→60 秒宽限→interrupt/force；fail-open）。仅主代理的 resident 长轮次生效，Sub 不启用；四类规则由动态段 `agent-identity:coordination` 按 policy 注入。设置页拆为 5 个一级页面（身份与提示词 / 子代理与交互 / 长轮次收尾 / 成本闸门 / 注册与维护）；工具与自动行为速查见 [docs/TOOLS.md](https://github.com/Turroise/dsh-agent-factory/blob/main/docs/TOOLS.md)。
- **跨会话投递、呈现与等待（v0.0.4 起；v0.0.5 可配呈现）**：优先经 Host 原生投递（`agents.get` / `sessionController.resolveAgent` + 默认 `agent.steer()` 插话；Host 无 steer 时仅回退 `agent.followup`），不可用时回落 RPC `session/prompt mode:'steer'`；所有跨会话消息（Main→Sub、Main→Main、Sub→Main 反馈）默认插话，不等待目标轮次结束。v0.0.5 起：Main→Sub 为普通用户气泡并**默认保留可读身份头**（`source={kind:'user',form:'user'}`；`identity.messageHeaders.main` 可关）；Sub→Main 保留可读身份头并默认 source `dsh-bridge`（UI 显示「收到执行请求」），`identity.subFeedbackStyle='bubble'` 时改为普通用户气泡（`source={kind:'user',form:'user'}`，仅 Main 目标生效）。外部 CLI 优先走 `POST /agent-identity/bridge/send`；`reply`/`escalate` 60 秒内按同发送者/目标/动作/正文幂等去重（`delivery-dedup.json`）；`pending-bridge.json` 记录待回复/待裁决（12h TTL、启动 prune）并经 `turnResident.registerHoldProbe('dsh-bridge')` 参与长轮次保持（`notifyHoldChanged` 可选）；工具输出统一无损 JSON（无 `undefined`）。
- **成本闸门**：`policy.json` 唯一真源；安装器生成 `$DSH_HOME/cost-gate/{bin,lib}` 脚本、管理 `AGENTS.md` 成本闸门块，并把随包 `skills/cost-gate/SKILL.md` 安装到 `$DSH_HOME/skills/cost-gate/`（带编辑保护：未编辑随升级同步，用户编辑保留并告警）。v0.0.6 起支持 16 组合 `gate.identityMatrix`、自定义 `gate.modelGateRules`、实时模型路由解析、`createdBy`（user/dsh-bridge）与高价被闸门挡住时的自动低价唤醒 watch `cost-gate-low-price`（见 §4/§6）。
- **默认角色提示词**：内置 Lead/Sub 章程为**模式中性**，按插件设置注入的交互模式（`monitoring`/`bidirectional`）行动：派工写明验收标准与证据、依赖子代理/团队汇报或用户明确请求而非自动轮询进度（`wait_agent` 默认禁用；主代理默认禁止自动/定时检查子代理进度（`disableAutoProgressCheck` 默认 true）、不轮询 `dsh_bridge list/read/status/brief`、不用 `bash sleep`/watch/sentinel 仅为看进度）、结束长轮次前调用 `turn_resident_finish`（`finishReview` 启用时先返回 Review Packet，核对本轮起始用户要求/todo/timeline 未完成项；`wrapUpSubagents` 启用时通知并收口活跃子代理，子代理不启用）、验收并回复 Sub 裁决（继续/收口），`[NEED_LEAD_DECISION]` 仅用于重大闸门，AgentTeams 成员/已通过团队或 handoff 送达的结果不重复走 bridge；Sub 结果落盘 handoff/验收标记、至多一条合并 `reply`（次选/显式要求）、一个任务至多一条最终汇报、小闸门自决并记录理由、等裁决期间保持长轮次。交互模式、子代理自主测试与 `policy.subagents.*`（`disableAutoProgressCheck`/`disableWaitAgent`/`finishReview`/`wrapUpSubagents`）收尾开关细则由动态段 `agent-identity:coordination` 每轮按 policy 注入（见下）。
- **严格委派（可选）**：默认关闭；开启后对指定工作区子树内有效 Main 拦截写入/执行工具（默认 `write`/`edit`/`apply_patch`/`bash`/`run_code`）；开启「主代理仅作顾问（禁止读取工具）」（`delegation.advisorOnly`，默认关）后额外拦截 `read`/`grep`/`glob`；受保护工具永不拦截。

**边界与范围声明**
- 聚焦身份可见/可覆盖、Lead 委派纪律、跨会话消息身份与成本时段治理；**不声明**提升完成率、质量或省钱（无实测）。
- 仅按量计费且按矩阵过闸的会话执行成本闸门；默认 16 组合矩阵对 `*.scheduled` 全过闸（含 Main 项目级）、`*.unscheduled` 不过闸（无 schedule 模型默认不过闸；可用 `gate.modelGateRules` 或矩阵显式强制）；本地 `local-*` 与身份未知 fail-open。
- 不改变：原生会话日志/事件语义、其他插件或用户提示词内容（旧 `dsh:metered-only` 块不归本插件管理）、全局 DSH 安装；未真机项见下方，不把离线验证当真机验收。

## 快速开始

前置：DSH **0.3.0-rc.4 / 0.3.0-rc.5 / 0.4.0-rc.1**、Node.js ≥ 22、bash、`dsh` CLI；不替换官方包。

### 1. 先在隔离环境试用

```bash
git clone https://github.com/Turroise/dsh-agent-factory.git
cd dsh-agent-factory
bash scripts/install.sh --dry-run
bash scripts/install.sh --dsh-home /tmp/agent-identity-trial --allow-real-profile
```

预期：第一条只打印计划；第二条把所有文件写入 `/tmp/agent-identity-trial`（不碰真实 `~/.dsh`/profile，不装插件）。清理：`scripts/uninstall.sh --dsh-home /tmp/agent-identity-trial --allow-real-profile`。

### 2. 真实安装

> [!IMPORTANT]
> 安装会写入真实 profile、`$DSH_HOME` 与插件 bundle；先备份、确认没有活跃会话/长任务，并仅在明确批准后执行。`dsh web` 重启由用户/宿主执行，之后刷新浏览器。写入：`$DSH_HOME/AGENTS.md`（成本闸门块 + 规则块）、`$DSH_HOME/agent-identity/`（policy、prompts、links、records、bin wrappers、logs、backup）、`$DSH_HOME/skills/cost-gate/SKILL.md`、`$DSH_HOME/cost-gate/{bin,lib,policy.json 软链}`，并加入 profile（`--install-plugin`）。

```bash
bash scripts/install.sh --dry-run        # 预检：打印将写入/备份的路径
bash scripts/install.sh --allow-real-profile --install-plugin
# 旧环境仍有 cost-gate-now / gate-clock insert 行时追加 --disable-legacy
# 然后在宿主终端重启 dsh web 并刷新浏览器
```

预期：插件列表出现 `dsh-agent-factory`（`fiberPhase=active`；entry `include:agent-factory`）；头部出现 Main|Sub 开关与 自动/手动/全局 徽标；设置页出现五个一级页面「身份与提示词」「子代理与交互」「长轮次收尾」「成本闸门」「注册与维护」；`agent-identity status --json` 与 `GET /agent-identity/settings` 可用。npm 包名 `dsh-agent-factory`（旧包 `dsh-agent-identity` 保留历史版本、不再接收新版本），也可从 npm 下载/解包后运行同一 `scripts/install.sh`。

### 3. 日常使用与默认值

```bash
~/.dsh/agent-identity/bin/agent-identity status --json
bash ~/.dsh/cost-gate/bin/enter_cheap.sh --reason "…"   # 开工前前门（仅过闸会话阻塞）
bash ~/.dsh/cost-gate/bin/cost_gate.sh --reason "…"     # 收工闸门（仅过闸会话阻塞）
```

| 组件 / 入口 | 默认 | 作用域 | 关闭 / 例外效果 |
| --- | --- | --- | --- |
| 自动身份判定 | 开 | 所有会话 | 优先级 `globalOverride > manual > bridge > runtime > side/rewind 继承 > 普通会话(Main) > unknown(managed)`；unknown 不授予 Lead、消息身份降为 External |
| 头部开关 | 自动 | 单个会话 | Main|Sub 手动切换；徽标 自动/手动/全局；可「恢复自动」；runtime subagent 切 Main 显示 5 秒警告 toast（`identity.toastWarnings=false` 关闭） |
| Lead 身份与章程 | 开 | 仅有效 Main | `identity.lead.enabled=false` 关闭身份；`identity.lead.charterEnabled=false` 关闭默认章程；名称默认 `Lead`（`nameTemplate` 可配） |
| 严格委派 | 关 | 仅有效 Main + `strictWorkspaces` 子树 | 拦截 `blockedTools`（默认 `write`/`edit`/`apply_patch`/`bash`/`run_code`）；`delegation.advisorOnly` 默认关，开启后额外拦截 `read`/`grep`/`glob`（需 strict + 工作区）；受保护工具永不拦（advisorOnly 的读取工具除外）；Sub 免疫；热生效 |
| 成本闸门 | 开 | 按 16 组合矩阵/自定义规则过闸的会话 | `gate.identityMatrix` 默认 16 键：`*.scheduled` 全 `true`（含 `main.project.*`）、`*.unscheduled` 全 `false`；`gate.modelGateRules` 命中时优先于矩阵；旧 `gate.bypass` 仅兼容保留并被忽略；本地 `local-*`、未知身份 fail-open；`gate.autoPause.enabled=false`；policy 修改热生效 |
| 角色提示词文件 | 官方模板 | Main / Sub | 编辑 `$DSH_HOME/agent-identity/prompts/{lead,sub}.md`；每次组装热读，无需重启 |
| 消息呈现与协作模式 | 头开（主/子）、request、monitoring、自主测试开 | 所有 / 仅 Sub | 设置页或 policy：`identity.messageHeaders.{main,sub}`、`subFeedbackStyle=request|bubble`（仅 `bidirectional` 可编辑；`monitoring` 冻结）、`interactionMode=monitoring|bidirectional`、`subagentAutonomousTesting=true|false`；热生效；动态段 `agent-identity:coordination` |
| 子代理进度与收尾 | 全开（禁止自动检查 / 禁用 `wait_agent` / 结束前 review / 收口活跃子代理） | 仅主代理（`wait_agent`/收口规则 Sub 不启用） | `policy.subagents.{disableAutoProgressCheck,disableWaitAgent,finishReview,wrapUpSubagents}` 均默认 `true`；设为 `false` 分别恢复旧行为（允许自动检查 / 允许 `wait_agent` / 直接 finish / 不自动收口）；设置页「子代理与交互」「长轮次收尾」 |
| `dsh_bridge` 工具/CLI | 可用 | DSH 会话与外部 harness | 卸载/移除插件后移除工具与 wrapper；外部 harness 须停用 |

### 4. 身份、提示词、严格委派、成本闸门与外部 harness（要点）

完整说明见 **[docs/CONFIGURATION.zh.md](https://github.com/Turroise/dsh-agent-factory/blob/main/docs/CONFIGURATION.zh.md)**（English: [docs/CONFIGURATION.md](https://github.com/Turroise/dsh-agent-factory/blob/main/docs/CONFIGURATION.md)）。工具、CLI 与自动行为速查见 **[docs/TOOLS.md](https://github.com/Turroise/dsh-agent-factory/blob/main/docs/TOOLS.md)**。

- **身份**：优先级 `globalOverride > manual > bridge(Sub) > runtime(origin=subagent 或 delegationDepth>0→Sub) > side/rewind 继承 > 普通会话(Main) > unknown`；project/task 由最近 `.git` 根与真子目录判定；跨会话消息带身份信封。
- **角色提示词**：默认 `$DSH_HOME/agent-identity/prompts/{lead,sub}.md`（官方模板 `prompts/official/` 可下载）；优先级 `policy.prompts.*`（外部路径）> 受管文件 > 内置默认；每次组装热读；Lead/Sub 默认均非空且**模式中性**（Lead 含派工证据、长轮次 hold/wait 到裁决、重大闸门语义；Sub 含 handoff/验收证据、至多一条汇总、小闸门自决、重大闸门 `[NEED_LEAD_DECISION]` 与等裁决语义），具体交互模式由动态段 `agent-identity:coordination` 注入；编辑过的升级永不覆盖、未编辑的随官方同步、缺失补装；卸载默认保留，`--purge` 才删；不写入历史/`AGENTS.md`。
- **消息呈现与交互模式（v0.0.5）**：`identity.messageHeaders`（`{main:true, sub:true}`，默认都保留可读身份头；关=去头）、`identity.subFeedbackStyle`（`request` 默认「收到执行请求」/`bubble` 普通用户气泡，仅 Sub→Main 生效）、`identity.interactionMode`（`monitoring` 默认监看 + handoff/`[NEED_LEAD_DECISION]`，或 `bidirectional` 主↔子双向消息；互斥、优先级平等）、`identity.subagentAutonomousTesting`（默认 `true`：Sub 作为次级统筹者用 agent-teams/subagent 派子团队做功能回归/A-B/边界异常/性能一致性验证，子团队只回摘要、Sub 独立验收裁决；`false`：不派子团队，直接决策或仅重大闸门上报；Main 不注入测试细则）。Sub 的测试与决策均须基于科学事实与项目假设设计，并以科学事实、统计与假设层结论选择最终方案。两种模式均保留小闸门自决、重大闸门 `[NEED_LEAD_DECISION]`、至多一条最终汇报与防双投。动态段 `agent-identity:coordination` 按当前 policy 每轮渲染（不写历史/`AGENTS.md`），切换后下一组装生效。
- **子代理与收尾设置（v0.0.7）**：`policy.subagents` 四键默认全 `true`（`disableAutoProgressCheck`/`disableWaitAgent`/`finishReview`/`wrapUpSubagents`）；仅主代理生效（`wait_agent` 隐藏/拦截与收口仅对 Main；Sub 不受影响、不启用 review/wrap-up）；`finishReview` 首次 `turn_resident_finish` 返回 Review Packet、无新工具调用再次调用放行；`wrapUpSubagents` 收口范围为 native 后代与经 `links.json` 关联的 Sub（仅 registry `createdBy=dsh-bridge` 但无 links 关联不纳入，防跨任务误停），60 秒宽限后中断/强制收口、异常 fail-open。设置页拆为 5 个一级页面：`agent-identity` 身份与提示词、`agent-identity-subagents` 子代理与交互、`agent-identity-wrapup` 长轮次收尾、`agent-identity-gate` 成本闸门、`agent-identity-maintenance` 注册与维护（`identity.registryRetentionDays`，默认 30）；每页一个保存入口并提交完整契约。`interactionMode` 在 `subFeedbackStyle` 上方，`monitoring` 时反馈呈现冻结（禁用+原因，保存不提交该字段），`bidirectional` 才可编辑；成本闸门文案统一“有区间（scheduled）/无区间（unscheduled）”：开启 = 该组合下对应价格区间类型的模型走闸门，关闭 = 直接放行。
- **严格委派**：默认关；`policy.delegation={strict,strictWorkspaces,blockedTools,advisorOnly}`，默认禁止 `write/edit/apply_patch/bash/run_code`；`advisorOnly`（默认关，需 strict + 工作区）开启后额外禁止 `read/grep/glob`，主代理只作顾问；委派/通信/身份/团队/看板/日程等受保护工具永不拦（advisorOnly 的读取工具除外）；仅有效 Main、Sub 免疫、realpath 子树匹配、热生效；**strict 下 Main 不能跑 bash**（无法静态判只读）。设置页字段：`identity.lead.charterEnabled`、`identity.toastWarnings`、`gate.enabled`、`delegation.strict`、`delegation.strictWorkspaces`、`delegation.advisorOnly`；调研见 [STRICT_DELEGATION_RESEARCH](https://github.com/Turroise/dsh-agent-factory/blob/main/docs/STRICT_DELEGATION_RESEARCH.md)。
- **成本闸门**：唯一真源 `$DSH_HOME/agent-identity/policy.json`（兼容软链 `$DSH_HOME/cost-gate/policy.json`）；**v0.0.6 默认 16 组合矩阵** `<role>.<level>.<origin>.<schedule>`：`role=main|sub`、`level=project|task`、`origin=user|bridge`（createdBy）、`schedule=scheduled|unscheduled`；默认 `*.scheduled` 全 `true`（含 `main.project.user.scheduled` / `main.project.bridge.scheduled`）、`*.unscheduled` 全 `false`；`gate.modelGateRules` 自定义规则命中时优先于矩阵；`gate.bypass` 旧字段可读可写但判定忽略；软窗 08:40–09:00/13:40–14:00，硬窗 09:00–12:00/14:00–18:00（周一至周五，北京时间），周末与公告/节假日（`low-price-windows.txt` + cost-meter）低价；软窗按 soft 计价、硬窗按 hard 计价（无 schedule 但被规则/矩阵判为过闸时按 `default` schedule 计价）；每轮注入 `[cost-gate]` 行（被闸门挡住且非低价时自动登记低价唤醒 watch）；`AGENTS.md` 写成本闸门块（可被 metered-strip 剥离）与不参与剥离的规则块；操作细节放在安装的 `cost-gate` skill；默认 `gate.autoPause.enabled=false`；脚本在 `$DSH_HOME/cost-gate/bin/{enter_cheap.sh,cost_gate.sh,gated_run.sh,cost_gate_status.sh}`。
- **外部 harness 与工程建议**：`dsh_bridge` 工具在 DSH 会话可用；CLI 安装在 **`$DSH_HOME/agent-identity/bin/dsh-bridge`**（通常 `~/.dsh/agent-identity/bin/dsh-bridge`，同目录有 `dsh-brief`/`agent-identity`）；把该绝对路径告诉其他 harness 的模型即可（`list --json`、`send <sid> "…"`、`reply "…"`、`escalate "…"`、`create --cwd <dir>` 默认 Sub、`wait`、`brief`；`reply`/`escalate` 可用 `--session <sid>` 直接指定目标；省略时按 `--from-session` / `DSH_SESSION_ID` 自动解析）；卸载后须停用，重装恢复。建议用 `.git` 管理 project/task、工作区路径与实际目录一一对应。

### 5. v0.0.5 消息呈现、交互模式与回滚

v0.0.5 在保留 v0.0.4 实验性投递/等待能力的基础上，把消息呈现、交互模式与子代理自主测试改为 `policy` 设置（热生效），可逐项或整批回滚：

- **消息头与反馈呈现（默认）**：Main→Sub 以普通用户气泡投递（`source={kind:'user',form:'user'}`）并**恢复保留可读身份头**（`identity.messageHeaders.main=true`，默认开；设为 `false` 去头）；Sub→Main 保留可读身份头（`identity.messageHeaders.sub=true`）并默认以 source `dsh-bridge` 显示「收到执行请求」（`identity.subFeedbackStyle='request'`）；设为 `'bubble'` 时 Sub→Main 改用普通用户气泡，仅对 Main 目标生效。修改可在设置页或 `policy.json`/`agent_identity_policy`，热生效；`subFeedbackStyle` 仅 `bidirectional` 下可编辑，`monitoring` 时设置页冻结并显示原因、保存不提交该字段（后端保留既存值）。
- **交互模式（互斥、优先级平等）**：`identity.interactionMode` = `monitoring`（默认：Sub 落盘结果与验收证据，Lead 依赖子代理/团队汇报或用户明确请求，不自动盯盘轮询）或 `bidirectional`（Lead↔Sub 直接 `dsh_bridge` 默认 steer，合并汇报）。两种模式均保留小闸门自决、重大闸门 `[NEED_LEAD_DECISION]`/`escalate`、至多一条最终汇报、AgentTeams/已送达不双投、长轮次 hold/wait 到裁决。规则由动态段 `agent-identity:coordination` 每轮渲染注入（不写历史/`AGENTS.md`）。
- **子代理自主测试决策**：`identity.subagentAutonomousTesting` 默认 `true`；Sub 作为次级统筹者可用 agent-teams/subagent 派子团队按需做功能回归、A/B 对比、边界/异常、性能/一致性四类验证，子团队只回摘要，Sub 独立核验后裁决；`false` 时不派子团队，直接决策或仅重大闸门上报。Sub 的测试与结论须基于科学事实与项目假设，并从科学事实、统计与假设层综合选择最终方案；Main 不注入测试细则。
- **保持不变的 v0.0.4 能力**：Host 原生投递 + 默认 `agent.steer()`（Host 无 steer 回退 `agent.followup`；不可用回落 RPC `mode:'steer'`）；外部 `POST /agent-identity/bridge/send`；`reply`/`escalate` 60 秒幂等去重；`pending-bridge.json` 12h TTL/启动 prune 与 `turnResident.registerHoldProbe('dsh-bridge')`；`dsh-longer-turn` 0.1.1 契约；无损 JSON；0.0.3 的可读头/`links.json`/随包 skill/规则块/头部槽位。

### 8. v0.0.7 子代理收口、结束前检查、设置分组与回滚

v0.0.7 在保留 v0.0.4–v0.0.6 能力与 v0.0.7 改名（见 §7）的基础上，新增主代理收口默认行为与 5 页设置分组：

- **四开关（`policy.subagents`，默认全 `true`）**：`disableAutoProgressCheck`（禁止 Main 自动/定时检查子代理进度，不轮询、不 sleep、不为此建 watch/sentinel；仅依赖子代理/团队汇报或用户明确要求）、`disableWaitAgent`（对有效 Main 隐藏并拒绝 `wait_agent`；Sub 不受影响）、`finishReview`（长轮次首次 `turn_resident_finish` 返回 Review Packet 并拒绝，核对本轮起始用户请求/todo/未完成 timeline/活跃子代理；未完成继续内部轮次后再调用）、`wrapUpSubagents`（检查通过后通知活跃子代理停止新工作、保存产物、简要回报；60 秒宽限后 interrupt/force 收口；native 后代 + 经 `links.json` 关联的 bridge 独立 Sub；仅 registry `createdBy=dsh-bridge` 但无 links 关联不纳入；异常 fail-open）。Sub 与非 resident 长轮次不启用 review/wrap-up。
- **五页设置**：`agent-identity` 身份与提示词、`agent-identity-subagents` 子代理与交互、`agent-identity-wrapup` 长轮次收尾、`agent-identity-gate` 成本闸门、`agent-identity-maintenance` 注册与维护（`identity.registryRetentionDays`，默认 30，整数 ≥1）；每页一个保存/重置入口，保存仍提交完整契约。
- **交互联动与闸门文案**：`interactionMode` 位于 `subFeedbackStyle` 上方；仅 `bidirectional` 时反馈呈现可编辑，`monitoring` 时冻结（禁用+原因）且保存 patch 不提交该字段；矩阵/规则文案明确“有区间（scheduled）/无区间（unscheduled）”、开启=对应价格区间走闸门、关闭=直接放行；16 键矩阵默认与 v0.0.6 相同。
- **回滚**：整体回滚 `git revert HEAD`（HEAD 为 v0.0.7 发布提交时）或 `git checkout v0.0.6`，并按 §7 迁回旧包 `dsh-agent-identity@0.0.6`；只回滚行为：在设置页或 policy 把 `subagents.{disableAutoProgressCheck,disableWaitAgent,finishReview,wrapUpSubagents}` 设为 `false`；成本闸门回旧 8 案例语义：`main.project.{user,bridge}.scheduled=false` 并清空 `modelGateRules`；数据目录不迁移，回滚不丢数据。完整迁移/回滚见 [docs/releases/v0.0.7.md](https://github.com/Turroise/dsh-agent-factory/blob/main/docs/releases/v0.0.7.md)。

> [!WARNING]
> **bubble 模式的已知边界**：`identity.subFeedbackStyle='bubble'` 时 Sub→Main 的 `source.kind='user'` 与真人输入不可区分——整句「结束本轮」「收尾吧」「wrap up」等可能被当作真实用户消息触发 natural-end；`/long-turn` 无文本 arm 也可能消费该 arm。默认 `request`（source `dsh-bridge`）安全，重要场景不建议改为 bubble；启用前请知悉该边界。

**回滚**：

```bash
# 整批回滚到 v0.0.4（HEAD 为 v0.0.5 发布提交时）
git revert HEAD
# 或仅回退 v0.0.4 的呈现行为（在设置页/ policy.json；旧版 Main→Sub 去头）：
#   identity.messageHeaders = { main:false, sub:true }
#   identity.subFeedbackStyle = "request"
#   （旧版固定 prompt 行为需整批回退代码；只删 4 个新键则恢复 v0.0.5 默认：头开/request/monitoring/自主测试开）
# 或只恢复 RPC 投递路径（改代码后重启/重载插件）：
#   - 去掉 lib/bridge.js 使用 hostDelivery 的分支，改回 sendPrompt RPC
#   - 移除 bin/dsh-bridge.mjs 的 /agent-identity/bridge/send 优先路由
#   - 可选删除运行态 sidecar（下次启动重建）：
rm -f "$DSH_HOME/agent-identity/pending-bridge.json" "$DSH_HOME/agent-identity/delivery-dedup.json"
```

> 回滚到 v0.0.4 后 `send`/`reply`/`escalate` 均回落旧 RPC 路径时默认 `mode:'queue'`（仅 `--steer` 才 `mode:'steer'`），消息仍带可读身份头；可只恢复 RPC 路径而不卸载插件、不删数据。完整版本回滚见 `docs/releases/v0.0.5.md`。

### 6. v0.0.6 成本闸门路由、矩阵、自定义规则与自动低价唤醒（含回滚）

v0.0.6 只改成本闸门域（路由、矩阵/规则、创建来源、自动低价唤醒）与设置页对应控件；消息投递、等待与提示词行为沿用 v0.0.5：

- **实时模型路由（修复 opendesign 误判）**：provider/model 解析优先 `assembleContext.modelSelection` 的显式选择 → `agent.model.current()`（运行时实时选择，切模型后首回合即生效）→ `session.requestHeader().config` → `agent.options`。修复请求头残留旧 `provider` 时把当前无 schedule 模型（如 `opendesign/deepseek-v4.1-flash-eco-1214`）误判过闸的问题；无 schedule 且未命中强制规则/矩阵 → `gated=false`、`price='cheap'`、不注入成本闸门行。
- **16 组合 `gate.identityMatrix`**：16 个布尔键 `<role>.<level>.<origin>.<schedule>`（`role=main|sub`、`level=project|task`、`origin=user|bridge`、`schedule=scheduled|unscheduled`）；默认 `*.scheduled=true`（含 `main.project.*.scheduled`，不再有 Main 项目级隐式豁免）与 `*.unscheduled=false`；`true`=过闸、`false`=不过闸；缺失键归一化默认，部分 patch 深合并；旧 `gate.bypass` 字段保留校验/可写但**不参与判定**（`--explain` 标 `legacy bypass ignored`）；未知角色/层级、本地 `local-*`、`gate.enabled=false` 仍 fail-open。设置页「成本闸门」卡片提供 8 行（主/子 × 项目/任务 × 用户/dsh-bridge 创建）×2 列（具备/不具备区间）开关，保存写完整 16 键且不写 `bypass`。
- **自定义 `gate.modelGateRules`**：数组 ≤100 条 `{provider, model, gated}`，provider/model 非空（trim 后精确匹配、区分大小写），支持 `*`；优先级 exact provider+model > `provider/*` > `*/model` > `*/*`；命中规则优先于矩阵（`gateSource='model-rule'`）：`gated=true` 强制过闸（无内置 schedule 的路由按 `default` schedule 计算价格/下一低价），`gated=false` 永不过闸；未命中规则回落到矩阵（`gateSource='identityMatrix'`）。无效/重复 provider+model 被 policy 校验拒绝；设置页支持添加/删除/编辑规则，空 provider/model 行显示 invalid、禁用保存且不发 POST。`agent-identity eval --explain` 输出 `createdBy/gateSource/matrixKey/gate/modelRule/legacyBypass`。
- **创建来源 `createdBy`**：`user`（用户新建/默认）或 `dsh-bridge`（bridge 创建，`create` 默认 Sub）；`resolveIdentity` → registry 持久化（旧条目按 `source==='bridge'` 推导）→ `agent_identity_status` 的 `effective.createdBy` → 矩阵 `origin`/`gateDecision.createdBy`；手动/全局身份覆盖不改变创建来源；shell env `DSH_AGENT_CREATED_BY`、CLI `--created-by user|bridge|dsh-bridge` 与 `gate-eval.sh`/`enter_cheap.sh`/`cost_gate.sh`/`gated_run.sh` 全链透传。
- **自动低价唤醒 `cost-gate-low-price`**：当 `gateDecision` 为 `gated=true`、`price!=='cheap'` 且 `waitSeconds>0` 时，Host 每次组装 `agent-identity:cost-gate` 后 fire-and-forget 调用 `ensureLowPriceWake`，经可选 `ctx.get('watchers')`（turn-watcher 服务）注册 `{kind:'time', name:'cost-gate-low-price', maxFires:1}` 指向下一低价边界；同目标复用、旧的不同目标 active watch 先 `cancel(..., 'cost-gate-reschedule')`、并发 in-flight 只注册一次、无 watchers 服务/异常 fail-soft（不抛错）；不 sleep、不 `--force`、不依赖 `dsh-longer-turn`，也不调用 `dsh-pause-resume` 的 pause/resume。
- **设置页文案**：`subFeedbackDesc` 改为「子代理向主代理反馈时，在主代理消息流中的呈现方式，二选一。」（英文对应 "How a Sub’s feedback to the Main appears in the Main message stream (choose one)."），仅文案修正，行为不变。
- **`dsh-pause-resume` 状态**：该外部插件仍激活、独立于本插件；本插件 `gate.autoPause.enabled=false`、`gate.sessionPause.mode='disabled'`，不依赖、不自动调用 pause/resume；其停用/保留由用户/Lead 另行决定，本插件不触碰。
- **回滚**：整体回滚 `git revert HEAD`（HEAD 为 v0.0.6 发布提交时）或 `git checkout v0.0.5`。仅恢复旧 8 案例闸门行为（不删代码）：把 `gate.identityMatrix` 的 `main.project.{user,bridge}.scheduled` 设为 `false`（其余 `*.scheduled=true`、`*.unscheduled=false` 保持），并清空 `gate.modelGateRules=[]`（旧 `gate.bypass` 已被忽略，不能靠它恢复）；自动低价唤醒没有独立 policy 开关，停用它需回滚代码或不提供 watchers 服务（fail-soft）。`createdBy` 重新归类可用 `--created-by user` 或回滚代码。

### 7. v0.0.7 改名：dsh-agent-factory 与迁移

v0.0.7 起包名、npm 包、GitHub 仓库与 Cordis bundle/entry id 改为 `dsh-agent-factory`；运行期数据路径、环境变量、HTTP 路由/头、prompt section id、工具/CLI 名与 `AGENTS.md` 托管块标记保持不变（兼容旧安装）。

- **名称变化**：npm 包 `dsh-agent-identity` → `dsh-agent-factory`（0.0.7 起只在 npm 的 `dsh-agent-factory` 发布；旧的 `dsh-agent-identity` 保留 0.0.6 及以前版本、不再接收新版本）；GitHub 仓库改为 `Turroise/dsh-agent-factory`（旧 URL 自动 redirect）；`package.json` 的 name/version/repository/homepage/bugs 已同步。改名期间曾短暂使用过的中间名称从未推送或发布到 npm/GitHub，无需为其迁移；本版是 `dsh-agent-identity` → `dsh-agent-factory` 的首次公开改名。
- **Bundle/entry id**：`cordis.patch.yml` 的 `id` 由 `agent-identity` 改为 `agent-factory`、`name` 改为 `dsh-agent-factory`；`config.home` 仍为 `dshHomePath('agent-identity')`（数据目录不迁移）。
- **升级/迁移**（先备份 profile `package.json` 与 `cordis.patch.yml`，确认无活跃会话/长任务；以下命令由用户/宿主执行）：

```bash
dsh plugin --profile web remove dsh-agent-identity
dsh plugin --profile web add dsh-agent-factory@0.0.9
# 或在本地源码 checkout 重跑：
bash scripts/install.sh --dry-run
bash scripts/install.sh --allow-real-profile --install-plugin
```

  重启/重载 `dsh web` 后确认插件列表出现 `dsh-agent-factory`（新 entry 为 `include:agent-factory`）；旧 entry `include:agent-identity` 不应同时存在。
- **保持兼容（不改）**：数据目录 `$DSH_HOME/agent-identity/`（policy、registry、links、prompts、skills 记录、logs、backup）与 `$DSH_HOME/cost-gate/`、`$DSH_HOME/skills/cost-gate/`；`DSH_AGENT_*`/`DSH_AGENT_IDENTITY_*` 环境变量；`/agent-identity/*` HTTP 路由与 `x-dsh-agent-identity` 头；`agent-identity:*` prompt section id；`agent_identity_*`/`dsh_bridge` 工具名；`agent-identity`/`dsh-bridge`/`dsh-brief` CLI 名；`AGENTS.md` 托管块标记 `<!-- dsh-agent-identity:... -->` 与 legacy disable 块；client 设置 section id 与 `locale` namespace `agent-identity`。卸载脚本已改为移除新包名 `dsh-agent-factory`；对旧 profile 请先完成上述迁移（或使用 0.0.6 卸载）。
- **历史版本**：旧 tags/Release 资产与 npm 旧包保留历史名称；`docs/releases/v0.0.{1,2,4,5,6,7}.md` 归档保留当时的包名/命令（仅仓库链接指向新仓库）。

### 9. v0.0.8 DSH 0.3.0-rc.5 客户端模块注册兼容与 PTC 结束前检查修复

v0.0.8 包含两项修复。其一为 DSH 0.3.0-rc.5 客户端模块注册兼容：`lib/client.js` 经 `window.__ModuleLoader__.load` 注册的模块 `id` 与 `PLUGIN_ID` 由旧 `dsh-agent-identity` 改为包名 `dsh-agent-factory`，修复 DSH 0.3.0-rc.5 报 `client-modules: could not load "dsh-agent-factory" ... loaded without registering "dsh-agent-factory"`、客户端插件未激活的问题。其二为 PTC（`run_code`）内结束前检查循环（t63）：外层 `run_code`/`cua_run_code`（含 `mcp__*__cua_run_code` 等 MCP 别名）不再 markProgress（内层工具调用仍逐次计数），因此 `turn_resident_finish` 在 PTC 中返回 Review Packet 后不会被外层 `run_code` 重置为无限循环；若 Host（`dsh-longer-turn` v0.1.3+）提供 `turnResident.registerFinishGuard(id, fn)`，插件优先注册 guard，finish 以**普通工具结果** `{accepted:false, code, message, retryAfterMs?}` 返回 Review Packet / 收口通知 / 宽限等待（不再抛 `ToolCallError`；`retryAfterMs`：Review=0，NOTIFIED/PENDING=剩余宽限毫秒，宽限耗尽后强制收口并放行），旧版 Host（如 0.1.1）保留 pre-execute 兜底；仅 Main 的 resident 长轮次生效，Sub 不触发，guard 异常 fail-open。HTTP 路由 `/agent-identity/*`、`x-dsh-agent-identity` 头、`AGENTS.md` 托管块标记、设置页 section id、DOM 事件/data 属性、locale namespace 与工具/CLI 名保持兼容不变；数据、policy 与提示词无需迁移。

```bash
# 升级（备份 profile 后；本地源码 checkout 也可重跑 install.sh）
dsh plugin --profile web add dsh-agent-factory@0.0.8
# 然后重启 dsh web（加载新版 host 插件代码并注册 finish guard；客户端修复刷新页面即可）并刷新浏览器；确认插件列表为 dsh-agent-factory 且 fiberPhase=active
```

离线验证：全包测试 **249/249 PASS**（v0.0.7 基线 244 + t63 新增 5 项），`self_test.sh` **149/149**。live 升级后需重启 `dsh web` 才会加载新版 host 插件代码并注册 `registerFinishGuard`；仅刷新页面只对新客户端模块生效。

完整说明与验证记录见 [docs/releases/v0.0.8.md](docs/releases/v0.0.8.md)。

### 10. v0.0.9 历史旧会话身份徽标 404 修复

打开历史旧会话时会话头身份徽标显示「身份不可用 / Identity unavailable」，控制台 `GET /agent-identity/session?sessionId=<old>` 返回 404：旧会话不在 live sessions/agents 列表，`ensureObserved` 仅查 live 会话/注册表而返回 null。v0.0.9 将 `ensureObserved` 改为 async，保留原 live 快路径（`sessions.get` / `agents.get` / `service.status`）；未命中时经 `ctx.sessionQuery.listSessions()` 读取持久化会话记录，按 `record.header.id` 匹配后 `service.observe({ sessionId, header, cwd })`（保留 origin/delegationDepth/parentSession/title，旧会话的 subagent/child origin 不会被误判为 Main）；若 `sessionQuery` 不可用或仍找不到，则合成最小 header `observe({ sessionId, header: { id }, cwd: '' })` 返回 auto Main（首次仅 `logWarn` 一次）；只有 `sessionId` 为空等才失败。`agent_identity_status`/`agent_identity_override`、`GET /agent-identity/session`、`POST /agent-identity/session/override` 与 `dsh_bridge` send 的发送者解析均已补 `await`。HTTP 路由 `/agent-identity/*`、`x-dsh-agent-identity` 头、`AGENTS.md` 托管块标记、设置页 section id、DOM 属性、locale namespace 与工具/CLI 名保持兼容不变；数据、policy、配置与提示词无需迁移；客户端无改动。

```bash
# 升级（备份 profile 后；本地源码 checkout 也可重跑 install.sh）
dsh plugin --profile web add dsh-agent-factory@0.0.9
# 然后重启 dsh web 加载新版 Host 代码（客户端无改动，无需重建/额外刷新）；确认插件列表为 dsh-agent-factory 且 fiberPhase=active
```

离线验证：全包测试 **254/254 PASS**（v0.0.8 基线 249 + t65 新增 5 项），`self_test.sh` **149/149**。live 升级后必须重启 `dsh web` 才会加载新版 Host 代码。

完整说明与验证记录见 [docs/releases/v0.0.9.md](docs/releases/v0.0.9.md)。

## 回滚 / 卸载

> [!WARNING]
> 回滚/卸载前先停止活跃长任务与会话；不要只用 Plugins 页面卸载按钮替代 `scripts/uninstall.sh`（不会移除安装器写入的 `AGENTS.md` 块、wrappers、软链与随包 skill）。只覆盖本插件写入内容；**默认保留 `$DSH_HOME/agent-identity/` 数据**（policy、registry、links、logs、backups、自定义 `prompts/`），仅 `--purge` 才删；需重启/刷新浏览器。卸载会移除 `dsh-bridge` 工具/CLI 与身份 UI、两个提示词块、未编辑的 `cost-gate` skill（用户编辑过的 skill 保留并告警）；外部 harness 卸载后须停用 `dsh-bridge`（重装可恢复）。旧 `dsh:metered-only` 块不归本插件 uninstall 管理。

```bash
# 完整卸载（提示词块、wrappers、软链、插件包/身份 UI 与 dsh-bridge 工具；保留数据）
bash scripts/uninstall.sh --allow-real-profile --remove-plugin
# 仅移除 sidecar（提示词块、wrappers、软链），保留插件包：
bash scripts/uninstall.sh --allow-real-profile
# 连同数据目录删除（默认保留 prompts/；--purge 需输入 PURGE 二次确认并先快照）：
bash scripts/uninstall.sh --allow-real-profile --remove-plugin --purge
# 先列出备份目录（实际目录名以 --list 为准，可为 install-* / uninstall-* 等）：
bash scripts/rollback.sh --list --dsh-home "$HOME/.dsh"
# 指定备份目录回滚安装器写入（不卸载插件包；示例为 install-<stamp>）：
bash scripts/rollback.sh --backup "$HOME/.dsh/agent-identity/backup/install-<stamp>" --dsh-home "$HOME/.dsh" --allow-real-profile
```

验证：卸载后 `$DSH_HOME/AGENTS.md` 的 `dsh-agent-identity:cost-gate` 与 `dsh-agent-identity:rules` 块消失且其余内容（含旧 `dsh:metered-only` 块）保留；未编辑的 `$DSH_HOME/skills/cost-gate/SKILL.md` 移除；`$DSH_HOME/agent-identity/bin/` wrappers 移除（`--purge` 时数据目录删除）；`--remove-plugin` 后插件列表、头部/设置页 UI 与 `dsh_bridge` 工具消失；重启 `dsh web` 生效。

## <details><summary>工作原理与兼容矩阵</summary>

### 架构

- **Host 插件（`lib/index.js`）**：身份/桥接/策略工具与路由 `/agent-identity/{session,policy,settings,workspaces,bridge/create,bridge/send,bridge/pending,bridge/pending/clear}`（仅本机 Host）；动态 `systemPrompt.section`（身份/角色/Lead 章程/协作规则，不写历史）；注入 `[cost-gate]` 行（order 4711）；注册 shellEnv、`agent/pre-step`/`agent/request` 剥离、原生投递（`lib/delivery.js`）、pending hold probe（`lib/pending-bridge.js`）、`dsh-longer-turn` 协作与可选 watchers 低价唤醒（`lib/gate-wake.js`，fire-and-forget/fail-soft）。
- **客户端 UI（`lib/client.js`）**：头部开关挂 `conversation.session.header.actions`（order -11，紧邻 preset 标签左侧、标题右侧），设置页挂 `settings.section`；外观与 preset 标签对齐（12px / 22px / tertiary 灰），当前选中项为 primary 色/不透明/500 字重，未选中项 0.72 透明度，手动/全局徽标用 secondary 色；同源 HTTP + 轮询；中英 i18n 与 `--dsw-*` token。
- **安装/卸载/回滚**：`install.sh` 默认 dry-run（`--allow-real-profile` 才写 managed block/policy/prompts/脚本/wrappers，可选 `--disable-legacy`/`--install-plugin`，不重启；`AGENTS.md` 原件也备份进同一个 `install-<stamp>/`，由 `install-prompt --backup-dir DIR` 传入 `$BACKUP`）；`uninstall.sh` 默认保留数据、`--purge` 先快照再删；`rollback.sh --list` 列出备份、`--backup <dir>` 从指定目录恢复。
- **状态**：`$DSH_HOME/agent-identity/{policy.json,registry.json,links.json,skills.installed.json,pending-creates.json,pending-bridge.json,delivery-dedup.json,prompts/,logs/,backup/}`；随包 skill 安装到 `$DSH_HOME/skills/cost-gate/SKILL.md`；脚本与软链在 `$DSH_HOME/cost-gate/`；提示词块（cost-gate + rules）在 `$DSH_HOME/AGENTS.md`。

### 兼容矩阵

| 项目 | 支持 / 验证状态 |
| --- | --- |
| DSH | **0.3.0-rc.4 / 0.3.0-rc.5 / 0.4.0-rc.1**（Node.js ≥ 22，`engines.dsh >=0.3.0-rc.4 <0.5.0`）；其他版本未验证 |
| 官方包 | 无替换/补丁（纯 bundle + 客户端 UI；inject `dsh-client-locale`、`dsh-client-ui-settings`、`dsh-client-ui-conversation`） |
| 主题 / 集成 | 无强制主题（`--dsw-*` token + fallback）；可选 `dsh-longer-turn` 0.1.1（`dsh-bridge` source 白名单、`probe:dsh-bridge`、`notifyHoldChanged`；0.1.0/0.0.9 自动降级，notify 缺失时 30s recheck）、可选 Host `watchers`（turn-watcher 服务，缺失时自动低价唤醒 fail-soft）、`dsh-cost-meter`、旧 `metered-strip-local`（兼容幂等） |
| 运行时 / 安装 | Node.js ≥ 22；bash；默认 dry-run；`--dsh-home DIR --allow-real-profile` 隔离试用 |
| 不支持 / 未验证 | 其他 DSH 大版本；非 GitHub Actions 的 npm 自动发布；修复后的完整冷启动重启复验；真机 ≤3 新会话复用；自动低价唤醒的真实 Host watcher 点火与矩阵/规则控件真机点击 |

</details>

## 已知限制与未真机项

### 已知限制

- **strict 下 Main 不能用 bash**：无法静态判定只读命令；需要时关闭 strict 或交给子代理/外部。
- **自动 pause 停用**：`gate.autoPause.enabled=false`；会话级暂停留待后续；手动 `dsh-pause-resume` 不受影响。
- **旧 `dsh:metered-only` 块**：不归本插件 uninstall 管理（后续单独清理）。
- **旧 cost-gate 清理**：旧分散环境用 `--disable-legacy`；旧目录（`~/.dsh/cost-gate/plugin/`、`~/.dsh/gate-clock/` 等）需单独清理。
- **数据保留**：默认卸载保留 `$DSH_HOME/agent-identity/`（policy/registry/logs/backups/自定义 prompts）；仅 `--purge` 删除。
- **v0.0.4/v0.0.5 实验性投递**：Host 原生投递依赖 `agents.get`/`sessionController.resolveAgent`，服务不可用时自动回落 RPC（Host 可用但投递失败则不重复回退）；pending 启动 prune 仅把进程内 `agents.get`/`sessions.get` 视为存活，热重载时冷但未废弃会话的 pending 记录会被清掉（仅影响该会话 resume 前的 hold 标记）；去重仅覆盖 `reply`/`escalate`（60s，`send` 不去重），重复被跳过时返回 `duplicate:true, skipped:true`；`dsh-longer-turn` 0.1.0 缺少 `notifyHoldChanged` 与 source 白名单，清空 pending 后最多等待 30 秒 recheck 或下一次投递解除保持。
- **v0.0.5 bubble 呈现边界**：`subFeedbackStyle="bubble"` 使 Sub→Main 的 `source.kind` 为 `user`，与真人输入不可区分——整句结束短语可能触发 natural-end，`/long-turn` 无文本 arm 可能被消费；默认 `request` 安全，重要场景不建议 bubble（详见 v0.0.5 发布说明）。
- **v0.0.5 交互模式与自主测试**：`interactionMode` 只影响注入的协作规则（两种模式优先级平等）；子代理自主测试需目标环境支持 agent-teams/subagent 工具，派子团队会真实消耗额度，按任务需要与成本闸门决定。
- **v0.0.6 矩阵/规则/路由**：旧 policy 缺 `identityMatrix`/`modelGateRules` 时归一化默认（`*.scheduled=true`、`*.unscheduled=false`、规则空）；旧 `gate.bypass` 仍可写但不影响过闸；`modelGateRules` 匹配为 trim 后精确/通配、区分大小写，无 schedule 但被规则/矩阵判为过闸的路由按 `default` schedule 计价；未知角色/层级、`local-*`、`gate.enabled=false` 仍 fail-open；模型路由优先取显式 `modelSelection` 与 `agent.model.current()`，缺实时接口时回退 requestHeader/options。
- **v0.0.6 自动低价唤醒**：依赖宿主可选 watchers 服务；离线/stub 已验注册契约、复用/清理与 fail-soft，真实 Host watcher 在下一低价边界的点火尚未在真实宿主观察（本版发布任务不重启/不安装 live）；watch target 含当前秒/毫秒，重新组装可能先 cancel 再 register，但同一会话 active auto watch 恒 ≤1；不依赖 `dsh-longer-turn`/`dsh-pause-resume`。
- **v0.0.6 设置页旧 API 兼容**：响应缺 `identityMatrix`/`modelGateRules` 时客户端回默认；`GET /agent-identity/settings` 的 `effective` 不一定含这两项（客户端从 policy 读取；`effective` 有部分键时覆盖，其余回退 policy/默认）。
- **v0.0.7 收口/设置页边界**：Review Packet 与 wrap-up 仅对 Main 的 resident 长轮次生效，Sub/standby/非 resident 不拦截；缺失 `turnResident`/`timeline`/`subagents` 服务时 fail-open（Packet 标注 unavailable）；bridge 独立 Sub 需经 `links.json`（`lead`/`lastInbound`）关联且 role=sub，仅 registry `createdBy=dsh-bridge` 但无 links 关联不纳入（防跨任务误停）；宽限 60 秒，interrupt/force 失败仅告警并放行；`wait_agent` 通过 agent-scoped `tools.restrict` + pre-execute/guard 双保险，热切换对已运行 agent 尽力而为；5 页设置拆分后旧缓存客户端仍按旧页渲染（后端 API 兼容），升级后刷新浏览器；旧包 deprecation 需 npm 包维护者执行。
- **v0.1.1 DSH 0.4 适配边界**：0.4.0-rc.1 的 `dsh web` 不写 `$DSH_HOME/run/dsh-web.url`；现在支持 `DSH_WEB_URL`（含 token 的完整 launch URL，优先）、`DSH_WEB_URL_FILE`（自定义 URL 文件路径）与 `dsh-bridge set-url`（写入 `$DSH_HOME/run/dsh-web.url`，0600），不再只能靠外部启动器写文件；三者都未提供且无 URL 文件时 `dsh-bridge create` 报 `dsh-web.url not found`；0.4 路由默认需要 launch-token cookie（浏览器同源正常，无 cookie 的 CLI 请求 401）；插件 `readGuard` 仍仅放行 loopback（非 loopback 主机 403）；缺少 `dsh-longer-turn`/`turnResident.registerFinishGuard` 时告警一次并保留 pre-execute finish 兜底。

### 未真机项（仅离线 / shadow / core 覆盖，不是产品失败）

- **修复后的完整冷启动复验**：2026-12-22 真机安装、插件热重载、真实 Chromium 头部 Main|Sub 开关与设置页「Agent identity」已验收；补 `peerDependencies` 后的完整 `dsh web` 冷启动复验尚未进行（该修复已通过热重载生效）。
- **真机 ≤3 新会话复用**：隔离端到端/DOM/Chromium harness 已覆盖；真机未做。
- **npm registry 安装验证**：发布前用 `npm pack` 清单/解包验证；registry 端到端在 npm 发布后补验。
- **strict / 设置页真机交互**：设置页已真实渲染；strict 工作区树勾选与保存的真机点击尚未做（DOM/组件与 harness 截图覆盖）。
- **v0.0.6 自动低价唤醒 / 新设置控件真机**：16 矩阵与规则列表控件、自动唤醒的真实 Host watcher 点火仅在隔离/无头探针验证；真机点击保存与 watcher 唤醒留待后续安装/重启复验。
- **v0.0.7 5 页设置与收口真机**：5 页切换、冻结联动点击、Review Packet/wrap-up 与 wait_agent 真机流程仅由组件/无头测试覆盖；真实 Chromium 与实机收口留待后续安装/重启复验。
- **v0.1.1 与 dsh-longer-turn 的 0.4 真机联动**：在隔离 0.4.0-rc.1 shadow 基线完成跨插件契约验证（cost-gate park → holds-gone 唤醒 → finish guard 两次提交）；dsh-longer-turn 0.4 真机安装/重启尚未授权执行，待补真机冒烟。

### 权限与安全边界

- 真实 profile 写入与 `dsh web` 重启需用户显式批准；安装器默认 dry-run，隔离试用写独立 `DSH_HOME`。
- 公共树不含本机路径、用户名/组名、主机名、session UUID 或凭据；发布前扫描当前树与 tarball；旧历史不改写。
- 提示词块（规则块 + 成本闸门块）与随包 `cost-gate` skill 仅含通用规则（`$DSH_HOME` 占位），不写死时间窗/本机路径/本地模型/暂停细节；不复制用户 `AGENTS.md` 其他内容或本机隐私。

## 许可证与致谢

MIT License，见 [LICENSE](LICENSE)（Copyright (c) 2026 Turroise）。参考/互操作项目：`dsh-longer-turn`（长轮次协作契约，MIT）、`dsh-pause-resume`/`dsh-later`/`dshmarket`（插件包与客户端 UI 惯例参考，各自许可）；本插件为独立实现，不拷贝/不再分发上述项目代码。DeepSeek Harness 为上游运行环境，本插件不修改其全局安装。
