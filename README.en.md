[简体中文](README.md) | [English](README.en.md)

# dsh-agent-factory (DSH Agent Identity & Cost Gate)

Provides DeepSeek Harness (DSH 0.3.0-rc.4 / 0.3.0-rc.5) with per-session identity (Main/Sub, Lead/Member), dynamic Lead identity and delegation charter injection, sender-identity envelopes for cross-session dispatch messages, the `dsh_bridge` tool/CLI, and a cost gate driven by a single `policy.json` source of truth.

> **Current release: v0.0.9** (2026-12-26). Release notes live only in [GitHub Releases](https://github.com/Turroise/dsh-agent-factory/releases); this repository does not embed a changelog (archive under `docs/releases/`). Since 0.0.7 the package and repository are named **dsh-agent-factory** (the old `dsh-agent-identity` keeps historical versions; see §7); 0.0.8 fixes the browser client module registration id under DSH 0.3.0-rc.5 (now the package name `dsh-agent-factory`) and the finish-review loop inside PTC `run_code` (prefers `turnResident.registerFinishGuard` normal results with `dsh-longer-turn` v0.1.4+; older hosts keep the pre-execute fallback), with compatibility identifiers unchanged — see [docs/releases/v0.0.8.md](docs/releases/v0.0.8.md).

> **v0.0.9 fix**: historical sessions showed "Identity unavailable" in the session header badge and `GET /agent-identity/session?sessionId=...` returned 404. Root cause: old sessions are not in the live sessions/agents lists, and `ensureObserved` only inspected live sessions/registry, returning null. It is now async: the live fast path stays first; on a miss it reads persisted session records through `ctx.sessionQuery.listSessions()` and calls `observe()` (preserving origin/delegationDepth/parentSession/title, so old subagent/child origins are not misclassified as Main); if still unresolved it falls back to a minimal synthetic header resolved as auto Main (only the first occurrence logs a warning); all async call sites now `await` it. Upgrading requires **restarting `dsh web`** to load the new Host code (client unchanged); no data/policy/config migration — see [docs/releases/v0.0.9.md](docs/releases/v0.0.9.md).

## At a Glance

| Item | Value |
| --- | --- |
| DSH baseline | **0.3.0-rc.4 / 0.3.0-rc.5**; replaces/patches no official package (pure bundle: `dsh.bundle.patch` + `dsh.client` UI) |
| Intrusion level | Writes the cost-gate block + generic identity/delegation/reporting rules block in `$DSH_HOME/AGENTS.md`, `$DSH_HOME/agent-identity/` (policy/prompts/links/skill record/bin/logs/backup), `$DSH_HOME/skills/cost-gate/SKILL.md` and `$DSH_HOME/cost-gate/{bin,lib,policy.json symlink}`; adds the plugin bundle to the profile (`--install-plugin`); does not modify the global DSH install; reversible |
| Isolated trial | `bash scripts/install.sh --dsh-home /tmp/agent-identity-trial --allow-real-profile` (isolated `DSH_HOME`, never touches the real profile; dry-run by default) |
| Reversibility | Backup in `$DSH_HOME/agent-identity/backup/`; list backups with `bash scripts/rollback.sh --list --dsh-home "$HOME/.dsh"`, then roll back with `bash scripts/rollback.sh --backup "$HOME/.dsh/agent-identity/backup/install-<stamp>" --dsh-home "$HOME/.dsh" --allow-real-profile` (use the actual directory name from `--list`; it may be `install-*`/`uninstall-*` etc.); uninstall `bash scripts/uninstall.sh --allow-real-profile --remove-plugin`; `dsh web` restart is done by the user |

## Before / After

| Dimension | Before (native DSH) | After (this plugin) |
| --- | --- | --- |
| Identity | No Main/Sub concept | Automatic Main/Sub and project/task resolution (git root = project, true subdirectory = task; runtime `origin=subagent`/`delegationDepth>0` → Sub; bridge-created sessions default to Sub; user-created sessions default to Main); manual UI switch + global override |
| Lead identity | Same prompt for every session | Only effective Main dynamically receives Lead identity/name/delegation charter; never written to history/`AGENTS.md`/header; updated silently after a manual switch |
| Cross-session messages | Plain text | `dsh_bridge send`/`reply`/`escalate` carries a readable sender header, `> 来自 **Lead**（主代理 · 项目级）` (legacy XML envelopes are still parsed) |
| External harness | Separate dsh-bridge CLI | DSH tool `dsh_bridge` + stable CLI `$DSH_HOME/agent-identity/bin/dsh-bridge` (and `dsh-brief`) |
| Cost gate | Scattered scripts/old `cost-gate-now`, `gate-clock` | `policy.json` single source: 16-combination matrix + custom provider/model rules, realtime model routing, creation origin `createdBy`, soft/hard windows, holidays and automatic low-price wake; auto-pause disabled by default; per-turn `[cost-gate]` line |
| OFF / uninstall | Native behavior | Removes `dsh-bridge` tool/CLI, identity UI, cost-gate prompt block; keeps data by default (`--purge` deletes); returns to native behavior |

## Capabilities & Boundaries

**Capabilities**
- **Identity & switching**: resolved from runtime headers, git levels, bridge markers, manual/global overrides; header UI badge, manual switching/restore auto.
- **Dynamic Lead grant**: only effective Main gets the identity/name section and Lead charter on every assembly; nothing static; customizable via `prompts/lead.md`.
- **Cross-session collaboration & reporting (noise-reduced first)**: follow the interaction mode from plugin settings (`monitoring` default: the Lead uses sentinel/watch on handoff/completion markers and the Sub lands results; `bidirectional`: Lead↔Sub direct `dsh_bridge` messages); the Sub lands results in the handoff/acceptance marker and sends at most one final report per task (a `reply` only as fallback or when explicitly asked), decides small gates itself and records why, and uses `escalate` (`[NEED_LEAD_DECISION]`) only for a major gate affecting follow-up; no multi-message chatter, status pings or `--help`-style noise; **AgentTeams members (or results already delivered via the team/handoff path) must not also send the same report through `dsh_bridge reply`/`escalate` unless the Lead explicitly asks for a bridge copy**. In long turns the Lead holds/waits until verification and sends the Sub a verdict; the Sub keeps its long turn waiting for that verdict (continue only if told to continue, wrap up when accepted/settled). `dsh_bridge` tool/CLI (list/read/send/reply/escalate/create/model/status/wait/raw/brief) carries readable sender headers; `reply` reports to the Lead/creator or last contact, `escalate` prepends `[NEED_LEAD_DECISION]` to the body; both skip the dispatch gate so reports and major gates reach the Lead. `send` still checks the target session against the gate. The sidecar `$DSH_HOME/agent-identity/links.json` records `lead`/`lastInbound` (atomic, fail-soft).
- **Subagent wrap-up and long-turn finishing (v0.0.7)**: `policy.subagents` has four switches, all `true` by default: `disableAutoProgressCheck` (Main does not automatically/periodically check Sub progress, does not poll `dsh_bridge list/read/status/brief`, does not sleep-poll, does not create watch/sentinel just for progress; rely only on subagent/team reports or an explicit user request), `disableWaitAgent` (`wait_agent` is hidden and denied for effective Main; Sub unaffected), `finishReview` (the first `turn_resident_finish` in a long turn returns a Review Packet: the turn's original user request, todo, unfinished timeline and active subagents; continue internal rounds if incomplete, then call again), `wrapUpSubagents` (wrap up active subagents: native descendants + bridge-created independent Subs linked via `links.json`; notify → 60-second grace → interrupt/force; fail-open). These apply only to Main's resident long turns; Sub never enables them; the four rules are injected by the dynamic `agent-identity:coordination` section per policy. Settings are split into 5 first-level pages (Identity & prompts / Subagents & interaction / Long-turn wrap-up / Cost gate / Registry & maintenance); see [docs/TOOLS.md](https://github.com/Turroise/dsh-agent-factory/blob/main/docs/TOOLS.md) for a tool/CLI quick guide.
- **Cross-session delivery, presentation and waiting (since v0.0.4; presentation configurable in v0.0.5)**: prefers Host-native delivery (`agents.get` / `sessionController.resolveAgent` with `agent.steer()` interrupt by default; falls back to `agent.followup` only when the Host agent lacks `steer`) and falls back to RPC `session/prompt mode:'steer'` when unavailable; all cross-session messages (Main→Sub, Main→Main, Sub→Main feedback) interrupt by default and never wait for the target turn to end. Since v0.0.5: Main→Sub arrives as a plain user bubble and **keeps the readable identity header by default** (`source={kind:'user',form:'user'}`; disable with `identity.messageHeaders.main`); Sub→Main keeps the readable header and defaults to source `dsh-bridge` (UI shows the request bubble "收到执行请求"); `identity.subFeedbackStyle='bubble'` switches Sub→Main to a plain user bubble (`{kind:'user',form:'user'}`), only for Main targets. The external CLI prefers `POST /agent-identity/bridge/send`; `reply`/`escalate` are idempotently deduplicated within 60 seconds by sender/target/action/text (`delivery-dedup.json`); `pending-bridge.json` tracks pending replies/verdicts (12h TTL, startup prune) and participates in long-turn holding through `turnResident.registerHoldProbe('dsh-bridge')` (`notifyHoldChanged` is optional); all tool results are lossless JSON (no `undefined`).
- **Cost gate**: `policy.json` single source; installer generates `$DSH_HOME/cost-gate/{bin,lib}` scripts, manages the `AGENTS.md` cost-gate block, and installs the bundled `skills/cost-gate/SKILL.md` at `$DSH_HOME/skills/cost-gate/` (edit-protected: unedited copies sync on upgrade, user edits are preserved with a warning). Since v0.0.6 it adds a 16-key `gate.identityMatrix`, custom `gate.modelGateRules`, realtime model routing, `createdBy` (user/dsh-bridge), and an automatic low-price wake watch `cost-gate-low-price` when a gated session is blocked in a high-price window (see §4/§6).
- **Default role prompts**: built-in Lead/Sub charters are **mode-neutral** and follow the interaction mode injected from plugin settings (`monitoring`/`bidirectional`): state acceptance criteria/evidence, hold/wait in the long turn until verification and reply to the Sub with a verdict (continue/wrap up), `[NEED_LEAD_DECISION]` only for major gates, and no duplicate bridge report when an AgentTeams result was already delivered via the team/handoff path; the Sub lands results/acceptance evidence in handoff, sends at most one consolidated `reply` (fallback or when explicitly asked), at most one final report per task, self-decides small gates with a recorded reason, and holds its long turn for the verdict. Interaction-mode and Sub autonomous-testing details are injected dynamically every assembly through `agent-identity:coordination` (per policy; see below).
- **Strict delegation (optional)**: off by default; when on, blocks write/execute tools for effective Main inside configured workspace subtrees; protected tools never blocked.

**Boundaries and scope**
- Focused on identity visibility/overrides, Lead delegation discipline, cross-session message identity and cost-window governance; **does not claim** higher completion rate, quality or cost savings (no measurements).
- Cost gate applies only to paid sessions passing the matrix; the default 16-key matrix gates every `*.scheduled` combination (including Main/project) and none of the `*.unscheduled` combinations (models without a schedule are not gated by default unless forced by `gate.modelGateRules` or the matrix); local `local-*` and unknown identities fail open.
- Does not change native session logs/event semantics, other plugins' or user prompt content (old `dsh:metered-only` blocks are outside this plugin), or the global DSH installation; unverified items are listed below and offline checks are not presented as live acceptance.

## Quick Start

Requirements: DSH **0.3.0-rc.4 / 0.3.0-rc.5**, Node.js ≥ 22, bash, `dsh` CLI; no official package is replaced.

### 1. Try it in isolation first

```bash
git clone https://github.com/Turroise/dsh-agent-factory.git
cd dsh-agent-factory
bash scripts/install.sh --dry-run
bash scripts/install.sh --dsh-home /tmp/agent-identity-trial --allow-real-profile
```

Expected: the first command only prints the plan; the second writes everything under `/tmp/agent-identity-trial` (real `~/.dsh`/profile untouched, plugin not installed). Clean up with `bash scripts/uninstall.sh --dsh-home /tmp/agent-identity-trial --allow-real-profile`.

### 2. Real installation

> [!IMPORTANT]
> Installation writes to the real profile, `$DSH_HOME` and the plugin bundle; back up first, confirm no active sessions/long turns, and run only with explicit approval. `dsh web` restart is done by the user/host; refresh the browser afterwards. It writes: `$DSH_HOME/AGENTS.md` (cost-gate block + rules block), `$DSH_HOME/agent-identity/` (policy, prompts, links, records, bin wrappers, logs, backup), `$DSH_HOME/skills/cost-gate/SKILL.md`, `$DSH_HOME/cost-gate/{bin,lib,policy.json symlink}`, and adds the bundle to the profile (`--install-plugin`).

```bash
bash scripts/install.sh --dry-run        # preflight: print paths to write/back up
bash scripts/install.sh --allow-real-profile --install-plugin
# add --disable-legacy if old cost-gate-now / gate-clock insert rows still exist
# then restart dsh web in the host terminal and refresh the browser
```

Expected: the plugin list shows `dsh-agent-factory` (`fiberPhase=active`; entry `include:agent-factory`); the header shows the Main|Sub switch and Auto/Manual/Global badge; settings shows five first-level pages — Identity & prompts, Subagents & interaction, Long-turn wrap-up, Cost gate, Registry & maintenance; `agent-identity status --json` and `GET /agent-identity/settings` work. The npm package is `dsh-agent-factory` (the old `dsh-agent-identity` keeps historical versions and receives no new releases); you can also download/unpack it from npm and run the same `scripts/install.sh`.

### 3. Daily use and defaults

```bash
~/.dsh/agent-identity/bin/agent-identity status --json
bash ~/.dsh/cost-gate/bin/enter_cheap.sh --reason "…"   # pre-work gate (blocks gated sessions only)
bash ~/.dsh/cost-gate/bin/cost_gate.sh --reason "…"     # post-work gate (blocks gated sessions only)
```

| Component / entry | Default | Scope | OFF / exception behavior |
| --- | --- | --- | --- |
| Automatic identity | ON | all sessions | Priority `globalOverride > manual > bridge > runtime > side/rewind inherit > normal session (Main) > unknown (managed)`; unknown gets no Lead grant, message identity becomes External |
| Header switch | Auto | one session | Manual Main|Sub switch; Auto/Manual/Global badges; "restore auto"; switching a runtime-subagent session to Main shows a 5-second warning toast (`identity.toastWarnings=false` disables it) |
| Lead identity & charter | ON | effective Main only | `identity.lead.enabled=false` disables identity; `identity.lead.charterEnabled=false` disables the default charter; default name `Lead` (`nameTemplate` configurable) |
| Strict delegation | OFF | effective Main + `strictWorkspaces` subtree | Blocks `blockedTools` (default `write`/`edit`/`apply_patch`/`bash`/`run_code`); protected tools never blocked; Sub immune; hot reload |
| Cost gate | ON | sessions passing the 16-key matrix / custom rules | `gate.identityMatrix` defaults to 16 keys: all `*.scheduled` true (including `main.project.*`) and all `*.unscheduled` false; `gate.modelGateRules` take precedence over the matrix when matched; legacy `gate.bypass` is kept only for compatibility and ignored; local `local-*` and unknown identities fail open; `gate.autoPause.enabled=false`; policy edits hot reload |
| Role prompt files | Official templates | Main / Sub | Edit `$DSH_HOME/agent-identity/prompts/{lead,sub}.md`; read on every assembly, no restart |
| Message presentation & collaboration mode | Headers ON (main/sub), request, monitoring, autonomous testing ON | all / Sub only | Settings page or policy: `identity.messageHeaders.{main,sub}`, `subFeedbackStyle=request|bubble` (editable only in `bidirectional`; frozen in `monitoring`), `interactionMode=monitoring|bidirectional`, `subagentAutonomousTesting=true|false`; hot reload; dynamic section `agent-identity:coordination` |
| Subagent progress & wrap-up | All ON (disable auto check / disable `wait_agent` / finish review / wrap up active Subs) | Main only (`wait_agent`/wrap-up rules never enabled for Sub) | `policy.subagents.{disableAutoProgressCheck,disableWaitAgent,finishReview,wrapUpSubagents}` all default `true`; set `false` to restore each old behavior (allow checks / allow `wait_agent` / direct finish / no wrap-up); settings pages "Subagents & interaction" and "Long-turn wrap-up" |
| `dsh_bridge` tool/CLI | Available | DSH sessions and external harnesses | Uninstalling/removing the plugin removes the tool and wrappers; external harnesses must stop using it |

### 4. Identity, prompts, strict delegation, cost gate and external harness (key points)

Full reference: **[docs/CONFIGURATION.md](https://github.com/Turroise/dsh-agent-factory/blob/main/docs/CONFIGURATION.md)** (Chinese: [docs/CONFIGURATION.zh.md](https://github.com/Turroise/dsh-agent-factory/blob/main/docs/CONFIGURATION.zh.md)). Tool, CLI and automatic-behavior quick guide: **[docs/TOOLS.md](https://github.com/Turroise/dsh-agent-factory/blob/main/docs/TOOLS.md)**.

- **Identity**: priority `globalOverride > manual > bridge(Sub) > runtime(origin=subagent or delegationDepth>0 → Sub) > side/rewind inherit > normal session (Main) > unknown`; project/task is decided by the nearest `.git` root and true subdirectories; cross-session messages carry the identity envelope.
- **Role prompts**: default `$DSH_HOME/agent-identity/prompts/{lead,sub}.md` (official templates under `prompts/official/`, downloadable); priority `policy.prompts.*` (external paths) > managed files > built-in default; both Lead and Sub defaults are non-empty and **mode-neutral** (Lead: dispatch evidence, long-turn hold/wait until verdict, major-gate semantics; Sub: handoff/acceptance evidence, at most one summary, small gates self-decided, major-gate `[NEED_LEAD_DECISION]`, wait-for-verdict semantics), with concrete interaction mode injected through `agent-identity:coordination`; read on every assembly; edited files are never overwritten on upgrade, unedited files sync with official, missing files are recreated; uninstall keeps them by default, only `--purge` deletes; never written to history/`AGENTS.md`.
- **Message presentation & interaction mode (v0.0.5)**: `identity.messageHeaders` (`{main:true, sub:true}`; readable identity headers kept by default, `false` strips them), `identity.subFeedbackStyle` (`request` = default "收到执行请求" / `bubble` = plain user bubble, Sub→Main only), `identity.interactionMode` (`monitoring` = default sentinel/watch on handoff or `[NEED_LEAD_DECISION]`, or `bidirectional` = Lead↔Sub direct messages; mutually exclusive, equal priority), `identity.subagentAutonomousTesting` (`true` default: a Sub acts as secondary coordinator and uses agent-teams/subagent to spin up a sub-team for functional regression, A/B comparison, boundary/exception, performance/consistency verification; the sub-team returns concise summaries and the Sub verifies and decides independently; `false`: no sub-team, decide directly or escalate only major gates; Main gets no testing details). Every Sub test/decision must be designed from scientific facts and the project hypothesis and concluded from scientific facts, statistics and the hypothesis level. Both modes keep small-gate self-decision, major-gate `[NEED_LEAD_DECISION]`, at most one final report and no double-send. The dynamic section `agent-identity:coordination` is rendered from current policy on every assembly (no history/`AGENTS.md` writes) and applies on the next assembly after a switch.
- **Subagent and wrap-up settings (v0.0.7)**: `policy.subagents` four keys all default `true` (`disableAutoProgressCheck`/`disableWaitAgent`/`finishReview`/`wrapUpSubagents`); Main only (`wait_agent` hiding/denial and wrap-up apply to Main; Sub unaffected and never gets review/wrap-up); `finishReview` makes the first `turn_resident_finish` return a Review Packet and pass on a second call with no intervening tool call; `wrapUpSubagents` covers native descendants and Subs linked via `links.json` (a registry-only `createdBy=dsh-bridge` Sub without links is excluded to prevent cross-task stops), interrupts/force-stops after a 60-second grace, fail-open. Settings are split into 5 first-level pages: `agent-identity` Identity & prompts, `agent-identity-subagents` Subagents & interaction, `agent-identity-wrapup` Long-turn wrap-up, `agent-identity-gate` Cost gate, `agent-identity-maintenance` Registry & maintenance (`identity.registryRetentionDays`, default 30); each page has one save entry and submits the full contract. `interactionMode` sits above `subFeedbackStyle`; under `monitoring` feedback presentation is frozen (disabled with a reason and omitted from the save patch), editable only in `bidirectional`. Cost-gate copy consistently says "with schedule (scheduled) / no schedule (unscheduled)": on = models of that price-window type pass the gate for that combination, off = pass directly.
- **Strict delegation**: off by default; `policy.delegation={strict,strictWorkspaces,blockedTools}`; default blocked `write/edit/apply_patch/bash/run_code`; delegation/communication/read/identity/team/task-board/schedule tools are protected and never blocked; effective Main only, Sub immune, realpath subtree matching, hot reload; **Main cannot run bash under strict** (read-only commands cannot be determined statically). Settings fields: `identity.lead.charterEnabled`, `identity.toastWarnings`, `gate.enabled`, `delegation.strict`, `delegation.strictWorkspaces`; research: [STRICT_DELEGATION_RESEARCH](https://github.com/Turroise/dsh-agent-factory/blob/main/docs/STRICT_DELEGATION_RESEARCH.md).
- **Cost gate**: single source `$DSH_HOME/agent-identity/policy.json` (compat symlink `$DSH_HOME/cost-gate/policy.json`); **v0.0.6 default 16-key matrix** `<role>.<level>.<origin>.<schedule>`: `role=main|sub`, `level=project|task`, `origin=user|bridge` (createdBy), `schedule=scheduled|unscheduled`; all `*.scheduled` default `true` (including `main.project.user.scheduled` / `main.project.bridge.scheduled`), all `*.unscheduled` default `false`; `gate.modelGateRules` take precedence over the matrix when matched; legacy `gate.bypass` is readable/writable but ignored for gating; soft windows 08:40–09:00/13:40–14:00, hard windows 09:00–12:00/14:00–18:00 (Mon–Fri, Beijing time), weekends and announced/holiday windows (`low-price-windows.txt` + cost-meter) are cheap; soft windows price at soft and hard windows at hard (a route without a schedule that is forced through gating by a rule/matrix is priced by the `default` schedule); per-turn `[cost-gate]` line (a gated non-cheap turn also registers the automatic low-price wake watch); `AGENTS.md` gets the cost-gate block (strippable by metered-strip) and a rules block that is not stripped; procedures live in the installed `cost-gate` skill; default `gate.autoPause.enabled=false`; scripts in `$DSH_HOME/cost-gate/bin/{enter_cheap.sh,cost_gate.sh,gated_run.sh,cost_gate_status.sh}`.
- **External harness & engineering advice**: the `dsh_bridge` tool is available in DSH sessions; the CLI is installed at **`$DSH_HOME/agent-identity/bin/dsh-bridge`** (usually `~/.dsh/agent-identity/bin/dsh-bridge`; same directory holds `dsh-brief`/`agent-identity`). Give that absolute path to a model in another harness (`list --json`, `send <sid> "…"`, `reply "…"`, `escalate "…"`, `create --cwd <dir>` defaults to Sub, `wait`, `brief`; `reply`/`escalate` need `--from-session` or `DSH_SESSION_ID` to auto-resolve the target); stop using it after uninstall; reinstalling restores it. Prefer `.git` for project/task management and keep workspace paths mapped 1:1 to real directories.

### 5. v0.0.5 message presentation, interaction mode and rollback

Keeping the v0.0.4 experimental delivery/waiting behavior, v0.0.5 makes message presentation, interaction mode and Sub autonomous testing policy settings (hot reload) that can be rolled back individually or as a batch:

- **Headers and feedback presentation (defaults)**: Main→Sub arrives as a plain user bubble (`source={kind:'user',form:'user'}`) and **keeps the readable identity header by default** (`identity.messageHeaders.main=true`; `false` strips it); Sub→Main keeps the readable header (`identity.messageHeaders.sub=true`) and defaults to source `dsh-bridge` showing the request bubble "收到执行请求" (`identity.subFeedbackStyle='request'`); `'bubble'` switches Sub→Main to a plain user bubble, only for Main targets. Change via the settings page or `policy.json`/`agent_identity_policy`; hot reload; `subFeedbackStyle` is editable only in `bidirectional`, and under `monitoring` the settings page freezes it with a reason and omits it from the save patch (the backend keeps the stored value).
- **Interaction mode (mutually exclusive, equal priority)**: `identity.interactionMode` = `monitoring` (default: the Sub lands results and acceptance evidence, and the Lead relies on subagent/team reports or an explicit user request instead of auto-watching/polling) or `bidirectional` (Lead↔Sub direct `dsh_bridge`, steer by default, one consolidated report). Both keep small-gate self-decision, major-gate `[NEED_LEAD_DECISION]`/`escalate`, at most one final report, no double-send for AgentTeams/handoff delivery, and long-turn hold/wait for a verdict. Rules are injected on every assembly through the dynamic section `agent-identity:coordination` (no history/`AGENTS.md` writes).
- **Sub agent autonomous testing**: `identity.subagentAutonomousTesting` is `true` by default; a Sub acts as secondary coordinator and may use agent-teams/subagent to spin up a sub-team for functional regression, A/B comparison, boundary/exception and performance/consistency verification as needed; the sub-team returns concise summaries only, and the Sub verifies independently and decides. With `false`, no sub-team is spawned: decide directly or escalate only major gates. Every Sub test and decision must be designed from scientific facts and the project hypothesis, and the final approach chosen from scientific facts, statistics and the hypothesis level; Main gets no testing details.
- **Unchanged v0.0.4 capabilities**: Host-native delivery with default `agent.steer()` (fall back to `agent.followup` when the Host agent lacks steer; fall back to RPC `mode:'steer'` when unavailable); external `POST /agent-identity/bridge/send`; 60s idempotent dedup for `reply`/`escalate`; `pending-bridge.json` (12h TTL, startup prune) with `turnResident.registerHoldProbe('dsh-bridge')`; the `dsh-longer-turn` 0.1.1 contract; lossless JSON; and the 0.0.3 readable headers/`links.json`/bundled skill/rules block/header slot.

### 8. v0.0.7 Subagent wrap-up, finish review, settings groups and rollback

Keeping the v0.0.4–v0.0.6 capabilities and the v0.0.7 rename (see §7), v0.0.7 adds Main wrap-up defaults and a 5-page settings layout:

- **Four switches (`policy.subagents`, all `true` by default)**: `disableAutoProgressCheck` (forbid Main from automatically/periodically checking Sub progress: no polling, no sleep-polling, no watch/sentinel just for progress; rely only on subagent/team reports or an explicit user request), `disableWaitAgent` (hide and deny `wait_agent` for effective Main; Sub unaffected), `finishReview` (the first `turn_resident_finish` in a long turn returns a Review Packet and is denied; check the turn's original user request/todo/unfinished timeline/active subagents; continue internal rounds if incomplete, then call again), `wrapUpSubagents` (after the review passes, notify active subagents to stop starting new work, save artifacts and report briefly; after a 60-second grace interrupt/force-stop; native descendants + bridge-created independent Subs linked via `links.json`; a registry-only `createdBy=dsh-bridge` Sub without links is excluded; fail-open). Sub and non-resident long turns never enable review/wrap-up.
- **Five settings pages**: `agent-identity` Identity & prompts, `agent-identity-subagents` Subagents & interaction, `agent-identity-wrapup` Long-turn wrap-up, `agent-identity-gate` Cost gate, `agent-identity-maintenance` Registry & maintenance (`identity.registryRetentionDays`, default 30, integer ≥1); each page has one save/reset entry and still submits the full contract.
- **Interaction linkage and gate copy**: `interactionMode` sits above `subFeedbackStyle`; feedback presentation is editable only in `bidirectional`, frozen under `monitoring` (disabled + reason) and omitted from the save patch; matrix/rule copy states "with schedule (scheduled) / no schedule (unscheduled)", on = that price-window type passes the gate, off = pass directly; 16-key matrix defaults remain as in v0.0.6.
- **Rollback**: full rollback `git revert HEAD` (when HEAD is the v0.0.7 release commit) or `git checkout v0.0.6`, then migrate back to `dsh-agent-identity@0.0.6` per §7; behavior-only rollback: set `subagents.{disableAutoProgressCheck,disableWaitAgent,finishReview,wrapUpSubagents}` to `false` via the settings page or policy; cost gate back to old 8-case behavior: `main.project.{user,bridge}.scheduled=false` and clear `modelGateRules`; the data directory is not migrated, so rollback loses no data. Full migration/rollback: [docs/releases/v0.0.7.md](https://github.com/Turroise/dsh-agent-factory/blob/main/docs/releases/v0.0.7.md).

> [!WARNING]
> **Known boundary of bubble mode**: with `identity.subFeedbackStyle='bubble'`, a Sub→Main message has `source.kind='user'` and is indistinguishable from real human input — a whole-sentence "结束本轮" / "收尾吧" / "wrap up" etc. may trigger natural-end, and a text-less `/long-turn` arm may consume the arm. The default `request` (source `dsh-bridge`) is safe; bubble is not recommended for important scenarios. Enable it only with this boundary in mind.

**Rollback**:

```bash
# Full rollback to v0.0.4 (when HEAD is the v0.0.5 release commit)
git revert HEAD
# Or restore only the v0.0.4 presentation behavior (settings page / policy.json; old Main→Sub stripped headers):
#   identity.messageHeaders = { main:false, sub:true }
#   identity.subFeedbackStyle = "request"
#   (old fixed prompt behavior needs a full code rollback; deleting just the 4 new keys yields v0.0.5 defaults: headers on/request/monitoring/autonomous testing on)
# Or restore the RPC delivery path only (reload/restart the plugin after editing):
#   - remove the hostDelivery branch in lib/bridge.js and go back to sendPrompt RPC
#   - remove the /agent-identity/bridge/send preference in bin/dsh-bridge.mjs
#   - optionally delete runtime sidecars (recreated on next start):
rm -f "$DSH_HOME/agent-identity/pending-bridge.json" "$DSH_HOME/agent-identity/delivery-dedup.json"
```

> After rolling back to v0.0.4, the old RPC path defaults to `mode:'queue'` (only `--steer` selects `mode:'steer'`); messages keep the readable identity header. You can roll back the RPC path only without uninstalling the plugin or deleting data. See `docs/releases/v0.0.5.md` for full version rollback.

### 6. v0.0.6 cost-gate routing, matrix, custom rules and automatic low-price wake (with rollback)

v0.0.6 changes only the cost-gate domain (routing, matrix/rules, creation origin, automatic low-price wake) and the matching settings controls; message delivery, waiting and prompt behavior stay as in v0.0.5:

- **Realtime model routing (fixes the opendesign misjudgment)**: provider/model resolution prefers the explicit `assembleContext.modelSelection` selection → `agent.model.current()` (live runtime selection, effective from the first turn after a model switch) → `session.requestHeader().config` → `agent.options`. Fixes a stale `provider` in the request header making a current schedule-less model (e.g. `opendesign/deepseek-v4.1-flash-eco-1214`) look gated; without a schedule and without a forced rule/matrix entry → `gated=false`, `price='cheap'`, no cost-gate line injected.
- **16-key `gate.identityMatrix`**: 16 boolean keys `<role>.<level>.<origin>.<schedule>` (`role=main|sub`, `level=project|task`, `origin=user|bridge`, `schedule=scheduled|unscheduled`); defaults are all `*.scheduled=true` (including `main.project.*.scheduled`; no implicit Main/project exemption) and all `*.unscheduled=false`; `true`=gated, `false`=not gated; missing keys normalize to defaults and partial patches deep-merge; legacy `gate.bypass` stays validated/writable but **does not decide gating** (`--explain` reports `legacy bypass ignored`); unknown role/level, local `local-*` and `gate.enabled=false` still fail open. The settings page "Cost gate" card renders 8 rows (Main/Sub × Project/Task × User-created/dsh-bridge-created) × 2 columns (has schedule / no schedule) switches; saving writes all 16 keys and no `bypass`.
- **Custom `gate.modelGateRules`**: array of at most 100 `{provider, model, gated}` entries; provider/model are non-empty (trimmed exact match, case-sensitive) and support `*`; precedence is exact provider+model > `provider/*` > `*/model` > `*/*`; a matched rule takes priority over the matrix (`gateSource='model-rule'`): `gated=true` forces gating (a route without a built-in schedule is priced/next-cheap computed from the `default` schedule), `gated=false` never gates; unmatched routes fall back to the matrix (`gateSource='identityMatrix'`). Invalid/duplicate provider+model entries are rejected by policy validation; the settings page adds/edits/removes rules, marks empty provider/model rows invalid, disables saving and sends no POST. `agent-identity eval --explain` prints `createdBy/gateSource/matrixKey/gate/modelRule/legacyBypass`.
- **Creation origin `createdBy`**: `user` (user-created/default) or `dsh-bridge` (created via bridge; `create` defaults to Sub). `resolveIdentity` → persisted in registry (older entries inferred from `source==='bridge'`) → `agent_identity_status` `effective.createdBy` → matrix `origin` and `gateDecision.createdBy`; manual/global identity overrides do not change the creation origin; shell env `DSH_AGENT_CREATED_BY`, CLI `--created-by user|bridge|dsh-bridge`, and `gate-eval.sh`/`enter_cheap.sh`/`cost_gate.sh`/`gated_run.sh` propagate it end to end.
- **Automatic low-price wake `cost-gate-low-price`**: when `gateDecision` is `gated=true`, `price!=='cheap'` and `waitSeconds>0`, each Host assembly of `agent-identity:cost-gate` fire-and-forgets `ensureLowPriceWake`, which registers `{kind:'time', name:'cost-gate-low-price', maxFires:1}` for the next cheap boundary through the optional `ctx.get('watchers')` (turn-watcher service); the same target is reused, stale active auto watches for another target are cancelled first (`cancel(..., 'cost-gate-reschedule')`), concurrent in-flight assemblies register once, and a missing watchers service/errors fail soft (never throws); no sleep, no `--force`, no dependency on `dsh-longer-turn`, and no calls to `dsh-pause-resume` pause/resume.
- **Settings copy**: `subFeedbackDesc` now reads "How a Sub’s feedback to the Main appears in the Main message stream (choose one)." (Chinese: 「子代理向主代理反馈时，在主代理消息流中的呈现方式，二选一。」); copy fix only, behavior unchanged.
- **`dsh-pause-resume` status**: that external plugin remains active and independent; this plugin keeps `gate.autoPause.enabled=false` and `gate.sessionPause.mode='disabled'`, neither depends on nor calls pause/resume, and leaves disabling/keeping it to the user/Lead; it is never touched here.
- **Rollback**: for a full rollback run `git revert HEAD` (when HEAD is the v0.0.6 release commit) or `git checkout v0.0.5`. To restore only the old 8-case gating behavior without deleting code, set `main.project.{user,bridge}.scheduled` to `false` in `gate.identityMatrix` (keep the other `*.scheduled=true` and `*.unscheduled=false`) and empty `gate.modelGateRules=[]` (legacy `gate.bypass` is ignored and cannot restore it); automatic low-price wake has no dedicated policy switch — stop it by rolling back the code or running without a watchers service (fail-soft). Reclassify `createdBy` with `--created-by user` or a code rollback.

### 7. v0.0.7 rename: dsh-agent-factory and migration

Starting with v0.0.7 the package name, npm package, GitHub repository and Cordis bundle/entry id are `dsh-agent-factory`; runtime data paths, environment variables, HTTP routes/headers, prompt section ids, tool/CLI names and `AGENTS.md` managed-block markers stay unchanged for compatibility with existing installs.

- **Name changes**: npm package `dsh-agent-identity` → `dsh-agent-factory` (from 0.0.7 new releases go only to `dsh-agent-factory`; the old `dsh-agent-identity` keeps versions up to 0.0.6 and receives no new releases); GitHub repository is now `Turroise/dsh-agent-factory` (old URLs redirect automatically); `package.json` name/version/repository/homepage/bugs are updated. An intermediate name briefly used during the rename was never pushed or published to npm/GitHub and needs no migration; this is the first public rename from `dsh-agent-identity` to `dsh-agent-factory`.
- **Bundle/entry id**: in `cordis.patch.yml`, `id` changes from `agent-identity` to `agent-factory` and `name` to `dsh-agent-factory`; `config.home` stays `dshHomePath('agent-identity')` (data directory is not migrated).
- **Upgrade/migration** (back up profile `package.json` and `cordis.patch.yml` first, confirm there are no active sessions/long turns; run these on the host as the user):

```bash
dsh plugin --profile web remove dsh-agent-identity
dsh plugin --profile web add dsh-agent-factory@0.0.9
# Or from a local source checkout:
bash scripts/install.sh --dry-run
bash scripts/install.sh --allow-real-profile --install-plugin
```

  Restart/reload `dsh web` and confirm the plugin list shows `dsh-agent-factory` (new entry `include:agent-factory`); the old `include:agent-identity` entry must not remain active at the same time.
- **Kept compatible (unchanged)**: data directory `$DSH_HOME/agent-identity/` (policy, registry, links, prompts, skills record, logs, backup), `$DSH_HOME/cost-gate/`, `$DSH_HOME/skills/cost-gate/`; `DSH_AGENT_*`/`DSH_AGENT_IDENTITY_*` environment variables; `/agent-identity/*` HTTP routes and the `x-dsh-agent-identity` header; `agent-identity:*` prompt section ids; `agent_identity_*`/`dsh_bridge` tool names; `agent-identity`/`dsh-bridge`/`dsh-brief` CLI names; `AGENTS.md` managed-block markers `<!-- dsh-agent-identity:... -->` and the legacy disable block; client settings section ids and `locale` namespace `agent-identity`. The uninstall script now removes the new package name `dsh-agent-factory`; for an old profile complete the migration above first (or uninstall with 0.0.6).
- **Historical versions**: old tags/Release assets and the old npm package keep their historical names; `docs/releases/v0.0.{1,2,4,5,6,7}.md` keep their original package names/commands (only repository links point to the new repository).

### 9. v0.0.8 DSH 0.3.0-rc.5 client module registration compatibility and PTC finish-review fix

v0.0.8 contains two fixes. First, DSH 0.3.0-rc.5 client module registration compatibility: the module `id` and `PLUGIN_ID` registered by `lib/client.js` through `window.__ModuleLoader__.load` change from the old `dsh-agent-identity` to the package name `dsh-agent-factory`, fixing DSH 0.3.0-rc.5's `client-modules: could not load "dsh-agent-factory" ... loaded without registering "dsh-agent-factory"` error that left the client plugin inactive. Second, the finish-review loop inside PTC (`run_code`) (t63): outer `run_code`/`cua_run_code` (including MCP aliases such as `mcp__*__cua_run_code`) no longer markProgress (inner tool calls are still counted individually), so a Review Packet returned by `turn_resident_finish` inside PTC is not reset by the enclosing `run_code` into an infinite loop; when the Host (`dsh-longer-turn` v0.1.4+) provides `turnResident.registerFinishGuard(id, fn)`, the plugin registers a guard and finish returns a **normal tool result** `{accepted:false, code, message, retryAfterMs?}` carrying the Review Packet / wrap-up notice / grace wait instead of throwing `ToolCallError` (`retryAfterMs`: Review=0, NOTIFIED/PENDING=remaining grace milliseconds; after the grace expires, subagents are force-closed and finish is allowed); older hosts (e.g. 0.1.1) keep the pre-execute fallback. Only resident long turns of Main are affected; Sub never triggers it; guard exceptions fail open. HTTP routes `/agent-identity/*`, the `x-dsh-agent-identity` header, `AGENTS.md` managed-block markers, settings section ids, DOM events/data attributes, the locale namespace and tool/CLI names stay compatible; data, policy and prompts need no migration.

```bash
# Upgrade (back up the profile first; a local source checkout can also rerun install.sh)
dsh plugin --profile web add dsh-agent-factory@0.0.8
# Then restart dsh web (loads the new host plugin code and registers the finish guard; the client fix only needs a refresh) and refresh the browser; confirm plugin dsh-agent-factory with fiberPhase=active
```

Offline verification: full suite **249/249 PASS** (v0.0.7 baseline 244 + 5 new t63 tests), `self_test.sh` **149/149**. After a live upgrade, restart `dsh web` to load the new host plugin code and register `registerFinishGuard`; a page refresh alone only updates the client module.

For full notes and verification records see [docs/releases/v0.0.8.md](docs/releases/v0.0.8.md).

### 10. v0.0.9 historical-session identity badge 404 fix

Opening a historical session showed "Identity unavailable" in the session header badge, with `GET /agent-identity/session?sessionId=<old>` returning 404: old sessions are not in the live sessions/agents lists, and `ensureObserved` only inspected live sessions/registry, returning null. v0.0.9 makes `ensureObserved` async and keeps the live fast path (`sessions.get` / `agents.get` / `service.status`); on a miss it reads persisted session records via `ctx.sessionQuery.listSessions()`, matches `record.header.id`, and calls `service.observe({ sessionId, header, cwd })` (preserving origin/delegationDepth/parentSession/title, so subagent/child origins of old sessions are not misclassified as Main); if `sessionQuery` is unavailable or still has no match, it observes a minimal synthetic header `{ id }` with `cwd: ''` resolved as auto Main (only the first occurrence logs a warning); only invalid input such as an empty `sessionId` still fails. `agent_identity_status`/`agent_identity_override`, `GET /agent-identity/session`, `POST /agent-identity/session/override`, and `dsh_bridge` send sender resolution now `await` it. HTTP routes `/agent-identity/*`, the `x-dsh-agent-identity` header, `AGENTS.md` managed-block markers, settings section ids, DOM attributes, locale namespace and tool/CLI names stay compatible; data, policy, config and prompts need no migration; the client is unchanged.

```bash
# Upgrade (back up the profile first; a local source checkout can also rerun install.sh)
dsh plugin --profile web add dsh-agent-factory@0.0.9
# Then restart dsh web to load the new Host code (client unchanged, no rebuild/extra refresh needed); confirm plugin dsh-agent-factory with fiberPhase=active
```

Offline verification: full suite **254/254 PASS** (v0.0.8 baseline 249 + 5 new t65 tests), `self_test.sh` **149/149**. After a live upgrade, `dsh web` must be restarted to load the new Host code.

For full notes and verification records see [docs/releases/v0.0.9.md](docs/releases/v0.0.9.md).

## Rollback / Uninstall

> [!WARNING]
> Stop active long turns and sessions before rolling back/uninstalling; do not use only the Plugins page uninstall button instead of `scripts/uninstall.sh` (it does not remove the installer-written `AGENTS.md` blocks, wrappers, symlink or bundled skill). Covers plugin-written content only; **keeps `$DSH_HOME/agent-identity/` data by default** (policy, registry, links, logs, backups, custom `prompts/`), and only `--purge` deletes it; restart/refresh the browser. Uninstall removes the `dsh-bridge` tool/CLI, identity UI, both prompt blocks and the unedited `cost-gate` skill (user-edited skills are preserved with a warning); external harnesses must stop using `dsh-bridge` after uninstall (reinstall restores it). Old `dsh:metered-only` blocks are not managed by this plugin's uninstall.

```bash
# Full uninstall (prompt block, wrappers, symlink, plugin package/identity UI and dsh-bridge tool; keeps data)
bash scripts/uninstall.sh --allow-real-profile --remove-plugin
# Sidecar only (prompt block, wrappers, symlink), keeping the plugin package:
bash scripts/uninstall.sh --allow-real-profile
# Also delete the data directory (prompts/ kept by default; --purge requires typing PURGE and snapshots first):
bash scripts/uninstall.sh --allow-real-profile --remove-plugin --purge
# List backup directories first (use the actual name from --list; it may be install-* / uninstall-* etc.):
bash scripts/rollback.sh --list --dsh-home "$HOME/.dsh"
# Roll back installer writes from the chosen backup directory (does not remove the plugin package; install-<stamp> shown as an example):
bash scripts/rollback.sh --backup "$HOME/.dsh/agent-identity/backup/install-<stamp>" --dsh-home "$HOME/.dsh" --allow-real-profile
```

Verify: after uninstall both `dsh-agent-identity:cost-gate` and `dsh-agent-identity:rules` blocks are gone from `$DSH_HOME/AGENTS.md` while the rest (including old `dsh:metered-only` blocks) remains; the unedited `$DSH_HOME/skills/cost-gate/SKILL.md` is removed; `$DSH_HOME/agent-identity/bin/` wrappers are removed (data directory deleted with `--purge`); with `--remove-plugin` the plugin list, header/settings UI and `dsh_bridge` tool disappear; restart `dsh web` to apply.

## <details><summary>How it works & compatibility matrix</summary>

### Architecture

- **Host plugin (`lib/index.js`)**: identity/bridge/policy tools and routes `/agent-identity/{session,policy,settings,workspaces,bridge/create,bridge/send,bridge/pending,bridge/pending/clear}` (loopback Host only); dynamic `systemPrompt.section` (identity/role/Lead charter/coordination rules, no history writes); injects the `[cost-gate]` line (order 4711); registers shellEnv, `agent/pre-step`/`agent/request` stripping, host-native delivery (`lib/delivery.js`), the pending hold probe (`lib/pending-bridge.js`), `dsh-longer-turn` cooperation, and optional watchers low-price wake (`lib/gate-wake.js`, fire-and-forget/fail-soft).
- **Client UI (`lib/client.js`)**: the header switch hooks `conversation.session.header.actions` (order -11, immediately left of the preset label and right of the session title), and settings hook `settings.section`; it matches the preset label's typography (12px / 22px / tertiary gray) while marking the active segment in primary color/opacity 1/500 weight and inactive segments at 0.72 opacity (manual/global badges use secondary color); same-origin HTTP + poll; Chinese/English i18n and `--dsw-*` tokens.
- **Install/uninstall/rollback**: `install.sh` is dry-run by default (`--allow-real-profile` writes managed block/policy/prompts/scripts/wrappers; optional `--disable-legacy`/`--install-plugin`; never restarts; the original `AGENTS.md` is backed up into the same `install-<stamp>/` via `install-prompt --backup-dir DIR`, which the installer sets to `$BACKUP`); `uninstall.sh` keeps data by default, `--purge` snapshots then deletes; `rollback.sh --list` lists backups and `--backup <dir>` restores from the chosen directory.
- **State**: `$DSH_HOME/agent-identity/{policy.json,registry.json,links.json,skills.installed.json,pending-creates.json,pending-bridge.json,delivery-dedup.json,prompts/,logs/,backup/}`; bundled skill at `$DSH_HOME/skills/cost-gate/SKILL.md`; scripts and symlink under `$DSH_HOME/cost-gate/`; prompt blocks (cost-gate + rules) in `$DSH_HOME/AGENTS.md`.

### Compatibility matrix

| Item | Support / verification status |
| --- | --- |
| DSH | **0.3.0-rc.4** (Node.js ≥ 22, `engines.dsh >=0.3.0-rc.4 <0.4.0`); other versions unverified |
| Official packages | None replaced/patched (pure bundle + client UI; injects `dsh-client-locale`, `dsh-client-ui-settings`, `dsh-client-ui-conversation`) |
| Theme / integrations | No hard theme dependency (`--dsw-*` tokens + fallback); optional `dsh-longer-turn` 0.1.1 (`dsh-bridge` source allowlist, `probe:dsh-bridge`, `notifyHoldChanged`; 0.1.0/0.0.9 auto-degrade with a 30s recheck when notify is missing), optional Host `watchers` (turn-watcher service; automatic low-price wake fails soft when absent), `dsh-cost-meter`, legacy `metered-strip-local` (compatible/idempotent) |
| Runtime / install | Node.js ≥ 22; bash; dry-run by default; `--dsh-home DIR --allow-real-profile` isolated trial |
| Unsupported / unverified | Other DSH major versions; npm auto-publish outside GitHub Actions; full cold-start restart after the import fix; live ≤3-new-session reuse; real Host watcher firing for the automatic wake and live clicks on the matrix/rule controls |

</details>

## Known Limits & Unverified

### Known limits

- **Main cannot run bash under strict**: read-only commands cannot be classified statically; turn strict off or delegate externally.
- **Auto-pause disabled**: `gate.autoPause.enabled=false`; session-level pause is left to a later version; manual `dsh-pause-resume` unaffected.
- **Old `dsh:metered-only` blocks**: outside this plugin's uninstall management (separate cleanup).
- **Legacy cost-gate cleanup**: use `--disable-legacy` in old scattered setups; old directories (`~/.dsh/cost-gate/plugin/`, `~/.dsh/gate-clock/`, etc.) need separate cleanup.
- **Data kept**: default uninstall keeps `$DSH_HOME/agent-identity/` (policy/registry/logs/backups/custom prompts); only `--purge` deletes.
- **v0.0.4/v0.0.5 experimental delivery**: Host-native delivery relies on `agents.get`/`sessionController.resolveAgent` and falls back to RPC when unavailable (a host-available delivery failure does not fall back again); startup pending pruning treats only in-process `agents.get`/`sessions.get` as live, so pending records of cold-but-valid sessions are cleared on hot reload (only the hold marker before that session resumes is affected); dedup covers only `reply`/`escalate` (60s, not `send`), and a skipped duplicate returns `duplicate:true, skipped:true`; `dsh-longer-turn` 0.1.0 lacks `notifyHoldChanged` and the source allowlist, so releasing a hold can take up to 30 seconds (recheck) or the next delivery.
- **v0.0.5 bubble presentation boundary**: `subFeedbackStyle="bubble"` sets Sub→Main `source.kind` to `user`, indistinguishable from human input — whole-sentence end phrases may trigger natural-end and a text-less `/long-turn` arm may be consumed; the default `request` is safe and bubble is not recommended for important scenarios (see v0.0.5 release notes).
- **v0.0.5 interaction mode & autonomous testing**: `interactionMode` only changes the injected coordination rules (both modes have equal priority); Sub autonomous testing requires target tools (agent-teams/subagent) and spawning a sub-team consumes real quota — decide per task and cost gate.
- **v0.0.6 matrix/rules/routing**: old policies missing `identityMatrix`/`modelGateRules` normalize to defaults (all `*.scheduled=true`, all `*.unscheduled=false`, no rules); legacy `gate.bypass` remains writable but does not affect gating; `modelGateRules` matching is trimmed exact/wildcard and case-sensitive, and a route without a schedule that is gated by a rule/matrix is priced by the `default` schedule; unknown role/level, `local-*` and `gate.enabled=false` still fail open; model routing prefers explicit `modelSelection` and `agent.model.current()`, falling back to requestHeader/options when live interfaces are unavailable.
- **v0.0.6 automatic low-price wake**: depends on the optional Host watchers service; offline/stub probes verified the registration contract, reuse/cleanup and fail-soft, but firing the real Host watcher at the next cheap boundary has not yet been observed on a real host (this release task neither restarts nor installs live); the watch target includes current seconds/milliseconds and a re-assembly may cancel and re-register, while a session keeps at most one active auto watch; independent of `dsh-longer-turn`/`dsh-pause-resume`.
- **v0.0.6 settings old-API compatibility**: when a response lacks `identityMatrix`/`modelGateRules` the client falls back to defaults; `GET /agent-identity/settings` `effective` may not carry these two fields (the client reads policy; partial `effective` keys override, the rest fall back to policy/defaults).
- **v0.0.7 wrap-up/settings boundaries**: Review Packet and wrap-up apply only to Main's resident long turns; Sub/standby/non-resident sessions are not intercepted; missing `turnResident`/`timeline`/`subagents` services fail open (Packet marks unavailable); a bridge-created independent Sub must be linked via `links.json` (`lead`/`lastInbound`) and have role=sub — a registry-only `createdBy=dsh-bridge` Sub without links is excluded (prevents cross-task stops); the grace is 60 seconds, and interrupt/force failures only warn and let Main finish; `wait_agent` uses agent-scoped `tools.restrict` plus pre-execute/guard, and hot toggling is best-effort for already-running agents; after the 5-page split an old cached client still renders the old page (backend API compatible) — refresh the browser after upgrade; deprecating the old npm package is an npm owner action.

### Unverified items (offline / shadow / core coverage only; not product failures)

- **Full cold start after the fix**: live install, in-process plugin reload, and the real Chromium header Main|Sub switch and Settings > Agent identity page were verified on 2026-12-22; a full `dsh web` cold restart after adding `peerDependencies` has not yet been repeated (the fix is active via reload).
- **Live ≤3-new-session reuse**: covered by the isolated end-to-end/DOM/Chromium harness; not yet done live.
- **npm registry install verification**: pre-release validated with `npm pack` manifest/unpack; registry end-to-end follows after npm publish.
- **Strict / settings live interaction**: the settings page renders live; clicking the strict workspace tree and saving in the real UI is not yet done (DOM/component and harness screenshots cover it).
- **v0.0.6 automatic low-price wake / new settings controls live**: the 16-key matrix and rule-list controls and real Host watcher firing were verified only by isolated/headless probes; live clicking/saving and watcher wake await later install/restart verification.
- **v0.0.7 five settings pages & wrap-up live**: 5-page switching, freeze interaction clicks, Review Packet/wrap-up and `wait_agent` flows are covered only by component/headless tests; real Chromium and live wrap-up await later install/restart verification.

### Permissions & security boundaries

- Real profile writes and `dsh web` restarts require explicit user approval; the installer defaults to dry-run; isolated trials write to a separate `DSH_HOME`.
- The public tree contains no local paths, user/group names, hostnames, session UUIDs or credentials; pre-release scanning covers the current tree and tarball; history is not rewritten.
- The prompt blocks (rules + cost-gate) and the bundled `cost-gate` skill contain generic rules only (`$DSH_HOME` placeholders); no hardcoded windows, local paths, local-model details or pause procedures; they do not copy other content of the user's `AGENTS.md` or local private data.

## License & acknowledgments

MIT License, see [LICENSE](LICENSE) (Copyright (c) 2026 Turroise). Reference/interop projects: `dsh-longer-turn` (long-turn cooperation contract, MIT), `dsh-pause-resume`/`dsh-later`/`dshmarket` (plugin packaging and client UI convention references under their own licenses); this plugin is an independent implementation and does not copy/redistribute their code. DeepSeek Harness is the upstream runtime; this plugin does not modify its global installation.
