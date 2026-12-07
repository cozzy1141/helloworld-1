#!/usr/bin/env bash
# 会话文件快照：控制面三份「会话真相源」的本地增量备份 + 保留策略。
#
#   ~/.local/share/codeg/codeg.db   codeg 会话元数据（conversation 表；不含正文）
#   ~/.claude/projects              claude_code 正文 transcript（逐条追加）
#   ~/.pi/agent/sessions            pi 会话正文（每会话一个 JSONL）
#
# 实现：rsync --link-dest 硬链接快照（未变化文件不占额外空间；JSONL 追加
# 会让该文件重新落一份），codeg.db 用 Python sqlite3 backup API（WAL 下
# 直接 cp 可能拿到半事务）。只做本机快照；凭证库异地备份见
# vault_backup_cron.sh。
#
# 恢复 codeg.db：先把快照里的 codeg.db.gz gunzip 到临时文件，用 sqlite3 对其
# 执行 PRAGMA integrity_check 确认返回 ok（且行数/抽样数据无误）后再替换目标
# 库；若某份快照因压缩失败回退为明文 codeg.db，则直接对该文件做同样校验。
#
# cron 示例（每 30 分钟，保留 24 份 ≈ 12 小时）：
#   */30 * * * * /home/collin/colab-lab/harness/session_backup_cron.sh \
#     >> "$HOME/.local/state/colab-lab/session-backup.log" 2>&1
#
# 环境变量：
#   COLAB_LAB_SESSION_BACKUP_ROOT   备份根（默认 ~/.local/state/colab-lab/session-backups）
#   COLAB_LAB_SESSION_BACKUP_KEEP   保留份数（默认 24）
#   COLAB_LAB_SESSION_BACKUP_SKIP_DB=1  跳过 codeg.db
set -euo pipefail
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin

ROOT="${COLAB_LAB_SESSION_BACKUP_ROOT:-$HOME/.local/state/colab-lab/session-backups}"
KEEP="${COLAB_LAB_SESSION_BACKUP_KEEP:-24}"
STATE_DIR="${COLAB_LAB_STATE:-$HOME/.local/state/colab-lab}"
mkdir -p "$STATE_DIR" "$ROOT"
chmod 700 "$STATE_DIR" "$ROOT" 2>/dev/null || true

exec flock -n "$STATE_DIR/session-backup.lock" bash -c '
set -euo pipefail
umask 077
root="$1"; keep="$2"; skip_db="${3:-0}"
ts=$(date +%Y%m%d-%H%M%S)
out="$root/$ts"
mkdir -p "$out"; chmod 700 "$out"
prev="$root/latest"

# —— 1) Colab 上的 pi 会话：先拉回本地扁平目录 ——
# 执行端显式 PI_CODING_AGENT_SESSION_DIR 时 pi 写扁平文件，控制面默认没有副本；
# runtime 被回收就彻底丢。lease 不 active 就跳过；合并用 --update（本地更新时
# 不覆盖），拉到的内容随后一并进本轮快照。
bridge_bin="${BRIDGE_BIN:-$HOME/.local/bin/bridge}"
if [ "${COLAB_LAB_SESSION_BACKUP_COLAB:-1}" = "1" ] && [ -x "$bridge_bin" ]; then
  if "$bridge_bin" sched colab 2>/dev/null | grep -q 'status=active'; then
    tmpc=$(mktemp -d)
    mkdir -p "$tmpc/files"
    if timeout 90 "$bridge_bin" exec -backend colab -cwd /work -- \
         tar -C /tmp/.pi/agent/sessions -cf - . > "$tmpc/s.tar" 2>/dev/null \
       && tar -C "$tmpc/files" -xf "$tmpc/s.tar" 2>/dev/null; then
      mkdir -p "$HOME/.pi/agent/sessions"
      rsync -a --update "$tmpc/files/" "$HOME/.pi/agent/sessions/" 2>/dev/null || true
      tar -C "$tmpc/files" -czf "$out/pi-colab-sessions.tar.gz" . 2>/dev/null || true
      echo "colab sessions pulled: $(find "$tmpc/files" -maxdepth 1 -name '*.jsonl' | wc -l) files"
    else
      echo "colab sessions pull skipped (exec failed or lease busy)"
    fi
    rm -rf "$tmpc"
  fi
fi

# —— 2) 硬链接增量快照（Colab 拉回的内容已并入） ——
snap() {  # snap <src> <name>
  local src="$1" name="$2"
  [ -d "$src" ] || return 0
  local link=()
  if [ -d "$prev/$name" ]; then link=(--link-dest="$prev/$name"); fi
  # --delete：快照反映「当前」状态；被删的会话文件在旧快照里仍保留。
  rsync -a --delete --numeric-ids "${link[@]+"${link[@]}"}" "$src/" "$out/$name/"
}
snap "$HOME/.claude/projects" "claude-projects"
snap "$HOME/.pi/agent/sessions" "pi-sessions"

# —— 2) codeg.db：sqlite backup API，保证事务一致；gzip -9 落盘省空间 ——
if [ "$skip_db" != "1" ] && [ -f "$HOME/.local/share/codeg/codeg.db" ]; then
  tmp_db="$out/.codeg.db.tmp"
  python3 - "$HOME/.local/share/codeg/codeg.db" "$tmp_db" <<'PY'
import sqlite3, sys
src, dst = sys.argv[1], sys.argv[2]
c = sqlite3.connect(f"file:{src}?mode=ro", uri=True)
with sqlite3.connect(dst) as d:
    c.backup(d)
PY
  if gzip -9 -c "$tmp_db" > "$out/codeg.db.gz"; then
    rm -f "$tmp_db"
  else
    # 压缩失败不丢备份：删掉半成品 .gz，明文临时文件转正为 codeg.db。
    echo "ERROR: gzip codeg.db failed; keeping plaintext codeg.db in $out" >&2
    rm -f "$out/codeg.db.gz"
    mv "$tmp_db" "$out/codeg.db"
  fi
fi

# —— 3) 清单 ——
{
  echo "created=$ts"
  echo "host=$(hostname)"
  echo "disk: $(du -sh "$out" | cut -f1) (apparent; 硬链接不重复计)"
  # codeg.db.gz（正常）或 codeg.db（压缩失败回退）二选一，记录实际存在者。
  for f in codeg.db.gz codeg.db pi-colab-sessions.tar.gz; do
    [ -f "$out/$f" ] && printf "%s  %s  %s\n" "$(sha256sum "$out/$f" | cut -d" " -f1)" "$(stat -c %s "$out/$f")" "$f"
  done
  for d in claude-projects pi-sessions; do
    [ -d "$out/$d" ] && echo "$d: $(find "$out/$d" -type f | wc -l) files"
  done
} > "$out/MANIFEST.txt"

# —— 4) 原子更新 latest（供下一轮 --link-dest） ——
ln -sfn "$out" "$root/.latest.new"
mv -Tf "$root/.latest.new" "$root/latest"

# —— 5) 保留最近 KEEP 份，且绝不删 latest 指向的那份 ——
cur=$(readlink -f "$root/latest" || true)
ls -1dt "$root"/[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9] 2>/dev/null \
  | tail -n +$((keep + 1)) | while read -r old; do
      [ "$(readlink -f "$old")" = "$cur" ] && continue
      case "$old" in "$root"/*) rm -rf -- "$old" ;; esac
    done

echo "backup ok: $out ($(du -sh "$out" | cut -f1) apparent)"
' _ "$ROOT" "$KEEP" "${COLAB_LAB_SESSION_BACKUP_SKIP_DB:-0}"
