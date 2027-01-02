[简体中文](README.md) | [English](README.en.md)

# dsh-agent-factory

Session identity resolution (Main/Sub, Lead/Member), dynamic Lead/Sub charters, role/level-scoped `AGENTS.md` stripping, cross-session `dsh_bridge` tool/CLI with title sanitization, strict delegation, and a `policy.json`-driven cost gate for DeepSeek Harness (DSH >=0.3.0-rc.4 <0.5.0).

> **Latest release: v0.2.0** (2027-01-02) · Compatible with **DSH >=0.3.0-rc.4 <0.5.0** · Full history in [GitHub Releases](https://github.com/Turroise/dsh-agent-factory/releases)

## Motivation

This plugin started from an attempt to proxy agy's (Antigravity's) Gemini into DSH for use: the account was banned after about five hours, leaving Gemini usable only inside the original agy. Running everything on Gemini alone was too expensive, so we let Gemini act as the main agent and call Flash models in DSH as "subagent sessions" — a big-model + small-model combination to lower cost.

We also really admire the workflow innovations from bot-plugin developers. For personal, complex workflows, however, there is still a lot of review and checking of what subagents actually did; we prefer treating a session itself as the main agent and having that main agent drive a team workflow. That is the idea behind this plugin.

## Highlights & Comparison

- **Automatic identity & two-level workspaces**: Resolves Main/Lead vs. Sub/Member from runtime origin and `.git` layout; `<project>/tasks/<task>/` is detected as `task` level even when it owns a nested `.git` repo.
- **Dynamic charters & scoped `AGENTS.md` stripping**: Injects role-appropriate charters each turn and strips `dsh:lead-only`, `dsh:sub-only`, `dsh:project-only`, and `dsh:task-only` blocks safely (unpaired markers never truncate; code fences and inline backticks are ignored).
- **Cross-session bridge & clean auto-titles**: Provides the `dsh_bridge` tool and `dsh-bridge` / `dsh-brief` CLIs (with `workspaceId`, default `steer` delivery, `send --force`, and automatic HTTP 401 launch-URL/cookie refresh), and strips bridge envelope headers from fallback and provider session titles without pinning them.
- **Policy-driven cost gate & strict delegation**: `$DSH_HOME/agent-identity/policy.json` is the single source of truth via the 16-cell `gate.identityMatrix` and `gate.modelGateRules`, with optional strict delegation and advisor-only mode (blocking `read`/`grep`/`glob`).

| Aspect | Native DSH | With This Plugin |
| --- | --- | --- |
| Identity & workspace levels | No Main/Sub or project/task distinction | Auto-resolves Main/Sub & project/task with dynamic charters |
| `AGENTS.md` scoping | Every session sees the full file | Strips `lead-only`/`sub-only`/`project-only`/`task-only` blocks |
| Bridge & auto-titles | No built-in bridge; prefixed prompts pollute titles | Built-in `dsh_bridge` tool/CLI with automatic title cleanup |
| Cost & tool boundaries | No peak/off-peak gate or delegation guard | Matrix-driven gate plus optional strict delegation / advisor-only |
| Disabled / Uninstalled | Native behavior | Cleanly restores native behavior via scripts |

## Quick Start

**Requirements**: DSH **>=0.3.0-rc.4 <0.5.0**, Node.js ≥ 22. Pair with `dsh-longer-turn` **v0.2.0+** for full long-turn integration (gracefully degrades when absent).

### 1. Isolated Trial (Optional)

```bash
git clone https://github.com/Turroise/dsh-agent-factory.git
cd dsh-agent-factory
bash scripts/install.sh --dry-run --dsh-home /tmp/dsh-try
```

### 2. Install & Enable

> [!IMPORTANT]
> Installation writes to your DSH profile, managed blocks in `$DSH_HOME/AGENTS.md`, and sidecar directory `$DSH_HOME/agent-identity/`, and may trigger hot reload. Back up your profile and ensure no long-running turns are active before passing `--allow-real-profile`. Restart `dsh web` and refresh your browser to activate.

```bash
# Install sidecar scripts, managed prompt blocks, CLI wrappers, and add the plugin
bash scripts/install.sh --allow-real-profile --install-plugin

# Or add the package directly via dsh plugin CLI
dsh plugin --profile web add dsh-agent-factory
```

After restarting, confirm `dsh-agent-factory` is active in the Plugins list, the Main/Sub identity badge appears in the session header, and the settings section is available.

## Usage

### 1. Daily Usage in DSH

1. Send your request to a normal session — it is resolved as **Main / Lead** by default and receives the delegation charter and coordination rules dynamically.
2. Delegate heavy work to native `subagent` / `subagent_fork` or Sub sessions created via `dsh_bridge create` (pass `workspaceId` on DSH 0.4 so sessions attach properly to the sidebar workspace).
3. Use HTML sentinel markers in `<project>/AGENTS.md` to scope instructions (examples inside code fences or inline backticks are never stripped):
   - `<!-- dsh:lead-only:begin --> ... <!-- dsh:lead-only:end -->` (Main only)
   - `<!-- dsh:sub-only:begin --> ... <!-- dsh:sub-only:end -->` (Sub only)
   - `<!-- dsh:project-only:begin --> ... <!-- dsh:project-only:end -->` (project level only)
   - `<!-- dsh:task-only:begin --> ... <!-- dsh:task-only:end -->` (task level only)
4. Click the header badge to override role, level, or display name, or restore automatic resolution.

### 2. External Agent / Harness Integration

