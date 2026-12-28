#!/bin/sh
# codex_ref_check.sh — npm-global 内 codex-acp 等本地 agent 包引用核查（只读）。
#
# 依据 npm-claim investigate.md ② 清单脚本化。原则：
#   * 全部只读：不删包、不改 agent_setting、不停进程；sqlite 一律 -readonly，
#     先 .tables / PRAGMA 查 schema 再组装查询，列名以生产为准、不预设。
#   * env 值不回传：env/json/token/secret/key 类列永不 SELECT 其值；
#     配置 grep 只报文件+行号+命中模式，不打印整行（同行可能含凭据）；
#     进程只报 pid/etime/路径归类，不打印完整 cmdline。
#   * 脚本不下删除结论：末尾输出逐包三证判定模板，人工核对后填写。
#     三证 = ①agent_setting enabled 关/无行 ②配置无 npm-global 指向
#            ③近 7 天 session=0。任一证显示在用 ⇒ 该包不删。
#     codex / deepseek / command-code 逐包判，不可一刀切
#     （删 npm-global 副本 != 停用 codex-remote driver，仓内 pin 仍登记）。
#
# 路径可用环境变量覆盖（默认按 investigate 副本证据，生产先 ls 复核）：
#   NPM_GLOBAL   默认 ~/.codeg/npm-global
#   AGENTS_DIR   默认 ~/.local/share/bridge/agents
#   CODEG_DB     默认 ~/.local/share/codeg/codeg.db
#   CODEG_HOME   默认 ~/.codeg
#   CODEG_CONFIG 默认 ~/.config/codeg
#   PACKAGES     默认 "codex-acp deepseek command-code"（逐包核查对象）
# 退出码：恒 0（核查工具，缺工具/缺路径记 UNKNOWN 不算失败）；用法错误 2。
set -u

NPM_GLOBAL="${NPM_GLOBAL:-$HOME/.codeg/npm-global}"
AGENTS_DIR="${AGENTS_DIR:-$HOME/.local/share/bridge/agents}"
CODEG_DB="${CODEG_DB:-$HOME/.local/share/codeg/codeg.db}"
CODEG_HOME="${CODEG_HOME:-$HOME/.codeg}"
CODEG_CONFIG="${CODEG_CONFIG:-$HOME/.config/codeg}"
PACKAGES="${PACKAGES:-codex-acp deepseek command-code}"

section() { echo; echo "== $1"; }
unknown() { echo "UNKNOWN: $1"; }

echo "codex_ref_check (read-only) $(date -Is 2>/dev/null || date)"
echo "npm_global=$NPM_GLOBAL agents_dir=$AGENTS_DIR codeg_db=$CODEG_DB"

# ---------------------------------------------------------------- 0. 体积与包清单
section "0. 基线体积与包清单"
du -sh "$NPM_GLOBAL" "$AGENTS_DIR" 2>/dev/null || unknown "du 失败（路径不存在？先 ls 复核）"
ls "$NPM_GLOBAL/lib/node_modules/@agentclientprotocol/" 2>/dev/null \
  || unknown "@agentclientprotocol 目录不存在或为空"
