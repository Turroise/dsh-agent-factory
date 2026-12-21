# Configuration and usage details (English)

This file supplements [README.en.md](../README.en.md): identity resolution, role prompt files, strict delegation, the cost gate and policy, and external-harness usage.

## 1. Identity resolution and overrides

- **Priority**: `globalOverride` > `manual` (UI switch/`agent_identity_override`) > bridge marker (dsh-bridge-created sessions default to Sub; `create --role main` is an explicit exception) > runtime (session header `origin=subagent` or `delegationDepth>0` → Sub; `origin=side|rewind` inherits the parent) > normal session (Main) > unknown (managed, fail-open: no Lead grant, message identity downgraded to External).
- **project/task level**: the nearest ancestor containing `.git` is the project root; cwd equal to the root = project, a true subdirectory = task; without git, if the project root has `AGENTS.md` and cwd is under `tasks/<name>`, it is a task, otherwise project.
- **Manual UI switch**: the session header `Main | Sub` segmented switch; badges show `Auto` / `Manual` / `Global`; `Manual` offers "restore auto"; `Global` locks the segments because `policy.identity.globalOverride` has priority. Switching a runtime-subagent session to Main applies immediately and shows a 5-second warning toast (with "restore auto"; `identity.toastWarnings=false` disables only this warning).
- **Global override**: `policy.json` `identity.globalOverride` (`null` means unset). Modify with the `agent_identity_policy` tool or `agent-identity policy --set/--patch-file`; policy edits hot reload without restart.
- **Cross-session message identity**: `dsh_bridge send` prefixes `<agent-identity sender="Lead|Member|External" name="…" role="Main|Sub|Unknown" level="project|task" session="…"/>`; external harnesses may pass `--from-session` / `--from-name`; unknown senders are labeled External.
- **Tools**: `agent_identity_status`, `agent_identity_override`, `agent_identity_policy`, `agent_identity_delegation`, `dsh_bridge`.
- **HTTP routes (loopback Host only; writes require same-origin headers)**: `GET /agent-identity/session`, `POST /agent-identity/session/override`, `GET|POST /agent-identity/policy`, `GET /agent-identity/settings`, `GET /agent-identity/workspaces`, `POST /agent-identity/bridge/create`.
- **Other commands**: `agent-identity eval --explain` shows the gate decision; `agent-identity status --json` shows current identity and gate; `agent-identity policy --validate` validates the policy.

## 2. Role prompt files (Lead / Sub)

- **Default location**: `$DSH_HOME/agent-identity/prompts/lead.md` and `sub.md` (`sub.md` may be empty). The installer writes the official templates and records `version`, `installedAt`, `lead`, `sub` (official sha256) in `prompts/.installed.json`.
- **Read priority**: `policy.json` `prompts.lead` / `prompts.sub` (explicit external path; supports `$DSH_HOME`, `~`, home-relative paths) > `$DSH_HOME/agent-identity/prompts/<kind>.md` > built-in default (Sub defaults to empty). Files are read on every prompt assembly, so edits apply without a restart; missing, unreadable or blank files fall back to the built-in default; never written into session history/`AGENTS.md`.
- **Customize**: edit `lead.md` / `sub.md`, or point `policy.prompts.*` at any path (explicit external paths are never touched by install/upgrade/uninstall/`--purge`).
- **Upgrade**: unedited files (sha equals the install record) sync with the official template; **user-edited files are never overwritten** (reports `preserve-user-edit` and keeps the record); missing files are recreated from the official template; with no `.installed.json` record nothing is overwritten, and a baseline is recorded only when the content exactly equals the new official template; unreadable files are preserved.
- **Uninstall**: `uninstall.sh` keeps `prompts/` by default (part of the data directory); only `--purge` (real writes + typing `PURGE`) removes it, after snapshotting `prompts/` into `$DSH_HOME/agent-identity-backup-purge-<stamp>/`.
- **Official templates**: shipped at `prompts/official/lead.md` and `prompts/official/sub.md` (downloadable: `https://raw.githubusercontent.com/Turroise/dsh-agent-identity/main/prompts/official/lead.md` and `.../sub.md`).
- **Commands**: `agent-identity install-prompts [--dry-run] [--json]`, `agent-identity prompts-status [--json]`; `install.sh --no-prompt-files` skips writing them.

## 3. Strict Delegation and the settings page

