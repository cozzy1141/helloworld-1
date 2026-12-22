#!/usr/bin/env bash
# Install the repo's shared git hooks into this checkout.
# Runs from `npm prepare`, so a fresh `npm ci` arms the live-entry pre-push
# gate without a separate manual step. Never overwrites an existing custom
# hook that is not ours.
set -euo pipefail

root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
cd "$root"

hooks_dir=$(git rev-parse --git-path hooks)
case "$hooks_dir" in
  /*) ;;
  *) hooks_dir="$root/$hooks_dir" ;;
esac

source_hook="$root/scripts/hooks/pre-push"
target_hook="$hooks_dir/pre-push"

if [ -e "$target_hook" ] && ! grep -q 'OA-VERIFY46-LIVE-ENTRY' "$target_hook"; then
  echo "install-git-hooks: existing pre-push hook left untouched: $target_hook" >&2
  exit 0
fi

mkdir -p "$hooks_dir"
install -m 0755 "$source_hook" "$target_hook"
echo "install-git-hooks: installed live-entry pre-push gate: $target_hook"