du -sh "$NPM_GLOBAL"/lib/node_modules/@agentclientprotocol/* \
       "$NPM_GLOBAL"/lib/node_modules/* 2>/dev/null | sort -h | tail -20
echo "-- bin 软链指向："
ls -l "$NPM_GLOBAL/bin/" 2>/dev/null || unknown "$NPM_GLOBAL/bin 不存在"
for pkg in $PACKAGES; do
  found=$(find "$NPM_GLOBAL/lib/node_modules" -maxdepth 3 -type d -name "*$pkg*" 2>/dev/null | head -5)
  if [ -n "$found" ]; then
    echo "package[$pkg]: PRESENT"
    echo "$found" | while IFS= read -r d; do du -sh "$d" 2>/dev/null; done
  else
    echo "package[$pkg]: ABSENT in npm-global（无此副本，该包 npm-global 侧无可删）"
  fi
done

# ---------------------------------------------------------------- sqlite 辅助
have_sqlite=0
SQLITE_BIN="sqlite3"
command -v "$SQLITE_BIN" >/dev/null 2>&1 && have_sqlite=1
db_ok=0
if [ "$have_sqlite" -eq 1 ] && [ -f "$CODEG_DB" ]; then db_ok=1; fi

sql_ro() { sqlite3 -readonly "$CODEG_DB" "$1" 2>/dev/null; }  # sole sqlite invocation, always -readonly
# 表的列名（每行一个）；表名先经 .tables 白名单校验后才可传入
table_columns() { sql_ro "PRAGMA table_info($1);" | cut -d'|' -f2; }

# ---------------------------------------------------------------- 1. agent_setting
section "1. codeg agent_setting（先 schema 后查询）"
if [ "$db_ok" -ne 1 ]; then
  unknown "sqlite 工具缺失或 DB 不存在（have_sqlite=$have_sqlite db=$CODEG_DB）；三证①无法判定"
else
  tables=$(sql_ro ".tables")
  echo "tables: $tables"
  case " $tables " in
    *" agent_setting "*)
      echo "-- PRAGMA table_info(agent_setting):"
      sql_ro "PRAGMA table_info(agent_setting);"
      cols=$(table_columns agent_setting)
      # 只 SELECT 白名单安全列；env/json/token/secret/key 类列永不取値，
      # 命令类列只报是否指向 npm-global 的布尔，不回传原文。
      select_list=""
      for c in $cols; do
        lc=$(echo "$c" | tr 'A-Z' 'a-z')
        case "$lc" in
          *env*|*json*|*token*|*secret*|*key*|*password*|*credential*)
            echo "column[$c]: SKIPPED (env/credential class, value never read)" ;;
          *command*|*cmd*|*path*|*executable*|*bin*)
            select_list="${select_list:+$select_list, }(CASE WHEN \"$c\" LIKE '%npm-global%' THEN 1 ELSE 0 END) AS ${c}_points_to_npm_global" ;;
          *id*|*enabled*|*name*|*registry*|*agent*)
            select_list="${select_list:+$select_list, }\"$c\"" ;;
          *)
            echo "column[$c]: not selected (not in safe whitelist; judge manually if needed)" ;;
        esac
      done
      if [ -n "$select_list" ]; then
        echo "-- SELECT $select_list FROM agent_setting;"
        sql_ro "SELECT $select_list FROM agent_setting;" \
          || unknown "agent_setting 查询失败，按上面 schema 人工组装"
      else
        unknown "agent_setting 无白名单安全列，按 schema 人工组装查询"
      fi
      echo "判读：registry/agent 含 codex/deepseek/command-code 的行逐行记 enabled"
      echo "      与 *_points_to_npm_global；enabled=1 或指向 npm-global ⇒ 在用不删。"
      echo "      无行 != 停用（默认内置 agent 可能未落行），须结合 2/3/4 项。"
      ;;
    *)
      unknown "无 agent_setting 表（表名以生产为准）；三证①无法判定，人工核对 tables 列表"
      ;;
  esac
fi

# ---------------------------------------------------------------- 2. 配置 grep
section "2. 配置文件 grep（只报文件/行号/模式，不回传整行）"
ls -a "$CODEG_HOME" "$CODEG_CONFIG" "$(dirname "$CODEG_DB")" 2>/dev/null \
  || unknown "codeg 配置目录均不存在（路径与生产不符？）"
hits=$(grep -rn --include='*.json' --include='*.toml' \
         --include='*.yaml' --include='*.yml' \
         -e 'codex-acp' -e 'npm-global' \
         "$CODEG_HOME" "$CODEG_CONFIG" 2>/dev/null \
       | grep -v node_modules \
       | sed -E 's/^([^:]+:[0-9]+):.*(codex-acp|npm-global).*/\1 pattern=\2/' \
       | head -50)
if [ -n "$hits" ]; then
  echo "$hits"
  echo "判读：配置命中且指向 npm-global 对应包 ⇒ 在用（三证②不成立）。"
else
  echo "no config hits for codex-acp/npm-global outside node_modules"
fi

