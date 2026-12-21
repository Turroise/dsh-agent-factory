#!/bin/bash
# ============================================================================
# cost-gate/lib/window.sh —— 「梁文峰时间 / 梁文谷时间」公共时间窗逻辑
#
# 只做一件事：把「现在（北京时间）是不是高价区」「下一个低价/高价边界在哪」
# 「放行要睡多少秒」算清楚。不做 IO、不睡眠、不假设调用方上下文。
# 被 bin/ 下的脚本 source。
#
# ── 窗口定义（policy.json 单一真源；默认 schedule）──────────────────────────
#   软窗（时间水位预警）= **周一–周五** 且 (08:40<=t<09:00 或 13:40<=t<14:00)
#   硬窗（真实高价）    = **周一–周五** 且 (09:00<=t<12:00 或 14:00<=t<18:00)
#   派工闸门 = 软窗 ∪ 硬窗 = 08:40–12:00 / 13:40–18:00
#   低价 = 梁文谷时间：其余全部 —— 含**周末全天**
#
#   08:40–09:00 与 13:40–14:00 是**冗余预警**：只停止派新任务，在跑任务可以继续
#   到 09:00 / 14:00；v0.0.1 默认停用 gate-clock 自动暂停（等会话级隔离）。
#   等价说法：从每周五 18:00 到下周一 08:40 连续都是梁文谷时间。
#
# 为什么 08:40-09:00 也算闸门：真正的贵区约 09:00-12:00，但调度与 API 调用有
# 时延，若 08:5x 派工、09:0x 才真正开始跑，按 09:00 判会误判成低价直接放行。
# 下午同理：13:40 起停新派工，留 20 分钟给在跑任务收尾。
# 多护一段时间的成本远低于一次高价唤醒，所以整段一起护。
#
# 星期用 `date +%w` 的编号：0=周日 1=周一 … 6=周六；高价日 = 1..5。
#
# ── 为什么不直接写 TZ=Asia/Shanghai ─────────────────────────────────────
# 本容器**没有 tzdata**（/usr/share/zoneinfo/Asia/Shanghai 不存在），
# 于是 `TZ=Asia/Shanghai date` 静默按 UTC 返回，比北京时间早 8 小时：
#     date -u                     -> 04:02
#     TZ=Asia/Shanghai date       -> 04:02   <-- 错的
#     TZ=Asia/Shanghai date +%z   -> +0000 Asia
#     date -u -d '+8 hours'       -> 12:02   <-- 对的
# 静默退化成 UTC 的后果不是报错而是**反向放行**：北京 09:00（高价）时
# 脚本以为现在是 01:00（低价）→ 立即唤醒 → 正好花在最贵的时段。
# 而且星期也会错一天：UTC 的周日 20:00 其实是北京周一 04:00。
# 所以时区源必须探测，不能假设；探测结果在本进程内缓存（每次取时间都探
# 一次要多一个 fork，没必要）。
# 可用 CG_TZ_MODE=tz|offset 强制（自测用）。
# ============================================================================

