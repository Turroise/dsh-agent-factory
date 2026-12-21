#!/bin/bash
# ============================================================================
# cost-gate/bin/cost_gate_status.sh —— 「现在什么价」+ 取回被闸门延迟的结果
#
# 主模型被唤醒后的第一条命令是 `take`：把 outbox 里等待交付的记录全部打印
# 出来并归档到 outbox/read/，闭合「worker 暂存 → 到点唤醒 → 交付」链路。
# 价格判定读 policy.json（经 agent-identity eval）与公告/节假日数据，与
# enter_cheap.sh / cost_gate.sh 使用同一真源。
#
# 用法：
#   cost_gate_status.sh                # = now：北京时间、价格区间、下次窗口、待交付条数
#   cost_gate_status.sh now [--at HH:MM --dow N]   # 自测注入时间
#   cost_gate_status.sh list           # 待交付记录清单（只列文件名/大小）
#   cost_gate_status.sh take           # 打印待交付记录全文并归档到 outbox/read/
#   cost_gate_status.sh take --peek    # 只看不归档
#   cost_gate_status.sh count          # 待交付条数（给脚本用）
#   通用选项：--outbox DIR（默认 $DSH_HOME/cost-gate/outbox）
#
# outbox 记录：本地小模型 / worker / deferred_report 落盘，支持 *.json 与
# *.kv；take 直接 cat 不解析（忽略 .tmp-* / .payload-* 临时文件）。
# ============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
# shellcheck source=../lib/window.sh
. "$HERE/../lib/window.sh"
# shellcheck source=../lib/gate-eval.sh
. "$HERE/../lib/gate-eval.sh"

OUTBOX="${CG_OUTBOX:-${DSH_HOME:-$HOME/.dsh}/cost-gate/outbox}"
READ_DIR="$OUTBOX/read"
MODE="${1:-now}"
[ $# -gt 0 ] && shift
PEEK=0
AT=""
DOW=""
while [ $# -gt 0 ]; do
  case "$1" in
    --peek) PEEK=1; shift ;;
    --outbox) OUTBOX="$2"; READ_DIR="$OUTBOX/read"; shift 2 ;;
    --at) AT="$2"; shift 2 ;;
    --dow) DOW="$2"; shift 2 ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "cost_gate_status: unknown arg $1" >&2; exit 2 ;;
  esac
done

pending() {  # 待交付记录（排除隐藏临时文件与 read/ 归档）
  [ -d "$OUTBOX" ] || return 0
  find "$OUTBOX" -maxdepth 1 -type f \( -name '*.json' -o -name '*.kv' \) ! -name '.tmp-*' ! -name '.payload-*' 2>/dev/null | sort
}

fmt_windows() {  # "520-540 820-840" -> "08:40–09:00 / 13:40–14:00"
  local spec="$1" w lo hi out=""
  for w in $spec; do
    lo="${w%%-*}"; hi="${w##*-}"
    if [ -n "$out" ]; then out="$out / "; fi
    out="$out$(cg_fmt_hm "$lo")–$(cg_fmt_hm "$hi")"
  done
  printf '%s' "${out:-—}"
}

case "$MODE" in
  now|"")
    if [ -n "$DOW" ]; then
      case "$DOW" in *[!0-9]*) echo "cost_gate_status: bad --dow: $DOW" >&2; exit 2 ;; esac
      [ "$DOW" -le 6 ] || { echo "cost_gate_status: --dow out of range: $DOW" >&2; exit 2; }
    fi
    t="$(cg_minutes_of_day ${AT:+"$AT"})" || exit 2
    if [ -n "$DOW" ]; then dow="$DOW"; else dow="$(cg_beijing_dow)"; fi
    hm="${AT:-$(cg_beijing_hm)}"
    cg_run_gate_eval "$t" "$dow"
    w="$(cg_tz_mode)"
    echo "北京时间: $(cg_dow_name "$dow") $hm   (时区源: $w$([ "$w" = offset ] && echo ' —— 本机无 tzdata，用 date -u +8h 换算' || true))"
    echo "规则: policy.json schedule=${CG_SCHEDULE:-default}；软窗 $(fmt_windows "${CG_SOFT_WINDOWS:-$CG_PEAK_WINDOWS_DEFAULT}")；硬窗 $(fmt_windows "${CG_HARD_WINDOWS:-$CG_HARD_WINDOWS_DEFAULT}")；高价日 ${CG_PEAK_DOWS:-$CG_PEAK_DOWS_DEFAULT}（周末不在高价日即全天低价）"
    case "${CG_PRICE:-cheap}" in
      hard)
        echo "价格区间: 梁文峰时间（真实高价）→ 不要唤醒付费模型"
        echo "下次低价: ${CG_NEXT_CHEAP_LABEL:-${CG_NEXT_CHEAP:-?}}  剩余 ${CG_WAIT_SECONDS:-0} 秒"
        ;;
      soft)
        echo "价格区间: 派工闸门预警（软窗）→ 停止派新任务；在跑任务可继续到硬闸门"
        echo "下次真实高价: ${CG_NEXT_HARD_LABEL:-${CG_NEXT_HARD:-?}}  下次低价: ${CG_NEXT_CHEAP_LABEL:-${CG_NEXT_CHEAP:-?}}"
        echo "剩余: ${CG_WAIT_SECONDS:-0} 秒"
        ;;
      *)
        if [ "$dow" = "0" ] || [ "$dow" = "6" ]; then
          echo "价格区间: 梁文谷时间（低价·周末全天）→ 可以唤醒付费模型"
        else
          echo "价格区间: 梁文谷时间（低价）→ 可以唤醒付费模型"
        fi
        echo "下次派工闸门: ${CG_NEXT_GATE_LABEL:-${CG_NEXT_GATE:-?}}"
        echo "下次真实高价: ${CG_NEXT_HARD_LABEL:-${CG_NEXT_HARD:-?}}"
        ;;
    esac
    echo "待交付结果: $(pending | wc -l | tr -d ' ') 条   ($OUTBOX)"
    ;;

  list)
    n=0
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      n=$(( n + 1 ))
      bytes="$(wc -c <"$f" 2>/dev/null | tr -d ' ')"
      printf '%s  %s\n' "$(basename "$f")" "$( [ "${bytes:-0}" -gt 0 ] && echo "(${bytes} bytes)" || true)"
    done <<<"$(pending)"
    [ "$n" -gt 0 ] || echo "（outbox 空：没有等待交付的结果）"
    ;;

  count)
    pending | wc -l | tr -d ' '
    ;;

  take)
    n=0
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      n=$(( n + 1 ))
      echo "──────────── 待交付结果 #$n  $(basename "$f") ────────────"
      cat "$f"
      echo
      if [ "$PEEK" -eq 0 ]; then
        mkdir -p "$READ_DIR" && mv -f "$f" "$READ_DIR/" 2>/dev/null \
          && echo "（已归档到 $READ_DIR/$(basename "$f")）"
      fi
    done <<<"$(pending)"
    if [ "$n" -eq 0 ]; then
      echo "（outbox 空：没有被延迟交付的结果）"
    elif [ "$PEEK" -eq 0 ]; then
      echo "──────────── 共交付 $n 条 ────────────"
    fi
    ;;

  *)
    echo "cost_gate_status: 未知模式 $MODE（可用：now | list | take | count）" >&2
    exit 2 ;;
esac
