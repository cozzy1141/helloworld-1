#!/usr/bin/env bash
# S1 shadow-diff r3 acceptance (fail-first): pure diff + CLI, one slice.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
cd "$root" || exit 2
exec go test ./internal/taskshadow/ -count=1 -v "$@"
