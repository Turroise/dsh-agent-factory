# Configuration & Usage Reference (English)

> Applies to: **v0.2.0** · Compatible with **DSH >=0.3.0-rc.4 <0.5.0**
> Default policy file: `$DSH_HOME/agent-identity/policy.json` (override with `DSH_AGENT_IDENTITY_POLICY`).

## 1. Identity & Workspace Level Resolution

Priority (highest first):

1. Global override `identity.globalOverride` (`{ role, level, identity, name }`)
2. Per-session manual override (`manual` entry in `$DSH_HOME/agent-identity/registry.json`)
3. `dsh-bridge` creation marker (defaults to `role: "sub"`)
4. Runtime origin (`origin === 'subagent'` or `delegationDepth > 0` → `sub`; `side`/`rewind` inherit parent)
5. Ordinary user-created session (defaults to `main`)
6. Unresolvable sessions fall back to `unknown` (fail-safe)

**Workspace level (`level`)**:

- Inside a `.git` repository: if the nearest `.git` root lives under `<project>/tasks/<name>` and `<project>` contains `AGENTS.md` or `.git`, resolves to `{ level: "task", projectRoot: "<project>" }`. Otherwise repo root is `project` and subdirectories are `task`.
- Outside `.git`: checks ancestors for `<project>/tasks/<name>` with `AGENTS.md` or `.git`.
- Directory detection cache uses a 30-second TTL and clears on policy reload.

## 2. Role Charters & `AGENTS.md` Sentinel Scoping

- **User-editable prompt files**: `$DSH_HOME/agent-identity/prompts/{lead.md,sub.md}` with sha256 tracking in `prompts/.installed.json`; user-edited files are preserved across upgrades. Explicit `policy.prompts.lead` / `policy.prompts.sub` paths are never touched.
- **Scoping markers** (applied on `agent/request` and `agent/pre-step`, independent of cost-gate/model route):
  - `<!-- dsh:lead-only:begin -->` … `<!-- dsh:lead-only:end -->`: stripped when effective `role === "sub"`.
  - `<!-- dsh:sub-only:begin -->` … `<!-- dsh:sub-only:end -->`: stripped when effective `role === "main"`.
  - `<!-- dsh:project-only:begin -->` … `<!-- dsh:project-only:end -->`: stripped when effective `level === "task"`.
  - `<!-- dsh:task-only:begin -->` … `<!-- dsh:task-only:end -->`: stripped when effective `level === "project"`.
  - `<!-- dsh:metered-only:begin -->` … `<!-- dsh:metered-only:end -->`: stripped only when the session is exempt from the cost gate.