# ── 策略快照（单一真源：$DSH_HOME/agent-identity/policy.json）────────────────
# 通过 agent-identity CLI 读取 schedule 默认窗口/高价日/数据路径（不复制规则）。
# 传入环境变量优先；CLI 或 node 不可用时回落到上面的默认常量（与 policy 默认
# 一致），保持 fail-safe（宁可多等，不误放行高价）。
_cg_load_policy_snapshot() {
  [ "${CG_POLICY_SNAPSHOT:-0}" = "1" ] && return 0
  local cli="${AGENT_IDENTITY_CLI:-}" nbin="${DSH_NODE_EXECUTABLE:-node}" dir c snap
  dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [ -z "$cli" ]; then
    for c in \
      "${DSH_HOME:-$HOME/.dsh}/agent-identity/bin/agent-identity" \
      "${DSH_HOME:-$HOME/.dsh}/profiles/web/node_modules/dsh-agent-identity/bin/agent-identity.mjs" \
      "$dir/../../../bin/agent-identity.mjs"; do
      if [ -f "$c" ] || [ -x "$c" ]; then cli="$c"; break; fi
    done
  fi
  [ -n "$cli" ] || return 0
  if [[ "$cli" == *.mjs || "$cli" == *.js ]]; then
    command -v "$nbin" >/dev/null 2>&1 || return 0
    snap="$("$nbin" "$cli" windows --shell 2>/dev/null)" || return 0
  else
    snap="$("$cli" windows --shell 2>/dev/null)" || return 0
  fi
  [ -n "$snap" ] || return 0
  local had_peak had_hard had_dows had_lp had_cm had_tz
  local old_peak old_hard old_dows old_lp old_cm old_tz
  [ -n "${CG_PEAK_WINDOWS_DEFAULT+x}" ] && { had_peak=1; old_peak="$CG_PEAK_WINDOWS_DEFAULT"; }
  [ -n "${CG_HARD_WINDOWS_DEFAULT+x}" ] && { had_hard=1; old_hard="$CG_HARD_WINDOWS_DEFAULT"; }
  [ -n "${CG_PEAK_DOWS_DEFAULT+x}" ] && { had_dows=1; old_dows="$CG_PEAK_DOWS_DEFAULT"; }
  [ -n "${CG_LOW_PRICE_FILE+x}" ] && { had_lp=1; old_lp="$CG_LOW_PRICE_FILE"; }
  [ -n "${CG_CM_LEDGER+x}" ] && { had_cm=1; old_cm="$CG_CM_LEDGER"; }
  [ -n "${CG_TZ_NAME+x}" ] && { had_tz=1; old_tz="$CG_TZ_NAME"; }
  eval "$snap" || return 0
  [ "${had_peak:-}" = "1" ] && CG_PEAK_WINDOWS_DEFAULT="$old_peak"
  [ "${had_hard:-}" = "1" ] && CG_HARD_WINDOWS_DEFAULT="$old_hard"
  [ "${had_dows:-}" = "1" ] && CG_PEAK_DOWS_DEFAULT="$old_dows"
  [ "${had_lp:-}" = "1" ] && CG_LOW_PRICE_FILE="$old_lp"
  [ "${had_cm:-}" = "1" ] && CG_CM_LEDGER="$old_cm"
  [ "${had_tz:-}" = "1" ] && CG_TZ_NAME="$old_tz"
  return 0
}
_cg_load_policy_snapshot

# 派工闸门窗口（软窗 ∪ 硬窗）；单位是「北京墙钟分钟数」。
# 520=08:40, 720=12:00, 820=13:40（下午冗余）, 1080=18:00
: "${CG_PEAK_WINDOWS_DEFAULT:=520-720 820-1080}"
# 真实高价窗口（硬闸门）：09:00-12:00 / 14:00-18:00。
# cost_gate_status / gate-clock 用它显示真实价格。
: "${CG_HARD_WINDOWS_DEFAULT:=540-720 840-1080}"
# 高价星期；`date +%w` 编号，1=周一 … 5=周五（0=周日、6=周六 = 周末，全天低价）
: "${CG_PEAK_DOWS_DEFAULT:=1-5}"

# ── 官方公告的「低价窗口」（假期 / 临时调价）───────────────────────────────
# 数据文件（真源）：<cost-gate>/low-price-windows.txt
#   行格式：`<开始 YYYY-MM-DD HH:MM> | <结束 YYYY-MM-DD HH:MM> | <说明(来源+记录时间)>`
#   北京时间；开始闭、结束开；定宽字符串比较即等于时间比较。
# 为什么单独立文件：假期是**数据**（官方每次公告才变），不是提示词。写进
# AGENTS.md 的日期会过期、也压不过每轮注入的机器判定行；放进这里，闸门/
# 前门/注入行读同一份，机器与人看到的永远是同一个答案。
# 官方调价时的更新动作：向该文件**追加一行**即可（bash 侧即时生效）。
CG_LOW_PRICE_FILE="${CG_LOW_PRICE_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/low-price-windows.txt}"

