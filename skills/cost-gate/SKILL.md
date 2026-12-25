---
name: cost-gate
description: 成本闸门操作手册：何时可开工、如何过前门与收工、派工/哨兵/长轮次如何等待，以及跨重启与低价窗口数据源。凡本会话出现 [cost-gate] 判定行，或涉及等待低价窗口、挂哨兵、被唤醒后判断能否开工时调用。
---

# cost-gate — 成本闸门操作手册

> 当前会话是否过闸、现在什么价，以每轮注入的 `[cost-gate]` 行和 `$DSH_HOME/agent-identity/policy.json` 为准；本 skill 只给操作流程，不写死时间窗或价格。窗口值、身份豁免、模型档位都在 policy 里，可由用户随时修改。

## 1. 先看判定

- 每轮开头会注入一行 `[cost-gate] 现在 …（低价/高价），可以正常干活/…`。
- 注入行报 **低价** 或 **不过闸**：直接工作，不需要跑前门、接闸门、判时间。
- 注入行报 **高价**：不要在这时开工（除例外，见 §5）。
- 想复核：`node $DSH_HOME/agent-identity/bin/agent-identity eval --explain`（或直接 `$DSH_HOME/agent-identity/bin/agent-identity eval --explain`）；身份用 `agent_identity_status` 工具查看。
- 权威命令 `$DSH_HOME/agent-identity/bin/agent-identity eval --explain` 输出 `gated`、`price`、`next_cheap`、`schedule` 等字段；与注入行同源。

## 2. 前门与收工

开工前第一条命令过前门（前门在低价秒回，在高价阻塞到低价边界，等待期零 API 调用）：

```bash
bash $DSH_HOME/cost-gate/bin/enter_cheap.sh --reason "<这轮要干什么>"
```

- 后台/前台调用都请给足超时（前台给 `timeout_ms`，长等待走后台 job）。
- 只问状态不阻塞：`enter_cheap.sh --probe`（高价退出码 3）。
- 软窗内确有短任务可在硬窗前完成：`enter_cheap.sh --force --reason "…"`，并在文中说明；长任务不要用 `--force`。
- 收工：结果交付或后台任务完成后接
  `bash $DSH_HOME/cost-gate/bin/cost_gate.sh --reason "<任务名>"`；
  或把命令包给 `gated_run.sh --reason "…" -- <命令>`（先过闸再执行）。
- 常用退出码：`0` 放行；`3` 高价被拦/需等待；`2` 用法错误。

## 3. 等待与唤醒

- 普通（非长轮次）会话：派工或挂起后**立刻用纯文本结束本回合**，不要轮询、不要 `sleep`、不要反复读后台输出。任务结束的 settle 会唤醒新回合；收到唤醒先看当轮 `[cost-gate]` 行——若报高价，不执行任务，重新挂哨兵/结束回合等下一个低价边界。
- 后台 job 完成会唤醒付费会话，所以“醒来时是否低价”由哨兵或注入行把关；优先用**闸门哨兵**（下节）把唤醒推迟到低价时段。
- 长轮次（turn-resident / 常驻长轮次）：注入行报高价时**不要调用 `turn_resident_finish`、不要结束长轮次**；可以停止工具调用并用一两句说明等待（cost-gate hold 会让宿主 park 本长轮次，等待期零模型请求），或调用
  `turn_resident_wait({timeoutMs: <到下一低价的毫秒数>, reason: "cost-gate wait until <next_cheap>"})`，也可绑定 `sources:["probe:cost-gate"]`。低价窗口开始后在同一长轮次内被唤醒继续。
- 本条“不要调用 `turn_resident_finish`”只适用于**高价等待期间**；低价/任务完成要结束长轮次时，按插件规则调用 `turn_resident_finish`（若启用结束前检查 `finishReview`，插件会先返回 Review Packet，核对本轮起始要求、todo 与 timeline 未完成项后再调用）。
- 哨兵/watch 触发会把唤醒消息投递进正在保持的长轮次（同一 turn）；不要另起新会话。不要仅为查看子代理进度而挂 watch/sentinel 或轮询（详见插件注入的 Main 规则；由 `disableAutoProgressCheck` 设置控制）。

