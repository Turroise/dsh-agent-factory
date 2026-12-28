/**
 * dsh-agent-factory — browser (client) half.
 *
 * Header control in `conversation.session.header.actions`, ordered directly
 * before the agent-preset label (order -10) so it sits between the session
 * title and the preset text:
 *   two-segment Main | Sub switch + automatic/manual/global badge with a
 *   detail popover (basis, runtime, workspace level, Restore auto) and a
 *   5-second warning toast when a runtime subagent is switched to Main.
 *
 * Talks to the host half over same-origin HTTP (see docs/CONTRACTS.md §9):
 *   GET  /agent-identity/session?sessionId=<sid>
 *   POST /agent-identity/session/override { sessionId, role?, level?, name?, clear? }
 * Both carry `x-dsh-agent-identity: 1`.
 *
 * This is a static client module loaded through `window.__ModuleLoader__.load`
 * (same contract as dsh-pause-resume); it returns a Cordis plugin object with
 * `inject: ['slots', 'locale']` and `apply(ctx)`.
 */
window.__ModuleLoader__.load({
  id: 'dsh-agent-factory',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    let createPortal = null
    try {
      const RD = require('react-dom')
      if (RD && typeof RD.createPortal === 'function') createPortal = RD.createPortal
    } catch (_) { /* portal is optional; an inline popover still works */ }

    const PLUGIN_ID = 'dsh-agent-factory'
    const SLOT = 'conversation.session.header.actions'
    const NS = 'agent-identity'
    const BASE = '/agent-identity'
    const HEADER = 'x-dsh-agent-identity'
    const POLL_MS = 2000
    const TOAST_MS = 5000
    const REQUEST_TIMEOUT_MS = 30000
    const HOVER_OPEN_MS = 120
    const HOVER_CLOSE_MS = 180
    const STYLE_ID = 'dsh-agent-identity-style'

    // ------------------------------------------------------------------ i18n

    const DICT = {
      zh: {
        slotLabel: '代理身份',
        main: '主代理',
        sub: '子代理',
        unknownRole: '未知',
        badgeAuto: '自动',
        badgeManual: '手动',
        badgeGlobal: '全局',
        badgeUnknown: '未知',
        badgeAria: '身份依据：{badge}，点击查看详情',
        groupLabel: '代理身份（主代理 / 子代理）',
        loading: '读取身份…',
        loadingShort: '…',
        errorTitle: '身份不可用',
        errorUnavailable: '无法读取会话身份',
        retry: '重试',
        rowIdentity: '身份',
        rowBasis: '判定依据',
        rowRuntime: '运行时信息',
        rowWorkspaceLevel: '工作区层级',
        rowSource: '来源',
        basisGlobal: '全局覆盖（policy.json）',
        basisManual: '手动设置',
        basisBridge: 'dsh-bridge 创建',
        basisRuntimeSub: '运行时判定为子代理',
        basisRuntimeMain: '运行时判定为普通会话',
        basisInherit: '继承父会话',
        basisGui: '用户新建会话',
        basisUnknown: '无法判定（受管）',
        levelProject: '项目级',
        levelTask: '任务级',
        levelUnknown: '未知',
        noneValue: '无',
        restoreAuto: '恢复自动',
        restoreAutoNote: '当前已是自动判定。',
        restoreGlobalNote: '全局覆盖生效中（policy.json），无法在此恢复。',
        restoreBusy: '正在处理…',
        toastRuntimeTitle: '已将运行时子代理手动设为主代理',
        toastRuntimeBody: '运行时判定为子代理（{detail}）。已应用手动覆盖，可恢复自动。',
        toastErrorTitle: '身份切换失败',
        toastOverrideFailed: '设置身份失败：{message}',
        toastClearFailed: '恢复自动失败：{message}',
        dismiss: '关闭',
        close: '关闭',
        switchedToMain: '已设为主代理',
        switchedToSub: '已设为子代理',
        pending: '正在切换…',
        settingsNav: '代理身份',
        navIdentity: '身份与提示词',
        navSubagents: '子代理与交互',
        navWrapup: '长轮次收尾',
        navGate: '成本闸门',
        navMaintenance: '注册与维护',
        identityPageTitle: '身份与提示词',
        identityPageIntro: '管理严格委派工作区、主代理委派章程与子代理自主测试决策。保存后立即生效，无需重启。',
        subagentsPageTitle: '子代理与交互',
        subagentsPageIntro: '管理主代理与子代理的交互模式、子代理反馈呈现、消息身份头、进度检查开关、wait_agent 与身份警告提示。保存后立即生效，无需重启。',
        wrapupPageTitle: '长轮次收尾',
        wrapupPageIntro: '主代理长轮次结束前检查与活跃子代理收口（仅主代理生效）。',
        gatePageTitle: '成本闸门',
        gatePageIntro: '管理成本闸门总开关、按身份/层级/来源与有区间/无区间价格类型的 16 组合矩阵，以及自定义 provider/模型规则。保存后立即生效，无需重启。',
        maintenancePageTitle: '注册与维护',
        maintenancePageIntro: '会话注册表保留天数等维护设置。保存后立即生效，无需重启。',
        settingsTitle: '代理身份与委派',
        settingsIntro: '管理严格委派工作区、Lead 委派章程、消息身份头、子代理反馈呈现、交互模式、身份警告提示，以及成本闸门（含 16 组合矩阵与自定义 provider/模型规则）。保存后立即生效，无需重启。',
        settingsLoading: '正在读取设置…',
        settingsLoadFailed: '无法读取设置：{message}',
        settingsRetry: '重试',
        strictTitle: '严格委派（Strict delegation）',
        strictDesc: '在 Main 会话中禁止调用下方列出的工具（保留工具仍可用）；仅对选中的工作区及其子目录生效。',
        strictOffNote: '当前为建议模式（advisory）：仅注入委派指引，不拦截工具调用。',
        strictWorkspacesLabel: '生效工作区',
        strictWorkspacesEmpty: '未选择工作区（严格委派不会在任何工作区生效）',
        strictWorkspacesSelect: '选择工作区（已选 {n}）',
        wsSearchPlaceholder: '筛选路径…',
        wsNoMatch: '没有匹配的工作区',
        wsNoList: '未发现工作区。',
        wsSelectAll: '全选',
        wsClearAll: '清空',
        wsToggle: '展开或折叠',
        wsWorkspaceTag: '工作区',
        strictBlockedLabel: '严格模式下主代理无法调用：',
        strictBlockedNone: '未配置被禁止的工具',
        strictHintTail: '更严格，但可能降低主代理能力。',
        advisorOnlyTitle: '主代理仅作顾问（禁止读取工具）',
        advisorOnlyDesc: '开启后，主代理在生效工作区内只能作顾问（Lead），额外禁止调用 read、grep、glob（dsh_bridge、subagent 等委派与沟通工具仍可用）。需先开启严格委派并选择生效工作区；默认关闭。',
        wsSelectedSummary: '已选 {n} 个',
        charterTitle: '主代理委派章程（Lead delegation charter）',
        charterDesc: '为 Main 会话动态注入 Lead 委派章程（不写入历史或静态提示词）。关闭后不再注入。',
        toastTitle: '身份切换警告提示',
        toastDesc: '运行时子代理被手动切为主代理时，弹出 5 秒警告提示与「恢复自动」入口。',
        gateTitle: '成本闸门（Cost gate）',
        gateDesc: '总开关：关闭后所有会话直接放行，任何价格区间的模型都不走成本闸门（本地模型始终不过闸）；开启时按下方身份与有区间/无区间矩阵、provider/模型规则判定。',
        matrixTitle: '身份与区间矩阵（16 组合）',
        matrixDesc: '按身份、工作区层级、创建来源分别设置“有区间（scheduled）”与“无区间（unscheduled）”两类模型是否走闸门：开启某个开关 = 该身份×层级×来源组合下，对应价格区间类型的模型会走成本闸门（开启后对应模型的价格区间会走闸门）；关闭 = 该组合直接放行。默认：有区间全部开启，无区间全部关闭。',
        matrixRoleMain: '主代理',
        matrixRoleSub: '子代理',
        matrixLevelProject: '项目级',
        matrixLevelTask: '任务级',
        matrixOriginUser: '用户创建',
        matrixOriginBridge: 'dsh-bridge 创建',
        matrixScheduled: '有区间（scheduled）',
        matrixUnscheduled: '无区间（unscheduled）',
        modelRulesTitle: '自定义 provider/模型规则',
        modelRulesDesc: '按 provider + model 覆盖默认判定：开启 = 该 provider/model 的所有价格区间（有区间、无区间）都走成本闸门；关闭 = 该组合直接放行（覆盖上方矩阵与内置区间）。支持 * 通配，如 model 填 * 表示该 provider 的全部模型。',
        modelRulesAdd: '添加 provider/模型规则',
        modelRulesEmpty: '尚未添加规则；内置区间与上方矩阵继续生效。',
        modelRulesProvider: 'provider',
        modelRulesModel: 'model',
        modelRulesProviderPh: 'provider，如 opencode-go',
        modelRulesModelPh: 'model（* 表示该 provider 全部模型）',
        modelRulesGated: '过成本闸门',
        modelRulesRemove: '删除',
        modelRulesInvalid: '请填写每条规则的 provider 与 model（不能为空）。',
        mainHeaderTitle: '主代理消息保留身份头',
        mainHeaderDesc: '主代理发出的消息保留 Lead 身份头；关闭后发送的消息只保留正文。',
        subHeaderTitle: '子代理消息保留身份头',
        subHeaderDesc: '子代理发出的消息保留 Sub 身份头；关闭后发送的消息只保留正文。',
        subFeedbackTitle: '子代理反馈呈现',
        subFeedbackDesc: '子代理向主代理反馈时，在主代理消息流中的呈现方式，二选一。',
        subFeedbackRequest: '收到执行请求',
        subFeedbackBubble: '普通气泡',
        subFeedbackFrozenNote: '仅双向交互模式（主↔子双向消息）下可配置；当前为监看模式，此项已冻结，保存时不会提交该值。',
        interactionTitle: '交互模式',
        interactionDesc: '主代理与子代理之间的交互方式，二选一。',
        interactionMonitoring: '监看 + handoff / [NEED_LEAD_DECISION]',
        interactionBidirectional: '主↔子双向消息',
        disableAutoProgressCheckTitle: '禁止自动检查子代理进度',
        disableAutoProgressCheckDesc: '开启（默认）：主代理不主动/定时检查子代理进度，不轮询、不 sleep 轮询、不为此建 watch/sentinel，只在收到子代理/团队回报或用户明确要求时再查。关闭：允许主代理主动/定时检查子代理进度。',
        disableWaitAgentTitle: '禁用 wait_agent 工具',
        disableWaitAgentDesc: '开启（默认）：对主代理隐藏并拒绝 wait_agent，子代理不受影响。关闭：允许主代理使用 wait_agent 等待收件箱。',
        autonomousTestingTitle: '子代理自主测试决策',
        autonomousTestingDesc: '开启时：子代理遇局部细节/小问题，作为次级统筹者（身份仍 Sub）用 agent-teams 派子团队做功能回归、A/B、边界异常、性能一致性验证；子团队只回摘要，子代理独立验收后裁决并继续。关闭时：子代理直接决策或上报。重大闸门不变。',
        wrapupScopeNote: '以下两项仅对长轮次中的主代理生效；子代理不需要，也不会启用这些检查。',
        finishReviewTitle: '长轮次结束前检查（仅主代理）',
        finishReviewDesc: '开启（默认）：主代理调用 turn_resident_finish 前先核对本轮用户要求、todo 与时间线，未完成则继续；仅主代理生效，子代理不需要。',
        wrapUpSubagentsTitle: '收尾时收口活跃子代理（仅主代理）',
        wrapUpSubagentsDesc: '开启（默认）：主代理结束长轮次前通知活跃子代理停止新工作、保存产物并简要回报，等待或超时后放行；仅主代理生效，子代理不需要。',
        registryRetentionTitle: '会话注册表保留天数',
        registryRetentionDesc: '会话注册表中旧记录保留的天数（整数，至少 1 天，默认 30 天）。',
        registryRetentionInvalid: '请输入不小于 1 的整数天。',
        save: '保存设置',
        saving: '正在保存…',
        saved: '已保存并生效',
        unsaved: '有未保存的更改',
        reset: '撤销更改',
        saveFailed: '保存失败：{message}',
        saveInvalid: 'Host 返回的设置无效',
        noChanges: '没有需要保存的更改',
        listSep: '、',
      },
      en: {
        slotLabel: 'Agent identity',
        main: 'Main',
        sub: 'Sub',
        unknownRole: 'Unknown',
        badgeAuto: 'Auto',
        badgeManual: 'Manual',
        badgeGlobal: 'Global',
        badgeUnknown: 'Unknown',
        badgeAria: 'Identity basis: {badge}. Click for details',
        groupLabel: 'Agent identity (Main / Sub)',
        loading: 'Loading identity…',
        loadingShort: '…',
        errorTitle: 'Identity unavailable',
        errorUnavailable: 'Could not read session identity',
        retry: 'Retry',
        rowIdentity: 'Identity',
        rowBasis: 'Basis',
        rowRuntime: 'Runtime',
        rowWorkspaceLevel: 'Workspace level',
        rowSource: 'Source',
        basisGlobal: 'Global override (policy.json)',
        basisManual: 'Manual setting',
        basisBridge: 'Created by dsh-bridge',
        basisRuntimeSub: 'Runtime decided: subagent',
        basisRuntimeMain: 'Runtime decided: regular session',
        basisInherit: 'Inherited from parent session',
        basisGui: 'Created by user in GUI',
        basisUnknown: 'Undetermined (managed)',
        levelProject: 'Project',
        levelTask: 'Task',
        levelUnknown: 'Unknown',
        noneValue: 'None',
        restoreAuto: 'Restore auto',
        restoreAutoNote: 'Already determined automatically.',
        restoreGlobalNote: 'Global override is active (policy.json); it cannot be cleared here.',
        restoreBusy: 'Working…',
        toastRuntimeTitle: 'Runtime subagent set to Main manually',
        toastRuntimeBody: 'Runtime decided this session is a subagent ({detail}). The manual override is active; you can restore auto.',
        toastErrorTitle: 'Identity switch failed',
        toastOverrideFailed: 'Failed to set identity: {message}',
        toastClearFailed: 'Failed to restore auto: {message}',
        dismiss: 'Dismiss',
        close: 'Close',
        switchedToMain: 'Set to Main',
        switchedToSub: 'Set to Sub',
        pending: 'Switching…',
        settingsNav: 'Agent identity',
        navIdentity: 'Identity & prompts',
        navSubagents: 'Subagents & interaction',
        navWrapup: 'Long-turn wrap-up',
        navGate: 'Cost gate',
        navMaintenance: 'Registry & maintenance',
        identityPageTitle: 'Identity & prompts',
        identityPageIntro: 'Manage strict-delegation workspaces, the Lead delegation charter and subagent autonomous testing. Changes apply immediately after saving, without a restart.',
        subagentsPageTitle: 'Subagents & interaction',
        subagentsPageIntro: 'Manage interaction mode, Sub feedback presentation, message identity headers, progress-check switches, wait_agent and identity warning toasts. Changes apply immediately after saving, without a restart.',
        wrapupPageTitle: 'Long-turn wrap-up',
        wrapupPageIntro: 'Pre-finish review and active-subagent wrap-up for Main long turns (Main only).',
        gatePageTitle: 'Cost gate',
        gatePageIntro: 'Manage the cost-gate master switch, the 16-combination matrix by identity/level/origin and with-schedule/no-schedule price window, and custom provider/model rules. Changes apply immediately after saving, without a restart.',
        maintenancePageTitle: 'Registry & maintenance',
        maintenancePageIntro: 'Maintenance settings such as session-registry retention days. Changes apply immediately after saving, without a restart.',
        settingsTitle: 'Agent identity & delegation',
        settingsIntro: 'Manage strict-delegation workspaces, the Lead charter, message identity headers, Sub feedback presentation, interaction mode, identity warning toasts and the cost gate (including the 16-combination matrix and custom provider/model rules). Changes apply immediately after saving, without a restart.',
        settingsLoading: 'Loading settings…',
        settingsLoadFailed: 'Could not load settings: {message}',
        settingsRetry: 'Retry',
        strictTitle: 'Strict delegation',
        strictDesc: 'In Main sessions, block the tools listed below (protected tools stay available). Applies only to the selected workspaces and their subdirectories.',
        strictOffNote: 'Advisory mode is active: delegation guidance only, no tool calls are blocked.',
        strictWorkspacesLabel: 'Workspaces',
        strictWorkspacesEmpty: 'No workspaces selected (strict delegation applies nowhere)',
        strictWorkspacesSelect: 'Select workspaces ({n} selected)',
        wsSearchPlaceholder: 'Filter paths…',
        wsNoMatch: 'No matching workspaces',
        wsNoList: 'No workspaces found.',
        wsSelectAll: 'Select all',
        wsClearAll: 'Clear',
        wsToggle: 'Expand or collapse',
        wsWorkspaceTag: 'workspace',
        strictBlockedLabel: 'In strict mode, Main cannot call: ',
        strictBlockedNone: 'No blocked tools configured',
        strictHintTail: 'Stricter, but may reduce Main capability.',
        advisorOnlyTitle: 'Advisor-only Main (no read tools)',
        advisorOnlyDesc: 'When on, a Main session in the active workspaces acts only as advisor (Lead) and cannot call read, grep, or glob (delegation and messaging tools such as dsh_bridge and subagent stay available). Requires strict delegation to be on with at least one workspace selected; off by default.',
        wsSelectedSummary: '{n} selected',
        charterTitle: 'Lead delegation charter',
        charterDesc: 'Dynamically injects the Lead delegation charter into Main sessions (never written to history or static instructions).',
        toastTitle: 'Identity switch warning toast',
        toastDesc: 'Shows a 5-second warning with a Restore auto action when a runtime subagent is manually set to Main.',
        gateTitle: 'Cost gate',
        gateDesc: 'Master switch: when off, every session passes directly and no model of any price window goes through the cost gate (local models always bypass). When on, the identity and with-schedule/no-schedule matrix plus provider/model rules below decide.',
        matrixTitle: 'Identity and schedule matrix (16 combinations)',
        matrixDesc: 'For each identity, workspace level and creation origin, configure whether models in each price-window type pass the gate: with schedule (scheduled) or no schedule (unscheduled). An enabled switch = models of that price-window type pass the cost gate for that identity×level×origin combination (when on, the matching price window goes through the gate); off = that combination passes directly. Defaults: all with-schedule on, all no-schedule off.',
        matrixRoleMain: 'Main',
        matrixRoleSub: 'Sub',
        matrixLevelProject: 'Project',
        matrixLevelTask: 'Task',
        matrixOriginUser: 'User-created',
        matrixOriginBridge: 'dsh-bridge-created',
        matrixScheduled: 'With schedule (scheduled)',
        matrixUnscheduled: 'No schedule (unscheduled)',
        modelRulesTitle: 'Custom provider/model rules',
        modelRulesDesc: 'Overrides the default decision per provider + model: on = every price window of that provider/model (with schedule and no schedule) passes the cost gate; off = that combination passes directly (overrides the matrix above and built-in schedules). Supports * wildcards: model * means every model of that provider.',
        modelRulesAdd: 'Add provider/model rule',
        modelRulesEmpty: 'No rules yet; built-in schedules and the matrix above still apply.',
        modelRulesProvider: 'provider',
        modelRulesModel: 'model',
        modelRulesProviderPh: 'provider, e.g. opencode-go',
        modelRulesModelPh: 'model (* means every model of the provider)',
        modelRulesGated: 'Pass cost gate',
        modelRulesRemove: 'Remove',
        modelRulesInvalid: 'Fill in provider and model for every rule (they cannot be empty).',
        mainHeaderTitle: 'Keep identity header on Main messages',
        mainHeaderDesc: 'Messages from Main keep the Lead identity header; when off, only the body is sent.',
        subHeaderTitle: 'Keep identity header on Sub messages',
        subHeaderDesc: 'Messages from Sub keep the Sub identity header; when off, only the body is sent.',
        subFeedbackTitle: 'Sub feedback presentation',
        subFeedbackDesc: 'How a Sub’s feedback to the Main appears in the Main message stream (choose one).',
        subFeedbackRequest: 'Request receipt',
        subFeedbackBubble: 'Plain bubble',
        subFeedbackFrozenNote: 'Configurable only in bidirectional mode (Main ↔ Sub two-way messages). Monitoring mode is active, so this setting is frozen and its value is not submitted when saving.',
        interactionTitle: 'Interaction mode',
        interactionDesc: 'How Main and Sub interact (choose one).',
        interactionMonitoring: 'Monitoring + handoff / [NEED_LEAD_DECISION]',
        interactionBidirectional: 'Main ↔ Sub two-way messages',
        disableAutoProgressCheckTitle: 'Disable automatic Sub progress checks',
        disableAutoProgressCheckDesc: 'On (default): Main does not proactively or periodically check Sub progress, does not poll, sleep-poll, or create watch/sentinel just to watch progress; it checks only after a Sub/team report or an explicit user request. Off: Main may check Sub progress proactively or periodically.',
        disableWaitAgentTitle: 'Disable wait_agent tool',
        disableWaitAgentDesc: 'On (default): wait_agent is hidden and rejected for Main; Subs are unaffected. Off: Main may use wait_agent to wait on its inbox.',
        autonomousTestingTitle: 'Subagent autonomous testing decisions',
        autonomousTestingDesc: 'When on, a Sub facing local details or minor issues acts as a secondary coordinator (still Sub): it uses agent-teams to dispatch a sub-team for functional regression, A/B, boundary-error and performance-consistency checks. The sub-team returns summaries only; the Sub independently accepts the results, decides and continues. When off, the Sub decides directly or escalates. Major gates are unchanged.',
        wrapupScopeNote: 'The two switches below apply only to Main in long turns; Subs do not need them and never enable these checks.',
        finishReviewTitle: 'Pre-finish review for long turns (Main only)',
        finishReviewDesc: 'On (default): before Main calls turn_resident_finish, it checks the user request, todo list and timeline for this turn and continues if anything is unfinished. Main only; Subs do not need it.',
        wrapUpSubagentsTitle: 'Wrap up active Subagents before finishing (Main only)',
        wrapUpSubagentsDesc: 'On (default): before Main ends a long turn, active Subs are told to stop new work, save artifacts and report briefly; Main proceeds after they settle or a grace timeout. Main only; Subs do not need it.',
        registryRetentionTitle: 'Session-registry retention days',
        registryRetentionDesc: 'Days to retain old entries in the session registry (integer, at least 1, default 30).',
        registryRetentionInvalid: 'Enter an integer number of days of at least 1.',
        save: 'Save settings',
        saving: 'Saving…',
        saved: 'Saved and applied',
        unsaved: 'Unsaved changes',
        reset: 'Discard changes',
        saveFailed: 'Save failed: {message}',
        saveInvalid: 'The Host returned invalid settings',
        noChanges: 'No changes to save',
        listSep: ', ',
      },
    }

    function localTranslate(lang) {
      const table = /^zh/i.test(lang || '') || /^zh/i.test((typeof navigator !== 'undefined' && navigator.language) || '')
        ? DICT.zh
        : DICT.en
      return (key, params) => {
        const template = table[key] ?? DICT.en[key] ?? key
        if (params === undefined) return template
        return String(template).replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
      }
    }

    let translate = localTranslate('')
    const t = (key, params) => translate(key, params)

    // -------------------------------------------------------- pure helpers

    function isRuntimeSubagent(runtime) {
      if (!runtime || typeof runtime !== 'object') return false
      if (runtime.origin === 'subagent') return true
      const depth = Number(runtime.delegationDepth)
      return Number.isFinite(depth) && depth > 0
    }

    function oneOf(value, allowed, fallback) {
      return allowed.includes(value) ? value : fallback
    }

    function shortId(id) {
      if (typeof id !== 'string' || id === '') return ''
      const bare = id.startsWith('session-') ? id.slice('session-'.length) : id
      return bare.length > 8 ? `${bare.slice(0, 8)}…` : bare
    }

    function badgeOf(raw) {
      if (raw && (raw.badge === 'auto' || raw.badge === 'manual' || raw.badge === 'global')) return raw.badge
      if (raw && raw.globalOverride && typeof raw.globalOverride === 'object' && Object.keys(raw.globalOverride).length > 0) return 'global'
      if (raw && raw.manual && typeof raw.manual === 'object' && Object.keys(raw.manual).length > 0) return 'manual'
      return 'auto'
    }

    function normalizeState(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      if (raw.status === 'error') return null
      const eff = raw.effective
      if (!eff || typeof eff !== 'object') return null
      const role = oneOf(eff.role, ['main', 'sub'], 'unknown')
      const level = oneOf(eff.level, ['project', 'task'], 'unknown')
      const identity = typeof eff.identity === 'string' && eff.identity !== ''
        ? eff.identity
        : (role === 'main' ? 'Lead' : role === 'sub' ? 'Member' : 'Unknown')
      const r = raw.runtime && typeof raw.runtime === 'object' ? raw.runtime : {}
      const runtime = {
        origin: typeof r.origin === 'string' && r.origin !== '' ? r.origin : null,
        delegationDepth: Number.isFinite(Number(r.delegationDepth)) && r.delegationDepth !== null && r.delegationDepth !== undefined
          ? Number(r.delegationDepth)
          : null,
        parentSession: typeof r.parentSession === 'string' && r.parentSession !== '' ? r.parentSession : null,
      }
      const manual = raw.manual && typeof raw.manual === 'object' && !Array.isArray(raw.manual)
        ? { ...raw.manual }
        : null
      const globalOverride = raw.globalOverride && typeof raw.globalOverride === 'object' && !Array.isArray(raw.globalOverride)
        ? { ...raw.globalOverride }
        : null
      const revision = Number.isFinite(Number(raw.revision)) ? Number(raw.revision) : 0
      return {
        sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
        effective: {
          role,
          level,
          identity,
          name: typeof eff.name === 'string' ? eff.name : '',
          source: typeof eff.source === 'string' && eff.source !== '' ? eff.source : 'unknown',
        },
        runtime,
        manual,
        globalOverride,
        badge: badgeOf(raw),
        revision,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
      }
    }

    function dataSignature(data) {
      if (!data) return ''
      return JSON.stringify([
        data.sessionId,
        data.effective.role,
        data.effective.level,
        data.effective.identity,
        data.effective.name,
        data.effective.source,
        data.badge,
        data.revision,
        data.manual ? [data.manual.role ?? null, data.manual.level ?? null, data.manual.name ?? null, data.manual.updatedAt ?? null] : null,
        data.globalOverride ? [data.globalOverride.role ?? null, data.globalOverride.level ?? null, data.globalOverride.name ?? null] : null,
        data.runtime.origin,
        data.runtime.delegationDepth,
        data.runtime.parentSession,
      ])
    }

    const BASIS_KEYS = {
      'global-override': 'basisGlobal',
      manual: 'basisManual',
      bridge: 'basisBridge',
      runtime: 'basisRuntimeSub',
      inherit: 'basisInherit',
      gui: 'basisGui',
      unknown: 'basisUnknown',
    }

    function basisKey(data) {
      if (!data || !data.effective) return 'basisUnknown'
      const source = data.effective.source
      if (source === 'runtime') {
        return data.effective.role === 'sub' || isRuntimeSubagent(data.runtime)
          ? 'basisRuntimeSub'
          : 'basisRuntimeMain'
      }
      return BASIS_KEYS[source] || 'basisUnknown'
    }

    function formatRuntimeDetail(runtime) {
      if (!runtime || typeof runtime !== 'object') return ''
      const parts = []
      if (runtime.origin) parts.push(`origin=${runtime.origin}`)
      if (Number.isFinite(runtime.delegationDepth)) parts.push(`delegationDepth=${runtime.delegationDepth}`)
      if (runtime.parentSession) parts.push(`parent=${shortId(runtime.parentSession)}`)
      return parts.join(' · ')
    }

    function formatRuntimeRow(runtime, tfn = t) {
      const detail = formatRuntimeDetail(runtime)
      return detail === '' ? tfn('noneValue') : detail
    }

    function levelLabel(level, tfn = t) {
      const key = level === 'project' ? 'levelProject' : level === 'task' ? 'levelTask' : 'levelUnknown'
      return `${tfn(key)} (${level || 'unknown'})`
    }

    function buildDetailRows(data, tfn = t) {
      if (!data) return []
      const eff = data.effective || {}
      const rows = []
      rows.push({
        key: 'identity',
        label: tfn('rowIdentity'),
        value: `${eff.identity || 'Unknown'}${eff.name ? ` · ${eff.name}` : ''}`,
      })
      rows.push({ key: 'basis', label: tfn('rowBasis'), value: tfn(basisKey(data)) })
      rows.push({ key: 'runtime', label: tfn('rowRuntime'), value: formatRuntimeRow(data.runtime, tfn) })
      rows.push({ key: 'level', label: tfn('rowWorkspaceLevel'), value: levelLabel(eff.level, tfn) })
      rows.push({ key: 'source', label: tfn('rowSource'), value: eff.source || 'unknown' })
      return rows
    }

    function badgeLabel(badge, tfn = t) {
      if (badge === 'manual') return tfn('badgeManual')
      if (badge === 'global') return tfn('badgeGlobal')
      if (badge === 'auto') return tfn('badgeAuto')
      return tfn('badgeUnknown')
    }

    function restoreAvailability(badge, tfn = t) {
      if (badge === 'manual') return { enabled: true, note: '' }
      if (badge === 'global') return { enabled: false, note: tfn('restoreGlobalNote') }
      return { enabled: false, note: tfn('restoreAutoNote') }
    }

    function toastText(toast, tfn = t) {
      if (!toast || typeof toast !== 'object') return { title: '', body: '' }
      const params = toast.params || {}
      if (toast.key === 'toastRuntimeMain') {
        return {
          title: tfn('toastRuntimeTitle'),
          body: tfn('toastRuntimeBody', { detail: params.detail || tfn('noneValue') }),
        }
      }
      if (toast.key === 'toastClearFailed') {
        return { title: tfn('toastErrorTitle'), body: tfn('toastClearFailed', { message: params.message || 'error' }) }
      }
      return { title: tfn('toastErrorTitle'), body: tfn('toastOverrideFailed', { message: params.message || 'error' }) }
    }

    function errorText(error, fallback = 'error') {
      if (error && typeof error.message === 'string' && error.message !== '') return error.message
      if (typeof error === 'string' && error !== '') return error
      return fallback
    }

    // ---------------------------------------------------------- controller

    /**
     * Framework-agnostic state machine for one session's identity control.
     * Exposed for unit tests; the React component only subscribes and renders.
     */
    function createIdentityController(options = {}) {
      const sessionId = typeof options.sessionId === 'string' ? options.sessionId : ''
      const fetchFn = typeof options.fetchImpl === 'function'
        ? options.fetchImpl
        : (url, init) => fetch(url, init)
      const setT = typeof options.setTimeout === 'function'
        ? options.setTimeout
        : (fn, ms) => setTimeout(fn, ms)
      const clearT = typeof options.clearTimeout === 'function'
        ? options.clearTimeout
        : (id) => clearTimeout(id)
      const requestTimeoutMs = Number.isFinite(options.requestTimeoutMs) ? Number(options.requestTimeoutMs) : REQUEST_TIMEOUT_MS
      const pollMs = Number.isFinite(options.pollMs) ? Number(options.pollMs) : POLL_MS
      const toastMs = Number.isFinite(options.toastMs) ? Number(options.toastMs) : TOAST_MS
      const isHidden = typeof options.isHidden === 'function'
        ? options.isHidden
        : () => (typeof document !== 'undefined' && document.visibilityState === 'hidden')

      const listeners = new Set()
      const activeControllers = new Set()
      let snapshot = Object.freeze({
        phase: sessionId ? 'loading' : 'error',
        data: null,
        error: sessionId ? null : 'missing-session',
        pendingRole: null,
        pendingClear: false,
        toast: null,
        toastWarnings: true,
      })
      let disposed = false
      let started = false
      let pollTimer = null
      let toastTimer = null
      let toastSeq = 0
      let mutationEpoch = 0

      function emit() {
        for (const listener of Array.from(listeners)) {
          try { listener() } catch (_) { /* one bad subscriber must not break the rest */ }
        }
      }

      function commit(next) {
        snapshot = Object.freeze(next)
        emit()
      }

      function subscribe(listener) {
        if (typeof listener !== 'function') return () => {}
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }

      function getSnapshot() {
        return snapshot
      }

      function withTimeout(controller) {
        let timerId = null
        const timeout = new Promise((_resolve, reject) => {
          timerId = setT(() => {
            try { controller?.abort?.() } catch (_) {}
            const err = new Error('timeout')
            err.code = 'timeout'
            reject(err)
          }, requestTimeoutMs)
        })
        return {
          timeout,
          settle() { if (timerId !== null) { clearT(timerId); timerId = null } },
        }
      }

      async function requestJson(url, init = {}) {
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        if (controller) activeControllers.add(controller)
        const guard = withTimeout(controller)
        const signal = controller ? controller.signal : undefined
        try {
          const response = await Promise.race([fetchFn(url, { ...init, signal }), guard.timeout])
          let body = null
          try {
            const parsed = await Promise.race([response.json(), guard.timeout])
            if (parsed && typeof parsed === 'object') body = parsed
          } catch (_) { body = null }
          if (!response.ok) {
            const message = body && typeof body.error === 'string' && body.error !== ''
              ? body.error
              : (body && typeof body.message === 'string' && body.message !== ''
                ? body.message
                : `HTTP ${response.status}`)
            const err = new Error(message)
            err.status = response.status
            throw err
          }
          if (body && body.status === 'error') {
            const err = new Error(typeof body.error === 'string' && body.error !== '' ? body.error : 'error')
            throw err
          }
          return body
        } finally {
          guard.settle()
          if (controller) activeControllers.delete(controller)
        }
      }

      function applyData(next, { force = false } = {}) {
        if (!next) return false
        if (!next.sessionId) next.sessionId = sessionId
        const cur = snapshot.data
        if (!force && cur) {
          if (next.revision < cur.revision) return false
          if (dataSignature(next) === dataSignature(cur)) return false
        }
        commit({ ...snapshot, phase: 'ready', data: next, error: null })
        return true
      }

      function clearToastTimer() {
        if (toastTimer !== null) {
          clearT(toastTimer)
          toastTimer = null
        }
      }

      function showToast(payload) {
        clearToastTimer()
        const id = ++toastSeq
        commit({ ...snapshot, toast: { ...payload, id } })
        toastTimer = setT(() => {
          toastTimer = null
          if (disposed) return
          if (snapshot.toast && snapshot.toast.id === id) {
            commit({ ...snapshot, toast: null })
          }
        }, toastMs)
      }

      function dismissToast() {
        clearToastTimer()
        if (snapshot.toast !== null) commit({ ...snapshot, toast: null })
      }

      async function refresh() {
        if (disposed || !sessionId) return snapshot
        const epoch = mutationEpoch
        try {
          const raw = await requestJson(
            `${BASE}/session?sessionId=${encodeURIComponent(sessionId)}`,
            { method: 'GET', headers: { [HEADER]: '1' }, credentials: 'same-origin', cache: 'no-store' },
          )
          if (disposed || epoch !== mutationEpoch) return snapshot
          const next = normalizeState(raw)
          if (!next) {
            if (snapshot.phase !== 'ready') {
              commit({ ...snapshot, phase: 'error', error: 'invalid response' })
            }
            return snapshot
          }
          applyData(next)
        } catch (error) {
          if (disposed || epoch !== mutationEpoch) return snapshot
          // A failing poll keeps the last good identity on screen; only an
          // initial read failure becomes the visible error state.
          if (snapshot.phase !== 'ready') {
            commit({ ...snapshot, phase: 'error', error: errorText(error, 'network error') })
          }
        }
        return snapshot
      }

      function schedulePoll() {
        if (disposed) return
        pollTimer = setT(async () => {
          pollTimer = null
          if (disposed) return
          if (!isHidden()) {
            try { await refresh() } catch (_) { /* refresh records its own error */ }
          }
          if (!disposed) schedulePoll()
        }, pollMs)
      }

      function start() {
        if (started || disposed) return
        started = true
        if (!sessionId) return
        void refresh()
        void refreshPolicy()
        schedulePoll()
      }

      /**
       * The identity-switch warning toast honours policy.identity.toastWarnings
       * (default true). The header control never blocks on this read: a failed or
       * unrecognised policy response keeps the compatible default.
       */
      async function refreshPolicy() {
        if (disposed) return snapshot
        try {
          const raw = await requestJson(`${BASE}/policy`, {
            method: 'GET',
            headers: { [HEADER]: '1' },
            credentials: 'same-origin',
            cache: 'no-store',
          })
          if (disposed) return snapshot
          const pol = raw && typeof raw === 'object' && raw.policy && typeof raw.policy === 'object'
            ? raw.policy
            : (raw && typeof raw === 'object' && raw.identity && typeof raw.identity === 'object' ? raw : null)
          if (!pol) return snapshot
          const id = pol.identity && typeof pol.identity === 'object' ? pol.identity : {}
          const enabled = id.toastWarnings !== undefined
            ? id.toastWarnings !== false
            : (id.warningToast !== undefined ? id.warningToast !== false : true)
          if (enabled !== snapshot.toastWarnings) commit({ ...snapshot, toastWarnings: enabled })
        } catch (_) { /* keep the compatible default when the policy route is unavailable */ }
        return snapshot
      }

      async function setRole(role) {
        if (disposed || !sessionId) return { ok: false, error: 'no-session' }
        if (role !== 'main' && role !== 'sub') return { ok: false, error: 'invalid-role' }
        if (snapshot.pendingRole !== null || snapshot.pendingClear) return { ok: false, error: 'busy' }
        commit({ ...snapshot, pendingRole: role })
        try {
          const raw = await requestJson(`${BASE}/session/override`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', [HEADER]: '1' },
            credentials: 'same-origin',
            body: JSON.stringify({ sessionId, role }),
          })
          const next = normalizeState(raw)
          if (!next) throw new Error('invalid response')
          if (!next.sessionId) next.sessionId = sessionId
          mutationEpoch += 1
          const warn = role === 'main' && isRuntimeSubagent(next.runtime)
          // A role change replaces any earlier warning/error toast.
          clearToastTimer()
          const base = { ...snapshot, pendingRole: null, pendingClear: false, phase: 'ready', error: null, data: next, toast: null }
          snapshot = Object.freeze(base)
          emit()
          if (warn) {
            const detail = formatRuntimeDetail(next.runtime) || 'runtime subagent'
            if (snapshot.toastWarnings !== false) {
              showToast({ kind: 'warning', key: 'toastRuntimeMain', params: { detail } })
            }
          }
          return { ok: true, data: next, warning: warn, toastShown: warn && snapshot.toastWarnings !== false }
        } catch (error) {
          const message = errorText(error, 'error')
          commit({ ...snapshot, pendingRole: null })
          showToast({ kind: 'error', key: 'toastOverrideFailed', params: { message } })
          return { ok: false, error: message }
        }
      }

      async function restoreAuto() {
        if (disposed || !sessionId) return { ok: false, error: 'no-session' }
        if (snapshot.pendingRole !== null || snapshot.pendingClear) return { ok: false, error: 'busy' }
        commit({ ...snapshot, pendingClear: true })
        try {
          const raw = await requestJson(`${BASE}/session/override`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', [HEADER]: '1' },
            credentials: 'same-origin',
            body: JSON.stringify({ sessionId, clear: true }),
          })
          const next = normalizeState(raw)
          if (!next) throw new Error('invalid response')
          if (!next.sessionId) next.sessionId = sessionId
          mutationEpoch += 1
          clearToastTimer()
          snapshot = Object.freeze({
            ...snapshot,
            pendingRole: null,
            pendingClear: false,
            phase: 'ready',
            error: null,
            data: next,
            toast: null,
          })
          emit()
          return { ok: true, data: next }
        } catch (error) {
          const message = errorText(error, 'error')
          commit({ ...snapshot, pendingClear: false })
          showToast({ kind: 'error', key: 'toastClearFailed', params: { message } })
          return { ok: false, error: message }
        }
      }

      function dispose() {
        if (disposed) return
        disposed = true
        if (pollTimer !== null) { clearT(pollTimer); pollTimer = null }
        clearToastTimer()
        for (const controller of activeControllers) {
          try { controller.abort() } catch (_) {}
        }
        activeControllers.clear()
        listeners.clear()
      }

      return {
        sessionId,
        start,
        refresh,
        refreshPolicy,
        setRole,
        restoreAuto,
        dismissToast,
        subscribe,
        getSnapshot,
        dispose,
      }
    }

    // -------------------------------------------- settings (pure helpers)

    const SETTINGS_SLOT = 'settings.section'
    const DEFAULT_BLOCKED_TOOLS = Object.freeze(['write', 'edit', 'apply_patch', 'bash', 'run_code'])
    const ADVISOR_ONLY_TOOLS = Object.freeze(['read', 'grep', 'glob'])
    const SUB_FEEDBACK_STYLES = Object.freeze(['request', 'bubble'])
    const INTERACTION_MODES = Object.freeze(['monitoring', 'bidirectional'])
    const SUBAGENT_DEFAULTS = Object.freeze({
      disableAutoProgressCheck: true,
      disableWaitAgent: true,
      finishReview: true,
      wrapUpSubagents: true,
    })
    const DEFAULT_REGISTRY_RETENTION_DAYS = 30
    const BOOLEAN_DRAFT_FIELDS = Object.freeze([
      'strict', 'advisorOnly', 'charterEnabled', 'toastWarnings', 'gateEnabled',
      'mainHeader', 'subHeader', 'subagentAutonomousTesting',
      'disableAutoProgressCheck', 'disableWaitAgent', 'finishReview', 'wrapUpSubagents',
    ])
    const CHOICE_DRAFT_FIELDS = Object.freeze({
      subFeedbackStyle: SUB_FEEDBACK_STYLES,
      interactionMode: INTERACTION_MODES,
    })
    const IDENTITY_MATRIX_ROLES = Object.freeze(['main', 'sub'])
    const IDENTITY_MATRIX_LEVELS = Object.freeze(['project', 'task'])
    const IDENTITY_MATRIX_ORIGINS = Object.freeze(['user', 'bridge'])
    const IDENTITY_MATRIX_SCHEDULES = Object.freeze(['scheduled', 'unscheduled'])
    const IDENTITY_MATRIX_KEYS = Object.freeze(
      IDENTITY_MATRIX_ROLES.flatMap((role) => IDENTITY_MATRIX_LEVELS.flatMap((level) => (
        IDENTITY_MATRIX_ORIGINS.flatMap((origin) => IDENTITY_MATRIX_SCHEDULES.map((schedule) => (
          `${role}.${level}.${origin}.${schedule}`
        )))
      ))),
    )
    const IDENTITY_MATRIX_KEY_SET = new Set(IDENTITY_MATRIX_KEYS)
    const DEFAULT_IDENTITY_MATRIX = Object.freeze(Object.fromEntries(
      IDENTITY_MATRIX_KEYS.map((key) => [key, key.endsWith('.scheduled')]),
    ))

    // Settings pages registered into the DSH settings surface. Each entry owns
    // one first-class settings section; ids are unique and the existing
    // "agent-identity" id stays on the first page for anchor compatibility.
    const SETTINGS_SECTIONS = Object.freeze([
      { key: 'identity', id: 'agent-identity', order: 50, labelKey: 'navIdentity', titleKey: 'identityPageTitle', introKey: 'identityPageIntro' },
      { key: 'subagents', id: 'agent-identity-subagents', order: 51, labelKey: 'navSubagents', titleKey: 'subagentsPageTitle', introKey: 'subagentsPageIntro' },
      { key: 'wrapup', id: 'agent-identity-wrapup', order: 52, labelKey: 'navWrapup', titleKey: 'wrapupPageTitle', introKey: 'wrapupPageIntro' },
      { key: 'gate', id: 'agent-identity-gate', order: 53, labelKey: 'navGate', titleKey: 'gatePageTitle', introKey: 'gatePageIntro' },
      { key: 'maintenance', id: 'agent-identity-maintenance', order: 54, labelKey: 'navMaintenance', titleKey: 'maintenancePageTitle', introKey: 'maintenancePageIntro' },
    ])

    function normalizeSubagents(raw, fallback) {
      const fb = fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? fallback : null
      const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      const pick = (key) => {
        if (typeof source[key] === 'boolean') return source[key]
        if (fb && typeof fb[key] === 'boolean') return fb[key]
        return SUBAGENT_DEFAULTS[key] === true
      }
      return {
        disableAutoProgressCheck: pick('disableAutoProgressCheck'),
        disableWaitAgent: pick('disableWaitAgent'),
        finishReview: pick('finishReview'),
        wrapUpSubagents: pick('wrapUpSubagents'),
      }
    }

    function parseRegistryRetentionDays(raw, fallback = DEFAULT_REGISTRY_RETENTION_DAYS) {
      if (typeof raw === 'number') {
        return Number.isInteger(raw) && raw >= 1 ? raw : fallback
      }
      if (typeof raw === 'string' && raw.trim() !== '') {
        const n = Number(raw.trim())
        return Number.isInteger(n) && n >= 1 ? n : fallback
      }
      return fallback
    }

    function validRegistryRetentionDays(raw) {
      if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 1
      if (typeof raw === 'string' && raw.trim() !== '') {
        const n = Number(raw.trim())
        return Number.isInteger(n) && n >= 1
      }
      return false
    }

    function normalizeIdentityMatrix(raw, fallback) {
      const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      const fb = fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? fallback : null
      const out = {}
      for (const key of IDENTITY_MATRIX_KEYS) {
        if (typeof source[key] === 'boolean') out[key] = source[key]
        else if (fb && typeof fb[key] === 'boolean') out[key] = fb[key]
        else out[key] = key.endsWith('.scheduled')
      }
      return out
    }

    function normalizeModelGateRules(raw) {
      if (!Array.isArray(raw)) return []
      const out = []
      for (const entry of raw) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        const provider = typeof entry.provider === 'string' ? entry.provider.trim() : ''
        const model = typeof entry.model === 'string' ? entry.model.trim() : ''
        if (provider === '' || model === '') continue
        out.push({
          provider,
          model,
          gated: entry.gated !== false,
        })
      }
      return out
    }

    function cloneModelGateRules(raw) {
      if (!Array.isArray(raw)) return []
      const out = []
      for (const entry of raw) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        out.push({
          provider: typeof entry.provider === 'string' ? entry.provider : '',
          model: typeof entry.model === 'string' ? entry.model : '',
          gated: entry.gated !== false,
        })
      }
      return out
    }

    function invalidModelRuleIndices(raw) {
      if (!Array.isArray(raw)) return []
      const invalid = []
      raw.forEach((entry, index) => {
        const provider = entry && typeof entry === 'object' && typeof entry.provider === 'string'
          ? entry.provider.trim()
          : ''
        const model = entry && typeof entry === 'object' && typeof entry.model === 'string'
          ? entry.model.trim()
          : ''
        if (provider === '' || model === '') invalid.push(index)
      })
      return invalid
    }

    function validModelGateRules(raw) {
      return normalizeModelGateRules(raw)
    }

    function normalizeMessageHeaders(raw, fallback) {
      const fb = fallback && typeof fallback === 'object' ? fallback : {}
      const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      return {
        main: typeof source.main === 'boolean'
          ? source.main
          : (typeof fb.main === 'boolean' ? fb.main : true),
        sub: typeof source.sub === 'boolean'
          ? source.sub
          : (typeof fb.sub === 'boolean' ? fb.sub : true),
      }
    }

    function normalizePath(raw) {
      if (typeof raw !== 'string') return ''
      let value = raw.trim()
      if (value === '') return ''
      value = value.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
      if (value.length > 1 && value.endsWith('/')) value = value.replace(/\/+$/, '')
      return value === '' ? '/' : value
    }

    function sortUniquePaths(list) {
      const out = []
      const seen = new Set()
      for (const raw of Array.isArray(list) ? list : []) {
        const value = normalizePath(raw)
        if (value === '' || seen.has(value)) continue
        seen.add(value)
        out.push(value)
      }
      out.sort((a, b) => a.localeCompare(b))
      return out
    }

    function collectWorkspacePaths(workspaceSnap, sessionSnap) {
      const found = []
      const workspaceItems = Array.isArray(workspaceSnap)
        ? workspaceSnap
        : (workspaceSnap && Array.isArray(workspaceSnap.items) ? workspaceSnap.items : [])
      for (const item of workspaceItems) {
        if (typeof item === 'string') found.push(item)
        else if (item && typeof item === 'object') found.push(item.path !== undefined ? item.path : item.cwd)
      }
      let sessionRows = []
      if (Array.isArray(sessionSnap)) sessionRows = sessionSnap
      else if (sessionSnap && Array.isArray(sessionSnap.items)) sessionRows = sessionSnap.items
      else if (sessionSnap && sessionSnap.byId && typeof sessionSnap.byId === 'object') sessionRows = Object.values(sessionSnap.byId)
      for (const row of sessionRows) {
        if (row && typeof row === 'object') found.push(row.cwd)
      }
      return sortUniquePaths(found)
    }

    /**
     * Build a path trie from canonical workspace paths. Every node knows the
     * actual workspace paths under it; selecting a node toggles exactly those
     * leaves, so a parent prefix can never leak past a deselected child.
     * Unary non-workspace chains are compressed for display.
     */
    function buildWorkspaceTree(paths) {
      const root = { path: '', name: '', isWorkspace: false, children: [] }
      for (const full of sortUniquePaths(paths)) {
        const parts = full === '/' ? [] : full.split('/').filter(Boolean)
        if (parts.length === 0) continue
        let node = root
        let acc = ''
        for (const part of parts) {
          acc = `${acc}/${part}`
          let child = node.children.find((entry) => entry.path === acc)
          if (!child) {
            child = { path: acc, name: part, isWorkspace: false, children: [] }
            node.children.push(child)
          }
          node = child
        }
        node.isWorkspace = true
      }
      function finalize(node) {
        node.children.sort((a, b) => a.name.localeCompare(b.name))
        const workspaces = node.isWorkspace && node.path !== '' ? [node.path] : []
        for (const child of node.children) {
          for (const ws of finalize(child)) {
            if (!workspaces.includes(ws)) workspaces.push(ws)
          }
        }
        workspaces.sort((a, b) => a.localeCompare(b))
        node.workspaces = workspaces
        return workspaces
      }
      finalize(root)
      function compress(node) {
        let current = node
        let label = node.name
        while (!current.isWorkspace && current.children.length === 1) {
          current = current.children[0]
          label = `${label}/${current.name}`
        }
        return {
          path: current.path,
          label,
          isWorkspace: current.isWorkspace,
          workspaces: current.workspaces,
          children: current.children.map(compress),
        }
      }
      return root.children.map(compress)
    }

    function treeSelectionState(node, selected) {
      const list = node && Array.isArray(node.workspaces) ? node.workspaces : []
      if (list.length === 0) return 'unchecked'
      let count = 0
      for (const ws of list) if (selected && selected.has(ws)) count += 1
      if (count === 0) return 'unchecked'
      return count === list.length ? 'checked' : 'indeterminate'
    }

    function toggleWorkspaceGroup(selectedList, workspaces) {
      const selected = new Set(sortUniquePaths(selectedList))
      const group = sortUniquePaths(workspaces)
      const allSelected = group.length > 0 && group.every((ws) => selected.has(ws))
      if (allSelected) for (const ws of group) selected.delete(ws)
      else for (const ws of group) selected.add(ws)
      return sortUniquePaths([...selected])
    }

    function filterWorkspaceTree(nodes, query) {
      const q = typeof query === 'string' ? query.trim().toLowerCase() : ''
      if (q === '') return nodes
      const out = []
      for (const node of nodes) {
        const selfMatch = node.path.toLowerCase().includes(q) || node.label.toLowerCase().includes(q)
        const children = filterWorkspaceTree(node.children, q)
        if (selfMatch || children.length > 0) {
          out.push({ ...node, children: selfMatch ? node.children : children })
        }
      }
      return out
    }

    function flattenWorkspaceTree(nodes, options = {}) {
      const collapsed = options.collapsed instanceof Set ? options.collapsed : new Set()
      const filtering = typeof options.query === 'string' && options.query.trim() !== ''
      const rows = []
      const visit = (list, depth) => {
        for (const node of list) {
          const hasChildren = Array.isArray(node.children) && node.children.length > 0
          const expanded = hasChildren && (filtering || !collapsed.has(node.path))
          rows.push({
            path: node.path,
            label: node.label,
            depth,
            isWorkspace: node.isWorkspace === true,
            hasChildren,
            expanded,
            workspaces: node.workspaces,
          })
          if (expanded) visit(node.children, depth + 1)
        }
      }
      visit(nodes, 0)
      return rows
    }

    function normalizePolicyView(input) {
      let policy = null
      let blockedOverride = null
      if (input && typeof input === 'object' && !Array.isArray(input)) {
        if (input.policy && typeof input.policy === 'object') {
          policy = input.policy
          if (Array.isArray(input.blockedTools)) blockedOverride = input.blockedTools
        } else if (input.delegation || input.identity || input.gate) {
          policy = input
        }
      }
      if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return null
      const delegation = policy.delegation && typeof policy.delegation === 'object' ? policy.delegation : {}
      const identity = policy.identity && typeof policy.identity === 'object' ? policy.identity : {}
      const lead = identity.lead && typeof identity.lead === 'object' ? identity.lead : {}
      const gate = policy.gate && typeof policy.gate === 'object' ? policy.gate : {}
      const subagents = policy.subagents && typeof policy.subagents === 'object' ? policy.subagents : {}
      const blockedRaw = blockedOverride !== null ? blockedOverride : delegation.blockedTools
      const blockedTools = Array.isArray(blockedRaw)
        ? blockedRaw.filter((name) => typeof name === 'string' && name.trim() !== '').map((name) => name.trim())
        : DEFAULT_BLOCKED_TOOLS.slice()
      const strictWorkspaces = sortUniquePaths(Array.isArray(delegation.strictWorkspaces) ? delegation.strictWorkspaces : [])
      const charterEnabled = lead.charterEnabled !== undefined
        ? lead.charterEnabled !== false
        : (lead.enabled !== undefined ? lead.enabled !== false : true)
      const toastWarnings = identity.toastWarnings !== undefined
        ? identity.toastWarnings !== false
        : (identity.warningToast !== undefined ? identity.warningToast !== false : true)
      const messageHeaders = normalizeMessageHeaders(identity.messageHeaders)
      const subFeedbackStyle = oneOf(identity.subFeedbackStyle, SUB_FEEDBACK_STYLES, 'request')
      const interactionMode = oneOf(identity.interactionMode, INTERACTION_MODES, 'monitoring')
      const subagentAutonomousTesting = typeof identity.subagentAutonomousTesting === 'boolean'
        ? identity.subagentAutonomousTesting
        : true
      const identityMatrix = normalizeIdentityMatrix(gate.identityMatrix)
      const modelGateRules = normalizeModelGateRules(gate.modelGateRules)
      return {
        strict: delegation.strict === true,
        strictWorkspaces,
        advisorOnly: delegation.advisorOnly === true,
        blockedTools,
        charterEnabled: charterEnabled === true,
        toastWarnings: toastWarnings === true,
        gateEnabled: gate.enabled !== false,
        messageHeaders,
        subFeedbackStyle,
        interactionMode,
        subagentAutonomousTesting,
        subagents: normalizeSubagents(subagents),
        registryRetentionDays: parseRegistryRetentionDays(identity.registryRetentionDays),
        identityMatrix,
        modelGateRules,
      }
    }

    function draftFromView(view) {
      const source = view && typeof view === 'object' ? view : {}
      const headers = normalizeMessageHeaders(source.messageHeaders)
      return {
        strict: source.strict === true,
        advisorOnly: source.advisorOnly === true,
        strictWorkspaces: sortUniquePaths(source.strictWorkspaces),
        charterEnabled: source.charterEnabled !== false,
        toastWarnings: source.toastWarnings !== false,
        gateEnabled: source.gateEnabled !== false,
        mainHeader: headers.main !== false,
        subHeader: headers.sub !== false,
        subFeedbackStyle: oneOf(source.subFeedbackStyle, SUB_FEEDBACK_STYLES, 'request'),
        interactionMode: oneOf(source.interactionMode, INTERACTION_MODES, 'monitoring'),
        subagentAutonomousTesting: source.subagentAutonomousTesting !== false,
        disableAutoProgressCheck: source.subagents ? source.subagents.disableAutoProgressCheck !== false : true,
        disableWaitAgent: source.subagents ? source.subagents.disableWaitAgent !== false : true,
        finishReview: source.subagents ? source.subagents.finishReview !== false : true,
        wrapUpSubagents: source.subagents ? source.subagents.wrapUpSubagents !== false : true,
        registryRetentionDays: parseRegistryRetentionDays(source.registryRetentionDays),
        identityMatrix: normalizeIdentityMatrix(source.identityMatrix),
        modelGateRules: normalizeModelGateRules(source.modelGateRules),
      }
    }

    function cloneDraft(draft) {
      const source = draft && typeof draft === 'object' ? draft : {}
      return {
        strict: source.strict === true,
        advisorOnly: source.advisorOnly === true,
        strictWorkspaces: sortUniquePaths(source.strictWorkspaces),
        charterEnabled: source.charterEnabled !== false,
        toastWarnings: source.toastWarnings !== false,
        gateEnabled: source.gateEnabled !== false,
        mainHeader: source.mainHeader !== false,
        subHeader: source.subHeader !== false,
        subFeedbackStyle: oneOf(source.subFeedbackStyle, SUB_FEEDBACK_STYLES, 'request'),
        interactionMode: oneOf(source.interactionMode, INTERACTION_MODES, 'monitoring'),
        subagentAutonomousTesting: source.subagentAutonomousTesting !== false,
        disableAutoProgressCheck: source.disableAutoProgressCheck !== false,
        disableWaitAgent: source.disableWaitAgent !== false,
        finishReview: source.finishReview !== false,
        wrapUpSubagents: source.wrapUpSubagents !== false,
        registryRetentionDays: (typeof source.registryRetentionDays === 'number' || typeof source.registryRetentionDays === 'string')
          ? source.registryRetentionDays
          : DEFAULT_REGISTRY_RETENTION_DAYS,
        identityMatrix: normalizeIdentityMatrix(source.identityMatrix),
        modelGateRules: cloneModelGateRules(source.modelGateRules),
      }
    }

    function draftSignature(draft) {
      if (!draft) return ''
      const matrix = normalizeIdentityMatrix(draft.identityMatrix)
      const rules = (Array.isArray(draft.modelGateRules) ? draft.modelGateRules : []).map((entry) => {
        const rule = entry && typeof entry === 'object' ? entry : {}
        return [
          typeof rule.provider === 'string' ? rule.provider.trim() : '',
          typeof rule.model === 'string' ? rule.model.trim() : '',
          rule.gated !== false,
        ]
      })
      const interactionMode = oneOf(draft.interactionMode, INTERACTION_MODES, 'monitoring')
      const retention = draft.registryRetentionDays
      return JSON.stringify([
        draft.strict === true,
        draft.advisorOnly === true,
        sortUniquePaths(draft.strictWorkspaces),
        draft.charterEnabled !== false,
        draft.toastWarnings !== false,
        draft.gateEnabled !== false,
        draft.mainHeader !== false,
        draft.subHeader !== false,
        // The feedback presentation is only meaningful in bidirectional mode;
        // while frozen it must not make the form dirty or be submitted.
        interactionMode === 'bidirectional' ? oneOf(draft.subFeedbackStyle, SUB_FEEDBACK_STYLES, 'request') : 'frozen',
        interactionMode,
        draft.subagentAutonomousTesting !== false,
        draft.disableAutoProgressCheck !== false,
        draft.disableWaitAgent !== false,
        draft.finishReview !== false,
        draft.wrapUpSubagents !== false,
        validRegistryRetentionDays(retention) ? parseRegistryRetentionDays(retention) : `invalid:${String(retention)}`,
        IDENTITY_MATRIX_KEYS.map((key) => matrix[key]),
        rules,
      ])
    }

    function buildPolicyPatch(draft) {
      const source = draft && typeof draft === 'object' ? draft : {}
      const identityMatrix = normalizeIdentityMatrix(source.identityMatrix)
      const modelGateRules = validModelGateRules(source.modelGateRules)
      const interactionMode = oneOf(source.interactionMode, INTERACTION_MODES, 'monitoring')
      const identity = {
        lead: { charterEnabled: source.charterEnabled !== false },
        toastWarnings: source.toastWarnings !== false,
        messageHeaders: {
          main: source.mainHeader !== false,
          sub: source.subHeader !== false,
        },
        interactionMode,
        subagentAutonomousTesting: source.subagentAutonomousTesting !== false,
      }
      // Frozen feedback style is never written while monitoring is active:
      // the Host keeps its stored value and no invisible stale choice is sent.
      if (interactionMode === 'bidirectional') {
        identity.subFeedbackStyle = oneOf(source.subFeedbackStyle, SUB_FEEDBACK_STYLES, 'request')
      }
      const retentionSource = source.registryRetentionDays === undefined
        ? DEFAULT_REGISTRY_RETENTION_DAYS
        : source.registryRetentionDays
      if (validRegistryRetentionDays(retentionSource)) {
        identity.registryRetentionDays = parseRegistryRetentionDays(retentionSource)
      }
      return {
        delegation: {
          strict: source.strict === true,
          strictWorkspaces: sortUniquePaths(source.strictWorkspaces),
          advisorOnly: source.advisorOnly === true,
        },
        identity,
        subagents: {
          disableAutoProgressCheck: source.disableAutoProgressCheck !== false,
          disableWaitAgent: source.disableWaitAgent !== false,
          finishReview: source.finishReview !== false,
          wrapUpSubagents: source.wrapUpSubagents !== false,
        },
        gate: {
          enabled: source.gateEnabled !== false,
          identityMatrix,
          modelGateRules,
        },
      }
    }

    function strictHintText(blockedTools, tfn = t, advisorOnly = false) {
      const names = Array.isArray(blockedTools)
        ? blockedTools.filter((name) => typeof name === 'string' && name.trim() !== '').map((name) => name.trim())
        : []
      if (advisorOnly === true) {
        for (const name of ADVISOR_ONLY_TOOLS) if (!names.includes(name)) names.push(name)
      }
      if (names.length === 0) return { blocked: tfn('strictBlockedNone'), tail: tfn('strictHintTail') }
      return {
        blocked: `${tfn('strictBlockedLabel')}${names.join(tfn('listSep'))}`,
        tail: tfn('strictHintTail'),
      }
    }

    // ------------------------------------------------- settings controller

    /**
     * Framework-agnostic state machine for the plugin settings section. Reads
     * GET /agent-identity/settings (falling back to GET /agent-identity/policy)
     * and persists through POST /agent-identity/policy {patch}. Kept free of
     * React so the load/dirty/save transitions are unit-testable.
     */
    function createSettingsController(options = {}) {
      const fetchFn = typeof options.fetchImpl === 'function'
        ? options.fetchImpl
        : (url, init) => fetch(url, init)
      const setT = typeof options.setTimeout === 'function'
        ? options.setTimeout
        : (fn, ms) => setTimeout(fn, ms)
      const clearT = typeof options.clearTimeout === 'function'
        ? options.clearTimeout
        : (id) => clearTimeout(id)
      const requestTimeoutMs = Number.isFinite(options.requestTimeoutMs) ? Number(options.requestTimeoutMs) : REQUEST_TIMEOUT_MS
      const listeners = new Set()
      const activeControllers = new Set()
      let disposed = false
      let started = false
      let snapshot = Object.freeze({
        phase: 'loading',
        error: null,
        saved: null,
        draft: null,
        blockedTools: DEFAULT_BLOCKED_TOOLS.slice(),
        hostWorkspaces: [],
        saveState: 'idle',
        saveError: null,
      })

      function emit() {
        for (const listener of Array.from(listeners)) {
          try { listener() } catch (_) { /* one bad subscriber must not break the rest */ }
        }
      }

      function commit(next) {
        snapshot = Object.freeze(next)
        emit()
      }

      function subscribe(listener) {
        if (typeof listener !== 'function') return () => {}
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }

      function getSnapshot() {
        return snapshot
      }

      function withTimeout(controller) {
        let timerId = null
        const timeout = new Promise((_resolve, reject) => {
          timerId = setT(() => {
            try { controller?.abort?.() } catch (_) {}
            const err = new Error('timeout')
            err.code = 'timeout'
            reject(err)
          }, requestTimeoutMs)
        })
        return {
          timeout,
          settle() { if (timerId !== null) { clearT(timerId); timerId = null } },
        }
      }

      async function requestJson(url, init = {}) {
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        if (controller) activeControllers.add(controller)
        const guard = withTimeout(controller)
        const signal = controller ? controller.signal : undefined
        try {
          const response = await Promise.race([fetchFn(url, { ...init, signal }), guard.timeout])
          let body = null
          try {
            const parsed = await Promise.race([response.json(), guard.timeout])
            if (parsed && typeof parsed === 'object') body = parsed
          } catch (_) { body = null }
          if (!response.ok) {
            const message = body && typeof body.error === 'string' && body.error !== ''
              ? body.error
              : (body && typeof body.message === 'string' && body.message !== ''
                ? body.message
                : `HTTP ${response.status}`)
            const err = new Error(message)
            err.status = response.status
            throw err
          }
          if (body && body.status === 'error') {
            const err = new Error(typeof body.error === 'string' && body.error !== '' ? body.error : 'error')
            throw err
          }
          return body
        } finally {
          guard.settle()
          if (controller) activeControllers.delete(controller)
        }
      }

      function applyLoaded(raw) {
        const view = normalizePolicyView(raw)
        if (!view) throw new Error(t('saveInvalid'))
        if (raw && raw.effective && typeof raw.effective === 'object') {
          const eff = raw.effective
          if (typeof eff.strict === 'boolean') view.strict = eff.strict
          if (typeof eff.advisorOnly === 'boolean') view.advisorOnly = eff.advisorOnly
          if (Array.isArray(eff.strictWorkspaces)) view.strictWorkspaces = sortUniquePaths(eff.strictWorkspaces)
          if (typeof eff.charterEnabled === 'boolean') view.charterEnabled = eff.charterEnabled
          if (typeof eff.toastWarnings === 'boolean') view.toastWarnings = eff.toastWarnings
          if (typeof eff.gateEnabled === 'boolean') view.gateEnabled = eff.gateEnabled
          if (eff.messageHeaders && typeof eff.messageHeaders === 'object') {
            view.messageHeaders = normalizeMessageHeaders(eff.messageHeaders, view.messageHeaders)
          }
          if (typeof eff.subFeedbackStyle === 'string') {
            view.subFeedbackStyle = oneOf(eff.subFeedbackStyle, SUB_FEEDBACK_STYLES, view.subFeedbackStyle)
          }
          if (typeof eff.interactionMode === 'string') {
            view.interactionMode = oneOf(eff.interactionMode, INTERACTION_MODES, view.interactionMode)
          }
          if (typeof eff.subagentAutonomousTesting === 'boolean') {
            view.subagentAutonomousTesting = eff.subagentAutonomousTesting
          }
          if (eff.subagents && typeof eff.subagents === 'object') {
            view.subagents = normalizeSubagents(eff.subagents, view.subagents)
          }
          if (eff.registryRetentionDays !== undefined) {
            view.registryRetentionDays = parseRegistryRetentionDays(eff.registryRetentionDays, view.registryRetentionDays)
          }
          if (eff.identityMatrix && typeof eff.identityMatrix === 'object') {
            view.identityMatrix = normalizeIdentityMatrix(eff.identityMatrix, view.identityMatrix)
          }
          if (Array.isArray(eff.modelGateRules)) {
            view.modelGateRules = normalizeModelGateRules(eff.modelGateRules)
          }
        }
        if (raw && Array.isArray(raw.blockedTools)) {
          const names = raw.blockedTools
            .filter((name) => typeof name === 'string' && name.trim() !== '')
            .map((name) => name.trim())
          if (names.length > 0) view.blockedTools = names
        }
        const draft = draftFromView(view)
        let hostWorkspaces = []
        if (raw && Array.isArray(raw.workspaces)) {
          hostWorkspaces = sortUniquePaths(raw.workspaces.map((item) => (
            typeof item === 'string' ? item : (item && typeof item === 'object' ? (item.path !== undefined ? item.path : item.cwd) : '')
          )))
        }
        return { view, draft, hostWorkspaces }
      }

      async function load() {
        if (disposed) return snapshot
        if (!snapshot.saved) commit({ ...snapshot, phase: 'loading', error: null })
        let raw = null
        try {
          raw = await requestJson(`${BASE}/settings`, {
            method: 'GET',
            headers: { [HEADER]: '1' },
            credentials: 'same-origin',
            cache: 'no-store',
          })
        } catch (error) {
          if (error && error.status === 404) {
            raw = await requestJson(`${BASE}/policy`, {
              method: 'GET',
              headers: { [HEADER]: '1' },
              credentials: 'same-origin',
              cache: 'no-store',
            })
          } else {
            throw error
          }
        }
        if (disposed) return snapshot
        const loaded = applyLoaded(raw)
        commit({
          ...snapshot,
          phase: 'ready',
          error: null,
          saved: loaded.draft,
          draft: loaded.draft,
          blockedTools: loaded.view.blockedTools,
          hostWorkspaces: loaded.hostWorkspaces,
          saveState: 'idle',
          saveError: null,
        })
        return snapshot
      }

      async function loadSafe() {
        try {
          await load()
        } catch (error) {
          if (disposed) return
          commit({ ...snapshot, phase: 'error', error: errorText(error, 'error') })
        }
      }

      function start() {
        if (started || disposed) return
        started = true
        void loadSafe()
      }

      function retry() {
        if (disposed) return
        void loadSafe()
      }

      function updateDraft(mutator) {
        if (disposed || !snapshot.draft) return
        const next = mutator(cloneDraft(snapshot.draft))
        const dirty = draftSignature(next) !== draftSignature(snapshot.saved)
        const saveState = snapshot.saveState === 'saving' ? snapshot.saveState : (dirty ? 'dirty' : 'idle')
        commit({
          ...snapshot,
          draft: next,
          saveState,
          saveError: saveState === 'error' ? snapshot.saveError : null,
        })
      }

      function setChoice(field, value) {
        const allowed = CHOICE_DRAFT_FIELDS[field]
        if (!allowed || typeof value !== 'string' || !allowed.includes(value)) return
        if (field === 'subFeedbackStyle' && snapshot.draft && snapshot.draft.interactionMode !== 'bidirectional') return
        updateDraft((draft) => {
          draft[field] = value
          return draft
        })
      }

      function setField(field, value) {
        if (field === 'registryRetentionDays') {
          updateDraft((draft) => {
            draft.registryRetentionDays = typeof value === 'string' || typeof value === 'number' ? value : ''
            return draft
          })
          return
        }
        if (BOOLEAN_DRAFT_FIELDS.includes(field)) {
          updateDraft((draft) => {
            draft[field] = value === true
            return draft
          })
          return
        }
        if (Object.prototype.hasOwnProperty.call(CHOICE_DRAFT_FIELDS, field)) {
          setChoice(field, value)
        }
      }

      function setMatrixCell(key, value) {
        if (!IDENTITY_MATRIX_KEY_SET.has(key)) return
        updateDraft((draft) => {
          draft.identityMatrix = normalizeIdentityMatrix(draft.identityMatrix)
          draft.identityMatrix[key] = value === true
          return draft
        })
      }

      function addModelRule(rule) {
        const base = rule && typeof rule === 'object' && !Array.isArray(rule) ? rule : {}
        updateDraft((draft) => {
          const rows = Array.isArray(draft.modelGateRules) ? draft.modelGateRules : []
          draft.modelGateRules = [
            ...rows,
            {
              provider: typeof base.provider === 'string' ? base.provider : '',
              model: typeof base.model === 'string' ? base.model : '',
              gated: base.gated !== false,
            },
          ]
          return draft
        })
      }

      function removeModelRule(index) {
        if (!Number.isInteger(index) || index < 0) return
        if (!snapshot.draft || !Array.isArray(snapshot.draft.modelGateRules)) return
        if (index >= snapshot.draft.modelGateRules.length) return
        updateDraft((draft) => {
          draft.modelGateRules = draft.modelGateRules.filter((_rule, rowIndex) => rowIndex !== index)
          return draft
        })
      }

      function setModelRuleField(index, field, value) {
        if (!Number.isInteger(index) || index < 0) return
        if (field !== 'provider' && field !== 'model' && field !== 'gated') return
        if (!snapshot.draft || !Array.isArray(snapshot.draft.modelGateRules)) return
        if (index >= snapshot.draft.modelGateRules.length) return
        updateDraft((draft) => {
          const row = draft.modelGateRules[index]
          if (!row) return draft
          if (field === 'gated') row.gated = value === true
          else row[field] = typeof value === 'string' ? value : String(value ?? '')
          return draft
        })
      }

      function toggleNodeWorkspaces(workspaces) {
        updateDraft((draft) => {
          draft.strictWorkspaces = toggleWorkspaceGroup(draft.strictWorkspaces, workspaces)
          return draft
        })
      }

      function setStrictWorkspaces(list) {
        updateDraft((draft) => {
          draft.strictWorkspaces = sortUniquePaths(list)
          return draft
        })
      }

      function reset() {
        if (disposed || !snapshot.saved) return
        commit({ ...snapshot, draft: cloneDraft(snapshot.saved), saveState: 'idle', saveError: null })
      }

      async function save() {
        if (disposed || !snapshot.draft || !snapshot.saved) return { ok: false, error: 'not-ready' }
        if (snapshot.saveState === 'saving') return { ok: false, error: 'busy' }
        const invalidRows = invalidModelRuleIndices(snapshot.draft.modelGateRules)
        if (invalidRows.length > 0) {
          return { ok: false, error: 'invalid-model-rules', invalidRows }
        }
        if (!validRegistryRetentionDays(snapshot.draft.registryRetentionDays)) {
          return { ok: false, error: 'invalid-retention-days' }
        }
        if (draftSignature(snapshot.draft) === draftSignature(snapshot.saved)) return { ok: true, noop: true }
        const patch = buildPolicyPatch(snapshot.draft)
        commit({ ...snapshot, saveState: 'saving', saveError: null })
        try {
          const raw = await requestJson(`${BASE}/policy`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', [HEADER]: '1' },
            credentials: 'same-origin',
            body: JSON.stringify({ patch }),
          })
          if (disposed) return { ok: false, error: 'disposed' }
          if (!raw || raw.ok !== true) {
            const message = raw && typeof raw.error === 'string' && raw.error !== '' ? raw.error : t('saveInvalid')
            throw new Error(message)
          }
          const view = normalizePolicyView(raw)
          if (!view) throw new Error(t('saveInvalid'))
          const saved = draftFromView(view)
          commit({
            ...snapshot,
            phase: 'ready',
            error: null,
            saved,
            draft: cloneDraft(saved),
            blockedTools: view.blockedTools,
            saveState: 'saved',
            saveError: null,
          })
          try {
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
              window.dispatchEvent(new CustomEvent('agent-identity:policy-changed', { detail: { patch } }))
            }
          } catch (_) { /* event broadcast is best-effort */ }
          return { ok: true, policy: view }
        } catch (error) {
          if (disposed) return { ok: false, error: 'disposed' }
          const message = errorText(error, 'error')
          commit({ ...snapshot, saveState: 'error', saveError: message })
          return { ok: false, error: message }
        }
      }

      function dispose() {
        if (disposed) return
        disposed = true
        for (const controller of activeControllers) {
          try { controller.abort() } catch (_) {}
        }
        activeControllers.clear()
        listeners.clear()
      }

      return {
        start,
        retry,
        load,
        setField,
        setChoice,
        setMatrixCell,
        addModelRule,
        removeModelRule,
        setModelRuleField,
        toggleNodeWorkspaces,
        setStrictWorkspaces,
        reset,
        save,
        subscribe,
        getSnapshot,
        dispose,
      }
    }

    // ------------------------------------------------------------- styles

    function ensureStyle() {
      if (typeof document === 'undefined' || !document.head) return
      if (document.getElementById(STYLE_ID) !== null) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = `
.dsh-ai-root {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  height: 22px;
  font-family: inherit;
  font-size: 12px;
  font-weight: 400;
  line-height: 22px;
  color: var(--dsw-alias-label-tertiary, var(--dsh-color-text-tertiary, #848892));
  white-space: nowrap;
  vertical-align: middle;
}
.dsh-ai-track {
  display: inline-flex;
  align-items: center;
  gap: 0;
  height: 22px;
  padding: 0;
  border-radius: 0;
  background: transparent;
  flex: none;
}
.dsh-ai-seg {
  appearance: none;
  -webkit-appearance: none;
  box-sizing: border-box;
  height: 22px;
  margin: 0;
  padding: 0 4px;
  border: 0;
  border-radius: var(--dsw-radius-xs, 4px);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  font-weight: 400;
  line-height: 22px;
  opacity: 0.72;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease, opacity 140ms ease;
}
.dsh-ai-seg:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary, var(--dsh-color-text-primary, #111827));
  opacity: 1;
}
.dsh-ai-seg[data-active="true"] {
  color: var(--dsw-alias-label-primary, var(--dsh-color-text-primary, #111827));
  font-weight: 500;
  opacity: 1;
  box-shadow: none;
}
.dsh-ai-seg:focus-visible,
.dsh-ai-badge:focus-visible,
.dsh-ai-pop-action:focus-visible,
.dsh-ai-toast-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe));
  outline-offset: 1px;
}
.dsh-ai-seg:disabled {
  opacity: 0.45;
  cursor: default;
}
.dsh-ai-badge {
  appearance: none;
  -webkit-appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  box-sizing: border-box;
  height: 22px;
  margin: 0;
  padding: 0 4px;
  border: 0;
  border-radius: var(--dsw-radius-xs, 4px);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  font-weight: 400;
  line-height: 22px;
  opacity: 0.85;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease, opacity 140ms ease;
}
.dsh-ai-badge::before {
  content: '';
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.65;
  flex: none;
}
.dsh-ai-badge:hover:not(:disabled) {
  background: var(--dsw-alias-fill-tsp-secondary, transparent);
  color: var(--dsw-alias-label-secondary, #646871);
  opacity: 1;
}
.dsh-ai-badge:disabled {
  opacity: 0.45;
  cursor: default;
}
.dsh-ai-badge[data-badge="manual"] {
  color: var(--dsw-alias-label-secondary, #646871);
  border-color: transparent;
  background: transparent;
  opacity: 0.95;
}
.dsh-ai-badge[data-badge="global"] {
  color: var(--dsw-alias-label-secondary, #646871);
  border-color: transparent;
  background: transparent;
  opacity: 0.95;
}
.dsh-ai-badge[data-badge="error"] {
  color: var(--dsw-alias-state-error-primary, #d93025);
  border-color: transparent;
}
.dsh-ai-pop {
  position: fixed;
  z-index: 1300;
  box-sizing: border-box;
  width: 300px;
  max-width: calc(100vw - 16px);
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base, #ffffff));
  color: var(--dsw-alias-label-primary, #111827);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.18);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  text-align: left;
  white-space: normal;
}
.dsh-ai-pop-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
  font-size: 12px;
  font-weight: 600;
}
.dsh-ai-pop-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #6b7280);
}
.dsh-ai-pop-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  padding: 2px 0;
}
.dsh-ai-pop-label {
  flex: none;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
.dsh-ai-pop-value {
  min-width: 0;
  text-align: right;
  word-break: break-word;
  color: var(--dsw-alias-label-primary, #111827);
}
.dsh-ai-pop-sep {
  height: 1px;
  margin: 8px 0;
  background: var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.2));
}
.dsh-ai-pop-note {
  margin-bottom: 6px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  font-size: 11px;
  line-height: 16px;
}
.dsh-ai-pop-action {
  appearance: none;
  -webkit-appearance: none;
  box-sizing: border-box;
  width: 100%;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-primary, #111827);
  font: inherit;
  font-size: 12px;
  line-height: 16px;
  cursor: pointer;
}
.dsh-ai-pop-action:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
}
.dsh-ai-pop-action:disabled {
  opacity: 0.5;
  cursor: default;
}
.dsh-ai-toast {
  position: fixed;
  right: 16px;
  bottom: 16px;
  z-index: 1310;
  box-sizing: border-box;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: max-content;
  max-width: min(400px, calc(100vw - 32px));
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  border-left-width: 3px;
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base, #ffffff));
  color: var(--dsw-alias-label-primary, #111827);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.18);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  white-space: normal;
}
.dsh-ai-toast[data-toast-kind="warning"] {
  border-left-color: var(--dsw-alias-state-warn-label, #d99a2b);
}
.dsh-ai-toast[data-toast-kind="error"] {
  border-left-color: var(--dsw-alias-state-error-primary, #d93025);
}
.dsh-ai-toast-main {
  min-width: 0;
  flex: 1;
}
.dsh-ai-toast-title {
  font-weight: 600;
}
.dsh-ai-toast-body {
  margin-top: 2px;
  color: var(--dsw-alias-label-secondary, #6b7280);
  word-break: break-word;
}
.dsh-ai-toast-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
}
.dsh-ai-toast-btn {
  appearance: none;
  -webkit-appearance: none;
  height: 24px;
  margin: 0;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 11px;
  line-height: 16px;
  white-space: nowrap;
  cursor: pointer;
}
.dsh-ai-toast-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
}
.dsh-ai-toast-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.dsh-ai-toast-btn.is-primary {
  color: var(--dsw-alias-state-business-primary, #3b6cff);
  border-color: color-mix(in srgb, currentColor 45%, transparent);
}
@media (max-width: 720px) {
  .dsh-ai-seg { padding: 0 3px; }
  .dsh-ai-badge { padding: 0 3px; }
}
@media (max-width: 520px) {
  .dsh-ai-seg { padding: 0 3px; }
  .dsh-ai-badge { gap: 3px; }
  .dsh-ai-toast { right: 8px; bottom: 8px; max-width: calc(100vw - 16px); }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-ai-seg, .dsh-ai-badge { transition: none; }
}
.dsh-ai-set {
  display: flex;
  flex-direction: column;
  gap: 16px;
  box-sizing: border-box;
  width: 100%;
  max-width: 820px;
  padding: 4px 0 24px;
  color: var(--dsw-alias-label-primary, #111827);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
}
.dsh-ai-set-head { display: flex; flex-direction: column; gap: 6px; }
.dsh-ai-set-title { margin: 0; font-size: 18px; font-weight: 600; line-height: 26px; }
.dsh-ai-set-intro {
  margin: 0;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  font-size: 12px;
  line-height: 18px;
}
.dsh-ai-set-card {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 14px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-alias-bg-layer-1, transparent);
}
.dsh-ai-set-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 8px 0;
}
.dsh-ai-set-row + .dsh-ai-set-row {
  border-top: 1px solid color-mix(in srgb, var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25)) 55%, transparent);
}
.dsh-ai-set-row-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.dsh-ai-set-row-title { font-size: 13px; font-weight: 600; color: inherit; }
.dsh-ai-set-row-desc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
.dsh-ai-set-row-ctrl { display: flex; flex: none; align-items: center; padding-top: 1px; }
.dsh-ai-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  width: 36px;
  height: 20px;
  margin: 0;
  padding: 2px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.16));
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.dsh-ai-switch[data-on="true"] {
  border-color: transparent;
  background: var(--dsw-alias-state-business-primary, #3370ff);
}
.dsh-ai-switch-knob {
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
  transform: translateX(0);
  transition: transform 140ms ease;
}
.dsh-ai-switch[data-on="true"] .dsh-ai-switch-knob { transform: translateX(16px); }
.dsh-ai-switch:focus-visible,
.dsh-ai-set-select:focus-visible,
.dsh-ai-set-btn:focus-visible,
.dsh-ai-set-mini:focus-visible,
.dsh-ai-set-caret-btn:focus-visible,
.dsh-ai-set-search:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe));
  outline-offset: 1px;
}
.dsh-ai-switch:disabled { opacity: 0.5; cursor: default; }
.dsh-ai-set-row.is-choice { flex-wrap: wrap; }
.dsh-ai-set-row.is-choice .dsh-ai-set-row-text { flex: 1 1 240px; }
.dsh-ai-set-choice-group {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: 6px;
  max-width: 58%;
  padding-top: 1px;
}
.dsh-ai-choice {
  appearance: none;
  -webkit-appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  box-sizing: border-box;
  height: 28px;
  margin: 0;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #4b5563);
  font: inherit;
  font-size: 12px;
  line-height: 16px;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-ai-choice:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.08)); }
.dsh-ai-choice[data-on="true"] {
  border-color: var(--dsw-alias-state-business-primary, #3370ff);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3370ff) 12%, transparent);
  color: var(--dsw-alias-label-primary, #111827);
  font-weight: 600;
}
.dsh-ai-choice-dot {
  flex: none;
  width: 8px;
  height: 8px;
  box-sizing: border-box;
  border: 1px solid currentColor;
  border-radius: 50%;
}
.dsh-ai-choice[data-on="true"] .dsh-ai-choice-dot {
  border-color: var(--dsw-alias-state-business-primary, #3370ff);
  background: var(--dsw-alias-state-business-primary, #3370ff);
}
.dsh-ai-choice:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe));
  outline-offset: 1px;
}
.dsh-ai-choice:disabled { opacity: 0.5; cursor: default; }
.dsh-ai-set-sub {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 2px 0 8px;
  padding: 12px;
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.06));
}
.dsh-ai-set-field-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, #4b5563);
}
.dsh-ai-set-work-row {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  flex-wrap: wrap;
}
.dsh-ai-set-select-wrap { flex: 0 0 auto; min-width: 200px; max-width: 100%; }
.dsh-ai-set-select {
  appearance: none;
  -webkit-appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  box-sizing: border-box;
  min-width: 220px;
  max-width: 100%;
  height: 32px;
  margin: 0;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base, #ffffff));
  color: inherit;
  font: inherit;
  font-size: 12px;
  line-height: 16px;
  cursor: pointer;
}
.dsh-ai-set-select:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.08)); }
.dsh-ai-set-select-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ai-set-caret { flex: none; color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 11px; }
.dsh-ai-set-hint {
  display: flex;
  flex: 1 1 260px;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding-top: 5px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
.dsh-ai-set-hint-blocked {
  color: var(--dsw-alias-label-secondary, #4b5563);
  font-weight: 500;
  word-break: break-word;
}
.dsh-ai-set-hint-tail { color: var(--dsw-alias-label-tertiary, #6b7280); }
.dsh-ai-set-note {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  padding: 2px 0 6px;
}
.dsh-ai-set-note.is-error { color: var(--dsw-alias-state-error-primary, #d93025); }
.dsh-ai-set-gate-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 2px 0 8px;
  padding: 12px;
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.06));
}
.dsh-ai-matrix-grid { display: flex; flex-direction: column; }
.dsh-ai-matrix-head,
.dsh-ai-matrix-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 96px 96px;
  align-items: center;
  gap: 8px;
}
.dsh-ai-matrix-head {
  padding: 0 0 4px;
  border-bottom: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  font-size: 11px;
  font-weight: 600;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
.dsh-ai-matrix-col-head { text-align: center; }
.dsh-ai-matrix-row { padding: 4px 0; }
.dsh-ai-matrix-row + .dsh-ai-matrix-row {
  border-top: 1px solid color-mix(in srgb, var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25)) 45%, transparent);
}
.dsh-ai-matrix-label {
  min-width: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, #4b5563);
}
.dsh-ai-matrix-cell { display: flex; justify-content: center; }
.dsh-ai-rules-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.dsh-ai-rules-head-text { display: flex; flex: 1 1 280px; flex-direction: column; gap: 2px; min-width: 0; }
.dsh-ai-rules-list { display: flex; flex-direction: column; }
.dsh-ai-rule-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 6px 0;
}
.dsh-ai-rule-row + .dsh-ai-rule-row {
  border-top: 1px solid color-mix(in srgb, var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25)) 45%, transparent);
}
.dsh-ai-rule-input {
  flex: 1 1 150px;
  min-width: 0;
  box-sizing: border-box;
  height: 30px;
  margin: 0;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base, #ffffff));
  color: inherit;
  font: inherit;
  font-size: 12px;
  line-height: 16px;
}
.dsh-ai-rule-input:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe));
  outline-offset: 1px;
}
.dsh-ai-rule-input:disabled { opacity: 0.5; cursor: default; }
.dsh-ai-rule-input[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary, #d93025);
}
.dsh-ai-retention-input {
  flex: 0 0 96px;
  width: 96px;
}
.dsh-ai-rule-gated {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, #4b5563);
  white-space: nowrap;
}
.dsh-ai-set-btn.is-danger {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 35%, transparent);
  color: var(--dsw-alias-state-error-primary, #d93025);
}
.dsh-ai-set-btn.is-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 8%, transparent);
}
.dsh-ai-set-status { color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 12px; padding: 8px 0; }
.dsh-ai-set-error {
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 45%, transparent);
  border-radius: var(--dsw-radius-md, 8px);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 8%, transparent);
  color: var(--dsw-alias-state-error-primary, #d93025);
  font-size: 12px;
  line-height: 18px;
  word-break: break-word;
}
.dsh-ai-set-btn {
  appearance: none;
  -webkit-appearance: none;
  height: 30px;
  margin: 0;
  padding: 0 12px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  line-height: 16px;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-ai-set-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12)); }
.dsh-ai-set-btn:disabled { opacity: 0.5; cursor: default; }
.dsh-ai-set-btn.is-primary {
  border-color: transparent;
  background: var(--dsw-alias-state-business-primary, #3370ff);
  color: #fff;
}
.dsh-ai-set-btn.is-primary:hover:not(:disabled) {
  background: var(--dsw-alias-state-business-primary, #3370ff);
  filter: brightness(1.05);
}
.dsh-ai-set-footer { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsh-ai-set-save-status { font-size: 12px; color: var(--dsw-alias-label-tertiary, #6b7280); }
.dsh-ai-set-save-status.is-error { color: var(--dsw-alias-state-error-primary, #d93025); }
.dsh-ai-set-menu {
  position: fixed;
  z-index: 1320;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  min-height: 160px;
  max-width: calc(100vw - 24px);
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base, #ffffff));
  color: var(--dsw-alias-label-primary, #111827);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.18);
  overflow: hidden;
}
.dsh-ai-set-menu-head {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
  padding: 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.2));
}
.dsh-ai-set-search {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-base, #ffffff);
  color: inherit;
  font: inherit;
  font-size: 12px;
}
.dsh-ai-set-mini {
  appearance: none;
  -webkit-appearance: none;
  height: 28px;
  margin: 0;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-ai-set-mini:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.1)); }
.dsh-ai-set-tree {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 4px;
}
.dsh-ai-set-tree-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 26px;
  padding-right: 6px;
  border-radius: var(--dsw-radius-sm, 6px);
}
.dsh-ai-set-tree-row:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.08)); }
.dsh-ai-set-caret-btn {
  appearance: none;
  -webkit-appearance: none;
  flex: none;
  width: 18px;
  height: 20px;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.dsh-ai-set-caret-spacer { flex: none; width: 18px; height: 20px; }
.dsh-ai-set-tree-label {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 6px;
  min-width: 0;
  cursor: pointer;
}
.dsh-ai-set-check {
  flex: none;
  width: 14px;
  height: 14px;
  margin: 0;
  accent-color: var(--dsw-alias-state-business-primary, #3370ff);
  cursor: pointer;
}
.dsh-ai-set-tree-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary, #111827);
}
.dsh-ai-set-tree-tag {
  flex: none;
  padding: 0 4px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  border-radius: 999px;
  font-size: 10px;
  line-height: 14px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
@media (max-width: 720px) {
  .dsh-ai-set-work-row { flex-direction: column; gap: 8px; }
  .dsh-ai-set-hint { padding-top: 0; }
  .dsh-ai-set-select { width: 100%; }
  .dsh-ai-set-card { padding: 6px 10px; }
  .dsh-ai-set-row.is-choice { flex-direction: column; gap: 8px; }
  .dsh-ai-set-choice-group { max-width: 100%; justify-content: flex-start; }
  .dsh-ai-matrix-head,
  .dsh-ai-matrix-row { grid-template-columns: minmax(0, 1fr) 78px 78px; gap: 6px; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-ai-switch, .dsh-ai-switch-knob { transition: none; }
}
`
      document.head.appendChild(style)
    }

    // ------------------------------------------------------------ component

    function useStoreSnapshot(controller) {
      const subscribe = React.useCallback((cb) => controller.subscribe(cb), [controller])
      const getSnapshot = React.useCallback(() => controller.getSnapshot(), [controller])
      if (typeof React.useSyncExternalStore === 'function') {
        return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      }
      const [value, setValue] = React.useState(getSnapshot)
      React.useEffect(() => {
        setValue(getSnapshot())
        return subscribe(() => setValue(getSnapshot()))
      }, [controller, subscribe, getSnapshot])
      return value
    }

    function IdentitySwitch(props) {
      const sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : ''
      const controller = React.useMemo(() => createIdentityController({ sessionId }), [sessionId])

      React.useEffect(() => {
        controller.start()
        return () => controller.dispose()
      }, [controller])

      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onChanged = () => { void controller.refresh() }
        const onPolicyChanged = () => { void controller.refreshPolicy() }
        const onVisible = () => {
          if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void controller.refresh()
        }
        window.addEventListener('agent-identity:changed', onChanged)
        window.addEventListener('dsh-agent-identity:changed', onChanged)
        window.addEventListener('agent-identity:policy-changed', onPolicyChanged)
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisible)
        }
        return () => {
          window.removeEventListener('agent-identity:changed', onChanged)
          window.removeEventListener('dsh-agent-identity:changed', onChanged)
          window.removeEventListener('agent-identity:policy-changed', onPolicyChanged)
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisible)
          }
        }
      }, [controller])

      ensureStyle()
      const snap = useStoreSnapshot(controller)
      const [tipOpen, setTipOpen] = React.useState(false)
      const [tipPos, setTipPos] = React.useState(() => ({ left: 8, top: 8 }))
      const rootRef = React.useRef(null)
      const badgeRef = React.useRef(null)
      const popRef = React.useRef(null)
      const openTimer = React.useRef(null)
      const closeTimer = React.useRef(null)

      const clearOpenTimer = () => {
        if (openTimer.current !== null) {
          clearTimeout(openTimer.current)
          openTimer.current = null
        }
      }
      const clearCloseTimer = () => {
        if (closeTimer.current !== null) {
          clearTimeout(closeTimer.current)
          closeTimer.current = null
        }
      }
      React.useEffect(() => () => {
        clearOpenTimer()
        clearCloseTimer()
      }, [])

      function placeTip() {
        const el = badgeRef.current
        if (!el || typeof el.getBoundingClientRect !== 'function') return
        const rect = el.getBoundingClientRect()
        const vw = (typeof window !== 'undefined' && window.innerWidth) || 1024
        const vh = (typeof window !== 'undefined' && window.innerHeight) || 768
        const width = Math.min(300, Math.max(160, vw - 16))
        let left = rect.right - width
        left = Math.max(8, Math.min(left, vw - width - 8))
        let top = rect.bottom + 8
        const estimatedHeight = 230
        if (top + estimatedHeight > vh - 8 && rect.top - 8 - estimatedHeight > 8) {
          top = rect.top - 8 - estimatedHeight
        }
        setTipPos({ left, top })
      }

      function openTip() {
        clearCloseTimer()
        placeTip()
        setTipOpen(true)
      }

      function scheduleOpenTip() {
        clearCloseTimer()
        if (openTimer.current !== null) return
        openTimer.current = setTimeout(() => {
          openTimer.current = null
          placeTip()
          setTipOpen(true)
        }, HOVER_OPEN_MS)
      }

      function scheduleCloseTip() {
        clearOpenTimer()
        if (closeTimer.current !== null) return
        closeTimer.current = setTimeout(() => {
          closeTimer.current = null
          setTipOpen(false)
        }, HOVER_CLOSE_MS)
      }

      React.useEffect(() => {
        if (!tipOpen || typeof document === 'undefined') return undefined
        if (typeof document.addEventListener !== 'function') return undefined
        const onDown = (event) => {
          const target = event && event.target
          if (rootRef.current && typeof rootRef.current.contains === 'function' && rootRef.current.contains(target)) return
          if (popRef.current && typeof popRef.current.contains === 'function' && popRef.current.contains(target)) return
          setTipOpen(false)
        }
        const onKey = (event) => {
          if (event && event.key === 'Escape') {
            setTipOpen(false)
            try { if (badgeRef.current && typeof badgeRef.current.focus === 'function') badgeRef.current.focus() } catch (_) {}
          }
        }
        const onResize = () => placeTip()
        document.addEventListener('pointerdown', onDown, true)
        document.addEventListener('keydown', onKey)
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', onResize)
        }
        return () => {
          document.removeEventListener('pointerdown', onDown, true)
          document.removeEventListener('keydown', onKey)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('resize', onResize)
          }
        }
      }, [tipOpen])

      const data = snap.data
      const role = data ? data.effective.role : 'unknown'
      const badge = data ? data.badge : null
      const busy = snap.pendingRole !== null || snap.pendingClear === true
      const loading = snap.phase === 'loading' && !data
      const failed = snap.phase === 'error' && !data
      const lockedByGlobal = badge === 'global'
      const controlsDisabled = !data || busy || lockedByGlobal

      const chooseRole = (nextRole) => {
        if (controlsDisabled) return
        if (role === nextRole) return
        clearOpenTimer()
        clearCloseTimer()
        setTipOpen(false)
        void controller.setRole(nextRole)
      }

      const segment = (value, label) => {
        const active = role === value
        return h('button', {
          key: value,
          type: 'button',
          className: 'dsh-ai-seg',
          'data-value': value,
          'data-active': active ? 'true' : 'false',
          'data-pending': snap.pendingRole === value ? 'true' : 'false',
          'aria-pressed': active,
          disabled: controlsDisabled,
          title: lockedByGlobal ? t('restoreGlobalNote') : undefined,
          onClick: () => chooseRole(value),
        }, label)
      }

      let badgeText
      let badgeState
      if (failed) {
        badgeText = t('errorTitle')
        badgeState = 'error'
      } else if (loading) {
        badgeText = t('loadingShort')
        badgeState = 'loading'
      } else if (data) {
        badgeText = badgeLabel(badge)
        badgeState = badge || 'auto'
      } else {
        badgeText = t('badgeUnknown')
        badgeState = 'unknown'
      }

      const badgeTitle = failed
        ? `${t('errorTitle')}: ${snap.error || t('errorUnavailable')}`
        : (data
          ? `${t(basisKey(data))} · ${t('restoreAuto')}`
          : t('loading'))

      const badgeButton = h('button', {
        key: 'badge',
        ref: badgeRef,
        type: 'button',
        className: 'dsh-ai-badge',
        'data-badge': badgeState,
        disabled: loading,
        'aria-haspopup': data ? 'dialog' : undefined,
        'aria-expanded': data ? tipOpen : undefined,
        'aria-label': failed
          ? badgeTitle
          : (data ? t('badgeAria', { badge: badgeLabel(badge) }) : t('loading')),
        title: badgeTitle,
        // Keep mouse clicks from focusing the button first: onFocus opens the
        // popover, so the click that follows would immediately toggle it shut.
        // Keyboard focus (Tab) and hover still open it; mouse clicks toggle.
        onMouseDown: (event) => {
          if (event && event.button === 0 && typeof event.preventDefault === 'function') event.preventDefault()
        },
        onClick: () => {
          if (failed) { void controller.refresh(); return }
          if (!data) return
          clearOpenTimer()
          clearCloseTimer()
          if (tipOpen) {
            setTipOpen(false)
          } else {
            placeTip()
            setTipOpen(true)
          }
        },
        onMouseEnter: () => { if (data) scheduleOpenTip() },
        onMouseLeave: () => { scheduleCloseTip() },
        onFocus: () => { if (data) openTip() },
        onBlur: () => { scheduleCloseTip() },
      }, badgeText)

      let popNode = null
      if (tipOpen && data) {
        const rows = buildDetailRows(data)
        const restore = restoreAvailability(badge)
        popNode = h('div', {
          ref: popRef,
          className: 'dsh-ai-pop',
          role: 'dialog',
          'aria-label': t('rowBasis'),
          style: { left: `${tipPos.left}px`, top: `${tipPos.top}px` },
          onMouseEnter: clearCloseTimer,
          onMouseLeave: scheduleCloseTip,
        },
        h('div', { className: 'dsh-ai-pop-title' },
          h('span', null, t('rowBasis')),
          h('span', { className: 'dsh-ai-pop-badge', 'data-badge': badge }, badgeLabel(badge)),
        ),
        rows.map((row) => h('div', { key: row.key, className: 'dsh-ai-pop-row', 'data-row': row.key },
          h('span', { className: 'dsh-ai-pop-label' }, row.label),
          h('span', { className: 'dsh-ai-pop-value' }, row.value),
        )),
        h('div', { className: 'dsh-ai-pop-sep' }),
        restore.note ? h('div', { className: 'dsh-ai-pop-note' }, restore.note) : null,
        h('button', {
          type: 'button',
          className: 'dsh-ai-pop-action',
          'data-action': 'restore-auto',
          disabled: !restore.enabled || busy,
          onClick: () => {
            if (!restore.enabled || busy) return
            setTipOpen(false)
            void controller.restoreAuto()
          },
        }, snap.pendingClear ? t('restoreBusy') : t('restoreAuto')),
        )
      }

      const body = h('div', {
        ref: rootRef,
        className: 'dsh-ai-root',
        'data-dsh-agent-identity': '',
        'data-role': data ? role : (failed ? 'error' : 'loading'),
        'data-badge': badgeState,
        onKeyDown: (event) => {
          if (event && event.key === 'Escape' && tipOpen) setTipOpen(false)
        },
      },
      h('div', {
        className: 'dsh-ai-track',
        role: 'group',
        'aria-label': t('groupLabel'),
        'aria-busy': busy ? 'true' : 'false',
        'data-role': role,
      },
      segment('main', t('main')),
      segment('sub', t('sub')),
      ),
      badgeButton,
      )

      const portalHost = typeof document !== 'undefined' && document.body ? document.body : null
      const popOverlay = popNode
        ? (createPortal && portalHost ? createPortal(popNode, portalHost) : popNode)
        : null

      let toastOverlay = null
      if (snap.toast) {
        const toast = snap.toast
        const text = toastText(toast)
        const toastNode = h('div', {
          className: 'dsh-ai-toast',
          'data-toast-kind': toast.kind,
          role: 'alert',
          'aria-live': 'assertive',
        },
        h('div', { className: 'dsh-ai-toast-main' },
          h('div', { className: 'dsh-ai-toast-title' }, text.title),
          text.body ? h('div', { className: 'dsh-ai-toast-body' }, text.body) : null,
        ),
        h('div', { className: 'dsh-ai-toast-actions' },
          toast.kind === 'warning'
            ? h('button', {
              type: 'button',
              className: 'dsh-ai-toast-btn is-primary',
              'data-action': 'toast-restore-auto',
              disabled: snap.pendingClear || snap.pendingRole !== null,
              onClick: () => { void controller.restoreAuto() },
            }, snap.pendingClear ? t('restoreBusy') : t('restoreAuto'))
            : null,
          h('button', {
            type: 'button',
            className: 'dsh-ai-toast-btn',
            'data-action': 'toast-dismiss',
            onClick: () => controller.dismissToast(),
          }, t('dismiss')),
        ),
        )
        toastOverlay = createPortal && portalHost ? createPortal(toastNode, portalHost) : toastNode
      }

      return h(React.Fragment, null, body, popOverlay, toastOverlay)
    }

    function AgentIdentitySettings(props) {
      ensureStyle()
      const section = props && typeof props.section === 'string' ? props.section : 'all'
      const sectionMeta = SETTINGS_SECTIONS.find((entry) => entry.key === section) || null
      const showSection = (key) => section === 'all' || section === key
      const controller = React.useMemo(() => createSettingsController(), [])
      React.useEffect(() => {
        controller.start()
        return () => controller.dispose()
      }, [controller])
      const snap = useStoreSnapshot(controller)

      // Standard slot props from DSH: useWorkspaces -> WorkspaceSnapshot.items[].path,
      // useSessions -> SessionListState.byId[].cwd (supplementary candidates).
      const wsSnapshot = props && typeof props.useWorkspaces === 'function' ? props.useWorkspaces((value) => value) : null
      const sessionsSnapshot = props && typeof props.useSessions === 'function' ? props.useSessions((value) => value) : null
      const propPaths = React.useMemo(
        () => collectWorkspacePaths(wsSnapshot, sessionsSnapshot),
        [wsSnapshot, sessionsSnapshot],
      )
      const draft = snap.draft
      const selectedSet = React.useMemo(
        () => new Set(draft ? draft.strictWorkspaces : []),
        [draft],
      )
      const allPaths = React.useMemo(() => sortUniquePaths([
        ...((snap.hostWorkspaces && snap.hostWorkspaces.length > 0) ? snap.hostWorkspaces : []),
        ...propPaths,
        ...(draft ? draft.strictWorkspaces : []),
      ]), [snap.hostWorkspaces, propPaths, draft])
      const tree = React.useMemo(() => buildWorkspaceTree(allPaths), [allPaths])
      const [menuOpen, setMenuOpen] = React.useState(false)
      const [filter, setFilter] = React.useState('')
      const [collapsed, setCollapsed] = React.useState(() => new Set())
      const [menuPos, setMenuPos] = React.useState(() => ({ left: 12, top: 12, width: 420, maxHeight: 360 }))
      const triggerRef = React.useRef(null)
      const menuRef = React.useRef(null)
      const filteredTree = React.useMemo(
        () => filterWorkspaceTree(tree, typeof filter === 'string' ? filter : ''),
        [tree, filter],
      )
      const rows = React.useMemo(
        () => flattenWorkspaceTree(filteredTree, { collapsed, query: typeof filter === 'string' ? filter : '' }),
        [filteredTree, collapsed, filter],
      )

      function placeMenu() {
        const el = triggerRef.current
        if (!el || typeof el.getBoundingClientRect !== 'function') return
        const rect = el.getBoundingClientRect()
        const vw = (typeof window !== 'undefined' && window.innerWidth) || 1024
        const vh = (typeof window !== 'undefined' && window.innerHeight) || 768
        const width = Math.min(520, Math.max(260, vw - 24))
        const left = Math.max(12, Math.min(rect.left, vw - width - 12))
        const top = Math.max(12, Math.min(rect.bottom + 6, vh - 140))
        const maxHeight = Math.max(160, Math.min(380, vh - top - 12))
        setMenuPos({ left, top, width, maxHeight })
      }

      React.useEffect(() => {
        if (!menuOpen || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onDown = (event) => {
          const target = event && event.target
          if (triggerRef.current && typeof triggerRef.current.contains === 'function' && triggerRef.current.contains(target)) return
          if (menuRef.current && typeof menuRef.current.contains === 'function' && menuRef.current.contains(target)) return
          setMenuOpen(false)
        }
        const onKey = (event) => {
          if (event && event.key === 'Escape') {
            setMenuOpen(false)
            try { if (triggerRef.current && typeof triggerRef.current.focus === 'function') triggerRef.current.focus() } catch (_) {}
          }
        }
        const onResize = () => placeMenu()
        document.addEventListener('pointerdown', onDown, true)
        document.addEventListener('keydown', onKey)
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', onResize)
        }
        return () => {
          document.removeEventListener('pointerdown', onDown, true)
          document.removeEventListener('keydown', onKey)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('resize', onResize)
          }
        }
      }, [menuOpen])

      const busy = snap.saveState === 'saving'
      const dirty = !!(draft && snap.saved && draftSignature(draft) !== draftSignature(snap.saved))
      const invalidRuleIndexes = draft ? invalidModelRuleIndices(draft.modelGateRules) : []
      const portalHost = typeof document !== 'undefined' && document.body ? document.body : null

      const toggleCollapse = (path) => {
        const next = new Set(collapsed)
        if (next.has(path)) next.delete(path)
        else next.add(path)
        setCollapsed(next)
      }

      const toggleMenu = () => {
        if (menuOpen) setMenuOpen(false)
        else {
          placeMenu()
          setMenuOpen(true)
        }
      }

      const applyAll = (selectAll) => {
        controller.setStrictWorkspaces(selectAll ? allPaths : [])
      }

      const switchButton = (setting, on, onToggle, ariaLabel, extraDisabled = false) => h('button', {
        type: 'button',
        role: 'switch',
        className: 'dsh-ai-switch',
        'data-setting': setting,
        'data-on': on ? 'true' : 'false',
        'aria-checked': on ? 'true' : 'false',
        'aria-label': ariaLabel || setting,
        disabled: busy || extraDisabled === true,
        onClick: onToggle,
      }, h('span', { className: 'dsh-ai-switch-knob', 'aria-hidden': true }))

      const settingRow = (setting, title, desc, on, onToggle, opts = {}) => h('div', {
        key: setting,
        className: 'dsh-ai-set-row',
        'data-row': setting,
        'data-locked': opts.disabled === true ? 'true' : undefined,
      },
      h('div', { className: 'dsh-ai-set-row-text' },
        h('div', { className: 'dsh-ai-set-row-title' }, title),
        desc ? h('div', { className: 'dsh-ai-set-row-desc' }, desc) : null,
      ),
      h('div', { className: 'dsh-ai-set-row-ctrl' }, switchButton(setting, on, onToggle, undefined, opts.disabled === true)),
      )

      const choiceButton = (setting, label, on, onSelect, disabled = false) => h('button', {
        type: 'button',
        role: 'switch',
        className: 'dsh-ai-choice',
        'data-setting': setting,
        'data-on': on ? 'true' : 'false',
        'aria-checked': on ? 'true' : 'false',
        'aria-disabled': busy || disabled ? 'true' : 'false',
        'aria-label': label,
        disabled: busy || disabled,
        onClick: () => { if (!busy && !disabled) onSelect() },
      },
      h('span', { className: 'dsh-ai-choice-dot', 'aria-hidden': true }),
      h('span', { className: 'dsh-ai-choice-label' }, label),
      )

      const choiceRow = (field, title, desc, options, opts = {}) => {
        const locked = opts.disabled === true
        return h('div', {
        key: field,
        className: 'dsh-ai-set-row is-choice',
        'data-row': field,
        'data-locked': locked ? 'true' : 'false',
      },
      h('div', { className: 'dsh-ai-set-row-text' },
        h('div', { className: 'dsh-ai-set-row-title' }, title),
        desc ? h('div', { className: 'dsh-ai-set-row-desc' }, desc) : null,
        (locked && (opts.note || opts.noteKey))
          ? h('div', {
            className: 'dsh-ai-set-note',
            'data-note': opts.noteKey || 'choice-frozen',
            role: 'note',
          }, opts.note || t(opts.noteKey))
          : null,
      ),
      h('div', {
        className: 'dsh-ai-set-choice-group',
        role: 'group',
        'aria-label': title,
      }, options.map((option) => choiceButton(
        option.setting,
        t(option.labelKey),
        draft[field] === option.value,
        () => controller.setChoice(field, option.value),
        locked,
      ))),
      )
      }

      const header = h('div', { className: 'dsh-ai-set-head' },
        h('h2', { className: 'dsh-ai-set-title' }, sectionMeta ? t(sectionMeta.titleKey) : t('settingsTitle')),
        h('p', { className: 'dsh-ai-set-intro' }, sectionMeta ? t(sectionMeta.introKey) : t('settingsIntro')),
      )

      if (snap.phase === 'loading' && !draft) {
        return h('div', {
          className: 'dsh-ai-set',
          'data-dsh-agent-identity-settings': '',
          'data-section': section,
          'data-phase': 'loading',
        }, header, h('div', { className: 'dsh-ai-set-status', role: 'status' }, t('settingsLoading')))
      }

      if (!draft || snap.phase === 'error') {
        return h('div', {
          className: 'dsh-ai-set',
          'data-dsh-agent-identity-settings': '',
          'data-section': section,
          'data-phase': 'error',
        },
        header,
        h('div', { className: 'dsh-ai-set-error', role: 'alert' }, t('settingsLoadFailed', { message: snap.error || '' })),
        h('button', {
          type: 'button',
          className: 'dsh-ai-set-btn',
          'data-action': 'retry',
          onClick: () => controller.retry(),
        }, t('settingsRetry')),
        )
      }

      const hint = strictHintText(snap.blockedTools, t, draft.advisorOnly)
      let menuNode = null
      if (menuOpen && draft.strict) {
        const rowNodes = rows.map((row) => {
          const state = treeSelectionState(row, selectedSet)
          const pad = 8 + row.depth * 16
          return h('div', {
            key: row.path,
            className: 'dsh-ai-set-tree-row',
            'data-path': row.path,
            'data-state': state,
            role: 'treeitem',
            'aria-selected': state === 'checked',
            style: { paddingLeft: `${pad}px` },
          },
          row.hasChildren
            ? h('button', {
              type: 'button',
              className: 'dsh-ai-set-caret-btn',
              'data-action': 'toggle-node',
              'data-path': row.path,
              'aria-label': t('wsToggle'),
              'aria-expanded': row.expanded,
              onClick: () => toggleCollapse(row.path),
            }, row.expanded ? '▾' : '▸')
            : h('span', { className: 'dsh-ai-set-caret-spacer', 'aria-hidden': true }),
          h('label', { className: 'dsh-ai-set-tree-label' },
            h('input', {
              type: 'checkbox',
              className: 'dsh-ai-set-check',
              'data-workspace-check': row.path,
              checked: state === 'checked',
              title: row.path,
              ref: (el) => { if (el) el.indeterminate = state === 'indeterminate' },
              onChange: () => controller.toggleNodeWorkspaces(row.workspaces),
            }),
            h('span', { className: 'dsh-ai-set-tree-name', title: row.path }, row.label),
            row.isWorkspace ? h('span', { className: 'dsh-ai-set-tree-tag' }, t('wsWorkspaceTag')) : null,
          ),
          )
        })
        const panel = h('div', {
          ref: menuRef,
          className: 'dsh-ai-set-menu',
          role: 'dialog',
          'aria-label': t('strictWorkspacesLabel'),
          style: {
            left: `${menuPos.left}px`,
            top: `${menuPos.top}px`,
            width: `${menuPos.width}px`,
            maxHeight: `${menuPos.maxHeight}px`,
          },
        },
        h('div', { className: 'dsh-ai-set-menu-head' },
          h('input', {
            type: 'search',
            className: 'dsh-ai-set-search',
            'data-role': 'workspace-filter',
            placeholder: t('wsSearchPlaceholder'),
            'aria-label': t('wsSearchPlaceholder'),
            value: filter,
            onChange: (event) => setFilter(event && event.target ? event.target.value : ''),
          }),
          h('button', {
            type: 'button',
            className: 'dsh-ai-set-mini',
            'data-action': 'ws-select-all',
            onClick: () => applyAll(true),
          }, t('wsSelectAll')),
          h('button', {
            type: 'button',
            className: 'dsh-ai-set-mini',
            'data-action': 'ws-clear-all',
            onClick: () => applyAll(false),
          }, t('wsClearAll')),
        ),
        h('div', { className: 'dsh-ai-set-tree', role: 'tree', 'aria-multiselectable': true },
          rows.length > 0
            ? rowNodes
            : h('div', { className: 'dsh-ai-set-note' }, allPaths.length === 0 ? t('wsNoList') : t('wsNoMatch')),
        ),
        )
        menuNode = createPortal && portalHost ? createPortal(panel, portalHost) : panel
      }

      const strictCard = h('section', { className: 'dsh-ai-set-card', 'data-card': 'strict' },
        settingRow(
          'strict',
          t('strictTitle'),
          t('strictDesc'),
          draft.strict,
          () => controller.setField('strict', !draft.strict),
        ),
        draft.strict
          ? h('div', { className: 'dsh-ai-set-sub', 'data-sub': 'strict' },
            h('div', { className: 'dsh-ai-set-field-label' }, t('strictWorkspacesLabel')),
            h('div', { className: 'dsh-ai-set-work-row' },
              h('div', { className: 'dsh-ai-set-select-wrap' },
                h('button', {
                  type: 'button',
                  ref: triggerRef,
                  className: 'dsh-ai-set-select',
                  'data-action': 'workspaces-toggle',
                  'aria-haspopup': 'dialog',
                  'aria-expanded': menuOpen,
                  onClick: toggleMenu,
                },
                h('span', { className: 'dsh-ai-set-select-text' }, t('strictWorkspacesSelect', { n: selectedSet.size })),
                h('span', { className: 'dsh-ai-set-caret', 'aria-hidden': true }, '▾'),
                ),
              ),
              h('div', { className: 'dsh-ai-set-hint', 'data-hint': 'strict' },
                h('span', { className: 'dsh-ai-set-hint-blocked' }, hint.blocked),
                h('span', { className: 'dsh-ai-set-hint-tail' }, hint.tail),
              ),
            ),
            selectedSet.size === 0
              ? h('div', { className: 'dsh-ai-set-note', 'data-note': 'empty-workspaces' }, t('strictWorkspacesEmpty'))
              : null,
          )
          : h('div', { className: 'dsh-ai-set-note', 'data-note': 'advisory' }, t('strictOffNote')),
        settingRow(
          'advisorOnly',
          t('advisorOnlyTitle'),
          t('advisorOnlyDesc'),
          draft.advisorOnly,
          () => { if (draft.strict) controller.setField('advisorOnly', !draft.advisorOnly) },
          { disabled: !draft.strict },
        ),
      )

      const charterCard = h('section', { className: 'dsh-ai-set-card', 'data-card': 'charter' },
        settingRow(
          'charterEnabled',
          t('charterTitle'),
          t('charterDesc'),
          draft.charterEnabled,
          () => controller.setField('charterEnabled', !draft.charterEnabled),
        ),
      )

      const autonomousCard = h('section', { className: 'dsh-ai-set-card', 'data-card': 'autonomous' },
        settingRow(
          'subagentAutonomousTesting',
          t('autonomousTestingTitle'),
          t('autonomousTestingDesc'),
          draft.subagentAutonomousTesting,
          () => controller.setField('subagentAutonomousTesting', !draft.subagentAutonomousTesting),
        ),
      )

      const subagentPolicyCard = h('section', { className: 'dsh-ai-set-card', 'data-card': 'subagentPolicy' },
        settingRow(
          'disableAutoProgressCheck',
          t('disableAutoProgressCheckTitle'),
          t('disableAutoProgressCheckDesc'),
          draft.disableAutoProgressCheck,
          () => controller.setField('disableAutoProgressCheck', !draft.disableAutoProgressCheck),
        ),
        settingRow(
          'disableWaitAgent',
          t('disableWaitAgentTitle'),
          t('disableWaitAgentDesc'),
          draft.disableWaitAgent,
          () => controller.setField('disableWaitAgent', !draft.disableWaitAgent),
        ),
        settingRow(
          'toastWarnings',
          t('toastTitle'),
          t('toastDesc'),
          draft.toastWarnings,
          () => controller.setField('toastWarnings', !draft.toastWarnings),
        ),
      )

      const wrapupCard = h('section', { className: 'dsh-ai-set-card', 'data-card': 'wrapup' },
        h('div', { className: 'dsh-ai-set-note', 'data-note': 'wrapup-scope' }, t('wrapupScopeNote')),
        settingRow(
          'finishReview',
          t('finishReviewTitle'),
          t('finishReviewDesc'),
          draft.finishReview,
          () => controller.setField('finishReview', !draft.finishReview),
        ),
        settingRow(
          'wrapUpSubagents',
          t('wrapUpSubagentsTitle'),
          t('wrapUpSubagentsDesc'),
          draft.wrapUpSubagents,
          () => controller.setField('wrapUpSubagents', !draft.wrapUpSubagents),
        ),
      )

      const matrixLabel = (role, level, origin) => {
        const roleLabel = role === 'main' ? t('matrixRoleMain') : t('matrixRoleSub')
        const levelLabel = level === 'project' ? t('matrixLevelProject') : t('matrixLevelTask')
        const originLabel = origin === 'user' ? t('matrixOriginUser') : t('matrixOriginBridge')
        return `${roleLabel} · ${levelLabel} · ${originLabel}`
      }
      const matrixRows = IDENTITY_MATRIX_ROLES.flatMap((role) => IDENTITY_MATRIX_LEVELS.flatMap((level) => (
        IDENTITY_MATRIX_ORIGINS.map((origin) => {
          const base = `${role}.${level}.${origin}`
          const label = matrixLabel(role, level, origin)
          const scheduledKey = `${base}.scheduled`
          const unscheduledKey = `${base}.unscheduled`
          const scheduledOn = draft.identityMatrix[scheduledKey] === true
          const unscheduledOn = draft.identityMatrix[unscheduledKey] === true
          return h('div', {
            key: base,
            className: 'dsh-ai-matrix-row',
            'data-row': `identityMatrixRow:${base}`,
          },
          h('span', { className: 'dsh-ai-matrix-label' }, label),
          h('span', { className: 'dsh-ai-matrix-cell' }, switchButton(
            `identityMatrix:${scheduledKey}`,
            scheduledOn,
            () => controller.setMatrixCell(scheduledKey, !(draft.identityMatrix[scheduledKey] === true)),
            `${label} · ${t('matrixScheduled')}`,
          )),
          h('span', { className: 'dsh-ai-matrix-cell' }, switchButton(
            `identityMatrix:${unscheduledKey}`,
            unscheduledOn,
            () => controller.setMatrixCell(unscheduledKey, !(draft.identityMatrix[unscheduledKey] === true)),
            `${label} · ${t('matrixUnscheduled')}`,
          )),
          )
        })
      )))

      const ruleRows = (Array.isArray(draft.modelGateRules) ? draft.modelGateRules : []).map((rule, index) => {
        const rowKey = `modelGateRule:${index}`
        const provider = typeof rule.provider === 'string' ? rule.provider : ''
        const model = typeof rule.model === 'string' ? rule.model : ''
        const gated = rule.gated !== false
        const invalid = invalidRuleIndexes.includes(index)
        return h('div', {
          key: rowKey,
          className: 'dsh-ai-rule-row',
          'data-row': rowKey,
          'data-invalid': invalid ? 'true' : 'false',
        },
        h('input', {
          type: 'text',
          className: 'dsh-ai-rule-input',
          'data-setting': `${rowKey}:provider`,
          value: provider,
          placeholder: t('modelRulesProviderPh'),
          'aria-label': `${t('modelRulesProvider')} ${index + 1}`,
          'aria-invalid': invalid ? 'true' : 'false',
          autoComplete: 'off',
          spellCheck: false,
          disabled: busy,
          onChange: (event) => controller.setModelRuleField(index, 'provider', event && event.target ? event.target.value : ''),
        }),
        h('input', {
          type: 'text',
          className: 'dsh-ai-rule-input',
          'data-setting': `${rowKey}:model`,
          value: model,
          placeholder: t('modelRulesModelPh'),
          'aria-label': `${t('modelRulesModel')} ${index + 1}`,
          'aria-invalid': invalid ? 'true' : 'false',
          autoComplete: 'off',
          spellCheck: false,
          disabled: busy,
          onChange: (event) => controller.setModelRuleField(index, 'model', event && event.target ? event.target.value : ''),
        }),
        h('span', { className: 'dsh-ai-rule-gated' },
          h('span', null, t('modelRulesGated')),
          switchButton(
            `${rowKey}:gated`,
            gated,
            () => controller.setModelRuleField(index, 'gated', !gated),
            `${t('modelRulesGated')} ${index + 1}`,
          ),
        ),
        h('button', {
          type: 'button',
          className: 'dsh-ai-set-btn is-danger',
          'data-action': 'remove-model-rule',
          'data-rule-index': String(index),
          'aria-label': `${t('modelRulesRemove')} ${index + 1}`,
          disabled: busy,
          onClick: () => controller.removeModelRule(index),
        }, t('modelRulesRemove')),
        )
      })

      const gateCard = h('section', { className: 'dsh-ai-set-card', 'data-card': 'gate' },
        settingRow(
          'gateEnabled',
          t('gateTitle'),
          t('gateDesc'),
          draft.gateEnabled,
          () => controller.setField('gateEnabled', !draft.gateEnabled),
        ),
        h('div', { className: 'dsh-ai-set-gate-block', 'data-sub': 'identityMatrix' },
          h('div', { className: 'dsh-ai-set-field-label' }, t('matrixTitle')),
          h('div', { className: 'dsh-ai-set-row-desc' }, t('matrixDesc')),
          h('div', {
            className: 'dsh-ai-matrix-grid',
            role: 'group',
            'aria-label': t('matrixTitle'),
          },
          h('div', { className: 'dsh-ai-matrix-head', 'data-row': 'identityMatrixHead' },
            h('span', null, ''),
            h('span', { className: 'dsh-ai-matrix-col-head' }, t('matrixScheduled')),
            h('span', { className: 'dsh-ai-matrix-col-head' }, t('matrixUnscheduled')),
          ),
          matrixRows,
          ),
        ),
        h('div', { className: 'dsh-ai-set-gate-block', 'data-sub': 'modelGateRules' },
          h('div', { className: 'dsh-ai-rules-head' },
            h('div', { className: 'dsh-ai-rules-head-text' },
              h('div', { className: 'dsh-ai-set-field-label' }, t('modelRulesTitle')),
              h('div', { className: 'dsh-ai-set-row-desc' }, t('modelRulesDesc')),
            ),
            h('button', {
              type: 'button',
              className: 'dsh-ai-set-btn',
              'data-action': 'add-model-rule',
              disabled: busy,
              onClick: () => controller.addModelRule(),
            }, t('modelRulesAdd')),
          ),
          ruleRows.length > 0
            ? h('div', { className: 'dsh-ai-rules-list' }, ruleRows)
            : h('div', { className: 'dsh-ai-set-note', 'data-note': 'model-rules-empty' }, t('modelRulesEmpty')),
          invalidRuleIndexes.length > 0
            ? h('div', {
              className: 'dsh-ai-set-note is-error',
              'data-note': 'model-rules-invalid',
              role: 'alert',
            }, t('modelRulesInvalid'))
            : null,
        ),
      )

      const headersCard = h('section', { className: 'dsh-ai-set-card', 'data-card': 'messageHeaders' },
        settingRow(
          'mainHeader',
          t('mainHeaderTitle'),
          t('mainHeaderDesc'),
          draft.mainHeader,
          () => controller.setField('mainHeader', !draft.mainHeader),
        ),
        settingRow(
          'subHeader',
          t('subHeaderTitle'),
          t('subHeaderDesc'),
          draft.subHeader,
          () => controller.setField('subHeader', !draft.subHeader),
        ),
      )

      const presentationCard = h('section', { className: 'dsh-ai-set-card', 'data-card': 'presentation' },
        choiceRow(
          'interactionMode',
          t('interactionTitle'),
          t('interactionDesc'),
          [
            { value: 'monitoring', setting: 'interactionModeMonitoring', labelKey: 'interactionMonitoring' },
            { value: 'bidirectional', setting: 'interactionModeBidirectional', labelKey: 'interactionBidirectional' },
          ],
        ),
        choiceRow(
          'subFeedbackStyle',
          t('subFeedbackTitle'),
          t('subFeedbackDesc'),
          [
            { value: 'request', setting: 'subFeedbackStyleRequest', labelKey: 'subFeedbackRequest' },
            { value: 'bubble', setting: 'subFeedbackStyleBubble', labelKey: 'subFeedbackBubble' },
          ],
          {
            disabled: draft.interactionMode !== 'bidirectional',
            noteKey: 'subFeedbackFrozenNote',
          },
        ),
      )

      const invalidRetention = !validRegistryRetentionDays(draft.registryRetentionDays)
      const maintenanceCard = h('section', { className: 'dsh-ai-set-card', 'data-card': 'maintenance' },
        h('div', {
          className: 'dsh-ai-set-row',
          'data-row': 'registryRetentionDays',
        },
        h('div', { className: 'dsh-ai-set-row-text' },
          h('div', { className: 'dsh-ai-set-row-title' }, t('registryRetentionTitle')),
          h('div', { className: 'dsh-ai-set-row-desc' }, t('registryRetentionDesc')),
          invalidRetention
            ? h('div', {
              className: 'dsh-ai-set-note is-error',
              'data-note': 'registry-retention-invalid',
              role: 'alert',
            }, t('registryRetentionInvalid'))
            : null,
        ),
        h('div', { className: 'dsh-ai-set-row-ctrl' },
          h('input', {
            type: 'number',
            min: 1,
            step: 1,
            className: 'dsh-ai-rule-input dsh-ai-retention-input',
            'data-setting': 'registryRetentionDays',
            value: draft.registryRetentionDays === undefined || draft.registryRetentionDays === null
              ? ''
              : String(draft.registryRetentionDays),
            'aria-label': t('registryRetentionTitle'),
            'aria-invalid': invalidRetention ? 'true' : 'false',
            disabled: busy,
            onChange: (event) => controller.setField('registryRetentionDays', event && event.target ? event.target.value : ''),
          }),
        ),
        ),
      )

      let statusText = ''
      if (snap.saveState === 'saving') statusText = t('saving')
      else if (snap.saveState === 'saved') statusText = t('saved')
      else if (snap.saveState === 'error') statusText = t('saveFailed', { message: snap.saveError || '' })
      else if (dirty) statusText = t('unsaved')

      const footer = h('div', { className: 'dsh-ai-set-footer' },
        h('button', {
          type: 'button',
          className: 'dsh-ai-set-btn is-primary',
          'data-action': 'save',
          disabled: !dirty || busy || invalidRuleIndexes.length > 0 || invalidRetention,
          onClick: () => { void controller.save() },
        }, busy ? t('saving') : t('save')),
        h('button', {
          type: 'button',
          className: 'dsh-ai-set-btn',
          'data-action': 'reset',
          disabled: !dirty || busy,
          onClick: () => controller.reset(),
        }, t('reset')),
        statusText
          ? h('span', {
            className: `dsh-ai-set-save-status${snap.saveState === 'error' ? ' is-error' : ''}`,
            'data-save-status': snap.saveState,
            role: snap.saveState === 'error' ? 'alert' : 'status',
          }, statusText)
          : null,
      )

      const cards = []
      if (showSection('identity')) cards.push(strictCard, charterCard, autonomousCard)
      if (showSection('subagents')) cards.push(presentationCard, headersCard, subagentPolicyCard)
      if (showSection('wrapup')) cards.push(wrapupCard)
      if (showSection('gate')) cards.push(gateCard)
      if (showSection('maintenance')) cards.push(maintenanceCard)

      return h('div', {
        className: 'dsh-ai-set',
        'data-dsh-agent-identity-settings': '',
        'data-section': section,
        'data-phase': 'ready',
      }, header, ...cards, footer, menuNode)
    }

    const definition = {
      name: PLUGIN_ID,
      inject: ['slots', 'locale'],
      apply(ctx) {
        try { ensureStyle() } catch (_) {}
        try {
          const locale = typeof ctx.get === 'function' ? ctx.get('locale') : null
          const active = locale && typeof locale.snapshot === 'object' && locale.snapshot !== null && typeof locale.snapshot.active === 'string'
            ? locale.snapshot.active
            : ''
          if (active !== '') translate = localTranslate(active)
          if (locale && typeof locale.register === 'function') {
            if (typeof ctx.effect === 'function') {
              ctx.effect(() => locale.register(NS, { zh: DICT.zh, en: DICT.en }), `${PLUGIN_ID}: locale`)
            } else {
              locale.register(NS, { zh: DICT.zh, en: DICT.en })
            }
            if (typeof locale.bind === 'function') {
              const bound = locale.bind(NS)
              translate = (key, params) => bound(key, params)
            }
          }
        } catch (_) { /* locale is optional; fall back to navigator.language */ }
        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: 'agent-identity',
          // Agent preset label registers in this slot with order -10.
          order: -11,
          label: () => t('slotLabel'),
        }, IdentitySwitch))
        ctx.slots.inject(SETTINGS_SLOT, () => {
          for (const section of SETTINGS_SECTIONS) {
            const SectionComponent = (slotProps) => h(AgentIdentitySettings, {
              ...(slotProps && typeof slotProps === 'object' ? slotProps : {}),
              section: section.key,
            })
            ctx.slots.register({
              name: SETTINGS_SLOT,
              id: section.id,
              order: section.order,
              label: () => t(section.labelKey),
              locale: NS,
            }, SectionComponent)
          }
        })
      },
    }

    // Pure helpers for tests, kept non-enumerable so the loader still sees only
    // the plugin keys (name / inject / apply), mirroring dsh-pause-resume.
    Object.defineProperty(definition, 'internals', {
      value: Object.freeze({
        DICT,
        localTranslate,
        getTranslate: () => translate,
        setLanguage: (lang) => { translate = localTranslate(lang) },
        isRuntimeSubagent,
        badgeOf,
        normalizeState,
        dataSignature,
        basisKey,
        formatRuntimeDetail,
        formatRuntimeRow,
        levelLabel,
        buildDetailRows,
        badgeLabel,
        restoreAvailability,
        toastText,
        errorText,
        createIdentityController,
        createSettingsController,
        ensureStyle,
        IdentitySwitch,
        AgentIdentitySettings,
        SETTINGS_SECTIONS,
        PLUGIN_ID,
        SLOT,
        SETTINGS_SLOT,
        NS,
        BASE,
        HEADER,
        DEFAULT_BLOCKED_TOOLS,
        ADVISOR_ONLY_TOOLS,
        POLL_MS,
        TOAST_MS,
        STYLE_ID,
        normalizePath,
        sortUniquePaths,
        collectWorkspacePaths,
        buildWorkspaceTree,
        treeSelectionState,
        toggleWorkspaceGroup,
        filterWorkspaceTree,
        flattenWorkspaceTree,
        normalizePolicyView,
        draftFromView,
        cloneDraft,
        draftSignature,
        buildPolicyPatch,
        strictHintText,
        IDENTITY_MATRIX_ROLES,
        IDENTITY_MATRIX_LEVELS,
        IDENTITY_MATRIX_ORIGINS,
        IDENTITY_MATRIX_SCHEDULES,
        IDENTITY_MATRIX_KEYS,
        DEFAULT_IDENTITY_MATRIX,
        SUBAGENT_DEFAULTS,
        DEFAULT_REGISTRY_RETENTION_DAYS,
        normalizeSubagents,
        parseRegistryRetentionDays,
        validRegistryRetentionDays,
        normalizeIdentityMatrix,
        normalizeModelGateRules,
        invalidModelRuleIndices,
        validModelGateRules,
      }),
    })

    return definition
  },
})
