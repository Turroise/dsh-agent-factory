[简体中文](README.md) | [English](README.en.md)

# dsh-agent-identity (DSH Agent Identity & Cost Gate)

Provides DeepSeek Harness (DSH 0.3.0-rc.4) with per-session identity (Main/Sub, Lead/Member), dynamic Lead identity and delegation charter injection, sender-identity envelopes for cross-session dispatch messages, the `dsh_bridge` tool/CLI, and a cost gate driven by a single `policy.json` source of truth.

> **Current release: v0.0.2** (2026-12-22). Release notes live only in [GitHub Releases](https://github.com/Turroise/dsh-agent-identity/releases); this repository does not embed a changelog (archive under `docs/releases/`).

## At a Glance

| Item | Value |
| --- | --- |
| DSH baseline | **0.3.0-rc.4**; replaces/patches no official package (pure bundle: `dsh.bundle.patch` + `dsh.client` UI) |
| Intrusion level | Writes the `dsh-agent-identity:cost-gate` block in `$DSH_HOME/AGENTS.md`, `$DSH_HOME/agent-identity/` (policy/prompts/bin/logs/backup) and `$DSH_HOME/cost-gate/{bin,lib,policy.json symlink}`; adds the plugin bundle to the profile (`--install-plugin`); does not modify the global DSH install; reversible |
| Isolated trial | `bash scripts/install.sh --dsh-home /tmp/agent-identity-trial --allow-real-profile` (isolated `DSH_HOME`, never touches the real profile; dry-run by default) |
| Reversibility | Backup in `$DSH_HOME/agent-identity/backup/`; rollback `bash scripts/rollback.sh --dsh-home "$HOME/.dsh" --allow-real-profile`; uninstall `bash scripts/uninstall.sh --allow-real-profile --remove-plugin`; `dsh web` restart is done by the user |

## Before / After

| Dimension | Before (native DSH) | After (this plugin) |
| --- | --- | --- |
| Identity | No Main/Sub concept | Automatic Main/Sub and project/task resolution (git root = project, true subdirectory = task; runtime `origin=subagent`/`delegationDepth>0` → Sub; bridge-created sessions default to Sub; user-created sessions default to Main); manual UI switch + global override |
| Lead identity | Same prompt for every session | Only effective Main dynamically receives Lead identity/name/delegation charter; never written to history/`AGENTS.md`/header; updated silently after a manual switch |
| Cross-session messages | Plain text | `dsh_bridge send` carries `<agent-identity sender name role level session/>` |
| External harness | Separate dsh-bridge CLI | DSH tool `dsh_bridge` + stable CLI `$DSH_HOME/agent-identity/bin/dsh-bridge` (and `dsh-brief`) |
| Cost gate | Scattered scripts/old `cost-gate-now`, `gate-clock` | `policy.json` single source: matrix, soft/hard windows, holidays; auto-pause disabled by default; per-turn `[cost-gate]` line |
| OFF / uninstall | Native behavior | Removes `dsh-bridge` tool/CLI, identity UI, cost-gate prompt block; keeps data by default (`--purge` deletes); returns to native behavior |

## Capabilities & Boundaries

**Capabilities**
- **Identity & switching**: resolved from runtime headers, git levels, bridge markers, manual/global overrides; header UI badge, manual switching/restore auto.
- **Dynamic Lead grant**: only effective Main gets the identity/name section and Lead charter on every assembly; nothing static; customizable via `prompts/lead.md`.
- **Cross-session collaboration**: `dsh_bridge` tool/CLI (list/read/send/create/model/status/wait/raw/brief) carries sender envelopes; dispatch checks the target session against the gate.
- **Cost gate**: `policy.json` single source; installer generates `$DSH_HOME/cost-gate/{bin,lib}` scripts and manages the `AGENTS.md` block.
- **Strict delegation (optional)**: off by default; when on, blocks write/execute tools for effective Main inside configured workspace subtrees; protected tools never blocked.

**Boundaries and scope**
- Focused on identity visibility/overrides, Lead delegation discipline, cross-session message identity and cost-window governance; **does not claim** higher completion rate, quality or cost savings (no measurements).
- Cost gate applies only to paid sessions passing the matrix; local `local-*`, models without a schedule, and Main/project bypass; unknown identity fails open.
- Does not change native session logs/event semantics, other plugins' or user prompt content (old `dsh:metered-only` blocks are outside this plugin), or the global DSH installation; unverified items are listed below and offline checks are not presented as live acceptance.

## Quick Start

Requirements: DSH **0.3.0-rc.4**, Node.js ≥ 22, bash, `dsh` CLI; no official package is replaced.

### 1. Try it in isolation first

```bash
git clone https://github.com/Turroise/dsh-agent-identity.git
cd dsh-agent-identity
bash scripts/install.sh --dry-run
bash scripts/install.sh --dsh-home /tmp/agent-identity-trial --allow-real-profile
```

Expected: the first command only prints the plan; the second writes everything under `/tmp/agent-identity-trial` (real `~/.dsh`/profile untouched, plugin not installed). Clean up with `bash scripts/uninstall.sh --dsh-home /tmp/agent-identity-trial --allow-real-profile`.

### 2. Real installation

> [!IMPORTANT]
> Installation writes to the real profile, `$DSH_HOME` and the plugin bundle; back up first, confirm no active sessions/long turns, and run only with explicit approval. `dsh web` restart is done by the user/host; refresh the browser afterwards. It writes: `$DSH_HOME/AGENTS.md` (cost-gate block only), `$DSH_HOME/agent-identity/` (policy, prompts, bin wrappers, logs, backup), `$DSH_HOME/cost-gate/{bin,lib,policy.json symlink}`, and adds the bundle to the profile (`--install-plugin`).

```bash
bash scripts/install.sh --dry-run        # preflight: print paths to write/back up
bash scripts/install.sh --allow-real-profile --install-plugin
# add --disable-legacy if old cost-gate-now / gate-clock insert rows still exist
# then restart dsh web in the host terminal and refresh the browser
```

Expected: the plugin list shows `dsh-agent-identity` (`fiberPhase=active`); the header shows the Main|Sub switch and Auto/Manual/Global badge; settings shows "Agent identity"; `agent-identity status --json` and `GET /agent-identity/settings` work. The npm package is `dsh-agent-identity`; you can also download/unpack it from npm and run the same `scripts/install.sh`.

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
| Cost gate | ON | sessions passing the matrix | policy edits hot reload; local `local-*`, models without a schedule, Main/project bypass; `gate.autoPause.enabled=false` |
| Role prompt files | Official templates | Main / Sub | Edit `$DSH_HOME/agent-identity/prompts/{lead,sub}.md`; read on every assembly, no restart |
| `dsh_bridge` tool/CLI | Available | DSH sessions and external harnesses | Uninstalling/removing the plugin removes the tool and wrappers; external harnesses must stop using it |

### 4. Identity, prompts, strict delegation, cost gate and external harness (key points)

Full reference: **[docs/CONFIGURATION.md](https://github.com/Turroise/dsh-agent-identity/blob/main/docs/CONFIGURATION.md)** (Chinese: [docs/CONFIGURATION.zh.md](https://github.com/Turroise/dsh-agent-identity/blob/main/docs/CONFIGURATION.zh.md)).

- **Identity**: priority `globalOverride > manual > bridge(Sub) > runtime(origin=subagent or delegationDepth>0 → Sub) > side/rewind inherit > normal session (Main) > unknown`; project/task is decided by the nearest `.git` root and true subdirectories; cross-session messages carry the identity envelope.
- **Role prompts**: default `$DSH_HOME/agent-identity/prompts/{lead,sub}.md` (official templates under `prompts/official/`, downloadable); priority `policy.prompts.*` (external paths) > managed files > built-in default (Sub empty); read on every assembly; edited files are never overwritten on upgrade, unedited files sync with official, missing files are recreated; uninstall keeps them by default, only `--purge` deletes; never written to history/`AGENTS.md`.
- **Strict delegation**: off by default; `policy.delegation={strict,strictWorkspaces,blockedTools}`; default blocked `write/edit/apply_patch/bash/run_code`; delegation/communication/read/identity/team/task-board/schedule tools are protected and never blocked; effective Main only, Sub immune, realpath subtree matching, hot reload; **Main cannot run bash under strict** (read-only commands cannot be determined statically). Settings fields: `identity.lead.charterEnabled`, `identity.toastWarnings`, `gate.enabled`, `delegation.strict`, `delegation.strictWorkspaces`; research: [STRICT_DELEGATION_RESEARCH](https://github.com/Turroise/dsh-agent-identity/blob/main/docs/STRICT_DELEGATION_RESEARCH.md).
- **Cost gate**: single source `$DSH_HOME/agent-identity/policy.json` (compat symlink `$DSH_HOME/cost-gate/policy.json`); a/b/d/f/h bypass, c/e/g gated (Main/project exempt, `local-*` never gated); soft windows 08:40–09:00/13:40–14:00, hard windows 09:00–12:00/14:00–18:00 (Mon–Fri, Beijing time), weekends and announced/holiday windows (`low-price-windows.txt` + cost-meter) are cheap; per-turn `[cost-gate]` line; `AGENTS.md` gets only the cost-gate block; default `gate.autoPause.enabled=false`; scripts in `$DSH_HOME/cost-gate/bin/{enter_cheap.sh,cost_gate.sh,gated_run.sh,cost_gate_status.sh}`.
- **External harness & engineering advice**: the `dsh_bridge` tool is available in DSH sessions; the CLI is installed at **`$DSH_HOME/agent-identity/bin/dsh-bridge`** (usually `~/.dsh/agent-identity/bin/dsh-bridge`; same directory holds `dsh-brief`/`agent-identity`). Give that absolute path to a model in another harness (`list --json`, `send <sid> "…"`, `create --cwd <dir>` defaults to Sub, `wait`, `brief`); stop using it after uninstall; reinstalling restores it. Prefer `.git` for project/task management and keep workspace paths mapped 1:1 to real directories.

## Rollback / Uninstall

> [!WARNING]
> Stop active long turns and sessions before rolling back/uninstalling; do not use only the Plugins page uninstall button instead of `scripts/uninstall.sh` (it does not remove the installer-written `AGENTS.md` block, wrappers or symlink). Covers plugin-written content only; **keeps `$DSH_HOME/agent-identity/` data by default** (policy, registry, logs, backups, custom `prompts/`), and only `--purge` deletes it; restart/refresh the browser. Uninstall removes the `dsh-bridge` tool/CLI, identity UI and prompt block; external harnesses must stop using `dsh-bridge` after uninstall (reinstall restores it). Old `dsh:metered-only` blocks are not managed by this plugin's uninstall.

```bash
# Full uninstall (prompt block, wrappers, symlink, plugin package/identity UI and dsh-bridge tool; keeps data)
bash scripts/uninstall.sh --allow-real-profile --remove-plugin
# Sidecar only (prompt block, wrappers, symlink), keeping the plugin package:
bash scripts/uninstall.sh --allow-real-profile
# Also delete the data directory (prompts/ kept by default; --purge requires typing PURGE and snapshots first):
bash scripts/uninstall.sh --allow-real-profile --remove-plugin --purge
# Roll back installer writes from the install backup (does not remove the plugin package):
bash scripts/rollback.sh --dsh-home "$HOME/.dsh" --allow-real-profile
```

Verify: after uninstall the `dsh-agent-identity:cost-gate` block is gone from `$DSH_HOME/AGENTS.md` while the rest (including old `dsh:metered-only` blocks) remains; `$DSH_HOME/agent-identity/bin/` wrappers are removed (data directory deleted with `--purge`); with `--remove-plugin` the plugin list, header/settings UI and `dsh_bridge` tool disappear; restart `dsh web` to apply.

## <details><summary>How it works & compatibility matrix</summary>

### Architecture

- **Host plugin (`lib/index.js`)**: identity/bridge/policy tools and routes `/agent-identity/{session,policy,settings,workspaces,bridge/create}` (loopback Host only); dynamic `systemPrompt.section` (identity/role/Lead charter, no history writes); injects the `[cost-gate]` line (order 4711); registers shellEnv, `agent/pre-step`/`agent/request` stripping and `dsh-longer-turn` cooperation.
- **Client UI (`lib/client.js`)**: hooks `conversation.session.header.utilities` and `settings.section`; same-origin HTTP + poll; Chinese/English i18n and `--dsw-*` tokens.
- **Install/uninstall/rollback**: `install.sh` is dry-run by default (`--allow-real-profile` writes managed block/policy/prompts/scripts/wrappers; optional `--disable-legacy`/`--install-plugin`; never restarts); `uninstall.sh` keeps data by default, `--purge` snapshots then deletes; `rollback.sh` restores from backup.
- **State**: `$DSH_HOME/agent-identity/{policy.json,registry.json,pending-creates.json,prompts/,logs/,backup/}`; scripts and symlink under `$DSH_HOME/cost-gate/`; prompt block in `$DSH_HOME/AGENTS.md`.

### Compatibility matrix

| Item | Support / verification status |
| --- | --- |
| DSH | **0.3.0-rc.4** (Node.js ≥ 22, `engines.dsh >=0.3.0-rc.4 <0.4.0`); other versions unverified |
| Official packages | None replaced/patched (pure bundle + client UI; injects `dsh-client-locale`, `dsh-client-ui-settings`, `dsh-client-ui-conversation`) |
| Theme / integrations | No hard theme dependency (`--dsw-*` tokens + fallback); optional `dsh-longer-turn` 0.0.9 (auto-degrade), `dsh-cost-meter`, legacy `metered-strip-local` (compatible/idempotent) |
| Runtime / install | Node.js ≥ 22; bash; dry-run by default; `--dsh-home DIR --allow-real-profile` isolated trial |
| Unsupported / unverified | Other DSH major versions; npm auto-publish outside GitHub Actions; full cold-start restart after the import fix; live ≤3-new-session reuse |

</details>

## Known Limits & Unverified

### Known limits

- **Main cannot run bash under strict**: read-only commands cannot be classified statically; turn strict off or delegate externally.
- **Auto-pause disabled**: `gate.autoPause.enabled=false`; session-level pause is left to a later version; manual `dsh-pause-resume` unaffected.
- **Old `dsh:metered-only` blocks**: outside this plugin's uninstall management (separate cleanup).
- **Legacy cost-gate cleanup**: use `--disable-legacy` in old scattered setups; old directories (`~/.dsh/cost-gate/plugin/`, `~/.dsh/gate-clock/`, etc.) need separate cleanup.
- **Data kept**: default uninstall keeps `$DSH_HOME/agent-identity/` (policy/registry/logs/backups/custom prompts); only `--purge` deletes.

### Unverified items (offline / shadow / core coverage only; not product failures)

- **Full cold start after the fix**: live install, in-process plugin reload, and the real Chromium header Main|Sub switch and Settings > Agent identity page were verified on 2026-12-22; a full `dsh web` cold restart after adding `peerDependencies` has not yet been repeated (the fix is active via reload).
- **Live ≤3-new-session reuse**: covered by the isolated end-to-end/DOM/Chromium harness; not yet done live.
- **npm registry install verification**: pre-release validated with `npm pack` manifest/unpack; registry end-to-end follows after npm publish.
- **Strict / settings live interaction**: the settings page renders live; clicking the strict workspace tree and saving in the real UI is not yet done (DOM/component and harness screenshots cover it).

### Permissions & security boundaries

- Real profile writes and `dsh web` restarts require explicit user approval; the installer defaults to dry-run; isolated trials write to a separate `DSH_HOME`.
- The public tree contains no local paths, user/group names, hostnames, session UUIDs or credentials; pre-release scanning covers the current tree and tarball; history is not rewritten.
- The cost-gate prompt block contains only gate rules (`$DSH_HOME` placeholders); it does not copy other content of the user's `AGENTS.md` or local private data.

## License & acknowledgments

MIT License, see [LICENSE](LICENSE) (Copyright (c) 2026 Turroise). Reference/interop projects: `dsh-longer-turn` (long-turn cooperation contract, MIT), `dsh-pause-resume`/`dsh-later`/`dshmarket` (plugin packaging and client UI convention references under their own licenses); this plugin is an independent implementation and does not copy/redistribute their code. DeepSeek Harness is the upstream runtime; this plugin does not modify its global installation.
