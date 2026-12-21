#!/bin/bash
# ============================================================================
# scripts/rollback.sh — restore files from an install/uninstall backup directory.
#
# Usage:
#   scripts/rollback.sh --backup <dir> [--allow-real-profile] [--dsh-home DIR]
#   scripts/rollback.sh --list [--dsh-home DIR]
#
# Backup layout (created by scripts/install.sh / uninstall.sh):
#   <backup>/AGENTS.md
#   <backup>/cost-gate/bin/*.sh, cost-gate/lib/*.sh, cost-gate/policy.json
#   <backup>/profiles/<profile>/cordis.patch.yml
#   <backup>/agent-identity/bin/agent-identity
#   <backup>/agent-identity/prompts/{lead.md,sub.md,.installed.json} (t13 prompt files)
# Files present in the backup are copied back to $DSH_HOME/<relative path>.
# Default is DRY-RUN; real restore requires --allow-real-profile (R2).
# Never restarts dsh web.
# ============================================================================
set -uo pipefail
PLUGIN_ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
REAL=0; BACKUP=""; LIST=0; DSH_HOME_OPT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --backup) BACKUP="$2"; shift 2 ;;
    --list) LIST=1; shift ;;
    --allow-real-profile) REAL=1; shift ;;
    --dsh-home) DSH_HOME_OPT="$2"; shift 2 ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "rollback.sh: unknown arg $1" >&2; exit 2 ;;
  esac
done
[ -n "$DSH_HOME_OPT" ] && export DSH_HOME="$DSH_HOME_OPT"
export DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
ID_HOME="$DSH_HOME/agent-identity"

if [ "$LIST" -eq 1 ] || [ -z "$BACKUP" ]; then
  echo "Backups under $ID_HOME/backup:"
  ls -1 "$ID_HOME/backup" 2>/dev/null | sort || true
  [ -n "$BACKUP" ] || exit 0
fi
if [ ! -d "$BACKUP" ]; then
  echo "rollback.sh: backup dir not found: $BACKUP" >&2
  exit 1
fi
say() { printf '%s\n' "$*"; }
count=0
while IFS= read -r rel; do
  [ -n "$rel" ] || continue
  src="$BACKUP/$rel"
  dst="$DSH_HOME/$rel"
  count=$((count + 1))
  if [ "$REAL" -eq 1 ]; then
    mkdir -p "$(dirname "$dst")"
    if [ -L "$src" ]; then
      target="$(readlink "$src")"
      rm -f "$dst"
      ln -s "$target" "$dst"
      say "[restore] symlink $dst -> $target"
    else
      cp -a "$src" "$dst"
      say "[restore] $dst"
    fi
  else
    say "[dry-run] would restore $dst from $src"
  fi
done < <(cd "$BACKUP" && find . \( -type f -o -type l \) -printf '%P\n' | sort)
say "Files: $count  mode=$([ "$REAL" -eq 1 ] && echo REAL || echo DRY-RUN)"
[ "$REAL" -eq 1 ] || say "Dry-run only. Re-run with --allow-real-profile to apply (R2)."
say "Reminder: a dsh web restart may be needed for host plugin changes (not done here)."
