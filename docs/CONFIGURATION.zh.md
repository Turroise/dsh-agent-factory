# 配置与使用细节（中文）

> 适用版本：**v0.2.0** · 兼容 **DSH >=0.3.0-rc.4 <0.5.0**
> 策略文件默认位置：`$DSH_HOME/agent-identity/policy.json`（可通过 `DSH_AGENT_IDENTITY_POLICY` 覆盖）。

## 1. 身份判定与层级规则

判定优先级从高到低：

1. 全局覆盖 `identity.globalOverride`（`{ role, level, identity, name }`）
2. 单会话手动覆盖（`$DSH_HOME/agent-identity/registry.json` 中的 `manual`）
3. `dsh-bridge` 创建标记（默认 `role: "sub"`）
4. 运行时来源（`origin === 'subagent'` 或 `delegationDepth > 0` → `sub`；`side`/`rewind` 继承父会话）
5. 普通用户新建会话（默认 `main`）
6. 无法识别时标记为 `unknown`（fail-safe）

**工作区层级（`level`）判定**：

- 处于 `.git` 仓库内时：若最近的 `.git` 根位于 `<project>/tasks/<name>` 下，且 `<project>` 存在 `AGENTS.md` 或 `.git`，返回 `{ level: "task", projectRoot: "<project>" }`；否则根目录为 `project`，真子目录为 `task`。
- 不在 `.git` 仓库内时：同样查找上层 `<project>/tasks/<name>`（`<project>` 含 `AGENTS.md` 或 `.git`），命中返回 `task`，否则返回 `project`。
- 目录缓存默认 TTL 30 秒，策略重载时自动清空。

## 2. 角色提示词与 `AGENTS.md` 作用域标记

- **用户可编辑章程文件**：`$DSH_HOME/agent-identity/prompts/{lead.md,sub.md}`，安装器在 `prompts/.installed.json` 记录 sha256；用户编辑过的文件在升级时永不覆盖。也可通过 `policy.prompts.lead` / `policy.prompts.sub` 指定外部路径（安装/升级/卸载均不触碰）。
- **作用域裁剪标记**（在 `agent/request` 与 `agent/pre-step` 自动生效，独立于成本闸门与模型路由）：
  - `<!-- dsh:lead-only:begin -->` … `<!-- dsh:lead-only:end -->`：有效 `role === "sub"` 时裁剪。
  - `<!-- dsh:sub-only:begin -->` … `<!-- dsh:sub-only:end -->`：有效 `role === "main"` 时裁剪。
  - `<!-- dsh:project-only:begin -->` … `<!-- dsh:project-only:end -->`：有效 `level === "task"` 时裁剪。
  - `<!-- dsh:task-only:begin -->` … `<!-- dsh:task-only:end -->`：有效 `level === "project"` 时裁剪。
  - `<!-- dsh:metered-only:begin -->` … `<!-- dsh:metered-only:end -->`：仅当会话豁免成本闸门时裁剪。
