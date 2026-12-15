#!/usr/bin/env bash
# Go 工具链自证（EXECUTOR-GO-TOOLCHAIN-1808）：which go 可达、go version 与
# 单点 pin 一致、隔离临时模块 go test 可跑。
#
# 期望版本单点：harness/provider_bootstrap.py DEFAULT_GO_VERSION（默认
# 1.27.5，与 bridge go.mod 的 go 1.27 线对齐）。本脚本的默认期望值与
# 根 Dockerfile ARG GO_VERSION、provider_bootstrap.DEFAULT_GO_VERSION、
# executor_lease.DEFAULT_GO_VERSION 四处一致，由
# tests/test_executor_go_toolchain_20261215.py 钉死；改版须四处同改。
#
# 用法：
#   scripts/verify_go_toolchain.sh [期望版本]   # 缺省走单点默认 1.27.5
# 退出码：0 = 全部通过；非 0 = which go 缺失 / 版本不符 / go test 失败。
# 临时 GOCACHE/GOPATH/GOMODCACHE 全在 mktemp 目录内，跑完自删，不污染宿主。
set -euo pipefail

EXPECTED="${1:-1.27.5}"

if ! command -v go >/dev/null 2>&1; then
  echo "FAIL: which go -> not found (GO toolchain not preinstalled on this lane)" >&2
  exit 1
fi
echo "which go: $(command -v go)"

version_out="$(go version)"
echo "go version: ${version_out}"
case "${version_out}" in
  *"go${EXPECTED}"*) ;;
  *)
    echo "FAIL: go version mismatch: want go${EXPECTED}, got ${version_out}" >&2
    exit 1
    ;;
esac

# 禁止静默换工具链：go.mod 低于/高于 pin 都显式按本地工具链判定。
export GOTOOLCHAIN=local

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT
export GOCACHE="${tmp}/gocache"
export GOPATH="${tmp}/gopath"
export GOMODCACHE="${tmp}/gomodcache"
export CGO_ENABLED=0

minor="${EXPECTED%.*}" # 1.27.5 -> 1.27（go.mod 的 go 线）
mkdir -p "${tmp}/mod"
cat > "${tmp}/mod/go.mod" <<EOF
module verifygotoolchain

go ${minor}
EOF
cat > "${tmp}/mod/main.go" <<'EOF'
package main

func Add(a, b int) int { return a + b }

func main() {}
EOF
cat > "${tmp}/mod/main_test.go" <<'EOF'
package main

import "testing"

func TestAdd(t *testing.T) {
	if Add(2, 3) != 5 {
		t.Fatal("Add(2,3) != 5")
	}
}
EOF

echo "go test: temporary module (go ${minor}) in ${tmp}/mod"
(cd "${tmp}/mod" && go test ./... -count=1 -v)

echo "OK: go${EXPECTED} on PATH and temporary-module go test passed"
