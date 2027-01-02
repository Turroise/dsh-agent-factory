#!/bin/bash
# ============================================================================
# scripts/uninstall.sh — dsh-agent-factory uninstaller (preflight + optional --purge)
#
# Default is DRY-RUN; every run prints a PREFLIGHT REPORT (what will be removed,
# what will be kept, backup path, session identity stats, overrides that will
# become ineffective).
#
# Normal uninstall (default):
#   - removes ONLY the managed block <!-- dsh-agent-identity:cost-gate:begin/end -->
#     from $DSH_HOME/AGENTS.md (the old <!-- dsh:metered-only --> blocks and all
#     other user content are NOT touched; a backup is written first);
#   - removes the plugin-managed rules block <!-- dsh-agent-identity:rules:begin/end -->;
#   - removes the bundled cost-gate skill $DSH_HOME/skills/cost-gate/SKILL.md
#     unless the user edited it (edited copies are preserved with a warning);
#   - removes generated CLI wrappers in $DSH_HOME/agent-identity/bin/
#     (agent-identity, dsh-bridge, dsh-brief);
#   - removes the compat symlink $DSH_HOME/cost-gate/policy.json if it points to
#     ../agent-identity/policy.json (a regular file is never deleted);
#   - removes the managed legacy-disable block from the profile patch layer;
#   - KEEPS $DSH_HOME/agent-identity/ data (policy.json, registry.json, logs/,
#     state/, backups/, prompts/{lead.md,sub.md,.installed.json}) and the gate
#     scripts in $DSH_HOME/cost-gate/;
#   - explicit policy.prompts.lead/sub external paths are NEVER touched;
#   - never restarts dsh web.
#
# --purge (explicit user choice; real writes + second confirmation required):
#   - in addition to the above, deletes $DSH_HOME/agent-identity/ (policy,
#     registry, logs, state, backups, prompts); the profile plugin package is NOT
#     removed unless --remove-plugin is also given; external policy.prompts.*
#     paths are still never touched (even if they live under the data dir);
#   - requires --allow-real-profile AND typing "PURGE" at the prompt;
#   - writes a key-data snapshot to $DSH_HOME/agent-identity-backup-purge-<stamp>/
#     (outside the deleted directory) first (policy/registry/AGENTS.md + prompts/).
#
# Options: --allow-real-profile | --dry-run | --dsh-home DIR | --profile NAME
#          --no-prompt | --no-skill | --no-wrapper | --keep-legacy-block | --remove-plugin
#          --purge | -h/--help
# ============================================================================
set -uo pipefail

PLUGIN_ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
REAL=0; FORCE_DRY=0
DO_PROMPT=1; DO_SKILL=1; DO_WRAPPER=1; REMOVE_LEGACY_BLOCK=1; REMOVE_PLUGIN=0; PURGE=0
PROFILE="${DSH_PROFILE:-web}"
DSH_HOME_OPT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --allow-real-profile) REAL=1; shift ;;
    --dry-run) FORCE_DRY=1; shift ;;
    --dsh-home) DSH_HOME_OPT="$2"; shift 2 ;;
    --profile) PROFILE="$2"; shift 2 ;;
    --no-prompt) DO_PROMPT=0; shift ;;
    --no-skill) DO_SKILL=0; shift ;;
    --no-wrapper) DO_WRAPPER=0; shift ;;
    --keep-legacy-block) REMOVE_LEGACY_BLOCK=0; shift ;;
    --remove-plugin) REMOVE_PLUGIN=1; shift ;;
    --purge) PURGE=1; shift ;;
    -h|--help) sed -n '2,38p' "$0"; exit 0 ;;
    *) echo "uninstall.sh: unknown arg $1" >&2; exit 2 ;;
  esac
done

[ "$FORCE_DRY" -eq 1 ] && REAL=0
NODE_BIN="${DSH_NODE_EXECUTABLE:-node}"
if [ -n "$DSH_HOME_OPT" ]; then export DSH_HOME="$DSH_HOME_OPT"; fi
export DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
ID_HOME="$DSH_HOME/agent-identity"
CLI="$PLUGIN_ROOT/bin/agent-identity.mjs"
STAMP="$(date -u '+%Y%m%d-%H%M%S')-$$"
AGENTS_FILE="$DSH_HOME/AGENTS.md"
PATCH="$DSH_HOME/profiles/$PROFILE/cordis.patch.yml"
COMPAT="$DSH_HOME/cost-gate/policy.json"
SKILL_FILE="$DSH_HOME/skills/cost-gate/SKILL.md"
B_BEGIN='# >>> dsh-agent-identity: disable legacy gate plugins >>>'
B_END='# <<< dsh-agent-identity: disable legacy gate plugins <<<'
if [ "$PURGE" -eq 1 ]; then
  BACKUP="$DSH_HOME/agent-identity-backup-purge-$STAMP"
