#!/usr/bin/env bash
# Drive 存储调度 T1（每 30 分钟）的 cron 入口。
#
# 调度层不与租约轮转联动：这里只跑 vault 备份（Phase 2 才接数据同步），
# 失败退避由 drive_scheduler.py 的状态文件负责，flock 只防同一时刻重叠。
#
# crontab 示例（rclone 在 ~/.local/bin 时要显式加进 PATH）：
#   PATH=/usr/local/bin:/usr/bin:/bin:/home/collin/.local/bin
#   */30 * * * * /home/collin/colab-lab/harness/drive_scheduler_cron.sh \
#     >> "$HOME/.local/state/colab-lab/drive-sync.log" 2>&1
#
# 参数原样传给 drive_scheduler.py once（例如 --data-dir /work/okx/data）。
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

STATE_DIR="${COLAB_LAB_STATE:-$HOME/.local/state/colab-lab}"
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true

exec flock -n "$STATE_DIR/drive-sync.lock" \
  python3 harness/drive_scheduler.py once --trigger t1 "$@"
