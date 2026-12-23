#!/bin/bash
# ============================================================================
# cost-gate/bin/enter_cheap.sh —— 「前门」：按身份/模型判定是否过闸，过闸才等低价
#
# 判定（唯一真源 policy.json + lib/gate.js）：
#   · 不过闸（Main 项目级 / flat 模型 / local-* / 身份未知 / gate 关闭）：
#     STATUS=BYPASS，立即 exit 0 —— 不睡、不 hold。
#   · 过闸且低价：STATUS=CHEAP，立即 exit 0。
#   · 过闸且软窗/硬窗：阻塞到下一个低价边界（分片 sleep，等待期 0 token）。
#
# 身份/模型来自 DSH shellEnv 注入（DSH_AGENT_ROLE/LEVEL/PROVIDER/MODEL）或显式参数：
#   --role main|sub --level project|task --provider P --model M --session SID
#
# 用法：
#   enter_cheap.sh --reason "开始 D3 分析"          # 前门（谷段秒回 / 峰段阻塞）
#   enter_cheap.sh --probe                         # 只问状态，立即返回（峰段退 3）
#   enter_cheap.sh --at 09:00 --dow 1 --probe      # 自测：注入周一 09:00
#   enter_cheap.sh --dry-run                       # 算出来但不真睡
#   enter_cheap.sh --force --reason "20 分钟能跑完" # 预警时段例外放行（仅供短任务）
#
# 退出码：0 = 可以开工（谷段 / 不过闸 / --force / --dry-run）｜3 = --probe 且过闸高价｜2 = 用法错误
# ============================================================================
set -uo pipefail
HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
# shellcheck source=../lib/window.sh
. "$HERE/../lib/window.sh"
# shellcheck source=../lib/gate-eval.sh
. "$HERE/../lib/gate-eval.sh"

REASON=""; MAX_WAIT=21600; PROBE=0; QUIET=0; AT=""; DOW=""; DRY=0; TIME_SCALE=1; FORCE=0
ROLE_OPT=""; LEVEL_OPT=""; PROVIDER_OPT=""; MODEL_OPT=""; SESSION_OPT=""; WINDOWS_OPT=""; PEAK_DOWS_OPT=""; CREATED_BY_OPT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --reason)     REASON="$2"; shift 2 ;;
    --max-wait)   MAX_WAIT="$2"; shift 2 ;;
    --at)         AT="$2"; shift 2 ;;
    --dow)        DOW="$2"; shift 2 ;;
    --time-scale) TIME_SCALE="$2"; shift 2 ;;
    --role)       ROLE_OPT="$2"; shift 2 ;;
    --level)      LEVEL_OPT="$2"; shift 2 ;;
    --provider)   PROVIDER_OPT="$2"; shift 2 ;;
    --model)      MODEL_OPT="$2"; shift 2 ;;
    --session)    SESSION_OPT="$2"; shift 2 ;;
    --created-by)   CREATED_BY_OPT="$2"; shift 2 ;;
    --probe)      PROBE=1; shift ;;
    --force)      FORCE=1; shift ;;
    --dry-run)    DRY=1; shift ;;
    --quiet)      QUIET=1; shift ;;
    -h|--help)    sed -n '2,24p' "$0"; exit 0 ;;
    *) echo "enter_cheap: 未知参数 $1" >&2; exit 2 ;;
  esac
done
[ "$TIME_SCALE" -ge 1 ] 2>/dev/null || TIME_SCALE=1

say() { [ "$QUIET" -eq 1 ] || printf '%s\n' "$*"; }

t="$(cg_minutes_of_day ${AT:+"$AT"})" || exit 2
if [ -n "$DOW" ]; then
  case "$DOW" in *[!0-9]*) echo "enter_cheap: bad --dow: $DOW" >&2; exit 2 ;; esac
  [ "$DOW" -le 6 ] || { echo "enter_cheap: --dow out of range: $DOW" >&2; exit 2; }
else
  DOW="$(cg_beijing_dow)"
fi
dow="$DOW"
hm="${AT:-$(cg_beijing_hm)}"
dname="$(cg_dow_name "$dow")"

# ── 统一评测：身份/模型/时间矩阵（豁免即放行）────────────────────────────────
cg_run_gate_eval "$t" "$dow"
id_label="${CG_ROLE}/${CG_LEVEL}${CG_SCHEDULE:+ · schedule=$CG_SCHEDULE}"

if [ "$CG_GATED" != "true" ]; then
  say "✅ [enter_cheap] STATUS=BYPASS ${dname} ${hm} 北京 · 不过闸（${id_label}）：${CG_REASON} → 豁免即放行（不睡/不 hold）。"
  exit 0
fi

if [ "$CG_PRICE" = "cheap" ]; then
  say "✅ [enter_cheap] STATUS=CHEAP ${dname} ${hm} 北京 = 梁文谷（低价）→ 现在就可以开工（身份 ${id_label} · 过闸）。"
  exit 0
fi

