#!/bin/bash
# ============================================================================
# cost-gate/bin/self_test.sh —— 成本闸门自测（policy.json 单一真源版）
#
# 覆盖：窗口边界（软窗 08:40–09:00 / 13:40–14:00，硬窗 09:00–12:00 / 14:00–18:00）、
#       8 案例矩阵（a/b/d/f/h 不过闸，c/e/g 过闸）、豁免即放行（BYPASS）、
#       周末规则、节假日/公告低价、时区回归、参数健壮性、前门 enter_cheap、gated_run。
#
# 用法：bash self_test.sh [--json]
# ============================================================================
set -uo pipefail
HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
G="$HERE/cost_gate.sh"
EC="$HERE/enter_cheap.sh"
GR="$HERE/gated_run.sh"
ST="$HERE/cost_gate_status.sh"
ORIG_DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
ROOT="$(cd "$HERE/../../.." && pwd)"          # plugin root in the source/package layout
CLI="${AGENT_IDENTITY_CLI:-}"
if [ -z "$CLI" ]; then
  for __c in \
    "$ORIG_DSH_HOME/agent-identity/bin/agent-identity" \
    "$ROOT/bin/agent-identity.mjs" \
    "$ORIG_DSH_HOME/profiles/web/node_modules/dsh-agent-identity/bin/agent-identity.mjs"; do
    if [ -f "$__c" ] || [ -x "$__c" ]; then CLI="$__c"; break; fi
  done
fi
[ -n "$CLI" ] || { echo "self_test: cannot locate agent-identity CLI (set AGENT_IDENTITY_CLI)" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export DSH_HOME="$TMP/dsh-home"
mkdir -p "$DSH_HOME"
export AGENT_IDENTITY_CLI="$CLI"
export CG_LOW_PRICE_DISABLE=1
unset DSH_AGENT_ROLE DSH_AGENT_LEVEL DSH_AGENT_PROVIDER DSH_AGENT_MODEL DSH_SESSION_ID
unset DSH_AGENT_LONG_TURN DSH_AGENT_IDENTITY DSH_AGENT_NAME CG_IDENTITY
unset CG_LOW_PRICE_FILE CG_CM_LEDGER CG_CM_DISABLE

METERED_PROVIDER="opencode-go"
METERED_MODEL="deepseek-v4.1-flash"

JSON=0
for a in "$@"; do [ "$a" = "--json" ] && JSON=1; done

pass=0; fail=0; failed_names=""
ck() {
  if [ "$2" = "$3" ]; then
    pass=$((pass+1)); printf '  ok   %s\n' "$1"
  else
    fail=$((fail+1)); failed_names="$failed_names|$1"
    printf '  FAIL %s\n         期望=[%s]\n         实际=[%s]\n' "$1" "$2" "$3"
  fi
}
fld() { printf '%s' "$1" | grep -o "\"$2\":[^,}]*" | head -1 | cut -d: -f2- | tr -d '"'; }

DOW_WD="${DOW_WD:-3}"
# st <HH:MM> [dow] [role] [level] [provider] [model]
st() {
  local at="$1" dow="${2:-$DOW_WD}" role="${3:-sub}" level="${4:-task}" prov="${5:-$METERED_PROVIDER}" mod="${6:-$METERED_MODEL}"
  "$G" --print-status --at "$at" --dow "$dow" --role "$role" --level "$level" --provider "$prov" --model "$mod"
}
# st_flags <HH:MM> <dow> [extra flags...]
st_flags() {
  local at="$1" dow="$2"; shift 2
  "$G" --print-status --at "$at" --dow "$dow" --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" "$@"
}

echo "════ 0. 静态检查 ════"
for f in "$CLI" "$ROOT/lib/policy.js" "$ROOT/lib/gate.js" "$ROOT/lib/prompt-block.js"; do
  [ -f "$f" ] || continue
  case "$f" in
    *.sh|*/agent-identity) continue ;;   # executable wrapper, syntax checked by bash -n below
  esac
  node --check "$f" >/dev/null 2>&1 && ck "node --check $(basename "$f")" ok ok || ck "node --check $(basename "$f")" ok fail
done
for f in "$G" "$EC" "$GR" "$ST" "$HERE/../lib/window.sh" "$HERE/../lib/gate-eval.sh"; do
  bash -n "$f" >/dev/null 2>&1 && ck "bash -n $(basename "$f")" ok ok || ck "bash -n $(basename "$f")" ok fail
