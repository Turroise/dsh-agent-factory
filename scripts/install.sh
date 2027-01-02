#!/bin/bash
# ============================================================================
# scripts/install.sh — dsh-agent-factory cost-gate sidecar installer
#
# Default is DRY-RUN. Real writes require --allow-real-profile (R2) and are
# backed up under $DSH_HOME/agent-identity/backup/install-<timestamp>/.
#
# What it does (only cost-gate related; no machine privacy is written):
#   1. install the cost-gate managed block in $DSH_HOME/AGENTS.md (uninstall removes it);
#   2. seed/validate $DSH_HOME/agent-identity/policy.json (single source of truth)
#      and link $DSH_HOME/cost-gate/policy.json -> ../agent-identity/policy.json;
#   2b. install/upgrade-protect the user-editable role prompt files
#       $DSH_HOME/agent-identity/prompts/{lead.md,sub.md} (official templates,
#       .installed.json sha record; user-edited files are never overwritten;
#       policy.prompts.* explicit external paths are never touched);
#   2c. install/upgrade-sync the bundled cost-gate skill at
#       $DSH_HOME/skills/cost-gate/SKILL.md (sha record in
#       agent-identity/skills.installed.json; user-edited files are preserved);
#   3. copy the policy-driven cost-gate shell scripts into $DSH_HOME/cost-gate/{bin,lib};
#   4. install the stable CLI wrapper $DSH_HOME/agent-identity/bin/agent-identity;
#   5. optional --disable-legacy: add a managed block to the profile patch layer
#      disabling the old cost-gate-now / gate-clock rows (with backup);
#   6. optional --install-plugin: run `dsh plugin --profile <p> add <plugin root>`.
#
# It NEVER restarts dsh web. Options:
#   --allow-real-profile   perform real writes (otherwise dry-run)
#   --dry-run              force dry-run
#   --dsh-home DIR         override DSH_HOME (default: $DSH_HOME or ~/.dsh)
#   --profile NAME         profile name for --disable-legacy (default: $DSH_PROFILE or web)
#   --no-prompt | --no-prompt-files | --no-skill | --no-policy | --no-scripts | --no-wrapper
#   --disable-legacy       add disable block for old cost-gate-now/gate-clock rows
#   --install-plugin       also run `dsh plugin --profile <p> add <plugin root>`
#   -h, --help
# ============================================================================
set -uo pipefail

PLUGIN_ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
REAL=0
FORCE_DRY=0
DO_PROMPT=1; DO_PROMPT_FILES=1; DO_SKILL=1; DO_POLICY=1; DO_SCRIPTS=1; DO_WRAPPER=1
DISABLE_LEGACY=0
INSTALL_PLUGIN=0
PROFILE="${DSH_PROFILE:-web}"
DSH_HOME_OPT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --allow-real-profile) REAL=1; shift ;;
    --dry-run) FORCE_DRY=1; shift ;;
    --dsh-home) DSH_HOME_OPT="$2"; shift 2 ;;
    --profile) PROFILE="$2"; shift 2 ;;
    --no-prompt) DO_PROMPT=0; shift ;;
    --no-prompt-files) DO_PROMPT_FILES=0; shift ;;
    --no-skill) DO_SKILL=0; shift ;;
    --no-policy) DO_POLICY=0; shift ;;
    --no-scripts) DO_SCRIPTS=0; shift ;;
    --no-wrapper) DO_WRAPPER=0; shift ;;
    --disable-legacy) DISABLE_LEGACY=1; shift ;;
    --install-plugin) INSTALL_PLUGIN=1; shift ;;
    -h|--help) sed -n '2,31p' "$0"; exit 0 ;;
    *) echo "install.sh: unknown arg $1" >&2; exit 2 ;;
  esac
done

[ "$FORCE_DRY" -eq 1 ] && REAL=0
NODE_BIN="${DSH_NODE_EXECUTABLE:-node}"
if [ -n "$DSH_HOME_OPT" ]; then export DSH_HOME="$DSH_HOME_OPT"; fi
export DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
ID_HOME="$DSH_HOME/agent-identity"
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
STAMP="$(date -u '+%Y%m%d-%H%M%S')-$$"
BACKUP="$ID_HOME/backup/install-$STAMP"
CLI="$PLUGIN_ROOT/bin/agent-identity.mjs"
# Create the install backup directory up front in real mode so the printed
# "Done. Backups: $BACKUP" path always exists even on a fresh install with no
# old files to back up (rollback can rely on it). Best-effort/silent.
if [ "$REAL" -eq 1 ]; then
  mkdir -p "$BACKUP" 2>/dev/null || true