# cg_in_low_price_window -> 0 = 现在（北京时间）落在公告低价窗口内
cg_in_low_price_window() {
  [ -r "$CG_LOW_PRICE_FILE" ] || return 1
  local now line s e _rest
  now="$(cg_beijing_ymd) $(cg_beijing_hm)"
  while IFS= read -r line; do
    case "$line" in ''|'#'*) continue ;; esac
    IFS='|' read -r s e _rest <<<"$line"
    s="${s#"${s%%[![:space:]]*}"}"; s="${s%"${s##*[![:space:]]}"}"
    e="${e#"${e%%[![:space:]]*}"}"; e="${e%"${e##*[![:space:]]}"}"
    [ -n "$s" ] && [ -n "$e" ] || continue
    if [[ "$now" > "$s" || "$now" == "$s" ]] && [[ "$now" < "$e" ]]; then return 0; fi
  done <"$CG_LOW_PRICE_FILE"
  return 1
}

# ── dsh-cost-meter 节假日（只读 · 只增不减 · 失败回落）───────────────────────
# 数据源：插件私有账本 <DSH_HOME>/storages/cost-meter/ledger.json 的
#   .config.peakHolidays —— 北京时间日期 "YYYY-MM-DD" 数组，GUI 设置页可编辑
#   （dsh-cost-meter lib/client.js 的 peakHolidaysLabel 输入框，逗号/空格分隔）。
#
# 语义：**并集，只增不减**。插件说今天是节假日 ⇒ 全天低价；
#   没列 / 读不到 / 格式不对 / node 不可用 ⇒ 退回原规则（公告窗口 + 星期 + 时段），
#   绝不因数据源故障把「高价」判成「低价」（假低谷 = 花钱；假高峰只 = 费时间）。
#
# 为什么不采纳插件的其他字段：
#   * peakEnabled 是「是否做峰谷计价展示」的开关，不是「官方是否收峰价」；
#   * peakWindows 是**官方原值**（UTC 1-4 / 6-10 = 北京 09:00-12:00 / 14:00-18:00），
#     而本闸门窗口 08:00 起步（官方 +1h 护城河，防「08:5x 派工、09:0x 落地」），
#     两者**不相等**；直接采纳会静默丢掉护城河。⇒ 窗口仍以本文件为准，
#     插件窗口只做漂移告警 cg_plugin_window_drift()，不参与判定。
#   * 插件自 2026-08-22 起的周末规则与本文件「高价日 = 1-5」等价，无需另取。
#
# 读取安全性：插件落盘是 tmp + renameSync 原子替换
#   （dsh-cost-meter lib/ledger-persistence.js:152-159），直接读不会读到半写文件；
#   .lock 目录只约束写者，不影响只读。
CG_CM_LEDGER="${CG_CM_LEDGER:-${DSH_HOME:-$HOME/.dsh}/storages/cost-meter/ledger.json}"
CG_CM_DISABLE="${CG_CM_DISABLE:-0}"                 # 1 = 整层关闭（排障/对照）
CG_CM_OFFICIAL_WINDOWS_BJT="${CG_CM_OFFICIAL_WINDOWS_BJT:-540-720 840-1080}"
_cg_cm_state=''    # ''=未判定 | H=今天节假日 | N=非节假日 | E=不可用（回落）
_cg_cm_drift=''    # ''|OK|DRIFT …

# cg_cm_probe -> 每进程只跑一次 node，填 _cg_cm_state / _cg_cm_drift
cg_cm_probe() {
  [ -n "$_cg_cm_state" ] && return 0
  if [ "$CG_CM_DISABLE" = "1" ] || [ ! -r "$CG_CM_LEDGER" ] || ! command -v node >/dev/null 2>&1; then
    _cg_cm_state='E'; return 0
  fi
  local out
  if ! out="$(CG_CM_LEDGER="$CG_CM_LEDGER" CG_CM_OFFICIAL="$CG_CM_OFFICIAL_WINDOWS_BJT" node -e '
const fs=require("fs"), p=process.env.CG_CM_LEDGER, OFF=8*3600000;
const bad=()=>{console.log("E");console.log("");process.exit(0)};
let c=null; try{c=JSON.parse(fs.readFileSync(p,"utf8")).config||null}catch(e){}
if(!c) bad();
const raw=Array.isArray(c.peakHolidays)?c.peakHolidays:[];
if(!raw.every(d=>typeof d==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(d))||raw.length===0||raw.length>400) bad();
const eff=c.peakEffectiveAt?Date.parse(c.peakEffectiveAt):0, now=Date.now();
if(eff&&eff>now) bad();
const today=new Date(now+OFF).toISOString().slice(0,10);
console.log(raw.indexOf(today)>=0?"H":"N");
let drift="OK";
const W=Array.isArray(c.peakWindows)?c.peakWindows:[];
const off=String(process.env.CG_CM_OFFICIAL||"").split(/\s+/).filter(Boolean).map(t=>t.split("-").map(Number)).sort((a,b)=>a[0]-b[0]);
if(W.length){
  const n=W.map(w=>[(Number(w&&w.start)+8)*60,(Number(w&&w.end)+8)*60])
    .filter(x=>isFinite(x[0])&&isFinite(x[1])&&x[0]>=0&&x[1]<=1440&&x[1]>x[0]).sort((a,b)=>a[0]-b[0]);
  const hm=m=>String(Math.floor(m/60)).padStart(2,"0")+":"+String(m%60).padStart(2,"0");
  const f=a=>a.map(x=>hm(x[0])+"-"+hm(x[1])).join(" ")||"空";
  if(n.length!==off.length||n.some((x,i)=>x[0]!==off[i][0]||x[1]!==off[i][1]))
    drift="DRIFT 插件官方窗口="+f(n)+" 本机假定="+f(off);
}
console.log(drift);
' 2>/dev/null)"; then
    _cg_cm_state='E'; return 0
  fi
  _cg_cm_state="$(printf '%s\n' "$out" | sed -n '1p')"
  _cg_cm_drift="$(printf '%s\n' "$out" | sed -n '2p')"
  case "$_cg_cm_state" in H|N|E) ;; *) _cg_cm_state='E' ;; esac
  return 0
}

