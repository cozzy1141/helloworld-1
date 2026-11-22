#!/usr/bin/env bash
# 凭证库异地备份的 cron 入口：flock 防重叠、umask 077。
#
# crontab 示例（cron 的 PATH 很短，rclone 装在 ~/.local/bin 时要显式加进去）：
#   PATH=/usr/local/bin:/usr/bin:/bin:/home/collin/.local/bin
#   COLAB_LAB_BACKUP_REMOTE=colab-lab-backup:vault
#   */30 * * * * /home/collin/colab-lab/harness/vault_backup_cron.sh \
#     >> "$HOME/.local/state/colab-lab/vault-backup.log" 2>&1
#
# 远端通过 COLAB_LAB_BACKUP_REMOTE 或上面的 crontab 行提供；默认
# colab-lab-backup:vault。参数原样传给 vault_backup.py（例如 --force）。
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

STATE_DIR="${COLAB_LAB_STATE:-$HOME/.local/state/colab-lab}"
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true

# -n：上一轮还没跑完就跳过，避免 Drive 上两个写者互相覆盖。
exec flock -n "$STATE_DIR/vault-backup.lock" \
  python3 harness/vault_backup.py backup "$@"
