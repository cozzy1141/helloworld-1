#!/bin/sh
# Idempotent root install. DESTDIR/PREFIX overridable for tests.
set -eu
SRC="$(cd "$(dirname "$0")" && pwd)"
PREFIX="${PREFIX:-/opt/bridge}"
UNITDIR="${UNITDIR:-/etc/systemd/system}"
install -d -m 0755 "$PREFIX/deploy" "$UNITDIR"
install -m 0755 "$SRC/image-retention.py" "$PREFIX/deploy/image-retention.py"
for u in bridge-image-retention.service bridge-image-retention.timer \
         bridge-image-retention-apply.service bridge-image-retention-apply.timer; do
  install -m 0644 "$SRC/systemd/$u" "$UNITDIR/$u"
done
if [ "${SKIP_SYSTEMCTL:-0}" != "1" ] && command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload
  systemctl enable --now bridge-image-retention.timer bridge-image-retention-apply.timer
fi
echo "installed prefix=$PREFIX unitdir=$UNITDIR"
