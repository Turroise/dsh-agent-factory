# dsh-agent-factory 工具指南

> 适用版本：**v0.2.0** · 兼容 **DSH >=0.3.0-rc.4 <0.5.0**
> 一句话说明：帮助你快速看懂 `dsh-agent-factory` 提供的 4 个工具、3 个命令行入口、常用配合工具与自动行为。

## 工具总表

| 中文名 | 调用名 | 使用者 | 一句话作用 | 来源 |
| --- | --- | --- | --- | --- |
| 跨会话桥接 | `dsh_bridge` | 主代理 / 子代理 | 列会话、读写消息、创建子会话、切换模型、等待与生成简报 | 本插件 |
| 查看身份 | `agent_identity_status` | 主代理 / 子代理 | 查看当前或指定会话的有效身份、层级、覆盖来源与严格委派状态 | 本插件 |
| 设置身份覆盖 | `agent_identity_override` | 主代理 / 人工 | 手动覆盖会话的角色、层级、显示名或恢复自动判定 | 本插件 |
| 读写策略 | `agent_identity_policy` | 主代理 / 人工 | 读取或按白名单热更新 `policy.json` | 本插件 |
| 桥接命令行 | `dsh-bridge` | 人工 / 外部 harness | 终端/外部流程调用跨会话桥接与 `set-url` | 本插件 |
| 会话简报命令行 | `dsh-brief` | 人工 / 外部 harness | 把会话记录压缩为交接简报 | 本插件 |
| 身份与闸门命令行 | `agent-identity` | 人工 / 脚本 | 解释成本闸门判定、管理 `policy.json`、安装/检查受管块与技能 | 本插件 |

## 本插件提供的工具

### 1. 跨会话桥接（`dsh_bridge`）

- **用途与使用者**：主代理派工、子代理回报/升级，或读写其他会话状态。不适用于需要完全独立于 DSH 运行的外部任务。
- **常用参数与默认**：
  - `action`（必填）：`list` | `read` | `send` | `reply` | `escalate` | `create` | `model` | `status` | `wait` | `raw` | `brief`。
  - `send` / `reply` / `escalate`：一律采用 `steer` 插话投递（兼容参数 `steer` 已忽略）；`send` 默认受派工成本闸门检查，传 `force: true` 可显式跳过；`reply` 与 `escalate` 自动寻找 Lead/最近联系人并跳过成本闸门，`escalate` 自动在正文前加 `[NEED_LEAD_DECISION]`。
  - `create`：默认登记为 `sub`（显式传 `role: "main"` 为例外）；推荐在 DSH 0.4 传 `workspaceId`（优先于 `cwd`，让会话正确挂载到侧栏工作区）。
  - `wait`：必须传正数 `timeoutSec`（无静默默认值），可配合 `pollSec` 与 `untilFile`。
- **效果与返回**：返回可无损序列化的 JSON 对象（含 `ok`、`delivery`、`mode` 等字段）。`reply`/`escalate` 60 秒内相同内容自动幂等去重。
- **示例**：
  ```text
  action: "create", workspaceId: "<ws-id>", role: "sub"
  action: "send", sessionId: "<sid>", text: "请检查变更并汇报"
  action: "reply", text: "已完成，结果见交接文件。"
  action: "escalate", text: "需要确认破坏性变更方案"
  ```
- **边界与注意**：`send` 在目标会话处于过闸高价窗时会被拒绝（返回 `gated: true`）；目标模型路由无法解析时放行（fail-open）。

### 2. 查看身份（`agent_identity_status`）

- **用途与使用者**：任何会话排查自己或指定会话的判定结果、严格委派/仅作顾问状态。
- **常用参数与默认**：`sessionId`（省略时查询调用会话本身）。
- **效果与返回**：返回有效身份（`role`、`level`、`identity`、`name`、`source`、`createdBy`）、运行期 `origin`/`delegationDepth`、覆盖状态与当前 `delegation` 摘要。
- **边界与注意**：对于冷历史会话会尝试通过 `sessionQuery.listSessions()` 补充观测，避免误报 404。

### 3. 设置身份覆盖（`agent_identity_override`）