target_min="${CG_WAIT_SECONDS:-0}"
[ "$target_min" -ge 1 ] 2>/dev/null || target_min=1
wait_s="$target_min"
[ "$TIME_SCALE" -gt 1 ] && wait_s=$(( (wait_s + TIME_SCALE - 1) / TIME_SCALE ))
[ "$wait_s" -ge 1 ] || wait_s=1
target_s="${CG_NEXT_CHEAP_LABEL:-${CG_NEXT_CHEAP:-}}"
[ -n "$target_s" ] || target_s="?"
hard_next_hm="${CG_NEXT_HARD_LABEL:-${CG_NEXT_HARD:-09:00/14:00}}"
sug_ms=$(( (wait_s + 600) * 1000 )); [ "$sug_ms" -gt 43200000 ] && sug_ms=43200000

if [ "$PROBE" -eq 1 ]; then
  say "🕐 [enter_cheap] STATUS=PEAK ${dname} ${hm} 北京 = 派工闸门已关（${CG_PRICE}，真实高价 ${hard_next_hm} 起；身份 ${id_label} · 过闸），${target_s} 转谷（约 ${wait_s}s）。"
  say "   → 要现在开工就阻塞：带 timeout_ms=${sug_ms} 重新调用本脚本（去掉 --probe）。"
  if [ "${DSH_AGENT_LONG_TURN:-}" = "resident" ]; then
    say "   · 长轮次模式（turn-resident）：不要阻塞工具、不要结束长轮次、不要调用 turn_resident_finish；调用 turn_resident_wait({timeoutMs: $(( target_min * 1000 )), reason:\"cost-gate wait until ${target_s}\"}) 或直接停止响应让 cost-gate hold park 本长轮次。"
  fi
  exit 3
fi

if [ "$FORCE" -eq 1 ]; then
  say "⚠️ [enter_cheap] --force 例外放行：${dname} ${hm} 北京（${CG_PRICE}，真实高价 ${hard_next_hm} 起；身份 ${id_label} · 过闸）。"
  say "   · 只允许「已估算能在 ${hard_next_hm} 硬闸门前跑完」的任务；到点仍受硬闸门约束。"
  say "   · 长任务不要用 --force。"
  exit 0
fi

if [ "${DSH_AGENT_LONG_TURN:-}" = "resident" ]; then
  wait_ms=$(( target_min * 1000 ))
  say "⏸ [enter_cheap] STATUS=DEFER ${dname} ${hm} 北京 · 长轮次模式（turn-resident）：${CG_PRICE}，需等到 ${target_s} 低价（约 ${target_min}s；身份 ${id_label} · 过闸）。"
  say "   · 不要阻塞工具、不要结束长轮次、不要调用 turn_resident_finish。"
  say "   · 停止工具调用并简短说明等待即可（cost-gate hold 会让宿主 park 本长轮次，等待期零模型请求）；或调用 turn_resident_wait({timeoutMs: ${wait_ms}, reason:\"cost-gate wait until ${target_s}\"})，也可绑定 sources:[\"probe:cost-gate\"]。"
  say "   · 到 ${target_s} 低价后，宿主会在同一个长轮次内唤醒继续；不要轮询/不要 sleep。"
  exit 3
fi

say "🕐 [enter_cheap] STATUS=PEAK ${dname} ${hm} 北京 = 派工闸门已关（${CG_PRICE}，真实高价 ${hard_next_hm} 起；身份 ${id_label} · 过闸）→ 阻塞等待到 ${target_s} 的梁文谷。"
say "   · 阻塞期间 0 token / 0 GPU / 0 API；何时停止由本进程退出决定，你不需要判断时间。"
say "   · 前台调用若没给足 timeout_ms，会在 60 秒被掐断（= 每 60 秒轮询）。正确写法：timeout_ms=${sug_ms}"
say "   · reason: ${REASON:-开工前等谷段}"

if [ "$wait_s" -gt "$MAX_WAIT" ]; then
  say "⏭ [enter_cheap] 需等 ${wait_s}s 超过 --max-wait ${MAX_WAIT}s（安全阀）→ 立即返回。"
  exit 0
fi
if [ "$DRY" -eq 1 ]; then
  say "🧪 [enter_cheap] --dry-run：本应阻塞 ${wait_s}s 至 ${target_s}。"
  exit 0
fi

# 分片睡；每片后重判（连星期一起算，跨午夜/跨周末才不会算错）。
left="$wait_s"
while [ "$left" -gt 0 ]; do
  chunk=$(( left > 300 ? 300 : left ))
  sleep "$chunk"
  left=$(( left - chunk ))
  if [ -z "$AT" ] && ! cg_in_peak "$(cg_minutes_of_day)" "$CG_PEAK_WINDOWS_DEFAULT" "$(cg_beijing_dow)" "$CG_PEAK_DOWS_DEFAULT"; then
    break
  fi
done

say "✅ [enter_cheap] STATUS=CHEAP ${d2:-$(cg_dow_name "$(cg_beijing_dow)")} $(cg_beijing_hm) 北京 = 梁文谷（低价）。阻塞结束 —— **继续执行你原本要做的任务**（不要结束回合）。"
exit 0
