#!/bin/bash
# ============================================================================
# cost-gate/bin/cost_gate.sh —— 价格闸门（按身份/模型矩阵 + policy.json 单一真源）
#
# 判定：
#   · 不过闸（Main 项目级 / flat 模型 / local-* / 身份未知 / gate 关闭）：
#     立即放行（不睡/不 hold）；--policy hold-always 仍静默 exit 3。
#   · 过闸且低价：立即放行；hold-always 静默 exit 3。
#   · 过闸且软窗/硬窗：挂起到下一个低价边界再放行（唤醒主模型）。
#
# 时间规则（北京时间；窗口/Schedule 从 policy.json 读取）：
#   软窗 08:40–09:00 / 13:40–14:00（只停新派工）；硬窗 09:00–12:00 / 14:00–18:00（真实高价）；
#   低价 = 其余全部（含周末全天、公告低价窗口、cost-meter 节假日）。
#
# 身份/模型来自 DSH shellEnv 注入（DSH_AGENT_ROLE/LEVEL/PROVIDER/MODEL）或显式参数：
#   --role main|sub --level project|task --provider P --model M --session SID
#
# 选项：
#   --at HH:MM / --dow N      测试注入时间/星期（不碰系统时钟）
#   --windows SPEC / --peak-dows SPEC  旧式窗口/高价日覆盖（测试兼容）
#   --policy hold | hold-always
#   --reason TEXT  --max-wait SEC  --time-scale N  --dry-run  --print-status
#   --log FILE  --quiet
#
# 退出码：0 = 已放行｜3 = hold-always 静默｜2 = 用法错误
# ============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
# shellcheck source=../lib/window.sh
. "$HERE/../lib/window.sh"
# shellcheck source=../lib/gate-eval.sh
. "$HERE/../lib/gate-eval.sh"

AT=""
DOW=""
WINDOWS_OPT=""
PEAK_DOWS_OPT=""
POLICY="hold"
REASON=""
MAX_WAIT=21600
TIME_SCALE=1
DRY=0
PRINT_STATUS=0
LOG="${CG_LOG:-${DSH_HOME:-$HOME/.dsh}/cost-gate/logs/gate.log}"
QUIET=0
ROLE_OPT=""; LEVEL_OPT=""; PROVIDER_OPT=""; MODEL_OPT=""; SESSION_OPT=""; CREATED_BY_OPT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --at)           AT="$2"; shift 2 ;;
    --dow)          DOW="$2"; shift 2 ;;
    --windows)      WINDOWS_OPT="$2"; shift 2 ;;
    --peak-dows)    PEAK_DOWS_OPT="$2"; shift 2 ;;
    --policy)       POLICY="$2"; shift 2 ;;
    --reason)       REASON="$2"; shift 2 ;;
    --max-wait)     MAX_WAIT="$2"; shift 2 ;;
    --time-scale)   TIME_SCALE="$2"; shift 2 ;;
    --log)          LOG="$2"; shift 2 ;;
    --role)         ROLE_OPT="$2"; shift 2 ;;
    --level)        LEVEL_OPT="$2"; shift 2 ;;
    --provider)     PROVIDER_OPT="$2"; shift 2 ;;
    --model)        MODEL_OPT="$2"; shift 2 ;;
    --session)      SESSION_OPT="$2"; shift 2 ;;
    --created-by)   CREATED_BY_OPT="$2"; shift 2 ;;
    --dry-run)      DRY=1; shift ;;
    --print-status) PRINT_STATUS=1; shift ;;
    --quiet)        QUIET=1; shift ;;
    -h|--help)      sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "cost_gate: unknown arg $1" >&2; exit 2 ;;
  esac
done

[ "$TIME_SCALE" -ge 1 ] 2>/dev/null || TIME_SCALE=1
if [ -n "$DOW" ]; then
  case "$DOW" in *[!0-9]*) echo "cost_gate: bad --dow: $DOW" >&2; exit 2 ;; esac
  [ "$DOW" -le 6 ] || { echo "cost_gate: --dow out of range: $DOW" >&2; exit 2; }