- **用途与使用者**：主代理或用户在自动判定不符合预期时临时修正某个会话。
- **常用参数与默认**：`sessionId`（可选）、`role`（`main`/`sub`）、`level`（`project`/`task`）、`name`、`identity`（`Lead`/`Member`），或 `clear: true` 恢复自动。
- **效果与返回**：写入 `$DSH_HOME/agent-identity/registry.json` 并立即触发动态系统提示词更新。
- **边界与注意**：若设置了全局覆盖 `identity.globalOverride`，全局覆盖优先级高于单会话手动覆盖。

### 4. 读写策略（`agent_identity_policy`）

- **用途与使用者**：查询或按白名单更新 `policy.json`。
- **常用参数与默认**：`action: "get"` 或 `action: "set"` + `patch` 对象。
- **效果与返回**：校验通过后原子写入并触发热重载。
- **边界与注意**：`gate.bypass` 已在 v0.2.0 移除，传入会被拒绝；请使用 `gate.identityMatrix` 或 `gate.modelGateRules`。

## 外部命令行入口

安装器在 `$DSH_HOME/agent-identity/bin/` 生成以下稳定入口：

### `dsh-bridge` — 桥接命令行

- **用途**：外部 harness 或终端调用 `list`、`read`、`send`、`reply`、`escalate`、`create`、`model`、`status`、`wait`、`raw`、`brief`、`set-url`。
- **关键选项**：
  - `set-url [url] [--file PATH]`：校验 http(s) 且含 token 后原子写入 `$DSH_HOME/run/dsh-web.url`（权限 0600，输出打码）。
  - `create (--cwd <dir> | --workspace-id <id>) [--preset <id>] [--role main|sub]`。
  - `send <sessionId> "<text>" [--force]`。
  - `raw <method> '<json>'`：默认输出完整 JSON（可设 `DSH_RAW_MAX_CHARS` 截断）；`session/list` 默认 120 秒超时。
  - `wait <sessionId> --timeout <sec> [--poll <sec>] [--until-file <path>]`。
- **认证与自动恢复**：优先读取含 token 的 `DSH_WEB_URL`，否则读取 `DSH_WEB_URL_FILE` 或 `$DSH_HOME/run/dsh-web.url`。遇到 HTTP 401 时会自动重读 URL 文件并重新交换 cookie 重试一次。

### `dsh-brief` — 简报命令行

- **用途**：将较长会话压缩为交接简报，支持 `--out FILE`、`--events N`、`--max-chars M`、`--with-errors`、`--keep-user N`、`--keep-assist N`。

### `agent-identity` — 身份与闸门命令行

- **用途**：
  - `eval --explain`：解释当前身份/模型/时间窗的成本闸门判定。
  - `status`、`policy [get|init|validate|set]`、`windows`、`clock --check`。
  - `install-prompt` / `uninstall-prompt` / `prompt-status`、`install-prompts` / `prompts-status`、`install-skill` / `uninstall-skill` / `skill-status`。

## 自动发生的行为（无需调用）

1. **身份与嵌套 `.git` 层级判定**：普通会话默认 `main`，bridge 创建默认 `sub`；`<project>/tasks/<task>/` 即使自带独立 `.git`，只要上层 `<project>` 含 `AGENTS.md` 或 `.git`，都会识别为 `task` 级（缓存默认 30 秒自动刷新）。
2. **动态章程与协作规则注入**：每轮按有效身份注入 Lead/Sub 章程与当前交互模式、自主测试、收尾开关规则（无需额外模型调用）。
3. **按角色与层级裁剪 `AGENTS.md`**：自动在 `agent/request` 与 `agent/pre-step` 中剔除不匹配的 `<!-- dsh:lead-only:begin/end -->`、`<!-- dsh:sub-only:begin/end -->`、`<!-- dsh:project-only:begin/end -->`、`<!-- dsh:task-only:begin/end -->` 区块。该裁剪独立于成本闸门和模型路由；未知角色/层级、未配对标记与代码块/行内反引号内示例均保持原样不截断。
4. **成本闸门上下文注入与豁免裁剪**：仅对过闸会话注入 `[cost-gate]` 行；本地模型或不过闸会话自动裁剪成本闸门托管块与提示行；高价窗过闸会话可注册 `cost-gate-low-price` 唤醒。
5. **桥接消息自动标题净化**：当桥接消息带 `> 来自 **...**（...）` 或旧 XML 信封时，自动重写被污染的 `fallback` / `provider` 会话标题（保留原 `source` 类型，绝不将标题锁定为 `user`），并在可访问时清洗标题 provider 输入的消息文本。
6. **严格委派与长轮次收尾保护**：开启严格委派时拦截主代理执行重活工具；开启 `advisorOnly` 时额外拦截 `read`/`grep`/`glob`。主代理 `wait_agent` 默认隐藏并拦截；长轮次结束前触发 Review Packet 检查并在放行前收口活跃子代理。
7. **长轮次联动（`dsh-longer-turn` v0.2.0+）**：自动注册 `dsh-bridge`（`alwaysOwned: true`）与 `cost-gate`（`autoParkOnly: true`）两个 hold probe，以及 `dsh-bridge` wake source；卸载时全部释放。