External processes talk to local DSH Web via `$DSH_HOME/agent-identity/bin/dsh-bridge` (plus `dsh-brief` and `agent-identity`). On DSH 0.4, configure the launch URL once:

```bash
# Option 1: write $DSH_HOME/run/dsh-web.url (mode 0600, redacted output)
$DSH_HOME/agent-identity/bin/dsh-bridge set-url 'http://127.0.0.1:3080/?token=...'

# Option 2: export via environment variable
export DSH_WEB_URL='http://127.0.0.1:3080/?token=...'

# Common commands
$DSH_HOME/agent-identity/bin/dsh-bridge list --running
$DSH_HOME/agent-identity/bin/dsh-bridge create --workspace-id <ws-id> --role sub
$DSH_HOME/agent-identity/bin/dsh-bridge send <sessionId> "Please inspect and summarize"
$DSH_HOME/agent-identity/bin/dsh-bridge wait <sessionId> --timeout 1800 --poll 15
```

> Keep external orchestration one-way when driving DSH sub-sessions from another client (do not invoke the external client's headless CLI recursively from inside DSH sessions).

### 3. Key Settings & Defaults

Configure under **Settings → Agent Identity & Cost Gate** (writes `$DSH_HOME/agent-identity/policy.json`, hot-reloaded). Full reference: [docs/CONFIGURATION.md](docs/CONFIGURATION.md) · Tool guide: [docs/TOOLS.md](docs/TOOLS.md).

| Setting / Entry | Default | Scope | Behavior |
| --- | --- | --- | --- |
| Strict delegation (`delegation.strict`) | Off | Main in selected workspaces | Blocks `write`, `edit`, `apply_patch`, `bash`, `run_code` |
| Advisor-only (`delegation.advisorOnly`) | Off | Main in selected workspaces | Requires strict delegation; also blocks `read`, `grep`, `glob` |
| Interaction mode (`identity.interactionMode`) | `monitoring` | Global | `monitoring` (handoff file) or `bidirectional` (direct messaging) |
| Disable `wait_agent` (`subagents.disableWaitAgent`) | On | Main | Hides and denies `wait_agent`; Subs unaffected |
| Finish review (`subagents.finishReview`) | On | Resident Main turns | Returns a Review Packet before `turn_resident_finish` |
| Wrap up subagents (`subagents.wrapUpSubagents`) | On | Resident Main turns | Notifies active Subs to wrap up and interrupts after grace |
| Cost gate master switch (`gate.enabled`) | On | Global | Evaluated via 16-cell `identityMatrix` and `modelGateRules` |

## Uninstall & Rollback

> [!WARNING]
> Stop active long tasks before uninstalling or rolling back. Use the scripts below rather than the Plugins UI uninstall button so managed blocks, CLI wrappers, and backups are properly restored or removed.

```bash
# List backups and roll back installer changes
bash scripts/rollback.sh --list
bash scripts/rollback.sh --backup <backup-dir> --allow-real-profile

# Full uninstall (removes managed blocks, wrappers, compat symlink, and plugin; keeps data)
bash scripts/uninstall.sh --allow-real-profile --remove-plugin
```

Append `--purge` to delete `$DSH_HOME/agent-identity/` as well (requires typing `PURGE` and writes an external snapshot first). Restart `dsh web` and refresh your browser to restore native DSH behavior.

## Compatibility & Known Limits

| Item | Details |
| --- | --- |
| DSH Version | **>=0.3.0-rc.4 <0.5.0** (pure plugin extension; no kernel patches) |
| Ecosystem | Pairs with `dsh-longer-turn` v0.2.0+ and AgentTeams; degrades gracefully when absent |
| Scope | Focused on identity, prompt scoping, bridge, and cost policy; makes no unmeasured claims on completion rate or cost savings |

- **Loopback-only HTTP routes**: `/agent-identity/*` accepts loopback Host and same-origin requests only (non-loopback returns 403; unauthenticated CLI requests on DSH 0.4 return 401).
- **Advisor-only trade-off**: Enabling `delegation.advisorOnly` prevents Main from reading files or searching directly; pair it with clear handoff and verification expectations.
- **`gate.bypass` removed in v0.2.0**: Legacy `gate.bypass` in an existing `policy.json` is stripped on load with a warning and rejected on writes; migrate to `gate.identityMatrix` or `gate.modelGateRules`.
- Some cross-environment and DSH 0.4 upgrade flows are covered by automated tests only; test in an isolated profile before updating your main setup.

<details>
<summary>Architecture & State Layout</summary>

- **Host plugin**: thin `lib/index.js` entry orchestrating `sections.js`, `tools.js`, `routes.js`, `strip-regions.js`, `metered-strip.js`, `title-fix.js`, `fs-store.js`, `host-utils.js`, `bridge.js`, `rpc.js`, `identity.js`, `registry.js`, `policy.js`, `gate.js`, `delegation.js`, `finish-review.js`, `long-turn.js`, `pending-bridge.js`, and `links.js`.
- **Client UI**: single-file `lib/client.js` bundle (header identity badge + settings page).
- **Sidecar state** (`$DSH_HOME/agent-identity/`): `policy.json`, `registry.json`, `links.json`, `pending-bridge.json`, `delivery-dedup.json`, `prompts/{lead.md,sub.md}`, `bin/{agent-identity,dsh-bridge,dsh-brief}`, `logs/`, `backup/`.
- **Cost-gate scripts & skill**: `$DSH_HOME/cost-gate/{bin,lib}`, `$DSH_HOME/skills/cost-gate/SKILL.md`.

</details>

## License & Acknowledgments

Licensed under [MIT](LICENSE).