- **安全边界**：未知 `role` 不裁角色块，未知 `level` 不裁层级块；未配对或顺序颠倒的标记保留全文并告警，绝不截断；围栏代码块（```` ``` ```` / `~~~`）与行内反引号内的示例不会被匹配。

## 3. 身份、交互与子代理策略字段

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `identity.lead.enabled` | `true` | 是否向 Main 注入 Lead 身份段 |
| `identity.lead.charterEnabled` | `true` | 是否向 Main 注入委派章程段 |
| `identity.lead.nameTemplate` | `"Lead"` | Main 默认显示名模板（支持 `{short}`） |
| `identity.subPrompt.enabled` | `true` | 是否向 Sub 注入 Member 身份段 |
| `identity.toastWarnings` | `true` | 身份切换时的提示条 |
| `identity.messageHeaders.main` / `.sub` | `true` / `true` | 跨会话消息是否保留可读发送者头 |
| `identity.subFeedbackStyle` | `"request"` | Sub → Main 呈现：`request` 或 `bubble` |
| `identity.interactionMode` | `"monitoring"` | `monitoring`（落盘交接）或 `bidirectional`（直接消息） |
| `identity.subagentAutonomousTesting` | `true` | Sub 是否允许自行拉起子团队做分支验证 |
| `identity.registryRetentionDays` | `30` | 自动清理非手动覆盖旧记录的天数 |
| `subagents.disableAutoProgressCheck` | `true` | 规则层禁止 Main 自动轮询子代理进度 |
| `subagents.disableWaitAgent` | `true` | 对 Main 隐藏并拦截 `wait_agent` |
| `subagents.finishReview` | `true` | Main 长轮次结束前返回 Review Packet |
| `subagents.wrapUpSubagents` | `true` | Main 长轮次结束前通知并收口活跃子代理 |

## 4. 严格委派（`delegation`）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `delegation.strict` | `false` | 开启后对选中工作区内的有效 Main 拦截重活工具 |
| `delegation.strictWorkspaces` | `[]` | 生效工作区绝对路径列表（空列表时不拦截） |
| `delegation.blockedTools` | `["write","edit","apply_patch","bash","run_code"]` | 只读默认拦截集（设置页展示，策略补丁不可修改） |
| `delegation.advisorOnly` | `false` | 需同时开启 `strict`；额外拦截 `read`、`grep`、`glob` |

拒绝事件写入 `$DSH_HOME/agent-identity/logs/delegation.log`（超过 5 MB 自动轮转为 `.1`）。

## 5. 成本闸门（`gate`）

- **`gate.enabled`**（默认 `true`）：总开关；关闭后所有会话不过闸。
- **`gate.identityMatrix`**：16 个布尔键 `<role>.<level>.<origin>.<scheduled|unscheduled>`（`role`: `main|sub`，`level`: `project|task`，`origin`: `user|bridge`）。默认所有 `*.scheduled` 为 `true`，所有 `*.unscheduled` 为 `false`。
- **`gate.modelGateRules`**：最多 100 条 `{ provider, model, gated }`（支持 `*` 通配），优先级高于 `identityMatrix`。
- **`gate.schedules` & `gate.providerModelOverrides`**：按 `provider/model` → `provider/*` → `*` 匹配时间表；`"schedule": "none"` 表示平价模型；本地 provider（`/^local(?:[-_]|$)/i`）永远豁免。
- **`gate.holidays`**：联合读取 `lowPriceWindowsFile`（`$DSH_HOME/cost-gate/low-price-windows.txt`）与 `costMeterLedger`（`$DSH_HOME/storages/cost-meter/ledger.json` 中的 `peakHolidays`）。
- **`gate.bypass` 已在 v0.2.0 移除**：旧文件中若存在该字段，加载时自动剥离并记录迁移告警；直接写入将被拒绝。

## 6. 外部桥接与标题净化

- **Launch URL 解析顺序**：含 token 的 `DSH_WEB_URL` → `DSH_WEB_URL_FILE` → `$DSH_HOME/run/dsh-web.url`；文件 URL 会进行校验，遇到 HTTP `401` 时自动重读并重新交换 cookie 重试一次。
- **创建会话**：`dsh-bridge create` 与 `dsh_bridge` 工具支持可选 `workspaceId`（优先于 `cwd`，适配 DSH 0.4 侧栏归属）。
- **并发安全**：`registry.json`、`links.json`、`pending-bridge.json`、`delivery-dedup.json` 统一经 `lib/fs-store.js` 执行加锁 + 原子写入，避免并发丢失更新。
- **标题净化**：监听 `session/event` 中被桥接信封污染的 `fallback` / `provider` 标题并去除前缀（绝不写成 `user` 源），同时在可访问时包装 `ctx.sessionTitle.register` 清洗传给标题模型的消息文本。

## 7. 长轮次跨插件契约（`dsh-longer-turn` v0.2.0+）

- 注册 hold probe `'dsh-bridge'`（`{ alwaysOwned: true }`）与 `'cost-gate'`（`{ autoParkOnly: true }`）。
- 通过可选调用 `turnResident.registerWakeSource?.('dsh-bridge')` 注册唤醒源。
- 卸载时自动释放所有 probe、wake source、listener、route 与动态 section。

## 8. 兼容标识与卸载边界

- 运行期路径与协议标识保持兼容：`$DSH_HOME/agent-identity/`、`$DSH_HOME/cost-gate/`、`DSH_AGENT_*` 环境变量、`/agent-identity/*` 路由、`x-dsh-agent-identity` 请求头、`agent-identity:*` 系统段、`AGENTS.md` 受管块标记。
- `scripts/uninstall.sh` 会移除两个 `AGENTS.md` 受管块、未编辑的 `cost-gate` skill、CLI 包装器、兼容软链与 legacy-disable 块；默认保留数据目录，传 `--purge`（需输入 `PURGE`）才会删除并在外部生成关键数据快照（含 `policy.json`、`registry.json`、`links.json`、`skills.installed.json`、`pending-bridge.json`、`AGENTS.md`、`prompts/`）。