fi

say() { printf '%s\n' "$*"; }
run_or_plan() { # description command...
  local desc="$1"; shift
  if [ "$REAL" -eq 1 ]; then
    say "[apply] $desc"
    "$@"
  else
    say "[dry-run] $desc :: $*"
  fi
}
backup_file() { # backup one existing path preserving relative layout under $BACKUP
  local src="$1" rel="$2"
  [ -e "$src" ] || return 0
  if [ "$REAL" -eq 1 ]; then
    mkdir -p "$BACKUP/$(dirname "$rel")"
    cp -a "$src" "$BACKUP/$rel"
  fi
}

say "dsh-agent-factory install (plugin: $PLUGIN_ROOT)"
say "DSH_HOME=$DSH_HOME  mode=$([ "$REAL" -eq 1 ] && echo REAL || echo DRY-RUN)  profile=$PROFILE"
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "install.sh: node not found (DSH_NODE_EXECUTABLE=$NODE_BIN)" >&2
  exit 1
fi
if [ ! -f "$PLUGIN_ROOT/scripts/cost-gate/bin/cost_gate.sh" ]; then
  echo "install.sh: plugin cost-gate scripts missing under $PLUGIN_ROOT/scripts/cost-gate" >&2
  exit 1
fi

# 1) prompt block -------------------------------------------------------------
if [ "$DO_PROMPT" -eq 1 ]; then
  if [ "$REAL" -eq 1 ]; then
    "$NODE_BIN" "$CLI" install-prompt --json --backup-dir "$BACKUP" || { echo "install.sh: install-prompt failed" >&2; exit 1; }
  else
    "$NODE_BIN" "$CLI" install-prompt --dry-run --json
  fi
fi

# 2) policy + compat symlink ---------------------------------------------------
if [ "$DO_POLICY" -eq 1 ]; then
  if [ "$REAL" -eq 1 ]; then mkdir -p "$ID_HOME" "$DSH_HOME/cost-gate" 2>/dev/null || true; fi
  CANON="$ID_HOME/policy.json"
  COMPAT="$DSH_HOME/cost-gate/policy.json"
  if [ ! -f "$CANON" ]; then
    if [ -f "$COMPAT" ] && [ ! -L "$COMPAT" ]; then
      # old cost-gate/policy.json: migrate its content to the canonical path if valid
      if "$NODE_BIN" "$CLI" policy --validate >/dev/null 2>&1; then
        backup_file "$COMPAT" "cost-gate/policy.json"
        run_or_plan "copy existing valid policy to canonical $CANON" cp -p "$COMPAT" "$CANON"
      else
        say "[warn] existing $COMPAT invalid; initializing defaults at $CANON"
        run_or_plan "initialize default policy $CANON" "$NODE_BIN" "$CLI" policy --init
      fi
    else
      run_or_plan "initialize default policy $CANON" "$NODE_BIN" "$CLI" policy --init
    fi
  else
    say "[ok] policy exists: $CANON"
  fi
  # compat symlink -> canonical (relative)
  if [ -L "$COMPAT" ] && [ "$(readlink "$COMPAT")" = "../agent-identity/policy.json" ]; then
    say "[ok] compat symlink already present: $COMPAT"
  else
    backup_file "$COMPAT" "cost-gate/policy.json"
    if [ "$REAL" -eq 1 ]; then
      mkdir -p "$DSH_HOME/cost-gate"
      rm -f "$COMPAT"
      ln -s "../agent-identity/policy.json" "$COMPAT"
      say "[apply] symlink $COMPAT -> ../agent-identity/policy.json"
    else
      say "[dry-run] symlink $COMPAT -> ../agent-identity/policy.json"
    fi
  fi
fi

# 2b) official role prompt files (user-editable; upgrade-protected) -------------
if [ "$DO_PROMPT_FILES" -eq 1 ]; then
  if [ "$REAL" -eq 1 ]; then
    "$NODE_BIN" "$CLI" install-prompts --json --backup-dir "$BACKUP" || { echo "install.sh: install-prompts failed" >&2; exit 1; }
  else
    "$NODE_BIN" "$CLI" install-prompts --dry-run --json
  fi
fi

# 2c) bundled cost-gate skill (user-editable; upgrade-protected) ---------------
if [ "$DO_SKILL" -eq 1 ]; then
  if [ ! -f "$PLUGIN_ROOT/skills/cost-gate/SKILL.md" ]; then
    echo "install.sh: missing bundled skill $PLUGIN_ROOT/skills/cost-gate/SKILL.md" >&2
    exit 1
  fi
  if [ "$REAL" -eq 1 ]; then
    "$NODE_BIN" "$CLI" install-skill --json --backup-dir "$BACKUP" || { echo "install.sh: install-skill failed" >&2; exit 1; }
  else
    "$NODE_BIN" "$CLI" install-skill --dry-run --json
  fi