done
if [ -f "$ROOT/../docs/contracts/policy.schema.json" ]; then
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$ROOT/../docs/contracts/policy.schema.json" >/dev/null 2>&1 \
    && ck "policy.schema.json JSON 解析" ok ok || ck "policy.schema.json JSON 解析" ok fail
fi

echo
echo "════ 1. 工作日窗口边界（周三；软窗 08:40–09:00/13:40–14:00，硬窗 09:00–12:00/14:00–18:00）════"
bnd() {
  local t="$1" want_price="$2" want_wait="$3" out
  out="$(st "$t")"
  ck "${t} price" "$want_price" "$(fld "$out" price)"
  ck "${t} would_wait_seconds" "$want_wait" "$(fld "$out" would_wait_seconds)"
}
bnd 07:59 cheap 0
bnd 08:39 cheap 0
bnd 08:40 soft  12000
bnd 08:59 soft  10860
bnd 09:00 hard  10800
bnd 11:59 hard  60
bnd 12:00 cheap 0
bnd 13:39 cheap 0
bnd 13:40 soft  15600
bnd 13:59 soft  14460
bnd 14:00 hard  14400
bnd 17:59 hard  60
bnd 18:00 cheap 0
bnd 00:00 cheap 0
bnd 23:59 cheap 0

echo
echo "════ 2. 跨窗终点（next_cheap）════"
ck "08:40 → 12:00" "12:00" "$(fld "$(st 08:40)" next_cheap)"
ck "08:59 → 12:00" "12:00" "$(fld "$(st 08:59)" next_cheap)"
ck "11:59 → 12:00" "12:00" "$(fld "$(st 11:59)" next_cheap)"
ck "13:40 → 18:00" "18:00" "$(fld "$(st 13:40)" next_cheap)"
ck "17:59 → 18:00" "18:00" "$(fld "$(st 17:59)" next_cheap)"
ck "12:01 no next_cheap" "" "$(fld "$(st 12:01)" next_cheap)"
ck "07:00 no next_cheap" "" "$(fld "$(st 07:00)" next_cheap)"

echo
echo "════ 3. 8 案例矩阵（a/b/d/f/h 不过闸；c/e/g 过闸）════"
mat() { # mat <name> <role> <level> <provider> <model> <expect_gated> <expect_wait_at_10>
  local name="$1" role="$2" level="$3" prov="$4" mod="$5" want="$6" wait="$7" out
  out="$(st 10:00 "$DOW_WD" "$role" "$level" "$prov" "$mod")"
  ck "矩阵 $name ($role/$level $prov/$mod) gated" "$want" "$(fld "$out" gated)"
  ck "矩阵 $name would_wait_seconds" "$wait" "$(fld "$out" would_wait_seconds)"
}
mat a main project flat flat-model false 0
mat b main project "$METERED_PROVIDER" "$METERED_MODEL" false 0
mat c main task "$METERED_PROVIDER" "$METERED_MODEL" true 7200
mat d main task flat flat-model false 0
mat e sub project "$METERED_PROVIDER" "$METERED_MODEL" true 7200
mat f sub project flat flat-model false 0
mat g sub task "$METERED_PROVIDER" "$METERED_MODEL" true 7200
mat h sub task flat flat-model false 0
# local provider never gated
out="$(st 10:00 "$DOW_WD" sub task local-model qwen3.8-flash-next-iq3_s)"
ck "local provider 不过闸" false "$(fld "$out" gated)"
# unknown identity fails open
"$G" --print-status --at 10:00 --dow "$DOW_WD" --role unknown --level unknown --provider "$METERED_PROVIDER" --model "$METERED_MODEL" >"$TMP/unknown.json"
ck "unknown 身份不过闸（fail-open）" false "$(fld "$(cat "$TMP/unknown.json")" gated)"

