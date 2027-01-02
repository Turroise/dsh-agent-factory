[简体中文](README.md) | [English](README.en.md)

# dsh-agent-factory（DSH 代理身份与成本闸门）

为 DeepSeek Harness（DSH >=0.3.0-rc.4 <0.5.0）提供会话身份判定（Main/Sub、Lead/Member）、Lead 身份与委派章程动态注入、跨会话消息信封与 `dsh_bridge` 工具/CLI、按角色/层级与成本策略裁剪系统提示词、桥接消息标题净化，以及由 `policy.json` 驱动的成本闸门。

> **最新版本：v0.2.0**（2027-01-02） · 兼容 **DSH >=0.3.0-rc.4 <0.5.0** · 完整版本历史见 [GitHub Releases](https://github.com/Turroise/dsh-agent-factory/releases)

## 缘起

开发这个插件，最初是因为把 agy（Antigravity）里的 Gemini 反代进 DSH 使用，结果约 5 小时后账号被封，只能回到原版 agy 里使用 Gemini。但完全用 Gemini 跑任务成本太高，于是想到让 Gemini 作为主代理，调用 DSH 中的 Flash 模型作为「子代理会话」，用「大模型 + 小模型」的组合降低费用。

同时，也很佩服各位 bot 插件开发者在工作流上的创新。不过个人的复杂工作流往往需要大量审阅和核对子代理的任务过程，我还是更习惯把一个会话直接当作主代理，再让这个主代理去调用一个团队的工作流。这个插件就是基于这些想法做出来的。

## 核心能力与对比

- **自动身份与两级工作区**：根据运行来源与 `.git` 层级判定 Main/Lead 与 Sub/Member；`<project>/tasks/<task>/` 即使自带独立 `.git` 也会识别为任务级（`task`），头部徽标支持一键覆盖或恢复自动。
- **动态章程与按角色/层级裁剪提示词**：每轮动态注入 Lead/Sub 章程与协作规则；支持 `dsh:lead-only`、`dsh:sub-only`、`dsh:project-only`、`dsh:task-only` 标记，按有效身份与层级裁剪 `AGENTS.md` 片段，未配对标记与代码块内示例保持原样不截断。
- **跨会话桥接与标题净化**：提供 `dsh_bridge` 工具与 `dsh-bridge` / `dsh-brief` CLI（支持 `workspaceId`、默认 `steer` 投递、可选 `send --force`、401 自动刷新 launch URL/cookie）；自动去除桥接消息前缀对会话标题（fallback 与 LLM provider）的污染，不锁定用户标题。
- **策略驱动成本闸门与严格委派**：以 `$DSH_HOME/agent-identity/policy.json` 为单一真源，基于 16 组合 `gate.identityMatrix` 与 `gate.modelGateRules` 判定过闸；支持工作区级严格委派与「仅作顾问」模式（拦截 `read`/`grep`/`glob`）。

| 维度 | 原生 DSH | 使用本插件后 |
| --- | --- | --- |
| 会话身份与分工 | 无主/子代理与项目/任务层级区分 | 自动判定 Main/Sub、project/task 并动态注入章程 |
| `AGENTS.md` 提示词作用域 | 所有会话读取同一份全文 | 支持按 `lead-only`/`sub-only`/`project-only`/`task-only` 裁剪 |
| 跨会话桥接与标题 | 无内置桥接；带前缀文本会污染自动标题 | 内置 `dsh_bridge` 工具/CLI，自动净化桥接标题前缀 |
| 成本与工具边界 | 无峰谷成本闸门与工具委派约束 | `policy.json` 矩阵驱动闸门，可选严格委派 / 仅作顾问 |
| 卸载与回滚 | 原生行为 | 配套脚本可回滚或完整卸载，不改全局 DSH 安装 |

## 快速开始

**环境要求**：DSH **>=0.3.0-rc.4 <0.5.0**、Node.js ≥ 22。如需长轮次联动，搭配 `dsh-longer-turn` **v0.2.0+**（未安装时优雅降级）。

### 1. 隔离试用（可选，不影响现有配置）

```bash
git clone https://github.com/Turroise/dsh-agent-factory.git
cd dsh-agent-factory
bash scripts/install.sh --dry-run --dsh-home /tmp/dsh-try
```

### 2. 安装与启用

> [!IMPORTANT]
> 安装会修改你的 DSH profile、`$DSH_HOME/AGENTS.md` 受管块与侧车目录 `$DSH_HOME/agent-identity/`，并可能触发热重载。建议先备份配置并确认当前没有运行中的长任务，再使用 `--allow-real-profile` 确认写入。安装完成后重启 `dsh web` 并刷新浏览器生效。

```bash
# 从源码安装侧车脚本、受管提示词块与 CLI 包装器，并挂载插件
bash scripts/install.sh --allow-real-profile --install-plugin

# 或通过 npm / dsh 命令直接安装插件包
dsh plugin --profile web add dsh-agent-factory
```

安装完成后，在 DSH 插件列表应能看到 `dsh-agent-factory` 处于激活状态，会话头部显示 Main/Sub 身份徽标，设置页出现「代理身份与成本闸门」分区。

## 使用方法

### 1. 在 DSH 中日常使用

1. 直接在普通会话发送任务，插件默认将其识别为 **Main / Lead**，并按当前设置注入委派章程与协作规则。
2. 主代理将重活交给原生 `subagent` / `subagent_fork` 或 `dsh_bridge create` 创建的 **Sub / Member** 会话（推荐传入 `workspaceId` 以在 DSH 0.4 侧栏正常归属）。
3. 在 `<project>/AGENTS.md` 中可用 HTML 注释控制作用域（代码块与行内反引号内的示例不会被裁剪）：
   - `<!-- dsh:lead-only:begin --> ... <!-- dsh:lead-only:end -->`（仅 Main 可见）
   - `<!-- dsh:sub-only:begin --> ... <!-- dsh:sub-only:end -->`（仅 Sub 可见）
   - `<!-- dsh:project-only:begin --> ... <!-- dsh:project-only:end -->`（仅 project 级可见）
   - `<!-- dsh:task-only:begin --> ... <!-- dsh:task-only:end -->`（仅 task 级可见）
4. 点击会话头部徽标可手动覆盖该会话的身份、层级或名称，或随时恢复自动判定。

### 2. 与外部 Agent / Harness 配合

外部进程通过 `$DSH_HOME/agent-identity/bin/dsh-bridge`（或 `dsh-brief`、`agent-identity`）访问本机 DSH Web。DSH 0.4 默认不自动落盘 launch URL，首次使用前先配置一次：

```bash
# 方式一：写入 $DSH_HOME/run/dsh-web.url（权限 0600，自动打码输出）
$DSH_HOME/agent-identity/bin/dsh-bridge set-url 'http://127.0.0.1:3080/?token=...'

# 方式二：通过环境变量传入
export DSH_WEB_URL='http://127.0.0.1:3080/?token=...'

# 常用命令
$DSH_HOME/agent-identity/bin/dsh-bridge list --running
$DSH_HOME/agent-identity/bin/dsh-bridge create --workspace-id <ws-id> --role sub
$DSH_HOME/agent-identity/bin/dsh-bridge send <sessionId> "请检查并汇总结果"
$DSH_HOME/agent-identity/bin/dsh-bridge wait <sessionId> --timeout 1800 --poll 15
```

> 当外部客户端以 Main 身份通过 `dsh-bridge` 调用 DSH 子代理时，可在约定中明确保持单向调度（避免子会话反向递归调用外部 CLI）。

### 3. 常用设置与默认值

设置位于 **设置 → 代理身份与成本闸门**，保存后写入 `$DSH_HOME/agent-identity/policy.json` 并热生效。完整字段说明见 [docs/CONFIGURATION.zh.md](docs/CONFIGURATION.zh.md)，工具手册见 [docs/TOOLS.md](docs/TOOLS.md)。

| 设置项 / 入口 | 默认值 | 作用域 | 说明 |
| --- | --- | --- | --- |
| 严格委派（`delegation.strict`） | 关 | 选中工作区的主代理 | 拦截 `write`、`edit`、`apply_patch`、`bash`、`run_code` |
| 仅作顾问（`delegation.advisorOnly`） | 关 | 选中工作区的主代理 | 需先开严格委派；额外拦截 `read`、`grep`、`glob` |
| 交互模式（`identity.interactionMode`） | `monitoring` | 全局 | `monitoring`（落盘交接）或 `bidirectional`（直接消息） |
| 禁用 `wait_agent`（`subagents.disableWaitAgent`） | 开 | 主代理 | 隐藏并拦截 `wait_agent`，子代理不受影响 |
| 结束前检查（`subagents.finishReview`） | 开 | 主代理长轮次 | `turn_resident_finish` 前先返回 Review Packet |
| 子代理收口（`subagents.wrapUpSubagents`） | 开 | 主代理长轮次 | 结束前通知活跃子代理收尾并在宽限期后中断 |
| 成本闸门总开关（`gate.enabled`） | 开 | 全局 | 由 `identityMatrix`（16 组合）与 `modelGateRules` 判定 |

## 卸载与回滚

> [!WARNING]
> 卸载或回滚前请先停止活跃长任务。请通过下方脚本操作，避免直接点击 Plugins 页面卸载导致安装器写入的受管块、包装器或备份无法还原。

```bash
# 列出备份并回滚安装器改动
bash scripts/rollback.sh --list
bash scripts/rollback.sh --backup <backup-dir> --allow-real-profile

# 完整卸载（移除受管块、CLI 包装器、兼容软链与插件包；默认保留数据目录）
bash scripts/uninstall.sh --allow-real-profile --remove-plugin
```

如需同时删除 `$DSH_HOME/agent-identity/` 下的数据与配置，追加 `--purge`（需输入 `PURGE` 二次确认，并会先生成外部快照）。完成后重启 `dsh web` 并刷新浏览器即可恢复原生行为。

## 已知限制与兼容范围

| 项目 | 说明 |
| --- | --- |
| DSH 版本 | **>=0.3.0-rc.4 <0.5.0**（纯插件扩展，不修改官方内核包） |
| 兼容生态 | 建议搭配 `dsh-longer-turn` v0.2.0+（长轮次联动）与 AgentTeams；缺失时自动降级 |
| 范围说明 | 聚焦于身份管理、提示词作用域、桥接与成本策略；不保证未经实测的完成率或费用降幅 |

- **HTTP 路由仅限本机回环**：插件 `/agent-identity/*` 路由默认校验 loopback Host 与同源，非本机主机将返回 403；DSH 0.4 下无 cookie 的直接请求返回 401。
- **仅作顾问模式风险**：开启 `delegation.advisorOnly` 后主代理无法直接读取文件或搜索代码，只能依赖子代理汇报，请配合清晰的交接与验收要求使用。
- **`gate.bypass` 已在 v0.2.0 移除**：旧 `policy.json` 中残留的 `gate.bypass` 会在加载时自动剥离并记录告警，写入将被拒绝，请迁移到 `gate.identityMatrix` 或 `gate.modelGateRules`。
- 部分跨环境联动与 0.4 升级路径目前仅通过自动化测试覆盖，建议先在隔离环境试用后再应用到主力配置。

<details>
<summary>工作原理与目录结构</summary>

- **Host 插件**（`lib/index.js` 为入口，按职责拆分为 `sections.js`、`tools.js`、`routes.js`、`strip-regions.js`、`metered-strip.js`、`title-fix.js`、`fs-store.js`、`host-utils.js`、`bridge.js`、`rpc.js`、`identity.js`、`registry.js`、`policy.js`、`gate.js`、`delegation.js`、`finish-review.js`、`long-turn.js`、`pending-bridge.js`、`links.js`）。
- **浏览器 UI**（`lib/client.js` 单文件入口）：会话头身份徽标与设置页。
- **侧车数据目录**（`$DSH_HOME/agent-identity/`）：`policy.json`、`registry.json`、`links.json`、`pending-bridge.json`、`delivery-dedup.json`、`prompts/{lead.md,sub.md}`、`bin/{agent-identity,dsh-bridge,dsh-brief}`、`logs/`、`backup/`。
- **成本闸门脚本与技能**：`$DSH_HOME/cost-gate/{bin,lib}`、`$DSH_HOME/skills/cost-gate/SKILL.md`。

</details>

## 许可证与致谢

本项目采用 [MIT](LICENSE) 许可证。