fi

# 3) cost-gate scripts ---------------------------------------------------------
if [ "$DO_SCRIPTS" -eq 1 ]; then
  for rel in lib/window.sh lib/gate-eval.sh bin/enter_cheap.sh bin/cost_gate.sh bin/gated_run.sh bin/cost_gate_status.sh bin/self_test.sh; do
    src="$PLUGIN_ROOT/scripts/cost-gate/$rel"
    dst="$DSH_HOME/cost-gate/$rel"
    [ -f "$src" ] || { echo "install.sh: missing $src" >&2; exit 1; }
    if [ -f "$dst" ] && cmp -s "$src" "$dst"; then
      say "[ok] unchanged $dst"
      continue
    fi
    backup_file "$dst" "cost-gate/$rel"
    if [ "$REAL" -eq 1 ]; then
      say "[apply] install $dst"
      mkdir -p "$(dirname "$dst")" && install -m 755 "$src" "$dst"
    else
      say "[dry-run] install $dst :: mkdir -p $(dirname "$dst") && install -m 755 $src $dst"
    fi
  done
fi

# 4) CLI wrapper ---------------------------------------------------------------
if [ "$DO_WRAPPER" -eq 1 ]; then
  for spec in "agent-identity:bin/agent-identity.mjs" "dsh-bridge:bin/dsh-bridge.mjs" "dsh-brief:bin/dsh-brief.mjs"; do
    wname="${spec%%:*}"
    target="$PLUGIN_ROOT/${spec#*:}"
    WRAPPER="$ID_HOME/bin/$wname"
    if [ ! -f "$target" ]; then
      say "[warn] missing $target; wrapper $wname skipped"
      continue
    fi
    want_wrapper="#!/bin/bash
exec \"$NODE_BIN\" \"$target\" \"\$@\"
"
    if [ -f "$WRAPPER" ] && [ "$(cat "$WRAPPER")" = "$(printf '%s' "$want_wrapper")" ]; then
      say "[ok] wrapper unchanged: $WRAPPER"
    else
      backup_file "$WRAPPER" "agent-identity/bin/$wname"
      if [ "$REAL" -eq 1 ]; then
        mkdir -p "$(dirname "$WRAPPER")"
        printf '%s' "$want_wrapper" >"$WRAPPER"
        chmod 755 "$WRAPPER"
        say "[apply] wrapper $WRAPPER -> $target"
      else
        say "[dry-run] wrapper $WRAPPER -> $target"
      fi
    fi
  done
fi

# 5) disable legacy cost-gate-now / gate-clock rows (managed block) ------------
if [ "$DISABLE_LEGACY" -eq 1 ]; then
  PATCH="$PROFILE_DIR/cordis.patch.yml"
  B_BEGIN='# >>> dsh-agent-identity: disable legacy gate plugins >>>'
  B_END='# <<< dsh-agent-identity: disable legacy gate plugins <<<'
  if [ ! -f "$PATCH" ]; then
    say "[warn] profile patch not found: $PATCH (skipping legacy disable)"
  elif grep -qF "$B_BEGIN" "$PATCH"; then
    say "[ok] legacy gate plugins already disabled in $PATCH"
  else
    backup_file "$PATCH" "profiles/$PROFILE/cordis.patch.yml"
    if [ "$REAL" -eq 1 ]; then
      printf '\n%s\n- id: cost-gate-now\n  disabled: true\n- id: gate-clock\n  disabled: true\n%s\n' "$B_BEGIN" "$B_END" >>"$PATCH"
      say "[apply] appended legacy disable block to $PATCH"
    else
      say "[dry-run] append legacy disable block (cost-gate-now, gate-clock disabled:true) to $PATCH"
    fi
  fi
fi

# 6) optional plugin install ---------------------------------------------------
if [ "$INSTALL_PLUGIN" -eq 1 ]; then
  run_or_plan "dsh plugin --profile $PROFILE add $PLUGIN_ROOT" dsh plugin --profile "$PROFILE" add "$PLUGIN_ROOT"
fi

if [ "$REAL" -eq 1 ]; then
  say "Done. Backups: $BACKUP"
  say "Reminder: host plugin changes need a dsh web reload/restart (not done by this script)."
else
  say "Dry-run only. Re-run with --allow-real-profile to apply (R2; requires approval)."
fi