echo
echo "════ 4. 豁免即放行（enter_cheap BYPASS，不睡/不 hold）════"
out="$("$EC" --at 10:00 --dow "$DOW_WD" --role main --level project --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --probe 2>&1)"; rc=$?
ck "Main/project 高价 probe → exit 0" 0 "$rc"
ck "Main/project probe 输出 STATUS=BYPASS" BYPASS "$(printf '%s' "$out" | grep -o 'STATUS=[A-Z]*' | head -1 | cut -d= -f2)"
out="$("$EC" --at 10:00 --dow "$DOW_WD" --role sub --level task --provider flat --model flat-model --probe 2>&1)"; rc=$?
ck "flat 模型 probe → exit 0" 0 "$rc"
ck "flat 模型 probe 输出 STATUS=BYPASS" BYPASS "$(printf '%s' "$out" | grep -o 'STATUS=[A-Z]*' | head -1 | cut -d= -f2)"
out="$("$G" --at 10:00 --dow "$DOW_WD" --role main --level project --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --dry-run 2>&1)"; rc=$?
ck "cost_gate 不过闸 dry-run → exit 0" 0 "$rc"
ck "cost_gate 不过闸立即放行" yes "$(printf '%s' "$out" | grep -q '立即放行' && echo yes || echo no)"
"$G" --at 10:00 --dow "$DOW_WD" --role main --level project --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --dry-run --policy hold-always >/dev/null 2>&1
ck "cost_gate 不过闸 + hold-always → exit 3（静默）" 3 "$?"
start=$(date +%s)
"$EC" --at 10:00 --dow "$DOW_WD" --role main --level project --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --reason bypass-test --quiet >/dev/null 2>&1
rc=$?; el=$(( $(date +%s) - start ))
ck "enter_cheap 不过闸真跑 exit 0" 0 "$rc"
[ "$el" -le 5 ] && ck "不过闸不睡（实测 ${el}s）" ok ok || ck "不过闸不睡" "<=5" "$el"

echo
echo "════ 5. 过闸会话的等待判定（dry-run / hold-always / 安全阀）════"
judge() {
  local t="$1" want="$2" out
  out="$("$G" --at "$t" --dow "$DOW_WD" --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --dry-run 2>&1)"
  case "$want" in
    release) ck "${t} 完成 → 立即放行" "immediate" "$(printf '%s' "$out" | grep -q '立即放行' && echo immediate || echo hold)" ;;
    hold)    ck "${t} 完成 → 挂起不唤醒" "hold" "$(printf '%s' "$out" | grep -q '本应挂起' && echo hold || echo immediate)" ;;
  esac
}
judge 07:59 release
judge 08:40 hold
judge 11:59 hold
judge 12:01 release
judge 17:59 hold
judge 18:01 release
"$G" --at 02:09 --dow "$DOW_WD" --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --dry-run --policy hold-always >/dev/null 2>&1
ck "低价区 hold-always → exit 3" 3 "$?"
"$G" --at 12:30 --dow "$DOW_WD" --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --dry-run >/dev/null 2>&1
ck "低价区 hold → exit 0" 0 "$?"
"$G" --at 09:00 --dow "$DOW_WD" --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --dry-run --max-wait 60 >/dev/null 2>&1
ck "高价区 --dry-run 不睡 → exit 0" 0 "$?"
out="$("$G" --at 11:30 --dow "$DOW_WD" --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --dry-run 2>&1)"
ck "dry-run 11:30 报 1800s" yes "$(printf '%s' "$out" | grep -q '1800s' && echo yes || echo no)"
out="$("$G" --at 09:00 --dow "$DOW_WD" --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --dry-run 2>&1)"
ck "dry-run 09:00 报 10800s 至 12:00" yes "$(printf '%s' "$out" | grep -q '10800s 至 12:00' && echo yes || echo no)"
start=$(date +%s)
"$G" --at 11:59 --dow "$DOW_WD" --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --time-scale 60 --reason selftest --quiet --log "" >/dev/null 2>&1
rc=$?; el=$(( $(date +%s) - start ))
ck "真睡路径（--time-scale 60）exit 0" 0 "$rc"
[ "$el" -le 10 ] && ck "时间压缩后很快放行（实测 ${el}s）" ok ok || ck "时间压缩后应很快" "<=10" "$el"

echo
echo "════ 6. 周末规则（默认 peakDows=1-5）════"
ck "周六 09:00 cheap" cheap "$(fld "$(st 09:00 6)" price)"
ck "周日 15:00 cheap" cheap "$(fld "$(st 15:00 0)" price)"
ck "周五 09:00 hard" hard "$(fld "$(st 09:00 5)" price)"
ck "周一 08:39 cheap" cheap "$(fld "$(st 08:39 1)" price)"
ck "周一 08:40 soft" soft "$(fld "$(st 08:40 1)" price)"
ck "周六 gated 但仍 cheap → would_wait 0" 0 "$(fld "$(st 09:00 6)" would_wait_seconds)"
ck "--peak-dows 0-6 周六 09:00 → hard" hard "$(fld "$(st_flags 09:00 6 --peak-dows 0-6)" price)"
ck "--peak-dows 0-6 周六 12:30 → cheap" cheap "$(fld "$(st_flags 12:30 6 --peak-dows 0-6)" price)"

