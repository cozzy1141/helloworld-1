# dash-nodata 合入收尾报告（merge closeout）20261206

- 任务：bridge dash「暂无数据」显示修复合入刀收尾（conv 3959 后续；只补报告与复核，未重复合入代码）。
- 显式远端：`https://github.com/stickland1101/bridge.git`（未从租约文件推断）。
- 实际后端：pi-remote（executor 租约），hostname `544bb8063315`；本地 clone `/tmp/bridge`，控制面未参与构建。
- 环境：Go `go1.27.4 linux/amd64`（租约内 `/tmp/goroot-dash`，tarball sha256 校验 `7226736c…24840`），`GOPATH=/tmp/gopath`、`GOCACHE=/tmp/gocache`、`GOFLAGS=-mod=mod`，node v22.23.4。

## 1. 裁决

DASH-NODATA-MERGE-DONE

## 2. 双侧对账（go test ./...，本租约环境实测）

- 基线侧：worktree `/tmp/dash-base` @ `0dc5f5545809d0aef235636050867ab525a9fcb9`，日志 `/tmp/test-base.log`。
- 合入侧：worktree `/tmp/dash-merge` @ `950cbc255e61ec59c1ed4ff322ae1d834eec7ce6`，日志 `/tmp/test-merge.log`。
- 双侧 rc：`BASE_RC=0`、`MERGE_RC=0`；双侧 `ok` 包数均为 47；`internal/dash` 双侧均 ok（6.584s / 7.443s），`internal/server` 双侧复跑亦均 ok。
- 失败集（`grep '^--- FAIL'` 去时长排序去重）原文：base FAIL 集为空（0 行）；merge FAIL 集为空（0 行）。
- 对称差原文：`comm -3 fails-base fails-merge` 输出为空，`symdiff_lines=0`。
- flake 定性：本轮双侧全量一次即全绿、对称差 0；此前同环境的全量首跑曾出现 `internal/server` 进程树清理测试（`TestDestroyKillsEscapedProcess` 10s 超时等）时序抖动，隔离复跑 3 次双侧均 rc=0、包级复跑双侧均 rc=0——定性为全量负载下的时序 flake，且该合入变更面不含 `internal/server`（见第 3 节），与本次 dash 修复无关。

## 续跑基线确认（conv3963 续跑）

- Gate0 重证：凭据自 `/work/credstage/.git-credentials` 复制至 `~/.config/git/credentials`（0600），`git ls-remote https://github.com/stickland1101/bridge.git refs/heads/main` rc=0，头 `074bf148f65ba4ef948807cca1d8f22d3f5e3a60`（= 报告 s1/s2 两提交之上，无漂移，FF 续写）。
- 实际后端：pi-remote（executor 租约），hostname `544bb8063315`；未使用租约残留 checkout，clone 自显式远端。
