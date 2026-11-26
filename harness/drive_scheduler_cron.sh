#!/usr/bin/env bash
# Drive 存储调度 T1（每 30 分钟）的 cron 入口。
#
# 调度层不与租约轮转联动：跑 vault 备份 + （Phase 2）业务数据快照，失败退避由
# drive_scheduler.py 的状态文件负责，flock 只防同一时刻重叠。
#
# crontab 示例（rclone 在 ~/.local/bin 时要显式加进 PATH）：
#   PATH=/usr/local/bin:/usr/bin:/bin:/home/collin/.local/bin
#   COLAB_LAB_DATA_DIR=/home/collin/okx-crawl/data
#   */30 * * * * /home/collin/colab-lab/harness/drive_scheduler_cron.sh \
#     >> "$HOME/.local/state/colab-lab/drive-sync.log" 2>&1
#
# 参数原样传给 drive_scheduler.py once。未设置 COLAB_LAB_DATA_DIR 时只跑 vault
# 备份；要限定范围可加 --include / --exclude（相对路径 glob）。
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

STATE_DIR="${COLAB_LAB_STATE:-$HOME/.local/state/colab-lab}"
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true

DATA_ARGS=()
if [[ -n "${COLAB_LAB_DATA_DIR:-}" ]]; then
  DATA_ARGS+=(--data-dir "$COLAB_LAB_DATA_DIR")
fi

exec flock -n "$STATE_DIR/drive-sync.lock" \
  python3 harness/drive_scheduler.py "${DATA_ARGS[@]}" once --trigger t1 "$@"