else
  BACKUP="$ID_HOME/backup/uninstall-$STAMP"
fi

say() { printf '%s\n' "$*"; }
backup_file() {
  local src="$1" rel="$2"
  [ -e "$src" ] || [ -L "$src" ] || return 0
  if [ "$REAL" -eq 1 ]; then
    mkdir -p "$BACKUP/$(dirname "$rel")"
    cp -a "$src" "$BACKUP/$rel"
  fi
}
count_in_file() { grep -cF "$1" "$2" 2>/dev/null || true; }

EXTERNAL_PROMPTS=""
if command -v "$NODE_BIN" >/dev/null 2>&1 && [ -f "$PLUGIN_ROOT/lib/prompts-install.js" ]; then
  EXTERNAL_PROMPTS="$(PLUGIN_ROOT="$PLUGIN_ROOT" ID_HOME="$ID_HOME" "$NODE_BIN" --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const { explicitPromptPaths } = await import(pathToFileURL(process.env.PLUGIN_ROOT + "/lib/prompts-install.js").href);
    const list = explicitPromptPaths({ home: process.env.ID_HOME, env: process.env });
    process.stdout.write(list.map(e => e.kind + "=" + e.path + (e.sameAsManaged ? " (same as managed default; untouched)" : "")).join("; "));
  ' 2>/dev/null || true)"
fi

# ---------------------------------------------------------------------------
# Preflight report
# ---------------------------------------------------------------------------
say "dsh-agent-factory uninstall (DSH_HOME=$DSH_HOME, mode=$([ "$REAL" -eq 1 ] && echo REAL || echo DRY-RUN), purge=$([ "$PURGE" -eq 1 ] && echo ON || echo off))"
say ""
say "=== 预检报告 (preflight report) ==="
outer_n=0; inner_n=0; outer_end_n=0; rules_n=0; rules_end_n=0
if [ -f "$AGENTS_FILE" ]; then
  outer_n="$(count_in_file '<!-- dsh-agent-identity:cost-gate:begin -->' "$AGENTS_FILE")"
  outer_end_n="$(count_in_file '<!-- dsh-agent-identity:cost-gate:end -->' "$AGENTS_FILE")"
  rules_n="$(count_in_file '<!-- dsh-agent-identity:rules:begin -->' "$AGENTS_FILE")"
  rules_end_n="$(count_in_file '<!-- dsh-agent-identity:rules:end -->' "$AGENTS_FILE")"
  inner_n="$(count_in_file '<!-- dsh:metered-only:begin -->' "$AGENTS_FILE")"
fi
say "will_remove:"
if [ "$DO_PROMPT" -eq 1 ] && { [ "$outer_n" != "0" ] || [ "$rules_n" != "0" ]; }; then
  say "  - managed blocks in $AGENTS_FILE (cost-gate begin=$outer_n end=$outer_end_n; rules begin=$rules_n end=$rules_end_n; old metered-only blocks kept: $inner_n)"
elif [ "$DO_PROMPT" -eq 1 ]; then
  say "  - (prompt block) none present in $AGENTS_FILE"
fi
if [ "$DO_SKILL" -eq 1 ] && [ -f "$SKILL_FILE" ]; then
  say "  - bundled cost-gate skill $SKILL_FILE (preserved if user-edited)"
fi
if [ "$DO_WRAPPER" -eq 1 ]; then
  for w in agent-identity dsh-bridge dsh-brief; do
    [ -e "$ID_HOME/bin/$w" ] && say "  - wrapper $ID_HOME/bin/$w"
  done
fi
if [ -L "$COMPAT" ] && [ "$(readlink "$COMPAT")" = "../agent-identity/policy.json" ]; then
  say "  - compat symlink $COMPAT"
fi
if [ "$REMOVE_LEGACY_BLOCK" -eq 1 ] && [ -f "$PATCH" ] && grep -qF "$B_BEGIN" "$PATCH"; then
  say "  - legacy-disable block in $PATCH"
fi
if [ "$REMOVE_PLUGIN" -eq 1 ]; then
  say "  - profile plugin package dsh-agent-factory (dsh plugin --profile $PROFILE remove)"