- **Config**: `policy.delegation = { strict:false, strictWorkspaces:[], blockedTools:[…] }`; default `strict=false`, `blockedTools` defaults to `['write','edit','apply_patch','bash','run_code']` (read-only; never submitted from the settings page).
- **Protected tools (never blocked)**: `dsh_bridge`, `subagent`, `subagent_fork`, `workflow`, `send_message`, `list_agents`, `wait_agent`, `interrupt_agent`, `ask_user_question`, `skill`, `todo_write`, `read`, `grep`, `glob`, `list`, `status`, `bridge`, `identity`, `settings`, plus every `agent_identity_*`, `agent_teams_*`, `task_board_*`, `schedule_*`; the effective list is readable from `GET /agent-identity/settings`.
- **Scope**: effective Main only; Sub immune; workspace paths are matched by realpath subtree (`/a` does not match `/ab`); policy is reloaded on every tool call, so changes hot reload without restart.
- **Deny semantics**: returns `StrictDelegationError` / `STRICT_DELEGATION_DENIED`, increments a counter and writes `logs/delegation.log`.
- **Known limitation**: under strict, Main cannot run `bash` (read-only commands cannot be determined statically); if the Main agent in that workspace needs `bash`, turn strict off or delegate/run externally.
- **Settings page (`settings.section`, id=`agent-identity`) fields**: `identity.lead.charterEnabled`, `identity.toastWarnings`, `gate.enabled`, `delegation.strict`, `delegation.strictWorkspaces`.
- **Research note**: [STRICT_DELEGATION_RESEARCH.md](STRICT_DELEGATION_RESEARCH.md).

## 4. Cost gate and policy.json

- **Single source of truth**: `$DSH_HOME/agent-identity/policy.json` (`DSH_AGENT_IDENTITY_HOME` / `DSH_AGENT_IDENTITY_POLICY` override; `$DSH_HOME/cost-gate/policy.json` is a compat symlink created by the installer pointing to `../agent-identity/policy.json`). Missing/invalid policy falls back to defaults with warnings; `policy --init` initializes it.
- **8-case decision matrix** (`gated = gate.enabled && hasSchedule(provider/model) && !local && !bypass[role+level]`):

| Case | Role | Level | Schedule | Gated |
| --- | --- | --- | --- | --- |
| a | Main | project | none | no |
| b | Main | project | yes | no (main-project exemption) |
| c | Main | task | yes | yes |
| d | Main | task | none | no |
| e | Sub | project | yes | yes |
| f | Sub | project | none | no |
| g | Sub | task | yes | yes |
| h | Sub | task | none | no |

- **Windows** (Beijing time, weekdays only): soft windows (stop new dispatch only) **08:40–09:00 / 13:40–14:00**; hard windows (real peak) **09:00–12:00 / 14:00–18:00**; weekends are cheap all day. Window values come from the schedule in `policy.json`.
- **Default schedule**: `providerModelOverrides` covers `deepseek-official/*`, `opencode-go/deepseek-v4.1-flash`, `magpie-wb-common/workbuddy/deepseek-v4.1-flash` → `default`; `schedule:"none"|"flat"|"off"` or no match means no schedule (never gated); `local-*` is never gated. An override may reference a named schedule and inline-override windows/timezone.
- **Holidays / announced cheap windows**: union of `$DSH_HOME/cost-gate/low-price-windows.txt` (each line `<start YYYY-MM-DD HH:MM> | <end YYYY-MM-DD HH:MM> | <note>`, start inclusive/end exclusive) and `dsh-cost-meter`'s `config.peakHolidays` (`$DSH_HOME/storages/cost-meter/ledger.json`); unreadable/malformed data falls back silently; a match means cheap.
- **Injection line**: per-turn dynamic line starting with `[cost-gate] ` (identity, gated flag, price and next cheap boundary); not injected for bypass/local sessions; `policy.gate.prompt.contextOrder=4711`, `linePrefix='[cost-gate] '`.
- **Prompt block**: the outer `<!-- dsh-agent-identity:cost-gate:begin/end -->` block in `$DSH_HOME/AGENTS.md` (with inner `dsh:metered-only` compatibility markers) contains only cost-gate rules (`$DSH_HOME` placeholders, no local paths/privacy); uninstall removes only the outer block; old `dsh:metered-only` blocks are not managed by this plugin.
- **Scripts**: installed to `$DSH_HOME/cost-gate/bin/{enter_cheap.sh,cost_gate.sh,gated_run.sh,cost_gate_status.sh,self_test.sh}` and `lib/{window.sh,gate-eval.sh}`; common flags `--role/--level/--provider/--model/--session/--at/--dow/--probe/--force/--dry-run`.
  - Pre-work gate: `bash $DSH_HOME/cost-gate/bin/enter_cheap.sh --reason "…"` (bypass returns immediately; gated sessions block until the next cheap boundary)
  - Post-work gate: `bash $DSH_HOME/cost-gate/bin/cost_gate.sh --reason "…"`; wrap long tasks with `gated_run.sh --reason "…" -- <command>`
  - Status/take: `bash $DSH_HOME/cost-gate/bin/cost_gate_status.sh [now|list|take|count]`
