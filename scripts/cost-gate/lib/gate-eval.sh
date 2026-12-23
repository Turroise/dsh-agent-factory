#!/bin/bash
# ============================================================================
# cost-gate/lib/gate-eval.sh —— 统一策略评测桥（bash 侧）
#
# 所有时间/身份/模型判定都交给 Node 评测器（bin/agent-identity.mjs eval），
# 规则唯一真源是 policy.json + lib/gate.js。本文件只负责：
#   1) 找到 agent-identity CLI（多处候选，见 cg_find_agent_identity_cli）；
#   2) 调 `eval --shell` 并 eval 出 CG_* 变量（CG_GATED/CG_PRICE/CG_WAIT_SECONDS/...）；
#   3) 评测器不可用时回落到 window.sh 的纯时间闸门（fail-safe：仍然过闸，
#      绝不因评测器故障把高价误判成低价）。
#
# 调用方（enter_cheap.sh / cost_gate.sh / gated_run.sh）先 source window.sh，
# 再 source 本文件。依赖调用方先设置：AT、DOW（可选）、ROLE_OPT 等（可选）。
# ============================================================================

cg_find_agent_identity_cli() {
  local cli="${AGENT_IDENTITY_CLI:-}" dir c
  if [ -n "$cli" ] && { [ -f "$cli" ] || [ -x "$cli" ]; }; then
    printf '%s' "$cli"
    return 0
  fi
  dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  for c in \
    "${DSH_HOME:-$HOME/.dsh}/agent-identity/bin/agent-identity" \
    "${DSH_HOME:-$HOME/.dsh}/agent-identity/bin/agent-identity.mjs" \
    "${DSH_HOME:-$HOME/.dsh}/profiles/web/node_modules/dsh-agent-identity/bin/agent-identity.mjs" \
    "$dir/../../../bin/agent-identity.mjs"; do
    if [ -f "$c" ] || [ -x "$c" ]; then
      printf '%s' "$c"
      return 0
    fi
  done
  if command -v agent-identity >/dev/null 2>&1; then
    command -v agent-identity
    return 0
  fi
  return 1
}

# cg_gate_eval [agent-identity eval args...]
# Sets CG_* variables and CG_EVAL_OK=1 on success; returns non-zero on failure.
cg_gate_eval() {
  local cli nbin out
  CG_EVAL_OK=0
  cli="$(cg_find_agent_identity_cli 2>/dev/null || true)"
  nbin="${DSH_NODE_EXECUTABLE:-node}"
  [ -n "$cli" ] || return 1
  if [[ "$cli" == *.mjs || "$cli" == *.js ]]; then
    command -v "$nbin" >/dev/null 2>&1 || return 1
    out="$("$nbin" "$cli" eval --shell "$@" 2>/dev/null)" || out=""
  else
    # executable wrapper (e.g. $DSH_HOME/agent-identity/bin/agent-identity)
    out="$("$cli" eval --shell "$@" 2>/dev/null)" || out=""
  fi
  if [ -n "$out" ]; then
    eval "$out"
    CG_EVAL_OK=1
    return 0
  fi
  return 1
}