fi
if [ "$PURGE" -eq 1 ]; then
  if [ -d "$ID_HOME" ]; then
    nfiles="$(find "$ID_HOME" -type f 2>/dev/null | wc -l | tr -d ' ')"
    size="$(du -sk "$ID_HOME" 2>/dev/null | awk '{print $1}')"
    say "  - PURGE data directory $ID_HOME (files=$nfiles, approx=${size}KB; includes policy.json, registry.json, logs, state, backups, prompts/)"
  else
    say "  - PURGE data directory $ID_HOME (not present)"
  fi
fi
say "will_keep:"
if [ "$PURGE" -eq 1 ]; then
  say "  - NO agent-identity data directory contents (purged by request; prompts/ requires --purge)"
else
  say "  - data directory $ID_HOME (policy.json, registry.json, logs/, state/, backups/)"
  say "  - user-editable role prompts $ID_HOME/prompts/ (lead.md, sub.md, .installed.json) unless --purge"
fi
say "  - explicit policy.prompts.lead/sub external paths (never touched): ${EXTERNAL_PROMPTS:-none}"
say "  - cost-gate shell scripts under $DSH_HOME/cost-gate/ (bin/, lib/)"
say "  - old <!-- dsh:metered-only --> blocks in $AGENTS_FILE ($inner_n block(s)) and all other user content (not touched)"
say "  - profile plugin package and $DSH_HOME/cost-gate/low-price-windows.txt (unless --remove-plugin)"
say "backup:"
if [ "$PURGE" -eq 1 ]; then
  say "  - $BACKUP (key-data snapshot outside the purged directory: policy.json, registry.json, AGENTS.md, prompts/)"
else
  say "  - $BACKUP (AGENTS.md, profile patch, wrappers, compat symlink as applicable)"
fi
if [ "$PURGE" -eq 1 ]; then
  say "note: --purge deletes $ID_HOME including its backup/ history; only the snapshot above survives."
fi

# Session identity stats + overrides that will become ineffective (registry/policy).
if command -v "$NODE_BIN" >/dev/null 2>&1; then
  "$NODE_BIN" -e '
    const fs = require("fs");
    const regPath = process.argv[1], polPath = process.argv[2];
    let reg = null, pol = null;
    try { reg = JSON.parse(fs.readFileSync(regPath, "utf8")); } catch { reg = null; }
    try { pol = JSON.parse(fs.readFileSync(polPath, "utf8")); } catch { pol = null; }
    const sessions = reg && reg.sessions && typeof reg.sessions === "object" ? reg.sessions : {};
    const entries = Object.values(sessions).filter((e) => e && typeof e === "object");
    const byRole = {}, byLevel = {}, bySource = {};
    for (const e of entries) {
      byRole[e.role || "unknown"] = (byRole[e.role || "unknown"] || 0) + 1;
      byLevel[e.level || "unknown"] = (byLevel[e.level || "unknown"] || 0) + 1;
      bySource[e.source || "unknown"] = (bySource[e.source || "unknown"] || 0) + 1;
    }
    const manual = entries.filter((e) => e.manual && typeof e.manual === "object" && Object.keys(e.manual).length > 0);
    const go = pol && pol.identity && pol.identity.globalOverride ? pol.identity.globalOverride : null;
    const fmt = (o) => Object.entries(o).map(([k, v]) => k + "=" + v).join(" ") || "-";
    console.log("session_identity_stats: total=" + entries.length + " byRole(" + fmt(byRole) + ") byLevel(" + fmt(byLevel) + ") bySource(" + fmt(bySource) + ")");
    console.log("registry: " + (fs.existsSync(regPath) ? regPath : "(missing) " + regPath) + " · policy: " + (fs.existsSync(polPath) ? polPath : "(missing) " + polPath));
    if (manual.length === 0) console.log("manual_overrides_to_lose: none");
    else {
      console.log("manual_overrides_to_lose: " + manual.length + " (lost only if data directory is purged)");
      for (const e of manual) {
        const m = e.manual;
        console.log("  - " + String(e.sessionId || "?") + ": " + JSON.stringify({ role: m.role, level: m.level, identity: m.identity, name: m.name }));
      }
    }
    console.log("global_override_to_lose: " + (go ? JSON.stringify(go) : "none"));
  ' "$ID_HOME/registry.json" "$ID_HOME/policy.json" || say "session_identity_stats: unavailable (unreadable registry/policy)"
else
  say "session_identity_stats: unavailable (node not found)"
fi
say "=== end preflight ==="
say ""

if [ "$PURGE" -eq 1 ] && [ "$REAL" -eq 1 ]; then
  printf '二次确认：输入 PURGE 以删除 %s（不可恢复，仅保留 %s 快照）: ' "$ID_HOME" "$BACKUP"
  ans=""
  IFS= read -r ans || true
  if [ "$ans" != "PURGE" ]; then
    say ""
    say "未确认（输入不符）；已中止，未做任何删除。"
    exit 3
  fi
  say ""