- **Auto-pause**: disabled by default in v0.0.1 (`gate.autoPause.enabled=false`, `gate.sessionPause.mode="disabled"`); no global pause/resume is performed; manual `dsh-pause-resume` is unaffected.
- **Long turns (`dsh-longer-turn`)**: in soft/hard windows, gated sessions should not end the long turn; the cost-gate hold probe parks the long turn until the cheap boundary; sentinel/watch wakes enter the same long turn (auto-degrades when not installed).

## 5. External harness (dsh-bridge) and project/task management

- **DSH tool**: `dsh_bridge` with `action` (`list`/`read`/`send`/`create`/`model`/`status`/`wait`/`raw`/`brief`) and other fields (`sessionId`, `text`, `steer`, `cwd`, `preset`, `role`, `provider`, `model`, `effort`, `timeoutSec`, `pollSec`, `untilFile`, `method`, `args`, `fromSession`, `fromName`, `events`, `maxChars`, `withErrors`, `force`, etc.). `send` automatically adds the sender-identity envelope; `create` registers the session as Sub by default (`role:"main"` is an explicit exception); sends check the target session's identity and model against the cost gate (`force` bypasses).
- **CLI install path**: **`$DSH_HOME/agent-identity/bin/dsh-bridge`** (usually `~/.dsh/agent-identity/bin/dsh-bridge`, a wrapper generated by `install.sh` that runs the package's `bin/dsh-bridge.mjs`); the same directory holds `dsh-brief` and `agent-identity`. **When telling a model in another harness**, give it that absolute path and usage, e.g. run `~/.dsh/agent-identity/bin/dsh-bridge list --json`; `... send <sessionId> "prompt"` (`--steer` interrupts, `--force` skips the gate); `... create --cwd <dir> [--preset <id>] [--role main|sub]`; `... read <sid> 20`; `... model <sid> <provider> <model> [effort]`; `... wait <sid> --timeout 600`; `... brief <sid>`.
- **Compatible legacy subcommands**: `list [--running] [--json]`, `read <sid> [n]`, `send <sid> "<text>" [--steer]`, `create --cwd <dir> [--preset <id>]`, `model <sid> <provider> <model> [effort]`, `status <sid>`, `wait <sid> --timeout <sec> [--poll <sec>] [--until-file <path>]`, `raw <method> '<json>'`, `brief ...`.
- **Legacy standalone dsh-bridge retirement**: the old standalone dsh-rpc package is superseded by this plugin; external harnesses should use `$DSH_HOME/agent-identity/bin/dsh-bridge`. Uninstall removes the wrapper and the `dsh_bridge` tool (add `--remove-plugin` to remove the plugin package/identity UI); external harnesses must stop using it after uninstall; reinstalling restores it.
- **Project/task management advice**: use `.git` for project/task management (`git init` at the project root) — git root = project, true subdirectories = tasks, and it is the project-root marker used by DSH instruction loading. Keep one workspace path mapped to one real directory (avoid mixed symlinks/spellings): strict delegation matches realpath subtrees and level detection uses cwd and the git root.

## 6. Uninstall and data boundaries (summary)

- Default uninstall keeps `$DSH_HOME/agent-identity/` (policy/registry/logs/backups/user-customized prompts) and the `$DSH_HOME/cost-gate/` scripts/data; only explicit `--purge` (typing `PURGE`) deletes the data directory; `--purge` first snapshots to `$DSH_HOME/agent-identity-backup-purge-<stamp>/`.
- Uninstall removes the plugin-written `AGENTS.md` managed block, the `agent-identity`/`dsh-bridge`/`dsh-brief` wrappers, the `policy.json` compat symlink and the legacy-disable block; `--remove-plugin` also runs `dsh plugin --profile web remove dsh-agent-identity` (removing the identity UI and `dsh_bridge` tool).
- Old `<!-- dsh:metered-only -->` blocks are outside this plugin's management (cleanup to be handled separately).
