#!/usr/bin/env bash
# Wave 2 P9: real SDK server -> real Worker proxy -> real browser client live checks.
# Extends the unchanged P8 28-check I4 harness with 10 opt-in P9 checks.
set -euo pipefail
cd "$(dirname "$0")/.."
I4_P9=1 bash tests/fixtures/i4-integration/run.sh