echo
echo "════ 7. 公告低价窗口 / cost-meter 节假日（夹具）════"
LP="$TMP/low-price.txt"
printf '2024-01-03 09:00 | 2024-01-03 11:00 | selftest fixture\n' >"$LP"
out="$(CG_LOW_PRICE_DISABLE=0 CG_LOW_PRICE_FILE="$LP" "$G" --print-status --at 10:00 --dow 3 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL")"
ck "公告低价窗口内 → cheap" cheap "$(fld "$out" price)"
ck "公告低价窗口内 announced=true" true "$(fld "$out" announced)"
out="$(CG_LOW_PRICE_DISABLE=0 CG_LOW_PRICE_FILE="$LP" "$G" --print-status --at 11:00 --dow 3 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL")"
ck "公告低价窗口结束（开区间）→ hard" hard "$(fld "$out" price)"
LEDGER="$TMP/ledger.json"
printf '{"config":{"peakHolidays":["2024-01-03"]}}' >"$LEDGER"
out="$(CG_LOW_PRICE_DISABLE=0 CG_LOW_PRICE_FILE=/dev/null CG_CM_LEDGER="$LEDGER" "$G" --print-status --at 10:00 --dow 3 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL")"
ck "cost-meter 节假日 → cheap" cheap "$(fld "$out" price)"
ck "cost-meter 节假日 plugin_holiday=true" true "$(fld "$out" plugin_holiday)"
printf 'not-json' >"$LEDGER"
out="$(CG_LOW_PRICE_DISABLE=0 CG_LOW_PRICE_FILE=/dev/null CG_CM_LEDGER="$LEDGER" "$G" --print-status --at 10:00 --dow 3 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL")"
ck "损坏 ledger → 回落 hard" hard "$(fld "$out" price)"
out="$(CG_LOW_PRICE_DISABLE=0 CG_LOW_PRICE_FILE="$LP" "$EC" --at 10:00 --dow 3 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --probe 2>&1)"; rc=$?
ck "公告低价窗口内 enter_cheap probe → exit 0" 0 "$rc"
ck "公告低价窗口内 enter_cheap STATUS=CHEAP" CHEAP "$(printf '%s' "$out" | grep -o 'STATUS=[A-Z]*' | head -1 | cut -d= -f2)"

echo
echo "════ 8. policy 缺失 / 损坏回退（隔离 DSH_HOME）════"
BADHOME="$TMP/bad-home"
mkdir -p "$BADHOME/agent-identity"
printf '{broken' >"$BADHOME/agent-identity/policy.json"
out="$(DSH_HOME="$BADHOME" AGENT_IDENTITY_CLI="$CLI" CG_LOW_PRICE_DISABLE=1 "$G" --print-status --at 10:00 --dow 3 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL")"
ck "损坏 policy → 默认矩阵仍 gated=true" true "$(fld "$out" gated)"
ck "损坏 policy → 默认窗口 hard" hard "$(fld "$out" price)"

echo
echo "════ 9. 时区 + 星期回归 ════"
ref="$(date -u -d '+8 hours' +%H:%M)"
ck "北京墙钟 == date -u +8h 换算" "$ref" "$(fld "$("$G" --print-status --role sub --level task --provider flat --model x)" beijing_now)"
refdow="$(date -u -d '+8 hours' +%w)"
ck "北京星期 == date -u +8h 的 %w" "$refdow" "$(fld "$("$G" --print-status --role sub --level task --provider flat --model x)" dow)"