## 4. 闸门哨兵（把唤醒推迟到低价）

长程任务（Slurm/外部作业/长时间子代理）派工后即可挂，不要等收工再挂：

```
sentinel_watch({
  kind: "command",
  target: 'f=<DONE标记绝对路径>; [ -f "$f" ] || { echo WAIT; exit 0; }; bash $DSH_HOME/cost-gate/bin/cost_gate.sh --print-status | grep -q \'"price":"cheap"\' && echo FIRED || echo HOLD',
  pattern: "^FIRED$",
  interval_seconds: 300,
  max_fires: 1,
  note: "任务名=<…>；结果=<绝对路径>；醒来先跑 cost_gate_status.sh take"
})
```

- 只有“任务已完成 **且** 当前低价”才 fire；高价时保持 HOLD，不会叫醒付费会话。
- 任务可能失败/被杀时，另挂盯日志 `exit=`/错误标记的哨兵，别只挂一个。
- 醒来先运行 `bash $DSH_HOME/cost-gate/bin/cost_gate_status.sh take`（如存在）领取摘要，再按 §1 看闸门。
- 若 `dsh web` 可能在等待期间重启：被盯的进程应在宿主/持久实例上运行，哨兵优先 `kind=port` 或盯持久产物；后台 job 注册表是内存态，重启后不保留唤醒。

## 5. 例外与优先级

仅在以下情况可跳过等待立即执行（并在回复中说明理由）：

1. 用户明确要求“立即/马上”；
2. 安全或数据完整性紧急；
3. 存在外部截止时间、资源占用窗口或必须立即响应的异步事件。

优先级：安全/数据完整性/用户明确要求 > 任务正确性 > 外部截止 > 成本优化。闸门**不会**在进入高价区时强制停止正在运行的会话，也不提供自动暂停/恢复；短时处于高价区时可继续已开始的必要工作，并挂好哨兵等待后续。

## 6. 窗口与数据源

- 判定由 `policy.json` 的 schedule 给出（软窗=只停新派工，硬窗=真实高价；是否周末/节假日低价由数据决定）。
- 节假日/临时调价是数据：`$DSH_HOME/cost-gate/low-price-windows.txt`（每行 `<开始 YYYY-MM-DD HH:MM> | <结束 YYYY-MM-DD HH:MM> | <说明>`，北京时间，结束开区间）；`dsh-cost-meter` 的 `config.peakHolidays` 作为并集第二来源。
- 官方发调价公告时，追加一行到 `low-price-windows.txt`，再 `bash $DSH_HOME/cost-gate/bin/enter_cheap.sh --probe` 复核。
- 注入行与脚本读同一份数据；注入行报低价就照做，不要凭“今天周几、现在几点”反驳。若你确信处于公告低价期而注入行报高价，停下报告并附公告依据。
- 本机若无 tzdata，避免用 `TZ=Asia/Shanghai date`（可能静默变 UTC）；用 `date -u -d '+8 hours'` 取北京时间。

## 7. 排查

- 仅看当前判定：`bash $DSH_HOME/cost-gate/bin/cost_gate.sh --print-status`（输出 JSON：`price`/`hard_price`/`next_cheap`/`next_peak`/`next_hard`/`gated`/`schedule` 等）。
- 脚本与 policy 同源：`$DSH_HOME/cost-gate/bin/*` 读取 `$DSH_HOME/agent-identity/policy.json`（兼容链接 `$DSH_HOME/cost-gate/policy.json`）。
- 旧版自动 pause/恢复已停用；不要调用全局 pause，也不要依赖被切断的回合恢复未落盘推理。