# cg_in_plugin_holiday -> 0 = 插件（dsh-cost-meter）说今天北京时间是法定节假日
cg_in_plugin_holiday() { cg_cm_probe; [ "$_cg_cm_state" = 'H' ]; }

# cg_plugin_window_drift -> 打印漂移告警（空 = 与官方窗口一致）
cg_plugin_window_drift() {
  cg_cm_probe
  case "$_cg_cm_drift" in ''|OK) return 0 ;; *) printf '%s\n' "$_cg_cm_drift" ;; esac
}

CG_TZ_NAME="${CG_TZ_NAME:-Asia/Shanghai}"
CG_TZ_MODE="${CG_TZ_MODE:-auto}"
_cg_tz_resolved=""

# cg_tz_mode -> tz | offset
cg_tz_mode() {
  if [ -n "$_cg_tz_resolved" ]; then printf '%s' "$_cg_tz_resolved"; return 0; fi
  case "$CG_TZ_MODE" in
    tz)     _cg_tz_resolved="tz" ;;
    offset) _cg_tz_resolved="offset" ;;
    *)
      if [ "$(TZ="$CG_TZ_NAME" date +%z 2>/dev/null || true)" = "+0800" ]; then
        _cg_tz_resolved="tz"
      else
        _cg_tz_resolved="offset"
      fi
      ;;
  esac
  printf '%s' "$_cg_tz_resolved"
}

# cg_beijing_hm -> 北京时间墙钟 HH:MM（永远不返回 UTC）
cg_beijing_hm() {
  if [ "$(cg_tz_mode)" = "tz" ]; then
    TZ="$CG_TZ_NAME" date +%H:%M
  else
    date -u -d '+8 hours' +%H:%M
  fi
}