echo
echo "════ 10. 参数健壮性 ════"
"$G" --at 25:00 --dry-run >/dev/null 2>&1; ck "非法 HH:MM → exit 2" 2 "$?"
"$G" --bogus >/dev/null 2>&1; ck "未知参数 → exit 2" 2 "$?"
"$G" --at 12:00 --dow 9 --dry-run >/dev/null 2>&1; ck "非法 --dow（9）→ exit 2" 2 "$?"
"$G" --at 12:00 --dow x --dry-run >/dev/null 2>&1; ck "非法 --dow（x）→ exit 2" 2 "$?"
"$EC" --at 9 --probe >/dev/null 2>&1; ck "enter_cheap 非法 --at → exit 2" 2 "$?"
"$EC" --bogus >/dev/null 2>&1; ck "enter_cheap 未知参数 → exit 2" 2 "$?"

echo
echo "════ 11. 前门 enter_cheap.sh ════"
ecpr() { "$EC" --at "$1" --dow "$2" --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --probe >/dev/null 2>&1; echo $?; }
ck "谷段（周六 09:00）probe → exit 0" 0 "$(ecpr 09:00 6)"
ck "硬窗（周一 09:00）probe → exit 3" 3 "$(ecpr 09:00 1)"
ck "软窗（周一 08:45）probe → exit 3" 3 "$(ecpr 08:45 1)"
ck "软窗前（周一 08:39）probe → exit 0" 0 "$(ecpr 08:39 1)"
ck "边界 周一 12:00 整 → exit 0" 0 "$(ecpr 12:00 1)"
ck "边界 周一 13:39 → exit 0" 0 "$(ecpr 13:39 1)"
ck "边界 周一 13:40 整 → exit 3" 3 "$(ecpr 13:40 1)"
ck "边界 周一 14:00 整 → exit 3" 3 "$(ecpr 14:00 1)"
ck "周末不受工作日峰段影响（周日 15:00）" 0 "$(ecpr 15:00 0)"
ck "峰段 probe 输出 STATUS=PEAK" PEAK "$("$EC" --at 09:00 --dow 1 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --probe 2>&1 | grep -o 'STATUS=[A-Z]*' | head -1 | cut -d= -f2)"
ck "谷段 probe 输出 STATUS=CHEAP" CHEAP "$("$EC" --at 09:00 --dow 6 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --probe 2>&1 | grep -o 'STATUS=[A-Z]*' | head -1 | cut -d= -f2)"
ck "dry-run 周一 11:30 报 1800s" yes "$("$EC" --at 11:30 --dow 1 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --dry-run 2>&1 | grep -q '1800s' && echo yes || echo no)"
ck "dry-run 周五 17:30 报 1800s" yes "$("$EC" --at 17:30 --dow 5 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --dry-run 2>&1 | grep -q '1800s' && echo yes || echo no)"
ck "建议 timeout_ms（周一 09:00）" 11400000 "$("$EC" --at 09:00 --dow 1 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --probe 2>&1 | grep -o 'timeout_ms=[0-9]*' | head -1 | cut -d= -f2)"
ck "建议 timeout_ms（周一 08:45 软窗）" 12300000 "$("$EC" --at 08:45 --dow 1 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --probe 2>&1 | grep -o 'timeout_ms=[0-9]*' | head -1 | cut -d= -f2)"
ck "安全阀：--max-wait 60 时不睡" yes "$("$EC" --at 11:30 --dow 1 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --max-wait 60 2>&1 | grep -q '安全阀' && echo yes || echo no)"
ck "enter_cheap 过闸 dry-run 周一 11:30 报 1800s" yes "$("$EC" --at 11:30 --dow 1 --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --dry-run 2>&1 | grep -q '1800s' && echo yes || echo no)"

echo
echo "════ 12. 环境变量注入（DSH_AGENT_*）与 gated_run.sh ════"
out="$(DSH_AGENT_ROLE=sub DSH_AGENT_LEVEL=task DSH_AGENT_PROVIDER="$METERED_PROVIDER" DSH_AGENT_MODEL="$METERED_MODEL" "$EC" --at 10:00 --dow "$DOW_WD" --probe 2>&1)"; rc=$?
ck "env 注入 sub/task/metered → probe exit 3" 3 "$rc"
out="$(DSH_AGENT_ROLE=main DSH_AGENT_LEVEL=project DSH_AGENT_PROVIDER="$METERED_PROVIDER" DSH_AGENT_MODEL="$METERED_MODEL" "$EC" --at 10:00 --dow "$DOW_WD" --probe 2>&1)"; rc=$?
ck "env 注入 main/project → probe exit 0（豁免）" 0 "$rc"
out="$("$GR" --role main --level project --provider "$METERED_PROVIDER" --model "$METERED_MODEL" --at 10:00 --dow "$DOW_WD" --dry-run --log "" --reason selftest -- echo gated-run-ok 2>&1)"; rc=$?
ck "gated_run.sh 不过闸 → exit 0" 0 "$rc"
ck "gated_run.sh 执行了命令" yes "$(printf '%s' "$out" | grep -q 'gated-run-ok' && echo yes || echo no)"
ck "gated_run.sh 结束时不过闸放行" yes "$(printf '%s' "$out" | grep -q '不过闸' && echo yes || echo no)"