fi

# purge backup must be taken before anything modifies/removes files
if [ "$PURGE" -eq 1 ] && [ "$REAL" -eq 1 ]; then
  mkdir -p "$BACKUP" 2>/dev/null || { echo "uninstall.sh: cannot create backup dir $BACKUP" >&2; exit 1; }
  for f in policy.json registry.json links.json skills.installed.json pending-bridge.json; do
    [ -f "$ID_HOME/$f" ] && cp -a "$ID_HOME/$f" "$BACKUP/$f"
  done
  [ -f "$AGENTS_FILE" ] && cp -a "$AGENTS_FILE" "$BACKUP/AGENTS.md"
  if [ -d "$ID_HOME/prompts" ]; then cp -a "$ID_HOME/prompts" "$BACKUP/prompts"; fi
  say "[backup] key-data snapshot saved to $BACKUP"
fi

# 1) prompt block -------------------------------------------------------------
if [ "$DO_PROMPT" -eq 1 ]; then
  backup_file "$AGENTS_FILE" "AGENTS.md"
  if command -v "$NODE_BIN" >/dev/null 2>&1 && [ -f "$CLI" ]; then
    if [ "$REAL" -eq 1 ]; then
      "$NODE_BIN" "$CLI" uninstall-prompt --json || { echo "uninstall.sh: uninstall-prompt failed" >&2; exit 1; }
    else
      "$NODE_BIN" "$CLI" uninstall-prompt --dry-run --json
    fi
  else
    say "[warn] node or CLI not found; cannot run uninstall-prompt"
  fi
fi

# 1b) bundled cost-gate skill --------------------------------------------------
if [ "$DO_SKILL" -eq 1 ]; then
  [ -f "$SKILL_FILE" ] && backup_file "$SKILL_FILE" "skills/cost-gate/SKILL.md"
  if command -v "$NODE_BIN" >/dev/null 2>&1 && [ -f "$CLI" ]; then
    if [ "$REAL" -eq 1 ]; then
      "$NODE_BIN" "$CLI" uninstall-skill --json || { echo "uninstall.sh: uninstall-skill failed" >&2; exit 1; }
    else
      "$NODE_BIN" "$CLI" uninstall-skill --dry-run --json
    fi
  else
    say "[warn] node or CLI not found; cannot run uninstall-skill"
  fi
fi

# 2) CLI wrappers -------------------------------------------------------------
if [ "$DO_WRAPPER" -eq 1 ]; then
  for w in agent-identity dsh-bridge dsh-brief; do
    WRAPPER="$ID_HOME/bin/$w"
    if [ -e "$WRAPPER" ] || [ -L "$WRAPPER" ]; then
      backup_file "$WRAPPER" "agent-identity/bin/$w"
      if [ "$REAL" -eq 1 ]; then
        rm -f "$WRAPPER"
        say "[apply] removed wrapper $WRAPPER"
      else
        say "[dry-run] remove wrapper $WRAPPER"
      fi
    else
      say "[ok] wrapper not present: $WRAPPER"
    fi
  done
fi

# 3) compat policy symlink ----------------------------------------------------
if [ -L "$COMPAT" ] && [ "$(readlink "$COMPAT")" = "../agent-identity/policy.json" ]; then
  backup_file "$COMPAT" "cost-gate/policy.json"
  if [ "$REAL" -eq 1 ]; then
    rm -f "$COMPAT"
    say "[apply] removed compat symlink $COMPAT (canonical policy kept unless --purge)"
  else
    say "[dry-run] remove compat symlink $COMPAT"
  fi
else
  say "[ok] compat symlink not present"
fi

# 4) legacy-disable managed block in profile patch ----------------------------
if [ "$REMOVE_LEGACY_BLOCK" -eq 1 ] && [ -f "$PATCH" ] && grep -qF "$B_BEGIN" "$PATCH"; then
  backup_file "$PATCH" "profiles/$PROFILE/cordis.patch.yml"
  if [ "$REAL" -eq 1 ]; then
    "$NODE_BIN" -e '
      const fs = require("fs");
      const p = process.argv[1];
      const b = process.argv[2];
      const e = process.argv[3];
      let t = fs.readFileSync(p, "utf8");
      const i = t.indexOf(b);
      if (i < 0) process.exit(0);
      const j = t.indexOf(e, i);
      if (j < 0) { console.error("unpaired legacy-disable block"); process.exit(1); }
      let pre = t.slice(0, i);
      let post = t.slice(j + e.length);
      if (pre.endsWith("\n")) pre = pre.slice(0, -1);
      if (post.startsWith("\n")) post = post.slice(1);
      fs.writeFileSync(p, pre + post, "utf8");
    ' "$PATCH" "$B_BEGIN" "$B_END" || { echo "uninstall.sh: failed to remove legacy-disable block" >&2; exit 1; }
    say "[apply] removed legacy-disable block from $PATCH"
  else
    say "[dry-run] remove legacy-disable block from $PATCH"
  fi