- **Safety**: unknown role skips role stripping; unknown level skips level stripping; unpaired/reversed markers leave the document intact and log a warning (never truncate); fenced code blocks (```` ``` ```` / `~~~`) and inline backtick spans are ignored.

## 3. Identity, Interaction & Subagent Fields

| Field | Default | Description |
| --- | --- | --- |
| `identity.lead.enabled` | `true` | Inject Lead identity section for Main |
| `identity.lead.charterEnabled` | `true` | Inject Lead delegation charter for Main |
| `identity.lead.nameTemplate` | `"Lead"` | Default Main name template (supports `{short}`) |
| `identity.subPrompt.enabled` | `true` | Inject Member identity section for Sub |
| `identity.toastWarnings` | `true` | Show toast on identity switch |
| `identity.messageHeaders.main` / `.sub` | `true` / `true` | Include readable sender header on outgoing messages |
| `identity.subFeedbackStyle` | `"request"` | Sub → Main presentation: `request` or `bubble` |
| `identity.interactionMode` | `"monitoring"` | `monitoring` (handoff file) or `bidirectional` (direct messages) |
| `identity.subagentAutonomousTesting` | `true` | Allow Subs to spawn sub-teams for branch checks |
| `identity.registryRetentionDays` | `30` | Retention for auto-resolved registry entries |
| `subagents.disableAutoProgressCheck` | `true` | Rule forbidding automatic progress polling by Main |
| `subagents.disableWaitAgent` | `true` | Hide and deny `wait_agent` for Main |
| `subagents.finishReview` | `true` | Return Review Packet before resident Main finish |
| `subagents.wrapUpSubagents` | `true` | Notify and wrap up active Subs before finishing |

## 4. Strict Delegation (`delegation`)

| Field | Default | Description |
| --- | --- | --- |
| `delegation.strict` | `false` | Block heavy tools for Main inside selected workspaces |
| `delegation.strictWorkspaces` | `[]` | Absolute paths where strict delegation applies (empty = inactive) |
| `delegation.blockedTools` | `["write","edit","apply_patch","bash","run_code"]` | Read-only default blocked set |
| `delegation.advisorOnly` | `false` | Requires `strict: true`; additionally blocks `read`, `grep`, `glob` |

Denials append to `$DSH_HOME/agent-identity/logs/delegation.log` (rotates to `.1` at 5 MB).

## 5. Cost Gate (`gate`)

- **`gate.enabled`** (`true`): master switch.
- **`gate.identityMatrix`**: 16 booleans keyed `<role>.<level>.<origin>.<scheduled|unscheduled>`. Defaults: `*.scheduled = true`, `*.unscheduled = false`.
- **`gate.modelGateRules`**: up to 100 `{ provider, model, gated }` rules (`*` wildcard), overriding `identityMatrix`.
- **`gate.schedules` & `gate.providerModelOverrides`**: matched by `provider/model` → `provider/*` → `*`; `"schedule": "none"` marks flat pricing; local providers (`/^local(?:[-_]|$)/i`) are always exempt.
- **`gate.holidays`**: union of `lowPriceWindowsFile` and `costMeterLedger` (`peakHolidays`).
- **`gate.bypass` removed in v0.2.0**: stripped on load with a migration warning; rejected on schema validation and writes.

## 6. Bridge & Auto-Title Sanitization

- **Launch URL lookup**: tokenized `DSH_WEB_URL` → `DSH_WEB_URL_FILE` → `$DSH_HOME/run/dsh-web.url`; file URLs are validated and automatically reloaded once on HTTP `401`.
- **Session creation**: `dsh-bridge create` and the `dsh_bridge` tool accept optional `workspaceId` (preferred over `cwd` on DSH 0.4).
- **Concurrency safety**: `registry.json`, `links.json`, `pending-bridge.json`, and `delivery-dedup.json` share locked atomic writes via `lib/fs-store.js`.
- **Title fix**: strips bridge envelope headers from `fallback` and `provider` `session/title` events without pinning (`user` source is untouched), and wraps `ctx.sessionTitle.register` when reachable to sanitize provider inputs.

## 7. Cross-Plugin Long-Turn Contract (`dsh-longer-turn` v0.2.0+)

- Registers hold probes `'dsh-bridge'` (`{ alwaysOwned: true }`) and `'cost-gate'` (`{ autoParkOnly: true }`).
- Registers wake source via `turnResident.registerWakeSource?.('dsh-bridge')`.
- Disposes all probes, wake sources, listeners, routes, and sections cleanly on unload.

## 8. Compatibility Identifiers & Uninstall

- Runtime paths and protocol identifiers stay compatible: `$DSH_HOME/agent-identity/`, `$DSH_HOME/cost-gate/`, `DSH_AGENT_*` env vars, `/agent-identity/*` routes, `x-dsh-agent-identity` header, `agent-identity:*` prompt sections, and `AGENTS.md` managed-block markers.
- `scripts/uninstall.sh` removes both `AGENTS.md` managed blocks, unedited `cost-gate` skill, CLI wrappers, compat symlink, and legacy-disable block; `--purge` (double-confirmed with `PURGE`) deletes the data directory after saving an external snapshot including `policy.json`, `registry.json`, `links.json`, `skills.installed.json`, `pending-bridge.json`, `AGENTS.md`, and `prompts/`.