# cg_gate_fallback <minutes> <dow>
# Legacy time-only gate from window.sh (used only when the Node evaluator is
# unavailable). Identity/model exemptions cannot be applied here -> fail-safe
# (gated=true, still waits during gate windows).
cg_gate_fallback() {
  local t="$1" dow="$2" nb
  CG_EVAL_OK=0
  CG_GATED=true
  CG_REASON="fallback: agent-identity evaluator unavailable (legacy time-only gate)"
  CG_ROLE="${DSH_AGENT_ROLE:-unknown}"
  CG_LEVEL="${DSH_AGENT_LEVEL:-unknown}"
  if [ -n "${DSH_AGENT_IDENTITY:-}" ]; then
    CG_IDENTITY="$DSH_AGENT_IDENTITY"
  else
    case "$CG_ROLE" in
      main) CG_IDENTITY="Lead" ;;
      sub)  CG_IDENTITY="Member" ;;
      *)    CG_IDENTITY="Unknown" ;;
    esac
  fi
  CG_SCHEDULE=""
  CG_SOFT_WINDOWS=""
  CG_HARD_WINDOWS="$CG_HARD_WINDOWS_DEFAULT"
  CG_PEAK_DOWS="$CG_PEAK_DOWS_DEFAULT"
  CG_ANNOUNCED=0
  CG_PLUGIN_HOLIDAY=0
  CG_NEXT_HARD=""
  CG_NEXT_HARD_LABEL=""
  CG_NEXT_GATE=""
  CG_NEXT_GATE_LABEL=""
  CG_NOW_HM="${AT:-$(cg_beijing_hm)}"
  CG_NOW_DATE="$(cg_beijing_ymd)"
  CG_NOW_LABEL="$(cg_dow_name "$dow") ${CG_NOW_HM}"
  CG_LINE=""
  if cg_in_peak "$t" "$CG_PEAK_WINDOWS_DEFAULT" "$dow" "$CG_PEAK_DOWS_DEFAULT"; then
    if cg_in_peak "$t" "$CG_HARD_WINDOWS_DEFAULT" "$dow" "$CG_PEAK_DOWS_DEFAULT"; then
      CG_PRICE="hard"
    else
      CG_PRICE="soft"
    fi
    nb="$(cg_next_cheap "$t" "$CG_PEAK_WINDOWS_DEFAULT")"
    CG_NEXT_CHEAP="$(cg_fmt_hm "$nb")"
    CG_NEXT_CHEAP_LABEL="$CG_NEXT_CHEAP"
    CG_WAIT_SECONDS=$(( (nb - t) * 60 ))
    [ "$CG_WAIT_SECONDS" -ge 1 ] || CG_WAIT_SECONDS=1
  else
    CG_PRICE="cheap"
    CG_NEXT_CHEAP=""
    CG_NEXT_CHEAP_LABEL=""
    CG_WAIT_SECONDS=0
  fi
  return 0
}

# cg_build_eval_args — fills the array CG_EVAL_ARGS from script options/env.
# Uses only variables already parsed by the caller (AT DOW ROLE_OPT LEVEL_OPT
# PROVIDER_OPT MODEL_OPT SESSION_OPT WINDOWS_OPT PEAK_DOWS_OPT CREATED_BY_OPT).
cg_build_eval_args() {
  CG_EVAL_ARGS=()
  if [ -n "${AT:-}" ]; then
    CG_EVAL_ARGS+=(--at "$AT" --dow "${DOW:-$(cg_beijing_dow)}")
  elif [ -n "${DOW:-}" ]; then
    # legacy: --dow without --at is only meaningful with an injected time; pass it
    # anyway (the CLI ignores dow for live time, window.sh fallback still uses it).
    CG_EVAL_ARGS+=(--dow "$DOW")
  fi
  [ -n "${ROLE_OPT:-}" ] && CG_EVAL_ARGS+=(--role "$ROLE_OPT")
  [ -n "${LEVEL_OPT:-}" ] && CG_EVAL_ARGS+=(--level "$LEVEL_OPT")
  [ -n "${PROVIDER_OPT:-}" ] && CG_EVAL_ARGS+=(--provider "$PROVIDER_OPT")
  [ -n "${MODEL_OPT:-}" ] && CG_EVAL_ARGS+=(--model "$MODEL_OPT")
  [ -n "${SESSION_OPT:-}" ] && CG_EVAL_ARGS+=(--session "$SESSION_OPT")
  [ -n "${WINDOWS_OPT:-}" ] && CG_EVAL_ARGS+=(--windows "$WINDOWS_OPT")
  [ -n "${PEAK_DOWS_OPT:-}" ] && CG_EVAL_ARGS+=(--peak-dows "$PEAK_DOWS_OPT")
  # v0.0.6 creation origin for the 16-key identityMatrix. Explicit option wins,
  # then DSH_AGENT_CREATED_BY; when neither is set the evaluator falls back to
  # the session registry / default "user".
  local cb="${CREATED_BY_OPT:-${DSH_AGENT_CREATED_BY:-}}"
  case "$cb" in
    bridge|dsh-bridge) CG_EVAL_ARGS+=(--created-by bridge) ;;
    user)              CG_EVAL_ARGS+=(--created-by user) ;;
    '')                ;;
    *)                 CG_EVAL_ARGS+=(--created-by user) ;;
  esac
  return 0
}

# cg_run_gate_eval — build args from current vars, run eval, fallback if needed.
# Requires t and dow variables set by caller (minutes + 0..6).
cg_run_gate_eval() {
  cg_build_eval_args
  if cg_gate_eval "${CG_EVAL_ARGS[@]}"; then
    return 0
  fi
  cg_gate_fallback "$1" "$2"
  return 0
}