fi

# 5) optional data purge (double-confirmed above) ----------------------------
if [ "$PURGE" -eq 1 ]; then
  case "$ID_HOME" in
    ""|"/"|"$HOME"|"$DSH_HOME") echo "uninstall.sh: refusing to purge unsafe path: $ID_HOME" >&2; exit 1 ;;
  esac
  if [ -d "$ID_HOME" ]; then
    if [ "$REAL" -eq 1 ]; then
      # Preserve explicit policy.prompts.* files even if they live inside the
      # data dir (policy.prompts external paths are never touched).
      PURGE_RC=0
      PLUGIN_ROOT="$PLUGIN_ROOT" ID_HOME="$ID_HOME" DSH_HOME="$DSH_HOME" "$NODE_BIN" --input-type=module -e '
        import fs from "node:fs";
        import path from "node:path";
        import { pathToFileURL } from "node:url";
        const { explicitPromptPaths } = await import(pathToFileURL(process.env.PLUGIN_ROOT + "/lib/prompts-install.js").href);
        const home = process.env.ID_HOME;
        const env = { ...process.env, DSH_HOME: process.env.DSH_HOME || path.dirname(home) };
        const protectedSet = new Set(
          explicitPromptPaths({ home, env })
            .filter((e) => e.insideHome)
            .map((e) => path.resolve(e.path))
            .filter((p) => fs.existsSync(p) && fs.statSync(p).isFile())
        );
        if (protectedSet.size === 0) process.exit(2);
        const containsProtected = (dir) => {
          for (const q of protectedSet) {
            const rel = path.relative(dir, q);
            if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return true;
          }
          return false;
        };
        const removeExceptProtected = (dir) => {
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const abs = path.resolve(dir, ent.name);
            if (protectedSet.has(abs)) continue;
            if (ent.isDirectory() && containsProtected(abs)) {
              removeExceptProtected(abs);
              continue;
            }
            fs.rmSync(abs, { recursive: true, force: true });
          }
        };
        removeExceptProtected(home);
        process.stdout.write(Array.from(protectedSet).join("\n"));
      ' > "$BACKUP/preserved-prompts.txt" 2>/dev/null || PURGE_RC=$?
      if [ "$PURGE_RC" -eq 2 ]; then
        rm -rf -- "$ID_HOME"
        say "[apply] purged data directory $ID_HOME (profile package not touched)"
      elif [ "$PURGE_RC" -eq 0 ]; then
        say "[apply] purged data directory $ID_HOME except explicitly configured policy.prompts.* file(s): $(tr '\n' ' ' < "$BACKUP/preserved-prompts.txt")"
      else
        echo "uninstall.sh: failed to purge $ID_HOME safely (rc=$PURGE_RC)" >&2
        exit 1
      fi
    else
      say "[dry-run] purge data directory $ID_HOME (requires --allow-real-profile and typing PURGE; prompts/ included unless explicit policy.prompts.* paths)"
    fi
  else
    say "[ok] data directory not present: $ID_HOME"
  fi
else
  say "[keep] data directory preserved: $ID_HOME (includes user-editable prompts/; use --purge to delete it explicitly)"
fi

# 6) optional plugin removal ---------------------------------------------------
if [ "$REMOVE_PLUGIN" -eq 1 ]; then
  if [ "$REAL" -eq 1 ]; then
    dsh plugin --profile "$PROFILE" remove dsh-agent-factory || { echo "uninstall.sh: plugin removal failed" >&2; exit 1; }
  else
    say "[dry-run] dsh plugin --profile $PROFILE remove dsh-agent-factory"
  fi
fi

if [ "$REAL" -eq 1 ]; then
  say "Done. Backups: $BACKUP"
  say "Note: uninstalling removes the dsh-bridge tool/CLI (the host tool is unregistered with the plugin;"
  say "      external harnesses must stop using the generated wrappers). No dsh web restart performed."
else
  say "Dry-run only. Re-run with --allow-real-profile to apply (R2; requires approval)."
fi
