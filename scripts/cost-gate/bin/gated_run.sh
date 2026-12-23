#!/bin/bash
# ============================================================================
# cost-gate/bin/gated_run.sh —— 长任务包装器：**先喊停，再干活，最后过闸门**
#
# 身份/模型解析：继承 DSH shellEnv 注入的 DSH_AGENT_ROLE/LEVEL/PROVIDER/MODEL
# （或显式传 --role/--level/--provider/--model/--session），结果与参数原样
# 透传给 cost_gate.sh 的矩阵判定；不过闸的会话收工后立即放行（不睡/不 hold）。
#
# 用法（作为**后台 job** 跑）：
#   bash $DSH_HOME/cost-gate/bin/gated_run.sh --reason "活干完了" -- <命令...>
#
# 退出码：= 闸门的退出码（0 放行 / 3 hold-always 静默）
# ============================================================================
set -uo pipefail
HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
GATE="$HERE/cost_gate.sh"

REASON=""
GATE_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --reason) REASON="$2"; shift 2 ;;
    --) shift; break ;;
    --at|--dow|--windows|--peak-dows|--policy|--max-wait|--time-scale|--log|\
    --role|--level|--provider|--model|--session|--created-by)
       GATE_ARGS+=("$1" "$2"); shift 2 ;;
    --dry-run|--quiet) GATE_ARGS+=("$1"); shift ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || { echo "gated_run: 需要 -- <命令...>" >&2; exit 2; }

echo "══════════════════════════ 长任务已派工 ══════════════════════════"
if [ "${DSH_AGENT_LONG_TURN:-}" = "resident" ]; then
  echo "🧷 长轮次保持（turn-resident）：不要调用 turn_resident_finish、不要结束本长轮次。"
  echo "   · 不要 job_output / 不要 wait / 不要 sleep / 不要反复看时间"
  echo "   · 若你正阻塞等待而它返回了 [status: running]，那是**正常**的：停止工具调用、简短说明等待即可。"
  echo "   · 宿主会 park 本长轮次（cost-gate hold + 本后台 job）；任务完成、闸门放行后进程退出，会在**同一个长轮次**内唤醒你。"
  echo "   · 等待期间零模型请求、零 GPU。任务跑多久都不影响唤醒次数。"
else
  echo "⛔ 主模型请立刻结束本回合：不要再调用任何工具。"
  echo "   · 不要 job_output / 不要 wait / 不要 sleep / 不要反复看时间"
  echo "   · 若你正阻塞等待而它返回了 [status: running]，那是**正常**的："
  echo "     同样立刻结束回合，**不要**再次 job_output —— 那会退化成轮询。"
  echo "   · 本任务完成时闸门会放行，进程退出，宿主会唤醒你一次。"
  echo "   · 等待期间零 token、零 GPU。任务跑多久都不影响唤醒次数。"
fi
echo "开始时间(北京): $(TZ=UTC date -u -d '+8 hours' '+%F %T')"
echo "命令: $*"
echo "═════════════════════════════════════════════════════════════════"

t0=$(date +%s)
"$@"
rc=$?
echo "═════════════════════════════════════════════════════════════════"
echo "任务结束 rc=${rc}，耗时 $(( $(date +%s) - t0 ))s → 交给价格闸门"
[ -n "$REASON" ] || REASON="gated_run 完成 rc=${rc}"
exec bash "$GATE" ${GATE_ARGS[@]+"${GATE_ARGS[@]}"} --reason "$REASON"