echo
echo "════ 13. --print-status JSON 可解析 ════"
"$G" --print-status --at 10:00 --dow "$DOW_WD" --role sub --level task --provider "$METERED_PROVIDER" --model "$METERED_MODEL" >"$TMP/status.json"
node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!("gated" in d)||!("price" in d)||!("schedule" in d)) process.exit(1)' "$TMP/status.json" 2>/dev/null \
  && ck "print-status 是合法 JSON 且含 gated/price/schedule" ok ok || ck "print-status 是合法 JSON 且含 gated/price/schedule" ok fail
ck "print-status identity 显式 --role sub/--level task = Member" Member "$(fld "$(st 10:00)" identity)"
ck "print-status identity 显式 --role main/--level task = Lead" Lead "$(fld "$(st 10:00 3 main task)" identity)"

echo
echo "════ 14. cost_gate_status.sh（now / outbox list/count/take）════"
out="$("$ST" now --at 10:00 --dow "$DOW_WD" 2>&1)"; rc=$?
ck "status now 硬窗 exit 0 且报梁文峰时间" yes "$([ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q '梁文峰时间' && echo yes || echo no)"
ck "status now 硬窗给出下次低价" yes "$(printf '%s' "$out" | grep -q '下次低价: 12:00' && echo yes || echo no)"
out="$("$ST" now --at 08:50 --dow "$DOW_WD" 2>&1)"; rc=$?
ck "status now 软窗报派工闸门预警" yes "$([ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q '派工闸门预警' && echo yes || echo no)"
out="$("$ST" now --at 02:00 --dow "$DOW_WD" 2>&1)"; rc=$?
ck "status now 低价报梁文谷时间" yes "$([ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q '梁文谷时间' && echo yes || echo no)"
OB="$TMP/outbox-fixture"; mkdir -p "$OB"
printf '{"result":"alpha"}\n' > "$OB/a.json"
printf 'key\tval\n' > "$OB/b.kv"
ck "status count=2" 2 "$("$ST" count --outbox "$OB" | tr -d ' ')"
lout="$("$ST" list --outbox "$OB" 2>&1)"
ck "status list 含 a.json 与 b.kv" yes "$(case "$lout" in *a.json*) case "$lout" in *b.kv*) echo yes ;; *) echo no ;; esac ;; *) echo no ;; esac)"
out="$("$ST" take --peek --outbox "$OB" 2>&1)"
ck "status take --peek 打印且不归档" yes "$(printf '%s' "$out" | grep -q 'alpha' && [ -f "$OB/a.json" ] && [ ! -d "$OB/read" ] && echo yes || echo no)"
out="$("$ST" take --outbox "$OB" 2>&1)"
ck "status take 打印内容" yes "$(printf '%s' "$out" | grep -q 'alpha' && printf '%s' "$out" | grep -q 'key' && echo yes || echo no)"
ck "status take 归档到 read/" yes "$([ -f "$OB/read/a.json" ] && [ -f "$OB/read/b.kv" ] && echo yes || echo no)"
ck "status take 后 count=0" 0 "$("$ST" count --outbox "$OB" | tr -d ' ')"
ck "status take 空 outbox 提示" yes "$("$ST" take --outbox "$OB" 2>&1 | grep -q 'outbox 空' && echo yes || echo no)"

echo
echo "──────────────────────────────────────────"
tot=$((pass+fail))
echo "$pass/$tot 项通过"
if [ "$JSON" -eq 1 ]; then
  printf '{"total":%s,"pass":%s,"fail":%s,"failed":"%s"}\n' "$tot" "$pass" "$fail" "${failed_names#|}"
fi
[ "$fail" -eq 0 ] || { echo "FAILED:${failed_names}"; echo "COST GATE TESTS FAILED"; exit 1; }
echo "COST GATE TESTS PASSED"