# cg_beijing_dow -> 北京时间的星期（0=周日 … 6=周六）
cg_beijing_dow() {
  if [ "$(cg_tz_mode)" = "tz" ]; then
    TZ="$CG_TZ_NAME" date +%w
  else
    date -u -d '+8 hours' +%w
  fi
}

# cg_beijing_stamp -> 北京时间 'YYYY-MM-DD HH:MM:SS'
cg_beijing_stamp() {
  if [ "$(cg_tz_mode)" = "tz" ]; then
    TZ="$CG_TZ_NAME" date '+%Y-%m-%d %H:%M:%S'
  else
    date -u -d '+8 hours' '+%Y-%m-%d %H:%M:%S'
  fi
}

# cg_beijing_ymd -> 北京时间 'YYYY-MM-DD'
cg_beijing_ymd() {
  if [ "$(cg_tz_mode)" = "tz" ]; then
    TZ="$CG_TZ_NAME" date '+%Y-%m-%d'
  else
    date -u -d '+8 hours' '+%Y-%m-%d'
  fi
}

# cg_utc_stamp -> UTC ISO8601
cg_utc_stamp() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }

# cg_minutes_of_day [HH:MM] -> 0..1439（缺参时取北京时间现在）
cg_minutes_of_day() {
  local hm="${1:-}" h m
  [ -n "$hm" ] || hm="$(cg_beijing_hm)"
  case "$hm" in
    *:*) h="${hm%%:*}"; m="${hm##*:}" ;;
    *)   echo "cost-gate: bad HH:MM: $hm" >&2; return 2 ;;
  esac
  case "$h$m" in *[!0-9]*) echo "cost-gate: bad HH:MM: $hm" >&2; return 2 ;; esac
  if [ "$(( 10#$h ))" -gt 23 ] || [ "$(( 10#$m ))" -gt 59 ]; then
    echo "cost-gate: HH:MM out of range: $hm" >&2; return 2
  fi
  printf '%s' $(( 10#$h * 60 + 10#$m ))
}

# cg_fmt_hm <minutes> -> HH:MM（>=1440 时前缀「次日」）
cg_fmt_hm() {
  local t="$1" d=""
  if [ "$t" -ge 1440 ]; then d="次日 "; t=$(( t - 1440 )); fi
  printf '%s%02d:%02d' "$d" $(( t / 60 )) $(( t % 60 ))
}

# cg_dow_name <0..6> -> 周日|周一|…|周六
cg_dow_name() {
  case "$1" in
    0) printf '周日' ;; 1) printf '周一' ;; 2) printf '周二' ;; 3) printf '周三' ;;
    4) printf '周四' ;; 5) printf '周五' ;; 6) printf '周六' ;;
    *) printf '周?' ;;
  esac
}

# cg_dow_is_peak <dow> [peak_dows] -> 0=这个星期几属于高价日
cg_dow_is_peak() {
  local d="$1" spec="${2:-$CG_PEAK_DOWS_DEFAULT}" w lo hi
  for w in $spec; do
    lo="${w%%-*}"; hi="${w##*-}"
    if [ "$d" -ge "$lo" ] && [ "$d" -le "$hi" ]; then return 0; fi
  done
  return 1
}