else
  DOW="$(cg_beijing_dow)"
fi

say() {  # 写 stdout（会被宿主带进 settle 通知）
  [ "$QUIET" -eq 1 ] || printf '%s\n' "$*"
}
log() {  # 写日志文件；失败不致命
  [ -n "$LOG" ] || return 0
  mkdir -p "$(dirname "$LOG")" 2>/dev/null || return 0
  printf '%s %s\n' "$(cg_beijing_stamp)" "$*" >>"$LOG" 2>/dev/null || true
}
json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr '\n\r\t' '   '
}

t="$(cg_minutes_of_day ${AT:+"$AT"} )" || exit 2
dow_name="$(cg_dow_name "$DOW")"
hm_now="$(cg_fmt_hm "$t")"
now_label="${dow_name} ${hm_now}"
# weekend = **日历意义上的**周末（周六/周日）
case "$DOW" in 0|6) weekend=1 ;; *) weekend=0 ;; esac

# ── 统一评测：身份/模型/时间矩阵 ─────────────────────────────────────────────
cg_run_gate_eval "$t" "$DOW"
show_windows="${WINDOWS_OPT:-$CG_PEAK_WINDOWS_DEFAULT}"
show_dows="${PEAK_DOWS_OPT:-$CG_PEAK_DOWS_DEFAULT}"
id_label="${CG_ROLE}/${CG_LEVEL}${CG_SCHEDULE:+ · schedule=$CG_SCHEDULE}"
gated="${CG_GATED:-true}"
price="${CG_PRICE:-cheap}"

# 只有「日历周末 且 当前策略确实把周末当低价」时才强调周末全天低价
if [ "$weekend" -eq 1 ] && ! cg_dow_is_peak "$DOW" "$show_dows"; then wknd_cheap=1; else wknd_cheap=0; fi

if [ "$PRINT_STATUS" -eq 1 ]; then
  if [ "$price" = "hard" ]; then hard_price="hard"; else hard_price="cheap"; fi
  if [ "$price" != "cheap" ]; then
    np_s="现在"
  else
    np_s="${CG_NEXT_GATE_LABEL:-${CG_NEXT_GATE:-}}"
  fi
  if [ "$price" = "hard" ]; then
    nh_s="现在"
  else
    nh_s="${CG_NEXT_HARD_LABEL:-${CG_NEXT_HARD:-}}"
  fi
  if [ "$gated" = "true" ]; then
    would="${CG_WAIT_SECONDS:-0}"
  else
    would=0
  fi
  printf '{"beijing_now":"%s","dow":%s,"dow_name":"%s","weekend":%s,"price":"%s","hard_price":"%s","next_cheap":"%s","next_peak":"%s","next_hard":"%s","would_wait_seconds":%s,"windows":"%s","peak_dows":"%s","tz_mode":"%s","date":"%s","gated":%s,"role":"%s","level":"%s","schedule":"%s","reason":"%s","identity":"%s","next_cheap_label":"%s","next_hard_label":"%s","announced":%s,"plugin_holiday":%s}\n' \
    "$hm_now" "$DOW" "$(json_escape "$dow_name")" "$([ "$weekend" -eq 1 ] && echo true || echo false)" \
    "$(json_escape "$price")" "$hard_price" "$(json_escape "${CG_NEXT_CHEAP:-}")" "$(json_escape "$np_s")" "$(json_escape "$nh_s")" \
    "$would" "$(json_escape "$show_windows")" "$(json_escape "$show_dows")" "$(cg_tz_mode)" "$(cg_beijing_ymd)" \
    "$([ "$gated" = "true" ] && echo true || echo false)" "$(json_escape "${CG_ROLE:-unknown}")" "$(json_escape "${CG_LEVEL:-unknown}")" \
    "$(json_escape "${CG_SCHEDULE:-}")" "$(json_escape "${CG_REASON:-}")" "$(json_escape "${CG_IDENTITY:-${DSH_AGENT_IDENTITY:-Unknown}}")" \
    "$(json_escape "${CG_NEXT_CHEAP_LABEL:-}")" "$(json_escape "${CG_NEXT_HARD_LABEL:-}")" \
    "$([ "${CG_ANNOUNCED:-0}" = "1" ] && echo true || echo false)" "$([ "${CG_PLUGIN_HOLIDAY:-0}" = "1" ] && echo true || echo false)"
  exit 0
