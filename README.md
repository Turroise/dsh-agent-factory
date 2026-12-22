[简体中文](README.md) | [English](README.en.md)

# dsh-agent-identity（DSH 代理身份与成本闸门）

为 DeepSeek Harness（DSH 0.3.0-rc.4）提供会话身份判定（Main/Sub、Lead/Member）、Lead 身份与委派章程动态授予、跨会话派工消息身份信封、`dsh_bridge` 工具/CLI，以及由 `policy.json` 单一真源驱动的成本闸门。

> **当前发布版本：v0.0.2**（2026-12-22）。各版本说明只在 [GitHub Releases](https://github.com/Turroise/dsh-agent-identity/releases) 维护；本仓库不嵌入 changelog（归档见 `docs/releases/`）。

## 速览

| 项目 | 值 |
| --- | --- |
| DSH 基线 | **0.3.0-rc.4**；不替换/不补丁任何官方包（纯 bundle：`dsh.bundle.patch` + `dsh.client` UI） |
| 侵入级别 | 写 `$DSH_HOME/AGENTS.md` 成本闸门块、`$DSH_HOME/agent-identity/`（policy/prompts/bin/logs/backup）与 `$DSH_HOME/cost-gate/{bin,lib,policy.json 软链}`；`--install-plugin` 加入 profile bundle；不改全局 DSH 安装；可逆 |
| 隔离试用 | `bash scripts/install.sh --dsh-home /tmp/agent-identity-trial --allow-real-profile`（独立 `DSH_HOME`，不碰真实 profile；默认仅 dry-run） |
| 可逆性 | 备份 `$DSH_HOME/agent-identity/backup/`；回滚 `bash scripts/rollback.sh --dsh-home "$HOME/.dsh" --allow-real-profile`；卸载 `bash scripts/uninstall.sh --allow-real-profile --remove-plugin`；重启 `dsh web` 由用户执行 |

## Before / After

| 维度 | Before（原生 DSH） | After（本插件） |
| --- | --- | --- |
| 身份判定 | 无 Main/Sub 概念 | 自动判定 Main/Sub 与 project/task（git 根=project、真子目录=task；runtime `origin=subagent`/`delegationDepth>0`→Sub；bridge 创建默认 Sub；用户新建默认 Main）；UI 手动切换 + 全局覆盖 |
| Lead 身份 | 所有会话同一提示词 | 仅有效 Main 动态获得 Lead 身份/名称/委派章程；不写历史/`AGENTS.md`/header；手动切换后静默更新 |
| 跨会话消息 | 纯文本 | `dsh_bridge send` 带 `<agent-identity sender name role level session/>` 信封 |
| 外部 harness | 独立 dsh-bridge CLI | DSH 工具 `dsh_bridge` + 稳定 CLI `$DSH_HOME/agent-identity/bin/dsh-bridge`（及 `dsh-brief`） |
| 成本闸门 | 分散脚本/旧 `cost-gate-now`、`gate-clock` | `policy.json` 单一真源：矩阵、软/硬窗、节假日；默认停用自动 pause；每轮注入 `[cost-gate]` 行 |
| 关闭 / 卸载后 | 原生行为 | 移除 `dsh-bridge` 工具/CLI、身份 UI、成本闸门提示词块；默认保留数据（`--purge` 才删）；回到原生行为 |

## 核心能力与边界

**能力**
- **身份与切换**：按 runtime 头、git 层级、bridge 标记、手动/全局覆盖判定；头部 UI 显示徽标，可手动切换/恢复自动。
- **动态 Lead 授予**：仅有效 Main 每次组装动态加入身份/名称段与 Lead 章程；不写静态上下文；可用 `prompts/lead.md` 自定义。
- **跨会话协作**：`dsh_bridge` 工具/CLI（list/read/send/create/model/status/wait/raw/brief）带发送者身份信封，派工按目标会话执行闸门检查。
- **成本闸门**：`policy.json` 唯一真源；安装器生成 `$DSH_HOME/cost-gate/{bin,lib}` 脚本并管理 `AGENTS.md` 成本闸门块。
- **严格委派（可选）**：默认关闭；开启后对指定工作区子树内有效 Main 拦截写入/执行工具；受保护工具永不拦截。

**边界与范围声明**
- 聚焦身份可见/可覆盖、Lead 委派纪律、跨会话消息身份与成本时段治理；**不声明**提升完成率、质量或省钱（无实测）。
- 仅按量计费且按矩阵过闸的会话执行成本闸门；本地 `local-*`、无 schedule 模型、Main 项目级不过闸；身份未知 fail-open。
- 不改变：原生会话日志/事件语义、其他插件或用户提示词内容（旧 `dsh:metered-only` 块不归本插件管理）、全局 DSH 安装；未真机项见下方，不把离线验证当真机验收。

## 快速开始

前置：DSH **0.3.0-rc.4**、Node.js ≥ 22、bash、`dsh` CLI；不替换官方包。

### 1. 先在隔离环境试用

```bash
git clone https://github.com/Turroise/dsh-agent-identity.git
cd dsh-agent-identity
bash scripts/install.sh --dry-run
bash scripts/install.sh --dsh-home /tmp/agent-identity-trial --allow-real-profile
```

预期：第一条只打印计划；第二条把所有文件写入 `/tmp/agent-identity-trial`（不碰真实 `~/.dsh`/profile，不装插件）。清理：`scripts/uninstall.sh --dsh-home /tmp/agent-identity-trial --allow-real-profile`。

### 2. 真实安装

> [!IMPORTANT]
> 安装会写入真实 profile、`$DSH_HOME` 与插件 bundle；先备份、确认没有活跃会话/长任务，并仅在明确批准后执行。`dsh web` 重启由用户/宿主执行，之后刷新浏览器。写入：`$DSH_HOME/AGENTS.md`（仅成本闸门块）、`$DSH_HOME/agent-identity/`（policy、prompts、bin wrappers、logs、backup）、`$DSH_HOME/cost-gate/{bin,lib,policy.json 软链}`，并加入 profile（`--install-plugin`）。

```bash
bash scripts/install.sh --dry-run        # 预检：打印将写入/备份的路径
bash scripts/install.sh --allow-real-profile --install-plugin
# 旧环境仍有 cost-gate-now / gate-clock insert 行时追加 --disable-legacy
# 然后在宿主终端重启 dsh web 并刷新浏览器
```

预期：插件列表出现 `dsh-agent-identity`（`fiberPhase=active`）；头部出现 Main|Sub 开关与 自动/手动/全局 徽标；设置页出现「代理身份」；`agent-identity status --json` 与 `GET /agent-identity/settings` 可用。npm 包名 `dsh-agent-identity`，也可从 npm 下载/解包后运行同一 `scripts/install.sh`。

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
| 严格委派 | 关 | 仅有效 Main + `strictWorkspaces` 子树 | 拦截 `blockedTools`（默认 `write`/`edit`/`apply_patch`/`bash`/`run_code`）；受保护工具永不拦；Sub 免疫；热生效 |
| 成本闸门 | 开 | 按矩阵过闸的会话 | policy 修改热生效；本地 `local-*`、无 schedule 模型、Main 项目级不过闸；`gate.autoPause.enabled=false` |
| 角色提示词文件 | 官方模板 | Main / Sub | 编辑 `$DSH_HOME/agent-identity/prompts/{lead,sub}.md`；每次组装热读，无需重启 |
| `dsh_bridge` 工具/CLI | 可用 | DSH 会话与外部 harness | 卸载/移除插件后移除工具与 wrapper；外部 harness 须停用 |

### 4. 身份、提示词、严格委派、成本闸门与外部 harness（要点）

完整说明见 **[docs/CONFIGURATION.zh.md](https://github.com/Turroise/dsh-agent-identity/blob/main/docs/CONFIGURATION.zh.md)**（English: [docs/CONFIGURATION.md](https://github.com/Turroise/dsh-agent-identity/blob/main/docs/CONFIGURATION.md)）。

- **身份**：优先级 `globalOverride > manual > bridge(Sub) > runtime(origin=subagent 或 delegationDepth>0→Sub) > side/rewind 继承 > 普通会话(Main) > unknown`；project/task 由最近 `.git` 根与真子目录判定；跨会话消息带身份信封。
- **角色提示词**：默认 `$DSH_HOME/agent-identity/prompts/{lead,sub}.md`（官方模板 `prompts/official/` 可下载）；优先级 `policy.prompts.*`（外部路径）> 受管文件 > 内置默认（Sub 空）；每次组装热读；编辑过的升级永不覆盖、未编辑的随官方同步、缺失补装；卸载默认保留，`--purge` 才删；不写入历史/`AGENTS.md`。
- **严格委派**：默认关；`policy.delegation={strict,strictWorkspaces,blockedTools}`，默认禁止 `write/edit/apply_patch/bash/run_code`；委派/通信/读取/身份/团队/看板/日程等受保护工具永不拦；仅有效 Main、Sub 免疫、realpath 子树匹配、热生效；**strict 下 Main 不能跑 bash**（无法静态判只读）。设置页字段：`identity.lead.charterEnabled`、`identity.toastWarnings`、`gate.enabled`、`delegation.strict`、`delegation.strictWorkspaces`；调研见 [STRICT_DELEGATION_RESEARCH](https://github.com/Turroise/dsh-agent-identity/blob/main/docs/STRICT_DELEGATION_RESEARCH.md)。
- **成本闸门**：唯一真源 `$DSH_HOME/agent-identity/policy.json`（兼容软链 `$DSH_HOME/cost-gate/policy.json`）；a/b/d/f/h 不过闸、c/e/g 过闸（Main/project 豁免，`local-*` 不过闸）；软窗 08:40–09:00/13:40–14:00，硬窗 09:00–12:00/14:00–18:00（周一至周五，北京时间），周末与公告/节假日（`low-price-windows.txt` + cost-meter）低价；每轮注入 `[cost-gate]` 行；`AGENTS.md` 仅写成本闸门块；默认 `gate.autoPause.enabled=false`；脚本在 `$DSH_HOME/cost-gate/bin/{enter_cheap.sh,cost_gate.sh,gated_run.sh,cost_gate_status.sh}`。
- **外部 harness 与工程建议**：`dsh_bridge` 工具在 DSH 会话可用；CLI 安装在 **`$DSH_HOME/agent-identity/bin/dsh-bridge`**（通常 `~/.dsh/agent-identity/bin/dsh-bridge`，同目录有 `dsh-brief`/`agent-identity`）；把该绝对路径告诉其他 harness 的模型即可（`list --json`、`send <sid> "…"`、`create --cwd <dir>` 默认 Sub、`wait`、`brief`）；卸载后须停用，重装恢复。建议用 `.git` 管理 project/task、工作区路径与实际目录一一对应。

## 回滚 / 卸载

> [!WARNING]
> 回滚/卸载前先停止活跃长任务与会话；不要只用 Plugins 页面卸载按钮替代 `scripts/uninstall.sh`（不会移除安装器写入的 `AGENTS.md` 块、wrappers 与软链）。只覆盖本插件写入内容；**默认保留 `$DSH_HOME/agent-identity/` 数据**（policy、registry、logs、backups、自定义 `prompts/`），仅 `--purge` 才删；需重启/刷新浏览器。卸载会移除 `dsh-bridge` 工具/CLI 与身份 UI、提示词块；外部 harness 卸载后须停用 `dsh-bridge`（重装可恢复）。旧 `dsh:metered-only` 块不归本插件 uninstall 管理。

```bash
# 完整卸载（提示词块、wrappers、软链、插件包/身份 UI 与 dsh-bridge 工具；保留数据）
bash scripts/uninstall.sh --allow-real-profile --remove-plugin
# 仅移除 sidecar（提示词块、wrappers、软链），保留插件包：
bash scripts/uninstall.sh --allow-real-profile
# 连同数据目录删除（默认保留 prompts/；--purge 需输入 PURGE 二次确认并先快照）：
bash scripts/uninstall.sh --allow-real-profile --remove-plugin --purge
# 从 install backup 回滚安装器写入（不卸载插件包）：
bash scripts/rollback.sh --dsh-home "$HOME/.dsh" --allow-real-profile
```

验证：卸载后 `$DSH_HOME/AGENTS.md` 的 `dsh-agent-identity:cost-gate` 块消失且其余内容（含旧 `dsh:metered-only` 块）保留；`$DSH_HOME/agent-identity/bin/` wrappers 移除（`--purge` 时数据目录删除）；`--remove-plugin` 后插件列表、头部/设置页 UI 与 `dsh_bridge` 工具消失；重启 `dsh web` 生效。

## <details><summary>工作原理与兼容矩阵</summary>

### 架构

- **Host 插件（`lib/index.js`）**：身份/桥接/策略工具与路由 `/agent-identity/{session,policy,settings,workspaces,bridge/create}`（仅本机 Host）；动态 `systemPrompt.section`（身份/角色/Lead 章程，不写历史）；注入 `[cost-gate]` 行（order 4711）；注册 shellEnv、`agent/pre-step`/`agent/request` 剥离与 `dsh-longer-turn` 协作。
- **客户端 UI（`lib/client.js`）**：挂 `conversation.session.header.utilities` 与 `settings.section`；同源 HTTP + 轮询；中英 i18n 与 `--dsw-*` token。
- **安装/卸载/回滚**：`install.sh` 默认 dry-run（`--allow-real-profile` 才写 managed block/policy/prompts/脚本/wrappers，可选 `--disable-legacy`/`--install-plugin`，不重启）；`uninstall.sh` 默认保留数据、`--purge` 先快照再删；`rollback.sh` 从备份恢复。
- **状态**：`$DSH_HOME/agent-identity/{policy.json,registry.json,pending-creates.json,prompts/,logs/,backup/}`；脚本与软链在 `$DSH_HOME/cost-gate/`；提示词块在 `$DSH_HOME/AGENTS.md`。

### 兼容矩阵

| 项目 | 支持 / 验证状态 |
| --- | --- |
| DSH | **0.3.0-rc.4**（Node.js ≥ 22，`engines.dsh >=0.3.0-rc.4 <0.4.0`）；其他版本未验证 |
| 官方包 | 无替换/补丁（纯 bundle + 客户端 UI；inject `dsh-client-locale`、`dsh-client-ui-settings`、`dsh-client-ui-conversation`） |
| 主题 / 集成 | 无强制主题（`--dsw-*` token + fallback）；可选 `dsh-longer-turn` 0.0.9（未装降级）、`dsh-cost-meter`、旧 `metered-strip-local`（兼容幂等） |
| 运行时 / 安装 | Node.js ≥ 22；bash；默认 dry-run；`--dsh-home DIR --allow-real-profile` 隔离试用 |
| 不支持 / 未验证 | 其他 DSH 大版本；非 GitHub Actions 的 npm 自动发布；修复后的完整冷启动重启复验；真机 ≤3 新会话复用 |

</details>

## 已知限制与未真机项

### 已知限制

- **strict 下 Main 不能用 bash**：无法静态判定只读命令；需要时关闭 strict 或交给子代理/外部。
- **自动 pause 停用**：`gate.autoPause.enabled=false`；会话级暂停留待后续；手动 `dsh-pause-resume` 不受影响。
- **旧 `dsh:metered-only` 块**：不归本插件 uninstall 管理（后续单独清理）。
- **旧 cost-gate 清理**：旧分散环境用 `--disable-legacy`；旧目录（`~/.dsh/cost-gate/plugin/`、`~/.dsh/gate-clock/` 等）需单独清理。
- **数据保留**：默认卸载保留 `$DSH_HOME/agent-identity/`（policy/registry/logs/backups/自定义 prompts）；仅 `--purge` 删除。

### 未真机项（仅离线 / shadow / core 覆盖，不是产品失败）

- **修复后的完整冷启动复验**：2026-12-22 真机安装、插件热重载、真实 Chromium 头部 Main|Sub 开关与设置页「Agent identity」已验收；补 `peerDependencies` 后的完整 `dsh web` 冷启动复验尚未进行（该修复已通过热重载生效）。
- **真机 ≤3 新会话复用**：隔离端到端/DOM/Chromium harness 已覆盖；真机未做。
- **npm registry 安装验证**：发布前用 `npm pack` 清单/解包验证；registry 端到端在 npm 发布后补验。
- **strict / 设置页真机交互**：设置页已真实渲染；strict 工作区树勾选与保存的真机点击尚未做（DOM/组件与 harness 截图覆盖）。

### 权限与安全边界

- 真实 profile 写入与 `dsh web` 重启需用户显式批准；安装器默认 dry-run，隔离试用写独立 `DSH_HOME`。
- 公共树不含本机路径、用户名/组名、主机名、session UUID 或凭据；发布前扫描当前树与 tarball；旧历史不改写。
- 成本闸门提示词块仅含闸门规则（`$DSH_HOME` 占位）；不复制用户 `AGENTS.md` 其他内容或本机隐私。

## 许可证与致谢

MIT License，见 [LICENSE](LICENSE)（Copyright (c) 2026 Turroise）。参考/互操作项目：`dsh-longer-turn`（长轮次协作契约，MIT）、`dsh-pause-resume`/`dsh-later`/`dshmarket`（插件包与客户端 UI 惯例参考，各自许可）；本插件为独立实现，不拷贝/不再分发上述项目代码。DeepSeek Harness 为上游运行环境，本插件不修改其全局安装。