# cg_in_peak <minutes> [windows] [dow] [peak_dows] -> 0=高价区
#   缺 dow 时取北京时间现在；缺 peak_dows 时用默认 1-5（周一到周五）。
#   周末（0/6）用默认规则永远返回 1（全天低价）；传 "0-6" 可关闭周末规则。
cg_in_peak() {
  local t="$1" spec="${2:-$CG_PEAK_WINDOWS_DEFAULT}" d="${3:-}" \
        dspec="${4:-$CG_PEAK_DOWS_DEFAULT}" w lo hi
  # 公告低价窗口（假期/调价）优先级最高，覆盖「星期 + 时段」规则。
  # 自测注入的是**假时刻**，必须用 CG_LOW_PRICE_DISABLE=1 关掉这层覆盖，
  # 否则窗口期内跑自测会集体误判（bin/self_test.sh 顶部已 export 该开关）。
  if [ "${CG_LOW_PRICE_DISABLE:-0}" != "1" ]; then
    cg_in_low_price_window && return 1
  # dsh-cost-meter 节假日：只增不减；读不到即回落，不改变下面的峰谷判定
    cg_in_plugin_holiday && return 1
  fi
  if [ -z "$d" ]; then d="$(cg_beijing_dow)"; fi
  cg_dow_is_peak "$d" "$dspec" || return 1
  for w in $spec; do
    lo="${w%%-*}"; hi="${w##*-}"
    if [ "$t" -ge "$lo" ] && [ "$t" -lt "$hi" ]; then return 0; fi
  done
  return 1
}

# cg_next_cheap <minutes> [windows] -> 下一个低价区起点的分钟数
#   只在「当前处于高价区」时有意义（高价窗口必然在某个工作日结束）。
#   在窗口内 -> 该窗口的 hi；在窗口间隙 -> 下一个 lo；窗口都过了 -> 次日首个 lo + 1440
cg_next_cheap() {
  local t="$1" spec="${2:-$CG_PEAK_WINDOWS_DEFAULT}" w lo hi best=""
  for w in $spec; do
    lo="${w%%-*}"; hi="${w##*-}"
    if [ "$t" -ge "$lo" ] && [ "$t" -lt "$hi" ]; then printf '%s' "$hi"; return 0; fi
  done
  for w in $spec; do
    lo="${w%%-*}"
    if [ "$lo" -gt "$t" ] && { [ -z "$best" ] || [ "$lo" -lt "$best" ]; }; then best="$lo"; fi
  done
  if [ -z "$best" ]; then
    for w in $spec; do
      lo="${w%%-*}"
      if [ -z "$best" ] || [ "$lo" -lt "$best" ]; then best="$lo"; fi
    done
    best=$(( best + 1440 ))
  fi
  printf '%s' "$best"
}

# cg_next_peak <minutes> <dow> [windows] [peak_dows] -> "<周X> HH:MM|现在"
#   下一个高价区起点（含跨周末：周五 18:00 之后会跳到下周一 08:00）。
#   当前就在高价区时返回 "现在"。
cg_next_peak() {
  local t="$1" d="$2" spec="${3:-$CG_PEAK_WINDOWS_DEFAULT}" dspec="${4:-$CG_PEAK_DOWS_DEFAULT}"
  local off cand w lo best_lo best_off="" best
  if cg_in_peak "$t" "$spec" "$d"; then printf '现在'; return 0; fi
  for off in 0 1 2 3 4 5 6 7; do
    cand=$(( (d + off) % 7 ))
    cg_dow_is_peak "$cand" "$dspec" || continue
    best_lo=""
    for w in $spec; do
      lo="${w%%-*}"
      if [ "$off" -gt 0 ] || [ "$lo" -gt "$t" ]; then
        if [ -z "$best_lo" ] || [ "$lo" -lt "$best_lo" ]; then best_lo="$lo"; fi
      fi
    done
    [ -n "$best_lo" ] || continue
    best_off="$off"; best="$best_lo"; break
  done
  [ -n "$best_off" ] || { printf '未知'; return 0; }
  if [ "$best_off" -eq 0 ]; then
    printf '%s %s' "$(cg_dow_name "$d")" "$(cg_fmt_hm "$best")"
  else
    printf '%s %s' "$(cg_dow_name $(( (d + best_off) % 7 )))" "$(cg_fmt_hm "$best")"
  fi
}

# cg_price <minutes> [windows] [dow] [peak_dows] -> peak | cheap
cg_price() {
  if cg_in_peak "$1" "${2:-$CG_PEAK_WINDOWS_DEFAULT}" "${3:-}" "${4:-}"; then
    printf 'peak'
  else
    printf 'cheap'
  fi
}