fi

# ── 不过闸（豁免 / flat / local / unknown）：立即放行，不睡/不 hold ───────────
if [ "$gated" != "true" ]; then
  if [ "$POLICY" = "hold-always" ]; then
    say "[cost-gate] ${now_label} 北京 · 不过闸（${id_label}）：${CG_REASON} · hold-always → 静默退出，不汇报${REASON:+（$REASON）}"
    log "RELEASE-SILENT $now_label bypass hold-always role=${CG_ROLE} level=${CG_LEVEL} ${REASON:+reason=$REASON}"
    exit 3
  fi
  say "[cost-gate] RELEASED ${now_label} 北京 · 不过闸（${id_label}）：${CG_REASON} · 立即放行（不睡/不 hold）${REASON:+（$REASON）}"
  log "RELEASE $now_label bypass role=${CG_ROLE} level=${CG_LEVEL} ${REASON:+reason=$REASON}"
  exit 0
fi

# ── 过闸 + 低价区 ────────────────────────────────────────────────────────────
if [ "$price" = "cheap" ]; then
  why="梁文谷时间(低价)"
  [ "$wknd_cheap" -eq 1 ] && why="梁文谷时间(周末全天低价)"
  [ "${CG_ANNOUNCED:-0}" = "1" ] && why="梁文谷时间(官方公告低价窗口)"
  [ "${CG_PLUGIN_HOLIDAY:-0}" = "1" ] && why="梁文谷时间(dsh-cost-meter 节假日)"
  if [ "$POLICY" = "hold-always" ]; then
    say "[cost-gate] ${now_label} 北京 · ${why} · hold-always → 静默退出，不汇报${REASON:+（$REASON）}"
    log "RELEASE-SILENT $now_label cheap hold-always ${REASON:+reason=$REASON}"
    exit 3
  fi
  say "[cost-gate] RELEASED ${now_label} 北京 · ${why} · 过闸（${id_label}）→ 立即放行，可以唤醒付费模型${REASON:+（$REASON）}"
  log "RELEASE $now_label cheap ${REASON:+reason=$REASON}"
  exit 0
fi

# ── 过闸 + 软窗/硬窗 ─────────────────────────────────────────────────────────
wait_s="${CG_WAIT_SECONDS:-0}"
[ "$wait_s" -ge 1 ] 2>/dev/null || wait_s=1
if [ "$TIME_SCALE" -gt 1 ]; then wait_s=$(( (wait_s + TIME_SCALE - 1) / TIME_SCALE )); fi
[ "$wait_s" -ge 1 ] || wait_s=1
target_s="${CG_NEXT_CHEAP_LABEL:-${CG_NEXT_CHEAP:-}}"
[ -n "$target_s" ] || target_s="下一个低价边界"
price_cn="梁文峰时间(高价)"
[ "$price" = "soft" ] && price_cn="派工闸门预警(软窗)"

if [ "$DRY" -eq 1 ]; then
  say "[cost-gate] ${now_label} 北京 · ${price_cn} · 本应挂起 ${wait_s}s 至 ${target_s} 再放行（${id_label}）${REASON:+（$REASON）}"
  exit 0
fi