## 常用配合工具

| 工具 / 来源 | 调用名 | 与本插件的联动关系 |
| --- | --- | --- |
| DSH 自带 | `subagent` / `subagent_fork` | 创建的原生子会话会被自动识别为 `sub` |
| DSH 自带 | `wait_agent` | 主代理默认被 `subagents.disableWaitAgent` 隐藏与拦截，子代理不受影响 |
| `dsh-longer-turn` | `turn_resident_finish` | 主代理长轮次结束时触发结束前检查（优先走 `registerFinishGuard`）与活跃子代理收口 |
| AgentTeams | 团队汇报工具 | 建议团队成员只走一条最终汇报路径，避免与 `dsh_bridge reply` 重复发送 |

## 相关设置与开关

| 设置项 | 默认值 | 作用域 | 开启 / 关闭效果 |
| --- | --- | --- | --- |
| 严格委派（`delegation.strict`） | 关 | 选中工作区的主代理 | 开：拦截 `write`/`edit`/`apply_patch`/`bash`/`run_code`；关：仅提示不拦截 |
| 仅作顾问（`delegation.advisorOnly`） | 关 | 选中工作区的主代理 | 开（需同时开严格委派）：额外拦截 `read`/`grep`/`glob` |
| 禁用自动查进度（`subagents.disableAutoProgressCheck`） | 开 | 主代理 | 开：在章程与协作规则中禁止自动轮询子代理进度 |
| 禁用 `wait_agent`（`subagents.disableWaitAgent`） | 开 | 主代理 | 开：隐藏并拦截 `wait_agent` |
| 结束前检查（`subagents.finishReview`） | 开 | 主代理长轮次 | 开：首次 `turn_resident_finish` 返回 Review Packet |
| 子代理收口（`subagents.wrapUpSubagents`） | 开 | 主代理长轮次 | 开：结束前通知活跃子代理收尾，宽限期后中断 |

> 修改位置：**设置 → 代理身份与成本闸门**（写入 `$DSH_HOME/agent-identity/policy.json`，热生效）。

## 常见问题

**问：为什么我的任务目录自带 `.git`，现在显示为 `task` 级而不是 `project` 级？**
答：v0.2.0 起，只要 `<project>/tasks/<task>/` 的上层 `<project>` 存在 `AGENTS.md` 或 `.git`，该目录就会识别为任务级。如需例外，可在会话头徽标手动覆盖层级。

**问：为什么 `AGENTS.md` 里忘记写 `end` 标记时后面的内容没有消失？**
答：v0.2.0 将未配对或顺序颠倒的标记改为 fail-safe：跳过裁剪、保留全文并记录一条告警，避免误删规则。

**问：为什么外部 CLI 提示 `dsh-web.url not found` 或 401？**
答：DSH 0.4 不再自动落盘 launch URL。运行 `dsh-bridge set-url '<启动输出里的完整 URL>'` 或设置 `DSH_WEB_URL` 即可；重启 `dsh web` 更新 URL 文件后，Host 插件遇到 401 会自动重新交换 cookie。

## 相关文档

- 插件首页：[README.md](../README.md) · [README.en.md](../README.en.md)
- 配置参考：[CONFIGURATION.zh.md](CONFIGURATION.zh.md) · [CONFIGURATION.md](CONFIGURATION.md)
- 发布说明：[GitHub Releases](https://github.com/Turroise/dsh-agent-factory/releases)