# ---------------------------------------------------------------- 3. 进程
section "3. 进程 cmdline（只报 pid/etime/路径归类）"
proc_found=0
for p in $(pgrep -f 'codex-acp|npm-global' 2>/dev/null); do
  [ "$p" = "$$" ] && continue
  cmd=$(tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null) || continue
  case "$cmd" in *codex_ref_check*) continue ;; esac
  proc_found=1
  etime=$(ps -o etime= -p "$p" 2>/dev/null | tr -d ' ')
  case "$cmd" in
    *"$NPM_GLOBAL"*) where="npm-global（在用且正跑 session，禁动）" ;;
    *"$AGENTS_DIR"*) where="agents 隔离前缀（与 npm-global 副本无关）" ;;
    */work/*)        where="/work 租约副本（与 npm-global 副本无关）" ;;
    *)               where="other/UNKNOWN" ;;
  esac
  echo "pid=$p etime=${etime:-UNKNOWN} location=$where"
done
[ "$proc_found" -eq 0 ] && echo "no codex-acp/npm-global process now（只证明此刻没跑，不证明停用）"

# ---------------------------------------------------------------- 4. 近 7 天 session
section "4. 近 7 天 session 数（表/列以 schema 为准，防假 0）"
if [ "$db_ok" -ne 1 ]; then
  unknown "无 sqlite 工具/DB；三证③无法判定"
else
  cand_tables=""
  for t in $(sql_ro ".tables"); do
    case "$t" in *conversation*|*session*|*chat*|*thread*) cand_tables="$cand_tables $t" ;; esac
  done
  if [ -z "$cand_tables" ]; then
    unknown "未找到 conversation/session 类表；按 .tables 人工定位后组装 count"
  fi
  for t in $cand_tables; do
    echo "-- table $t schema:"
    sql_ro "PRAGMA table_info($t);"
    cols=$(table_columns "$t")
    agent_col=""; time_col=""; n_agent=0; n_time=0
    for c in $cols; do
      lc=$(echo "$c" | tr 'A-Z' 'a-z')
      case "$lc" in *agent*|*registry*) agent_col="$c"; n_agent=$((n_agent+1)) ;; esac
      case "$lc" in *created*|*updated*|*time*|*_at) time_col="$c"; n_time=$((n_time+1)) ;; esac
    done
    if [ "$n_agent" -eq 1 ] && [ "$n_time" -ge 1 ]; then
      echo "-- time column sample ($time_col, LIMIT 3，先验形防假 0):"
      sql_ro "SELECT \"$time_col\" FROM \"$t\" LIMIT 3;"
      sample=$(sql_ro "SELECT \"$time_col\" FROM \"$t\" WHERE \"$time_col\" IS NOT NULL LIMIT 1;")
      case "$sample" in
        ''|*[!0-9]*)
          echo "-- ISO/text time assumed; count last 7d by $agent_col:"
          sql_ro "SELECT \"$agent_col\", count(*) FROM \"$t\" WHERE \"$time_col\" >= datetime('now','-7 days') GROUP BY \"$agent_col\";" \
            || unknown "$t count 查询失败，人工组装" ;;
        *)
          echo "-- numeric epoch assumed (s or ms by magnitude); count last 7d by $agent_col:"
          sql_ro "SELECT \"$agent_col\", count(*) FROM \"$t\" WHERE (CASE WHEN \"$time_col\" > 9999999999 THEN \"$time_col\"/1000 ELSE \"$time_col\" END) >= strftime('%s','now') - 7*86400 GROUP BY \"$agent_col\";" \
            || unknown "$t count 查询失败，人工组装" ;;
      esac
    else
      unknown "$t agent列候选=$n_agent 时间列候选=$n_time，不唯一不自动 count；模板："
      echo "  SELECT <agent列>, count(*) FROM $t WHERE <时间列> >= datetime('now','-7 days') GROUP BY <agent列>;"
      echo "  （先 SELECT <时间列> FROM $t LIMIT 3; 验 epoch/ISO 形再套过滤）"
    fi
  done
  echo "判读：codex 类 agent 近 7 天 count>0 ⇒ 在用不删；=0 且三证①②齐备才可进删除认领。"
fi

# ---------------------------------------------------------------- 5. 文件痕迹
section "5. 文件最近使用痕迹（旁证，atime 受 relatime 钝化）"
for pkg in $PACKAGES; do
  d=$(find "$NPM_GLOBAL/lib/node_modules" -maxdepth 3 -type d -name "*$pkg*" 2>/dev/null | head -1)
  if [ -n "$d" ]; then
    echo "-- $pkg: $d"
    stat "$d" 2>/dev/null | grep -E 'Modify|Access' || true
    recent=$(find "$d" -newermt '-7 days' -print 2>/dev/null | head -5)
    [ -n "$recent" ] && echo "modified<7d (重装/补丁痕迹，不等于被拉起): $recent" \
                     || echo "no files modified in last 7d"
  fi
done
echo "判读：与第 4 项冲突时以 session 计数为准。"

# ---------------------------------------------------------------- 6. claudeLocalBin 前置候选
section "6. claudeLocalBin 前置候选"
ls -l /usr/local/bin/claude-real /opt/bridge/bin/claude-real /opt/bridge/acp-bun 2>&1
echo "判读：前两项任一存在 ⇒ 宿主本地 claude 本就不走 npm-global；"
echo "      /opt/bridge/acp-bun 已存在 ⇒ 提取步已做或另有来源，核版本/sha 后再挂载。"

# ---------------------------------------------------------------- 三证模板
section "逐包三证判定模板（人工核对上面输出后填写，脚本不下删除结论）"
for pkg in $PACKAGES; do
  cat <<EOF
package: $pkg
  证① agent_setting: enabled=UNKNOWN / 无行=UNKNOWN / 指向npm-global=UNKNOWN   (第1节)
  证② 配置指向:       命中=UNKNOWN                                            (第2节)
  证③ 近7天session:   count=UNKNOWN                                           (第4节)
  辅助: 进程在跑=UNKNOWN (第3节)  包体积=UNKNOWN (第0节)
  结论: [ ] 在用不删  [ ] 三证齐备可进删除认领  [ ] UNKNOWN 待补证
  删除闸门: 证①enabled关/无行 + 证②配置无指向 + 证③count=0，逐包成立才删；
            删后冒烟=codeg 新建 pi-remote session + df 实测差值；
            回滚=按 pin 版重装（claude-agent-acp 相关时重跑 codeg-adapter-noresume.sh）。
EOF
done
exit 0