if [ "$wait_s" -gt "$MAX_WAIT" ]; then
  say "[cost-gate] RELEASED ${now_label} 北京 · 需等 ${wait_s}s 超过 --max-wait ${MAX_WAIT}s → 放行并标记（安全阀）${REASON:+（$REASON）}"
  log "RELEASE-MAXWAIT $now_label wanted=${wait_s}s cap=${MAX_WAIT}s ${REASON:+reason=$REASON}"
  exit 0
fi

say "[cost-gate] HOLD ${now_label} 北京 · ${price_cn} · 过闸（${id_label}）· 挂起 ${wait_s}s，等 ${target_s} 的梁文谷时间再唤醒主模型${REASON:+（$REASON）}"
if [ "${DSH_AGENT_LONG_TURN:-}" = "resident" ]; then
  say "[cost-gate] 本会话是主代理长轮次（turn-resident）：等待期间 0 模型请求；不要结束长轮次、不要调用 turn_resident_finish。"
  say "[cost-gate] ══════════════════════ 现在就这么做 ══════════════════════"
  say "[cost-gate] ✅ 本闸门作为后台 job 运行时：宿主会 park 本长轮次，本进程退出（放行）后会在同一个长轮次内唤醒你。"
  say "[cost-gate]    · 停止工具调用并简短说明等待即可；不要轮询 / 不要 wait / 不要 sleep / 不要反复看时间"
  say "[cost-gate]    · 若你在前台执行了本命令：调用 turn_resident_wait({timeoutMs: $(( wait_s * 1000 )), reason:\"cost-gate wait until ${target_s}\"}) 或直接停止响应让 cost-gate hold park 本长轮次"
  say "[cost-gate]    · 到 ${target_s} 低价后：醒来先核对产物/日志/闸门，再在同一个长轮次继续"
  say "[cost-gate] ═══════════════════════════════════════════════════════"
else
  say "[cost-gate] 等待期间不产生任何 API 调用：主模型已结束回合，只有本进程退出才会唤醒它。"
  say "[cost-gate] ══════════════════════ 现在就这么做 ══════════════════════"
  say "[cost-gate] ⛔ 立刻结束本回合：不要再调用任何工具。"
  say "[cost-gate]    · 不要 job_output / 不要 wait / 不要 sleep / 不要再看时间"
  say "[cost-gate]    · 若你正阻塞等待本任务而它返回了 [status: running]：同样立刻结束回合，不要再次 job_output"
  say "[cost-gate]    · 只写一句话说明「已派工，等待唤醒」即可"
  say "[cost-gate]    ✅ 本任务完成时，宿主会唤醒你（唤醒只发生一次，不消耗你的唤醒预算之外的调用）"
  say "[cost-gate] ═══════════════════════════════════════════════════════"
fi
log "HOLD $now_label for=${wait_s}s until=${target_s} role=${CG_ROLE} level=${CG_LEVEL} ${REASON:+reason=$REASON}"

# 分片睡；每片后重判（连星期一起算，跨午夜/跨周末才不会算错）。
# --at 注入时「现在」冻结，不做中途重判。
left="$wait_s"
while [ "$left" -gt 0 ]; do
  chunk=$(( left > 300 ? 300 : left ))
  sleep "$chunk"
  left=$(( left - chunk ))
  if [ -z "$AT" ] && ! cg_in_peak "$(cg_minutes_of_day)" "$CG_PEAK_WINDOWS_DEFAULT" "$(cg_beijing_dow)" "$CG_PEAK_DOWS_DEFAULT"; then break; fi
done

hm_out="$(cg_beijing_hm)"
dow_out="$(cg_dow_name "$(cg_beijing_dow)")"
say "[cost-gate] RELEASED ${dow_out} ${hm_out} 北京 · 梁文谷时间(低价) · 可以唤醒付费模型${REASON:+（$REASON）}"
say "[cost-gate] 醒来后请先执行：bash \$DSH_HOME/cost-gate/bin/cost_gate_status.sh take"
log "RELEASE ${dow_out} ${hm_out} cheap after-wait ${REASON:+reason=$REASON}"
exit 0
